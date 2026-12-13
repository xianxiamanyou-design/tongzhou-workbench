/** Local classic-install transaction. It never imports into a managed install,
 * starts a server/Agent, or retries an interrupted stage. */
import {constants} from 'node:fs';
import {lstat,mkdir,open,readFile,readdir,realpath,rename,statfs} from 'node:fs/promises';
import {dirname,isAbsolute,join,relative,resolve} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {z} from 'zod';
import {backupFencedSource,inspectBackupIntegrity,restore} from '../backup.js';
import {acquireStableServiceLease,assertStableServiceMaintenanceLease,inspectStableServiceLease,recoverStableServiceMaintenanceLease,type StableServiceLease} from '../stable-service-lease.mjs';
import {inspectStableServicePredecessor,inspectStableServiceSource,publishStableServiceUnderLease,StableServicePublicationUncertainError} from '../resolve-stable-service.mjs';
import {createStableServiceFence,inspectStableServiceFence,recoverStableServiceFence,type StableServiceFenceDescriptor} from './stable-service-fence.mjs';
import {prepareMacSourceQuiescence,issueMacSourceQuiescencePermit,assertMacSourceQuiescencePermit,recoverMacSourceQuiescencePermit,captureMacProcessQuiescenceBoundary,observeMacProcessQuiescence,type MacSourceQuiescencePermit} from './mac-process-quiescence.mjs';
import {installationMachineBinding,preserveSameMachineConnections,inspectSameSourceZCodeRescueInput,ephemeralOAuthKinds} from './upgrade-continuity.js';
import {createClassicZCodeRescueRegistration,type ZCodeRescueRegistrationSummary} from './zcode-rescue-registration.js';
import {inspectZCodeRescueFileHelper} from './zcode-rescue-file.js';
import {inspectDistributionData,type DataReport} from './preflight.js';
import {verifyPinnedRuntime} from './manifest.mjs';

const sha=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex');
const digest=z.string().regex(/^[a-f0-9]{64}$/),uuid=z.guid();
const candidatePath=z.string().regex(/^\.local\/stable-services\/[A-Za-z0-9][A-Za-z0-9._-]{0,100}\/source$/);
const reportSchema=z.object({schemaVersion:z.number().int().nonnegative(),users:z.number().int().nonnegative(),projects:z.number().int().nonnegative(),tasks:z.number().int().nonnegative(),versions:z.number().int().nonnegative(),runs:z.number().int().nonnegative()}).strict();
const rescueRegistrationSchema=z.object({sourceRegistrationHash:digest,sourceDeploymentFingerprint:digest,installedRegistrationHash:digest,
  programInputOnly:z.literal(true),executionAuthorized:z.literal(false)}).strict();
const phases=['prepared','fenced','backup-complete','rescue-ready','candidate-ready','published','rescued','publication-uncertain','blocked','recovery-prepared','recovery-fenced','recovery-archive-ready','recovery-rescue-ready','recovered','cancelled'] as const;
const journalSchema=z.object({format:z.literal('tongzhou-classic-upgrade'),schemaVersion:z.literal(1),operationId:uuid,projectRoot:z.string(),ownerUid:z.number().int(),machineBindingHash:digest,
  phase:z.enum(phases),failedStage:z.string().nullable(),source:z.object({sourceDirectory:z.string(),dataDirectory:z.string(),sourceRef:z.string(),sourceHash:digest,dependencyHash:digest,selectorHash:digest}).strict(),
  candidate:z.object({sourceDirectory:candidatePath,sourceRef:z.string().regex(/^[a-f0-9]{40}$/),sourceHash:digest,dependencyHash:digest}).strict(),
  archive:z.string(),rescue:z.string(),candidateData:z.string(),manifestHash:digest.nullable(),rescueProofHash:digest.nullable(),candidateProofHash:digest.nullable(),publishedSelectorHash:digest.nullable(),initialLease:z.object({leaseId:uuid,leaseHash:digest,ownerPid:z.number().int().positive()}).strict().optional(),
  zcodeRescueRegistration:rescueRegistrationSchema.optional(),
  recovery:z.object({id:uuid,archiveId:uuid.nullable(),rescueId:uuid.nullable(),archive:z.string(),rescue:z.string(),manifestHash:digest.nullable(),proofHash:digest.nullable(),fenceDescriptorHash:digest.nullable(),leaseId:uuid,leaseHash:digest,ownerPid:z.number().int().positive(),zcodeRescueRegistration:rescueRegistrationSchema.optional()}).strict().optional(),createdAt:z.string().datetime(),updatedAt:z.string().datetime()}).strict();
