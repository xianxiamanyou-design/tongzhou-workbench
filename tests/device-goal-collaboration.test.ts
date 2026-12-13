import {afterEach,expect,it,vi} from 'vitest';
import {mkdtemp,mkdir,rm,readFile,writeFile,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:net';
import {Engine} from '../apps/server/src/engine.js';
import {Auth} from '../apps/server/src/auth.js';
import {Collab} from '../apps/server/src/collab.js';
import {createApp} from '../apps/server/src/app.js';
import {DeviceClient} from '../apps/worker/src/device-client.js';
import {DeviceApprovalStore} from '../apps/worker/src/device-approval-store.js';
import {DeviceBindingResolver} from '../apps/worker/src/device-binding.js';
import {DeviceDocumentRunner} from '../apps/worker/src/device-document-runner.js';
import {openDeviceJournal} from '../apps/worker/src/device-journal-file.js';
import {LocalWorkspaceStore} from '../apps/worker/src/local-workspace.js';
import type {AgentDriver} from '../apps/worker/src/drivers.js';
import type {RuntimeContext} from '../apps/worker/src/connectors.js';
import type {AgentConnection,WorkGoal,Run} from '../packages/contracts/src/index.js';
import {deviceDocumentTaskSchema,type DeviceDocumentTask} from '../packages/contracts/src/device-task.js';
import {fileHash} from '../apps/server/src/files.js';

const originalText='# 合成原稿\n普通聊天不调用AI，AI工作须在授权范围内执行。';
const developedText='# 合成整理稿\n普通聊天不调用AI。\nAI工作按准确授权执行，成果等待本人验收。';
const documentPath='稿件 中文.md';
const wait=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms));
const cleanups:(()=>Promise<void>)[]=[];
afterEach(async()=>{for(const close of cleanups.splice(0).reverse())await close();});
async function freePort(){
 const server=createServer();await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 const port=(server.address() as {port:number}).port;
 await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));return port;
}
async function until<T>(read:()=>T|Promise<T>,accept:(value:T)=>boolean,timeout=7000){
 const deadline=Date.now()+timeout;
 for(;;){const value=await read();if(accept(value))return value;if(Date.now()>deadline)throw Error('合成设备Goal未达到预期状态');await wait(10);}
}
function goalPacket(packet:DeviceDocumentTask){
 expect(packet.protocolVersion).toBe(3);
 if(packet.protocolVersion!==3)throw Error('预期显式设备Goal协议');return packet;
}

/** Real HTTP, real per-device grants/journal and original Engine. Only the
 * vendor driver is synthetic; no native executable or model is invoked. */
