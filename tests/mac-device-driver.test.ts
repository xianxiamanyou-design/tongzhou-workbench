import { expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { macDeviceDriver, macDevicePolicyFingerprint, macDevicePolicySources,
  macDeviceRuntimeFingerprint } from '../apps/worker/src/mac-device-driver.js';
import { agentPolicyDependencies } from '../apps/worker/src/agent-policy-dependencies.js';
import { inspectDeviceConnection } from '../apps/worker/src/device-inspection.js';
import { DeviceBindingResolver, type DeviceBinding } from '../apps/worker/src/device-binding.js';
import type { RuntimeIdentity } from '../packages/contracts/src/plugins.js';
import type { AgentDriver } from '../apps/worker/src/drivers.js';
import type { RuntimeContext } from '../apps/worker/src/connectors.js';
import {verifyInstructionSources} from '../apps/worker/src/connectors.js';

const hash = (value:string) => createHash('sha256').update(value).digest('hex');
function fixture(agent:'codex'|'hermes'='codex') {
  const root=mkdtempSync(join(tmpdir(),'tongzhou-mac-device-synthetic-')),deviceId=randomUUID(),connectionId=randomUUID();
  let observed:RuntimeIdentity={deviceId,platform:'darwin',arch:process.arch as 'arm64'|'x64',upstreamVersion:'same-version',
    binaryHash:hash('synthetic-binary'),policyHash:hash('synthetic-host-policy'),runtimeFingerprint:hash('synthetic-runtime')};
  let policy=hash('synthetic-device-policy');
  const info={id:agent,name:agent,version:'same-version',model:'fixture-model',provider:'synthetic',available:true,
    protocol:true,detail:'synthetic only',quotaGroup:'gpt-subscription',capabilities:{tools:true,cancel:true,reconcile:false}};
  const start=vi.fn(async(ctx:RuntimeContext)=>{await ctx.tool({action:'write',path:'document.md',content:'合成结果'});return {output:'合成完成',stopped:false};});
  const cancel=vi.fn(async()=>{}),close=vi.fn();
  const driver:AgentDriver={id:agent,quotaGroup:'gpt-subscription',inspect:vi.fn(async()=>info),
    models:vi.fn(async()=>({models:[{id:'fixture-model',name:'Synthetic'}],modelSource:'synthetic'})),
    prepare:vi.fn(async(_cwd,model)=>({model,controlledTools:true})),runtime:vi.fn(()=>({start,cancel,close}))};
  const identityReader=vi.fn(async()=>({identity:{...observed},source:{url:'https://example.invalid/synthetic',publisherId:'fixture'},detail:'synthetic identity only'}));
  const policyReader=vi.fn(async()=>policy);
  const wrapped=macDeviceDriver(driver,root,deviceId,connectionId,{identityReader,policyReader,hostPlatform:'darwin'});
  return {root,deviceId,connectionId,driver,wrapped,identityReader,policyReader,start,cancel,close,
    fingerprint:()=>macDeviceRuntimeFingerprint(observed,policy),
    replace:()=>{observed={...observed,binaryHash:hash('synthetic-replaced-same-version')};},
    changePolicy:()=>{policy=hash('synthetic-new-device-authority');},
    foreign:()=>{observed={...observed,platform:'win32'};},
    dispose:()=>rmSync(root,{recursive:true,force:true})};
}
function context(verificationFingerprint:string,tool:RuntimeContext['tool']):RuntimeContext {
  return {cwd:'/synthetic-only',input:'合成文稿',model:'fixture-model',role:'develop',taskKind:'document',
    verificationFingerprint,event:()=>{},session:()=>{},tool};
}
it('Mac device fingerprint binds exact device, binary and host/device policy; Mac evidence cannot match Windows',()=>{
  const id:RuntimeIdentity={deviceId:'fixture-device',platform:'darwin',arch:'arm64',upstreamVersion:'v1',binaryHash:hash('binary'),policyHash:hash('host-policy'),runtimeFingerprint:hash('runtime')};
  const initial=macDeviceRuntimeFingerprint(id,hash('device-policy'));
  expect(macDeviceRuntimeFingerprint({...id},hash('device-policy'))).toBe(initial);
  for(const patch of [{deviceId:'another-device'},{platform:'win32' as const},{binaryHash:hash('same-version-new-bytes')},{policyHash:hash('new-host-policy')}])
    expect(macDeviceRuntimeFingerprint({...id,...patch},hash('device-policy'))).not.toBe(initial);
  expect(macDeviceRuntimeFingerprint(id,hash('new-device-policy'))).not.toBe(initial);
});
it('Codex and Hermes no-turn inspection carry exact fingerprint without exposing program paths or granting execution',async()=>{
  for(const agent of ['codex','hermes'] as const){const f=fixture(agent);try{
    const result=await inspectDeviceConnection(f.wrapped,f.root,{inspectionId:randomUUID(),connectionId:f.connectionId,configVersion:1},async()=> 'fixture-model',undefined,'darwin');
    expect(result.runtimeFingerprint).toBe(f.fingerprint());expect(result.checks.authenticated).toBeNull();
    expect(JSON.stringify(result)).not.toContain(f.root);expect(f.driver.runtime).not.toHaveBeenCalled();expect(f.start).not.toHaveBeenCalled();
  }finally{f.dispose();}}
});
it('same-version program replacement or policy change during inspection and preparation fails before a model starts',async()=>{
  for(const phase of ['inspect','models','prepare'] as const){const f=fixture();try{
    const original=f.driver[phase];
    (f.driver as any)[phase]=vi.fn(async(...args:any[])=>{const value=await (original as any)(...args);f.replace();return value;});
    await expect((f.wrapped[phase] as any)(f.root,'fixture-model')).rejects.toThrow('已变化');
    expect(f.start).not.toHaveBeenCalled();
  }finally{f.dispose();}}
});
it('old missing fingerprints and a replacement after preparation cannot launch a real turn',async()=>{
  const f=fixture();try{
    expect(()=>f.wrapped.runtime(f.root)).toThrow('缺少准确程序');
    const prepared=await f.wrapped.prepare(f.root,'fixture-model'),runtime=f.wrapped.runtime(f.root,prepared.verificationFingerprint);
    f.replace();await expect(runtime.start(context(prepared.verificationFingerprint!,async()=>({saved:true})))).rejects.toThrow('已变化');
    expect(f.start).not.toHaveBeenCalled();await runtime.cancel();runtime.close();expect(f.cancel).toHaveBeenCalledTimes(1);expect(f.close).toHaveBeenCalledTimes(1);
  }finally{f.dispose();}
});
it('current identity is checked before each controlled tool and again before declaring completion',async()=>{
  for(const when of ['before-tool','after-tool'] as const){const f=fixture();try{
    const prepared=await f.wrapped.prepare(f.root,'fixture-model');
    const tool=vi.fn(async()=>{if(when==='after-tool')f.changePolicy();return {saved:true};});
    if(when==='before-tool')f.start.mockImplementation(async ctx=>{f.changePolicy();await ctx.tool({action:'write',path:'document.md',content:'合成结果'});return {output:'完成',stopped:false};});
    const runtime=f.wrapped.runtime(f.root,prepared.verificationFingerprint);
    await expect(runtime.start(context(prepared.verificationFingerprint!,tool))).rejects.toThrow('已变化');
    expect(tool).toHaveBeenCalledTimes(when==='before-tool'?0:1);
  }finally{f.dispose();}}
});
it('carries only locally prepared instruction snapshots into the native session and hides paths from device metadata',async()=>{
  const f=fixture();try{
    const path=join(f.root,'AGENTS.md');writeFileSync(path,'仅处理获准文稿。\n',{mode:0o600});
    vi.mocked(f.driver.prepare).mockImplementation(async(_cwd,model)=>({model,controlledTools:true,loadedInstructions:[path]}));
    f.start.mockImplementation(async ctx=>{
      await verifyInstructionSources([path],ctx.inheritedInstructionSnapshots);
      expect(ctx.inheritedInstructionSnapshots).toEqual([{path,hash:hash('仅处理获准文稿。\n')}]);
      return {output:'说明文件精确匹配',stopped:false};
    });
    const report=await inspectDeviceConnection(f.wrapped,f.root,{inspectionId:randomUUID(),connectionId:f.connectionId,configVersion:1},async()=> 'fixture-model',undefined,'darwin');
    expect(JSON.stringify(report)).not.toContain(path);expect(report.runtimeFingerprint).not.toBe(f.fingerprint());
    const prepared=await f.wrapped.prepare(f.root,'fixture-model'),runtime=f.wrapped.runtime(f.root,prepared.verificationFingerprint);
    const caller=context(prepared.verificationFingerprint!,async()=>({}));caller.inheritedInstructionSnapshots=[{path:'/untrusted/caller-path',hash:'a'.repeat(64)}];
    await expect(runtime.start(caller)).resolves.toEqual({output:'说明文件精确匹配',stopped:false});
    expect(f.start).toHaveBeenCalledTimes(1);
  }finally{f.dispose();}
});
it('instruction changes with unchanged program identity invalidate the old local grant before native start',async()=>{
  const f=fixture();try{
    const path=join(f.root,'AGENTS.md');writeFileSync(path,'原说明\n',{mode:0o600});
    vi.mocked(f.driver.prepare).mockImplementation(async(_cwd,model)=>({model,controlledTools:true,loadedInstructions:[path]}));
    const first=await f.wrapped.prepare(f.root,'fixture-model');
    writeFileSync(path,'修改后的说明\n');const next=await f.wrapped.prepare(f.root,'fixture-model');
    expect(next.verificationFingerprint).not.toBe(first.verificationFingerprint);
    const packet={protocolVersion:1 as const,runId:randomUUID(),requestId:randomUUID(),authorizationId:randomUUID(),projectId:randomUUID(),taskId:randomUUID(),ownerId:'fixture-owner',deviceId:f.deviceId,connectionId:f.connectionId,
      configVersion:1,model:'fixture-model',role:'develop' as const,kind:'document' as const,input:'合成文稿',inputHash:hash('合成文稿'),files:[{path:'document.md',content:'',hash:hash(''),writable:true}],expiresAt:new Date(Date.now()+60000).toISOString(),maxDurationMs:60000};
    const binding:DeviceBinding={connectionId:f.connectionId,deviceId:f.deviceId,ownerId:'fixture-owner',agent:'codex',configVersion:1,model:'fixture-model',policyFingerprint:hash('inspection'),runtimeFingerprint:first.verificationFingerprint,expiresAt:packet.expiresAt};
    const resolver=new DeviceBindingResolver(f.root,()=>binding,()=>f.wrapped),local=await resolver.resolve(packet);
    await expect(local.runtime.start(context(first.verificationFingerprint!,async()=>({})))).rejects.toThrow('保护证据');
    expect(f.start).not.toHaveBeenCalled();expect(existsSync(local.cwd)).toBe(false);
  }finally{f.dispose();}
});
it('an instruction edit after preparation stops before native start and before returning a controlled tool result',async()=>{
  for(const when of ['before-start','after-tool'] as const){const f=fixture();try{
    const path=join(f.root,'AGENTS.md');writeFileSync(path,'原说明\n',{mode:0o600});
    vi.mocked(f.driver.prepare).mockImplementation(async(_cwd,model)=>({model,controlledTools:true,loadedInstructions:[path]}));
    const prepared=await f.wrapped.prepare(f.root,'fixture-model'),runtime=f.wrapped.runtime(f.root,prepared.verificationFingerprint);
    if(when==='before-start')writeFileSync(path,'新说明\n');
    const tool=vi.fn(async()=>{writeFileSync(path,'新说明\n');return {saved:true};});
    await expect(runtime.start(context(prepared.verificationFingerprint!,tool))).rejects.toThrow('说明文件');
    expect(f.start).toHaveBeenCalledTimes(when==='before-start'?0:1);expect(tool).toHaveBeenCalledTimes(when==='before-start'?0:1);
  }finally{f.dispose();}}
});
it('a later preparation cannot replace an already-created runtime instruction baseline',async()=>{
  const f=fixture();try{
    const path=join(f.root,'AGENTS.md');writeFileSync(path,'原说明\n',{mode:0o600});
    vi.mocked(f.driver.prepare).mockImplementation(async(_cwd,model)=>({model,controlledTools:true,loadedInstructions:[path]}));
    const first=await f.wrapped.prepare(f.root,'fixture-model'),oldRuntime=f.wrapped.runtime(f.root,first.verificationFingerprint);
    writeFileSync(path,'新说明\n');await f.wrapped.prepare(f.root,'fixture-model');
    await expect(oldRuntime.start(context(first.verificationFingerprint!,async()=>({})))).rejects.toThrow('说明文件');
    expect(f.start).not.toHaveBeenCalled();
  }finally{f.dispose();}
});
it('a failed instruction preparation cannot leave the previous preparation available for a new runtime',async()=>{
  const f=fixture();try{
    const path=join(f.root,'AGENTS.md');writeFileSync(path,'原说明\n',{mode:0o600});
    vi.mocked(f.driver.prepare).mockImplementation(async(_cwd,model)=>({model,controlledTools:true,loadedInstructions:[path]}));
    const first=await f.wrapped.prepare(f.root,'fixture-model');rmSync(path);
    await expect(f.wrapped.prepare(f.root,'fixture-model')).rejects.toThrow();
    expect(()=>f.wrapped.runtime(f.root,first.verificationFingerprint)).toThrow('尚未完成当前无正文准备');
    expect(f.driver.runtime).not.toHaveBeenCalled();expect(f.start).not.toHaveBeenCalled();
  }finally{f.dispose();}
});
it('local binding refuses historical empty evidence and accepts only the newly checked exact fingerprint',async()=>{
  const f=fixture();try{
    const packet={protocolVersion:1 as const,runId:randomUUID(),requestId:randomUUID(),authorizationId:randomUUID(),projectId:randomUUID(),taskId:randomUUID(),ownerId:'fixture-owner',deviceId:f.deviceId,connectionId:f.connectionId,
      configVersion:1,model:'fixture-model',role:'develop' as const,kind:'document' as const,input:'合成文稿',inputHash:hash('合成文稿'),
      files:[{path:'document.md',content:'',hash:hash(''),writable:true}],expiresAt:new Date(Date.now()+60000).toISOString(),maxDurationMs:60000};
    let binding:DeviceBinding={connectionId:f.connectionId,deviceId:f.deviceId,ownerId:'fixture-owner',agent:'codex',configVersion:1,model:'fixture-model',policyFingerprint:hash('inspection'),expiresAt:packet.expiresAt};
    const resolver=new DeviceBindingResolver(f.root,()=>binding,()=>f.wrapped);
    const old=await resolver.resolve(packet);await expect(old.runtime.start(context('',async()=>({saved:true})))).rejects.toThrow('保护证据');
    expect(f.start).not.toHaveBeenCalled();expect(existsSync(old.cwd)).toBe(false);
    binding={...binding,runtimeFingerprint:f.fingerprint()};const local=await resolver.resolve(packet);
    expect(await local.runtime.start(context(binding.runtimeFingerprint!,async()=>({saved:true})))).toEqual({output:'合成完成',stopped:false});
    expect(f.start).toHaveBeenCalledTimes(1);expect(existsSync(local.cwd)).toBe(false);
  }finally{f.dispose();}
});
it('identity unavailable and foreign system evidence stop with a specific reason; other Agent drivers remain unchanged',async()=>{
  const f=fixture();try{
    f.identityReader.mockRejectedValueOnce(Error('/synthetic/private-program-path'));
    await expect(f.wrapped.prepare(f.root,'fixture-model')).rejects.toThrow('身份无法核实');expect(f.start).not.toHaveBeenCalled();
    f.foreign();await expect(f.wrapped.models(f.root)).rejects.toThrow('系统或架构');
    const other={...f.driver,id:'qoder-cn' as const};expect(macDeviceDriver(other,f.root,f.deviceId,f.connectionId)).toBe(other);
    expect(()=>macDeviceDriver(f.driver,f.root,f.deviceId,f.connectionId,{hostPlatform:'win32'})).toThrow('不能替代 Windows');
  }finally{f.dispose();}
});
it('Mac device policy includes actual local authority closure and excludes background/social display modules',async()=>{
  const graph=await agentPolicyDependencies(resolve('.'),'codex',macDevicePolicySources),paths=graph.files.map(([path])=>path);
  for(const path of ['scripts/device.ts','apps/worker/src/mac-device-driver.ts','apps/worker/src/device-binding.ts',
    'apps/worker/src/device-approval-store.ts','apps/worker/src/device-document-runner.ts','apps/worker/src/local-workspace.ts'])expect(paths).toContain(path);
  for(const path of ['apps/web/src/background.tsx','apps/web/src/appearance.ts','apps/server/src/social.ts'])expect(paths).not.toContain(path);
  const copied=mkdtempSync(join(tmpdir(),'tongzhou-mac-policy-copy-'));
  try {
    for(const path of [...paths,'package-lock.json','tsconfig.json']) {
      mkdirSync(dirname(join(copied,path)),{recursive:true,mode:0o700});
      writeFileSync(join(copied,path),readFileSync(join(resolve('.'),path)),{mode:0o600});
    }
    const initial=await macDevicePolicyFingerprint('codex',copied);
    expect(initial).toMatch(/^[a-f0-9]{64}$/);
    const authority=join(copied,'apps/worker/src/device-binding.ts'),original=readFileSync(authority,'utf8');
    expect(original).toContain('binding.ownerId!==packet.ownerId');
    writeFileSync(authority,original.replace('binding.ownerId!==packet.ownerId','false'));
    expect(await macDevicePolicyFingerprint('codex',copied)).not.toBe(initial);
    writeFileSync(authority,original);
    mkdirSync(join(copied,'apps/web/src'),{recursive:true,mode:0o700});
    writeFileSync(join(copied,'apps/web/src/appearance.ts'),'export const newBackgroundColor="blue";');
    writeFileSync(join(copied,'apps/server/src/social.ts'),'export const syntheticSocialDisplayChange=true;');
    expect(await macDevicePolicyFingerprint('codex',copied)).toBe(initial);
  } finally { rmSync(copied,{recursive:true,force:true}); }
},60000);
