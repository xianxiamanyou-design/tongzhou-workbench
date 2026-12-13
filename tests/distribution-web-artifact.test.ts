import {afterEach,expect,it} from 'vitest';
import {link,mkdir,mkdtemp,readFile,readdir,realpath,rm,symlink,writeFile} from 'node:fs/promises';
import {basename,dirname,join,resolve} from 'node:path';
import {buildPlatformPackage,snapshotPlatformSource,sourceDirectories,type PackageOptions} from '../scripts/distribution/package.js';
import {releaseSourceHash,sha256,verifyPackage,type ReleaseManifest} from '../scripts/distribution/manifest.mjs';
import {copyWebArtifact,createWebArtifact,parseWebArtifact,readWebArtifactInput,requiresWebArtifact,verifyWebArtifact,webArtifactBytes,type WebArtifactDescriptor} from '../scripts/distribution/web-artifact.mjs';

const temporary:string[]=[];
afterEach(async()=>{for(const root of temporary.splice(0))await rm(root,{recursive:true,force:true});});
const contract={format:'tongzhou-web-artifact-contract',schemaVersion:1,required:true};
const put=async(path:string,bytes:string|Buffer)=>{await mkdir(dirname(path),{recursive:true,mode:0o700});await writeFile(path,bytes,{mode:0o644});};
async function fixture(required=true) {
  const local=resolve('.local');await mkdir(local,{recursive:true,mode:0o700});
  const root=await realpath(await mkdtemp(join(local,'web-artifact 中文 ')));temporary.push(root);
  const source=join(root,'源码 空格');
  for(const path of sourceDirectories)await mkdir(join(source,path),{recursive:true,mode:0o700});
  for(const path of ['package.json','package-lock.json','tsconfig.json','apps/web/index.html','apps/web/vite.config.ts'])await put(join(source,path),path.endsWith('.json')?'{}':'SYNTHETIC_SOURCE');
  if(required)await put(join(source,'scripts/distribution/web-artifact-contract.json'),JSON.stringify(contract));
  const snapshot=await snapshotPlatformSource(source);
  const webArtifact={sourceHash:snapshot.sourceHash,files:[{path:'index.html',bytes:Buffer.from('<main>候选网页</main>')},{path:'assets/main.js',bytes:Buffer.from('console.log("SYNTHETIC_WEB");')}]};
  const options:PackageOptions={target:'darwin-arm64',version:'0.0.0-test',releaseId:'synthetic-web',entrypoint:'start.command',entryFiles:[{path:'start.command',bytes:Buffer.from('#!/bin/sh\nexit 0\n'),mode:0o755}],...(required?{webArtifact}:{})};
  return {root,source,snapshot,webArtifact,options,output:join(root,'packages')};
}
async function packaged() {const f=await fixture();return {...f,...await buildPlatformPackage(f.source,f.output,f.options)};}
async function rewriteDescriptor(p:{directory:string;manifest:ReleaseManifest},change:(descriptor:WebArtifactDescriptor)=>unknown) {
  const old=JSON.parse((await readFile(join(p.directory,'prebuilt-web.json'))).toString()),bytes=Buffer.from(JSON.stringify(change(old)));
  await put(join(p.directory,'prebuilt-web.json'),bytes);
  const entry=p.manifest.files.find(file=>file.path==='prebuilt-web.json')!;entry.size=bytes.length;entry.sha256=sha256(bytes);
  p.manifest.releaseId=`synthetic-web-w${sha256(bytes).slice(0,12)}`;
  await put(join(p.directory,'release-manifest.json'),JSON.stringify(p.manifest));
}