async function fixture(options:{optIn?:boolean;maxStepDurationMs?:number;workspace?:boolean;effort?:'low'}={}){
 const root=await mkdtemp(join(await realpath(tmpdir()),'tzgoal-'));
 const engine=new Engine(join(root,'service'),()=>{throw Error('设备Goal不得回退本机Agent工厂');},true);
 let closed=false,closeApp:(()=>Promise<void>)|undefined,closeStore:(()=>void)|undefined,closeJournal:(()=>void)|undefined,stopRunner:(()=>void)|undefined;
 const close=async()=>{
  if(closed)return;closed=true;stopRunner?.();await closeApp?.();await engine.shutdown();
  closeJournal?.();closeStore?.();await rm(root,{recursive:true,force:true});
 };
 cleanups.push(close);
 const auth=new Auth(engine.store),owner=auth.bootstrap(auth.prepareBootstrap()!,'设备接力合成负责人','test-only-password');
 const collab=new Collab(engine,auth),project=collab.createProject(owner.user.id,{name:'两步文稿设备接力'});
 const port=await freePort(),app=await createApp(engine,port),origin=`http://127.0.0.1:${port}`;
 closeApp=()=>app.close();
 await app.listen({port,host:'127.0.0.1'});
 const web=(path:string,body?:Record<string,unknown>)=>app.inject({
  url:'/api'+path,method:body===undefined?'GET':'POST',
  headers:{host:`127.0.0.1:${port}`,cookie:`relay_session=${owner.token}`,'x-relay-csrf':owner.csrf},payload:body,
 });
 const pair=async(name:string)=>{
  const ticket=(await web('/devices/pairings',{})).json(),client=new DeviceClient(origin);
  const claim=await client.claim(ticket.pairingToken,{name,platform:'darwin',arch:'arm64',clientVersion:'0.3.0-test',protocolVersion:1});
  const approved=await web(`/devices/${claim.deviceId}/approve`,{code:claim.confirmationCode});
  expect(approved.statusCode,approved.body).toBe(200);await client.heartbeat();return {client,claim};
 };
 const {client,claim}=await pair('零模型接力设备');
 const privateRoot=join(root,'device');
 const store=new DeviceApprovalStore(privateRoot,origin,claim.deviceId,owner.user.id);
 closeStore=()=>store.close();
 const policyFingerprint='b'.repeat(64),runtimeFingerprint='c'.repeat(64);
 const goalPolicy={protocolVersion:3 as const,maxSteps:2 as const,maxMinutes:1,maxStepDurationMs:options.maxStepDurationMs??10000};
 const register=async(agent:'codex'|'hermes',targetClient=client,approvalStore=store)=>{
  const connection=await targetClient.registerConnection({localConnectionId:randomUUID(),agent,name:`合成 ${agent}`});
  const challenge=await targetClient.beginInspection(connection.connectionId,connection.configVersion);
  await targetClient.reportInspection({
   inspectionId:challenge.inspectionId,connectionId:connection.connectionId,configVersion:connection.configVersion,
   ...(options.optIn===false?{}:{goalProtocolVersion:3}),
   version:'synthetic-v3',adapterVersion:'synthetic-driver',policyFingerprint,runtimeFingerprint,
   checks:{installed:true,authenticated:true,protocol:true,controlledTools:true,stop:true,reconcile:true},
   models:[{id:`synthetic-${agent}`,name:`合成 ${agent} 模型`,supportedReasoningEfforts:['low']}],
  });
  const saved=approvalStore.grant({
   connectionId:connection.connectionId,deviceId:connection.deviceId,ownerId:owner.user.id,agent,
   model:`synthetic-${agent}`,effort:options.effort,configVersion:connection.configVersion,policyFingerprint,runtimeFingerprint,
   inspectionVersion:'synthetic-v3',expiresAt:new Date(Date.now()+3600000).toISOString(),
   ...(options.optIn===false?{}:{goalPolicy}),
  },0);
  await targetClient.grantConnection({
   connectionId:connection.connectionId,approvalId:saved.binding.approvalId,configVersion:connection.configVersion,
   policyFingerprint,model:saved.binding.model,effort:options.effort,expiresAt:saved.binding.expiresAt,
   ...(options.optIn===false?{}:{goalPolicy}),
  });
  const authorized=await web(`/connections/${connection.connectionId}/update`,{projectIds:[project.id]});
  expect(authorized.statusCode,authorized.body).toBe(200);return connection;
 };
 const developer=await register('codex'),reviewer=await register('hermes');
 const original=join(root,'原件 空格'),copies=join(root,'副本 根'),workspaceRoot=join(root,'目录登记');
 for(const directory of [original,copies,workspaceRoot])await mkdir(directory,{mode:0o700});
 await writeFile(join(original,documentPath),originalText,{mode:0o600});
 const workspaces=new LocalWorkspaceStore(workspaceRoot,{ownerId:owner.user.id,deviceId:claim.deviceId});
 const task=engine.createTask({
  title:'两步整理和准确审阅',kind:'document',goal:'只整理合成文稿，并由另一Agent只读审阅准确新版本',
  criteria:'不扩大范围，不采纳，不写回原件',developer:'codex',reviewer:'hermes',
 },project.id,owner.user.id);
 engine.store.put('task',{...task,developerConnectionId:developer.connectionId,reviewerConnectionId:reviewer.connectionId});
 let baseVersionId:string|undefined;
 if(options.workspace!==false){
  const binding=workspaces.register({originalDirectory:original,copyRoot:copies,files:[{path:documentPath,writable:true}]});
  const snapshot=workspaces.registrationSnapshot(binding.bindingId);
  await client.registerWorkspace({binding:snapshot.binding,snapshot:snapshot.snapshot});
  const bound=await web(`/tasks/${task.id}/local-workspace`,{bindingId:binding.bindingId,documentPath});
  expect(bound.statusCode,bound.body).toBe(200);baseVersionId=bound.json().versionId;
 }
 const plan=await web(`/tasks/${task.id}/plans`,{content:'先整理选定文稿，再只读审阅准确新版本。共两步，结束后等待本人验收。'});
 expect(plan.statusCode,plan.body).toBe(200);
 expect((await web(`/plans/${plan.json().id}/approve`,{})).statusCode).toBe(200);
 const config={clientId:randomUUID(),planVersionId:plan.json().id,baseVersionId,
  developer:{connectionId:developer.connectionId,model:'synthetic-codex'},
  reviewer:{connectionId:reviewer.connectionId,model:'synthetic-hermes'},
  maxSteps:2,maxMinutes:1,allowTests:false,allowRevision:false,continuityVersion:1};
 const inputs:RuntimeContext[]=[];
 const start=vi.fn(async(ctx:RuntimeContext)=>{
  inputs.push(ctx);ctx.event('effective_model',ctx.model!);
  if(ctx.effort)ctx.event('effective_effort',ctx.effort);
  await ctx.session(`SYNTHETIC-${inputs.length}`,undefined,ctx.model);
  if(ctx.role==='review'){
   expect(await ctx.tool({action:'read',path:'document.md'})).toMatchObject({content:developedText});
   await expect(ctx.tool({action:'write',path:'document.md',content:'不得写入的审阅修改'})).rejects.toThrow('文件不在固定任务范围');
   return {output:'【合成只读审阅】\nGOAL_REVIEW:{"needsRevision":false,"issues":[]}',stopped:false};
  }
  expect(ctx.role).toBe('develop');
  await ctx.tool({action:'write',path:'document.md',content:developedText});
  return {output:'【合成整理完成】',stopped:false};
 });
 const cancel=vi.fn(async()=>{});
 const drivers=new Map(['codex','hermes'].map(agent=>[agent,{
  id:agent,inspect:async()=>({version:'synthetic-v3',available:true,protocol:true}),
  prepare:async()=>({model:`synthetic-${agent}`,effort:options.effort,controlledTools:true,verificationFingerprint:runtimeFingerprint}),
  runtime:()=>({start,cancel,close:()=>{}}),
 } as unknown as AgentDriver]));
 const resolver=new DeviceBindingResolver(privateRoot,id=>store.read(id),agent=>drivers.get(agent)!,workspaces);
 let journal=openDeviceJournal(privateRoot);
 closeJournal=()=>journal.close();
 const makeRunner=(transportClient=client)=>new DeviceDocumentRunner(transportClient,journal.journal,packet=>resolver.resolve(packet));
 let runner=makeRunner();
 stopRunner=()=>runner.stop();
 const begin=async(raw:Record<string,unknown>=config)=>{
  const created=await web(`/tasks/${task.id}/goals`,raw);expect(created.statusCode,created.body).toBe(200);
  const goal=created.json() as WorkGoal;
  const authorized=await web(`/goals/${goal.id}/authorize`,{});expect(authorized.statusCode,authorized.body).toBe(200);
  const started=await web(`/goals/${goal.id}/start`,{});expect(started.statusCode,started.body).toBe(200);return goal;
 };
 const delivery=async()=>goalPacket((await until(()=>client.pollTask(),value=>value!==null))!.packet);
 const goal=(id:string)=>engine.store.get<WorkGoal>('work_goal',id);
 return {root,engine,app,origin,owner,project,client,claim,web,store,developer,reviewer,workspaces,baseVersionId,
  original,copies,task,config,start,cancel,inputs,begin,delivery,goal,makeRunner,pair,register,
  get journal(){return journal;},get runner(){return runner;},
  reopen(){journal.close();journal=openDeviceJournal(privateRoot);runner=makeRunner();},
  close,
 };
}

