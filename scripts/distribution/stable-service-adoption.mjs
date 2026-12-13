/** Local owner maintenance. Two roots have separate durable publication points;
 * an interrupted operation is inspected or explicitly resolved, never replayed.
 * This module reads metadata only and can guard the native JS supervisor before
 * any installed TypeScript or old application program is loaded. */
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { inspectStableServicePredecessor } from '../resolve-stable-service.mjs';
import {acquireStableServiceLease,inspectStableServiceLease,recoverStableServiceLease} from '../stable-service-lease.mjs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const uuid=value=>typeof value==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
const digest=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const absolute=value=>typeof value==='string'&&isAbsolute(value)&&resolve(value)===value&&!/[\x00-\x1f\x7f]/.test(value);
const pointerName='stable-service-adoption.json',markerName='.local/stable-service-handoff.json';
const phases=['intent','source-guarded','target-backed-up','source-backed-up','restored','continuity-checked','verified','target-committed','complete','failed','cancelled'];
const fail=()=>{throw Error('日常接续状态无法安全继续；请查看准确作业，不重复导入或启动旧版');};
export const stableServiceAdoptionBlockedReason='旧日常启动入口尚未完成安全交接，当前只支持预览；未导入或切换日常数据';
const exact=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
const same=(a,b)=>['dev','ino','size','mtimeMs','ctimeMs','mode','nlink','uid','gid'].every(key=>a[key]===b[key]);
async function parents(path,privateRoot=false) {
  for(let at=path;;at=dirname(at)) {
    const info=await lstat(at);
    if(!info.isDirectory()||info.isSymbolicLink()||await realpath(at)!==at)fail();
    if(at===path&&((privateRoot?info.mode&0o077:info.mode&0o022)||info.uid!==process.getuid?.()))fail();
    if(dirname(at)===at)return;
  }
}
async function rootPath(raw,privateRoot=false) {
  if(!absolute(raw)||process.platform==='win32')fail();
  await parents(raw,privateRoot);return raw;
}
async function directory(path) {
  try{await mkdir(path,{mode:0o700});}catch(error){if(error.code!=='EEXIST')throw error;}
  await parents(path,true);
}
async function read(path,optional=false) {
  let before;try{before=await lstat(path);}catch(error){if(optional&&error.code==='ENOENT')return;throw error;}
  await parents(dirname(path));
  if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1||before.size>65536||before.mode&0o077||before.uid!==process.getuid?.()||await realpath(path)!==path)fail();
  const fd=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
  try {
    if(!same(before,await fd.stat()))fail();
    const bytes=await fd.readFile();
    if(bytes.length>65536||!same(before,await fd.stat())||!same(before,await lstat(path)))fail();
    let value;try{value=JSON.parse(bytes.toString('utf8'));}catch{fail();}
    return {value,bytes,hash:sha(bytes),stat:before};
  }finally{await fd.close();}
}
async function syncDirectory(path){const fd=await open(path,constants.O_RDONLY);try{await fd.sync();}finally{await fd.close();}}
async function create(path,value) {
  const fd=await open(path,'wx',0o600);
  try{await fd.writeFile(JSON.stringify(value)+'\n');await fd.sync();}finally{await fd.close();}
  await syncDirectory(dirname(path));return read(path);
}
async function replace(path,value,expectedHash) {
  const prior=await read(path);if(prior.hash!==expectedHash)fail();
  const temporary=join(dirname(path),`.adoption-${randomUUID()}.tmp`);await create(temporary,value);
  try {
    const latest=await read(path);if(latest.hash!==prior.hash||!same(latest.stat,prior.stat))fail();
    await rename(temporary,path);await syncDirectory(dirname(path));return read(path);
  }finally{try{await unlink(temporary);}catch(error){if(error.code!=='ENOENT')throw error;}}
}
async function remove(path,expectedHash) {
  const current=await read(path);if(current.hash!==expectedHash)fail();await unlink(path);await syncDirectory(dirname(path));
}
function marker(record) {
  if(!exact(record,['format','schemaVersion','operationId','targetRoot','selectorHash'])||record.format!=='tongzhou-stable-service-handoff'||
    record.schemaVersion!==1||!uuid(record.operationId)||!absolute(record.targetRoot)||!digest(record.selectorHash))fail();
  return record;
}
function pointer(record) {
  if(!exact(record,['format','schemaVersion','operationId'])||record.format!=='tongzhou-stable-service-adoption-pointer'||record.schemaVersion!==1||!uuid(record.operationId))fail();
  return record;
}
const intentKeys=['format','schemaVersion','operationId','phase','projectRoot','targetRoot','selectorHash','sourceHash','sourceRef','dependencyHash',
  'sourceDirectory','dataDirectory','sourceMachineBindingHash','targetMachineBindingHash','ownerUid','expectedTargetActivationId','expectedTargetPointerHash',
  'releaseId','candidateSourceHash','candidatePreparedHash','candidateRuntimeHash','activationId','sourceBackupId','targetBackupId','failedPhase','createdAt','updatedAt'];
