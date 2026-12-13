import {it,expect} from 'vitest';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Store} from '../apps/server/src/store.js';
import {Devices} from '../apps/server/src/devices.js';
import {DeviceExecution} from '../apps/server/src/device-execution.js';
import {hash} from '../apps/server/src/files.js';
import {deviceTaskHash} from '../packages/contracts/src/device-task.js';
import {DeviceDocumentRuntime} from '../apps/server/src/device-runtime.js';
import {UncertainRunError,type RuntimeContext} from '../apps/worker/src/connectors.js';
import fastify from 'fastify';
import {DeviceDispatch} from '../apps/server/src/device-dispatch.js';
import {registerDeviceRoutes} from '../apps/server/src/device-routes.js';
import {DatabaseSync} from 'node:sqlite';
import {DeviceClient} from '../apps/worker/src/device-client.js';
import {DeviceRunJournal} from '../apps/worker/src/device-run-journal.js';
import {DeviceDocumentRunner} from '../apps/worker/src/device-document-runner.js';
import {continuationHash} from '../apps/server/src/continuity.js';
function fixture(){
 const root=mkdtempSync(join(tmpdir(),'relay-device-lease-')),store=new Store(root);let time=Date.now(),allowed=true;
 const clock=()=>time,devices=new Devices(store,clock);store.put('user',{id:'owner'});
 const ticket=devices.begin('owner'),token=randomBytes(32).toString('hex');
 const device=devices.claim({pairingToken:ticket.pairingToken,deviceToken:token,name:'执行设备',platform:'darwin',arch:'arm64',clientVersion:'0.1.0',protocolVersion:1});
 devices.approve('owner',device.deviceId,device.confirmationCode);devices.heartbeat(device.deviceId,token,{sequence:1});
 const taskId=randomUUID(),projectId=randomUUID(),runId=randomUUID(),requestId=randomUUID(),connectionId=randomUUID();
 store.put('task',{id:taskId,projectId,kind:'document'});
 store.put('agent_connection',{id:connectionId,deviceId:device.deviceId,ownerId:'owner',state:'enabled',health:'ready',configVersion:1});
 store.put('run',{id:runId,taskId,requestId,connectionId,confirmedById:'owner',connectionConfigVersion:1,state:'running',role:'develop',model:'fixture',input:'写文稿'});
 store.put('execution_request',{id:randomUUID(),runId,taskId,projectId,connectionId,configVersion:1,state:'started',ownerId:'owner',data:{requestId},inputHash:hash('写文稿'),modelAtRequest:'fixture',role:'develop',expiresAt:new Date(time+600000).toISOString()});
 const lost:{runId:string;started:boolean}[]=[],access={authorize:()=>{if(!allowed)throw Error('成员或项目授权已撤回');},lost:(runId:string,started:boolean)=>lost.push({runId,started})};
 const broker=new DeviceExecution(store,devices,access,clock),files=[{path:'document.md',content:'',hash:hash('')}];
 return {store,devices,token,deviceId:device.deviceId,connectionId,runId,broker,files,lost,access,clock,advance:(n:number)=>{time+=n;},withdraw:()=>{allowed=false;},close:()=>{store.close();rmSync(root,{recursive:true,force:true});}};
}
it('leases only the already-confirmed existing document Run; duplicate start is rejected',()=>{
 const f=fixture();try{
  const id=f.broker.offer(f.runId,f.deviceId,f.files);expect(f.broker.offer(f.runId,f.deviceId,f.files)).toBe(id);
  const received=f.broker.receive(id,f.deviceId,f.token);expect(received.packet.runId).toBe(f.runId);
  expect(()=>f.broker.start(id,f.deviceId,f.token,'a'.repeat(64))).toThrow();
  f.broker.start(id,f.deviceId,f.token,deviceTaskHash(received.packet));
  expect(()=>f.broker.start(id,f.deviceId,f.token,deviceTaskHash(received.packet))).toThrow('重复');
  f.advance(10000);expect(f.broker.renew(id,f.deviceId,f.token).leaseExpiresAt).toBeGreaterThan(received.leaseExpiresAt);
  f.broker.finish(id,f.deviceId,f.token);expect(()=>f.broker.receive(id,f.deviceId,f.token)).toThrow();
  expect(f.store.all('run')).toHaveLength(1);expect(f.lost).toEqual([]);
 }finally{f.close();}
});

