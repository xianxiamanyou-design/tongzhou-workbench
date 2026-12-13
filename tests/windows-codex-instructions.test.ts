// Synthetic protocol fixtures on the host OS; never Windows native proof.
import {expect,it,vi} from 'vitest';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {windowsCodexDriver,type WindowsCodexIdentity} from '../apps/worker/src/windows-codex.js';
import {verifyInstructionSources,type RuntimeContext} from '../apps/worker/src/connectors.js';
import type {AgentDriver} from '../apps/worker/src/drivers.js';

const hash=(text:string)=>createHash('sha256').update(text).digest('hex');
function fixture(requireAcceptance=false){
 const root=mkdtempSync(join(tmpdir(),'tongzhou-windows-instruction-synthetic-')),path=join(root,'说明 中文.md');writeFileSync(path,'已检查说明\n',{mode:0o600});
 let identity:WindowsCodexIdentity={platform:'win32',arch:'x64',osRelease:'synthetic-only',cliVersion:'0.159.2',cliSha256:hash('synthetic-binary'),policyFingerprint:hash('synthetic-policy'),runtimeFingerprint:hash('synthetic-native-identity')};
 const start=vi.fn(async(ctx:RuntimeContext)=>{await verifyInstructionSources([path],ctx.inheritedInstructionSnapshots);await ctx.tool({action:'read',path:'document.md'});return {output:'合成协议完成',stopped:false};});
 const cancel=vi.fn(async()=>{}),close=vi.fn(),controlled=vi.fn(async()=>{});
 const driver={id:'codex',quotaGroup:'synthetic',prepare:vi.fn(async(_cwd:string,model?:string)=>({model,controlledTools:true,loadedInstructions:[path]})),runtime:vi.fn(()=>({start,cancel,close}))} as unknown as AgentDriver;
 const wrapped=windowsCodexDriver(driver,root,randomUUID(),randomUUID(),requireAcceptance,{identityReader:async()=>({...identity}),controlledPolicyReader:controlled});
 const context=(fingerprint:string):RuntimeContext=>({cwd:root,model:'synthetic-model',role:'revise',taskKind:'document',input:'合成输入',verificationFingerprint:fingerprint,event:()=>{},session:()=>{},tool:async()=>({content:'合成文稿'})});
 return {root,path,driver,wrapped,start,cancel,close,controlled,context,identity:()=>identity,
  replace:()=>{identity={...identity,cliSha256:hash('different-synthetic-binary'),runtimeFingerprint:hash('different-synthetic-native-identity')};},dispose:()=>rmSync(root,{recursive:true,force:true})};
}
it('synthetic Windows preparation preserves the native identity and supplies its own checked instructions',async()=>{
 const f=fixture();try{
  const prepared=await f.wrapped.prepare(f.root,'synthetic-model');expect(prepared.verificationFingerprint).toBe(f.identity().runtimeFingerprint);
  const runtime=f.wrapped.runtime(f.root,prepared.verificationFingerprint),ctx=f.context(prepared.verificationFingerprint!);
  ctx.inheritedInstructionSnapshots=[{path:'/caller/unapproved',hash:'c'.repeat(64)}];
  await expect(runtime.start(ctx)).resolves.toEqual({output:'合成协议完成',stopped:false});
  expect(f.start.mock.calls[0][0].inheritedInstructionSnapshots).toEqual([{path:f.path,hash:hash('已检查说明\n')}]);
  await runtime.cancel();runtime.close();expect(f.cancel).toHaveBeenCalledTimes(1);expect(f.close).toHaveBeenCalledTimes(1);
 }finally{f.dispose();}
});
it('synthetic Windows instruction changes stop before start or before returning a tool result',async()=>{
 for(const phase of ['before-start','after-tool'] as const){const f=fixture();try{
  const prepared=await f.wrapped.prepare(f.root,'synthetic-model'),runtime=f.wrapped.runtime(f.root,prepared.verificationFingerprint),ctx=f.context(prepared.verificationFingerprint!);
  if(phase==='before-start')writeFileSync(f.path,'改动\n');else ctx.tool=async()=>{writeFileSync(f.path,'改动\n');return {content:'结果'};};
  await expect(runtime.start(ctx)).rejects.toThrow('说明文件');expect(f.start).toHaveBeenCalledTimes(phase==='before-start'?0:1);
 }finally{f.dispose();}}
});
it('synthetic Windows later preparation cannot replace an existing runtime baseline',async()=>{
 const f=fixture();try{
  const first=await f.wrapped.prepare(f.root,'synthetic-model'),runtime=f.wrapped.runtime(f.root,first.verificationFingerprint);
  writeFileSync(f.path,'新说明');const next=await f.wrapped.prepare(f.root,'synthetic-model');
  expect(next.verificationFingerprint).toBe(first.verificationFingerprint); // Native identity remains independently verifiable.
  await expect(runtime.start(f.context(first.verificationFingerprint!))).rejects.toThrow('说明文件');expect(f.start).not.toHaveBeenCalled();
 }finally{f.dispose();}
});
it('synthetic Windows failed preparation clears the permission to construct another runtime',async()=>{
 const f=fixture();try{
  const first=await f.wrapped.prepare(f.root,'synthetic-model');rmSync(f.path);
  await expect(f.wrapped.prepare(f.root,'synthetic-model')).rejects.toThrow();
  expect(()=>f.wrapped.runtime(f.root,first.verificationFingerprint)).toThrow('尚未完成');expect(f.driver.runtime).not.toHaveBeenCalled();
 }finally{f.dispose();}
});
it('synthetic Windows native acceptance is still mandatory and cannot be supplied by instruction evidence',async()=>{
 const f=fixture(true);try{
  await expect(f.wrapped.prepare(f.root,'synthetic-model')).rejects.toThrow('尚无准确版本');
  expect(f.controlled).not.toHaveBeenCalled();expect(f.driver.prepare).not.toHaveBeenCalled();expect(f.start).not.toHaveBeenCalled();
 }finally{f.dispose();}
});
it('synthetic Windows program replacement during the final controlled check stops before sending a task',async()=>{
 const f=fixture();try{
  const prepared=await f.wrapped.prepare(f.root,'synthetic-model'),runtime=f.wrapped.runtime(f.root,prepared.verificationFingerprint);
  f.controlled.mockImplementation(async()=>{f.replace();});
  await expect(runtime.start(f.context(prepared.verificationFingerprint!))).rejects.toThrow('发送正文前');expect(f.start).not.toHaveBeenCalled();
 }finally{f.dispose();}
});
it('synthetic Windows changed program, context or post-run identity cannot be reported as a successful run',async()=>{
 for(const phase of ['program-before','wrong-model','program-after'] as const){const f=fixture();try{
  const prepared=await f.wrapped.prepare(f.root,'synthetic-model'),runtime=f.wrapped.runtime(f.root,prepared.verificationFingerprint),ctx=f.context(prepared.verificationFingerprint!);
  if(phase==='program-before')f.replace();else if(phase==='wrong-model')ctx.model='different-model';else ctx.tool=async()=>{f.replace();return {content:'结果'};};
  await expect(runtime.start(ctx)).rejects.toThrow(/配置|已改变/);expect(f.start).toHaveBeenCalledTimes(phase==='program-after'?1:0);
 }finally{f.dispose();}}
});
