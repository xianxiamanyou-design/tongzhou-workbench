import {describe,it,expect} from 'vitest';
import {createHash} from 'node:crypto';
import {validateWindowsPreservationRequest,validateWindowsPreservationResponse,WindowsPreservationError,type WindowsPreservationReceipt,type WindowsPreservationVerification,type WindowsPreservationRequest} from '../packages/local-files/src/windows-preservation.mjs';

const sha=(value:string)=>createHash('sha256').update(value).digest('hex');
const old='原稿\r\n',next='修订稿\r\n',acl=sha('synthetic ACL');
const operationId='672df600-1c5f-4b46-ad82-73756ed2e060',recoveryId='398022ac-4b4c-48db-b956-f88b09fd8bf6';
const parent={dev:'123',ino:'18446744073709551001'},basename='中文稿.txt';
const request=(id=operationId):WindowsPreservationRequest=>({schemaVersion:1,action:'verify',parentPath:'D:\\本人资料\\中文 空格',expectedParent:{...parent},basename,operationId:id});
const file=(text:string,ino='234')=>({...parent,ino,bytes:Buffer.byteLength(text),sha256:sha(text),aclSha256:acl,ownerSid:'S-1-5-21-1-2-3-1001',groupSid:'S-1-5-21-1-2-3-513',readOnly:false,encrypted:false});
const names=['prepared.json','captured.json','complete.json','conflict.json'] as const;
function completed(id=operationId,before=file(old),draft=file(next,'235')):WindowsPreservationVerification{
 const receipt:WindowsPreservationReceipt={format:'tongzhou-windows-preserved-file',schemaVersion:1,state:'applied',code:'published',nativeErrorCode:0,phase:'complete',operationId:id,basename,recoveryDirectory:'.tongzhou-preserve-'+id,parent:{...parent},privateArtifactsCreated:true,originalMutationAttempted:true,captured:true,published:true,restored:false,capturedIdentity:before,draftIdentity:draft,expectedSha256:before.sha256,expectedAclSha256:before.aclSha256,desiredAclPolicy:'preserve-source',dispatchValidated:false,durability:'file-flushed-directory-durability-unverified'};
 return {format:'tongzhou-windows-preservation-verification',schemaVersion:1,state:'applied',reason:'terminal-observed',operationId:id,basename,parent:{...parent},terminal:true,active:false,relatedActive:false,retired:false,phaseHashes:{'prepared.json':sha(id+'prepare'),'captured.json':sha(id+'capture'),'complete.json':sha(id+'complete'),'conflict.json':null},
  phases:{'prepared.json':{...receipt,state:'prepared',phase:'prepare',code:'draft-file-flushed',originalMutationAttempted:false,captured:false,published:false,capturedIdentity:null},'captured.json':{...receipt,state:'captured',phase:'capture',code:'actual-source-captured',published:false},'complete.json':receipt},
  receipt,capturedFile:before,draftFile:null,targetFile:draft,capturedChanged:false,draftChanged:false,targetChanged:false,recoveryContext:null,contextSha256:null,contextRole:null,dispatchValidated:false,durability:'file-flushed-directory-durability-unverified'};
}
function empty(state:'absent'|'active'|'incomplete',reason:string):WindowsPreservationVerification{
 const base=completed();
 return {...base,state,reason,terminal:false,active:state==='active',phaseHashes:{'prepared.json':null,'captured.json':null,'complete.json':null,'conflict.json':null},phases:{},receipt:null,capturedFile:null,draftFile:null,targetFile:null};
}
const accepted=(value:WindowsPreservationVerification,id=operationId)=>validateWindowsPreservationResponse(value,request(id));
function refused(value:unknown,id=operationId){
 expect(()=>validateWindowsPreservationResponse(value,request(id))).toThrow(WindowsPreservationError);
}
function context(){
 return {format:'tongzhou-windows-preservation-recovery' as const,schemaVersion:1 as const,originalOperationId:operationId,recoveryOperationId:recoveryId,basename,parent:{...parent},expectedBeforeSha256:sha(old),expectedBeforeAclSha256:acl,expectedAfterSha256:sha(next),phaseHashes:completed().phaseHashes,capturedIdentity:file(old),childExpectedSha256:sha(next),childExpectedAclSha256:acl};
}
function retired():WindowsPreservationVerification{
 return {...completed(),state:'retired',reason:'source-permanently-sealed',terminal:false,retired:true,targetFile:file(old,'236'),targetChanged:true,recoveryContext:context(),contextSha256:sha('fixed paired context'),contextRole:'source'};
}
function recovered():WindowsPreservationVerification{
 const value=completed(recoveryId,file(next,'235'),file(old,'236'));
 for(const phase of Object.values(value.phases))phase!.desiredAclPolicy='restore-captured';
 return {...value,recoveryContext:context(),contextSha256:sha('fixed paired context'),contextRole:'recovery'};
}

