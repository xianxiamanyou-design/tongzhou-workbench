/** Metadata summaries never authorize maintenance. The separate source permit
 * below is live, process-local authority bound to a real lease and fence; it
 * does not open the production adoption gate or broaden launcher coverage. */
import {constants} from 'node:fs';
import {lstat,open,realpath} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {dirname,isAbsolute,join,resolve,sep} from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {assertStableServiceMaintenanceLease} from '../stable-service-lease.mjs';
import {inspectStableServicePredecessor} from '../resolve-stable-service.mjs';
import {assertFenceOwned,inspectStableServiceFence} from './stable-service-fence.mjs';
import {verifyPinnedRuntime} from './manifest.mjs';

const boundaries=new WeakMap(),preparations=new WeakMap(),permits=new WeakMap(),recoveryAttempts=new WeakSet();
const format='tongzhou-mac-process-metadata';
const scope='reviewed-fixed-node-macos-launchers-only';
const limitation='Other interpreters and detached children without an attributable parent or protected-root reference are not proven by this observation.';
const absolute=value=>typeof value==='string'&&value.length>1&&isAbsolute(value)&&resolve(value)===value&&!/[\x00-\x1f\x7f]/.test(value)&&!value.endsWith(sep);
const number=value=>Number.isSafeInteger(value)&&value>=0;
const pid=value=>number(value)&&value>0&&value<=2147483647;
const decimal=value=>typeof value==='string'&&/^(0|[1-9][0-9]{0,19})$/.test(value);
const exact=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
const same=(a,b)=>['dev','ino','size','mode','uid','gid','nlink','mtimeNs','ctimeNs'].every(key=>a[key]===b[key]);
const fail=()=>{throw Error('Mac进程停稳边界无法准确核对；未继续维护或启动任务');};
const result=(state,reason,counts={observed:0,protected:0,ambiguous:0})=>({state,reason,counts,scope,limitation});
const helperPins={
  // Universal publisher-compiled, reviewed libproc helper. Static x64 presence
  // is not an Intel execution test. Caller hashes are never authority.
  // C47 historical only: 67600B / 8455726e2b6fff09df6cdfbcf58d88113172b53041994af67c3e174c491c41c3.
  // Its schema1 observations are not authorized as schema2 or carried forward.
  'darwin-arm64':{bytes:67664,sha256:'0dad65a80c400875df08c14aa27b4fc4899521315d7b75b0bdf5d495a765efbe'},
  'darwin-x64':{bytes:67664,sha256:'0dad65a80c400875df08c14aa27b4fc4899521315d7b75b0bdf5d495a765efbe'},
};
// C47 historical C pin: d4fea15f3bccedd02f4743c3406aca393706a0b1b52a616f7c396eb7f9934dfc.
const helperSourceSha256='7672ad79d6836bce060e72378a112a1ce305963f69e1f48a1b8eef4f561d7a4c';
const helperSourcePath=join(dirname(fileURLToPath(import.meta.url)),'mac','process-quiescence.c');
const defaultSourceHelper=Object.freeze({helperPath:join(dirname(helperSourcePath),'process-quiescence-helper.bin'),helperSha256:helperPins['darwin-arm64'].sha256});
export class MacSourceQuiescenceError extends Error {
  constructor(reason){super('本机原资料停稳许可无法安全核实；未继续备份、发布或重试');this.name='MacSourceQuiescenceError';this.code='ERR_MAC_SOURCE_QUIESCENCE';this.reason=reason;}
}
const refuse=reason=>{throw new MacSourceQuiescenceError(reason);};
async function parents(path) {
  for(let at=path;;at=dirname(at)) {
    const info=await lstat(at);
    if(!info.isDirectory()||info.isSymbolicLink()||await realpath(at)!==at)fail();
    if(dirname(at)===at)break;
  }
}
async function bind(path,directory) {
  if(!absolute(path))fail();await parents(directory?path:dirname(path));
  const stat=await lstat(path,{bigint:true});
  if(stat.isSymbolicLink()||(directory?!stat.isDirectory():!stat.isFile())||stat.uid!==BigInt(process.getuid())||stat.mode&0o022n||!directory&&stat.nlink!==1n||await realpath(path)!==path)fail();
  return {path,stat,dev:stat.dev.toString(),ino:stat.ino.toString()};
}
/** Capture exact root inode identities BEFORE applying directory fences. A
 * later rename can then still be detected through the kernel cwd vnode. */
