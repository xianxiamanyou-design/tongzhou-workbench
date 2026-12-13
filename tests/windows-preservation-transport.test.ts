/** Simulated transport failures only. Native NTFS evidence is recorded in the
 * separate Windows client suite; these tests cannot grant product dispatch. */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {EventEmitter} from 'node:events';
import {win32,resolve} from 'node:path';
import {createHash} from 'node:crypto';
const mocked=vi.hoisted(()=>({spawn:vi.fn(),assets:new Map<string,Buffer>()}));
vi.mock('node:fs',async()=>{
 const fs=await vi.importActual<typeof import('node:fs')>('node:fs');
 for(const name of ['file-preservation.cs','file-preservation.ps1'])mocked.assets.set(name,fs.readFileSync(resolve('scripts/distribution/windows',name)));
 const stat=(path:string)=>{const file=mocked.assets.get(win32.basename(path));return {isFile:()=>!!file,isDirectory:()=>!file,isSymbolicLink:()=>false,dev:123n,ino:file?BigInt(file.length):99n,birthtimeNs:1n,nlink:1n,size:BigInt(file?.length??0)};};
 const handles=new Map<number,string>();let next=200;
 return {...fs,lstatSync:(path:string)=>stat(path),realpathSync:(path:string)=>path,
  openSync:(path:string)=>{handles.set(++next,path);return next;},
  fstatSync:(fd:number)=>stat(handles.get(fd)!),closeSync:(fd:number)=>{handles.delete(fd);},
  readFileSync:(fd:number)=>Buffer.from(mocked.assets.get(win32.basename(handles.get(fd)!))!)};
});
vi.mock('node:child_process',()=>({spawn:mocked.spawn}));
import {createWindowsPreservationClient,type WindowsPreservationRequest,WindowsPreservationError} from '../packages/local-files/src/windows-preservation.mjs';

