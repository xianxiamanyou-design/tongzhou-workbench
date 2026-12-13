import {afterEach,expect,it} from 'vitest';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createMockHostEngine,type MockDriverFactory} from './mock-host-engine.js';
import {MockRuntime} from '../apps/worker/src/mock.js';
import {Auth} from '../apps/server/src/auth.js';
import {Collab} from '../apps/server/src/collab.js';
import {Connections} from '../apps/server/src/connections.js';
import {id,now} from '../apps/server/src/store.js';
const clean:(()=>Promise<void>)[]=[];
afterEach(async()=>{for(const end of clean.splice(0).reverse())await end();});
async function fixture(factory?:MockDriverFactory){
 const root=await mkdtemp(join(tmpdir(),'tz-self-project-')),engine=createMockHostEngine(root,factory),auth=new Auth(engine.store);
 clean.push(async()=>{await engine.shutdown();await rm(root,{recursive:true,force:true});});
 const owner=auth.bootstrap(auth.prepareBootstrap()!,'本人','native-synthetic-only'),collab=new Collab(engine,auth),connections=new Connections(engine,collab);
 const p=collab.createProject(owner.user.id,{name:'未给队友共享连接',visibility:'shared'}),member=collab.acceptInvite(collab.createInvite(p.id,owner.user.id).token,undefined,'队友','native-synthetic-member');
 await connections.check('agent-connection-codex',owner.user.id);
 const task=engine.createTask({title:'独立模拟任务',goal:'只检查预览',criteria:'零模型',kind:'document',developer:'codex',reviewer:'hermes'},p.id,owner.user.id);
 const request={requestId:id(),role:'develop',connectionId:'agent-connection-codex',model:'simulated-a'};
 return {engine,owner,member,collab,connections,p,task,request};
}
it('本人所有新项目可选原Agent，但队友仍要明确共享；预览不调用模型',async()=>{
 const f=await fixture(),before=f.engine.store.get<any>('agent_connection','agent-connection-codex');
 expect(f.connections.list(f.owner.user.id,f.p.id).map(c=>c.id)).toContain(before.id);
 expect(f.connections.list(f.member.user.id,f.p.id)).toHaveLength(0);
 const request=f.collab.createRequest(f.task.id,f.owner.user.id,f.request);
 expect(request.ownerId).toBe(f.owner.user.id);
 expect(()=>f.collab.createRequest(f.task.id,f.member.user.id,{...f.request,requestId:id()})).toThrow();
 expect(f.engine.store.get<any>('agent_connection',before.id)).toEqual(before);
 expect(f.engine.store.all('run')).toHaveLength(0);
});

it('本人跨项目选择经过确认只启动一次，修订保留准确父版本且不自动采纳',async()=>{
 let starts=0;
 const f=await fixture(()=>{const runtime=new MockRuntime(),start=runtime.start.bind(runtime);runtime.start=async ctx=>{starts++;return start(ctx);};return runtime;});
 const original=f.engine.store.get<any>('agent_connection','agent-connection-codex');
 const cancelled=f.collab.createRequest(f.task.id,f.owner.user.id,f.request);
 f.collab.cancelRequest(cancelled.id,f.owner.user.id);
 expect(()=>f.collab.confirmRequest(cancelled.id,f.owner.user.id)).toThrow();
 expect(starts).toBe(0);
 const first=f.collab.createRequest(f.task.id,f.owner.user.id,{...f.request,requestId:id()});
 const run=f.collab.confirmRequest(first.id,f.owner.user.id);
 expect(f.collab.confirmRequest(first.id,f.owner.user.id).id).toBe(run.id);
 await expect.poll(()=>f.engine.store.get<any>('run',run.id).state).toBe('succeeded');
 expect(starts).toBe(1);
 const version=f.engine.detail(f.task.id).versions.at(-1)!;
 const revision=f.collab.createRequest(f.task.id,f.owner.user.id,{...f.request,requestId:id(),role:'revise',versionId:version.id,feedback:'仅验证准确父版本'});
 const revised=f.collab.confirmRequest(revision.id,f.owner.user.id);
 await expect.poll(()=>f.engine.store.get<any>('run',revised.id).state).toBe('succeeded');
 const result=f.engine.detail(f.task.id);
 expect(result.versions.at(-1)!.parentId).toBe(version.id);
 expect(result.runs.every(r=>r.simulated&&r.requestedById===f.owner.user.id&&r.confirmedById===f.owner.user.id)).toBe(true);
 expect(result.task.adoptedVersionId).toBeUndefined();
 expect(starts).toBe(2);
 expect(f.engine.store.get<any>('agent_connection',original.id)).toEqual(original);
});

