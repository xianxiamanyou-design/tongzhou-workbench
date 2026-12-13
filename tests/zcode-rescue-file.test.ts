import {afterEach,describe,expect,it,vi} from 'vitest';
import {constants,writeFileSync,chmodSync} from 'node:fs';
import {chmod,link,lstat,mkdir,mkdtemp,open,readFile,realpath,rename,rm,symlink,writeFile,type FileHandle} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import * as children from 'node:child_process';
import {copyZCodeRescueFile,inspectZCodeRescueFileHelper,ZCodeRescueFileError} from '../scripts/distribution/zcode-rescue-file.js';

const spawnControl=vi.hoisted(()=>({invoke:undefined as undefined|((actual:()=>children.ChildProcess)=>children.ChildProcess)}));
vi.mock('node:child_process',async original=>{
 const actual=await original<typeof import('node:child_process')>();
 return {...actual,spawn:vi.fn((...args:unknown[])=>{
  const run=()=>Reflect.apply(actual.spawn,undefined,args) as children.ChildProcess;
  return spawnControl.invoke?spawnControl.invoke(run):run();
 })};
});

const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const roots:string[]=[],handles:FileHandle[]=[];
afterEach(async()=>{vi.useRealTimers();vi.restoreAllMocks();vi.clearAllMocks();spawnControl.invoke=undefined;for(const handle of handles.splice(0))await handle.close();for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
const mac=describe.skipIf(process.platform!=='darwin');
async function fixture(){
 const base=await realpath(await mkdtemp(join(tmpdir(),'tongzhou-rescue-fd-')));roots.push(base);
 const old=join(base,'原 资料'),parent=join(base,'救援 父目录'),target=join(parent,'data');
 await mkdir(old,{mode:0o700});await mkdir(parent,{mode:0o700});await mkdir(target,{mode:0o700});
 const sourcePath=join(old,'zcode-host-deployment.json'),bytes=Buffer.from('{"synthetic":"public manifest only"}\n');
 await writeFile(sourcePath,bytes,{mode:0o600});
 const source=await open(sourcePath,constants.O_RDONLY|constants.O_NOFOLLOW),directory=await open(target,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
 handles.push(source,directory);return {base,old,parent,target,sourcePath,bytes,source,directory};
}
mac('fixed-FD native rescue copy (real small child processes, no Host)',()=>{
 it('verifies the fixed publisher helper without launching a process',async()=>{
  const spawn=vi.mocked(children.spawn);const pin=await inspectZCodeRescueFileHelper();
  expect(pin).toEqual({format:1,sourceSha256:'60830f3f4c35210b6574d3d3d17774b8d6206610bb9393970a7e436415552675',sourceBytes:7927,
   helperSha256:'6a2533f5ae7ac5cf0bc09789e192c66ff31b57c107d8b89b50b827cef1a5b209',helperBytes:100464});expect(spawn).not.toHaveBeenCalled();
 });
 it('publishes exact private bytes atomically and observes real exit/close without changing descriptor offset',async()=>{
  const f=await fixture(),spawn=vi.mocked(children.spawn),kill=vi.spyOn(process,'kill');
  await f.source.read(Buffer.alloc(1),0,1,null);
  const result=await copyZCodeRescueFile(f.source,f.directory);
  expect(result).toMatchObject({state:'copied',source:{sha256:sha(f.bytes),size:f.bytes.length},targetFile:{sha256:sha(f.bytes)},fileSynced:true,directorySynced:true});
  const next=Buffer.alloc(1);await f.source.read(next,0,1,null);expect(next[0]).toBe(f.bytes[1]);
  const path=join(f.target,'zcode-host-deployment.json');expect(await readFile(path)).toEqual(f.bytes);expect((await lstat(path)).mode&0o777).toBe(0o600);
  await expect(lstat(join(f.target,'.zcode-host-deployment.pending'))).rejects.toMatchObject({code:'ENOENT'});
  expect(await readFile(f.sourcePath)).toEqual(f.bytes);expect(spawn).toHaveBeenCalledOnce();expect(kill).not.toHaveBeenCalled();
  expect(spawn.mock.results[0].value.exitCode).toBe(0);
 });
 it('an ancestor swapped to a symlink cannot redirect the directory descriptor into old source data',async()=>{
  const f=await fixture(),moved=join(f.base,'原救援父目录');
  await mkdir(join(f.old,'data'),{mode:0o700});await rename(f.parent,moved);await symlink(f.old,f.parent);
  await copyZCodeRescueFile(f.source,f.directory);
  expect(await readFile(join(moved,'data/zcode-host-deployment.json'))).toEqual(f.bytes);
  await expect(lstat(join(f.old,'data/zcode-host-deployment.json'))).rejects.toMatchObject({code:'ENOENT'});
  expect(await readFile(f.sourcePath)).toEqual(f.bytes);
  // Only an outer path-aware authority can reject this detached result; the
  // low-level diagnostic does not pretend to bind the caller's named path.
 });
 it.each(['final','pending','final-symlink','pending-symlink','final-hardlink','pending-hardlink'])('refuses existing %s without following, overwriting or deleting it',async mode=>{
  const f=await fixture(),path=join(f.target,mode.startsWith('final')?'zcode-host-deployment.json':'.zcode-host-deployment.pending'),other=join(f.base,'public sentinel');
  await writeFile(other,'KEEP EXISTING',{mode:0o600});
  if(mode.endsWith('symlink'))await symlink(other,path);else if(mode.endsWith('hardlink'))await link(other,path);else await writeFile(path,'KEEP EXISTING',{mode:0o600});
  const work=copyZCodeRescueFile(f.source,f.directory);await expect(work).rejects.toMatchObject({reason:'helper-rejected',unknown:false});
  const error=await work.catch(value=>value) as ZCodeRescueFileError;
  expect((await error.closeObservation!).code).toBe(1);expect(error.ownedChild!.exitCode).toBe(1);
  expect(await readFile(path,'utf8')).toBe('KEEP EXISTING');expect(await readFile(other,'utf8')).toBe('KEEP EXISTING');expect(await readFile(f.sourcePath)).toEqual(f.bytes);
 });
 it.each(['public-source','public-target','oversize','empty','hardlinked-source','directory-source','file-target'])('rejects %s before starting native copy',async mode=>{
  const f=await fixture();let source=f.source,directory=f.directory;
  if(mode==='public-source')await chmod(f.sourcePath,0o644);else if(mode==='public-target')await chmod(f.target,0o755);
  else if(mode==='oversize')await writeFile(f.sourcePath,Buffer.alloc(100*1024+1));else if(mode==='empty')await writeFile(f.sourcePath,'');
  else if(mode==='hardlinked-source')await link(f.sourcePath,join(f.base,'other source link'));
  else if(mode==='directory-source')source=f.directory;else directory=f.source;
  const spawn=vi.mocked(children.spawn);await expect(copyZCodeRescueFile(source,directory)).rejects.toBeInstanceOf(ZCodeRescueFileError);expect(spawn).not.toHaveBeenCalled();
  await expect(lstat(join(f.target,'zcode-host-deployment.json'))).rejects.toMatchObject({code:'ENOENT'});
 });
 it('native copy refuses a source descriptor opened for write even when its private metadata is valid',async()=>{
  const f=await fixture(),rw=await open(f.sourcePath,constants.O_RDWR|constants.O_NOFOLLOW);handles.push(rw);
  await expect(copyZCodeRescueFile(rw,f.directory)).rejects.toMatchObject({reason:'helper-rejected',unknown:false});expect(await readFile(f.sourcePath)).toEqual(f.bytes);
  await expect(lstat(join(f.target,'.zcode-host-deployment.pending'))).rejects.toMatchObject({code:'ENOENT'});
 });
 it.each(['source-bytes','target-permissions'])('a deterministic %s change after parent snapshot is rejected by the real child before creating files',async mode=>{
  const f=await fixture();
  spawnControl.invoke=(actual)=>{
   if(mode==='source-bytes')writeFileSync(f.sourcePath,Buffer.alloc(f.bytes.length,0x78));else chmodSync(f.target,0o755);
   return actual();
  };
  await expect(copyZCodeRescueFile(f.source,f.directory)).rejects.toMatchObject({reason:'helper-rejected',unknown:false});
  await expect(lstat(join(f.target,'zcode-host-deployment.json'))).rejects.toMatchObject({code:'ENOENT'});
  await expect(lstat(join(f.target,'.zcode-host-deployment.pending'))).rejects.toMatchObject({code:'ENOENT'});
 });
});
mac('strict supervisor evidence (synthetic event seam, no native process)',()=>{
 async function fakeProcess(){
  const f=await fixture(),fake=Object.assign(new EventEmitter(),{pid:400000001,stdout:new PassThrough(),stderr:new PassThrough(),kill:vi.fn()});
  let started!:()=>void;const spawnObserved=new Promise<void>(accept=>started=accept);
  const spawn=vi.mocked(children.spawn);spawnControl.invoke=()=>{started();return fake as unknown as children.ChildProcess;};
  return {...f,fake,spawn,spawnObserved};
 }
 it('exit without actual close times out as unknown, keeps its handle, drains later close and never signals or retries',async()=>{
  vi.useFakeTimers();const f=await fakeProcess(),work=copyZCodeRescueFile(f.source,f.directory),failure=work.catch(error=>error);
  await f.spawnObserved;f.fake.emit('exit',0,null);await vi.advanceTimersByTimeAsync(5000);
  const error=await failure as ZCodeRescueFileError;expect(error).toMatchObject({reason:'helper-timeout',unknown:true,pid:f.fake.pid});expect(error.ownedChild).toBe(f.fake);
  expect(f.spawn).toHaveBeenCalledOnce();expect(f.fake.kill).not.toHaveBeenCalled();f.fake.emit('close',0,null);expect(await error.closeObservation).toEqual({code:0,signal:null});
 });
 it('a close without matching exit identity cannot produce a successful receipt',async()=>{
  const f=await fakeProcess(),work=copyZCodeRescueFile(f.source,f.directory),failure=work.catch(error=>error);
  await f.spawnObserved;f.fake.emit('close',0,null);expect(await failure).toMatchObject({reason:'helper-exit-unproven',unknown:true});expect(f.spawn).toHaveBeenCalledOnce();expect(f.fake.kill).not.toHaveBeenCalled();
 });
 it('bounds stdout without assuming the owned child stopped or starting another',async()=>{
  const f=await fakeProcess(),work=copyZCodeRescueFile(f.source,f.directory),failure=work.catch(error=>error);
  await f.spawnObserved;f.fake.stdout.write(Buffer.alloc(4097));expect(await failure).toMatchObject({reason:'helper-output-limit',unknown:true});
  f.fake.emit('exit',0,null);f.fake.emit('close',0,null);expect(f.fake.kill).not.toHaveBeenCalled();expect(f.spawn).toHaveBeenCalledOnce();
 });
});