it('runs a real HTTP two-step device Goal across durable journal reopen, exact new-version review and unchanged original/adoption',async()=>{
 const f=await fixture({effort:'low'});
 try{
  expect(f.engine.store.all('run')).toHaveLength(0);
  const goal=await f.begin(),first=await f.delivery();
  expect(goal.developer.effort).toBe('low');expect(goal.reviewer?.effort).toBe('low');
  expect(first.effort).toBe('low');
  expect(first.goal).toMatchObject({id:goal.id,scopeHash:goal.scopeHash,step:1,maxSteps:2});
  expect(first.parentVersionId).toBe(f.baseVersionId);expect(first.input).toContain(first.goal.continuationHash);
  expect(JSON.stringify(first)).not.toContain(f.original);
  expect((await f.web(`/goals/${goal.id}/start`,{})).statusCode).toBe(200);
  expect(await f.runner.run(first)).toMatchObject({state:'completed',duplicate:false});
  await until(()=>f.engine.store.get<Run>('run',first.runId).state,state=>state==='succeeded');
  const generated=f.engine.detail(f.task.id).versions.find(version=>version.runId===first.runId)!;
  expect(generated.files[0].content).toBe(developedText);expect(generated.parentId).toBe(f.baseVersionId);
  expect(fileHash(generated.files)).toBe(generated.hash);
  const copy=f.workspaces.listCopies()[0],copyDirectory=f.workspaces.localDirectory(copy.copyId);
  expect(await readFile(join(copyDirectory,documentPath),'utf8')).toBe(developedText);
  f.reopen();
  expect(await f.runner.run(first)).toEqual({state:'completed',duplicate:true});
  const second=await f.delivery();
  expect(second.goal).toMatchObject({id:goal.id,scopeHash:goal.scopeHash,step:2,maxSteps:2});
  expect(second.effort).toBe('low');
  expect(second.parentVersionId).toBe(generated.id);
  expect(second.files.find(file=>file.path==='document.md')?.content).toBe(developedText);
  expect(second.files.every(file=>!file.writable)).toBe(true);
  expect(second.input).toContain(second.goal.continuationHash);
  expect(await f.runner.run(second)).toMatchObject({state:'completed',duplicate:false});
  await until(()=>f.goal(goal.id).state,state=>state==='ready');
  const runs=f.goal(goal.id).runIds.map(id=>f.engine.store.get<Run>('run',id));
  expect(runs.map(run=>[run.role,run.connectionId,run.state])).toEqual([
   ['develop',f.developer.connectionId,'succeeded'],['review',f.reviewer.connectionId,'succeeded'],
  ]);
  expect(f.engine.detail(f.task.id).reviews[0].versionId).toBe(generated.id);
  expect(f.engine.detail(f.task.id).task.adoptedVersionId).toBeUndefined();
  expect(await readFile(join(f.original,documentPath),'utf8')).toBe(originalText);
  expect(await readFile(join(copyDirectory,documentPath),'utf8')).toBe(developedText);
  expect(f.workspaces.listCopies()).toHaveLength(1);
  expect(await f.client.pollTask()).toBeNull();expect(f.start).toHaveBeenCalledTimes(2);
  const replay={...first,runId:randomUUID(),requestId:randomUUID(),authorizationId:randomUUID()};
  await expect(f.runner.run(replay)).rejects.toThrow('同一步不能替换');
  expect(f.start).toHaveBeenCalledTimes(2);expect(f.journal.journal.hasUnresolved()).toBe(false);
 }finally{await f.close();}
},20000);