const hash=(text:string)=>createHash('sha256').update(text).digest('hex');
const request:WindowsPreservationRequest={schemaVersion:1,action:'preserve',parentPath:'D:\\本人 中文\\工作',expectedParent:{dev:'123',ino:'321'},basename:'稿件.txt',operationId:'3e46b59b-6ab4-4714-b6e1-350110dc5337',expectedSha256:null,expectedAclSha256:null,desiredAclPolicy:'private-current-user',draft:{base64:'YQ==',sha256:hash('a'),bytes:1}};
const success=()=>({format:'tongzhou-windows-preserved-file',schemaVersion:1,state:'applied',code:'published',phase:'complete',nativeErrorCode:0,operationId:'3e46b59b-6ab4-4714-b6e1-350110dc5337',basename:'稿件.txt',recoveryDirectory:'.tongzhou-preserve-3e46b59b-6ab4-4714-b6e1-350110dc5337',parent:{dev:'123',ino:'321'},privateArtifactsCreated:true,originalMutationAttempted:true,captured:false,published:true,restored:false,capturedIdentity:null,draftIdentity:{dev:'123',ino:'322',bytes:1,sha256:hash('a'),aclSha256:hash('private ACL'),ownerSid:'S-1-5-21-1-2-3-1001',groupSid:'S-1-5-32-544',readOnly:false,encrypted:false},expectedSha256:null,expectedAclSha256:null,desiredAclPolicy:'private-current-user',dispatchValidated:false,durability:'file-flushed-directory-durability-unverified'});
class FakeChild extends EventEmitter {
 stdout=new EventEmitter();stderr=new EventEmitter();stdin=Object.assign(new EventEmitter(),{end:vi.fn()});kill=vi.fn();
}
function client(checkPrivateStorage:(path:string,directory:boolean)=>void|Promise<void>=()=>{}){
 const descriptor=Object.getOwnPropertyDescriptor(process,'platform')!;
 try{Object.defineProperty(process,'platform',{...descriptor,value:'win32'});return createWindowsPreservationClient({componentDirectory:'D:\\私有 组件',checkPrivateStorage});}
 finally{Object.defineProperty(process,'platform',descriptor);}
}
function childWith(events:(child:FakeChild)=>void){
 const child=new FakeChild();child.stdin.end.mockImplementation(()=>{queueMicrotask(()=>events(child));});mocked.spawn.mockReturnValue(child);return child;
}
const turn=()=>new Promise<void>(resolve=>setImmediate(resolve));
beforeEach(()=>{mocked.spawn.mockReset();vi.stubEnv('SYSTEMROOT','C:\\Windows');});
afterEach(()=>{vi.unstubAllEnvs();});
describe('Windows writer transport failure containment (simulated processes, no NTFS authority)',()=>{
 it('does not resolve success before the actual close event, and transmits only the fixed request',async()=>{
  const child=childWith(child=>{child.emit('spawn');child.stdout.emit('data',Buffer.from(JSON.stringify(success())));});
  const promise=client().execute(request);let settled=false;void promise.then(()=>{settled=true;});
  await turn();expect(settled).toBe(false);expect(mocked.spawn).toHaveBeenCalledTimes(1);
  expect(JSON.parse(child.stdin.end.mock.calls[0]![0])).toEqual(request);
  child.emit('close',0,null);expect(await promise).toMatchObject({state:'applied',dispatchValidated:false});expect(child.kill).not.toHaveBeenCalled();
 });
 it('does not inherit provider keys, caller PATH, proxy or PowerShell 7 modules; keeps the parent intact',async()=>{
  vi.stubEnv('OPENAI_API_KEY','synthetic-never-real');vi.stubEnv('TZ_CAP_TOKEN','synthetic-capability');vi.stubEnv('HTTPS_PROXY','synthetic-proxy');vi.stubEnv('PSModulePath','D:\\poison\\ps7');vi.stubEnv('PATH','D:\\caller-tools');
  const before={...process.env},child=childWith(c=>{c.emit('spawn');c.stdout.emit('data',Buffer.from(JSON.stringify(success())));c.emit('close',0,null);});
  await client().execute(request);const [program,args,options]=mocked.spawn.mock.calls[0]!;
  expect(program).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');expect(args.slice(0,4)).toEqual(['-NoLogo','-NoProfile','-NonInteractive','-Command']);
  for(const name of ['OPENAI_API_KEY','TZ_CAP_TOKEN','HTTPS_PROXY'])expect(options.env).not.toHaveProperty(name);
  expect(options.env.PSModulePath).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules');expect(options.env.PATH).not.toContain('caller-tools');
  expect(options).toMatchObject({shell:false,windowsHide:true});for(const key of ['timeout','maxBuffer','signal','killSignal'])expect(options).not.toHaveProperty(key);
  expect(process.env).toEqual(before);expect(child.kill).not.toHaveBeenCalled();
 });
 it('drains excess output and waits for close, without signalling or automatically retrying the writer',async()=>{
  const child=childWith(c=>{c.emit('spawn');for(let i=0;i<4;i++){c.stdout.emit('data',Buffer.alloc(600000,97));c.stderr.emit('data',Buffer.alloc(100000,98));}});
  const promise=client().execute(request);await turn();expect(child.kill).not.toHaveBeenCalled();
  child.emit('close',0,null);await expect(promise).rejects.toMatchObject({reason:'component-result-unverified',unknown:true});expect(mocked.spawn).toHaveBeenCalledTimes(1);expect(child.kill).not.toHaveBeenCalled();
 });
 it.each(['malformed-json','partial-utf8','nonzero-exit','external-signal','stdin-error','stream-error','process-error'] as const)('keeps %s uncertain even after the process closes',async mode=>{
  const child=childWith(c=>{
   c.emit('spawn');
   c.stdout.emit('data',mode==='malformed-json'?Buffer.from('private draft, not a receipt'):mode==='partial-utf8'?Buffer.from([0xc3]):Buffer.from(JSON.stringify(success())));
   if(mode==='stdin-error')c.stdin.emit('error',Error('synthetic private failure'));
   if(mode==='stream-error')c.stdout.emit('error',Error('synthetic private failure'));
   if(mode==='process-error')c.emit('error',Error('synthetic private failure'));
   c.emit('close',mode==='nonzero-exit'?1:0,mode==='external-signal'?'SIGTERM':null);
  });
  const error=await client().execute(request).then(()=>{throw Error('unexpected success');},error=>error);
  expect(error).toBeInstanceOf(WindowsPreservationError);expect(error.unknown).toBe(true);expect(error.message).not.toMatch(/private draft|private failure/);expect(mocked.spawn).toHaveBeenCalledTimes(1);expect(child.kill).not.toHaveBeenCalled();
 });
 it('distinguishes failure to start from uncertainty after starting',async()=>{
  const child=childWith(c=>{c.emit('error',Error('synthetic missing executable'));c.emit('close',-4058,null);});
  await expect(client().execute(request)).rejects.toMatchObject({reason:'component-not-started',unknown:false});expect(child.kill).not.toHaveBeenCalled();expect(mocked.spawn).toHaveBeenCalledTimes(1);
 });
 it('keeps the verified pre-invocation host rejection, and never reports a stopped task',async()=>{
  const child=childWith(c=>{c.emit('spawn');c.stdout.emit('data',Buffer.from(JSON.stringify({format:'tongzhou-windows-preserved-file',schemaVersion:1,state:'rejected',code:'powershell-host-unavailable',dispatchValidated:false})));c.emit('close',1,null);});
  await expect(client().execute(request)).rejects.toMatchObject({reason:'powershell-host-unavailable',unknown:false});expect(child.kill).not.toHaveBeenCalled();
 });
 it('waits for an asynchronous private-storage authority before starting the component',async()=>{
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});let checks=0;
  childWith(c=>{c.emit('spawn');c.stdout.emit('data',Buffer.from(JSON.stringify(success())));c.emit('close',0,null);});
  const promise=client(async()=>{if(++checks===1)await gate;}).execute(request);
  await turn();expect(mocked.spawn).not.toHaveBeenCalled();release();
  expect(await promise).toMatchObject({state:'applied',dispatchValidated:false});expect(checks).toBe(6);expect(mocked.spawn).toHaveBeenCalledTimes(1);
 });
 it('does not start when an asynchronous authority rejects and does not reveal its private message',async()=>{
  await expect(client(async()=>{throw Error('synthetic private path and ACL');}).execute(request)).rejects.toMatchObject({reason:'component-precheck-rejected',unknown:false});
  expect(mocked.spawn).not.toHaveBeenCalled();
 });
 it('keeps a successful-looking result unverified until asynchronous postchecks complete',async()=>{
  let checks=0,release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  const child=childWith(c=>{c.emit('spawn');c.stdout.emit('data',Buffer.from(JSON.stringify(success())));c.emit('close',0,null);});
  const promise=client(async()=>{if(++checks===4){await gate;throw Object.assign(Error('synthetic private path'),{diagnosticCode:'TZ_WINDOWS_STORAGE_TIMEOUT'});}}).execute(request);
  let settled=false;void promise.then(()=>{settled=true;},()=>{settled=true;});
  await turn();expect(checks).toBe(4);expect(settled).toBe(false);release();
  await expect(promise).rejects.toMatchObject({reason:'component-postcheck-storage-timeout',unknown:true});expect(child.kill).not.toHaveBeenCalled();
 });
 it('retains an actionable precheck category without forwarding arbitrary callback error details',async()=>{
  const error=await client(()=>{throw Object.assign(Error('synthetic private path'),{diagnosticCode:'TZ_WINDOWS_STORAGE_PERMISSION_REJECTED'});}).execute(request).catch(error=>error);
  expect(error).toMatchObject({reason:'component-precheck-storage-permission-rejected',unknown:false});expect(error.message).not.toContain('private path');expect(mocked.spawn).not.toHaveBeenCalled();
 });
});
