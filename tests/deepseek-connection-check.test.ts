import {afterEach,expect,it,vi} from 'vitest';
import {mkdir,mkdtemp,realpath,rm} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {Engine} from '../apps/server/src/engine.js';
import {Auth} from '../apps/server/src/auth.js';
import {Collab} from '../apps/server/src/collab.js';
import {Connections} from '../apps/server/src/connections.js';
import {createDeepSeekDriver,DEEPSEEK_QUOTA_GROUP} from '../apps/worker/src/deepseek-driver.js';
import type {AgentConnection,AgentInfo} from '../packages/contracts/src/index.js';

vi.mock('../apps/worker/src/deepseek-driver.js',async original=>({...await original<typeof import('../apps/worker/src/deepseek-driver.js')>(),createDeepSeekDriver:vi.fn()}));
const cleanup:(()=>Promise<void>)[]=[];
afterEach(async()=>{vi.mocked(createDeepSeekDriver).mockReset();for(const done of cleanup.splice(0))await done();});
async function fixture(){
  const base=fileURLToPath(new URL('../.local/agent-evolution-c62-20261023/compatibility/tests/',import.meta.url));
  await mkdir(base,{recursive:true,mode:0o700});const root=await realpath(await mkdtemp(join(base,'检查 中文 ')));
  const engine=new Engine(root,()=>{throw Error('Synthetic check must never start a runtime');},false,'local','darwin','arm64');
  cleanup.push(async()=>{await engine.shutdown();await rm(root,{recursive:true,force:true});});
  const connections=new Connections(engine,new Collab(engine,new Auth(engine.store)));
  const c:AgentConnection={id:'original-dsh',agent:'deepseek-harness',ownerId:'owner',deviceId:'local-mac',state:'enabled',health:'unchecked',
    name:'原来的连接',configVersion:4,createdAt:new Date().toISOString(),quotaGroup:DEEPSEEK_QUOTA_GROUP,projectIds:[],defaultModel:'selected-model',
    verificationFingerprint:'a'.repeat(64),deepseek:{provider:'deepseek-official',model:'selected-model',credentialId:'a98b052e-b1c6-44b9-9189-17b06d131b13',
      thinking:'disabled',reasoningEffort:'off',maxOutputTokens:2048,streamIdleTimeoutMs:20000}};
  engine.store.put('agent_connection',c);
  const info:AgentInfo={id:'deepseek-harness',name:'Synthetic DSH',version:'fixture',provider:'selected',model:c.defaultModel!,available:true,protocol:true,
    quotaGroup:DEEPSEEK_QUOTA_GROUP,detail:'Synthetic empty check',capabilities:{tools:true,cancel:false,reconcile:false}};
  const inspect=vi.fn(async()=>info),prepare=vi.fn(async()=>({model:c.defaultModel,controlledTools:true,loadedInstructions:[],verificationFingerprint:c.verificationFingerprint}));
  const models=vi.fn(async()=>({models:[{id:c.defaultModel!,name:c.defaultModel!}],modelSource:'Fixed selection, not a full catalog'}));
  vi.mocked(createDeepSeekDriver).mockReturnValue({id:c.agent,quotaGroup:c.quotaGroup,inspect,prepare,models,runtime:()=>{throw Error('No task');}});
  return{engine,connections,c,inspect,prepare};
}
it('empty checks preserve the original entry and selected model, without claiming account or task verification',async()=>{
  const f=await fixture();const checked=await f.connections.check(f.c.id,f.c.ownerId);
  expect(checked).toMatchObject({id:f.c.id,defaultModel:f.c.defaultModel,configVersion:4,projectIds:[],releaseState:'verification_only',realTaskVerified:false,
    capabilityReport:{authentication:'unknown',modelCatalog:'unknown',start:'unknown',controlledTools:'supported'}});
  expect(f.engine.store.all('run')).toHaveLength(0);
  expect(f.engine.agentInfo('deepseek-harness').quotaGroup).not.toBe('gpt-subscription');
  await expect(f.connections.update(f.c.id,f.c.ownerId,{projectIds:['shared-project']})).rejects.toThrow('完整验收');
});
it.each([false,true])('recheck preserves accepted managed state only when exact fingerprint is unchanged: changed=%s',async changed=>{
  const f=await fixture();const accepted={...f.c,releaseState:'ready' as const,realTaskVerified:true,
    runtimeRef:{releaseId:'fixture-only'},runtimeIdentity:{binaryHash:'fixture-only'},capabilityReport:{authentication:'supported',start:'supported'}} as AgentConnection;
  f.engine.store.put('agent_connection',accepted);
  if(changed)f.prepare.mockResolvedValue({model:f.c.defaultModel,controlledTools:true,loadedInstructions:[],verificationFingerprint:'b'.repeat(64)});
  const checked=await f.connections.check(f.c.id,f.c.ownerId);
  expect(checked.realTaskVerified).toBe(!changed);expect(checked.releaseState).toBe(changed?'verification_only':'ready');
  expect(checked.runtimeRef).toEqual(accepted.runtimeRef);expect(f.engine.store.all('run')).toHaveLength(0);
});
it.each(['success','failure'])('late %s cannot overwrite a changed connection',async outcome=>{
  const f=await fixture(),edited={...f.c,name:'新名称',state:'disabled' as const,configVersion:5};
  const info=await f.inspect();f.inspect.mockImplementation(async()=>{f.engine.store.put('agent_connection',edited);
    if(outcome==='failure')throw Error('Synthetic disconnected check');return info;});
  await expect(f.connections.check(f.c.id,f.c.ownerId)).rejects.toThrow('保留新设置');
  expect(f.connections.get(f.c.id,f.c.ownerId)).toEqual(edited);expect(f.connections.checking).toBe(false);
});
it('simulation and a different owner cannot start an inspection',async()=>{
  const f=await fixture();await expect(f.connections.check(f.c.id,'other')).rejects.toThrow('无权');
  f.engine.simulated=true;await expect(f.connections.check(f.c.id,f.c.ownerId)).rejects.toThrow('模拟');
  expect(f.inspect).not.toHaveBeenCalled();
});
