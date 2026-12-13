import {afterEach,describe,expect,it,vi} from 'vitest';
import * as zcodeBuild from '../scripts/distribution/zcode-host-rebuild.js';
import * as zcodeDeployment from '../apps/worker/src/zcode-deployment.js';
import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {chmod,lstat,mkdir,mkdtemp,readFile,readdir,readlink,realpath,rm,symlink,writeFile} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {prepareClassicCandidate,ClassicCandidatePublicationUncertainError,type ClassicCandidateRequest} from '../scripts/distribution/classic-candidate.js';
import {buildPlatformPackage,snapshotPlatformSource,sourceDirectories} from '../scripts/distribution/package.js';
import {copyWebArtifact} from '../scripts/distribution/web-artifact.mjs';
import {preparedDependencyBinding,verifyPreparedRelease,type ReleaseTarget} from '../scripts/distribution/manifest.mjs';
import {runtimeExecutableHashes} from '../scripts/distribution/runtime-pins.mjs';
import {inspectStableServiceSource} from '../scripts/resolve-stable-service.mjs';

const roots:string[]=[],sha=(value:Buffer|string)=>createHash('sha256').update(value).digest('hex');
afterEach(async()=>{vi.restoreAllMocks();syncBuiltinESMExports();for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
async function file(path:string,value:string|Buffer,mode=0o600){await mkdir(dirname(path),{recursive:true,mode:0o700});await writeFile(path,value,{mode});await chmod(path,mode);}
async function fixture(withExamples=false){
  const local=resolve('.local/validation-c47-20261015/classic-protocol');await mkdir(local,{recursive:true,mode:0o700});
  const base=await realpath(await mkdtemp(join(local,'candidate-synthetic-')));roots.push(base);const root=join(base,'project');
  for(const path of sourceDirectories)await mkdir(join(root,path),{recursive:true,mode:0o700});
  const input={'package.json':'{"name":"synthetic","private":true,"type":"module","workspaces":["apps/*","packages/*"]}','package-lock.json':'{"lockfileVersion":3,"packages":{}}',
    'tsconfig.json':'{"compilerOptions":{"target":"ES2022","module":"ESNext"}}','apps/web/index.html':'<main>synthetic source</main>','apps/web/vite.config.ts':'export default {};',
    'apps/server/src/main.ts':'export const version="old";','apps/worker/src/index.ts':'export const worker="synthetic";',
    'apps/web/src/main.tsx':'export const ui="fixed";','apps/web/public/theme.js':'/* synthetic public */','packages/contracts/src/index.ts':'export const protocol="synthetic";',
    'scripts/distribution/web-artifact-contract.json':'{"format":"tongzhou-web-artifact-contract","schemaVersion":1,"required":true}'};
  for(const [path,value]of Object.entries(input))await file(join(root,path),value);
  for(const workspace of ['apps/server','apps/worker','apps/web','packages/contracts',...(withExamples?['packages/examples']:[])])await file(join(root,workspace,'package.json'),JSON.stringify({name:'@relay/'+workspace.split('/')[1],type:'module',version:'0.0.0'}));
  // Three tree inputs + 108 fixed modules + seven root/config inputs = 118.
  for(let at=0;at<108;at++)await file(join(root,`apps/web/src/fixed-${String(at).padStart(3,'0')}.ts`),`export const value=${at};`);
  const old=await snapshotPlatformSource(root),pack=await buildPlatformPackage(root,join(base,'packages'),{target:process.arch==='arm64'?'darwin-arm64':'darwin-x64',version:'0.3.0-preview.46',releaseId:'synthetic-c46',entrypoint:'start.command',entryFiles:[{path:'start.command',bytes:Buffer.from('#!/bin/sh\nexit 1\n'),mode:0o755}],
    webArtifact:{sourceHash:old.sourceHash,files:[{path:'index.html',bytes:Buffer.from('<main>verified synthetic C46 web</main>')},{path:'assets/main.js',bytes:Buffer.from('console.log("synthetic never executed")')}]}});
  const modules=join(pack.directory,'source/node_modules');
  for(const [path,value]of Object.entries({'tsx/package.json':'{"name":"tsx","type":"module"}','tsx/dist/cli.mjs':'// synthetic interpreter, never executed','tsx/dist/loader.mjs':'// synthetic loader, never executed','synthetic-dependency/index.js':'export const bytes="fixed";'}))await file(join(modules,path),value);
  await mkdir(join(modules,'.bin'),{mode:0o700});await symlink('../tsx/dist/cli.mjs',join(modules,'.bin/tsx'));
  await mkdir(join(modules,'@relay'),{mode:0o700});for(const [name,target]of Object.entries({server:'apps/server',worker:'apps/worker',web:'apps/web',contracts:'packages/contracts'}))await symlink('../../'+target,join(modules,'@relay',name));
  const built=await copyWebArtifact(pack.directory,pack.manifest);if(!built)throw Error('No synthetic artifact');
  const receipt={format:'tongzhou-prepared-release',schemaVersion:2,releaseId:pack.manifest.releaseId,sourceHash:pack.manifest.sourceHash,target:pack.manifest.target,nodeVersion:'24.16.0',builtFiles:built,
    dependencies:await preparedDependencyBinding(pack.directory,pack.manifest),runtime:{version:'24.16.0',target:pack.manifest.target,sha256:runtimeExecutableHashes[pack.manifest.target],archiveHash:pack.manifest.node.sha256}};
  const receiptPath=join(pack.directory,'prepared.json');await file(receiptPath,JSON.stringify(receipt));await verifyPreparedRelease(pack.directory,process.execPath);
  await file(join(root,'apps/server/src/main.ts'),'export const version="new candidate";');
  await file(join(root,'.local/data/workbench.sqlite'),'SYNTHETIC_PRIVATE_DATA_NOT_A_PROGRAM_INPUT');
  const request:ClassicCandidateRequest={projectRoot:root,sourceDirectory:'.local/stable-services/synthetic-c47/source',sourceRef:'4'.repeat(40),expectedPublicSourceHash:(await snapshotPlatformSource(root)).sourceHash,
    dependencyReleaseDirectory:pack.directory,expectedDependencyReceiptHash:sha(await readFile(receiptPath)),dependencyCopy:'verified-physical-copy'};
  return {root,base,request,modules,receiptPath,oldSnapshot:old,destination:join(root,request.sourceDirectory),parent:join(root,dirname(request.sourceDirectory)),pointer:join(root,'.local/classic-upgrade-candidate.json')};
}
async function webRelease(f:Awaited<ReturnType<typeof fixture>>,options:{oldSource?:boolean;target?:ReleaseTarget}={}){
  f.request.expectedPublicSourceHash=(await snapshotPlatformSource(f.root)).sourceHash;
  const source=options.oldSource?join(f.base,'old-public-source'):f.root;
  if(options.oldSource){
    // Packages omit empty directories. Recreate the original public snapshot
    // independently rather than altering the verified prepared dependency tree.
    for(const path of sourceDirectories)await mkdir(join(source,path),{recursive:true,mode:0o700});
    for(const entry of f.oldSnapshot.entries)await file(join(source,entry.path.slice(7)),entry.bytes,entry.mode);
  }
  const snapshot=await snapshotPlatformSource(source);
  const pack=await buildPlatformPackage(source,join(f.base,'current-web-packages'),{
    target:options.target??(process.arch==='arm64'?'darwin-arm64':'darwin-x64'),version:'0.3.0-preview.56',releaseId:'synthetic-c56',entrypoint:'start.command',
    entryFiles:[{path:'start.command',bytes:Buffer.from('#!/bin/sh\nexit 1\n'),mode:0o755}],
    webArtifact:{sourceHash:snapshot.sourceHash,files:[{path:'index.html',bytes:Buffer.from('<main>verified synthetic current web</main>')},{path:'assets/current.js',bytes:Buffer.from('console.log("current synthetic never executed")')}]}});
  return {directory:pack.directory,expectedManifestHash:sha(await readFile(join(pack.directory,'release-manifest.json')))};
}

describe.runIf(process.platform==='darwin')('new-only classic candidate preparation using actual verified synthetic C46 artifacts',()=>{
  it('accepts changed and additional web inputs only from a complete current-source release, retaining C46 dependencies',async()=>{
    const f=await fixture();await file(join(f.root,'apps/web/src/main.tsx'),'export const ui="current changed";');
    await file(join(f.root,'apps/web/src/additional.ts'),'export const additional=true;');
    const selected=await webRelease(f),oldReceipt=await readFile(f.receiptPath);
    const result=await prepareClassicCandidate({...f.request,webRelease:selected}),receipt=JSON.parse(await readFile(result.receiptPath,'utf8'));
    expect(receipt).toMatchObject({webMode:'verified-current-release',webReleaseDirectory:selected.directory,webManifestHash:selected.expectedManifestHash,publicSourceHash:f.request.expectedPublicSourceHash,dependencyReleaseDirectory:f.request.dependencyReleaseDirectory,dependencyReceiptHash:f.request.expectedDependencyReceiptHash});
    expect(await readFile(join(f.destination,'apps/web/dist/index.html'),'utf8')).toBe('<main>verified synthetic current web</main>');
    expect(await readFile(join(f.destination,'apps/web/dist/assets/current.js'))).toEqual(await readFile(join(selected.directory,'prebuilt-web/assets/current.js')));
    await expect(lstat(join(f.destination,'apps/web/dist/assets/main.js'))).rejects.toMatchObject({code:'ENOENT'});
    expect(await readFile(join(f.destination,'apps/web/src/additional.ts'),'utf8')).toBe('export const additional=true;');
    expect(await readFile(f.receiptPath)).toEqual(oldReceipt);expect(result.sourceHash).toBe((await inspectStableServiceSource(f.root,f.request.sourceDirectory)).sourceHash);
    await expect(lstat(join(f.root,'.local/stable-service.json'))).rejects.toMatchObject({code:'ENOENT'});
  });
  it.each(['old source package','wrong target','wrong manifest hash','changed manifest bytes','changed artifact','missing artifact','changed source','linked release','linked artifact','overlap','changed dependency lock'] as const)('refuses current-web %s before creating a candidate and never falls back to C46 UI',async reason=>{
    const f=await fixture();await file(join(f.root,'apps/web/src/main.tsx'),'export const ui="current changed";');
    if(reason==='changed dependency lock')await file(join(f.root,'package-lock.json'),'{"lockfileVersion":3,"changed":true}');
    const selected=await webRelease(f,{oldSource:reason==='old source package',...(reason==='wrong target'?{target:process.arch==='arm64'?'darwin-x64' as const:'darwin-arm64' as const}:{})});
    if(reason==='wrong manifest hash')selected.expectedManifestHash='0'.repeat(64);
    if(reason==='changed manifest bytes'){const path=join(selected.directory,'release-manifest.json');await writeFile(path,JSON.stringify(JSON.parse(await readFile(path,'utf8'))));}
    if(reason==='changed artifact')await writeFile(join(selected.directory,'prebuilt-web/index.html'),'<main>changed artifact</main>');
    if(reason==='missing artifact')await rm(join(selected.directory,'prebuilt-web/index.html'));
    if(reason==='changed source')await writeFile(join(selected.directory,'source/apps/web/src/main.tsx'),'export const ui="tampered package";');
    if(reason==='linked release'){const link=join(f.base,'linked-current-web');await symlink(selected.directory,link);selected.directory=link;}
    if(reason==='linked artifact'){const path=join(selected.directory,'prebuilt-web/index.html'),outside=join(f.base,'retained-index.html');await file(outside,await readFile(path));await rm(path);await symlink(outside,path);}
    if(reason==='overlap')selected.directory=f.root;
    const copy=vi.spyOn(fs,'copyFile');syncBuiltinESMExports();
    await expect(prepareClassicCandidate({...f.request,webRelease:selected})).rejects.toThrow();expect(copy).not.toHaveBeenCalled();
    await expect(lstat(f.parent)).rejects.toMatchObject({code:'ENOENT'});await expect(lstat(f.pointer)).rejects.toMatchObject({code:'ENOENT'});
    expect(await readFile(join(f.request.dependencyReleaseDirectory,'source/apps/web/dist/index.html'),'utf8')).toBe('<main>verified synthetic C46 web</main>');
  });
  it.each(['manifest bytes','source bytes','release identity'] as const)('keeps partial output unpublished when current-web %s change after verification',async changed=>{
    const f=await fixture();await file(join(f.root,'apps/web/src/main.tsx'),'export const ui="current changed";');const selected=await webRelease(f),copy=fs.copyFile;let injected=false;
    vi.spyOn(fs,'copyFile').mockImplementation(async(...args)=>{
      const result=await copy(...args);if(!injected){injected=true;
        if(changed==='manifest bytes'){const path=join(selected.directory,'release-manifest.json');await writeFile(path,JSON.stringify(JSON.parse(await readFile(path,'utf8'))));}
        if(changed==='source bytes')await writeFile(join(selected.directory,'source/apps/web/src/main.tsx'),'export const ui="late package change";');
        if(changed==='release identity'){const replacement=join(f.base,'replacement-web');await fs.cp(selected.directory,replacement,{recursive:true});await fs.rename(selected.directory,join(f.base,'retained-original-web'));await fs.rename(replacement,selected.directory);}
      }return result;
    });syncBuiltinESMExports();
    await expect(prepareClassicCandidate({...f.request,webRelease:selected})).rejects.toThrow();expect(injected).toBe(true);
    expect((await lstat(f.destination)).isDirectory()).toBe(true);await expect(lstat(f.pointer)).rejects.toMatchObject({code:'ENOENT'});
    await expect(prepareClassicCandidate({...f.request,webRelease:selected})).rejects.toThrow();
  });
  it('seals optional synthetic Host bytes and registration before publishing the candidate, without granting execution',async()=>{
    const f=await fixture(),hostDirectory='zcode-host-stable-1234-recovery',fingerprint='c'.repeat(64),policyHash='d'.repeat(64);
    const manifest={version:2,policyContract:'agent-execution-policy-v2',policyHash,hostDirectory,
      files:[{path:`.local/${hostDirectory}/start-host.mjs`,hash:sha('synthetic unexecuted host')}]};
    vi.spyOn(zcodeDeployment,'fingerprintDeployment').mockResolvedValue({matches:true,fingerprint,entries:manifest.files});
    const build=vi.spyOn(zcodeBuild,'rebuildPreparedZCodeHost').mockImplementation(async options=>{
      await expect(lstat(f.pointer)).rejects.toMatchObject({code:'ENOENT'});
      await expect(lstat(join(f.parent,'classic-candidate-preparation.json'))).rejects.toMatchObject({code:'ENOENT'});
      await file(join(f.destination,`.local/${hostDirectory}/start-host.mjs`),'synthetic unexecuted host');
      await file(join(options.outputRoot,'candidate-deployment.json'),JSON.stringify(manifest));
      return {deploymentFingerprint:fingerprint,policyHash} as any;
    });
    const result=await prepareClassicCandidate({...f.request,zcodeHost:{publicSdkRoot:join(f.root,'synthetic-sdk'),runtimeHostRoot:join(f.root,'synthetic-runtime')}});
    expect(build).toHaveBeenCalledOnce();expect(build.mock.calls[0]![0].capability).toBeDefined();
    const receipt=JSON.parse(await readFile(result.receiptPath,'utf8'));
    expect(receipt.zcodeHost).toMatchObject({fingerprint,policyHash,hostDirectory,reportDirectory:join(f.parent,'zcode-host-build')});
    expect(JSON.parse(await readFile(join(f.destination,'.local/zcode-host-deployment.json'),'utf8'))).toEqual(manifest);
    const sealed=(await inspectStableServiceSource(f.root,f.request.sourceDirectory)).sourceHash;expect(sealed).toBe(result.sourceHash);
    await writeFile(join(f.destination,`.local/${hostDirectory}/start-host.mjs`),'synthetic changed host');
    expect((await inspectStableServiceSource(f.root,f.request.sourceDirectory)).sourceHash).not.toBe(sealed);
    await expect(lstat(join(f.root,'.local/stable-service.json'))).rejects.toMatchObject({code:'ENOENT'});
  });
  it('leaves failed Host construction unpublished, preserving the daily selector and refusing a second build',async()=>{
    const f=await fixture(),daily=join(f.root,'.local/stable-service.json'),originalSelection=JSON.stringify({sourceDirectory:'.local/stable-services/synthetic-existing/source'});await file(daily,originalSelection);
    const build=vi.spyOn(zcodeBuild,'rebuildPreparedZCodeHost').mockRejectedValue(Error('synthetic fixed Host build failed'));
    const request={...f.request,zcodeHost:{publicSdkRoot:join(f.root,'synthetic-sdk'),runtimeHostRoot:join(f.root,'synthetic-runtime')}};
    await expect(prepareClassicCandidate(request)).rejects.toThrow('synthetic fixed Host');
    expect(await readFile(daily,'utf8')).toBe(originalSelection);await expect(lstat(f.pointer)).rejects.toMatchObject({code:'ENOENT'});
    await expect(prepareClassicCandidate(request)).rejects.toThrow();expect(build).toHaveBeenCalledOnce();
    await expect(lstat(join(f.parent,'classic-candidate-preparation.json'))).rejects.toMatchObject({code:'ENOENT'});
  });
  it('explicitly copies exact verified dependencies with single-link files, reuses UI bytes and publishes only the five-field private candidate pointer',async()=>{
    const f=await fixture(),oldReceipt=await readFile(f.receiptPath),copy=vi.spyOn(fs,'copyFile');syncBuiltinESMExports();
    const result=await prepareClassicCandidate(f.request),pointer=JSON.parse(await readFile(f.pointer,'utf8')),receipt=JSON.parse(await readFile(result.receiptPath,'utf8'));
    expect(Object.keys(pointer).sort()).toEqual(['format','schemaVersion','sourceDirectory','sourceHash','sourceRef']);
    expect(pointer).toEqual({format:'tongzhou-classic-upgrade-candidate',schemaVersion:1,sourceDirectory:f.request.sourceDirectory,sourceRef:f.request.sourceRef,sourceHash:result.sourceHash});
    expect((await lstat(f.pointer)).mode&0o777).toBe(0o600);expect((await lstat(f.pointer)).nlink).toBe(1);
    expect(result.publicSourceHash).toBe(f.request.expectedPublicSourceHash);expect(result.sourceHash).not.toBe(result.publicSourceHash);
    const service=await inspectStableServiceSource(f.root,f.request.sourceDirectory);expect(result.sourceHash).toBe(service.sourceHash);expect(result.dependencyHash).toBe(sha(JSON.stringify(service.dependencies)));
    expect(receipt).toMatchObject({format:'tongzhou-classic-candidate-preparation',webMode:'verified-c46-byte-reuse',dependencyCopy:'verified-physical-copy',publicSourceHash:result.publicSourceHash,sourceHash:result.sourceHash,dependencyHash:result.dependencyHash});
    expect(receipt.dependencyBytes).toBe(JSON.parse(oldReceipt.toString()).dependencies.totalBytes);
    expect(dirname(result.receiptPath)).toBe(f.parent);expect((await lstat(result.receiptPath)).mode&0o077).toBe(0);
    for(const call of copy.mock.calls)expect(call[2]).toBe(constants.COPYFILE_EXCL);expect(copy).toHaveBeenCalledTimes(4);
    for(const path of ['tsx/package.json','tsx/dist/cli.mjs','tsx/dist/loader.mjs','synthetic-dependency/index.js']){const src=join(f.modules,path),dst=join(f.destination,'node_modules',path),info=await lstat(dst);expect(info.nlink).toBe(1);expect(info.ino).not.toBe((await lstat(src)).ino);expect(info.mode&0o777).toBe((await lstat(src)).mode&0o777);expect(await readFile(dst)).toEqual(await readFile(src));}
    expect(await readlink(join(f.destination,'node_modules/@relay/contracts'))).toBe('../../packages/contracts');expect(await realpath(join(f.destination,'node_modules/@relay/contracts'))).toBe(join(f.destination,'packages/contracts'));
    expect(await readFile(join(f.destination,'apps/web/dist/index.html'))).toEqual(await readFile(join(f.request.dependencyReleaseDirectory,'source/apps/web/dist/index.html')));
    expect(await readFile(f.receiptPath)).toEqual(oldReceipt);await expect(lstat(join(f.root,'.local/stable-service.json'))).rejects.toMatchObject({code:'ENOENT'});await expect(lstat(join(f.destination,'.local'))).rejects.toMatchObject({code:'ENOENT'});
    for(const source of [f.root,join(f.request.dependencyReleaseDirectory,'source'),f.destination])await expect(lstat(join(source,'packages/examples/package.json'))).rejects.toMatchObject({code:'ENOENT'});
  });
  it.each(['old receipt hash','old dependency bytes','old dependency permissions','package lock','workspace package','missing actual workspace','legacy-only examples','changed examples','web source','new web input'] as const)('refuses mismatched %s before creating any candidate',async reason=>{
    const f=await fixture(reason==='legacy-only examples'||reason==='changed examples'),request={...f.request};
    if(reason==='old receipt hash')request.expectedDependencyReceiptHash='f'.repeat(64);
    if(reason==='old dependency bytes')await writeFile(join(f.modules,'synthetic-dependency/index.js'),'different dependency');
    if(reason==='old dependency permissions')await chmod(join(f.modules,'synthetic-dependency/index.js'),0o666);
    if(reason==='package lock')await file(join(f.root,'package-lock.json'),'{"lockfileVersion":3,"changed":true}');
    if(reason==='workspace package')await file(join(f.root,'packages/examples/package.json'),'{"version":"different"}');
    if(reason==='missing actual workspace')await rm(join(f.root,'apps/worker/package.json'));
    if(reason==='legacy-only examples')await rm(join(f.root,'packages/examples/package.json'));
    if(reason==='changed examples')await file(join(f.root,'packages/examples/package.json'),'{"version":"different"}');
    if(reason==='web source')await file(join(f.root,'apps/web/src/main.tsx'),'export const ui="changed";');
    if(reason==='new web input')await file(join(f.root,'apps/web/src/new.ts'),'export const newInput=true;');
    request.expectedPublicSourceHash=(await snapshotPlatformSource(f.root)).sourceHash;
    await expect(prepareClassicCandidate(request)).rejects.toThrow();await expect(lstat(f.parent)).rejects.toMatchObject({code:'ENOENT'});await expect(lstat(f.pointer)).rejects.toMatchObject({code:'ENOENT'});
  });
  it.each(['existing pointer','existing candidate'] as const)('never overwrites an %s, including a partial prior attempt',async reason=>{
    const f=await fixture(),protectedFile=reason==='existing pointer'?f.pointer:join(f.parent,'retained.txt');await file(protectedFile,'synthetic old/partial content');const before=await readFile(protectedFile);
    await expect(prepareClassicCandidate(f.request)).rejects.toThrow();expect(await readFile(protectedFile)).toEqual(before);await expect(lstat(f.destination)).rejects.toMatchObject({code:'ENOENT'});
  });
  it('rejects unsupported COW without a full-copy or hard-link fallback and leaves the unpublished partial candidate',async()=>{
    const f=await fixture(),copy=vi.spyOn(fs,'copyFile').mockRejectedValue(Object.assign(Error('synthetic COW unsupported'),{code:'ENOTSUP'})),hardlink=vi.spyOn(fs,'link');syncBuiltinESMExports();
    const request={...f.request,dependencyCopy:'clonefile-force' as const};
    await expect(prepareClassicCandidate(request)).rejects.toMatchObject({code:'ENOTSUP'});expect(copy).toHaveBeenCalledTimes(1);expect(copy.mock.calls[0]![2]).toBe(constants.COPYFILE_FICLONE_FORCE|constants.COPYFILE_EXCL);expect(hardlink).not.toHaveBeenCalled();expect((await lstat(f.destination)).isDirectory()).toBe(true);await expect(lstat(f.pointer)).rejects.toMatchObject({code:'ENOENT'});
    await expect(prepareClassicCandidate(request)).rejects.toThrow();expect(copy).toHaveBeenCalledTimes(1);
  });
  it('refuses an explicit physical copy before creating output when the actual target filesystem cannot reserve its budget',async()=>{
    const f=await fixture(),capacity=vi.spyOn(fs,'statfs').mockResolvedValue({bavail:1n,bsize:4096n} as any),copy=vi.spyOn(fs,'copyFile');syncBuiltinESMExports();
    await expect(prepareClassicCandidate(f.request)).rejects.toThrow('空间预算不足');expect(capacity).toHaveBeenCalled();expect(copy).not.toHaveBeenCalled();await expect(lstat(f.parent)).rejects.toMatchObject({code:'ENOENT'});await expect(lstat(f.pointer)).rejects.toMatchObject({code:'ENOENT'});
  });
  it('retains an interrupted explicit physical copy without publishing, overwriting or automatically resuming it',async()=>{
    const f=await fixture(),copy=fs.copyFile;let count=0;
    vi.spyOn(fs,'copyFile').mockImplementation(async(...args)=>{if(++count===2)throw Object.assign(Error('synthetic interrupted physical copy'),{code:'EIO'});return copy(...args);});syncBuiltinESMExports();
    await expect(prepareClassicCandidate(f.request)).rejects.toMatchObject({code:'EIO'});expect(count).toBe(2);expect((await lstat(f.destination)).isDirectory()).toBe(true);await expect(lstat(f.pointer)).rejects.toMatchObject({code:'ENOENT'});
    await expect(prepareClassicCandidate(f.request)).rejects.toThrow();expect(count).toBe(2);
  });
  it.each(['public source','prepared source'] as const)('a %s change during copying keeps partial output unpublished and preserves the old prepared receipt',async changed=>{
    const f=await fixture(),copy=fs.copyFile,receipt=await readFile(f.receiptPath);let injected=false;
    vi.spyOn(fs,'copyFile').mockImplementation(async(...args)=>{const result=await copy(...args);if(!injected){injected=true;await writeFile(changed==='public source'?join(f.root,'apps/server/src/main.ts'):join(f.modules,'synthetic-dependency/index.js'),'synthetic concurrent change');}return result;});syncBuiltinESMExports();
    await expect(prepareClassicCandidate(f.request)).rejects.toThrow();expect(injected).toBe(true);expect(await readFile(f.receiptPath)).toEqual(receipt);expect((await lstat(f.destination)).isDirectory()).toBe(true);await expect(lstat(f.pointer)).rejects.toMatchObject({code:'ENOENT'});
  });
  it('publication uses exclusive new-only creation even if another candidate pointer appears immediately before the atomic step',async()=>{
    const f=await fixture(),link=fs.link,external='synthetic external pointer';let injected=false;
    vi.spyOn(fs,'link').mockImplementation(async(...args)=>{if(args[1]===f.pointer){injected=true;await file(f.pointer,external);}return link(...args);});syncBuiltinESMExports();
    await expect(prepareClassicCandidate(f.request)).rejects.toMatchObject({code:'EEXIST'});expect(injected).toBe(true);expect(await readFile(f.pointer,'utf8')).toBe(external);expect((await lstat(f.destination)).isDirectory()).toBe(true);
  });
  it('reports a visible but not durably acknowledged new candidate without deleting its pointer or permitting replay',async()=>{
    const f=await fixture(),link=fs.link,open=fs.open;let committed=false;
    vi.spyOn(fs,'link').mockImplementation(async(...args)=>{const result=await link(...args);if(args[1]===f.pointer)committed=true;return result;});
    vi.spyOn(fs,'open').mockImplementation(async(...args)=>{const fd=await open(...args);if(committed&&args[0]===dirname(f.pointer))vi.spyOn(fd,'sync').mockRejectedValue(Object.assign(Error('synthetic final sync'),{code:'EIO'}));return fd;});syncBuiltinESMExports();
    await expect(prepareClassicCandidate(f.request)).rejects.toBeInstanceOf(ClassicCandidatePublicationUncertainError);expect(JSON.parse(await readFile(f.pointer,'utf8'))).toMatchObject({format:'tongzhou-classic-upgrade-candidate',sourceRef:f.request.sourceRef});
    await expect(prepareClassicCandidate(f.request)).rejects.toThrow();
  });
});
