import {afterEach,expect,it,vi} from 'vitest';
import {mkdir,mkdtemp,readdir,readFile,realpath,rm,symlink} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {Engine} from '../apps/server/src/engine.js';
import {Auth} from '../apps/server/src/auth.js';
import {Collab} from '../apps/server/src/collab.js';
import {Connections} from '../apps/server/src/connections.js';
import {DeepSeekConnections} from '../apps/server/src/deepseek-connections.js';
import {createApp} from '../apps/server/src/app.js';
import {discardUncommittedApiSecret,readApiSecret,saveApiSecret} from '../apps/worker/src/api-secrets.js';
import type {AgentConnection,ExecutionRequest} from '../packages/contracts/src/index.js';
import {deepSeekConfigurationAvailable} from '../packages/contracts/src/deepseek-connections.js';
import {connectionDisplay} from '../apps/web/src/connection-display.js';
import {connectionStatus} from '../packages/contracts/src/connection-management.js';
import {backup,restore} from '../scripts/backup.js';
import {Store} from '../apps/server/src/store.js';

const cleanups:(()=>Promise<void>)[]=[];
afterEach(async()=>{vi.restoreAllMocks();for(const clean of cleanups.splice(0))await clean();});
const input=()=>({name:'合成 中文 dsh',provider:'deepseek-official',model:'synthetic-model',apiKey:'synthetic-key-not-real',thinking:'disabled',
  reasoningEffort:'off',maxOutputTokens:2048,streamIdleTimeoutMs:30000,acknowledgeApiBilling:true,clientRequestId:randomUUID()});
async function fixture(mode:'local'|'friends'='local',platform:NodeJS.Platform='darwin',arch='arm64'){
  const base=fileURLToPath(new URL('../.local/agent-evolution-c62-20261023/compatibility/tests/',import.meta.url));
  await mkdir(base,{recursive:true,mode:0o700});const root=await realpath(await mkdtemp(join(base,'配置 中文 空格 ')));
  const calls:string[]=[];
  const engine=new Engine(root,agent=>{calls.push(agent);throw Error('Configuration must not launch a model');},true,mode,platform,arch);
  const auth=new Auth(engine.store),owner=auth.bootstrap(auth.prepareBootstrap()!,'合成主人','synthetic-password-only');
  const other=auth.createSession(auth.registerInvited('合成队友','synthetic-password-only').id);
  const connections=new Connections(engine,new Collab(engine,auth)),manager=new DeepSeekConnections(connections);
  let closed=false;const close=async()=>{if(!closed){closed=true;await engine.shutdown();}};
  cleanups.push(async()=>{await close();await rm(root,{recursive:true,force:true});});
  const headers={host:'127.0.0.1:4317',cookie:`relay_session=${owner.token}`,'x-relay-csrf':owner.csrf};
  const otherHeaders={...headers,cookie:`relay_session=${other.token}`,'x-relay-csrf':other.csrf};
  return{root,engine,connections,manager,owner:owner.user.id,calls,headers,otherHeaders,close};
}
const edit=(c:AgentConnection,changes:Record<string,unknown>={})=>({...input(),apiKey:undefined,name:c.name,
  model:c.deepseek!.model,expectedConfigVersion:c.configVersion??0,expectedRevision:c.deepseekRevision??0,...changes});
const seededReady=(c:AgentConnection)=>({...c,health:'ready',releaseState:'ready',realTaskVerified:true,
  verificationFingerprint:'a'.repeat(64),runtimeRef:{releaseId:'synthetic-only'},runtimeIdentity:{runtimeFingerprint:'synthetic-only'}} as AgentConnection);