export async function captureMacProcessQuiescenceBoundary({protectedRoots,runtimes}) {
  if(process.platform!=='darwin'||process.getuid()!==process.geteuid()||!Array.isArray(protectedRoots)||!protectedRoots.length||protectedRoots.length>24||
    !Array.isArray(runtimes)||!runtimes.length||runtimes.length>23||new Set(protectedRoots).size!==protectedRoots.length||new Set(runtimes).size!==runtimes.length)fail();
  const roots=[],programs=[];
  for(const path of protectedRoots)roots.push(await bind(path,true));
  for(const path of new Set([...runtimes,process.execPath])) {
    const runtime=await bind(path,false);if(!(runtime.stat.mode&0o100n))fail();programs.push(runtime);
  }
  const boundary=Object.freeze({kind:'mac-process-quiescence-boundary'});
  boundaries.set(boundary,{roots,programs,ownerUid:process.getuid(),checkerPid:process.pid});return boundary;
}
function processRecord(value,expected) {
  const keys=['pid','ppid','pgid','uid','ruid','startSeconds','startMicros','kernelState','identitySource','metadataComplete','identityStable','fdComplete','rootHits','runtimeHits','fdRootHits'];
  if(!exact(value,keys)||!pid(value.pid)||![value.ppid,value.pgid,value.uid,value.ruid,value.startMicros].every(number)||!decimal(value.startSeconds)||value.startMicros>=1e6||
    !['live','zombie','unknown'].includes(value.kernelState)||!['libproc','sysctl-zombie','unavailable'].includes(value.identitySource)||
    !['metadataComplete','identityStable','fdComplete'].every(key=>typeof value[key]==='boolean'))return false;
  for(const [key,limit] of [['rootHits',expected.rootCount],['runtimeHits',expected.runtimeCount],['fdRootHits',expected.rootCount]])
    if(!Array.isArray(value[key])||value[key].length>limit||new Set(value[key]).size!==value[key].length||value[key].some(index=>!number(index)||index>=limit))return false;
  return true;
}
const identity=p=>`${p.pid}:${p.uid}:${p.ruid}:${p.startSeconds}:${p.startMicros}`;
const owned=(p,ownerUid)=>p.uid===ownerUid||p.ruid===ownerUid;
const live=p=>p.kernelState==='live'&&p.identitySource==='libproc';
const zombie=p=>p.kernelState==='zombie'&&p.identitySource==='sysctl-zombie'&&p.identityStable&&!p.metadataComplete&&!p.fdComplete&&p.startSeconds!=='0'&&!p.runtimeHits.length;
const sameZombie=(a,b)=>!!a&&!!b&&zombie(a)&&zombie(b)&&['pid','ppid','pgid','uid','ruid','startSeconds','startMicros','kernelState','identitySource'].every(key=>a[key]===b[key]);
/** Pure fixture/core classification. Its return value is NOT a transferable
 * permission, and observe() never accepts supplied evidence or ignore lists. */
