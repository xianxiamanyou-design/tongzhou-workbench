/** Fixed native, dirfd-bound preservation. Receipts are diagnostics, never a
 * permission or a reason to replay an incomplete operation. */
import fs from 'node:fs';
import cp from 'node:child_process';
import {createHash} from 'node:crypto';
import {homedir} from 'node:os';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
const inlineBinary='__TZ_FILE_PRESERVATION_BINARY__';
const sourcePin={bytes:26145,sha256:'a7cda2baea01ea6a05bf902bd71c23a5657ea83b68dd0499289a28a779507bd6'};
const binaryPin={bytes:135040,sha256:'b668c85186260d48f8427f2100056aa2d4ee4b83cc5ed330a7013f065116fc3d'};
export const filePreservationHelperPin=Object.freeze({sha256:binaryPin.sha256,bytes:binaryPin.bytes,sourceSha256:sourcePin.sha256,sourceBytes:sourcePin.bytes});
export const filePreservationHelperPins=Object.freeze({sourceSha256:sourcePin.sha256,sourceBytes:sourcePin.bytes,helperSha256:binaryPin.sha256,helperBytes:binaryPin.bytes});
const maximum=8*1024*1024;
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const hex=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const uuid=value=>typeof value==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);
const decimal=value=>typeof value==='string'&&/^(0|[1-9][0-9]*)$/.test(value);
const same=(a,b,dir=false)=>(dir?['dev','ino','uid','gid','mode','birthtimeNs']:['dev','ino','uid','gid','mode','size','nlink','birthtimeNs','ctimeNs','mtimeNs']).every(k=>a[k]===b[k]);
const descriptor=request=>Object.freeze({operationId:request.operationId,basename:request.basename,recoveryDirectory:'.tongzhou-preserve-'+request.operationId});
export class PreservedFileError extends Error{
 constructor(reason,unknown,request,closed=false){super('文件保存未完成；已保留现场，请核对恢复资料');this.name='PreservedFileError';this.code='ERR_PRESERVED_FILE';this.reason=reason;this.unknown=unknown;this.closed=closed;this.descriptor=descriptor(request);}
}
const fail=(reason,unknown,request,closed=false)=>{throw new PreservedFileError(reason,unknown,request,closed);};
function requestBase(raw){
 const r=Object.freeze({...raw});
 if(process.platform!=='darwin'||!process.getuid||process.getuid()!==process.geteuid())fail('unsupported-platform',false,r);
 if(!Number.isSafeInteger(r.parentFd)||r.parentFd<0||typeof r.basename!=='string'||!r.basename||Buffer.byteLength(r.basename)>240||/[/\\\x00-\x1f\x7f]/.test(r.basename)||['.','..'].includes(r.basename)||r.basename.startsWith('.tongzhou-preserve-')||!uuid(r.operationId))fail('invalid-request',false,r);
 const p=fs.fstatSync(r.parentFd,{bigint:true});if(!p.isDirectory()||p.uid!==BigInt(process.getuid())||(p.mode&0o7022n)!==0n)fail('unsafe-parent',false,r);
 return {r,p};
}
function bytes(fd,before,limit){
 if(before.size>BigInt(limit)||before.size<0n)throw Error('size');
 const out=Buffer.alloc(Number(before.size));let at=0;while(at<out.length){const n=fs.readSync(fd,out,at,out.length-at,at);if(!n)throw Error('short-read');at+=n;}
 const extra=Buffer.alloc(1);if(fs.readSync(fd,extra,0,1,at)||!same(before,fs.fstatSync(fd,{bigint:true})))throw Error('changed');return out;
}
function pinned(path,pin,executable=false){
 const before=fs.lstatSync(path,{bigint:true});
 if(!before.isFile()||before.isSymbolicLink()||before.uid!==BigInt(process.getuid())||before.nlink!==1n||(before.mode&0o7022n)!==0n||before.size!==BigInt(pin.bytes)||executable&&(before.mode&0o111n)===0n||fs.realpathSync(path)!==path)throw Error('unsafe-native-asset');
 for(let at=dirname(path);;at=dirname(at)){const info=fs.lstatSync(at);if(!info.isDirectory()||info.isSymbolicLink()||(info.mode&0o022)||fs.realpathSync(at)!==at)throw Error('unsafe-native-parent');if(at===dirname(at))break;}
 const fd=fs.openSync(path,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);try{if(!same(before,fs.fstatSync(fd,{bigint:true}))||sha(bytes(fd,before,pin.bytes))!==pin.sha256||!same(before,fs.lstatSync(path,{bigint:true})))throw Error('native-asset-changed');}finally{fs.closeSync(fd);}return before;
}
function helper(){
 if(inlineBinary.startsWith('__TZ_')){
  const binary=fileURLToPath(new URL('../../../scripts/distribution/mac/preserve-file.bin',import.meta.url)),source=fileURLToPath(new URL('../../../scripts/distribution/mac/preserve-file.c',import.meta.url));
  return {path:binary,binary:pinned(binary,binaryPin,true),source:pinned(source,sourcePin),sourcePath:source};
 }
 const content=Buffer.from(inlineBinary,'base64');if(content.length!==binaryPin.bytes||sha(content)!==binaryPin.sha256)throw Error('inline-native-pin');
 const root=join(homedir(),'.tongzhou-file-preservation');try{fs.mkdirSync(root,{mode:0o700});}catch(e){if(e.code!=='EEXIST')throw e;}
 const s=fs.lstatSync(root);if(!s.isDirectory()||s.isSymbolicLink()||s.uid!==process.getuid()||(s.mode&0o777)!==0o700||fs.realpathSync(root)!==root)throw Error('private-native-root');
 const path=join(root,'native-'+binaryPin.sha256+'.bin');
 let fd;try{fd=fs.openSync(path,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o700);fs.writeFileSync(fd,content);fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;const directory=fs.openSync(root,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);try{fs.fsyncSync(directory);}finally{fs.closeSync(directory);}}
 catch(e){if(fd!==undefined)fs.closeSync(fd);if(e.code!=='EEXIST')throw e;}
 return {path,binary:pinned(path,binaryPin,true)};
}
function unchanged(h){return same(h.binary,pinned(h.path,binaryPin,true))&&(!h.source||same(h.source,pinned(h.sourcePath,sourcePin)));}
function invoke(r,p,args,draftFd,inspection=false){
 let h;try{h=helper();}catch{fail('native-helper-unavailable',false,r);}
 let answer;try{answer=cp.spawnSync(h.path,args,{cwd:dirname(h.path),shell:false,env:{PATH:'/usr/bin:/bin',LANG:'C'},stdio:['ignore','pipe','pipe',r.parentFd,draftFd??'ignore'],maxBuffer:inspection?36*1024*1024:8192});}
 catch{fail('native-start-unproven',true,r);}
 // No timeout is used: a sync operation must not return while its helper may
 // still be mutating. No retry, signal or Node rename fallback exists.
 const closed=Number.isInteger(answer.status)||typeof answer.signal==='string';
 if(answer.error||answer.signal||answer.status===null)fail('native-exit-unproven',true,r,closed);
 let result;try{if(!unchanged(h)||!same(p,fs.fstatSync(r.parentFd,{bigint:true}),true))throw Error('changed');result=JSON.parse(answer.stdout.toString('utf8'));}catch{fail('native-result-unproven',true,r,closed);}
 if(answer.status!==0)fail(result?.code??'native-rejected',result?.state!=='rejected',r,closed);
 return result;
}
const receiptKeys=['format','schemaVersion','state','code','phase','operationId','basename','recoveryDirectory','captured','published','restored','parent','expectedSha256','draftSha256','draftBytes','expectedMode','desiredMode','capturedIdentity'];
function parseReceipt(value,r,p){
 if(!value||Object.keys(value).length!==receiptKeys.length||receiptKeys.some(k=>!Object.hasOwn(value,k))||value.format!=='tongzhou-preserved-file'||value.schemaVersion!==1||value.operationId!==r.operationId||value.basename!==r.basename||value.recoveryDirectory!==descriptor(r).recoveryDirectory||typeof value.code!=='string'||!/^[a-z-]{1,80}$/.test(value.code)||!['prepared','captured','applied','conflict'].includes(value.state)||!['prepare','capture','complete','conflict'].includes(value.phase)||['captured','published','restored'].some(k=>typeof value[k]!=='boolean')||value.parent?.dev!==p.dev.toString()||value.parent?.ino!==p.ino.toString()||!(value.expectedSha256===null||hex(value.expectedSha256))||!(value.draftSha256===null||hex(value.draftSha256))||!Number.isSafeInteger(value.draftBytes)||value.draftBytes<0||value.draftBytes>maximum||!(value.expectedMode===null||Number.isInteger(value.expectedMode)&&value.expectedMode>=0&&value.expectedMode<=0o777)||!Number.isInteger(value.desiredMode)||value.desiredMode<0||value.desiredMode>0o777)fail('native-receipt-invalid',true,r);
 const c=value.capturedIdentity;if(value.captured!==!!c||c&&(!decimal(c.dev)||!decimal(c.ino)||!Number.isSafeInteger(c.size)||!Number.isInteger(c.mode)||!(c.sha256===''||hex(c.sha256))))fail('native-captured-identity-invalid',true,r);
 return value;
}
export function inspectPreservedFileHelperSync(){if(process.platform!=='darwin')throw new PreservedFileError('unsupported-platform',false,{});const h=helper();if(!unchanged(h))throw Error('native-changed');return Object.freeze({sourceSha256:sourcePin.sha256,sourceBytes:sourcePin.bytes,helperSha256:binaryPin.sha256,helperBytes:binaryPin.bytes});}
export function preserveFileSync(raw){
 const {r,p}=requestBase(raw),hasDraft=r.draftFd!==undefined;
 if(!(r.expectedSha256===null||hex(r.expectedSha256))||['expectedMode','desiredMode'].some(k=>r[k]!==undefined&&(!Number.isInteger(r[k])||r[k]<0||r[k]>0o777||(r[k]&0o002))))fail('invalid-expected-file',false,r);
 let draft;
 if(hasDraft){if(!Number.isSafeInteger(r.draftFd)||r.draftFd<0||r.draftFd===r.parentFd||!hex(r.draftSha256)||!Number.isSafeInteger(r.draftBytes)||r.draftBytes<0||r.draftBytes>maximum)fail('invalid-draft',false,r);
  draft=fs.fstatSync(r.draftFd,{bigint:true});if(!draft.isFile()||draft.uid!==BigInt(process.getuid())||draft.nlink!==1n||(draft.mode&0o7777n)!==0o600n||draft.size!==BigInt(r.draftBytes))fail('unsafe-draft',false,r);
  try{if(sha(bytes(r.draftFd,draft,maximum))!==r.draftSha256)throw Error('digest');}catch{fail('draft-changed',false,r);}
 }else if(r.draftSha256!==undefined||r.draftBytes!==undefined)fail('invalid-deletion',false,r);
 const result=parseReceipt(invoke(r,p,[r.basename,r.operationId,r.expectedSha256??'-',r.expectedMode===undefined?'-':String(r.expectedMode),String(r.desiredMode??0o600),hasDraft?r.draftSha256:'-',hasDraft?String(r.draftBytes):'-',p.dev.toString(),p.ino.toString()],hasDraft?r.draftFd:undefined),r,p);
 if(!['applied','conflict'].includes(result.state)||result.expectedSha256!==r.expectedSha256||result.expectedMode!==(r.expectedMode??null)||result.desiredMode!==(r.desiredMode??0o600)||result.draftSha256!==(hasDraft?r.draftSha256:null)||result.draftBytes!==(hasDraft?r.draftBytes:0)||draft&&!same(draft,fs.fstatSync(r.draftFd,{bigint:true})))fail('native-receipt-mismatch',true,r);
 return Object.freeze(result);
}
function observedFile(value,r){if(value===null)return null;if(value?.unsafe===true&&Object.keys(value).length===1)return Object.freeze({unsafe:true});if(!value||Object.keys(value).length!==6||!decimal(value.dev)||!decimal(value.ino)||!Number.isSafeInteger(value.size)||value.size<0||value.size>maximum||!Number.isInteger(value.mode)||!hex(value.sha256)||typeof value.contentBase64!=='string'||!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value.contentBase64))fail('inspection-file-invalid',true,r);const content=Buffer.from(value.contentBase64,'base64');if(content.length!==value.size||sha(content)!==value.sha256)fail('inspection-file-digest',true,r);const {contentBase64,...metadata}=value;return Object.freeze({...metadata,content});}
const phaseNames=['prepared.json','captured.json','conflict.json','complete.json'];
function parseContext(value,r,p,retired,contextSha256){
 if(value===null){if(retired||contextSha256!==null)fail('missing-recovery-context',true,r);return null;}
 const keys=['format','schemaVersion','originalOperationId','recoveryOperationId','basename','expectedBeforeSha256','expectedAfterSha256','expectedMode','parent','phaseHashes','capturedIdentity'];
 if(!value||Object.keys(value).length!==keys.length||keys.some(k=>!Object.hasOwn(value,k))||value.format!=='tongzhou-preservation-recovery'||value.schemaVersion!==1||!uuid(value.originalOperationId)||!uuid(value.recoveryOperationId)||value.originalOperationId===value.recoveryOperationId||value.basename!==r.basename||value[retired?'originalOperationId':'recoveryOperationId']!==r.operationId||!(value.expectedBeforeSha256===null||hex(value.expectedBeforeSha256))||!(value.expectedAfterSha256===null||hex(value.expectedAfterSha256))||!Number.isInteger(value.expectedMode)||value.expectedMode<0||value.expectedMode>0o777||(value.expectedMode&0o002)||value.parent?.dev!==p.dev.toString()||value.parent?.ino!==p.ino.toString()||!hex(contextSha256)||!value.phaseHashes||Object.keys(value.phaseHashes).length!==4||phaseNames.some(k=>!Object.hasOwn(value.phaseHashes,k)||!(value.phaseHashes[k]===null||hex(value.phaseHashes[k]))))fail('invalid-recovery-context',true,r);
 const c=value.capturedIdentity;if(c&&(!decimal(c.dev)||!decimal(c.ino)||!Number.isSafeInteger(c.size)||c.size<0||c.size>maximum||!Number.isInteger(c.mode)||!hex(c.sha256)))fail('invalid-recovery-capture',true,r);
 return Object.freeze({...value,parent:Object.freeze({...value.parent}),phaseHashes:Object.freeze({...value.phaseHashes}),capturedIdentity:c?Object.freeze({...c}):null});
}
export function inspectPreservedFileSync(raw){
 const {r,p}=requestBase(raw),value=invoke(r,p,['inspect',r.basename,r.operationId,p.dev.toString(),p.ino.toString()],undefined,true);
 if(!value||value.format!=='tongzhou-preserved-inspection'||value.schemaVersion!==1||value.operationId!==r.operationId||value.basename!==r.basename||value.recoveryDirectory!==descriptor(r).recoveryDirectory)fail('inspection-invalid',true,r);
 if(value.state==='absent'&&Object.keys(value).length===6)return Object.freeze({...value,exists:false,terminal:false,active:false,inactive:true,phase:'absent',reason:'operation-not-created'});
 if(value.state==='busy'&&Object.keys(value).length===6)return Object.freeze({...value,state:'incomplete',exists:true,terminal:false,active:true,inactive:false,phase:'unknown',reason:'operation-active'});
 if(value.state!=='observed'||Object.keys(value).length!==14||!value.phases||typeof value.phases!=='object'||typeof value.retired!=='boolean')fail('inspection-invalid',true,r);
 const context=parseContext(value.recoveryContext,r,p,value.retired,value.contextSha256);
 const names=Object.keys(value.phases);if(names.some(n=>!phaseNames.includes(n))||!names.includes('prepared.json')&&!value.retired||names.includes('conflict.json')&&names.includes('complete.json')||!value.phaseHashes||Object.keys(value.phaseHashes).length!==names.length||names.some(n=>!hex(value.phaseHashes[n])))fail('inspection-phases-invalid',true,r);
 const expectedPhases={'prepared.json':['prepared','prepare'],'captured.json':['captured','capture'],'complete.json':['applied','complete'],'conflict.json':['conflict','conflict']};
 const phases={};for(const name of names){const receipt=parseReceipt(value.phases[name],r,p),pair=expectedPhases[name];if(receipt.state!==pair[0]||receipt.phase!==pair[1])fail('inspection-phase-mismatch',true,r);phases[name]=Object.freeze(receipt);}
 const first=phases['prepared.json'];if(first)for(const phase of Object.values(phases))for(const key of ['expectedSha256','draftSha256','draftBytes','expectedMode','desiredMode'])if(phase[key]!==first[key])fail('inspection-intent-changed',true,r);
 if(value.retired)for(const name of phaseNames)if((value.phaseHashes[name]??null)!==context.phaseHashes[name])fail('retired-source-logs-changed',true,r);
 const terminal=phases['complete.json']??phases['conflict.json'];if(terminal&&(!names.includes('captured.json')&&terminal.code!=='captured-type-or-identity-changed'||terminal.state!==(phases['complete.json']?'applied':'conflict')||terminal.state==='applied'&&(terminal.restored||terminal.published!==!!terminal.draftSha256||terminal.code!==(terminal.published?'published':'deleted'))||terminal.state==='conflict'&&(terminal.published||!['captured-type-or-identity-changed','expected-file-changed','draft-changed','new-occupant-retained'].includes(terminal.code))))fail('inspection-terminal-invalid',true,r);
 const capturedFile=observedFile(value.capturedFile,r),draftFile=observedFile(value.draftFile,r),targetFile=observedFile(value.targetFile,r);
 const capturedIdentity=value.retired?context.capturedIdentity:terminal?(terminal.captured&&!terminal.restored?terminal.capturedIdentity:null):phases['captured.json']?.capturedIdentity;
 const capturedChanged=!!(capturedIdentity&&(!capturedFile||capturedFile.unsafe||capturedFile.dev!==capturedIdentity.dev||capturedFile.ino!==capturedIdentity.ino||capturedFile.sha256!==capturedIdentity.sha256||capturedFile.mode!==capturedIdentity.mode));
 const draftChanged=!!(terminal&&!terminal.published&&first?.draftSha256&&(!draftFile||draftFile.unsafe||draftFile.sha256!==first.draftSha256));
 const targetChanged=!!(terminal?.published&&(!targetFile||targetFile.unsafe||targetFile.sha256!==terminal.draftSha256||targetFile.mode!==terminal.desiredMode));
 const reason=capturedChanged?'captured-file-changed':draftChanged?'draft-file-changed':!terminal?'no-terminal-checkpoint':targetChanged?'target-changed':'terminal-observed';
 const complete=!!terminal&&!capturedChanged&&!draftChanged&&!value.retired;
 return Object.freeze({format:value.format,schemaVersion:1,state:value.retired?'retired':complete?terminal.state:'incomplete',exists:true,terminal:complete,active:false,inactive:true,phase:terminal?.phase??phases['captured.json']?.phase??first?.phase??'reserved',reason:value.retired?'source-permanently-sealed':reason,retired:value.retired,recoveryContext:context,contextSha256:value.contextSha256,phaseHashes:Object.freeze({...value.phaseHashes}),capturedChanged,draftChanged,targetChanged,operationId:r.operationId,basename:r.basename,recoveryDirectory:value.recoveryDirectory,phases:Object.freeze(phases),receipt:terminal??null,capturedFile,draftFile,targetFile});
}
/** Explicit owner recovery. Never replay the source or reverse an interrupted
 * recovery. The caller persists both UUIDs and the approved original goal. */
