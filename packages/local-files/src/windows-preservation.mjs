/** Internal Windows transport for the reviewed NTFS component. This is not an
 * execution licence or a public path/command API. The caller persists intent
 * before invoking it and supplies the existing private-storage authority. */
import * as fs from 'node:fs';
import {win32} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {windowsPowerShell51Context,windowsPowerShell51ModulePrelude} from './windows-powershell.mjs';

export const windowsPreservationPins=Object.freeze({
 source:Object.freeze({name:'file-preservation.cs',bytes:64691,sha256:'21d1400e946daef5546acae4b869de05ee7d07ad8af0b0557552e30717191db3'}),
 launcher:Object.freeze({name:'file-preservation.ps1',bytes:3754,sha256:'8365416a9576d778ba25e49313505099e163d652bc02ea84c47799aff0e2fa74'}),
});
// Filled only by the reviewed standalone-client builder. Source-tree callers
// read the same fixed files; no URL, caller-supplied payload or compiler is used.
const inlineWindowsSource='__TZ_WINDOWS_PRESERVATION_SOURCE__';
const inlineWindowsLauncher='__TZ_WINDOWS_PRESERVATION_LAUNCHER__';
const limit=8*1024*1024,outputLimit=1024*1024;
const hash=value=>createHash('sha256').update(value).digest('hex');
const hex=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const uuid=value=>typeof value==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
const nullableHash=value=>value===null||hex(value);
const plain=value=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&Object.getPrototypeOf(value)===Object.prototype;
const keys=(value,expected)=>plain(value)&&Object.keys(value).sort().join(',')===[...expected].sort().join(',');
const equalParent=(a,b)=>a.dev===b.dev&&a.ino===b.ino;
const decimal=(value,max)=>typeof value==='string'&&/^(0|[1-9][0-9]{0,19})$/.test(value)&&BigInt(value)<=max;
const parent=value=>keys(value,['dev','ino'])&&decimal(value.dev,4294967295n)&&decimal(value.ino,18446744073709551615n)&&value.ino!=='0';
const code=value=>typeof value==='string'&&/^[a-z-]{1,80}$/.test(value);
const sid=value=>typeof value==='string'&&value.length<=184&&/^S-1-(?:0|[1-9][0-9]*)(?:-(?:0|[1-9][0-9]*)){1,15}$/.test(value);
const durable='file-flushed-directory-durability-unverified';

export class WindowsPreservationError extends Error {
 constructor(reason,unknown=false,request){
  super(unknown?'Windows文件操作结果待核实；保留原操作与恢复记录，不能重复执行。':'Windows文件保护检查未通过；未自动重试或放宽权限。');
  this.name='WindowsPreservationError';this.code='ERR_WINDOWS_PRESERVATION';this.reason=reason;this.unknown=unknown;
  this.descriptor=Object.freeze({action:request?.action,operationId:request?.operationId,recoveryOperationId:request?.recoveryOperationId,basename:request?.basename});
 }
}
const fail=(reason,unknown=false,request)=>{throw new WindowsPreservationError(reason,unknown,request);};
function component(value){
 if(typeof value!=='string'||!value.length||value.length>240||value!==value.toWellFormed()||value==='.'||value==='..'||/[\\/:*?"<>|\x00-\x1f\x7f]/.test(value)||/[. ]$/.test(value)||/^(?:CON|NUL|PRN|AUX|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(value))return false;
 return true;
}
function localPath(value){
 return typeof value==='string'&&value.length<=240&&/^[A-Za-z]:\\/.test(value)&&value.length>3&&!value.endsWith('\\')&&value.slice(3).split('\\').every(component);
}
function freeze(value){if(value&&typeof value==='object'){for(const child of Object.values(value))freeze(child);Object.freeze(value);}return value;}

const sameBootstrapFile=(a,b)=>['dev','ino','birthtimeNs','ctimeNs','mtimeNs','size','nlink'].every(key=>a[key]===b[key]);
function readPinnedBootstrapFile(path,pin){
 const before=fs.lstatSync(path,{bigint:true});
 if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1n||before.size!==BigInt(pin.bytes))fail('component-preparation-asset-invalid');
 const fd=fs.openSync(path,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0));
 try{
  if(!sameBootstrapFile(before,fs.fstatSync(fd,{bigint:true})))fail('component-preparation-asset-changed');
  const bytes=Buffer.alloc(pin.bytes);let at=0;
  while(at<bytes.length){const count=fs.readSync(fd,bytes,at,bytes.length-at,at);if(!count)fail('component-preparation-asset-changed');at+=count;}
  if(fs.readSync(fd,Buffer.alloc(1),0,1,at)||hash(bytes)!==pin.sha256||!sameBootstrapFile(before,fs.fstatSync(fd,{bigint:true}))||!sameBootstrapFile(before,fs.lstatSync(path,{bigint:true})))fail('component-preparation-asset-changed');
  return bytes;
 }finally{fs.closeSync(fd);}
}
function bootstrapDirectory(path){
 const value=fs.lstatSync(path,{bigint:true});
 if(value.isSymbolicLink()||!value.isDirectory()||fs.realpathSync(path).toLowerCase()!==path.toLowerCase())fail('component-preparation-directory-changed');
 return Object.fromEntries(['dev','ino','birthtimeNs'].map(key=>[key,value[key]]));
}
function assertBootstrapDirectory(path,expected){const actual=bootstrapDirectory(path);if(Object.keys(expected).some(key=>actual[key]!==expected[key]))fail('component-preparation-directory-changed');}
function bootstrapPayload(pin,inline){
 if(inline.startsWith('__TZ_'))return readPinnedBootstrapFile(fileURLToPath(new URL('../../../scripts/distribution/windows/'+pin.name,import.meta.url)),pin);
 const bytes=Buffer.from(inline,'base64');
 if(bytes.length!==pin.bytes||bytes.toString('base64')!==inline||hash(bytes)!==pin.sha256)fail('component-preparation-inline-invalid');
 return bytes;
}

