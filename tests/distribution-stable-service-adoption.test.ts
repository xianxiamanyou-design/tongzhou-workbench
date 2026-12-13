import {afterEach,expect,it,vi} from 'vitest';
import {chmod,mkdir,mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {chmodSync,existsSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {spawn} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {Store} from '../apps/server/src/store.js';
import {runtimeReference} from '../apps/server/src/runtime-releases.js';
import type {RuntimeRelease} from '../packages/contracts/src/plugins.js';
import {createStableService,inspectStableServicePredecessor,resolveStableService,switchStableService} from '../scripts/resolve-stable-service.mjs';
import {adoptStableService as nativeAdopt,createDistributionLifecycle,distributionStatus} from '../scripts/distribution/lifecycle.js';
import {preflightDistributionData} from '../scripts/distribution/preflight.js';
import * as adoption from '../scripts/distribution/stable-service-adoption.mjs';
import {acquireStableServiceLease} from '../scripts/stable-service-lease.mjs';

const roots:string[]=[],hash=(bytes:string|Buffer)=>createHash('sha256').update(bytes).digest('hex');
afterEach(async()=>{vi.restoreAllMocks();for(const root of roots.splice(0))await rm(root,{force:true,recursive:true});});
async function file(path:string,bytes:string|Buffer){await mkdir(dirname(path),{recursive:true,mode:0o700});await writeFile(path,bytes,{mode:0o600});await chmod(path,0o600);}
const sourceRel='.local/stable-services/legacy/source',dataRel='.local/daily-data/legacy/data';
const identity={deviceId:'local-mac',platform:'darwin' as const,arch:'arm64' as const,upstreamVersion:'synthetic',binaryHash:hash('binary'),policyHash:hash('old policy'),runtimeFingerprint:hash('old identity')};
function seed(data:string,owner:string,native=false) {
  const store=new Store(join(data,'data')),at=new Date().toISOString();
  try {
    store.put('user',{id:owner,username:owner,passwordHash:'synthetic-only',salt:'synthetic-only',createdAt:at});
    store.put('project',{id:'project-'+owner,ownerId:owner,name:'Synthetic',visibility:'private',createdAt:at});
    store.put('task',{id:'task-'+owner,ownerId:owner,projectId:'project-'+owner,kind:'document',title:'Retained',state:'draft',createdAt:at});
    store.put('run',{id:'run-'+owner,taskId:'task-'+owner,state:'unknown',agent:'codex',connectionId:'codex',result:'Synthetic history'});
    store.put('execution_request',{id:'request-'+owner,state:'pending'});
    if(native) {
      for(const agent of ['codex','hermes'])store.put('agent_connection',{id:agent,ownerId:owner,agent,name:agent,state:'enabled',health:'ready',deviceId:'local-mac',runtimeIdentity:identity,realTaskVerified:true,deviceGrant:{approvalId:'synthetic-old-permit'},defaultModel:'synthetic-model'});
      const release:RuntimeRelease={id:randomUUID(),ownerId:owner,connectionId:'codex',pluginId:'agent-codex',pluginVersion:'0.1.0',contractVersion:'1',upstreamVersion:'synthetic',digest:hash('runtime release'),identity,source:{url:'https://github.com/openai/codex',publisherId:'openai'},license:{spdx:'NOASSERTION',sourceUrl:'https://github.com/openai/codex'},changeKind:'permissions',validationRequirement:'acceptance',createdAt:at};
      store.put('runtime_release',release);store.put('runtime_selection',{id:'runtime-selection:codex',ownerId:owner,connectionId:'codex',stable:runtimeReference(release),history:[],generation:1,selectedAt:at,state:'active'});
      store.put('agent_connection',{...store.get<any>('agent_connection','codex'),runtimeRef:runtimeReference(release)});
      const device=randomUUID(),pair=randomUUID();
      store.put('execution_device',{id:device,ownerId:owner,state:'active',pairingId:pair,tokenHash:hash('synthetic token'),lastSequence:4});
      store.put('device_pairing',{id:pair,ownerId:owner,deviceId:device,closed:true,epoch:'old',tokenHash:hash('synthetic pairing')});
    }
  }finally{store.close();chmodSync(join(data,'data/workbench.sqlite'),0o600);}
}
async function fixture(existing=true) {
  const base=await mkdtemp(join(realpathSync(tmpdir()),'tongzhou-adoption-'));roots.push(base);await chmod(base,0o700);
  const project=join(base,'legacy'),target=join(base,'managed'),source=join(project,sourceRel),data=join(project,dataRel);
  for(const [path,bytes] of Object.entries({'package.json':'{"type":"module"}','package-lock.json':'{"lockfileVersion":3}',
    'apps/server/src/main.ts':'export const synthetic=true;','apps/web/dist/index.html':'<main>Synthetic only</main>',
    'node_modules/tsx/package.json':'{"type":"module"}','node_modules/tsx/dist/loader.mjs':'export {};'}))await file(join(source,path),bytes);
  await file(join(project,'.local/data/workbench.sqlite'),'unused schema1 synthetic database');
  await createStableService(project,sourceRel,'1'.repeat(40));
  await mkdir(data,{recursive:true,mode:0o700});seed(data,'legacy-owner',true);
  const selector=join(project,'.local/stable-service.json');
  await switchStableService(project,sourceRel,'2'.repeat(40),dataRel,hash(await readFile(selector)));
  // This suite models an actual legacy C41 predecessor, whose selector is v2.
  const legacy=JSON.parse(await readFile(selector,'utf8'));legacy.schemaVersion=2;delete legacy.minLaunchProtocol;await file(selector,JSON.stringify(legacy));
  let machine='same-physical-machine';
  const lifecycle=createDistributionLifecycle({target:()=> 'darwin-arm64',machineBinding:async root=>hash(machine+root),assertLegacyLaunchHandoff:async()=>{}});
  const options={verifyRelease:async(directory:string)=>{
    await mkdir(join(directory,'source'),{recursive:true,mode:0o700});const id=basename(directory);
    return {sourceDirectory:join(directory,'source'),manifest:{releaseId:id,version:id,target:'darwin-arm64',sourceHash:hash(id)},receiptHash:hash('prepared:'+id),receipt:{runtime:{sha256:hash('runtime')}}};
  },preflight:async(_source:string,copy:string)=>preflightDistributionData(copy)};
  const prior=existing?(await lifecycle.activateDistribution(target,'prior',undefined,options)).current:undefined;
  if(prior)seed(prior.dataDirectory,'managed-owner');
  const request={projectRoot:project,expectedSelectorHash:hash(await readFile(selector)),expectedTargetActivationId:prior?.activationId??null};
  return {base,project,target,source,data,selector,prior,lifecycle,options,request,machine:(next:string)=>machine=next};
}
const dbBytes=(data:string)=>readFile(join(data,'data/workbench.sqlite'));
const rows=(data:string)=>{const db=new DatabaseSync(join(data,'data/workbench.sqlite'),{readOnly:true});try{return db.prepare('SELECT kind,id,body FROM objects ORDER BY kind,id').all();}finally{db.close();}};

it.skipIf(process.platform==='win32')('previews exact schema2 source/dependencies and both target states without creating a target or guard',async()=>{
  const f=await fixture(false),source=await dbBytes(f.data),selector=await readFile(f.selector);
  expect(await adoption.planStableServiceAdoption(f.target,f.project)).toMatchObject({state:'preview',executionReady:false,blockedReason:adoption.stableServiceAdoptionBlockedReason,legacyProjectRoot:f.project,sourceDirectory:f.source,dataDirectory:f.data,selectorHash:f.request.expectedSelectorHash,sourceRef:'2'.repeat(40),expectedTargetActivationId:null});
  expect(existsSync(f.target)).toBe(false);expect(existsSync(join(f.project,'.local/stable-service-handoff.json'))).toBe(false);
  expect(await dbBytes(f.data)).toEqual(source);expect(await readFile(f.selector)).toEqual(selector);
  const prior=(await f.lifecycle.activateDistribution(f.target,'prior',undefined,f.options)).current;
  expect(await adoption.planStableServiceAdoption(f.target,f.project)).toMatchObject({expectedTargetActivationId:prior.activationId,targetCurrentVersion:'prior'});
  await file(join(f.target,'current.json'),'{"unknown":true}');
  await expect(adoption.planStableServiceAdoption(f.target,f.project)).rejects.toThrow();
});

it.skipIf(process.platform==='win32')('native API and shipped CLI refuse the unresolved classic launch race with zero root/source writes',async()=>{
  const f=await fixture(false),source=await dbBytes(f.data),selector=await readFile(f.selector),entries=await readdir(join(f.project,'.local')),
    verifyRelease=vi.fn(f.options.verifyRelease);
  await expect(nativeAdopt(f.target,'candidate',f.request,{...f.options,verifyRelease})).rejects.toThrow(adoption.stableServiceAdoptionBlockedReason);
  expect(verifyRelease).not.toHaveBeenCalled();
  const cli=await new Promise<{code:number|null;out:string;err:string}>((accept,reject)=>{
    const child=spawn(process.execPath,['--import',pathToFileURL(join(process.cwd(),'node_modules/tsx/dist/loader.mjs')).href,
      join(process.cwd(),'scripts/distribution/lifecycle.ts'),'adopt-stable-service','--root',f.target,'--release','candidate',
      '--legacy-project',f.project,'--expected-legacy-selector',f.request.expectedSelectorHash,'--expected-current','none'],
      {shell:false,stdio:['ignore','pipe','pipe'],env:{...process.env,NODE_NO_WARNINGS:'1'}});
    let out='',err='';child.stdout.on('data',bytes=>out+=bytes.toString());child.stderr.on('data',bytes=>err+=bytes.toString());
    child.once('error',reject);child.once('close',code=>accept({code,out,err}));
  });
  expect(cli.code).toBe(1);expect(cli.err).toBe('');expect(JSON.parse(cli.out)).toMatchObject({state:'error',stage:'adoption',message:adoption.stableServiceAdoptionBlockedReason});
  expect(existsSync(f.target)).toBe(false);expect(await dbBytes(f.data)).toEqual(source);expect(await readFile(f.selector)).toEqual(selector);
  expect(await readdir(join(f.project,'.local'))).toEqual(entries);
});

it.skipIf(process.platform==='win32')('adopts into a populated managed target with separate backups and immutable originals; authority stays revoked',async()=>{
  const f=await fixture(),source=await dbBytes(f.data),target=await dbBytes(f.prior!.dataDirectory),selector=await readFile(f.selector);
  const imported=(await f.lifecycle.adoptStableService(f.target,'candidate',f.request,f.options)).current;
  expect(await dbBytes(f.data)).toEqual(source);expect(await dbBytes(f.prior!.dataDirectory)).toEqual(target);expect(await readFile(f.selector)).toEqual(selector);
  expect(imported.previousActivationId).toBe(f.prior!.activationId);expect(imported.backupId).not.toBe(imported.previousBackupId);
  // backup uses SQLite's consistent snapshot, not a raw page-file clone.
  expect(rows(join(f.target,'backups',imported.backupId!))).toEqual(rows(f.data));
  expect(rows(join(f.target,'backups',imported.previousBackupId!))).toEqual(rows(f.prior!.dataDirectory));
  const copy=new Store(join(imported.dataDirectory,'data'));
  try {
    expect(copy.all<any>('user').map(u=>u.id)).toEqual(['legacy-owner']);
    for(const agent of ['codex','hermes']) {
      expect(copy.get<any>('agent_connection',agent)).toMatchObject({id:agent,runtimeIdentity:identity,defaultModel:'synthetic-model',health:'unchecked',realTaskVerified:false});
      expect(copy.get<any>('agent_connection',agent).deviceGrant).toBeUndefined();
    }
    expect(copy.all<any>('run')).toMatchObject([{id:'run-legacy-owner',state:'unknown',result:'Synthetic history'}]);
    expect(copy.all<any>('runtime_selection')).toMatchObject([{state:'needs-recheck',generation:1}]);
    expect(copy.all('runtime_evidence')).toHaveLength(0);expect(copy.all<any>('execution_request')).toMatchObject([{state:'expired'}]);
    expect(copy.all<any>('execution_device')).toMatchObject([{state:'revoked',tokenHash:''}]);
    expect(copy.all<any>('device_pairing')).toMatchObject([{closed:true,tokenHash:'',epoch:''}]);
  }finally{copy.close();}
  expect(JSON.parse(await readFile(join(f.target,'activations',imported.activationId+'.owner-adoption.json'),'utf8'))).toMatchObject({format:'owner-adopted-stable-service',selectorHash:f.request.expectedSelectorHash,sourceBackupId:imported.backupId,targetBackupId:imported.previousBackupId});
  await expect(resolveStableService(f.project)).rejects.toThrow('托管接续');
  expect(await adoption.assertStableServiceAdoptionReady(f.target)).toMatchObject({state:'ready'});
  expect(await adoption.inspectStableServiceAdoptionOperation(f.target)).toMatchObject({state:'complete',intent:{sourceMachineBindingHash:hash('same-physical-machine'+f.project),targetMachineBindingHash:hash('same-physical-machine'+f.target)}});
  const next=(await f.lifecycle.activateDistribution(f.target,'next',undefined,f.options)).current;
  expect(next.previousActivationId).toBe(imported.activationId);expect(await adoption.assertStableServiceAdoptionReady(f.target)).toMatchObject({state:'ready'});
  const rollback=(await f.lifecycle.rollbackDistribution(f.target,f.prior!.activationId,f.options)).current;
  const rolled=new Store(join(rollback.dataDirectory,'data'));try{expect(rolled.all<any>('user').map(u=>u.id)).toEqual(['managed-owner']);}finally{rolled.close();}
});

it.skipIf(process.platform==='win32')('supports a genuinely absent target while portable legacy-data restore never creates an owner-adoption proof',async()=>{
  const f=await fixture(false),current=(await f.lifecycle.adoptStableService(f.target,'candidate',f.request,f.options)).current;
  expect(current.action).toBe('install');expect(current.previousBackupId).toBeUndefined();
  const portable=join(f.base,'portable');const restored=(await f.lifecycle.activateDistribution(portable,'portable',f.data,f.options)).current;
  expect(restored.continuity?.mode).toBe('recheck');expect(existsSync(join(portable,'stable-service-adoption.json'))).toBe(false);
  expect(existsSync(join(portable,'activations',restored.activationId+'.owner-adoption.json'))).toBe(false);
});

it.skipIf(process.platform==='win32').each(['selector CAS','target CAS','source bytes','dependency bytes','schema1'] as const)('refuses %s before creating a cross-root intent',async reason=>{
  const f=await fixture(),before=await dbBytes(f.data),prior=await dbBytes(f.prior!.dataDirectory);
  if(reason==='selector CAS')f.request.expectedSelectorHash='f'.repeat(64);
  if(reason==='target CAS')f.request.expectedTargetActivationId=null;
  if(reason==='source bytes')await file(join(f.source,'apps/server/src/main.ts'),'changed');
  if(reason==='dependency bytes')await file(join(f.source,'node_modules/tsx/dist/loader.mjs'),'changed');
  if(reason==='schema1') {
    const record=JSON.parse(await readFile(f.selector,'utf8'));record.schemaVersion=1;delete record.dataDirectory;await file(f.selector,JSON.stringify(record));f.request.expectedSelectorHash=hash(await readFile(f.selector));
  }
  await expect(f.lifecycle.adoptStableService(f.target,'candidate',f.request,f.options)).rejects.toThrow();
  expect(await adoption.inspectStableServiceAdoptionOperation(f.target)).toEqual({state:'none'});
  expect(existsSync(join(f.project,'.local/stable-service-handoff.json'))).toBe(false);
  expect(await dbBytes(f.data)).toEqual(before);expect(await dbBytes(f.prior!.dataDirectory)).toEqual(prior);
});

it.skipIf(process.platform==='win32')('failed preflight blocks both entries and normal maintenance, preserves all copies, and explicit cancel does not replay',async()=>{
  const f=await fixture(),original=await dbBytes(f.data),prior=await dbBytes(f.prior!.dataDirectory),preflight=vi.fn(async()=>{throw Error('synthetic refusal');});
  await expect(f.lifecycle.adoptStableService(f.target,'candidate',f.request,{...f.options,preflight})).rejects.toThrow();
  const status=await adoption.inspectStableServiceAdoptionOperation(f.target);expect(status.state).toBe('failed');if(status.state==='none')throw Error('missing intent');
  expect(status.intent.failedPhase).toBe('continuity-checked');expect(preflight).toHaveBeenCalledTimes(1);
  await expect(resolveStableService(f.project)).rejects.toThrow();await expect(adoption.assertStableServiceAdoptionReady(f.target)).rejects.toThrow();
  await expect(f.lifecycle.activateDistribution(f.target,'other',undefined,f.options)).rejects.toThrow();
  await expect(f.lifecycle.adoptStableService(f.target,'candidate',f.request,f.options)).rejects.toThrow();
  await expect(f.lifecycle.recoverStableServiceAdoption(f.target,status.operationId,'f'.repeat(64),'cancel',f.options)).rejects.toThrow();
  expect(await f.lifecycle.recoverStableServiceAdoption(f.target,status.operationId,status.intentHash,'cancel',f.options)).toEqual({state:'cancelled',operationId:status.operationId});
  expect(preflight).toHaveBeenCalledTimes(1);expect(await dbBytes(f.data)).toEqual(original);expect(await dbBytes(f.prior!.dataDirectory)).toEqual(prior);
  expect((await distributionStatus(f.target)).current?.activationId).toBe(f.prior!.activationId);
  expect(await resolveStableService(f.project)).toMatchObject({dataDirectory:f.data});
  expect(await adoption.assertStableServiceAdoptionReady(f.target)).toEqual({state:'ready'});
  expect((await readdir(join(f.target,'data')))).toHaveLength(2);expect((await readdir(join(f.target,'backups')))).toHaveLength(2);
});

it.skipIf(process.platform==='win32')('a failure after target publication can only finish the proven tuple, without a second copy or preflight',async()=>{
  const f=await fixture(),begin=adoption.beginStableServiceAdoption;
  vi.spyOn(adoption,'beginStableServiceAdoption').mockImplementation(async(...args)=>{
    const active=await begin(...args);return {...active,get record(){return active.record;},complete:async()=>{throw Error('synthetic post-commit failure');}};
  });
  const preflight=vi.fn(f.options.preflight);
  await expect(f.lifecycle.adoptStableService(f.target,'candidate',f.request,{...f.options,preflight})).rejects.toThrow();
  const status=await adoption.inspectStableServiceAdoptionOperation(f.target);if(status.state==='none')throw Error('missing intent');
  expect(status).toMatchObject({state:'failed',intent:{failedPhase:'target-committed'}});
  const selected=(await distributionStatus(f.target)).current!,bytes=await dbBytes(selected.dataDirectory),copies=await readdir(join(f.target,'data')),backups=await readdir(join(f.target,'backups'));
  await expect(f.lifecycle.recoverStableServiceAdoption(f.target,status.operationId,status.intentHash,'cancel',f.options)).rejects.toThrow();
  expect(await f.lifecycle.recoverStableServiceAdoption(f.target,status.operationId,status.intentHash,'finish',f.options)).toEqual({state:'finished',operationId:status.operationId});
  expect(await dbBytes(selected.dataDirectory)).toEqual(bytes);expect(await readdir(join(f.target,'data'))).toEqual(copies);expect(await readdir(join(f.target,'backups'))).toEqual(backups);expect(preflight).toHaveBeenCalledTimes(1);
  expect(await adoption.assertStableServiceAdoptionReady(f.target)).toMatchObject({state:'ready'});await expect(resolveStableService(f.project)).rejects.toThrow();
});

it.skipIf(process.platform==='win32').each(['source manifest','target manifest','source payload','target payload','missing legacy proof'] as const)('post-publication recovery refuses %s drift and never recreates a backup',async reason=>{
  const f=await fixture(),begin=adoption.beginStableServiceAdoption;
  vi.spyOn(adoption,'beginStableServiceAdoption').mockImplementation(async(...args)=>{
    const active=await begin(...args);return {...active,get record(){return active.record;},complete:async()=>{throw Error('synthetic post-publication interruption');}};
  });
  const preflight=vi.fn(f.options.preflight);
  await expect(f.lifecycle.adoptStableService(f.target,'candidate',f.request,{...f.options,preflight})).rejects.toThrow();
  const status=await adoption.inspectStableServiceAdoptionOperation(f.target);if(status.state==='none')throw Error('missing synthetic intent');
  expect(status.intent.sourceBackupManifestHash).toMatch(/^[a-f0-9]{64}$/);expect(status.intent.targetBackupManifestHash).toMatch(/^[a-f0-9]{64}$/);
  const selected=(await distributionStatus(f.target)).current!,currentBytes=await dbBytes(selected.dataDirectory),copies=await readdir(join(f.target,'data')),backups=await readdir(join(f.target,'backups'));
  if(reason==='missing legacy proof') {
    const value={...status.intent};delete value.sourceBackupManifestHash;delete value.targetBackupManifestHash;
    await file(join(f.target,'adoptions',status.operationId,'intent.json'),JSON.stringify(value));
  }else {
    const id=reason.startsWith('source')?status.intent.sourceBackupId:status.intent.targetBackupId;
    const path=join(f.target,'backups',id!,reason.endsWith('manifest')?'manifest.json':'data/workbench.sqlite');
    await file(path,Buffer.concat([await readFile(path),Buffer.from('\nsynthetic-tamper')]));
  }
  const changed=await adoption.inspectStableServiceAdoptionOperation(f.target);if(changed.state==='none')throw Error('missing changed intent');
  await expect(f.lifecycle.recoverStableServiceAdoption(f.target,changed.operationId,changed.intentHash,'finish',f.options)).rejects.toThrow();
  expect(await dbBytes(selected.dataDirectory)).toEqual(currentBytes);
  expect(await readdir(join(f.target,'data'))).toEqual(copies);expect(await readdir(join(f.target,'backups'))).toEqual(backups);
  expect(preflight).toHaveBeenCalledTimes(1);
  expect((await distributionStatus(f.target)).current?.activationId).toBe(selected.activationId);
});

it.skipIf(process.platform==='win32')('backup drift during candidate preflight prevents current publication',async()=>{
  const f=await fixture(),prior=f.prior!.activationId;
  const preflight=async(source:string,copy:string)=>{
    const result=await f.options.preflight(source,copy),status=await adoption.inspectStableServiceAdoptionOperation(f.target);
    if(status.state==='none'||!status.intent.sourceBackupId)throw Error('missing synthetic source backup');
    const manifest=join(f.target,'backups',status.intent.sourceBackupId,'manifest.json');
    await file(manifest,Buffer.concat([await readFile(manifest),Buffer.from('\n')]));return result;
  };
  await expect(f.lifecycle.adoptStableService(f.target,'candidate',f.request,{...f.options,preflight})).rejects.toThrow();
  expect((await distributionStatus(f.target)).current?.activationId).toBe(prior);
  expect(await adoption.inspectStableServiceAdoptionOperation(f.target)).toMatchObject({state:'failed'});
});

it.skipIf(process.platform==='win32').each(['source binding','source selector','source server','target server','target pointer','target record','candidate proof'] as const)('a changed %s during preflight refuses publication and retains an inspectable operation',async reason=>{
  const f=await fixture(),original=await dbBytes(f.data);let proofChanged=false;
  const preflight=async(source:string,copy:string)=>{
    const report=await f.options.preflight(source,copy);
    if(reason==='source binding')f.machine('changed physical machine');
    if(reason==='source selector')await writeFile(f.selector,Buffer.concat([await readFile(f.selector),Buffer.from('\n')]));
    if(reason==='source server')await file(join(f.data,'server.lock'),JSON.stringify({pid:process.pid}));
    if(reason==='target server')await file(join(f.prior!.dataDirectory,'server.lock'),JSON.stringify({pid:process.pid}));
    if(reason==='target pointer')await file(join(f.target,'current.json'),JSON.stringify({schemaVersion:1,activationId:f.prior!.activationId,releaseId:f.prior!.releaseId,dataId:f.prior!.activationId})+'\n');
    if(reason==='target record') {
      const path=join(f.target,'activations',f.prior!.activationId+'.json'),record=JSON.parse(await readFile(path,'utf8'));
      record.version='changed during import';await file(path,JSON.stringify(record));
    }
    if(reason==='candidate proof')proofChanged=true;
    return report;
  };
  const checked=f.options.verifyRelease;
  await expect(f.lifecycle.adoptStableService(f.target,'candidate',f.request,{...f.options,preflight,verifyRelease:async directory=>({...(await checked(directory)),...(proofChanged?{receiptHash:hash('changed prepared receipt')}:{})})})).rejects.toThrow();
  expect((await distributionStatus(f.target)).current?.activationId).toBe(f.prior!.activationId);
  expect(await adoption.inspectStableServiceAdoptionOperation(f.target)).toMatchObject({state:'failed'});expect(await dbBytes(f.data)).toEqual(original);
});

it.skipIf(process.platform==='win32').each(['source online','target online','unsafe source permissions','missing selector','nested target'] as const)('refuses %s without leaving an adoption guard',async reason=>{
  const f=await fixture();
  if(reason==='source online')await file(join(f.data,'server.lock'),JSON.stringify({pid:process.pid}));
  if(reason==='target online')await file(join(f.prior!.dataDirectory,'server.lock'),JSON.stringify({pid:process.pid}));
  if(reason==='unsafe source permissions')await chmod(join(f.source,'apps/server/src/main.ts'),0o666);
  if(reason==='missing selector')await rm(f.selector);
  const target=reason==='nested target'?join(f.project,'.local/managed'):f.target;
  await expect(f.lifecycle.adoptStableService(target,'candidate',reason==='nested target'?{...f.request,expectedTargetActivationId:null}:f.request,f.options)).rejects.toThrow();
  expect(await adoption.inspectStableServiceAdoptionOperation(target)).toEqual({state:'none'});
  expect(existsSync(join(f.project,'.local/stable-service-handoff.json'))).toBe(false);
});

it.skipIf(process.platform==='win32')('guards source switching and managed maintenance while the adopted copy is under verification',async()=>{
  const f=await fixture();
  const preflight=async(source:string,copy:string)=>{
    await expect(resolveStableService(f.project)).rejects.toThrow('托管接续');
    await expect(switchStableService(f.project,sourceRel,'3'.repeat(40),dataRel,f.request.expectedSelectorHash)).rejects.toThrow();
    await expect(f.lifecycle.activateDistribution(f.target,'other',undefined,f.options)).rejects.toThrow('另一个安装或回退');
    expect(await inspectStableServicePredecessor(f.project,f.request.expectedSelectorHash,(await adoption.inspectStableServiceAdoptionOperation(f.target) as Exclude<adoption.AdoptionOperation,{state:'none'}>).operationId)).toMatchObject({dataDirectory:f.data});
    return f.options.preflight(source,copy);
  };
  expect((await f.lifecycle.adoptStableService(f.target,'candidate',f.request,{...f.options,preflight})).state).toBe('adopted');
});

it.skipIf(process.platform==='win32').each(['dead exact owner','unknown owner','cancel cleanup interrupted'] as const)('explicit recovery handles %s without replay or guessing a source lock',async reason=>{
  const f=await fixture();
  await expect(f.lifecycle.adoptStableService(f.target,'candidate',f.request,{...f.options,preflight:async()=>{throw Error('synthetic interruption');}})).rejects.toThrow();
  const status=await adoption.inspectStableServiceAdoptionOperation(f.target);if(status.state==='none')throw Error('missing intent');
  const lock=join(f.project,'.local/stable-service-upgrade.lock');let expected=status.intentHash;
  if(reason==='cancel cleanup interrupted') {
    // Model a power loss after the cancellation phase reached disk, before the
    // two guards were removed. Only an explicit new CAS may finish this cleanup.
    const path=join(f.target,'adoptions',status.operationId,'intent.json');
    await file(path,JSON.stringify({...status.intent,phase:'cancelled'})+'\n');expected=hash(await readFile(path));
  }else {
    const lease=await acquireStableServiceLease(f.project,{purpose:'adopt',operationId:reason==='unknown owner'?randomUUID():status.operationId}),record={...lease.lease,ownerPid:2147483647};
    await lease.release();await file(lock,JSON.stringify(record));
  }
  const copies=await readdir(join(f.target,'data')),backups=await readdir(join(f.target,'backups'));
  if(reason==='unknown owner') {
    await expect(f.lifecycle.recoverStableServiceAdoption(f.target,status.operationId,expected,'cancel',f.options)).rejects.toThrow();
    expect(existsSync(lock)).toBe(true);await expect(adoption.assertStableServiceAdoptionReady(f.target)).rejects.toThrow();
  }else {
    expect(await f.lifecycle.recoverStableServiceAdoption(f.target,status.operationId,expected,'cancel',f.options)).toEqual({state:'cancelled',operationId:status.operationId});
    expect(existsSync(lock)).toBe(false);expect(await resolveStableService(f.project)).toMatchObject({dataDirectory:f.data});
  }
  expect(await readdir(join(f.target,'data'))).toEqual(copies);expect(await readdir(join(f.target,'backups'))).toEqual(backups);
});
