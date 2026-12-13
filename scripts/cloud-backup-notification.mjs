/** Local backup notifications only. No backup operation, retry, credential,
 * server text or caller-supplied AppleScript is accepted by this module. */
import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {dirname,join} from 'node:path';
import {randomUUID} from 'node:crypto';
import childProcess from 'node:child_process';
import {absolute,privateDirectory,readJson,publish,syncDirectory,same,encode,need} from './cloud-backup-confirmation.mjs';

const FORMAT='tongzhou-backup-cycle-notification-state-v1';
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const hash=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const error=x=>typeof x==='string'&&/^E_[A-Z0-9_]{1,80}$/.test(x);
const plain=x=>x&&Object.getPrototypeOf(x)===Object.prototype;
const keys=(x,names)=>plain(x)&&Object.keys(x).length===names.length&&names.every(k=>Object.hasOwn(x,k));
const phases=['new','received','verified','local-confirmed','remote-confirmed','rotated','complete'];
const stateKeys=['format','configurationSha256','attemptId','startedAt','updatedAt','phase','pendingStage','error','itemId','receiptId','receiveResumeItemId','rotation','cleanup','empty'];
const directoryKeys=['dev','ino','uid','gid','mode'];
const directorySame=(a,b)=>directoryKeys.every(k=>a[k]===b[k]);
const outcome=(status,code)=>({format:'tongzhou-backup-cycle-notification-result-v1',status,code});
const absent=async path=>fs.lstat(path).then(()=>false,e=>{if(e.code==='ENOENT')return true;throw e;});

/** Preserves the original pull CLI's fixed text, executable and result values.
 * A requested notification means OS acceptance, never proof of a visible banner.
 * A missing close event cannot make the notification outlive its five-second
 * observation budget. Output is counted and discarded, never returned. */
export async function notifyMacBackupFailure() {
  if(process.platform!=='darwin')return 'unavailable';
  const script='display notification "云端备份收取未完成，文件和进度已保留。请查看项目中的备份状态说明。" with title "同舟备份需要检查"';
  return new Promise(resolveResult=>{
    let child,timer,outputBytes=0,failed=false,settled=false;
    const finish=value=>{if(settled)return;settled=true;clearTimeout(timer);resolveResult(value);};
    const stop=()=>{if(settled)return;failed=true;try{child.kill('SIGKILL');}catch{}finish('unavailable');};
    try{child=childProcess.spawn('/usr/bin/osascript',['-e',script],{shell:false,env:{PATH:'/usr/bin:/bin',LANG:'en_US.UTF-8'},stdio:['ignore','pipe','pipe']});}
    catch{finish('unavailable');return;}
    timer=setTimeout(stop,5000);
    child.on('error',stop);
    for(const stream of [child.stdout,child.stderr]){
      stream.on('error',stop);
      stream.on('data',bytes=>{outputBytes+=bytes.length;if(outputBytes>4096)stop();});
    }
    child.on('close',(exit,signal)=>finish(!failed&&exit===0&&signal===null?'requested':'unavailable'));
  });
}

function ledger(raw,configurationSha256) {
  need(keys(raw,['format','configurationSha256','attemptId','reset','entries'])&&raw.format===FORMAT&&raw.configurationSha256===configurationSha256&&UUID.test(raw.attemptId)&&typeof raw.reset==='boolean'&&Array.isArray(raw.entries)&&raw.entries.length<=64,'E_NOTIFICATION_STATE');
  const seen=new Set();
  for(const e of raw.entries){need(keys(e,['code','disposition','stateSha256'])&&error(e.code)&&['pending','requested','unknown'].includes(e.disposition)&&hash(e.stateSha256)&&!seen.has(e.code),'E_NOTIFICATION_STATE');seen.add(e.code);}
  need(!raw.reset||raw.entries.length===0,'E_NOTIFICATION_STATE');return raw;
}
async function optionalRecord(path){try{return await readJson(path);}catch(e){if(e.code==='ENOENT')return null;throw e;}}
async function replaceRecord(path,old,value) {
  if(!old){await publish(path,value);return readJson(path);}
  const h=await fs.open(path,constants.O_RDWR|constants.O_NOFOLLOW);
  try{
    need(same(old.before,await h.stat({bigint:true}))&&same(old.before,await fs.lstat(path,{bigint:true})),'E_NOTIFICATION_CHANGED');
    const bytes=encode(value);need(bytes.length<=65536,'E_NOTIFICATION_SIZE');
    // The exclusive notification lock stays present during this in-place update.
    // Interrupted/torn JSON is fail-closed: it cannot authorize another send.
    await h.truncate(0);for(let n=0;n<bytes.length;){const r=await h.write(bytes,n,bytes.length-n,n);need(r.bytesWritten>0,'E_NOTIFICATION_WRITE');n+=r.bytesWritten;}
    await h.sync();need(directorySame(old.before,await fs.lstat(path,{bigint:true})),'E_NOTIFICATION_CHANGED');
  }finally{await h.close();}
  await syncDirectory(dirname(path));const saved=await readJson(path);need(JSON.stringify(saved.value)===JSON.stringify(value),'E_NOTIFICATION_CHANGED');return saved;
}

/** Only the exact persisted, settled cycle result can authorize a notification.
 * Unknown business operations, missing configuration/state and untrusted result
 * text are never promoted into a verified failure. Durable intent precedes the
 * one notification attempt; uncertainty is remembered and is never retried. */
