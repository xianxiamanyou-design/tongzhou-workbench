/** Real temporary lease/fence/archive/restore/child/publish integration.
 * Native kernel permission is explicitly mocked; this is not daily acceptance. */
import {afterEach,expect,it,vi} from 'vitest';
import {mkdtemp,mkdir,readFile,writeFile,rm,readdir,realpath,chmod,statfs} from 'node:fs/promises';
import {join,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {Store} from '../apps/server/src/store.js';
import {createStableService,inspectStableServiceSource,publishStableServiceUnderLease,StableServicePublicationUncertainError} from '../scripts/resolve-stable-service.mjs';
import {inspectStableServiceLease} from '../scripts/stable-service-lease.mjs';
import {prepareMacSourceQuiescence,issueMacSourceQuiescencePermit,assertMacSourceQuiescencePermit} from '../scripts/distribution/mac-process-quiescence.mjs';
import {upgradeClassicService,inspectClassicUpgrade} from '../scripts/distribution/classic-upgrade.js';
import {preserveSameMachineConnections,inspectSameSourceZCodeRescueInput} from '../scripts/distribution/upgrade-continuity.js';

vi.mock('../scripts/distribution/mac-process-quiescence.mjs',async original=>({...await original<object>(),
  prepareMacSourceQuiescence:vi.fn(async()=>({kind:'synthetic-kernel-boundary'})),
  issueMacSourceQuiescencePermit:vi.fn(async()=>({synthetic:'not-production-authority'})),
  assertMacSourceQuiescencePermit:vi.fn(async()=>{})}));
vi.mock('../scripts/distribution/upgrade-continuity.js',async original=>{
  const actual=await original<typeof import('../scripts/distribution/upgrade-continuity.js')>();
  return {...actual,installationMachineBinding:vi.fn(async()=> 'a'.repeat(64)),preserveSameMachineConnections:vi.fn(actual.preserveSameMachineConnections),inspectSameSourceZCodeRescueInput:vi.fn(actual.inspectSameSourceZCodeRescueInput)};
});
vi.mock('../scripts/resolve-stable-service.mjs',async original=>{
  const actual=await original<typeof import('../scripts/resolve-stable-service.mjs')>();
  return {...actual,publishStableServiceUnderLease:vi.fn(actual.publishStableServiceUnderLease)};
});
vi.mock('node:fs/promises',async original=>{const actual=await original<typeof import('node:fs/promises')>();return {...actual,statfs:vi.fn(actual.statfs)};});
const roots:string[]=[],hash=(b:Buffer)=>createHash('sha256').update(b).digest('hex'),mac=it.skipIf(process.platform!=='darwin');
afterEach(async()=>{
  vi.mocked(prepareMacSourceQuiescence).mockReset().mockResolvedValue({kind:'synthetic-kernel-boundary'} as any);
  vi.mocked(issueMacSourceQuiescencePermit).mockReset().mockResolvedValue({synthetic:'not-production-authority'} as any);
  vi.mocked(assertMacSourceQuiescencePermit).mockReset().mockResolvedValue(undefined);
  const actual=await vi.importActual<typeof import('../scripts/resolve-stable-service.mjs')>('../scripts/resolve-stable-service.mjs');
  vi.mocked(publishStableServiceUnderLease).mockReset().mockImplementation(actual.publishStableServiceUnderLease);
  const fs=await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');vi.mocked(statfs).mockReset().mockImplementation(fs.statfs);
  const continuity=await vi.importActual<typeof import('../scripts/distribution/upgrade-continuity.js')>('../scripts/distribution/upgrade-continuity.js');
  vi.mocked(preserveSameMachineConnections).mockReset().mockImplementation(continuity.preserveSameMachineConnections);
  vi.mocked(inspectSameSourceZCodeRescueInput).mockReset().mockImplementation(continuity.inspectSameSourceZCodeRescueInput);
  for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});
});
async function file(path:string,body:string){await mkdir(dirname(path),{recursive:true,mode:0o700});await writeFile(path,body,{mode:0o600});}
async function source(root:string,id:string,program:string){
  const relative=`.local/stable-services/${id}/source`,base=join(root,relative);
  for(const [path,body]of Object.entries({'package.json':'{"type":"module"}','package-lock.json':'{"lockfileVersion":3}',
    'apps/server/src/main.ts':'export {};','apps/web/dist/index.html':'<main>SYNTHETIC ONLY</main>',
    'node_modules/tsx/package.json':'{"type":"module"}','node_modules/tsx/dist/loader.mjs':'export {};',
    'tsconfig.json':'{}','scripts/distribution/preflight.ts':program}))await file(join(base,path),body);
  return relative;
}
const good=`import{DatabaseSync}from'node:sqlite';import{join}from'node:path';const db=new DatabaseSync(join(process.argv[3],'data/workbench.sqlite'));db.exec('PRAGMA user_version=23');db.close();console.log(JSON.stringify({schemaVersion:23,users:1,projects:0,tasks:0,versions:0,runs:0}));`;
async function fixture(program=good){
  const root=await mkdtemp(join(await realpath(tmpdir()),'同舟 classic transaction '));roots.push(root);
  const old=await source(root,'old','export {};'),candidate=await source(root,'new',program);
  const initial=new Store(join(root,'.local/data'));initial.close();
  await createStableService(root,old,'1'.repeat(40));
  const oldData=join(root,'.local/daily-data/original/data'),store=new Store(join(oldData,'data'));
  store.put('user',{id:'synthetic-owner',username:'合成用户'});store.close();
  const db=new DatabaseSync(join(oldData,'data/workbench.sqlite'));db.exec('PRAGMA user_version=21');db.close();
  await chmod(oldData,0o700);await chmod(join(oldData,'data'),0o700);await chmod(join(oldData,'data/workbench.sqlite'),0o600);
  const selector=join(root,'.local/stable-service.json'),record=JSON.parse((await readFile(selector)).toString());
  await writeFile(selector,JSON.stringify({...record,schemaVersion:2,dataDirectory:'.local/daily-data/original/data'}));
  const original=await readFile(selector),database=await readFile(join(oldData,'data/workbench.sqlite'));
  const inspected=await inspectStableServiceSource(root,candidate);
  return {root,oldData,old,candidate,selector,original,database,request:{projectRoot:root,sourceDirectory:candidate,sourceRef:'2'.repeat(40),expectedSelectorHash:hash(original),expectedSourceHash:inspected.sourceHash}};
}
function schema(root:string){const db=new DatabaseSync(join(root,'data/workbench.sqlite'),{readOnly:true});try{return (db.prepare('PRAGMA user_version').get() as any).user_version;}finally{db.close();}}
async function onlyJob(root:string){return (await readdir(join(root,'.local/classic-upgrades')))[0]!;}

