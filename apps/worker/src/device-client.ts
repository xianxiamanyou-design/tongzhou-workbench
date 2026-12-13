import {randomBytes,createHash} from 'node:crypto';
import {z} from 'zod';
import {runtimeReferenceSchema} from '../../../packages/contracts/src/plugins.js';
import {deviceClaimSchema} from '../../../packages/contracts/src/devices.js';
import {localWorkspaceBindingSchema,localWorkspaceAdoptionSchema,localWorkspaceRevisionSchema,localWorkspaceRevisionChoiceSchema,type LocalWorkspaceBinding} from '../../../packages/contracts/src/local-workspace.js';
import {deviceDocumentTaskSchema} from '../../../packages/contracts/src/device-task.js';
import {deviceConnectionRegistrationSchema,deviceConnectionRegistrationReplySchema,deviceInspectionSchema,deviceConnectionGrantSchema} from '../../../packages/contracts/src/device-connection.js';

const identitySchema=deviceClaimSchema.omit({pairingToken:true,deviceToken:true});
const claimReply=z.object({deviceId:z.guid(),confirmationCode:z.string().regex(/^[A-F0-9]{8}$/),state:z.literal('awaiting_approval')}).strict();
const statusReply=z.object({deviceId:z.guid(),ownerId:z.string().min(1),lastSequence:z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),expiresAt:z.string().datetime(),executionAuthorized:z.literal(false)}).strict();
const onboardingStatusReply=z.object({deviceId:z.guid(),state:z.enum(['awaiting_approval','active','revoked']),canConfirm:z.boolean(),expiresAt:z.string().datetime()}).strict()
 .refine(value=>!value.canConfirm||value.state==='awaiting_approval','设备接入状态不兼容');