it('keeps old per-task permissions closed to device Goal and makes no request or runtime',async()=>{
 const f=await fixture({optIn:false});
 try{
  const result=await f.web(`/tasks/${f.task.id}/goals`,f.config);
  expect(result.statusCode).toBeGreaterThanOrEqual(400);
  for(const kind of ['work_goal','goal_grant','execution_request','run'])expect(f.engine.store.all(kind)).toHaveLength(0);
  expect(f.start).not.toHaveBeenCalled();expect(await readFile(join(f.original,documentPath),'utf8')).toBe(originalText);
 }finally{await f.close();}
});

it('does not accept two device identities as a single locally approved two-step Goal',async()=>{
 const f=await fixture({workspace:false});let otherStore:DeviceApprovalStore|undefined;
 try{
  const other=await f.pair('另一台合成设备');
  otherStore=new DeviceApprovalStore(join(f.root,'other-device'),f.origin,other.claim.deviceId,f.owner.user.id);
  const reviewer=await f.register('hermes',other.client,otherStore);
  const result=await f.web(`/tasks/${f.task.id}/goals`,{...f.config,reviewer:{connectionId:reviewer.connectionId,model:'synthetic-hermes'}});
  expect(result.statusCode).toBeGreaterThanOrEqual(400);expect(f.engine.store.all('work_goal')).toHaveLength(0);
  expect(f.engine.store.all('run')).toHaveLength(0);expect(f.start).not.toHaveBeenCalled();
 }finally{otherStore?.close();await f.close();}
});

it.each(['revoke','config'] as const)('does not launch the second Agent when its %s changes after first-step completion',async(change)=>{
 const f=await fixture();
 try{
  const goal=await f.begin(),first=await f.delivery();await f.runner.run(first);
  await until(()=>f.engine.store.get<Run>('run',first.runId).state,state=>state==='succeeded');
  const generated=f.engine.detail(f.task.id).versions.find(version=>version.runId===first.runId)!;
  const second=await f.delivery();
  if(change==='revoke'){
   const response=await f.web(`/connections/${f.reviewer.connectionId}/update`,{state:'disabled'});
   expect(response.statusCode,response.body).toBe(200);
  }else{
   const connection=f.engine.store.get<AgentConnection>('agent_connection',f.reviewer.connectionId);
   f.engine.store.put('agent_connection',{...connection,configVersion:(connection.configVersion??1)+1});
   f.engine.bus.emit('authorization-changed');
  }
  await expect(f.runner.run(second)).rejects.toThrow();
  await until(()=>f.goal(goal.id).state,state=>state==='paused');
  expect(f.start).toHaveBeenCalledTimes(1);expect(f.engine.detail(f.task.id).reviews).toHaveLength(0);
  expect(f.engine.detail(f.task.id).versions.find(version=>version.id===generated.id)?.hash).toBe(generated.hash);
  expect(f.engine.detail(f.task.id).task.adoptedVersionId).toBeUndefined();
  expect(await readFile(join(f.original,documentPath),'utf8')).toBe(originalText);
 }finally{await f.close();}
});

