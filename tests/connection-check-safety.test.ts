import {afterEach,expect,it,vi} from 'vitest';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Engine} from '../apps/server/src/engine.js';
import {Auth} from '../apps/server/src/auth.js';
import {Collab} from '../apps/server/src/collab.js';
import {Connections} from '../apps/server/src/connections.js';
import {configureRuntimeIntegration} from '../apps/server/src/runtime-integration.js';
import {agentDrivers} from '../apps/worker/src/drivers.js';
import {checkQoderCN,qoderBinaryHash,qoderRelease} from '../apps/worker/src/qoder-process.js';
import {qoderAdapterVersion,qoderPolicyVersion} from '../apps/worker/src/qoder-policy.js';
import type {AgentConnection,AgentInfo,AgentProductStatus,Run} from '../packages/contracts/src/index.js';
import type {RuntimeIdentity} from '../packages/contracts/src/plugins.js';

vi.mock('../apps/worker/src/qoder-process.js',async importOriginal=>({...await importOriginal<typeof import('../apps/worker/src/qoder-process.js')>(),checkQoderCN:vi.fn()}));
const cleanup:(()=>Promise<void>)[]=[];
afterEach(async()=>{vi.restoreAllMocks();vi.mocked(checkQoderCN).mockReset();for(const action of cleanup.splice(0))await action();});
const owner='local-owner';
const oldIdentity:RuntimeIdentity={deviceId:'local-mac',platform:'darwin',arch:'arm64',upstreamVersion:'synthetic-installed',binaryHash:'1'.repeat(64),policyHash:'2'.repeat(64),runtimeFingerprint:'3'.repeat(64)};
const currentIdentity:RuntimeIdentity={...oldIdentity,policyHash:'4'.repeat(64),runtimeFingerprint:'5'.repeat(64)};
const agentInfo=(agent:'codex'|'hermes'):AgentInfo=>({id:agent,name:agent,version:'synthetic-v1',available:true,protocol:true,model:'environment-default',provider:'synthetic-subscription',detail:'Closed synthetic driver',quotaGroup:'gpt-subscription',capabilities:{tools:true,cancel:true,reconcile:false}});
async function fixture(){
  const root=await mkdtemp(join(tmpdir(),'tongzhou-connection-check-'));
  // Host shape is an explicit fixture; every product process is mocked and
  // starting a model is a test error. No actual installation is inspected.
  const start=vi.fn(()=>{throw Error('Synthetic check must never start a model');});
  const engine=new Engine(root,start,false,'local','darwin','arm64');
  cleanup.push(async()=>{await engine.shutdown();await rm(root,{recursive:true,force:true});});
  const connections=new Connections(engine,new Collab(engine,new Auth(engine.store)));
  return {root,engine,connections,start};
}
function nativeConnection(agent:'codex'|'hermes'|'qoder-cn',id:string,model='original-model'):AgentConnection{
  return {id,agent,ownerId:owner,name:'Original synthetic connection',deviceId:'local-mac',state:'enabled',health:'unchecked',
    createdAt:new Date().toISOString(),projectIds:['original-project'],defaultModel:model,models:[{id:model,name:model}],quotaGroup:agent==='qoder-cn'?'qoder-cn-account':'gpt-subscription',
    configVersion:9,sharedSubscriptionGroupId:'original-subscription',runtimeIdentity:oldIdentity,realTaskVerified:true,releaseState:agent==='qoder-cn'?'verification_only':'ready'};
}
function mockDriver(agent:'codex'|'hermes',models:string[]){
  const driver=agentDrivers.get(agent),inspect=vi.spyOn(driver,'inspect').mockResolvedValue(agentInfo(agent));
  const prepare=vi.spyOn(driver,'prepare').mockImplementation(async(_cwd,model)=>({model:model??'environment-default',controlledTools:true,loadedInstructions:[]}));
  vi.spyOn(driver,'models').mockResolvedValue({models:models.map(id=>({id,name:id})),modelSource:'synthetic catalog; no model'});
  return {inspect,prepare};
}
const qoderReport=():AgentProductStatus=>({id:'qoder-cn',name:'Qoder CN',installed:true,authenticated:true,version:qoderRelease,binaryFingerprint:qoderBinaryHash,
  adapterVersion:qoderAdapterVersion,toolPolicyVersion:qoderPolicyVersion,protocolChecked:true,modelCatalogChecked:true,models:['original-model'],sessionModel:'original-model',
  modelOptions:[{id:'original-model',name:'original-model'}],executable:false,realTaskVerified:false,simulated:false,checkedAt:new Date().toISOString(),detail:'Synthetic metadata only',nextStep:'Explicit acceptance still required',
  isolation:{requested:[],runtime:'verified',detail:'Synthetic fixture only',evidence:{kind:'local-offline-policy',digest:'6'.repeat(64),checkedAt:new Date().toISOString()}}});