const backupProofKeys=['sourceBackupManifestHash','targetBackupManifestHash'];
function intent(record) {
  // Earlier candidate records remain inspectable/cancellable. Missing proof is
  // never upgraded to a successful finish merely from a backup UUID.
  if(!(exact(record,intentKeys)||exact(record,[...intentKeys,...backupProofKeys]))||record.format!=='tongzhou-stable-service-adoption'||record.schemaVersion!==1||!uuid(record.operationId)||!phases.includes(record.phase)||
    ![record.projectRoot,record.targetRoot,record.sourceDirectory,record.dataDirectory].every(absolute)||
    ![record.selectorHash,record.sourceHash,record.dependencyHash,record.sourceMachineBindingHash,record.targetMachineBindingHash,record.candidateSourceHash].every(digest)||
    !/^[a-f0-9]{40}$/.test(record.sourceRef)||!Number.isSafeInteger(record.ownerUid)||record.ownerUid<0||!uuid(record.activationId)||
    !(record.expectedTargetActivationId===null||uuid(record.expectedTargetActivationId))||!(record.expectedTargetPointerHash===null||digest(record.expectedTargetPointerHash))||
    !/^[a-z0-9][a-z0-9.-]{0,99}$/.test(record.releaseId)||
    ![record.candidatePreparedHash,record.candidateRuntimeHash].every(value=>value===null||digest(value))||
    ![record.sourceBackupId,record.targetBackupId].every(value=>value===null||uuid(value))||!(record.failedPhase===null||phases.includes(record.failedPhase))||
    ![record.createdAt,record.updatedAt].every(value=>typeof value==='string'&&Number.isFinite(Date.parse(value)))||
    backupProofKeys.some(key=>Object.hasOwn(record,key)&&record[key]!==null&&!digest(record[key])))fail();
  return record;
}
const operationPath=(root,id)=>join(root,'adoptions',id,'intent.json');
const nested=(a,b)=>{const rel=relative(a,b);return rel===''||rel!=='..'&&!rel.startsWith(`..${sep}`)&&!isAbsolute(rel);};
async function selectedTarget(root) {
  const file=await read(join(root,'current.json'),true);
  if(file&&(!exact(file.value,['schemaVersion','activationId','releaseId','dataId'])||file.value.schemaVersion!==1||!uuid(file.value.activationId)||file.value.dataId!==file.value.activationId||!/^[a-z0-9][a-z0-9.-]{0,99}$/.test(file.value.releaseId)))fail();
  return file;
}
/** Preview only: no directory, binding, lock, guard, or application is created. */
export async function planStableServiceAdoption(rawRoot,projectRoot) {
  if(!absolute(rawRoot)||!absolute(projectRoot)||nested(rawRoot,projectRoot)||nested(projectRoot,rawRoot))fail();
  await rootPath(projectRoot);
  const source=await inspectStableServicePredecessor(projectRoot);
  let selected,current;
  try { await lstat(rawRoot); }
  catch(error) {
    if(error.code!=='ENOENT')throw error;
    // Audit the nearest existing ancestor without creating a missing target.
    let parent=dirname(rawRoot);
    for(;;)try{await parents(parent);break;}catch(error){if(error.code!=='ENOENT')throw error;parent=dirname(parent);}
    return {...source,state:'preview',executionReady:false,blockedReason:stableServiceAdoptionBlockedReason,legacyProjectRoot:projectRoot,targetRoot:rawRoot,expectedSelectorHash:source.selectorHash,expectedTargetActivationId:null};
  }
  await rootPath(rawRoot,true);
  if(await targetGuard(rawRoot))fail();
  selected=await selectedTarget(rawRoot);
  if(selected) {
    current=(await read(join(rawRoot,'activations',selected.value.activationId+'.json'))).value;
    if(current.schemaVersion!==1||current.activationId!==selected.value.activationId||current.dataId!==selected.value.activationId||current.releaseId!==selected.value.releaseId||
      typeof current.version!=='string'||!current.version||!digest(current.sourceHash)||!['darwin-arm64','darwin-x64','win32-x64'].includes(current.target))fail();
    await parents(join(rawRoot,'data',selected.value.dataId),true);
    const latest=await selectedTarget(rawRoot);if(!latest||latest.hash!==selected.hash||!same(latest.stat,selected.stat))fail();
  }
  // Re-run the exact resolver graph after target inspection to close preview races.
  await inspectStableServicePredecessor(projectRoot,source.selectorHash);
  return {...source,state:'preview',executionReady:false,blockedReason:stableServiceAdoptionBlockedReason,legacyProjectRoot:projectRoot,targetRoot:rawRoot,expectedSelectorHash:source.selectorHash,
    expectedTargetActivationId:selected?.value.activationId??null,...(current?{targetCurrentVersion:current.version}:{})};
}
async function sourceMarker(record) {
  const file=await read(join(record.projectRoot,markerName));const value=marker(file.value);
  if(value.operationId!==record.operationId||value.targetRoot!==record.targetRoot||value.selectorHash!==record.selectorHash)fail();return file;
}
async function targetGuard(root) {
  const file=await read(join(root,pointerName),true);if(!file)return;
  const selected=pointer(file.value),state=await read(operationPath(root,selected.operationId)),record=intent(state.value);
  if(record.targetRoot!==root||record.operationId!==selected.operationId)fail();return {file,state,record};
}
export async function inspectStableServiceAdoptionOperation(rawRoot) {
  if(!absolute(rawRoot))fail();
  try{await lstat(join(rawRoot,pointerName));}catch(error){if(error.code==='ENOENT')return {state:'none'};throw error;}
  try{await rootPath(rawRoot,true);}catch(error){if(error.code==='ENOENT')return {state:'none'};throw error;}
  const guarded=await targetGuard(rawRoot);if(!guarded)return {state:'none'};
  return {state:guarded.record.phase,operationId:guarded.record.operationId,intentHash:guarded.state.hash,intent:guarded.record};
}
export async function assertStableServiceAdoptionReady(rawRoot) {
  if(!absolute(rawRoot))fail();
  try{await lstat(join(rawRoot,pointerName));}catch(error){if(error.code==='ENOENT')return {state:'ready'};throw error;}
  try{await rootPath(rawRoot,true);}catch(error){if(error.code==='ENOENT')return {state:'ready'};throw error;}
  const guarded=await targetGuard(rawRoot);if(!guarded)return {state:'ready'};
  if(guarded.record.phase!=='complete')fail();
  await rootPath(guarded.record.projectRoot);await sourceMarker(guarded.record);
  const activation=await read(join(rawRoot,'activations',guarded.record.activationId+'.json'));
  if(activation.value.activationId!==guarded.record.activationId||activation.value.releaseId!==guarded.record.releaseId||activation.value.sourceHash!==guarded.record.candidateSourceHash)fail();
  return {state:'ready',operationId:guarded.record.operationId};
}
async function lockSource(projectRoot,id,recovery=false) {
  if(recovery) {
    const prior=await inspectStableServiceLease(projectRoot);
    if(prior.state!=='none') {
      if(!('lease' in prior)||prior.lease.operationId!==id||prior.lease.purpose!=='adopt')fail();
      await recoverStableServiceLease(projectRoot,prior.lease.leaseId,prior.leaseHash);
    }
  }
  return acquireStableServiceLease(projectRoot,{purpose:'adopt',operationId:id});
}
async function checkedOrigin(record,machineBinding) {
  await rootPath(record.projectRoot);await rootPath(record.targetRoot,true);
  if(record.ownerUid!==process.getuid?.()||await machineBinding(record.projectRoot)!==record.sourceMachineBindingHash||
    await machineBinding(record.targetRoot)!==record.targetMachineBindingHash)fail();
  const origin=await inspectStableServicePredecessor(record.projectRoot,record.selectorHash,record.operationId);
  for(const key of ['projectRoot','sourceDirectory','dataDirectory','selectorHash','sourceHash','sourceRef','dependencyHash'])if(origin[key]!==record[key])fail();
  return origin;
}
async function targetCas(record,committed=false) {
  const selected=await selectedTarget(record.targetRoot);
  if(committed) {
    if(!selected||selected.value.activationId!==record.activationId||selected.value.releaseId!==record.releaseId)fail();
  }else if((selected?.hash??null)!==record.expectedTargetPointerHash||(selected?.value.activationId??null)!==record.expectedTargetActivationId)fail();
}
function session(initial,machineBinding,lease) {
  let record=initial,closed=false;
  const file=operationPath(record.targetRoot,record.operationId);
  const save=async(phase,updates={})=>{
    if(!['sourceBackupId','targetBackupId','failedPhase'].every(key=>updates[key]===undefined||updates[key]===null||key==='failedPhase'&&phases.includes(updates[key])||uuid(updates[key]))||
      backupProofKeys.some(key=>updates[key]!==undefined&&updates[key]!==null&&!digest(updates[key])))fail();
    if(Object.keys(updates).some(key=>!['sourceBackupId','targetBackupId','failedPhase',...backupProofKeys].includes(key)))fail();
    const current=await read(file);if(JSON.stringify(current.value)!==JSON.stringify(record))fail();
    const next=intent({...record,...updates,phase,updatedAt:new Date().toISOString()});
    await replace(file,next,current.hash);record=next;
  };
  return {
    get record(){return record;},
    async revalidate(){await lease.assertOwned();await sourceMarker(record);await checkedOrigin(record,machineBinding);await targetCas(record);await lease.assertOwned();},
    async checkpoint(phase,updates){if(!phases.includes(phase)||phases.indexOf(phase)<=phases.indexOf(record.phase)||['complete','failed','cancelled'].includes(phase))fail();await save(phase,updates);},
    async complete(){
      if(!uuid(record.sourceBackupId)||!digest(record.sourceBackupManifestHash)||
        (record.expectedTargetActivationId===null?(record.targetBackupId!==null||record.targetBackupManifestHash!==null):(!uuid(record.targetBackupId)||!digest(record.targetBackupManifestHash))))fail();
      await lease.assertOwned();await sourceMarker(record);await checkedOrigin(record,machineBinding);await targetCas(record,true);await save('complete');
    },
    async failed(){if(record.phase!=='complete')await save('failed',{failedPhase:record.phase});},
    async close(){if(!closed){closed=true;await lease.release();}},
  };
}
export async function beginStableServiceAdoption(request,machineBinding) {
  const {projectRoot,targetRoot,expectedSelectorHash,expectedTargetActivationId,candidate}=request;
  await rootPath(projectRoot);await rootPath(targetRoot,true);
  if(nested(projectRoot,targetRoot)||nested(targetRoot,projectRoot)||!digest(expectedSelectorHash)||!(expectedTargetActivationId===null||uuid(expectedTargetActivationId)))fail();
  if(await targetGuard(targetRoot))fail();
  const operationId=randomUUID(),lease=await lockSource(projectRoot,operationId);let active;
  try {
    await lease.assertOwned();
    const source=await inspectStableServicePredecessor(projectRoot,expectedSelectorHash),selected=await selectedTarget(targetRoot);
    if((selected?.value.activationId??null)!==expectedTargetActivationId)fail();
    const sourceMachineBindingHash=await machineBinding(projectRoot),targetMachineBindingHash=await machineBinding(targetRoot);
    if(!digest(sourceMachineBindingHash)||!digest(targetMachineBindingHash))fail();
    const now=new Date().toISOString();
    const record=intent({format:'tongzhou-stable-service-adoption',schemaVersion:1,operationId,phase:'intent',...source,targetRoot,
      sourceMachineBindingHash,targetMachineBindingHash,ownerUid:process.getuid?.(),expectedTargetActivationId,expectedTargetPointerHash:selected?.hash??null,
      releaseId:candidate.releaseId,candidateSourceHash:candidate.sourceHash,candidatePreparedHash:candidate.preparedHash??null,candidateRuntimeHash:candidate.runtimeHash??null,
      activationId:randomUUID(),sourceBackupId:null,targetBackupId:null,sourceBackupManifestHash:null,targetBackupManifestHash:null,failedPhase:null,createdAt:now,updatedAt:now});
    await directory(join(targetRoot,'adoptions'));await directory(join(targetRoot,'adoptions',operationId));
    await create(operationPath(targetRoot,operationId),record);
    await create(join(targetRoot,pointerName),{format:'tongzhou-stable-service-adoption-pointer',schemaVersion:1,operationId});
    active=session(record,machineBinding,lease);
    await create(join(projectRoot,markerName),{format:'tongzhou-stable-service-handoff',schemaVersion:1,operationId,targetRoot,selectorHash:expectedSelectorHash});
    await active.checkpoint('source-guarded');return active;
  }catch(error){try{if(active)await active.failed();}catch(statusError){throw new AggregateError([error,statusError],'日常接续状态保存未完成');}finally{await lease.release();}throw error;}
}
/** Resolve a recorded boundary, never redo copying, migration or Agent work. */
export async function recoverStableServiceAdoptionIntent(rawRoot,operationId,expectedIntentHash,decision,machineBinding,verifyCommitted,offline) {
  await rootPath(rawRoot,true);if(!uuid(operationId)||!digest(expectedIntentHash)||!['cancel','finish'].includes(decision))fail();
  const guarded=await targetGuard(rawRoot);if(!guarded||guarded.record.operationId!==operationId||guarded.state.hash!==expectedIntentHash||guarded.record.phase==='complete'||guarded.record.phase==='cancelled'&&decision!=='cancel')fail();
  const record=guarded.record,lease=await lockSource(record.projectRoot,operationId,true);
  try {
    const latest=await targetGuard(rawRoot);if(latest.state.hash!==expectedIntentHash)fail();
    await checkedOrigin(record,machineBinding);await offline(record.dataDirectory);
    if(decision==='finish') {
      await targetCas(record,true);await verifyCommitted(record);
      const active=session(record,machineBinding,lease);await active.complete();
      return {state:'finished',operationId};
    }
    await targetCas(record);
    const marked=await read(join(record.projectRoot,markerName),true);
    if(marked)await sourceMarker(record);
    if(record.phase!=='cancelled') {const next={...record,phase:'cancelled',updatedAt:new Date().toISOString()};await replace(operationPath(rawRoot,operationId),intent(next),expectedIntentHash);}
    if(marked)await remove(join(record.projectRoot,markerName),marked.hash);
    await remove(join(rawRoot,pointerName),guarded.file.hash);
    return {state:'cancelled',operationId};
  }finally{await lease.release();}
}
