import {it,expect,vi} from 'vitest';
import {randomUUID,createHash} from 'node:crypto';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {inspectDeviceConnection as inspectConnection} from '../apps/worker/src/device-inspection.js';
// Generic synthetic adapter metadata contract; native Windows admission has its
// own exact-identity/context tests and remains the production default.
const inspectDeviceConnection:typeof inspectConnection=(driver,cwd,identity,choose)=>
 inspectConnection(driver,cwd,identity,choose,undefined,'darwin');
import type {AgentDriver} from '../apps/worker/src/drivers.js';
const identity=()=>({inspectionId:randomUUID(),connectionId:randomUUID(),configVersion:1});
function fixture(){
 const info={id:'codex' as const,name:'Codex',version:'test-v1',model:'m',provider:'fixture',available:true,protocol:true,detail:'/private/secret',quotaGroup:'gpt',capabilities:{cancel:true,reconcile:false,tools:true},inheritedInstructions:['/private/instructions']};
 const driver:AgentDriver={id:'codex',quotaGroup:'gpt',inspect:vi.fn(async()=>info),models:vi.fn(async()=>({models:[{id:'m',name:'Model',supportedReasoningEfforts:['low' as const]}],modelSource:'fixture'})),prepare:vi.fn(async(_cwd,model)=>({model,controlledTools:true})),runtime:vi.fn(()=>{throw Error('Must not start runtime');})};
 return {info,driver};
}
it('collects only observed whitelist metadata and prepares the explicitly selected model without a task',async()=>{
 const {driver}=fixture(),result=await inspectDeviceConnection(driver,'/temporary',identity(),async()=> 'm');
 expect(result.checks).toMatchObject({authenticated:null,controlledTools:true});
 expect(result.goalProtocolVersion).toBe(3);
 expect(result.models[0].supportedReasoningEfforts).toEqual(['low']);expect(JSON.stringify(result)).not.toContain('/private');
 expect(driver.prepare).toHaveBeenCalledWith('/temporary','m');expect(driver.runtime).not.toHaveBeenCalled();
});
it('missing installation does not query models, prepare, or infer authentication',async()=>{
 const {driver,info}=fixture();info.available=false;info.protocol=false;
 const result=await inspectDeviceConnection(driver,'/temporary',identity(),async()=>{throw Error('No model choice');});
 expect(result.checks).toMatchObject({installed:false,authenticated:null,controlledTools:false});
 expect(result.models).toEqual([]);expect(driver.models).not.toHaveBeenCalled();expect(driver.prepare).not.toHaveBeenCalled();
});
it('unlisted model and mismatched preparation fail without fallback or task execution',async()=>{
 const {driver}=fixture();await expect(inspectDeviceConnection(driver,'/temporary',identity(),async()=> 'other')).rejects.toThrow('选择');
 expect(driver.prepare).not.toHaveBeenCalled();
 vi.mocked(driver.prepare).mockResolvedValue({model:'different',controlledTools:true});
 await expect(inspectDeviceConnection(driver,'/temporary',identity(),async()=> 'm')).rejects.toThrow('不一致');
 expect(driver.prepare).toHaveBeenCalledTimes(1);expect(driver.runtime).not.toHaveBeenCalled();
});
it('keeps instruction paths and text in a trusted local callback, never in the device report',async()=>{
 const root=mkdtempSync(join(tmpdir(),'relay-inspection-instructions-'));try{
  const path=join(root,'说明 中文.md'),content='仅使用获准工具。\n';writeFileSync(path,content,{mode:0o600});
  const {driver}=fixture(),capture=vi.fn();vi.mocked(driver.prepare).mockResolvedValue({model:'m',controlledTools:true,loadedInstructions:[path]});
  const report=await inspectConnection(driver,root,identity(),async()=> 'm',undefined,'darwin',capture);
  expect(capture).toHaveBeenCalledWith([{path,hash:createHash('sha256').update(content).digest('hex')}]);
  expect(JSON.stringify(report)).not.toContain(path);expect(JSON.stringify(report)).not.toContain(content);
  expect(driver.runtime).not.toHaveBeenCalled();
 }finally{rmSync(root,{recursive:true,force:true});}
});
it('instruction changes invalidate inspection policy even when the native program fingerprint stays identical',async()=>{
 const root=mkdtempSync(join(tmpdir(),'relay-inspection-instructions-'));try{
  const path=join(root,'AGENTS.md');writeFileSync(path,'原说明',{mode:0o600});const {driver}=fixture();
  vi.mocked(driver.prepare).mockResolvedValue({model:'m',controlledTools:true,verificationFingerprint:'a'.repeat(64),loadedInstructions:[path]});
  const first=await inspectDeviceConnection(driver,root,identity(),async()=> 'm');writeFileSync(path,'新的说明');
  const next=await inspectDeviceConnection(driver,root,identity(),async()=> 'm');
  expect(next.runtimeFingerprint).toBe(first.runtimeFingerprint);expect(next.policyFingerprint).not.toBe(first.policyFingerprint);
 }finally{rmSync(root,{recursive:true,force:true});}
});
it('an unreadable prepared instruction cannot produce a successful inspection or local evidence callback',async()=>{
 const root=mkdtempSync(join(tmpdir(),'relay-inspection-instructions-'));try{
  const {driver}=fixture(),capture=vi.fn();vi.mocked(driver.prepare).mockResolvedValue({model:'m',controlledTools:true,loadedInstructions:[join(root,'missing.md')]});
  await expect(inspectConnection(driver,root,identity(),async()=> 'm',undefined,'darwin',capture)).rejects.toThrow();
  expect(capture).not.toHaveBeenCalled();expect(driver.runtime).not.toHaveBeenCalled();
 }finally{rmSync(root,{recursive:true,force:true});}
});
