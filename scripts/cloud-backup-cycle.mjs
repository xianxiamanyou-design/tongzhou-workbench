/** Explicit candidate Mac collection cycle. No timer installation, remote
 * maintenance commands, account credentials, automatic retry or lock guessing. */
import fs from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {pullEncryptedBackups} from './cloud-backup-pull.mjs';
import {inspectBackupCandidatePolicy,listRegisteredBackupMetadata,confirmRegisteredBackupCopy,rotateBackupCopies} from './cloud-backup-policy.mjs';
import {absolute,privateDirectory,readJson,publish,syncDirectory,same,digest,encode,need,verifyBackupReceipt,authenticateAndRestoreBackup,cleanupVerifiedBackupWorkspace,sendBackupReceipt} from './cloud-backup-confirmation.mjs';
import {inspectBackupVerificationConfiguration,inspectBackupConfirmationConfiguration} from './cloud-backup-confirmation.mjs';
import {inspectSshBackupTransport} from './cloud-backup-ssh-transport.mjs';
import {validateBackupCycleConfiguration as configuration} from './cloud-backup-cycle-configuration.mjs';
import {notifyBackupCycleResult} from './cloud-backup-notification.mjs';
export {validateBackupCycleConfiguration} from './cloud-backup-cycle-configuration.mjs';

