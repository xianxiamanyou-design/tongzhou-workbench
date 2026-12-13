import { createMockHostEngine } from './mock-host-engine.js';
import {afterEach,it,expect,vi} from 'vitest';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Engine} from '../apps/server/src/engine.js';
import {Auth} from '../apps/server/src/auth.js';
import {createApp} from '../apps/server/src/app.js';
import {id} from '../apps/server/src/store.js';
const cleanups:(()=>Promise<void>)[]=[];
afterEach(async()=>{for(const f of cleanups.splice(0))await f();vi.restoreAllMocks();});
async function fixture(){
 const root=await mkdtemp(join(tmpdir(),'tongzhou-plugin-http-')),calls:string[]=[];
 const engine=createMockHostEngine(root, agent=>{calls.push(agent);throw Error('HTTP权限测试禁止模型调用');});
 const auth=new Auth(engine.store),owner=auth.bootstrap(auth.prepareBootstrap()!,'插件主人','test-only-password-2026');
 const friend=auth.registerInvited('插件队友','test-only-password-2026'),other=auth.createSession(friend.id),app=await createApp(engine);
 cleanups.push(async()=>{await app.close();await engine.shutdown();await rm(root,{recursive:true,force:true});});
 const headers={host:'127.0.0.1:4317',cookie:`relay_session=${owner.token}`,'x-relay-csrf':owner.csrf};
 const otherHeaders={...headers,cookie:`relay_session=${other.token}`,'x-relay-csrf':other.csrf};
 return {engine,app,headers,otherHeaders,calls};
}
it('插件和更新目录遵循身份与来源限制；页面读取不联网、不执行、不改变连接',async()=>{
 const f=await fixture(),before=f.engine.store.all('agent_connection');
 const fetch=vi.spyOn(globalThis,'fetch').mockRejectedValue(Error('只读目录不得联网'));
 for(const url of ['/api/plugins','/api/upstream-updates'])expect((await f.app.inject({url,headers:{host:f.headers.host}})).statusCode).toBe(401);
 const response=await f.app.inject({url:'/api/plugins',headers:f.headers});expect(response.statusCode).toBe(200);
 expect(response.json().plugins).toHaveLength(9);
 const dsh=response.json().plugins.find((p:any)=>p.id==='deepseek-harness');
 expect(dsh.status).toBe('available');expect(dsh.capabilities.find((c:any)=>c.id==='model.catalog').declared).toBe('unknown');
 expect(f.engine.store.all('agent_connection').some((c:any)=>c.agent==='deepseek-harness')).toBe(false);
 expect((await f.app.inject({url:'/api/upstream-updates',headers:f.headers})).statusCode).toBe(200);
 expect(fetch).not.toHaveBeenCalled();expect(f.calls).toEqual([]);expect(f.engine.store.all('agent_connection')).toEqual(before);
});
it('候选管理拒绝其他账号、CSRF与任意命令路径；更新输入不能接受任意URL',async()=>{
 const f=await fixture(),path='/api/connections/agent-connection-codex/runtime-releases';
 expect((await f.app.inject({url:path,headers:f.otherHeaders})).statusCode).toBe(403);
 expect((await f.app.inject({method:'POST',url:`${path}/prepare`,headers:{...f.headers,'x-relay-csrf':'bad'},payload:{upstreamVersion:'installed'}})).statusCode).toBe(403);
 for(const field of ['path','command','ownerId','source'])expect((await f.app.inject({method:'POST',url:`${path}/prepare`,headers:f.headers,payload:{upstreamVersion:'installed',[field]:'untrusted'}})).statusCode).toBe(400);
 expect((await f.app.inject({method:'POST',url:'/api/upstream-updates/refresh',headers:f.headers,payload:{url:'https://untrusted.invalid/'}})).statusCode).toBe(400);
 expect((await f.app.inject({method:'POST',url:'/api/upstream-updates/refresh',headers:f.otherHeaders,payload:{}})).statusCode).toBe(403);
 expect(f.engine.store.all('runtime_release')).toEqual([]);expect(f.calls).toEqual([]);
});
it('候选专用别名不出现在普通连接，不能修改或检查，不能直接启动登记的候选任务',async()=>{
 const f=await fixture(),original=f.engine.store.get<any>('agent_connection','agent-connection-codex');
 const aliasId=id(),suiteId=id(),task=f.engine.createTask({title:'登记候选',goal:'固定样本',criteria:'逐次确认',kind:'document',developer:'codex',reviewer:'codex'});
 f.engine.store.put('agent_connection',{...original,id:aliasId,runtimeAcceptanceId:suiteId,runtimeCandidateFor:original.id});
 // The HTTP guard must reject a registered candidate task before previewing any payload.
 f.engine.store.put('runtime_acceptance',{id:suiteId,ownerId:'local-owner',connectionId:original.id,candidateConnectionId:aliasId,taskId:task.id});
 const connections=await f.app.inject({url:'/api/connections',headers:f.headers});expect(connections.json().some((c:any)=>c.id===aliasId)).toBe(false);
 for(const suffix of ['/update', '/check','/runtime-releases/prepare'])expect((await f.app.inject({method:'POST',url:`/api/connections/${aliasId}${suffix}`,headers:f.headers,payload:{}})).statusCode).toBe(403);
 expect((await f.app.inject({method:'POST',url:`/api/tasks/${task.id}/runs`,headers:f.headers,payload:{requestId:id(),role:'develop',connectionId:aliasId}})).statusCode).toBe(403);
 expect(f.engine.store.get('agent_connection',original.id)).toEqual(original);expect(f.engine.store.all('run')).toEqual([]);expect(f.calls).toEqual([]);
});