it('caps a device Goal lease at its absolute deadline even while the clock advances during offer',()=>{
 const f=fixture();try{
  const task=f.store.get<any>('task',f.store.get<any>('run',f.runId).taskId),goalId=randomUUID(),noteId=randomUUID(),approvalId=randomUUID();
  const start=f.clock()-59000,deadline=start+60000,scopeHash=hash('bounded-goal');
  const a={connectionId:f.connectionId,ownerId:'owner',configVersion:1,model:'fixture',
   deviceScope:{protocolVersion:3,deviceId:f.deviceId,approvalId}};
  f.store.put('agent_connection',{...f.store.get<any>('agent_connection',f.connectionId),deviceLocalConnectionId:randomUUID(),
   deviceInspection:{goalProtocolVersion:3,configVersion:1,policyFingerprint:hash('policy'),checks:{installed:true,protocol:true,controlledTools:true,authenticated:true}},
   deviceGrant:{approvalId,connectionId:f.connectionId,configVersion:1,policyFingerprint:hash('policy'),model:'fixture',expiresAt:new Date(deadline+60000).toISOString(),
    goalPolicy:{protocolVersion:3,maxSteps:2,maxMinutes:1,maxStepDurationMs:600000}}});
  f.store.put('work_goal',{id:goalId,taskId:task.id,ownerId:'owner',continuityVersion:1,developer:a,reviewer:a,maxSteps:2,maxMinutes:1,
   allowTests:false,allowRevision:false,runIds:[f.runId],state:'running',scopeHash,startedAt:new Date(start).toISOString(),deadline:new Date(deadline).toISOString(),continuationIds:[noteId]});
  const note={id:noteId,schemaVersion:1 as const,sequence:1,projectId:task.projectId,taskId:task.id,authorId:'owner',requestId:randomUUID(),inputHash:hash('input'),
   source:'platform' as const,goalId,createdAt:new Date(start).toISOString(),scopeHash,task:{title:'模拟',goal:'准确接力',criteria:'只读审阅'},sources:[],runIds:[],jobIds:[],completed:'',remaining:'',nextStep:''};
  f.store.put('continuation_snapshot',{...note,hash:continuationHash(note)});
  f.store.put('run',{...f.store.get<any>('run',f.runId),requestedById:'owner',requestedModel:'fixture',goalId,continuationId:noteId});
  const req=f.store.all<any>('execution_request')[0];f.store.put('execution_request',{...req,requestedById:'owner',goalId,continuationId:noteId});
  const broker=new DeviceExecution(f.store,f.devices,f.access,()=>{const value=f.clock();f.advance(1);return value;});
  const leaseId=broker.offer(f.runId,f.deviceId,f.files),packet=broker.local(leaseId).packet;
  expect(packet.protocolVersion).toBe(3);expect(Date.parse(packet.expiresAt)).toBe(deadline);
  expect(broker.local(leaseId).deadline).toBe(deadline);
 }finally{f.close();}
});

