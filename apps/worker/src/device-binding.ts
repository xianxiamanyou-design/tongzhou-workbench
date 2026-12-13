import {mkdtemp,rm,realpath} from 'node:fs/promises';
import {join,isAbsolute} from 'node:path';
import {z} from 'zod';
import {runtimeReferenceSchema} from '../../../packages/contracts/src/plugins.js';
import type {AgentDriver} from './drivers.js';
import type {LocalWorkspaceStore} from './local-workspace.js';
import type {LocalWorkspaceCopy} from '../../../packages/contracts/src/local-workspace.js';
import type {LocalDocumentBinding} from './device-document-runner.js';
import {deviceDocumentTaskSchema,type DeviceDocumentTask} from '../../../packages/contracts/src/device-task.js';
import {deviceGoalPolicySchema} from '../../../packages/contracts/src/device-connection.js';
import {verifyInstructionSources,type Runtime} from './connectors.js';
import {assertDevicePrivateDirectory} from './device-private-storage.js';

/** Created by a LOCAL approval flow, never taken from a remote task or request. */
export const deviceBindingSchema=z.object({
 runtimeRef:runtimeReferenceSchema.optional(),
 approvalId:z.guid().optional(),
 inspectionVersion:z.string().min(1).max(160).optional(),runtimeFingerprint:z.string().regex(/^[a-f0-9]{64}$/).optional(),
 inheritedInstructionSnapshots:z.array(z.object({path:z.string().min(1).max(4096).refine(p=>isAbsolute(p)&&!/[\x00-\x1f\x7f]/.test(p)),
  hash:z.string().regex(/^[a-f0-9]{64}$/)}).strict()).max(20).refine(rows=>new Set(rows.map(r=>r.path)).size===rows.length).optional(),
 connectionId:z.guid(),deviceId:z.guid(),ownerId:z.string().min(1).max(100),
 agent:z.enum(['codex','hermes','qoder-cn','zcode']),configVersion:z.number().int().positive(),
 model:z.string().min(1).max(200),effort:z.enum(['none','minimal','low','medium','high','xhigh','max','ultra']).optional(),
 policyFingerprint:z.string().regex(/^[a-f0-9]{64}$/),expiresAt:z.string().datetime(),
 goalPolicy:deviceGoalPolicySchema.optional(),
}).strict();
export type DeviceBinding=z.infer<typeof deviceBindingSchema>;

/** No arbitrary commands/paths from the server; driver comes from a local registry.
 * readBinding must read the local owner's private approval, not server metadata.
 */
