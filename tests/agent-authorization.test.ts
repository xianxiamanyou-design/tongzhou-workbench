import {afterEach,describe,expect,it,vi} from 'vitest';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash,randomBytes} from 'node:crypto';
import {Engine} from '../apps/server/src/engine.js';
import {Auth} from '../apps/server/src/auth.js';
import {Collab} from '../apps/server/src/collab.js';
import {AgentGateway} from '../apps/server/src/agent-gateway.js';
import {AgentOAuth} from '../apps/server/src/agent-oauth.js';
import {createApp} from '../apps/server/src/app.js';
import {id,now} from '../apps/server/src/store.js';
import {AGENT_GATEWAY_SCOPES,type AgentGatewayScope} from '../packages/contracts/src/agent-gateway.js';
const cleanups:(()=>Promise<void>)[]=[];
afterEach(async()=>{vi.restoreAllMocks();for(const cleanup of cleanups.splice(0).reverse())await cleanup();});
async function fixture(http=false){
 const root=await mkdtemp(join(tmpdir(),'tongzhou-authorization-'));
 const engine=new Engine(root,()=>{throw Error('禁止模型');},true),auth=new Auth(engine.store),session=auth.bootstrap(auth.prepareBootstrap()!,'授权测试者','authorization-fixture-password'),collab=new Collab(engine,auth),gateway=new AgentGateway(engine,collab);
 const project=collab.createProject(session.user.id,{name:'原授权项目',visibility:'shared'}),otherProject=collab.createProject(session.user.id,{name:'后来选择项目',visibility:'private'});
 const task=(projectId=project.id)=>engine.createTask({title:'合成文稿',kind:'document',goal:'保留精确资料',criteria:'不调用模型',developer:'codex',reviewer:'hermes'},projectId);
 const enroll=(scopes:AgentGatewayScope[]=['project.read'],actor=session.user.id,projectIds=[project.id])=>{
  const ticket=gateway.prepare(actor,{name:'原客户端',agentLabel:'合成客户端',projectIds,scopes}),secret=randomBytes(32).toString('hex');
  const connection=gateway.claim({enrollmentId:ticket.enrollmentId,token:ticket.token,clientId:id(),clientSecret:secret,platform:'darwin'}).connection;
  return {connection,secret,principal:gateway.authenticate(secret)};
 };
 const update=(connectionId:string,input:Record<string,unknown>={})=>gateway.authorizeConnection(session.user.id,connectionId,{projectIds:[project.id],scopes:[...AGENT_GATEWAY_SCOPES],expectedRevision:0,expectedPendingJobIds:[],requestId:id(),...input});
 const assign=(connectionId:string)=>gateway.assign(session.user.id,{connectionId,taskId:task().id,requestId:id(),instruction:'明确派发合成文稿'});
 const app=http?await createApp(engine,4317):undefined;
 if(app)cleanups.push(()=>app.close());
 cleanups.unshift(async()=>{expect(engine.store.all('run')).toHaveLength(0);await engine.shutdown();await rm(root,{recursive:true,force:true});});
 return {root,engine,auth,session,collab,gateway,project,otherProject,task,enroll,update,assign,app};
}
describe('原连接授权调整',()=>{
 it('保留ID/secret/clientId和原登记，stdio即时使用owner新授权，派发固定revision',async()=>{
  const f=await fixture(),c=f.enroll(),native=f.engine.store.all('agent_connection'),before=f.engine.store.get<any>('agent_gateway_connection',c.connection.id),enrollments=f.engine.store.all('agent_gateway_enrollment');
  expect(c.connection.authorizationRevision).toBe(0);
  const changed=f.update(c.connection.id);
  expect(changed).toMatchObject({changed:true,cancelledJobIds:[],connection:{id:c.connection.id,clientId:c.connection.clientId,authorizationRevision:1,capabilities:{documentTasks:true,backgroundExecution:false}}});
  const after=f.engine.store.get<any>('agent_gateway_connection',c.connection.id);
  expect(after.credentialHash).toBe(before.credentialHash);expect(after.ownerCredentialHash).toBe(before.ownerCredentialHash);
  expect(f.engine.store.all('agent_gateway_enrollment')).toEqual(enrollments);expect(f.engine.store.all('agent_connection')).toEqual(native);
  const job=f.assign(c.connection.id);expect(job.authorizationRevision).toBe(1);
  expect(f.gateway.claimJob(c.principal,job.id,{requestId:id()}).job.id).toBe(job.id);
  const text=JSON.stringify(changed);for(const secret of [c.secret,'credentialHash','ownerCredentialHash'])expect(text).not.toContain(secret);
 });
 it('规范去重排序的no-op不升版本、不取消pending、不使OAuth失效',async()=>{
  const f=await fixture(),c=f.enroll([...AGENT_GATEWAY_SCOPES]),job=f.assign(c.connection.id);
  const result=f.update(c.connection.id,{projectIds:[f.project.id,f.project.id],scopes:[...AGENT_GATEWAY_SCOPES].reverse(),expectedPendingJobIds:[job.id]});
  expect(result).toMatchObject({changed:false,cancelledJobIds:[],connection:{authorizationRevision:0}});
  expect(f.engine.store.get<any>('agent_gateway_job',job.id).state).toBe('pending');
  expect(f.engine.store.all<any>('agent_gateway_authorization')[0]).toMatchObject({changed:false,before:{authorizationRevision:0},after:{authorizationRevision:0}});
 });
 it('有效变更取消准确预览pending，保留其它连接、task和成果历史',async()=>{
  const f=await fixture(),c=f.enroll([...AGENT_GATEWAY_SCOPES]),other=f.enroll([...AGENT_GATEWAY_SCOPES]),pending=f.assign(c.connection.id),untouched=f.assign(other.connection.id),tasks=f.engine.store.all('task');
  const result=f.update(c.connection.id,{scopes:['project.read'],expectedPendingJobIds:[pending.id]});
  expect(result.cancelledJobIds).toEqual([pending.id]);expect(f.engine.store.get<any>('agent_gateway_job',pending.id).state).toBe('cancelled');
  expect(f.engine.store.get<any>('agent_gateway_job',untouched.id).state).toBe('pending');expect(f.engine.store.all('task')).toEqual(tasks);
  expect(()=>f.gateway.claimJob(c.principal,pending.id,{requestId:id()})).toThrow();
 });
 it.each(['missing','extra'])('pending预览%s必须409且无部分变更',async variant=>{
  const f=await fixture(),c=f.enroll([...AGENT_GATEWAY_SCOPES]),pending=f.assign(c.connection.id),before=f.engine.store.all('agent_gateway_connection');
  expect(()=>f.update(c.connection.id,{scopes:['project.read'],expectedPendingJobIds:variant==='missing'?[]:[pending.id,id()]})).toThrow('待派发任务已经变化');
  expect(f.engine.store.all('agent_gateway_connection')).toEqual(before);expect(f.engine.store.get<any>('agent_gateway_job',pending.id).state).toBe('pending');expect(f.engine.store.all('agent_gateway_authorization')).toHaveLength(0);
 });
 it.each(['claimed','unknown','submitted'])('%s任务阻止授权变更，不覆盖成果',async state=>{
  const f=await fixture(),c=f.enroll([...AGENT_GATEWAY_SCOPES]),pending=f.assign(c.connection.id),claim=f.gateway.claimJob(c.principal,pending.id,{requestId:id()});
  if(state==='unknown')f.engine.store.put('agent_gateway_job',{...f.engine.store.get<any>('agent_gateway_job',pending.id),state});
  if(state==='submitted')f.gateway.submit(c.principal,pending.id,{leaseId:claim.leaseId,submissionId:id(),content:'合成原成果',summary:'无模型'});
  const jobs=f.engine.store.all('agent_gateway_job'),proposals=f.engine.store.all('agent_gateway_proposal');
  expect(()=>f.update(c.connection.id,{scopes:['project.read']})).toThrow('有已领取');
  expect(f.engine.store.all('agent_gateway_job')).toEqual(jobs);expect(f.engine.store.all('agent_gateway_proposal')).toEqual(proposals);
 });
 it('no-op即使有claimed也不会取消、失效或重新派发',async()=>{
  const f=await fixture(),c=f.enroll([...AGENT_GATEWAY_SCOPES]),job=f.assign(c.connection.id);f.gateway.claimJob(c.principal,job.id,{requestId:id()});
  expect(f.update(c.connection.id).changed).toBe(false);expect(f.gateway.identity(c.principal).connection.authorizationRevision).toBe(0);expect(f.engine.store.get<any>('agent_gateway_job',job.id).state).toBe('claimed');
 });
 it('no-op也要求准确pending预览，冲突不会取消或升版本',async()=>{
  const f=await fixture(),c=f.enroll([...AGENT_GATEWAY_SCOPES]),job=f.assign(c.connection.id);
  expect(()=>f.update(c.connection.id)).toThrow('待派发任务已经变化');expect(f.gateway.identity(c.principal).connection.authorizationRevision).toBe(0);expect(f.engine.store.get<any>('agent_gateway_job',job.id).state).toBe('pending');expect(f.engine.store.all('agent_gateway_authorization')).toHaveLength(0);
 });
 it('相同owner/requestId持久幂等，只查询当前结果；后续改权不回滚',async()=>{
  const f=await fixture(),c=f.enroll(),requestId=id();const first=f.update(c.connection.id,{requestId});
  const second=f.update(c.connection.id,{projectIds:[f.otherProject.id],scopes:['project.read'],expectedRevision:1});expect(second.connection.authorizationRevision).toBe(2);
  const restarted=new AgentGateway(f.engine,f.collab),repeat=restarted.authorizeConnection(f.session.user.id,c.connection.id,{projectIds:[f.project.id],scopes:[...AGENT_GATEWAY_SCOPES].reverse(),expectedRevision:0,expectedPendingJobIds:[],requestId});
  expect(repeat).toMatchObject({changed:first.changed,cancelledJobIds:[],connection:{authorizationRevision:2,projectIds:[f.otherProject.id]}});
  expect(f.engine.store.all('agent_gateway_authorization')).toHaveLength(2);
  expect(()=>f.update(c.connection.id,{requestId,expectedRevision:2})).toThrow('同一授权确认标识');
 });
 it('不同连接不能借同一owner/requestId复用确认；旧revision不覆盖新授权',async()=>{
  const f=await fixture(),c=f.enroll(),other=f.enroll(),requestId=id();f.update(c.connection.id,{requestId});
  expect(()=>f.update(other.connection.id,{requestId})).toThrow('同一授权确认标识');expect(()=>f.update(c.connection.id)).toThrow('授权已经变化');
 });
 it.each(['other-owner','disabled','password','revoked'])('%s不能改权或借幂等记录复活',async kind=>{
  const f=await fixture(),c=f.enroll(),requestId=id();f.update(c.connection.id,{requestId});
  let actor=f.session.user.id;
  if(kind==='other-owner')actor=f.auth.registerInvited('另一所有者','another-owner-password').id;
  if(kind==='disabled')f.engine.store.put('user',{...f.engine.store.get<any>('user',actor),disabledAt:now()});
  if(kind==='password')f.auth.resetPassword(actor,'changed-owner-password');
  if(kind==='revoked')f.gateway.revoke(actor,c.connection.id);
  const before=f.engine.store.all('agent_gateway_connection');
  expect(()=>f.gateway.authorizeConnection(actor,c.connection.id,{projectIds:[f.project.id],scopes:[...AGENT_GATEWAY_SCOPES],expectedRevision:0,expectedPendingJobIds:[],requestId})).toThrow();
  expect(f.engine.store.all('agent_gateway_connection')).toEqual(before);
 });
 it('同ID明确确认才能绑定新membership；旧许可不默默继承',async()=>{
  const f=await fixture(),member=f.collab.acceptInvite(f.collab.createInvite(f.project.id,f.session.user.id).token,undefined,'重新加入者','membership-password').user,c=f.enroll(['project.read'],member.id),membership=f.engine.store.all<any>('membership').find(m=>m.userId===member.id)!;
  f.engine.store.delete('membership',membership.id);f.engine.store.put('membership',{...membership,id:id()});expect(f.gateway.projects(c.principal)).toEqual([]);
  const changed=f.gateway.authorizeConnection(member.id,c.connection.id,{projectIds:[f.project.id],scopes:['project.read'],expectedRevision:0,expectedPendingJobIds:[],requestId:id()});
  expect(changed).toMatchObject({changed:true,connection:{id:c.connection.id,authorizationRevision:1}});expect(f.gateway.projects(c.principal).map(p=>p.id)).toEqual([f.project.id]);
 });
 it('新grant每个项目重新核owner/writer；不能给只读成员扩写权',async()=>{
  const f=await fixture(),member=f.collab.acceptInvite(f.collab.createInvite(f.project.id,f.session.user.id).token,undefined,'只读者','membership-password').user,c=f.enroll(['project.read'],member.id);
  const base={projectIds:[f.project.id],scopes:[...AGENT_GATEWAY_SCOPES],expectedRevision:0,expectedPendingJobIds:[],requestId:id()};
  expect(()=>f.gateway.authorizeConnection(member.id,c.connection.id,base)).toThrow('已获授权');
  expect(()=>f.gateway.authorizeConnection(member.id,c.connection.id,{...base,scopes:['project.read'],projectIds:[f.otherProject.id]})).toThrow();
  expect(()=>f.update(c.connection.id,{scopes:['task.claim']})).toThrow('读取许可');
 });
 it('取消pending/更新connection/写receipt属于一个事务，落盘失败不留部分改权',async()=>{
  const f=await fixture(),c=f.enroll([...AGENT_GATEWAY_SCOPES]),job=f.assign(c.connection.id),before=f.engine.store.all('agent_gateway_connection'),put=f.engine.store.put.bind(f.engine.store);
  vi.spyOn(f.engine.store,'put').mockImplementation((kind,record)=>{if(kind==='agent_gateway_authorization')throw Error('SYNTHETIC_STORAGE_FAILURE');return put(kind,record);});
  expect(()=>f.update(c.connection.id,{scopes:['project.read'],expectedPendingJobIds:[job.id]})).toThrow('SYNTHETIC_STORAGE_FAILURE');expect(f.engine.store.all('agent_gateway_connection')).toEqual(before);expect(f.engine.store.get<any>('agent_gateway_job',job.id).state).toBe('pending');
 });
 it('HTTP必须owner会话+CSRF，精确409诊断且响应不含凭据',async()=>{
  const f=await fixture(true),c=f.enroll(),url=`/api/agent-access/connections/${c.connection.id}/authorization`,body={projectIds:[f.project.id],scopes:[...AGENT_GATEWAY_SCOPES],expectedRevision:0,expectedPendingJobIds:[],requestId:id()},headers={host:'127.0.0.1:4317',origin:'http://127.0.0.1:4317',cookie:`relay_session=${f.session.token}`,'x-relay-csrf':f.session.csrf};
  expect((await f.app!.inject({method:'POST',url,payload:body,headers:{host:headers.host,authorization:`Bearer ${c.secret}`}})).statusCode).toBe(401);
  expect((await f.app!.inject({method:'POST',url,payload:body,headers:{...headers,'x-relay-csrf':''}})).statusCode).toBe(403);
  const response=await f.app!.inject({method:'POST',url,payload:body,headers});expect(response.statusCode).toBe(200);expect(response.json()).toMatchObject({changed:true,connection:{id:c.connection.id,authorizationRevision:1}});expect(response.body).not.toContain(c.secret);
  const conflict=await f.app!.inject({method:'POST',url,payload:{...body,requestId:id()},headers});expect(conflict.statusCode).toBe(409);expect(conflict.json().diagnosticCode).toBe('TZ_AGENT_AUTHORIZATION_REVISION');
 });
});