/** Pure location calculation. It neither creates nor trusts an existing file. */
export function windowsPreservationComponentDirectory(storageRoot){
 if(!localPath(storageRoot))fail('component-private-authority-required');
 const pins=Object.values(windowsPreservationPins),directory=win32.join(storageRoot,'windows-component-'+hash(pins.map(pin=>pin.sha256).join(':')).slice(0,32));
 if(!localPath(directory)||pins.some(pin=>!localPath(win32.join(directory,pin.name))))fail('component-preparation-path-too-long');
 return directory;
}
/** Candidate local preparation only: extract two reviewed public assets into
 * a versioned private subdirectory. Never overwrite a changed or partial file,
 * compile/run anything, edit an Agent setting, or grant Windows write dispatch.
 * The supplied root must already exist and pass the caller's NTFS authority. */
export async function prepareWindowsPreservationComponents({storageRoot,checkPrivateStorage}){
 if(process.platform!=='win32')fail('unsupported-platform');
 if(!localPath(storageRoot)||typeof checkPrivateStorage!=='function')fail('component-private-authority-required');
 const pins=Object.values(windowsPreservationPins),payloads=[bootstrapPayload(pins[0],inlineWindowsSource),bootstrapPayload(pins[1],inlineWindowsLauncher)];
 const directory=windowsPreservationComponentDirectory(storageRoot);
 try{
  await checkPrivateStorage(storageRoot,true,false);const root=bootstrapDirectory(storageRoot);
  await checkPrivateStorage(directory,true,true);assertBootstrapDirectory(storageRoot,root);const target=bootstrapDirectory(directory);
  for(let i=0;i<pins.length;i++){
   const pin=pins[i],path=win32.join(directory,pin.name);assertBootstrapDirectory(storageRoot,root);assertBootstrapDirectory(directory,target);
   let fd;
   try{fd=fs.openSync(path,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|(fs.constants.O_NOFOLLOW??0),0o600);fs.writeFileSync(fd,payloads[i]);fs.fsyncSync(fd);}
   catch(error){if(error.code!=='EEXIST'||fd!==undefined)throw error;}
   finally{if(fd!==undefined)fs.closeSync(fd);}
   await checkPrivateStorage(path,false,false);assertBootstrapDirectory(storageRoot,root);assertBootstrapDirectory(directory,target);readPinnedBootstrapFile(path,pin);
  }
  // Recheck both assets after all awaited ACL checks; no partial preparation
  // is presented as ready, and a later status can inspect the same fixed files.
  await checkAssets(directory,checkPrivateStorage);assertBootstrapDirectory(storageRoot,root);assertBootstrapDirectory(directory,target);
  return freeze({state:'prepared',directory,files:pins.map(pin=>({...pin})),bytes:pins.reduce((sum,pin)=>sum+pin.bytes,0),compiled:false,dispatchValidated:false});
 }catch(error){if(error instanceof WindowsPreservationError)throw error;fail('component-preparation-storage-rejected');}
}