it('朋友使用明确共享的连接仍由所有者确认，真实操作者分别记录；撤回共享关闭旧请求',async()=>{
 let starts=0;
 const f=await fixture(()=>{starts++;return new MockRuntime();});
 await f.connections.update('agent-connection-codex',f.owner.user.id,{projectIds:[f.p.id]});
 const requested=f.collab.createRequest(f.task.id,f.member.user.id,f.request);
 expect(()=>f.collab.confirmRequest(requested.id,f.member.user.id)).toThrow();
 expect(starts).toBe(0);
 const run=f.collab.confirmRequest(requested.id,f.owner.user.id);
 await expect.poll(()=>f.engine.store.get<any>('run',run.id).state).toBe('succeeded');
 expect(f.engine.store.get<any>('run',run.id)).toMatchObject({requestedById:f.member.user.id,confirmedById:f.owner.user.id,simulated:true});
 const version=f.engine.detail(f.task.id).versions.at(-1)!;
 const pending=f.collab.createRequest(f.task.id,f.member.user.id,{...f.request,requestId:id(),role:'revise',versionId:version.id});
 await f.connections.update('agent-connection-codex',f.owner.user.id,{projectIds:[]});
 expect(()=>f.collab.confirmRequest(pending.id,f.owner.user.id)).toThrow();
 expect(starts).toBe(1);
 expect(f.connections.list(f.owner.user.id,f.p.id).map(c=>c.id)).toContain('agent-connection-codex');
 expect(f.connections.list(f.member.user.id,f.p.id)).toHaveLength(0);
});

it('已确认但还在准备的本人调用，离开朋友项目后不启动模型或发布成果',async()=>{
 let starts=0,release!:()=>void,entered!:()=>void;
 const preparing=new Promise<void>(resolve=>{entered=resolve;}),gate=new Promise<void>(resolve=>{release=resolve;});
 const f=await fixture(()=>({start:async()=>{starts++;return {output:'不应到达',stopped:false};},cancel:async()=>{},close(){}}));
 // Always release the controlled wait before Engine.shutdown, including a failed assertion.
 clean.push(async()=>release());
 const p=f.collab.createProject(f.member.user.id,{name:'朋友项目准备阶段',visibility:'shared'});
 f.collab.acceptInvite(f.collab.createInvite(p.id,f.member.user.id).token,f.owner.user.id);
 const membership=f.engine.store.all<any>('membership').find(m=>m.projectId===p.id&&m.userId===f.owner.user.id)!;
 const task=f.engine.createTask({title:'准备后撤权',goal:'零启动',criteria:'零成果',kind:'document',developer:'codex',reviewer:'hermes'},p.id,f.member.user.id);
 f.engine.beforeExecution=async()=>{entered();await gate;};
 const requested=f.collab.createRequest(task.id,f.owner.user.id,f.request),run=f.collab.confirmRequest(requested.id,f.owner.user.id);
 await preparing;
 f.engine.store.delete('membership',membership.id);
 release();
 await expect.poll(()=>f.engine.store.get<any>('run',run.id).state).toBe('failed');
 expect(starts).toBe(0);
 expect(f.engine.detail(task.id).versions).toHaveLength(0);
});

it('连接被停用或准确运行时改变后，旧预览不能因为本人全项目可选而继续调用',async()=>{
 const f=await fixture();
 const request=f.collab.createRequest(f.task.id,f.owner.user.id,f.request);
 await f.connections.update('agent-connection-codex',f.owner.user.id,{state:'disabled'});
 expect(()=>f.collab.confirmRequest(request.id,f.owner.user.id)).toThrow();
 await f.connections.update('agent-connection-codex',f.owner.user.id,{state:'enabled'});
 await f.connections.check('agent-connection-codex',f.owner.user.id);
 const next=f.collab.createRequest(f.task.id,f.owner.user.id,{...f.request,requestId:id()});
 const connection=f.engine.store.get<any>('agent_connection','agent-connection-codex');
 f.engine.store.put('agent_connection',{...connection,runtimeIdentity:{deviceId:'local-mac',platform:'darwin',arch:'arm64',upstreamVersion:'synthetic-updated',binaryHash:'a'.repeat(64),policyHash:'b'.repeat(64),runtimeFingerprint:'c'.repeat(64)}});
 expect(()=>f.collab.confirmRequest(next.id,f.owner.user.id)).toThrow(/准确程序|策略/);
 expect(f.engine.store.all('run')).toHaveLength(0);
});
it('连接所有者加入朋友项目后可选自己的Agent，但写入权与退群分别检查',async()=>{
 const f=await fixture(),p=f.collab.createProject(f.member.user.id,{name:'朋友的工作',visibility:'shared'});
 f.collab.acceptInvite(f.collab.createInvite(p.id,f.member.user.id).token,f.owner.user.id);
 const membership=f.engine.store.all<any>('membership').find(m=>m.projectId===p.id&&m.userId===f.owner.user.id)!;
 f.engine.store.put('membership',{...membership,joinedVia:'social'});
 expect(f.connections.list(f.owner.user.id,p.id).map(c=>c.id)).toContain('agent-connection-codex');
 const task=f.engine.createTask({title:'朋友文稿',goal:'不绕过写入授权',criteria:'模拟',kind:'document',developer:'codex',reviewer:'hermes'},p.id,f.member.user.id);
 expect(()=>f.collab.createRequest(task.id,f.owner.user.id,f.request)).toThrow();
 f.engine.store.put('work_access',{id:`work-access:${p.id}`,projectId:p.id,revision:1,writers:[{userId:f.owner.user.id,membershipId:membership.id}],updatedAt:now()});
 const request=f.collab.createRequest(task.id,f.owner.user.id,{...f.request,requestId:id()});expect(request.ownerId).toBe(f.owner.user.id);
 expect(f.connections.list(f.member.user.id,p.id)).toHaveLength(0);
 f.engine.store.delete('membership',membership.id);
 expect(()=>f.connections.list(f.owner.user.id,p.id)).toThrow();
 expect(()=>f.collab.confirmRequest(request.id,f.owner.user.id)).toThrow();
 expect(f.engine.store.all('run')).toHaveLength(0);
});
