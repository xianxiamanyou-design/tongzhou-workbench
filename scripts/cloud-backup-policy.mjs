/** Candidate storage/retention policy. No schedule/config installation. Only
 * registered, fully hashed copies under fixed roots can be explicitly rotated.
 * Unknown files, missing evidence, pending copies and failed work stop deletion. */
import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {join,dirname,resolve,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {digest,encode,need,absolute,privateDirectory,checkedFile,readJson,publish,syncDirectory,same,identity,verifyBackupReceipt,receiptKey} from './cloud-backup-confirmation.mjs';
import * as receiverTools from './cloud-backup-receiver.mjs';
import {parseCloudBackupLifecycle,cloudLifecycleContext,releasedOutboxFiles,releaseConfirmedWorkspace,inspectCloudLifecycleCapacity} from './cloud-backup-lifecycle.mjs';

const ROLES=['original','working-backup','recovery','outbox','delivery'];
const MAC_NAMES=['backup.tzenc','cursor.ndjson','delivery.json','intent.json','receipt.pending.json'];
const CLOUD_NAMES=['backup.tzenc','delivery.json','intent.json'];
const policyIdentity=c=>digest(encode({...c,deletionEnabled:false}));
const fileMode=(c,name)=>c.role==='cloud'&&name!=='intent.json'?0o640:0o600;
const hash=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const overlaps=(a,b)=>a===b||a.startsWith(b+sep)||b.startsWith(a+sep);
const absent=async p=>fs.lstat(p).then(()=>false,e=>{if(e.code==='ENOENT')return true;throw e;});
function config(raw) {
  const keys=['format','role','copyRoot','registryRoot','capacityRoots','maxSourceBytes','maxCipherBytes','maxStoredBytes','minimumFreeBytes','recipientSpkiSha256','signerPublicKey','signerSpkiSha256','deletionEnabled'];
  need(raw&&Object.keys(raw).length===keys.length+(Object.hasOwn(raw,'cloudLifecycle')?1:0)&&keys.every(k=>Object.hasOwn(raw,k))&&raw.format==='tongzhou-backup-candidate-policy-v1'&&['mac','cloud'].includes(raw.role),'E_POLICY_CONFIG');
  const c=Object.fromEntries(keys.map(k=>[k,structuredClone(raw[k])]));absolute(c.copyRoot);absolute(c.registryRoot);need(!overlaps(c.copyRoot,c.registryRoot),'E_POLICY_OVERLAP');
  need(['maxSourceBytes','maxCipherBytes','maxStoredBytes','minimumFreeBytes'].every(k=>Number.isSafeInteger(c[k])&&c[k]>0)&&c.maxCipherBytes<=16*1024**3&&c.maxSourceBytes<=16*1024**3&&c.maxCipherBytes>c.maxSourceBytes&&typeof c.deletionEnabled==='boolean','E_POLICY_BUDGET');
  need(hash(c.recipientSpkiSha256)&&hash(c.signerSpkiSha256),'E_POLICY_CONFIG');receiptKey(c.signerPublicKey,c.signerSpkiSha256);
  need(c.capacityRoots&&Object.keys(c.capacityRoots).join(',')===ROLES.join(','),'E_POLICY_ROOTS');for(const p of Object.values(c.capacityRoots)){absolute(p);need(!overlaps(p,c.registryRoot),'E_POLICY_OVERLAP');}
  need(c.capacityRoots.delivery===c.copyRoot,'E_POLICY_ROOTS');if(raw.cloudLifecycle!==undefined){c.cloudLifecycle=parseCloudBackupLifecycle(raw.cloudLifecycle);need(c.role==='cloud'&&c.deletionEnabled&&c.cloudLifecycle.registryRoot===c.registryRoot&&c.cloudLifecycle.maxSourceBytes===c.maxSourceBytes,'E_LIFECYCLE_CONFIG');}return c;
}
async function roots(c) {for(const p of new Set([c.copyRoot,c.registryRoot,...Object.values(c.capacityRoots)]))await privateDirectory(p,p===c.copyRoot&&c.role==='cloud'?0o2750:0o700);}
async function treeBytes(root,limit=100000) {
  let count=0,total=0n;const walk=async(p,depth)=>{need(++count<=limit&&depth<=128,'E_POLICY_ENTRIES');const s=await fs.lstat(p,{bigint:true});need(!s.isSymbolicLink()&&s.uid===BigInt(process.getuid())&&(s.isDirectory()||s.isFile()&&s.nlink===1n),'E_POLICY_FILE');total+=s.blocks*512n>s.size?s.blocks*512n:s.size;if(s.isDirectory())for(const n of await fs.readdir(p))await walk(join(p,n),depth+1);need(same(s,await fs.lstat(p,{bigint:true})),'E_POLICY_CHANGED');};await walk(root,0);return total;
}
async function catalog(c,acceptingItemId) {
  const names=await fs.readdir(c.registryRoot);need(names.length<=10000&&names.every(n=>/^(?:copy|deleted|confirmed|expected)-[a-f0-9]{64}\.json$/.test(n)||/^checkpoint-[a-f0-9]{64}-[a-f0-9]{64}\.json$/.test(n)||/^rotation-[a-f0-9-]{36}\.json$/.test(n)||c.cloudLifecycle&&/^lifecycle-(?:verification|workspace)-(?:intent|receipt)-[a-f0-9]{64}\.json$/.test(n)||n==='.policy.lock'),'E_POLICY_CATALOG');
  const records=[];for(const name of names.filter(n=>n.startsWith('copy-'))){const r=(await readJson(join(c.registryRoot,name))).value;need(r.format==='tongzhou-backup-registered-copy-v1'&&name==='copy-'+r.itemId+'.json'&&hash(r.itemId)&&r.policySha256===policyIdentity(c)&&r.role===c.role&&r.recipientSpkiSha256===c.recipientSpkiSha256&&Array.isArray(r.files),'E_POLICY_CATALOG');if(!names.includes('deleted-'+r.itemId+'.json'))records.push(r);}
  for(const name of names.filter(n=>n.startsWith('expected-'))){const itemId=name.slice(9,-5);if(!names.includes('copy-'+itemId+'.json'))records.push({...await expectedReceiver(c,itemId),partialExpected:true});}
  const copies=await fs.readdir(c.copyRoot);need(copies.every(n=>/^item-[a-f0-9]{64}$/.test(n)||['.receiver.lock','.export.lock'].includes(n)),'E_POLICY_UNKNOWN_COPY');
  need(!copies.includes('.receiver.lock')&&!copies.includes('.export.lock'),'E_POLICY_COPY_BUSY');
  // Unregistered ciphertext is never silently adopted, removed or counted as a
  // verified recovery copy. Admission must stop until it is investigated.
  need(copies.filter(n=>n.startsWith('item-')).every(n=>records.some(r=>n==='item-'+r.itemId)||acceptingItemId&&n==='item-'+acceptingItemId),'E_POLICY_UNREGISTERED_COPY');
  return records;
}
const rootIdentity=s=>Object.fromEntries(['dev','ino','uid','gid','mode'].map(k=>[k,String(s[k])]));
async function expectedReceiver(c,itemId) {
  need(c.role==='mac'&&hash(itemId),'E_POLICY_EXPECTED_ITEM');const r=(await readJson(join(c.registryRoot,'expected-'+itemId+'.json'))).value;
  need(r.format==='tongzhou-backup-expected-receiver-v1'&&r.policySha256===policyIdentity(c)&&r.itemId===itemId&&r.receiver.destRoot===c.copyRoot&&r.recipientSpkiSha256===c.recipientSpkiSha256&&JSON.stringify(r.rootIdentity)===JSON.stringify(rootIdentity(await privateDirectory(c.copyRoot))),'E_POLICY_EXPECTED_CHANGED');
  const v=receiverTools.validateBackupReceiverDescription(r.receiver,r.remote,itemId);need(v.receiverConfigurationSha256===r.receiverConfigurationSha256&&r.jobId===v.remote.descriptor.binding.jobId&&r.cipherSha256===v.remote.descriptor.envelopeSha256&&r.descriptorSha256===v.remote.descriptorSha256&&(r.scanNextAfter===null||hash(r.scanNextAfter)),'E_POLICY_EXPECTED_CHANGED');return r;
}
export async function registerExpectedBackupReceive(trustedConfig,{receiver,remote,scanNextAfter=null}={}) {
  const c=config(trustedConfig);need(c.role==='mac'&&receiver?.destRoot===c.copyRoot&&receiver.format==='tongzhou-encrypted-backup-receiver-v2','E_POLICY_EXPECTED_ITEM');const itemId=remote?.descriptor?.itemId,v=receiverTools.validateBackupReceiverDescription(receiver,remote,itemId);
  return locked(c,async phase=>{const p=join(c.registryRoot,'expected-'+itemId+'.json');if(!await absent(p)){const old=await expectedReceiver(c,itemId);need(JSON.stringify(old.remote)===JSON.stringify(v.remote)&&old.receiverConfigurationSha256===v.receiverConfigurationSha256,'E_POLICY_EXPECTED_CHANGED');return old;}
    need(await absent(join(c.copyRoot,'item-'+itemId)),'E_POLICY_UNREGISTERED_COPY');const prior=await catalog(c);for(const copy of prior)need(!copy.partialExpected&&await confirmed(c,copy),'E_POLICY_PENDING_FULL');need(prior.length<8,'E_POLICY_SLOTS_FULL');need(scanNextAfter===null||hash(scanNextAfter),'E_POLICY_EXPECTED_ITEM');const r={format:'tongzhou-backup-expected-receiver-v1',policySha256:policyIdentity(c),role:c.role,itemId,jobId:v.remote.descriptor.binding.jobId,cipherSha256:v.remote.descriptor.envelopeSha256,descriptorSha256:v.remote.descriptorSha256,recipientSpkiSha256:c.recipientSpkiSha256,receiverConfigurationSha256:v.receiverConfigurationSha256,rootIdentity:rootIdentity(await privateDirectory(c.copyRoot)),receiver:structuredClone(receiver),remote:v.remote,scanNextAfter};phase.mutated=true;await publish(p,r);return r;
  });
}
async function receiverSnapshot(c,r,receiver) {
  const v=receiverTools.validateBackupReceiverDescription(receiver,r.remote,r.itemId);need(v.receiverConfigurationSha256===r.receiverConfigurationSha256,'E_POLICY_EXPECTED_CHANGED');
  if(await absent(join(c.copyRoot,'item-'+r.itemId)))return {format:'tongzhou-backup-receiver-not-started-v1',itemId:r.itemId,jobId:r.jobId,rootIdentity:rootIdentity(await privateDirectory(c.copyRoot)),offset:0,complete:false,absent:true};
  return receiverTools.inspectBackupReceiverSavedCopy(receiver,{itemId:r.itemId,remote:r.remote});
}
export async function checkpointExpectedBackupReceive(trustedConfig,{itemId,receiver}={}) {
  const c=config(trustedConfig);return locked(c,async phase=>{const r=await expectedReceiver(c,itemId),snapshot=await receiverSnapshot(c,r,receiver),sha256=digest(encode(snapshot)),path=join(c.registryRoot,'checkpoint-'+itemId+'-'+sha256+'.json');if(await absent(path)){phase.mutated=true;await publish(path,snapshot);}else need((await readJson(path)).sha256===sha256,'E_POLICY_CHECKPOINT_CHANGED');return snapshot;});
}
export async function expectedBackupReceiveForResume(trustedConfig,{itemId,receiver}={}) {
  const c=config(trustedConfig);await privateDirectory(c.registryRoot);const r=await expectedReceiver(c,itemId),snapshot=await receiverSnapshot(c,r,receiver),sha256=digest(encode(snapshot));let saved;try{saved=await readJson(join(c.registryRoot,'checkpoint-'+itemId+'-'+sha256+'.json'));}catch(e){if(e.code==='ENOENT')need(false,'E_POLICY_CHECKPOINT_REQUIRED');throw e;}need(saved.sha256===sha256,'E_POLICY_CHECKPOINT_CHANGED');return {...r,snapshot};
}
async function copyInventory(c,itemId) {
  const path=join(c.copyRoot,'item-'+itemId),mode=c.role==='mac'?0o700:0o750;await privateDirectory(path,mode);
  const expected=c.role==='mac'?MAC_NAMES:CLOUD_NAMES,names=(await fs.readdir(path)).sort();need(JSON.stringify(names)===JSON.stringify(expected),'E_POLICY_COPY_SET');
  const files=[];for(const name of names){const f=await checkedFile(join(path,name),{limit:name==='backup.tzenc'?c.maxCipherBytes:name==='cursor.ndjson'?64*1024**2:65536,collect:name==='delivery.json'||name==='receipt.pending.json',mode:fileMode(c,name)});files.push({name,sha256:f.sha256,identity:identity(f.before)});}
  const descriptor=await readJson(join(path,'delivery.json'),{mode:c.role==='cloud'?0o640:0o600}),d=descriptor.value;
  need(d.itemId===itemId&&d.status==='ready'&&d.gcmAuthenticated===false&&d.recipientSpkiSha256===c.recipientSpkiSha256&&digest(JSON.stringify({...d.binding,recipientSpkiSha256:d.recipientSpkiSha256}))===itemId&&files.find(f=>f.name==='backup.tzenc').sha256===d.envelopeSha256,'E_POLICY_DESCRIPTOR');
  if(c.role==='mac'){const p=(await readJson(join(path,'receipt.pending.json'))).value;need(p.itemId===itemId&&p.envelopeSha256===d.envelopeSha256&&p.descriptorSha256===descriptor.sha256&&p.confirmation==='pending-local'&&p.gcmAuthenticated===false&&p.remoteAcknowledged===false,'E_POLICY_PENDING');}
  return {files,descriptor:d,descriptorSha256:descriptor.sha256};
}
async function outboxInventory(c,itemId,descriptor) {
  if(c.role!=='cloud')return null;
  const root=join(c.capacityRoots.outbox,'item-'+itemId);if(await absent(root)){if(c.cloudLifecycle)return releasedOutboxFiles(await lifecycleContext(c,descriptor),{itemId,jobId:descriptor.binding.jobId,cipherSha256:descriptor.envelopeSha256});return null;}
  await privateDirectory(root);const names=(await fs.readdir(root)).sort();need(JSON.stringify(names)===JSON.stringify(['backup.tzenc','intent.json','ready.json']),'E_POLICY_OUTBOX_SET');
  const files=[];for(const name of names){const f=await checkedFile(join(root,name),{limit:name==='backup.tzenc'?c.maxCipherBytes:65536,collect:false});files.push({name,sha256:f.sha256,identity:identity(f.before)});}
  const ready=(await readJson(join(root,'ready.json'))).value;need(ready.itemId===itemId&&ready.binding?.jobId===descriptor.binding.jobId&&ready.envelopeSha256===descriptor.envelopeSha256&&ready.recipientSpkiSha256===descriptor.recipientSpkiSha256&&files.find(f=>f.name==='backup.tzenc').sha256===descriptor.envelopeSha256,'E_POLICY_OUTBOX_BINDING');return files;
}
async function lifecycleContext(c,d) {return cloudLifecycleContext(c.cloudLifecycle,{backupsRoot:c.capacityRoots['working-backup'],outboxRoot:c.capacityRoots.outbox,sourceIdentity:d.binding.sourceIdentity,serviceConfigurationIdentity:d.binding.serviceConfigurationIdentity,recipientSpkiSha256:c.recipientSpkiSha256,operationsConfigSha256:d.binding.operationsConfigSha256,outboxConfigSha256:d.binding.outboxConfigSha256,candidatePolicy:c});}
function matchingReceipt(c,raw,d,descriptorSha256) {const r=verifyBackupReceipt(raw,c.signerPublicKey,c.signerSpkiSha256),p=r.payload;need(p.itemId===d.itemId&&p.jobId===d.binding.jobId&&p.cipherSha256===d.envelopeSha256&&p.recipientSpkiSha256===d.recipientSpkiSha256&&p.descriptorSha256===descriptorSha256&&p.backupManifestSha256===d.binding.backupManifestSha256&&p.plaintextSha256===d.plaintextSha256,'E_POLICY_RECEIPT_BINDING');return r;}
async function locked(c,action) {await roots(c);const p=join(c.registryRoot,'.policy.lock');need(await absent(p),'E_POLICY_BUSY');await publish(p,{format:'tongzhou-backup-policy-lock-v1',attemptId:randomUUID()});const lock=await checkedFile(p),phase={mutated:false};let settled=false;try{const r=await action(phase);settled=true;return r;}finally{if(settled||!phase.mutated){need(same(lock.before,await fs.lstat(p,{bigint:true})),'E_POLICY_LOCK_CHANGED');await fs.unlink(p);await syncDirectory(c.registryRoot);}}}

/** No caller-provided successful boolean: Mac registration requires a valid
 * dedicated-key receipt; cloud registration remains pending until that receipt
 * arrives through the independent authenticated confirmation channel. */
export async function registerBackupCopy(trustedConfig,{itemId,receipt}={}) {
  const c=config(trustedConfig);need(hash(itemId),'E_POLICY_ITEM');return locked(c,async phase=>{
    const inv=await copyInventory(c,itemId),r=receipt?matchingReceipt(c,receipt,inv.descriptor,inv.descriptorSha256):null,outboxFiles=await outboxInventory(c,itemId,inv.descriptor);
    const path=join(c.registryRoot,'copy-'+itemId+'.json');
    if(!await absent(path)){const old=(await readJson(path)).value;need(old.policySha256===policyIdentity(c)&&JSON.stringify(old.files)===JSON.stringify(inv.files)&&JSON.stringify(old.outboxFiles)===JSON.stringify(outboxFiles)&&old.cipherSha256===inv.descriptor.envelopeSha256&&JSON.stringify(old.receipt)===JSON.stringify(r),'E_POLICY_CONFLICT');return {...old,reused:true};}
    if(c.cloudLifecycle){const prior=await catalog(c,itemId);need(prior.length<2,'E_POLICY_SLOTS_FULL');for(const p of prior)need(await confirmed(c,p),'E_POLICY_PENDING_FULL');}
    const record={format:'tongzhou-backup-registered-copy-v1',policySha256:policyIdentity(c),role:c.role,itemId,jobId:inv.descriptor.binding.jobId,cipherSha256:inv.descriptor.envelopeSha256,recipientSpkiSha256:c.recipientSpkiSha256,descriptorSha256:inv.descriptorSha256,registeredAt:new Date().toISOString(),files:inv.files,outboxFiles,receipt:r};
    phase.mutated=true;await publish(path,record);return {...record,reused:false};
  });
}
export async function confirmRegisteredBackupCopy(trustedConfig,{receipt}={}) {
  const c=config(trustedConfig);const result=await locked(c,async phase=>{
    const itemId=receipt?.payload?.itemId;need(hash(itemId),'E_POLICY_ITEM');const recordPath=join(c.registryRoot,'copy-'+itemId+'.json'),old=await readJson(recordPath),inv=await copyInventory(c,itemId);need(old.value.policySha256===policyIdentity(c)&&JSON.stringify(old.value.files)===JSON.stringify(inv.files),'E_POLICY_CHANGED');const r=matchingReceipt(c,receipt,inv.descriptor,inv.descriptorSha256);
    const confirmed=join(c.registryRoot,'confirmed-'+itemId+'.json');
    let result;if(!await absent(confirmed)){const prior=(await readJson(confirmed)).value;need(prior.payload.itemId===r.payload.itemId&&prior.payload.cipherSha256===r.payload.cipherSha256,'E_POLICY_CONFLICT');verifyBackupReceipt(prior,c.signerPublicKey,c.signerSpkiSha256);result={...prior,reused:true};}
    else{phase.mutated=true;await publish(confirmed,r);result={...r,reused:false};}
    if(c.cloudLifecycle){phase.mutated=true;await releaseConfirmedWorkspace(await lifecycleContext(c,inv.descriptor),{descriptor:inv.descriptor,receipt:r,signerPublicKey:c.signerPublicKey,signerSpkiSha256:c.signerSpkiSha256});}
    return result;
  });
  // A response lost after confirmation can reuse the same signature. Until
  // rotation settles, the full two slots prevent a further generation.
  if(c.cloudLifecycle){const rows=await listRegisteredBackupMetadata(c);if(rows.filter(r=>r.receipt).length>1)await rotateBackupCopies(c);}
  return result;
}
async function confirmed(c,r) {if(r.receipt)return verifyBackupReceipt(r.receipt,c.signerPublicKey,c.signerSpkiSha256);const path=join(c.registryRoot,'confirmed-'+r.itemId+'.json');return await absent(path)?null:verifyBackupReceipt((await readJson(path)).value,c.signerPublicKey,c.signerSpkiSha256);}
/** Bounded metadata for an authenticated server status/target resolver. Check
 * the actual descriptor and exact registered cipher identity, without hashing
 * several GiB on each status poll. Confirmation/rotation rehash full bytes. */
export async function listRegisteredBackupMetadata(trustedConfig) {
  const c=config(trustedConfig);await privateDirectory(c.registryRoot);await privateDirectory(c.copyRoot,c.role==='cloud'?0o2750:0o700);const records=await catalog(c),items=[];
  for(const r of records){const root=join(c.copyRoot,'item-'+r.itemId);await privateDirectory(root,c.role==='cloud'?0o750:0o700);const descriptor=await readJson(join(root,'delivery.json'),{mode:c.role==='cloud'?0o640:0o600}),d=descriptor.value,s=await fs.lstat(join(root,'backup.tzenc'),{bigint:true}),registered=r.files.find(f=>f.name==='backup.tzenc');
    need(registered&&s.isFile()&&!s.isSymbolicLink()&&s.nlink===1n&&descriptor.sha256===r.descriptorSha256&&JSON.stringify(identity(s))===JSON.stringify(registered.identity)&&registered.sha256===r.cipherSha256&&d.envelopeSha256===r.cipherSha256&&d.binding?.jobId===r.jobId&&d.itemId===r.itemId&&d.recipientSpkiSha256===c.recipientSpkiSha256&&Number.isSafeInteger(d.envelopeBytes)&&d.envelopeBytes>0&&d.envelopeBytes<=c.maxCipherBytes,'E_POLICY_CHANGED');
    const receipt=await confirmed(c,r);if(receipt)matchingReceipt(c,receipt,d,descriptor.sha256);items.push({itemId:r.itemId,jobId:r.jobId,cipherSha256:r.cipherSha256,recipientSpkiSha256:c.recipientSpkiSha256,descriptorSha256:r.descriptorSha256,backupManifestSha256:d.binding.backupManifestSha256,plaintextSha256:d.plaintextSha256,envelopeBytes:d.envelopeBytes,generatedAt:r.registeredAt,receipt});
  }
  return items;
}
export async function inspectBackupCandidatePolicy(trustedConfig,{resumeItemId,receiver}={}) {
  const c=config(trustedConfig);await roots(c);need(await absent(join(c.registryRoot,'.policy.lock')),'E_POLICY_BUSY');const records=await catalog(c),verified=[];
  let resuming;const reasons=[];if(resumeItemId!==undefined)need(c.role==='mac'&&hash(resumeItemId)&&records.some(r=>r.partialExpected&&r.itemId===resumeItemId),'E_POLICY_EXPECTED_ITEM');
  for(const r of records){if(r.partialExpected){if(r.itemId===resumeItemId)resuming=await expectedBackupReceiveForResume(c,{itemId:r.itemId,receiver});else reasons.push('E_POLICY_EXPLICIT_RESUME_REQUIRED');verified.push({itemId:r.itemId,confirmed:false});continue;}const inv=await copyInventory(c,r.itemId);need(JSON.stringify(inv.files)===JSON.stringify(r.files)&&JSON.stringify(await outboxInventory(c,r.itemId,inv.descriptor))===JSON.stringify(r.outboxFiles),'E_POLICY_CHANGED');const receipt=await confirmed(c,r);if(receipt)matchingReceipt(c,receipt,inv.descriptor,inv.descriptorSha256);verified.push({itemId:r.itemId,confirmed:Boolean(receipt)});}
  const keep=c.role==='mac'?7:1,slots=keep+1,pending=verified.filter(r=>!r.confirmed).length;
  if(records.length>=slots&&!resuming)reasons.push('E_POLICY_SLOTS_FULL');if(pending>=(resuming?2:1))reasons.push('E_POLICY_PENDING_FULL');
  // Receiver cursor records and bounded descriptors occupy real storage too.
  // Reserve their full v2 maximum plus per-file allocation/directory slack.
  const perCopyOverhead=c.role==='mac'?3n*65536n+256n*(BigInt(Math.ceil(c.maxCipherBytes/262144))+1n)+8n*4096n:2n*65536n+8n*4096n;
  const perCopy=BigInt(c.maxCipherBytes)+perCopyOverhead,target=BigInt(slots)*perCopy;if(BigInt(c.maxStoredBytes)<target)reasons.push('E_POLICY_RETENTION_BUDGET');
  const groups=new Map(),details=[];
  for(const role of ROLES){const root=c.capacityRoots[role],s=await fs.lstat(root,{bigint:true}),space=await fs.statfs(root,{bigint:true}),used=await treeBytes(root),max=BigInt(c.maxSourceBytes),cipher=BigInt(c.maxCipherBytes);
    need(space.bsize>0n&&space.bavail>=0n,'E_POLICY_SPACE');
    const outboxTarget=2n*(cipher+2n*65536n+8n*4096n);
    // Cloud: one new cold copy and one verification restore. Mac: one
    // authenticated archive plus extracted backup and independent restore.
    // Existing originals/old copies already reduce observed filesystem free.
    const required=role==='original'?0n:role==='working-backup'?max+16n*1024n**2n:role==='recovery'?(c.role==='mac'?2n:1n)*max:role==='outbox'?(c.role==='cloud'?(outboxTarget>used?outboxTarget-used:0n):cipher):(target>used?target-used:0n);
    const remaining=resuming?resuming.remote.descriptor.envelopeBytes-resuming.snapshot.offset:0;
    const incoming=resuming?BigInt(remaining)+65536n+256n*(BigInt(Math.ceil(remaining/262144))+1n):perCopy;
    if(role==='delivery'&&used+incoming>BigInt(c.maxStoredBytes))reasons.push('E_POLICY_STORE_FULL');
    const key=String(s.dev),available=space.bavail*space.bsize,old=groups.get(key);groups.set(key,{filesystem:key,available:old&&old.available<available?old.available:available,reserved:(old?.reserved??0n)+required});details.push({role,filesystem:key,observedBytes:String(used),additionalPeakBytes:String(required)});
  }
  const registryStat=await fs.lstat(c.registryRoot,{bigint:true}),registrySpace=await fs.statfs(c.registryRoot,{bigint:true}),registryKey=String(registryStat.dev),metadataReservation=8n*65536n,old=groups.get(registryKey),available=registrySpace.bavail*registrySpace.bsize;need(registrySpace.bsize>0n&&registrySpace.bavail>=0n,'E_POLICY_SPACE');groups.set(registryKey,{filesystem:registryKey,available:old&&old.available<available?old.available:available,reserved:(old?.reserved??0n)+metadataReservation});
  const phaseCapacity=c.cloudLifecycle?await inspectCloudLifecycleCapacity(c):null;
  const volumes=phaseCapacity?[{filesystem:phaseCapacity.filesystem,availableBytes:phaseCapacity.availableBytes,additionalPeakBytes:phaseCapacity.additionalPeakBytes,minimumFreeBytes:phaseCapacity.minimumFreeBytes,ready:phaseCapacity.ready}]:[...groups.values()].map(g=>{const ready=g.available>=g.reserved+BigInt(c.minimumFreeBytes);return {filesystem:g.filesystem,availableBytes:String(g.available),additionalPeakBytes:String(g.reserved),minimumFreeBytes:String(c.minimumFreeBytes),ready};});
  if(volumes.some(v=>!v.ready))reasons.push('E_POLICY_PEAK_DISK');
  return {format:'tongzhou-backup-candidate-preflight-v1',ready:reasons.length===0,reasons:[...new Set(reasons)],role:c.role,requiredRecoverable:keep,reservedSlots:slots,confirmed:verified.filter(r=>r.confirmed).length,pending,capacityRoots:details,metadata:{filesystem:registryKey,additionalPeakBytes:String(metadataReservation)},filesystems:volumes,retentionBudgetBytes:String(target),perCopyOverheadBytes:String(perCopyOverhead),deletionEnabled:c.deletionEnabled,remoteScheduleVerified:false,remoteConfirmationVerified:false};
}
/** Explicit operation, disabled by default. Validate the entire catalog first,
 * persist an exact intent, rename only the oldest redundant owned directory,
 * then remove its pinned manifest members. Any uncertainty retains the lock. */
export async function rotateBackupCopies(trustedConfig) {
  const c=config(trustedConfig);need(c.deletionEnabled,'E_POLICY_DELETION_DISABLED');return locked(c,async phase=>{
    const records=await catalog(c),valid=[];for(const r of records){const inv=await copyInventory(c,r.itemId);need(JSON.stringify(inv.files)===JSON.stringify(r.files)&&JSON.stringify(await outboxInventory(c,r.itemId,inv.descriptor))===JSON.stringify(r.outboxFiles),'E_POLICY_CHANGED');const receipt=await confirmed(c,r);if(receipt)matchingReceipt(c,receipt,inv.descriptor,inv.descriptorSha256);valid.push({...r,confirmed:Boolean(receipt)});}
    const keep=c.role==='mac'?7:1,good=valid.filter(r=>r.confirmed).sort((a,b)=>a.registeredAt.localeCompare(b.registeredAt)||a.itemId.localeCompare(b.itemId));need(good.length>keep,'E_POLICY_NO_REDUNDANT_COPY');
    const victims=good.slice(0,good.length-keep),attemptId=randomUUID();phase.mutated=true;await publish(join(c.registryRoot,'rotation-'+attemptId+'.json'),{format:'tongzhou-backup-rotation-intent-v1',attemptId,policySha256:policyIdentity(c),victims:victims.map(r=>r.itemId),survivors:good.slice(-keep).map(r=>r.itemId),pending:valid.filter(r=>!r.confirmed).map(r=>r.itemId)});
    const deleted=[];for(const r of victims){const inv=await copyInventory(c,r.itemId);need(JSON.stringify(inv.files)===JSON.stringify(r.files),'E_POLICY_CHANGED');const source=join(c.copyRoot,'item-'+r.itemId),quarantine=join(c.copyRoot,'.rotate-'+attemptId+'-'+r.itemId);need(await absent(quarantine),'E_POLICY_QUARANTINE');await fs.rename(source,quarantine);await syncDirectory(c.copyRoot);
      for(const f of r.files){const path=join(quarantine,f.name),current=await checkedFile(path,{limit:c.maxCipherBytes,collect:false,mode:fileMode(c,f.name)});need(current.sha256===f.sha256&&JSON.stringify(identity(current.before))===JSON.stringify(f.identity),'E_POLICY_CHANGED');await fs.unlink(path);}await syncDirectory(quarantine);await fs.rmdir(quarantine);await syncDirectory(c.copyRoot);
      if(r.outboxFiles){const original=join(c.capacityRoots.outbox,'item-'+r.itemId),held=join(c.capacityRoots.outbox,'.rotate-'+attemptId+'-'+r.itemId);if(await absent(original)){need(c.cloudLifecycle,'E_POLICY_CHANGED');await releasedOutboxFiles(await lifecycleContext(c,inv.descriptor),{itemId:r.itemId,jobId:r.jobId,cipherSha256:r.cipherSha256});}else{need(await absent(held),'E_POLICY_QUARANTINE');await fs.rename(original,held);await syncDirectory(c.capacityRoots.outbox);for(const f of r.outboxFiles){const path=join(held,f.name),current=await checkedFile(path,{limit:c.maxCipherBytes,collect:false});need(current.sha256===f.sha256&&JSON.stringify(identity(current.before))===JSON.stringify(f.identity),'E_POLICY_CHANGED');await fs.unlink(path);}await syncDirectory(held);await fs.rmdir(held);await syncDirectory(c.capacityRoots.outbox);}}
      await publish(join(c.registryRoot,'deleted-'+r.itemId+'.json'),{format:'tongzhou-backup-copy-deleted-v1',itemId:r.itemId,cipherSha256:r.cipherSha256,attemptId,deletedAt:new Date().toISOString()});deleted.push(r.itemId);
    }
    return {format:'tongzhou-backup-rotation-result-v1',deleted,retainedRecoverable:keep,pendingRetained:valid.filter(r=>!r.confirmed).length};
  });
}
/** Prepare an inert v2/one-hour candidate. Caller writes it to a NEW path;
 * active scheduler files are neither read nor overwritten by this function. */
export function prepareBackupPullCandidate(raw,policy) {const c=config(policy);need(c.role==='mac'&&raw?.receiver?.destRoot===c.copyRoot,'E_POLICY_PULL_ROOT');return {...structuredClone(raw),format:'tongzhou-encrypted-backup-pull-v2',maxItems:1,maxRunMs:3600000,ssh:{...raw.ssh,format:'tongzhou-backup-ssh-transport-v2'},receiver:{...raw.receiver,format:'tongzhou-encrypted-backup-receiver-v2',chunkBytes:262144,maxStoredBytes:c.maxStoredBytes,maxItemBytes:c.maxCipherBytes},candidatePolicy:c};}
export {config as validateBackupCandidatePolicyConfiguration};
export async function backupPolicyCli(argv) {need(argv.length>=3&&['check','rotate','register','confirm','prepare-pull'].includes(argv[0])&&argv[1]==='--config','E_POLICY_ARGUMENT');const c=(await readJson(absolute(argv[2]))).value;
  if(argv[0]==='check'||argv[0]==='rotate'){need(argv.length===3,'E_POLICY_ARGUMENT');return argv[0]==='check'?inspectBackupCandidatePolicy(c):rotateBackupCopies(c);}
  if(argv[0]==='confirm'){need(argv.length===5&&argv[3]==='--receipt','E_POLICY_ARGUMENT');return confirmRegisteredBackupCopy(c,{receipt:(await readJson(absolute(argv[4]))).value});}
  if(argv[0]==='register'){need([5,7].includes(argv.length)&&argv[3]==='--item-id'&&(argv.length===5||argv[5]==='--receipt'),'E_POLICY_ARGUMENT');return registerBackupCopy(c,{itemId:argv[4],receipt:argv.length===7?(await readJson(absolute(argv[6]))).value:undefined});}
  need(argv.length===7&&argv[3]==='--pull-config'&&argv[5]==='--output','E_POLICY_ARGUMENT');const prepared=prepareBackupPullCandidate((await readJson(absolute(argv[4]))).value,c);await privateDirectory(dirname(absolute(argv[6])));await publish(argv[6],prepared);return {status:'prepared',format:prepared.format,maxRunMs:prepared.maxRunMs,activeConfigurationChanged:false};
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){try{const r=await backupPolicyCli(process.argv.slice(2));process.stdout.write(JSON.stringify(r)+'\n');if(r.ready===false)process.exitCode=1;}catch(e){process.stdout.write(JSON.stringify({status:'failed',code:/^E_[A-Z0-9_]+$/.test(e?.code)?e.code:'E_POLICY_FAILED'})+'\n');process.exitCode=1;}}
