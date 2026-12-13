import {afterEach,expect,it,vi} from 'vitest';
import fsPromises,{chmod,link,mkdir,mkdtemp,readFile,readdir,rm,symlink,writeFile} from 'node:fs/promises';
import {constants,existsSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {syncBuiltinESMExports} from 'node:module';
import {createStableService,switchStableService} from '../scripts/resolve-stable-service.mjs';
import {acquireStableServiceLease,inspectStableServiceLease,recoverStableServiceLease,type StableServiceLease} from '../scripts/stable-service-lease.mjs';
import {assertFenceOwned,createStableServiceFence,inspectStableServiceFence,recoverStableServiceFence,releaseStableServiceFence,stableServiceFenceFailure,
  StableServiceFenceRetirementUnsupportedError,type StableServiceFenceDescriptor,type StableServiceFenceSpec,type StableServiceFencePurpose,type StableServiceFenceCapability} from '../scripts/distribution/stable-service-fence.mjs';

const roots:string[]=[],leases:StableServiceLease[]=[],hash=(bytes:string|Buffer)=>createHash('sha256').update(bytes).digest('hex');
afterEach(async()=>{
  vi.restoreAllMocks();syncBuiltinESMExports();
  for(const lease of leases.splice(0)) {
    const current=await inspectStableServiceLease(lease.lease.projectRoot);
    if('lease'in current&&current.state==='held'&&current.lease.leaseId===lease.lease.leaseId&&current.lease.ownerPid===process.pid&&
      await lease.assertOwned().then(()=>true,()=>false))await lease.release();
  }
  for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});
});
async function file(path:string,bytes:string|Buffer){await mkdir(dirname(path),{recursive:true,mode:0o700});await writeFile(path,bytes,{mode:0o600});await chmod(path,0o600);}
const sourceRel='.local/stable-services/synthetic/source',dataRel='.local/daily-data/synthetic/data';
async function fixture(purpose:StableServiceFencePurpose='source-data',options:{sourceOnly?:boolean;selectorVersion?:2|3}={}) {
  const base=await mkdtemp(join(realpathSync(tmpdir()),'tongzhou-fence-'));roots.push(base);await chmod(base,0o700);
  const projectRoot=join(base,'legacy'),targetRoot=join(base,'managed'),operationId=randomUUID(),source=join(projectRoot,sourceRel),sourceData=join(projectRoot,dataRel);
  for(const [path,body]of Object.entries({'package.json':'{"type":"module"}','package-lock.json':'{"lockfileVersion":3}',
    'apps/server/src/main.ts':'export const synthetic=true;','apps/web/dist/index.html':'<main>Synthetic fence only</main>',
    'node_modules/tsx/package.json':'{"type":"module"}','node_modules/tsx/dist/loader.mjs':'export {};'}))await file(join(source,path),body);
  await file(join(projectRoot,'.local/data/workbench.sqlite'),'unused schema1 fixture');await file(join(sourceData,'data/workbench.sqlite'),'synthetic unopened database');
  await createStableService(projectRoot,sourceRel,'1'.repeat(40));const selector=join(projectRoot,'.local/stable-service.json');
  await switchStableService(projectRoot,sourceRel,'2'.repeat(40),dataRel,hash(await readFile(selector)));
  if((options.selectorVersion??2)===2) {
    // Fence compatibility cases model the original C41 v2 selector explicitly.
    const legacy=JSON.parse(await readFile(selector,'utf8'));legacy.schemaVersion=2;delete legacy.minLaunchProtocol;await file(selector,JSON.stringify(legacy));
  }
  const targetData=join(targetRoot,'data',randomUUID());
  if(!options.sourceOnly) {await mkdir(join(targetRoot,'adoptions',operationId),{recursive:true,mode:0o700});await file(join(targetData,'data/workbench.sqlite'),'independent managed fixture');}
  const protectedRoot=purpose==='source-data'?sourceData:purpose==='target-lifecycle'?targetRoot:targetData;
  const spec:StableServiceFenceSpec&{targetRoot:string}={operationId,projectRoot,targetRoot,protectedRoot,purpose},lease=await acquireStableServiceLease(projectRoot,{purpose:'adopt',operationId});leases.push(lease);
  return {base,spec,lease,source,sourceData,targetData,path:join(protectedRoot,purpose==='target-lifecycle'?'lifecycle.lock':'server.lock'),selector};
}
async function sourceOnlyFixture(selectorVersion:2|3=2) {
  const f=await fixture('source-data',{sourceOnly:true,selectorVersion});
  return {...f,unselectedTarget:f.spec.targetRoot,spec:{...f.spec,targetRoot:null,purpose:'source-data' as const}};
}
async function nextLease(f:{spec:StableServiceFenceSpec;lease:StableServiceLease}) {
  const current=await inspectStableServiceLease(f.spec.projectRoot);
  if('lease'in current&&current.state==='unknown'&&current.ownerState==='exited')await recoverStableServiceLease(f.spec.projectRoot,current.lease.leaseId,current.leaseHash);
  else if('lease'in current&&current.lease.ownerPid===process.pid)await f.lease.release();
  const lease=await acquireStableServiceLease(f.spec.projectRoot,{purpose:'adopt',operationId:f.spec.operationId});leases.push(lease);return lease;
}
async function crashedFenceOwner(f:{spec:StableServiceFenceSpec},expected?:StableServiceFenceDescriptor) {
  const source=`import {acquireStableServiceLease} from ${JSON.stringify(pathToFileURL(resolve('scripts/stable-service-lease.mjs')).href)};
import {createStableServiceFence,recoverStableServiceFence} from ${JSON.stringify(pathToFileURL(resolve('scripts/distribution/stable-service-fence.mjs')).href)};
const spec=${JSON.stringify(f.spec)};const lease=await acquireStableServiceLease(spec.projectRoot,{purpose:'adopt',operationId:spec.operationId});
const fence=await ${expected?'recoverStableServiceFence(spec,'+JSON.stringify(expected)+',lease)':'createStableServiceFence(spec,lease)'};
console.log(JSON.stringify(fence.descriptor));process.exit(0);`;
  return new Promise<StableServiceFenceDescriptor>((accept,reject)=>{
    const child=spawn(process.execPath,['--input-type=module','-e',source],{shell:false,stdio:['ignore','pipe','pipe'],env:{PATH:dirname(process.execPath),NODE_NO_WARNINGS:'1'}});let out='',err='';
    child.stdout.on('data',bytes=>out+=bytes.toString());child.stderr.on('data',bytes=>err+=bytes.toString());child.once('error',reject);
    child.once('exit',code=>{try{expect(code,err).toBe(0);accept(JSON.parse(out));}catch(error){reject(error);}});
  });
}
function assertNoMutationObserver() {
  const changes=[vi.spyOn(fsPromises,'mkdir'),vi.spyOn(fsPromises,'rename'),vi.spyOn(fsPromises,'unlink'),vi.spyOn(fsPromises,'rmdir')],opened=vi.spyOn(fsPromises,'open');syncBuiltinESMExports();
  return ()=>{
    for(const changed of changes)expect(changed).not.toHaveBeenCalled();
    const writeMask=constants.O_WRONLY|constants.O_RDWR|constants.O_CREAT|constants.O_TRUNC|constants.O_APPEND;
    expect(opened.mock.calls.every(([,flags])=>typeof flags==='number'?(flags&writeMask)===0:typeof flags==='string'&&['r','rs','sr'].includes(flags))).toBe(true);
  };
}
function assertNoTargetAccessObserver(target:string) {
  const operations=[vi.spyOn(fsPromises,'lstat'),vi.spyOn(fsPromises,'realpath'),vi.spyOn(fsPromises,'open'),vi.spyOn(fsPromises,'readdir'),
    vi.spyOn(fsPromises,'mkdir'),vi.spyOn(fsPromises,'rename'),vi.spyOn(fsPromises,'unlink'),vi.spyOn(fsPromises,'rmdir')];syncBuiltinESMExports();
  return ()=>{
    for(const operation of operations)for(const args of operation.mock.calls)for(const value of args)
      if(typeof value==='string')expect(value===target||value.startsWith(target+'/')).toBe(false);
  };
}