it.each(['codex','hermes'] as const)('%s refuses a missing original model and does not silently replace it with the runtime default',async agent=>{
  const f=await fixture(),c=nativeConnection(agent,'original-'+agent);f.engine.store.put('agent_connection',c);const driver=mockDriver(agent,['environment-default']);
  await expect(f.connections.check(c.id,owner)).rejects.toThrow('原选模型不在当前目录');
  const after=f.connections.get(c.id,owner);expect(after).toMatchObject({id:c.id,defaultModel:c.defaultModel,health:'unavailable',projectIds:c.projectIds,sharedSubscriptionGroupId:c.sharedSubscriptionGroupId,runtimeIdentity:oldIdentity});
  expect(driver.prepare.mock.calls.map(args=>args[1])).toEqual([undefined]);expect(f.engine.store.all('run')).toHaveLength(0);expect(f.start).not.toHaveBeenCalled();
});
it.each(['codex','hermes'] as const)('%s keeps an existing model and scope through the normal identity-recording chain without reviving old task acceptance',async agent=>{
  const f=await fixture(),c=nativeConnection(agent,'original-'+agent);f.engine.store.put('agent_connection',c);mockDriver(agent,['original-model','environment-default']);
  f.engine.store.put('run',{id:'synthetic-old-run',agent,connectionId:c.id,state:'succeeded',simulated:false,confirmedById:owner,model:c.defaultModel,runtimeIdentity:oldIdentity} as Run);
  const reader=vi.fn(async()=>({identity:currentIdentity,source:{url:'https://example.invalid/synthetic',publisherId:'synthetic'},detail:'Injected identity; no native program'}));
  const runtime=configureRuntimeIntegration(f.engine,f.connections,{identityReader:reader});
  // Same two stages as createApp's normal check wrapper; no direct green write.
  await f.connections.check(c.id,owner);await runtime.recordChecked(owner,c.id);
  expect(reader).toHaveBeenCalledTimes(1);expect(f.connections.get(c.id,owner)).toMatchObject({id:c.id,ownerId:owner,defaultModel:c.defaultModel,projectIds:c.projectIds,sharedSubscriptionGroupId:c.sharedSubscriptionGroupId,state:'enabled',health:'ready',runtimeIdentity:currentIdentity,realTaskVerified:false});
  expect(f.engine.store.all('run')).toHaveLength(1);expect(f.start).not.toHaveBeenCalled();
});
it.each(['codex','hermes'] as const)('%s still initializes a default only when the connection has never selected a model',async agent=>{
  const f=await fixture(),c=nativeConnection(agent,'new-'+agent);delete c.defaultModel;f.engine.store.put('agent_connection',c);mockDriver(agent,['environment-default']);
  expect(await f.connections.check(c.id,owner)).toMatchObject({id:c.id,defaultModel:'environment-default',health:'ready'});expect(f.start).not.toHaveBeenCalled();
});
it('checks precisely the requested Qoder connection when another same-product connection was stored first',async()=>{
  const f=await fixture(),a=nativeConnection('qoder-cn','qoder-first'),b=nativeConnection('qoder-cn','qoder-target');
  f.engine.store.put('agent_connection',a);f.engine.store.put('agent_connection',b);const first=JSON.stringify(f.connections.get(a.id,owner));vi.mocked(checkQoderCN).mockResolvedValue(qoderReport());
  const checked=await f.connections.check(b.id,owner);expect(checkQoderCN).toHaveBeenCalledWith(f.root,b.defaultModel);
  expect(JSON.stringify(f.connections.get(a.id,owner))).toBe(first);expect(checked).toMatchObject({id:b.id,defaultModel:b.defaultModel,projectIds:b.projectIds,health:'ready',releaseState:'verification_only',realTaskVerified:false});
  expect(f.engine.store.all('run')).toHaveLength(0);expect(f.start).not.toHaveBeenCalled();
});
it('refuses an ambiguous product-level Qoder report before changing either connection or product inspection',async()=>{
  const f=await fixture();for(const id of ['qoder-a','qoder-b'])f.engine.store.put('agent_connection',nativeConnection('qoder-cn',id));
  const before=JSON.stringify(f.engine.store.all('agent_connection'));expect(()=>f.connections.applyQoderCheck(qoderReport())).toThrow('多个 Qoder');
  expect(JSON.stringify(f.engine.store.all('agent_connection'))).toBe(before);expect(f.engine.store.all('product_inspection')).toHaveLength(0);
});
it.each(['missing','wrong owner','wrong agent','remote','candidate','disabled'] as const)('refuses a %s explicit Qoder target without creating/falling back to another connection',async reason=>{
  const f=await fixture(),c=nativeConnection('qoder-cn','accurate-qoder');
  if(reason==='wrong owner')c.ownerId='another-owner';if(reason==='wrong agent')c.agent='codex';if(reason==='remote')c.deviceLocalConnectionId='remote-local-id';
  if(reason==='candidate')Object.assign(c,{runtimeAcceptanceId:'synthetic-candidate'});if(reason==='disabled')c.state='disabled';
  if(reason!=='missing')f.engine.store.put('agent_connection',c);const before=JSON.stringify(f.engine.store.all('agent_connection'));
  expect(()=>f.connections.applyQoderCheck(qoderReport(),{connectionId:c.id,actor:owner})).toThrow();expect(JSON.stringify(f.engine.store.all('agent_connection'))).toBe(before);expect(f.engine.store.all('product_inspection')).toHaveLength(0);
});
it('cannot use an explicit Qoder refresh to promote a changed or unproved policy into daily release',async()=>{
  const f=await fixture(),c=nativeConnection('qoder-cn','original-qoder');c.releaseState='ready';f.engine.store.put('agent_connection',c);
  const report=qoderReport();report.isolation={...report.isolation!,runtime:'unknown',evidence:undefined};
  const checked=f.connections.applyQoderCheck(report,{connectionId:c.id,actor:owner});expect(checked).toMatchObject({id:c.id,defaultModel:c.defaultModel,projectIds:c.projectIds,health:'unavailable',releaseState:'verification_only',realTaskVerified:false});expect(f.start).not.toHaveBeenCalled();
});
it.each((['codex','hermes','qoder-cn'] as const).flatMap(agent=>['success','failure'].map(outcome=>[agent,outcome] as const)))(
  '%s %s check cannot overwrite model, project or state edits made while awaiting the native response',async(agent,outcome)=>{
  const f=await fixture(),c=nativeConnection(agent,'edited-connection');f.engine.store.put('agent_connection',c);
  const edited={...c,configVersion:10,defaultModel:'new-choice',projectIds:[],state:'disabled' as const};
  const update=()=>{f.engine.store.put('agent_connection',edited);if(outcome==='failure')throw Error('Synthetic check failure');};
  if(agent==='qoder-cn')vi.mocked(checkQoderCN).mockImplementation(async()=>{update();return qoderReport();});
  else {const driver=mockDriver(agent,['original-model','environment-default']);driver.inspect.mockImplementation(async()=>{update();return agentInfo(agent);});}
  await expect(f.connections.check(c.id,owner)).rejects.toThrow('保留新设置');
  expect(f.connections.get(c.id,owner)).toEqual(edited);expect(f.engine.store.all('product_inspection')).toEqual([]);
  expect(f.connections.checking).toBe(false);expect(f.engine.store.all('run')).toEqual([]);expect(f.start).not.toHaveBeenCalled();
});