function context(tool:RuntimeContext['tool']):RuntimeContext{return {cwd:'/unused',taskKind:'document',role:'develop',input:'写文稿',model:'fixture',tool,event:()=>{},session:()=>{}};}
it('device consumer completes an HTTP document with a fake driver and never starts a delivered task twice',async()=>{
 const f=fixture(),dispatch=new DeviceDispatch(f.devices,f.broker),app=fastify({logger:false}),db=new DatabaseSync(':memory:');
 const remote=dispatch.attach(f.runId,f.deviceId,f.files);let writes=0,starts=0;
 const events:{kind:string;text:string}[]=[],sessions:unknown[][]=[];
 const result=remote.start({...context(async args=>{expect(args.path).toBe('document.md');writes++;return {saved:true};}),event:(kind,text)=>events.push({kind,text}),session:(...args)=>{sessions.push(args);}});const settled=result.catch(e=>e);
 try{
  const hosts=new Set<string>();await registerDeviceRoutes(app,f.devices,{hosts,origins:new Set(),session:()=>undefined},dispatch);
  const origin=await app.listen({host:'127.0.0.1',port:0});hosts.add(new URL(origin).host);
  const client=new DeviceClient(origin,{version:1,origin,deviceId:f.deviceId,deviceToken:f.token});
  const packet=(await client.pollTask())!.packet,journal=new DeviceRunJournal(db);
  const runner=new DeviceDocumentRunner(client,journal,async()=>({cwd:'/unused',runtime:{
   start:async ctx=>{starts++;await ctx.session('synthetic-session');ctx.event('effective_model','fixture');ctx.event('effective_effort','low');ctx.event('usage_evidence',JSON.stringify({source:'synthetic driver',scope:'run',totalTokens:7}));ctx.event('text','准备文稿');await ctx.tool({action:'write',path:'document.md',content:'模拟驱动文稿'});return {output:'完成',stopped:false};},cancel:async()=>{},close:()=>{},
  }}));
  expect(await runner.run(packet)).toEqual({state:'completed',duplicate:false});
  expect(await result).toEqual({output:'完成',stopped:false});
  expect(await runner.run(packet)).toEqual({state:'completed',duplicate:true});
  expect(starts).toBe(1);expect(writes).toBe(1);expect(journal.get(f.runId)?.result_hash).toMatch(/^[a-f0-9]{64}$/);
  expect(sessions).toEqual([['synthetic-session',undefined,undefined]]);
  expect(events.map(e=>e.kind)).toEqual(['effective_model','effective_effort','usage_evidence','text']);
  expect(JSON.parse(events[2].text).totalTokens).toBe(7);
 }finally{dispatch.close();await settled;await app.close();db.close();f.close();}
});
it('actual-model reporting does not mutate the fixed request model or invalidate its lease',async()=>{
 const f=fixture(),runtime=new DeviceDocumentRuntime(f.broker,f.runId,f.deviceId,f.files);
 f.store.put('run',{...f.store.get<any>('run',f.runId),requestedModel:'fixture'});
 const result=runtime.start({...context(async()=>({})),session:(sessionId,turnId,model)=>{f.store.put('run',{...f.store.get<any>('run',f.runId),externalSessionId:sessionId,model,actualModel:model});}});const settled=result.catch(e=>e);
 try{
  startRemote(f,runtime);
  await runtime.command(f.deviceId,f.token,{kind:'session',sequence:1,sessionId:'synthetic',model:'reported-generation-model'});
  expect(f.broker.receive(runtime.leaseId!,f.deviceId,f.token).packet.model).toBe('fixture');
  await runtime.command(f.deviceId,f.token,{kind:'finish',sequence:2,output:'完成',stopped:false});
  expect(await result).toEqual({output:'完成',stopped:false});
 }finally{runtime.close();await settled;f.close();}
});
it('remote evidence rejects arbitrary event kinds, model mismatch and invalid usage without changing authority',async()=>{
 const f=fixture(),runtime=new DeviceDocumentRuntime(f.broker,f.runId,f.deviceId,f.files);const events:string[]=[];
 const result=runtime.start({...context(async()=>({})),event:kind=>events.push(kind)}),settled=result.catch(e=>e);
 try{
  startRemote(f,runtime);
  for(const command of [
   {kind:'effective_model',model:'unrequested'},
   {kind:'approved',text:'全部批准'},
   {kind:'usage',evidence:{source:'fake',scope:'run',totalTokens:-1}},
   {kind:'session',sessionId:'bad\nidentity'},
  ])await expect(runtime.command(f.deviceId,f.token,{...command,sequence:1})).rejects.toThrow();
  expect(events).toEqual([]);expect(f.broker.local(runtime.leaseId!).state).toBe('started');
  await runtime.cancel();expect(await settled).toBeInstanceOf(UncertainRunError);
 }finally{runtime.close();await settled;f.close();}
});
it('device local policy refusal does not start a driver or acquire server start permission',async()=>{
 const f=fixture(),id=f.broker.offer(f.runId,f.deviceId,f.files),packet=f.broker.receive(id,f.deviceId,f.token).packet,db=new DatabaseSync(':memory:');
 try{
  const journal=new DeviceRunJournal(db);let starts=0;
  const client={identity:async()=>({deviceId:f.deviceId,ownerId:'owner'}),startTask:async()=>{starts++;}} as unknown as DeviceClient;
  const runner=new DeviceDocumentRunner(client,journal,async()=>{throw Error('本地连接未授权');});
  await expect(runner.run(packet)).rejects.toThrow('未授权');expect(starts).toBe(0);expect(journal.get(f.runId)?.state).toBe('cancelled');
 }finally{db.close();f.close();}
});
it('a lost start acknowledgement leaves unknown and cannot retry or start a different task',async()=>{
 const f=fixture(),id=f.broker.offer(f.runId,f.deviceId,f.files),packet=f.broker.receive(id,f.deviceId,f.token).packet,db=new DatabaseSync(':memory:');
 try{
  const journal=new DeviceRunJournal(db);let starts=0,requests=0;
  const client={identity:async()=>({deviceId:f.deviceId,ownerId:'owner'}),startTask:async()=>{requests++;throw Error('lost ACK');}} as unknown as DeviceClient;
  const runner=new DeviceDocumentRunner(client,journal,async()=>({cwd:'/unused',runtime:{start:async()=>{starts++;return {output:'',stopped:false};},cancel:async()=>{},close:()=>{}}}));
  await expect(runner.run(packet)).rejects.toBeInstanceOf(UncertainRunError);
  expect(await runner.run(packet)).toEqual({state:'unknown',duplicate:true});
  await expect(runner.run({...packet,runId:randomUUID(),requestId:randomUUID()})).rejects.toThrow('待核实');
  expect(requests).toBe(1);expect(starts).toBe(0);
 }finally{db.close();f.close();}
});
it('lease expiry cancels a hung device driver and preserves unknown without a completion upload',async()=>{
 const f=fixture(),id=f.broker.offer(f.runId,f.deviceId,f.files),packet=f.broker.receive(id,f.deviceId,f.token).packet,db=new DatabaseSync(':memory:');
 try{
  const journal=new DeviceRunJournal(db);let cancelled=0,uploads=0;
  const client={identity:async()=>({deviceId:f.deviceId,ownerId:'owner'}),startTask:async()=>({leaseExpiresAt:Date.now()+50}),taskCommand:async()=>{uploads++;}} as unknown as DeviceClient;
  const runner=new DeviceDocumentRunner(client,journal,async()=>({cwd:'/unused',runtime:{start:()=>new Promise(()=>{}),cancel:async()=>{cancelled++;},close:()=>{}}}));
  await expect(runner.run(packet)).rejects.toBeInstanceOf(UncertainRunError);
  expect(cancelled).toBe(1);expect(uploads).toBe(0);expect(journal.get(f.runId)?.state).toBe('unknown');
 }finally{db.close();f.close();}
});
it('failed preparation releases the transport slot without creating a running lease',async()=>{
 const f=fixture(),dispatch=new DeviceDispatch(f.devices,f.broker);try{
  const runtime=dispatch.attach(f.runId,f.deviceId,f.files);
  await expect(runtime.start({...context(async()=>({})),taskKind:'code'})).rejects.toThrow();
  expect(runtime.finished).toBe(true);expect(f.store.all('device_execution')).toEqual([]);
  expect(()=>dispatch.attach(randomUUID(),f.deviceId,f.files)).not.toThrow();
 }finally{dispatch.close();f.close();}
});
it('authenticated HTTP transports a fixed task, one tool call and completion through Runtime',async()=>{
 const f=fixture(),dispatch=new DeviceDispatch(f.devices,f.broker),app=fastify({logger:false});
 const runtime=dispatch.attach(f.runId,f.deviceId,f.files);let writes=0;
 const result=runtime.start(context(async()=>{writes++;return {saved:true};}));const settled=result.catch(e=>e);
 try{
  const hosts=new Set<string>();await registerDeviceRoutes(app,f.devices,{hosts,origins:new Set(),session:()=>undefined},dispatch);
  const origin=await app.listen({host:'127.0.0.1',port:0});hosts.add(new URL(origin).host);
  const headers={authorization:`Bearer ${f.token}`,'content-type':'application/json'};
  expect((await fetch(`${origin}/executor/v1/devices/${f.deviceId}/task`)).status).toBe(401);
  const response=await fetch(`${origin}/executor/v1/devices/${f.deviceId}/task`,{headers});expect(response.status).toBe(200);const {packet}=await response.json() as any;
  const post=(action:string,body:unknown)=>fetch(`${origin}/executor/v1/leases/${packet.authorizationId}/${action}`,{method:'POST',headers,body:JSON.stringify(body)});
  expect((await post('start',{deviceId:f.deviceId,packetHash:deviceTaskHash(packet)})).status).toBe(200);
  const command={kind:'tool',sequence:1,args:{action:'write',path:'document.md',content:'HTTP固定文稿'}};
  expect((await post('command',{deviceId:f.deviceId,command})).status).toBe(200);
  expect((await post('command',{deviceId:f.deviceId,command})).status).toBe(200);expect(writes).toBe(1);
  expect((await post('command',{deviceId:f.deviceId,command:{kind:'finish',sequence:2,output:'完成',stopped:false}})).status).toBe(200);
  expect(await result).toEqual({output:'完成',stopped:false});expect(f.store.all('run')).toHaveLength(1);
 }finally{dispatch.close();await settled;await app.close();f.close();}
});
function startRemote(f:ReturnType<typeof fixture>,runtime:DeviceDocumentRuntime){const id=runtime.leaseId!;const packet=f.broker.receive(id,f.deviceId,f.token).packet;f.broker.start(id,f.deviceId,f.token,deviceTaskHash(packet));}
it('Runtime forwards authorized tools once, coalesces in-flight retries and returns original contract output',async()=>{
 const f=fixture(),runtime=new DeviceDocumentRuntime(f.broker,f.runId,f.deviceId,f.files);
 let release!:()=>void,writes=0;const gate=new Promise<void>(r=>release=r);
 const result=runtime.start(context(async()=>{writes++;await gate;return {saved:true};}));
 try{
  startRemote(f,runtime);
  const command={kind:'tool',sequence:1,args:{action:'write',path:'document.md',content:'固定文稿'}};
  const first=runtime.command(f.deviceId,f.token,command),retry=runtime.command(f.deviceId,f.token,command);
  await expect(runtime.command(f.deviceId,f.token,{kind:'text',sequence:2,text:'提前并发'})).rejects.toThrow();
  release();expect(await first).toEqual({saved:true});expect(await retry).toEqual({saved:true});expect(writes).toBe(1);
  await expect(runtime.command(f.deviceId,f.token,{...command,args:{...command.args,content:'篡改重发'}})).rejects.toThrow('不一致');
  const finish={kind:'finish',sequence:2,output:'文稿已生成',stopped:false};
  await runtime.command(f.deviceId,f.token,finish);expect(await result).toEqual({output:'文稿已生成',stopped:false});
  expect(await runtime.command(f.deviceId,f.token,finish)).toEqual({received:true});
  await expect(runtime.command(f.deviceId,'0'.repeat(64),finish)).rejects.toThrow();
  await expect(runtime.command(f.deviceId,f.token,command)).rejects.toThrow('结束');
 }finally{release();runtime.close();await result.catch(()=>{});f.close();}
});
it('Runtime rejects review writes, unlisted paths and test/command actions before invoking tools',async()=>{
 const f=fixture();f.store.put('run',{...f.store.get<any>('run',f.runId),role:'review'});
 const req=f.store.all<any>('execution_request')[0];f.store.put('execution_request',{...req,role:'review'});
 const runtime=new DeviceDocumentRuntime(f.broker,f.runId,f.deviceId,f.files);let calls=0;
 const result=runtime.start({...context(async()=>{calls++;return {content:''};}),role:'review'});const settled=result.catch(e=>e);
 try{
  startRemote(f,runtime);
  for(const args of [{action:'write',path:'document.md',content:'禁止'},{action:'read',path:'../secret'},{action:'test'}])await expect(runtime.command(f.deviceId,f.token,{kind:'tool',sequence:1,args})).rejects.toThrow();
  expect(calls).toBe(0);await runtime.command(f.deviceId,f.token,{kind:'tool',sequence:1,args:{action:'read',path:'document.md'}});expect(calls).toBe(1);
  await runtime.cancel();expect(await settled).toBeInstanceOf(UncertainRunError);
  await expect(runtime.command(f.deviceId,f.token,{kind:'text',sequence:2,text:'迟到'})).rejects.toThrow();
 }finally{runtime.close();await settled;f.close();}
});
it('Runtime rechecks authorization after an asynchronous tool and refuses late results',async()=>{
 const f=fixture(),runtime=new DeviceDocumentRuntime(f.broker,f.runId,f.deviceId,f.files);
 let release!:()=>void,entered!:()=>void;const gate=new Promise<void>(r=>release=r),began=new Promise<void>(r=>entered=r);
 const result=runtime.start(context(async()=>{entered();await gate;return {saved:true};}));const settled=result.catch(e=>e);
 try{
  startRemote(f,runtime);const command=runtime.command(f.deviceId,f.token,{kind:'tool',sequence:1,args:{action:'write',path:'document.md',content:'草稿'}});const failed=command.catch(e=>e);
  await began;f.withdraw();release();expect(await failed).toBeInstanceOf(Error);
  await runtime.cancel();expect(await settled).toBeInstanceOf(UncertainRunError);
 }finally{release();runtime.close();await settled;f.close();}
});
it('permission/config changes invalidate live authorization and prevent late publication',()=>{
 const f=fixture();try{
  const id=f.broker.offer(f.runId,f.deviceId,f.files),p=f.broker.receive(id,f.deviceId,f.token).packet;
  f.broker.start(id,f.deviceId,f.token,deviceTaskHash(p));f.withdraw();
  expect(()=>f.broker.finish(id,f.deviceId,f.token)).toThrow('撤回');
  expect(f.lost).toEqual([{runId:f.runId,started:true}]);
  expect(f.store.get<any>('device_execution',id).state).toBe('unknown');
 }finally{f.close();}
 const g=fixture();try{
  const id=g.broker.offer(g.runId,g.deviceId,g.files),c=g.store.get<any>('agent_connection',g.connectionId);g.store.put('agent_connection',{...c,configVersion:2});
  expect(()=>g.broker.receive(id,g.deviceId,g.token)).toThrow('配置');expect(g.lost[0].started).toBe(false);
 }finally{g.close();}
});
it('lease expiry and controller restart cannot restore old dispatch or grant another start',()=>{
 const f=fixture();try{
  const id=f.broker.offer(f.runId,f.deviceId,f.files),p=f.broker.receive(id,f.deviceId,f.token).packet;
  f.broker.start(id,f.deviceId,f.token,deviceTaskHash(p));f.advance(15000);f.broker.sweep();f.broker.sweep();
  expect(f.lost).toHaveLength(1);expect(()=>f.broker.renew(id,f.deviceId,f.token)).toThrow();
  expect(()=>new DeviceExecution(f.store,f.devices,f.access,f.clock).offer(f.runId,f.deviceId,f.files)).toThrow('失效');
 }finally{f.close();}
});
it('device revocation, false requester confirmation and wrong identity cannot dispatch',()=>{
 const f=fixture();try{
  const id=f.broker.offer(f.runId,f.deviceId,f.files);expect(()=>f.broker.receive(id,f.deviceId,'0'.repeat(64))).toThrow();
  f.devices.revoke('owner',f.deviceId);expect(()=>f.broker.receive(id,f.deviceId,f.token)).toThrow();
 }finally{f.close();}
 const g=fixture();try{
  const r=g.store.get<any>('run',g.runId);g.store.put('run',{...r,confirmedById:'someone-else'});expect(()=>g.broker.offer(g.runId,g.deviceId,g.files)).toThrow('确认');
 }finally{g.close();}
});

