/** Maintenance directory fences only. Ownership is not process quiescence or
 * permission to read/copy a database; those require a separate native permit.
 * Retirement is deliberately unsupported until a safe protocol is verified;
 * a caller must preserve the fence and stop adoption when release rejects. */
import {constants} from 'node:fs';
import {lstat,mkdir,open,readdir,realpath,rename,rmdir,unlink} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import {dirname,isAbsolute,join,relative,resolve,sep} from 'node:path';
import {assertStableServiceMaintenanceLease,inspectStableServiceLease} from '../stable-service-lease.mjs';
import {inspectStableServicePredecessor} from '../resolve-stable-service.mjs';

const capabilities=new WeakMap(),reserved=new Set();
const purposes=['source-data','target-prior-data','candidate-data','target-lifecycle'];
const specKeys=['operationId','projectRoot','targetRoot','protectedRoot','purpose'];
const receiptName='fence.json',holderName='holder.json',guardName='recovery.lock';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const uuid=value=>typeof value==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
const digest=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const absolute=value=>typeof value==='string'&&isAbsolute(value)&&resolve(value)===value&&!/[\x00-\x1f\x7f]/.test(value);
const pid=value=>Number.isSafeInteger(value)&&value>0&&value<=2147483647;
const exact=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
const canonical=value=>value&&typeof value==='object'?Array.isArray(value)?value.map(canonical):Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;
const equal=(a,b)=>JSON.stringify(canonical(a))===JSON.stringify(canonical(b));
const sameFile=(a,b)=>['dev','ino','size','mode','nlink','uid','gid','mtimeMs','ctimeMs'].every(key=>a[key]===b[key]);
export const stableServiceFenceFailure='维护围栏身份或状态无法安全核实；原锁及数据均已保留，未清理未知围栏';
export const stableServiceFenceRetirementUnavailable='当前维护围栏尚不支持安全退役；围栏与证据均保留，不能继续接续或激活';
export class StableServiceFenceRetirementUnsupportedError extends Error {
  constructor(){super(stableServiceFenceRetirementUnavailable);this.name='StableServiceFenceRetirementUnsupportedError';this.code='ERR_STABLE_SERVICE_FENCE_RETIREMENT_UNSUPPORTED';}
}
const fail=()=>{throw Error(stableServiceFenceFailure);};
const freeze=value=>{if(value&&typeof value==='object'){for(const child of Object.values(value))freeze(child);Object.freeze(value);}return value;};
function spec(raw) {
  if(!exact(raw,specKeys)||!uuid(raw.operationId)||!purposes.includes(raw.purpose)||![raw.projectRoot,raw.protectedRoot].every(absolute)||
    !(raw.purpose==='source-data'&&raw.targetRoot===null)&&!absolute(raw.targetRoot))fail();
  const value=Object.fromEntries(specKeys.map(key=>[key,raw[key]])),nested=(a,b)=>{const rel=relative(a,b);return rel===''||!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith(`..${sep}`);};
  if(value.targetRoot!==null&&(nested(value.projectRoot,value.targetRoot)||nested(value.targetRoot,value.projectRoot)))fail();
  if(value.purpose==='target-lifecycle') {if(value.protectedRoot!==value.targetRoot)fail();}
  else if(value.purpose!=='source-data') {
    const rel=relative(join(value.targetRoot,'data'),value.protectedRoot);if(!uuid(rel)||join(value.targetRoot,'data',rel)!==value.protectedRoot)fail();
  }else {
    const rel=relative(value.projectRoot,value.protectedRoot).split(sep).join('/');
    if(!/^\.local\/daily-data\/[A-Za-z0-9][A-Za-z0-9._-]{0,100}\/data$/.test(rel))fail();
  }
  return value;
}
const fencePath=value=>join(value.protectedRoot,value.purpose==='target-lifecycle'?'lifecycle.lock':'server.lock');
const metadataRoot=value=>value.purpose==='source-data'?join(value.projectRoot,'.local'):join(value.targetRoot,'adoptions',value.operationId);
const bucketPath=(value,id)=>join(metadataRoot(value),'fence-retired-'+id);
async function directory(path,privatePath=true) {
  if(!absolute(path)||process.platform==='win32')fail();
  let selected;
  for(let at=path;;at=dirname(at)) {
    const info=await lstat(at);if(!info.isDirectory()||info.isSymbolicLink()||await realpath(at)!==at)fail();
    if(at===path&&(info.uid!==process.getuid?.()||info.mode&(privatePath?0o077:0o022)))fail();
    if(at===path)selected=info;if(dirname(at)===at)return selected;
  }
}
// Creating/retiring a fence changes its parents' mtime, size and nlink. Pin only
// the directory identity and ownership/mode, which those operations preserve.
const rootIdentity=info=>({dev:String(info.dev),ino:String(info.ino),birthtime:String(info.birthtimeMs),uid:info.uid,mode:info.mode});
async function locations(value,expected) {
  await directory(value.projectRoot,false);
  // A classic source-only operation has no managed installation to inspect.
  if(value.targetRoot!==null)await directory(value.targetRoot);
  const protectedInfo=await directory(value.protectedRoot),meta=await directory(metadataRoot(value));
  if(protectedInfo.dev!==meta.dev)fail();
  const current={protectedRootIdentity:rootIdentity(protectedInfo),metadataRootIdentity:rootIdentity(meta)};
  if(expected&&(!equal(current.protectedRootIdentity,expected.protectedRootIdentity)||!equal(current.metadataRootIdentity,expected.metadataRootIdentity)))fail();
  return current;
}
async function sync(path){const fd=await open(path,constants.O_RDONLY);try{await fd.sync();}finally{await fd.close();}}
async function json(path,optional=false) {
  let before;try{before=await lstat(path);}catch(error){if(optional&&error.code==='ENOENT')return;throw error;}
  if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1||before.uid!==process.getuid?.()||before.mode&0o077||before.size>4096)fail();
  const input=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try {
    if(!sameFile(before,await input.stat()))fail();const bytes=await input.readFile();
    if(bytes.length>4096||!sameFile(before,await input.stat())||!sameFile(before,await lstat(path)))fail();
    let value;try{value=JSON.parse(bytes.toString('utf8'));}catch{fail();}return {value,hash:sha(bytes),stat:before};
  }finally{await input.close();}
}
async function writeNew(path,value) {
  const bytes=Buffer.from(JSON.stringify(value)+'\n');if(bytes.length>4096)fail();const fd=await open(path,'wx',0o600);
  try{await fd.writeFile(bytes);await fd.sync();}finally{await fd.close();}
  await sync(dirname(path));return json(path);
}
const identity=info=>({directoryDev:String(info.dev),directoryIno:String(info.ino),directoryBirthtime: String(info.birthtimeMs)});
const validRootIdentity=value=>exact(value,['dev','ino','birthtime','uid','mode'])&&['dev','ino','birthtime'].every(key=>typeof value[key]==='string'&&/^[0-9]+(?:\.[0-9]+)?$/.test(value[key]))&&
  Number.isSafeInteger(value.uid)&&value.uid>=0&&Number.isSafeInteger(value.mode)&&value.mode>=0;