/** A validated clone prevents later caller mutations from changing the goal. */
export function validateWindowsPreservationRequest(raw){
 const base=['schemaVersion','action','parentPath','expectedParent','basename'];
 const extra={snapshot:[],inspect:['operationId'],verify:['operationId'],preserve:['operationId','expectedSha256','expectedAclSha256','desiredAclPolicy','draft'],recover:['operationId','recoveryOperationId','expectedBeforeSha256','expectedBeforeAclSha256','expectedAfterSha256']};
 if(!plain(raw)||!Object.hasOwn(extra,raw.action)||!keys(raw,[...base,...extra[raw.action]])||raw.schemaVersion!==1||!localPath(raw.parentPath)||!parent(raw.expectedParent)||!component(raw.basename)||/^\.tongzhou-preserve-/i.test(raw.basename))fail('invalid-request');
 if(raw.action!=='snapshot'&&!uuid(raw.operationId))fail('invalid-operation-id');
 if(raw.action==='preserve'){
  if(!nullableHash(raw.expectedSha256)||!nullableHash(raw.expectedAclSha256)||(raw.expectedSha256===null)!==(raw.expectedAclSha256===null)||raw.desiredAclPolicy!==(raw.expectedSha256===null?'private-current-user':'preserve-source'))fail('invalid-acl-goal');
  if(raw.draft!==null){
   const d=raw.draft;
   if(!keys(d,['base64','sha256','bytes'])||!hex(d.sha256)||!Number.isSafeInteger(d.bytes)||d.bytes<0||d.bytes>limit||typeof d.base64!=='string'||d.base64.length>Math.ceil(limit/3)*4||d.base64.length%4!==0||!/^[A-Za-z0-9+/]*={0,2}$/.test(d.base64))fail('invalid-draft');
   const bytes=Buffer.from(d.base64,'base64');if(bytes.length!==d.bytes||bytes.toString('base64')!==d.base64||hash(bytes)!==d.sha256)fail('draft-digest-mismatch');
  }
 }
 if(raw.action==='recover'&&(!uuid(raw.recoveryOperationId)||raw.recoveryOperationId===raw.operationId||!nullableHash(raw.expectedBeforeSha256)||!nullableHash(raw.expectedBeforeAclSha256)||!nullableHash(raw.expectedAfterSha256)||(raw.expectedBeforeSha256===null)!==(raw.expectedBeforeAclSha256===null)))fail('invalid-recovery-goal');
 return freeze(JSON.parse(JSON.stringify(raw)));
}

function metadata(value){
 return value===null||keys(value,['dev','ino','bytes','sha256','aclSha256','ownerSid','groupSid','readOnly','encrypted'])&&decimal(value.dev,4294967295n)&&decimal(value.ino,18446744073709551615n)&&value.ino!=='0'&&Number.isSafeInteger(value.bytes)&&value.bytes>=0&&value.bytes<=limit&&hex(value.sha256)&&hex(value.aclSha256)&&sid(value.ownerSid)&&sid(value.groupSid)&&typeof value.readOnly==='boolean'&&typeof value.encrypted==='boolean';
}
const receiptKeys=['format','schemaVersion','state','code','nativeErrorCode','phase','operationId','basename','recoveryDirectory','parent','privateArtifactsCreated','originalMutationAttempted','captured','published','restored','capturedIdentity','draftIdentity','expectedSha256','expectedAclSha256','desiredAclPolicy','dispatchValidated','durability'];
function receipt(value,request,operationId=request.operationId??null){
 const snapshot=request.action==='snapshot';
 if(!keys(value,receiptKeys)||value.format!=='tongzhou-windows-preserved-file'||value.schemaVersion!==1||value.dispatchValidated!==false||value.durability!==durable||!code(value.code)||!code(value.phase)||!Number.isSafeInteger(value.nativeErrorCode)||value.nativeErrorCode<0||value.nativeErrorCode>4294967295||!['prepared','captured','applied','conflict','rejected','unknown'].includes(value.state)||value.operationId!==operationId||value.basename!==request.basename||value.recoveryDirectory!==(operationId===null?null:'.tongzhou-preserve-'+operationId)||!parent(value.parent)||!equalParent(value.parent,request.expectedParent)||!metadata(value.capturedIdentity)||!metadata(value.draftIdentity)||!nullableHash(value.expectedSha256)||!nullableHash(value.expectedAclSha256)||(value.expectedSha256===null)!==(value.expectedAclSha256===null)||!(snapshot?value.desiredAclPolicy===null:['preserve-source','private-current-user','restore-captured'].includes(value.desiredAclPolicy)))fail('response-binding-mismatch',true,request);
 for(const field of ['privateArtifactsCreated','originalMutationAttempted','captured','published','restored'])if(typeof value[field]!=='boolean')fail('response-flags-invalid',true,request);
 if(value.captured&&!value.capturedIdentity||value.restored&&!value.captured||value.published&&!value.draftIdentity||value.restored&&value.published||value.captured&&!value.originalMutationAttempted)fail('response-flags-inconsistent',true,request);
 if(value.state==='applied'&&(value.phase!=='complete'||value.nativeErrorCode!==0||!value.privateArtifactsCreated||value.restored||value.published!==!!value.draftIdentity||value.published&&!value.originalMutationAttempted||value.code!==(value.published?'published':'deleted')||value.captured!==(value.expectedSha256!==null)||value.captured&&(value.capturedIdentity.sha256!==value.expectedSha256||value.capturedIdentity.aclSha256!==value.expectedAclSha256)))fail('response-success-inconsistent',true,request);
 for(const file of [value.capturedIdentity,value.draftIdentity])if(file&&file.dev!==request.expectedParent.dev)fail('response-volume-mismatch',true,request);
 if(value.state==='conflict'&&(value.phase!=='conflict'||value.published||value.nativeErrorCode!==0))fail('response-conflict-inconsistent',true,request);
 return value;
}
function intentMatches(value,request){
 if(value.expectedSha256!==request.expectedSha256||value.expectedAclSha256!==request.expectedAclSha256||value.desiredAclPolicy!==request.desiredAclPolicy||!!value.draftIdentity!==!!request.draft||request.draft&&(value.draftIdentity.sha256!==request.draft.sha256||value.draftIdentity.bytes!==request.draft.bytes)||value.draftIdentity&&value.expectedAclSha256!==null&&value.draftIdentity.aclSha256!==value.expectedAclSha256)fail('response-intent-mismatch',true,request);
}
const phaseNames=['prepared.json','captured.json','complete.json','conflict.json'];
const sameMetadata=(a,b)=>a===null||b===null?a===b:['dev','ino','bytes','sha256','aclSha256','ownerSid','groupSid','readOnly','encrypted'].every(key=>a[key]===b[key]);
function phaseHashes(value){return keys(value,phaseNames)&&phaseNames.every(name=>nullableHash(value[name]));}
function verificationContext(value,request,role){
 if(!keys(value,['format','schemaVersion','originalOperationId','recoveryOperationId','basename','parent','expectedBeforeSha256','expectedBeforeAclSha256','expectedAfterSha256','phaseHashes','capturedIdentity','childExpectedSha256','childExpectedAclSha256'])||value.format!=='tongzhou-windows-preservation-recovery'||value.schemaVersion!==1||!uuid(value.originalOperationId)||!uuid(value.recoveryOperationId)||value.originalOperationId===value.recoveryOperationId||value[role==='source'?'originalOperationId':'recoveryOperationId']!==request.operationId||value.basename!==request.basename||!parent(value.parent)||!equalParent(value.parent,request.expectedParent)||!phaseHashes(value.phaseHashes)||!metadata(value.capturedIdentity))fail('verification-context-binding-mismatch',true,request);
 for(const key of ['expectedBeforeSha256','expectedBeforeAclSha256','expectedAfterSha256','childExpectedSha256','childExpectedAclSha256'])if(!nullableHash(value[key]))fail('verification-context-goal-invalid',true,request);
 if((value.expectedBeforeSha256===null)!==(value.expectedBeforeAclSha256===null)||(value.childExpectedSha256===null)!==(value.childExpectedAclSha256===null)||value.capturedIdentity&&(value.capturedIdentity.dev!==request.expectedParent.dev||value.capturedIdentity.sha256!==value.expectedBeforeSha256||value.capturedIdentity.aclSha256!==value.expectedBeforeAclSha256||value.capturedIdentity.readOnly||value.capturedIdentity.encrypted))fail('verification-context-goal-mismatch',true,request);
 return value;
}
/** A verified, inactive graph is a point-in-time operation observation. It is
 * neither a write licence nor a directory/power-loss durability assertion. */