it('packages exactly source-bound immutable web bytes and copies only its complete exclusive destination',async()=>{
  const p=await packaged(),verified=await verifyWebArtifact(p.directory,p.manifest);
  expect(verified).not.toBeNull();expect(verified!.sourceHash).toBe(p.snapshot.sourceHash);
  expect(p.manifest.sourceHash).toBe(releaseSourceHash(p.manifest.files));
  expect(p.manifest.releaseId).toBe(`synthetic-web-w${verified!.artifactHash.slice(0,12)}`);
  expect(p.manifest.files.filter(file=>file.path.startsWith('source/apps/web/dist/'))).toEqual([]);
  expect(await verifyPackage(p.directory)).toMatchObject({manifest:{sourceHash:p.snapshot.sourceHash}});
  const files=await copyWebArtifact(p.directory,p.manifest);
  expect(files).toEqual(verified!.files.map(file=>({...file,path:`source/apps/web/dist/${file.path}`})));
  expect(await readFile(join(p.directory,'source/apps/web/dist/index.html'),'utf8')).toBe('<main>候选网页</main>');
  await expect(copyWebArtifact(p.directory,p.manifest)).rejects.toThrow();
  expect(await readFile(join(p.directory,'source/apps/web/dist/index.html'),'utf8')).toBe('<main>候选网页</main>');
});

it('reuses one byte snapshot for three targets and gives changed artifacts a different release identity without changing sourceHash',async()=>{
  const f=await fixture(),artifacts=[];
  for(const target of ['darwin-arm64','darwin-x64','win32-x64'] as const) {
    const p=await buildPlatformPackage(f.source,join(f.output,target),{...f.options,target});
    artifacts.push((await verifyWebArtifact(p.directory,p.manifest))!);
    expect(p.manifest.sourceHash).toBe(f.snapshot.sourceHash);
  }
  expect(new Set(artifacts.map(artifact=>artifact.artifactHash)).size).toBe(1);
  const p=await buildPlatformPackage(f.source,join(f.output,'changed'),{...f.options,webArtifact:{...f.webArtifact,files:[{path:'index.html',bytes:Buffer.from('NEW_SYNTHETIC_WEB')}]}});
  expect(p.manifest.sourceHash).toBe(f.snapshot.sourceHash);expect(p.manifest.releaseId).not.toContain(artifacts[0]!.artifactHash.slice(0,12));
});

it('keeps a genuine old source-only package compatible without inventing a web artifact',async()=>{
  const f=await fixture(false),p=await buildPlatformPackage(f.source,f.output,f.options);
  expect(p.manifest.releaseId).toBe('synthetic-web');
  expect(await verifyWebArtifact(p.directory,p.manifest)).toBeNull();expect(await copyWebArtifact(p.directory,p.manifest)).toBeNull();
});

it.each([
  ['0.2.100',false],['0.3.0-preview.4',false],['0.3.0-preview.9',false],['0.3.0-preview.44',false],
  ['0.3.0-preview.45',true],['0.3.0-preview.045',true],['0.3.0-preview.100',true],['0.3.0-preview.450',true],
  ['0.3.0',true],['0.3.1',true],['0.4.0',true],['0.30.0',true],['1.0.0',true],['999999999999999999999.0.0',true],
] as const)('compares artifact-required version %s numerically', (version,required)=>{
  expect(requiresWebArtifact(version,'plain-legacy-id')).toBe(required);
  expect(requiresWebArtifact(version,'plain-id-w012345abcdef')).toBe(true);
  expect(requiresWebArtifact(version,'plain-id-w012345abcdef-appended')).toBe(true);
});

it.each(['keep-artifact-id','remove-id-but-C45'] as const)('rejects deleting all three artifact markers from both files and manifest: %s',async kind=>{
  const p=await packaged();
  await Promise.all(['prebuilt-web','prebuilt-web.json','source/scripts/distribution/web-artifact-contract.json'].map(path=>rm(join(p.directory,path),{recursive:true})));
  p.manifest.files=p.manifest.files.filter(file=>file.path!=='prebuilt-web.json'&&!file.path.startsWith('prebuilt-web/')&&file.path!=='source/scripts/distribution/web-artifact-contract.json');
  p.manifest.sourceHash=releaseSourceHash(p.manifest.files);
  if(kind==='remove-id-but-C45'){p.manifest.releaseId='removed-every-marker';p.manifest.version='0.3.0-preview.45';}
  await put(join(p.directory,'release-manifest.json'),JSON.stringify(p.manifest));
  await expect(verifyWebArtifact(p.directory,p.manifest)).rejects.toThrow('预构建网页');
  await expect(copyWebArtifact(p.directory,p.manifest)).rejects.toThrow('预构建网页');
});