const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const phases=['new','received','verified','local-confirmed','remote-confirmed','rotated','complete'];
const stages=['receive','verify','local-confirm','remote-confirm','rotate','cleanup'];
const hash=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const errorCode=e=>/^E_[A-Z0-9_]+$/.test(e?.code)?e.code:['ENOSPC','EDQUOT'].includes(e?.code)?'E_CYCLE_SPACE':'E_CYCLE_IO';
const reason=code=>({E_POLICY_RETENTION_BUDGET:'收件预算不足以同时保留七份备份和第八份待验证副本；未开始收件。',E_POLICY_PEAK_DISK:'磁盘空闲不足以容纳收件和独立恢复检查；原备份保留。',E_CONFIRM_SPACE:'恢复检查空间不足；密文与原备份保留。',E_CYCLE_BUSY:'发现尚未核实的作业锁；不会自动清除或重复启动。',E_CYCLE_UNKNOWN_ATTEMPT:'上一轮中断状态尚未核实；保留现场并停止。',E_CYCLE_PENDING_ATTEMPT:'上一轮尚未完成，请明确接续原作业，不要新建收件。',E_CONFIRM_WORK_CHANGED:'验证工作区内容或身份已变化；不会删除这些文件。',E_CONFIRM_WORK_CLEANUP_UNCERTAIN:'清理曾中断；保留剩余文件并等待核实。'}[code]??'本次未能完成核对，请查看错误代码；如已有未核实作业，请保留现场，不要重复启动。');
const absent=async path=>fs.lstat(path).then(()=>false,e=>{if(e.code==='ENOENT')return true;throw e;});
async function validate(c){
  await privateDirectory(c.stateRoot);need((await fs.readdir(c.stateRoot)).every(n=>['status.json','.cycle.lock','notification.json','.notification.lock'].includes(n)),'E_CYCLE_UNKNOWN_STATE_FILE');
  for(const path of [c.verification.workRoot,c.verification.receiptsRoot,c.confirmation.acksRoot])await privateDirectory(path);
  const work=await privateDirectory(c.verification.workRoot),recovery=await privateDirectory(c.pull.candidatePolicy.capacityRoots.recovery),working=await privateDirectory(c.pull.candidatePolicy.capacityRoots['working-backup']);
  need(work.dev===recovery.dev&&work.dev===working.dev,'E_CYCLE_WORK_CAPACITY_VOLUME');
}
async function savedState(c,configurationSha256){
  let saved;try{saved=await readJson(join(c.stateRoot,'status.json'));}catch(e){if(e.code==='ENOENT')return null;throw e;}
  const s=saved.value;need(s?.format==='tongzhou-backup-candidate-cycle-state-v1'&&s.configurationSha256===configurationSha256&&UUID.test(s.attemptId)&&phases.includes(s.phase)&&(s.pendingStage===null||stages.includes(s.pendingStage))&&[s.itemId,s.receiptId,s.receiveResumeItemId].every(x=>x===null||hash(x)),'E_CYCLE_STATE_CHANGED');return saved;
}
async function localPreflight(c,{signal,phase='new'}={}){
  need(!signal?.aborted,'E_CANCELLED');
  const receive=phase==='new',restore=['new','received'].includes(phase),confirm=['new','received','verified','local-confirmed'].includes(phase);
  if(receive)await inspectSshBackupTransport(c.pull.ssh,{signal});
  if(restore)await inspectBackupVerificationConfiguration(c.verification,{signal});
  if(confirm)await inspectBackupConfirmationConfiguration(c.confirmation,{signal});
  need(!signal?.aborted,'E_CANCELLED');
  return {scope:'local-configuration-and-files-only',phase,ssh:receive,receiver:receive,verification:restore,confirmation:confirm,networkConnected:false,restorationPerformed:false,remoteConnectivityVerified:false,scheduleVerified:false};
}
export async function checkCandidateBackupCycle(raw,{signal}={}){
  const c=configuration(raw),configurationSha256=digest(encode(c));await validate(c);const state=await savedState(c,configurationSha256),policy=await inspectBackupCandidatePolicy(c.pull.candidatePolicy),preflight=await localPreflight(c,{signal});
  return {format:'tongzhou-backup-candidate-cycle-check-v1',configurationSha256,ready:policy.ready&&!state?.value.pendingStage&&(state===null||state.value.phase==='complete')&&await absent(join(c.stateRoot,'.cycle.lock')),readinessScope:'local-only',preflight,policy,pendingAttemptId:state?.value.phase!=='complete'?state?.value.attemptId??null:null,scheduled:false,modelCalled:false};
}
export async function runCandidateBackupCycle(raw,{signal,resumeAttemptId}={}){
  const c=configuration(raw),configurationSha256=digest(encode(c));await validate(c);
  let stored=await savedState(c,configurationSha256),state=stored?.value;
  if(resumeAttemptId!==undefined)need(UUID.test(resumeAttemptId)&&state?.attemptId===resumeAttemptId,'E_CYCLE_RESUME_TARGET');
  else need(!state||state.phase==='complete','E_CYCLE_PENDING_ATTEMPT');
  need(!state?.pendingStage,'E_CYCLE_UNKNOWN_ATTEMPT');
  const lockPath=join(c.stateRoot,'.cycle.lock');
  need(await absent(lockPath),'E_CYCLE_BUSY');
  if(resumeAttemptId&&state.phase==='complete')return {format:'tongzhou-backup-candidate-cycle-result-v1',status:'passed',attemptId:state.attemptId,itemId:state.itemId,reused:true,sshReadOnly:true};
  const attemptId=resumeAttemptId??randomUUID();
  await localPreflight(c,{signal,phase:state?.phase??'new'});
  need(await absent(lockPath),'E_CYCLE_BUSY');await publish(lockPath,{format:'tongzhou-backup-candidate-cycle-lock-v1',attemptId,configurationSha256});const lock=await readJson(lockPath);
  let release=false,persistenceFailed=false;
  const write=async next=>{
    const latest=await savedState(c,configurationSha256);need(stored?latest&&same(latest.before,stored.before)&&latest.sha256===stored.sha256:latest===null,'E_CYCLE_STATE_CHANGED');
    const temp=join(c.stateRoot,'.cycle-state-'+randomUUID());try{await publish(temp,next);await fs.rename(temp,join(c.stateRoot,'status.json'));await syncDirectory(c.stateRoot);stored=await readJson(join(c.stateRoot,'status.json'));need(JSON.stringify(stored.value)===JSON.stringify(next),'E_CYCLE_STATE_CHANGED');state=next;}catch(e){persistenceFailed=true;throw e;}
  };
  const advance=async(phase,extra={})=>write({...state,...extra,phase,pendingStage:null,error:null,updatedAt:new Date().toISOString()});
  const stage=async(name,operation)=>{need(!signal?.aborted,'E_CANCELLED');await write({...state,pendingStage:name,error:null,updatedAt:new Date().toISOString()});return operation();};
  const receipt=async()=>{need(hash(state.receiptId),'E_CYCLE_RECEIPT');const r=verifyBackupReceipt((await readJson(join(c.verification.receiptsRoot,'receipt-'+state.receiptId+'.json'))).value,c.pull.candidatePolicy.signerPublicKey,c.pull.candidatePolicy.signerSpkiSha256);need(r.receiptId===state.receiptId&&r.payload.itemId===state.itemId,'E_CYCLE_RECEIPT');return r;};
  try{
    if(!resumeAttemptId)await write({format:'tongzhou-backup-candidate-cycle-state-v1',configurationSha256,attemptId,startedAt:new Date().toISOString(),updatedAt:new Date().toISOString(),phase:'new',pendingStage:null,error:null,itemId:null,receiptId:null,receiveResumeItemId:null,rotation:null,cleanup:null,empty:false});
    if(state.phase==='new'){
      const received=await stage('receive',()=>pullEncryptedBackups(c.pull,{signal,...(state.receiveResumeItemId?{resumeItemId:state.receiveResumeItemId}:{})}));
      if(received.status!=='passed'){
        await write({...state,receiveResumeItemId:received.resumeAvailable?received.pendingItemId:null,pendingStage:null,error:received.code,updatedAt:new Date().toISOString()});need(false,received.code);
      }
      need(received.items.length<=1&&received.sshClosed===true,'E_CYCLE_RECEIVE_RESULT');
      if(received.items.length===0){await advance('complete',{empty:true});release=true;return {format:'tongzhou-backup-candidate-cycle-result-v1',status:'passed',attemptId,itemId:null,empty:true,sshReadOnly:true};}
      await advance('received',{itemId:received.items[0].itemId,receiveResumeItemId:null});
    }
    if(state.phase==='received'){
      const signed=await stage('verify',()=>authenticateAndRestoreBackup(c.verification,{itemId:state.itemId,signal,recordWorkspaceProof:true}));
      await advance('verified',{receiptId:signed.receiptId});
    }
    if(state.phase==='verified'){
      const signed=await receipt();await stage('local-confirm',()=>confirmRegisteredBackupCopy(c.pull.candidatePolicy,{receipt:signed}));await advance('local-confirmed');
    }
    if(state.phase==='local-confirmed'){
      const signed=await receipt();await stage('remote-confirm',()=>sendBackupReceipt(c.confirmation,{receipt:signed,signal}));await advance('remote-confirmed');
    }
    if(state.phase==='remote-confirmed'){
      const items=await listRegisteredBackupMetadata(c.pull.candidatePolicy);need(items.some(x=>x.itemId===state.itemId&&x.receipt),'E_CYCLE_LOCAL_CONFIRMATION');
      const confirmed=items.filter(x=>x.receipt).length;
      const rotation=c.rotateConfirmedCopies&&confirmed>7?await stage('rotate',()=>rotateBackupCopies(c.pull.candidatePolicy)):{deleted:[],retainedRecoverable:confirmed,pendingRetained:items.length-confirmed,skipped:!c.rotateConfirmedCopies?'not-authorized':'not-redundant'};
      await advance('rotated',{rotation});
    }
    if(state.phase==='rotated'){
      const cleanup=c.cleanupVerifiedWorkspace?await stage('cleanup',async()=>cleanupVerifiedBackupWorkspace({...c.verification,signerPublicKey:c.pull.candidatePolicy.signerPublicKey},{receipt:await receipt(),signal})):{skipped:'not-authorized'};
      await advance('complete',{cleanup});
    }
    release=true;return {format:'tongzhou-backup-candidate-cycle-result-v1',status:'passed',attemptId,itemId:state.itemId,received:true,gcmAuthenticated:true,restored:true,localConfirmed:true,remoteAcknowledged:true,rotation:state.rotation,cleanup:state.cleanup,sshReadOnly:true,scheduled:false};
  }catch(e){
    let uncertain=persistenceFailed;for(const path of [join(c.pull.stateDir,'.pull.lock'),join(c.pull.candidatePolicy.registryRoot,'.policy.lock')])if(!await absent(path))uncertain=true;
    if(state?.receiptId&&!await absent(join(c.verification.receiptsRoot,'cleanup-'+state.receiptId+'.json'))&&await absent(join(c.verification.receiptsRoot,'cleaned-'+state.receiptId+'.json')))uncertain=true;
    if(!uncertain){try{await write({...state,pendingStage:null,error:errorCode(e),updatedAt:new Date().toISOString()});release=true;}catch{uncertain=true;}}
    return {format:'tongzhou-backup-candidate-cycle-result-v1',status:'failed',attemptId,itemId:state?.itemId??null,phase:state?.phase??'new',code:errorCode(e),reason:reason(errorCode(e)),unknown:uncertain,resumeRequired:!uncertain,lockRetained:!release,sshReadOnly:true,scheduled:false};
  }finally{
    if(release){const current=await readJson(lockPath);need(same(current.before,lock.before)&&current.sha256===lock.sha256,'E_CYCLE_LOCK_CHANGED');await fs.unlink(lockPath);await syncDirectory(c.stateRoot);}
  }
}
export async function backupCycleCli(argv,{signal}={}){
  if(['prepare','schedule'].includes(argv[0])){
    need(argv.length===5&&argv[1]==='--config'&&argv[3]==='--output','E_CYCLE_ARGUMENT');
    absolute(argv[2]);absolute(argv[4]);await privateDirectory(dirname(argv[2]));const file=await readJson(argv[2]);
    const setup=await import('./cloud-backup-cycle-setup.mjs');
    if(argv[0]==='schedule'){
      need(same(file.before,await fs.lstat(argv[2],{bigint:true})),'E_CYCLE_CONFIG_CHANGED');
      return setup.prepareMacBackupCycleSchedule(file.value,{outputDirectory:argv[4]});
    }
    const prepared=await setup.prepareCandidateBackupCycle(file.value);
    need(same(file.before,await fs.lstat(argv[2],{bigint:true})),'E_CYCLE_CONFIG_CHANGED');
    await privateDirectory(dirname(argv[4]));await publish(argv[4],prepared);
    return {format:'tongzhou-backup-cycle-configuration-prepared-v1',status:'prepared',configurationSha256:digest(encode(prepared)),schemaVersion:prepared.verification.expectedDatabaseSchemaVersion,maxRunMs:prepared.pull.maxRunMs,activeConfigurationChanged:false,scheduled:false,modelCalled:false};
  }
  const notify=argv.at(-1)==='--notify-macos',args=notify?argv.slice(0,-1):argv;
  need((args.length===3&&['check','run'].includes(args[0])||args.length===5&&args[0]==='resume'&&args[3]==='--attempt-id')&&args[1]==='--config'&&(!notify||args[0]!=='check'),'E_CYCLE_ARGUMENT');
  if(notify)need(process.platform==='darwin','E_MACOS_REQUIRED');
  absolute(args[2]);await privateDirectory(dirname(args[2]));const file=await readJson(args[2]);
  const result=args[0]==='check'?await checkCandidateBackupCycle(file.value,{signal}):await runCandidateBackupCycle(file.value,{signal,...(args[0]==='resume'?{resumeAttemptId:args[4]}:{})});need(same(file.before,await fs.lstat(args[2],{bigint:true})),'E_CYCLE_CONFIG_CHANGED');
  if(notify)result.notification=await notifyBackupCycleResult({stateRoot:file.value.stateRoot,configurationSha256:digest(encode(configuration(file.value))),result});return result;
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const control=new AbortController(),stop=()=>control.abort();process.once('SIGINT',stop);process.once('SIGTERM',stop);
  try{const result=await backupCycleCli(process.argv.slice(2),{signal:control.signal});process.stdout.write(JSON.stringify(result)+'\n');if(result.status==='failed'||result.ready===false)process.exitCode=1;}
  catch(e){process.stdout.write(JSON.stringify({format:'tongzhou-backup-candidate-cycle-result-v1',status:'failed',code:errorCode(e),reason:reason(errorCode(e))})+'\n');process.exitCode=1;}
  finally{process.off('SIGINT',stop);process.off('SIGTERM',stop);}
}