function verifiedResponse(raw,request){
 const fields=['format','schemaVersion','state','reason','operationId','basename','parent','terminal','active','relatedActive','retired','phaseHashes','phases','receipt','capturedFile','draftFile','targetFile','capturedChanged','draftChanged','targetChanged','recoveryContext','contextSha256','contextRole','dispatchValidated','durability'];
 if(!keys(raw,fields)||raw.format!=='tongzhou-windows-preservation-verification'||raw.schemaVersion!==1||raw.operationId!==request.operationId||raw.basename!==request.basename||!parent(raw.parent)||!equalParent(raw.parent,request.expectedParent)||raw.dispatchValidated!==false||raw.durability!==durable||!code(raw.reason)||!['absent','active','incomplete','applied','conflict','retired'].includes(raw.state)||!phaseHashes(raw.phaseHashes)||!plain(raw.phases)||Object.keys(raw.phases).some(name=>!phaseNames.includes(name))||!nullableHash(raw.contextSha256)||![null,'source','recovery'].includes(raw.contextRole))fail('verification-binding-mismatch',true,request);
 for(const key of ['terminal','active','relatedActive','retired','capturedChanged','draftChanged','targetChanged'])if(typeof raw[key]!=='boolean')fail('verification-flags-invalid',true,request);
 for(const key of ['capturedFile','draftFile','targetFile'])if(!metadata(raw[key])||raw[key]&&raw[key].dev!==request.expectedParent.dev)fail('verification-file-invalid',true,request);
 const noEvidence=Object.keys(raw.phases).length===0&&phaseNames.every(name=>raw.phaseHashes[name]===null)&&raw.receipt===null&&['capturedFile','draftFile','targetFile','recoveryContext','contextSha256','contextRole'].every(key=>raw[key]===null)&&!raw.terminal&&!raw.retired&&!raw.capturedChanged&&!raw.draftChanged&&!raw.targetChanged;
 const early={absent:'operation-not-created',active:'operation-active'};
 if(raw.state in early){if(!noEvidence||raw.reason!==early[raw.state]||raw.active!==(raw.state==='active')||raw.relatedActive)fail('verification-early-inconsistent',true,request);return freeze(raw);}
 const stopped=['missing-activity-lock','activity-marker-incomplete','recovery-binding-incomplete','related-operation-active','related-activity-lock-missing'];
 if(stopped.includes(raw.reason)){if(raw.state!=='incomplete'||!noEvidence||raw.active||raw.relatedActive!==(raw.reason==='related-operation-active'))fail('verification-incomplete-inconsistent',true,request);return freeze(raw);}
 if(raw.active||raw.relatedActive)fail('verification-graph-active',true,request);
 const phases=raw.phases;
 for(const name of phaseNames){
  if(Object.hasOwn(phases,name)!==(raw.phaseHashes[name]!==null))fail('verification-phase-hash-mismatch',true,request);
  if(!Object.hasOwn(phases,name))continue;
  const value=receipt(phases[name],request),expected={'prepared.json':['prepared','prepare'],'captured.json':['captured','capture'],'complete.json':['applied','complete'],'conflict.json':['conflict','conflict']}[name];
  if(value.state!==expected[0]||value.phase!==expected[1]||!value.privateArtifactsCreated)fail('verification-phase-mismatch',true,request);
 }
 const first=phases['prepared.json'],capture=phases['captured.json'],end=phases['complete.json']??phases['conflict.json']??null;
 if(phases['complete.json']&&phases['conflict.json']||!first&&Object.keys(phases).length||JSON.stringify(raw.receipt)!==JSON.stringify(end))fail('verification-graph-incomplete',true,request);
 if(first){
  if(first.code!=='draft-file-flushed'||first.originalMutationAttempted||first.captured||first.published||first.restored)fail('verification-prepared-invalid',true,request);
  for(const phase of Object.values(phases)){
   for(const key of ['expectedSha256','expectedAclSha256','desiredAclPolicy'])if(phase[key]!==first[key])fail('verification-phase-goal-changed',true,request);
   if(!sameMetadata(phase.draftIdentity,first.draftIdentity))fail('verification-phase-draft-changed',true,request);
  }
 }
 if(capture&&(capture.code!=='actual-source-captured'||capture.published||capture.restored||capture.originalMutationAttempted!==capture.captured))fail('verification-capture-invalid',true,request);
 if(end&&(!capture||!sameMetadata(end.capturedIdentity,capture.capturedIdentity)||end.captured!==capture.captured||end.state==='conflict'&&!['expected-source-conflict','new-occupant-retained'].includes(end.code)))fail('verification-terminal-invalid',true,request);
 let context=null;
 if(raw.recoveryContext!==null){if(!raw.contextRole||!hex(raw.contextSha256))fail('verification-context-missing',true,request);context=verificationContext(raw.recoveryContext,request,raw.contextRole);}
 else if(raw.contextRole!==null||raw.contextSha256!==null)fail('verification-context-missing',true,request);
 if(raw.retired!==(raw.contextRole==='source'))fail('verification-retirement-mismatch',true,request);
 if(context){
  if(raw.contextRole==='source'){
   if(phaseNames.some(name=>context.phaseHashes[name]!==raw.phaseHashes[name])||first&&(first.expectedSha256!==context.expectedBeforeSha256||first.expectedAclSha256!==context.expectedBeforeAclSha256||(first.draftIdentity?.sha256??null)!==context.expectedAfterSha256||first.desiredAclPolicy==='restore-captured')||!sameMetadata(context.capturedIdentity,raw.capturedFile))fail('verification-source-binding-mismatch',true,request);
  }else if(first){
   const policy=context.expectedBeforeSha256!==null?'restore-captured':context.childExpectedSha256===null?'private-current-user':'preserve-source';
   if(first.expectedSha256!==context.childExpectedSha256||first.expectedAclSha256!==context.childExpectedAclSha256||(first.draftIdentity?.sha256??null)!==context.expectedBeforeSha256||context.expectedBeforeSha256!==null&&first.draftIdentity?.aclSha256!==context.expectedBeforeAclSha256||first.desiredAclPolicy!==policy)fail('verification-recovery-binding-mismatch',true,request);
  }
 }else if(first?.desiredAclPolicy==='restore-captured')fail('verification-recovery-context-missing',true,request);
 const expectedCapture=raw.retired?context.capturedIdentity:end?(end.captured&&!end.restored?end.capturedIdentity:null):capture?.capturedIdentity??null;
 const capturedChanged=!sameMetadata(expectedCapture,raw.capturedFile),draftRetained=!!(first?.draftIdentity&&(!end||!end.published));
 const draftChanged=draftRetained?!sameMetadata(first.draftIdentity,raw.draftFile):raw.draftFile!==null;
 const targetChanged=!!end&&(end.published?!sameMetadata(end.draftIdentity,raw.targetFile):end.state==='applied'?raw.targetFile!==null:false);
 const terminal=!!end&&!capturedChanged&&!draftChanged&&!raw.retired;
 const reason=capturedChanged?'captured-file-changed':draftChanged?'draft-file-changed':raw.retired?'source-permanently-sealed':!end?'no-terminal-checkpoint':targetChanged?'target-changed':'terminal-observed';
 if(raw.capturedChanged!==capturedChanged||raw.draftChanged!==draftChanged||raw.targetChanged!==targetChanged||raw.terminal!==terminal||raw.state!==(raw.retired?'retired':terminal?end.state:'incomplete')||raw.reason!==reason)fail('verification-outcome-mismatch',true,request);
 return freeze(raw);
}

