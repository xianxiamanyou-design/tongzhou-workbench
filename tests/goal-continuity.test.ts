import {afterEach,expect,it} from 'vitest';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';
import {createMockHostEngine} from './mock-host-engine.js';
import {Auth} from '../apps/server/src/auth.js';
import {Collab} from '../apps/server/src/collab.js';
import {Connections} from '../apps/server/src/connections.js';
import {Plans} from '../apps/server/src/plans.js';
import {Goals} from '../apps/server/src/goals.js';
import {Continuations} from '../apps/server/src/continuity.js';
import {AgentGateway} from '../apps/server/src/agent-gateway.js';
import {ProjectWork} from '../apps/server/src/project-work.js';
import {createApp} from '../apps/server/src/app.js';
import {MockRuntime} from '../apps/worker/src/mock.js';
import {UncertainRunError,type RuntimeContext} from '../apps/worker/src/connectors.js';
import {id,Store} from '../apps/server/src/store.js';
import type {AgentConnection,CodeVersion,Run,WorkGoal} from '../packages/contracts/src/index.js';
import {AGENT_GATEWAY_SCOPES} from '../packages/contracts/src/agent-gateway.js';
import {backup,restore} from '../scripts/backup.js';

const cleanups:(()=>Promise<void>)[]=[];
afterEach(async()=>{for(const close of cleanups.splice(0).reverse())await close();});
async function until(check:()=>boolean){const end=Date.now()+15000;while(!check()){if(Date.now()>end)throw Error('等待模拟步骤超时');await new Promise(r=>setTimeout(r,20));}}
async function fixture(inspect?:(ctx:RuntimeContext,index:number)=>Promise<void>,revision=true){
  const root=await mkdtemp(join(tmpdir(),'tongzhou-goal-handoff-')),inputs:RuntimeContext[]=[];
  const engine=createMockHostEngine(root,()=>{
    const runtime=new MockRuntime(),start=runtime.start.bind(runtime);
    runtime.start=async ctx=>{
      inputs.push(ctx);await inspect?.(ctx,inputs.length);
      if(ctx.role==='review'){
        await ctx.session(`SIMULATED-REVIEW-${inputs.length}`,undefined,ctx.model);
        const output=`【模拟审阅】仅验证流程。\nGOAL_REVIEW:${JSON.stringify({needsRevision:revision,issues:revision?['补充说明普通聊天不调用AI']:[]})}`;
        ctx.event('text',output);return {output,stopped:runtime.stopped};
      }
      return start({...ctx,tool:args=>ctx.tool(args.action==='write'&&args.path==='document.md'?{...args,content:`# 模拟稿 ${inputs.length}\n普通聊天不调用AI。`}:args)});
    };return runtime;
  });
  const auth=new Auth(engine.store),ownerSession=auth.bootstrap(auth.prepareBootstrap()!,'接力测试负责人','test-only-password'),owner=ownerSession.user.id;
  const collab=new Collab(engine,auth),project=collab.createProject(owner,{name:'三步准确接力'}),connections=new Connections(engine,collab);
  for(const connection of engine.store.all<any>('agent_connection')){
    await connections.check(connection.id,owner);await connections.update(connection.id,owner,{projectIds:[project.id]});
  }
  const task=engine.createTask({title:'接力文稿',kind:'document',goal:'区分普通聊天和AI工作',criteria:'不扩大范围，最终人工采纳',developer:'codex',reviewer:'hermes'},project.id,owner);
  const plans=new Plans(collab),plan=plans.save(task.id,owner,{content:'A开发，B审阅，必要时A修订；三步后人工验收。'});plans.approve(plan.id,owner);
  const goals=new Goals(collab),notes=new Continuations(collab),work=new ProjectWork(collab);
  const config={clientId:id(),planVersionId:plan.id,developer:{connectionId:'agent-connection-codex',model:'simulated-a'},reviewer:{connectionId:'agent-connection-hermes',model:'simulated-b'},allowTests:false,allowRevision:true,continuityVersion:1 as const};
  let closed=false;const close=async()=>{if(closed)return;closed=true;goals.close();await engine.shutdown();};
  cleanups.push(async()=>{await close();await rm(root,{recursive:true,force:true});});
  const run=()=>{const goal=goals.create(task.id,owner,config);goals.authorize(goal.id,owner);goals.start(goal.id,owner);return goal;};
  return {root,engine,owner,ownerSession,collab,project,task,goals,notes,work,config,inputs,run,close};
}