export class DeviceBindingResolver {
 constructor(private root:string,private readBinding:(connectionId:string)=>DeviceBinding,
  private driver:(agent:DeviceBinding['agent'])=>AgentDriver,private workspaces?:LocalWorkspaceStore){}
 async resolve(raw:DeviceDocumentTask):Promise<LocalDocumentBinding>{
  const packet=deviceDocumentTaskSchema.parse(raw),binding=deviceBindingSchema.parse(this.readBinding(packet.connectionId));
  const stepDeadline=Math.min(Date.parse(packet.expiresAt),Date.now()+packet.maxDurationMs);
  let workspaceCopy:LocalWorkspaceCopy|undefined,workspaceTool:((raw:unknown)=>unknown)|undefined;
  if(JSON.stringify(packet.runtimeRef)!==JSON.stringify(binding.runtimeRef))throw Error('本地运行时版本与固定设备任务不一致');
  const valid=()=>{
   const current=deviceBindingSchema.parse(this.readBinding(packet.connectionId));
   if(JSON.stringify(current)!==JSON.stringify(binding)||binding.connectionId!==packet.connectionId||binding.ownerId!==packet.ownerId||binding.deviceId!==packet.deviceId||binding.configVersion!==packet.configVersion||binding.model!==packet.model||binding.effort!==packet.effort||(binding.approvalId&&binding.approvalId!==packet.localApprovalId)||(packet.policyFingerprint&&binding.policyFingerprint!==packet.policyFingerprint)||Date.parse(binding.expiresAt)<=Date.now())throw Error('本地执行许可与任务不一致或已失效');
   if(packet.protocolVersion===3){
    const policy=current.goalPolicy,goal=packet.goal,now=Date.now();
    if(!current.approvalId||current.approvalId!==packet.localApprovalId||!policy||policy.protocolVersion!==3||goal.maxSteps!==policy.maxSteps||goal.maxMinutes>policy.maxMinutes||
     packet.maxDurationMs>policy.maxStepDurationMs||Date.parse(goal.startedAt)>now||Date.parse(goal.deadline)<=now||
     Date.parse(packet.expiresAt)>Date.parse(binding.expiresAt)||stepDeadline<=now)
     throw Error('本机未许可此设备Goal范围，或累计/单步执行时限已失效');
    if(packet.localWorkspace){
     if(!this.workspaces)throw Error('设备Goal工作副本没有本机私有登记');
     const target=packet.localWorkspace,registration=this.workspaces.publicBinding(target.bindingId,binding.ownerId);
     const writable=registration.files.filter(file=>file.writable);
     if(registration.deviceId!==binding.deviceId||writable.length!==1||writable[0].path!==target.documentPath||
      this.workspaces.registrationSnapshot(target.bindingId,binding.ownerId).baseManifestHash!==target.baseManifestHash)
      throw Error('设备Goal本机目录范围或原件基线已变化');
    }
   }
   if(workspaceCopy){const copy=this.workspaces!.publicCopy(workspaceCopy.copyId,binding.ownerId);if(copy.state!=='ready'||copy.baseManifestHash!==workspaceCopy.baseManifestHash||JSON.stringify(copy.files)!==JSON.stringify(workspaceCopy.files))throw Error('工作副本运行许可或状态已变化');this.workspaces!.localDirectory(copy.copyId,binding.ownerId);}
  };
  valid();const driver=this.driver(binding.agent);if(driver.id!==binding.agent)throw Error('本地适配器身份不一致');
  const root=await realpath(this.root);assertDevicePrivateDirectory(root);
  let cwd:string;
  if(packet.protocolVersion!==1&&packet.localWorkspace){
   if(!this.workspaces)throw Error('工作副本v2任务没有本机私有登记，不会退回临时目录');
   const target=packet.localWorkspace,registration=this.workspaces.publicBinding(target.bindingId,binding.ownerId);
   const writable=registration.files.filter(file=>file.writable);
   if(registration.deviceId!==binding.deviceId||target.deviceId!==binding.deviceId||writable.length!==1||writable[0].path!==target.documentPath||!/\.(md|txt)$/i.test(target.documentPath))throw Error('工作副本文稿白名单或设备范围不一致');
   if(this.workspaces.registrationSnapshot(target.bindingId,binding.ownerId).baseManifestHash!==target.baseManifestHash)throw Error('工作副本原件与云端已确认基线不一致，请本人重新核对');
   if(packet.protocolVersion===3&&packet.goal.step===2){
    // Explicit read-only review snapshot. Its fixed packet/server tools supply
    // the reviewed text; never create, release or mutate the developer's copy.
    cwd=await mkdtemp(join(root,'device-goal-review-'));
    try{valid();}catch(error){await rm(cwd,{recursive:true,force:true});throw error;}
   }else{
    workspaceCopy=this.workspaces.createCopy(target.bindingId,binding.ownerId);
    if(workspaceCopy.baseManifestHash!==target.baseManifestHash)throw Error('工作副本创建时原件基线已变化，保留副本等待本人恢复');
    this.workspaces.setRun(workspaceCopy.copyId,{runId:packet.runId,taskId:packet.taskId,documentPath:target.documentPath},binding.ownerId);
    workspaceTool=this.workspaces.tools(workspaceCopy.copyId,binding.ownerId,{baseManifestHash:target.baseManifestHash,files:workspaceCopy.files});
    workspaceTool({action:'write',path:target.documentPath,content:packet.files.find(file=>file.path==='document.md')!.content});
    cwd=this.workspaces.localDirectory(workspaceCopy.copyId,binding.ownerId);valid();
   }
  }else cwd=await mkdtemp(join(root,'device-run-'));
  let runtime:Runtime|undefined,cancelled=false,started=false,cleaned=false;
  const cleanup=async()=>{if(cleaned||workspaceCopy)return;cleaned=true;await rm(cwd,{recursive:true,force:true});};
  return {cwd,...(workspaceCopy?{localWorkspace:{bindingId:workspaceCopy.bindingId,copyId:workspaceCopy.copyId,baseManifestHash:workspaceCopy.baseManifestHash},applyAuthorizedTool:(args,reply)=>{
   valid();if(cancelled)throw Error('本地运行已停止');
   if(args.action==='list'||args.path!=='document.md'){workspaceTool!({action:'list'});return;}
   const path=packet.protocolVersion!==1?packet.localWorkspace!.documentPath:'';
   if(args.action==='write'){if(!reply||typeof reply!=='object'||(reply as {saved?:unknown}).saved!==true)throw Error('工作副本未收到云端文件写入成功回执');workspaceTool!({action:'write',path,content:args.content});}
   else {const local=workspaceTool!({action:'read',path}) as {result:{content:string|null}};if(!reply||typeof reply!=='object'||(reply as {content?:unknown}).content!==local.result.content)throw Error('工作副本与云端固定文稿内容不一致');}
   valid();if(cancelled)throw Error('本地运行已停止');
  }}:{}),runtime:{
   start:async ctx=>{
    if(started)throw Error('本地运行不能重复开始');started=true;
    try{
     valid();if(cancelled)return {output:'',stopped:true};
     if(ctx.model!==packet.model||ctx.effort!==packet.effort||ctx.input!==packet.input||ctx.role!==packet.role||ctx.taskKind!=='document'||ctx.resume||ctx.browserTool||ctx.sessionStorePath)throw Error('运行上下文超出固定设备任务');
     // Preparation runs AFTER the lease is started, so the consumer's renewal
     // and deadline remain active during a slow protocol check.
     if(binding.inspectionVersion){const info=await driver.inspect(cwd);if(!info.available||!info.protocol||info.version!==binding.inspectionVersion)throw Error('本地产品版本已变化，请重新检查和授权');}
     const prepared=await driver.prepare(cwd,binding.model,binding.effort);
     valid();if(cancelled)return {output:'',stopped:true};
     if(prepared.model!==binding.model||!prepared.controlledTools)throw Error('本地模型或受控工具准备未通过，未发送正文');
     if(prepared.verificationFingerprint!==binding.runtimeFingerprint)throw Error('本地运行保护证据已变化，请重新检查和授权');
     // The persisted LOCAL grant, not a remote packet or caller, owns this
     // baseline. Legacy empty grants cannot silently approve new instructions.
     const instructions=await verifyInstructionSources(prepared.loadedInstructions??[],binding.inheritedInstructionSnapshots??[]);
     const checkInstructions=()=>verifyInstructionSources(instructions.map(row=>row.path),instructions);
     runtime=driver.runtime(root,binding.runtimeFingerprint);
     const result=await runtime.start({...ctx,cwd,verificationFingerprint:binding.runtimeFingerprint,inheritedInstructionSnapshots:structuredClone(instructions),tool:async args=>{
      valid();await checkInstructions();if(cancelled)throw Error('本地运行已停止');
      const value=await ctx.tool(args);valid();await checkInstructions();if(cancelled)throw Error('本地运行已停止');return value;
     }});
     valid();await checkInstructions();return result;
    }finally{try{runtime?.close();}finally{await cleanup();}}
   },
   cancel:async()=>{cancelled=true;await runtime?.cancel();},
   close:()=>{cancelled=true;runtime?.close();if(!started)void cleanup().catch(()=>{});},
  }};
 }
}
