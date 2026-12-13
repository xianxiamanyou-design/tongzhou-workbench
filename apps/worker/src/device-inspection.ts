import {createHash} from 'node:crypto';
import type {AgentDriver} from './drivers.js';
import {deviceInspectionSchema} from '../../../packages/contracts/src/device-connection.js';
import {inspectWindowsCodexIdentity,loadWindowsCodexAcceptance} from './windows-codex.js';
import {snapshotInstructionSources} from './connectors.js';

/** Uses only existing no-prompt adapter methods, never runtime().start().
 * Hash identifies the observed inspection configuration, not an OS attestation.
 */
export async function inspectDeviceConnection(driver:AgentDriver,cwd:string,
 identity:{inspectionId:string;connectionId:string;configVersion:number},
 choose:(models:{id:string;name:string}[])=>Promise<string>,windowsContext?:{directory:string;deviceId:string},
 // Only trusted callers can set this dependency. Production callers omit it;
 // a synthetic adapter contract is not evidence of Windows native admission.
 hostPlatform:NodeJS.Platform=process.platform,
 // Trusted local caller only. Paths/text never enter the report or HTTP API.
 captureInstructions?:(snapshots:Awaited<ReturnType<typeof snapshotInstructionSources>>)=>void){
 const windowsIdentity=hostPlatform==='win32'?await inspectWindowsCodexIdentity():undefined;
 if(windowsIdentity&&(driver.id!=='codex'||!windowsContext))throw Error('Windows当前仅支持Codex文稿准备，不能继承其他系统的检查');
 const info=await driver.inspect(cwd);
 let models:Awaited<ReturnType<AgentDriver['models']>>['models']=[];
 let authenticated:boolean|null=null,controlledTools=false;
 let runtimeFingerprint:string|undefined;
 let chosenModel:string|undefined;
 let instructions:Awaited<ReturnType<typeof snapshotInstructionSources>>=[];
 if(info.available&&info.protocol){
  const catalog=await driver.models(cwd);models=catalog.models;
  if(models.length){
   const model=await choose(models.map(m=>({id:m.id,name:m.name})));
   chosenModel=model;
   if(!models.some(m=>m.id===model))throw Error('请从此设备查询到的模型中选择');
   const prepared=await driver.prepare(cwd,model);
   if(prepared.model!==model)throw Error('检查模型与选择不一致，未发送任务正文');
   // The generic adapter contract does not report authentication explicitly.
   // An empty session/model catalog is not proof that billable inference works.
   controlledTools=prepared.controlledTools;
   runtimeFingerprint=prepared.verificationFingerprint;
   instructions=await snapshotInstructionSources(prepared.loadedInstructions??[]);
  }
 }
 const adapterVersion='device-inspection-v1',goalProtocolVersion=3 as const;
 const checks={installed:info.available,authenticated,protocol:info.protocol,controlledTools,stop:info.capabilities.cancel,reconcile:info.capabilities.reconcile};
 const version=info.version||'unknown';
 let acceptance;
 if(windowsIdentity&&chosenModel){try{acceptance=loadWindowsCodexAcceptance(windowsContext!.directory,windowsIdentity,windowsContext!.deviceId,identity.connectionId,chosenModel);}catch{/* Inspection remains unverified; never grants execution. */}}
 const instructionFingerprint=instructions.length?createHash('sha256').update(JSON.stringify(instructions)).digest('hex'):undefined;
 const policyFingerprint=createHash('sha256').update(JSON.stringify({agent:driver.id,adapterVersion,version,goalProtocolVersion,checks,models,runtimeFingerprint,windowsIdentity,
  ...(instructionFingerprint?{instructionFingerprint}:{})})).digest('hex');
 // Only whitelisted metadata leaves the device. No raw detail/logs/source paths.
 const report=deviceInspectionSchema.parse({...identity,version,adapterVersion,goalProtocolVersion,policyFingerprint,runtimeFingerprint,checks,...(windowsIdentity?{windowsCodex:{identity:windowsIdentity,acceptance}}:{}),
  models:models.map(m=>({id:m.id,name:m.name,...(m.supportedReasoningEfforts?{supportedReasoningEfforts:m.supportedReasoningEfforts}:{})}))});
 captureInstructions?.(structuredClone(instructions));return report;
}