/** Checks observations, not a licence to execute or proof of crash durability.
 * Inspect deliberately retains terminal:false, even with a complete receipt. */
export function validateWindowsPreservationResponse(raw,input){
 const request=validateWindowsPreservationRequest(input);
 if(!plain(raw))fail('invalid-response',true,request);
 if(keys(raw,['format','schemaVersion','state','code','dispatchValidated'])&&raw.format==='tongzhou-windows-preserved-file'&&raw.schemaVersion===1&&raw.dispatchValidated===false){
  if(raw.state==='rejected'&&['powershell-host-unavailable','launcher-host-unavailable'].includes(raw.code))fail(raw.code,false,request);
  if(raw.state==='unknown'&&['powershell-result-unverified','launcher-result-unverified'].includes(raw.code))fail(raw.code,true,request);
  fail('invalid-response',true,request);
 }
 if(raw.format==='tongzhou-windows-preserved-file'){
  // Before Request returns, the core cannot include a trusted Context. It is
  // safe to report a pre-mutation rejection, never to accept a partial success.
  if(raw.state==='rejected'&&keys(raw,receiptKeys)&&raw.schemaVersion===1&&raw.dispatchValidated===false&&raw.durability===durable&&code(raw.code)&&raw.phase==='validate'&&raw.operationId===null&&raw.basename===null&&raw.recoveryDirectory===null&&raw.parent===null&&raw.capturedIdentity===null&&raw.draftIdentity===null&&raw.expectedSha256===null&&raw.expectedAclSha256===null&&raw.desiredAclPolicy===null&&Number.isSafeInteger(raw.nativeErrorCode)&&raw.nativeErrorCode>=0&&raw.nativeErrorCode<=4294967295&&['privateArtifactsCreated','originalMutationAttempted','captured','published','restored'].every(k=>raw[k]===false))fail(raw.code,false,request);
  const value=receipt(raw,request);
  if(value.state==='rejected'||value.state==='unknown'){
   if(value.state==='rejected'&&value.originalMutationAttempted)fail('rejection-after-mutation',true,request);
   fail(value.code,value.state==='unknown',request);
  }
  if(request.action!=='preserve'||!['applied','conflict'].includes(value.state))fail('unexpected-response-action',true,request);
  intentMatches(value,request);return freeze(value);
 }
 if(request.action==='snapshot'){
  if(!keys(raw,['format','schemaVersion','parent','basename','source','dispatchValidated'])||raw.format!=='tongzhou-windows-preservation-snapshot'||raw.schemaVersion!==1||raw.dispatchValidated!==false||!parent(raw.parent)||!equalParent(raw.parent,request.expectedParent)||raw.basename!==request.basename||!metadata(raw.source)||raw.source&&raw.source.dev!==raw.parent.dev)fail('snapshot-binding-mismatch',true,request);
  return freeze(raw);
 }
 if(request.action==='inspect'){
  const base=['format','schemaVersion','state','operationId','terminal','active','dispatchValidated'];
  if(raw.format!=='tongzhou-windows-preservation-inspection'||raw.schemaVersion!==1||raw.operationId!==request.operationId||raw.terminal!==false||raw.dispatchValidated!==false||typeof raw.active!=='boolean')fail('inspection-binding-mismatch',true,request);
  if(raw.state==='absent'){if(!keys(raw,base)||raw.active)fail('inspection-absent-inconsistent',true,request);return freeze(raw);}
  if(!keys(raw,[...base,'terminalCheckpointPresent','prepared','captured','receipt','capturedFile','draftFile','targetFile'])||raw.state!==(raw.active?'active':'unverified-observed')||typeof raw.terminalCheckpointPresent!=='boolean'||!metadata(raw.capturedFile)||!metadata(raw.draftFile)||!metadata(raw.targetFile))fail('inspection-invalid',true,request);
  for(const [field,state,phase] of [['prepared','prepared','prepare'],['captured','captured','capture']])if(raw[field]!==null){const phaseReceipt=receipt(raw[field],request);if(phaseReceipt.state!==state||phaseReceipt.phase!==phase)fail('inspection-phase-mismatch',true,request);}
  if(raw.receipt!==null){const end=receipt(raw.receipt,request);if(!['applied','conflict'].includes(end.state))fail('inspection-terminal-invalid',true,request);}
  if(raw.terminalCheckpointPresent!==!!raw.receipt)fail('inspection-terminal-inconsistent',true,request);
  const phases=[raw.prepared,raw.captured,raw.receipt].filter(Boolean);
  if(phases.length)for(const phase of phases)for(const k of ['expectedSha256','expectedAclSha256','desiredAclPolicy'])if(phase[k]!==phases[0][k])fail('inspection-goal-changed',true,request);
  return freeze(raw);
 }
 if(request.action==='verify')return verifiedResponse(raw,request);
 if(request.action==='recover'){
  if(!keys(raw,['format','schemaVersion','state','originalOperationId','recoveryOperationId','contextSha256','duplicate','receipt','dispatchValidated','durability'])||raw.format!=='tongzhou-windows-recovered-file'||raw.schemaVersion!==1||raw.dispatchValidated!==false||raw.durability!==durable||raw.originalOperationId!==request.operationId||raw.recoveryOperationId!==request.recoveryOperationId||!hex(raw.contextSha256)||typeof raw.duplicate!=='boolean')fail('recovery-binding-mismatch',true,request);
  const end=receipt(raw.receipt,request,request.recoveryOperationId);
  if(!['applied','conflict'].includes(end.state)||raw.state!==(end.state==='applied'?'recovered':'conflict')||!(end.expectedSha256===null||end.expectedSha256===request.expectedBeforeSha256||end.expectedSha256===request.expectedAfterSha256)||!!end.draftIdentity!==(request.expectedBeforeSha256!==null)||end.draftIdentity&&(end.draftIdentity.sha256!==request.expectedBeforeSha256||end.draftIdentity.aclSha256!==request.expectedBeforeAclSha256))fail('recovery-goal-mismatch',true,request);
  return freeze(raw);
 }
 fail('unexpected-response-action',true,request);
}