export function classifyMacProcessQuiescenceEvidence(evidence,expected) {
  if(!exact(expected,['ownerUid','observerPid','checkerPid','rootCount','runtimeCount'])||!number(expected.ownerUid)||!pid(expected.observerPid)||!pid(expected.checkerPid)||expected.observerPid===expected.checkerPid||
    !number(expected.rootCount)||expected.rootCount<1||expected.rootCount>24||!number(expected.runtimeCount)||expected.runtimeCount<1||expected.runtimeCount>24||
    !exact(evidence,['format','schemaVersion','ownerUid','observerPid','checkerPid','rootCount','runtimeCount','samples'])||evidence.format!==format||evidence.schemaVersion!==2||
    Object.keys(expected).some(key=>expected[key]!==evidence[key])||!Array.isArray(evidence.samples)||evidence.samples.length!==2)return result('unknown','invalid-observation');
  const samples=evidence.samples;
  if(samples.some(sample=>!exact(sample,['enumerationComplete','processes'])||typeof sample.enumerationComplete!=='boolean'||!Array.isArray(sample.processes)||sample.processes.length>16384||
    new Set(sample.processes.map(p=>p?.pid)).size!==sample.processes.length||sample.processes.some(p=>!processRecord(p,expected))))return result('unknown','invalid-observation');
  const maps=samples.map(sample=>new Map(sample.processes.map(p=>[p.pid,p])));
  const ignored=new Set();
  for(const role of ['checkerPid','observerPid']) {
    const pair=maps.map(map=>map.get(expected[role]));
    if(pair.some(p=>!p||!live(p)||!p.metadataComplete||!p.identityStable||!p.fdComplete||p.uid!==expected.ownerUid||p.ruid!==expected.ownerUid||p.startSeconds==='0')||identity(pair[0])!==identity(pair[1])||
      role==='checkerPid'&&pair.some(p=>!p.runtimeHits.length)||role==='observerPid'&&pair.some(p=>p.ppid!==expected.checkerPid))return result('unknown','observer-identity-unproven');
    ignored.add(identity(pair[0]));
  }
  const all=samples.flatMap(sample=>sample.processes),protectedIds=new Set(),ambiguousIds=new Set();
  for(const p of all) if(!ignored.has(identity(p))&&(p.rootHits.length||p.fdRootHits.length))protectedIds.add(identity(p));
  // An exact observed parent relation is positive evidence even when a child
  // changes cwd/executable. It never excludes an otherwise ambiguous process.
  for(let changed=true;changed;) {
    changed=false;
    for(const map of maps)for(const p of map.values())if(!ignored.has(identity(p))&&!protectedIds.has(identity(p))) {
      const parent=map.get(p.ppid);
      if(parent&&protectedIds.has(identity(parent))){protectedIds.add(identity(p));changed=true;}
    }
  }
  for(const p of all)if(!ignored.has(identity(p))) {
    // A kernel-confirmed zombie cannot execute. It is not complete libproc
    // metadata: accept only the same full dead identity in BOTH samples. Root
    // and FD hits (including descendants) above remain positive busy evidence.
    const stableZombie=owned(p,expected.ownerUid)&&sameZombie(maps[0].get(p.pid),maps[1].get(p.pid));
    if(!stableZombie&&(!live(p)||p.runtimeHits.length||!p.metadataComplete||!p.identityStable||!p.fdComplete||!owned(p,expected.ownerUid)||p.startSeconds==='0'))ambiguousIds.add(identity(p));
  }
  const counts={observed:new Set(all.map(identity)).size,protected:protectedIds.size,ambiguous:ambiguousIds.size};
  if(protectedIds.size)return result('blocked','protected-process-observed',counts);
  if(samples.some(sample=>!sample.enumerationComplete))return result('unknown','incomplete-enumeration',counts);
  if(ambiguousIds.size)return result('unknown','unattributed-runtime-or-incomplete-metadata',counts);
  for(const [processId,a] of maps[0]) {
    const b=maps[1].get(processId);
    if(b&&identity(a)!==identity(b))return result('unknown','process-identity-changed',counts);
  }
  return result('permit','reviewed-processes-quiescent',counts);
}
async function checkHelper(path,expected) {
  if(typeof expected!=='string'||!/^[a-f0-9]{64}$/.test(expected))fail();
  const bound=await bind(path,false);if(!(bound.stat.mode&0o100n)||bound.stat.size>4n*1024n*1024n)fail();
  const fd=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try {
    if(!same(bound.stat,await fd.stat({bigint:true})))fail();
    const bytes=await fd.readFile();
    if(createHash('sha256').update(bytes).digest('hex')!==expected||!same(bound.stat,await fd.stat({bigint:true}))||!same(bound.stat,await lstat(path,{bigint:true})))fail();
  }finally{await fd.close();}
  return bound;
}
async function rootsUnchanged(roots) {
  try {
    for(const root of roots) {
      await parents(root.path);const current=await lstat(root.path,{bigint:true});
      // Directory entries/mtime change when the caller creates its fences;
      // inode, owner and permissions must still describe the captured root.
      if(!current.isDirectory()||current.isSymbolicLink()||['dev','ino','mode','uid','gid'].some(key=>current[key]!==root.stat[key]))return false;
    }
    return true;
  }catch{return false;}
}
async function collect(helper,args) {
  return new Promise(accept=>{
    let child,out='',size=0,overflow=false,settled=false;
    const finish=value=>{if(settled)return;settled=true;clearTimeout(timer);accept(value);};
    const timer=setTimeout(()=>finish({error:'observer-timeout',pid:child?.pid}),5000);
    try{child=spawn(helper,args,{cwd:dirname(helper),shell:false,stdio:['ignore','pipe','pipe'],env:{PATH:'/usr/bin:/bin',LANG:'C'}});}
    catch{finish({error:'observer-spawn-failed'});return;}
    child.stdout.on('data',bytes=>{size+=bytes.length;if(size<=4*1024*1024&&!overflow)out+=bytes.toString('utf8');else{overflow=true;out='';}});
    // Drain but never retain diagnostic content from the native helper.
    child.stderr.on('data',()=>{});
    child.once('error',()=>finish({error:'observer-spawn-failed',pid:child.pid}));
    child.once('close',(code,signal)=>finish(code===0&&!signal&&!overflow?{out,pid:child.pid}:{error:overflow?'observer-output-limit':'observer-exit-unproven',pid:child.pid}));
    // A timeout/pipe failure never signals, retries, or assumes the child exited.
  });
}
/** Fresh one-shot read. The caller must keep and revalidate its own fences and
 * leases around this read and every protected operation. No state is changed. */