it.each(['developer','reviewer'] as const)('rejects a device %s before creating a Goal or authorization, without a host fallback',async role=>{
  const f=await fixture(),connection=f.engine.store.get<AgentConnection>('agent_connection',f.config[role].connectionId);
  f.engine.store.put('agent_connection',{...connection,deviceId:id()});
  expect(()=>f.goals.create(f.task.id,f.owner,f.config)).toThrow('尚未开放持续 Goal');
  for(const kind of ['work_goal','goal_grant','execution_request','run'])expect(f.engine.store.all(kind)).toHaveLength(0);
  expect(f.inputs).toHaveLength(0);
});

it('checks project connection access before disclosing unsupported Goal capability',async()=>{
  const f=await fixture(),connection=f.engine.store.get<AgentConnection>('agent_connection',f.config.developer.connectionId);
  f.engine.store.put('agent_connection',{...connection,deviceId:id(),ownerId:'another-owner',projectIds:[]});
  expect(()=>f.goals.create(f.task.id,f.owner,f.config)).toThrow('未授权给项目');
  expect(f.engine.store.all('work_goal')).toHaveLength(0);expect(f.inputs).toHaveLength(0);
});

it('never reinterprets a recorded device Goal scope as host execution after connection identity drift',async()=>{
  const f=await fixture(),g=f.goals.create(f.task.id,f.owner,f.config),deviceId=id();
  const deviceScope={protocolVersion:3 as const,deviceId,approvalId:id()};
  f.engine.store.put('work_goal',{...g,developer:{...g.developer,deviceScope},reviewer:{...g.reviewer!,deviceScope}});
  expect(()=>f.goals.authorize(g.id,f.owner)).toThrow('已固定的设备身份');
  expect(()=>f.goals.start(g.id,f.owner)).toThrow('已固定的设备身份');
  expect(f.engine.store.all('run')).toHaveLength(0);expect(f.inputs).toHaveLength(0);
});

it('preserves an existing Goal identity but refuses device authorization and start before requests or calls',async()=>{
  const f=await fixture(),g=f.goals.create(f.task.id,f.owner,f.config);
  const connection=f.engine.store.get<AgentConnection>('agent_connection',g.developer.connectionId);
  f.engine.store.put('agent_connection',{...connection,deviceId:id()});
  expect(f.goals.create(f.task.id,f.owner,f.config)).toEqual(g);
  expect(()=>f.goals.authorize(g.id,f.owner)).toThrow('逐次确认');
  expect(()=>f.goals.start(g.id,f.owner)).toThrow('逐次确认');
  expect(f.engine.store.get('work_goal',g.id)).toEqual(g);
  for(const kind of ['goal_grant','execution_request','run'])expect(f.engine.store.all(kind)).toHaveLength(0);
  expect(f.inputs).toHaveLength(0);
});

it('revokes an old Goal grant when its connection now requires device execution',async()=>{
  const f=await fixture(),g=f.goals.create(f.task.id,f.owner,f.config);
  f.goals.authorize(g.id,f.owner);
  const connection=f.engine.store.get<AgentConnection>('agent_connection',g.reviewer!.connectionId);
  f.engine.store.put('agent_connection',{...connection,deviceId:id()});
  const current=f.goals.list(f.task.id,f.owner).find(x=>x.id===g.id)!;
  expect(current.state).toBe('paused');expect(current.grants).toHaveLength(1);expect(current.grants[0].valid).toBe(false);
  expect(()=>f.goals.start(g.id,f.owner)).toThrow('尚未开放持续 Goal');
  expect(f.engine.store.all('execution_request')).toHaveLength(0);expect(f.engine.store.all('run')).toHaveLength(0);
  expect(f.inputs).toHaveLength(0);
});