/** Hold a read-only, hash-checked .ps1 stream while invoking that exact file.
 * File invocation keeps the user's execution policy; no encoded script,
 * execution-policy override, profile, arbitrary command, or download. */
export function windowsPreservationLauncherProgram(scriptPath){
 if(!localPath(scriptPath)||win32.basename(scriptPath)!==windowsPreservationPins.launcher.name)fail('invalid-launcher-path');
 const quoted="'"+scriptPath.replaceAll("'","''")+"'";
 return String.raw`${windowsPowerShell51ModulePrelude}
$ErrorActionPreference = 'Stop'
$invoked = $false
$held = $null
try {
 if ($PSVersionTable.PSEdition -ne 'Desktop' -or $PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1 -or $ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') { throw 'host' }
 if (([IO.File]::GetAttributes(${quoted}) -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'reparse' }
 $held = [IO.File]::Open(${quoted}, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
 if ($held.Length -ne ${windowsPreservationPins.launcher.bytes}) { throw 'length' }
 $digest = [Security.Cryptography.SHA256]::Create()
 try { $actual = [BitConverter]::ToString($digest.ComputeHash($held)).Replace('-', '').ToLowerInvariant() } finally { $digest.Dispose() }
 if ($actual -ne '${windowsPreservationPins.launcher.sha256}') { throw 'digest' }
 $invoked = $true
 & ${quoted}
 exit $LASTEXITCODE
} catch {
 if ($invoked) { [Console]::Out.WriteLine('{"format":"tongzhou-windows-preserved-file","schemaVersion":1,"state":"unknown","code":"launcher-result-unverified","dispatchValidated":false}') }
 else { [Console]::Out.WriteLine('{"format":"tongzhou-windows-preserved-file","schemaVersion":1,"state":"rejected","code":"launcher-host-unavailable","dispatchValidated":false}') }
 exit 1
} finally { if ($null -ne $held) { $held.Dispose() } }
`;
}

