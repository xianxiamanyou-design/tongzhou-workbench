import {randomUUID,createHash} from 'node:crypto';
import {z} from 'zod';
import {deviceConnectionRegistrationSchema,deviceInspectionSchema,deviceConnectionGrantSchema} from '../../../packages/contracts/src/device-connection.js';
import type {AgentConnection} from '../../../packages/contracts/src/index.js';
import {Store,now} from './store.js';
import {Devices} from './devices.js';
import {windowsCodexPolicyFingerprint,windowsCodexRuntimeFingerprint} from '../../worker/src/windows-codex.js';

/** Device-originated registration never creates an execution grant or copies a
 * server-host login. Checked capabilities require a separate inspection flow. */
export class DeviceConnections {
 private inspections=new Map<string,{deviceId:string;connectionId:string;configVersion:number;expiresAt:number;hash?:string}>();
 constructor(private store:Store,private devices:Devices,private acknowledge?:(runId:string)=>void){}
 register(deviceId:string,token:string,raw:unknown){
  const identity=this.devices.authenticate(deviceId,token),data=deviceConnectionRegistrationSchema.parse(raw);
  if(this.store.get<{platform:string}>('execution_device',deviceId).platform==='win32'&&data.agent!=='codex')
   throw Object.assign(Error('Windows 设备目前只开放 Codex 连接登记，其他产品尚未验收'),{statusCode:403});
  const intentBound=this.devices.assertRegistrationIntent(deviceId,data.agent,data.name);
  return this.store.transaction(()=>{
   const connections=this.store.all<AgentConnection>('agent_connection').filter(c=>c.deviceId===deviceId);
   const existing=connections.find(c=>c.deviceLocalConnectionId===data.localConnectionId);
   if(existing){
    if(existing.ownerId!==identity.ownerId||existing.agent!==data.agent)throw Error('设备连接身份不一致');
    // Retrying registration must not rename, re-enable or restore grants.
    return this.reply(existing);
   }
   if(intentBound&&connections.length)throw Object.assign(Error('此连接票据已登记，不能为新连接重复使用'),{statusCode:409});
   if(connections.length>=20)throw Error('每台设备最多登记20个连接');
   const id=randomUUID();
   const connection:AgentConnection={id,agent:data.agent,executionKind:'native-agent',ownerId:identity.ownerId,
    deviceId,deviceLocalConnectionId:data.localConnectionId,name:data.name,createdAt:now(),
    quotaGroup:`device:${deviceId}:${data.agent==='codex'||data.agent==='hermes'?'gpt-subscription':data.agent}`,
    state:'disabled',health:'unchecked',configVersion:1,projectIds:[],models:[],realTaskVerified:false,
    releaseState:'verification_only',modelSource:'等待所属设备检查，不沿用协作服务主机目录'};
   this.store.put('agent_connection',connection);return this.reply(connection);
  });
 }
 private owned(deviceId:string,token:string,connectionId:string){
  const identity=this.devices.authenticate(deviceId,token),c=this.store.get<AgentConnection>('agent_connection',connectionId);
  if(c.deviceId!==deviceId||c.ownerId!==identity.ownerId||!c.deviceLocalConnectionId||c.state!=='disabled')throw Error('请先停用所属设备连接，再提交检查');
  if(this.store.all<any>('run').some(r=>r.connectionId===c.id&&['queued','running','waiting_approval','stopping','unknown'].includes(r.state)))throw Error('连接有未结束运行');
  return c;
 }
 beginInspection(deviceId:string,token:string,raw:unknown){
  const input=z.object({connectionId:z.guid(),configVersion:z.number().int().positive()}).strict().parse(raw);
  const c=this.owned(deviceId,token,input.connectionId);
  if(c.configVersion!==input.configVersion)throw Error('连接配置已变化');
  for(const [id,p] of this.inspections)if(p.expiresAt<=Date.now()||p.connectionId===c.id)this.inspections.delete(id);
  if(this.inspections.size>=2000)throw Error('检查数量超限');
  const inspectionId=randomUUID(),expiresAt=Date.now()+300000;
  this.inspections.set(inspectionId,{deviceId,connectionId:c.id,configVersion:input.configVersion,expiresAt});
  return {inspectionId,expiresAt};
 }
 report(deviceId:string,token:string,raw:unknown){
  const data=deviceInspectionSchema.parse(raw),c=this.owned(deviceId,token,data.connectionId),pending=this.inspections.get(data.inspectionId);
  if(!pending||pending.deviceId!==deviceId||pending.connectionId!==c.id||pending.configVersion!==data.configVersion||pending.expiresAt<=Date.now()||c.configVersion!==data.configVersion)throw Error('检查授权或配置已失效');
  const hash=createHash('sha256').update(JSON.stringify(data)).digest('hex');
  if(pending.hash){if(pending.hash!==hash)throw Error('相同检查编号提交不同报告');return {received:true};}
  // Evidence is device-reported, not server-native verification or an execution grant.
  const report={...data,receivedAt:now(),source:'authenticated-device' as const};
  this.store.put('agent_connection',{...c,deviceInspection:report,models:data.models,checkedAt:report.receivedAt,
   modelSource:`所属设备报告 · ${data.adapterVersion}（不是服务端检查）`,health:'unchecked',realTaskVerified:false,releaseState:'verification_only'});
  pending.hash=hash;return {received:true};
 }
 grant(deviceId:string,token:string,raw:unknown){
  const data=deviceConnectionGrantSchema.parse(raw),identity=this.devices.authenticate(deviceId,token);
  const c=this.store.get<AgentConnection>('agent_connection',data.connectionId),report=c.deviceInspection;
  if(JSON.stringify(c.runtimeRef)!==JSON.stringify(data.runtimeRef))throw Error('本地许可与当前运行时版本不一致，请重新检查');
  if(c.deviceId!==deviceId||c.ownerId!==identity.ownerId||!c.deviceLocalConnectionId)throw Error('连接不属于设备');
  if(this.store.get<any>('execution_device',deviceId).platform==='win32'){
   const windows=report?.windowsCodex,proof=windows?.acceptance,device=this.store.get<any>('execution_device',deviceId);
   if(c.agent!=='codex'||!windows||!proof||proof.source!=='native-windows'||proof.deviceId!==deviceId||proof.connectionId!==c.id||
    proof.model!==data.model||proof.effort!==data.effort||windows.identity.arch!==device.arch||
    windows.identity.policyFingerprint!==windowsCodexPolicyFingerprint()||windows.identity.runtimeFingerprint!==windowsCodexRuntimeFingerprint(windows.identity)||
    JSON.stringify(proof.identity)!==JSON.stringify(windows.identity)||report?.runtimeFingerprint!==windows.identity.runtimeFingerprint||
    report.version!==`codex-cli ${windows.identity.cliVersion}`||Date.parse(proof.checkedAt)>Date.now()+60000)
    throw Error('Windows原生执行尚未取得准确设备、CLI、策略及固定文稿的真机验收，不能沿用Mac许可');
  }
  if(c.state==='enabled'&&JSON.stringify(c.deviceGrant)===JSON.stringify(data))return {received:true as const};
  this.owned(deviceId,token,data.connectionId);
  const model=report?.models.find(m=>m.id===data.model);
  if(data.goalPolicy&&report?.goalProtocolVersion!==3)
    throw Error('执行端尚未声明两步接力协议，不能保存持续许可');
  if(!report||report.configVersion!==c.configVersion||data.configVersion!==c.configVersion||data.policyFingerprint!==report.policyFingerprint||
   !report.checks.installed||!report.checks.protocol||!report.checks.controlledTools||report.checks.authenticated===false||
   !model||(data.effort&&!model.supportedReasoningEfforts?.includes(data.effort))||Date.parse(data.expiresAt)<=Date.now()||Date.parse(data.expiresAt)>Date.now()+86400000)
   throw Error('设备检查、模型或许可有效期不符合要求');
  if(['qoder-cn','zcode'].includes(c.agent)&&!report.runtimeFingerprint)throw Error('缺少所属设备运行保护证据');
  this.store.put('agent_connection',{...c,deviceGrant:data,state:'enabled',health:'ready',defaultModel:data.model,realTaskVerified:false,
   info:{id:c.agent,name:c.name??c.agent,version:report.version,provider:'所属设备原生账号',model:data.model,available:true,protocol:true,detail:'所属设备检查及文稿许可；真实执行另行记录',checkedAt:report.receivedAt,quotaGroup:c.quotaGroup,capabilities:{tools:report.checks.controlledTools,cancel:report.checks.stop,reconcile:report.checks.reconcile}},
   modelSource:`所属设备检查 · ${report.adapterVersion}；文稿试用许可（真实任务待核实）`});
  return {received:true as const};
 }
 metadata(deviceId:string,token:string,connectionId:string){
  const identity=this.devices.authenticate(deviceId,token),c=this.store.get<AgentConnection>('agent_connection',connectionId);
  if(c.ownerId!==identity.ownerId||c.deviceId!==deviceId||!c.deviceLocalConnectionId)throw Error('连接不属于设备');
  return {connectionId:c.id,configVersion:c.configVersion,agent:c.agent,state:c.state,runtimeRef:c.runtimeRef,inspection:c.deviceInspection??null};
 }
 runStatus(deviceId:string,token:string,runId:string){
  const identity=this.devices.authenticate(deviceId,token),run=this.store.get<any>('run',runId),c=this.store.get<AgentConnection>('agent_connection',run.connectionId);
  if(c.ownerId!==identity.ownerId||c.deviceId!==deviceId||(run.executionOwnerId??run.confirmedById)!==identity.ownerId||!c.deviceLocalConnectionId)throw Error('运行不属于设备');
  return {runId:run.id,state:run.state};
 }
 acknowledgeStopped(deviceId:string,token:string,runId:string,raw:unknown){
  z.object({confirmed:z.literal(true)}).strict().parse(raw);
  const status=this.runStatus(deviceId,token,runId);
  if(status.state==='stopped')return status;
  if(status.state!=='unknown'||!this.acknowledge)throw Error('只能核实已经进入未知状态的所属设备运行');
  // Owner attestation, not automatic proof. Does not restore project membership
  // or expose the task/results after membership removal.
  this.acknowledge(runId);return this.runStatus(deviceId,token,runId);
 }
 private reply(c:AgentConnection){return {connectionId:c.id,deviceId:c.deviceId!,localConnectionId:c.deviceLocalConnectionId!,configVersion:c.configVersion!,executionAuthorized:false as const};}
}
