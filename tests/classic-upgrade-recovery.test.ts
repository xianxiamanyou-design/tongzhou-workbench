/** Real dead-owner lease/fence handoff, backup, restore and publication.
 * Kernel process observations are explicitly mocked, not Mac daily evidence. */
import {afterEach,expect,it,vi} from 'vitest';
import {mkdtemp,mkdir,readFile,writeFile,rm,readdir,realpath,chmod,cp} from 'node:fs/promises';
import {join,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {Store} from '../apps/server/src/store.js';
import {createStableService,inspectStableServicePredecessor,inspectStableServiceSource,publishStableServiceUnderLease} from '../scripts/resolve-stable-service.mjs';
import {inspectStableServiceLease} from '../scripts/stable-service-lease.mjs';
import {recoverMacSourceQuiescencePermit} from '../scripts/distribution/mac-process-quiescence.mjs';
import {backupFencedSource,restore} from '../scripts/backup.js';
import {recoverClassicUpgrade,inspectClassicUpgrade,ClassicUpgradeError} from '../scripts/distribution/classic-upgrade.js';
import {preserveSameMachineConnections} from '../scripts/distribution/upgrade-continuity.js';

vi.mock('../scripts/distribution/mac-process-quiescence.mjs',async original=>({...await original<object>(),
  recoverMacSourceQuiescencePermit:vi.fn(async()=>({synthetic:'not-production-authority'})),
  assertMacSourceQuiescencePermit:vi.fn(async()=>{}),
  captureMacProcessQuiescenceBoundary:vi.fn(async()=>({kind:'synthetic-kernel-boundary'})),
  observeMacProcessQuiescence:vi.fn(async()=>({state:'permit',reason:'synthetic-only'}))}));
vi.mock('../scripts/distribution/upgrade-continuity.js',async original=>{
  const actual=await original<typeof import('../scripts/distribution/upgrade-continuity.js')>();
  return {...actual,installationMachineBinding:vi.fn(async()=> 'a'.repeat(64)),preserveSameMachineConnections:vi.fn(actual.preserveSameMachineConnections)};
});
vi.mock('../scripts/resolve-stable-service.mjs',async original=>{const actual=await original<typeof import('../scripts/resolve-stable-service.mjs')>();return {...actual,publishStableServiceUnderLease:vi.fn(actual.publishStableServiceUnderLease)};});
vi.mock('../scripts/backup.js',async original=>{const actual=await original<typeof import('../scripts/backup.js')>();return {...actual,backupFencedSource:vi.fn(actual.backupFencedSource),restore:vi.fn(actual.restore)};});
const roots:string[]=[],children:ReturnType<typeof spawn>[]=[],mac=it.skipIf(process.platform!=='darwin');
const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
afterEach(async()=>{
  for(const child of children.splice(0))if(child.exitCode===null){const closed=new Promise<void>(r=>child.once('close',()=>r()));child.stdin!.end();await closed;}
  vi.mocked(recoverMacSourceQuiescencePermit).mockReset().mockResolvedValue({synthetic:'not-production-authority'} as any);
  const continuity=await vi.importActual<typeof import('../scripts/distribution/upgrade-continuity.js')>('../scripts/distribution/upgrade-continuity.js');
  vi.mocked(preserveSameMachineConnections).mockReset().mockImplementation(continuity.preserveSameMachineConnections);
  for(const [module,key] of [['../scripts/resolve-stable-service.mjs','publishStableServiceUnderLease'],['../scripts/backup.js','backupFencedSource'],['../scripts/backup.js','restore']] as const){const actual=await vi.importActual<any>(module);vi.mocked(key==='publishStableServiceUnderLease'?publishStableServiceUnderLease:key==='restore'?restore:backupFencedSource).mockReset().mockImplementation(actual[key]);}
  for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});
});
async function file(path:string,body:string){await mkdir(dirname(path),{recursive:true,mode:0o700});await writeFile(path,body,{mode:0o600});}
async function source(root:string,id:string){const rel=`.local/stable-services/${id}/source`,base=join(root,rel);for(const [p,b] of Object.entries({'package.json':'{"type":"module"}','package-lock.json':'{"lockfileVersion":3}','apps/server/src/main.ts':'export {};','apps/web/dist/index.html':'<main>SYNTHETIC</main>','node_modules/tsx/package.json':'{"type":"module"}','node_modules/tsx/dist/loader.mjs':'export {};'}))await file(join(base,p),b);return rel;}
async function owner(root:string,operationId:string,data:string,fenced:boolean,hold=false){
  const leaseModule=pathToFileURL(join(process.cwd(),'scripts/stable-service-lease.mjs')).href,fenceModule=pathToFileURL(join(process.cwd(),'scripts/distribution/stable-service-fence.mjs')).href;
  const script=`import{acquireStableServiceLease}from${JSON.stringify(leaseModule)};import{createStableServiceFence}from${JSON.stringify(fenceModule)};const lease=await acquireStableServiceLease(${JSON.stringify(root)},{purpose:'adopt',operationId:${JSON.stringify(operationId)}});const fence=${fenced?`await createStableServiceFence({projectRoot:${JSON.stringify(root)},operationId:${JSON.stringify(operationId)},protectedRoot:${JSON.stringify(data)},targetRoot:null,purpose:'source-data'},lease)`:'null'};console.log(JSON.stringify({lease:lease.lease,leaseHash:lease.leaseHash,fence:fence?.descriptor??null}));${hold?"process.stdin.resume();process.stdin.once('end',()=>process.exit(0));":''}`;
  const child=spawn(process.execPath,['--input-type=module','-e',script],{cwd:tmpdir(),stdio:['pipe','pipe','pipe'],env:{PATH:dirname(process.execPath),NODE_NO_WARNINGS:'1'}});children.push(child);
  let output='',errors='';child.stderr!.on('data',b=>errors+=b.toString());
  const line=new Promise<any>((accept,reject)=>{child.stdout!.on('data',b=>{output+=b.toString();if(output.includes('\n'))try{accept(JSON.parse(output.trim()));}catch{reject(Error('synthetic child output invalid'));}});child.once('error',reject);child.once('close',code=>{if(!output)reject(Error(`synthetic owner exited ${code}: ${errors}`));});});
  const closed=new Promise<number|null>(r=>child.once('close',r));const result=await line;if(!hold)expect(await closed).toBe(0);return result;
}
async function fixture({fenced=true,hold=false}={}){
  const root=await mkdtemp(join(await realpath(tmpdir()),'同舟 恢复 case '));roots.push(root);
  const old=await source(root,'old'),candidate=await source(root,'new');const initial=new Store(join(root,'.local/data'));initial.close();await createStableService(root,old,'1'.repeat(40));
  const oldData=join(root,'.local/daily-data/original/data'),store=new Store(join(oldData,'data'));store.put('user',{id:'synthetic-user',username:'合成用户'});store.close();
  const db=new DatabaseSync(join(oldData,'data/workbench.sqlite'));db.exec('PRAGMA user_version=21');db.close();await chmod(oldData,0o700);await chmod(join(oldData,'data'),0o700);await chmod(join(oldData,'data/workbench.sqlite'),0o600);
  const selector=join(root,'.local/stable-service.json'),selection=JSON.parse((await readFile(selector)).toString());await writeFile(selector,JSON.stringify({...selection,schemaVersion:2,dataDirectory:'.local/daily-data/original/data'}));
  const predecessor=await inspectStableServicePredecessor(root),next=await inspectStableServiceSource(root,candidate),operationId=randomUUID(),started=await owner(root,operationId,oldData,fenced,hold);
  const job=join(root,'.local/classic-upgrades',operationId),stamp=new Date().toISOString();await mkdir(job,{recursive:true,mode:0o700});
  const record={format:'tongzhou-classic-upgrade',schemaVersion:1,operationId,projectRoot:root,ownerUid:process.getuid!(),machineBindingHash:'a'.repeat(64),phase:fenced?'fenced':'prepared',failedStage:null,
    source:{sourceDirectory:predecessor.sourceDirectory,dataDirectory:oldData,sourceRef:predecessor.sourceRef,sourceHash:predecessor.sourceHash,dependencyHash:predecessor.dependencyHash,selectorHash:predecessor.selectorHash},
    candidate:{sourceDirectory:candidate,sourceRef:'2'.repeat(40),sourceHash:next.sourceHash,dependencyHash:sha(Buffer.from(JSON.stringify(next.dependencies)))},
    archive:join(job,'archive'),rescue:join(root,`.local/daily-data/classic-rescue-${operationId}/data`),candidateData:join(root,`.local/daily-data/classic-candidate-${operationId}/data`),manifestHash:null,rescueProofHash:null,candidateProofHash:null,publishedSelectorHash:null,
    initialLease:{leaseId:started.lease.leaseId,leaseHash:started.leaseHash,ownerPid:started.lease.ownerPid},createdAt:stamp,updatedAt:stamp};
  const journal=join(job,'intent.json');await writeFile(journal,JSON.stringify(record)+'\n',{mode:0o600});if(started.fence)await writeFile(join(job,'fence.json'),JSON.stringify(started.fence)+'\n',{mode:0o600});
  const data=await readFile(join(oldData,'data/workbench.sqlite')),original=await readFile(selector);
  return {root,job,journal,oldData,old,candidate,operationId,record,data,selector,original,request:{projectRoot:root,operationId,expectedJournalHash:sha(await readFile(journal)),expectedLeaseHash:started.leaseHash,expectedSelectorHash:sha(original)}};
}
function schema(root:string){const db=new DatabaseSync(join(root,'data/workbench.sqlite'),{readOnly:true});try{return (db.prepare('PRAGMA user_version').get() as any).user_version;}finally{db.close();}}

