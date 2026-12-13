/** Simulated filesystem/NTFS authority only. These tests do not establish
 * native Windows preparation, compilation, durability or dispatch approval. */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {createHash} from 'node:crypto';
import {win32,resolve,join} from 'node:path';
import {tmpdir} from 'node:os';
const state=vi.hoisted(()=>({nodes:new Map<string,any>(),handles:new Map<number,string>(),next:50000,writes:[] as string[],reads:0,onRead:undefined as undefined|((path:string)=>void),syncError:false,spawn:vi.fn(),assets:new Map<string,Buffer>()}));
vi.mock('node:fs',async()=>{
 const fs=await vi.importActual<typeof import('node:fs')>('node:fs');
 for(const name of ['file-preservation.cs','file-preservation.ps1'])state.assets.set(name,fs.readFileSync(resolve('scripts/distribution/windows',name)));
 const virtual=(path:unknown):path is string=>typeof path==='string'&&path.startsWith('D:\\');
 const missing=()=>Object.assign(Error('SYNTHETIC-NOT-FOUND'),{code:'ENOENT'});
 const node=(path:string)=>{const n=state.nodes.get(path);if(!n)throw missing();return n;};
 const stat=(path:string)=>{const n=node(path);return {dev:123n,ino:n.ino,birthtimeNs:1n,ctimeNs:1n,mtimeNs:1n,nlink:1n,size:BigInt(n.bytes?.length??0),isFile:()=>n.kind==='file',isDirectory:()=>n.kind==='directory',isSymbolicLink:()=>n.kind==='link'};};
 return {...fs,
  lstatSync:(path:any,...args:any[])=>virtual(path)?stat(path):(fs.lstatSync as any)(path,...args),
  realpathSync:(path:any,...args:any[])=>virtual(path)?(node(path).kind==='link'?'D:\\elsewhere':path):(fs.realpathSync as any)(path,...args),
  openSync:(path:any,flags:any,...args:any[])=>{
   if(!virtual(path))return (fs.openSync as any)(path,flags,...args);
   if(flags&fs.constants.O_CREAT){
    if(!(flags&fs.constants.O_EXCL))throw Error('SYNTHETIC-NO-OVERWRITE-REQUIRED');
    if(state.nodes.has(path))throw Object.assign(Error('SYNTHETIC-EXISTS'),{code:'EEXIST'});
    node(win32.dirname(path));state.nodes.set(path,{kind:'file',ino:BigInt(++state.next),bytes:Buffer.alloc(0)});
   }else node(path);
   state.handles.set(++state.next,path);return state.next;
  },
  fstatSync:(fd:number,...args:any[])=>state.handles.has(fd)?stat(state.handles.get(fd)!):(fs.fstatSync as any)(fd,...args),
  readSync:(fd:number,buffer:Buffer,offset:number,length:number,position:number)=>{
   const path=state.handles.get(fd);if(!path)return fs.readSync(fd,buffer,offset,length,position);
   const count=node(path).bytes.copy(buffer,offset,position,position+length);state.reads++;state.onRead?.(path);return count;
  },
  readFileSync:(fd:any,...args:any[])=>state.handles.has(fd)?Buffer.from(node(state.handles.get(fd)!).bytes):(fs.readFileSync as any)(fd,...args),
  writeFileSync:(fd:any,bytes:any,...args:any[])=>{const path=state.handles.get(fd);if(!path)return (fs.writeFileSync as any)(fd,bytes,...args);state.writes.push(path);node(path).bytes=Buffer.from(bytes);},
  fsyncSync:(fd:number)=>{if(!state.handles.has(fd))fs.fsyncSync(fd);else if(state.syncError)throw Object.assign(Error('SYNTHETIC-FLUSH-FAILED'),{code:'EEXIST'});},
  closeSync:(fd:number)=>{if(!state.handles.delete(fd))fs.closeSync(fd);},
 };
});
vi.mock('node:child_process',()=>({spawn:state.spawn}));
import {prepareWindowsPreservationComponents,windowsPreservationPins} from '../packages/local-files/src/windows-preservation.mjs';
const root="D:\\自选盘 中文 '空格\\同舟私有资料",unrelated=win32.join(root,'用户已有设置.json');
const sha=(bytes:string|Buffer)=>createHash('sha256').update(bytes).digest('hex');
const cache=win32.join(root,'windows-component-'+sha(Object.values(windowsPreservationPins).map(p=>p.sha256).join(':')).slice(0,32));
const source=win32.join(cache,windowsPreservationPins.source.name);
type Authority=(path:string,directory:boolean,create?:boolean)=>void|Promise<void>;
const authority:Authority=(path,directory,create)=>{
 if(create&&!state.nodes.has(path))state.nodes.set(path,{kind:'directory',ino:BigInt(++state.next)});
 const n=state.nodes.get(path);if(!n||n.kind!==(directory?'directory':'file'))throw Error('SYNTHETIC-PRIVATE-STORAGE-REFUSED');
};
const originalPlatform=Object.getOwnPropertyDescriptor(process,'platform')!;
async function prepare(checkPrivateStorage:Authority=authority,storageRoot=root){
 Object.defineProperty(process,'platform',{...originalPlatform,value:'win32'});
 try{return await prepareWindowsPreservationComponents({storageRoot,checkPrivateStorage});}
 finally{Object.defineProperty(process,'platform',originalPlatform);}
}
beforeEach(()=>{
 state.nodes.clear();state.handles.clear();state.writes.length=0;state.reads=0;state.onRead=undefined;state.syncError=false;state.spawn.mockReset();
 state.nodes.set(root,{kind:'directory',ino:1n});state.nodes.set(unrelated,{kind:'file',ino:2n,bytes:Buffer.from('SYNTHETIC-USER-KEEP')});
});
afterEach(()=>{Object.defineProperty(process,'platform',originalPlatform);});
describe('fixed Windows component preparation (simulated filesystem, no native authority)',()=>{
 it('uses the selected private drive/path, exact reviewed bytes and no compiler or configuration writes',async()=>{
  const result=await prepare();expect(result).toMatchObject({state:'prepared',directory:cache,bytes:68445,compiled:false,dispatchValidated:false});
  expect(Object.isFrozen(result.files)).toBe(true);
  for(const pin of Object.values(windowsPreservationPins)){
   const bytes=state.nodes.get(win32.join(cache,pin.name))!.bytes;
   expect(bytes).toEqual(state.assets.get(pin.name));expect(bytes.length).toBe(pin.bytes);expect(sha(bytes)).toBe(pin.sha256);
  }
  expect(state.writes).toHaveLength(2);expect(state.handles.size).toBe(0);expect(state.spawn).not.toHaveBeenCalled();
  expect(state.nodes.get(unrelated)!.bytes.toString()).toBe('SYNTHETIC-USER-KEEP');
 });
 it('reuses an exact existing preparation without overwriting or replacing its files',async()=>{
  const first=await prepare(),before=[...state.nodes].map(([p,n])=>[p,n.ino]);state.writes.length=0;
  expect(await prepare()).toEqual(first);expect(state.writes).toEqual([]);expect([...state.nodes].map(([p,n])=>[p,n.ino])).toEqual(before);expect(state.spawn).not.toHaveBeenCalled();
 });
 it('keeps a changed existing asset and refuses preparation instead of silently repairing it',async()=>{
  await prepare();state.nodes.get(source)!.bytes=Buffer.from('SYNTHETIC-USER-EDIT');state.writes.length=0;
  await expect(prepare()).rejects.toMatchObject({reason:'component-preparation-asset-invalid',unknown:false});
  expect(state.nodes.get(source)!.bytes.toString()).toBe('SYNTHETIC-USER-EDIT');expect(state.writes).toEqual([]);expect(state.spawn).not.toHaveBeenCalled();
 });
 it('retains a partial file from an interrupted preparation and never reports it ready',async()=>{
  state.nodes.set(cache,{kind:'directory',ino:3n});state.nodes.set(source,{kind:'file',ino:4n,bytes:state.assets.get(windowsPreservationPins.source.name)!.subarray(0,50)});
  await expect(prepare()).rejects.toMatchObject({reason:'component-preparation-asset-invalid',unknown:false});
  expect(state.nodes.get(source)!.bytes.length).toBe(50);expect(state.writes).toEqual([]);expect(state.spawn).not.toHaveBeenCalled();
 });
 it('does not mistake a flush failure after creation for an exact existing asset',async()=>{
  state.syncError=true;await expect(prepare()).rejects.toMatchObject({reason:'component-preparation-storage-rejected'});
  expect(state.writes).toEqual([source]);expect(state.nodes.get(source)!.bytes).toEqual(state.assets.get(windowsPreservationPins.source.name));expect(state.handles.size).toBe(0);expect(state.spawn).not.toHaveBeenCalled();
 });
 it('waits for the existing private-root authority and leaves all files alone when it refuses',async()=>{
  let refuse!:(error:Error)=>void;const gate=new Promise<void>((_,reject)=>{refuse=reject;});
  const started=prepare(async()=>{await gate;});const caught=started.catch(error=>error);
  await new Promise<void>(resolve=>setImmediate(resolve));expect(state.nodes.has(cache)).toBe(false);expect(state.writes).toEqual([]);
  refuse(Error('SYNTHETIC-PRIVATE-PATH-AND-ACL'));const error=await caught;
  expect(error).toMatchObject({reason:'component-preparation-storage-rejected',unknown:false});expect(error.message).not.toContain('SYNTHETIC');expect(state.spawn).not.toHaveBeenCalled();
 });
 it.each(['link','file'])('rejects an existing %s occupying the component directory without altering it',async kind=>{
  state.nodes.set(cache,{kind,ino:3n,bytes:Buffer.from('SYNTHETIC-KEEP')});
  await expect(prepare()).rejects.toMatchObject({reason:'component-preparation-storage-rejected'});
  expect(state.nodes.get(cache)!.kind).toBe(kind);expect(state.nodes.get(cache)!.bytes.toString()).toBe('SYNTHETIC-KEEP');expect(state.writes).toEqual([]);
 });
 it('refuses a root replacement during asynchronous directory preparation before writing an asset',async()=>{
  await expect(prepare(async(path,directory,create)=>{await authority(path,directory,create);if(path===cache)state.nodes.get(root)!.ino=9007199254740993n;})).rejects.toMatchObject({reason:'component-preparation-directory-changed'});
  expect(state.writes).toEqual([]);expect(state.spawn).not.toHaveBeenCalled();
 });
 it('retains its first public asset but stops if the root changes during the first file audit',async()=>{
  await expect(prepare(async(path,directory,create)=>{await authority(path,directory,create);if(path===source)state.nodes.get(root)!.ino=9007199254740993n;})).rejects.toMatchObject({reason:'component-preparation-directory-changed'});
  expect(state.writes).toEqual([source]);expect(state.nodes.get(source)!.bytes).toEqual(state.assets.get(windowsPreservationPins.source.name));expect(state.spawn).not.toHaveBeenCalled();
 });
 it('rejects an asset replaced during its exact read and closes the held descriptor',async()=>{
  state.onRead=path=>{if(path===source){state.nodes.get(source)!.ino+=1n;state.onRead=undefined;}};
  await expect(prepare()).rejects.toMatchObject({reason:'component-preparation-asset-changed'});
  expect(state.handles.size).toBe(0);expect(state.writes).toEqual([source]);expect(state.spawn).not.toHaveBeenCalled();
 });
 it('rejects UNC/alias paths and an overlong cache path before any authority or mutation',async()=>{
  const check=vi.fn(authority);
  for(const value of ['\\\\host\\share','D:/自选目录','D:\\中文\\..\\else','D:\\'+('长'.repeat(185))])await expect(prepare(check,value)).rejects.toMatchObject({unknown:false});
  expect(check).not.toHaveBeenCalled();expect(state.writes).toEqual([]);expect(state.spawn).not.toHaveBeenCalled();
 });
 it.runIf(originalPlatform.value!=='win32')('does not prepare Windows files on another operating system',async()=>{
  const check=vi.fn(authority);await expect(prepareWindowsPreservationComponents({storageRoot:root,checkPrivateStorage:check})).rejects.toMatchObject({reason:'unsupported-platform'});
  expect(check).not.toHaveBeenCalled();expect(state.writes).toEqual([]);
 });
 it('bundles both pinned assets with their exact reviewed source declarations',async()=>{
  const fs=await vi.importActual<typeof import('node:fs')>('node:fs'),program=JSON.parse(fs.readFileSync(resolve('apps/server/src/agent-client-program.json'),'utf8'));
  for(const pin of Object.values(windowsPreservationPins)){
   expect(program.code).toContain(state.assets.get(pin.name)!.toString('base64'));
   expect(program.sources['scripts/distribution/windows/'+pin.name]).toBe(pin.sha256);
  }
  expect(program.code).not.toMatch(/__TZ_WINDOWS_PRESERVATION_(?:SOURCE|LAUNCHER)__/);
  expect(program.sources['packages/local-files/src/windows-preservation.mjs']).toBe(sha(fs.readFileSync(resolve('packages/local-files/src/windows-preservation.mjs'))));
 });
 it.runIf(originalPlatform.value!=='win32')('rejects the actual standalone preparation command on Mac without creating files',async()=>{
  const fs=await vi.importActual<typeof import('node:fs')>('node:fs'),cp=await vi.importActual<typeof import('node:child_process')>('node:child_process');
  const folder=fs.mkdtempSync(join(tmpdir(),'tz-windows-preparation-guard-')),client=join(folder,'client.mjs');
  const program=JSON.parse(fs.readFileSync(resolve('apps/server/src/agent-client-program.json'),'utf8'));fs.writeFileSync(client,program.code,{mode:0o600});
  const before=fs.readdirSync(folder),run=cp.spawnSync(process.execPath,[client,'--prepare-windows-components',folder],{stdio:['ignore','pipe','pipe'],encoding:'utf8',maxBuffer:32768});
  expect(run.error).toBeUndefined();expect(run.signal).toBeNull();expect(run.status).toBe(1);expect(run.stdout).toBe('');
  expect(JSON.parse(run.stderr)).toMatchObject({status:'incomplete',diagnosticCode:'TZ_AGENT_WINDOWS_COMPONENT_PREPARATION',identityPreserved:true});expect(run.stderr).not.toContain(folder);expect(fs.readdirSync(folder)).toEqual(before);
  // Exact disposable synthetic script only, after the real child has closed.
  fs.rmSync(folder,{recursive:true});
 });
});
