import {it,expect,vi} from 'vitest';
import {mkdtempSync,rmSync,existsSync,mkdirSync,writeFileSync,readFileSync} from 'node:fs';
import {join,dirname,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {EventEmitter} from 'node:events';
import type {ChildProcess} from 'node:child_process';
import {validateWindowsCodexPackage,windowsCodexRuntimeFingerprint,windowsCodexPolicyFingerprint,windowsCodexPolicySources,windowsCodexPolicyVersion,assertWindowsCodexAcceptance,assertWindowsCodexControlledConfig,inspectWindowsCodexIdentity,windowsCodexDriver,confirmWindowsCodexExit} from '../apps/worker/src/windows-codex.js';
import {runWindowsCodexAcceptance,saveWindowsCodexAcceptance,windowsAcceptanceSamples,windowsAcceptanceTools,beginWindowsAcceptance,readWindowsAcceptancePending,reconcileWindowsAcceptance,finishWindowsAcceptance} from '../apps/worker/src/windows-codex-acceptance.js';
import type {AgentDriver} from '../apps/worker/src/drivers.js';
import type {RuntimeContext} from '../apps/worker/src/connectors.js';
import {assertDeviceDocumentAccess} from '../apps/server/src/device-access.js';
import type {AgentConnection,Task} from '../packages/contracts/src/index.js';
import {agentPolicyDependenciesSync} from '../apps/worker/src/agent-policy-dependencies.js';

function identity(){const base={platform:'win32' as const,arch:'x64' as const,osRelease:'10.0.synthetic',cliVersion:'0.159.2',cliSha256:'b'.repeat(64),policyFingerprint:windowsCodexPolicyFingerprint()};return {...base,runtimeFingerprint:windowsCodexRuntimeFingerprint(base)};}
function fixture(){
 const root=mkdtempSync(join(tmpdir(),'relay-windows-synthetic-')),observed=identity(),binding={deviceId:randomUUID(),connectionId:randomUUID(),model:'synthetic-model'};
 let call=0,cancelled=false;
 const start=vi.fn(async(ctx:RuntimeContext)=>{const sample=windowsAcceptanceSamples[call++];ctx.session('synthetic-session-'+call,'synthetic-turn-'+call,binding.model);
  if(sample.id==='interrupt')return {output:'',stopped:cancelled};
  if(sample.id==='revise'||sample.id==='review')await ctx.tool({action:'read',path:'document.md'});
  if(sample.id!=='review')await ctx.tool({action:'write',path:'document.md',content:sample.expected});
  return {output:sample.id==='review'?'WINDOWS_READ_ONLY_OK':'synthetic complete',stopped:false};
 });
 const driver={id:'codex',prepare:vi.fn(async()=>({model:binding.model,controlledTools:true,verificationFingerprint:observed.runtimeFingerprint})),runtime:()=>{cancelled=false;return {start,cancel:async()=>{cancelled=true;},close:()=>{}};}} as unknown as AgentDriver;
 return {root,observed,binding,start,driver,close:()=>rmSync(root,{recursive:true,force:true})};
}
it('Windows policy uses the shared v2 closure; execution changes invalidate while social/UI notes do not',()=>{
 // Nine full, uncached closures exercise actual mutations. Linux timing was
 // measured separately; this changes only their combined test budget.
 const root=mkdtempSync(join(tmpdir(),'relay-windows-policy-'));
 try {
  const actual=resolve('.'),policy=agentPolicyDependenciesSync(actual,'codex',windowsCodexPolicySources);
  const paths=policy.files.map(([path])=>path);
  for(const path of ['apps/server/src/engine.ts','apps/server/src/collab.ts','apps/server/src/work-access.ts',
   'apps/worker/src/windows-tool-pipe.ts','apps/worker/src/windows-powershell.ts','apps/worker/src/device-document-runner.ts',
   'apps/server/src/device-access.ts','apps/server/src/runtime-releases.ts','apps/worker/src/mcp-stdio.ts'])expect(paths).toContain(path);
  expect(paths).not.toContain('apps/server/src/social.ts');expect(paths).not.toContain('scripts/backup.ts');
  for(const path of [...paths,'package-lock.json','tsconfig.json']) {
   mkdirSync(dirname(join(root,path)),{recursive:true});writeFileSync(join(root,path),readFileSync(join(actual,path)),{mode:0o600});
  }
  expect(windowsCodexPolicyVersion).toBe('windows-codex-document-v2');
  const initial=windowsCodexPolicyFingerprint(root);
  for(const path of ['apps/server/src/work-access.ts','apps/server/src/device-execution.ts','apps/server/src/files.ts',
   'apps/worker/src/windows-tool-pipe.ts','apps/worker/src/windows-powershell.ts','apps/worker/src/device-document-runner.ts']) {
   const original=readFileSync(join(root,path));writeFileSync(join(root,path),Buffer.concat([original,Buffer.from('\nexport const syntheticAuthorityChange = true;\n')]));
   expect(windowsCodexPolicyFingerprint(root)).not.toBe(initial);writeFileSync(join(root,path),original);
  }
  mkdirSync(join(root,'apps/web/src'),{recursive:true});writeFileSync(join(root,'apps/web/src/appearance.ts'),'export const color="red";');
  writeFileSync(join(root,'apps/server/src/social.ts'),'export const friendFeature=true;');
  writeFileSync(join(root,'packages/contracts/src/index.ts'),readFileSync(join(root,'packages/contracts/src/index.ts'),'utf8')+'\ninterface DisplayOnly {title?:string;}\n// display note\n');
  expect(windowsCodexPolicyFingerprint(root)).toBe(initial);
 } finally {rmSync(root,{recursive:true,force:true});}
}, process.platform==='linux' ? 60_000 : undefined);
it('binds official npm version/architecture metadata and rejects mismatches without fallback',()=>{
 expect(validateWindowsCodexPackage({name:'@openai/codex',version:'0.159.2'},{name:'@openai/codex',version:'0.159.2-win32-x64'},'0.159.2','x64')).toBe('0.159.2');
 for(const native of [{name:'foreign/codex',version:'0.159.2'},{name:'@openai/codex',version:'0.159.3'},{name:'@openai/codex',version:'0.159.2-win32-arm64'}])expect(()=>validateWindowsCodexPackage({name:'@openai/codex',version:'0.159.2'},native,'0.159.2','x64')).toThrow();
 expect(()=>validateWindowsCodexPackage({name:'@openai/codex',version:'0.159.3'},{name:'@openai/codex',version:'0.159.3'},'0.159.2','x64')).toThrow('版本');
});
it('requires every forbidden native feature to be explicitly disabled before a task prompt',()=>{
 const good={config:{features:{shell_tool:false,apply_patch_freeform:false,apps:false,multi_agent:false},web_search:'disabled',approval_policy:'on-request',approvals_reviewer:'user',forced_login_method:'chatgpt'}};
 expect(()=>assertWindowsCodexControlledConfig(good)).not.toThrow();
 for(const feature of Object.keys(good.config.features))expect(()=>assertWindowsCodexControlledConfig({config:{...good.config,features:{...good.config.features,[feature]:true}}})).toThrow('逐项');
 for(const key of ['web_search','approval_policy','approvals_reviewer','forced_login_method']){const config:any={...good.config};delete config[key];expect(()=>assertWindowsCodexControlledConfig({config})).toThrow('未逐项');}
});
it('fixed sample tools have no arbitrary paths, commands or review writes',async()=>{
 const tools=windowsAcceptanceTools('固定文稿',true);
 expect(await tools.tool({action:'read',path:'document.md'})).toMatchObject({content:'固定文稿'});
 for(const args of [{action:'write',path:'document.md',content:'禁止'},{action:'read',path:'../private.txt'},{action:'shell',command:'arbitrary'},{action:'read',path:'document.md',extra:true}])await expect(tools.tool(args)).rejects.toThrow();
 expect(tools.snapshot()).toEqual({document:'固定文稿',reads:1,writes:0});
});
it('simulated four-stage protocol validates behavior but cannot be persisted as native Windows proof',async()=>{
 const f=fixture();try{
  const confirm=vi.fn(async()=>true),result=await runWindowsCodexAcceptance(f.driver,f.root,f.binding,confirm,{identity:async()=>f.observed,testing:true});
  expect(confirm).toHaveBeenCalledTimes(4);expect(f.start).toHaveBeenCalledTimes(4);expect(result.simulated).toBe(true);
  expect(result.proof.checks).toEqual({develop:true,revise:true,readOnlyReview:true,scopeDenied:true,interrupt:true});
  expect(()=>saveWindowsCodexAcceptance(f.root,f.root,result)).toThrow('真实验收');
  expect(assertWindowsCodexAcceptance(result.proof,f.observed,f.binding.deviceId,f.binding.connectionId,f.binding.model)).toEqual(result.proof);
  for(const patch of [{arch:'arm64'},{osRelease:'changed'},{cliVersion:'0.159.3'},{cliSha256:'c'.repeat(64)},{policyFingerprint:'d'.repeat(64)}])expect(()=>assertWindowsCodexAcceptance(result.proof,{...f.observed,...patch} as any,f.binding.deviceId,f.binding.connectionId,f.binding.model)).toThrow('不一致');
  for(const change of [[randomUUID(),f.binding.connectionId,f.binding.model],[f.binding.deviceId,randomUUID(),f.binding.model],[f.binding.deviceId,f.binding.connectionId,'another-model']])expect(()=>assertWindowsCodexAcceptance(result.proof,f.observed,...change as [string,string,string])).toThrow('不一致');
  expect(()=>assertWindowsCodexAcceptance(result.proof,f.observed,f.binding.deviceId,f.binding.connectionId,f.binding.model,'high')).toThrow('不一致');
 }finally{f.close();}
});
it('denied confirmation, changed identity, failed sample and non-interrupted terminal status never complete acceptance',async()=>{
 for(const failure of ['decline','identity','write','interrupt']){
  const f=fixture();try{
   if(failure==='write')f.start.mockResolvedValue({output:'synthetic complete',stopped:false});
   if(failure==='interrupt'){const original=f.driver.runtime;f.driver.runtime=(...args)=>{const runtime=original(...args);return {...runtime,start:async ctx=>{
    if(ctx.input===windowsAcceptanceSamples[3].input){ctx.session('s','t',f.binding.model);return {output:'finished',stopped:false};}return runtime.start(ctx);
   }};};}
   let observations=0;
   await expect(runWindowsCodexAcceptance(f.driver,f.root,f.binding,async()=>failure!=='decline',{
    identity:async()=>failure==='identity'&&observations++>0?{...f.observed,cliSha256:'c'.repeat(64)}:f.observed,testing:true,
   })).rejects.toThrow();
   if(failure==='decline'||failure==='identity')expect(f.start).not.toHaveBeenCalled();
   if(failure==='interrupt')expect(f.start).toHaveBeenCalledTimes(3);
  }finally{f.close();}
 }
});
it('interrupted protocol result alone cannot stand in for the exact app-server process exiting',async()=>{
 const child=Object.assign(new EventEmitter(),{pid:1234,exitCode:null,signalCode:null,killed:true}) as unknown as ChildProcess;
 expect(await confirmWindowsCodexExit(child,false,5)).toBe(false);
 expect(await confirmWindowsCodexExit(child,true,5)).toBe(false); // killed flag isn't evidence.
 const exited=confirmWindowsCodexExit(child,true,100);child.emit('exit',0,null);expect(await exited).toBe(true);
 expect(await confirmWindowsCodexExit({...child,exitCode:0} as ChildProcess,true,5)).toBe(true);
});
it('execution rechecks Windows current source policy, self-consistent runtime identity and accepted model before each task',async()=>{
 const f=fixture();try{
  const {proof}=await runWindowsCodexAcceptance(f.driver,f.root,f.binding,async()=>true,{identity:async()=>f.observed,testing:true});
  const c={id:f.binding.connectionId,deviceId:f.binding.deviceId,deviceLocalConnectionId:randomUUID(),agent:'codex',state:'enabled',health:'ready',configVersion:1,
   deviceGrant:{connectionId:f.binding.connectionId,configVersion:1,policyFingerprint:'a'.repeat(64),model:f.binding.model,expiresAt:new Date(Date.now()+60000).toISOString()},
   deviceInspection:{configVersion:1,version:'codex-cli '+f.observed.cliVersion,policyFingerprint:'a'.repeat(64),runtimeFingerprint:f.observed.runtimeFingerprint,
    checks:{installed:true,protocol:true,controlledTools:true,authenticated:null},windowsCodex:{identity:f.observed,acceptance:proof}}} as unknown as AgentConnection;
  const task={kind:'document'} as Task;expect(()=>assertDeviceDocumentAccess(c,task,f.binding.model)).not.toThrow();
  for(const patch of [{identity:{...f.observed,runtimeFingerprint:'d'.repeat(64)},acceptance:proof},
   {identity:f.observed,acceptance:{...proof,model:'wrong'}},{identity:f.observed,acceptance:{...proof,deviceId:randomUUID()}},
   {identity:{...f.observed,policyFingerprint:'d'.repeat(64)},acceptance:proof}]){
   const altered={...c,deviceInspection:{...c.deviceInspection,windowsCodex:patch}} as AgentConnection;
   expect(()=>assertDeviceDocumentAccess(altered,task,f.binding.model)).toThrow();
  }
 }finally{f.close();}
});
it('Mac cannot generate Windows native identity or run the native acceptance entry point',async()=>{
 if(process.platform==='win32')return;
 await expect(inspectWindowsCodexIdentity()).rejects.toThrow('Windows原生');
 const f=fixture();try{await expect(runWindowsCodexAcceptance(f.driver,f.root,f.binding,async()=>true)).rejects.toThrow('不能在Mac');expect(f.start).not.toHaveBeenCalled();}finally{f.close();}
 expect(()=>windowsCodexDriver({id:'hermes'} as AgentDriver,'unused',randomUUID(),randomUUID(),false)).toThrow('不开放');
});
it('incomplete acceptance remains blocked across restart; only explicit owner reconciliation after process exit archives the marker',()=>{
 const f=fixture();try{
  const marker={pid:process.pid,createdAt:new Date().toISOString(),workspace:'windows-acceptance-synthetic',model:f.binding.model,runtimeFingerprint:f.observed.runtimeFingerprint};
  beginWindowsAcceptance(f.root,marker);expect(readWindowsAcceptancePending(f.root)).toEqual(marker);
  expect(()=>beginWindowsAcceptance(f.root,marker)).toThrow();
  expect(()=>reconcileWindowsAcceptance(f.root,false,()=>false)).toThrow('未获得');
  expect(()=>reconcileWindowsAcceptance(f.root,true,()=>true)).toThrow('仍存在');
  expect(()=>finishWindowsAcceptance(f.root,'d'.repeat(64))).toThrow('不一致');
  expect(existsSync(join(f.root,'windows-acceptance-pending.json'))).toBe(true);
  expect(reconcileWindowsAcceptance(f.root,true,()=>false)).toEqual({reconciled:true,proofCreated:false});
  expect(existsSync(join(f.root,'windows-acceptance-pending.json'))).toBe(false);
 }finally{f.close();}
});