it.skipIf(process.platform==='win32').each(['source-data','target-prior-data','candidate-data','target-lifecycle'] as const)('atomically creates a private %s directory bound to its exact job/root/lease',async purpose=>{
  const f=await fixture(purpose),before=await readFile(join(f.sourceData,'data/workbench.sqlite')),created=await createStableServiceFence(f.spec,f.lease);
  const stat=await fsPromises.lstat(f.path);expect(stat.isDirectory()).toBe(true);expect(stat.mode&0o077).toBe(0);
  expect(created.descriptor.receipt).toMatchObject({...f.spec,ownerPid:process.pid,sourceLeaseId:f.lease.lease.leaseId,sourceLeaseHash:f.lease.leaseHash,directoryDev:String(stat.dev),directoryIno:String(stat.ino)});
  for(const [key,path]of [['protectedRootIdentity',f.spec.protectedRoot],['metadataRootIdentity',purpose==='source-data'?join(f.spec.projectRoot,'.local'):join(f.spec.targetRoot,'adoptions',f.spec.operationId)]] as const) {
    const root=await fsPromises.lstat(path);expect(created.descriptor.receipt[key]).toEqual({dev:String(root.dev),ino:String(root.ino),birthtime:String(root.birthtimeMs),uid:root.uid,mode:root.mode});
  }
  expect(await assertFenceOwned(created.capability,f.spec)).toEqual(f.spec);
  expect(Object.keys(await assertFenceOwned(created.capability,f.spec)).sort()).toEqual(['operationId','projectRoot','protectedRoot','purpose','targetRoot']);
  await expect(readFile(f.path)).rejects.toThrow();await expect(fsPromises.unlink(f.path)).rejects.toThrow();
  const wx=await fsPromises.open(f.path,'wx').then(fd=>fd.close()).then(()=>false,()=>true);expect(wx).toBe(true);
  expect(await readFile(join(f.sourceData,'data/workbench.sqlite'))).toEqual(before);
  expect(await inspectStableServiceFence(f.spec)).toMatchObject({state:'present',ownerState:'present'});
});

