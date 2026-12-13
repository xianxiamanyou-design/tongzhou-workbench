import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {deviceDocumentTaskSchema,deviceTaskHash,type DeviceDocumentTask} from '../../../packages/contracts/src/device-task.js';

type State='received'|'started'|'completed'|'cancelled'|'unknown';
interface Entry {run_id:string;packet_hash:string;state:State;result_hash:string|null}
export type DeviceRunPhase='identity'|'receive'|'binding'|'reserve'|'start-ack'|'runtime'|'session-ack'|'progress'|'tool'|'lease'|'lease-renewal'|'validate-output'|'finish-ack'|'journal-complete';
export interface DeviceRunFailure {run_id:string;phase:DeviceRunPhase;code:string;message:string;at:string}
const phases=new Set<DeviceRunPhase>(['identity','receive','binding','reserve','start-ack','runtime','session-ack','progress','tool','lease','lease-renewal','validate-output','finish-ack','journal-complete']);
const diagnosticMethods=new Set(['initialize','config/read','account/read','account/rateLimits/read','model/list','thread/start','thread/read','thread/resume','turn/start','turn/interrupt','session/new','session/load','session/prompt','session/cancel','_workbench/session_info']);
/** Only fixed diagnostic wording is persisted. Raw errors/cause/stack can hold
 * credentials, task text or paths; they stay in local memory, never this DB. */
function failureReason(error:unknown):{code:string;message:string}{
 const seen=new Set<unknown>();
 for(let current=error,depth=0;current instanceof Error&&depth<5&&!seen.has(current);depth++){
  seen.add(current);const message=typeof current.message==='string'?current.message:'';
  const method=/协议请求超时[：:]\s*([a-zA-Z_][a-zA-Z0-9_.]*(?:\/[a-zA-Z_][a-zA-Z0-9_.]*){0,3})(?:[\s；;]|$)/.exec(message)?.[1];
  if(method)return {code:'rpc-timeout',message:diagnosticMethods.has(method)?`协议请求超时：${method}`:'协议请求超时（方法未列入本机诊断白名单）'};
  if(/说明文件.*不一致/.test(message))return {code:'instructions-changed',message:'会话继承的说明文件与最近检查不一致，未继续发送正文'};
  if(/程序或执行策略.*变化|产品版本已变化|运行保护证据已变化/.test(message))return {code:'runtime-changed',message:'本机程序或执行策略已变化，旧许可不能继续使用'};
  if(/程序或执行策略身份无法核实/.test(message))return {code:'runtime-unavailable',message:'本机程序或执行策略身份无法核实'};
  if(/设备端请求停止/.test(message))return {code:'stop-requested',message:'本机执行端请求停止；实际外部状态仍须核实'};
  if(/执行授权已失效|设备运行授权已失效|授权已撤|权限已撤|执行许可.*失效/.test(message))return {code:'authorization-lost',message:'本次执行授权已失效或被撤回'};
  if(/设备通信失败|设备请求未通过/.test(message))return {code:'device-transport',message:'设备通信未取得可靠回执'};
  if(/执行器已退出|异常退出|连接.*断开|disconnected/i.test(message))return {code:'transport-disconnected',message:'本机执行器连接已断开，外部执行状态仍须核实'};
  if(/模型.*不一致|模型.*未通过|思考强度.*不一致/.test(message))return {code:'model-mismatch',message:'本机实际模型或思考设置未匹配已授权选择'};
  current=current.cause;
 }
 return {code:'local-operation-failed',message:'本机操作未完成；原始错误仅保留在本机错误cause中'};
}
/** Uses a dedicated local database, not the collaboration business database.
 * No task bodies, credentials or file contents are persisted here.
 * Only records lifecycle. It neither grants permission nor calls an Agent.
 */