export async function observeMacProcessQuiescence(boundary,{helperPath,helperSha256}) {
  const state=boundaries.get(boundary);
  if(!state||process.platform!=='darwin'||state.ownerUid!==process.getuid()||state.checkerPid!==process.pid)return result('unknown','boundary-unavailable');
  let helper;
  try {
    helper=await checkHelper(helperPath,helperSha256);
    for(const runtime of state.programs)if(!same(runtime.stat,await lstat(runtime.path,{bigint:true})))return result('unknown','runtime-identity-changed');
  }catch{return result('unknown','helper-or-runtime-unverified');}
  const rootsBefore=await rootsUnchanged(state.roots),args=[];
  for(const [flag,items] of [['--root',state.roots],['--runtime',state.programs]])for(const item of items)args.push(flag,item.path,item.dev,item.ino);
  const collected=await collect(helperPath,args);
  if(collected.error)return {...result('unknown',collected.error),observerPid:collected.pid??null};
  try {
    if(!same(helper.stat,await lstat(helperPath,{bigint:true})))return result('unknown','helper-identity-changed');
    for(const runtime of state.programs)if(!same(runtime.stat,await lstat(runtime.path,{bigint:true})))return result('unknown','runtime-identity-changed');
    let evidence;try{evidence=JSON.parse(collected.out);}catch{return result('unknown','invalid-observation');}
    const classified=classifyMacProcessQuiescenceEvidence(evidence,{ownerUid:state.ownerUid,checkerPid:process.pid,observerPid:collected.pid,rootCount:state.roots.length,runtimeCount:state.programs.length});
    // A renamed old cwd remains useful positive busy evidence. An empty but
    // replaced/missing root, however, must never make a permit look valid.
    if(classified.state==='blocked')return classified;
    if(!rootsBefore||!await rootsUnchanged(state.roots))return result('unknown','root-identity-changed',classified.counts);
    // Retain only actual kernel identities in this module, never in a receipt.
    // A prepared source permit takes its own copy immediately after this read.
    if(classified.state==='permit')state.lastObservation=evidence.samples.map(sample=>sample.processes.map(identity));
    return classified;
  }catch{return result('unknown','observation-revalidation-failed');}
}