describe('Windows read-only operation reconciliation protocol (synthetic reports)',()=>{
 it('adds a read-only action with exact IDs, without accepting a write goal or command',()=>{
  const checked=validateWindowsPreservationRequest(request());
  expect(checked).toEqual(request());expect(Object.isFrozen(checked)).toBe(true);
  for(const extra of [{expectedSha256:sha(old)},{command:'run'},{draft:{base64:'',bytes:0,sha256:sha('')}}])
   expect(()=>validateWindowsPreservationRequest({...request(),...extra})).toThrow(WindowsPreservationError);
 });
 it('accepts a complete inactive graph without granting dispatch or power-loss durability',()=>{
  expect(accepted(completed())).toMatchObject({state:'applied',terminal:true,dispatchValidated:false,durability:'file-flushed-directory-durability-unverified'});
  refused({...completed(),dispatchValidated:true});refused({...completed(),durability:'durable'});
 });
 it('never makes absent, live or partially reserved operations terminal',()=>{
  expect(accepted(empty('absent','operation-not-created'))).toMatchObject({terminal:false});
  expect(accepted(empty('active','operation-active'))).toMatchObject({active:true,terminal:false});
  for(const reason of ['missing-activity-lock','activity-marker-incomplete','recovery-binding-incomplete','related-activity-lock-missing'])
   expect(accepted(empty('incomplete',reason))).toMatchObject({state:'incomplete',terminal:false});
  expect(accepted({...empty('incomplete','related-operation-active'),relatedActive:true})).toMatchObject({terminal:false,relatedActive:true});
  refused({...empty('active','operation-active'),terminal:true});refused({...empty('absent','operation-not-created'),targetFile:file(old)});
  refused({...empty('incomplete','related-operation-active'),relatedActive:false});
 });
 it('rejects a different parent, operation, basename, or incomplete checkpoint hash set',()=>{
  const value=completed();
  for(const change of [{parent:{...parent,ino:'999'}},{operationId:recoveryId},{basename:'别的稿.txt'},{phaseHashes:{...value.phaseHashes,'prepared.json':null}},{phaseHashes:{...value.phaseHashes,extra:sha('extra')}}])refused({...value,...change});
 });
 it('rejects missing prepare/capture, duplicate endings and a changed goal between phases',()=>{
  const value=completed(),prepared=value.phases['prepared.json']!;
  const noPrepare=structuredClone(value);delete noPrepare.phases['prepared.json'];noPrepare.phaseHashes['prepared.json']=null;refused(noPrepare);
  const noCapture=structuredClone(value);delete noCapture.phases['captured.json'];noCapture.phaseHashes['captured.json']=null;refused(noCapture);
  const duplicate=structuredClone(value);duplicate.phases['conflict.json']={...value.receipt!,state:'conflict',phase:'conflict',code:'new-occupant-retained',published:false};duplicate.phaseHashes['conflict.json']=sha('conflict');refused(duplicate);
  for(const change of [{expectedSha256:sha('another input')},{expectedAclSha256:sha('another ACL')},{draftIdentity:file('other draft','235')},{originalMutationAttempted:true}])
   refused({...value,phases:{...value.phases,'prepared.json':{...prepared,...change}}});
 });
 it('keeps a changed retained original incomplete even when an old complete receipt exists',()=>{
  const value={...completed(),state:'incomplete' as const,reason:'captured-file-changed',terminal:false,capturedChanged:true,capturedFile:file('外部又改了旧稿')};
  expect(accepted(value)).toMatchObject({terminal:false,capturedChanged:true});
  refused({...value,state:'applied',terminal:true});refused({...value,capturedChanged:false});
 });
 it('distinguishes an ended operation from an identical-text replacement target',()=>{
  const value={...completed(),targetFile:file(next,'999'),targetChanged:true,reason:'target-changed'};
  expect(accepted(value)).toMatchObject({terminal:true,targetChanged:true,reason:'target-changed'});
  refused({...value,targetChanged:false,reason:'terminal-observed'});
 });
 it('recognizes the permanently sealed original and the matching recovery child separately',()=>{
  expect(accepted(retired())).toMatchObject({state:'retired',retired:true,terminal:false,contextRole:'source'});
  expect(accepted(recovered(),recoveryId)).toMatchObject({state:'applied',terminal:true,contextRole:'recovery'});
  refused({...retired(),terminal:true});refused({...retired(),retired:false});
  refused({...recovered(),recoveryContext:null,contextRole:null,contextSha256:null},recoveryId);
 });
 it('rejects recovery context replay, wrong original ACL and changed source phase bindings',()=>{
  const value=retired(),c=value.recoveryContext!;
  for(const change of [{recoveryOperationId:operationId},{originalOperationId:recoveryId},{expectedBeforeAclSha256:null},{expectedBeforeSha256:sha('other original')},{phaseHashes:{...c.phaseHashes,'complete.json':sha('other original phase')}},{parent:{...parent,ino:'1000'}}])
   refused({...value,recoveryContext:{...c,...change}});
  const child=recovered(),cc=child.recoveryContext!;
  for(const change of [{expectedBeforeAclSha256:sha('another ACL')},{childExpectedSha256:sha(old)},{expectedBeforeSha256:sha(next)}])
   refused({...child,recoveryContext:{...cc,...change}},recoveryId);
 });
 it('reports incomplete recovery preparation without inferring a matching target is success',()=>{
  const value=recovered();value.phases={};value.phaseHashes=Object.fromEntries(names.map(name=>[name,null])) as WindowsPreservationVerification['phaseHashes'];value.receipt=null;value.state='incomplete';value.terminal=false;value.reason='no-terminal-checkpoint';value.capturedFile=null;value.targetFile=file(old,'236');
  expect(accepted(value,recoveryId)).toMatchObject({state:'incomplete',terminal:false});
  refused({...value,state:'applied',terminal:true},recoveryId);
 });
 it('verifies restoring an originally absent file without inventing a draft or ACL',()=>{
  const child=recovered();
  for(const phase of Object.values(child.phases)){phase!.draftIdentity=null;phase!.desiredAclPolicy='preserve-source';}
  child.receipt!.published=false;child.receipt!.code='deleted';child.targetFile=null;
  child.recoveryContext={...context(),expectedBeforeSha256:null,expectedBeforeAclSha256:null,capturedIdentity:null};
  expect(accepted(child,recoveryId)).toMatchObject({terminal:true,receipt:{published:false,code:'deleted',draftIdentity:null}});
  const bad=structuredClone(child);bad.recoveryContext!.expectedBeforeSha256=sha(old);refused(bad,recoveryId);
 });
 it('rejects extra bodies or credential-bearing fields instead of copying them into observations',()=>{
  const value=completed();refused({...value,content:'SYNTHETIC SECRET'});
  refused({...value,capturedFile:{...file(old),contentBase64:'secret'}});
  refused({...retired(),recoveryContext:{...context(),clientSecret:'secret'}});
 });
});
