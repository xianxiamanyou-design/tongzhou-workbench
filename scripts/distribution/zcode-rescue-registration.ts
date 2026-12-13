/** Same-machine classic rescue only. A program registration is not a runtime
 * acceptance. The native writer receives bound fds, never a target path. */
import {constants,type Stats} from 'node:fs';
import {lstat,open,realpath,type FileHandle} from 'node:fs/promises';
import {dirname,join,relative,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {assertDevicePrivateDirectory,assertDevicePrivateFile} from '../../apps/worker/src/device-private-storage.js';
import {readZCodeDeploymentRegistration} from '../../apps/worker/src/zcode-deployment.js';
import {fingerprintMaintenanceZCodeSource} from './legacy-zcode-deployment.js';
import {assertMacSourceQuiescencePermit,type MacSourceQuiescencePermit} from './mac-process-quiescence.mjs';
import {assertStableServiceMaintenanceLease,withStableServiceMaintenanceLease,type StableServiceLease} from '../stable-service-lease.mjs';
import {inspectStableServicePredecessor} from '../resolve-stable-service.mjs';
import {copyZCodeRescueFile,inspectZCodeRescueFileHelper} from './zcode-rescue-file.js';

const sha=(value:Buffer)=>createHash('sha256').update(value).digest('hex');
const digest=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const uuid=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
function fail():never{throw Error('ZCode 救援登记未取得准确维护许可或完整文件证据；原件与未完成副本保留，不覆盖或重试');}
const sameFile=(a:Stats,b:Stats)=>['dev','ino','uid','gid','mode','nlink','size','mtimeMs','ctimeMs'].every(key=>a[key as keyof Stats]===b[key as keyof Stats]);
const sameDirectory=(a:Stats,b:Stats)=>['dev','ino','uid','gid','mode','birthtimeMs'].every(key=>a[key as keyof Stats]===b[key as keyof Stats]);
const registrationName='zcode-host-deployment.json';
const pendingName='.zcode-host-deployment.pending';
export interface ZCodeRescueRegistrationProof {readonly kind:'zcode-rescue-registration'}
export interface ZCodeRescueLocations {sourceRoot:string;sourceDataRoot:string;targetDataRoot:string}
export interface ZCodeRescueRegistrationSummary {
  sourceRegistrationHash:string;sourceDeploymentFingerprint:string;installedRegistrationHash:string;
  programInputOnly:true;executionAuthorized:false;
}
export interface ClassicZCodeRescueRequest {
  projectRoot:string;operationId:string;expectedJournalHash:string;recoveryId?:string;
  expectedRegistrationHash:string;expectedSourceDeploymentFingerprint:string;
  lease:StableServiceLease;permit:MacSourceQuiescencePermit;
}
type DirectoryPin={path:string;pin:Stats};
type FilePin={path:string;pin:Stats;hash:string};
type ProofState={request:ClassicZCodeRescueRequest;locations:ZCodeRescueLocations;directories:DirectoryPin[];
  source:FilePin;target:FilePin;summary:ZCodeRescueRegistrationSummary;active:boolean;used:boolean};
const proofs=new WeakMap<ZCodeRescueRegistrationProof,ProofState>();

async function directory(path:string,privateDirectory:boolean,pin?:Stats){
  if(resolve(path)!==path||await realpath(path)!==path)fail();
  const value=await lstat(path);
  if(!value.isDirectory()||value.isSymbolicLink()||value.uid!==process.getuid?.()||value.mode&0o022||pin&&!sameDirectory(pin,value))fail();
  if(privateDirectory)assertDevicePrivateDirectory(path);
  return value;
}
async function privateChain(root:string,path:string){
  if(path===root||relative(root,path).startsWith('..')||resolve(path)!==path)fail();
  const pins:DirectoryPin[]=[];
  for(let at=path;;at=dirname(at)){
    pins.push({path:at,pin:await directory(at,at!==root)});
    if(at===root)break;if(dirname(at)===at)fail();
  }
  return pins;
}
async function unchangedDirectories(pins:DirectoryPin[]){
  for(const item of pins){
    const info=await lstat(item.path);
    if(!sameDirectory(item.pin,info)||await realpath(item.path)!==item.path||!info.isDirectory()||info.isSymbolicLink())fail();
  }
}
async function absent(path:string){try{await lstat(path);}catch(error:any){if(error.code==='ENOENT')return;throw error;}fail();}
async function readBound(path:string,max:number):Promise<{fd:FileHandle;pin:Stats;bytes:Buffer}>{
  const pin=await lstat(path);assertDevicePrivateFile(path,pin,max);
  if(await realpath(path)!==path)fail();
  const fd=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{
    if(!sameFile(pin,await fd.stat()))fail();
    const bytes=await fd.readFile();
    if(bytes.length>max||!sameFile(pin,await fd.stat())||!sameFile(pin,await lstat(path))||await realpath(path)!==path)fail();
    return {fd,pin,bytes};
  }catch(error){await fd.close();throw error;}
}
async function fileUnchanged(file:FilePin,max=100*1024){
  const actual=await readBound(file.path,max);
  try{if(!sameFile(file.pin,actual.pin)||sha(actual.bytes)!==file.hash)fail();}finally{await actual.fd.close();}
}
async function journal(request:ClassicZCodeRescueRequest){
  if(process.platform!=='darwin'||process.getuid?.()!==process.geteuid?.()||!uuid(request.operationId)||
    request.recoveryId!==undefined&&!uuid(request.recoveryId)||!digest(request.expectedJournalHash)||
    !digest(request.expectedRegistrationHash)||!digest(request.expectedSourceDeploymentFingerprint)||
    resolve(request.projectRoot)!==request.projectRoot)fail();
  await directory(request.projectRoot,false);
  const job=join(request.projectRoot,'.local/classic-upgrades',request.operationId);
  await privateChain(request.projectRoot,job);
  const input=await readBound(join(job,'intent.json'),2*1024*1024);
  let value:any;
  try{if(sha(input.bytes)!==request.expectedJournalHash)fail();value=JSON.parse(input.bytes.toString('utf8'));}
  finally{await input.fd.close();}
  if(value.format!=='tongzhou-classic-upgrade'||value.schemaVersion!==1||value.operationId!==request.operationId||
    value.projectRoot!==request.projectRoot||value.ownerUid!==process.getuid?.()||!value.source||
    !digest(value.source.selectorHash)||!digest(value.source.sourceHash)||!digest(value.source.dependencyHash)||
    typeof value.source.sourceDirectory!=='string'||typeof value.source.dataDirectory!=='string')fail();
  const selected=await inspectStableServicePredecessor(request.projectRoot,value.source.selectorHash,request.operationId);
  if(selected.sourceDirectory!==value.source.sourceDirectory||selected.dataDirectory!==value.source.dataDirectory||
    selected.sourceHash!==value.source.sourceHash||selected.dependencyHash!==value.source.dependencyHash||selected.sourceRef!==value.source.sourceRef)fail();
  let targetDataRoot:string;
  if(request.recoveryId){
    const recovery=value.recovery;
    targetDataRoot=join(request.projectRoot,`.local/daily-data/classic-recovery-${request.recoveryId}/data`);
    if(value.phase!=='recovery-archive-ready'||recovery?.id!==request.recoveryId||recovery.rescueId!==request.recoveryId||
      recovery.rescue!==targetDataRoot||recovery.proofHash!==null||!digest(recovery.manifestHash))fail();
  }else{
    targetDataRoot=join(request.projectRoot,`.local/daily-data/classic-rescue-${request.operationId}/data`);
    if(value.phase!=='backup-complete'||value.rescue!==targetDataRoot||value.rescueProofHash!==null||!digest(value.manifestHash))fail();
  }
  if(targetDataRoot===selected.dataDirectory)fail();
  return {sourceRoot:selected.sourceDirectory,sourceDataRoot:selected.dataDirectory,targetDataRoot};
}
async function authority(request:ClassicZCodeRescueRequest){
  await assertStableServiceMaintenanceLease(request.projectRoot,request.lease,request.operationId);
  await assertMacSourceQuiescencePermit(request.permit,{projectRoot:request.projectRoot,
    sourceDataRoot:(await journal(request)).sourceDataRoot,operationId:request.operationId,lease:request.lease});
}
async function validate(state:ProofState,locations:ZCodeRescueLocations){
  if(['sourceRoot','sourceDataRoot','targetDataRoot'].some(key=>locations[key as keyof ZCodeRescueLocations]!==state.locations[key as keyof ZCodeRescueLocations]))fail();
  await authority(state.request);
  const derived=await journal(state.request);
  if(JSON.stringify(derived)!==JSON.stringify(state.locations))fail();
  await unchangedDirectories(state.directories);
  await fileUnchanged(state.source);await fileUnchanged(state.target);
  const registered=await readZCodeDeploymentRegistration(locations.sourceRoot,locations.sourceDataRoot);
  if(registered.prepared||registered.path!==state.source.path||sha(registered.bytes)!==state.source.hash)fail();
  const checked=await fingerprintMaintenanceZCodeSource(locations.sourceRoot,registered.manifest);
  if(!checked.matches||checked.fingerprint!==state.summary.sourceDeploymentFingerprint)fail();
  await absent(join(locations.targetDataRoot,pendingName));
  await unchangedDirectories(state.directories);await fileUnchanged(state.source);await fileUnchanged(state.target);
}

/** Only a fresh, journal-derived rescue can receive this original program
 * input. This does not migrate the Host, login profile, aliases or approvals. */
export async function createClassicZCodeRescueRegistration(rawRequest:ClassicZCodeRescueRequest){
  // Bind every awaited step to the same actual authority, even if an internal
  // caller later mutates its original options object while a check is pending.
  const request=Object.freeze({...rawRequest});
  return withStableServiceMaintenanceLease(request.projectRoot,request.lease,request.operationId,async()=>{
    await authority(request);await inspectZCodeRescueFileHelper();
    const locations=await journal(request);
    const directories=[...await privateChain(request.projectRoot,locations.sourceDataRoot),...await privateChain(request.projectRoot,locations.targetDataRoot)];
    const registration=await readZCodeDeploymentRegistration(locations.sourceRoot,locations.sourceDataRoot);
    const sourcePath=join(locations.sourceDataRoot,registrationName);
    if(registration.prepared||registration.path!==sourcePath||sha(registration.bytes)!==request.expectedRegistrationHash)fail();
    const checked=await fingerprintMaintenanceZCodeSource(locations.sourceRoot,registration.manifest);
    if(!checked.matches||checked.fingerprint!==request.expectedSourceDeploymentFingerprint)fail();
    const targetPath=join(locations.targetDataRoot,registrationName);
    await absent(targetPath);await absent(join(locations.targetDataRoot,pendingName));
    const databasePath=join(locations.targetDataRoot,'data/workbench.sqlite'),database=await lstat(databasePath);
    assertDevicePrivateFile(databasePath,database,Number.MAX_SAFE_INTEGER);
    if(await realpath(databasePath)!==databasePath)fail();
    const source=await readBound(sourcePath,100*1024);
    let targetDirectory:FileHandle|undefined;
    try{
      targetDirectory=await open(locations.targetDataRoot,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
      const pin=directories.find(item=>item.path===locations.targetDataRoot)!.pin;
      if(!sameDirectory(pin,await targetDirectory.stat())||!source.bytes.equals(registration.bytes))fail();
      await unchangedDirectories(directories);await authority(request);
      // The fd-relative native operation cannot follow a later swapped parent
      // into the original directory. No path-based fallback or retry exists.
      await copyZCodeRescueFile(source.fd,targetDirectory);
      await authority(request);
      if(!sameDirectory(pin,await targetDirectory.stat()))fail();
      const target=await readBound(targetPath,100*1024);
      try{
        if(!target.bytes.equals(source.bytes)||!sameFile(source.pin,await source.fd.stat()))fail();
        const summary:ZCodeRescueRegistrationSummary=Object.freeze({sourceRegistrationHash:sha(source.bytes),sourceDeploymentFingerprint:checked.fingerprint,
          installedRegistrationHash:sha(target.bytes),programInputOnly:true as const,executionAuthorized:false as const});
        const state:ProofState={request:{...request},locations,directories,
          source:{path:sourcePath,pin:source.pin,hash:summary.sourceRegistrationHash},
          target:{path:targetPath,pin:target.pin,hash:summary.installedRegistrationHash},summary,active:false,used:false};
        await validate(state,locations);
        const proof:ZCodeRescueRegistrationProof=Object.freeze({kind:'zcode-rescue-registration'});proofs.set(proof,state);
        return {proof,summary};
      }finally{await target.fd.close();}
    }finally{await source.fd.close();await targetDirectory?.close();}
  });
}

/** A genuine process-local proof scopes the entire continuity write under the
 * original lease gate. Copied objects, saved JSON and expired leases cannot use it. */
export async function withZCodeRescueRegistrationProof<T>(proof:ZCodeRescueRegistrationProof,rawLocations:ZCodeRescueLocations,action:()=>Promise<T>):Promise<T>{
  const locations=Object.freeze({...rawLocations});
  const state=proofs.get(proof);if(!state||state.used||state.active||typeof action!=='function')fail();
  return withStableServiceMaintenanceLease(state.request.projectRoot,state.request.lease,state.request.operationId,async()=>{
    if(state.used||state.active)fail();state.used=true;
    await validate(state,locations);state.active=true;
    try{const value=await action();await validate(state,locations);return value;}
    finally{state.active=false;}
  });
}
export async function assertZCodeRescueRegistrationProof(proof:ZCodeRescueRegistrationProof,rawLocations:ZCodeRescueLocations&{registrationHash:string;sourceDeploymentFingerprint:string}):Promise<void>{
  const locations=Object.freeze({...rawLocations});
  const state=proofs.get(proof);
  if(!state?.active||locations.registrationHash!==state.summary.sourceRegistrationHash||locations.sourceDeploymentFingerprint!==state.summary.sourceDeploymentFingerprint)fail();
  await validate(state,locations);
}
