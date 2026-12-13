/** Real Mac integration fixture. No mocks, service/Agent launch or network.
 * A separate pinned Node keeps unrelated development processes outside this
 * fixture's runtime identity. Unknown work and failed fixtures are retained. */
import assert from 'node:assert/strict';
import {constants} from 'node:fs';
import {chmod,copyFile,lstat,mkdir,mkdtemp,readFile,readdir,realpath,rm,rmdir,unlink,writeFile} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {dirname,isAbsolute,join,relative,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {verifyPinnedRuntime} from '../../scripts/distribution/manifest.mjs';

const project=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
let evidenceRoot;
const hash=value=>createHash('sha256').update(value).digest('hex');
const json=async(path,value)=>writeFile(path,JSON.stringify(value,null,2)+'\n',{mode:0o600,flag:'wx'});
async function file(path,bytes){await mkdir(dirname(path),{recursive:true,mode:0o700});await writeFile(path,bytes,{mode:0o600,flag:'wx'});}
const same=(a,b)=>['dev','ino','size','uid','gid','mode','nlink','mtimeNs','ctimeNs'].every(key=>a[key]===b[key]);
const safeError=error=>({name:error?.name,code:error?.code,stage:error?.stage,reason:error?.reason,
  message:typeof error?.message==='string'?error.message.slice(0,4096):undefined,
  cause:error?.cause?{name:error.cause.name,code:error.cause.code,reason:error.cause.reason}:undefined});

async function nativeCase(base){
  const root=join(base,'合成工作台 空格');await mkdir(root,{mode:0o700});
  const {Store}=await import('../../apps/server/src/store.ts');
  const {deploymentSchema,fingerprintDeployment}=await import('../../apps/worker/src/zcode-deployment.ts');
  const {fingerprintMaintenanceZCodeSource}=await import('../../scripts/distribution/legacy-zcode-deployment.ts');
  const {createStableService,inspectStableServicePredecessor,inspectStableServiceSource}=await import('../../scripts/resolve-stable-service.mjs');
  const {inspectStableServiceLease}=await import('../../scripts/stable-service-lease.mjs');
  const {assertMacSourceQuiescencePermit}=await import('../../scripts/distribution/mac-process-quiescence.mjs');
  const {upgradeClassicService}=await import('../../scripts/distribution/classic-upgrade.ts');
  const sourceRelative='.local/stable-services/hash-only-old/source',sourceRoot=join(root,sourceRelative),host='zcode-host-stable-abcd-recovery';
  const required=['.local/'+host+'/start-host.mjs','.local/'+host+'/packages/server/dist/entry-http.js',
    ...['zcode-managed-runtime','zcode-runtime','zcode-prepared-session','zcode-host-guard','zcode-policy','zcode-tool-session','zcode-runtime-home','zcode-startup-guard','tool-bridge','mcp-stdio','connectors','native-file-guard','windows-tool-pipe','windows-powershell'].map(name=>'apps/worker/src/'+name+'.ts'),
    'packages/contracts/src/index.ts'];
  for(const name of required)await file(join(sourceRoot,name),'export {}; // SYNTHETIC HASH ONLY, NEVER EXECUTE\n');
  const scaffold={'package.json':'{"type":"module"}','package-lock.json':'{"lockfileVersion":3}','tsconfig.json':'{}',
    'apps/server/src/main.ts':'export {};','apps/web/dist/index.html':'<main>synthetic</main>',
    'node_modules/tsx/package.json':'{"type":"module"}','node_modules/tsx/dist/loader.mjs':'export {};'};
  for(const [name,bytes]of Object.entries(scaffold))await file(join(sourceRoot,name),bytes);
  const manifest=deploymentSchema.parse({version:1,hostDirectory:host,files:required.map(path=>({path,hash:'0'.repeat(64)}))});
  manifest.files=(await fingerprintDeployment(sourceRoot,manifest)).entries;
  const fingerprint=await fingerprintMaintenanceZCodeSource(sourceRoot,manifest);assert.equal(fingerprint.matches,true);
  const initial=new Store(join(root,'.local/data'));initial.close();await createStableService(root,sourceRelative,'1'.repeat(40));
  const sourceDataRoot=join(root,'.local/daily-data/original/data'),store=new Store(join(sourceDataRoot,'data'));
  const original={id:'original-zcode',ownerId:'owner',agent:'zcode',name:'原连接',deviceId:'local-mac',state:'enabled',health:'ready',releaseState:'ready',
    defaultModel:'original-no-model',models:[],projectIds:[],sharedSubscriptionGroupId:'original-subscription',
    runtimeIdentity:{deviceId:'local-mac',platform:'darwin',arch:process.arch,upstreamVersion:'synthetic-hash-only',binaryHash:hash('binary'),policyHash:hash('policy'),runtimeFingerprint:hash('identity')},
    verificationFingerprint:fingerprint.fingerprint,realTaskVerified:true,deviceGrant:{approvalId:'synthetic-old-not-reusable'}};
  store.put('user',{id:'owner',username:'synthetic',displayName:'合成',passwordHash:'test-only',salt:'test-only',createdAt:new Date().toISOString()});
  store.put('agent_connection',original);store.close();
  const databasePath=join(sourceDataRoot,'data/workbench.sqlite'),database=new DatabaseSync(databasePath);database.exec('PRAGMA user_version=21');database.close();
  for(const path of [sourceDataRoot,dirname(databasePath)])await chmod(path,0o700);await chmod(databasePath,0o600);
  const registrationPath=join(sourceDataRoot,'zcode-host-deployment.json'),registrationBytes=Buffer.from(JSON.stringify(manifest));
  await file(registrationPath,registrationBytes);
  const selector=join(root,'.local/stable-service.json'),record=JSON.parse(await readFile(selector,'utf8'));
  await writeFile(selector,JSON.stringify({...record,schemaVersion:2,dataDirectory:relative(root,sourceDataRoot)}),{mode:0o600});
  const selected=await inspectStableServicePredecessor(root,hash(await readFile(selector))),databaseBytes=await readFile(databasePath);
  // Explicitly check the native module rejects fabricated authority too.
  await assert.rejects(assertMacSourceQuiescencePermit({synthetic:'not-a-permit'},
    {projectRoot:root,sourceDataRoot,operationId:randomUUID(),lease:null}),{code:'ERR_MAC_SOURCE_QUIESCENCE',reason:'permit-unavailable-or-mismatched'});
  const candidate='.local/stable-services/synthetic-rejected/source',candidateRoot=join(root,candidate),nonce=randomUUID();
  for(const [name,bytes]of Object.entries(scaffold))await file(join(candidateRoot,name),bytes);
  // Normal Node exit=1 proves this exact injected rejection ran; a missing
  // loader, unrelated exception or timeout/kill cannot satisfy the assertion.
  await file(join(candidateRoot,'scripts/distribution/preflight.ts'),[
    "import {writeFileSync} from 'node:fs';",
    "import {join} from 'node:path';",
    "const data=process.argv[process.argv.indexOf('--data')+1];",
    'const nonce='+JSON.stringify(nonce)+';',
    "process.on('exit',code=>writeFileSync(join(data,'synthetic-candidate-exit.json'),JSON.stringify({format:'synthetic-candidate-rejection',nonce,pid:process.pid,exitCode:code}),{mode:0o600,flag:'wx'}));",
    "throw new Error('synthetic deliberate candidate preflight rejection');"
  ].join('\n'));
  const checked=await inspectStableServiceSource(root,candidate);
  const result=await upgradeClassicService({projectRoot:root,sourceDirectory:candidate,sourceRef:'2'.repeat(40),expectedSelectorHash:selected.selectorHash,expectedSourceHash:checked.sourceHash});
  assert.equal(result.state,'rescued');
  const journal=JSON.parse(await readFile(result.journalPath,'utf8'));
  assert.equal(journal.phase,'rescued');assert.equal(journal.failedStage,'candidate');
  assert.equal(journal.source.sourceDirectory,sourceRoot);assert.equal(journal.source.dataDirectory,sourceDataRoot);
  assert.deepEqual(journal.zcodeRescueRegistration,{programInputOnly:true,executionAuthorized:false,sourceRegistrationHash:hash(registrationBytes),
    sourceDeploymentFingerprint:fingerprint.fingerprint,installedRegistrationHash:hash(registrationBytes)});
  const chosen=JSON.parse(await readFile(selector,'utf8'));
  assert.equal(chosen.sourceDirectory,sourceRelative);assert.equal(chosen.sourceRef,'1'.repeat(40));assert.equal(chosen.dataDirectory,relative(root,journal.rescue));
  assert.deepEqual(await readFile(join(journal.rescue,'zcode-host-deployment.json')),registrationBytes);
  const proofPath=join(dirname(result.journalPath),'rescue-proof.json'),proofBytes=await readFile(proofPath),proof=JSON.parse(proofBytes);
  let files=0,bytes=0;
  for(const entry of await readdir(journal.rescue,{recursive:true,withFileTypes:true}))if(entry.isFile()){files++;bytes+=(await lstat(join(entry.parentPath,entry.name))).size;}
  assert.equal(proof.fileCount,files);assert.equal(proof.totalBytes,bytes);assert.equal(hash(proofBytes),journal.rescueProofHash);
  const db=new DatabaseSync(join(journal.rescue,'data/workbench.sqlite'),{readOnly:true});
  try{
    const connection=JSON.parse(db.prepare("SELECT body FROM objects WHERE kind='agent_connection' AND id=?").get(original.id).body);
    for(const key of ['id','name','defaultModel','runtimeIdentity','sharedSubscriptionGroupId'])assert.deepEqual(connection[key],original[key]);
    assert.equal(connection.health,'unchecked');assert.equal(connection.releaseState,'verification_only');assert.equal(connection.realTaskVerified,false);
    assert.equal(connection.deviceGrant,undefined);assert.equal(connection.verificationFingerprint,undefined);
    assert.equal(db.prepare("SELECT count(*) AS n FROM objects WHERE kind IN ('runtime_evidence','runtime_acceptance')").get().n,0);
  }finally{db.close();}
  assert.deepEqual(await readFile(databasePath),databaseBytes);assert.deepEqual(await readFile(registrationPath),registrationBytes);
  assert.equal((await inspectStableServiceSource(root,sourceRelative)).sourceHash,selected.sourceHash);
  assert.deepEqual(await readdir(join(root,'.local/classic-upgrades')),[result.operationId]);
  assert.equal((await inspectStableServiceLease(root)).state,'none');
  const rejected=JSON.parse(await readFile(join(journal.candidateData,'synthetic-candidate-exit.json'),'utf8'));
  assert.equal(rejected.format,'synthetic-candidate-rejection');assert.equal(rejected.nonce,nonce);assert.equal(rejected.exitCode,1);
  assert.notEqual(rejected.pid,process.pid);
  return {state:'passed',scope:'synthetic-native-classic-zcode-rescue',mockedKernel:false,mockedPublisher:false,
    phase:journal.phase,failedStage:journal.failedStage,operationId:result.operationId,journalPath:result.journalPath,
    rescueProofHash:journal.rescueProofHash,originalDatabaseSha256:hash(databaseBytes),registrationSha256:hash(registrationBytes),
    exactCandidateRejected:true,candidatePid:rejected.pid,candidateExitCode:rejected.exitCode,operationCount:1,
    originalDatabaseUnchanged:true,originalRegistrationUnchanged:true,connectionIdPreserved:true,settingsPreserved:true,
    inheritedExecutionGrant:false,fabricatedPermitRejected:true,maintenanceLeaseReleased:true,modelCalls:0,serviceOrAgentStarts:0};
}

async function controller(args){
  assert.equal(process.platform,'darwin');assert.equal(process.versions.node,'24.16.0');
  assert.ok(!args.length||args.length===2&&args[0]==='--report-root'&&isAbsolute(args[1])&&resolve(args[1])===args[1]);
  const keep=args.length===2;
  if(keep)await mkdir(args[1],{mode:0o700});
  const base=await realpath(keep?args[1]:await mkdtemp(join(tmpdir(),'tz-classic-rescue-')));
  evidenceRoot=base;
  const source=await verifyPinnedRuntime(process.execPath,'darwin-'+process.arch),runtimeDirectory=join(base,'controller-runtime'),runtime=join(runtimeDirectory,'node');
  await mkdir(runtimeDirectory,{mode:0o700});await copyFile(process.execPath,runtime,constants.COPYFILE_EXCL|constants.COPYFILE_FICLONE);await chmod(runtime,0o700);
  await verifyPinnedRuntime(runtime,'darwin-'+process.arch);const runtimeIdentity=await lstat(runtime,{bigint:true});
  await json(join(base,'intent.safe.json'),{format:'synthetic-native-classic-zcode-rescue',nodeSha256:source.sha256,nodeBytes:Number(runtimeIdentity.size),runtime,keep,automaticRetry:false});
  const command=['--experimental-transform-types','--import',pathToFileURL(join(project,'scripts/distribution/classic-typescript-runtime.mjs')).href,fileURLToPath(import.meta.url),'--child',base];
  let closed=false,code=null,signal=null,stdout='',stderr='',pid;
  try{
    await new Promise((accept,reject)=>{
      const child=spawn(runtime,command,{cwd:base,shell:false,stdio:['ignore','pipe','pipe'],
        env:{PATH:dirname(runtime)+':/usr/bin:/bin:/usr/sbin:/sbin',LANG:'en_US.UTF-8',NODE_NO_WARNINGS:'1',TMPDIR:tmpdir()}});
      pid=child.pid;
      child.stdout.on('data',b=>{if(stdout.length<65536)stdout+=b.toString();});
      child.stderr.on('data',b=>{if(stderr.length<262144)stderr+=b.toString();});
      child.once('error',reject);
      child.once('close',(c,s)=>{closed=true;code=c;signal=s;accept();});
    });
  }finally{
    await json(join(base,'child-closed.safe.json'),{pid,closed,exitCode:code,signal,automaticRetry:false});
    await writeFile(join(base,'child.stdout.log'),stdout,{mode:0o600});await writeFile(join(base,'child.stderr.log'),stderr,{mode:0o600});
  }
  // Remove only our unchanged duplicate, after its exact child actually closes.
  assert.equal(closed,true);
  await verifyPinnedRuntime(process.execPath,'darwin-'+process.arch);await verifyPinnedRuntime(runtime,'darwin-'+process.arch);
  assert.ok(same(runtimeIdentity,await lstat(runtime,{bigint:true})));
  await unlink(runtime);await rmdir(runtimeDirectory);
  await json(join(base,'runtime-cleanup.safe.json'),{closed:true,temporaryNodeBytes:Number(runtimeIdentity.size),temporaryNodeRemoved:true});
  const result=JSON.parse(await readFile(join(base,'child-result.safe.json'),'utf8'));
  assert.equal(code,0,JSON.stringify(result));assert.equal(signal,null);assert.equal(result.state,'passed');
  const receipt={...result,child:{pid,closed,exitCode:code,signal},temporaryNodeBytes:Number(runtimeIdentity.size),temporaryNodeRemoved:true,retainedEvidence:keep?base:null};
  await json(join(base,'result.safe.json'),receipt);
  if(!keep)await rm(base,{recursive:true});
  console.log(JSON.stringify(receipt));
}

if(process.argv[2]==='--child'){
  const base=await realpath(process.argv[3]);
  try{
    const intent=JSON.parse(await readFile(join(base,'intent.safe.json'),'utf8'));
    assert.equal(intent.format,'synthetic-native-classic-zcode-rescue');assert.equal(intent.runtime,process.execPath);
    const result=await nativeCase(base);await json(join(base,'child-result.safe.json'),result);
  }catch(error){
    await json(join(base,'child-result.safe.json'),{state:'failed',scope:'synthetic-native-classic-zcode-rescue',error:safeError(error),automaticRetry:false});
    process.exitCode=1;
  }
}else{
  try{await controller(process.argv.slice(2));}catch(error){console.error(JSON.stringify({state:'failed',error:safeError(error),message:error?.message,evidence:evidenceRoot,automaticRetry:false}));process.exitCode=1;}
}
