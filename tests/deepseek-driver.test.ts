import {afterEach,expect,it,vi} from 'vitest';
import {chmod,mkdir,mkdtemp,realpath,rm,symlink} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createDeepSeekDriver,DEEPSEEK_QUOTA_GROUP,type DeepSeekDriverDependencies} from '../apps/worker/src/deepseek-driver.js';
import type {AgentConnection} from '../packages/contracts/src/index.js';
import {syntheticDeepSeekHost} from './fixtures/deepseek-controlled-host.js';

const base=fileURLToPath(new URL('../.local/agent-evolution-c62-20261023/compatibility/tests/',import.meta.url));
const roots:string[]=[];
afterEach(async()=>{for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
async function fixture(){
  await mkdir(base,{recursive:true,mode:0o700});const root=await realpath(await mkdtemp(join(base,'驱动 中文 ')));roots.push(root);
  const cwd=join(root,'工作 副本');await mkdir(cwd,{mode:0o700});
  const binding={fingerprint:'a'.repeat(64),provider:'deepseek-official',model:'synthetic-model'};
  const c:AgentConnection={id:'original-dsh',ownerId:'test-owner',agent:'deepseek-harness',deviceId:'local-mac',state:'enabled',health:'unchecked',
    createdAt:new Date().toISOString(),quotaGroup:DEEPSEEK_QUOTA_GROUP,defaultModel:binding.model,projectIds:[],
    deepseek:{provider:'deepseek-official',model:binding.model,credentialId:'a98b052e-b1c6-44b9-9189-17b06d131b13',
      maxOutputTokens:2048,thinking:'disabled',reasoningEffort:'off',streamIdleTimeoutMs:20000}};
  const host=syntheticDeepSeekHost(binding),readSecret=vi.fn(async()=>{throw Error('No private secret may be read by this fixture');});
  const prepareLauncher=vi.fn(async()=>({binding:{...binding},connect:host.connect}));
  const driver=createDeepSeekDriver(root,c,{prepareLauncher:prepareLauncher as any,readSecret});
  const ctx={cwd,model:binding.model,verificationFingerprint:binding.fingerprint,taskKind:'document' as const,role:'develop' as const,
    input:'synthetic',session:vi.fn(),event:vi.fn(),tool:vi.fn(async()=>({saved:true}))};
  return{root,cwd,c,binding,host,readSecret,prepareLauncher,driver,ctx};
}
it('construction is inert; independent inspection closes before a prompt and reports only the fixed model',async()=>{
  const f=await fixture();expect(f.prepareLauncher).not.toHaveBeenCalled();
  await expect(f.driver.prepare(f.cwd,f.c.defaultModel)).rejects.toThrow('先完成');
  expect(await f.driver.inspect(f.cwd)).toMatchObject({id:'deepseek-harness',protocol:true,capabilities:{tools:true,cancel:false}});
  expect(f.host.state).toMatchObject({sessions:1,prompts:0,closes:1});
  expect(await f.driver.models(f.cwd)).toMatchObject({models:[{id:f.binding.model}],modelSource:expect.stringContaining('未宣称')});
  expect((await f.driver.prepare(f.cwd,f.binding.model)).verificationFingerprint).toBe(f.binding.fingerprint);
  expect(f.readSecret).not.toHaveBeenCalled();
});
it('account runtime reads only the scoped grant and retains the original binding for a candidate alias',async()=>{
  const f=await fixture(),originalId='c60a2dc4-3562-4ad3-af17-f998eb9ab64c';
  const c={...f.c,id:'candidate-alias',deepseek:{...f.c.deepseek!,provider:'deepseek-account' as const},
    deepseekAccount:{accountId:'synthetic-account',connectionId:originalId}};
  const readAccountSecret=vi.fn(async()=> 'synthetic-account-grant');
  const prepareLauncher=vi.fn(async(options:Parameters<NonNullable<DeepSeekDriverDependencies['prepareLauncher']>>[0])=>{
    expect(await options.resolveCredential(c.deepseek.credentialId)).toMatchObject({provider:'deepseek-account',secret:'synthetic-account-grant'});
    return{binding:f.binding,connect:f.host.connect};
  });
  const driver=createDeepSeekDriver(f.root,c,{prepareLauncher:prepareLauncher as any,readAccountSecret,readSecret:f.readSecret});
  expect(readAccountSecret).not.toHaveBeenCalled();await driver.inspect(f.cwd);
  expect(readAccountSecret).toHaveBeenCalledWith(f.root,c.deepseek.credentialId,{ownerId:c.ownerId,...c.deepseekAccount});
  expect(f.readSecret).not.toHaveBeenCalled();expect(f.host.state.prompts).toBe(0);
});
it('a legacy account without an explicit binding cannot fall back to API or desktop credentials',async()=>{
  const f=await fixture(),c={...f.c,deepseek:{...f.c.deepseek!,provider:'deepseek-account' as const}};
  const readAccountSecret=vi.fn();
  const prepareLauncher=vi.fn(async(options:any)=>{await options.resolveCredential(c.deepseek.credentialId);throw Error('must reject before launch');});
  const driver=createDeepSeekDriver(f.root,c,{prepareLauncher,readAccountSecret,readSecret:f.readSecret});
  await expect(driver.inspect(f.cwd)).rejects.toThrow('尚未绑定');expect(readAccountSecret).not.toHaveBeenCalled();expect(f.readSecret).not.toHaveBeenCalled();
});
it('the scoped runtime accepts exact identity once and passes tools through the platform',async()=>{
  const f=await fixture(),runtime=f.driver.runtime(f.root,f.binding.fingerprint);
  expect(await runtime.start(f.ctx)).toMatchObject({stopped:false});
  expect(f.ctx.tool).toHaveBeenCalledOnce();expect(f.host.state).toMatchObject({prompts:1,sessions:1,closes:1});
  await expect(runtime.start(f.ctx)).rejects.toThrow('重复');expect(f.host.state.prompts).toBe(1);
});
it.each(['changed-model','effort','changed-fingerprint','shutdown','symlink','permissions'])('refuses %s without granting a new inspection',async mode=>{
  const f=await fixture();
  if(mode==='symlink'){await symlink(f.cwd,join(f.root,'dsh-native'));}
  else if(mode==='permissions'){await mkdir(join(f.root,'dsh-native'),{mode:0o700});await chmod(join(f.root,'dsh-native'),0o755);}
  else if(mode==='shutdown')f.host.state.mode='close-failure';
  else await f.driver.inspect(f.cwd);
  if(mode==='changed-fingerprint')f.binding.fingerprint='b'.repeat(64);
  if(['shutdown','symlink','permissions'].includes(mode))await expect(f.driver.inspect(f.cwd)).rejects.toThrow();
  else await expect(f.driver.prepare(f.cwd,mode==='changed-model'?'other':f.c.defaultModel,mode==='effort'?'high':undefined)).rejects.toThrow();
  expect(f.host.state.prompts).toBe(0);expect(f.readSecret).not.toHaveBeenCalled();
});
it('only one pending inspection; cancelled-before-start and changed identity cannot launch a prompt',async()=>{
  const f=await fixture();let resume!:()=>void;f.host.state.beforeSession=()=>new Promise<void>(resolve=>resume=resolve);
  const pending=f.driver.inspect(f.cwd);await vi.waitFor(()=>expect(resume).toBeTypeOf('function'));
  await expect(f.driver.inspect(f.cwd)).rejects.toThrow('正在进行');resume();await pending;
  const cancelled=f.driver.runtime(f.root,f.binding.fingerprint);await cancelled.cancel();
  expect(await cancelled.start(f.ctx)).toMatchObject({stopped:true});
  await expect(f.driver.runtime(f.root,'b'.repeat(64)).start(f.ctx)).rejects.toThrow('准确检查身份');
  expect(f.host.state).toMatchObject({prompts:0,sessions:1,closes:1});
});
it.each(['agent','remote','model','quota','missing-config'])('rejects %s connection at construction',async mode=>{
  const f=await fixture(),c=structuredClone(f.c);
  if(mode==='agent')c.agent='codex';if(mode==='remote')c.deviceLocalConnectionId='remote';if(mode==='model')c.defaultModel='other';
  if(mode==='quota')c.quotaGroup='other';if(mode==='missing-config')delete c.deepseek;
  expect(()=>createDeepSeekDriver(f.root,c)).toThrow();expect(f.prepareLauncher).not.toHaveBeenCalled();
});