it('defaults an omitted contract to exact handoffs through HTTP and cannot select away prerequisites',async()=>{
  const f=await fixture(),app=await createApp(f.engine);cleanups.push(()=>app.close());
  const before=f.work.create(f.project.id,f.owner,{clientId:id(),title:'必须先确认的原始资料'});
  f.work.create(f.project.id,f.owner,{clientId:id(),title:'接力主线',taskIds:[f.task.id],prerequisiteIds:[before.id]});
  const {continuityVersion,...payload}=f.config;
  const headers={host:'127.0.0.1:4317',cookie:`relay_session=${f.ownerSession.token}`,'x-relay-csrf':f.ownerSession.csrf};
  const saved=await app.inject({method:'POST',url:`/api/tasks/${f.task.id}/goals`,headers,payload});
  expect(saved.statusCode,saved.body).toBe(200);
  const goal=saved.json<WorkGoal>();
  expect(goal.continuityVersion).toBe(1);expect(goal.continuationIds).toHaveLength(1);
  for(const body of [payload,{...payload,continuityVersion}]){
    const duplicate=await app.inject({method:'POST',url:`/api/tasks/${f.task.id}/goals`,headers,payload:body});
    expect(duplicate.statusCode,duplicate.body).toBe(200);expect(duplicate.json().id).toBe(goal.id);
  }
  const blocked=await app.inject({method:'POST',url:`/api/goals/${goal.id}/authorize`,headers,payload:{}});
  expect(blocked.statusCode).toBeGreaterThanOrEqual(400);expect(blocked.body).toContain('前置事项');
  expect(f.engine.store.all('work_goal')).toHaveLength(1);expect(f.engine.store.all('continuation_snapshot')).toHaveLength(1);
  expect(f.engine.store.all('goal_grant')).toHaveLength(0);expect(f.inputs).toHaveLength(0);expect(f.engine.store.all('run')).toHaveLength(0);
});

it.each([{maxSteps:4,maxMinutes:30},{maxSteps:3,maxMinutes:31}])('rejects omitted-contract bounds beyond the new-step limits: %j',async limits=>{
  const f=await fixture(),{continuityVersion,...payload}=f.config;
  expect(()=>f.goals.create(f.task.id,f.owner,{...payload,...limits})).toThrow('3 步、30 分钟');
  expect(f.engine.store.all('work_goal')).toHaveLength(0);expect(f.engine.store.all('continuation_snapshot')).toHaveLength(0);
  expect(f.inputs).toHaveLength(0);
});

it('recovers an already-submitted historical Goal without upgrading its contract or creating another identity',async()=>{
  const f=await fixture(),{continuityVersion,...payload}=f.config;
  const assignment=(choice:typeof payload.developer)=>({ ...choice,ownerId:f.owner,configVersion:f.engine.store.get<any>('agent_connection',choice.connectionId).configVersion });
  const historical:WorkGoal={...payload,id:id(),projectId:f.project.id,taskId:f.task.id,ownerId:f.owner,
    developer:assignment(payload.developer),reviewer:assignment(payload.reviewer),maxSteps:7,maxMinutes:90,skillVersionIds:[],
    scopeHash:'a'.repeat(64),createdAt:new Date().toISOString(),state:'draft',reason:'合成历史记录，仅核对原请求找回，不执行',runIds:[],nextRole:'develop',feedback:''};
  f.engine.store.put('work_goal',historical);
  expect(f.goals.create(f.task.id,f.owner,{...payload,maxSteps:7,maxMinutes:90})).toEqual(historical);
  expect(()=>f.goals.create(f.task.id,f.owner,{...payload,maxSteps:7,maxMinutes:90,continuityVersion})).toThrow();
  expect(f.engine.store.get('work_goal',historical.id)).toEqual(historical);
  expect(f.engine.store.all('work_goal')).toHaveLength(1);expect(f.engine.store.all('continuation_snapshot')).toHaveLength(0);
  expect(f.engine.store.all('goal_grant')).toHaveLength(0);expect(f.inputs).toHaveLength(0);
});

