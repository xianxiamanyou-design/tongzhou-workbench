/** C55: source/launcher contracts run on Mac. Only the win32 block executes
 * C#/PowerShell against real files; skips are not Windows validation. */
import {describe,it,expect,onTestFinished} from 'vitest';
import {readFileSync,mkdtempSync,realpathSync,mkdirSync,writeFileSync,lstatSync,readdirSync,existsSync,rmSync,openSync,closeSync,linkSync,chmodSync,symlinkSync} from 'node:fs';
import {join,resolve,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {windowsPowerShell51Context} from '../apps/worker/src/windows-powershell.js';

const sourcePath=resolve('scripts/distribution/windows/file-preservation.cs'),scriptPath=resolve('scripts/distribution/windows/file-preservation.ps1');
const cs=readFileSync(sourcePath,'utf8'),ps=readFileSync(scriptPath,'utf8');
const sha=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');

describe('Windows preservation source and launcher contract (not native execution)',()=>{
 it('uses the fixed local sibling C# source without accepting commands, policies, or SDDL',()=>{
  expect(ps).toContain("$PSScriptRoot -ChildPath 'file-preservation.cs'");expect(ps).toContain('Add-Type -TypeDefinition $sourceText');
  // A real cryptographic closure check, not an assertion that a comment says
  // the source is pinned. The child compiles exactly these verified bytes.
  expect(ps.match(/\$sourceSha256 = '([a-f0-9]{64})'/)?.[1]).toBe(sha(readFileSync(sourcePath)));
  expect(Number(ps.match(/\$sourceBytes = (\d+)/)?.[1])).toBe(readFileSync(sourcePath).length);
  expect(ps).toContain("LanguageMode -ne 'FullLanguage'");expect(ps).toContain("PSVersion.Minor -ne 1");expect(ps).toContain('$coreInvoked = $true');
  // Static launcher contract only; the Windows-only preflight below is the
  // actual compiler/CLR check, and remains skipped on other platforms.
  const compileCommand=ps.split('\n').find(line=>/^\s*Add-Type /.test(line));
  expect(compileCommand).toContain('-CompilerParameters $compilerParameters');expect(compileCommand).not.toContain('-ReferencedAssemblies');
  const references=ps.match(/\$compilerParameters\.ReferencedAssemblies\.AddRange\(\[string\[\]\]@\(([^\n]+)\)\)/)?.[1];
  expect(references?.match(/'([^']+)'/g)?.map(value=>value.slice(1,-1))).toEqual(['System.dll','System.Core.dll','System.Web.Extensions.dll']);
  expect(ps).toContain("$compilerParameters.CompilerOptions = '/langversion:5'");expect(ps).toContain('$compilerParameters.GenerateInMemory = $true');
  expect(ps).toContain('powershell-result-unverified');expect(ps).not.toMatch(/ExecutionPolicy|Invoke-Expression|Start-Process|DownloadString|Invoke-WebRequest/);
  expect(cs).not.toContain('d["sddl"]');expect(cs).not.toContain('parentFd');
 });
 it('pins the NTFS handle algorithm and rejects path replacement fallbacks',()=>{
  expect(cs).toContain('NtCreateFile(out handle');expect(cs).toContain('RootDirectory=parent.DangerousGetHandle()');
  expect(cs).toContain('GetVolumeInformationByHandleW');expect(cs).toContain('fs.ToString()!="NTFS"');
  expect(cs).toContain('SHARE_READ|SHARE_WRITE,OPEN,true');expect(cs).toContain('READ|DELETE|CONTROL|SYNC,SHARE_READ,OPEN');
  expect(cs).toContain('Rename(c.Source,c.Bucket,"captured")');expect(cs).toContain('Rename(c.DraftHandle,c.Parent,c.Leaf)');
  expect(cs).toContain('NtSetInformationFile(source,out io,p,(uint)size,10)');
  expect(cs).toContain('destination.DangerousAddRef(ref held)');expect(cs).toContain('destination.DangerousRelease()');
  expect(cs).toContain('if(status!=0)return 997');expect(cs).not.toContain('SetFileInformationByHandle(');
  expect(cs).toContain('BucketSecurity(c.User,c.ParentSecurity)');
  expect(cs).toContain('ace.AceFlags&AceFlags.ObjectInherit');
  expect(cs).toContain('(ace.AceFlags&~AceFlags.Inherited)|AceFlags.InheritOnly');
  expect(cs).toContain('Marshal.WriteByte(p,0,0)');expect(cs).not.toMatch(/MoveFile|ReplaceFile|File\.Move|File\.Copy|File\.Delete/);
 });
 it('keeps source ACL, current SID, and exact decimal directory IDs in the strict protocol',()=>{
  expect(cs).toContain('"expectedAclSha256","desiredAclPolicy","draft"');expect(cs).toContain('"private-current-user":"preserve-source"');
  expect(cs).toContain('RejectDuplicateKeys(json)');expect(cs).toContain('source-acl-conflict');expect(cs).toContain('draft-acl-not-preserved');
  expect(cs).toContain('owner-or-null-dacl-rejected');expect(cs).toContain('acl-untrusted-write');expect(cs).toContain('readonly-file-rejected');
  expect(cs).toContain('Decimal(expected["ino"],UInt64.MaxValue)');expect(cs).toContain('c.ParentInfo.Volume!=(uint)dev||FileId(c.ParentInfo)!=ino');
 });
 it('does not advertise dispatch or recovery authority from an untested Windows observation',()=>{
  expect(cs).toContain('"dispatchValidated",false');expect(cs).toContain('"terminal",false');
  expect(cs).toContain('file-flushed-directory-durability-unverified');expect(cs).toContain('privateArtifactsCreated');expect(cs).toContain('originalMutationAttempted');
  expect(cs).toContain('Inspection deliberately returns metadata, not any original/draft body.');
 });
});

/** Extract the actual primitive field declarations; let clang's MSVC-target
 * ABI, rather than a hand-written JavaScript layout calculation, check them.
 * This does not compile C#, execute CLR marshalling, or call a Windows API. */
function windowsAbiOracle(pointerBytes:4|8){
 const names=['Unicode','ObjectAttributes','IoStatus','FileTime','FileInfo','RenameInfo'];
 const nativeTypes:Record<string,string>={byte:'unsigned char',ushort:'unsigned short',uint:'unsigned int',IntPtr:'void*',char:'unsigned short',FileTime:'FileTime'};
 const declarations=names.map(name=>{
  const body=cs.match(new RegExp(`struct ${name} \\{([^}]+)\\}`))?.[1];if(!body)throw Error(`Missing actual declaration ${name}`);
  const fields=[...body.matchAll(/public (\w+) ([^;]+);/g)].flatMap(match=>{
   const type=nativeTypes[match[1]!];if(!type)throw Error('Unexpected native field type');
   return match[2]!.split(',').map(field=>{if(!/^[A-Za-z]+$/.test(field))throw Error('Unsupported field expression');return `${type} ${field};`;});
  });return `struct ${name}{${fields.join('')}};`;
 }).join('\n');
 const size=pointerBytes===8?{unicode:16,oa:48,rename:24,filename:20}:{unicode:8,oa:24,rename:16,filename:12};
 const original=cs.match(/int size=checked\(([^;]+)\);IntPtr p=Marshal.AllocHGlobal\(size\)/)?.[1];
 if(original!=='Marshal.SizeOf(typeof(RenameInfo))+name.Length')throw Error('Unreviewed actual allocation expression');
 const expression=original.replace('Marshal.SizeOf(typeof(RenameInfo))','sizeof(RenameInfo)').replace('name.Length','nameBytes');
 const checks=[
  `sizeof(void*)==${pointerBytes}`,'sizeof(unsigned short)==2','sizeof(unsigned int)==4',
  `sizeof(Unicode)==${size.unicode}`,`__builtin_offsetof(Unicode,Buffer)==${pointerBytes===8?8:4}`,
  `sizeof(ObjectAttributes)==${size.oa}`,`__builtin_offsetof(ObjectAttributes,RootDirectory)==${pointerBytes}`,`__builtin_offsetof(ObjectAttributes,SecurityDescriptor)==${pointerBytes*4}`,
  `sizeof(IoStatus)==${pointerBytes*2}`,'sizeof(FileInfo)==52','__builtin_offsetof(FileInfo,IndexHigh)==44',
  `sizeof(RenameInfo)==${size.rename}`,`__builtin_offsetof(RenameInfo,RootDirectory)==${pointerBytes}`,`__builtin_offsetof(RenameInfo,FileNameLength)==${pointerBytes*2}`,`__builtin_offsetof(RenameInfo,FirstCharacter)==${size.filename}`,
  // Demonstrates the old short-name buffer was smaller than the native header.
  '__builtin_offsetof(RenameInfo,FirstCharacter)+2<sizeof(RenameInfo)',
 ];
 const allocationChecks=Array.from({length:240},(_,i)=>{
  const bytes=(i+1)*2,allocation=expression.replace('nameBytes',String(bytes));
  return `static_assert((${allocation})>=sizeof(RenameInfo)&&(${allocation})>=__builtin_offsetof(RenameInfo,FirstCharacter)+${bytes}+2,"allocation bounds");`;
 }).join('\n');
 return `${declarations}\n${checks.map(check=>`static_assert(${check},"Windows ABI");`).join('\n')}\n${allocationChecks}`;
}
describe.runIf(process.platform==='darwin')('clang Windows-target ABI oracle (not CLR or NTFS)',()=>{
 it.each([4,8] as const)('checks extracted primitive layouts and every 1..240 UTF-16-unit buffer for %i-byte pointers',pointerBytes=>{
  const result=spawnSync('/usr/bin/clang',['-x','c++','-std=c++11','-fsyntax-only','-target',pointerBytes===8?'x86_64-pc-windows-msvc':'i686-pc-windows-msvc','-'],{input:windowsAbiOracle(pointerBytes),encoding:'utf8',maxBuffer:131072});
  expect(result.error).toBeUndefined();expect(result.signal).toBeNull();expect(result.status,result.stderr).toBe(0);
 });
});

type Metadata={dev:string;ino:string;bytes:number;sha256:string;aclSha256:string;ownerSid:string;groupSid:string;readOnly:boolean};
type Reply={state?:string;code?:string;nativeErrorCode?:number;source?:Metadata|null;capturedIdentity?:Metadata|null;draftIdentity?:Metadata|null;dispatchValidated:false;privateArtifactsCreated?:boolean;originalMutationAttempted?:boolean;terminal?:boolean;terminalCheckpointPresent?:boolean;active?:boolean};
function fixture(){
 const root=realpathSync(mkdtempSync(join(tmpdir(),'tongzhou-c55-windows-preservation-'))),parent=join(root,'合成 中文 空格');mkdirSync(parent);
 for(let at=root;;at=dirname(at)){if(existsSync(join(at,'.git')))throw Error('Windows preservation fixture must be genuinely non-Git');if(dirname(at)===at)break;}
 const basename='合成 原稿.txt',path=join(parent,basename);writeFileSync(path,'A synthetic original');
 const st=lstatSync(parent,{bigint:true}),expectedParent={dev:st.dev.toString(),ino:st.ino.toString()};
 onTestFinished(context=>{if(context.task.result?.state==='pass')rmSync(root,{recursive:true});});
 const base={schemaVersion:1,parentPath:parent,expectedParent,basename};
 function call(input:unknown){const {binary,env}=windowsPowerShell51Context();const child=spawnSync(binary,['-NoLogo','-NoProfile','-NonInteractive','-File',scriptPath],{env,input:JSON.stringify(input),encoding:'utf8',maxBuffer:1024*1024,windowsHide:true});
  // Deliberately no timeout/retry: an interrupted real native call is unknown.
  expect(child.error).toBeUndefined();expect(child.signal).toBeNull();const answer=JSON.parse(child.stdout.replace(/^\uFEFF/,'')) as Reply;expect(answer.dispatchValidated).toBe(false);return {answer,exitCode:child.status};}
 const snapshot=()=>call({...base,action:'snapshot'});
 function request(source:Metadata|null,content:string|null='B synthetic proposal',operationId=randomUUID()){
  return {...base,action:'preserve',operationId,expectedSha256:source?.sha256??null,expectedAclSha256:source?.aclSha256??null,desiredAclPolicy:source?'preserve-source':'private-current-user',draft:content===null?null:{base64:Buffer.from(content).toString('base64'),sha256:sha(content),bytes:Buffer.byteLength(content)}};
 }
 return {root,parent,path,base,call,snapshot,request,text:()=>readFileSync(path,'utf8')};
}

describe.runIf(process.platform==='win32')('actual fixed Windows PowerShell 5.1 / local NTFS core; no Agent or model',()=>{
 it('compiles the pinned C# and checks actual CLR layouts before rejecting a request with no target path',()=>{
  // Run invokes Abi before Request. An empty request then fails before
  // WindowsIdentity, opening any target/volume, or creating recovery artifacts.
  // This proves compilation/CLR marshalling only, never NTFS preservation.
  const {binary,env}=windowsPowerShell51Context();
  const child=spawnSync(binary,['-NoLogo','-NoProfile','-NonInteractive','-File',scriptPath],{env,input:'{}',encoding:'utf8',maxBuffer:1024*1024,windowsHide:true});
  expect(child.error).toBeUndefined();expect(child.signal).toBeNull();expect(child.status).toBe(1);
  const answer=JSON.parse(child.stdout.replace(/^\uFEFF/,'')) as Record<string,unknown>;
  expect(answer).toMatchObject({format:'tongzhou-windows-preserved-file',schemaVersion:1,state:'rejected',code:'invalid-string',nativeErrorCode:0,phase:'validate',operationId:null,basename:null,recoveryDirectory:null,parent:null,privateArtifactsCreated:false,originalMutationAttempted:false,captured:false,published:false,restored:false,dispatchValidated:false});
 });
 it('publishes a complete draft and retains the actual original with the same owner/group/DACL',()=>{
  const f=fixture(),before=f.snapshot();expect(before.exitCode).toBe(0);expect(before.answer.source).not.toBeNull();const input=f.request(before.answer.source!);
  const result=f.call(input);expect(result.exitCode).toBe(0);expect(result.answer.state).toBe('applied');expect(f.text()).toBe('B synthetic proposal');
  expect(readFileSync(join(f.parent,`.tongzhou-preserve-${input.operationId}`,'captured'),'utf8')).toBe('A synthetic original');
  const after=f.snapshot().answer.source!;expect(after.aclSha256).toBe(before.answer.source!.aclSha256);expect(after.ownerSid).toBe(before.answer.source!.ownerSid);expect(after.groupSid).toBe(before.answer.source!.groupSid);
 });
 it('creates an absent file only with the fixed private-current-user policy',()=>{
  const f=fixture();f.base.basename='新建 合成.txt';const before=f.snapshot();expect(before.exitCode).toBe(0);expect(before.answer.source).toBeNull();
  const result=f.call(f.request(null));expect(result.exitCode).toBe(0);expect(result.answer.state).toBe('applied');expect(readFileSync(join(f.parent,f.base.basename),'utf8')).toBe('B synthetic proposal');expect(f.snapshot().answer.source!.aclSha256).toMatch(/^[a-f0-9]{64}$/);
 });
 it('captures a changed source and restores it without applying a stale proposal',()=>{
  const f=fixture(),before=f.snapshot().answer.source!;writeFileSync(f.path,'C external save');const result=f.call(f.request(before));
  expect(result.exitCode).toBe(0);expect(result.answer.state).toBe('conflict');expect(f.text()).toBe('C external save');
 });
 it('rejects a live writer instead of modifying permissions or retrying',()=>{
  const f=fixture(),before=f.snapshot().answer.source!,fd=openSync(f.path,'r+');let result:ReturnType<typeof f.call>;try{result=f.call(f.request(before));}finally{closeSync(fd);}
  expect(result!.exitCode).toBe(1);expect(result!.answer.state).toBe('rejected');expect(result!.answer.originalMutationAttempted).toBe(false);expect(f.text()).toBe('A synthetic original');expect(readdirSync(f.parent)).toEqual([f.base.basename]);
 });
 it('rejects mismatched expected ACL and directory identities before creating recovery artifacts',()=>{
  const f=fixture(),before=f.snapshot().answer.source!,request=f.request(before);request.expectedAclSha256='0'.repeat(64);const acl=f.call(request);
  expect(acl.exitCode).toBe(1);expect(acl.answer.code).toBe('source-acl-conflict');expect(acl.answer.privateArtifactsCreated).toBe(false);
  const wrong=f.call({...f.request(before),expectedParent:{...f.base.expectedParent,ino:'1'}});expect(wrong.exitCode).toBe(1);expect(wrong.answer.code).toBe('parent-identity-mismatch');expect(f.text()).toBe('A synthetic original');
 });
 it('never reuses an existing operation directory',()=>{
  const f=fixture(),before=f.snapshot().answer.source!,input=f.request(before);expect(f.call(input).answer.state).toBe('applied');
  const again=f.call(f.request(f.snapshot().answer.source!,'C forbidden replay',input.operationId));expect(again.exitCode).toBe(1);expect(again.answer.state).toBe('rejected');expect(f.text()).toBe('B synthetic proposal');
 });
 it('rejects a hard-linked source before any capture',()=>{
  const f=fixture(),before=f.snapshot().answer.source!;linkSync(f.path,join(f.parent,'合成 硬链接.txt'));const result=f.call(f.request(before));
  expect(result.exitCode).toBe(1);expect(result.answer.code).toBe('unsafe-source');expect(result.answer.originalMutationAttempted).toBe(false);expect(f.text()).toBe('A synthetic original');
 });
 it('rejects unknown fields rather than accepting command or security-descriptor extensions',()=>{
  const f=fixture(),before=f.snapshot().answer.source!;const result=f.call({...f.request(before),command:'not-an-executable',sddl:'D:(A;;FA;;;WD)'});
  expect(result.exitCode).toBe(1);expect(result.answer.code).toBe('unknown-or-missing-field');expect(f.text()).toBe('A synthetic original');
 });
 it('inspects metadata without returning bodies or granting terminal recovery authority',()=>{
  const f=fixture(),input=f.request(f.snapshot().answer.source!);expect(f.call(input).answer.state).toBe('applied');
  const result=f.call({...f.base,action:'inspect',operationId:input.operationId});expect(result.exitCode).toBe(0);expect(result.answer.terminalCheckpointPresent).toBe(true);expect(result.answer.terminal).toBe(false);expect(result.answer.active).toBe(false);expect(JSON.stringify(result.answer)).not.toContain('synthetic original');expect(JSON.stringify(result.answer)).not.toContain('synthetic proposal');
 });
 it('creates and then replaces a one-character name using a complete FILE_RENAME_INFO buffer',()=>{
  const f=fixture();f.base.basename='x';expect(f.snapshot().answer.source).toBeNull();expect(f.call(f.request(null,'short B')).answer.state).toBe('applied');
  const old=f.snapshot().answer.source!,next=f.request(old,'short C');expect(f.call(next).answer.state).toBe('applied');
  expect(readFileSync(join(f.parent,'x'),'utf8')).toBe('short C');expect(readFileSync(join(f.parent,`.tongzhou-preserve-${next.operationId}`,'captured'),'utf8')).toBe('short B');expect(f.text()).toBe('A synthetic original');
 });
 it('refuses the read-only attribute without changing ACL or original contents',()=>{
  const f=fixture(),before=f.snapshot().answer.source!;chmodSync(f.path,0o444);
  try{const result=f.call(f.request(before));expect(result.answer.state).toBe('rejected');expect(['readonly-file-rejected','relative-open-failed']).toContain(result.answer.code);if(result.answer.code==='relative-open-failed')expect(result.answer.nativeErrorCode).toBe(5);expect(result.answer.originalMutationAttempted).toBe(false);expect(result.answer.privateArtifactsCreated).toBe(false);expect(f.text()).toBe('A synthetic original');expect(f.snapshot().answer.source!.aclSha256).toBe(before.aclSha256);}
  finally{chmodSync(f.path,0o666);}
 });
 it('rejects a directory junction instead of following it even when the final ID would match',()=>{
  const f=fixture(),before=f.snapshot().answer.source!,junction=join(f.root,'合成 junction');symlinkSync(f.parent,junction,'junction');
  const result=f.call({...f.request(before),parentPath:junction});expect(result.exitCode).toBe(1);expect(result.answer.code).toBe('reparse-directory-rejected');expect(result.answer.originalMutationAttempted).toBe(false);expect(f.text()).toBe('A synthetic original');expect(readdirSync(f.parent)).toEqual([f.base.basename]);
 });
 it('rejects an unpaired UTF-16 path component before any native path operation',()=>{
  const f=fixture(),result=f.call({...f.request(null),basename:'\ud800'});expect(result.exitCode).toBe(1);expect(result.answer.state).toBe('rejected');expect(result.answer.code).toBe('invalid-json-utf16');expect(result.answer.originalMutationAttempted).toBe(false);expect(result.answer.privateArtifactsCreated).toBe(false);expect(f.text()).toBe('A synthetic original');expect(readdirSync(f.parent)).toEqual([f.base.basename]);
 });
 it('never echoes an extra document field from a malformed private checkpoint',()=>{
  const f=fixture(),input=f.request(f.snapshot().answer.source!);expect(f.call(input).answer.state).toBe('applied');
  const path=join(f.parent,`.tongzhou-preserve-${input.operationId}`,'prepared.json'),record=JSON.parse(readFileSync(path,'utf8'));
  record.content='SYNTHETIC_PRIVATE_BODY_MUST_NOT_BE_RETURNED';writeFileSync(path,JSON.stringify(record));
  const result=f.call({...f.base,action:'inspect',operationId:input.operationId});expect(result.exitCode).toBe(1);expect(result.answer.state).toBe('rejected');expect(result.answer.code).toBe('unknown-or-missing-field');expect(JSON.stringify(result.answer)).not.toContain(record.content);expect(f.text()).toBe('B synthetic proposal');
 });
});