function receipt(raw) {
  const keys=['format','schemaVersion',...specKeys,'fenceId','sourceLeaseId','sourceLeaseHash','selectorHash','ownerPid','ownerUid','createdAt','directoryDev','directoryIno','directoryBirthtime','protectedRootIdentity','metadataRootIdentity'];
  if(!exact(raw,keys)||raw.format!=='tongzhou-stable-service-fence'||raw.schemaVersion!==1||!uuid(raw.fenceId)||!uuid(raw.sourceLeaseId)||!digest(raw.sourceLeaseHash)||
    !(raw.selectorHash===null||digest(raw.selectorHash))||!pid(raw.ownerPid)||raw.ownerUid!==process.getuid?.()||
    !validRootIdentity(raw.protectedRootIdentity)||!validRootIdentity(raw.metadataRootIdentity)||
    !['directoryDev','directoryIno','directoryBirthtime'].every(key=>typeof raw[key]==='string'&&/^[0-9]+(?:\.[0-9]+)?$/.test(raw[key]))||typeof raw.createdAt!=='string'||!Number.isFinite(Date.parse(raw.createdAt)))fail();
  spec(Object.fromEntries(specKeys.map(key=>[key,raw[key]])));if((raw.purpose==='source-data')!==(raw.selectorHash!==null))fail();return raw;
}
function holder(raw,source) {
  if(!exact(raw,['format','schemaVersion','fenceId','operationId','receiptHash','leaseId','leaseHash','ownerPid','ownerUid','createdAt'])||raw.format!=='tongzhou-stable-service-fence-holder'||raw.schemaVersion!==1||
    raw.fenceId!==source.value.fenceId||raw.operationId!==source.value.operationId||raw.receiptHash!==source.hash||!uuid(raw.leaseId)||!digest(raw.leaseHash)||!pid(raw.ownerPid)||raw.ownerUid!==process.getuid?.()||
    typeof raw.createdAt!=='string'||!Number.isFinite(Date.parse(raw.createdAt)))fail();return raw;
}
function descriptor(raw) {
  if(!exact(raw,['receipt','receiptHash','holder','holderHash'])||!digest(raw.receiptHash)||!(raw.holderHash===null||digest(raw.holderHash)))fail();
  const original=receipt(raw.receipt);if(raw.holder===null){if(raw.holderHash!==null)fail();}else{if(raw.holderHash===null)fail();holder(raw.holder,{value:original,hash:raw.receiptHash});}
  return raw;
}
function matchesSpec(original,value){if(specKeys.some(key=>original[key]!==value[key]))fail();}
async function snapshot(path,value,allowGuard=false) {
  const before=await directory(path),names=(await readdir(path)).sort(),allowed=[receiptName,holderName,...(allowGuard?[guardName]:[])];
  if(names.some(name=>!allowed.includes(name))||!names.includes(receiptName))fail();
  const original=await json(join(path,receiptName)),parsed=receipt(original.value);matchesSpec(parsed,value);
  await locations(value,parsed);
  if(!equal(identity(before),Object.fromEntries(Object.keys(identity(before)).map(key=>[key,parsed[key]]))))fail();
  const claimed=await json(join(path,holderName),true);if(claimed)holder(claimed.value,original);
  const after=await lstat(path);if(!sameFile(before,after))fail();
  await locations(value,parsed);
  return freeze({receipt:parsed,receiptHash:original.hash,holder:claimed?.value??null,holderHash:claimed?.hash??null});
}
async function leaseOwned(value,lease) {
  await assertStableServiceMaintenanceLease(value.projectRoot,lease,value.operationId);
  const actual=await inspectStableServiceLease(value.projectRoot);
  if(!('lease'in actual)||actual.state!=='held'||actual.lease.purpose!=='adopt'||actual.lease.operationId!==value.operationId||actual.lease.ownerPid!==process.pid||actual.lease.projectRoot!==value.projectRoot||
    actual.lease.phase!=='held'||actual.lease.childPid!==null||actual.lease.leaseId!==lease.lease.leaseId||actual.leaseHash!==lease.leaseHash)fail();
  return {leaseId:actual.lease.leaseId,leaseHash:actual.leaseHash};
}
async function sourceSelected(value,selectorHash) {
  if(value.purpose!=='source-data')return null;
  const selected=await inspectStableServicePredecessor(value.projectRoot,selectorHash??undefined,value.operationId);
  if(selected.dataDirectory!==value.protectedRoot)fail();return selected.selectorHash;
}
function stateOf(processId){try{process.kill(processId,0);return 'present';}catch(error){return error.code==='ESRCH'?'exited':'unknown';}}
const reserve=path=>{if(reserved.has(path))fail();reserved.add(path);};
function mint(value,evidence,lease) {
  const capability=Object.freeze(Object.create(null)),state={value,evidence,lease,path:fencePath(value),inflight:false,releaseAttempted:false};capabilities.set(capability,state);
  return Object.freeze({state:'held',capability,descriptor:evidence});
}
async function owned(state,release=false) {
  if(!state||state.inflight&&!release||state.releaseAttempted&&!release)fail();
  await locations(state.value,state.evidence.receipt);await leaseOwned(state.value,state.lease);
  const current=await snapshot(state.path,state.value);if(!equal(current,state.evidence))fail();
  await sourceSelected(state.value,current.receipt.selectorHash);await leaseOwned(state.value,state.lease);
  await locations(state.value,current.receipt);
  if(!release&&(state.inflight||state.releaseAttempted))fail();return current;
}
export async function createStableServiceFence(raw,sourceLease) {
  const value=spec(raw),path=fencePath(value);reserve(path);let completed=false;
  try {
    const roots=await locations(value),binding=await leaseOwned(value,sourceLease),selectorHash=await sourceSelected(value);
    await leaseOwned(value,sourceLease);await locations(value,roots);
    // EEXIST of any type is fatal. In particular, no stale legacy PID file or
    // mkdir-without-receipt directory is removed or adopted here.
    await mkdir(path,{mode:0o700});const info=await directory(path);await locations(value,roots);
    const original={format:'tongzhou-stable-service-fence',schemaVersion:1,...value,fenceId:randomUUID(),sourceLeaseId:binding.leaseId,sourceLeaseHash:binding.leaseHash,selectorHash,
      ownerPid:process.pid,ownerUid:process.getuid?.(),createdAt:new Date().toISOString(),...identity(info),...roots};
    await writeNew(join(path,receiptName),original);await sync(value.protectedRoot);
    const evidence=await snapshot(path,value);await leaseOwned(value,sourceLease);await sourceSelected(value,selectorHash);await locations(value,roots);
    completed=true;return mint(value,evidence,sourceLease);
  }finally{if(!completed)reserved.delete(path);}
}
async function retirementEvidence(value,expected) {
  await locations(value,expected.receipt);
  const bucket=bucketPath(value,expected.receipt.fenceId);let info;
  try{info=await lstat(bucket);}catch(error){if(error.code==='ENOENT'){await locations(value,expected.receipt);return;}throw error;}
  await directory(bucket);if(!info.isDirectory()||info.isSymbolicLink())fail();
  const journal=await json(join(bucket,'release.json'));
  if(!exact(journal.value,['format','schemaVersion',...specKeys,'fenceId','receiptHash','holderHash','ownerPid','ownerUid','leaseId','leaseHash'])||
    journal.value.format!=='tongzhou-stable-service-fence-release'||journal.value.schemaVersion!==1||journal.value.fenceId!==expected.receipt.fenceId||journal.value.receiptHash!==expected.receiptHash||journal.value.holderHash!==expected.holderHash||
    !pid(journal.value.ownerPid)||journal.value.ownerUid!==process.getuid?.()||!uuid(journal.value.leaseId)||!digest(journal.value.leaseHash))fail();
  matchesSpec(journal.value,value);
  const names=(await readdir(bucket)).sort();if(names.some(name=>!['lock','release.json'].includes(name)))fail();
  if(!names.includes('lock')){await locations(value,expected.receipt);return freeze({state:'release-pending',descriptor:expected,retirementDirectory:bucket,releaseHash:journal.hash,ownerPid:journal.value.ownerPid});}
  const retired=await snapshot(join(bucket,'lock'),value);if(!equal(retired,expected))fail();
  await locations(value,expected.receipt);
  return freeze({state:'released',descriptor:retired,retirementDirectory:bucket,releaseHash:journal.hash});
}
export async function inspectStableServiceFence(raw,expectedDescriptor) {
  const value=spec(raw);await locations(value);
  if(expectedDescriptor!==undefined) {
    const expected=descriptor(expectedDescriptor);matchesSpec(expected.receipt,value);
    try{const retired=await retirementEvidence(value,expected);if(retired?.state==='released')return retired;}catch{return {state:'unknown'};}
  }
  const path=fencePath(value);let info;try{info=await lstat(path);}catch(error){if(error.code==='ENOENT')return {state:'absent'};throw error;}
  if(!info.isDirectory()||info.isSymbolicLink())return {state:'occupied'};
  try {
    const evidence=await snapshot(path,value);if(expectedDescriptor&&!equal(evidence,expectedDescriptor))return {state:'unknown'};
    const pending=await retirementEvidence(value,evidence);if(pending)return pending;
    return freeze({state:'present',descriptor:evidence,ownerState:stateOf(evidence.holder?.ownerPid??evidence.receipt.ownerPid)});
  }catch{return {state:'unknown'};}
}
/** Re-mint a capability only from exact persistent evidence and a new owned
 * source lease. An interrupted/unknown recovery mutex is never stolen. */