it.skipIf(process.platform==='win32').each([2,3] as const)('a source-only v%s fence has no managed root access or writes and preserves the selector/data',async version=>{
  const f=await sourceOnlyFixture(version),database=await readFile(join(f.sourceData,'data/workbench.sqlite')),selector=await readFile(f.selector),noTarget=assertNoTargetAccessObserver(f.unselectedTarget);
  const created=await createStableServiceFence(f.spec,f.lease);
  expect(created.descriptor.receipt).toMatchObject({schemaVersion:1,purpose:'source-data',targetRoot:null,selectorHash:hash(selector),projectRoot:f.spec.projectRoot,protectedRoot:f.sourceData});
  expect(await assertFenceOwned(created.capability,f.spec)).toEqual(f.spec);
  expect(await inspectStableServiceFence(f.spec,created.descriptor)).toMatchObject({state:'present',descriptor:created.descriptor});
  await expect(releaseStableServiceFence(created.capability,f.spec)).rejects.toBeInstanceOf(StableServiceFenceRetirementUnsupportedError);
  expect(await readFile(f.selector)).toEqual(selector);expect(await readFile(join(f.sourceData,'data/workbench.sqlite'))).toEqual(database);
  expect(existsSync(f.unselectedTarget)).toBe(false);noTarget();
});

it.skipIf(process.platform==='win32').each(['target-prior-data','candidate-data','target-lifecycle'] as const)('null targetRoot cannot authorize a %s fence',async purpose=>{
  const f=await fixture(purpose),noWrites=assertNoMutationObserver(),wrong={...f.spec,targetRoot:null} as unknown as StableServiceFenceSpec;
  await expect(createStableServiceFence(wrong,f.lease)).rejects.toThrow(stableServiceFenceFailure);
  expect(existsSync(f.path)).toBe(false);noWrites();
});

it.skipIf(process.platform==='win32')('source-only scope requires an explicit null, never an omitted or undefined targetRoot',async()=>{
  const f=await sourceOnlyFixture(),{targetRoot,...omitted}=f.spec,noWrites=assertNoMutationObserver();expect(targetRoot).toBeNull();
  for(const wrong of [omitted,{...f.spec,targetRoot:undefined}])await expect(createStableServiceFence(wrong as StableServiceFenceSpec,f.lease)).rejects.toThrow(stableServiceFenceFailure);
  expect(existsSync(f.path)).toBe(false);noWrites();
});