async function checkAssets(directory,authority){
 if(!localPath(directory)||typeof authority!=='function')fail('component-private-authority-required');
 await authority(directory,true);
 const root=fs.lstatSync(directory,{bigint:true});if(root.isSymbolicLink()||!root.isDirectory()||fs.realpathSync(directory).toLowerCase()!==directory.toLowerCase())fail('component-directory-changed');
 for(const pin of Object.values(windowsPreservationPins)){
  const path=win32.join(directory,pin.name);await authority(path,false);
  const before=fs.lstatSync(path,{bigint:true});if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1n||before.size!==BigInt(pin.bytes))fail('component-identity-mismatch');
  let fd;try{fd=fs.openSync(path,fs.constants.O_RDONLY);const opened=fs.fstatSync(fd,{bigint:true});if(opened.dev!==before.dev||opened.ino!==before.ino||opened.birthtimeNs!==before.birthtimeNs||opened.size!==before.size||hash(fs.readFileSync(fd))!==pin.sha256)fail('component-digest-mismatch');}
  finally{if(fd!==undefined)fs.closeSync(fd);}
  const after=fs.lstatSync(path,{bigint:true});if(after.dev!==before.dev||after.ino!==before.ino||after.birthtimeNs!==before.birthtimeNs||after.size!==before.size||after.isSymbolicLink())fail('component-changed');
 }
 const after=fs.lstatSync(directory,{bigint:true});if(after.dev!==root.dev||after.ino!==root.ino||after.birthtimeNs!==root.birthtimeNs||after.isSymbolicLink())fail('component-directory-changed');
 return {dev:root.dev,ino:root.ino,birthtimeNs:root.birthtimeNs};
}
function childEnvironment(){
 // The component needs no Agent key, provider settings, proxy or caller PATH.
 const selected={};for(const name of ['SYSTEMROOT','WINDIR','TEMP','TMP']){const item=Object.entries(process.env).find(([key])=>key.toUpperCase()===name);if(item)selected[name]=item[1];}
 const context=windowsPowerShell51Context(selected);
 if(!localPath(win32.dirname(context.binary)))fail('invalid-system-powershell-path');
 context.env.PATH=win32.dirname(context.binary)+';'+win32.join(win32.dirname(win32.dirname(win32.dirname(win32.dirname(context.binary)))),'System32');
 return context;
}
async function invoke(request,directory,authority){
 let root,context;try{root=await checkAssets(directory,authority);context=childEnvironment();}catch(error){if(error instanceof WindowsPreservationError)throw error;fail(storageFailure(error,'precheck'),false,request);}
 const {binary,env}=context;
 const program=windowsPreservationLauncherProgram(win32.join(directory,windowsPreservationPins.launcher.name));
 const raw=await new Promise((resolve,reject)=>{
  let child,started=false,outputBytes=0,overflow=false,stdinFailed=false,processFailed=false;const chunks=[];
  try{child=spawn(binary,['-NoLogo','-NoProfile','-NonInteractive','-Command',program],{env,stdio:['pipe','pipe','pipe'],windowsHide:true,shell:false});}
  catch{reject(new WindowsPreservationError('component-not-started',false,request));return;}
  child.once('spawn',()=>{started=true;});
  child.on('error',()=>{processFailed=true;});
  child.stdout.on('error',()=>{processFailed=true;});
  child.stdout.on('data',chunk=>{outputBytes+=chunk.length;if(outputBytes>outputLimit){overflow=true;chunks.length=0;}else if(!overflow)chunks.push(chunk);});
  // Drain without retaining private compiler/PowerShell errors. Do not kill a
  // writer for output overflow, a UI timeout, cancellation or a lost response.
  child.stderr.on('data',()=>{});
  child.stderr.on('error',()=>{processFailed=true;});
  child.stdin.on('error',()=>{stdinFailed=true;});
  child.once('close',(status,signal)=>{
   if(!started){reject(new WindowsPreservationError('component-not-started',false,request));return;}
   if(processFailed||stdinFailed||overflow||signal!==null){reject(new WindowsPreservationError('component-result-unverified',true,request));return;}
   let value;try{const text=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)).replace(/^\uFEFF/,'');value=JSON.parse(text);}catch{reject(new WindowsPreservationError('component-response-invalid',true,request));return;}
   try{const parsed=validateWindowsPreservationResponse(value,request);if(status!==0)fail('component-exit-unverified',true,request);resolve(parsed);}catch(error){reject(error);}
  });
  try{child.stdin.end(JSON.stringify(request));}catch{stdinFailed=true;}
 });
 try{const after=await checkAssets(directory,authority);if(after.dev!==root.dev||after.ino!==root.ino||after.birthtimeNs!==root.birthtimeNs)fail('component-directory-changed',true,request);}
 catch(error){fail(storageFailure(error,'postcheck'),true,request);}
 return raw;
}

