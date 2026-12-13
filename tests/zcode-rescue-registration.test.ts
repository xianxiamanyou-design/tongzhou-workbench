/** Real lease/fence/archive/restore/native-file integration. Lower-level cases
 * mock kernel authority; the final separate Node case uses the real boundary.
 * Hash-only Host/server stubs are never launched; one synthetic candidate
 * checker deliberately exits 1 without starting a service, Agent or model. */
import {afterEach,expect,it,vi} from 'vitest';
import {chmod,lstat,mkdir,mkdtemp,readFile,readdir,realpath,rename,rm,symlink,writeFile} from 'node:fs/promises';
import {dirname,join,relative,resolve} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {Store} from '../apps/server/src/store.js';
import {deploymentSchema,fingerprintDeployment} from '../apps/worker/src/zcode-deployment.js';
import {fingerprintMaintenanceZCodeSource} from '../scripts/distribution/legacy-zcode-deployment.js';
import {backupFencedSource,restore} from '../scripts/backup.js';
import {createStableService,inspectStableServicePredecessor,inspectStableServiceSource,publishStableServiceUnderLease} from '../scripts/resolve-stable-service.mjs';
import {acquireStableServiceLease,type StableServiceLease} from '../scripts/stable-service-lease.mjs';
import {createStableServiceFence} from '../scripts/distribution/stable-service-fence.mjs';
import {assertMacSourceQuiescencePermit,type MacSourceQuiescencePermit} from '../scripts/distribution/mac-process-quiescence.mjs';
import {createClassicZCodeRescueRegistration,withZCodeRescueRegistrationProof,assertZCodeRescueRegistrationProof,type ZCodeRescueRegistrationProof} from '../scripts/distribution/zcode-rescue-registration.js';
import {preserveSameMachineConnections} from '../scripts/distribution/upgrade-continuity.js';
import * as nativeFile from '../scripts/distribution/zcode-rescue-file.js';

vi.mock('../scripts/distribution/mac-process-quiescence.mjs',async original=>({...await original<object>(),
 prepareMacSourceQuiescence:vi.fn(async()=>({kind:'synthetic-kernel-boundary'})),
 issueMacSourceQuiescencePermit:vi.fn(async()=>({synthetic:'not-real-kernel-authority'})),
 assertMacSourceQuiescencePermit:vi.fn(async()=>{})}));
vi.mock('../scripts/distribution/upgrade-continuity.js',async original=>({...await original<object>(),
 installationMachineBinding:vi.fn(async()=> 'a'.repeat(64))}));
