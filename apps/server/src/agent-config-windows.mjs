/** Local Windows configuration transactions. The controller owns metadata,
 * never a vendor's other settings. Its reviewed native client is supplied by
 * the local caller; this is not an HTTP path, command or execution licence.
 * Public automatic configuration remains gated in agent-config-adapters.mjs. */
import * as fs from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {validateWindowsPreservationRequest,validateWindowsPreservationResponse,WindowsPreservationError} from '../../../packages/local-files/src/windows-preservation.mjs';

const uuid=value=>typeof value==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);
const hex=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const plain=value=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&Object.getPrototypeOf(value)===Object.prototype;
const keys=(value,names)=>plain(value)&&Object.keys(value).length===names.length&&names.every(key=>Object.hasOwn(value,key));
const ordered=value=>Array.isArray(value)?value.map(ordered):plain(value)?Object.fromEntries(Object.keys(value).sort().map(key=>[key,ordered(value[key])])):value;
const equal=(a,b)=>JSON.stringify(ordered(a))===JSON.stringify(ordered(b));
const sha=value=>createHash('sha256').update(value).digest('hex');
const stable=value=>JSON.stringify(ordered(value));
const frozen=value=>{if(value&&typeof value==='object'){for(const item of Object.values(value))frozen(item);Object.freeze(value);}return value;};
const fileIdentity=(a,b)=>['dev','ino','birthtimeNs','ctimeNs','mtimeNs','size','mode','nlink'].every(key=>a[key]===b[key]);
const directoryIdentity=st=>Object.fromEntries(['dev','ino','birthtimeNs'].map(key=>[key,String(st[key])]));

export class WindowsConfigurationOperationError extends Error {
 constructor(reason,operationId,unknown=false){super(unknown?'Windows配置结果待核实；原连接和保留件不删除，不重复执行。':'Windows配置保护检查未通过；原设置保留。');this.name='WindowsConfigurationOperationError';this.diagnosticCode=unknown?'TZ_CONFIG_PRESERVATION_UNKNOWN':'TZ_CONFIG_PRESERVATION_UNAVAILABLE';this.reason=reason;this.operationId=operationId;this.unknown=unknown;}
}
const fail=(reason,id,unknown=false)=>{throw new WindowsConfigurationOperationError(reason,id,unknown);};
const baseOf=goal=>({schemaVersion:1,parentPath:goal.parentPath,expectedParent:goal.expectedParent,basename:goal.basename});
function normalize(raw){
 if(!keys(raw,['operationId','scope','parentPath','expectedParent','basename','before','after'])||!uuid(raw.operationId)||!keys(raw.scope,['clientId','target','entryName'])||!uuid(raw.scope.clientId)||typeof raw.scope.target!=='string'||!/^[a-z][a-z0-9-]{0,39}$/.test(raw.scope.target)||!/^tongzhou_[a-f0-9]{16}$/.test(raw.scope.entryName))fail('invalid-goal',raw?.operationId);
 const base=validateWindowsPreservationRequest({...baseOf(raw),action:'snapshot'});
 const checked=validateWindowsPreservationResponse({format:'tongzhou-windows-preservation-snapshot',schemaVersion:1,parent:base.expectedParent,basename:base.basename,source:raw.before,dispatchValidated:false},base);
 if(raw.after!==null&&(!keys(raw.after,['sha256','bytes'])||!hex(raw.after.sha256)||!Number.isSafeInteger(raw.after.bytes)||raw.after.bytes<0||raw.after.bytes>2*1024*1024)||raw.before&&raw.before.bytes>2*1024*1024)fail('invalid-config-size',raw.operationId);
 return frozen(JSON.parse(JSON.stringify({operationId:raw.operationId,scope:raw.scope,parentPath:base.parentPath,expectedParent:base.expectedParent,basename:base.basename,before:checked.source,after:raw.after})));
}

/** All callers are local trusted code. A test may supply a clearly simulated
 * protocol client; normal callers use createWindowsPreservationClient. */
