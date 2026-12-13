import {it,expect,vi} from 'vitest';
import {mkdtempSync,rmSync,existsSync,writeFileSync,mkdirSync,readFileSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID,createHash} from 'node:crypto';
import {DeviceBindingResolver,type DeviceBinding} from '../apps/worker/src/device-binding.js';
import type {AgentDriver} from '../apps/worker/src/drivers.js';
import type {RuntimeContext} from '../apps/worker/src/connectors.js';
import {verifyInstructionSources} from '../apps/worker/src/connectors.js';
import {LocalWorkspaceStore} from '../apps/worker/src/local-workspace.js';
import {deviceDocumentTaskSchema} from '../packages/contracts/src/device-task.js';
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
function fixture(){
 const root=mkdtempSync(join(tmpdir(),'relay-local-binding-'));
 const packet={protocolVersion:1 as const,runId:randomUUID(),requestId:randomUUID(),authorizationId:randomUUID(),projectId:randomUUID(),taskId:randomUUID(),ownerId:'owner',deviceId:randomUUID(),connectionId:randomUUID(),configVersion:1,model:'fixture',role:'develop' as const,kind:'document' as const,input:'写文稿',inputHash:hash('写文稿'),files:[{path:'document.md',content:'',hash:hash(''),writable:true}],expiresAt:new Date(Date.now()+60000).toISOString(),maxDurationMs:60000};
 let binding:DeviceBinding={connectionId:packet.connectionId,deviceId:packet.deviceId,ownerId:packet.ownerId,agent:'codex',configVersion:1,model:packet.model,policyFingerprint:'a'.repeat(64),expiresAt:packet.expiresAt};
 const start=vi.fn(async(ctx:RuntimeContext)=>{await ctx.tool({action:'write',path:'document.md',content:'假驱动'});return {output:'完成',stopped:false};});
 const driver={id:'codex',prepare:vi.fn(async()=>({model:'fixture',controlledTools:true})),runtime:vi.fn(()=>({start,cancel:async()=>{},close:()=>{}}))} as unknown as AgentDriver;
 const resolver=new DeviceBindingResolver(root,()=>binding,()=>driver);
 return {root,packet,driver,start,resolver,setBinding:(patch:Partial<DeviceBinding>)=>{binding={...binding,...patch};},revoke:()=>{binding={...binding,configVersion:2};},close:()=>rmSync(root,{recursive:true,force:true})};
}
const context=(tool:RuntimeContext['tool']):RuntimeContext=>({cwd:'/not-trusted',model:'fixture',input:'写文稿',role:'develop',taskKind:'document',tool,event:()=>{},session:()=>{}});
const goalPolicy={protocolVersion:3 as const,maxSteps:2 as const,maxMinutes:2,maxStepDurationMs:60000};
function boundedPacket(f:ReturnType<typeof fixture>){
 const start=Date.now()-1000,approvalId=randomUUID();
 f.setBinding({approvalId,goalPolicy});
 return {...f.packet,protocolVersion:3 as const,localApprovalId:approvalId,policyFingerprint:'a'.repeat(64),
  goal:{id:randomUUID(),scopeHash:'b'.repeat(64),step:1 as const,maxSteps:2 as const,maxMinutes:2,startedAt:new Date(start).toISOString(),deadline:new Date(start+120000).toISOString(),continuationId:randomUUID(),continuationHash:'c'.repeat(64)}};
}
it('rejects changed input and extra browser capability before preparing a driver',async()=>{
 const f=fixture();try{
  for(const patch of [{input:'另一份正文'},{browserTool:async()=>({text:{}})}]){
   const local=await f.resolver.resolve(f.packet);
   await expect(local.runtime.start({...context(async()=>({})),...patch})).rejects.toThrow('固定设备任务');
   expect(existsSync(local.cwd)).toBe(false);
  }
  expect(f.driver.prepare).not.toHaveBeenCalled();
 }finally{f.close();}
});
it('requires the same local approval ID and rejects changed runtime evidence before task text',async()=>{
 const f=fixture();try{
  const approvalId=randomUUID(),fingerprint='c'.repeat(64);f.setBinding({approvalId,runtimeFingerprint:fingerprint});
  await expect(f.resolver.resolve(f.packet)).rejects.toThrow('许可');
  const local=await f.resolver.resolve({...f.packet,localApprovalId:approvalId});
  await expect(local.runtime.start(context(async()=>({})))).rejects.toThrow('保护证据');expect(f.start).not.toHaveBeenCalled();
  vi.mocked(f.driver.prepare).mockResolvedValue({model:'fixture',controlledTools:true,verificationFingerprint:fingerprint});
  const ready=await f.resolver.resolve({...f.packet,localApprovalId:approvalId});await ready.runtime.start(context(async()=>({})));
  expect(f.driver.runtime).toHaveBeenCalledWith(expect.any(String),fingerprint);
 }finally{f.close();}
});
it('revocation while a tool is pending prevents returning its result as a successful run',async()=>{
 const f=fixture();try{
  const local=await f.resolver.resolve(f.packet);
  await expect(local.runtime.start(context(async()=>{f.revoke();return {saved:true};}))).rejects.toThrow('许可');
  expect(existsSync(local.cwd)).toBe(false);
 }finally{f.close();}
});
it('only a matching local binding prepares and starts a registry driver in a private temporary directory',async()=>{
 const f=fixture();try{
  const local=await f.resolver.resolve(f.packet),tool=vi.fn(async()=>({saved:true}));
  expect(local.cwd).not.toBe('/not-trusted');expect(existsSync(local.cwd)).toBe(true);
  expect(await local.runtime.start(context(tool))).toEqual({output:'完成',stopped:false});
  expect(f.driver.prepare).toHaveBeenCalledWith(local.cwd,'fixture',undefined);expect(f.start).toHaveBeenCalledTimes(1);expect(tool).toHaveBeenCalledTimes(1);
  expect(existsSync(local.cwd)).toBe(false);
 }finally{f.close();}
});
it('foreign model/device/config cannot resolve and revoked permission during preparation cannot launch',async()=>{
 const f=fixture();try{
  for(const patch of [{model:'other'},{deviceId:randomUUID()},{configVersion:2},{ownerId:'other'}])await expect(f.resolver.resolve({...f.packet,...patch})).rejects.toThrow('许可');
  expect(f.driver.prepare).not.toHaveBeenCalled();
  const local=await f.resolver.resolve(f.packet);
  vi.mocked(f.driver.prepare).mockImplementation(async()=>{f.revoke();return {model:'fixture',controlledTools:true};});
  await expect(local.runtime.start(context(async()=>({})))).rejects.toThrow('许可');
  expect(f.driver.runtime).not.toHaveBeenCalled();expect(existsSync(local.cwd)).toBe(false);
 }finally{f.close();}
});
it('preparation mismatch and cancellation before start never call the runtime',async()=>{
 const f=fixture();try{
  let local=await f.resolver.resolve(f.packet);
  vi.mocked(f.driver.prepare).mockResolvedValue({model:'different',controlledTools:true});
  await expect(local.runtime.start(context(async()=>({})))).rejects.toThrow('未通过');expect(f.driver.runtime).not.toHaveBeenCalled();
  local=await f.resolver.resolve(f.packet);await local.runtime.cancel();
  expect(await local.runtime.start(context(async()=>({})))).toEqual({output:'',stopped:true});expect(f.driver.prepare).toHaveBeenCalledTimes(1);
 }finally{f.close();}
});
it('only locally approved instruction evidence reaches the native session, including after a caller supplies different evidence',async()=>{
 const f=fixture();try{
  const path=join(f.root,'AGENTS.md'),content='本机已批准的说明';writeFileSync(path,content,{mode:0o600});
  f.setBinding({inheritedInstructionSnapshots:[{path,hash:hash(content)}]});
  vi.mocked(f.driver.prepare).mockResolvedValue({model:'fixture',controlledTools:true,loadedInstructions:[path]});
  f.start.mockImplementation(async ctx=>{await verifyInstructionSources([path],ctx.inheritedInstructionSnapshots);return {output:'精确说明匹配',stopped:false};});
  const local=await f.resolver.resolve(f.packet),ctx=context(async()=>({}));ctx.inheritedInstructionSnapshots=[{path:'/caller/unapproved.md',hash:'b'.repeat(64)}];
  await expect(local.runtime.start(ctx)).resolves.toEqual({output:'精确说明匹配',stopped:false});expect(f.start).toHaveBeenCalledTimes(1);
 }finally{f.close();}
});
it('old local grants without evidence refuse newly inherited instructions before a native runtime is created',async()=>{
 const f=fixture();try{
  const path=join(f.root,'AGENTS.md');writeFileSync(path,'说明',{mode:0o600});
  vi.mocked(f.driver.prepare).mockResolvedValue({model:'fixture',controlledTools:true,loadedInstructions:[path]});
  const local=await f.resolver.resolve(f.packet);
  await expect(local.runtime.start(context(async()=>({})))).rejects.toThrow(/说明文件|重新检查/);
  expect(f.driver.runtime).not.toHaveBeenCalled();expect(f.start).not.toHaveBeenCalled();
 }finally{f.close();}
});
it('an instruction edit or newly inherited path cannot reuse unchanged native runtime evidence',async()=>{
 for(const change of ['content','additional-path'] as const){const f=fixture();try{
  const path=join(f.root,'AGENTS.md');writeFileSync(path,'原说明',{mode:0o600});f.setBinding({inheritedInstructionSnapshots:[{path,hash:hash('原说明')}]});
  const paths=[path];if(change==='content')writeFileSync(path,'改动');else{const extra=join(f.root,'新说明.md');writeFileSync(extra,'额外说明',{mode:0o600});paths.push(extra);}
  vi.mocked(f.driver.prepare).mockResolvedValue({model:'fixture',controlledTools:true,loadedInstructions:paths});
  const local=await f.resolver.resolve(f.packet);await expect(local.runtime.start(context(async()=>({})))).rejects.toThrow('说明文件');
  expect(f.driver.runtime).not.toHaveBeenCalled();expect(f.start).not.toHaveBeenCalled();
 }finally{f.close();}}
});
it('instruction edits while a tool result is pending prevent reporting that run as successful',async()=>{
 const f=fixture();try{
  const path=join(f.root,'AGENTS.md');writeFileSync(path,'原说明',{mode:0o600});f.setBinding({inheritedInstructionSnapshots:[{path,hash:hash('原说明')}]});
  vi.mocked(f.driver.prepare).mockResolvedValue({model:'fixture',controlledTools:true,loadedInstructions:[path]});
  const local=await f.resolver.resolve(f.packet);await expect(local.runtime.start(context(async()=>{writeFileSync(path,'已变化');return {saved:true};}))).rejects.toThrow('说明文件');
  expect(f.start).toHaveBeenCalledTimes(1);
 }finally{f.close();}
});
it('V3 cannot use an old single-task grant or exceed the locally approved Goal or step limits',async()=>{
 const f=fixture();try{
  const packet=boundedPacket(f);
  f.setBinding({goalPolicy:undefined});await expect(f.resolver.resolve(packet)).rejects.toThrow('未许可');
  f.setBinding({goalPolicy:{...goalPolicy,maxMinutes:1}});await expect(f.resolver.resolve(packet)).rejects.toThrow('未许可');
  f.setBinding({goalPolicy:{...goalPolicy,maxStepDurationMs:1000}});await expect(f.resolver.resolve(packet)).rejects.toThrow('未许可');
  f.setBinding({goalPolicy,approvalId:undefined});await expect(f.resolver.resolve(packet)).rejects.toThrow('未许可');
  expect(f.driver.prepare).not.toHaveBeenCalled();expect(f.start).not.toHaveBeenCalled();
 }finally{f.close();}
});
it('V3 rechecks local opt-in after preparation and after every authorized tool result',async()=>{
 for(const at of ['prepare','tool'] as const){
  const f=fixture();try{
   const packet=boundedPacket(f),local=await f.resolver.resolve(packet);
   if(at==='prepare')vi.mocked(f.driver.prepare).mockImplementation(async()=>{f.setBinding({goalPolicy:undefined});return {model:'fixture',controlledTools:true};});
   await expect(local.runtime.start(context(async()=>{f.setBinding({goalPolicy:undefined});return {saved:true};}))).rejects.toThrow('许可');
   expect(f.start).toHaveBeenCalledTimes(at==='prepare'?0:1);expect(existsSync(local.cwd)).toBe(false);
  }finally{f.close();}
 }
});
it('V3 enforces the local step deadline during preparation without launching the model',async()=>{
 const f=fixture(),clock=vi.spyOn(Date,'now');try{
  const now=Date.now();clock.mockReturnValue(now);const packet={...boundedPacket(f),maxDurationMs:1000};
  const local=await f.resolver.resolve(packet);
  vi.mocked(f.driver.prepare).mockImplementation(async()=>{clock.mockReturnValue(now+1001);return {model:'fixture',controlledTools:true};});
  await expect(local.runtime.start(context(async()=>({saved:true})))).rejects.toThrow('时限');
  expect(f.start).not.toHaveBeenCalled();expect(existsSync(local.cwd)).toBe(false);
 }finally{clock.mockRestore();f.close();}
});
it('V3 workspace review uses an explicit read-only snapshot while retaining the developer copy and rechecking the original',async()=>{
 for(const changeOriginal of [false,true]){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'relay-goal-copy-')));
  try{
   const original=join(root,'原件'),copies=join(root,'副本'),privateRoot=join(root,'登记'),runtimeRoot=join(root,'运行');
   for(const dir of [original,copies,privateRoot,runtimeRoot])mkdirSync(dir,{mode:0o700});
   writeFileSync(join(original,'稿件.md'),'原件保留');
   const deviceId=randomUUID(),ownerId='owner',store=new LocalWorkspaceStore(privateRoot,{ownerId,deviceId});
   const registered=store.register({originalDirectory:original,copyRoot:copies,files:[{path:'稿件.md',writable:true}]}),snapshot=store.registrationSnapshot(registered.bindingId);
   const now=Date.now(),approvalId=randomUUID(),connectionId=randomUUID();
   const binding:DeviceBinding={connectionId,deviceId,ownerId,agent:'codex',configVersion:1,model:'fixture',policyFingerprint:'a'.repeat(64),approvalId,goalPolicy,expiresAt:new Date(now+180000).toISOString()};
   const first=deviceDocumentTaskSchema.parse({protocolVersion:3,runId:randomUUID(),requestId:randomUUID(),authorizationId:randomUUID(),projectId:randomUUID(),taskId:randomUUID(),ownerId,deviceId,connectionId,configVersion:1,model:'fixture',role:'develop',kind:'document',input:'写文稿',inputHash:hash('写文稿'),files:[{path:'document.md',content:'固定起点',hash:hash('固定起点'),writable:true}],localApprovalId:approvalId,policyFingerprint:binding.policyFingerprint,localWorkspace:{bindingId:registered.bindingId,deviceId,documentPath:'稿件.md',baseManifestHash:snapshot.baseManifestHash},goal:{id:randomUUID(),scopeHash:'b'.repeat(64),step:1,maxSteps:2,maxMinutes:2,startedAt:new Date(now).toISOString(),deadline:new Date(now+120000).toISOString(),continuationId:randomUUID(),continuationHash:'c'.repeat(64)},expiresAt:new Date(now+120000).toISOString(),maxDurationMs:60000});
   if(first.protocolVersion!==3)throw Error('fixture');
   const start=vi.fn(async(ctx:RuntimeContext)=>{
    if(ctx.role==='develop')await ctx.tool({action:'write',path:'document.md',content:'准确开发稿'});
    else expect(await ctx.tool({action:'read',path:'document.md'})).toEqual({content:'准确开发稿'});
    return {output:'合成完成',stopped:false};
   });
   const driver={id:'codex',prepare:async()=>({model:'fixture',controlledTools:true}),runtime:()=>({start,cancel:async()=>{},close:()=>{}})} as unknown as AgentDriver;
   const resolver=new DeviceBindingResolver(runtimeRoot,()=>binding,()=>driver,store),develop=await resolver.resolve(first);
   await develop.runtime.start(context(async args=>{develop.applyAuthorizedTool?.(args,{saved:true});return {saved:true};}));
   const copy=store.listCopies()[0],copyPath=join(store.localDirectory(copy.copyId),'稿件.md');expect(readFileSync(copyPath,'utf8')).toBe('准确开发稿');
   const review=deviceDocumentTaskSchema.parse({...first,runId:randomUUID(),requestId:randomUUID(),authorizationId:randomUUID(),role:'review',parentVersionId:randomUUID(),files:[{path:'document.md',content:'准确开发稿',hash:hash('准确开发稿'),writable:false}],goal:{...first.goal,step:2,continuationId:randomUUID()}});
   const local=await resolver.resolve(review);expect(local.cwd).toContain('device-goal-review-');expect(local.localWorkspace).toBeUndefined();
   const work=local.runtime.start({...context(async()=>{
    if(changeOriginal)writeFileSync(join(original,'稿件.md'),'外部修改原稿');
    return {content:'准确开发稿'};
   }),role:'review'});
   if(changeOriginal)await expect(work).rejects.toThrow('原件基线');else await expect(work).resolves.toMatchObject({stopped:false});
   expect(store.listCopies()).toHaveLength(1);expect(store.publicCopy(copy.copyId).state).toBe('ready');expect(store.execution(copy.copyId)?.runId).toBe(first.runId);
   expect(readFileSync(copyPath,'utf8')).toBe('准确开发稿');expect(readFileSync(join(original,'稿件.md'),'utf8')).toBe(changeOriginal?'外部修改原稿':'原件保留');
   expect(existsSync(local.cwd)).toBe(false);expect(start).toHaveBeenCalledTimes(2);
  }finally{rmSync(root,{recursive:true,force:true});}
 }
});
