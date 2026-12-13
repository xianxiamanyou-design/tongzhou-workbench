import {expect,it,vi} from 'vitest';
import {DatabaseSync} from 'node:sqlite';
import {createHash,randomUUID} from 'node:crypto';
import {DeviceRunJournal} from '../apps/worker/src/device-run-journal.js';
import {DeviceDocumentRunner} from '../apps/worker/src/device-document-runner.js';
import {reconcileDeviceRun} from '../apps/worker/src/device-reconciliation.js';
import type {DeviceClient} from '../apps/worker/src/device-client.js';
import {deviceDocumentTaskSchema} from '../packages/contracts/src/device-task.js';

const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
function packet(){return deviceDocumentTaskSchema.parse({protocolVersion:1,runId:randomUUID(),requestId:randomUUID(),authorizationId:randomUUID(),
 projectId:randomUUID(),taskId:randomUUID(),deviceId:randomUUID(),ownerId:'synthetic-owner',connectionId:'synthetic-connection',configVersion:1,
 model:'synthetic-model',role:'develop',kind:'document',input:'synthetic',inputHash:hash('synthetic'),
 files:[{path:'document.md',content:'',hash:hash(''),writable:true}],expiresAt:new Date(Date.now()+60000).toISOString(),maxDurationMs:60000});}
function fixture(){
 const db=new DatabaseSync(':memory:'),journal=new DeviceRunJournal(db),task=packet();
 journal.receive(task,task.deviceId,task.ownerId);journal.reserveStart(task);journal.interrupt(task.runId,{phase:'finish-ack',error:Error('设备通信失败')});
 return {db,journal,task,close:()=>db.close()};
}

it('lost accepted finish ACK permits only human reconciliation, keeps evidence and does not replay the old task',async()=>{
 const db=new DatabaseSync(':memory:'),journal=new DeviceRunJournal(db),task=packet();let dropFinish=true,starts=0,remoteState:'running'|'succeeded'='running';
 const client={identity:async()=>({deviceId:task.deviceId,ownerId:task.ownerId}),startTask:async()=>({leaseExpiresAt:Date.now()+60000}),
  taskCommand:async(_id:string,command:{kind:string})=>{if(command.kind==='finish'){remoteState='succeeded';if(dropFinish)throw Error('设备通信失败');}return {received:true};},
  runStatus:vi.fn(async(runId:string)=>({runId,state:remoteState})),acknowledgeStopped:vi.fn(async(runId:string)=>({runId,state:'stopped' as const}))} as unknown as DeviceClient;
 const runner=new DeviceDocumentRunner(client,journal,async()=>({cwd:'/synthetic-unused',runtime:{start:async()=>{starts++;return {output:'synthetic result',stopped:false};},cancel:async()=>{},close:()=>{}}}));
 try{
  await expect(runner.run(task)).rejects.toThrow('状态待核实');expect(remoteState).toBe('succeeded');expect(journal.hasUnresolved()).toBe(true);
  const before=journal.get(task.runId),failure=journal.failure(task.runId),confirmStopped=vi.fn(async()=>true);
  await expect(reconcileDeviceRun({runId:task.runId,client,journal,confirmStopped})).resolves.toEqual({reconciled:true});
  expect(confirmStopped).toHaveBeenCalledTimes(1);expect(client.acknowledgeStopped).not.toHaveBeenCalled();
  expect(journal.get(task.runId)).toEqual({...before,state:'cancelled'});expect(journal.failure(task.runId)).toEqual(failure);expect(journal.hasUnresolved()).toBe(false);
  expect(await runner.run(task)).toEqual({state:'cancelled',duplicate:true});expect(journal.reserveStart(task)).toBe(false);expect(starts).toBe(1);
  dropFinish=false;const fresh={...task,runId:randomUUID(),requestId:randomUUID(),authorizationId:randomUUID()};
  expect(await runner.run(fresh)).toEqual({state:'completed',duplicate:false});expect(starts).toBe(2);
 }finally{db.close();}
});

it.each(['succeeded','failed','stopped'] as const)('reconciles exact server %s only after confirmation without changing server history',async state=>{
 const f=fixture(),client={runStatus:vi.fn(async(runId:string)=>({runId,state})),acknowledgeStopped:vi.fn(async(runId:string)=>({runId,state:'stopped' as const}))};
 try{
  const before=f.journal.get(f.task.runId);
  expect(await reconcileDeviceRun({runId:f.task.runId,client,journal:f.journal,confirmStopped:async()=>false})).toEqual({reconciled:false});expect(f.journal.get(f.task.runId)).toEqual(before);
  expect(await reconcileDeviceRun({runId:f.task.runId,client,journal:f.journal,confirmStopped:async()=>true})).toEqual({reconciled:true});
  expect(f.journal.get(f.task.runId)).toEqual({...before,state:'cancelled'});expect(client.acknowledgeStopped).not.toHaveBeenCalled();
 }finally{f.close();}
});

