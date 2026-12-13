/** Fixed publisher-built UI; never invokes a compiler or follows a file link. */
import {lstat,mkdir,open,readdir,realpath} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {releaseLimits,releasePath,releaseRegularFile,releaseSourceHash,sha256} from './manifest.mjs';

export const webArtifactContractPath='source/scripts/distribution/web-artifact-contract.json';
const descriptorPath='prebuilt-web.json',webDirectory='prebuilt-web';
const fail=()=>{throw Error('预构建网页缺失、变化或不属于本次源码；未构建或切换版本，旧资料已保留');};
const keys=(value,names)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===names.length&&names.every(name=>Object.hasOwn(value,name));
const hex=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const sorted=files=>[...files].sort((a,b)=>Buffer.compare(Buffer.from(a.path),Buffer.from(b.path)));

/** A removed descriptor must not turn a new release into a legacy installer.
 * Compare numeric components; preview.100 is newer than preview.45. */
export function requiresWebArtifact(version,releaseId='') {
  if(typeof releaseId!=='string'||typeof version!=='string')fail();
  if(/-w[a-f0-9]{12}/.test(releaseId))return true;
  const match=/^(\d+)\.(\d+)\.(\d+)(?:-([a-z0-9.-]+))?$/.exec(version);if(!match)fail();
  const major=BigInt(match[1]),minor=BigInt(match[2]),patch=BigInt(match[3]);
  if(major>0n||minor>3n)return true;
  if(minor<3n)return false;
  if(patch>0n)return true;
  const preview=/^preview\.(\d+)(?:[.-][a-z0-9.-]+)?$/.exec(match[4]??'');
  // Only the explicitly older preview lineage is eligible for old behavior.
  return !preview||BigInt(preview[1])>=45n;
}

export function parseWebArtifactContract(raw) {
  if(!keys(raw,['format','schemaVersion','required'])||raw.format!=='tongzhou-web-artifact-contract'||raw.schemaVersion!==1||raw.required!==true)fail();
  return {format:'tongzhou-web-artifact-contract',schemaVersion:1,required:true};
}
export function parseWebArtifact(raw) {
  if(!keys(raw,['format','schemaVersion','sourceHash','files'])||raw.format!=='tongzhou-prebuilt-web'||raw.schemaVersion!==1||!hex(raw.sourceHash)||
    !Array.isArray(raw.files)||!raw.files.length||raw.files.length>releaseLimits.files)fail();
  const names=new Set(),directories=new Map();let total=0;
  for(const file of raw.files) {
    if(!keys(file,['path','size','sha256'])||!Number.isSafeInteger(file.size)||file.size<0||file.size>releaseLimits.fileBytes||!hex(file.sha256))fail();
    try{releasePath(file.path);}catch{fail();}
    const name=file.path.normalize('NFC').toLowerCase();
    if(names.has(name)||(total+=file.size)>releaseLimits.totalBytes)fail();names.add(name);
    const parts=file.path.split('/');parts.pop();
    for(let at=1;at<=parts.length;at++) {
      const path=parts.slice(0,at).join('/'),key=path.normalize('NFC').toLowerCase();
      if(directories.has(key)&&directories.get(key)!==path)fail();directories.set(key,path);
    }
  }
  for(const name of names)if(directories.has(name))fail();
  if(!raw.files.some(file=>file.path==='index.html')||JSON.stringify(raw.files.map(file=>file.path))!==JSON.stringify(sorted(raw.files).map(file=>file.path)))fail();
  return {format:'tongzhou-prebuilt-web',schemaVersion:1,sourceHash:raw.sourceHash,files:raw.files.map(({path,size,sha256})=>({path,size,sha256}))};
}
export function createWebArtifact(sourceHash,files) {
  return parseWebArtifact({format:'tongzhou-prebuilt-web',schemaVersion:1,sourceHash,files:sorted(files)});
}
export const webArtifactBytes=descriptor=>Buffer.from(JSON.stringify(parseWebArtifact(descriptor),null,2)+'\n');

