import {afterEach,describe,expect,it} from 'vitest';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';
import {Engine} from '../apps/server/src/engine.js';
import {Auth} from '../apps/server/src/auth.js';
import {Collab} from '../apps/server/src/collab.js';
import {AgentGateway} from '../apps/server/src/agent-gateway.js';
import {agentMcp} from '../apps/server/src/agent-mcp.js';
import {id,now} from '../apps/server/src/store.js';
import {backup,restore} from '../scripts/backup.js';
import {AGENT_GATEWAY_SCOPES} from '../packages/contracts/src/agent-gateway.js';
const cleanup:(()=>Promise<void>)[]=[];
afterEach(async()=>{for(const dispose of cleanup.splice(0).reverse())await dispose();});
async function fixture(){
 const root=await mkdtemp(join(tmpdir(),'tongzhou-work-scope-')),engine=new Engine(join(root,'data'),()=>{throw Error('禁止模型');},true),auth=new Auth(engine.store);
 auth.bootstrap(auth.prepareBootstrap()!,'范围测试','fixture-password-long');const collab=new Collab(engine,auth);let time=Date.now();const gateway=new AgentGateway(engine,collab,()=>time);
 const project=collab.createProject('local-owner',{name:'合成共享项目',visibility:'shared'});
 const task=engine.createTask({title:'固定工作',goal:'只读取已选资料',criteria:'不扩权',kind:'document',developer:'codex',reviewer:'hermes'},project.id);
 const selected=collab.createSource(project.id,'local-owner',{name:'选中.md',content:'SELECTED_INPUT',origin:'manual'}),hidden=collab.createSource(project.id,'local-owner',{name:'未选.md',content:'HIDDEN_INPUT',origin:'manual'});
 engine.store.put('task',{...task,sourceIds:[selected.id]});
 const enroll=(owner='local-owner',extra={})=>{const ticket=gateway.prepare(owner,{name:'本机客户端',agentLabel:'合成无模型',projectIds:[],projectScope:'all-accessible',dataAccess:'task',scopes:[...AGENT_GATEWAY_SCOPES],...extra}),secret=randomBytes(32).toString('hex');const connection=gateway.claim({enrollmentId:ticket.enrollmentId,token:ticket.token,clientId:id(),clientSecret:secret,platform:'darwin'}).connection;return {connection,principal:gateway.authenticate(secret),secret,ticket};};
 const assign=(connectionId:string,owner='local-owner',operation='document')=>gateway.assign(owner,{connectionId,taskId:task.id,taskInputHash:gateway.overview(owner).tasks.find(t=>t.id===task.id)!.inputHash,operation,instruction:'处理选定资料',requestId:id()});
 let closed=false;const close=async()=>{if(!closed){closed=true;await engine.shutdown();}};
 cleanup.push(async()=>{if(!closed)expect(engine.store.all('run')).toHaveLength(0);await close();await rm(root,{recursive:true,force:true});});
 return {root,engine,auth,collab,gateway,project,task,selected,hidden,enroll,assign,close,advance:()=>{time+=16*60_000;}};
}
describe('项目可用性与每次工作资料分开',()=>{
 it('现在和未来可用项目自动出现，但任意项目/版本/交班正文始终不可读',async()=>{
  const f=await fixture(),c=f.enroll(),future=f.collab.createProject('local-owner',{name:'后来新建',visibility:'private'});
  expect(f.gateway.projects(c.principal).map(p=>p.id)).toContain(future.id);
  expect(()=>f.gateway.readProject(c.principal,f.project.id)).toThrow('本次工作');
  expect(()=>f.gateway.readVersion(c.principal,f.task.id,id())).toThrow('本次工作');
  expect(()=>f.gateway.continuations(c.principal,f.task.id)).toThrow('本次工作');
  const job=f.assign(c.connection.id),claim=f.gateway.claimJob(c.principal,job.id,{requestId:id()});
  expect(claim.input.sources.map(s=>s.id)).toEqual([f.selected.id]);expect(JSON.stringify(claim)).not.toContain('HIDDEN_INPUT');
  f.engine.store.put('task',{...f.task,sourceIds:[f.hidden.id]});
  expect(f.gateway.readContext(c.principal,job.id,claim.leaseId).input).toEqual(claim.input);
  expect(()=>f.gateway.readContext(c.principal,job.id,id())).toThrow();
  expect(f.gateway.identity(c.principal).features.taskContinuity).toBe(0);
 });
 it('交付预览后资料变化必须重新确认，已派发的资料保持固定',async()=>{
  const f=await fixture(),c=f.enroll(),preview=f.gateway.overview('local-owner').tasks.find(t=>t.id===f.task.id)!;
  const body={connectionId:c.connection.id,taskId:f.task.id,taskInputHash:preview.inputHash,instruction:'按预览资料处理',requestId:id()};
  f.engine.store.put('task',{...f.task,sourceIds:[f.hidden.id]});
  expect(()=>f.gateway.assign('local-owner',body)).toThrow('重新预览');
  expect(f.engine.store.all('agent_gateway_job')).toHaveLength(0);
 });
 it('只读成员可交付阅读并重复核对结果，不能提交文稿或得到写入许可',async()=>{
  const f=await fixture(),member=f.collab.acceptInvite(f.collab.createInvite(f.project.id,'local-owner').token,undefined,'阅读者','reader-password-long').user,c=f.enroll(member.id);
  expect(()=>f.assign(c.connection.id,member.id)).toThrow();
  const job=f.assign(c.connection.id,member.id,'read'),claim=f.gateway.claimJob(c.principal,job.id,{requestId:id()}),body={leaseId:claim.leaseId,requestId:id(),summary:'合成外部阅读报告'};
  expect(()=>f.gateway.submit(c.principal,job.id,{leaseId:claim.leaseId,submissionId:id(),content:'试图写入',summary:'越权'})).toThrow();
  const done=f.gateway.completeReading(c.principal,job.id,body);expect(done.job.state).toBe('completed');expect(f.gateway.completeReading(c.principal,job.id,body)).toEqual(done);
  expect(()=>f.gateway.resolveJob(member.id,job.id,{confirmedStopped:true})).toThrow('仅未领取');
  expect(()=>f.gateway.completeReading(c.principal,job.id,{...body,summary:'另一报告'})).toThrow();
  expect(f.gateway.job(c.principal,job.id).job.readReport).toEqual({summary:body.summary,source:'external-agent'});expect(f.engine.store.all('version')).toHaveLength(0);
 });
 it.each(['pending','unknown'])('只读成员可核实关闭自己的 %s 工作，其他人不能关闭且不会自动重发',async state=>{
  const f=await fixture(),member=f.collab.acceptInvite(f.collab.createInvite(f.project.id,'local-owner').token,undefined,'阅读者','reader-password-long').user,c=f.enroll(member.id);
  const job=f.assign(c.connection.id,member.id,'read'),claimRequest={requestId:id()};
  let leaseId:string|undefined;
  if(state==='unknown'){
   leaseId=f.gateway.claimJob(c.principal,job.id,claimRequest).leaseId;
   expect(()=>f.gateway.resolveJob(member.id,job.id,{confirmedStopped:true})).toThrow('仅未领取');
   f.advance();expect(f.gateway.job(c.principal,job.id).job.state).toBe('unknown');
   expect(f.gateway.revoke(member.id,c.connection.id).state).toBe('revoked');
  }
  expect(()=>f.gateway.resolveJob(member.id,job.id,{confirmedStopped:false})).toThrow();
  expect(()=>f.gateway.resolveJob('local-owner',job.id,{confirmedStopped:true})).toThrow();
  expect(f.gateway.resolveJob(member.id,job.id,{confirmedStopped:true}).state).toBe('cancelled');
  expect(()=>f.gateway.claimJob(c.principal,job.id,claimRequest)).toThrow();
  if(leaseId){
   expect(()=>f.gateway.readContext(c.principal,job.id,leaseId!)).toThrow();
   expect(()=>f.gateway.completeReading(c.principal,job.id,{leaseId,requestId:id(),summary:'晚到报告'})).toThrow();
  }
  expect(()=>f.assign(c.connection.id,member.id,'document')).toThrow();
  expect(f.engine.store.all('agent_gateway_job')).toHaveLength(1);
  expect(f.engine.store.all('agent_gateway_proposal')).toHaveLength(0);expect(f.engine.store.all('version')).toHaveLength(0);expect(f.engine.store.all('work_access')).toHaveLength(0);
  const owner=f.enroll();expect(f.assign(owner.connection.id).state).toBe('pending');
 });
 it.each(['pending','unknown'])('写权限撤回后本人仍可核实关闭 %s 写工作，但不能读取、提交或再次写入',async state=>{
  const f=await fixture(),member=f.collab.acceptInvite(f.collab.createInvite(f.project.id,'local-owner').token,undefined,'工作者','writer-password-long').user,m=f.engine.store.all<any>('membership').find(m=>m.userId===member.id)!;
  const access={id:`work-access:${f.project.id}`,projectId:f.project.id,revision:1,writers:[{userId:member.id,membershipId:m.id}],updatedAt:now()};
  f.engine.store.put('work_access',access);
  const c=f.enroll(member.id),job=f.assign(c.connection.id,member.id),lease=state==='unknown'?f.gateway.claimJob(c.principal,job.id,{requestId:id()}):undefined;
  f.engine.store.put('work_access',{...access,revision:2,writers:[]});
  if(lease){
   expect(()=>f.gateway.readContext(c.principal,job.id,lease.leaseId)).toThrow();
   expect(()=>f.gateway.submit(c.principal,job.id,{leaseId:lease.leaseId,submissionId:id(),content:'晚到文稿',summary:'不可提交'})).toThrow();
   f.advance();expect(f.gateway.overview(member.id).jobs.find(j=>j.id===job.id)!.state).toBe('unknown');
  }
  expect(()=>f.gateway.resolveJob('local-owner',job.id,{confirmedStopped:true})).toThrow();
  expect(f.gateway.resolveJob(member.id,job.id,{confirmedStopped:true}).state).toBe('cancelled');
  expect(()=>f.gateway.claimJob(c.principal,job.id,{requestId:id()})).toThrow();
  expect(()=>f.assign(c.connection.id,member.id)).toThrow();
  expect(f.engine.store.get<any>('work_access',access.id)).toMatchObject({revision:2,writers:[]});
  expect(f.engine.store.all('agent_gateway_job')).toHaveLength(1);expect(f.engine.store.all('agent_gateway_proposal')).toHaveLength(0);expect(f.engine.store.all('version')).toHaveLength(0);
  const owner=f.enroll();expect(f.assign(owner.connection.id).state).toBe('pending');
 });
 it.each(['left','disabled','archived','task-deleted'])('%s 后不能借核实关闭接口绕过现有访问边界',async boundary=>{
  const f=await fixture(),member=f.collab.acceptInvite(f.collab.createInvite(f.project.id,'local-owner').token,undefined,'阅读者','reader-password-long').user,c=f.enroll(member.id),job=f.assign(c.connection.id,member.id,'read');
  if(boundary==='left')f.engine.store.delete('membership',f.engine.store.all<any>('membership').find(m=>m.userId===member.id)!.id);
  if(boundary==='disabled')f.engine.store.put('user',{...f.engine.store.get<any>('user',member.id),disabledAt:now()});
  if(boundary==='archived')f.engine.store.put('project_management',{id:`project-management:${f.project.id}`,projectId:f.project.id,revision:1,archived:true,deleted:false});
  if(boundary==='task-deleted')f.engine.store.put('task_management',{id:`task-management:${f.task.id}`,taskId:f.task.id,deleted:true});
  expect(()=>f.gateway.resolveJob(member.id,job.id,{confirmedStopped:true})).toThrow();
  expect(f.engine.store.get<any>('agent_gateway_job',job.id).state).toBe('pending');
 });
 it.each(['leave','rejoin','writer-revision','revoke','password','timeout','restart'])('%s 后不能继续读取或提交原工作的资料',async change=>{
  const f=await fixture(),member=f.collab.acceptInvite(f.collab.createInvite(f.project.id,'local-owner').token,undefined,'工作者','writer-password-long').user,m=f.engine.store.all<any>('membership').find(m=>m.userId===member.id)!;
  f.engine.store.put('work_access',{id:`work-access:${f.project.id}`,projectId:f.project.id,revision:1,writers:[{userId:member.id,membershipId:m.id}],updatedAt:now()});
  const c=f.enroll(member.id),job=f.assign(c.connection.id,member.id),claim=f.gateway.claimJob(c.principal,job.id,{requestId:id()});
  if(change==='leave'||change==='rejoin'){f.engine.store.delete('membership',m.id);if(change==='rejoin')f.engine.store.put('membership',{...m,id:id()});}
  if(change==='writer-revision')f.engine.store.put('work_access',{...f.engine.store.get<any>('work_access',`work-access:${f.project.id}`),revision:2});
  if(change==='revoke')f.gateway.revoke(member.id,c.connection.id);
  if(change==='password')f.auth.resetPassword(member.id,'changed-password-long');
  if(change==='timeout')f.advance();
  if(change==='restart')new AgentGateway(f.engine,f.collab);
  expect(()=>f.gateway.readContext(c.principal,job.id,claim.leaseId)).toThrow();
  expect(()=>f.gateway.submit(c.principal,job.id,{leaseId:claim.leaseId,submissionId:id(),content:'新文稿',summary:'不可提交'})).toThrow();
 });
 it('旧连接必须明确确认才改变范围，身份保持且旧OAuth版本失效',async()=>{
  const f=await fixture(),c=f.enroll('local-owner',{projectScope:'selected',dataAccess:'project',projectIds:[f.project.id]}),before=f.engine.store.get<any>('agent_gateway_connection',c.connection.id);
  expect(f.gateway.readProject(c.principal,f.project.id).sources).toHaveLength(2);
  const body={projectScope:'all-accessible',dataAccess:'task',projectIds:[],scopes:[...AGENT_GATEWAY_SCOPES],expectedRevision:0,expectedPendingJobIds:[],requestId:id()};
  const next=f.gateway.authorizeConnection('local-owner',c.connection.id,body);expect(next.connection.id).toBe(c.connection.id);expect(next.connection.authorizationRevision).toBe(1);
  expect(f.engine.store.get<any>('agent_gateway_connection',c.connection.id).credentialHash).toBe(before.credentialHash);
  expect(()=>f.gateway.identity({...c.principal,authorizationRevision:0})).toThrow();expect(()=>f.gateway.readProject(c.principal,f.project.id)).toThrow();
  expect(f.gateway.authorizeConnection('local-owner',c.connection.id,body)).toEqual(next);
 });
 it('MCP使用同一限制，失败不返回项目正文',async()=>{
  const f=await fixture(),c=f.enroll(),response=await agentMcp(f.gateway,c.principal,new Request('http://127.0.0.1/api/mcp',{method:'POST',headers:{accept:'application/json, text/event-stream','content-type':'application/json'}}),{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'tongzhou_read_project',arguments:{projectId:f.project.id}}});
  expect(response.status).toBe(200);expect(JSON.parse(response.body).result.isError).toBe(true);expect(response.body).not.toContain('HIDDEN_INPUT');
 });
 it('新范围与只读报告通过独立备份恢复，凭据撤销且报告保留',async()=>{
  const f=await fixture(),c=f.enroll(),job=f.assign(c.connection.id,'local-owner','read'),claim=f.gateway.claimJob(c.principal,job.id,{requestId:id()});
  f.gateway.completeReading(c.principal,job.id,{leaseId:claim.leaseId,requestId:id(),summary:'可恢复阅读报告'});
  await f.close();await backup(join(f.root,'data'),join(f.root,'backup'));await restore(join(f.root,'backup'),join(f.root,'restored'));
  const restored=new Engine(join(f.root,'restored'),()=>{throw Error('禁止模型');},true);
  try{expect(restored.store.get<any>('agent_gateway_connection',c.connection.id).state).toBe('revoked');expect(restored.store.get<any>('agent_gateway_job',job.id).readReceipt.summary).toBe('可恢复阅读报告');}finally{await restored.shutdown();}
 });
});
