import type {DeviceClient} from './device-client.js';
import type {DeviceRunJournal} from './device-run-journal.js';

/** Human-only reconciliation boundary; it never starts or completes a task. */
export async function reconcileDeviceRun(input:{
 runId:string;
 client:Pick<DeviceClient,'runStatus'|'acknowledgeStopped'>;
 journal:Pick<DeviceRunJournal,'get'|'acknowledgeStopped'>;
 confirmStopped:()=>Promise<boolean>;
}){
 const original=input.journal.get(input.runId);
 if(!original||original.run_id!==input.runId||original.state!=='unknown')throw Error('仅能核实本机保存的准确未知运行');
 const unchanged=()=>{
  const current=input.journal.get(input.runId);
  if(!current||current.run_id!==original.run_id||current.packet_hash!==original.packet_hash||current.state!==original.state||current.result_hash!==original.result_hash)
   throw Error('本机运行证据已变化，请重新核实；不清除本地阻止');
 };
 const observe=async()=>{
  // The production client authenticates the exact device and validates this
  // response. Retain the identity check at this human reconciliation boundary.
  const status=await input.client.runStatus(input.runId);
  if(status.runId!==input.runId)throw Error('设备运行响应身份不一致');
  if(!['unknown','stopped','succeeded','failed'].includes(status.state))throw Error('运行尚未结束或未进入待核实状态；不清除本地阻止');
  return status;
 };
 const observed=await observe();unchanged();
 if(!await input.confirmStopped())return {reconciled:false as const};
 // A prompt can remain open for an arbitrary time. Re-read authority after the
 // owner checks the external process; never clear using a stale observation.
 const current=await observe();unchanged();
 if(current.state!==observed.state)throw Error('服务端运行状态已变化，请重新核实；不清除本地阻止');
 if(current.state==='unknown'){
  const stopped=await input.client.acknowledgeStopped(input.runId);
  if(stopped.runId!==input.runId||stopped.state!=='stopped')throw Error('设备停止回执与当前运行不一致');
 }
 unchanged();
 // A server success is not a local completion receipt. Preserve the original
 // ID/hash/failure and retire the unknown entry as cancelled, so neither this
 // invocation nor a Goal step requiring completed can be replayed.
 input.journal.acknowledgeStopped(input.runId);
 return {reconciled:true as const};
}