it('runs A → B → A once within the approved budget, consumes exact platform handoffs and leaves adoption to a person',async()=>{
  const f=await fixture(),g=f.run();
  await until(()=>f.goals.get(g.id,f.owner).state==='exhausted');
  const current=f.goals.get(g.id,f.owner),runs=current.runIds.map(key=>f.engine.store.get<Run>('run',key));
  expect(runs.map(r=>[r.role,r.connectionId])).toEqual([['develop','agent-connection-codex'],['review','agent-connection-hermes'],['revise','agent-connection-codex']]);
  expect(runs.every(r=>r.state==='succeeded'&&r.simulated)).toBe(true);
  const versions=f.engine.detail(f.task.id).versions;
  expect(versions).toHaveLength(2);expect(versions[1].parentId).toBe(versions[0].id);
  expect(runs[1].inputVersionId).toBe(versions[0].id);expect(runs[2].inputVersionId).toBe(versions[0].id);
  expect(f.engine.detail(f.task.id).task.adoptedVersionId).toBeUndefined();
  for(const [index,r] of runs.entries()){
    const s=f.notes.get(r.continuationId!,f.owner).snapshot;
    expect(s).toMatchObject({source:'platform',goalId:g.id});expect(s.version?.id).toBe(index?versions[0].id:undefined);
    expect(f.inputs[index].input).toContain(s.hash);
  }
  const before=current.continuationIds?.length;
  f.engine.bus.emit('run-settled',runs[2].id);f.engine.bus.emit('run-settled',runs[2].id);
  await until(()=>f.goals.get(g.id,f.owner).state==='exhausted');
  expect(f.engine.store.all('run')).toHaveLength(3);expect(f.goals.get(g.id,f.owner).continuationIds).toHaveLength(before!);
  expect(f.goals.get(g.id,f.owner).reason).toContain('仍需审阅');
});

it('creates no model work before authorization, rejects changed duplicate requests and enforces the three-step thirty-minute cap',async()=>{
  const f=await fixture(),g=f.goals.create(f.task.id,f.owner,f.config);
  expect(f.goals.create(f.task.id,f.owner,f.config)).toEqual(g);
  expect(()=>f.goals.create(f.task.id,f.owner,{...f.config,allowRevision:false})).toThrow('内容不同');
  expect(()=>f.goals.create(f.task.id,f.owner,{...f.config,clientId:id(),maxSteps:4})).toThrow('3 步');
  expect(()=>f.goals.extend(g.id,f.owner,{maxSteps:3,maxMinutes:31})).toThrow('30 分钟');
  expect(()=>f.goals.start(g.id,f.owner)).toThrow('授权');expect(f.engine.store.all('run')).toHaveLength(0);
  expect(f.notes.list(f.task.id,f.owner).items[0].snapshot.source).toBe('platform');
});

it('blocks unfinished prerequisites, allows weak quality suggestions without executing them and invalidates changed relations',async()=>{
  const f=await fixture(undefined,false),before=f.work.create(f.project.id,f.owner,{clientId:id(),title:'本人核对资料'});
  const suggestion=f.work.create(f.project.id,f.owner,{clientId:id(),title:'以后改善排版',category:'quality'});
  const main=f.work.create(f.project.id,f.owner,{clientId:id(),title:'主线文稿',taskIds:[f.task.id],prerequisiteIds:[before.id],relatedIds:[suggestion.id]});
  const g=f.goals.create(f.task.id,f.owner,f.config);
  expect(()=>f.goals.authorize(g.id,f.owner)).toThrow('前置事项');
  f.work.update(before.id,f.owner,{revision:before.revision,state:'done'});
  f.goals.authorize(g.id,f.owner);
  f.work.update(suggestion.id,f.owner,{revision:suggestion.revision,title:'另一个排版建议'});
  expect(f.goals.list(f.task.id,f.owner)[0].grants.every(a=>a.valid)).toBe(true);
  f.work.update(main.id,f.owner,{revision:main.revision,prerequisiteIds:[]});
  expect(f.goals.list(f.task.id,f.owner)[0].grants.every(a=>!a.valid)).toBe(true);
  expect(()=>f.goals.authorize(g.id,f.owner)).toThrow('关系已经改变');
  expect(f.engine.store.all('run')).toHaveLength(0);
});