export const deviceCredentialSchema=z.object({version:z.literal(1),origin:z.string(),deviceId:z.guid(),deviceToken:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
export type DeviceCredential=z.infer<typeof deviceCredentialSchema>;

export function deviceServiceOrigin(raw:string){
 const url=new URL(raw);
 if(url.username||url.password||url.search||url.hash||url.pathname!=='/')throw Error('设备服务地址只能包含协议、主机和端口');
 const loopback=['127.0.0.1','localhost','[::1]'].includes(url.hostname);
 if(url.protocol!=='https:'&&!(url.protocol==='http:'&&loopback))throw Error('远程设备连接必须使用HTTPS');
 return url.origin;
}

/** Outbound authenticated transport. Never chooses or launches an Agent itself. */
export class DeviceClient {
 private credential?:DeviceCredential;
 private busy=false;
 readonly origin:string;
 constructor(origin:string,credential?:DeviceCredential,private transport:typeof fetch=fetch){
  this.origin=deviceServiceOrigin(origin);
  if(credential){const parsed=deviceCredentialSchema.parse(credential);if(deviceServiceOrigin(parsed.origin)!==this.origin)throw Error('设备凭证不能用于另一服务');this.credential=parsed;}
 }
 private async request(path:string,body?:unknown,token?:string,maxBytes=16384){
  const abort=new AbortController(),timer=setTimeout(()=>abort.abort(),10_000);
  try{
   const response=await this.transport(this.origin+path,{method:body===undefined?'GET':'POST',redirect:'error',credentials:'omit',signal:abort.signal,
    // Native ACL inspection can block the Node event loop past a server's idle
    // timeout. Close each HTTP connection so a later request cannot reuse a
    // socket closed during that inspection; ambiguous POSTs are never retried.
    headers:{Connection:'close',...(body===undefined?{}:{'Content-Type':'application/json'}),...(token?{Authorization:`Bearer ${token}`}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
   if(!response.ok){await response.body?.cancel();throw Error(`设备请求未通过（HTTP ${response.status}）；请查看配对状态，不会自动重试`);}
   if(!response.headers.get('content-type')?.includes('application/json')){await response.body?.cancel();throw Error('设备响应格式不兼容');}
   const reader=response.body?.getReader();if(!reader)throw Error('设备响应为空');let size=0;const chunks:Uint8Array[]=[];
   for(;;){const item=await reader.read();if(item.done)break;size+=item.value.length;if(size>maxBytes){await reader.cancel();throw Error('设备响应过大');}chunks.push(item.value);}
   return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  }catch(error){
   // Network errors can contain addresses; never include request headers or tokens.
   if(error instanceof Error&&error.message.startsWith('设备'))throw error;
   throw Error('设备通信失败或响应不兼容；未自动重试，请检查服务与网络');
  }finally{clearTimeout(timer);}
 }
 async claim(pairingToken:string,identity:z.infer<typeof identitySchema>){
  if(this.busy||this.credential)throw Error('设备已有配对或请求进行中');this.busy=true;
  try{
   const body=deviceClaimSchema.parse({...identitySchema.parse(identity),pairingToken,deviceToken:randomBytes(32).toString('hex')});
   const result=claimReply.parse(await this.request('/executor/v1/claim',body));
   this.credential={version:1,origin:this.origin,deviceId:result.deviceId,deviceToken:body.deviceToken};
   return result;
  }finally{this.busy=false;}
 }
 /** Secret material for the local private store only; never UI, logs or backups. */
 credentialForLocalStorage(){if(!this.credential)throw Error('设备尚未配对');return {...this.credential};}
 async identity(){
  const c=this.credentialForLocalStorage();
  const status=statusReply.parse(await this.request(`/executor/v1/devices/${c.deviceId}`,undefined,c.deviceToken));
  if(status.deviceId!==c.deviceId)throw Error('设备响应不属于本设备');return status;
 }
 /** A recovery hint only; pending or revoked identities remain unauthenticated. */
 async onboardingStatus(){
  const c=this.credentialForLocalStorage();
  const status=onboardingStatusReply.parse(await this.request(`/executor/v1/devices/${c.deviceId}/onboarding-status`,undefined,c.deviceToken));
  if(status.deviceId!==c.deviceId)throw Error('设备接入状态不属于本设备');return status;
 }
 async registerConnection(raw:unknown){
  const c=this.credentialForLocalStorage(),body=deviceConnectionRegistrationSchema.parse(raw);
  const reply=deviceConnectionRegistrationReplySchema.parse(await this.request(`/executor/v1/devices/${c.deviceId}/connections`,body,c.deviceToken));
  if(reply.deviceId!==c.deviceId||reply.localConnectionId!==body.localConnectionId)throw Error('设备连接响应身份不一致');return reply;
 }
 /** Caller must obtain the person's explicit local confirmation to upload these selected texts. */
 async registerWorkspace(raw:{binding:LocalWorkspaceBinding;snapshot:{path:string;content:string;hash:string}[]}){
  const c=this.credentialForLocalStorage(),body=z.object({binding:localWorkspaceBindingSchema,snapshot:z.array(z.object({path:z.string().min(1).max(400),content:z.string().max(262144),hash:z.string().regex(/^[a-f0-9]{64}$/)}).strict()).min(1).max(30)}).strict().parse(raw);
  if(body.binding.deviceId!==c.deviceId)throw Error('工作副本上传不属于当前设备');
  const manifest=body.binding.files.map(file=>{const selected=body.snapshot.find(entry=>entry.path===file.path);if(!selected||createHash('sha256').update(selected.content).digest('hex')!==selected.hash)throw Error('工作副本上传正文与白名单校验不一致');return {...file,hash:selected.hash,bytes:Buffer.byteLength(selected.content)};});
  if(body.snapshot.length!==body.binding.files.length||manifest.reduce((sum,file)=>sum+file.bytes,0)>262144)throw Error('工作副本上传资源重复、缺失或超限');
  const reply=z.object({id:z.guid(),ownerId:z.string(),deviceId:z.guid(),files:localWorkspaceBindingSchema.shape.files,baseManifestHash:z.string().regex(/^[a-f0-9]{64}$/),createdAt:z.string()}).strict().parse(await this.request(`/executor/v1/devices/${c.deviceId}/workspaces`,body,c.deviceToken,65536));
  if(reply.baseManifestHash!==createHash('sha256').update(JSON.stringify(manifest)).digest('hex'))throw Error('工作副本上传基线回执与选定正文不一致');
  if(reply.id!==body.binding.bindingId||reply.ownerId!==body.binding.ownerId||reply.deviceId!==c.deviceId||JSON.stringify(reply.files)!==JSON.stringify(body.binding.files))throw Error('工作副本上传回执与本机登记不一致');return reply;
 }
 /** Current adopted-version evidence, authenticated to this device's owner and run. */
 async adoption(runId:string){
  z.guid().parse(runId);const c=this.credentialForLocalStorage();const reply=localWorkspaceAdoptionSchema.parse(await this.request(`/executor/v1/devices/${c.deviceId}/adoptions/${runId}`,undefined,c.deviceToken));
  if(reply.runId!==runId)throw Error('工作副本采纳证据不属于本次运行');return reply;
 }
 async workspaceRevisions(bindingId:string){
  z.guid().parse(bindingId);const c=this.credentialForLocalStorage();
  return z.array(localWorkspaceRevisionChoiceSchema).max(1000).parse(await this.request(`/executor/v1/devices/${c.deviceId}/workspaces/${bindingId}/revisions`,undefined,c.deviceToken,2*1024*1024));
 }
 async workspaceRevision(bindingId:string,taskId:string,versionId:string){
  for(const value of [bindingId,taskId,versionId])z.guid().parse(value);const c=this.credentialForLocalStorage();
  // A legal 200,000-byte document may expand to six JSON bytes per control
  // character. Keep this fixed endpoint bounded without shrinking the contract.
  const reply=localWorkspaceRevisionSchema.parse(await this.request(`/executor/v1/devices/${c.deviceId}/workspaces/${bindingId}/revisions/${taskId}/${versionId}`,undefined,c.deviceToken,1250000));
  const sum=(value:string)=>createHash('sha256').update(value).digest('hex');
  if(reply.deviceId!==c.deviceId||reply.bindingId!==bindingId||reply.taskId!==taskId||reply.versionId!==versionId||
     Buffer.byteLength(reply.content)>200000||sum(reply.content)!==reply.documentHash||sum(JSON.stringify([{path:'document.md',hash:reply.documentHash}]))!==reply.versionHash)
    throw Error('取回文稿不属于当前目录、任务或准确版本，未准备写回');
  return reply;
 }
 async beginInspection(connectionId:string,configVersion:number){
  const c=this.credentialForLocalStorage(),body=z.object({connectionId:z.guid(),configVersion:z.number().int().positive()}).strict().parse({connectionId,configVersion});
  return z.object({inspectionId:z.guid(),expiresAt:z.number().int().positive()}).strict().parse(await this.request(`/executor/v1/devices/${c.deviceId}/inspections`,body,c.deviceToken));
 }
 async reportInspection(raw:unknown){
  const c=this.credentialForLocalStorage(),body=deviceInspectionSchema.parse(raw);
  return z.object({received:z.literal(true)}).strict().parse(await this.request(`/executor/v1/devices/${c.deviceId}/inspection-reports`,body,c.deviceToken));
 }
 async connectionMetadata(connectionId:string){
  const c=this.credentialForLocalStorage();z.guid().parse(connectionId);
  const inspection=z.object({receivedAt:z.string(),source:z.literal('authenticated-device')}).passthrough().transform(({receivedAt,source,...raw})=>({...deviceInspectionSchema.parse(raw),receivedAt,source}));
  return z.object({connectionId:z.guid(),configVersion:z.number().int().positive(),agent:z.enum(['codex','hermes','qoder-cn','zcode']),state:z.enum(['enabled','disabled','archived']),runtimeRef:runtimeReferenceSchema.optional(),inspection:inspection.nullable()}).strict().parse(await this.request(`/executor/v1/devices/${c.deviceId}/connections/${connectionId}`,undefined,c.deviceToken,65536));
 }
 async grantConnection(raw:unknown){
  const c=this.credentialForLocalStorage(),body=deviceConnectionGrantSchema.parse(raw);
  return z.object({received:z.literal(true)}).strict().parse(await this.request(`/executor/v1/devices/${c.deviceId}/connection-grants`,body,c.deviceToken));
 }
 async acknowledgeStopped(runId:string){
  z.guid().parse(runId);
  const c=this.credentialForLocalStorage();
  return z.object({runId:z.guid(),state:z.literal('stopped')}).strict().parse(await this.request(`/executor/v1/devices/${c.deviceId}/runs/${runId}/acknowledge-stopped`,{confirmed:true},c.deviceToken));
 }
 async runStatus(runId:string){
  const c=this.credentialForLocalStorage();z.guid().parse(runId);
  const reply=z.object({runId:z.guid(),state:z.enum(['queued','running','waiting_approval','stopping','succeeded','failed','stopped','unknown'])}).strict().parse(await this.request(`/executor/v1/devices/${c.deviceId}/runs/${runId}`,undefined,c.deviceToken));
  if(reply.runId!==runId)throw Error('设备运行响应身份不一致');return reply;
 }
 async pollTask(){
  const c=this.credentialForLocalStorage();
  const result=z.object({packet:deviceDocumentTaskSchema,leaseExpiresAt:z.number().int().positive()}).strict().nullable().parse(
   await this.request(`/executor/v1/devices/${c.deviceId}/task`,undefined,c.deviceToken,2*1024*1024));
  if(result&&result.packet.deviceId!==c.deviceId)throw Error('设备任务不属于本设备');return result;
 }
 private leaseRequest(id:string,action:'start'|'renew'|'command',body:object){
  const c=this.credentialForLocalStorage();z.guid().parse(id);
  return this.request(`/executor/v1/leases/${id}/${action}`,{deviceId:c.deviceId,...body},c.deviceToken,300000);
 }
 async startTask(id:string,packetHash:string){
  z.string().regex(/^[a-f0-9]{64}$/).parse(packetHash);
  return z.object({leaseExpiresAt:z.number().int().positive()}).strict().parse(await this.leaseRequest(id,'start',{packetHash}));
 }
 async renewTask(id:string){return z.object({leaseExpiresAt:z.number().int().positive()}).strict().parse(await this.leaseRequest(id,'renew',{}));}
 taskCommand(id:string,command:unknown){return this.leaseRequest(id,'command',{command});}
 async heartbeat(){
  if(this.busy)throw Error('设备请求进行中');if(!this.credential)throw Error('设备尚未配对');this.busy=true;
  try{
   const c=this.credential,path=`/executor/v1/devices/${c.deviceId}`;
   // Reconcile persisted server sequence after restart or a lost response.
   const status=statusReply.parse(await this.request(path,undefined,c.deviceToken));
   if(status.deviceId!==c.deviceId||status.lastSequence===Number.MAX_SAFE_INTEGER)throw Error('设备身份或心跳序号不兼容');
   const result=z.object({id:z.guid(),state:z.literal('active'),online:z.literal(true),executionAuthorized:z.literal(false)}).passthrough().parse(await this.request(path+'/heartbeat',{sequence:status.lastSequence+1},c.deviceToken));
   if(result.id!==c.deviceId)throw Error('设备响应不属于本设备');
   return {deviceId:result.id,online:true as const,executionAuthorized:false as const};
  }finally{this.busy=false;}
 }
}