it('a failed local completion write can be reconciled after exact server success without inventing a result hash',async()=>{
 const db=new DatabaseSync(':memory:'),journal=new DeviceRunJournal(db),task=packet();let accepted=false;
 const client={identity:async()=>({deviceId:task.deviceId,ownerId:task.ownerId}),startTask:async()=>({leaseExpiresAt:Date.now()+60000}),
  taskCommand:async()=>{accepted=true;return {received:true};},runStatus:async(runId:string)=>({runId,state:'succeeded' as const}),
  acknowledgeStopped:async()=>{throw Error('must not rewrite server success');}} as unknown as DeviceClient;
 const runner=new DeviceDocumentRunner(client,journal,async()=>({cwd:'/synthetic-unused',runtime:{start:async()=>({output:'synthetic',stopped:false}),cancel:async()=>{},close:()=>{}}}));
 const complete=vi.spyOn(journal,'complete').mockImplementationOnce(()=>{throw Error('synthetic journal write failure');});
 try{
  await expect(runner.run(task)).rejects.toThrow('状态待核实');expect(accepted).toBe(true);expect(journal.failure(task.runId)?.phase).toBe('journal-complete');
  await reconcileDeviceRun({runId:task.runId,client,journal,confirmStopped:async()=>true});
  expect(journal.get(task.runId)).toMatchObject({state:'cancelled',result_hash:null});expect(complete).toHaveBeenCalledTimes(1);expect(journal.hasUnresolved()).toBe(false);
 }finally{complete.mockRestore();db.close();}
});

it('an unknown server run requires its exact stopped acknowledgement, then preserves the local run ID',async()=>{
 const f=fixture(),client={runStatus:vi.fn(async(runId:string)=>({runId,state:'unknown' as const})),acknowledgeStopped:vi.fn(async(runId:string)=>({runId,state:'stopped' as const}))};
 try{await reconcileDeviceRun({runId:f.task.runId,client,journal:f.journal,confirmStopped:async()=>true});expect(client.acknowledgeStopped).toHaveBeenCalledWith(f.task.runId);expect(f.journal.get(f.task.runId)?.state).toBe('cancelled');}finally{f.close();}
});

it.each(['queued','running','waiting_approval','stopping'] as const)('keeps the block for server %s without asking for confirmation',async state=>{
 const f=fixture(),confirmStopped=vi.fn(async()=>true),client={runStatus:async(runId:string)=>({runId,state}),acknowledgeStopped:vi.fn(async(runId:string)=>({runId,state:'stopped' as const}))};
 try{await expect(reconcileDeviceRun({runId:f.task.runId,client,journal:f.journal,confirmStopped})).rejects.toThrow();expect(confirmStopped).not.toHaveBeenCalled();expect(client.acknowledgeStopped).not.toHaveBeenCalled();expect(f.journal.hasUnresolved()).toBe(true);}finally{f.close();}
});

it.each(['wrong-run','changed-status','changed-local','failed-read','wrong-ack','lost-ack'] as const)('keeps local evidence on %s during reconciliation',async scenario=>{
 const f=fixture();let reads=0;
 const client={runStatus:async(runId:string)=>{
  reads++;if(scenario==='failed-read')throw Error('synthetic network failure');
  return {runId:scenario==='wrong-run'?randomUUID():runId,state:scenario==='changed-status'&&reads>1?'running' as const:'unknown' as const};
 },acknowledgeStopped:vi.fn(async(runId:string)=>{if(scenario==='lost-ack')throw Error('synthetic lost ACK');return {runId:scenario==='wrong-ack'?randomUUID():runId,state:'stopped' as const};})};
 try{
  const before=f.journal.get(f.task.runId),confirmStopped=async()=>{if(scenario==='changed-local')f.db.prepare("UPDATE device_runs SET packet_hash=? WHERE run_id=?").run(hash('changed'),f.task.runId);return true;};
  await expect(reconcileDeviceRun({runId:f.task.runId,client,journal:f.journal,confirmStopped})).rejects.toThrow();
  expect(f.journal.get(f.task.runId)).toEqual({...before,...(scenario==='changed-local'?{packet_hash:hash('changed')}:{})});
 }finally{f.close();}
});

it('manual reconciliation cannot turn a lost Goal result into proof for the original second step',async()=>{
 const f=fixture(),base=packet(),startedAt=Date.now()-1000,first=deviceDocumentTaskSchema.parse({...base,protocolVersion:3,localApprovalId:randomUUID(),policyFingerprint:hash('policy'),
  goal:{id:randomUUID(),scopeHash:hash('scope'),step:1,maxSteps:2,maxMinutes:2,startedAt:new Date(startedAt).toISOString(),deadline:new Date(startedAt+120000).toISOString(),continuationId:randomUUID(),continuationHash:hash('continuation')}});
 try{
  f.journal.receive(first,first.deviceId,first.ownerId);f.journal.reserveStart(first);f.journal.interrupt(first.runId);
  await reconcileDeviceRun({runId:first.runId,journal:f.journal,client:{runStatus:async(runId:string)=>({runId,state:'succeeded'}),acknowledgeStopped:async()=>{throw Error('must not change server success');}},confirmStopped:async()=>true});
  if(first.protocolVersion!==3)throw Error('fixture');
  const review={...first,runId:randomUUID(),requestId:randomUUID(),authorizationId:randomUUID(),role:'review',parentVersionId:randomUUID(),files:first.files.map(file=>({...file,writable:false})),goal:{...first.goal,step:2,continuationId:randomUUID(),continuationHash:hash('second')}};
  expect(()=>f.journal.receive(review,first.deviceId,first.ownerId)).toThrow('完整本机回执');expect(f.journal.get(first.runId)?.state).toBe('cancelled');
 }finally{f.close();}
});