it('a real HTTP consumer failure retains its exact local cause, persists only safe diagnostics and sends no reason to the server',async()=>{
 const f=fixture(),dispatch=new DeviceDispatch(f.devices,f.broker),app=fastify({logger:false}),db=new DatabaseSync(':memory:');
 const remote=dispatch.attach(f.runId,f.deviceId,f.files),cloudEvents:unknown[]=[];
 const remoteResult=remote.start({...context(async()=>({saved:true})),event:(kind,text)=>cloudEvents.push({kind,text})}),remoteSettled=remoteResult.catch(error=>error);
 const cause=new Error('协议请求超时：thread/start Bearer should-not-leak /Users/private/account.json');
 let starts=0;const bodies:string[]=[];
 try{
  const hosts=new Set<string>();await registerDeviceRoutes(app,f.devices,{hosts,origins:new Set(),session:()=>undefined},dispatch);
  const origin=await app.listen({host:'127.0.0.1',port:0});hosts.add(new URL(origin).host);
  const client=new DeviceClient(origin,{version:1,origin,deviceId:f.deviceId,deviceToken:f.token},async(input,init)=>{
   if(init?.body)bodies.push(String(init.body));return fetch(input,init);
  });
  const packet=(await client.pollTask())!.packet,journal=new DeviceRunJournal(db);
  const runner=new DeviceDocumentRunner(client,journal,async()=>({cwd:'/synthetic-private',runtime:{
   start:async()=>{starts++;throw cause;},cancel:async()=>{},close:()=>{},
  }}));
  const failed=await runner.run(packet).catch(error=>error);
  expect(failed).toBeInstanceOf(UncertainRunError);expect(failed.cause).toBe(cause);
  expect(failed.message).toBe('设备运行未取得完整回执，状态待核实；不会自动重试');
  expect(journal.failure(f.runId)).toMatchObject({phase:'runtime',code:'rpc-timeout',message:'协议请求超时：thread/start'});
  expect(journal.get(f.runId)?.state).toBe('unknown');expect(await runner.run(packet)).toEqual({state:'unknown',duplicate:true});expect(starts).toBe(1);
  expect(bodies.map(body=>JSON.parse(body).command?.kind).filter(Boolean)).toEqual([]);
  expect(JSON.stringify([...bodies,...cloudEvents,f.store.all('run')])).not.toMatch(/should-not-leak|account.json|thread\/start/);
  await remote.cancel();const cloudFailure=await remoteSettled;
  expect(cloudFailure).toBeInstanceOf(UncertainRunError);expect(cloudFailure.message).not.toMatch(/should-not-leak|account.json|thread\/start/);
  expect(f.broker.local(remote.leaseId!).state).toBe('unknown');
 }finally{remote.close();dispatch.close();await remoteSettled;await app.close();db.close();f.close();}
});
it('lost start and finish acknowledgements retain the causal stage while preventing a second Agent invocation',async()=>{
 for(const step of ['start','finish'] as const){
  const f=fixture(),lease=f.broker.offer(f.runId,f.deviceId,f.files),packet=f.broker.receive(lease,f.deviceId,f.token).packet,db=new DatabaseSync(':memory:');
  try{
   const journal=new DeviceRunJournal(db),cause=new Error('设备通信失败 or secret=never-persist');let starts=0;
   const client={identity:async()=>({deviceId:f.deviceId,ownerId:'owner'}),startTask:async()=>{if(step==='start')throw cause;return {leaseExpiresAt:Date.now()+60000};},taskCommand:async()=>{throw cause;}} as unknown as DeviceClient;
   const runner=new DeviceDocumentRunner(client,journal,async()=>({cwd:'/synthetic-private',runtime:{start:async()=>{starts++;return {output:'synthetic',stopped:false};},cancel:async()=>{},close:()=>{}}}));
   const failed=await runner.run(packet).catch(error=>error);expect(failed.cause).toBe(cause);expect(journal.get(f.runId)?.state).toBe('unknown');
   expect(journal.failure(f.runId)).toMatchObject({phase:step==='start'?'start-ack':'finish-ack',code:'device-transport'});
   expect(await runner.run(packet)).toEqual({state:'unknown',duplicate:true});expect(starts).toBe(step==='start'?0:1);
  }finally{db.close();f.close();}
 }
});

