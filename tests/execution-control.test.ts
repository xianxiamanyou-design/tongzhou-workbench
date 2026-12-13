import { expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMockHostEngine } from './mock-host-engine.js';
import { Auth } from '../apps/server/src/auth.js';
import { Collab } from '../apps/server/src/collab.js';
import { Connections } from '../apps/server/src/connections.js';
import { WorkConversations } from '../apps/server/src/work-conversations.js';
import { id } from '../apps/server/src/store.js';
import { createApp } from '../apps/server/src/app.js';
import type { ExecutionDelegation } from '../packages/contracts/src/execution-control.js';

async function fixture() {
  const root=await mkdtemp(join(tmpdir(),'tongzhou-control-'));
  const engine=createMockHostEngine(root),auth=new Auth(engine.store),owner=auth.bootstrap(auth.prepareBootstrap()!,'owner','test-password');
  const collab=new Collab(engine,auth),connections=new Connections(engine,collab),p=collab.createProject(owner.user.id,{name:'合成接管项目'});
  const member=collab.acceptInvite(collab.createInvite(p.id,owner.user.id).token,undefined,'member','test-password');
  const outsider=auth.registerInvited('outsider','test-password');
  for(const c of engine.store.all<any>('agent_connection')) {
    await connections.check(c.id,owner.user.id);
    await connections.update(c.id,owner.user.id,{projectIds:[...c.projectIds,p.id]});
  }
  const work=new WorkConversations(collab,connections);
  work.updateAccess(p.id,owner.user.id,{revision:0,writerIds:[member.user.id]});
  const task=engine.createTask({title:'合成文稿',goal:'写一句话',criteria:'保留原文',kind:'document',developer:'codex',reviewer:'hermes'},p.id,owner.user.id);
  const grant=(extra:Record<string,unknown>={})=>collab.controls.create(p.id,owner.user.id,{memberId:member.user.id,connectionId:'agent-connection-codex',model:'simulated-a',...extra});
  const request=()=>collab.createRequest(task.id,member.user.id,{requestId:id(),role:'develop',connectionId:'agent-connection-codex',model:'simulated-a'});
  const close=async()=>{await engine.shutdown();await rm(root,{recursive:true,force:true});};
  return {root,engine,auth,owner,member,outsider,p,collab,connections,work,task,grant,request,close};
}
const settled=async(f:Awaited<ReturnType<typeof fixture>>)=>{
  const until=Date.now()+4000;
  while(f.engine.store.all<any>('run').some(r=>['queued','running','waiting_approval','stopping'].includes(r.state))){if(Date.now()>until)throw Error('合成运行未结束');await new Promise(r=>setTimeout(r,20));}
};
it('delegated confirmation binds real actor, owner and a single reservation; repeated confirmation never launches twice',async()=>{
  const f=await fixture();try{
    const g=f.grant(),r=f.request(),control=f.collab.controls.control(f.p.id,f.member.user.id);
    const run=f.collab.confirmRequest(r.id,f.member.user.id,undefined,{delegationGrantId:g.id,controlRevision:control.revision});
    expect(run.confirmedById).toBe(f.member.user.id);expect(run.requestedById).toBe(f.member.user.id);
    expect(run.executionOwnerId).toBe(f.owner.user.id);expect(run.maxDurationMs).toBe(600000);
    expect(f.collab.confirmRequest(r.id,f.member.user.id,undefined,{delegationGrantId:g.id,controlRevision:control.revision}).id).toBe(run.id);
    await settled(f);expect(f.engine.detail(f.task.id).runs).toHaveLength(1);
    expect(f.engine.detail(f.task.id).runs[0].state).toBe('succeeded');
    expect(f.collab.controls.list(f.p.id,f.member.user.id).grants[0].callsRemaining).toBe(2);
    expect(f.engine.store.get<ExecutionDelegation>('execution_delegation',g.id).reservations).toHaveLength(1);
  }finally{await f.close();}
});
it('friendship/membership alone cannot spend another owner quota, and work permission cannot be invented by a grant',async()=>{
  const f=await fixture();try{
    const r=f.request();expect(()=>f.collab.confirmRequest(r.id,f.member.user.id)).toThrow();
    expect(()=>f.collab.controls.create(f.p.id,f.member.user.id,{memberId:f.owner.user.id,connectionId:'agent-connection-codex',model:'simulated-a'})).toThrow();
    f.work.updateAccess(f.p.id,f.owner.user.id,{revision:1,writerIds:[]});
    expect(()=>f.grant()).toThrow('工作写入');expect(f.engine.store.all('run')).toHaveLength(0);
  }finally{await f.close();}
});
it('takeover fences stale pages and expires previews; a new owner confirmation requires owner control',async()=>{
  const f=await fixture();try{
    const g=f.grant(),r=f.request(),control=f.collab.controls.control(f.p.id,f.owner.user.id);
    expect(()=>f.collab.confirmRequest(r.id,f.owner.user.id)).toThrow('收回');
    f.collab.controls.take(f.p.id,f.owner.user.id,control.revision);
    expect(()=>f.collab.confirmRequest(r.id,f.member.user.id,undefined,{delegationGrantId:g.id,controlRevision:control.revision})).toThrow('已经关闭');
    expect(()=>f.collab.controls.take(f.p.id,f.owner.user.id,control.revision)).toThrow('操作者已变化');
    expect(f.engine.store.all('run')).toHaveLength(0);
  }finally{await f.close();}
});
it('expiry, model/config changes and a replacement membership cannot reuse an old grant',async()=>{
  for(const scenario of ['expiry','config','membership','model'] as const){
    const f=await fixture();try{
      const g=f.grant(),r=f.request(),revision=f.collab.controls.control(f.p.id,f.member.user.id).revision;
      if(scenario==='expiry')f.engine.store.put('execution_delegation',{...g,expiresAt:'2000-01-01T00:00:00.000Z'});
      if(scenario==='config'){const c=f.engine.store.get<any>('agent_connection',g.connectionId);f.engine.store.put('agent_connection',{...c,configVersion:c.configVersion+1});}
      if(scenario==='membership'){const m=f.engine.store.all<any>('membership').find(m=>m.userId===f.member.user.id)!;f.engine.store.delete('membership',m.id);f.engine.store.put('membership',{...m,id:id()});}
      if(scenario==='model')f.engine.store.put('execution_delegation',{...g,model:'unapproved-model'});
      expect(()=>f.collab.confirmRequest(r.id,f.member.user.id,undefined,{delegationGrantId:g.id,controlRevision:revision})).toThrow();
      expect(f.engine.store.all('run')).toHaveLength(0);
    }finally{await f.close();}
  }
});
it('unknown execution retains reserved quota and blocks a second execution',async()=>{
  const f=await fixture();try{
    const g=f.grant(),r=f.request(),revision=f.collab.controls.control(f.p.id,f.member.user.id).revision;
    const run=f.collab.confirmRequest(r.id,f.member.user.id,undefined,{delegationGrantId:g.id,controlRevision:revision});
    await settled(f);
    f.engine.store.put('run',{...f.engine.store.get<any>('run',run.id),state:'unknown'});
    const next=f.request();expect(()=>f.collab.confirmRequest(next.id,f.member.user.id,undefined,{delegationGrantId:g.id,controlRevision:revision})).toThrow('待核实');
    expect(f.engine.store.get<ExecutionDelegation>('execution_delegation',g.id).reservations).toHaveLength(1);
  }finally{await f.close();}
});
it('a former broad grant cannot revive when the same member receives a narrower new grant',async()=>{
  const f=await fixture();try{
    const broad=f.grant({maxCalls:10}),oldControl=f.collab.controls.control(f.p.id,f.owner.user.id);
    f.collab.controls.take(f.p.id,f.owner.user.id,oldControl.revision);
    const narrow=f.grant({roles:['review'],maxCalls:1,canAdopt:false}),r=f.request();
    const revision=f.collab.controls.control(f.p.id,f.member.user.id).revision;
    expect(()=>f.collab.confirmRequest(r.id,f.member.user.id,undefined,{delegationGrantId:broad.id,controlRevision:revision})).toThrow('授权已改变');
    expect(()=>f.collab.confirmRequest(r.id,f.member.user.id,undefined,{delegationGrantId:narrow.id,controlRevision:revision})).toThrow();
    expect(f.collab.controls.canAdopt(f.task,f.member.user.id)).toBe(false);
    expect(f.engine.store.all('run')).toHaveLength(0);
    expect(f.engine.store.get<ExecutionDelegation>('execution_delegation',broad.id).reservations).toHaveLength(0);
  }finally{await f.close();}
});
it('revoking a superseded grant and repeating a revoke cannot take control from a later grant or expire its preview',async()=>{
  const f=await fixture();try{
    const old=f.grant(),current=f.grant({maxCalls:1}),request=f.request();
    const before=f.collab.controls.control(f.p.id,f.member.user.id);
    f.collab.controls.revoke(old.id,f.owner.user.id);
    expect(f.collab.controls.control(f.p.id,f.member.user.id)).toEqual(before);
    expect(f.engine.store.get<any>('execution_request',request.id).state).toBe('pending');
    f.collab.controls.revoke(old.id,f.owner.user.id);
    expect(f.collab.controls.control(f.p.id,f.member.user.id)).toEqual(before);
    const run=f.collab.confirmRequest(request.id,f.member.user.id,undefined,{delegationGrantId:current.id,controlRevision:before.revision});
    expect(run.delegationGrantId).toBe(current.id);await settled(f);
    f.collab.controls.revoke(current.id,f.owner.user.id);
    const taken=f.collab.controls.control(f.p.id,f.owner.user.id);
    expect(taken.controllerId).toBe(f.owner.user.id);expect(taken.revision).toBe(before.revision+1);
    const ownerRequest=f.collab.createRequest(f.task.id,f.owner.user.id,{requestId:id(),role:'develop',connectionId:'agent-connection-codex',model:'simulated-a'});
    f.collab.controls.revoke(current.id,f.owner.user.id);
    expect(f.collab.controls.control(f.p.id,f.owner.user.id)).toEqual(taken);
    expect(f.engine.store.get<any>('execution_request',ownerRequest.id).state).toBe('pending');
  }finally{await f.close();}
});
it('HTTP uses CSRF, permits only the explicitly delegated member to adopt and denies unrelated users',async()=>{
  const f=await fixture(),app=await createApp(f.engine);try{
    const call=(url:string,user:{token?:string;csrf?:string},payload?:any)=>app.inject({url,method:payload===undefined?'GET':'POST',headers:{host:'127.0.0.1:4317',cookie:`relay_session=${user.token}`,'x-relay-csrf':user.csrf},payload});
    const g=f.grant(),r=f.request(),revision=f.collab.controls.control(f.p.id,f.member.user.id).revision;
    const start=await call(`/api/requests/${r.id}/confirm`,f.member,{delegationGrantId:g.id,controlRevision:revision});
    expect(start.statusCode).toBe(200);await settled(f);
    const version=f.engine.detail(f.task.id).versions[0];expect(version).toBeTruthy();
    expect((await call(`/api/tasks/${f.task.id}/adopt`,f.member,{versionId:version.id,expectedAdoptedVersionId:null})).statusCode).toBe(200);
    f.collab.controls.revoke(g.id,f.owner.user.id);
    expect((await call(`/api/tasks/${f.task.id}/adopt`,f.member,{versionId:version.id,expectedAdoptedVersionId:version.id})).statusCode).toBe(403);
    const outside=f.auth.createSession(f.outsider.id);
    expect((await call(`/api/projects/${f.p.id}/execution-control`,outside)).statusCode).toBe(404);
  }finally{await app.close();await f.close();}
});
it('adoption keeps ordinary members hidden and scopes explicit grants to their task before revealing authorization state',async()=>{
  const f=await fixture(),app=await createApp(f.engine);try{
    const call=(actor:{token?:string;csrf?:string},versionId:string)=>app.inject({url:`/api/tasks/${f.task.id}/adopt`,method:'POST',headers:{host:'127.0.0.1:4317',cookie:`relay_session=${actor.token}`,'x-relay-csrf':actor.csrf},payload:{versionId,expectedAdoptedVersionId:null}});
    const version=await f.engine.manualVersion(f.task.id,'合成固定稿',f.owner.user.id);
    expect((await call(f.member,version.id)).statusCode).toBe(404);
    const outside=f.auth.createSession(f.outsider.id);
    expect((await call(outside,version.id)).statusCode).toBe(404);
    const other=f.engine.createTask({title:'另一个合成文稿',goal:'核对授权范围',criteria:'不能越权',kind:'document',developer:'codex',reviewer:'hermes'},f.p.id,f.owner.user.id);
    f.grant({taskId:other.id});
    expect((await call(f.member,version.id)).statusCode).toBe(404);
    f.grant({taskId:f.task.id,canAdopt:false});
    expect((await call(f.member,version.id)).statusCode).toBe(404);
    const explicit=f.grant({taskId:f.task.id});
    f.engine.store.put('execution_delegation',{...explicit,expiresAt:'2000-01-01T00:00:00.000Z'});
    expect((await call(f.member,version.id)).statusCode).toBe(403);
    expect((await call(outside,version.id)).statusCode).toBe(404);
    f.grant({taskId:f.task.id});
    expect((await call(f.member,version.id)).statusCode).toBe(200);
  }finally{await app.close();await f.close();}
});
it('the legacy direct-run route honors project control while keeping no-control projects and owner takeover usable',async()=>{
  const f=await fixture(),app=await createApp(f.engine);try{
    const otherProject=f.collab.createProject(f.owner.user.id,{name:'没有接管记录的合成项目'});
    const c=f.engine.store.get<any>('agent_connection','agent-connection-codex');
    await f.connections.update(c.id,f.owner.user.id,{projectIds:[...c.projectIds,otherProject.id]});
    const other=f.engine.createTask({title:'另一个项目文稿',goal:'保持旧行为',criteria:'可启动',kind:'document',developer:'codex',reviewer:'hermes'},otherProject.id,f.owner.user.id);
    const launch=(taskId:string,actor=f.owner)=>app.inject({url:`/api/tasks/${taskId}/runs`,method:'POST',headers:{host:'127.0.0.1:4317',cookie:`relay_session=${actor.token}`,'x-relay-csrf':actor.csrf},payload:{requestId:id(),role:'develop'}});
    expect((await launch(f.task.id)).statusCode).toBe(200);await settled(f);
    f.grant();
    expect((await launch(f.task.id)).statusCode).toBe(409);
    expect(f.engine.detail(f.task.id).runs).toHaveLength(1);
    expect((await launch(other.id)).statusCode).toBe(200);await settled(f);
    const current=f.collab.controls.control(f.p.id,f.owner.user.id);
    f.collab.controls.take(f.p.id,f.owner.user.id,current.revision);
    expect((await launch(f.task.id)).statusCode).toBe(200);await settled(f);
    expect(f.engine.detail(f.task.id).runs).toHaveLength(2);
  }finally{await app.close();await f.close();}
});