export async function recoverStableServiceFence(raw,expectedDescriptor,sourceLease) {
  const value=spec(raw),expected=descriptor(expectedDescriptor);matchesSpec(expected.receipt,value);
  await locations(value,expected.receipt);const binding=await leaseOwned(value,sourceLease),retired=await retirementEvidence(value,expected);
  if(retired?.state==='released'){await leaseOwned(value,sourceLease);await locations(value,expected.receipt);return retired;}
  // An old release intent is evidence, not permission to resume an unsafe
  // pathname-based retirement or rewrite its holder/journal.
  if(retired)throw new StableServiceFenceRetirementUnsupportedError();
  const path=fencePath(value);reserve(path);let completed=false,guard,guardInfo,guardFile,publicationStarted=false;
  try {
    // Independent persistent mutex begins before the first mutable-fence read.
    await locations(value,expected.receipt);await directory(path);guard=join(path,guardName);await mkdir(guard,{mode:0o700});guardInfo=await directory(guard);
    guardFile=await writeNew(join(guard,'owner.json'),{format:'tongzhou-stable-fence-recovery',schemaVersion:1,operationId:value.operationId,fenceId:expected.receipt.fenceId,receiptHash:expected.receiptHash,holderHash:expected.holderHash,ownerPid:process.pid,ownerUid:process.getuid?.(),...binding});
    const current=await snapshot(path,value,true);if(!equal(current,expected)||stateOf(current.receipt.ownerPid)!=='exited'||current.holder&&stateOf(current.holder.ownerPid)!=='exited'||binding.leaseId===current.receipt.sourceLeaseId||binding.leaseId===current.holder?.leaseId)fail();
    await sourceSelected(value,current.receipt.selectorHash);await leaseOwned(value,sourceLease);await locations(value,expected.receipt);
    publicationStarted=true;
    const next={format:'tongzhou-stable-service-fence-holder',schemaVersion:1,fenceId:current.receipt.fenceId,operationId:value.operationId,receiptHash:current.receiptHash,...binding,ownerPid:process.pid,ownerUid:process.getuid?.(),createdAt:new Date().toISOString()};
    const holderPath=join(path,holderName);
    if(current.holder===null)await writeNew(holderPath,next);
    else {
      const temporary=join(path,'holder-'+randomUUID()+'.tmp');await writeNew(temporary,next);
      const prior=await json(holderPath);if(prior.hash!==current.holderHash)fail();await rename(temporary,holderPath);await sync(path);
    }
    await leaseOwned(value,sourceLease);await locations(value,expected.receipt);
    const now=await lstat(guard);if(!sameFile(guardInfo,now)&&['dev','ino','mode','uid'].some(key=>guardInfo[key]!==now[key]))fail();
    const own=await json(join(guard,'owner.json'));if(own.hash!==guardFile.hash)fail();
    await unlink(join(guard,'owner.json'));await rmdir(guard);guard=undefined;await sync(path);
    const evidence=await snapshot(path,value);
    await leaseOwned(value,sourceLease);await locations(value,expected.receipt);completed=true;return mint(value,evidence,sourceLease);
  }finally {
    // Unknown or failed recovery is intentionally retained. Clearing its mutex
    // would erase uncertainty after a partial holder publication.
    if(!completed) {
      if(guard&&guardFile&&!publicationStarted) {
        await locations(value,expected.receipt);
        const now=await lstat(guard);if(['dev','ino','mode','uid'].some(key=>guardInfo[key]!==now[key]))fail();
        if((await json(join(guard,'owner.json'))).hash!==guardFile.hash)fail();
        await unlink(join(guard,'owner.json'));await rmdir(guard);await sync(path);
      }
      reserved.delete(path);
    }
  }
}
/** This proves a directory fence, never an offline database or execution right. */
export async function assertFenceOwned(capability,raw) {
  const state=capabilities.get(capability),value=spec(raw);if(!state||!equal(value,state.value))fail();
  await owned(state);return freeze({...value});
}
/** Unsupported: never mutate the lock path or create retirement metadata.
 * A pathname rename can move an unknown replacement after the last check.
 * No after-the-fact stat can undo that. Keep all evidence and stop the caller;
 * native directory handles alone would also need an inode-safe protocol. */
export async function releaseStableServiceFence(capability,raw) {
  const state=capabilities.get(capability),value=spec(raw);if(!state||!equal(value,state.value)||state.inflight||state.releaseAttempted)fail();
  state.inflight=true;state.releaseAttempted=true;
  try {
    await owned(state,true);
    throw new StableServiceFenceRetirementUnsupportedError();
  }finally{state.inflight=false;}
}