it('pauses on an external unknown job without starting, re-queuing or changing that original job',async()=>{
  const f=await fixture(),job={id:id(),taskId:f.task.id,state:'unknown'};f.engine.store.put('agent_gateway_job',job);
  const g=f.run();await until(()=>f.goals.get(g.id,f.owner).state==='paused');
  expect(f.goals.get(g.id,f.owner).reason).toContain('待核实');expect(f.engine.store.all('run')).toHaveLength(0);
  expect(f.engine.store.get('agent_gateway_job',job.id)).toEqual(job);
  expect(f.goals.list(f.task.id,f.owner)[0].grants.every(a=>!a.valid)).toBe(true);
});

it('holds a submitted external draft before relay and requires a fresh exact handoff after the owner saves it',async()=>{
  const f=await fixture(),gateway=new AgentGateway(f.engine,f.collab);
  const before=f.notes.capture(f.task.id,f.owner,{requestId:id(),nextStep:'先由本人保存外部草稿，再决定下一步。'});
  const ticket=gateway.prepare(f.owner,{name:'合成外部协作',agentLabel:'零模型测试客户端',projectIds:[f.project.id],scopes:[...AGENT_GATEWAY_SCOPES]});
  const clientSecret=randomBytes(32).toString('hex');
  const enrolled=gateway.claim({enrollmentId:ticket.enrollmentId,token:ticket.token,clientId:id(),clientSecret,platform:'darwin'});
  const principal=gateway.authenticate(clientSecret);
  const assignment=gateway.assign(f.owner,{connectionId:enrolled.connection.id,taskId:f.task.id,instruction:'只提交合成文稿草稿，不采纳。',requestId:id()});
  const claimed=gateway.claimJob(principal,assignment.id,{requestId:id()});
  const proposal=gateway.submit(principal,assignment.id,{leaseId:claimed.leaseId,submissionId:id(),content:'# 外部草稿\n仅验证交接，不调用模型。',summary:'合成客户端自报完成，等待本人保存。'});
  const originalJob=f.engine.store.get<any>('agent_gateway_job',assignment.id);
  const originalProposal=f.engine.store.get<any>('agent_gateway_proposal',proposal.id);
  expect(originalJob.state).toBe('submitted');expect(originalProposal.state).toBe('pending');

  const goal=f.run();await until(()=>f.goals.get(goal.id,f.owner).state==='paused'||f.inputs.length>0);
  expect(f.inputs,'an unimported external proposal must not start a relay model step').toHaveLength(0);
  expect(f.engine.store.all('run')).toHaveLength(0);
  expect(f.goals.get(goal.id,f.owner)).toMatchObject({state:'paused',pauseRequested:true});
  expect(f.goals.get(goal.id,f.owner).reason).toContain('待保存');
  expect(f.notes.get(before.snapshot.id,f.owner)).toMatchObject({snapshot:before.snapshot,current:{canPrepareNextStep:false,unresolvedJobs:[{id:assignment.id,state:'submitted'}]}});
  expect(()=>f.notes.executionContext(before.snapshot.id,f.owner)).toThrow('待保存');
  expect(f.notes.list(f.task.id,f.owner).items.every(note=>!note.current.canPrepareNextStep)).toBe(true);
  expect(f.engine.store.get('agent_gateway_job',assignment.id)).toEqual(originalJob);
  expect(f.engine.store.get('agent_gateway_proposal',proposal.id)).toEqual(originalProposal);
  expect(f.goals.list(f.task.id,f.owner)[0].grants.every(grant=>!grant.valid)).toBe(true);

  const saved=await gateway.acceptProposal(f.owner,proposal.id);
  expect(f.engine.store.get<any>('agent_gateway_job',assignment.id).state).toBe('imported');
  expect(f.engine.store.get<any>('agent_gateway_proposal',proposal.id)).toMatchObject({state:'imported',versionId:saved.id});
  expect(f.notes.get(before.snapshot.id,f.owner)).toMatchObject({snapshot:before.snapshot,current:{latestVersionMatches:false,canPrepareNextStep:false,unresolvedJobs:[]}});
  const fresh=f.notes.capture(f.task.id,f.owner,{requestId:id(),versionId:saved.id,nextStep:'从本人保存的准确新版本重新预览和授权。'});
  expect(fresh).toMatchObject({snapshot:{version:{id:saved.id,hash:saved.hash}},current:{canPrepareNextStep:true}});
  expect(f.goals.get(goal.id,f.owner).state).toBe('paused');expect(f.inputs).toHaveLength(0);
  expect(f.engine.detail(f.task.id).task.adoptedVersionId).toBeUndefined();
});