it.skipIf(process.platform==='win32').each(['protectedRoot','metadataRoot'] as const)('source-only ownership rejects a replaced %s even when the original fence is retained',async replaced=>{
  const f=await sourceOnlyFixture(3),created=await createStableServiceFence(f.spec,f.lease),bytes=await readFile(join(f.path,'fence.json')),noTarget=assertNoTargetAccessObserver(f.unselectedTarget);
  const root=replaced==='protectedRoot'?f.sourceData:join(f.spec.projectRoot,'.local'),old=root+'-original';
  await fsPromises.rename(root,old);await mkdir(root,{mode:0o700});
  if(replaced==='protectedRoot') {
    await file(join(root,'data/workbench.sqlite'),'unopened replacement source-only database');await fsPromises.rename(join(old,'server.lock'),f.path);
  }else for(const name of await readdir(old))await fsPromises.rename(join(old,name),join(root,name));
  await expect(assertFenceOwned(created.capability,f.spec)).rejects.toThrow(stableServiceFenceFailure);
  await expect(releaseStableServiceFence(created.capability,f.spec)).rejects.toThrow(stableServiceFenceFailure);
  expect(await inspectStableServiceFence(f.spec,created.descriptor)).toEqual({state:'unknown'});
  expect(await readFile(join(f.path,'fence.json'))).toEqual(bytes);expect(existsSync(join(f.spec.projectRoot,'.local','fence-retired-'+created.descriptor.receipt.fenceId))).toBe(false);
  expect(existsSync(f.unselectedTarget)).toBe(false);noTarget();
});

it.skipIf(process.platform==='win32')('a source-only descriptor survives a synthetic owner exit and exact recovery without acquiring a managed root',async()=>{
  const f=await sourceOnlyFixture(3),database=await readFile(join(f.sourceData,'data/workbench.sqlite'));await f.lease.release();
  const expected=await crashedFenceOwner(f),lease=await nextLease(f),noTarget=assertNoTargetAccessObserver(f.unselectedTarget),recovered=await recoverStableServiceFence(f.spec,expected,lease);
  if(recovered.state==='released')throw Error('unexpected source-only retirement');
  expect(recovered.descriptor.receipt).toEqual(expected.receipt);expect(recovered.descriptor.receipt.targetRoot).toBeNull();
  expect(await assertFenceOwned(recovered.capability,f.spec)).toEqual(f.spec);expect(await readFile(join(f.sourceData,'data/workbench.sqlite'))).toEqual(database);
  expect(existsSync(f.unselectedTarget)).toBe(false);noTarget();
});

it.skipIf(process.platform==='win32').each(['PID file','empty directory','symlink','hardlink'] as const)('never removes or adopts an existing %s',async kind=>{
  const f=await fixture();
  if(kind==='empty directory')await mkdir(f.path,{mode:0o700});
  else if(kind==='symlink')await symlink(f.selector,f.path);
  else if(kind==='hardlink')await link(f.selector,f.path);
  else await file(f.path,JSON.stringify({pid:2147483647}));
  const before=await fsPromises.lstat(f.path),selector=await readFile(f.selector);
  await expect(createStableServiceFence(f.spec,f.lease)).rejects.toThrow();
  const after=await fsPromises.lstat(f.path);expect([after.dev,after.ino,after.mode]).toEqual([before.dev,before.ino,before.mode]);expect(await readFile(f.selector)).toEqual(selector);
  expect(await inspectStableServiceFence(f.spec)).toEqual({state:kind==='empty directory'?'unknown':'occupied'});
});

it.skipIf(process.platform==='win32')('a mkdir-to-receipt interruption stays unknown and no capability can be reconstructed from JSON',async()=>{
  const f=await fixture(),open=fsPromises.open;
  vi.spyOn(fsPromises,'open').mockImplementation(async(...args)=>{if(args[0]===join(f.path,'fence.json'))throw Object.assign(Error('synthetic failed receipt'),{code:'EIO'});return open(...args);});syncBuiltinESMExports();
  await expect(createStableServiceFence(f.spec,f.lease)).rejects.toThrow('synthetic failed receipt');vi.restoreAllMocks();syncBuiltinESMExports();
  expect(await readdir(f.path)).toEqual([]);expect(await inspectStableServiceFence(f.spec)).toEqual({state:'unknown'});
  await expect(createStableServiceFence(f.spec,f.lease)).rejects.toThrow();await expect(assertFenceOwned({} as StableServiceFenceCapability,f.spec)).rejects.toThrow(stableServiceFenceFailure);
  expect(await readdir(f.path)).toEqual([]);
});