async function pinnedSourceHelper(helper) {
  if(!exact(helper,['helperPath','helperSha256']))refuse('helper-unverified');
  const pin=helperPins[`${process.platform}-${process.arch}`];
  if(!pin||helper.helperSha256!==pin.sha256)refuse('helper-unverified');
  const executable=await checkHelper(helper.helperPath,pin.sha256);
  if(executable.stat.size!==BigInt(pin.bytes))refuse('helper-unverified');
  const source=await bind(helperSourcePath,false),fd=await open(helperSourcePath,constants.O_RDONLY|constants.O_NOFOLLOW);
  try {
    if(!same(source.stat,await fd.stat({bigint:true})))refuse('helper-source-changed');
    const bytes=await fd.readFile();
    if(bytes.length>64*1024||createHash('sha256').update(bytes).digest('hex')!==helperSourceSha256||
      !same(source.stat,await fd.stat({bigint:true}))||!same(source.stat,await lstat(helperSourcePath,{bigint:true})))refuse('helper-source-changed');
  }finally{await fd.close();}
  return {helperPath:helper.helperPath,helperSha256:helper.helperSha256,stat:executable.stat,sourceStat:source.stat};
}
async function maintenance(state,lease) {
  if(lease!==state.lease)refuse('maintenance-lease-mismatch');
  await assertStableServiceMaintenanceLease(state.projectRoot,lease,state.operationId);
  const record=lease.lease;
  if(record.purpose!=='adopt'||record.phase!=='held'||record.childPid!==null||record.ownerPid!==process.pid||record.leaseId!==state.leaseId||lease.leaseHash!==state.leaseHash)refuse('maintenance-lease-changed');
}
async function exactHelper(state) {
  const helper=await pinnedSourceHelper({helperPath:state.helper.helperPath,helperSha256:state.helper.helperSha256});
  if(!same(helper.stat,state.helper.stat)||!same(helper.sourceStat,state.helper.sourceStat))refuse('helper-identity-changed');
}
async function freshObservation(state) {
  await maintenance(state,state.lease);await exactHelper(state);
  const observed=await observeMacProcessQuiescence(state.boundary,{helperPath:state.helper.helperPath,helperSha256:state.helper.helperSha256});
  if(observed.state!=='permit')refuse(observed.reason);
  await exactHelper(state);await maintenance(state,state.lease);
}
const sourceSpec=state=>({projectRoot:state.projectRoot,protectedRoot:state.sourceDataRoot,operationId:state.operationId,targetRoot:null,purpose:'source-data'});
async function fenceAbsent(state) {
  const inspection=await inspectStableServiceFence(sourceSpec(state));
  if(inspection.state!=='absent')refuse('source-fence-already-present');
}
/** Only a genuinely idle, unfenced predecessor may prepare a new permission.
 * Recovery of a saved boundary/receipt is intentionally not this protocol. */
