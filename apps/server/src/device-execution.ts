import {randomUUID} from 'node:crypto';
import {Store} from './store.js';
import {Devices} from './devices.js';
import {hash} from './files.js';
import type {Run,Task,AgentConnection,ExecutionRequest,FileEntry} from '../../../packages/contracts/src/index.js';
import {deviceDocumentTaskSchema,deviceTaskHash,type DeviceDocumentTask} from '../../../packages/contracts/src/device-task.js';
import {deviceGoalPacket} from './device-goal.js';

interface Lease {id:string;runId:string;deviceId:string;ownerId:string;packet:DeviceDocumentTask;packetHash:string;epoch:string;state:'offered'|'started'|'closed'|'unknown';expiresAt:number;deadline:number}
interface Access {
 /** Must use current project membership and publication policy, not cached approval. */
 authorize:(run:Run)=>void;
 /** Integrator must terminate/reconcile the existing Runtime; never restart it. */
 lost:(runId:string,started:boolean)=>void;
}
const requestedModel=(run:Run)=>run.requestedModel??run.model;
/** Coordinator for the existing Run identity. No separate execution queue or driver.
 * Production dispatch uses the authenticated device transport; no model call here.
 */
export class DeviceExecution {
 private epoch=randomUUID();
 constructor(private store:Store,private devices:Devices,private access:Access,private clock=Date.now){}
 private scope(runId:string,deviceId:string){
  const run=this.store.get<Run>('run',runId),task=this.store.get<Task>('task',run.taskId);
  if(task.kind!=='document'||!['develop','revise','review'].includes(run.role)||!['queued','running','waiting_approval'].includes(run.state)||run.publicationRevoked)throw Error('运行不允许远程文稿执行');
  const connection=this.store.get<AgentConnection>('agent_connection',run.connectionId??'');
  if(JSON.stringify(connection.runtimeRef)!==JSON.stringify(run.runtimeRef))throw Error('设备运行时版本已改变，旧运行授权失效');
  if(connection.deviceId!==deviceId||connection.ownerId!==(run.delegationGrantId?run.executionOwnerId:run.confirmedById)||connection.state!=='enabled'||connection.health!=='ready'||connection.configVersion!==run.connectionConfigVersion)throw Error('设备连接或确认配置已变化');
  const device=this.devices.list(connection.ownerId).find(d=>d.id===deviceId);
  if(!device?.online||device.state!=='active')throw Error('执行设备不在线或已撤销');
  const request=this.store.all<ExecutionRequest>('execution_request').find(r=>r.runId===run.id);
  if(JSON.stringify(request?.runtimeRef)!==JSON.stringify(run.runtimeRef))throw Error('原请求与设备运行的准确版本不一致');
  if(!request||request.state!=='started'||request.ownerId!==connection.ownerId||request.requestedById!==run.requestedById||request.taskId!==task.id||request.projectId!==task.projectId||request.connectionId!==connection.id||request.configVersion!==run.connectionConfigVersion||request.data.requestId!==run.requestId||request.inputHash!==hash(run.input)||request.modelAtRequest!==requestedModel(run)||request.effortAtRequest!==run.requestedEffort||request.role!==run.role)throw Error('原请求与运行授权不一致');
  if(request.goalId!==run.goalId||request.continuationId!==run.continuationId)throw Error('原请求与接力交班授权不一致');
  this.access.authorize(run);
  return {run,task,connection,request};
 }
 offer(runId:string,deviceId:string,files:FileEntry[]){
  const {run,task,connection,request}=this.scope(runId,deviceId);
  return this.store.transaction(()=>{
   const old=this.store.all<Lease>('device_execution').find(l=>l.runId===run.id);
   if(old){if(old.deviceId!==deviceId||old.epoch!==this.epoch||!['offered','started'].includes(old.state)||old.expiresAt<=this.clock())throw Error('旧交接已失效，不能重发为新调用');return old.id;}
   const goal=deviceGoalPacket(this.store,run);
   const issuedAt=this.clock();
   const duration=Math.min(600000,run.maxDurationMs??600000,
     goal?Date.parse(goal.deadline)-issuedAt:600000,
     goal?connection.deviceGrant!.goalPolicy!.maxStepDurationMs:600000);
   if(duration<1000)throw Error('设备接力的剩余执行时间不足，未启动任务');
   const id=randomUUID(),deadline=issuedAt+duration;
   const collaboration={...(task.localWorkspace?{localWorkspace:{bindingId:task.localWorkspace.bindingId,deviceId:task.localWorkspace.deviceId,documentPath:task.localWorkspace.documentPath,baseManifestHash:task.localWorkspace.baseManifestHash}}:{}),
     ...(run.delegationGrantId?{delegation:{grantId:run.delegationGrantId,actorId:run.confirmedById,ownerId:run.executionOwnerId,controlRevision:run.controlRevision}}:{})};
   const packet=deviceDocumentTaskSchema.parse({runtimeRef:run.runtimeRef,protocolVersion:goal?3:task.localWorkspace||run.delegationGrantId?2:1,...collaboration,...(goal?{goal}:{}),runId:run.id,requestId:run.requestId,authorizationId:id,projectId:task.projectId,taskId:task.id,ownerId:connection.ownerId,deviceId,connectionId:connection.id,configVersion:connection.configVersion,model:requestedModel(run),effort:run.requestedEffort,localApprovalId:connection.deviceGrant?.approvalId,policyFingerprint:connection.deviceGrant?.policyFingerprint,role:run.role,kind:'document',input:run.input,inputHash:hash(run.input),parentVersionId:run.inputVersionId,files:files.map(f=>({...f,writable:run.role!=='review'&&f.path==='document.md'})),expiresAt:new Date(Math.min(deadline,Date.parse(request.expiresAt),connection.deviceGrant?Date.parse(connection.deviceGrant.expiresAt):deadline)).toISOString(),maxDurationMs:duration});
   if(Date.parse(packet.expiresAt)<=this.clock())throw Error('执行授权已过期');
   this.store.put<Lease>('device_execution',{id,runId,deviceId,ownerId:connection.ownerId,packet,packetHash:deviceTaskHash(packet),epoch:this.epoch,state:'offered',expiresAt:Math.min(issuedAt+15000,deadline),deadline});return id;
  });
 }
 private revoke(lease:Lease){
  if(!['offered','started'].includes(lease.state))return;
  this.store.put<Lease>('device_execution',{...lease,state:lease.state==='started'?'unknown':'closed'});
  this.access.lost(lease.runId,lease.state==='started');
 }
 check(id:string,deviceId:string,token:string){
  this.devices.authenticate(deviceId,token);
  const lease=this.store.get<Lease>('device_execution',id);
  if(lease.deviceId!==deviceId)throw Error('交接不属于此设备');
  try{
   if(!['offered','started'].includes(lease.state)||lease.epoch!==this.epoch||lease.expiresAt<=this.clock()||lease.deadline<=this.clock()||Date.parse(lease.packet.expiresAt)<=this.clock())throw Error('执行授权已失效');
   const {run,task,connection}=this.scope(lease.runId,deviceId);
   const fixedWorkspace=task.localWorkspace?{bindingId:task.localWorkspace.bindingId,deviceId:task.localWorkspace.deviceId,documentPath:task.localWorkspace.documentPath,baseManifestHash:task.localWorkspace.baseManifestHash}:undefined;
   const fixedDelegation=run.delegationGrantId?{grantId:run.delegationGrantId,actorId:run.confirmedById,ownerId:run.executionOwnerId,controlRevision:run.controlRevision}:undefined;
   if(JSON.stringify(lease.packet.protocolVersion!==1?lease.packet.localWorkspace:undefined)!==JSON.stringify(fixedWorkspace)||JSON.stringify(lease.packet.protocolVersion===2?lease.packet.delegation:undefined)!==JSON.stringify(fixedDelegation))throw Error('固定目录或接管授权已改变');
   if(JSON.stringify(lease.packet.protocolVersion===3?lease.packet.goal:undefined)!==JSON.stringify(deviceGoalPacket(this.store,run))||
     (lease.packet.protocolVersion===3&&(lease.packet.localApprovalId!==connection.deviceGrant?.approvalId||
       lease.packet.maxDurationMs>connection.deviceGrant!.goalPolicy!.maxStepDurationMs)))
     throw Error('固定接力步骤或本机许可已改变');
   if(lease.packet.inputHash!==hash(run.input)||lease.packet.model!==requestedModel(run)||lease.packet.effort!==run.requestedEffort||lease.packet.parentVersionId!==run.inputVersionId)throw Error('固定运行配置已变化');
   if(deviceTaskHash(lease.packet)!==lease.packetHash)throw Error('固定交接包校验失败');
   return lease;
  }catch(error){this.revoke(lease);throw error;}
 }
 receive(id:string,deviceId:string,token:string){const l=this.check(id,deviceId,token);return {packet:l.packet,leaseExpiresAt:l.expiresAt};}
 start(id:string,deviceId:string,token:string,packetHash:string){
  const l=this.check(id,deviceId,token);if(packetHash!==l.packetHash)throw Error('本地任务包与授权不一致');
  if(l.state!=='offered')throw Error('任务已开始，不能重复启动');
  this.store.put<Lease>('device_execution',{...l,state:'started'});return {leaseExpiresAt:l.expiresAt};
 }
 renew(id:string,deviceId:string,token:string){const l=this.check(id,deviceId,token);const expiresAt=Math.min(this.clock()+15000,l.deadline,Date.parse(l.packet.expiresAt));this.store.put<Lease>('device_execution',{...l,expiresAt});return {leaseExpiresAt:expiresAt};}
 /** Call on a controller timer even when the device sends no further messages. */
 sweep(){for(const l of this.store.all<Lease>('device_execution'))if(['offered','started'].includes(l.state)){
  try{if(l.epoch!==this.epoch||l.expiresAt<=this.clock()||l.deadline<=this.clock())throw Error('租约失效');this.scope(l.runId,l.deviceId);}catch{this.revoke(l);}
 }}
 finish(id:string,deviceId:string,token:string){const l=this.check(id,deviceId,token);if(l.state!=='started')throw Error('未开始的任务不能提交成果');this.store.put<Lease>('device_execution',{...l,state:'closed'});}
 /** Coordinator-only lifecycle access, never exposed as an unauthenticated route. */
 local(id:string){return this.store.get<Lease>('device_execution',id);}
 stop(id:string){const l=this.local(id);this.revoke(l);return l.state==='started'||l.state==='unknown';}
 receipt(id:string,deviceId:string,token:string){
  this.devices.authenticate(deviceId,token);const l=this.local(id);
  if(l.deviceId!==deviceId||l.state!=='closed')throw Error('运行回执不可用');
  this.access.authorize(this.store.get<Run>('run',l.runId));
 }
}