async function directory(path) {
  for(let current=path;;current=dirname(current)) {
    const stat=await lstat(current);if(!stat.isDirectory()||stat.isSymbolicLink())fail();
    if(dirname(current)===current)break;
  }
}
async function exists(path) {
  try{await lstat(path);return true;}catch(error){if(error.code==='ENOENT')return false;throw error;}
}
async function registered(root,manifest,path,limit=releaseLimits.fileBytes) {
  const rows=manifest.files.filter(file=>file.path===path);if(rows.length!==1||rows[0].mode!==0o644)fail();
  await directory(dirname(join(root,path)));
  const bytes=await releaseRegularFile(join(root,path),limit);
  if(bytes.length!==rows[0].size||sha256(bytes)!==rows[0].sha256)fail();return bytes;
}
async function tree(root,files) {
  const expected=new Map(files.map(file=>[file.path,file])),directories=new Set(['']);let count=0;
  for(const file of files) {
    const parts=file.path.split('/');parts.pop();
    for(let at=1;at<=parts.length;at++)directories.add(parts.slice(0,at).join('/'));
  }
  async function walk(path) {
    const absolute=join(root,path),stat=await lstat(absolute);if(stat.isSymbolicLink())fail();
    if(stat.isDirectory()) {
      if(!directories.has(path))fail();
      for(const name of(await readdir(absolute)).sort())await walk(path?`${path}/${name}`:name);
    }else {
      const file=expected.get(path);if(!file)fail();
      const bytes=await releaseRegularFile(absolute);if(bytes.length!==file.size||sha256(bytes)!==file.sha256)fail();count++;
    }
  }
  await directory(root);await walk('');if(count!==files.length)fail();
}

/** Publisher-only byte snapshot; all three packages reuse these exact bytes. */
export async function readWebArtifactInput(path,sourceHash) {
  const root=resolve(path);await directory(root);const files=[];let total=0;
  async function walk(relative) {
    const absolute=join(root,relative),stat=await lstat(absolute);if(stat.isSymbolicLink())fail();
    if(stat.isDirectory())for(const name of(await readdir(absolute)).sort())await walk(relative?`${relative}/${name}`:name);
    else {
      releasePath(relative);if(files.length>=releaseLimits.files)fail();
      const bytes=await releaseRegularFile(absolute);if((total+=bytes.length)>releaseLimits.totalBytes)fail();files.push({path:relative,bytes});
    }
  }
  await walk('');createWebArtifact(sourceHash,files.map(({path,bytes})=>({path,size:bytes.length,sha256:sha256(bytes)})));
  return {sourceHash,files};
}

export async function verifyWebArtifact(path,manifest) {
  const root=resolve(path);
  const hasContract=manifest.files.some(file=>file.path===webArtifactContractPath),hasDescriptor=manifest.files.some(file=>file.path===descriptorPath);
  const artifactFiles=manifest.files.filter(file=>file.path===webDirectory||file.path.startsWith(`${webDirectory}/`));
  const actualContract=await exists(join(root,webArtifactContractPath)),actualDescriptor=await exists(join(root,descriptorPath)),actualWeb=await exists(join(root,webDirectory));
  if(!hasContract&&!hasDescriptor&&!artifactFiles.length&&!actualContract&&!actualDescriptor&&!actualWeb) {
    if(requiresWebArtifact(manifest.version,manifest.releaseId))fail();
    return null; // Preserve old package path semantics, including OS temp aliases.
  }
  await directory(root);if(await realpath(root)!==root)fail();
  if(!hasContract||!hasDescriptor||!actualContract||!actualDescriptor||!actualWeb)fail();
  parseWebArtifactContract(JSON.parse((await registered(root,manifest,webArtifactContractPath,1024)).toString('utf8')));
  const bytes=await registered(root,manifest,descriptorPath),descriptor=parseWebArtifact(JSON.parse(bytes.toString('utf8'))),artifactHash=sha256(bytes);
  if(manifest.sourceHash!==releaseSourceHash(manifest.files)||descriptor.sourceHash!==manifest.sourceHash||!manifest.releaseId.endsWith(`-w${artifactHash.slice(0,12)}`))fail();
  if(artifactFiles.length!==descriptor.files.length)fail();
  for(const file of descriptor.files) {
    const registeredFile=artifactFiles.find(entry=>entry.path===`${webDirectory}/${file.path}`);
    if(!registeredFile||registeredFile.mode!==0o644||registeredFile.size!==file.size||registeredFile.sha256!==file.sha256)fail();
  }
  await tree(join(root,webDirectory),descriptor.files);
  return {sourceHash:descriptor.sourceHash,artifactHash,files:descriptor.files,descriptor};
}

export async function copyWebArtifact(path,manifest) {
  const root=resolve(path),artifact=await verifyWebArtifact(root,manifest);if(!artifact)return null;
  const destination=join(root,'source/apps/web/dist');await directory(dirname(destination));
  await mkdir(destination,{mode:0o700}); // Exclusive: never overwrite prior output.
  const files=[];
  for(const file of artifact.files) {
    const target=join(destination,file.path);await mkdir(dirname(target),{recursive:true,mode:0o700});await directory(dirname(target));
    const bytes=await registered(root,manifest,`${webDirectory}/${file.path}`);
    const handle=await open(target,'wx',0o644);try{await handle.writeFile(bytes);}finally{await handle.close();}
    files.push({path:`source/apps/web/dist/${file.path}`,size:file.size,sha256:file.sha256});
  }
  await tree(destination,artifact.files);
  const again=await verifyWebArtifact(root,manifest);if(!again||again.artifactHash!==artifact.artifactHash)fail();
  return files;
}
