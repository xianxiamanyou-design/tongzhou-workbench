/** Prepare one unpublished classic source candidate, optionally compiling a
 * fixed offline ZCode Host before sealing. No install, restore, npm command,
 * server, Agent, account read or daily-selector operation is performed here. */
import {constants,type Stats} from 'node:fs';
import {chmod,copyFile,link,lstat,mkdir,open,readdir,readlink,realpath,statfs,symlink,unlink} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import {dirname,isAbsolute,join,relative,resolve,sep} from 'node:path';
import {z} from 'zod';
import {snapshotPlatformSource,sourceDirectories} from './package.js';
import {verifyPackage,verifyPinnedRuntime,verifyPreparedRelease,type ReleaseTarget} from './manifest.mjs';
import {verifyWebArtifact} from './web-artifact.mjs';
import {inspectStableServiceSource} from '../resolve-stable-service.mjs';
import {createZCodePreparedSourceTarget,rebuildPreparedZCodeHost} from './zcode-host-rebuild.js';
import {deploymentSchema,fingerprintDeployment} from '../../apps/worker/src/zcode-deployment.js';
import {inspectPreparedZCodeDeployment} from './zcode-prepared-deployment.js';

const digest=z.string().regex(/^[a-f0-9]{64}$/);
const sourcePath=z.string().regex(/^\.local\/stable-services\/[A-Za-z0-9][A-Za-z0-9._-]{0,100}\/source$/);
const absolute=z.string().refine(path=>isAbsolute(path)&&resolve(path)===path&&!/[\x00-\x1f\x7f]/.test(path));
const requestSchema=z.object({projectRoot:absolute,sourceDirectory:sourcePath,sourceRef:z.string().regex(/^[a-f0-9]{40}$/),
  expectedPublicSourceHash:digest,dependencyReleaseDirectory:absolute,expectedDependencyReceiptHash:digest,
  dependencyCopy:z.enum(['clonefile-force','verified-physical-copy']),
  webRelease:z.object({directory:absolute,expectedManifestHash:digest}).strict().optional(),
  zcodeHost:z.object({publicSdkRoot:absolute,runtimeHostRoot:absolute}).strict().optional()}).strict();
export type ClassicCandidateRequest=z.infer<typeof requestSchema>;
const hash=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex');
function fail():never{throw Error('独立候选来源、网页或依赖无法准确核对；已保留现有版本及未完成副本，未发布或重试');}
const workspaceFiles=['apps/server/package.json','apps/worker/package.json','apps/web/package.json','packages/contracts/package.json'];
const optionalExample='packages/examples/package.json';
const webDirectories=['apps/web/src/','apps/web/public/','packages/contracts/src/'];
const webFiles=['apps/web/index.html','apps/web/vite.config.ts','apps/web/package.json','tsconfig.json','package.json','package-lock.json','packages/contracts/package.json'];
const webInput=(path:string)=>webFiles.includes(path)||webDirectories.some(prefix=>path.startsWith(prefix));
const workspaceLinks=new Map([['@relay/web','apps/web'],['@relay/server','apps/server'],['@relay/worker','apps/worker'],['@relay/contracts','packages/contracts']]);
type Info=Stats;
const same=(a:Info,b:Info)=>['dev','ino','size','mode','nlink','uid','gid','mtimeMs','ctimeMs'].every(key=>(a as any)[key]===(b as any)[key]);
const rootIdentity=(a:Info,b:Info)=>['dev','ino','birthtimeMs','mode','uid','gid'].every(key=>(a as any)[key]===(b as any)[key]);
async function directory(path:string,privatePath=false){
  let selected:Info|undefined;
  for(let at=path;;at=dirname(at)){
    const info=await lstat(at);if(!info.isDirectory()||info.isSymbolicLink()||await realpath(at)!==at)fail();
    if(at===path){if(info.uid!==process.getuid?.()||info.mode&(privatePath?0o077:0o022))fail();selected=info;}
    if(dirname(at)===at)break;
  }
  return selected!;
}
async function regular(path:string){const info=await lstat(path);if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1||info.uid!==process.getuid?.()||info.mode&0o022||info.size>256*1024*1024)fail();return info;}
async function bytes(path:string){const before=await regular(path),fd=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{if(!same(before,await fd.stat()))fail();const value=await fd.readFile();if(!same(before,await fd.stat())||!same(before,await lstat(path)))fail();return value;}finally{await fd.close();}}
async function sync(path:string){const fd=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);try{await fd.sync();}finally{await fd.close();}}
async function absent(path:string){try{await lstat(path);fail();}catch(error:any){if(error.code!=='ENOENT')throw error;}}
async function parents(root:string,path:string){const rel=relative(root,path);if(rel==='..'||rel.startsWith('..'+sep)||isAbsolute(rel))fail();
  let at=root;for(const part of rel.split(sep).filter(Boolean)){at=join(at,part);try{await mkdir(at,{mode:0o700});}catch(error:any){if(error.code!=='EEXIST')throw error;}await directory(at);}}