mac('publishes a new copy while preserving original bytes and an old-schema rescue',async()=>{
  const f=await fixture(),result=await upgradeClassicService(f.request);expect(result.state).toBe('published');
  const status=await inspectClassicUpgrade(f.root,result.operationId);expect(status.state).toBe('published');
  expect(schema(status.record.rescue)).toBe(21);expect(schema(status.record.candidateData)).toBe(23);
  const proof=await readFile(join(dirname(result.journalPath),'rescue-proof.json'));
  expect(proof.length).toBeLessThan(1024);expect(JSON.parse(proof.toString())).toMatchObject({fileCount:1,treeSha256:expect.stringMatching(/^[a-f0-9]{64}$/)});
  expect(await readFile(join(f.oldData,'data/workbench.sqlite'))).toEqual(f.database);
  const selected=JSON.parse((await readFile(f.selector)).toString());expect(selected).toMatchObject({schemaVersion:3,minLaunchProtocol:'lease-v1',sourceDirectory:f.candidate});
  expect((await readdir(join(f.oldData,'server.lock'))).sort()).toEqual(['fence.json']);
  expect(await inspectStableServiceLease(f.root)).toEqual({state:'none'});
  expect(publishStableServiceUnderLease).toHaveBeenCalledTimes(1);
  expect(vi.mocked(preserveSameMachineConnections).mock.calls).toEqual([
    [f.oldData,status.record.rescue,{sourceRoot:join(f.root,f.old),targetRoot:join(f.root,f.old),mode:'source-only'}],
    [f.oldData,status.record.candidateData,{sourceRoot:join(f.root,f.old),targetRoot:join(f.root,f.candidate),mode:'sealed-candidate'}],
  ]);
});
mac('a failed candidate publishes the verified rescue once, never reopens original fenced data',async()=>{
  const f=await fixture("throw Error('SYNTHETIC PREFLIGHT FAILURE');"),result=await upgradeClassicService(f.request);
  expect(result.state).toBe('rescued');const status=await inspectClassicUpgrade(f.root,result.operationId);
  expect(status.state).toBe('rescued');expect(schema(status.record.rescue)).toBe(21);
  expect(JSON.parse((await readFile(f.selector)).toString())).toMatchObject({schemaVersion:3,sourceDirectory:f.old,dataDirectory:status.record.rescue.slice(f.root.length+1)});
  expect(await readFile(join(f.oldData,'data/workbench.sqlite'))).toEqual(f.database);
  expect(publishStableServiceUnderLease).toHaveBeenCalledTimes(1);expect(await inspectStableServiceLease(f.root)).toEqual({state:'none'});
});
mac('a busy source stops before creating a fence or job and releases only its untouched lease',async()=>{
  const f=await fixture();vi.mocked(prepareMacSourceQuiescence).mockRejectedValueOnce(Error('synthetic native busy'));
  await expect(upgradeClassicService(f.request)).rejects.toThrow('未完成');
  expect(await readFile(f.selector)).toEqual(f.original);
  await expect(readdir(join(f.oldData,'server.lock'))).rejects.toMatchObject({code:'ENOENT'});
  await expect(readdir(join(f.root,'.local/classic-upgrades'))).rejects.toMatchObject({code:'ENOENT'});
  expect(await inspectStableServiceLease(f.root)).toEqual({state:'none'});
});
mac('unverified same-source Host input stops before a durable source fence or job',async()=>{
  const f=await fixture();vi.mocked(inspectSameSourceZCodeRescueInput).mockRejectedValueOnce(Object.assign(Error('synthetic legacy input cannot be checked'),{code:'ERR_ZCODE_DATA_ONLY_RESCUE_UNSUPPORTED'}));
  await expect(upgradeClassicService(f.request)).rejects.toMatchObject({stage:'rescue-preflight',message:expect.stringContaining('需先完成维护迁移，未切换日常版')});
  expect(await readFile(f.selector)).toEqual(f.original);
  expect(await readFile(join(f.oldData,'data/workbench.sqlite'))).toEqual(f.database);
  await expect(readdir(join(f.oldData,'server.lock'))).rejects.toMatchObject({code:'ENOENT'});
  await expect(readdir(join(f.root,'.local/classic-upgrades'))).rejects.toMatchObject({code:'ENOENT'});
  expect(preserveSameMachineConnections).not.toHaveBeenCalled();
  expect(publishStableServiceUnderLease).not.toHaveBeenCalled();
  expect(await inspectStableServiceLease(f.root)).toEqual({state:'none'});
});
mac('permission loss retains a partial backup and the unknown operation without replay',async()=>{
  const f=await fixture();vi.mocked(assertMacSourceQuiescencePermit).mockResolvedValueOnce(undefined).mockRejectedValue(Error('synthetic native permission lost'));
  await expect(upgradeClassicService(f.request)).rejects.toThrow('未完成');
  const id=await onlyJob(f.root),status=await inspectClassicUpgrade(f.root,id);
  expect(status.state).toBe('blocked');expect(status.record.manifestHash).toBeNull();
  await expect(readFile(join(status.record.archive,'manifest.json'))).rejects.toMatchObject({code:'ENOENT'});
  expect(await readFile(f.selector)).toEqual(f.original);expect((await inspectStableServiceLease(f.root)).state).toBe('held');
  expect(publishStableServiceUnderLease).not.toHaveBeenCalled();
});
mac('a lost publication acknowledgement is inspected, never retried or replaced with rescue',async()=>{
  const f=await fixture(),actual=await vi.importActual<typeof import('../scripts/resolve-stable-service.mjs')>('../scripts/resolve-stable-service.mjs');
  vi.mocked(publishStableServiceUnderLease).mockImplementationOnce(async(...args)=>{await actual.publishStableServiceUnderLease(...args);throw Error('synthetic acknowledgement lost');});
  await expect(upgradeClassicService(f.request)).rejects.toThrow('未完成');
  const status=await inspectClassicUpgrade(f.root,await onlyJob(f.root));expect(status.state).toBe('publication-uncertain');
  expect(JSON.parse((await readFile(f.selector)).toString()).sourceDirectory).toBe(f.candidate);
  expect(publishStableServiceUnderLease).toHaveBeenCalledTimes(1);expect((await inspectStableServiceLease(f.root)).state).toBe('held');
});
mac('an explicit uncertain publication cannot be retried even when the old selector bytes are observed',async()=>{
  const f=await fixture();vi.mocked(publishStableServiceUnderLease).mockRejectedValueOnce(new StableServicePublicationUncertainError());
  await expect(upgradeClassicService(f.request)).rejects.toThrow('未完成');
  const status=await inspectClassicUpgrade(f.root,await onlyJob(f.root));expect(status.state).toBe('publication-uncertain');
  expect(await readFile(f.selector)).toEqual(f.original);expect(publishStableServiceUnderLease).toHaveBeenCalledTimes(1);
  expect((await inspectStableServiceLease(f.root)).state).toBe('held');
});
mac('source changed after preflight is rejected by the final publisher and only the rescue is selected',async()=>{
  const f=await fixture(),actual=await vi.importActual<typeof import('../scripts/resolve-stable-service.mjs')>('../scripts/resolve-stable-service.mjs');
  vi.mocked(publishStableServiceUnderLease).mockImplementationOnce(async(...args)=>{
    await writeFile(join(f.root,f.candidate,'apps/server/src/main.ts'),'export const changedAfterPreflight = true;');
    return actual.publishStableServiceUnderLease(...args);
  });
  const result=await upgradeClassicService(f.request);expect(result.state).toBe('rescued');
  expect(JSON.parse((await readFile(f.selector)).toString()).sourceDirectory).toBe(f.old);
  expect(publishStableServiceUnderLease).toHaveBeenCalledTimes(2);
});
mac('insufficient capacity checks the actual local volume before sealing the old data',async()=>{
  const f=await fixture();vi.mocked(statfs).mockResolvedValueOnce({bavail:0n,bsize:4096n} as any);
  await expect(upgradeClassicService(f.request)).rejects.toThrow('未完成');
  expect(vi.mocked(statfs).mock.calls[0]![0]).toBe(join(f.root,'.local'));
  await expect(readdir(join(f.oldData,'server.lock'))).rejects.toMatchObject({code:'ENOENT'});
  expect(await readFile(f.selector)).toEqual(f.original);expect(await inspectStableServiceLease(f.root)).toEqual({state:'none'});
});