export async function createWindowsConfigurationOperations({journalRoot,checkPrivateStorage,client}){
 if(typeof checkPrivateStorage!=='function'||!client||typeof client.execute!=='function')fail('local-authority-required');
 await checkPrivateStorage(journalRoot,true);
 const original=fs.lstatSync(journalRoot,{bigint:true});
 if(!original.isDirectory()||original.isSymbolicLink()||fs.realpathSync(journalRoot)!==journalRoot)fail('unsafe-journal-root');
 const rootIdentity=directoryIdentity(original);
 async function auditRoot(){await checkPrivateStorage(journalRoot,true);const now=fs.lstatSync(journalRoot,{bigint:true});if(!now.isDirectory()||now.isSymbolicLink()||!equal(directoryIdentity(now),rootIdentity)||fs.realpathSync(journalRoot)!==journalRoot)fail('journal-root-changed',undefined,true);}
 function path(kind,id){if(!uuid(id))fail('invalid-operation-id',id);return join(journalRoot,`windows-config-${kind}-${id}.json`);}
 async function read(kind,id,optional=false){
  await auditRoot();const name=path(kind,id);let st;
  try{st=fs.lstatSync(name,{bigint:true});}catch(error){if(optional&&error.code==='ENOENT')return null;throw error;}
  if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1n||st.size<0n||st.size>65536n)fail('unsafe-journal-file',id,true);
  await checkPrivateStorage(name,false);
  const fd=fs.openSync(name,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0));let bytes;
  try{
   if(!fileIdentity(st,fs.fstatSync(fd,{bigint:true})))fail('journal-file-changed',id,true);
   bytes=Buffer.alloc(Number(st.size));let at=0;
   while(at<bytes.length){const n=fs.readSync(fd,bytes,at,bytes.length-at,at);if(!n)fail('journal-file-changed',id,true);at+=n;}
   if(fs.readSync(fd,Buffer.alloc(1),0,1,at)||!fileIdentity(st,fs.fstatSync(fd,{bigint:true}))||!fileIdentity(st,fs.lstatSync(name,{bigint:true})))fail('journal-file-changed',id,true);
  }finally{fs.closeSync(fd);}
  await auditRoot();let value;try{value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}catch{fail('invalid-journal-json',id,true);}return value;
 }
 async function writeNew(kind,id,value){
  await auditRoot();const name=path(kind,id),bytes=Buffer.from(stable(value));
  if(bytes.length>65536)fail('journal-too-large',id);
  const fd=fs.openSync(name,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|(fs.constants.O_NOFOLLOW??0),0o600);
  try{fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  await checkPrivateStorage(name,false);await auditRoot();
  // Node cannot prove Windows directory / power-loss durability. These files
  // are never advertised as stronger than the native component's evidence.
 }
 async function load(id){const record=await read('intent',id);if(!keys(record,['format','schemaVersion','goal','goalSha256'])||record.format!=='tongzhou-windows-config-intent'||record.schemaVersion!==1)fail('invalid-intent',id,true);const goal=normalize(record.goal);if(goal.operationId!==id||record.goalSha256!==sha(stable(goal)))fail('intent-binding-mismatch',id,true);return {goal,goalSha256:record.goalSha256};}
 async function execute(request){const checked=validateWindowsPreservationRequest(request);return validateWindowsPreservationResponse(await client.execute(checked),checked);}
 async function beginRecord(id,goalSha256){const record=await read('begun',id,true);if(record!==null&&(!keys(record,['format','schemaVersion','operationId','goalSha256'])||record.format!=='tongzhou-windows-config-begun'||record.schemaVersion!==1||record.operationId!==id||record.goalSha256!==goalSha256))fail('begun-binding-mismatch',id,true);return record;}
 const report=(goal,state,extra={})=>frozen({operationId:goal.operationId,goalSha256:sha(stable(goal)),state,terminal:['applied','conflict','recovered'].includes(state),dispatchValidated:false,durability:'file-flushed-directory-durability-unverified',...extra});
 function matchesGoal(goal,value){
  const end=value.receipt;
  if(!end||end.expectedSha256!==(goal.before?.sha256??null)||end.expectedAclSha256!==(goal.before?.aclSha256??null)||end.desiredAclPolicy!==(goal.before?'preserve-source':'private-current-user')||(end.draftIdentity?.sha256??null)!==(goal.after?.sha256??null)||(end.draftIdentity?.bytes??0)!==(goal.after?.bytes??0))return false;
  // A same-text replacement is still a different approved source. Preserve
  // it, but do not silently call the old preview successfully applied.
  return end.state==='conflict'||equal(end.capturedIdentity,goal.before)&&(!goal.before||!goal.after||end.draftIdentity.aclSha256===goal.before.aclSha256);
 }
 async function inspect(id){
  const {goal,goalSha256}=await load(id),begun=await beginRecord(id,goalSha256);
  const value=await execute({...baseOf(goal),action:'verify',operationId:id});
  if(!begun)return report(goal,value.state==='absent'?'not-started':'unknown');
  const recovery=await read('recovery',id,true);
  if(recovery!==null){
   if(!keys(recovery,['format','schemaVersion','operationId','goalSha256','recoveryOperationId'])||recovery.format!=='tongzhou-windows-config-recovery'||recovery.schemaVersion!==1||recovery.operationId!==id||recovery.goalSha256!==goalSha256||!uuid(recovery.recoveryOperationId)||recovery.recoveryOperationId===id)fail('recovery-binding-mismatch',id,true);
   const child=await execute({...baseOf(goal),action:'verify',operationId:recovery.recoveryOperationId}),context=value.recoveryContext;
   // A source interrupted before capture can use the still-present original
   // as donor. In that case the independent child must retain that EXACT
   // approved inode and ACL; matching text alone is insufficient.
   const sourceBound=context&&(equal(context.capturedIdentity,goal.before)||context.capturedIdentity===null&&equal(child.receipt?.capturedIdentity,goal.before));
   const paired=value.retired&&!value.active&&!value.relatedActive&&!value.capturedChanged&&!child.active&&!child.relatedActive&&child.terminal&&!child.capturedChanged&&!child.draftChanged&&!child.targetChanged&&child.receipt?.state==='applied'&&context&&equal(context,child.recoveryContext)&&value.contextSha256===child.contextSha256&&value.contextRole==='source'&&child.contextRole==='recovery'&&context.originalOperationId===id&&context.recoveryOperationId===recovery.recoveryOperationId&&context.expectedBeforeSha256===(goal.before?.sha256??null)&&context.expectedBeforeAclSha256===(goal.before?.aclSha256??null)&&context.expectedAfterSha256===(goal.after?.sha256??null)&&sourceBound&&(child.receipt.draftIdentity?.sha256??null)===(goal.before?.sha256??null)&&(child.receipt.draftIdentity?.bytes??0)===(goal.before?.bytes??0)&&(!goal.before||child.receipt.draftIdentity?.aclSha256===goal.before.aclSha256);
   return report(goal,paired?'recovered':'unknown',{recoveryOperationId:recovery.recoveryOperationId});
  }
  if(!value.active&&!value.relatedActive&&value.terminal&&!value.capturedChanged&&!value.draftChanged&&!value.retired&&matchesGoal(goal,value))return report(goal,value.targetChanged?'target-changed':value.state);
  return report(goal,'unknown');
 }
 async function prepare(raw){
  const goal=normalize(raw),record={format:'tongzhou-windows-config-intent',schemaVersion:1,goal,goalSha256:sha(stable(goal))};
  const prior=await read('intent',goal.operationId,true);
  if(prior!==null){if(!equal(prior,record))fail('operation-already-bound',goal.operationId,true);return frozen({operationId:goal.operationId,goalSha256:record.goalSha256});}
  try{await writeNew('intent',goal.operationId,record);}
  catch(error){if(error.code!=='EEXIST')throw error;const current=await read('intent',goal.operationId);if(!equal(current,record))fail('operation-already-bound',goal.operationId,true);}
  return frozen({operationId:goal.operationId,goalSha256:record.goalSha256});
 }
 async function apply(id,content){
  const {goal,goalSha256}=await load(id);
  if(content!==null&&typeof content!=='string'||(content===null)!==(goal.after===null)||content!==null&&(content!==content.toWellFormed()||Buffer.byteLength(content)!==goal.after.bytes||sha(content)!==goal.after.sha256))fail('draft-not-approved',id);
  if(await beginRecord(id,goalSha256))fail('operation-already-begun',id,true);
  const snapshot=await execute({...baseOf(goal),action:'snapshot'});
  if(!equal(snapshot.source,goal.before))fail('approved-source-changed',id);
  // An exclusive durable marker is the one-way reservation. A lost response,
  // process restart or duplicate request may inspect it, never run it again.
  try{await writeNew('begun',id,{format:'tongzhou-windows-config-begun',schemaVersion:1,operationId:id,goalSha256});}
  catch(error){if(error.code==='EEXIST')fail('operation-already-begun',id,true);throw error;}
  try{
   await execute({...baseOf(goal),action:'preserve',operationId:id,expectedSha256:goal.before?.sha256??null,expectedAclSha256:goal.before?.aclSha256??null,desiredAclPolicy:goal.before?'preserve-source':'private-current-user',draft:content===null?null:{base64:Buffer.from(content).toString('base64'),sha256:goal.after.sha256,bytes:goal.after.bytes}});
   const result=await inspect(id);if(!['applied','conflict'].includes(result.state))fail('operation-result-unverified',id,true);return result;
  }catch(error){if(error instanceof WindowsConfigurationOperationError)throw error;fail(error instanceof WindowsPreservationError&&!error.unknown?'native-rejected':'operation-result-unverified',id,!(error instanceof WindowsPreservationError&&!error.unknown));}
 }
 async function recover(id,recoveryOperationId){
  if(!uuid(recoveryOperationId)||id===recoveryOperationId)fail('invalid-recovery-id',id);
  const {goal,goalSha256}=await load(id);
  if(!await beginRecord(id,goalSha256))fail('operation-not-begun',id);
  if(await read('recovery',id,true)){const prior=await read('recovery',id);if(prior.recoveryOperationId!==recoveryOperationId)fail('recovery-already-reserved',id,true);const result=await inspect(id);if(result.state!=='recovered')fail('recovery-incomplete-no-replay',id,true);return result;}
  const source=await execute({...baseOf(goal),action:'verify',operationId:id});
  if(source.active||source.relatedActive||source.retired||source.recoveryContext||source.capturedChanged||source.draftChanged)fail('recovery-source-unavailable',id,true);
  if(source.phases['prepared.json']){
   const first=source.phases['prepared.json'];
   if(first.expectedSha256!==(goal.before?.sha256??null)||first.expectedAclSha256!==(goal.before?.aclSha256??null)||(first.draftIdentity?.sha256??null)!==(goal.after?.sha256??null)||(first.draftIdentity?.bytes??0)!==(goal.after?.bytes??0)||first.desiredAclPolicy!==(goal.before?'preserve-source':'private-current-user'))fail('recovery-goal-mismatch',id,true);
  }
  try{await writeNew('recovery',id,{format:'tongzhou-windows-config-recovery',schemaVersion:1,operationId:id,goalSha256,recoveryOperationId});}
  catch(error){if(error.code==='EEXIST')fail('recovery-already-reserved',id,true);throw error;}
  try{
   await execute({...baseOf(goal),action:'recover',operationId:id,recoveryOperationId,expectedBeforeSha256:goal.before?.sha256??null,expectedBeforeAclSha256:goal.before?.aclSha256??null,expectedAfterSha256:goal.after?.sha256??null});
   const result=await inspect(id);if(result.state!=='recovered')fail('recovery-result-unverified',id,true);return result;
  }catch(error){if(error instanceof WindowsConfigurationOperationError)throw error;fail('recovery-result-unverified',id,true);}
 }
 return Object.freeze({prepare,apply,inspect,recover,describe:async id=>frozen(await load(id))});
}