export async function prepareMacSourceQuiescence(options) {
  if(!exact(options,['projectRoot','sourceDataRoot','operationId','lease','protectedRoots','runtimes',...(Object.hasOwn(options??{},'helper')?['helper']:[])])||
    !absolute(options.projectRoot)||!absolute(options.sourceDataRoot)||typeof options.operationId!=='string')refuse('preparation-invalid');
  const {projectRoot,sourceDataRoot,operationId,lease}=options;
  await assertStableServiceMaintenanceLease(projectRoot,lease,operationId);
  if(lease.lease.purpose!=='adopt')refuse('maintenance-lease-mismatch');
  const state={projectRoot,sourceDataRoot,operationId,lease,leaseId:lease.lease.leaseId,leaseHash:lease.leaseHash};
  await maintenance(state,lease);await fenceAbsent(state);
  const selected=await inspectStableServicePredecessor(projectRoot,undefined,operationId);
  if(selected.dataDirectory!==sourceDataRoot||!Array.isArray(options.protectedRoots)||
    [projectRoot,selected.sourceDirectory,sourceDataRoot].some(root=>!options.protectedRoots.includes(root))||
    !Array.isArray(options.runtimes)||!options.runtimes.includes(process.execPath))refuse('source-boundary-incomplete');
  await verifyPinnedRuntime(process.execPath,`${process.platform}-${process.arch}`);
  state.helper=await pinnedSourceHelper(options.helper??defaultSourceHelper);
  state.boundary=await captureMacProcessQuiescenceBoundary({protectedRoots:options.protectedRoots,runtimes:options.runtimes});
  await freshObservation(state);await fenceAbsent(state);
  const latest=await inspectStableServicePredecessor(projectRoot,selected.selectorHash,operationId);
  if(latest.sourceDirectory!==selected.sourceDirectory||latest.dataDirectory!==sourceDataRoot||latest.dependencyHash!==selected.dependencyHash)refuse('source-selection-changed');
  await maintenance(state,lease);await exactHelper(state);
  const bound=boundaries.get(state.boundary);
  if(!bound?.lastObservation)refuse('pre-fence-observation-unavailable');
  preparations.set(state.boundary,{...state,preFenceIdentities:bound.lastObservation.map(sample=>[...sample]),selectorHash:selected.selectorHash,issued:false,inflight:false});
  return state.boundary;
}
async function fencedObservation(state) {
  await maintenance(state,state.lease);await assertFenceOwned(state.fenceCapability,state.fenceSpec);
  const fence=await inspectStableServiceFence(state.fenceSpec);
  if(fence.state!=='present'||fence.descriptor.receipt.selectorHash!==state.selectorHash)refuse('source-selection-changed');
  await freshObservation(state);
  await assertFenceOwned(state.fenceCapability,state.fenceSpec);await maintenance(state,state.lease);
}
export async function issueMacSourceQuiescencePermit(options) {
  if(!exact(options,['boundary','fenceCapability','fenceSpec','lease',...(Object.hasOwn(options??{},'helper')?['helper']:[])]))refuse('permit-request-invalid');
  const prepared=preparations.get(options.boundary);
  if(!prepared||prepared.inflight||prepared.issued)refuse('prepared-boundary-unavailable');
  // One attempt only. An uncertain native read cannot be resumed by reusing
  // the old before-fence observation or a recovered directory receipt.
  prepared.inflight=true;prepared.issued=true;
  try {
    const expected=sourceSpec(prepared),helper=options.helper??defaultSourceHelper;
    if(!exact(options.fenceSpec,Object.keys(expected))||Object.keys(expected).some(key=>expected[key]!==options.fenceSpec[key])||
      options.lease!==prepared.lease||!exact(helper,['helperPath','helperSha256'])||
      helper.helperPath!==prepared.helper.helperPath||helper.helperSha256!==prepared.helper.helperSha256)refuse('permit-binding-mismatch');
    const state={...prepared,fenceCapability:options.fenceCapability,fenceSpec:Object.freeze({...expected}),inflight:false};
    await fencedObservation(state);
    const permit=Object.freeze(Object.create(null));permits.set(permit,state);return permit;
  }finally{prepared.inflight=false;}
}
/** An explicit new rescue operation may observe an already recovered permanent
 * source fence. This never reconstructs a before-fence preparation or reuses
 * saved process evidence; one actual recovered capability grants one attempt. */