export async function notifyBackupCycleResult(input={},options={}) {
  let lock,root,lockPath,stateRoot,release=false,notificationAttempted=false,answer=outcome('unavailable','E_NOTIFICATION_UNAVAILABLE');
  try{
    need(plain(input)&&plain(options),'E_NOTIFICATION_INPUT');
    const {configurationSha256,result}=input,{notify=notifyMacBackupFailure}=options;stateRoot=input.stateRoot;
    absolute(stateRoot);need(hash(configurationSha256)&&typeof notify==='function','E_NOTIFICATION_INPUT');
    root=await privateDirectory(stateRoot);
    need((await fs.readdir(stateRoot)).every(n=>['status.json','.cycle.lock','notification.json','.notification.lock'].includes(n)),'E_NOTIFICATION_SCOPE');
    lockPath=join(stateRoot,'.notification.lock');
    try{await publish(lockPath,{format:'tongzhou-backup-cycle-notification-lock-v1',id:randomUUID(),configurationSha256});lock=await readJson(lockPath);}
    catch(e){if(e.code==='EEXIST'){await readJson(lockPath);return outcome('unknown','E_NOTIFICATION_LOCK_UNVERIFIED');}throw e;}
    release=true;
    const current=await readJson(join(stateRoot,'status.json')),s=current.value;
    need(keys(s,stateKeys)&&s.format==='tongzhou-backup-candidate-cycle-state-v1'&&s.configurationSha256===configurationSha256&&UUID.test(s.attemptId)&&phases.includes(s.phase)&&[s.itemId,s.receiptId,s.receiveResumeItemId].every(x=>x===null||hash(x))&&typeof s.empty==='boolean','E_NOTIFICATION_CYCLE_STATE');
    need(plain(result)&&result.format==='tongzhou-backup-candidate-cycle-result-v1'&&result.attemptId===s.attemptId&&result.itemId===s.itemId,'E_NOTIFICATION_RESULT');
    // A result's unknown flag alone is not durable evidence. Do not alter or
    // reclaim any business lock, nor attempt to settle the backup here.
    need(result.unknown!==true&&s.pendingStage===null&&await absent(join(stateRoot,'.cycle.lock')),'E_NOTIFICATION_CYCLE_UNVERIFIED');
    const success=result.status==='passed'&&s.phase==='complete'&&s.error===null;
    const failure=result.status==='failed'&&s.phase!=='complete'&&result.phase===s.phase&&error(s.error)&&result.code===s.error&&result.unknown===false&&result.lockRetained===false;
    need(success||failure,'E_NOTIFICATION_RESULT');
    const recordPath=join(stateRoot,'notification.json');let saved=await optionalRecord(recordPath),previous=saved?ledger(saved.value,configurationSha256):null;
    const record={format:FORMAT,configurationSha256,attemptId:s.attemptId,reset:success,entries:previous?.attemptId===s.attemptId?previous.entries:[]};
    if(success)record.entries=[];
    const recheck=async()=>{
      need(directorySame(root,await privateDirectory(stateRoot)),'E_NOTIFICATION_CHANGED');
      const now=await readJson(join(stateRoot,'status.json'));need(same(current.before,now.before)&&current.sha256===now.sha256&&await absent(join(stateRoot,'.cycle.lock')),'E_NOTIFICATION_CHANGED');
      const owned=await readJson(lockPath);need(same(lock.before,owned.before)&&lock.sha256===owned.sha256,'E_NOTIFICATION_CHANGED');
    };
    await recheck();
    if(success){release=false;await replaceRecord(recordPath,saved,record);release=true;answer=outcome('reset','OK');}
    else{
      const old=record.entries.find(e=>e.code===s.error);
      if(old)answer=old.disposition==='requested'?outcome('suppressed','E_NOTIFICATION_ALREADY_REQUESTED'):outcome('unknown','E_NOTIFICATION_REQUEST_UNVERIFIED');
      else{
        need(record.entries.length<64,'E_NOTIFICATION_LIMIT');
        const entry={code:s.error,disposition:'pending',stateSha256:current.sha256};record.entries.push(entry);
        release=false;saved=await replaceRecord(recordPath,saved,record);await recheck();
        let requested=false;notificationAttempted=true;try{requested=await notify()==='requested';}catch{}
        entry.disposition=requested?'requested':'unknown';await replaceRecord(recordPath,saved,record);release=true;
        answer=requested?outcome('requested','OK'):outcome('unknown','E_NOTIFICATION_REQUEST_UNVERIFIED');
      }
    }
  }catch{answer=notificationAttempted?outcome('unknown','E_NOTIFICATION_STATE_UNVERIFIED'):outcome('unavailable','E_NOTIFICATION_UNAVAILABLE');}
  finally{
    if(lock&&release)try{
      need(directorySame(root,await privateDirectory(stateRoot)),'E_NOTIFICATION_CHANGED');const now=await readJson(lockPath);need(same(lock.before,now.before)&&lock.sha256===now.sha256,'E_NOTIFICATION_CHANGED');await fs.unlink(lockPath);await syncDirectory(stateRoot);
    }catch{answer=outcome('unknown','E_NOTIFICATION_STATE_UNVERIFIED');}
  }
  return answer;
}