mac('rescues an early fenced crash using a fresh copy, never running candidate migration',async()=>{
  const f=await fixture();await mkdir(f.record.archive,{mode:0o700});await file(join(f.record.archive,'partial.txt'),'old incomplete backup');
  const result=await recoverClassicUpgrade(f.request);expect(result.state).toBe('recovered');const status=await inspectClassicUpgrade(f.root,f.operationId);
  expect(status.state).toBe('recovered');expect(schema(status.record.recovery!.rescue)).toBe(21);expect(await readFile(join(f.oldData,'data/workbench.sqlite'))).toEqual(f.data);
  expect(await readFile(join(f.record.archive,'partial.txt'),'utf8')).toBe('old incomplete backup');expect(status.record.recovery!.archive).not.toBe(f.record.archive);
  expect(JSON.parse((await readFile(f.selector)).toString())).toMatchObject({schemaVersion:3,sourceDirectory:f.old});expect(publishStableServiceUnderLease).toHaveBeenCalledTimes(1);
  await expect(readFile(join(f.root,f.candidate,'scripts/distribution/preflight.ts'))).rejects.toMatchObject({code:'ENOENT'});expect(await inspectStableServiceLease(f.root)).toEqual({state:'none'});
  expect(preserveSameMachineConnections).toHaveBeenCalledExactlyOnceWith(f.oldData,status.record.recovery!.rescue,
    {sourceRoot:join(f.root,f.old),targetRoot:join(f.root,f.old),mode:'source-only'});
});
mac('an unfenced prepared crash cancels without copying or changing original selection',async()=>{
  const f=await fixture({fenced:false}),result=await recoverClassicUpgrade(f.request);expect(result.state).toBe('cancelled');expect(await readFile(f.selector)).toEqual(f.original);
  expect(backupFencedSource).not.toHaveBeenCalled();expect(restore).not.toHaveBeenCalled();expect(await inspectStableServiceLease(f.root)).toEqual({state:'none'});
});
mac('a live original maintenance owner cannot be taken over',async()=>{
  const f=await fixture({hold:true});await expect(recoverClassicUpgrade(f.request)).rejects.toThrow();expect(await readFile(f.selector)).toEqual(f.original);
  await expect(readdir(join(f.job,'recoveries'))).rejects.toMatchObject({code:'ENOENT'});expect(backupFencedSource).not.toHaveBeenCalled();
});
mac('stale journal or lease confirmation is rejected before any rescue work',async()=>{
  const f=await fixture();for(const key of ['expectedJournalHash','expectedLeaseHash','expectedSelectorHash'] as const)await expect(recoverClassicUpgrade({...f.request,[key]:'f'.repeat(64)})).rejects.toThrow();
  expect(await readFile(f.selector)).toEqual(f.original);expect(backupFencedSource).not.toHaveBeenCalled();expect(recoverMacSourceQuiescencePermit).not.toHaveBeenCalled();
});
mac('unknown fresh process observation preserves the fence and new lease, without backup replay',async()=>{
  const f=await fixture();vi.mocked(recoverMacSourceQuiescencePermit).mockRejectedValueOnce(Error('synthetic unknown'));
  await expect(recoverClassicUpgrade(f.request)).rejects.toBeInstanceOf(ClassicUpgradeError);const state=await inspectClassicUpgrade(f.root,f.operationId);
  expect(state.state).toBe('blocked');expect(state.leaseState).toBe('held');expect(state.currentLeaseHash).not.toBe(f.request.expectedLeaseHash);expect(backupFencedSource).not.toHaveBeenCalled();expect(await readFile(f.selector)).toEqual(f.original);
  await expect(recoverClassicUpgrade({...f.request,expectedJournalHash:state.journalHash,expectedLeaseHash:state.currentLeaseHash!})).rejects.toThrow();expect(recoverMacSourceQuiescencePermit).toHaveBeenCalledTimes(1);
});
mac('a confirmed backup altered after a crash is rejected, not replaced by a new backup',async()=>{
  const f=await fixture();await backupFencedSource(f.oldData,f.record.archive,{projectRoot:f.root,operationId:f.operationId,lease:{} as any,permit:{} as any});
  const manifestHash=sha(await readFile(join(f.record.archive,'manifest.json')));await writeFile(f.journal,JSON.stringify({...f.record,phase:'backup-complete',manifestHash})+'\n');
  await writeFile(join(f.record.archive,'data/workbench.sqlite'),'TAMPERED');vi.mocked(backupFencedSource).mockClear();
  await expect(recoverClassicUpgrade({...f.request,expectedJournalHash:sha(await readFile(f.journal))})).rejects.toBeInstanceOf(ClassicUpgradeError);
  expect(backupFencedSource).not.toHaveBeenCalled();expect(restore).not.toHaveBeenCalled();expect(publishStableServiceUnderLease).not.toHaveBeenCalled();expect(await readFile(f.selector)).toEqual(f.original);
});
mac('an acknowledged recovery result is only confirmed, never copied or published again',async()=>{
  const f=await fixture();await recoverClassicUpgrade(f.request);const prior=await inspectClassicUpgrade(f.root,f.operationId);const next=await owner(f.root,f.operationId,f.oldData,false);
  vi.mocked(backupFencedSource).mockClear();vi.mocked(restore).mockClear();vi.mocked(publishStableServiceUnderLease).mockClear();
  const result=await recoverClassicUpgrade({projectRoot:f.root,operationId:f.operationId,expectedJournalHash:prior.journalHash,expectedSelectorHash:prior.currentSelectorHash,expectedLeaseHash:next.leaseHash});
  expect(result.state).toBe('recovered');expect(backupFencedSource).not.toHaveBeenCalled();expect(restore).not.toHaveBeenCalled();expect(publishStableServiceUnderLease).not.toHaveBeenCalled();expect(await inspectStableServiceLease(f.root)).toEqual({state:'none'});
});
mac('a durable cancellation with a lost final acknowledgement can be confirmed again',async()=>{
  const f=await fixture({fenced:false});await recoverClassicUpgrade(f.request);const status=await inspectClassicUpgrade(f.root,f.operationId),next=await owner(f.root,f.operationId,f.oldData,false);
  vi.mocked(backupFencedSource).mockClear();vi.mocked(restore).mockClear();vi.mocked(publishStableServiceUnderLease).mockClear();
  const result=await recoverClassicUpgrade({...f.request,expectedJournalHash:status.journalHash,expectedSelectorHash:status.currentSelectorHash,expectedLeaseHash:next.leaseHash});
  expect(result.state).toBe('cancelled');expect(await readFile(f.selector)).toEqual(f.original);expect(backupFencedSource).not.toHaveBeenCalled();expect(restore).not.toHaveBeenCalled();expect(publishStableServiceUnderLease).not.toHaveBeenCalled();expect(await inspectStableServiceLease(f.root)).toEqual({state:'none'});
});
mac('a recovered publication reusing the original sealed rescue handles a null rescueId',async()=>{
  const f=await fixture();await recoverClassicUpgrade(f.request);const status=await inspectClassicUpgrade(f.root,f.operationId),record=status.record,recovery=record.recovery!;
  // Reconstruct the precise completed reuse state in this disposable fixture.
  // The same relative tree proof is valid at a new root; no product data moves.
  await cp(recovery.archive,f.record.archive,{recursive:true});await mkdir(dirname(f.record.rescue),{recursive:true,mode:0o700});await cp(recovery.rescue,f.record.rescue,{recursive:true});
  const proof=await readFile(join(f.job,'recoveries',recovery.rescueId!,'rescue-proof.json'));await writeFile(join(f.job,'rescue-proof.json'),proof,{mode:0o600});
  const nextRecord={...record,phase:'publication-uncertain',manifestHash:recovery.manifestHash,rescueProofHash:sha(proof),recovery:{...recovery,archiveId:null,archive:f.record.archive,rescueId:null,rescue:f.record.rescue}};
  await writeFile(f.journal,JSON.stringify(nextRecord)+'\n');const selected=JSON.parse((await readFile(f.selector)).toString());await writeFile(f.selector,JSON.stringify({...selected,dataDirectory:f.record.rescue.slice(f.root.length+1)})+'\n');
  const next=await owner(f.root,f.operationId,f.oldData,false);vi.mocked(backupFencedSource).mockClear();vi.mocked(restore).mockClear();vi.mocked(publishStableServiceUnderLease).mockClear();
  const result=await recoverClassicUpgrade({...f.request,expectedJournalHash:sha(await readFile(f.journal)),expectedSelectorHash:sha(await readFile(f.selector)),expectedLeaseHash:next.leaseHash});
  expect(result.state).toBe('rescued');expect(backupFencedSource).not.toHaveBeenCalled();expect(restore).not.toHaveBeenCalled();expect(publishStableServiceUnderLease).not.toHaveBeenCalled();expect(await inspectStableServiceLease(f.root)).toEqual({state:'none'});
});