export class DeviceRunJournal {
 constructor(private db:DatabaseSync){
  db.exec(`PRAGMA synchronous=FULL;
   CREATE TABLE IF NOT EXISTS device_runs(run_id TEXT PRIMARY KEY,request_id TEXT UNIQUE NOT NULL,packet_hash TEXT NOT NULL,state TEXT NOT NULL,result_hash TEXT);
   CREATE TABLE IF NOT EXISTS device_run_failures(run_id TEXT PRIMARY KEY,phase TEXT NOT NULL,code TEXT NOT NULL,message TEXT NOT NULL,at TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS device_goals(goal_id TEXT PRIMARY KEY,identity_hash TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS device_goal_steps(goal_id TEXT NOT NULL,step INTEGER NOT NULL CHECK(step IN (1,2)),run_id TEXT UNIQUE NOT NULL,PRIMARY KEY(goal_id,step));`);
 }
 private transaction<T>(fn:()=>T){this.db.exec('BEGIN IMMEDIATE');try{const value=fn();this.db.exec('COMMIT');return value;}catch(e){this.db.exec('ROLLBACK');throw e;}}
 /** A new device process cannot assume a previous external invocation ended. */
 recoverInterrupted(){this.db.prepare("UPDATE device_runs SET state='unknown' WHERE state='started'").run();}
 failure(runId:string){return this.db.prepare('SELECT run_id,phase,code,message,at FROM device_run_failures WHERE run_id=?').get(runId) as DeviceRunFailure|undefined;}
 get(runId:string){return this.db.prepare('SELECT run_id,packet_hash,state,result_hash FROM device_runs WHERE run_id=?').get(runId) as Entry|undefined;}
 hasUnresolved(){return !!this.db.prepare("SELECT 1 FROM device_runs WHERE state IN ('started','unknown') LIMIT 1").get();}
 unresolved(){return this.db.prepare("SELECT run_id,packet_hash,state,result_hash FROM device_runs WHERE state='unknown'").all() as unknown as Entry[];}
 /** Only after the owner checks the external process AND the server is stopped.
  * Keep the original ID/hash: reconciliation never makes this invocation restartable. */
 acknowledgeStopped(runId:string){
  if(this.db.prepare("UPDATE device_runs SET state='cancelled' WHERE run_id=? AND state='unknown'").run(runId).changes!==1)throw Error('仅能核实未知运行');
 }
 private goalIdentity(packet:Extract<DeviceDocumentTask,{protocolVersion:3}>){
  const {id,scopeHash,maxSteps,maxMinutes,startedAt,deadline}=packet.goal;
  return createHash('sha256').update(JSON.stringify({id,scopeHash,maxSteps,maxMinutes,startedAt,deadline,
   projectId:packet.projectId,taskId:packet.taskId,deviceId:packet.deviceId,ownerId:packet.ownerId,
   localWorkspace:packet.localWorkspace??null})).digest('hex');
 }
 private checkGoal(packet:Extract<DeviceDocumentTask,{protocolVersion:3}>,now:number,receiving=false){
  if(Date.parse(packet.goal.startedAt)>now||Date.parse(packet.goal.deadline)<=now)throw Error('设备Goal累计时限已失效');
  const identity=this.goalIdentity(packet),saved=this.db.prepare('SELECT identity_hash FROM device_goals WHERE goal_id=?').get(packet.goal.id);
  if(saved&&saved.identity_hash!==identity)throw Error('设备Goal固定范围已改变');
  const step=this.db.prepare('SELECT run_id FROM device_goal_steps WHERE goal_id=? AND step=?').get(packet.goal.id,packet.goal.step);
  if(step&&step.run_id!==packet.runId)throw Error('设备Goal同一步不能替换为另一运行');
  if(!receiving&&(!saved||!step))throw Error('尚未登记准确设备Goal步骤');
  if(packet.goal.step===2){
   const previous=this.db.prepare('SELECT r.state FROM device_goal_steps s JOIN device_runs r ON r.run_id=s.run_id WHERE s.goal_id=? AND s.step=1').get(packet.goal.id);
   if(previous?.state!=='completed')throw Error('设备Goal开发步骤尚未取得完整本机回执，不能开始审阅');
  }
  return identity;
 }
 receive(raw:unknown,deviceId:string,ownerId:string,now=Date.now()){
  const packet=deviceDocumentTaskSchema.parse(raw),hash=deviceTaskHash(packet);
  if(packet.deviceId!==deviceId||packet.ownerId!==ownerId||Date.parse(packet.expiresAt)<=now)throw Error('任务不属于当前设备/所有者，或已过期');
  return this.transaction(()=>{
   const previous=this.get(packet.runId);
   if(previous){if(previous.packet_hash!==hash)throw Error('相同运行的任务包已改变');return {state:previous.state,duplicate:true};}
   if(packet.protocolVersion===3){
    const identity=this.checkGoal(packet,now,true);
    this.db.prepare('INSERT OR IGNORE INTO device_goals(goal_id,identity_hash) VALUES(?,?)').run(packet.goal.id,identity);
    this.db.prepare('INSERT INTO device_goal_steps(goal_id,step,run_id) VALUES(?,?,?)').run(packet.goal.id,packet.goal.step,packet.runId);
   }
   this.db.prepare("INSERT INTO device_runs(run_id,request_id,packet_hash,state) VALUES(?,?,?,'received')").run(packet.runId,packet.requestId,hash);
   return {state:'received' as const,duplicate:false};
  });
 }
 /** Call immediately before external start, AFTER live authorization/config checks.
  * false means no external call is permitted by this local replay guard.
  */
 reserveStart(packet:DeviceDocumentTask,now=Date.now()){
  const hash=deviceTaskHash(packet);if(Date.parse(packet.expiresAt)<=now)throw Error('任务授权时限已过');
  return this.transaction(()=>{
   const row=this.get(packet.runId);if(!row||row.packet_hash!==hash)throw Error('未收到相同固定任务');
   if(packet.protocolVersion===3)this.checkGoal(packet,now);
   return this.db.prepare("UPDATE device_runs SET state='started' WHERE run_id=? AND state='received'").run(packet.runId).changes===1;
  });
 }
 complete(runId:string,resultHash:string){
  if(!/^[a-f0-9]{64}$/.test(resultHash))throw Error('成果校验值无效');
  return this.transaction(()=>{
   const row=this.get(runId);if(!row)throw Error('未知运行');
   if(row.state==='completed'){if(row.result_hash!==resultHash)throw Error('相同运行提交了不同成果');return false;}
   if(row.state!=='started')throw Error('运行不能直接发布完成');
   this.db.prepare("UPDATE device_runs SET state='completed',result_hash=? WHERE run_id=?").run(resultHash,runId);return true;
  });
 }
 interrupt(runId:string,diagnostic?:{phase:DeviceRunPhase;error:unknown}){
  return this.transaction(()=>{
   const row=this.get(runId);if(!row)throw Error('未知运行');
   // Before start is safely cancelled; afterwards external termination is unknown.
   const state=row.state==='received'?'cancelled':row.state==='started'?'unknown':row.state;
   this.db.prepare('UPDATE device_runs SET state=? WHERE run_id=?').run(state,runId);
   if(diagnostic){
    if(!phases.has(diagnostic.phase))throw Error('本机诊断阶段无效');
    const reason=failureReason(diagnostic.error);
    this.db.prepare('INSERT OR IGNORE INTO device_run_failures(run_id,phase,code,message,at) VALUES(?,?,?,?,?)').run(runId,diagnostic.phase,reason.code,reason.message,new Date().toISOString());
   }
   return state;
  });
 }
}
