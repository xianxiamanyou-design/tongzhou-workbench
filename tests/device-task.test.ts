import {it,expect} from 'vitest';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID,createHash} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {deviceDocumentTaskSchema,deviceTaskHash} from '../packages/contracts/src/device-task.js';
import {deviceGoalPolicySchema,deviceConnectionGrantSchema,deviceInspectionSchema} from '../packages/contracts/src/device-connection.js';
import {DeviceRunJournal} from '../apps/worker/src/device-run-journal.js';
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
function packet(){return {protocolVersion:1 as const,runId:randomUUID(),requestId:randomUUID(),authorizationId:randomUUID(),projectId:randomUUID(),taskId:randomUUID(),ownerId:'owner',deviceId:randomUUID(),connectionId:'connection',configVersion:1,model:'fixture-model',role:'develop' as const,kind:'document' as const,input:'固定要求',inputHash:hash('固定要求'),files:[{path:'document.md',content:'',hash:hash(''),writable:true}],expiresAt:new Date(Date.now()+60000).toISOString(),maxDurationMs:60000};}
function goalPacket(){
 const start=Date.now()-1000;
 return {...packet(),protocolVersion:3 as const,localApprovalId:randomUUID(),policyFingerprint:'a'.repeat(64),
  goal:{id:randomUUID(),scopeHash:'b'.repeat(64),step:1 as const,maxSteps:2 as const,maxMinutes:2,startedAt:new Date(start).toISOString(),deadline:new Date(start+120000).toISOString(),continuationId:randomUUID(),continuationHash:'c'.repeat(64)}};
}
function reviewPacket(p:ReturnType<typeof goalPacket>){
 return {...p,runId:randomUUID(),requestId:randomUUID(),authorizationId:randomUUID(),role:'review' as const,parentVersionId:randomUUID(),
  files:p.files.map(f=>({...f,writable:false})),goal:{...p.goal,step:2 as const,continuationId:randomUUID(),continuationHash:'d'.repeat(64)}};
}
it('validates document-only immutable input without granting new file or command authority',()=>{
 const p=packet();expect(deviceTaskHash(p)).toHaveLength(64);
 for(const bad of [{...p,input:'changed'},{...p,command:'shell'},{...p,role:'review'},{...p,files:[{...p.files[0],path:'../document.md'}]},{...p,files:[p.files[0],p.files[0]]},{...p,files:[{...p.files[0],content:'changed'}]}])expect(()=>deviceDocumentTaskSchema.parse(bad)).toThrow();
});
it('persists start-before-call replay guard through another process connection, never restarts an uncertain task',()=>{
 const root=mkdtempSync(join(tmpdir(),'relay-device-journal-')),path=join(root,'journal.sqlite');let db=new DatabaseSync(path);
 try{
  const p=packet(),first=new DeviceRunJournal(db);first.receive(p,p.deviceId,p.ownerId);
  expect(first.reserveStart(p)).toBe(true);expect(first.reserveStart(p)).toBe(false);db.close();db=new DatabaseSync(path);
  const second=new DeviceRunJournal(db);expect(second.receive(p,p.deviceId,p.ownerId)).toEqual({state:'started',duplicate:true});
  expect(second.reserveStart(p)).toBe(false);expect(second.interrupt(p.runId)).toBe('unknown');
  expect(()=>second.complete(p.runId,hash('result'))).toThrow();expect(second.reserveStart(p)).toBe(false);
 }finally{db.close();rmSync(root,{recursive:true,force:true});}
});
it('rejects foreign, expired or changed packets and coalesces only identical completed results',()=>{
 const db=new DatabaseSync(':memory:');try{
  const journal=new DeviceRunJournal(db),p=packet();
  expect(()=>journal.receive(p,randomUUID(),p.ownerId)).toThrow();expect(()=>journal.receive(p,p.deviceId,'other')).toThrow();
  expect(()=>journal.receive(p,p.deviceId,p.ownerId,Date.now()+120000)).toThrow();journal.receive(p,p.deviceId,p.ownerId);
  expect(()=>journal.receive({...p,model:'different'},p.deviceId,p.ownerId)).toThrow();
  expect(()=>journal.receive({...p,runId:randomUUID()},p.deviceId,p.ownerId)).toThrow();
  expect(journal.reserveStart(p)).toBe(true);expect(journal.complete(p.runId,hash('result'))).toBe(true);expect(journal.complete(p.runId,hash('result'))).toBe(false);
  expect(()=>journal.complete(p.runId,hash('different'))).toThrow();
  const pending=packet();journal.receive(pending,pending.deviceId,pending.ownerId);expect(journal.interrupt(pending.runId)).toBe('cancelled');expect(journal.reserveStart(pending)).toBe(false);
 }finally{db.close();}
});
it('V3 fixes two document roles, parent and cumulative bounds without broadening V1/V2',()=>{
 const p=goalPacket(),review=reviewPacket(p);
 expect(deviceDocumentTaskSchema.parse(p).protocolVersion).toBe(3);expect(deviceTaskHash(review)).toHaveLength(64);
 const bad=[
  {...p,role:'revise'},{...p,role:'review'}, {...review,parentVersionId:undefined},{...review,role:'develop'},
  {...p,goal:{...p.goal,step:3}},{...p,goal:{...p.goal,maxSteps:3}},{...p,goal:{...p.goal,maxMinutes:31}},
  {...p,goal:{...p.goal,deadline:new Date(Date.parse(p.goal.startedAt)+120001).toISOString()}},
  {...p,expiresAt:new Date(Date.parse(p.goal.deadline)+1).toISOString()},{...p,maxDurationMs:120001},
  {...p,localApprovalId:undefined},{...p,policyFingerprint:undefined},{...p,allowTests:true},
  {...p,delegation:{grantId:randomUUID(),actorId:'friend',ownerId:p.ownerId,controlRevision:1}},
  {...p,localWorkspace:{bindingId:randomUUID(),deviceId:randomUUID(),documentPath:'稿.md',baseManifestHash:'e'.repeat(64)}},
  {...p,protocolVersion:1},{...p,protocolVersion:2},
 ];
 for(const value of bad)expect(()=>deviceDocumentTaskSchema.parse(value)).toThrow();
 const old=packet();expect(deviceTaskHash(old)).toBe(hash(JSON.stringify(old)));
 expect(()=>deviceDocumentTaskSchema.parse({...old,protocolVersion:2,delegation:{grantId:randomUUID(),actorId:'friend',ownerId:old.ownerId,controlRevision:1}})).not.toThrow();
});
it('Goal policy and protocol support are explicit optional metadata, never inferred for old grants',()=>{
 const policy={protocolVersion:3,maxSteps:2,maxMinutes:6,maxStepDurationMs:180000};
 expect(deviceGoalPolicySchema.parse(policy)).toEqual(policy);
 for(const patch of [{protocolVersion:2},{maxSteps:3},{maxMinutes:0},{maxMinutes:31},{maxStepDurationMs:999},{maxStepDurationMs:600001},{allowRevision:true}])
  expect(()=>deviceGoalPolicySchema.parse({...policy,...patch})).toThrow();
 const grant={connectionId:randomUUID(),configVersion:1,approvalId:randomUUID(),policyFingerprint:'a'.repeat(64),model:'fixture',expiresAt:new Date(Date.now()+60000).toISOString()};
 expect(deviceConnectionGrantSchema.parse(grant).goalPolicy).toBeUndefined();expect(deviceConnectionGrantSchema.parse({...grant,goalPolicy:policy}).goalPolicy).toEqual(policy);
 const inspection={inspectionId:randomUUID(),connectionId:grant.connectionId,configVersion:1,version:'fixture',adapterVersion:'fixture',policyFingerprint:grant.policyFingerprint,checks:{installed:true,authenticated:null,protocol:true,controlledTools:true,stop:true,reconcile:true},models:[]};
 expect(deviceInspectionSchema.parse(inspection).goalProtocolVersion).toBeUndefined();expect(deviceInspectionSchema.parse({...inspection,goalProtocolVersion:3}).goalProtocolVersion).toBe(3);
 expect(()=>deviceInspectionSchema.parse({...inspection,goalProtocolVersion:2})).toThrow();
});
it('Goal journal only admits review after the same locally completed first step, never replays under new IDs',()=>{
 const db=new DatabaseSync(':memory:');try{
  const journal=new DeviceRunJournal(db),p=goalPacket(),review=reviewPacket(p);
  expect(()=>journal.receive(review,p.deviceId,p.ownerId)).toThrow('完整本机回执');
  journal.receive(p,p.deviceId,p.ownerId);expect(journal.reserveStart(p)).toBe(true);
  expect(()=>journal.receive(review,p.deviceId,p.ownerId)).toThrow('完整本机回执');
  expect(()=>journal.receive({...p,runId:randomUUID(),requestId:randomUUID()},p.deviceId,p.ownerId)).toThrow('同一步');
  journal.complete(p.runId,hash('first-result'));expect(journal.receive(review,p.deviceId,p.ownerId)).toEqual({state:'received',duplicate:false});
  expect(journal.reserveStart(review)).toBe(true);journal.complete(review.runId,hash('review-result'));
  expect(journal.receive(review,p.deviceId,p.ownerId)).toEqual({state:'completed',duplicate:true});
  expect(journal.reserveStart(review)).toBe(false);
  expect(()=>journal.receive({...review,runId:randomUUID(),requestId:randomUUID()},p.deviceId,p.ownerId)).toThrow('同一步');
 }finally{db.close();}
});
it('Goal journal fixes identity, directory and original time budget across steps',()=>{
 const mutations=(p:ReturnType<typeof goalPacket>)=>[
  {projectId:randomUUID()},{taskId:randomUUID()},{deviceId:randomUUID()},{ownerId:'other'},
  {goal:{...p.goal,step:2,scopeHash:'f'.repeat(64)}},
  {goal:{...p.goal,step:2,startedAt:new Date(Date.parse(p.goal.startedAt)+1000).toISOString(),deadline:new Date(Date.parse(p.goal.deadline)+1000).toISOString()}},
  {localWorkspace:{bindingId:randomUUID(),deviceId:p.deviceId,documentPath:'other.md',baseManifestHash:'e'.repeat(64)}},
 ];
 const db=new DatabaseSync(':memory:');try{
  const journal=new DeviceRunJournal(db),p=goalPacket();journal.receive(p,p.deviceId,p.ownerId);journal.reserveStart(p);journal.complete(p.runId,hash('done'));
  for(const patch of mutations(p)){
   const review={...reviewPacket(p),...patch};expect(()=>journal.receive(review,review.deviceId,review.ownerId)).toThrow();
  }
  expect(()=>journal.reserveStart(p,Date.parse(p.goal.deadline)+1)).toThrow('时限');
 }finally{db.close();}
});
it('Goal journal preserves unknown first steps across reopen and does not unlock review after manual stopped reconciliation',()=>{
 const root=mkdtempSync(join(tmpdir(),'relay-goal-journal-')),path=join(root,'journal.sqlite');let db=new DatabaseSync(path);
 try{
  const p=goalPacket(),review=reviewPacket(p),first=new DeviceRunJournal(db);first.receive(p,p.deviceId,p.ownerId);first.reserveStart(p);
  db.close();db=new DatabaseSync(path);const second=new DeviceRunJournal(db);second.recoverInterrupted();
  expect(second.get(p.runId)?.state).toBe('unknown');expect(second.reserveStart(p)).toBe(false);
  expect(()=>second.receive(review,p.deviceId,p.ownerId)).toThrow('完整本机回执');second.acknowledgeStopped(p.runId);
  expect(()=>second.receive(review,p.deviceId,p.ownerId)).toThrow('完整本机回执');
  expect(()=>second.receive({...p,runId:randomUUID(),requestId:randomUUID()},p.deviceId,p.ownerId)).toThrow('同一步');
 }finally{db.close();rmSync(root,{recursive:true,force:true});}
});