const hash=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex');
const reportBase=resolve('.local/validation-c52-20261016/high-level');
const roots:string[]=[],leases:StableServiceLease[]=[],mac=it.skipIf(process.platform!=='darwin');
afterEach(async()=>{
 vi.restoreAllMocks();vi.mocked(assertMacSourceQuiescencePermit).mockClear();
 for(const lease of leases.splice(0))await lease.release().catch(()=>{});
 for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});
});
async function file(path:string,bytes:string|Buffer){await mkdir(dirname(path),{recursive:true,mode:0o700});await writeFile(path,bytes,{mode:0o600});await chmod(path,0o600);}
async function baseFixture(){
 await mkdir(reportBase,{recursive:true,mode:0o700});
 const root=await realpath(await mkdtemp(join(reportBase,'fixture-')));roots.push(root);
 const sourceRelative='.local/stable-services/hash-only-old/source',sourceRoot=join(root,sourceRelative),host='zcode-host-stable-abcd-recovery';
 const required=[`.local/${host}/start-host.mjs`,`.local/${host}/packages/server/dist/entry-http.js`,
  ...['zcode-managed-runtime','zcode-runtime','zcode-prepared-session','zcode-host-guard','zcode-policy','zcode-tool-session','zcode-runtime-home','zcode-startup-guard','tool-bridge','mcp-stdio','connectors','native-file-guard','windows-tool-pipe','windows-powershell'].map(name=>`apps/worker/src/${name}.ts`),
  'packages/contracts/src/index.ts'];
 for(const path of required)await file(join(sourceRoot,path),'export {}; // SYNTHETIC HASH ONLY, NEVER EXECUTE\n');
 for(const [path,bytes]of Object.entries({'package.json':'{"type":"module"}','package-lock.json':'{"lockfileVersion":3}',
  'tsconfig.json':'{}','apps/server/src/main.ts':'export {};','apps/web/dist/index.html':'<main>synthetic</main>',
  'node_modules/tsx/package.json':'{"type":"module"}','node_modules/tsx/dist/loader.mjs':'export {};'}))await file(join(sourceRoot,path),bytes);
 const manifest=deploymentSchema.parse({version:1,hostDirectory:host,files:required.map(path=>({path,hash:'0'.repeat(64)}))});
 manifest.files=(await fingerprintDeployment(sourceRoot,manifest)).entries;
 const fingerprint=await fingerprintMaintenanceZCodeSource(sourceRoot,manifest);expect(fingerprint.matches).toBe(true);
 const initial=new Store(join(root,'.local/data'));initial.close();await createStableService(root,sourceRelative,'1'.repeat(40));
 const sourceDataRoot=join(root,'.local/daily-data/original/data'),store=new Store(join(sourceDataRoot,'data')),at=new Date().toISOString();
 const identity={deviceId:'local-mac',platform:'darwin',arch:'arm64',upstreamVersion:'synthetic-hash-only',binaryHash:hash('binary'),policyHash:hash('policy'),runtimeFingerprint:hash('identity')};
 const original={id:'original-zcode',ownerId:'owner',agent:'zcode',name:'原连接',deviceId:'local-mac',state:'enabled',health:'ready',releaseState:'ready',
  defaultModel:'original-no-model',models:[],projectIds:[],sharedSubscriptionGroupId:'original-subscription',runtimeIdentity:identity,
  verificationFingerprint:fingerprint.fingerprint,realTaskVerified:true,deviceGrant:{approvalId:'synthetic-old-not-reusable'}};
 store.put('user',{id:'owner',username:'synthetic',displayName:'合成',passwordHash:'test-only',salt:'test-only',createdAt:at});store.put('agent_connection',original);store.close();
 const databasePath=join(sourceDataRoot,'data/workbench.sqlite'),database=new DatabaseSync(databasePath);database.exec('PRAGMA user_version=21');database.close();
 await chmod(sourceDataRoot,0o700);await chmod(dirname(databasePath),0o700);await chmod(databasePath,0o600);
 const registrationPath=join(sourceDataRoot,'zcode-host-deployment.json'),registrationBytes=Buffer.from(JSON.stringify(manifest));await file(registrationPath,registrationBytes);
 const selector=join(root,'.local/stable-service.json'),record=JSON.parse(await readFile(selector,'utf8'));
 await file(selector,JSON.stringify({...record,schemaVersion:2,dataDirectory:relative(root,sourceDataRoot)}));
 const selectedBytes=await readFile(selector),selected=await inspectStableServicePredecessor(root,hash(selectedBytes));
  return {root,sourceRelative,sourceRoot,sourceDataRoot,registrationPath,registrationBytes,databasePath,databaseBytes:await readFile(databasePath),selector,selectedBytes,selected,original,fingerprint};
}
async function fixture(recovery=false){
 const f=await baseFixture(),{root,sourceRoot,sourceDataRoot,registrationBytes,selected,fingerprint}=f;
 const operationId=randomUUID(),lease=await acquireStableServiceLease(root,{purpose:'adopt',operationId});leases.push(lease);
 const spec={projectRoot:root,targetRoot:null,protectedRoot:sourceDataRoot,operationId,purpose:'source-data' as const};
 const fence=await createStableServiceFence(spec,lease);expect(fence.descriptor.receipt.sourceLeaseId).toBe(lease.lease.leaseId);
 const permit={synthetic:'explicit-kernel-assertion-seam'} as unknown as MacSourceQuiescencePermit;
 const job=join(root,'.local/classic-upgrades',operationId),archive=join(job,'archive');
 await mkdir(job,{recursive:true,mode:0o700});await backupFencedSource(sourceDataRoot,archive,{projectRoot:root,operationId,lease,permit});
 const recoveryId=recovery?randomUUID():undefined;
 const targetDataRoot=join(root,`.local/daily-data/classic-${recovery?'recovery-'+recoveryId:'rescue-'+operationId}/data`);
 await restore(archive,targetDataRoot);await expect(lstat(join(targetDataRoot,'zcode-host-deployment.json'))).rejects.toMatchObject({code:'ENOENT'});
 const manifestHash=hash(await readFile(join(archive,'manifest.json')));
 const journal:any={format:'tongzhou-classic-upgrade',schemaVersion:1,operationId,projectRoot:root,ownerUid:process.getuid!(),
  phase:recovery?'recovery-archive-ready':'backup-complete',source:{sourceDirectory:sourceRoot,dataDirectory:sourceDataRoot,sourceRef:selected.sourceRef,sourceHash:selected.sourceHash,dependencyHash:selected.dependencyHash,selectorHash:selected.selectorHash},
  rescue:join(root,`.local/daily-data/classic-rescue-${operationId}/data`),rescueProofHash:null,manifestHash,
  ...(recovery?{recovery:{id:recoveryId,rescueId:recoveryId,rescue:targetDataRoot,proofHash:null,manifestHash}}:{})};
 const journalPath=join(job,'intent.json');await file(journalPath,JSON.stringify(journal));
 const request={projectRoot:root,operationId,expectedJournalHash:hash(await readFile(journalPath)),expectedRegistrationHash:hash(registrationBytes),expectedSourceDeploymentFingerprint:fingerprint.fingerprint,lease,permit,...(recoveryId?{recoveryId}:{})};
 const locations={sourceRoot,sourceDataRoot,targetDataRoot};
 return {...f,targetDataRoot,lease,permit,journal,journalPath,request,locations};
}
async function sourceUnchanged(f:Awaited<ReturnType<typeof fixture>>){
 expect(await readFile(f.registrationPath)).toEqual(f.registrationBytes);expect(await readFile(f.databasePath)).toEqual(f.databaseBytes);expect(await readFile(f.selector)).toEqual(f.selectedBytes);
}
async function readConnection(f:{targetDataRoot:string;original:{id:string}}){
 const db=new DatabaseSync(join(f.targetDataRoot,'data/workbench.sqlite'),{readOnly:true});
 try{return {connection:JSON.parse((db.prepare("SELECT body FROM objects WHERE kind='agent_connection' AND id=?").get(f.original.id) as {body:string}).body),evidence:db.prepare("SELECT count(*) AS n FROM objects WHERE kind IN ('runtime_evidence','runtime_acceptance')").get() as {n:number}};}finally{db.close();}
}
mac.each([false,true])('real native copy creates a scoped one-use proof for recovery=%s without selecting or authorizing execution',async recovery=>{
 const f=await fixture(recovery),created=await createClassicZCodeRescueRegistration(f.request);
 expect(created.summary).toEqual({sourceRegistrationHash:hash(f.registrationBytes),installedRegistrationHash:hash(f.registrationBytes),sourceDeploymentFingerprint:f.request.expectedSourceDeploymentFingerprint,programInputOnly:true,executionAuthorized:false});
 expect(await readFile(join(f.targetDataRoot,'zcode-host-deployment.json'))).toEqual(f.registrationBytes);
 const expected={...f.locations,registrationHash:hash(f.registrationBytes),sourceDeploymentFingerprint:f.request.expectedSourceDeploymentFingerprint};
 await expect(assertZCodeRescueRegistrationProof(created.proof,expected)).rejects.toThrow();
 await withZCodeRescueRegistrationProof(created.proof,f.locations,async()=>{await assertZCodeRescueRegistrationProof(created.proof,expected);await f.lease.assertOwned();});
 await expect(withZCodeRescueRegistrationProof(created.proof,f.locations,async()=>{})).rejects.toThrow();
 await expect(assertZCodeRescueRegistrationProof(created.proof,expected)).rejects.toThrow();await sourceUnchanged(f);
});
mac('real scoped registration proof lets same-source continuity retain settings but no grant or new success',async()=>{
 const f=await fixture(),{proof}=await createClassicZCodeRescueRegistration(f.request);
 const result=await preserveSameMachineConnections(f.sourceDataRoot,f.targetDataRoot,{sourceRoot:f.sourceRoot,targetRoot:f.sourceRoot,mode:'source-only',rescueRegistrationProof:proof});
 expect(result.needsRecheck).toEqual(['zcode']);
 const value=await readConnection(f);expect(value.connection).toMatchObject({id:f.original.id,name:f.original.name,defaultModel:f.original.defaultModel,runtimeIdentity:f.original.runtimeIdentity,sharedSubscriptionGroupId:f.original.sharedSubscriptionGroupId,
  health:'unchecked',realTaskVerified:false,releaseState:'verification_only'});
 expect(value.connection.deviceGrant).toBeUndefined();expect(value.connection.verificationFingerprint).toBeUndefined();expect(value.evidence.n).toBe(0);
 await sourceUnchanged(f);await expect(preserveSameMachineConnections(f.sourceDataRoot,f.targetDataRoot,{sourceRoot:f.sourceRoot,targetRoot:f.sourceRoot,mode:'source-only',rescueRegistrationProof:proof})).rejects.toThrow();
});
mac.each(['fabricated','json','clone'] as const)('rejects a %s proof without entering its action',async mode=>{
 const f=await fixture(),{proof}=await createClassicZCodeRescueRegistration(f.request);
 const supplied=(mode==='fabricated'?{kind:'zcode-rescue-registration'}:mode==='json'?JSON.parse(JSON.stringify(proof)):{...proof}) as ZCodeRescueRegistrationProof;
 const action=vi.fn(async()=>{});await expect(withZCodeRescueRegistrationProof(supplied,f.locations,action)).rejects.toThrow();expect(action).not.toHaveBeenCalled();await sourceUnchanged(f);
});
mac('wrong target or source digest cannot use the scope and a failed use cannot be replayed',async()=>{
 const f=await fixture(),{proof}=await createClassicZCodeRescueRegistration(f.request),action=vi.fn(async()=>{});
 await expect(withZCodeRescueRegistrationProof(proof,{...f.locations,targetDataRoot:f.sourceDataRoot},action)).rejects.toThrow();expect(action).not.toHaveBeenCalled();
 await expect(withZCodeRescueRegistrationProof(proof,f.locations,action)).rejects.toThrow();
 const g=await fixture(),next=await createClassicZCodeRescueRegistration(g.request);
 await withZCodeRescueRegistrationProof(next.proof,g.locations,async()=>{await expect(assertZCodeRescueRegistrationProof(next.proof,{...g.locations,registrationHash:'0'.repeat(64),sourceDeploymentFingerprint:g.request.expectedSourceDeploymentFingerprint})).rejects.toThrow();});
});
mac.each(['phase','derived-target','source-identity','expected-hash','expected-fingerprint'])('rejects bad %s before creating the target registration',async mode=>{
 const f=await fixture();
 if(mode==='phase')f.journal.phase='candidate-ready';if(mode==='derived-target')f.journal.rescue=f.sourceDataRoot;
 if(mode==='source-identity')f.journal.source.sourceHash='f'.repeat(64);
 await file(f.journalPath,JSON.stringify(f.journal));f.request.expectedJournalHash=hash(await readFile(f.journalPath));
 if(mode==='expected-hash')f.request.expectedRegistrationHash='0'.repeat(64);if(mode==='expected-fingerprint')f.request.expectedSourceDeploymentFingerprint='0'.repeat(64);
 await expect(createClassicZCodeRescueRegistration(f.request)).rejects.toThrow();await expect(lstat(join(f.targetDataRoot,'zcode-host-deployment.json'))).rejects.toMatchObject({code:'ENOENT'});await sourceUnchanged(f);
});
mac.each(['zcode-host-deployment.json','.zcode-host-deployment.pending'])('refuses existing %s without deleting it',async name=>{
 const f=await fixture(),path=join(f.targetDataRoot,name);await file(path,'KEEP EXISTING');
 await expect(createClassicZCodeRescueRegistration(f.request)).rejects.toThrow();expect(await readFile(path,'utf8')).toBe('KEEP EXISTING');await sourceUnchanged(f);
});
mac('a source mutation after mint prevents proof use and remains visible for review',async()=>{
 const f=await fixture(),{proof}=await createClassicZCodeRescueRegistration(f.request);await writeFile(f.registrationPath,Buffer.concat([f.registrationBytes,Buffer.from(' ')]));
 const action=vi.fn(async()=>{});await expect(withZCodeRescueRegistrationProof(proof,f.locations,action)).rejects.toThrow();expect(action).not.toHaveBeenCalled();expect(await readFile(f.selector)).toEqual(f.selectedBytes);
});
mac('the held copy scope rejects concurrent lease release and publication without changing the selector',async()=>{
 const f=await fixture(),actual=nativeFile.copyZCodeRescueFile;let entered!:()=>void,proceed!:()=>void;
 const waiting=new Promise<void>(accept=>entered=accept),gate=new Promise<void>(accept=>proceed=accept);
 vi.spyOn(nativeFile,'copyZCodeRescueFile').mockImplementation(async(...args)=>{entered();await gate;return actual(...args);});
 const work=createClassicZCodeRescueRegistration(f.request);await waiting;
 try{
  await expect(f.lease.release()).rejects.toThrow();
  await expect(publishStableServiceUnderLease(f.root,{operationId:f.request.operationId,sourceDirectory:f.sourceRelative,sourceRef:'1'.repeat(40),dataDirectory:relative(f.root,f.targetDataRoot),expectedMetadataHash:f.selected.selectorHash,priorSourcePermit:f.permit},f.lease)).rejects.toThrow();
  expect(await readFile(f.selector)).toEqual(f.selectedBytes);
 }finally{proceed();}
 await work;await sourceUnchanged(f);
});
mac('a parent swap after opening the directory cannot write the old source and prevents high-level proof minting',async()=>{
 const f=await fixture(),actual=nativeFile.copyZCodeRescueFile,parent=dirname(f.targetDataRoot),moved=parent+'-detached';
 vi.spyOn(nativeFile,'copyZCodeRescueFile').mockImplementation(async(...args)=>{await rename(parent,moved);await symlink(dirname(f.sourceDataRoot),parent);return actual(...args);});
 await expect(createClassicZCodeRescueRegistration(f.request)).rejects.toThrow();
 expect(await readFile(join(moved,'data/zcode-host-deployment.json'))).toEqual(f.registrationBytes);await sourceUnchanged(f);
});
mac('a released real lease cannot consume a minted proof',async()=>{
 const f=await fixture(),{proof}=await createClassicZCodeRescueRegistration(f.request);await f.lease.release();
 await expect(withZCodeRescueRegistrationProof(proof,f.locations,async()=>{})).rejects.toThrow();await sourceUnchanged(f);
});
mac('the request captured before awaits cannot switch the live gate to a second real root or lease',async()=>{
 const a=await fixture(),b=await fixture();let entered!:()=>void,continueCheck!:()=>void;
 const paused=new Promise<void>(accept=>entered=accept),gate=new Promise<void>(accept=>continueCheck=accept);
 vi.mocked(assertMacSourceQuiescencePermit).mockImplementationOnce(async()=>{entered();await gate;});
 const work=createClassicZCodeRescueRegistration(a.request);await paused;
 Object.assign(a.request,b.request);continueCheck();
 const created=await work;
 expect(created.summary.installedRegistrationHash).toBe(hash(a.registrationBytes));
 expect(await readFile(join(a.targetDataRoot,'zcode-host-deployment.json'))).toEqual(a.registrationBytes);
 await expect(lstat(join(b.targetDataRoot,'zcode-host-deployment.json'))).rejects.toMatchObject({code:'ENOENT'});
 await sourceUnchanged(a);await sourceUnchanged(b);
});
// Keep the native brand and publication checks real. Vitest's synthetic
// permissions above must never cross into this separate Node module graph.
// Earlier fake-permit failures remain evidence, not a successful rescue.
mac('the real classic coordinator rescues a data-only Host exactly once when candidate preflight throws',async()=>{
 const args=[fileURLToPath(new URL('./fixtures/classic-zcode-rescue-native.mjs',import.meta.url))];
 if(process.env.TZ_TEST_NATIVE_CLASSIC_RESCUE_REPORT_ROOT)args.push('--report-root',process.env.TZ_TEST_NATIVE_CLASSIC_RESCUE_REPORT_ROOT);
 const result=await new Promise<{code:number|null;signal:NodeJS.Signals|null;stdout:string;stderr:string}>((accept,reject)=>{
  const child=spawn(process.execPath,args,{cwd:process.cwd(),shell:false,stdio:['ignore','pipe','pipe'],
   env:{PATH:dirname(process.execPath)+':/usr/bin:/bin:/usr/sbin:/sbin',LANG:'en_US.UTF-8',NODE_NO_WARNINGS:'1',TMPDIR:process.env.TMPDIR}});
  let stdout='',stderr='';
  child.stdout.on('data',b=>{if(stdout.length<65536)stdout+=b.toString();});child.stderr.on('data',b=>{if(stderr.length<262144)stderr+=b.toString();});
  child.once('error',reject);child.once('close',(code,signal)=>accept({code,signal,stdout,stderr}));
 });
 expect(result.code,result.stderr).toBe(0);expect(result.signal).toBeNull();
 const checked=JSON.parse(result.stdout);
 expect(checked).toMatchObject({state:'passed',scope:'synthetic-native-classic-zcode-rescue',mockedKernel:false,mockedPublisher:false,
  phase:'rescued',failedStage:'candidate',exactCandidateRejected:true,candidateExitCode:1,operationCount:1,originalDatabaseUnchanged:true,
  originalRegistrationUnchanged:true,connectionIdPreserved:true,settingsPreserved:true,inheritedExecutionGrant:false,
  fabricatedPermitRejected:true,maintenanceLeaseReleased:true,temporaryNodeRemoved:true,modelCalls:0,serviceOrAgentStarts:0,
  child:{closed:true,exitCode:0,signal:null}});
},180000);