async function writeNew(path:string,value:Buffer|string,mode=0o600){await directory(dirname(path));const fd=await open(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,mode);
  try{await fd.writeFile(value);await fd.sync();}finally{await fd.close();}await chmod(path,mode);await regular(path);}
function inside(root:string,path:string){return path.startsWith(root+sep);}
async function existingDirectory(path:string){for(let at=path;;at=dirname(at)){try{return {path:at,info:await directory(at)};}catch(error:any){if(error.code!=='ENOENT'||dirname(at)===at)throw error;}}}
async function syncDirectories(path:string){await directory(path);for(const name of await readdir(path)){const at=join(path,name),info=await lstat(at);if(info.isDirectory()&&!info.isSymbolicLink())await syncDirectories(at);}await sync(path);}

/** The new UI source is a complete immutable package, not a build-success
 * marker. Pin its original manifest bytes and directory before and after the
 * existing package/artifact verifiers; never borrow old UI on a failure. */
async function currentWebRelease(root:string,pin:Info,manifestHash:string,sourceHash:string,target:ReleaseTarget){
  if(!rootIdentity(pin,await directory(root))||hash(await bytes(join(root,'release-manifest.json')))!==manifestHash)fail();
  const checked=await verifyPackage(root);
  if(checked.manifest.sourceHash!==sourceHash||checked.manifest.target!==target)fail();
  const artifact=await verifyWebArtifact(root,checked.manifest);if(!artifact||artifact.sourceHash!==sourceHash)fail();
  if(hash(await bytes(join(root,'release-manifest.json')))!==manifestHash||!rootIdentity(pin,await directory(root)))fail();
  return artifact;
}

/** Each caller chooses its cost explicitly. Unsupported COW never falls back
 * to physical copying; neither mode can create hard links or overwrite files. */
async function copyDependencies(source:string,target:string,oldSource:string,newSource:string,mode:ClassicCandidateRequest['dependencyCopy']){
  const sourceRoot=await directory(source);await mkdir(target,{mode:0o700});let entries=0,totalBytes=0;
  async function walk(from:string,to:string,prefix=''){
    const before=await directory(from),names=(await readdir(from)).sort();
    for(const name of names){if(!name||/[\\\x00-\x1f\x7f]/.test(name)||name==='.'||name==='..')fail();const src=join(from,name),dst=join(to,name),rel=prefix?prefix+'/'+name:name,info=await lstat(src);
      if(info.uid!==process.getuid?.()||++entries>100000)fail();
      if(info.isSymbolicLink()){
        const text=await readlink(src),resolved=resolve(dirname(src),text),workspace=workspaceLinks.get(rel);
        if(!text||isAbsolute(text)||/[\x00-\x1f\x7f]/.test(text)||await realpath(resolved)!==resolved||
          (workspace?resolved!==join(oldSource,workspace):!inside(source,resolved)))fail();
        const destination=resolve(dirname(dst),text);if(workspace?destination!==join(newSource,workspace):!inside(target,destination))fail();
        if(!same(info,await lstat(src))||await readlink(src)!==text)fail();await symlink(text,dst);
      }else if(info.isDirectory()){
        if(info.mode&0o022)fail();await mkdir(dst,{mode:0o700});await walk(src,dst,rel);await chmod(dst,info.mode&0o777);await directory(dst);
      }else{
        await regular(src);if((totalBytes+=info.size)>2*1024*1024*1024)fail();const pinned=await bytes(src);
        await copyFile(src,dst,constants.COPYFILE_EXCL|(mode==='clonefile-force'?constants.COPYFILE_FICLONE_FORCE:0));
        await chmod(dst,info.mode&0o777);const copied=await bytes(dst);
        if(!same(info,await lstat(src))||copied.length!==pinned.length||hash(copied)!==hash(pinned))fail();await sync(dst);
      }
    }
    if(!same(before,await lstat(from))||JSON.stringify(names)!==JSON.stringify((await readdir(from)).sort()))fail();await sync(to);
  }
  await walk(source,target);await chmod(target,sourceRoot.mode&0o777);await directory(target);if(!same(sourceRoot,await lstat(source)))fail();return totalBytes;
}