describe('OAuth授权版本绑定',()=>{
 async function oauthFixture(){
  const f=await fixture(),oauth=new AgentOAuth(f.engine.store,f.gateway,'http://127.0.0.1:4317'),client=oauth.register({client_name:'合成OAuth',redirect_uris:['http://127.0.0.1:49811/cb']}),verifier=randomBytes(32).toString('hex');
  const params={client_id:client.client_id,redirect_uri:client.redirect_uris[0],response_type:'code',code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256',resource:oauth.resource,scope:AGENT_GATEWAY_SCOPES.join(' ')};
  const approve=(scopes:AgentGatewayScope[]=['project.read'])=>{const request=new URL(oauth.authorize(params)).searchParams.get('oauth_request')!;const decision=oauth.decide(f.session.user.id,request,{projectIds:[f.project.id],scopes},true);return {grant_type:'authorization_code',client_id:client.client_id,resource:oauth.resource,redirect_uri:params.redirect_uri,code_verifier:verifier,code:new URL(decision.redirectUrl).searchParams.get('code')!};};
  return {...f,oauth,client,approve};
 }
 it('code/access/refresh及已经authenticate的principal在改权后均拒绝',async()=>{
  const f=await oauthFixture(),token=f.oauth.token(f.approve()),old=f.oauth.authenticate(token.access_token),unexchanged=f.approve();
  f.update(old.connectionId);expect(()=>f.oauth.token(unexchanged)).toThrow('invalid_grant');expect(()=>f.oauth.authenticate(token.access_token)).toThrow('invalid_grant');
  expect(()=>f.oauth.token({grant_type:'refresh_token',client_id:f.client.client_id,resource:f.oauth.resource,refresh_token:token.refresh_token})).toThrow('invalid_grant');
  expect(()=>f.gateway.readProject(old,f.project.id)).toThrow();const job=f.assign(old.connectionId);expect(()=>f.gateway.claimJob(old,job.id,{requestId:id()})).toThrow();
  expect(f.engine.store.get<any>('agent_gateway_job',job.id).state).toBe('pending');
 });
 it('重新浏览器明确授权沿用同一connection/client并绑定新revision',async()=>{
  const f=await oauthFixture(),old=f.oauth.authenticate(f.oauth.token(f.approve()).access_token),record=f.engine.store.get<any>('agent_gateway_connection',old.connectionId);f.update(old.connectionId);
  const fresh=f.oauth.authenticate(f.oauth.token(f.approve([...AGENT_GATEWAY_SCOPES])).access_token);
  expect(fresh).toMatchObject({connectionId:old.connectionId,authorizationRevision:1});expect(f.gateway.identity(fresh).connection.capabilities.documentTasks).toBe(true);expect(f.engine.store.all('agent_gateway_connection')).toHaveLength(1);expect(f.engine.store.get<any>('agent_gateway_connection',fresh.connectionId).clientId).toBe(record.clientId);
 });
 it('no-op不使旧token失效；legacy无revision仅能匹配零版连接',async()=>{
  const f=await oauthFixture(),token=f.oauth.token(f.approve()),principal=f.oauth.authenticate(token.access_token);
  f.update(principal.connectionId,{scopes:['project.read']});expect(f.oauth.authenticate(token.access_token).authorizationRevision).toBe(0);
  for(const kind of ['agent_oauth_access','agent_oauth_refresh'])for(const r of f.engine.store.all<any>(kind)){delete r.authorizationRevision;f.engine.store.put(kind,r);}
  expect(f.oauth.authenticate(token.access_token).authorizationRevision).toBe(0);f.update(principal.connectionId);expect(()=>f.oauth.authenticate(token.access_token)).toThrow('invalid_grant');
 });
});