it.each(['pending','claimed','submitted','unknown'] as const)('blocks a pre-existing manual execution preview while external work is %s',async state=>{
  const f=await fixture();
  const data={requestId:id(),role:'develop' as const,...f.config.developer,allowTests:false};
  const request=f.collab.createRequest(f.task.id,f.owner,data);
  let time=Date.now();const gateway=new AgentGateway(f.engine,f.collab,()=>time);
  const ticket=gateway.prepare(f.owner,{name:'同任务外部工作',agentLabel:'零模型合成连接',projectIds:[f.project.id],scopes:[...AGENT_GATEWAY_SCOPES]});
  const clientSecret=randomBytes(32).toString('hex');
  const enrolled=gateway.claim({enrollmentId:ticket.enrollmentId,token:ticket.token,clientId:id(),clientSecret,platform:'darwin'});
  const principal=gateway.authenticate(clientSecret);
  const assignment=gateway.assign(f.owner,{connectionId:enrolled.connection.id,taskId:f.task.id,instruction:'外部工作未处理完时不得另起同一任务。',requestId:id()});
  let proposalId:string|undefined;
  if(state!=='pending'){
    const claimed=gateway.claimJob(principal,assignment.id,{requestId:id()});
    if(state==='submitted')proposalId=gateway.submit(principal,assignment.id,{leaseId:claimed.leaseId,submissionId:id(),content:'# 待保存的外部文稿\n合成验证。',summary:'等待本人保存，不自动采纳。'}).id;
    if(state==='unknown'){time+=16*60_000;expect(gateway.job(principal,assignment.id).job.state).toBe('unknown');}
  }
  const original=f.engine.store.get<any>('agent_gateway_job',assignment.id);
  expect(original.state).toBe(state);
  expect(()=>f.collab.confirmRequest(request.id,f.owner)).toThrow(/外部/);
  expect(f.engine.store.all('run')).toHaveLength(0);expect(f.inputs).toHaveLength(0);
  expect(f.engine.store.get('execution_request',request.id)).toEqual(request);
  expect(f.engine.store.get('agent_gateway_job',assignment.id)).toEqual(original);

  if(proposalId){
    const version=await gateway.acceptProposal(f.owner,proposalId);
    const fresh=f.collab.createRequest(f.task.id,f.owner,{...data,requestId:id(),role:'revise',versionId:version.id});
    const run=f.collab.confirmRequest(fresh.id,f.owner);
    await until(()=>['succeeded','failed','unknown'].includes(f.engine.store.get<Run>('run',run.id).state));
    expect(f.engine.store.get<Run>('run',run.id)).toMatchObject({state:'succeeded',inputVersionId:version.id});
    expect(f.inputs).toHaveLength(1);expect(f.engine.detail(f.task.id).versions.at(-1)?.parentId).toBe(version.id);
    expect(f.engine.detail(f.task.id).task.adoptedVersionId).toBeUndefined();
  }
});