export function recoverPreservedFileSync(raw){
 const {r,p}=requestBase(raw);if(!uuid(r.recoveryOperationId)||r.recoveryOperationId===r.operationId||!(r.expectedBeforeSha256===null||hex(r.expectedBeforeSha256))||!(r.expectedAfterSha256===null||hex(r.expectedAfterSha256))||!Number.isInteger(r.expectedMode)||r.expectedMode<0||r.expectedMode>0o777||(r.expectedMode&0o002))fail('invalid-recovery-request',false,r);
 let source;try{source=inspectPreservedFileSync(r);}catch(error){if(!(error instanceof PreservedFileError)||error.reason==='unsupported-platform')throw error;}
 if(source?.active||source?.capturedChanged)fail(source.active?'recovery-source-active':'recovery-source-captured-changed',true,r,true);
 const matches=context=>context&&context.originalOperationId===r.operationId&&context.recoveryOperationId===r.recoveryOperationId&&context.basename===r.basename&&context.expectedBeforeSha256===r.expectedBeforeSha256&&context.expectedAfterSha256===r.expectedAfterSha256&&context.expectedMode===r.expectedMode&&context.parent.dev===p.dev.toString()&&context.parent.ino===p.ino.toString();
 if(source?.recoveryContext){
  if(!source.retired||!matches(source.recoveryContext))fail('recovery-already-started-or-nested-recovery',true,r,true);
  const recovered=inspectPreservedFileSync({...r,operationId:r.recoveryOperationId});
  if(!recovered.terminal||!recovered.inactive||recovered.capturedChanged||recovered.contextSha256!==source.contextSha256||!matches(recovered.recoveryContext)||!recovered.receipt||recovered.receipt.draftSha256!==r.expectedBeforeSha256||recovered.receipt.desiredMode!==r.expectedMode)fail('recovery-attempt-incomplete-no-replay',true,r,true);
  const again=inspectPreservedFileSync(r);if(again.contextSha256!==source.contextSha256||again.capturedChanged)fail('recovery-source-changed',true,r,true);
  return Object.freeze({state:recovered.receipt.state==='applied'?'recovered':'conflict',originalOperationId:r.operationId,recoveryOperationId:r.recoveryOperationId,contextSha256:source.contextSha256,recoveryContext:source.recoveryContext,receipt:recovered.receipt,duplicate:true});
 }
 const first=source?.phases?.['prepared.json'];if(first&&(first.expectedSha256!==r.expectedBeforeSha256||first.draftSha256!==r.expectedAfterSha256||first.desiredMode!==r.expectedMode||first.expectedMode!==(r.expectedBeforeSha256===null?null:r.expectedMode)))fail('recovery-goal-mismatch',false,r,true);
 const childRequest={...r,operationId:r.recoveryOperationId},args=['recover',r.basename,r.operationId,r.recoveryOperationId,r.expectedBeforeSha256??'-',r.expectedAfterSha256??'-',String(r.expectedMode),p.dev.toString(),p.ino.toString(),...phaseNames.map(n=>source?.phaseHashes?.[n]??'-')];
 const receipt=parseReceipt(invoke(childRequest,p,args),childRequest,p);
 if(!['applied','conflict'].includes(receipt.state)||![r.expectedBeforeSha256,r.expectedAfterSha256,null].includes(receipt.expectedSha256)||receipt.draftSha256!==r.expectedBeforeSha256||receipt.desiredMode!==r.expectedMode)fail('recovery-result-mismatch',true,r,true);
 const old=inspectPreservedFileSync(r),fresh=inspectPreservedFileSync(childRequest);
 if(!old.retired||!old.inactive||old.capturedChanged||!matches(old.recoveryContext)||!fresh.terminal||!fresh.inactive||fresh.capturedChanged||old.contextSha256!==fresh.contextSha256||!matches(fresh.recoveryContext)||JSON.stringify(fresh.receipt)!==JSON.stringify(receipt))fail('recovery-postcheck-unproven',true,r,true);
 return Object.freeze({state:receipt.state==='applied'?'recovered':'conflict',originalOperationId:r.operationId,recoveryOperationId:r.recoveryOperationId,contextSha256:old.contextSha256,recoveryContext:old.recoveryContext,receipt,duplicate:false});
}
