import {afterEach,expect,it} from 'vitest';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {basename,join} from 'node:path';
import {tmpdir} from 'node:os';
import {Engine} from '../apps/server/src/engine.js';
import {Auth} from '../apps/server/src/auth.js';
import {Collab} from '../apps/server/src/collab.js';
import {readExportPackage} from '../apps/server/src/export-download.js';
import {backup,restore} from '../scripts/backup.js';
import type {ExportManifest} from '../packages/contracts/src/index.js';

const roots:string[]=[];
afterEach(async()=>{for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
const forbiddenRuntime=()=>{throw Error('synthetic restore test must not start any runtime');};
async function fixture(){
 const area=await mkdtemp(join(tmpdir(),'backup-export-portability-'));roots.push(area);
 const source=join(area,'source'),engine=new Engine(source,forbiddenRuntime,true),auth=new Auth(engine.store);
 const owner=auth.bootstrap(auth.prepareBootstrap()!,'合成恢复用户','synthetic-password'),collab=new Collab(engine,auth),project=collab.createProject(owner.user.id,{name:'合成恢复工程'});
 const task=engine.createTask({title:'合成文稿',goal:'不调用模型',criteria:'保持准确成果',kind:'document',developer:'codex',reviewer:'hermes'},project.id,owner.user.id);
 const version=await engine.manualVersion(task.id,'# 合成成果\n\n仅用于备份路径回归。\n',owner.user.id);engine.adopt(task.id,version.id,owner.user.id,null);await engine.export(task.id);
 const exported=engine.store.all<ExportManifest>('export')[0]!,bytes=await readExportPackage(engine,collab,exported.id,owner.user.id);
 let closed=false;const close=async()=>{if(!closed){closed=true;await engine.shutdown();}};
 return {area,source,engine,owner,task,version,exported,bytes,close,folder:basename(exported.path),archive:join(area,'archive'),recovered:join(area,'recovered')};
}

it.each(['windows-backslash','windows-slash','posix','posix-backslash-parent','legacy'] as const)('restores a %s export with its original ID and byte-identical downloadable package',async origin=>{
 const f=await fixture();let restored:Engine|undefined;
 try{
  const path=origin==='windows-backslash'?`C:\\合成 资料\\exports\\${f.folder}`:origin==='windows-slash'?`D:/合成 资料/exports/${f.folder}`:origin==='posix-backslash-parent'?`/synthetic/资料\\目录/exports/${f.folder}`:origin==='legacy'?`.local/exports/${f.folder}`:`/synthetic/资料/exports/${f.folder}`;
  f.engine.store.put('export',{...f.exported,path});await f.close();
  await backup(f.source,f.archive);await restore(f.archive,f.recovered);
  restored=new Engine(f.recovered,forbiddenRuntime,true);const manifest=restored.store.get<ExportManifest>('export',f.exported.id),collab=new Collab(restored,new Auth(restored.store));
  expect(manifest).toMatchObject({id:f.exported.id,versionId:f.version.id,taskId:f.task.id,available:true,path:join(f.recovered,'exports',f.folder),originalPath:path});
  expect(await readExportPackage(restored,collab,manifest.id,f.owner.user.id)).toEqual(f.bytes);
  expect(await readFile(join(f.recovered,'exports',f.folder,'document.md'))).toEqual(await readFile(join(f.source,'exports',f.folder,'document.md')));
  expect(restored.store.all('run')).toHaveLength(0);
 }finally{await restored?.shutdown();await f.close();}
});

it.each(['traversal','wrong-parent','drive-relative','unc','unc-slash','posix-wrong-parent','posix-folder-backslash','ads','empty-component'] as const)('does not attach a manifest directory to a %s source path',async kind=>{
 const f=await fixture();
 try{
  const path=kind==='traversal'?`C:\\source\\exports\\..\\${f.folder}`:kind==='wrong-parent'?`C:\\source\\other\\${f.folder}`:
   kind==='drive-relative'?`C:exports\\${f.folder}`:kind==='unc'?`\\\\server\\share\\exports\\${f.folder}`:
   kind==='unc-slash'?`//server/share/exports/${f.folder}`:kind==='posix-wrong-parent'?`/synthetic/exports\\other/${f.folder}`:
   kind==='posix-folder-backslash'?`/synthetic/exports/${f.folder}\\suffix`:kind==='ads'?`C:\\source\\exports\\${f.folder}:stream`:`/source//exports/${f.folder}`;
  f.engine.store.put('export',{...f.exported,path});await f.close();await backup(f.source,f.archive);
  await expect(restore(f.archive,f.recovered)).rejects.toThrow('导出记录路径');
  expect(await readFile(join(f.source,'exports',f.folder,'document.md'),'utf8')).toBe(f.version.files[0]!.content);
 }finally{await f.close();}
});

it('a valid foreign export path cannot make files omitted from the backup available',async()=>{
 const f=await fixture();let restored:Engine|undefined;
 try{
  f.engine.store.put('export',{...f.exported,path:`C:\\synthetic\\exports\\${f.folder}`});await f.close();
  await rm(join(f.source,'exports',f.folder),{recursive:true});await backup(f.source,f.archive);await restore(f.archive,f.recovered);
  restored=new Engine(f.recovered,forbiddenRuntime,true);
  expect(restored.store.get<ExportManifest>('export',f.exported.id).available).toBe(false);
  await expect(readExportPackage(restored,new Collab(restored,new Auth(restored.store)),f.exported.id,f.owner.user.id)).rejects.toThrow();
  expect(restored.store.get('version',f.version.id)).toEqual(f.version);
 }finally{await restored?.shutdown();await f.close();}
});