it.each(['0.3.0-preview.45','0.3.1','0.4.0','1.0.0','artifact-id'] as const)('publisher refuses new %s source with every artifact marker absent before output creation',async version=>{
  const f=await fixture(false),options={...f.options,version:version==='artifact-id'?'0.3.0-preview.44':version,releaseId:version==='artifact-id'?'source-w012345abcdef':'plain-id'};
  await expect(buildPlatformPackage(f.source,f.output,options)).rejects.toThrow('必须声明预构建网页契约');
  await expect(readdir(f.output)).rejects.toMatchObject({code:'ENOENT'});
});

it.each(['0.2.100','0.3.0-preview.44'] as const)('retains marker-free old %s package behavior through an OS-style parent directory alias',async version=>{
  const f=await fixture(false),p=await buildPlatformPackage(f.source,f.output,{...f.options,version});
  const alias=join(f.root,'parent-alias');await symlink(f.output,alias,'junction');
  const aliased=join(alias,basename(p.directory));
  expect(await verifyWebArtifact(aliased,p.manifest)).toBeNull();
  expect(await verifyPackage(aliased)).toMatchObject({manifest:{version}});
});

it.each(['missing','different-source'] as const)('new source contract refuses %s artifact before reserving an output package',async kind=>{
  const f=await fixture();
  await expect(buildPlatformPackage(f.source,f.output,{...f.options,webArtifact:kind==='missing'?undefined:{...f.webArtifact,sourceHash:'0'.repeat(64)}})).rejects.toThrow('匹配的预构建网页');
  await expect(readdir(f.output)).rejects.toMatchObject({code:'ENOENT'});
});

it.each(['descriptor','contract','artifact-root'] as const)('never falls back to a legacy build after a declared %s disappears',async kind=>{
  const p=await packaged(),path=kind==='descriptor'?'prebuilt-web.json':kind==='contract'?'source/scripts/distribution/web-artifact-contract.json':'prebuilt-web';
  await rm(join(p.directory,path),{recursive:true});await expect(verifyWebArtifact(p.directory,p.manifest)).rejects.toThrow();
  await expect(copyWebArtifact(p.directory,p.manifest)).rejects.toThrow();
  await expect(readFile(join(p.directory,'source/apps/web/dist/index.html'))).rejects.toMatchObject({code:'ENOENT'});
});

it.each(['bytes','missing-file','extra-file','extra-directory','symlink','hardlink','linked-parent'] as const)('rejects web %s before creating installed output',async kind=>{
  const p=await packaged(),asset=join(p.directory,'prebuilt-web/assets/main.js');
  if(kind==='bytes')await put(asset,'CHANGED_BYTES');
  if(kind==='missing-file')await rm(asset);
  if(kind==='extra-file')await put(join(p.directory,'prebuilt-web/extra.txt'),'EXTRA');
  if(kind==='extra-directory')await mkdir(join(p.directory,'prebuilt-web/extra-empty'));
  if(kind==='symlink'||kind==='hardlink') {
    const outside=join(p.root,'outside.js');await put(outside,'console.log("SYNTHETIC_WEB");');await rm(asset);
    if(kind==='symlink')await symlink(outside,asset);else await link(outside,asset);
  }
  if(kind==='linked-parent') {
    const outside=join(p.root,'outside-assets');await mkdir(outside);await put(join(outside,'main.js'),'console.log("SYNTHETIC_WEB");');
    await rm(dirname(asset),{recursive:true});await symlink(outside,dirname(asset),'junction');
  }
  await expect(copyWebArtifact(p.directory,p.manifest)).rejects.toThrow();
  await expect(readFile(join(p.directory,'source/apps/web/dist/index.html'))).rejects.toMatchObject({code:'ENOENT'});
});

