import {afterEach,describe,expect,it} from 'vitest';
import {mkdtemp,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Engine} from '../apps/server/src/engine.js';
import {Auth} from '../apps/server/src/auth.js';
import {Collab} from '../apps/server/src/collab.js';
import {Connections} from '../apps/server/src/connections.js';
import {Engineering} from '../apps/server/src/engineering.js';
import {Discussion} from '../apps/server/src/discussion.js';
import {id} from '../apps/server/src/store.js';
const cleanups:(()=>Promise<void>)[]=[];
afterEach(async()=>{for(const cleanup of cleanups.splice(0).reverse())await cleanup();});
async function fixture(){
 const root=await realpath(await mkdtemp(join(tmpdir(),'tongzhou-chat-recovery-test-')));
 let runtimeCalls=0,confirmAttempts=0;
 const engine=new Engine(root,()=>{runtimeCalls++;throw Error('SYNTHETIC_RUNTIME_FORBIDDEN');},true,'local','darwin');
 const auth=new Auth(engine.store),owner=auth.bootstrap(auth.prepareBootstrap()!,'合成负责人','synthetic-recovery-password').user.id;
 const collab=new Collab(engine,auth),connections=new Connections(engine,collab),discussion=new Discussion(engine,collab,connections,new Engineering(engine,collab));
 const personal=collab.createProject(owner,{name:'合成个人',visibility:'private'}),shared=collab.createProject(owner,{name:'合成共享',visibility:'shared'});
 const peer=collab.acceptInvite(collab.createInvite(shared.id,owner).token,undefined,'合成成员','synthetic-peer-password').user.id;
 const connectionId='agent-connection-codex',connection=engine.store.get<any>('agent_connection',connectionId);
 const ready={...connection,name:'合成AI',health:'ready',defaultModel:'synthetic-a',projectIds:[personal.id,shared.id],models:[{id:'synthetic-a',supportedReasoningEfforts:['low','high']},{id:'synthetic-b',supportedReasoningEfforts:['low','high']}]};
 engine.store.put('agent_connection',ready);connections.checking=true;
 discussion.setPreference(personal.id,owner,{connectionId,model:'synthetic-a',effort:'low'});
 collab.confirmRequest=(()=>{confirmAttempts++;throw Error('SYNTHETIC_CONFIRM_FORBIDDEN_ON_RECOVERY');}) as typeof collab.confirmRequest;
 const counts=()=>({messages:engine.store.all('message').length,tasks:engine.store.all('task').length,requests:engine.store.all('execution_request').length,runs:engine.store.all('run').length,confirmAttempts,runtimeCalls});
 const personalInput={clientId:id(),text:'合成原消息'},mentionInput={clientId:id(),text:'@合成AI 合成共享消息',connectionIds:[connectionId]};
 cleanups.push(async()=>{try{expect(runtimeCalls).toBe(0);expect(engine.store.all('run')).toHaveLength(0);}finally{await engine.shutdown();await rm(root,{recursive:true,force:true});}});
 return {engine,auth,owner,peer,collab,connections,discussion,personal,shared,connectionId,ready,counts,personalInput,mentionInput};
}
describe('chat send recovery returns existing records without execution',()=>{
 it('treats omitted choices and the same explicit fixed choices as the existing normalized input',async()=>{
  const f=await fixture(),original=f.discussion.personalChat(f.personal.id,f.owner,f.personalInput),before=f.counts();
  f.connections.checking=false;
  const again=f.discussion.personalChat(f.personal.id,f.owner,{...f.personalInput,connectionId:f.connectionId,model:'synthetic-a',effort:'low'});
  expect(again.message.id).toBe(original.message.id);expect(again.request?.id).toBe(original.request?.id);expect(f.counts()).toEqual(before);
 });
 it.each(['unchecked','disabled','missing-model','changed-preference'])('personal recovery survives %s and never confirms the pending request',async change=>{
  const f=await fixture(),original=f.discussion.personalChat(f.personal.id,f.owner,f.personalInput),before=f.counts();
  if(change==='changed-preference')f.discussion.setPreference(f.personal.id,f.owner,{connectionId:f.connectionId,model:'synthetic-b',effort:'high'});
  else f.engine.store.put('agent_connection',{...f.ready,...(change==='unchecked'?{health:'unchecked'}:change==='disabled'?{state:'disabled'}:{models:[]})});
  f.connections.checking=false;
  const again=f.discussion.personalChat(f.personal.id,f.owner,f.personalInput);
  expect(again.message.id).toBe(original.message.id);expect(again.request?.id).toBe(original.request?.id);
  expect(again.request?.state).toBe('pending');expect(again.startError).toMatch(/核对|未.*启动/);expect(f.counts()).toEqual(before);
 });
 it.each(['default-model','name','unavailable'])('shared recovery survives changed %s and keeps original fixed model',async change=>{
  const f=await fixture(),original=f.discussion.sharedMention(f.shared.id,f.owner,f.mentionInput),before=f.counts();
  f.engine.store.put('agent_connection',{...f.ready,...(change==='default-model'?{defaultModel:'synthetic-b'}:change==='name'?{name:'新名字'}:{health:'unchecked'})});
  const again=f.discussion.sharedMention(f.shared.id,f.owner,f.mentionInput);
  expect(again.message.id).toBe(original.message.id);expect(again.requests.map(r=>r.id)).toEqual(original.requests.map(r=>r.id));
  expect(again.requests[0].modelAtRequest).toBe('synthetic-a');expect(f.counts()).toEqual(before);
 });
 it.each(['pending','started','cancelled','rejected','expired'])('personal %s receipt is only read back',async state=>{
  const f=await fixture(),original=f.discussion.personalChat(f.personal.id,f.owner,f.personalInput);
  f.engine.store.put('execution_request',{...original.request!,state});const before=f.counts();f.connections.checking=false;
  const again=f.discussion.personalChat(f.personal.id,f.owner,f.personalInput);
  expect(again.request?.id).toBe(original.request?.id);expect(again.request?.state).toBe(state);expect(f.counts()).toEqual(before);
 });
 it('rejects changed personal text, reply, explicit connection/model/effort and unknown fields',async()=>{
  const f=await fixture();f.discussion.personalChat(f.personal.id,f.owner,f.personalInput);const before=f.counts();f.connections.checking=false;
  for(const changed of [{text:'另一问题'},{replyToEntryId:id()},{connectionId:'other'},{model:'synthetic-b'},{effort:'high'},{unexpected:true}])expect(()=>f.discussion.personalChat(f.personal.id,f.owner,{...f.personalInput,...changed})).toThrow();
  expect(f.counts()).toEqual(before);
 });
 it('rejects changed shared text/reply/targets and cannot reuse a grounded question as chat',async()=>{
  const f=await fixture(),original=f.discussion.sharedMention(f.shared.id,f.owner,f.mentionInput),before=f.counts();
  for(const changed of [{text:'@合成AI 另一问题'},{replyToEntryId:id()},{connectionIds:['other']}])expect(()=>f.discussion.sharedMention(f.shared.id,f.owner,{...f.mentionInput,...changed})).toThrow();
  const task=f.engine.store.get<any>('task',original.requests[0].taskId);f.engine.store.put('task',{...task,conversationMode:'grounded'});
  expect(()=>f.discussion.sharedMention(f.shared.id,f.owner,f.mentionInput)).toThrow();expect(f.counts()).toEqual(before);
 });
 it('a saved message without a task/request returns an explicit incomplete error and stays unchanged',async()=>{
  const f=await fixture(),create=f.collab.createRequest;
  f.collab.createRequest=(()=>{throw Error('SYNTHETIC_PREPARATION_FAILURE');}) as typeof f.collab.createRequest;
  expect(()=>f.discussion.personalChat(f.personal.id,f.owner,f.personalInput)).toThrow('SYNTHETIC_PREPARATION_FAILURE');f.collab.createRequest=create;
  const before=f.counts();expect(before.messages).toBe(1);expect(before.requests).toBe(0);f.connections.checking=false;
  expect(()=>f.discussion.personalChat(f.personal.id,f.owner,f.personalInput)).toThrow(/消息已保存.*未完成/);expect(f.counts()).toEqual(before);
 });
 it('a missing or foreign execution request is not replaced or returned',async()=>{
  const f=await fixture(),original=f.discussion.sharedMention(f.shared.id,f.owner,f.mentionInput);
  f.engine.store.put('execution_request',{...original.requests[0],requestedById:f.peer});const before=f.counts();
  expect(()=>f.discussion.sharedMention(f.shared.id,f.owner,f.mentionInput)).toThrow();expect(f.counts()).toEqual(before);
  f.engine.store.delete('execution_request',original.requests[0].id);const missing=f.counts();
  expect(()=>f.discussion.sharedMention(f.shared.id,f.owner,f.mentionInput)).toThrow(/消息已保存.*未完成/);expect(f.counts()).toEqual(missing);
 });
 it('two-target recovery keeps the original order and rejects a missing second request',async()=>{
  const f=await fixture(),second=f.engine.store.get<any>('agent_connection','agent-connection-hermes');
  f.engine.store.put('agent_connection',{...second,name:'合成AI2',health:'ready',defaultModel:'synthetic-b',projectIds:[f.shared.id],models:f.ready.models});
  const input={...f.mentionInput,text:'@合成AI @合成AI2 合成共同问题',connectionIds:[f.connectionId,second.id]},original=f.discussion.sharedMention(f.shared.id,f.owner,input),before=f.counts();
  expect(()=>f.discussion.sharedMention(f.shared.id,f.owner,{...input,connectionIds:[...input.connectionIds].reverse()})).toThrow();expect(f.counts()).toEqual(before);
  expect(f.discussion.sharedMention(f.shared.id,f.owner,input).requests.map(r=>r.id)).toEqual(original.requests.map(r=>r.id));
  f.engine.store.delete('execution_request',original.requests[1].id);const missing=f.counts();
  expect(()=>f.discussion.sharedMention(f.shared.id,f.owner,input)).toThrow(/消息已保存.*未完成/);expect(f.counts()).toEqual(missing);
 });
 it('a current member with revoked AI writing permission may only recover their own saved receipt',async()=>{
  const f=await fixture(),member=f.engine.store.all<any>('membership').find(m=>m.projectId===f.shared.id&&m.userId===f.peer)!;
  f.engine.store.put('membership',{...member,joinedVia:'social'});
  const access={id:`work-access:${f.shared.id}`,projectId:f.shared.id,revision:1,writers:[{userId:f.peer,membershipId:member.id}],updatedAt:new Date().toISOString()};
  f.engine.store.put('work_access',access);const original=f.discussion.sharedMention(f.shared.id,f.peer,f.mentionInput);
  f.engine.store.put('work_access',{...access,revision:2,writers:[]});const before=f.counts();
  const again=f.discussion.sharedMention(f.shared.id,f.peer,f.mentionInput);expect(again.message.id).toBe(original.message.id);expect(again.requests[0].id).toBe(original.requests[0].id);
  expect(()=>f.discussion.sharedMention(f.shared.id,f.peer,{...f.mentionInput,clientId:id()})).toThrow();expect(f.counts()).toEqual(before);
 });
 it('a disabled owner cannot bypass the current account check on personal recovery',async()=>{
  const f=await fixture();f.discussion.personalChat(f.personal.id,f.owner,f.personalInput);const user=f.engine.store.get<any>('user',f.owner);
  f.engine.store.put('user',{...user,disabledAt:new Date().toISOString()});const before=f.counts();
  expect(()=>f.discussion.personalChat(f.personal.id,f.owner,f.personalInput)).toThrow();expect(f.counts()).toEqual(before);
 });
 it('a removed member and an unrelated project cannot read an original receipt',async()=>{
  const f=await fixture();f.discussion.sharedMention(f.shared.id,f.peer,f.mentionInput);
  const member=f.engine.store.all<any>('membership').find(m=>m.projectId===f.shared.id&&m.userId===f.peer)!;f.engine.store.delete('membership',member.id);const before=f.counts();
  expect(()=>f.discussion.sharedMention(f.shared.id,f.peer,f.mentionInput)).toThrow();
  expect(()=>f.discussion.personalChat(f.personal.id,f.peer,{...f.personalInput,clientId:f.mentionInput.clientId})).toThrow();expect(f.counts()).toEqual(before);
 });
 it('a readable project never returns another author receipt for a reused clientId',async()=>{
  const f=await fixture();f.discussion.sharedMention(f.shared.id,f.owner,f.mentionInput);f.engine.store.put('agent_connection',{...f.ready,health:'unchecked'});const before=f.counts();
  expect(()=>f.discussion.sharedMention(f.shared.id,f.peer,f.mentionInput)).toThrow();expect(f.counts()).toEqual(before);
 });
 it('does not return a receipt for a deleted task or a mismatched fixed-input hash',async()=>{
  const f=await fixture(),original=f.discussion.personalChat(f.personal.id,f.owner,f.personalInput),taskId=original.request!.taskId,task=f.engine.store.get<any>('task',taskId);
  f.engine.store.put('task',{...task,questionRequestHash:'0'.repeat(64)});const before=f.counts();
  expect(()=>f.discussion.personalChat(f.personal.id,f.owner,f.personalInput)).toThrow();expect(f.counts()).toEqual(before);
  f.engine.store.put('task',task);f.engine.store.put('task_management',{id:`task-management:${taskId}`,taskId,deleted:true});
  expect(()=>f.discussion.personalChat(f.personal.id,f.owner,f.personalInput)).toThrow('回收站');expect(f.counts()).toEqual(before);
 });
 it('a preparation failure before any message still follows normal validation on the next attempt',async()=>{
  const f=await fixture();f.engine.store.put('agent_connection',{...f.ready,health:'unchecked'});const before=f.counts();
  expect(()=>f.discussion.personalChat(f.personal.id,f.owner,f.personalInput)).toThrow();expect(f.counts()).toEqual(before);
  f.engine.store.put('agent_connection',f.ready);const result=f.discussion.personalChat(f.personal.id,f.owner,f.personalInput);
  expect(result.message.text).toBe(f.personalInput.text);expect(result.request?.state).toBe('pending');expect(f.counts().requests).toBe(1);expect(f.counts().confirmAttempts).toBe(0);
 });
});