export class ClassicCandidatePublicationUncertainError extends Error{
  readonly code='ERR_CLASSIC_CANDIDATE_PUBLICATION_UNCERTAIN';readonly committed=true;
  constructor(){super('独立候选引用已写入但持久完成未证实；请只读核对，勿重复准备或覆盖');this.name='ClassicCandidatePublicationUncertainError';Object.defineProperty(this,'committed',{value:true,writable:false});}
}

/** New-only candidate publication. The five-field pointer is a source preview,
 * never a daily selector, activation, connection grant or startup permission. */
export async function prepareClassicCandidate(raw:ClassicCandidateRequest){
  const request=requestSchema.parse(raw);
  if(process.platform!=='darwin'||!['arm64','x64'].includes(process.arch)||process.getuid?.()!==process.geteuid?.())fail();
  const runtime=await verifyPinnedRuntime(process.execPath,`${process.platform}-${process.arch}` as ReleaseTarget);
  const root=request.projectRoot,rootPin=await directory(root),oldRoot=request.dependencyReleaseDirectory;
  const destination=join(root,request.sourceDirectory),parent=dirname(destination),pointer=join(root,'.local/classic-upgrade-candidate.json');
  if(inside(oldRoot,destination)||inside(destination,oldRoot)||destination===oldRoot)fail();
  const webRoot=request.webRelease?.directory;
  if(webRoot&&(webRoot===parent||inside(webRoot,parent)||inside(parent,webRoot)))fail();
  await absent(pointer);await absent(parent);const oldRootPin=await directory(oldRoot);
  const originalManifestHash=hash(await bytes(join(oldRoot,'release-manifest.json')));
  const snapshot=await snapshotPlatformSource(root);if(snapshot.sourceHash!==request.expectedPublicSourceHash)fail();
  const prepared=await verifyPreparedRelease(oldRoot,process.execPath);
  if(prepared.manifest.version!=='0.3.0-preview.46'||prepared.receiptHash!==request.expectedDependencyReceiptHash||prepared.manifest.target!==`${process.platform}-${process.arch}`)fail();
  const originalReceipt=await bytes(join(oldRoot,'prepared.json'));if(hash(originalReceipt)!==request.expectedDependencyReceiptHash)fail();
  const current=new Map(snapshot.entries.map(file=>[file.path.slice(7),file])),previous=new Map(prepared.manifest.files.filter(file=>file.path.startsWith('source/')).map(file=>[file.path.slice(7),file]));
  for(const path of ['package.json','package-lock.json',...workspaceFiles]){const a=current.get(path),b=previous.get(path);if(!a||!b||a.bytes.length!==b.size||hash(a.bytes)!==b.sha256)fail();}
  // examples is a public sample directory, not currently a fifth npm package.
  // Absence must agree on both sides; never fabricate a package.json for it.
  const example=current.get(optionalExample),oldExample=previous.get(optionalExample);
  if(Boolean(example)!==Boolean(oldExample)||example&&oldExample&&(example.bytes.length!==oldExample.size||hash(example.bytes)!==oldExample.sha256))fail();
  const inputs=[...current.keys()].filter(webInput).sort(),priorInputs=[...previous.keys()].filter(webInput).sort();
  const webRootPin=webRoot?await directory(webRoot):undefined;
  const artifact=webRoot&&webRootPin&&request.webRelease
    ?await currentWebRelease(webRoot,webRootPin,request.webRelease.expectedManifestHash,snapshot.sourceHash,runtime.target)
    :await verifyWebArtifact(oldRoot,prepared.manifest);
  if(!artifact)fail();
  if(!request.webRelease){
    if(inputs.length!==118||JSON.stringify(inputs)!==JSON.stringify(priorInputs))fail();
    for(const path of inputs){const a=current.get(path)!,b=previous.get(path)!;if(a.bytes.length!==b.size||hash(a.bytes)!==b.sha256||a.mode!==b.mode)fail();}
  }
  const webContentRoot=webRoot?join(webRoot,'prebuilt-web'):join(prepared.sourceDirectory,'apps/web/dist');
  async function recheckWeb(){
    if(webRoot&&webRootPin&&request.webRelease){const latest=await currentWebRelease(webRoot,webRootPin,request.webRelease.expectedManifestHash,snapshot.sourceHash,runtime.target);if(latest.artifactHash!==artifact!.artifactHash)fail();}
    else{const latest=await verifyWebArtifact(oldRoot,prepared.manifest);if(!latest||latest.artifactHash!==artifact!.artifactHash)fail();}
  }
  const targetVolume=await existingDirectory(dirname(parent));if(targetVolume.info.dev!==rootPin.dev)fail();
  if(request.dependencyCopy==='clonefile-force'&&(await directory(join(prepared.sourceDirectory,'node_modules'))).dev!==rootPin.dev)fail();
  const dependencyBytes=prepared.receipt.dependencies.totalBytes;
  if(request.dependencyCopy==='verified-physical-copy'){
    if(dependencyBytes>225*1024*1024)fail();const capacity=await statfs(targetVolume.path,{bigint:true});
    if(capacity.bavail*capacity.bsize<BigInt(dependencyBytes)+512n*1024n*1024n)throw Error('独立候选空间预算不足；未复制依赖或发布候选');
  }
  // All initial verification precedes the first candidate write. No existing
  // output, even an incomplete prior attempt, is ever replaced or resumed.
  await parents(root,dirname(parent));
  const zcodeTarget=request.zcodeHost?await createZCodePreparedSourceTarget({projectRoot:root,sourceDirectory:request.sourceDirectory}):undefined;
  if(zcodeTarget){if(zcodeTarget.sourceRoot!==destination)fail();}
  else{await mkdir(parent,{mode:0o700});await mkdir(destination,{mode:0o700});}
  await sync(dirname(parent));
  for(const path of sourceDirectories)await parents(destination,join(destination,path));
  for(const file of snapshot.entries){const path=join(destination,file.path.slice(7));await parents(destination,dirname(path));await writeNew(path,file.bytes,file.mode);}
  const copiedBytes=await copyDependencies(join(prepared.sourceDirectory,'node_modules'),join(destination,'node_modules'),prepared.sourceDirectory,destination,request.dependencyCopy);
  if(copiedBytes!==dependencyBytes)fail();
  const web=join(destination,'apps/web/dist');await mkdir(web,{mode:0o700});
  for(const file of artifact.files){const src=join(webContentRoot,file.path),value=await bytes(src);if(value.length!==file.size||hash(value)!==file.sha256)fail();
    const path=join(web,file.path);await parents(web,dirname(path));await writeNew(path,value,0o644);}
  const afterPrepared=await verifyPreparedRelease(oldRoot,process.execPath);
  if(afterPrepared.receiptHash!==request.expectedDependencyReceiptHash||hash(await bytes(join(oldRoot,'prepared.json')))!==request.expectedDependencyReceiptHash||
    hash(await bytes(join(oldRoot,'release-manifest.json')))!==originalManifestHash||!rootIdentity(oldRootPin,await directory(oldRoot)))fail();
  await recheckWeb();
  if(!rootIdentity(rootPin,await directory(root))||(await snapshotPlatformSource(root)).sourceHash!==request.expectedPublicSourceHash||
    (await snapshotPlatformSource(destination)).sourceHash!==snapshot.sourceHash)fail();
  let zcodeHost:undefined|{manifestHash:string;fingerprint:string;hostDirectory:string;policyHash:string;reportDirectory:string};
  if(request.zcodeHost&&zcodeTarget){
    const reportDirectory=join(parent,'zcode-host-build');
    const built=await rebuildPreparedZCodeHost({capability:zcodeTarget.capability,...request.zcodeHost,outputRoot:reportDirectory});
    const manifestBytes=await bytes(join(reportDirectory,'candidate-deployment.json'));
    if(manifestBytes.length>100*1024)fail();
    const manifest=deploymentSchema.parse(JSON.parse(manifestBytes.toString('utf8'))),checked=await fingerprintDeployment(destination,manifest);
    if(manifest.version!==2||!checked.matches||checked.fingerprint!==built.deploymentFingerprint||manifest.policyHash!==built.policyHash)fail();
    await writeNew(join(destination,'.local/zcode-host-deployment.json'),manifestBytes);
    const registered=await inspectPreparedZCodeDeployment(destination);
    if(!registered||registered.fingerprint!==checked.fingerprint)fail();
    zcodeHost={manifestHash:registered.manifestHash,fingerprint:registered.fingerprint,hostDirectory:manifest.hostDirectory,
      policyHash:built.policyHash,reportDirectory};
  }
  const service=await inspectStableServiceSource(root,request.sourceDirectory),dependencyHash=hash(JSON.stringify(service.dependencies));
  const descriptor={format:'tongzhou-classic-upgrade-candidate',schemaVersion:1,sourceDirectory:request.sourceDirectory,sourceRef:request.sourceRef,sourceHash:service.sourceHash};
  const pointerBytes=Buffer.from(JSON.stringify(descriptor,null,2)+'\n'),receiptPath=join(parent,'classic-candidate-preparation.json');
  const receipt={format:'tongzhou-classic-candidate-preparation',schemaVersion:1,projectRoot:root,sourceDirectory:request.sourceDirectory,sourceRef:request.sourceRef,
    publicSourceHash:snapshot.sourceHash,sourceHash:service.sourceHash,dependencyHash,dependencyReleaseDirectory:oldRoot,dependencyReceiptHash:request.expectedDependencyReceiptHash,
    dependencyBinding:prepared.receipt!.dependencies,webArtifactHash:artifact.artifactHash,webInputHash:hash(JSON.stringify(inputs.map(path=>({path,sha256:hash(current.get(path)!.bytes)})))),
    webMode:request.webRelease?'verified-current-release':'verified-c46-byte-reuse',webReleaseDirectory:webRoot??oldRoot,
    webManifestHash:request.webRelease?.expectedManifestHash??originalManifestHash,
    dependencyCopy:request.dependencyCopy,dependencyBytes:copiedBytes,runtime,pointerHash:hash(pointerBytes),
    ...(zcodeHost?{zcodeHost}:{}),createdAt:new Date().toISOString()};
  await syncDirectories(destination);
  await writeNew(receiptPath,JSON.stringify(receipt,null,2)+'\n');await sync(parent);
  if((await snapshotPlatformSource(root)).sourceHash!==request.expectedPublicSourceHash)fail();
  const latest=await inspectStableServiceSource(root,request.sourceDirectory);if(latest.sourceHash!==service.sourceHash||hash(JSON.stringify(latest.dependencies))!==dependencyHash)fail();
  await recheckWeb();
  const temporary=join(root,'.local',`.classic-candidate-${randomUUID()}.tmp`);let committed=false;
  try{await writeNew(temporary,pointerBytes);await link(temporary,pointer);committed=true;await unlink(temporary);await sync(dirname(pointer));await sync(root);}
  catch(error){if(committed)throw new ClassicCandidatePublicationUncertainError();throw error;}
  finally{if(!committed)try{await unlink(temporary);}catch(error:any){if(error.code!=='ENOENT')throw error;}}
  const published=await regular(pointer);if(published.mode&0o077||hash(await bytes(pointer))!==hash(pointerBytes))throw new ClassicCandidatePublicationUncertainError();
  return {state:'prepared' as const,sourceDirectory:destination,publicSourceHash:snapshot.sourceHash,sourceHash:service.sourceHash,dependencyHash,receiptPath,pointerPath:pointer,pointerHash:hash(pointerBytes)};
}
