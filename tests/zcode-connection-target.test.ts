import { afterEach, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Engine } from '../apps/server/src/engine.js';
import { Auth } from '../apps/server/src/auth.js';
import { Collab } from '../apps/server/src/collab.js';
import { Connections } from '../apps/server/src/connections.js';
import { checkZCodeConnection } from '../apps/server/src/zcode-connections.js';
import { checkZCodeHost } from '../apps/worker/src/zcode-driver.js';
import { ZCodeProviderNotReadyError } from '../apps/worker/src/zcode-host-errors.js';
import { configureRuntimeIntegration } from '../apps/server/src/runtime-integration.js';
import type { AgentConnection, Run } from '../packages/contracts/src/index.js';
import type { RuntimeIdentity } from '../packages/contracts/src/plugins.js';

// Only the vendor empty-session result is synthetic. Real Connections, identity
// recording and SQLite transactions are exercised; no Host or model is launched.
vi.mock('../apps/worker/src/zcode-driver.js', () => ({checkZCodeHost:vi.fn(), zcodeRuntime:vi.fn(() => {throw Error('No real model in this suite');})}));
const base=fileURLToPath(new URL('../.local/agent-evolution-c62-20261023/compatibility/tests/',import.meta.url));
const cleanup:(()=>Promise<void>)[]=[];
afterEach(async()=>{vi.resetAllMocks();for(const action of cleanup.splice(0).reverse())await action();});
const owner='local-owner', old:RuntimeIdentity={deviceId:'local-mac',platform:'darwin',arch:'arm64',upstreamVersion:'synthetic-old-C38',
  binaryHash:'1'.repeat(64),policyHash:'2'.repeat(64),runtimeFingerprint:'3'.repeat(64)};
const current:RuntimeIdentity={...old,upstreamVersion:'synthetic-current',binaryHash:'4'.repeat(64),policyHash:'5'.repeat(64),runtimeFingerprint:'6'.repeat(64)};
function connection(id='original-zcode'):AgentConnection{return {id,ownerId:owner,agent:'zcode',name:'原连接 中文',createdAt:'2026-10-10T00:00:00.000Z',
  deviceId:'local-mac',state:'enabled',quotaGroup:'zcode-start-plan',sharedSubscriptionGroupId:'original-subscription',
  projectIds:['original-project'],defaultModel:'selected-model',health:'unchecked',configVersion:7,
  runtimeIdentity:old,verificationFingerprint:'old-fingerprint',releaseState:'ready',realTaskVerified:true};}
const report=()=>({fingerprint:'current-fingerprint',modelSource:'Synthetic catalog only',models:[{id:'default-model',name:'Default'},{id:'selected-model',name:'Selected'}],
  info:{id:'zcode' as const,name:'ZCode',version:'synthetic-current',provider:'synthetic-provider',model:'default-model',quotaGroup:'zcode-start-plan',
    available:true,protocol:true,detail:'Synthetic empty session, no model',checkedAt:'2026-10-24T00:00:00.000Z',capabilities:{tools:true,cancel:false,reconcile:false}}});
