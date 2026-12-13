import {afterEach,expect,it,vi} from 'vitest';
import {chmod,link,mkdir,mkdtemp,readdir,readFile,realpath,rm,symlink,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {Engine} from '../apps/server/src/engine.js';
import {Auth} from '../apps/server/src/auth.js';
import {Collab} from '../apps/server/src/collab.js';
import {Connections} from '../apps/server/src/connections.js';
import {DeepSeekConnections} from '../apps/server/src/deepseek-connections.js';
import {DeepSeekAccountConnections,type DeepSeekAccountServices} from '../apps/server/src/deepseek-account-connections.js';
import type {DeepSeekAccountGrant,DeepSeekAccountAuthorization} from '../apps/worker/src/deepseek-account-authorization.js';
import {readDeepSeekAccountSecret,saveDeepSeekAccountSecret,discardDeepSeekAccountSecret} from '../apps/worker/src/deepseek-account-secrets.js';
import {createApp} from '../apps/server/src/app.js';
import {backup,restore} from '../scripts/backup.js';
import {Store} from '../apps/server/src/store.js';
import type {AgentConnection} from '../packages/contracts/src/index.js';

const kind='deepseek_account_authorization',cleanups:(()=>Promise<void>)[]=[];
const grant:DeepSeekAccountGrant={issuer:'https://platform.deepseek.com',accountId:'synthetic-owner-account',token:'synthetic-private-grant-never-real'};
const begin=()=>({clientRequestId:randomUUID(),acknowledgeAccountAuthorization:true});
const input=(authorizationId?:string)=>({name:'合成 中文账号',provider:'deepseek-account',model:'synthetic-model',thinking:'disabled',reasoningEffort:'off',
  maxOutputTokens:2048,streamIdleTimeoutMs:30000,clientRequestId:randomUUID(),acknowledgeAccountAuthorization:true,...(authorizationId?{authorizationId}:{})});
const edit=(c:AgentConnection,authorizationId?:string)=>({...input(authorizationId),expectedConfigVersion:c.configVersion??0,expectedRevision:c.deepseekRevision??0});
afterEach(async()=>{vi.restoreAllMocks();for(const fn of cleanups.splice(0).reverse())await fn();});
async function fixture(extra:DeepSeekAccountServices={},environment:{mode?:'local'|'friends';platform?:NodeJS.Platform;arch?:string}={}){
  const base=fileURLToPath(new URL('../.local/agent-evolution-c62-20261023/compatibility/tests/',import.meta.url));
  await mkdir(base,{recursive:true,mode:0o700});const root=await realpath(await mkdtemp(join(base,'独立账号 中文 空格 ')));
  const calls:string[]=[];
  const engine=new Engine(root,agent=>{calls.push(agent);throw Error('no model');},true,environment.mode??'local',environment.platform??'darwin',environment.arch??'arm64');
  const auth=new Auth(engine.store),owner=auth.bootstrap(auth.prepareBootstrap()!,'合成主人','synthetic-password');
  const otherUser=auth.registerInvited('合成队友','synthetic-password'),other=auth.createSession(otherUser.id);
  const connections=new Connections(engine,new Collab(engine,auth)),configs=new DeepSeekConnections(connections);
  const host=()=>{
    let resolve!:(g:DeepSeekAccountGrant)=>void,reject!:(e:Error)=>void,closed=false;
    const result=new Promise<DeepSeekAccountGrant>((yes,no)=>{resolve=yes;reject=no;});void result.catch(()=>{});
    const handle:DeepSeekAccountAuthorization={result,snapshot:()=>({state:closed?'closed':'waiting-browser',...(!closed?{authorizeUrl:'https://platform.deepseek.com/dsh/authorize?synthetic=1'}:{})}),
      cancel:vi.fn(async()=>{closed=true;reject(Error('cancel synthetic'));})};
    return{handle,finish:(g=grant)=>{closed=true;resolve(g);},fail:()=>{closed=true;reject(Error('PRIVATE synthetic network failure'));}};
  };
  const hosts:ReturnType<typeof host>[]=[],start=vi.fn(async(_options:{privateRoot:string;timeoutMs:number;expectedAccountId?:string})=>{const h=host();hosts.push(h);return h.handle;});
  let time=Date.now();const services={start,clock:()=>time,...extra};
  const manager=new DeepSeekAccountConnections(configs,services);
  let closed=false;const close=async()=>{if(!closed){closed=true;await manager.close();await engine.shutdown();}};
  cleanups.push(async()=>{await close();await rm(root,{recursive:true,force:true});});
  const originals=engine.store.all<AgentConnection>('agent_connection');
  const headers={host:'127.0.0.1:4317',cookie:`relay_session=${owner.token}`,'x-relay-csrf':owner.csrf};
  const otherHeaders={...headers,cookie:`relay_session=${other.token}`,'x-relay-csrf':other.csrf};
  const authorized=async(target?:AgentConnection)=>{
    const d={...begin(),...(target?{target:target.id,expectedConfigVersion:target.configVersion,expectedRevision:target.deepseekRevision}:{})};
    const count=hosts.length;const a=manager.begin(owner.user.id,d);await vi.waitFor(()=>expect(hosts.length).toBe(count+1));
    hosts.at(-1)!.finish();await vi.waitFor(()=>expect(manager.status(owner.user.id,a.id).state).toBe('authorized'));return a;
  };
  return{root,engine,connections,configs,manager,owner:owner.user.id,other:otherUser.id,headers,otherHeaders,services,start,hosts,calls,close,authorized,originals,
    advance:(ms:number)=>{time+=ms;}};
}
it('independent encrypted credentials bind owner, original connection and vendor account; no desktop or API store is touched',async()=>{
  const f=await fixture(),scope={ownerId:f.owner,connectionId:randomUUID()},ref=await saveDeepSeekAccountSecret(f.root,grant,scope);
  expect(await readDeepSeekAccountSecret(f.root,ref,{...scope,accountId:grant.accountId})).toBe(grant.token);
  const encrypted=await readFile(join(f.root,'dsh-account-secrets',ref),'utf8');expect(encrypted).not.toContain(grant.token);
  for(const value of [{ownerId:f.other},{connectionId:randomUUID()},{accountId:'other'}])
    await expect(readDeepSeekAccountSecret(f.root,ref,{...scope,accountId:grant.accountId,...value})).rejects.toThrow('匹配');
  expect(await readdir(f.root)).not.toContain('api-secrets');
});
it.each(['tamper','permissions','symlink','hardlink','wrong-reference'])('encrypted read refuses %s',async(mode)=>{
  const f=await fixture(),scope={ownerId:f.owner,connectionId:randomUUID()},ref=await saveDeepSeekAccountSecret(f.root,grant,scope);
  const path=join(f.root,'dsh-account-secrets',ref),bytes=await readFile(path);
  if(mode==='tamper'){bytes[30]^=1;await writeFile(path,bytes);}
  if(mode==='permissions')await chmod(path,0o644);
  if(mode==='symlink'){await rm(path);await symlink('master.key',path);}
  if(mode==='hardlink')await link(path,path+'-alias');
  await expect(readDeepSeekAccountSecret(f.root,mode==='wrong-reference'?'../master.key':ref,{...scope,accountId:grant.accountId})).rejects.toThrow('匹配');
});
it('duplicate begin and response loss keep exactly one helper; the store/public status never contains a token or authorization URL',async()=>{
  const f=await fixture(),d=begin(),a=f.manager.begin(f.owner,d);
  expect(f.manager.begin(f.owner,d).id).toBe(a.id);
  await vi.waitFor(()=>expect(f.start).toHaveBeenCalledOnce());
  expect(f.manager.status(f.owner,a.id)).toMatchObject({state:'waiting-browser',authorizeUrl:expect.stringContaining('/dsh/authorize')});
  expect(()=>f.manager.begin(f.owner,{...d,target:randomUUID()})).toThrow('内容已改变');
  expect(()=>f.manager.begin(f.owner,begin())).toThrow('已有');
  expect(()=>f.manager.status(f.other,a.id)).toThrow('别人的');
  f.hosts[0].finish();await vi.waitFor(()=>expect(f.manager.status(f.owner,a.id).state).toBe('authorized'));
  expect(f.manager.latest(f.owner)?.id).toBe(a.id);
  expect(JSON.stringify(f.engine.store.all(kind))).not.toMatch(/synthetic-private-grant|dsh\/authorize/);
  expect(JSON.stringify(f.manager.status(f.owner,a.id))).not.toMatch(/credentialId|token/);
  expect(f.calls).toEqual([]);expect(f.engine.store.all('run')).toHaveLength(0);
});
it('save is atomic with consumption; repeated save after a service restart returns the same original identity',async()=>{
  const f=await fixture(),a=await f.authorized(),d=input(a.id),c=await f.manager.save(f.owner,d);
  expect(c).toMatchObject({health:'unchecked',realTaskVerified:false,releaseState:'verification_only',deepseekAccount:{accountId:grant.accountId,connectionId:c.id}});
  expect(f.manager.status(f.owner,a.id)).toMatchObject({state:'saved',connectionId:c.id});
  const reopened=new DeepSeekAccountConnections(f.configs,f.services);
  expect(await reopened.save(f.owner,d)).toEqual(c);
  await expect(reopened.save(f.owner,{...d,model:'changed'})).rejects.toThrow('内容已改变');
  await expect(reopened.save(f.owner,input(a.id))).rejects.toThrow('原连接');
  expect(await readDeepSeekAccountSecret(f.root,c.deepseek!.credentialId,{ownerId:f.owner,...c.deepseekAccount!})).toBe(grant.token);
  expect(f.start).toHaveBeenCalledOnce();
});
it('a receipt write failure rolls back both consumption and connection; the same request safely retries without a new authorization',async()=>{
  const f=await fixture(),a=await f.authorized(),d=input(a.id),put=f.engine.store.put.bind(f.engine.store);
  const spy=vi.spyOn(f.engine.store,'put').mockImplementation((k,v)=>{if(k==='deepseek_config_receipt')throw Error('synthetic commit failure');return put(k,v);});
  await expect(f.manager.save(f.owner,d)).rejects.toThrow('commit failure');spy.mockRestore();
  expect(f.manager.status(f.owner,a.id).state).toBe('authorized');expect(f.engine.store.all('agent_connection')).toEqual(f.originals);
  expect((await f.manager.save(f.owner,d)).id).toBeTruthy();expect(f.start).toHaveBeenCalledOnce();
});
it('name-only changes preserve original identity and acceptance, while renewed authorization must match the original account',async()=>{
  const f=await fixture(),a=await f.authorized(),c=await f.manager.save(f.owner,input(a.id));
  f.engine.store.put('agent_connection',{...c,health:'ready',realTaskVerified:true,releaseState:'ready',runtimeRef:'synthetic-ref'});
  const renamed=await f.manager.save(f.owner,{...edit(c),name:'新名称'},c.id);
  expect(renamed).toMatchObject({id:c.id,configVersion:c.configVersion,realTaskVerified:true,runtimeRef:'synthetic-ref'});
  const attempt=f.manager.begin(f.owner,{...begin(),target:renamed.id,expectedConfigVersion:renamed.configVersion,expectedRevision:renamed.deepseekRevision});
  await vi.waitFor(()=>expect(f.start).toHaveBeenCalledTimes(2));
  expect(f.start.mock.calls[1][0]).toMatchObject({expectedAccountId:grant.accountId});
  f.hosts[1].finish({...grant,accountId:'different-account'});
  await vi.waitFor(()=>expect(f.manager.status(f.owner,attempt.id)).toMatchObject({state:'failed',detail:expect.stringContaining('账号与原连接不同')}));
  expect(f.connections.get(c.id,f.owner)).toEqual(renamed);
});
it('latest request follows insertion order even when timestamps match; an expired authorization cannot be consumed',async()=>{
  const f=await fixture(),a=await f.authorized();await f.manager.cancel(f.owner,a.id);
  const b=await f.authorized();expect(f.manager.latest(f.owner)?.id).toBe(b.id);
  f.advance(600001);expect(f.manager.status(f.owner,b.id).state).toBe('expired');
  await expect(f.manager.save(f.owner,input(b.id))).rejects.toThrow('过期');
});
it('cancel cleanup failures retain a retryable reference but never retain permission to save; duplicate cancellation is idempotent',async()=>{
  const discard=vi.fn(discardDeepSeekAccountSecret),f=await fixture({discard}),a=await f.authorized();
  discard.mockRejectedValueOnce(Error('synthetic cleanup failure'));
  await expect(f.manager.cancel(f.owner,a.id)).rejects.toThrow('清理结果待核实');
  expect(f.engine.store.get<any>(kind,a.id).credentialId).toBeTruthy();
  await expect(f.manager.save(f.owner,input(a.id))).rejects.toThrow('改变');
  const results=await Promise.all([f.manager.cancel(f.owner,a.id),f.manager.cancel(f.owner,a.id)]);
  expect(results.every(a=>a.state==='cancelled')).toBe(true);expect(discard).toHaveBeenCalledTimes(2);
  expect(f.engine.store.get<any>(kind,a.id).credentialId).toBeUndefined();
});
it.each(['friends','windows','intel','injected-token','no-ack','api-source'])('refuses %s before a helper is started',async mode=>{
  const f=await fixture({},mode==='friends'?{mode:'friends'}:mode==='windows'?{platform:'win32'}:mode==='intel'?{arch:'x64'}:{});
  let request:Record<string,unknown>=begin();
  if(mode==='injected-token')request.token='not-accepted';
  if(mode==='no-ack')request.acknowledgeAccountAuthorization=false;
  if(mode==='api-source'){
    const {acknowledgeAccountAuthorization,...d}=input();
    const c=await f.configs.save(f.owner,{...d,provider:'deepseek-official',apiKey:'synthetic',acknowledgeApiBilling:true});
    request={...request,target:c.id,expectedConfigVersion:c.configVersion,expectedRevision:c.deepseekRevision};
  }
  expect(()=>f.manager.begin(f.owner,request)).toThrow();expect(f.start).not.toHaveBeenCalled();expect(f.calls).toEqual([]);
});
it.each(['cancel','expiry','stale','storage-failure'])('authorization %s never replaces a connection',async mode=>{
  const f=await fixture(mode==='storage-failure'?{save:async()=>{throw Error('PRIVATE grant storage failure');}}:{});
  const a=f.manager.begin(f.owner,begin());await vi.waitFor(()=>expect(f.start).toHaveBeenCalledOnce());
  if(mode==='cancel')await f.manager.cancel(f.owner,a.id);
  else{
    if(mode==='expiry')f.advance(600001);
    if(mode==='stale'){
      const {acknowledgeAccountAuthorization,...apiInput}=input();
      await f.configs.save(f.owner,{...apiInput,provider:'deepseek-official',acknowledgeApiBilling:true,apiKey:'synthetic-api'});
    }
    f.hosts[0].finish();
  }
  await vi.waitFor(()=>expect(f.manager.status(f.owner,a.id).state).not.toBe('starting'));
  await expect(f.manager.save(f.owner,input(a.id))).rejects.toThrow();
  expect(f.engine.store.all<AgentConnection>('agent_connection').filter(c=>c.agent!=='deepseek-harness')).toEqual(f.originals);
  expect(f.engine.store.all<AgentConnection>('agent_connection').filter(c=>c.agent==='deepseek-harness')).toHaveLength(mode==='stale'?1:0);
  expect(JSON.stringify(f.manager.status(f.owner,a.id))).not.toContain('PRIVATE');
});
it('cancel during an encrypted save reclaims only the uncommitted reference',async()=>{
  let resume!:()=>void,ref:Awaited<ReturnType<typeof saveDeepSeekAccountSecret>>|undefined;
  const f=await fixture({save:async(...args)=>{ref=await saveDeepSeekAccountSecret(...args);await new Promise<void>(r=>resume=r);return ref;}});
  const a=f.manager.begin(f.owner,begin());await vi.waitFor(()=>expect(f.start).toHaveBeenCalledOnce());f.hosts[0].finish();
  await vi.waitFor(()=>expect(resume).toBeTypeOf('function'));await f.manager.cancel(f.owner,a.id);resume();
  await vi.waitFor(async()=>expect(await readdir(join(f.root,'dsh-account-secrets'))).toEqual(['master.key']));
  expect(f.engine.store.all('agent_connection')).toEqual(f.originals);expect(f.manager.status(f.owner,a.id).state).toBe('cancelled');
});
it('service shutdown and lost process observation do not relaunch the original request',async()=>{
  const f=await fixture(),d=begin(),a=f.manager.begin(f.owner,d);await vi.waitFor(()=>expect(f.start).toHaveBeenCalledOnce());
  await f.manager.close();const reopened=new DeepSeekAccountConnections(f.configs,f.services);
  expect(reopened.begin(f.owner,d)).toMatchObject({id:a.id,state:'unknown'});
  expect(()=>reopened.begin(f.owner,begin())).toThrow('已有');expect(f.start).toHaveBeenCalledOnce();
  f.advance(630001);const next=reopened.begin(f.owner,begin());expect(next.id).not.toBe(a.id);await reopened.close();
});
it('unknown task prevents beginning authorization and saving an already authorized result',async()=>{
  const f=await fixture(),a=await f.authorized(),c=await f.manager.save(f.owner,input(a.id));
  const b=await f.authorized(c);f.engine.store.put('run',{id:'unknown-run',connectionId:c.id,state:'unknown'});
  await expect(f.manager.save(f.owner,edit(c,b.id),c.id)).rejects.toThrow('待核实');
  expect(()=>f.manager.begin(f.owner,{...begin(),target:c.id,expectedConfigVersion:c.configVersion,expectedRevision:c.deepseekRevision})).toThrow('待核实');
  expect(f.connections.get(c.id,f.owner)).toEqual(c);
});
it('HTTP enforces owner, session and CSRF for begin, read, save and cancel; no public route exposes grants',async()=>{
  const f=await fixture(),app=await createApp(f.engine,4317,undefined,undefined,undefined,undefined,{deepseekAccounts:f.services});
  cleanups.push(()=>app.close());const url='/api/deepseek/account-authorizations',payload=begin();
  expect((await app.inject({method:'POST',url,payload,headers:{host:f.headers.host}})).statusCode).toBe(401);
  expect((await app.inject({method:'POST',url,payload,headers:{...f.headers,'x-relay-csrf':'bad'}})).statusCode).toBe(403);
  const response=await app.inject({method:'POST',url,payload,headers:f.headers});expect(response.statusCode).toBe(200);const a=response.json();
  await vi.waitFor(()=>expect(f.start).toHaveBeenCalledOnce());
  expect((await app.inject({method:'GET',url:`${url}/${a.id}`,headers:f.otherHeaders})).statusCode).toBe(403);
  expect((await app.inject({method:'POST',url:`${url}/${a.id}/cancel`,headers:f.otherHeaders,payload:{}})).statusCode).toBe(403);
  f.hosts[0].finish();await vi.waitFor(async()=>expect((await app.inject({method:'GET',url:`${url}/${a.id}`,headers:f.headers})).json().state).toBe('authorized'));
  const saved=await app.inject({method:'POST',url:'/api/deepseek/account-connections',headers:f.headers,payload:input(a.id)});
  expect(saved.statusCode).toBe(200);expect(saved.body).not.toContain(grant.token);
  expect((await app.inject({method:'POST',url:'/api/deepseek/account-connections',headers:f.headers,payload:{...input(),credentialId:'injected'}})).statusCode).toBe(400);
  expect(f.calls).toEqual([]);
});
it('backup/restore preserves original IDs and receipts but revokes pending account grants and excludes encrypted credentials',async()=>{
  const f=await fixture(),a=await f.authorized(),c=await f.manager.save(f.owner,input(a.id)),b=await f.authorized(c);
  const archive=f.root+'-backup',destination=f.root+'-restored';cleanups.push(async()=>{await rm(archive,{recursive:true,force:true});await rm(destination,{recursive:true,force:true});});
  await f.close();await backup(f.root,archive);await restore(archive,destination);
  const store=new Store(join(destination,'data'));
  try{
    expect(store.get<AgentConnection>('agent_connection',c.id)).toMatchObject({id:c.id,health:'unchecked',realTaskVerified:false,deepseekAccount:c.deepseekAccount});
    expect(store.get<any>(kind,b.id)).toMatchObject({state:'expired',mayBeRunning:false});expect(store.get<any>(kind,b.id).credentialId).toBeUndefined();
    expect(store.get<any>(kind,a.id).state).toBe('saved');expect(await readdir(join(destination,'data'))).not.toContain('dsh-account-secrets');
    await expect(readDeepSeekAccountSecret(join(destination,'data'),c.deepseek!.credentialId,{ownerId:f.owner,...c.deepseekAccount!})).rejects.toThrow('匹配');
  }finally{store.close();}
});