it.skipIf(process.platform==='win32')('capabilities reject clones, wrong roles/jobs/roots, changed bytes and a released source lease',async()=>{
  const f=await fixture('candidate-data'),created=await createStableServiceFence(f.spec,f.lease);
  for(const fake of [{},{...created.capability},JSON.parse(JSON.stringify(created.capability))])await expect(assertFenceOwned(fake as StableServiceFenceCapability,f.spec)).rejects.toThrow(stableServiceFenceFailure);
  for(const wrong of [{...f.spec,purpose:'target-prior-data' as const},{...f.spec,operationId:randomUUID()},{...f.spec,protectedRoot:f.sourceData}])await expect(assertFenceOwned(created.capability,wrong)).rejects.toThrow(stableServiceFenceFailure);
  const receipt=join(f.path,'fence.json'),bytes=await readFile(receipt);await writeFile(receipt,Buffer.concat([bytes,Buffer.from('\n')]));
  await expect(assertFenceOwned(created.capability,f.spec)).rejects.toThrow(stableServiceFenceFailure);await writeFile(receipt,bytes);
  await f.lease.release();await expect(assertFenceOwned(created.capability,f.spec)).rejects.toThrow();
});

it.skipIf(process.platform==='win32')('creating a fence requires the actual maintenance lease brand even when copied methods match the real disk receipt',async()=>{
  const f=await fixture('source-data');
  for(const fake of [{...f.lease},{lease:JSON.parse(JSON.stringify(f.lease.lease)),leaseHash:f.lease.leaseHash,assertOwned:f.lease.assertOwned}]) {
    await expect(createStableServiceFence(f.spec,fake as StableServiceLease)).rejects.toThrow();expect(existsSync(f.path)).toBe(false);
  }
  const real=await createStableServiceFence(f.spec,f.lease);expect(await assertFenceOwned(real.capability,f.spec)).toEqual(f.spec);
});

it.skipIf(process.platform==='win32')('recovery refuses copied lease authority before writing a holder or recovery guard',async()=>{
  const f=await fixture('source-data');await f.lease.release();const descriptor=await crashedFenceOwner(f),lease=await nextLease(f),before=await readFile(join(f.path,'fence.json'));
  for(const fake of [{...lease},{lease:JSON.parse(JSON.stringify(lease.lease)),leaseHash:lease.leaseHash,assertOwned:lease.assertOwned}]) {
    await expect(recoverStableServiceFence(f.spec,descriptor,fake as StableServiceLease)).rejects.toThrow();
    expect(await readdir(f.path)).toEqual(['fence.json']);expect(await readFile(join(f.path,'fence.json'))).toEqual(before);
  }
  const real=await recoverStableServiceFence(f.spec,descriptor,lease);if(real.state!=='held')throw Error('Unexpected synthetic retirement');
  expect(await assertFenceOwned(real.capability,f.spec)).toEqual(f.spec);
});

it.skipIf(process.platform==='win32')('a source selector change invalidates ownership without changing either database',async()=>{
  const f=await fixture(),created=await createStableServiceFence(f.spec,f.lease),source=await readFile(join(f.sourceData,'data/workbench.sqlite'));
  await writeFile(f.selector,Buffer.concat([await readFile(f.selector),Buffer.from('\n')]));
  await expect(assertFenceOwned(created.capability,f.spec)).rejects.toThrow();await expect(releaseStableServiceFence(created.capability,f.spec)).rejects.toThrow();
  expect(existsSync(f.path)).toBe(true);expect(await readFile(join(f.sourceData,'data/workbench.sqlite'))).toEqual(source);
});

it.skipIf(process.platform==='win32')('identical receipt bytes in a replacement directory cannot inherit the original capability',async()=>{
  const f=await fixture('candidate-data'),created=await createStableServiceFence(f.spec,f.lease),bytes=await readFile(join(f.path,'fence.json'));
  await fsPromises.rename(f.path,join(f.base,'original-synthetic-fence'));await mkdir(f.path,{mode:0o700});await file(join(f.path,'fence.json'),bytes);
  await expect(assertFenceOwned(created.capability,f.spec)).rejects.toThrow(stableServiceFenceFailure);
  await expect(releaseStableServiceFence(created.capability,f.spec)).rejects.toThrow(stableServiceFenceFailure);
  expect(await inspectStableServiceFence(f.spec,created.descriptor)).toEqual({state:'unknown'});expect(await readFile(join(f.path,'fence.json'))).toEqual(bytes);
});