type Journal=z.infer<typeof journalSchema>;
export class ClassicUpgradeError extends Error {
  readonly code='ERR_CLASSIC_UPGRADE_INCOMPLETE';
  constructor(readonly stage:string,readonly operationId:string|undefined,readonly journalPath:string|undefined,cause?:unknown){
    const legacyHost=cause&&typeof cause==='object'&&'code'in cause&&cause.code==='ERR_ZCODE_DATA_ONLY_RESCUE_UNSUPPORTED';
    super(`经典工作台操作未完成（${stage}）；原件、备份与作业均已保留，不自动重试${legacyHost?'；旧 ZCode 程序登记只在数据目录，需先完成维护迁移，未切换日常版':''}`,{cause});this.name='ClassicUpgradeError';
  }
}
function fail():never{throw Error('经典工作台更新状态无法准确核对；已保留原资料与作业，请只读查看，勿重复执行');}
function runtimeTarget(){if(process.platform!=='darwin'||!['arm64','x64'].includes(process.arch))fail();return process.arch==='arm64'?'darwin-arm64' as const:'darwin-x64' as const;}
async function regular(path:string){const s=await lstat(path);if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1||s.uid!==process.getuid?.()||s.mode&0o022)fail();return s;}
async function directory(path:string){const s=await lstat(path);if(!s.isDirectory()||s.isSymbolicLink()||s.uid!==process.getuid?.()||s.mode&0o022||await realpath(path)!==path)fail();return s;}
async function syncDirectory(path:string){const file=await open(path,constants.O_RDONLY);try{await file.sync();}finally{await file.close();}}
async function readPrivate(path:string){const s=await regular(path);if(s.mode&0o077||s.size>2*1024*1024)fail();return readFile(path);}
async function writeNew(path:string,value:unknown){const bytes=JSON.stringify(value,null,2)+'\n';if(Buffer.byteLength(bytes)>2*1024*1024)fail();const file=await open(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
  try{await file.writeFile(bytes);await file.sync();}finally{await file.close();}await syncDirectory(dirname(path));return sha(bytes);}
const filtered=(keys:string[])=>keys.filter(key=>!ephemeralOAuthKinds.includes(JSON.parse(key)[0]));
function sameRecords(before:string[],after:string[]){const keys=new Set(after);if(before.some(key=>!keys.has(key)))throw Error('升级副本未保留准确账号及历史 ID');}
async function capacityForCopies(projectRoot:string,dataRoot:string){
  const local=join(projectRoot,'.local'),volume=await directory(local);
  for(const target of [dataRoot,join(local,'classic-upgrades'),join(local,'daily-data')]){
    let existing=target;for(;;){try{if((await directory(existing)).dev!==volume.dev)fail();break;}catch(error:any){if(error.code!=='ENOENT')throw error;existing=dirname(existing);}}
  }
  let sourceBytes=0n,count=0;
  // Metadata only, for the exact archive plus bounded same-machine additions.
  // Host SDK/runtime trees are not migrated by this transaction.
  async function walk(path:string){const info=await lstat(path);if(info.isSymbolicLink())fail();
    if(info.isDirectory()){for(const name of await readdir(path))await walk(join(path,name));}
    else{if(!info.isFile()||info.nlink!==1||++count>100000)fail();sourceBytes+=BigInt(info.size);}}
  for(const relative of ['data','artifacts','exports','imports','handoffs','browser-evidence','social-attachments','api-secrets','tools','agent-profiles/qoder-cn/.auth','proofs'])
    try{await walk(join(dataRoot,relative));}catch(error:any){if(error.code!=='ENOENT')throw error;}
  const info=await statfs(local,{bigint:true}),available=info.bavail*info.bsize,required=sourceBytes*3n+2n*1024n*1024n*1024n;
  if(available<required)throw Error('磁盘空间不足以保留备份、救援及新版副本；未删除原件');
  return {sourceBytes:sourceBytes.toString(),availableBytes:available.toString(),requiredBytes:required.toString()};
}

/** Seal all files after migration/continuity writes, not just the old archive.
 * The proof stays private and contains hashes/paths, never file contents. */
async function sealCopy(root:string){
  await directory(root);try{await lstat(join(root,'server.lock'));fail();}catch(e:any){if(e.code!=='ENOENT')throw e;}
  try{const wal=await regular(join(root,'data/workbench.sqlite-wal'));if(wal.size)fail();}catch(e:any){if(e.code!=='ENOENT')throw e;}
  let fileCount=0,directoryCount=0,totalBytes=0;const tree=createHash('sha256');
  async function walk(at:string){const info=await directory(at);if(++directoryCount>100000)fail();
    tree.update(JSON.stringify({directory:relative(root,at),mode:info.mode&0o777})+'\n');
    for(const name of (await readdir(at)).sort()){
      if(/[\x00-\x1f\x7f\\]/.test(name))fail();const path=join(at,name),before=await lstat(path);
      if(before.isDirectory()){await walk(path);continue;}await regular(path);
      if(++fileCount>100000||before.size>512*1024*1024)fail();
      const fd=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW),hash=createHash('sha256');let size=0;
      try{const buffer=Buffer.alloc(1024*1024);for(;;){const read=await fd.read(buffer,0,buffer.length,null);if(!read.bytesRead)break;size+=read.bytesRead;hash.update(buffer.subarray(0,read.bytesRead));}await fd.sync();
        const after=await fd.stat();if(['dev','ino','size','mtimeMs','ctimeMs'].some(key=>(before as any)[key]!== (after as any)[key]))fail();}
      finally{await fd.close();}const after=await lstat(path);if(after.ino!==before.ino||after.dev!==before.dev||size!==before.size)fail();
      totalBytes+=size;tree.update(JSON.stringify({path:relative(root,path),size,sha256:hash.digest('hex'),mode:before.mode&0o777})+'\n');
    }
    await syncDirectory(at);
  }
  await walk(root);await syncDirectory(dirname(root));
  // The bounded proof hashes the complete deterministic tree. Its size does not
  // grow with file/path count, so a valid large copy remains readable on rescue.
  return {format:'tongzhou-classic-copy-proof',schemaVersion:1,fileCount,directoryCount,totalBytes,treeSha256:tree.digest('hex')};
}
async function candidatePreflight(source:string,data:string):Promise<DataReport>{
  await verifyPinnedRuntime(process.execPath,runtimeTarget());
  const loader=join(source,'node_modules/tsx/dist/loader.mjs'),script=join(source,'scripts/distribution/preflight.ts');await regular(loader);await regular(script);
  const temporary=join(data,'tmp');await mkdir(temporary,{mode:0o700});
  return new Promise((accept,reject)=>{let output='',bytes=0,expired=false;
    const child=spawn(process.execPath,['--import',pathToFileURL(loader).href,script,'--data',data],{cwd:source,shell:false,stdio:['ignore','pipe','pipe'],
      env:{PATH:dirname(process.execPath),TMPDIR:temporary,TEMP:temporary,TMP:temporary,TSX_TSCONFIG_PATH:join(source,'tsconfig.json'),NODE_NO_WARNINGS:'1'}});
    // This exact owned child only migrates an unpublished copy; no Engine,
    // server or model is created. Its partial copy is never accepted on timeout.
    const timeout=setTimeout(()=>{expired=true;child.kill('SIGKILL');},30000);
    child.stdout.on('data',b=>{bytes+=b.length;if(bytes<=32768)output+=b.toString();else if(!expired){expired=true;child.kill('SIGTERM');}});child.stderr.on('data',()=>{});
    child.once('error',()=>{clearTimeout(timeout);reject(Error('候选数据预检启动未完成；未重试'));});
    child.once('close',(code,signal)=>{clearTimeout(timeout);if(expired||code!==0||signal)return reject(Error('候选数据预检未完成；保留副本且未重试'));
      try{accept(reportSchema.parse(JSON.parse(output.trim())));}catch{reject(Error('候选数据预检回执不符合要求'));}});
  });
}
export interface ClassicUpgradeRequest{projectRoot:string;sourceDirectory:string;sourceRef:string;expectedSelectorHash:string;expectedSourceHash:string;}
export async function upgradeClassicService(request:ClassicUpgradeRequest){
  if(process.platform!=='darwin'||process.getuid?.()!==process.geteuid?.()||!isAbsolute(request.projectRoot))fail();
  const root=await realpath(request.projectRoot);if(root!==resolve(request.projectRoot))fail();await directory(root);
  candidatePath.parse(request.sourceDirectory);digest.parse(request.expectedSourceHash);digest.parse(request.expectedSelectorHash);
  z.string().regex(/^[a-f0-9]{40}$/).parse(request.sourceRef);
  const original=await inspectStableServicePredecessor(root,request.expectedSelectorHash),candidateRoot=join(root,request.sourceDirectory);
  if(candidateRoot===original.sourceDirectory)fail();
  const candidate=await inspectStableServiceSource(root,request.sourceDirectory);if(candidate.sourceHash!==request.expectedSourceHash)fail();
  const machine=await installationMachineBinding(root);if(!machine)fail();
  await verifyPinnedRuntime(process.execPath,runtimeTarget());
  const operationId=randomUUID(),lease=await acquireStableServiceLease(root,{purpose:'adopt',operationId});
  let fenced=false,committed=false,completed=false,permit:MacSourceQuiescencePermit|undefined,journal:Journal|undefined,journalHash='',stage='prepare';
  const job=join(root,'.local/classic-upgrades',operationId),journalPath=join(job,'intent.json');
  const checkpoint=async(phase:Journal['phase'],patch:Partial<Journal>={})=>{
    if(!journal)fail();await assertStableServiceMaintenanceLease(root,lease,operationId);
    if(sha(await readPrivate(journalPath))!==journalHash)fail();
    journal=journalSchema.parse({...journal,...patch,phase,updatedAt:new Date().toISOString()});const temporary=join(job,'intent-'+randomUUID()+'.tmp');
    const nextHash=await writeNew(temporary,journal);if(sha(await readPrivate(journalPath))!==journalHash)fail();await rename(temporary,journalPath);await syncDirectory(job);journalHash=nextHash;
  };
  try{
    await inspectStableServicePredecessor(root,original.selectorHash);
    const boundary=await prepareMacSourceQuiescence({projectRoot:root,sourceDataRoot:original.dataDirectory,operationId,lease,
      protectedRoots:[root,original.sourceDirectory,original.dataDirectory],runtimes:[process.execPath]});
    // Classify before fencing. A data-only program input is allowed only when
    // the fixed fd-relative maintenance writer is present and verified.
    stage='rescue-preflight';
    const rescueInput=await inspectSameSourceZCodeRescueInput(original.dataDirectory,original.sourceDirectory);
    if(rescueInput.status==='data-primary')await inspectZCodeRescueFileHelper();
    await capacityForCopies(root,original.dataDirectory);
    const parent=dirname(job);await mkdir(parent,{recursive:true,mode:0o700});await directory(parent);await mkdir(job,{mode:0o700});await syncDirectory(parent);await syncDirectory(dirname(parent));
    const stamp=new Date().toISOString();journal=journalSchema.parse({format:'tongzhou-classic-upgrade',schemaVersion:1,operationId,projectRoot:root,ownerUid:process.getuid!(),machineBindingHash:machine,
      phase:'prepared',failedStage:null,initialLease:{leaseId:lease.lease.leaseId,leaseHash:lease.leaseHash,ownerPid:process.pid},source:{sourceDirectory:original.sourceDirectory,dataDirectory:original.dataDirectory,sourceRef:original.sourceRef,sourceHash:original.sourceHash,dependencyHash:original.dependencyHash,selectorHash:original.selectorHash},
      candidate:{sourceDirectory:request.sourceDirectory,sourceRef:request.sourceRef,sourceHash:candidate.sourceHash,dependencyHash:sha(JSON.stringify(candidate.dependencies))},
      archive:join(job,'archive'),rescue:join(root,`.local/daily-data/classic-rescue-${operationId}/data`),candidateData:join(root,`.local/daily-data/classic-candidate-${operationId}/data`),
      manifestHash:null,rescueProofHash:null,candidateProofHash:null,publishedSelectorHash:null,createdAt:stamp,updatedAt:stamp});
    journalHash=await writeNew(journalPath,journal);
    stage='fence';const fenceSpec={operationId,projectRoot:root,targetRoot:null,purpose:'source-data' as const,protectedRoot:original.dataDirectory};
    // Set before mkdir: a partial fence must keep this operation unknown too.
    fenced=true;const fence=await createStableServiceFence(fenceSpec,lease);await writeNew(join(job,'fence.json'),fence.descriptor);await checkpoint('fenced');
    permit=await issueMacSourceQuiescencePermit({boundary,fenceCapability:fence.capability,fenceSpec,lease});
    const authority={projectRoot:root,sourceDataRoot:original.dataDirectory,operationId,lease};
    await writeNew(join(job,'capacity.json'),await capacityForCopies(root,original.dataDirectory));
    stage='backup';await backupFencedSource(original.dataDirectory,journal.archive,{...authority,permit});
    const manifestHash=sha(await readFile(join(journal.archive,'manifest.json')));await inspectBackupIntegrity(journal.archive,manifestHash);await checkpoint('backup-complete',{manifestHash});
    const baseline=await inspectDistributionData(journal.archive),records=filtered(baseline.records);
    stage='rescue';await restore(journal.archive,journal.rescue);await assertMacSourceQuiescencePermit(permit,authority);
    let rescueRegistration:Awaited<ReturnType<typeof createClassicZCodeRescueRegistration>>|undefined;
    if(rescueInput.status==='data-primary'){
      stage='rescue-program-registration';
      rescueRegistration=await createClassicZCodeRescueRegistration({projectRoot:root,operationId,expectedJournalHash:journalHash,
        expectedRegistrationHash:rescueInput.registrationHash,expectedSourceDeploymentFingerprint:rescueInput.sourceDeploymentFingerprint,lease,permit});
    }
    await preserveSameMachineConnections(original.dataDirectory,journal.rescue,
      {sourceRoot:original.sourceDirectory,targetRoot:original.sourceDirectory,mode:'source-only',
        ...(rescueRegistration?{rescueRegistrationProof:rescueRegistration.proof}:{})});
    const rescue=await inspectDistributionData(journal.rescue);
    if(rescue.report.schemaVersion!==baseline.report.schemaVersion)fail();sameRecords(records,rescue.records);
    const rescueProofHash=await writeNew(join(job,'rescue-proof.json'),await sealCopy(journal.rescue));
    await checkpoint('rescue-ready',{rescueProofHash,...(rescueRegistration?{zcodeRescueRegistration:rescueRegistration.summary}:{})});
    stage='candidate';await restore(journal.archive,journal.candidateData);
    const reported=await candidatePreflight(candidateRoot,journal.candidateData);await assertMacSourceQuiescencePermit(permit,authority);
    await preserveSameMachineConnections(original.dataDirectory,journal.candidateData,
      {sourceRoot:original.sourceDirectory,targetRoot:candidateRoot,mode:'sealed-candidate'});
    const checked=await inspectDistributionData(journal.candidateData);
    sameRecords(records,checked.records);if(JSON.stringify(reported)!==JSON.stringify(checked.report))fail();
    if(await installationMachineBinding(root)!==machine)fail();
    const again=await inspectStableServiceSource(root,request.sourceDirectory);if(again.sourceHash!==candidate.sourceHash||sha(JSON.stringify(again.dependencies))!==journal.candidate.dependencyHash)fail();
    const candidateProofHash=await writeNew(join(job,'candidate-proof.json'),await sealCopy(journal.candidateData));await checkpoint('candidate-ready',{candidateProofHash});
    await inspectBackupIntegrity(journal.archive,manifestHash);await verifyCopy(journal.rescue,join(job,'rescue-proof.json'),rescueProofHash);await verifyCopy(journal.candidateData,join(job,'candidate-proof.json'),candidateProofHash);
    stage='publish';const selected=await publishStableServiceUnderLease(root,{operationId,sourceDirectory:request.sourceDirectory,sourceRef:request.sourceRef,
      dataDirectory:relative(root,journal.candidateData),expectedMetadataHash:original.selectorHash,expectedSourceHash:candidate.sourceHash,
      expectedDependencyHash:journal.candidate.dependencyHash,priorSourcePermit:permit},lease);
    committed=true;const hash=sha(await readPrivate(join(root,'.local/stable-service.json')));await checkpoint('published',{publishedSelectorHash:hash});completed=true;
    return {state:'published' as const,operationId,journalPath,selection:selected,report:checked.report};
  }catch(error){
    if(journal&&fenced){
      let current:string|undefined;try{current=sha(await readPrivate(join(root,'.local/stable-service.json')));}catch{/* Unknown is never retried. */}
      if(error instanceof StableServicePublicationUncertainError||current!==original.selectorHash){committed=true;await checkpoint('publication-uncertain',{failedStage:stage,publishedSelectorHash:current??null}).catch(()=>{});}
      else if(journal.rescueProofHash&&permit){
        try{
          await inspectBackupIntegrity(journal.archive,journal.manifestHash!);await verifyCopy(journal.rescue,join(job,'rescue-proof.json'),journal.rescueProofHash);
          const sourceRelative=relative(root,original.sourceDirectory);await publishStableServiceUnderLease(root,{operationId,sourceDirectory:sourceRelative,sourceRef:original.sourceRef,
            dataDirectory:relative(root,journal.rescue),expectedMetadataHash:original.selectorHash,expectedSourceHash:original.sourceHash,
            expectedDependencyHash:original.dependencyHash,priorSourcePermit:permit},lease);
          committed=true;await checkpoint('rescued',{failedStage:stage,publishedSelectorHash:sha(await readPrivate(join(root,'.local/stable-service.json')))});
          completed=true;
          return {state:'rescued' as const,operationId,journalPath};
        }catch(cause){
          // A fallback publication can itself have reached rename before an
          // acknowledgement failed. Do not call it blocked-at-old or republish.
          let after:string|undefined;try{after=sha(await readPrivate(join(root,'.local/stable-service.json')));}catch{}
          if(cause instanceof StableServicePublicationUncertainError||after!==original.selectorHash){committed=true;await checkpoint('publication-uncertain',{failedStage:stage,publishedSelectorHash:after??null}).catch(()=>{});}
        }
      }
      if(!committed)await checkpoint('blocked',{failedStage:stage}).catch(()=>{});
    }
    throw new ClassicUpgradeError(stage,journal?operationId:undefined,journal?journalPath:undefined,error);
  }finally{if(!fenced||completed)await lease.release();}
}
async function verifyCopy(root:string,path:string,expected:string){const bytes=await readPrivate(path);if(sha(bytes)!==expected)fail();const proof=JSON.parse(bytes.toString());if(JSON.stringify(await sealCopy(root))!==JSON.stringify(proof))fail();}
/** Read-only status. It does not recover a lease/fence or resume any stage. */
export async function inspectClassicUpgrade(projectRoot:string,operationId:string){
  uuid.parse(operationId);const root=await realpath(projectRoot),job=join(root,'.local/classic-upgrades',operationId);await directory(root);await directory(job);
  const bytes=await readPrivate(join(job,'intent.json')),record=journalSchema.parse(JSON.parse(bytes.toString()));
  if(record.projectRoot!==root||record.operationId!==operationId||record.ownerUid!==process.getuid?.()||await installationMachineBinding(root)!==record.machineBindingHash)fail();
  if(record.archive!==join(job,'archive')||record.rescue!==join(root,`.local/daily-data/classic-rescue-${operationId}/data`)||record.candidateData!==join(root,`.local/daily-data/classic-candidate-${operationId}/data`))fail();
  const current=sha(await readPrivate(join(root,'.local/stable-service.json')));
  if(record.recovery&&(record.recovery.archive!==(record.recovery.archiveId===null?record.archive:join(job,'recoveries',record.recovery.archiveId,'archive'))||record.recovery.rescue!==(record.recovery.rescueId===null?record.rescue:join(root,`.local/daily-data/classic-recovery-${record.recovery.rescueId}/data`))))fail();
  const lease=await inspectStableServiceLease(root);
  return {state:record.phase,operationId,journalHash:sha(bytes),currentSelectorHash:current,record,
    currentLeaseHash:'leaseHash'in lease?lease.leaseHash:null,leaseState:lease.state,
    leaseBelongsToOperation:'lease'in lease&&lease.lease.operationId===operationId&&lease.lease.purpose==='adopt'};
}