it('recovers an already-started original request without another run when later external work is pending',async()=>{
  const f=await fixture(),data={requestId:id(),role:'develop' as const,...f.config.developer,allowTests:false};
  const request=f.collab.createRequest(f.task.id,f.owner,data),run=f.collab.confirmRequest(request.id,f.owner);
  await until(()=>f.engine.store.get<Run>('run',run.id).state==='succeeded');
  const version=f.engine.detail(f.task.id).versions.at(-1)!,gateway=new AgentGateway(f.engine,f.collab);
  const ticket=gateway.prepare(f.owner,{name:'后续外部工作',agentLabel:'零模型合成连接',projectIds:[f.project.id],scopes:[...AGENT_GATEWAY_SCOPES]});
  const clientSecret=randomBytes(32).toString('hex');
  const enrolled=gateway.claim({enrollmentId:ticket.enrollmentId,token:ticket.token,clientId:id(),clientSecret,platform:'darwin'});
  const assignment=gateway.assign(f.owner,{connectionId:enrolled.connection.id,taskId:f.task.id,parentVersionId:version.id,parentHash:version.hash,instruction:'从准确稿件继续等待外部领取。',requestId:id()});
  expect(f.collab.confirmRequest(request.id,f.owner).id).toBe(run.id);
  expect(f.engine.start(f.task.id,data).id).toBe(run.id);
  expect(f.engine.store.all('run')).toHaveLength(1);expect(f.inputs).toHaveLength(1);
  expect(f.engine.store.get<any>('agent_gateway_job',assignment.id).state).toBe('pending');
});

it('preserves an unknown native run and never retries or hands off to another agent',async()=>{
  const f=await fixture(async()=>{throw new UncertainRunError('模拟响应丢失；外部执行状态待核实');}),g=f.run();
  await until(()=>f.goals.get(g.id,f.owner).state==='paused'&&!f.engine.active);
  const run=f.engine.store.all<Run>('run')[0];expect(run.state).toBe('unknown');
  expect(()=>f.goals.retryEndedStep(g.id,f.owner)).toThrow('未知');
  expect(f.inputs).toHaveLength(1);expect(f.notes.list(f.task.id,f.owner).items.at(-1)?.current.canPrepareNextStep).toBe(false);
});

it('stops before the next call when a person creates a newer artifact instead of silently changing its parent',async()=>{
  const f=await fixture();
  f.engine.bus.prependListener('run-settled',(key:string)=>{
    const run=f.engine.store.get<Run>('run',key);if(run.role!=='develop'||!run.outputVersionId)return;
    const v=f.engine.store.get<CodeVersion>('version',run.outputVersionId);
    f.engine.store.put('version',{...v,id:id(),parentId:v.id,runId:undefined,summary:'本人后来另改的稿件',createdAt:new Date(Date.now()+100).toISOString()});
  });
  const g=f.run();await until(()=>f.goals.get(g.id,f.owner).state==='paused');
  expect(f.goals.get(g.id,f.owner).reason).toContain('更新的成果');expect(f.inputs).toHaveLength(1);
  expect(f.engine.detail(f.task.id).task.adoptedVersionId).toBeUndefined();
});

it('revokes restored grants and preserves nonempty exact handoffs through independent backup restore',async()=>{
  const f=await fixture(undefined,false),g=f.run();await until(()=>f.goals.get(g.id,f.owner).state==='ready');
  const notes=f.notes.list(f.task.id,f.owner).items.map(x=>x.snapshot),versions=f.engine.detail(f.task.id).versions;
  await f.close();await backup(f.root,join(f.root,'archive'));await restore(join(f.root,'archive'),join(f.root,'restored'));
  const store=new Store(join(f.root,'restored/data'));
  try{
    for(const note of notes)expect(store.get('continuation_snapshot',note.id)).toEqual(note);
    expect(store.get<CodeVersion>('version',versions[0].id).hash).toBe(versions[0].hash);
    expect(store.all<any>('goal_grant').every(grant=>Boolean(grant.revokedAt))).toBe(true);
    expect(store.get<WorkGoal>('work_goal',g.id).runIds).toHaveLength(2);
  }finally{store.close();}
});

it('pauses a crashed running Goal on reopen without automatically starting its next step',async()=>{
  const f=await fixture(),g=f.goals.create(f.task.id,f.owner,f.config);f.goals.authorize(g.id,f.owner);
  await f.close();
  const offline=new Store(join(f.root,'data'));
  offline.put('work_goal',{...offline.get<WorkGoal>('work_goal',g.id),state:'running',pauseRequested:false});offline.close();
  const engine=createMockHostEngine(f.root,()=>{throw Error('重开不能启动Agent');}),auth=new Auth(engine.store),collab=new Collab(engine,auth),goals=new Goals(collab);
  cleanups.push(async()=>{goals.close();await engine.shutdown();});
  expect(goals.get(g.id,f.owner)).toMatchObject({state:'paused',pauseRequested:true});
  expect(engine.store.all<any>('goal_grant').every(x=>Boolean(x.revokedAt))).toBe(true);
  expect(engine.store.all('run')).toHaveLength(0);
});

