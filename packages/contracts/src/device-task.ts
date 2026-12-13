import {z} from 'zod';
import {createHash} from 'node:crypto';
import {runtimeReferenceSchema} from './plugins.js';
import {localWorkspacePathSchema} from './local-workspace.js';

const digest=(text:string)=>createHash('sha256').update(text).digest('hex');
const uuid=z.guid();
const sha=z.string().regex(/^[a-f0-9]{64}$/);
const file=z.object({path:z.string().regex(/^(document\.md|sources\/[a-zA-Z0-9_-]+\.(md|txt))$/),content:z.string().max(262144),hash:sha,writable:z.boolean()}).strict();
export const deviceTaskLocalWorkspaceSchema=z.object({bindingId:uuid,deviceId:uuid,documentPath:localWorkspacePathSchema.refine(path=>/\.(md|txt)$/i.test(path),'仅TXT和Markdown文稿'),baseManifestHash:sha}).strict();
export const deviceTaskDelegationSchema=z.object({grantId:uuid,actorId:z.string().min(1).max(100),ownerId:z.string().min(1).max(100),controlRevision:z.number().int().nonnegative()}).strict();
export const deviceTaskGoalSchema=z.object({
 id:uuid,scopeHash:sha,step:z.union([z.literal(1),z.literal(2)]),maxSteps:z.literal(2),
 maxMinutes:z.number().int().min(1).max(30),startedAt:z.string().datetime(),deadline:z.string().datetime(),
 continuationId:uuid,continuationHash:sha,
}).strict();
const base=z.object({
 runtimeRef:runtimeReferenceSchema.optional(),
 protocolVersion:z.literal(1),runId:uuid,requestId:uuid,authorizationId:uuid,
 projectId:uuid,taskId:uuid,ownerId:z.string().min(1).max(100),deviceId:uuid,connectionId:z.string().min(1).max(100),
 configVersion:z.number().int().positive(),model:z.string().min(1).max(200),effort:z.string().max(30).optional(),
 localApprovalId:uuid.optional(),policyFingerprint:sha.optional(),
 role:z.enum(['develop','revise','review']),kind:z.literal('document'),
 input:z.string().min(1).max(200000),inputHash:sha,parentVersionId:uuid.optional(),
 files:z.array(file).min(1).max(21),expiresAt:z.string().datetime(),
 maxDurationMs:z.number().int().min(1000).max(600000),
}).strict();
export const deviceDocumentTaskSchema=z.discriminatedUnion('protocolVersion',[
 base.extend({protocolVersion:z.literal(1)}).strict(),
 base.extend({protocolVersion:z.literal(2),localWorkspace:deviceTaskLocalWorkspaceSchema.optional(),delegation:deviceTaskDelegationSchema.optional()}).strict(),
 base.extend({protocolVersion:z.literal(3),goal:deviceTaskGoalSchema,localWorkspace:deviceTaskLocalWorkspaceSchema.optional()}).strict(),
]).superRefine((value,ctx)=>{
 if(value.protocolVersion===2){
  if(!value.localWorkspace&&!value.delegation)ctx.addIssue({code:'custom',message:'v2任务缺少明确协作范围'});
  if(value.localWorkspace?.deviceId!==undefined&&value.localWorkspace.deviceId!==value.deviceId)ctx.addIssue({code:'custom',message:'本机目录设备身份不一致'});
  if(value.delegation&&value.delegation.ownerId!==value.ownerId)ctx.addIssue({code:'custom',message:'委托与本机所有者不一致'});
 }
 if(value.protocolVersion===3){
  const goal=value.goal,start=Date.parse(goal.startedAt),deadline=Date.parse(goal.deadline);
  if(value.role!==(goal.step===1?'develop':'review')||(goal.step===2&&!value.parentVersionId))
   ctx.addIssue({code:'custom',message:'设备Goal仅支持开发后对准确父版本进行只读审阅'});
  if(deadline<=start||deadline>start+goal.maxMinutes*60000||Date.parse(value.expiresAt)>deadline||
   Date.parse(value.expiresAt)<=start||value.maxDurationMs>deadline-start)
   ctx.addIssue({code:'custom',message:'设备Goal累计或单步时限不一致'});
  if(!value.localApprovalId||!value.policyFingerprint)
   ctx.addIssue({code:'custom',message:'设备Goal须绑定明确本机许可'});
  if(value.localWorkspace&&value.localWorkspace.deviceId!==value.deviceId)
   ctx.addIssue({code:'custom',message:'本机目录设备身份不一致'});
 }
 const seen=new Set<string>();let total=Buffer.byteLength(value.input);
 if(digest(value.input)!==value.inputHash)ctx.addIssue({code:'custom',message:'任务正文校验失败'});
 for(const f of value.files){
  total+=Buffer.byteLength(f.content);
  if(seen.has(f.path)||digest(f.content)!==f.hash||Buffer.byteLength(f.content)>262144)ctx.addIssue({code:'custom',message:'文件清单校验失败'});
  seen.add(f.path);
  if(f.writable&&(f.path!=='document.md'||value.role==='review'))ctx.addIssue({code:'custom',message:'文件写入范围不符合文稿角色'});
 }
 if(!seen.has('document.md')||total>1024*1024)ctx.addIssue({code:'custom',message:'文稿资源缺失或超限'});
});
export type DeviceDocumentTask=z.infer<typeof deviceDocumentTaskSchema>;
/** Integrity only, never an authorization proof. Permission must be checked separately. */
export function deviceTaskHash(raw:unknown){return digest(JSON.stringify(deviceDocumentTaskSchema.parse(raw)));}