export interface ClassicUpgradeRecoveryRequest{projectRoot:string;operationId:string;expectedJournalHash:string;expectedLeaseHash:string;expectedSelectorHash:string;}
/** Explicit rescue, never a retry of the interrupted candidate migration. A
 * dead maintenance owner is replaced atomically, preserving the old fence.
 * Existing sealed outputs are reused; incomplete outputs stay untouched and a
 * new, uniquely named rescue attempt is made from the protected original. */
export async function recoverClassicUpgrade(request:ClassicUpgradeRecoveryRequest){
  runtimeTarget();if(process.getuid?.()!==process.geteuid?.()||!isAbsolute(request.projectRoot))fail();
  uuid.parse(request.operationId);digest.parse(request.expectedJournalHash);digest.parse(request.expectedLeaseHash);digest.parse(request.expectedSelectorHash);
  const root=await realpath(request.projectRoot);if(root!==resolve(request.projectRoot))fail();
  await verifyPinnedRuntime(process.execPath,runtimeTarget());
  const original=await inspectClassicUpgrade(root,request.operationId),job=join(root,'.local/classic-upgrades',request.operationId),journalPath=join(job,'intent.json');
  if(original.journalHash!==request.expectedJournalHash||original.currentSelectorHash!==request.expectedSelectorHash||!original.leaseBelongsToOperation||original.currentLeaseHash!==request.expectedLeaseHash)fail();
  const priorLease=await inspectStableServiceLease(root);
  if(!('lease'in priorLease)||priorLease.lease.purpose!=='adopt'||priorLease.lease.operationId!==request.operationId||priorLease.leaseHash!==request.expectedLeaseHash||priorLease.ownerState!=='exited'||priorLease.childState!=='absent')fail();
  const lease=await recoverStableServiceMaintenanceLease(root,{leaseId:priorLease.lease.leaseId,expectedLeaseHash:request.expectedLeaseHash,operationId:request.operationId});
  let record=original.record,journalHash=original.journalHash,stage='recovery-inspection',completed=false;
  const checkpoint=async(phase:Journal['phase'],patch:Partial<Journal>={})=>{
    await assertStableServiceMaintenanceLease(root,lease,request.operationId);
    if(sha(await readPrivate(journalPath))!==journalHash)fail();
    const next=journalSchema.parse({...record,...patch,phase,updatedAt:new Date().toISOString()}),temporary=join(job,'intent-'+randomUUID()+'.tmp');
    const nextHash=await writeNew(temporary,next);if(sha(await readPrivate(journalPath))!==journalHash)fail();
    await rename(temporary,journalPath);await syncDirectory(job);record=next;journalHash=nextHash;
  };
  const unchanged=async()=>{await assertStableServiceMaintenanceLease(root,lease,request.operationId);if(sha(await readPrivate(join(root,'.local/stable-service.json')))!==request.expectedSelectorHash)fail();};
  try{
    await unchanged();if(sha(await readPrivate(journalPath))!==journalHash)fail();
    // A previous rename may have succeeded while its acknowledgement was lost.
    // Match the exact sealed output and fixed source; never publish it again.
    if(request.expectedSelectorHash!==record.source.selectorHash){
      const selected=await inspectStableServicePredecessor(root,request.expectedSelectorHash,request.operationId),metadata=JSON.parse((await readPrivate(join(root,'.local/stable-service.json'))).toString());
      if(metadata.schemaVersion!==3||metadata.minLaunchProtocol!=='lease-v1')fail();
      const outputs=[
        record.candidateProofHash&&{root:record.candidateData,proof:join(job,'candidate-proof.json'),hash:record.candidateProofHash,source:join(root,record.candidate.sourceDirectory),ref:record.candidate.sourceRef,sourceHash:record.candidate.sourceHash,dependencies:record.candidate.dependencyHash,state:'published' as const},
        record.rescueProofHash&&{root:record.rescue,proof:join(job,'rescue-proof.json'),hash:record.rescueProofHash,source:record.source.sourceDirectory,ref:record.source.sourceRef,sourceHash:record.source.sourceHash,dependencies:record.source.dependencyHash,state:'rescued' as const},
        record.recovery?.proofHash&&{root:record.recovery.rescue,proof:record.recovery.rescueId===null?join(job,'rescue-proof.json'):join(job,'recoveries',record.recovery.rescueId,'rescue-proof.json'),hash:record.recovery.proofHash,source:record.source.sourceDirectory,ref:record.source.sourceRef,sourceHash:record.source.sourceHash,dependencies:record.source.dependencyHash,state:'recovered' as const},
      ].filter(Boolean) as {root:string;proof:string;hash:string;source:string;ref:string;sourceHash:string;dependencies:string;state:'published'|'rescued'|'recovered'}[];
      const output=outputs.find(value=>value.root===selected.dataDirectory&&value.source===selected.sourceDirectory&&value.ref===selected.sourceRef&&value.sourceHash===selected.sourceHash&&value.dependencies===selected.dependencyHash);if(!output)fail();
      const archive=output.state==='recovered'?record.recovery!.archive:record.archive,manifest=output.state==='recovered'?record.recovery!.manifestHash:record.manifestHash;if(!manifest)fail();
      await inspectBackupIntegrity(archive,manifest);await verifyCopy(output.root,output.proof,output.hash);
      const boundary=await captureMacProcessQuiescenceBoundary({protectedRoots:[...new Set([root,record.source.sourceDirectory,record.source.dataDirectory,selected.sourceDirectory,selected.dataDirectory])],runtimes:[process.execPath]});
      const observation=await observeMacProcessQuiescence(boundary,{helperPath:join(dirname(fileURLToPath(import.meta.url)),'mac/process-quiescence-helper.bin'),helperSha256:'0dad65a80c400875df08c14aa27b4fc4899521315d7b75b0bdf5d495a765efbe'});
      if(observation.state!=='permit')fail();await unchanged();await verifyCopy(output.root,output.proof,output.hash);
      await checkpoint(output.state,{failedStage:null,publishedSelectorHash:request.expectedSelectorHash});completed=true;
      return {state:output.state,operationId:request.operationId,journalPath};
    }
    const predecessor=await inspectStableServicePredecessor(root,request.expectedSelectorHash,request.operationId);
    if(predecessor.sourceDirectory!==record.source.sourceDirectory||predecessor.dataDirectory!==record.source.dataDirectory||predecessor.sourceHash!==record.source.sourceHash||predecessor.dependencyHash!==record.source.dependencyHash||predecessor.sourceRef!==record.source.sourceRef)fail();
    const fenceSpec={operationId:request.operationId,projectRoot:root,targetRoot:null,purpose:'source-data' as const,protectedRoot:record.source.dataDirectory},fence=await inspectStableServiceFence(fenceSpec);
    if(fence.state==='absent'&&['prepared','cancelled'].includes(record.phase)){
      await unchanged();await checkpoint('cancelled',{failedStage:null});completed=true;
      return {state:'cancelled' as const,operationId:request.operationId,journalPath};
    }
    if(fence.state!=='present'||fence.ownerState!=='exited'||fence.descriptor.receipt.selectorHash!==record.source.selectorHash)fail();
    // The initial private intent or its independently saved descriptor binds
    // the original fence. The actual holder is observed afresh for this CAS;
    // a crash between holder publication and checkpoint is not replayed.
    if(record.initialLease){if(fence.descriptor.receipt.sourceLeaseId!==record.initialLease.leaseId||fence.descriptor.receipt.sourceLeaseHash!==record.initialLease.leaseHash||fence.descriptor.receipt.ownerPid!==record.initialLease.ownerPid)fail();}
    else{const saved=JSON.parse((await readPrivate(join(job,'fence.json'))).toString()) as StableServiceFenceDescriptor;if(saved.receiptHash!==fence.descriptor.receiptHash||JSON.stringify(saved.receipt)!==JSON.stringify(fence.descriptor.receipt))fail();}
    const rescueInput=await inspectSameSourceZCodeRescueInput(record.source.dataDirectory,record.source.sourceDirectory);
    if(rescueInput.status==='data-primary')await inspectZCodeRescueFileHelper();
    await capacityForCopies(root,record.source.dataDirectory);await unchanged();
    const id=randomUUID(),attempt=join(job,'recoveries',id),parent=dirname(attempt);await mkdir(parent,{recursive:true,mode:0o700});await directory(parent);await mkdir(attempt,{mode:0o700});await syncDirectory(parent);await syncDirectory(job);
    await writeNew(join(attempt,'attempt.json'),{format:'tongzhou-classic-recovery-attempt',schemaVersion:1,operationId:request.operationId,id,previousJournalHash:journalHash,priorLeaseHash:request.expectedLeaseHash,previous:record});
    await writeNew(join(attempt,'fence-observed.json'),fence.descriptor);
    const archiveSource=record.recovery?.manifestHash?{path:record.recovery.archive,id:record.recovery.archiveId,hash:record.recovery.manifestHash}:record.manifestHash?{path:record.archive,id:null,hash:record.manifestHash}:null;
    let rescueSource=record.recovery?.proofHash?{path:record.recovery.rescue,id:record.recovery.rescueId,hash:record.recovery.proofHash}:record.rescueProofHash?{path:record.rescue,id:null,hash:record.rescueProofHash}:null;
    if(rescueInput.status==='data-primary'&&rescueSource){
      const oldProof=rescueSource.id===null?join(job,'rescue-proof.json'):join(job,'recoveries',rescueSource.id,'rescue-proof.json');
      await verifyCopy(rescueSource.path,oldProof,rescueSource.hash);
      try{if(sha(await readPrivate(join(rescueSource.path,'zcode-host-deployment.json')))!==rescueInput.registrationHash)fail();}
      catch(error:any){if(error.code!=='ENOENT')throw error;rescueSource=null;} // Preserve the old sealed copy; build a new rescue, never patch it.
    }
    const recovery={id,archiveId:archiveSource?.id??(archiveSource?null:id),rescueId:rescueSource?.id??(rescueSource?null:id),archive:archiveSource?.path??join(attempt,'archive'),rescue:rescueSource?.path??join(root,`.local/daily-data/classic-recovery-${id}/data`),manifestHash:archiveSource?.hash??null,proofHash:rescueSource?.hash??null,fenceDescriptorHash:null as string|null,leaseId:lease.lease.leaseId,leaseHash:lease.leaseHash,ownerPid:process.pid,zcodeRescueRegistration:undefined as ZCodeRescueRegistrationSummary|undefined};
    await checkpoint('recovery-prepared',{recovery});stage='recovery-fence';
    const held=await recoverStableServiceFence(fenceSpec,fence.descriptor,lease);if(held.state!=='held')fail();
    recovery.fenceDescriptorHash=await writeNew(join(attempt,'fence-held.json'),held.descriptor);await checkpoint('recovery-fenced',{recovery});
    const permit=await recoverMacSourceQuiescencePermit({projectRoot:root,sourceDataRoot:record.source.dataDirectory,operationId:request.operationId,lease,protectedRoots:[root,record.source.sourceDirectory,record.source.dataDirectory],runtimes:[process.execPath],fenceCapability:held.capability,fenceSpec});
    const authority={projectRoot:root,sourceDataRoot:record.source.dataDirectory,operationId:request.operationId,lease};
    stage='recovery-archive';
    if(!archiveSource){await backupFencedSource(record.source.dataDirectory,recovery.archive,{...authority,permit});recovery.manifestHash=sha(await readFile(join(recovery.archive,'manifest.json')));}
    await inspectBackupIntegrity(recovery.archive,recovery.manifestHash!);await checkpoint('recovery-archive-ready',{recovery});
    const baseline=await inspectDistributionData(recovery.archive);stage='recovery-rescue';
    if(!rescueSource){
      await restore(recovery.archive,recovery.rescue);await assertMacSourceQuiescencePermit(permit,authority);
      let registration:Awaited<ReturnType<typeof createClassicZCodeRescueRegistration>>|undefined;
      if(rescueInput.status==='data-primary'){
        registration=await createClassicZCodeRescueRegistration({projectRoot:root,operationId:request.operationId,recoveryId:id,expectedJournalHash:journalHash,
          expectedRegistrationHash:rescueInput.registrationHash,expectedSourceDeploymentFingerprint:rescueInput.sourceDeploymentFingerprint,lease,permit});
        recovery.zcodeRescueRegistration=registration.summary;
      }
      await preserveSameMachineConnections(record.source.dataDirectory,recovery.rescue,
        {sourceRoot:record.source.sourceDirectory,targetRoot:record.source.sourceDirectory,mode:'source-only',...(registration?{rescueRegistrationProof:registration.proof}:{})});
      const checked=await inspectDistributionData(recovery.rescue);if(checked.report.schemaVersion!==baseline.report.schemaVersion)fail();sameRecords(filtered(baseline.records),checked.records);
      recovery.proofHash=await writeNew(join(attempt,'rescue-proof.json'),await sealCopy(recovery.rescue));
    }
    const proof=recovery.rescueId===null?join(job,'rescue-proof.json'):join(job,'recoveries',recovery.rescueId,'rescue-proof.json');
    await verifyCopy(recovery.rescue,proof,recovery.proofHash!);
    // A sealed rescue was already compared before sealing. Opening a WAL-mode
    // database with SQLite readOnly can create/update WAL/SHM and invalidate the
    // very copy we are reusing. Verify its complete saved tree without opening it.
    await assertMacSourceQuiescencePermit(permit,authority);await checkpoint('recovery-rescue-ready',{recovery});
    await unchanged();await inspectBackupIntegrity(recovery.archive,recovery.manifestHash!);await verifyCopy(recovery.rescue,proof,recovery.proofHash!);
    stage='recovery-publish';await publishStableServiceUnderLease(root,{operationId:request.operationId,sourceDirectory:relative(root,record.source.sourceDirectory),sourceRef:record.source.sourceRef,dataDirectory:relative(root,recovery.rescue),expectedMetadataHash:request.expectedSelectorHash,expectedSourceHash:record.source.sourceHash,expectedDependencyHash:record.source.dependencyHash,priorSourcePermit:permit},lease);
    await checkpoint('recovered',{failedStage:null,publishedSelectorHash:sha(await readPrivate(join(root,'.local/stable-service.json')))});completed=true;
    return {state:'recovered' as const,operationId:request.operationId,journalPath};
  }catch(error){
    // A fresh explicit recovery must observe the actual selector and owner
    // again. This catch never cleans locks, repeats a migration or republishes.
    let current:string|undefined;try{current=sha(await readPrivate(join(root,'.local/stable-service.json')));}catch{}
    await checkpoint(error instanceof StableServicePublicationUncertainError||current!==request.expectedSelectorHash?'publication-uncertain':'blocked',{failedStage:stage,publishedSelectorHash:current??null}).catch(()=>{});
    throw new ClassicUpgradeError(stage,request.operationId,journalPath,error);
  }finally{if(completed)await lease.release();}
}