it.skipIf(process.platform==='win32').each(['protectedRoot','metadataRoot'] as const)('an original fence moved under a replaced %s cannot retain or recover ownership',async replaced=>{
  for(const owner of ['current','crashed'] as const) {
    const f=await fixture('candidate-data');
    const created=owner==='current'?await createStableServiceFence(f.spec,f.lease):undefined;
    if(owner==='crashed')await f.lease.release();
    const expected=created?.descriptor??await crashedFenceOwner(f),lease=owner==='current'?f.lease:await nextLease(f);
    const bytes=await readFile(join(f.path,'fence.json')),originalFence=await fsPromises.lstat(f.path);
    const root=replaced==='protectedRoot'?f.spec.protectedRoot:join(f.spec.targetRoot,'adoptions',f.spec.operationId),old=root+'-original';
    await fsPromises.rename(root,old);await mkdir(root,{mode:0o700});
    if(replaced==='protectedRoot') {
      await file(join(root,'data/workbench.sqlite'),'replacement unopened synthetic database');
      await fsPromises.rename(join(old,'server.lock'),f.path);
    }
    const moved=await fsPromises.lstat(f.path);expect([moved.dev,moved.ino,moved.birthtimeMs]).toEqual([originalFence.dev,originalFence.ino,originalFence.birthtimeMs]);
    const database=await readFile(join(f.targetData,'data/workbench.sqlite'));
    if(created) {
      await expect(assertFenceOwned(created.capability,f.spec)).rejects.toThrow(stableServiceFenceFailure);
      await expect(releaseStableServiceFence(created.capability,f.spec)).rejects.toThrow(stableServiceFenceFailure);
    }else await expect(recoverStableServiceFence(f.spec,expected,lease)).rejects.toThrow(stableServiceFenceFailure);
    expect(await inspectStableServiceFence(f.spec,expected)).toEqual({state:'unknown'});
    expect(await readdir(f.path)).toEqual(['fence.json']);expect(await readFile(join(f.path,'fence.json'))).toEqual(bytes);
    expect(await readFile(join(f.targetData,'data/workbench.sqlite'))).toEqual(database);
    expect(existsSync(join(f.spec.targetRoot,'adoptions',f.spec.operationId,'fence-retired-'+expected.receipt.fenceId))).toBe(false);
  }
});

it.skipIf(process.platform==='win32')('late legacy unlink/open after reading an old PID file cannot remove a directory fence',async()=>{
  const f=await fixture();await file(f.path,JSON.stringify({pid:2147483647}));
  const readerA=await readFile(f.path),readerB=await readFile(f.path);expect(readerA).toEqual(readerB);
  await fsPromises.unlink(f.path);const created=await createStableServiceFence(f.spec,f.lease);
  await expect(fsPromises.unlink(f.path)).rejects.toThrow();await expect(fsPromises.open(f.path,'wx')).rejects.toThrow();
  expect(await assertFenceOwned(created.capability,f.spec)).toEqual(f.spec);
  // This models the legacy lock calls only. It grants no quiescence permit for
  // an Engine that may already have passed that old algorithm.
});

it.skipIf(process.platform==='win32').each(['outside source selector','outside target data','wrong lifecycle root','missing metadata root','cross device'] as const)('refuses %s before creating a directory fence',async reason=>{
  const f=await fixture(reason==='wrong lifecycle root'?'target-lifecycle':'source-data');let value=f.spec;
  if(reason==='outside source selector') {const other=join(f.spec.projectRoot,'.local/daily-data/other/data');await file(join(other,'data/workbench.sqlite'),'synthetic alternate');value={...value,protectedRoot:other};}
  if(reason==='outside target data')value={...value,purpose:'candidate-data',protectedRoot:f.sourceData};
  if(reason==='wrong lifecycle root')value={...value,protectedRoot:f.targetData};
  if(reason==='missing metadata root') {value={...value,purpose:'candidate-data',protectedRoot:f.targetData};await rm(join(f.spec.targetRoot,'adoptions',f.spec.operationId),{recursive:true});}
  if(reason==='cross device') {const lstat=fsPromises.lstat;vi.spyOn(fsPromises,'lstat').mockImplementation(async(...args)=>{const info=await lstat(...args);if(args[0]===join(f.spec.projectRoot,'.local'))Object.defineProperty(info,'dev',{value:typeof info.dev==='bigint'?info.dev+1n:info.dev+1});return info;});syncBuiltinESMExports();}
  await expect(createStableServiceFence(value,f.lease)).rejects.toThrow();expect(existsSync(join(value.protectedRoot,value.purpose==='target-lifecycle'?'lifecycle.lock':'server.lock'))).toBe(false);
});