async function fixture(){
  await mkdir(base,{recursive:true,mode:0o700});const root=await mkdtemp(join(base,'ZCode 中文 空格 '));
  const starts=vi.fn(()=>{throw Error('Test must not start a runtime');});
  const engine=new Engine(root,starts,false,'local','darwin','arm64');
  cleanup.push(async()=>{await engine.shutdown();await rm(root,{recursive:true,force:true});});
  const connections=new Connections(engine,new Collab(engine,new Auth(engine.store)));
  const originalConnections=engine.store.all('agent_connection');
  vi.mocked(checkZCodeHost).mockResolvedValue(report());
  const saved=(id='original-zcode')=>engine.store.get<AgentConnection>('agent_connection',id);
  return {engine,connections,starts,saved,originalConnections};
}
it('checks the selected ZCode connection, preserving the first entry and never changing account, model or subscription',async()=>{
  const f=await fixture(),first=connection('first'),target=connection();f.engine.store.put('agent_connection',first);f.engine.store.put('agent_connection',target);
  await f.connections.check(target.id,owner);
  expect(f.saved(first.id)).toEqual(first);expect(f.saved()).toMatchObject({id:target.id,createdAt:target.createdAt,name:target.name,
    defaultModel:target.defaultModel,projectIds:target.projectIds,sharedSubscriptionGroupId:target.sharedSubscriptionGroupId,
    verificationFingerprint:'current-fingerprint',health:'ready',realTaskVerified:false,releaseState:'verification_only'});
  expect(f.engine.store.all('agent_connection')).toEqual([...f.originalConnections,first,f.saved()]);expect(checkZCodeHost).toHaveBeenCalledTimes(1);expect(f.starts).not.toHaveBeenCalled();
});
it.each(['ambiguous','disabled','occupied'] as const)('product-level %s selection fails before starting a Host or changing a record',async reason=>{
  const f=await fixture();
  for(const c of reason==='ambiguous'?[connection('a'),connection('b')]:reason==='disabled'?[{...connection(),state:'disabled' as const}]:[{...connection('agent-connection-zcode'),ownerId:'other-owner'}])f.engine.store.put('agent_connection',c);
  const before=f.engine.store.all('agent_connection');await expect(checkZCodeConnection(f.connections)).rejects.toThrow();
  expect(f.engine.store.all('agent_connection')).toEqual(before);expect(f.engine.store.all('product_inspection')).toEqual([]);expect(checkZCodeHost).not.toHaveBeenCalled();
});
it.each(['missing','owner','agent','remote','candidate','disabled','removing'] as const)('an invalid %s target cannot fall back to another connection',async reason=>{
  const f=await fixture(),c=connection();f.engine.store.put('agent_connection',connection('unrelated'));
  if(reason==='owner')c.ownerId='other-owner';if(reason==='agent')c.agent='codex';if(reason==='remote')c.deviceLocalConnectionId='remote';
  if(reason==='candidate')Object.assign(c,{runtimeAcceptanceId:'candidate'});if(reason==='disabled')c.state='disabled';if(reason==='removing')Object.assign(c,{removal:{state:'pending'}});
  if(reason!=='missing')f.engine.store.put('agent_connection',c);const before=f.engine.store.all('agent_connection');
  await expect(checkZCodeConnection(f.connections,{connectionId:c.id,actor:owner})).rejects.toThrow();
  expect(f.engine.store.all('agent_connection')).toEqual(before);expect(checkZCodeHost).not.toHaveBeenCalled();expect(f.starts).not.toHaveBeenCalled();
});
it('a missing selected model retains the original choice and old evidence without claiming it can run',async()=>{
  const f=await fixture(),c=connection();f.engine.store.put('agent_connection',c);const result=report();result.models=result.models.slice(0,1);vi.mocked(checkZCodeHost).mockResolvedValue(result);
  await expect(f.connections.check(c.id,owner)).rejects.toThrow('原选 ZCode 模型不在当前目录');
  expect(f.saved()).toMatchObject({id:c.id,defaultModel:c.defaultModel,runtimeIdentity:old,verificationFingerprint:c.verificationFingerprint,
    health:'unavailable',realTaskVerified:false});expect(f.engine.store.all('product_inspection')).toEqual([]);
});
it('first setup uses only the observed catalog default, without hardcoded fallback',async()=>{
  const f=await fixture(),result=await checkZCodeConnection(f.connections);
  expect(result.connection.defaultModel).toBe('default-model');expect(result.connection.id).toBe('agent-connection-zcode');
  expect(result.connection.realTaskVerified).toBe(false);expect(result.report.executable).toBe(false);
});
it('first setup with no usable current model creates neither connection nor ready report',async()=>{
  const f=await fixture(),result=report();result.info.model='not-in-catalog';vi.mocked(checkZCodeHost).mockResolvedValue(result);
  await expect(checkZCodeConnection(f.connections)).rejects.toThrow('未返回可用的当前模型');
  expect(f.engine.store.all('agent_connection')).toEqual(f.originalConnections);expect(f.engine.store.all('product_inspection')).toEqual([]);
});
it.each(['success','failure'] as const)('a %s response cannot overwrite settings edited while the check was waiting',async outcome=>{
  const f=await fixture(),c=connection();f.engine.store.put('agent_connection',c);
  const edited={...c,defaultModel:'new-choice',name:'新的昵称',projectIds:[],state:'disabled' as const,configVersion:8};
  vi.mocked(checkZCodeHost).mockImplementation(async()=>{f.engine.store.put('agent_connection',edited);if(outcome==='failure')throw new ZCodeProviderNotReadyError();return report();});
  await expect(f.connections.check(c.id,owner)).rejects.toThrow('保留新设置');
  expect(f.saved()).toEqual(edited);expect(f.engine.store.all('product_inspection')).toEqual([]);expect(f.connections.checking).toBe(false);
});
it('a removed connection is not recreated by delayed failure handling',async()=>{
  const f=await fixture(),c=connection();f.engine.store.put('agent_connection',c);
  vi.mocked(checkZCodeHost).mockImplementation(async()=>{f.engine.store.db.prepare("DELETE FROM objects WHERE id=?").run(c.id);throw new ZCodeProviderNotReadyError();});
  await expect(f.connections.check(c.id,owner)).rejects.toThrow('已移除');expect(f.engine.store.all('agent_connection')).toEqual(f.originalConnections);
});
it('fresh checking replaces a legacy diagnostic baseline, preserves history and is stable across a repeated check',async()=>{
  const f=await fixture(),c=connection();f.engine.store.put('agent_connection',c);
  const history={id:'old-run',connectionId:c.id,agent:'zcode',state:'succeeded',simulated:false,confirmedById:owner,model:c.defaultModel,runtimeIdentity:old} as Run;
  f.engine.store.put('run',history);f.engine.store.put('version',{id:'original-version',body:'原成果',hash:'original-hash'});
  const runtime=configureRuntimeIntegration(f.engine,f.connections,{identityReader:async()=>({identity:current,source:{url:'https://example.invalid',publisherId:'synthetic'},detail:'Synthetic identity'})});
  for(let i=0;i<2;i++){await f.connections.check(c.id,owner);await runtime.recordChecked(owner,c.id);}
  expect(f.saved()).toMatchObject({id:c.id,defaultModel:c.defaultModel,runtimeIdentity:current,realTaskVerified:false,releaseState:'verification_only'});
  expect(f.engine.store.all('run')).toEqual([history]);expect(f.engine.store.get<any>('version','original-version').body).toBe('原成果');
  expect(f.engine.store.all('agent_connection')).toEqual([...f.originalConnections,f.saved()]);expect(f.starts).not.toHaveBeenCalled();
});