export async function recoverMacSourceQuiescencePermit(options) {
  const keys=['projectRoot','sourceDataRoot','operationId','lease','protectedRoots','runtimes','fenceCapability','fenceSpec'];
  if(!exact(options,[...keys,...(Object.hasOwn(options??{},'helper')?['helper']:[])])||
    !absolute(options.projectRoot)||!absolute(options.sourceDataRoot)||typeof options.operationId!=='string'||
    !Array.isArray(options.protectedRoots)||!Array.isArray(options.runtimes)||!options.fenceCapability||typeof options.fenceCapability!=='object')refuse('recovery-request-invalid');
  const request={...options,protectedRoots:[...options.protectedRoots],runtimes:[...options.runtimes],fenceSpec:Object.freeze({...options.fenceSpec}),
    ...(options.helper===undefined?{}:{helper:Object.freeze({...options.helper})})};
  const expected=sourceSpec(request);
  if(!exact(request.fenceSpec,Object.keys(expected))||Object.keys(expected).some(key=>request.fenceSpec[key]!==expected[key]))refuse('permit-binding-mismatch');
  if(recoveryAttempts.has(request.fenceCapability))refuse('recovered-capability-unavailable');
  recoveryAttempts.add(request.fenceCapability);
  const {projectRoot,sourceDataRoot,operationId,lease}=request;
  await assertStableServiceMaintenanceLease(projectRoot,lease,operationId);
  const state={projectRoot,sourceDataRoot,operationId,lease,leaseId:lease.lease.leaseId,leaseHash:lease.leaseHash,
    fenceCapability:request.fenceCapability,fenceSpec:Object.freeze(expected),inflight:false};
  await maintenance(state,lease);await assertFenceOwned(state.fenceCapability,state.fenceSpec);
  const fence=await inspectStableServiceFence(state.fenceSpec),holder=fence.state==='present'?fence.descriptor.holder:null;
  if(!holder||holder.leaseId!==state.leaseId||holder.leaseHash!==state.leaseHash||holder.ownerPid!==process.pid||holder.operationId!==operationId||
    fence.descriptor.receipt.sourceLeaseId===state.leaseId||fence.descriptor.receipt.targetRoot!==null)refuse('recovered-fence-required');
  const selected=await inspectStableServicePredecessor(projectRoot,fence.descriptor.receipt.selectorHash,operationId);
  if(selected.dataDirectory!==sourceDataRoot||[projectRoot,selected.sourceDirectory,sourceDataRoot].some(root=>!request.protectedRoots.includes(root))||
    !request.runtimes.includes(process.execPath))refuse('source-boundary-incomplete');
  await verifyPinnedRuntime(process.execPath,`${process.platform}-${process.arch}`);
  state.selectorHash=selected.selectorHash;state.helper=await pinnedSourceHelper(request.helper??defaultSourceHelper);
  state.boundary=await captureMacProcessQuiescenceBoundary({protectedRoots:request.protectedRoots,runtimes:request.runtimes});
  await fencedObservation(state);
  const latest=await inspectStableServicePredecessor(projectRoot,selected.selectorHash,operationId);
  if(latest.sourceDirectory!==selected.sourceDirectory||latest.dataDirectory!==sourceDataRoot||latest.sourceHash!==selected.sourceHash||
    latest.dependencyHash!==selected.dependencyHash)refuse('source-selection-changed');
  await assertFenceOwned(state.fenceCapability,state.fenceSpec);await maintenance(state,lease);await exactHelper(state);
  const permit=Object.freeze(Object.create(null));permits.set(permit,state);return permit;
}
export async function assertMacSourceQuiescencePermit(permit,expected) {
  const state=permits.get(permit);
  if(!state||state.invalidated||state.inflight||!exact(expected,['projectRoot','sourceDataRoot','operationId','lease'])||
    ['projectRoot','sourceDataRoot','operationId','lease'].some(key=>expected[key]!==state[key]))refuse('permit-unavailable-or-mismatched');
  state.inflight=true;
  try {await fencedObservation(state);}catch(error){state.invalidated=true;throw error;}finally{state.inflight=false;}
}
