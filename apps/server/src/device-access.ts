import type {AgentConnection,Task,ReasoningEffort} from '../../../packages/contracts/src/index.js';
import {windowsCodexAcceptanceSchema,windowsCodexIdentitySchema} from '../../../packages/contracts/src/device-connection.js';
import {windowsCodexPolicyFingerprint,windowsCodexRuntimeFingerprint} from '../../worker/src/windows-codex.js';

export function deviceQuotaGroup(deviceId:string,agent:string){return `device:${deviceId}:${agent==='codex'||agent==='hermes'?'gpt-subscription':agent}`;}
/** A device report and its local owner's grant are checked separately from the
 * service host's native product inspection. Never borrow local-host evidence. */
export function assertDeviceDocumentAccess(c:AgentConnection,task:Task,model?:string,effort?:ReasoningEffort){
 const grant=c.deviceGrant,report=c.deviceInspection;
 if(JSON.stringify(c.runtimeRef)!==JSON.stringify(grant?.runtimeRef))throw Error('设备本地许可的运行时版本已失效');
 if(!c.deviceId||c.deviceId==='local-mac'||!c.deviceLocalConnectionId||!grant||!report||c.state!=='enabled'||c.health!=='ready'||
  grant.connectionId!==c.id||grant.configVersion!==c.configVersion||report.configVersion!==c.configVersion||
  grant.policyFingerprint!==report.policyFingerprint||Date.parse(grant.expiresAt)<=Date.now()||!report.checks.installed||!report.checks.protocol||!report.checks.controlledTools||report.checks.authenticated===false)
  throw Error('所属设备的本地执行许可或检查已失效，请在设备端重新检查');
 if(report.windowsCodex){
  const identity=windowsCodexIdentitySchema.parse(report.windowsCodex.identity),proof=windowsCodexAcceptanceSchema.parse(report.windowsCodex.acceptance);
  if(c.agent!=='codex'||identity.policyFingerprint!==windowsCodexPolicyFingerprint()||identity.runtimeFingerprint!==windowsCodexRuntimeFingerprint(identity)||
   report.runtimeFingerprint!==identity.runtimeFingerprint||report.version!==`codex-cli ${identity.cliVersion}`||
   JSON.stringify(proof.identity)!==JSON.stringify(identity)||proof.deviceId!==c.deviceId||proof.connectionId!==c.id||
   proof.model!==grant.model||proof.effort!==grant.effort||Date.parse(proof.checkedAt)>Date.now()+60000)
   throw Error('Windows Codex验收、当前策略或模型已改变，请重新检查；没有启动任务');
 }
 if(task.kind!=='document'||task.sessionBindingId)throw Error('设备执行目前只支持独立文稿');
 if(model!==undefined&&(model!==grant.model||effort!==grant.effort))throw Error('模型或思考设置与设备本地许可不一致');
}