it.each(['sourceHash','fileHash','extra-key','not-required','unregistered-artifact','descriptor-link'] as const)('rejects descriptor or contract %s even if the top manifest byte hash is refreshed',async kind=>{
  const p=await packaged();
  if(kind==='sourceHash')await rewriteDescriptor(p,d=>({...d,sourceHash:'0'.repeat(64)}));
  if(kind==='fileHash')await rewriteDescriptor(p,d=>({...d,files:d.files.map(file=>({...file,sha256:'0'.repeat(64)}))}));
  if(kind==='extra-key')await rewriteDescriptor(p,d=>({...d,execute:'SYNTHETIC_MUST_NOT_EXECUTE'}));
  if(kind==='not-required') {
    const path='source/scripts/distribution/web-artifact-contract.json',bytes=Buffer.from(JSON.stringify({...contract,required:false}));await put(join(p.directory,path),bytes);
    const entry=p.manifest.files.find(file=>file.path===path)!;entry.size=bytes.length;entry.sha256=sha256(bytes);
  }
  if(kind==='unregistered-artifact')p.manifest.files=p.manifest.files.filter(file=>file.path!=='prebuilt-web/assets/main.js');
  if(kind==='descriptor-link') {
    const path=join(p.directory,'prebuilt-web.json'),outside=join(p.root,'outside-descriptor');await put(outside,await readFile(path));await rm(path);await symlink(outside,path);
  }
  await expect(verifyWebArtifact(p.directory,p.manifest)).rejects.toThrow();
});

it('captures publisher output without including a private cache and detects subsequent source changes',async()=>{
  const f=await fixture(),web=join(f.root,'publisher-dist');
  await put(join(web,'assets/main.js'),'SYNTHETIC_JS');await put(join(web,'index.html'),'SYNTHETIC_HTML');
  await put(join(f.source,'.local/private.txt'),'SYNTHETIC_NOT_A_RELEASE_FILE');
  await put(join(f.source,'node_modules/cache.json'),'SYNTHETIC_NOT_A_RELEASE_FILE');
  const before=await snapshotPlatformSource(f.source),artifact=await readWebArtifactInput(web,before.sourceHash);
  expect(before.sourceHash).toBe(f.snapshot.sourceHash);expect(artifact.files.map(file=>file.path)).toEqual(['assets/main.js','index.html']);
  await put(join(f.source,'apps/web/src/changed.ts'),'SYNTHETIC_CHANGED_SOURCE');
  const after=await snapshotPlatformSource(f.source);expect(after.sourceHash).not.toBe(before.sourceHash);
  await expect(buildPlatformPackage(f.source,f.output,{...f.options,webArtifact:artifact})).rejects.toThrow('匹配的预构建网页');
});

it.each(['../escape.js','/absolute.js','assets\\escape.js','assets/../escape.js','assets/.hidden.js','assets/con','INDEX.HTML'] as const)('rejects unsafe or colliding descriptor path %s',async path=>{
  expect(()=>createWebArtifact('1'.repeat(64),[{path:'index.html',size:0,sha256:'2'.repeat(64)},{path,size:0,sha256:'2'.repeat(64)}])).toThrow();
});

it('requires exact ordered descriptor fields and round-trips its stable publisher bytes',()=>{
  const value=createWebArtifact('1'.repeat(64),[{path:'index.html',size:0,sha256:'2'.repeat(64)},{path:'assets/a.js',size:1,sha256:'3'.repeat(64)}]);
  expect(parseWebArtifact(JSON.parse(webArtifactBytes(value).toString()))).toEqual(value);
  expect(()=>parseWebArtifact({...value,files:[...value.files].reverse()})).toThrow();
  expect(()=>parseWebArtifact({...value,files:[]})).toThrow();
  expect(()=>parseWebArtifact({...value,files:[{...value.files[0]!,size:NaN},value.files[1]!]})).toThrow();
  expect(()=>createWebArtifact(value.sourceHash,[...value.files,{path:'index.html/child',size:0,sha256:'2'.repeat(64)}])).toThrow();
  expect(()=>createWebArtifact(value.sourceHash,[...value.files,{path:'ASSETS/other.js',size:0,sha256:'2'.repeat(64)}])).toThrow();
});
