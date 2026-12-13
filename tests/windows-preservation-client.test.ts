import {describe,it,expect} from 'vitest';
import {createHash,randomUUID} from 'node:crypto';
import {copyFileSync,lstatSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {createWindowsPreservationClient,validateWindowsPreservationRequest,validateWindowsPreservationResponse,windowsPreservationLauncherProgram,windowsPreservationPins,WindowsPreservationError,type WindowsPreservationRequest,type WindowsPreservationReceipt} from '../packages/local-files/src/windows-preservation.mjs';
import {auditWindowsDevicePrivateStorageAsync} from '../apps/worker/src/device-private-storage.js';

const sha=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');
const old='原稿\r\n',next='修订稿\r\n',acl=sha('verified synthetic ACL');
const operationId='271a12f2-c7be-447c-9e45-802e77af574f',recoveryId='5e6bd3a9-ab48-466d-be22-f1327a1ed810';
const parent={dev:'123',ino:'18446744073709551001'};
const base={schemaVersion:1 as const,parentPath:'D:\\中文 资料\\本人工作',expectedParent:parent,basename:'文稿.txt'};
const draft=(text:string)=>({base64:Buffer.from(text).toString('base64'),sha256:sha(text),bytes:Buffer.byteLength(text)});
const preserve=():WindowsPreservationRequest=>({...base,action:'preserve',operationId,expectedSha256:sha(old),expectedAclSha256:acl,desiredAclPolicy:'preserve-source',draft:draft(next)});
const metadata=(text:string,ino='234')=>({...parent,ino,bytes:Buffer.byteLength(text),sha256:sha(text),aclSha256:acl,ownerSid:'S-1-5-21-1-2-3-1001',groupSid:'S-1-5-21-1-2-3-513',readOnly:false,encrypted:false});
const receipt=():WindowsPreservationReceipt=>({format:'tongzhou-windows-preserved-file',schemaVersion:1,state:'applied',code:'published',nativeErrorCode:0,phase:'complete',operationId,basename:base.basename,recoveryDirectory:'.tongzhou-preserve-'+operationId,parent:{...parent},privateArtifactsCreated:true,originalMutationAttempted:true,captured:true,published:true,restored:false,capturedIdentity:metadata(old),draftIdentity:metadata(next,'235'),expectedSha256:sha(old),expectedAclSha256:acl,desiredAclPolicy:'preserve-source',dispatchValidated:false,durability:'file-flushed-directory-durability-unverified'});
function rejected(action:()=>unknown,unknown:boolean){try{action();throw Error('expected rejection');}catch(error){expect(error).toBeInstanceOf(WindowsPreservationError);expect((error as WindowsPreservationError).unknown).toBe(unknown);return error as WindowsPreservationError;}}

describe('Windows client protocol validation (no native execution)',()=>{
 it('retains exact uint64 identities, Chinese paths and the immutable approved goal',()=>{
  const request=preserve(),checked=validateWindowsPreservationRequest(request);
  expect(checked).toEqual(request);expect(checked).not.toBe(request);expect(Object.isFrozen(checked.expectedParent)).toBe(true);
  request.expectedParent={dev:'1',ino:'2'};expect(checked.expectedParent).toEqual(parent);
  expect(validateWindowsPreservationRequest({...base,action:'snapshot'}).parentPath).toBe(base.parentPath);
 });
 it('rejects network/alias/device paths, malformed UTF-16 and arbitrary command or ACL additions',()=>{
  for(const path of ['D:\\','D:/中文/资料','\\\\server\\share','D:\\资料\\..\\a','D:\\资料\\NUL.txt','D:\\资料.\\a','D:\\资料:stream','D:\\资料\\\ud800'])rejected(()=>validateWindowsPreservationRequest({...preserve(),parentPath:path}),false);
  for(const basename of ['..','A:stream','A\\B','NUL','.tongzhou-preserve-anything','bad\ud800.txt'])rejected(()=>validateWindowsPreservationRequest({...preserve(),basename}),false);
  for(const changed of [{command:'run'},{sddl:'D:(A;;FA;;;WD)'},{expectedParent:{dev:123,ino:5}},{expectedParent:{dev:'123',ino:'18446744073709551616'}},{expectedParent:{dev:'123',ino:'01'}}])rejected(()=>validateWindowsPreservationRequest({...preserve(),...changed}),false);
 });
 it('binds draft bytes/hash and ACL policy; accepts the existing full 8MiB limit',()=>{
  const request=preserve();if(request.action!=='preserve')throw Error('fixture');
  for(const change of [{expectedAclSha256:null},{desiredAclPolicy:'private-current-user'},{draft:{...draft(next),sha256:sha(old)}},{draft:{...draft(next),base64:draft(next).base64+'\n'}},{draft:{base64:'YR==',sha256:sha('a'),bytes:1}}])rejected(()=>validateWindowsPreservationRequest({...request,...change}),false);
  const bytes=Buffer.alloc(8*1024*1024,97);
  expect(validateWindowsPreservationRequest({...request,draft:{base64:bytes.toString('base64'),sha256:sha(bytes),bytes:bytes.length}}).action).toBe('preserve');
  rejected(()=>validateWindowsPreservationRequest({...request,draft:{base64:'',sha256:sha(''),bytes:bytes.length+1}}),false);
 });
 it('requires paired before content/ACL and a new explicit recovery identity',()=>{
  const request={...base,action:'recover' as const,operationId,recoveryOperationId:recoveryId,expectedBeforeSha256:sha(old),expectedBeforeAclSha256:acl,expectedAfterSha256:sha(next)};
  expect(validateWindowsPreservationRequest(request)).toEqual(request);
  for(const changed of [{recoveryOperationId:operationId},{expectedBeforeAclSha256:null},{expectedBeforeSha256:42},{expectedAfterSha256:'not a digest'}])rejected(()=>validateWindowsPreservationRequest({...request,...changed}),false);
 });
 it('does not turn a matching native receipt into dispatch or durability authority',()=>{
  const checked=validateWindowsPreservationResponse(receipt(),preserve());
  expect(checked.dispatchValidated).toBe(false);expect('durability' in checked&&checked.durability).toBe('file-flushed-directory-durability-unverified');
  for(const changed of [{operationId:recoveryId},{parent:{dev:'123',ino:'18446744073709551002'}},{basename:'别的.txt'},{expectedSha256:sha(next)},{expectedAclSha256:sha('other ACL')},{draftIdentity:metadata(old)},{dispatchValidated:true},{durability:'durable'},{published:false},{captured:false},{privateArtifactsCreated:false},{capturedIdentity:{...metadata(old),dev:'124'}}])rejected(()=>validateWindowsPreservationResponse({...receipt(),...changed},preserve()),true);
 });
 it('keeps known pre-mutation rejection separate from unknown or forged outcomes',()=>{
  for(const code of ['powershell-host-unavailable','launcher-host-unavailable'])rejected(()=>validateWindowsPreservationResponse({format:'tongzhou-windows-preserved-file',schemaVersion:1,state:'rejected',code,dispatchValidated:false},preserve()),false);
  for(const code of ['powershell-result-unverified','launcher-result-unverified'])rejected(()=>validateWindowsPreservationResponse({format:'tongzhou-windows-preserved-file',schemaVersion:1,state:'unknown',code,dispatchValidated:false},preserve()),true);
  const early={...receipt(),state:'rejected',code:'source-acl-conflict',phase:'validate',privateArtifactsCreated:false,originalMutationAttempted:false,captured:false,published:false,restored:false,capturedIdentity:null,draftIdentity:null};
  expect(rejected(()=>validateWindowsPreservationResponse(early,preserve()),false).reason).toBe('source-acl-conflict');
  rejected(()=>validateWindowsPreservationResponse({...early,originalMutationAttempted:true},preserve()),true);
  const error=rejected(()=>validateWindowsPreservationResponse({state:'applied',message:'private text must never be echoed'},preserve()),true);
  expect(error.message).not.toContain('private text');expect(JSON.stringify(error)).not.toContain(base.parentPath);
 });
 it('binds snapshot to the exact directory without using POSIX mode as a Windows ACL',()=>{
  const request={...base,action:'snapshot' as const},answer={format:'tongzhou-windows-preservation-snapshot',schemaVersion:1,parent:{...parent},basename:base.basename,source:metadata(old),dispatchValidated:false};
  expect(validateWindowsPreservationResponse(answer,request)).toEqual(answer);
  rejected(()=>validateWindowsPreservationResponse({...answer,source:{...metadata(old),aclSha256:null,mode:0o600}},request),true);
  rejected(()=>validateWindowsPreservationResponse({...answer,parent:{...parent,ino:'234'}},request),true);
 });
 it('does not promote observed checkpoints, and rejects inconsistent inspection graphs',()=>{
  const request={...base,action:'inspect' as const,operationId},end=receipt();
  const prepared={...end,state:'prepared',code:'draft-file-flushed',phase:'prepare',originalMutationAttempted:false,captured:false,published:false,capturedIdentity:null};
  const captured={...end,state:'captured',code:'actual-source-captured',phase:'capture',published:false};
  const answer={format:'tongzhou-windows-preservation-inspection',schemaVersion:1,state:'unverified-observed',operationId,terminal:false,active:false,dispatchValidated:false,terminalCheckpointPresent:true,prepared,captured,receipt:end,capturedFile:metadata(old),draftFile:null,targetFile:metadata(next)};
  expect(validateWindowsPreservationResponse(answer,request)).toMatchObject({terminal:false,state:'unverified-observed'});
  for(const change of [{terminal:true},{terminalCheckpointPresent:false},{state:'applied'},{captured:{...captured,expectedAclSha256:sha('other')}}])rejected(()=>validateWindowsPreservationResponse({...answer,...change},request),true);
  expect(validateWindowsPreservationResponse({format:'tongzhou-windows-preservation-inspection',schemaVersion:1,state:'absent',operationId,terminal:false,active:false,dispatchValidated:false},request)).toMatchObject({state:'absent',terminal:false});
 });
 it('requires recovery IDs, target hash and the original ACL to agree',()=>{
  const request={...base,action:'recover' as const,operationId,recoveryOperationId:recoveryId,expectedBeforeSha256:sha(old),expectedBeforeAclSha256:acl,expectedAfterSha256:sha(next)};
  const end={...receipt(),operationId:recoveryId,recoveryDirectory:'.tongzhou-preserve-'+recoveryId,expectedSha256:sha(next),capturedIdentity:metadata(next),draftIdentity:metadata(old,'236'),desiredAclPolicy:'restore-captured'};
  const answer={format:'tongzhou-windows-recovered-file',schemaVersion:1,state:'recovered',originalOperationId:operationId,recoveryOperationId:recoveryId,contextSha256:sha('context'),duplicate:false,receipt:end,dispatchValidated:false,durability:'file-flushed-directory-durability-unverified'};
  expect(validateWindowsPreservationResponse(answer,request)).toEqual(answer);
  for(const change of [{recoveryOperationId:operationId},{state:'applied'},{contextSha256:null},{receipt:{...end,draftIdentity:{...metadata(old),aclSha256:sha('changed')}}}])rejected(()=>validateWindowsPreservationResponse({...answer,...change},request),true);
 });
 it('pins both actual component files and invokes a file without policy/profile or encoded-command bypass',()=>{
  for(const pin of Object.values(windowsPreservationPins)){const bytes=readFileSync(resolve('scripts/distribution/windows',pin.name));expect(bytes.length).toBe(pin.bytes);expect(sha(bytes)).toBe(pin.sha256);}
  const program=windowsPreservationLauncherProgram("D:\\中文 '目录\\file-preservation.ps1");
  expect(program).toContain("& 'D:\\中文 ''目录\\file-preservation.ps1'");expect(program).toContain('[IO.FileShare]::Read');
  expect(program).not.toMatch(/ExecutionPolicy|EncodedCommand|Invoke-Expression|ScriptBlock|Download|Start-Process/);
  for(const path of ['\\\\host\\file-preservation.ps1','D:\\file.ps1','D:\\..\\file-preservation.ps1'])rejected(()=>windowsPreservationLauncherProgram(path),false);
 });
 it.runIf(process.platform!=='win32')('does not execute or grant Windows writes on another operating system',()=>{
  rejected(()=>createWindowsPreservationClient({checkPrivateStorage:()=>{throw Error('must not be called');}}),false);
 });
});

describe.runIf(process.platform==='win32')('Windows native shared client against synthetic files (not product dispatch)',()=>{
 async function fixture(){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'tz-win-client-')));
  const directory=join(root,"配置 中文 '空格"),components=join(root,"固定 '组件");
  await auditWindowsDevicePrivateStorageAsync(directory,'ensure-directory');
  await auditWindowsDevicePrivateStorageAsync(components,'ensure-directory');
  for(const pin of Object.values(windowsPreservationPins))copyFileSync(resolve('scripts/distribution/windows',pin.name),join(components,pin.name));
  const checkPrivateStorage=async(path:string,directory:boolean)=>{await auditWindowsDevicePrivateStorageAsync(path,directory?'audit-directory':'audit-file');};
  const client=createWindowsPreservationClient({componentDirectory:components,checkPrivateStorage});
  const st=lstatSync(directory,{bigint:true}),nativeBase={schemaVersion:1 as const,parentPath:directory,expectedParent:{dev:st.dev.toString(),ino:st.ino.toString()},basename:'真实 中文稿.txt'};
  // A failed fixture is intentionally retained for inspection; only a fully
  // closed successful synthetic operation may remove its own temporary data.
  return {root,directory,components,client,base:nativeBase,close:()=>rmSync(root,{recursive:true,force:true})};
 }
 it('reads the ACL, preserves an original, observes it and explicitly restores with a new ID',async()=>{
  const f=await fixture(),path=join(f.directory,f.base.basename);writeFileSync(path,old);
  const snapshot=await f.client.execute({...f.base,action:'snapshot'});if(snapshot.format!=='tongzhou-windows-preservation-snapshot'||!snapshot.source)throw Error('snapshot absent');
  expect(snapshot.source.sha256).toBe(sha(old));expect(snapshot.dispatchValidated).toBe(false);
  const id=randomUUID(),request={...f.base,action:'preserve' as const,operationId:id,expectedSha256:snapshot.source.sha256,expectedAclSha256:snapshot.source.aclSha256,desiredAclPolicy:'preserve-source' as const,draft:draft(next)};
  const applied=await f.client.execute(request);expect(applied).toMatchObject({state:'applied',dispatchValidated:false});expect(readFileSync(path,'utf8')).toBe(next);
  await expect(f.client.execute(request)).rejects.toBeInstanceOf(WindowsPreservationError);expect(readFileSync(path,'utf8')).toBe(next);
  const observed=await f.client.execute({...f.base,action:'inspect',operationId:id});expect(observed).toMatchObject({terminal:false,terminalCheckpointPresent:true,dispatchValidated:false});
  const recover={...f.base,action:'recover' as const,operationId:id,recoveryOperationId:randomUUID(),expectedBeforeSha256:sha(old),expectedBeforeAclSha256:snapshot.source.aclSha256,expectedAfterSha256:sha(next)};
  expect(await f.client.execute(recover)).toMatchObject({state:'recovered',duplicate:false});expect(readFileSync(path,'utf8')).toBe(old);
  expect(await f.client.execute(recover)).toMatchObject({state:'recovered',duplicate:true});expect(readFileSync(path,'utf8')).toBe(old);
  expect(readFileSync(join(f.directory,'.tongzhou-preserve-'+id,'captured'),'utf8')).toBe(old);f.close();
 // This manually observed native writer must finish, rather than leaving a
 // still-running write behind a test-framework deadline. The outer observer
 // reports unknown without killing or replaying any process.
 },0);
 it('creates a private new file and rejects replaced pinned component bytes before touching it',async()=>{
  const f=await fixture(),id=randomUUID(),path=join(f.directory,f.base.basename);
  const created=await f.client.execute({...f.base,action:'preserve',operationId:id,expectedSha256:null,expectedAclSha256:null,desiredAclPolicy:'private-current-user',draft:draft(next)});
  expect(created).toMatchObject({state:'applied',captured:false,dispatchValidated:false});expect(readFileSync(path,'utf8')).toBe(next);
  writeFileSync(join(f.components,windowsPreservationPins.launcher.name),'not the pinned script');
  await expect(f.client.execute({...f.base,action:'snapshot'})).rejects.toMatchObject({code:'ERR_WINDOWS_PRESERVATION',unknown:false});
  expect(readFileSync(path,'utf8')).toBe(next);f.close();
 },0);
});