it('explicit configuration is private, unchecked and never launches or discovers accounts',async()=>{
  const f=await fixture(),data=input(),net=vi.spyOn(globalThis,'fetch').mockRejectedValue(Error('No network allowed'));
  const c=await f.manager.save(f.owner,data);
  expect(c).toMatchObject({agent:'deepseek-harness',ownerId:f.owner,deviceId:'local-mac',health:'unchecked',
    projectIds:[],configVersion:1,deepseekRevision:1,releaseState:'verification_only',realTaskVerified:false});
  expect(await readApiSecret(f.root,c.deepseek!.credentialId)).toBe(data.apiKey);
  expect(JSON.stringify(f.engine.store.all('agent_connection'))).not.toContain(data.apiKey);
  expect(JSON.stringify(f.engine.store.all('deepseek_config_receipt'))).not.toContain(data.apiKey);
  expect(await readFile(join(f.root,'api-secrets',c.deepseek!.credentialId),'utf8')).not.toContain(data.apiKey);
  expect(f.calls).toEqual([]);expect(net).not.toHaveBeenCalled();expect(f.engine.store.all('run')).toHaveLength(0);
});
it('lost response and service restart reuse the saved identity; a changed duplicate or new identity is rejected',async()=>{
  const f=await fixture(),data=input(),c=await f.manager.save(f.owner,data),files=await readdir(join(f.root,'api-secrets'));
  const reopened=new DeepSeekConnections(f.connections);
  expect(await reopened.save(f.owner,data)).toEqual(c);
  expect(await readdir(join(f.root,'api-secrets'))).toEqual(files);
  await expect(reopened.save(f.owner,{...data,model:'other'})).rejects.toThrow('内容已改变');
  await expect(reopened.save(f.owner,input())).rejects.toThrow('原连接');
});
it('name-only edits preserve runtime acceptance and credential without reading it; stale form cannot overwrite',async()=>{
  const f=await fixture(),c=seededReady(await f.manager.save(f.owner,input()));f.engine.store.put('agent_connection',c);
  const secrets={save:vi.fn(saveApiSecret),discard:vi.fn(discardUncommittedApiSecret)};
  const manager=new DeepSeekConnections(f.connections,secrets),request=edit(c,{name:'新的名称'});
  const changed=await manager.save(f.owner,request,c.id);
  expect(changed).toMatchObject({id:c.id,name:'新的名称',configVersion:c.configVersion,deepseekRevision:2,realTaskVerified:true,releaseState:'ready',runtimeRef:c.runtimeRef});
  expect(changed.deepseek).toEqual(c.deepseek);expect(secrets.save).not.toHaveBeenCalled();
  await expect(manager.save(f.owner,edit(c,{name:'旧页面'}),c.id)).rejects.toThrow('连接已改变');
});
it('a generic settings update makes an older native configuration form stale',async()=>{
  const f=await fixture(),c=await f.manager.save(f.owner,input());
  await f.connections.update(c.id,f.owner,{name:'通用设置的新名称'});
  await expect(f.manager.save(f.owner,edit(c),c.id)).rejects.toThrow('连接已改变');
  expect(f.connections.get(c.id,f.owner).name).toBe('通用设置的新名称');
});
it('model/key changes retain identity, scopes and history but expire normal and candidate previews and probes',async()=>{
  const f=await fixture(),c={...seededReady(await f.manager.save(f.owner,input())),projectIds:['saved-project']};f.engine.store.put('agent_connection',c);
  f.engine.store.put('runtime_acceptance',{id:'suite',connectionId:c.id,candidateConnectionId:'alias',state:'active'});
  f.engine.store.put('agent_connection',{...c,id:'alias',runtimeAcceptanceId:'suite'});
  f.engine.store.put('runtime_candidate_probe',{id:'probe',connectionId:c.id});
  for(const [id,connectionId,state] of [['pending',c.id,'pending'],['candidate','alias','pending'],['old',c.id,'completed']])
    f.engine.store.put('execution_request',{id,connectionId,state});
  const changed=await f.manager.save(f.owner,edit(c,{model:'explicit-new-model',apiKey:'synthetic-replacement'}),c.id);
  expect(changed).toMatchObject({id:c.id,createdAt:c.createdAt,projectIds:c.projectIds,health:'unchecked',releaseState:'verification_only',realTaskVerified:false,defaultModel:'explicit-new-model'});
  expect(changed.verificationFingerprint).toBeUndefined();expect(changed.runtimeRef).toEqual(c.runtimeRef);
  expect(await readApiSecret(f.root,c.deepseek!.credentialId)).toBe('synthetic-key-not-real');
  expect(await readApiSecret(f.root,changed.deepseek!.credentialId)).toBe('synthetic-replacement');
  expect(f.engine.store.get<ExecutionRequest>('execution_request','pending').state).toBe('expired');
  expect(f.engine.store.get<ExecutionRequest>('execution_request','candidate').state).toBe('expired');
  expect(f.engine.store.get<ExecutionRequest>('execution_request','old').state).toBe('completed');
  expect(f.engine.store.get<any>('runtime_candidate_probe','probe').invalidatedAt).toBeTruthy();
  expect(f.engine.store.get<any>('runtime_acceptance','suite').state).toBe('closed');
  expect(f.engine.store.get<AgentConnection>('agent_connection','alias').state).toBe('disabled');
});
it.each(['running','unknown','waiting_approval','stopping'])('blocks edits while a candidate run is %s',async state=>{
  const f=await fixture(),c=await f.manager.save(f.owner,input());
  f.engine.store.put('runtime_acceptance',{id:'suite',connectionId:c.id,candidateConnectionId:'alias'});
  f.engine.store.put('agent_connection',{...c,id:'alias',runtimeAcceptanceId:'suite'});
  f.engine.store.put('run',{id:'run',connectionId:'alias',state});
  await expect(f.manager.save(f.owner,edit(c),c.id)).rejects.toThrow('待核实任务');
  expect(f.connections.get(c.id,f.owner)).toEqual(c);
});
it('concurrent edits during key storage are retained and only the new uncommitted secret is removed',async()=>{
  const f=await fixture(),c=await f.manager.save(f.owner,input()),files=await readdir(join(f.root,'api-secrets'));
  const newer={...c,name:'另一页面的新值',state:'disabled' as const};
  const manager=new DeepSeekConnections(f.connections,{save:async(root,key)=>{
    const ref=await saveApiSecret(root,key);f.engine.store.put('agent_connection',newer);return ref;
  },discard:discardUncommittedApiSecret});
  await expect(manager.save(f.owner,edit(c,{apiKey:'new-synthetic-key'}),c.id)).rejects.toThrow('保留新设置');
  expect(f.connections.get(c.id,f.owner)).toEqual(newer);expect(await readdir(join(f.root,'api-secrets'))).toEqual(files);
});
it('a run starting during storage blocks the final write and rolls back the new key',async()=>{
  const f=await fixture(),c=await f.manager.save(f.owner,input()),files=await readdir(join(f.root,'api-secrets'));
  const manager=new DeepSeekConnections(f.connections,{save:async(root,key)=>{
    const ref=await saveApiSecret(root,key);f.engine.store.put('run',{id:'new-run',connectionId:c.id,state:'unknown'});return ref;
  },discard:discardUncommittedApiSecret});
  await expect(manager.save(f.owner,edit(c,{apiKey:'new-synthetic-key'}),c.id)).rejects.toThrow('待核实任务');
  expect(f.connections.get(c.id,f.owner)).toEqual(c);expect(await readdir(join(f.root,'api-secrets'))).toEqual(files);
});
it('database failure restores old metadata, receipt and preview, preserving the old key',async()=>{
  const f=await fixture(),c=await f.manager.save(f.owner,input()),files=await readdir(join(f.root,'api-secrets'));
  f.engine.store.put('execution_request',{id:'pending',connectionId:c.id,state:'pending'});
  const put=f.engine.store.put.bind(f.engine.store);
  vi.spyOn(f.engine.store,'put').mockImplementation((kind,value)=>{if(kind==='deepseek_config_receipt')throw Error('Synthetic commit failure');return put(kind,value);});
  await expect(f.manager.save(f.owner,edit(c,{apiKey:'synthetic-replacement'}),c.id)).rejects.toThrow('commit failure');
  expect(f.connections.get(c.id,f.owner)).toEqual(c);expect(await readdir(join(f.root,'api-secrets'))).toEqual(files);
  expect(f.engine.store.all('deepseek_config_receipt')).toHaveLength(1);
  expect(f.engine.store.get<ExecutionRequest>('execution_request','pending').state).toBe('pending');
});
it('concurrent duplicate requests cannot create two identities',async()=>{
  const f=await fixture(),data=input();let release!:()=>void;
  const wait=new Promise<void>(resolve=>{release=resolve;});
  const manager=new DeepSeekConnections(f.connections,{save:async(root,key)=>{await wait;return saveApiSecret(root,key);},discard:discardUncommittedApiSecret});
  const first=manager.save(f.owner,data);
  await expect(manager.save(f.owner,data)).rejects.toThrow('正在保存');release();
  const c=await first;expect((await manager.save(f.owner,data)).id).toBe(c.id);
  expect(f.engine.store.all<AgentConnection>('agent_connection').filter(c=>c.agent==='deepseek-harness')).toHaveLength(1);
});
it.each([{provider:'deepseek-account'},{command:'sh'},{credentialId:randomUUID()},{ownerId:'other'},{projectIds:['private']},
  {releaseState:'ready'},{acknowledgeApiBilling:false},{model:'bad model'},{maxOutputTokens:9000},{thinking:'disabled',reasoningEffort:'high'}])(
  'rejects unauthorized or malformed configuration %j before storing credentials',async extra=>{
    const f=await fixture();await expect(f.manager.save(f.owner,{...input(),...extra})).rejects.toThrow();
    expect(await readdir(f.root)).not.toContain('api-secrets');
  });