it.skipIf(process.platform==='win32')('release is explicitly unsupported, performs no writes and retains a single-use reservation',async()=>{
  const f=await fixture(),created=await createStableServiceFence(f.spec,f.lease),receiptBytes=await readFile(join(f.path,'fence.json')),unchanged=assertNoMutationObserver();
  const attempt=releaseStableServiceFence(created.capability,f.spec);
  await expect(attempt).rejects.toBeInstanceOf(StableServiceFenceRetirementUnsupportedError);
  await expect(attempt).rejects.toMatchObject({code:'ERR_STABLE_SERVICE_FENCE_RETIREMENT_UNSUPPORTED'});
  await expect(releaseStableServiceFence(created.capability,f.spec)).rejects.toThrow(stableServiceFenceFailure);
  await expect(assertFenceOwned(created.capability,f.spec)).rejects.toThrow(stableServiceFenceFailure);
  await expect(createStableServiceFence(f.spec,f.lease)).rejects.toThrow(stableServiceFenceFailure);
  expect(await inspectStableServiceFence(f.spec,created.descriptor)).toMatchObject({state:'present',descriptor:created.descriptor});
  expect(await readFile(join(f.path,'fence.json'))).toEqual(receiptBytes);
  expect(existsSync(join(f.spec.projectRoot,'.local','fence-retired-'+created.descriptor.receipt.fenceId))).toBe(false);unchanged();
});

it.skipIf(process.platform==='win32').each(['protectedRoot','metadataRoot','lock'] as const)('release cannot move an unknown lock when %s changes after the last identity read',async replaced=>{
  const f=await fixture('candidate-data'),created=await createStableServiceFence(f.spec,f.lease),receiptBytes=await readFile(join(f.path,'fence.json'));
  const metadata=join(f.spec.targetRoot,'adoptions',f.spec.operationId),native={rename:fsPromises.rename,mkdir:fsPromises.mkdir,writeFile:fsPromises.writeFile,realpath:fsPromises.realpath};
  let arrived!:()=>void,resume!:()=>void;const paused=new Promise<void>(accept=>arrived=accept),gate=new Promise<void>(accept=>resume=accept);let reads=0;
  const unchanged=assertNoMutationObserver();
  vi.spyOn(fsPromises,'realpath').mockImplementation(async(...args)=>{
    const result=await native.realpath(...args);
    // owned(): initial roots, snapshot before/after, then final roots. Pause
    // after the final root stat/realpath has captured the old identities.
    if(args[0]===metadata&&++reads===4){arrived();await gate;}return result;
  });syncBuiltinESMExports();
  const attempt=releaseStableServiceFence(created.capability,f.spec);await paused;
  let original=f.path,unknown=f.path;
  try {
    if(replaced==='protectedRoot') {
      const old=f.spec.protectedRoot+'-before-window';await native.rename(f.spec.protectedRoot,old);await native.mkdir(f.spec.protectedRoot,{mode:0o700});original=join(old,'server.lock');
    }else if(replaced==='metadataRoot') {
      await native.rename(metadata,metadata+'-before-window');await native.mkdir(metadata,{mode:0o700});unknown=join(metadata,'unknown-owner-lock');
    }else {original=join(f.base,'before-window-fence');await native.rename(f.path,original);}
    await native.writeFile(unknown,'unknown synthetic lock must remain in place',{mode:0o600});
  }finally{resume();}
  await expect(attempt).rejects.toBeInstanceOf(StableServiceFenceRetirementUnsupportedError);
  expect(reads).toBe(4);expect(await readFile(unknown,'utf8')).toBe('unknown synthetic lock must remain in place');
  expect(await readFile(join(original,'fence.json'))).toEqual(receiptBytes);
  expect(existsSync(join(metadata,'fence-retired-'+created.descriptor.receipt.fenceId))).toBe(false);unchanged();
});