it('losing the accepted finish response keeps the local step unknown and never starts the second Agent, including after reopen',async()=>{
 const f=await fixture();let acceptedFinish=0;
 try{
  const goal=await f.begin(),first=await f.delivery();
  const transport:typeof fetch=async(url,init)=>{
   const response=await fetch(url,init);
   const body=init?.body?JSON.parse(String(init.body)):undefined;
   if(body?.command?.kind==='finish'){
    expect(response.ok).toBe(true);await response.arrayBuffer();acceptedFinish++;
    throw Error('合成故障：服务器已收finish，回执在传输途中丢失');
   }
   return response;
  };
  const client=new DeviceClient(f.origin,f.client.credentialForLocalStorage(),transport);
  await expect(f.makeRunner(client).run(first)).rejects.toThrow('状态待核实');
  expect(acceptedFinish).toBe(1);expect(f.journal.journal.get(first.runId)?.state).toBe('unknown');
  f.reopen();
  expect(await f.runner.run(first)).toEqual({state:'unknown',duplicate:true});
  f.engine.bus.emit('run-settled',first.runId);f.engine.bus.emit('run-settled',first.runId);
  const second=await f.delivery();
  expect(second.goal.step).toBe(2);
  await expect(f.runner.run(second)).rejects.toThrow('开发步骤尚未取得完整本机回执');
  expect(f.start).toHaveBeenCalledTimes(1);
  const secondRun=f.engine.store.get<Run>('run',second.runId);
  expect(secondRun.externalSessionId).toBeUndefined();
  expect(f.journal.journal.get(second.runId)).toBeUndefined();
  expect(f.engine.detail(f.task.id).reviews).toHaveLength(0);
  expect(await readFile(join(f.original,documentPath),'utf8')).toBe(originalText);
 }finally{await f.close();}
});

it('the local single-step deadline cancels an unresponsive synthetic runtime without launching a review or retry',async()=>{
 const f=await fixture({maxStepDurationMs:1000});let finish!:(value:{output:string;stopped:boolean})=>void;
 f.start.mockImplementation(async(ctx)=>{
  ctx.event('effective_model',ctx.model!);
  return await new Promise(resolve=>{finish=resolve;});
 });
 f.cancel.mockImplementation(async()=>{finish?.({output:'合成停止响应',stopped:true});});
 try{
  const goal=await f.begin(),first=await f.delivery();
  expect(first.maxDurationMs).toBeLessThanOrEqual(1000);
  await expect(f.runner.run(first)).rejects.toThrow('状态待核实');
  expect(f.cancel).toHaveBeenCalled();expect(f.journal.journal.get(first.runId)?.state).toBe('unknown');
  await until(()=>f.goal(goal.id).state,state=>state==='paused');
  expect(f.goal(goal.id).runIds).toEqual([first.runId]);expect(await f.client.pollTask()).toBeNull();
  expect(f.start).toHaveBeenCalledTimes(1);expect(f.engine.detail(f.task.id).reviews).toHaveLength(0);
  expect(await readFile(join(f.original,documentPath),'utf8')).toBe(originalText);
 }finally{finish?.({output:'合成关闭',stopped:true});await f.close();}
},15000);

it('rejects an expired cumulative Goal deadline at the local journal before any driver call',async()=>{
 const f=await fixture();
 try{
  await f.begin();const packet=await f.delivery();
  const now=Date.now(),expired=deviceDocumentTaskSchema.parse({...packet,
   expiresAt:new Date(now-1).toISOString(),
   goal:{...packet.goal,startedAt:new Date(now-60001).toISOString(),deadline:new Date(now-1).toISOString()},
  });
  await expect(f.runner.run(expired)).rejects.toThrow('过期');
  expect(f.start).not.toHaveBeenCalled();expect(f.journal.journal.get(packet.runId)).toBeUndefined();
 }finally{await f.close();}
});