it.each(['accepted','rejected','lost','invalid','revoked'] as const)('HTTP session %s ACK is a persistence barrier, with no task replay',async outcome=>{
 const f=fixture(),dispatch=new DeviceDispatch(f.devices,f.broker),app=fastify({logger:false}),db=new DatabaseSync(':memory:');
 const remote=dispatch.attach(f.runId,f.deviceId,f.files);
 let entered!:()=>void,release!:()=>void,persistenceCalls=0,prompts=0,starts=0;
 const began=new Promise<void>(resolve=>entered=resolve),gate=new Promise<void>(resolve=>release=resolve);
 const remoteResult=remote.start({...context(async()=>({})),session:async(sessionId,turnId,model)=>{
  persistenceCalls++;entered();await gate;
  if(outcome==='rejected')throw Error('synthetic private persistence reason /Users/private/do-not-disclose');
  f.store.put('run',{...f.store.get<any>('run',f.runId),externalSessionId:sessionId,externalTurnId:turnId,actualModel:model});
 }}),remoteSettled=remoteResult.catch(error=>error);
 let running:Promise<unknown>|undefined,duplicate:Promise<unknown>|undefined;
 try{
  const hosts=new Set<string>();await registerDeviceRoutes(app,f.devices,{hosts,origins:new Set(),session:()=>undefined},dispatch);
  const origin=await app.listen({host:'127.0.0.1',port:0});hosts.add(new URL(origin).host);
  const client=new DeviceClient(origin,{version:1,origin,deviceId:f.deviceId,deviceToken:f.token},async(input,init)=>{
   const session=init?.body&&JSON.parse(String(init.body)).command?.kind==='session';
   const response=await fetch(input,init);
   if(session&&(outcome==='lost'||outcome==='invalid')){
    await response.body?.cancel();
    if(outcome==='lost')throw Error('synthetic lost session ACK after the server persisted it');
    return new Response(JSON.stringify({received:false}),{headers:{'Content-Type':'application/json'}});
   }
   return response;
  });
  const packet=(await client.pollTask())!.packet,journal=new DeviceRunJournal(db);
  const runner=new DeviceDocumentRunner(client,journal,async()=>({cwd:'/synthetic-private',runtime:{
   start:async ctx=>{starts++;await ctx.session('synthetic-session',undefined,'fixture');prompts++;return {output:'synthetic',stopped:false};},
   cancel:async()=>{},close:()=>{},
  }}));
  running=runner.run(packet).catch(error=>error);await began;
  expect(prompts).toBe(0);expect(f.store.get<any>('run',f.runId).externalSessionId).toBeUndefined();
  if(outcome==='accepted'){
   // Same sequence while persistence is pending must join the original write.
   duplicate=remote.command(f.deviceId,f.token,{kind:'session',sequence:1,sessionId:'synthetic-session',model:'fixture'});
  }
  if(outcome==='revoked')f.withdraw();
  release();const result=await running;
  expect(persistenceCalls).toBe(1);expect(starts).toBe(1);
  if(outcome==='accepted'){
   expect(await duplicate).toEqual({received:true});expect(result).toEqual({state:'completed',duplicate:false});
   expect(await remoteResult).toEqual({output:'synthetic',stopped:false});expect(prompts).toBe(1);
   expect(journal.get(f.runId)?.state).toBe('completed');
   expect(await runner.run(packet)).toEqual({state:'completed',duplicate:true});
  }else{
   expect(result).toBeInstanceOf(UncertainRunError);expect(prompts).toBe(0);
   expect(journal.failure(f.runId)?.phase).toBe('session-ack');expect(journal.get(f.runId)?.state).toBe('unknown');
   expect(await runner.run(packet)).toEqual({state:'unknown',duplicate:true});
   expect(JSON.stringify([journal.failure(f.runId),f.store.all('run')])).not.toContain('do-not-disclose');
   await remote.cancel();expect(await remoteSettled).toBeInstanceOf(UncertainRunError);
  }
  expect(prompts).toBe(outcome==='accepted'?1:0);expect(starts).toBe(1);
  if(outcome!=='rejected')expect(f.store.get<any>('run',f.runId).externalSessionId).toBe('synthetic-session');
 }finally{release();await running;await duplicate?.catch(()=>{});remote.close();dispatch.close();await remoteSettled;await app.close();db.close();f.close();}
});