it.skipIf(process.platform==='win32')('persistent recovery requires exact receipt/inode evidence and dead owners; repeated process crashes preserve lease history',async()=>{
  const f=await fixture('target-prior-data'),original=await readFile(join(f.targetData,'data/workbench.sqlite'));await f.lease.release();
  const first=await crashedFenceOwner(f),stale=await inspectStableServiceLease(f.spec.projectRoot);if(!('lease'in stale))throw Error('missing fixture lease');
  await recoverStableServiceLease(f.spec.projectRoot,stale.lease.leaseId,stale.leaseHash);
  const second=await crashedFenceOwner(f,first);expect(second.holder?.ownerPid).not.toBe(first.receipt.ownerPid);
  const lease=await nextLease(f);
  await expect(recoverStableServiceFence(f.spec,{...second,receiptHash:'f'.repeat(64)},lease)).rejects.toThrow();
  const recovered=await recoverStableServiceFence(f.spec,second,lease);if(recovered.state==='released')throw Error('unexpected retirement');
  expect(recovered.descriptor.receipt).toEqual(first.receipt);expect(recovered.descriptor.holder?.leaseId).toBe(lease.lease.leaseId);
  expect(await assertFenceOwned(recovered.capability,f.spec)).toEqual(f.spec);expect(await readFile(join(f.targetData,'data/workbench.sqlite'))).toEqual(original);
  await expect(recoverStableServiceFence(f.spec,recovered.descriptor,lease)).rejects.toThrow(stableServiceFenceFailure);
  await expect(releaseStableServiceFence(recovered.capability,f.spec)).rejects.toBeInstanceOf(StableServiceFenceRetirementUnsupportedError);
  expect(await inspectStableServiceFence(f.spec,recovered.descriptor)).toMatchObject({state:'present',descriptor:recovered.descriptor});
});

it.skipIf(process.platform==='win32')('an unknown recovery mutex is retained and cannot mint ownership or remove the fence',async()=>{
  const f=await fixture('candidate-data');await f.lease.release();const expected=await crashedFenceOwner(f),lease=await nextLease(f);
  await mkdir(join(f.path,'recovery.lock'),{mode:0o700});const bytes=await readFile(join(f.path,'fence.json'));
  await expect(recoverStableServiceFence(f.spec,expected,lease)).rejects.toThrow();expect(await readFile(join(f.path,'fence.json'))).toEqual(bytes);
  expect(await inspectStableServiceFence(f.spec,expected)).toEqual({state:'unknown'});expect(await readdir(join(f.path,'recovery.lock'))).toEqual([]);
});

it.skipIf(process.platform==='win32')('recovery does not follow a replaced fence symlink or create a guard in its target',async()=>{
  const f=await fixture('candidate-data');await f.lease.release();const expected=await crashedFenceOwner(f),lease=await nextLease(f),external=join(f.base,'synthetic-external');
  await mkdir(external,{mode:0o700});await fsPromises.rename(f.path,join(f.base,'original-crashed-fence'));await symlink(external,f.path);
  await expect(recoverStableServiceFence(f.spec,expected,lease)).rejects.toThrow(stableServiceFenceFailure);
  expect(await readdir(external)).toEqual([]);expect(await inspectStableServiceFence(f.spec,expected)).toEqual({state:'occupied'});
});

it.skipIf(process.platform==='win32').each(['release-pending','released'] as const)('historical %s evidence is read-only and cannot enable an unsupported retirement',async state=>{
  const f=await fixture('target-lifecycle');await f.lease.release();const expected=await crashedFenceOwner(f);
  const bucket=join(f.spec.targetRoot,'adoptions',f.spec.operationId,'fence-retired-'+expected.receipt.fenceId);await mkdir(bucket,{mode:0o700});
  await file(join(bucket,'release.json'),JSON.stringify({format:'tongzhou-stable-service-fence-release',schemaVersion:1,...f.spec,fenceId:expected.receipt.fenceId,receiptHash:expected.receiptHash,holderHash:expected.holderHash,
    ownerPid:expected.receipt.ownerPid,ownerUid:expected.receipt.ownerUid,leaseId:expected.receipt.sourceLeaseId,leaseHash:expected.receipt.sourceLeaseHash})+'\n');
  if(state==='released')await fsPromises.rename(f.path,join(bucket,'lock'));
  expect(await inspectStableServiceFence(f.spec,expected)).toMatchObject({state});
  const lease=await nextLease(f),journal=await readFile(join(bucket,'release.json')),receiptPath=join(state==='released'?join(bucket,'lock'):f.path,'fence.json'),receipt=await readFile(receiptPath),unchanged=assertNoMutationObserver();
  if(state==='release-pending')await expect(recoverStableServiceFence(f.spec,expected,lease)).rejects.toBeInstanceOf(StableServiceFenceRetirementUnsupportedError);
  else {
    const recovered=await recoverStableServiceFence(f.spec,expected,lease);expect(recovered).toMatchObject({state:'released',descriptor:expected});expect('capability'in recovered).toBe(false);
  }
  expect(await readFile(join(bucket,'release.json'))).toEqual(journal);expect(await readFile(receiptPath)).toEqual(receipt);
  expect(await readdir(dirname(receiptPath))).toEqual(['fence.json']);unchanged();
});