// Only fixed diagnostic identifiers may cross this boundary. Do not return a
// callback's message, path, ACL, request, stderr or arbitrary error properties.
function storageFailure(error,stage){
 const code=error?.diagnosticCode;
 switch(code){
  case 'TZ_WINDOWS_STORAGE_TIMEOUT':return 'component-'+stage+'-storage-timeout';
  case 'TZ_WINDOWS_STORAGE_OUTPUT_LIMIT':return 'component-'+stage+'-storage-output-limit';
  case 'TZ_WINDOWS_STORAGE_HOST_UNAVAILABLE':return 'component-'+stage+'-storage-host-unavailable';
  case 'TZ_WINDOWS_STORAGE_INTERRUPTED':return 'component-'+stage+'-storage-interrupted';
  case 'TZ_WINDOWS_STORAGE_CHECK_REJECTED':return 'component-'+stage+'-storage-check-rejected';
  case 'TZ_WINDOWS_STORAGE_RESPONSE_INVALID':return 'component-'+stage+'-storage-response-invalid';
  case 'TZ_WINDOWS_STORAGE_PERMISSION_REJECTED':return 'component-'+stage+'-storage-permission-rejected';
  default:return stage==='precheck'?'component-precheck-rejected':'component-postcheck-unverified';
 }
}

/** Not exposed through HTTP or configuration data. A trusted device/client
 * controller supplies private-storage checking, never an Agent-provided path
 * or callback. No assets are downloaded or overwritten by this transport. */
export function createWindowsPreservationClient({componentDirectory=win32.dirname(fileURLToPath(new URL('../../../scripts/distribution/windows/file-preservation.ps1',import.meta.url))),checkPrivateStorage}={}){
 if(process.platform!=='win32')fail('unsupported-platform');
 if(typeof checkPrivateStorage!=='function')fail('component-private-authority-required');
 return Object.freeze({execute:input=>invoke(validateWindowsPreservationRequest(input),componentDirectory,checkPrivateStorage)});
}