it('retains the original total count when a clearly failed step is manually retried under fresh authorization',async()=>{
  const f=await fixture(async(_ctx,n)=>{if(n===1)throw Error('模拟明确失败');},false),g=f.run();
  await until(()=>f.goals.get(g.id,f.owner).state==='paused'&&!f.engine.active);
  expect(()=>f.goals.retryEndedStep(g.id,f.owner)).toThrow();
  f.goals.authorize(g.id,f.owner);f.goals.retryEndedStep(g.id,f.owner);
  await until(()=>f.goals.get(g.id,f.owner).state==='ready');
  expect(f.goals.get(g.id,f.owner).runIds).toHaveLength(3);expect(f.inputs).toHaveLength(3);
  expect(f.notes.list(f.task.id,f.owner).items.some(x=>x.snapshot.completed.includes('failed'))).toBe(true);
});

it('does not skip an unfinished transitive prerequisite merely because its direct successor was marked done',async()=>{
  const f=await fixture(),a=f.work.create(f.project.id,f.owner,{clientId:id(),title:'先核对原始事实'});
  const b=f.work.create(f.project.id,f.owner,{clientId:id(),title:'编写提纲',prerequisiteIds:[a.id]});
  f.work.update(b.id,f.owner,{revision:b.revision,state:'done'});
  f.work.create(f.project.id,f.owner,{clientId:id(),title:'正式文稿',taskIds:[f.task.id],prerequisiteIds:[b.id]});
  const g=f.goals.create(f.task.id,f.owner,f.config);
  expect(()=>f.goals.authorize(g.id,f.owner)).toThrow('先核对原始事实');expect(f.inputs).toHaveLength(0);
});

it('revokes further steps when an owner reopens a prerequisite during the active step',async()=>{
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  const f=await fixture(async(_ctx,index)=>{if(index===1)await gate;});
  const before=f.work.create(f.project.id,f.owner,{clientId:id(),title:'先确认资料'});
  const done=f.work.update(before.id,f.owner,{revision:before.revision,state:'done'});
  f.work.create(f.project.id,f.owner,{clientId:id(),title:'继续主线',taskIds:[f.task.id],prerequisiteIds:[before.id]});
  const g=f.run();
  try{
    await until(()=>f.inputs.length===1);
    f.work.update(before.id,f.owner,{revision:done.revision,state:'todo'});
    expect(f.goals.get(g.id,f.owner).state).toBe('paused');
    expect(f.goals.list(f.task.id,f.owner)[0].grants.every(grant=>!grant.valid)).toBe(true);
  }finally{release();}
  await until(()=>!f.engine.active);
  expect(f.inputs).toHaveLength(1);expect(f.engine.detail(f.task.id).task.adoptedVersionId).toBeUndefined();
});

it('requires the reviewer owner to authorize the same exact handoff scope separately',async()=>{
  const f=await fixture(undefined,false),member=f.collab.acceptInvite(f.collab.createInvite(f.project.id,f.owner).token,undefined,'独立审阅所有者','test-only-password').user.id;
  const connection=f.engine.store.get<any>('agent_connection','agent-connection-hermes');f.engine.store.put('agent_connection',{...connection,ownerId:member});
  const g=f.goals.create(f.task.id,f.owner,f.config);f.goals.authorize(g.id,f.owner);
  expect(()=>f.goals.start(g.id,f.owner)).toThrow('授权');expect(f.inputs).toHaveLength(0);
  f.goals.authorize(g.id,member);f.goals.start(g.id,f.owner);
  await until(()=>f.goals.get(g.id,f.owner).state==='ready');
  const runs=f.engine.store.all<Run>('run');expect(runs.find(run=>run.role==='review')?.confirmedById).toBe(member);
  expect(runs.every(run=>Boolean(run.continuationId))).toBe(true);
});
