import {it,expect,vi} from 'vitest';
import {mkdtemp,rm,readFile,realpath} from 'node:fs/promises';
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
import type {AgentDriver} from '../apps/worker/src/drivers.js';
import {fileHash} from '../apps/server/src/files.js';

async function freePort(){const s=createServer();await new Promise<void>(r=>s.listen(0,'127.0.0.1',r));const port=(s.address() as {port:number}).port;await new Promise<void>((r,j)=>s.close(e=>e?j(e):r()));return port;}
async function until<T>(fn:()=>T|Promise<T>,accept:(v:T)=>boolean){const deadline=Date.now()+5000;for(;;){const v=await fn();if(accept(v))return v;if(Date.now()>deadline)throw Error('设备流程未达到预期状态');await new Promise(r=>setTimeout(r,10));}}
async function fixture(effort?:'high',deviceAccount:'friend'|'owner'='friend',boundedGoal=false){
 const root=await mkdtemp(join(await realpath(tmpdir()),'relay-device-collab-')),engine=new Engine(join(root,'service'),()=>{throw Error('禁止本机工厂');},true);
 const auth=new Auth(engine.store),owner=auth.bootstrap(auth.prepareBootstrap()!,'设备主线负责人','test-only-password');
 const collab=new Collab(engine,auth),project=collab.createProject(owner.user.id,{name:'设备文稿协作'});
 const invite=collab.createInvite(project.id,owner.user.id),friend=collab.acceptInvite(invite.token,undefined,'设备主线朋友','test-only-password');
 const deviceOwner=deviceAccount==='owner'?owner:friend;
 const port=await freePort(),app=await createApp(engine,port),origin=`http://127.0.0.1:${port}`;await app.listen({port,host:'127.0.0.1'});
 const web=(path:string,actor:{token?:string;csrf?:string}=friend,body?:Record<string,unknown>)=>app.inject({url:'/api'+path,method:body===undefined?'GET':'POST',headers:{host:`127.0.0.1:${port}`,cookie:`relay_session=${actor.token}`,'x-relay-csrf':actor.csrf??''},payload:body});
 const ticket=(await web('/devices/pairings',deviceOwner,{})).json(),client=new DeviceClient(origin);
 const claim=await client.claim(ticket.pairingToken,{name:'朋友自己的设备',platform:'darwin',arch:'arm64',clientVersion:'0.1.0',protocolVersion:1});
 expect((await web(`/devices/${claim.deviceId}/approve`,deviceOwner,{code:claim.confirmationCode})).statusCode).toBe(200);await client.heartbeat();
 const connection=await client.registerConnection({localConnectionId:randomUUID(),agent:'qoder-cn',name:'朋友的模拟Qoder'});
 const challenge=await client.beginInspection(connection.connectionId,connection.configVersion),policyFingerprint='b'.repeat(64),runtimeFingerprint='c'.repeat(64);
 const goalPolicy=boundedGoal?{protocolVersion:3 as const,maxSteps:2 as const,maxMinutes:6,maxStepDurationMs:150000}:undefined;
 await client.reportInspection({inspectionId:challenge.inspectionId,connectionId:connection.connectionId,configVersion:1,...(boundedGoal?{goalProtocolVersion:3 as const}:{}),version:'synthetic-v1',adapterVersion:'test-adapter',policyFingerprint,runtimeFingerprint,checks:{installed:true,authenticated:null,protocol:true,controlledTools:true,stop:false,reconcile:false},models:[{id:'fixture-model',name:'合成模型',supportedReasoningEfforts:['low','high']},{id:'unlicensed-model',name:'未许可模型'}]});
 const privateRoot=join(root,'device'),store=new DeviceApprovalStore(privateRoot,origin,claim.deviceId,deviceOwner.user.id);
 const saved=store.grant({connectionId:connection.connectionId,deviceId:claim.deviceId,ownerId:deviceOwner.user.id,agent:'qoder-cn',model:'fixture-model',effort,configVersion:1,policyFingerprint,runtimeFingerprint,inspectionVersion:'synthetic-v1',goalPolicy,expiresAt:new Date(Date.now()+3600000).toISOString()},0);
 await client.grantConnection({connectionId:connection.connectionId,approvalId:saved.binding.approvalId,configVersion:1,policyFingerprint,model:'fixture-model',effort,goalPolicy,expiresAt:saved.binding.expiresAt});
 expect((await web(`/connections/${connection.connectionId}/update`,deviceOwner,{projectIds:[project.id]})).statusCode).toBe(200);
 const journal=openDeviceJournal(privateRoot),start=vi.fn(async(ctx:any)=>{
  ctx.event('effective_model','fixture-model');
  if(ctx.role==='review'){expect(await ctx.tool({action:'read',path:'document.md'})).toMatchObject({content:'设备合成文稿'});return {output:'固定版本已只读审阅',stopped:false};}
  await ctx.tool({action:'write',path:'document.md',content:'设备合成文稿'});return {output:'文稿完成',stopped:false};
 });
 const driver={id:'qoder-cn',inspect:async()=>({version:'synthetic-v1',available:true,protocol:true}),prepare:async()=>({model:'fixture-model',controlledTools:true,verificationFingerprint:runtimeFingerprint}),runtime:()=>({start,cancel:async()=>{},close:()=>{}})} as unknown as AgentDriver;
 const resolver=new DeviceBindingResolver(privateRoot,id=>store.read(id),()=>driver),runner=new DeviceDocumentRunner(client,journal.journal,p=>resolver.resolve(p));
 const task=engine.createTask({title:'朋友文稿交接',goal:'写一份非空文稿',criteria:'固定版本可读取',kind:'document',developer:'qoder-cn',reviewer:'qoder-cn'},project.id,owner.user.id);
 const request=async(role='develop',versionId?:string)=>{const res=await web(`/tasks/${task.id}/requests`,owner,{requestId:randomUUID(),connectionId:connection.connectionId,model:'fixture-model',role,versionId});expect(res.statusCode,res.body).toBe(200);expect(res.json().id,res.body).toBeTypeOf('string');return res.json();};
 return {root,engine,app,collab,client,connection,owner,friend,project,web,store,journal,runner,task,start,request,
  close:async()=>{await app.close();await engine.shutdown();journal.close();store.close();await rm(root,{recursive:true,force:true});}};
}
it('two accounts complete confirmed HTTP document generation, fixed review, adoption and export through the original Engine',async()=>{
 const f=await fixture();try{
  const request=await f.request();expect((await f.web(`/requests/${request.id}/confirm`,f.owner,{})).statusCode).toBe(404);
  const started=await f.web(`/requests/${request.id}/confirm`,f.friend,{});expect(started.statusCode,started.body).toBe(200);
  expect((await f.web(`/requests/${request.id}/confirm`,f.friend,{})).json().id).toBe(started.json().id);
  const delivery=(await until(()=>f.client.pollTask(),v=>!!v))!;expect(delivery.packet.localApprovalId).toBe(f.store.read(f.connection.connectionId).approvalId);
  expect(await f.runner.run(delivery.packet)).toEqual({state:'completed',duplicate:false});
  await until(()=>f.engine.detail(f.task.id).runs[0].state,v=>v==='succeeded');
  expect(await f.runner.run(delivery.packet)).toEqual({state:'completed',duplicate:true});expect(f.start).toHaveBeenCalledTimes(1);
  const version=f.engine.detail(f.task.id).versions[0];expect(version.files[0].content).toBe('设备合成文稿');
  const review=await f.request('review',version.id);expect((await f.web(`/requests/${review.id}/confirm`,f.friend,{})).statusCode).toBe(200);
  const reviewPacket=(await until(()=>f.client.pollTask(),v=>!!v))!;expect(reviewPacket.packet.parentVersionId).toBe(version.id);
  expect(reviewPacket.packet.files.every(file=>!file.writable)).toBe(true);await f.runner.run(reviewPacket.packet);
  await until(()=>f.engine.detail(f.task.id).reviews.length,v=>v===1);expect(f.engine.detail(f.task.id).reviews[0].versionId).toBe(version.id);
  expect(f.engine.detail(f.task.id).versions[0].hash).toBe(version.hash);
  expect((await f.web(`/tasks/${f.task.id}/adopt`,f.owner,{versionId:version.id,expectedAdoptedVersionId:null})).statusCode).toBe(200);
  const exported=await f.web(`/tasks/${f.task.id}/export`,f.owner,{});expect(exported.statusCode,exported.body).toBe(200);
  const content=await readFile(join(exported.json().path,'document.md'),'utf8');expect(content).toBe('设备合成文稿');expect(fileHash(version.files)).toBe(version.hash);
 }finally{await f.close();}
},15000);
it('disabled device connection and changed local approval cannot execute a fresh request',async()=>{
 const f=await fixture();try{
  expect((await f.web(`/connections/${f.connection.connectionId}/update`,f.owner,{name:'越权'})).statusCode).toBe(403);
  expect((await f.web(`/connections/${f.connection.connectionId}/update`,f.friend,{defaultModel:'other'})).statusCode).toBe(400);
  expect((await f.web(`/connections/${f.connection.connectionId}/update`,f.friend,{state:'disabled'})).statusCode).toBe(200);
  expect((await f.web(`/connections/${f.connection.connectionId}/update`,f.friend,{state:'enabled'})).statusCode).toBe(400);
  const res=await f.web(`/tasks/${f.task.id}/requests`,f.owner,{requestId:randomUUID(),connectionId:f.connection.connectionId,model:'fixture-model',role:'develop'});
  expect(res.statusCode).toBe(400);expect(f.start).not.toHaveBeenCalled();expect(f.engine.detail(f.task.id).runs).toHaveLength(0);
 }finally{await f.close();}
});
it('project revocation rejects late tools/results and never publishes a device version',async()=>{
 const f=await fixture();let release!:()=>void;const gate=new Promise<void>(r=>release=r);
 f.start.mockImplementation(async(ctx:any)=>{await gate;await ctx.tool({action:'write',path:'document.md',content:'晚到成果'});return {output:'晚到完成',stopped:false};});
 try{
  const request=await f.request();await f.web(`/requests/${request.id}/confirm`,f.friend,{});
  const delivery=(await until(()=>f.client.pollTask(),v=>!!v))!;
  const running=f.runner.run(delivery.packet);const rejected=expect(running).rejects.toThrow('待核实');
  await until(()=>f.start.mock.calls.length,v=>v===1);
  await f.web(`/connections/${f.connection.connectionId}/update`,f.friend,{projectIds:[]});release();await rejected;
  await until(()=>f.engine.detail(f.task.id).runs[0].state,v=>v==='unknown');
  expect(f.engine.detail(f.task.id).versions).toHaveLength(0);expect(f.journal.journal.hasUnresolved()).toBe(true);
  expect((await f.web(`/runs/${delivery.packet.runId}/acknowledge-stopped`,f.owner,{confirmed:true})).statusCode).toBe(403);
  await until(()=>f.engine.active,v=>!v);
  expect((await f.web(`/runs/${delivery.packet.runId}/acknowledge-stopped`,f.friend,{confirmed:true})).statusCode).toBe(200);
  expect(await f.client.runStatus(delivery.packet.runId)).toEqual({runId:delivery.packet.runId,state:'stopped'});
  f.journal.journal.acknowledgeStopped(delivery.packet.runId);expect(f.journal.journal.hasUnresolved()).toBe(false);
  expect(await f.runner.run(delivery.packet)).toEqual({state:'cancelled',duplicate:true});expect(f.start).toHaveBeenCalledTimes(1);
 }finally{release();await f.close();}
});
it('revoking a paired device closes pending calls and its grant without borrowing another device',async()=>{
 const f=await fixture();try{
  const request=await f.request(),identity=await f.client.identity();
  expect((await f.web(`/devices/${identity.deviceId}/revoke`,f.friend,{})).statusCode).toBe(200);
  expect(f.engine.store.get<any>('execution_request',request.id).state).toBe('cancelled');
  expect(f.engine.store.get<any>('agent_connection',f.connection.connectionId).deviceGrant).toBeUndefined();
  expect((await f.web(`/requests/${request.id}/confirm`,f.friend,{})).statusCode).toBe(409);
  await expect(f.client.pollTask()).rejects.toThrow('401');expect(f.start).not.toHaveBeenCalled();
 }finally{await f.close();}
});
it('project selectors expose only licensed device settings and freeze the default effort in a request',async()=>{
 const f=await fixture('high');try{
  const result=(await f.web(`/connections?projectId=${f.project.id}`,f.owner)).json();
  const summary=result.find((c:any)=>c.id===f.connection.connectionId);
  expect(summary.deviceGrant).toBeUndefined();expect(summary.deviceInspection).toBeUndefined();expect(summary.deviceLocalConnectionId).toBeUndefined();
  expect(summary.deviceExecutionScope).toMatchObject({kind:'document',model:'fixture-model',effort:'high'});
  expect(summary.models).toHaveLength(1);expect(summary.models[0].supportedReasoningEfforts).toEqual(['high']);
  const request=await f.request();expect(request.effortAtRequest).toBe('high');expect(request.data.effort).toBe('high');
  expect((await f.web(`/tasks/${f.task.id}/requests`,f.owner,{requestId:randomUUID(),connectionId:f.connection.connectionId,model:'fixture-model',effort:'low',role:'develop'})).statusCode).toBe(400);
  const question=await f.web(`/projects/${f.project.id}/questions`,f.owner,{clientId:randomUUID(),question:'不能用文稿许可发问答',targets:[{connectionId:f.connection.connectionId,model:'fixture-model'}]});
  expect(question.statusCode).toBeGreaterThanOrEqual(400);expect(f.start).not.toHaveBeenCalled();
 }finally{await f.close();}
});
it('project members receive only the bounded Goal summary, with no private approval or inspection fields',async()=>{
 const f=await fixture('high','friend',true);try{
  const record=f.engine.store.get<any>('agent_connection',f.connection.connectionId);
  // Stored records may carry internal metadata; public summaries whitelist fields.
  f.engine.store.put('agent_connection',{...record,deviceGrant:{...record.deviceGrant,goalPolicy:{...record.deviceGrant.goalPolicy,privateEvidence:'must-not-leak'}}});
  for(const actor of [f.owner,f.friend]){
   const result=(await f.web(`/connections?projectId=${f.project.id}`,actor)).json();
   const summary=result.find((c:any)=>c.id===f.connection.connectionId);
   expect(summary.deviceExecutionScope.goalPolicy).toEqual({protocolVersion:3,maxSteps:2,maxMinutes:6,maxStepDurationMs:150000});
   expect(Object.keys(summary.deviceExecutionScope).sort()).toEqual(['effort','expiresAt','goalPolicy','kind','model']);
   expect(JSON.stringify(summary.deviceExecutionScope)).not.toMatch(/approvalId|policyFingerprint|runtimeFingerprint|privateEvidence/);
   if(actor===f.owner)for(const field of ['deviceGrant','deviceInspection','deviceLocalConnectionId'])expect(summary[field]).toBeUndefined();
  }
  f.engine.store.put('agent_connection',{...record,deviceInspection:{...record.deviceInspection,goalProtocolVersion:undefined}});
  const legacy=(await f.web(`/connections?projectId=${f.project.id}`,f.owner)).json().find((c:any)=>c.id===f.connection.connectionId);
  expect(legacy.deviceExecutionScope.goalPolicy).toBeUndefined();expect(f.start).not.toHaveBeenCalled();
 }finally{await f.close();}
});
it('device owner can explicitly reconcile its unknown run after project removal without reading old project contents',async()=>{
 const f=await fixture();let release!:()=>void;const gate=new Promise<void>(r=>release=r);
 f.start.mockImplementation(async(ctx:any)=>{await gate;await ctx.tool({action:'write',path:'document.md',content:'不应发布'});return {output:'不应发布',stopped:false};});
 try{
  const request=await f.request();await f.web(`/requests/${request.id}/confirm`,f.friend,{});
  const delivery=(await until(()=>f.client.pollTask(),v=>!!v))!;
  await expect(f.client.acknowledgeStopped(delivery.packet.runId)).rejects.toThrow();
  const running=f.runner.run(delivery.packet),rejected=expect(running).rejects.toThrow('待核实');await until(()=>f.start.mock.calls.length,v=>v===1);
  await f.collab.removeMember(f.project.id,f.friend.user.id,f.owner.user.id);
  release();await rejected;await until(()=>f.engine.detail(f.task.id).runs[0].state,v=>v==='unknown');await until(()=>f.engine.active,v=>!v);
  expect((await f.web(`/tasks/${f.task.id}`,f.friend)).statusCode).toBe(404);
  expect(await f.client.acknowledgeStopped(delivery.packet.runId)).toEqual({runId:delivery.packet.runId,state:'stopped'});
  expect(await f.client.acknowledgeStopped(delivery.packet.runId)).toEqual({runId:delivery.packet.runId,state:'stopped'});
  f.journal.journal.acknowledgeStopped(delivery.packet.runId);expect(f.journal.journal.hasUnresolved()).toBe(false);
  expect(f.engine.detail(f.task.id).versions).toHaveLength(0);expect(f.start).toHaveBeenCalledTimes(1);
 }finally{release();await f.close();}
});
async function startDelegated(f:Awaited<ReturnType<typeof fixture>>){
 expect((await f.web(`/projects/${f.project.id}/work-access`,f.owner,{revision:0,writerIds:[f.friend.user.id]})).statusCode).toBe(200);
 const granted=await f.web(`/projects/${f.project.id}/execution-delegations`,f.owner,{memberId:f.friend.user.id,connectionId:f.connection.connectionId,model:'fixture-model',taskId:f.task.id});
 expect(granted.statusCode,granted.body).toBe(200);const grant=granted.json();
 const requested=await f.web(`/tasks/${f.task.id}/requests`,f.friend,{requestId:randomUUID(),connectionId:f.connection.connectionId,model:'fixture-model',role:'develop'});
 expect(requested.statusCode,requested.body).toBe(200);
 const started=await f.web(`/requests/${requested.json().id}/confirm`,f.friend,{delegationGrantId:grant.id,controlRevision:grant.controlRevision});
 expect(started.statusCode,started.body).toBe(200);
 const delivery=(await until(()=>f.client.pollTask(),v=>!!v))!;
 expect(delivery.packet.protocolVersion).toBe(2);
 expect(started.json()).toMatchObject({confirmedById:f.friend.user.id,executionOwnerId:f.owner.user.id});
 return delivery;
}
it('the device owner can read the terminal status of an actual delegated v2 run, with connection ownership still enforced',async()=>{
 const f=await fixture(undefined,'owner');try{
  const delivery=await startDelegated(f);await f.runner.run(delivery.packet);
  await until(()=>f.engine.detail(f.task.id).runs[0].state,v=>v==='succeeded');
  expect(await f.client.runStatus(delivery.packet.runId)).toEqual({runId:delivery.packet.runId,state:'succeeded'});
  const connection=f.engine.store.get<any>('agent_connection',f.connection.connectionId);
  f.engine.store.put('agent_connection',{...connection,ownerId:f.friend.user.id});
  await expect(f.client.runStatus(delivery.packet.runId)).rejects.toThrow();
  f.engine.store.put('agent_connection',connection);
  expect(f.start).toHaveBeenCalledTimes(1);
 }finally{await f.close();}
});
it.each(['device','browser'] as const)('a delegated unknown run can be attested only by its execution owner through the %s endpoint',async channel=>{
 const f=await fixture(undefined,'owner');let release!:()=>void;const gate=new Promise<void>(r=>release=r);
 f.start.mockImplementation(async(ctx:any)=>{await gate;await ctx.tool({action:'write',path:'document.md',content:'停止后的晚到稿'});return {output:'晚到结果',stopped:false};});
 try{
  const delivery=await startDelegated(f),runId=delivery.packet.runId;
  const running=f.runner.run(delivery.packet),rejected=expect(running).rejects.toThrow('待核实');await until(()=>f.start.mock.calls.length,v=>v===1);
  expect((await f.web(`/runs/${runId}/stop`,f.owner,{})).statusCode).toBe(200);
  release();await rejected;await until(()=>f.engine.detail(f.task.id).runs[0].state,v=>v==='unknown');await until(()=>f.engine.active,v=>!v);
  expect(await f.client.runStatus(runId)).toEqual({runId,state:'unknown'});
  expect((await f.web(`/runs/${runId}/acknowledge-stopped`,f.friend,{confirmed:true})).statusCode).toBe(403);
  const identity=await f.client.identity(),origin=f.client.credentialForLocalStorage().origin;
  const ticket=(await f.web('/devices/pairings',f.owner,{})).json(),other=new DeviceClient(origin);
  const claim=await other.claim(ticket.pairingToken,{name:'同一所有者另一台合成设备',platform:'darwin',arch:'arm64',clientVersion:'0.1.0',protocolVersion:1});
  expect((await f.web(`/devices/${claim.deviceId}/approve`,f.owner,{code:claim.confirmationCode})).statusCode).toBe(200);
  expect(claim.deviceId).not.toBe(identity.deviceId);
  await expect(other.runStatus(runId)).rejects.toThrow();await expect(other.acknowledgeStopped(runId)).rejects.toThrow();
  expect(f.engine.detail(f.task.id).runs[0].state).toBe('unknown');
  if(channel==='device'){
   expect(await f.client.acknowledgeStopped(runId)).toEqual({runId,state:'stopped'});
   expect(await f.client.acknowledgeStopped(runId)).toEqual({runId,state:'stopped'});
  }else expect((await f.web(`/runs/${runId}/acknowledge-stopped`,f.owner,{confirmed:true})).statusCode).toBe(200);
  expect(await f.client.runStatus(runId)).toEqual({runId,state:'stopped'});
  f.journal.journal.acknowledgeStopped(runId);expect(f.journal.journal.hasUnresolved()).toBe(false);
  expect(await f.runner.run(delivery.packet)).toEqual({state:'cancelled',duplicate:true});expect(f.start).toHaveBeenCalledTimes(1);
  const versions=f.engine.detail(f.task.id).versions;
  expect(versions.every(version=>version.partial)).toBe(true);
  expect(versions.flatMap(version=>version.files).every(file=>!file.content.includes('停止后的晚到稿'))).toBe(true);
 }finally{release();await f.close();}
});
