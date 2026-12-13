import {afterEach,expect,it,vi} from 'vitest';
import {mkdir,mkdtemp,realpath,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {Engine} from '../apps/server/src/engine.js';
import {Auth} from '../apps/server/src/auth.js';
import {Collab} from '../apps/server/src/collab.js';
import {Connections} from '../apps/server/src/connections.js';
import {configureRuntimeIntegration} from '../apps/server/src/runtime-integration.js';
import {createDeepSeekDriver,DEEPSEEK_QUOTA_GROUP} from '../apps/worker/src/deepseek-driver.js';
import {bundledPlugins} from '../apps/worker/src/plugins.js';
import {syntheticDeepSeekHost} from './fixtures/deepseek-controlled-host.js';
import type {AgentConnection,CodeVersion,Run,Task} from '../packages/contracts/src/index.js';
import type {RuntimeIdentity} from '../packages/contracts/src/plugins.js';

const base=fileURLToPath(new URL('../.local/agent-evolution-c62-20261023/compatibility/tests/',import.meta.url));
const cleanups:(()=>Promise<void>)[]=[];
afterEach(async()=>{vi.restoreAllMocks();for(const done of cleanups.splice(0))await done();});

it('DSH candidate inspection cannot persist an old result after connection settings change',async()=>{
  const f=await fixture(),before=f.engine.store.all('runtime_candidate_probe').length;
  const info=f.engine.store.get<any>('runtime_candidate_probe',(f.engine.store.all<any>('runtime_candidate_probe').at(-1))!.id).info;
  vi.mocked(bundledPlugins.initialize).mockImplementation(async()=>({driver:{id:'deepseek-harness',quotaGroup:DEEPSEEK_QUOTA_GROUP,
    inspect:async()=>{f.engine.store.put('agent_connection',{...f.c,name:'另一个页面的名称'});return info;},
    models:async()=>({models:[{id:f.c.defaultModel!,name:f.c.defaultModel!}],modelSource:'Synthetic fixed model'}),
    prepare:async()=>({model:f.c.defaultModel,controlledTools:true,loadedInstructions:[],verificationFingerprint:'a'.repeat(64)}),
    runtime:()=>{throw Error('No model');},
  }}));
  f.engine.simulated=false;
  const result=await f.service.inspect(f.actor,f.c.id,f.release.id);
  expect(result.state).toBe('failed');expect(result.detail).toContain('配置在候选检查期间已改变');
  expect(f.engine.store.all('runtime_candidate_probe')).toHaveLength(before);
  expect(f.connections.get(f.c.id,f.actor).name).toBe('另一个页面的名称');expect(f.host.state.prompts).toBe(0);
});
async function fixture(){
  await mkdir(base,{recursive:true,mode:0o700});const root=await realpath(await mkdtemp(join(base,'业务 文稿 ')));
  const binding={fingerprint:'a'.repeat(64),provider:'deepseek-official',model:'synthetic-model'};
  const host=syntheticDeepSeekHost(binding);
  const driverFor=(c:AgentConnection)=>createDeepSeekDriver(root,c,{prepareLauncher:(async()=>({binding:{...binding},connect:host.connect})) as any,
    readSecret:async()=>{throw Error('No credential reads allowed in synthetic Engine tests');}});
  const original=bundledPlugins.initialize.bind(bundledPlugins);
  vi.spyOn(bundledPlugins,'initialize').mockImplementation(async(id,ctx)=>id==='deepseek-harness'?{driver:driverFor(ctx!.connection!)}:original(id,ctx));
  const engine=new Engine(root,(_agent,c)=>driverFor(c!).runtime(root,c!.verificationFingerprint),false,'local','darwin','arm64');
  cleanups.push(async()=>{await engine.shutdown();await rm(root,{recursive:true,force:true});});
  const auth=new Auth(engine.store),actor=auth.bootstrap(auth.prepareBootstrap()!,'合成DSH测试','synthetic-password-only').user.id;
  const collab=new Collab(engine,auth),connections=new Connections(engine,collab);
  let identity:RuntimeIdentity={deviceId:'local-mac',platform:'darwin',arch:'arm64',upstreamVersion:'0.2.1-rc.2',
    binaryHash:'b'.repeat(64),policyHash:'c'.repeat(64),runtimeFingerprint:'d'.repeat(64)};
  const c:AgentConnection={id:randomUUID(),ownerId:actor,agent:'deepseek-harness',productId:'deepseek-harness',deviceId:'local-mac',
    executionKind:'native-agent',state:'enabled',health:'unchecked',createdAt:new Date().toISOString(),configVersion:1,
    quotaGroup:DEEPSEEK_QUOTA_GROUP,projectIds:[],defaultModel:binding.model,deepseek:{provider:'deepseek-official',model:binding.model,
      credentialId:randomUUID(),thinking:'disabled',reasoningEffort:'off',maxOutputTokens:2048,streamIdleTimeoutMs:20000}};
  engine.store.put('agent_connection',c);
  const service=configureRuntimeIntegration(engine,connections,{identityReader:async()=>({identity:{...identity},
    source:{url:'https://github.com/deepseek-ai/deepseek-harness',publisherId:'deepseek',verification:{method:'publisher-signature',
      receiptHash:'e'.repeat(64),verifiedAt:new Date().toISOString()}},detail:'Injected synthetic identity, not an installed application or real acceptance'})});
  const release=await service.prepare(actor,c.id,{upstreamVersion:'installed'});
  const inspection=await service.inspect(actor,c.id,release.id);
  expect(inspection.state).toBe('passed');expect(inspection.checks.map(c=>c.id)).not.toContain('model.catalog');
  expect(host.state.prompts).toBe(0);
  // All task records are explicitly simulated. The real independent-probe code
  // above uses in-process wire fixtures, never a vendor or a network provider.
  engine.simulated=true;
  const first=await service.prepareAcceptance(actor,c.id,release.id,{model:binding.model});
  const finish=async(requestId:string,role:string)=>{
    host.state.role=role;const run=collab.confirmRequest(requestId,actor);
    await vi.waitFor(()=>expect(['queued','running','waiting_approval','stopping']).not.toContain(engine.store.get<Run>('run',run.id).state));
    return engine.store.get<Run>('run',run.id);
  };
  return{root,engine,actor,c,collab,connections,service,release,inspection,first,host,finish,
    replace:()=>{identity={...identity,binaryHash:'f'.repeat(64)};}};
}
it('real Engine contracts preserve owner preview, one execution, exact parent versions and simulated acceptance limits',async()=>{
  const f=await fixture();
  expect(f.first.request.state).toBe('pending');expect(f.engine.store.all('run')).toHaveLength(0);
  expect(f.connections.list(f.actor,f.first.suite.projectId)).not.toContainEqual(expect.objectContaining({agent:'deepseek-harness'}));
  expect(()=>f.collab.confirmRequest(f.first.request.id,'another-user')).toThrow();expect(f.host.state.prompts).toBe(0);
  const developed=await f.finish(f.first.request.id,'develop');expect(developed).toMatchObject({state:'succeeded',simulated:true,agent:'deepseek-harness'});
  try{f.collab.confirmRequest(f.first.request.id,f.actor);}catch{/* Existing API may return the same run or reject it. */}
  expect(f.host.state.prompts).toBe(1);expect(f.engine.store.all('run')).toHaveLength(1);
  const revision=f.service.nextAcceptance(f.actor,f.first.suite.id,{step:'revise'}),revised=await f.finish(revision.request.id,'revise');
  expect(revised).toMatchObject({state:'succeeded',inputVersionId:developed.outputVersionId});
  const review=f.service.nextAcceptance(f.actor,f.first.suite.id,{step:'review'}),reviewed=await f.finish(review.request.id,'review');
  expect(reviewed).toMatchObject({state:'succeeded',inputVersionId:revised.outputVersionId});
  const version=f.engine.store.get<CodeVersion>('version',revised.outputVersionId!);
  expect(version.files[0].content).toBe('同舟候选运行时文稿验收\n版本冻结验证\n候选修订验证完成');
  expect(f.engine.store.get<Task>('task',f.first.suite.taskId).adoptedVersionId).toBeFalsy();
  const evidence=await f.service.verify(f.actor,f.c.id,f.release.id,{model:f.c.defaultModel!});
  expect(evidence).toMatchObject({state:'passed',simulated:true});
  await expect(f.service.activate(f.actor,f.c.id,f.release.id)).rejects.toThrow('真实验收');
  expect(f.host.state.prompts).toBe(3);expect(f.engine.store.all('runtime_selection')).toHaveLength(0);
  expect(f.connections.get(f.c.id,f.actor)).toEqual(f.c);
});
it.each(['model','effort','skill','tests','foreign-request','changed-config','missing-core','remote'])('rejects %s at preview before any prompt',async mode=>{
  const f=await fixture(),data={...f.first.request.data};
  if(mode==='model')data.model='other';if(mode==='effort')data.effort='high';if(mode==='skill')data.useSkill=true;
  if(mode==='tests')data.allowTests=true;if(mode==='foreign-request')data.requestId=randomUUID();
  if(mode==='missing-core')f.engine.runtimeSupport=undefined;
  if(mode==='changed-config')f.engine.store.put('agent_connection',{...f.c,configVersion:2});
  if(mode==='remote'){const c=f.engine.store.get<AgentConnection>('agent_connection',f.first.suite.candidateConnectionId);
    f.engine.store.put('agent_connection',{...c,deviceId:'other-device',deviceLocalConnectionId:'other'});}
  expect(()=>f.engine.preview(f.first.suite.taskId,data)).toThrow();expect(f.host.state.prompts).toBe(0);
});
it('connection loss keeps the original uncertain run and forbids a repeated step or promotion',async()=>{
  const f=await fixture();f.host.state.mode='disconnect';
  const run=await f.finish(f.first.request.id,'develop');expect(['failed','unknown']).toContain(run.state);
  expect(()=>f.service.nextAcceptance(f.actor,f.first.suite.id,{step:'revise'})).toThrow();
  expect(f.host.state.prompts).toBe(1);expect(f.engine.store.all('run')).toHaveLength(1);
  expect(f.connections.get(f.c.id,f.actor)).toEqual(f.c);
});
it('a replaced binary refuses the confirmed request before opening a task session',async()=>{
  const f=await fixture();f.engine.simulated=false;f.replace();const run=await f.finish(f.first.request.id,'develop');
  expect(run.state).toBe('failed');expect(f.host.state).toMatchObject({prompts:0,sessions:1,closes:1});
});