it.each([['friends','darwin','arm64'],['local','win32','x64'],['local','darwin','x64'],['local','linux','arm64']] as const)(
  'keeps %s/%s/%s closed without touching credentials',async(mode,os,arch)=>{
    const f=await fixture(mode,os,arch);await expect(f.manager.save(f.owner,input())).rejects.toThrow('仅在');
    expect(await readdir(f.root)).not.toContain('api-secrets');
    expect(deepSeekConfigurationAvailable({nativeHostAvailable:mode==='local',platform:os,arch})).toBe(false);
  });
it('never silently changes a desktop-account connection or edits an acceptance alias',async()=>{
  const f=await fixture(),c=await f.manager.save(f.owner,input());
  const desktop={...c,deepseek:{...c.deepseek!,provider:'deepseek-account' as const}};f.engine.store.put('agent_connection',desktop);
  await expect(f.manager.save(f.owner,edit(desktop),c.id)).rejects.toThrow('不能自动换成');
  f.engine.store.put('agent_connection',{...c,runtimeAcceptanceId:'suite'});
  await expect(f.manager.save(f.owner,edit(c),c.id)).rejects.toThrow('候选');
});
it('rollback refuses paths and symlinks instead of touching their targets',async()=>{
  const f=await fixture(),c=await f.manager.save(f.owner,input()),ref=randomUUID();
  await symlink(c.deepseek!.credentialId,join(f.root,'api-secrets',ref));
  await expect(discardUncommittedApiSecret(f.root,'../master.key')).rejects.toThrow('无法回收');
  await expect(discardUncommittedApiSecret(f.root,ref)).rejects.toThrow('身份已改变');
  expect(await readApiSecret(f.root,c.deepseek!.credentialId)).toBe('synthetic-key-not-real');
});
it('HTTP requires login, CSRF, exact owner and strict payloads and never echoes the key',async()=>{
  const f=await fixture(),app=await createApp(f.engine);cleanups.unshift(async()=>{await app.close();});
  const payload=input(),url='/api/deepseek/connections';
  expect((await app.inject({method:'POST',url,headers:{host:f.headers.host},payload})).statusCode).toBe(401);
  expect((await app.inject({method:'POST',url,headers:{...f.headers,'x-relay-csrf':'bad'},payload})).statusCode).toBe(403);
  const response=await app.inject({method:'POST',url,headers:f.headers,payload});expect(response.statusCode).toBe(200);
  expect(response.body).not.toContain(payload.apiKey);const c=response.json() as AgentConnection;
  expect((await app.inject({method:'POST',url:`${url}/${c.id}`,headers:f.otherHeaders,payload:edit(c)})).statusCode).toBe(403);
  expect((await app.inject({method:'POST',url:`${url}/${c.id}`,headers:f.headers,payload:{...edit(c),credentialId:c.deepseek!.credentialId}})).statusCode).toBe(400);
  expect(f.calls).toEqual([]);
});
it('a checked empty session is not shown as a usable account or a task-ready connection',async()=>{
  const f=await fixture(),c=await f.manager.save(f.owner,input()),checked={...c,health:'ready' as const};
  expect(connectionDisplay(checked).label).toBe('安装与空会话已检查，账号和任务待验收');
  expect(connectionStatus(checked).tone).toBe('unchecked');
  expect(connectionDisplay({...checked,releaseState:'ready',realTaskVerified:true}).tone).toBe('unchecked');
  expect(connectionDisplay(seededReady(c)).label).toBe('可日常使用');
});
it('independent backup and restore keep the connection and save receipt without transferring a credential or execution authority',async()=>{
  const f=await fixture(),data=input(),c=await f.manager.save(f.owner,data);
  const archive=f.root+'-backup',restored=f.root+'-restored';
  cleanups.push(async()=>{await rm(archive,{recursive:true,force:true});await rm(restored,{recursive:true,force:true});});
  await f.close();await backup(f.root,archive);await restore(archive,restored);
  const store=new Store(join(restored,'data'));
  try {
    const recovered=store.get<AgentConnection>('agent_connection',c.id);
    expect(recovered).toMatchObject({id:c.id,ownerId:c.ownerId,health:'unchecked',deepseek:c.deepseek,realTaskVerified:false});
    expect(store.all('deepseek_config_receipt')).toHaveLength(1);
    expect(await readdir(restored)).not.toContain('api-secrets');
    expect(connectionDisplay(recovered).tone).not.toBe('ready');
    expect(JSON.stringify(store.all('deepseek_config_receipt'))).not.toContain(data.apiKey);
  } finally {store.close();}
});
