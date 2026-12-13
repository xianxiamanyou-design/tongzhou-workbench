/** Explicit candidate only. Release proven temporary trees, never originals or
 * delivery ciphertext. Durable intents without receipts are uncertainty, not
 * permission to infer success or repeat deletion. No timer/network/installer. */
import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {join,dirname,relative,sep} from 'node:path';
import {digest,encode,need,absolute,privateDirectory,checkedFile,readJson,publish,syncDirectory,identity,same,verifyBackupReceipt} from './cloud-backup-confirmation.mjs';

const LIMIT=16*1024**2, HASH=/^[a-f0-9]{64}$/, UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const PIPE_KEYS=['format','stateRoot','publisherUid','sourceIdentity','serviceConfigurationIdentity','recipientSpkiSha256','deadlineMs','pipelineSha256','node','operations','outbox','delivery','dependencies'];
const overlap=(a,b)=>a===b||a.startsWith(b+sep)||b.startsWith(a+sep);
const absent=p=>fs.lstat(p).then(()=>false,e=>{if(e.code==='ENOENT')return true;throw e;});
const rootIdentity=s=>Object.fromEntries(['dev','ino','uid','gid','mode'].map(k=>[k,String(s[k])]));
const proofPath=(c,kind,part,itemId)=>join(c.registryRoot,`lifecycle-${kind}-${part}-${itemId}.json`);
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
export function parseCloudBackupLifecycle(raw) {
  const keys=['format','registryRoot','maxSourceBytes','deletionEnabled','pipelineRoot','pipelineConfigPath'];
  need(raw&&Object.keys(raw).length===keys.length&&keys.every(k=>Object.hasOwn(raw,k))&&raw.format==='tongzhou-cloud-backup-lifecycle-v1'&&raw.deletionEnabled===true&&Number.isSafeInteger(raw.maxSourceBytes)&&raw.maxSourceBytes>0&&raw.maxSourceBytes<=16*1024**3,'E_LIFECYCLE_CONFIG');
  const c=structuredClone(raw);for(const k of ['registryRoot','pipelineRoot','pipelineConfigPath'])absolute(c[k]);
  need(!overlap(c.registryRoot,c.pipelineRoot)&&![c.registryRoot,c.pipelineRoot].some(p=>overlap(p,c.pipelineConfigPath)),'E_LIFECYCLE_OVERLAP');return c;
}
async function trustedPipeline(c) {
  await privateDirectory(c.registryRoot);await privateDirectory(c.pipelineRoot);
  const p=c.pipelineConfigPath,s=await fs.lstat(p,{bigint:true}),uid=BigInt(process.getuid());
  for(let at=dirname(p);;at=dirname(at)){const d=await fs.lstat(at,{bigint:true});need(d.isDirectory()&&!d.isSymbolicLink()&&(d.uid===0n||d.uid===uid)&&(!(d.mode&0o022n)||d.uid===0n&&Boolean(d.mode&0o1000n)),'E_LIFECYCLE_PIPELINE');if(dirname(at)===at)break;}
  need(s.isFile()&&!s.isSymbolicLink()&&s.nlink===1n&&(s.uid===0n||s.uid===uid)&&!(s.mode&0o022n)&&s.size>0n&&s.size<262144n,'E_LIFECYCLE_PIPELINE');
  // Configuration is fixed operator input, never a cleanup receipt from HTTP.
  const h=await fs.open(p,constants.O_RDONLY|constants.O_NOFOLLOW);let bytes;
  try{need(same(s,await h.stat({bigint:true})),'E_LIFECYCLE_PIPELINE_CHANGED');bytes=await h.readFile();need(same(s,await h.stat({bigint:true}))&&same(s,await fs.lstat(p,{bigint:true})),'E_LIFECYCLE_PIPELINE_CHANGED');}finally{await h.close();}
  let raw;try{raw=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}catch{need(false,'E_LIFECYCLE_PIPELINE');}
  need(raw&&equal(Object.keys(raw).sort(),[...PIPE_KEYS,'candidatePolicy'].sort())&&raw.stateRoot===c.pipelineRoot&&raw.publisherUid===process.getuid()&&equal(raw.candidatePolicy?.cloudLifecycle,c)&&raw.candidatePolicy.role==='cloud'&&raw.candidatePolicy.deletionEnabled===true&&raw.candidatePolicy.registryRoot===c.registryRoot&&raw.candidatePolicy.maxSourceBytes===c.maxSourceBytes,'E_LIFECYCLE_PIPELINE');
  const canonical=Object.fromEntries([...PIPE_KEYS,'candidatePolicy'].map(k=>[k,raw[k]]));return {raw,configurationSha256:digest(encode(canonical)),fileSha256:digest(bytes)};
}
export async function cloudLifecycleContext(raw,{backupsRoot,outboxRoot,sourceIdentity,serviceConfigurationIdentity,recipientSpkiSha256,operationsConfigSha256,outboxConfigSha256,candidatePolicy}={}) {
  const c=parseCloudBackupLifecycle(raw),p=await trustedPipeline(c);for(const v of [backupsRoot,outboxRoot])absolute(v);
  if(candidatePolicy!==undefined)need(equal(candidatePolicy,p.raw.candidatePolicy),'E_LIFECYCLE_PIPELINE');
  need([sourceIdentity,serviceConfigurationIdentity,recipientSpkiSha256,operationsConfigSha256,outboxConfigSha256].every(x=>HASH.test(x))&&p.raw.sourceIdentity===sourceIdentity&&p.raw.serviceConfigurationIdentity===serviceConfigurationIdentity&&p.raw.recipientSpkiSha256===recipientSpkiSha256&&p.raw.operations.configSha256===operationsConfigSha256&&p.raw.outbox.configSha256===outboxConfigSha256&&p.raw.candidatePolicy.capacityRoots['working-backup']===backupsRoot&&p.raw.candidatePolicy.capacityRoots.outbox===outboxRoot,'E_LIFECYCLE_BINDING');
  for(const r of [backupsRoot,outboxRoot]){await privateDirectory(r);need(!overlap(r,c.registryRoot)&&!overlap(r,c.pipelineRoot),'E_LIFECYCLE_OVERLAP');}
  const anchors={};for(const [name,path] of Object.entries({backupsRoot,outboxRoot,registryRoot:c.registryRoot,pipelineRoot:c.pipelineRoot,original:p.raw.candidatePolicy.capacityRoots.original,delivery:p.raw.candidatePolicy.copyRoot}))anchors[name]=rootIdentity(await privateDirectory(path,name==='delivery'?0o2750:0o700));
  return {c,backupsRoot,outboxRoot,sourceIdentity,serviceConfigurationIdentity,recipientSpkiSha256,operationsConfigSha256,outboxConfigSha256,pipelineConfigurationSha256:p.configurationSha256,pipelineFileSha256:p.fileSha256,anchors,signerPublicKey:p.raw.candidatePolicy.signerPublicKey,signerSpkiSha256:p.raw.candidatePolicy.signerSpkiSha256};
}
async function attempt(ctx,token,jobId) {
  need(typeof token==='string'&&/^attempt-[a-f0-9-]{36}(?:\/publish-[a-f0-9-]{36})?$/.test(token),'E_LIFECYCLE_ATTEMPT');
  for(const part of token.split('/'))need(UUID.test(part.slice(part.indexOf('-')+1)),'E_LIFECYCLE_ATTEMPT');
  const path=join(ctx.c.pipelineRoot,token);await privateDirectory(path);const started=(await readJson(join(path,'started.json'),{limit:262144})).value,stage=(await readJson(join(path,'outbox.started.json'),{limit:262144})).value;
  need(started.format==='tongzhou-backup-pipeline-started-v1'&&started.attemptId===token.split('/').at(-1).slice(token.split('/').at(-1).indexOf('-')+1)&&started.configurationSha256===ctx.pipelineConfigurationSha256&&stage.stage==='outbox'&&stage.argument===jobId&&stage.configurationSha256===ctx.pipelineConfigurationSha256,'E_LIFECYCLE_ATTEMPT');
  return token;
}
function binding(ctx,ready) {const b=ready?.binding;need(ready?.format==='tongzhou-encrypted-backup-outbox-ready-v1'&&ready.status==='ready'&&HASH.test(ready.itemId)&&b&&UUID.test(b.jobId)&&b.sourceIdentity===ctx.sourceIdentity&&b.serviceConfigurationIdentity===ctx.serviceConfigurationIdentity&&b.operationsConfigSha256===ctx.operationsConfigSha256&&b.outboxConfigSha256===ctx.outboxConfigSha256&&HASH.test(b.backupManifestSha256)&&ready.recipientSpkiSha256===ctx.recipientSpkiSha256&&digest(JSON.stringify({...b,recipientSpkiSha256:ready.recipientSpkiSha256}))===ready.itemId&&HASH.test(ready.envelopeSha256)&&Number.isSafeInteger(ready.envelopeBytes)&&ready.envelopeBytes>0&&Array.isArray(ready.archiveChildExits)&&ready.archiveChildExits.length===2&&ready.archiveChildExits.every(x=>x.exitCode===0&&x.signal===null&&x.spawnError===false),'E_LIFECYCLE_READY');return b;}
async function inventory(root,limit) {
  const directories=[],files=[];let count=0,total=0;
  const walk=async(path,key,depth)=>{need(++count<=100000&&depth<=128,'E_LIFECYCLE_SCOPE');const s=await privateDirectory(path);directories.push({path:key,identity:rootIdentity(s)});
    for(const name of (await fs.readdir(path)).sort()){need(name!=='.'&&name!=='..'&&!/[\\\x00-\x1f\x7f]/.test(name),'E_LIFECYCLE_SCOPE');const file=join(path,name),part=key?key+'/'+name:name,t=await fs.lstat(file,{bigint:true});need(!t.isSymbolicLink(),'E_LIFECYCLE_SCOPE');if(t.isDirectory())await walk(file,part,depth+1);else{need(++count<=100000&&!(t.mode&0o7022n),'E_LIFECYCLE_SCOPE');const f=await checkedFile(file,{limit,collect:false,mode:Number(t.mode&0o7777n)});total+=Number(f.before.size);need(total<=limit,'E_LIFECYCLE_BUDGET');files.push({path:part,sha256:f.sha256,identity:identity(f.before)});}}
    need(same(s,await fs.lstat(path,{bigint:true})),'E_LIFECYCLE_CHANGED');};await walk(root,'',0);return {directories,files,total};
}
function historyInventory(h) {return {directories:Object.entries(h.directories).map(([path,i])=>({path,identity:Object.fromEntries(['dev','ino','uid','mode'].map(k=>[k,String(i[k])]))})),files:[...h.files].map(([path,f])=>({path,sha256:f.sha256,identity:f.identity})).sort((a,b)=>a.path.localeCompare(b.path))};}
const sorted=x=>({directories:[...x.directories].sort((a,b)=>a.path.localeCompare(b.path)),files:[...x.files].sort((a,b)=>a.path.localeCompare(b.path))});
function matchesHistory(current,old) {const a=sorted(current),b=sorted(old);return ['files','directories'].every(kind=>a[kind].length===b[kind].length&&a[kind].every((x,i)=>{const y=b[kind][i];return x.path===y.path&&(kind==='directories'||x.sha256===y.sha256)&&Object.entries(y.identity).every(([k,v])=>x.identity[k]===v);}));}
async function readReceipt(ctx,kind,itemId) {
  const f=await readJson(proofPath(ctx.c,kind,'receipt',itemId),{limit:LIMIT}),r=f.value;
  need(r?.format==='tongzhou-cloud-backup-lifecycle-receipt-v1'&&r.kind===kind&&r.itemId===itemId&&r.pipelineConfigurationSha256===ctx.pipelineConfigurationSha256&&r.pipelineFileSha256===ctx.pipelineFileSha256&&r.registryRoot===ctx.c.registryRoot&&r.backupsRoot===ctx.backupsRoot&&r.outboxRoot===ctx.outboxRoot&&r.sourceIdentity===ctx.sourceIdentity&&r.serviceConfigurationIdentity===ctx.serviceConfigurationIdentity&&r.recipientSpkiSha256===ctx.recipientSpkiSha256&&r.operationsConfigSha256===ctx.operationsConfigSha256&&r.outboxConfigSha256===ctx.outboxConfigSha256&&UUID.test(r.jobId)&&HASH.test(r.intentSha256),'E_LIFECYCLE_RECEIPT');
  const intent=await readJson(proofPath(ctx.c,kind,'intent',itemId),{limit:LIMIT});need(intent.sha256===r.intentSha256&&equal(intent.value.binding,r.binding)&&intent.value.jobId===r.jobId&&intent.value.pipelineAttempt===r.pipelineAttempt&&equal(r.anchors,ctx.anchors)&&typeof r.completedAt==='string'&&new Date(r.completedAt).toISOString()===r.completedAt,'E_LIFECYCLE_RECEIPT');
  const expected={...intent.value,format:'tongzhou-cloud-backup-lifecycle-receipt-v1',intentSha256:intent.sha256,completedAt:r.completedAt,...(kind==='verification'?{gcmAuthenticated:false}:{})};delete expected.historyVerification;delete expected.historyEvidence;need(equal(expected,r),'E_LIFECYCLE_RECEIPT');return {receipt:r,intent:intent.value};
}
async function removeTree(root,expected,limit) {
  const current=await inventory(root,limit);need(equal(sorted(current),sorted(expected)),'E_LIFECYCLE_CHANGED');
  // Move exactly the enumerated private tree before deleting its members.
  // An exchanged tree is retained in quarantine when the second inventory
  // differs; an interrupted quarantine is never silently retried or removed.
  const held=root+'.lifecycle-release';need(await absent(held),'E_LIFECYCLE_UNCERTAIN');await fs.rename(root,held);await syncDirectory(dirname(root));root=held;
  need(equal(sorted(await inventory(root,limit)),sorted(expected)),'E_LIFECYCLE_CHANGED');
  const dirs=new Map(expected.directories.map(x=>[x.path,x.identity]));
  for(const f of [...expected.files].sort((a,b)=>b.path.localeCompare(a.path))){const path=join(root,f.path);need(equal(rootIdentity(await privateDirectory(dirname(path))),dirs.get(relative(root,dirname(path)))),'E_LIFECYCLE_CHANGED');const now=await checkedFile(path,{limit,collect:false,mode:Number(BigInt(f.identity.mode)&0o7777n)});need(now.sha256===f.sha256&&equal(identity(now.before),f.identity),'E_LIFECYCLE_CHANGED');await fs.unlink(path);await syncDirectory(dirname(path));}
  for(const d of [...expected.directories].sort((a,b)=>b.path.length-a.path.length)){const path=join(root,d.path);need(equal(rootIdentity(await privateDirectory(path)),d.identity),'E_LIFECYCLE_CHANGED');await fs.rmdir(path);await syncDirectory(dirname(path));}
}
/** Called only after the existing outbox verified real backup/restore history,
 * both archive children closed, and ready.json was durably published. */
export async function releaseVerifiedRecovery(ctx,{ready,history,pipelineAttempt}={}) {
  const b=binding(ctx,ready),itemId=ready.itemId;need(history?.backup?.root===join(ctx.backupsRoot,'job-'+b.jobId,'backup')&&history.verification?.root===join(ctx.backupsRoot,'job-'+b.jobId,'verification')&&history.manifestSha256===b.backupManifestSha256,'E_LIFECYCLE_HISTORY');
  await attempt(ctx,pipelineAttempt,b.jobId);const path=proofPath(ctx.c,'verification','receipt',itemId),root=history.verification.root;
  if(!await absent(path)){const old=await readReceipt(ctx,'verification',itemId);need(equal(old.receipt.binding,b)&&old.receipt.cipherSha256===ready.envelopeSha256&&await absent(root),'E_LIFECYCLE_CHANGED');return old.receipt;}
  need(await absent(proofPath(ctx.c,'verification','intent',itemId)),'E_LIFECYCLE_UNCERTAIN');
  const observed=await inventory(root,ctx.c.maxSourceBytes+16*1024**2),expected=sorted(observed);need(matchesHistory(observed,historyInventory(history.verification)),'E_LIFECYCLE_CHANGED');
  const backup=await inventory(history.backup.root,ctx.c.maxSourceBytes+16*1024**2);need(matchesHistory(backup,historyInventory(history.backup)),'E_LIFECYCLE_CHANGED');
  const outbox=join(ctx.outboxRoot,'item-'+itemId),r=await readJson(join(outbox,'ready.json'));need(equal({...r.value,reused:undefined},{...ready,reused:undefined}),'E_LIFECYCLE_READY');
  const cipher=await checkedFile(join(outbox,'backup.tzenc'),{limit:ready.envelopeBytes,collect:false});need(cipher.sha256===ready.envelopeSha256&&Number(cipher.before.size)===ready.envelopeBytes,'E_LIFECYCLE_READY');
  const intent={format:'tongzhou-cloud-backup-lifecycle-intent-v1',kind:'verification',registryRoot:ctx.c.registryRoot,backupsRoot:ctx.backupsRoot,outboxRoot:ctx.outboxRoot,anchors:ctx.anchors,jobId:b.jobId,itemId,binding:b,cipherSha256:ready.envelopeSha256,pipelineAttempt,pipelineConfigurationSha256:ctx.pipelineConfigurationSha256,pipelineFileSha256:ctx.pipelineFileSha256,sourceIdentity:ctx.sourceIdentity,serviceConfigurationIdentity:ctx.serviceConfigurationIdentity,recipientSpkiSha256:ctx.recipientSpkiSha256,operationsConfigSha256:ctx.operationsConfigSha256,outboxConfigSha256:ctx.outboxConfigSha256,verification:expected,backup:sorted(backup),historyVerification:history.verification,historyEvidence:history.evidence,readySha256:r.sha256};
  // Maps are represented explicitly; no client can supply or overwrite them.
  intent.historyVerification={...history.verification,files:[...history.verification.files]};
  await publish(proofPath(ctx.c,'verification','intent',itemId),intent,{limit:LIMIT});
  await removeTree(root,expected,ctx.c.maxSourceBytes+16*1024**2);
  const receipt={...intent,format:'tongzhou-cloud-backup-lifecycle-receipt-v1',intentSha256:digest(encode(intent)),completedAt:new Date().toISOString(),gcmAuthenticated:false};delete receipt.historyVerification;delete receipt.historyEvidence;
  await publish(path,receipt,{limit:LIMIT});const space=await fs.statfs(ctx.backupsRoot,{bigint:true});return {...receipt,observedFreeBytes:String(space.bavail*space.bsize)};
}
export async function restoredVerificationFromReceipt(ctx,{jobId,itemId,ready}={}) {
  binding(ctx,ready);const {receipt:r,intent:i}=await readReceipt(ctx,'verification',itemId);
  need(r.jobId===jobId&&equal(r.binding,ready.binding)&&r.cipherSha256===ready.envelopeSha256&&await absent(join(ctx.backupsRoot,'job-'+jobId,'verification')),'E_LIFECYCLE_CHANGED');
  await attempt(ctx,r.pipelineAttempt,jobId);return {...i.historyVerification,files:new Map(i.historyVerification.files),lifecycleReceipt:r};
}
export async function assertRecoveryLifecycleSettled(ctx,itemId) {need(HASH.test(itemId),'E_LIFECYCLE_READY');if(!await absent(proofPath(ctx.c,'verification','intent',itemId)))need(!await absent(proofPath(ctx.c,'verification','receipt',itemId)),'E_LIFECYCLE_UNCERTAIN');}
export async function releasedOutboxFiles(ctx,{itemId,jobId,cipherSha256}={}) {
  const {receipt:r,intent:i}=await readReceipt(ctx,'workspace',itemId),signed=verifyBackupReceipt((await readJson(join(ctx.c.registryRoot,'confirmed-'+itemId+'.json'))).value,ctx.signerPublicKey,ctx.signerSpkiSha256);need(signed.receiptId===r.macReceiptId&&signed.payload.itemId===itemId&&signed.payload.jobId===jobId&&signed.payload.cipherSha256===cipherSha256&&r.jobId===jobId&&r.cipherSha256===cipherSha256&&await absent(join(ctx.outboxRoot,'item-'+itemId))&&await absent(join(ctx.backupsRoot,'job-'+jobId,'backup')),'E_LIFECYCLE_CHANGED');return i.outboxFiles;
}
/** Current policy already authenticated and matched this Mac signature and
 * rehashed the retained delivery. Never release delivery ciphertext here. */
export async function releaseConfirmedWorkspace(ctx,{descriptor,receipt,signerPublicKey,signerSpkiSha256}={}) {
  need(signerPublicKey===ctx.signerPublicKey&&signerSpkiSha256===ctx.signerSpkiSha256,'E_LIFECYCLE_SIGNATURE');
  const signed=verifyBackupReceipt(receipt,signerPublicKey,signerSpkiSha256),p=signed.payload,d=descriptor,itemId=d?.itemId;
  need(p.itemId===itemId&&p.jobId===d.binding?.jobId&&p.cipherSha256===d.envelopeSha256&&p.backupManifestSha256===d.binding.backupManifestSha256&&p.recipientSpkiSha256===ctx.recipientSpkiSha256,'E_LIFECYCLE_SIGNATURE');
  const existing=proofPath(ctx.c,'workspace','receipt',itemId);if(!await absent(existing)){const old=await readReceipt(ctx,'workspace',itemId);need(old.receipt.macReceiptId===signed.receiptId,'E_LIFECYCLE_SIGNATURE');await releasedOutboxFiles(ctx,{itemId,jobId:p.jobId,cipherSha256:p.cipherSha256});return old.receipt;}
  need(await absent(proofPath(ctx.c,'workspace','intent',itemId)),'E_LIFECYCLE_UNCERTAIN');const prior=await readReceipt(ctx,'verification',itemId),v=prior.receipt;
  need(v.jobId===p.jobId&&v.cipherSha256===p.cipherSha256&&equal(v.binding,d.binding)&&await absent(join(ctx.backupsRoot,'job-'+p.jobId,'verification')),'E_LIFECYCLE_CHANGED');
  const backupRoot=join(ctx.backupsRoot,'job-'+p.jobId,'backup'),backup=await inventory(backupRoot,ctx.c.maxSourceBytes+16*1024**2);need(equal(sorted(backup),sorted(v.backup)),'E_LIFECYCLE_CHANGED');
  const outboxRoot=join(ctx.outboxRoot,'item-'+itemId),outbox=await inventory(outboxRoot,d.envelopeBytes+2*65536);need(equal(outbox.files.map(x=>x.path).sort(),['backup.tzenc','intent.json','ready.json'])&&outbox.directories.length===1,'E_LIFECYCLE_SCOPE');const ready=(await readJson(join(outboxRoot,'ready.json'))).value;binding(ctx,ready);need(ready.envelopeSha256===p.cipherSha256&&outbox.files.find(x=>x.path==='backup.tzenc').sha256===p.cipherSha256,'E_LIFECYCLE_CHANGED');
  const intent={...v,format:'tongzhou-cloud-backup-lifecycle-intent-v1',kind:'workspace',macReceiptId:signed.receiptId,backup:sorted(backup),outbox:sorted(outbox),outboxFiles:outbox.files.map(x=>({name:x.path,sha256:x.sha256,identity:x.identity}))};delete intent.intentSha256;delete intent.completedAt;
  await publish(proofPath(ctx.c,'workspace','intent',itemId),intent,{limit:LIMIT});await removeTree(backupRoot,backup,ctx.c.maxSourceBytes+16*1024**2);await removeTree(outboxRoot,outbox,d.envelopeBytes+2*65536);
  const done={...intent,format:'tongzhou-cloud-backup-lifecycle-receipt-v1',intentSha256:digest(encode(intent)),completedAt:new Date().toISOString()};await publish(existing,done,{limit:LIMIT});const space=await fs.statfs(ctx.backupsRoot,{bigint:true});return {...done,observedFreeBytes:String(space.bavail*space.bsize)};
}
/** Every number is an additional allocation from observed free; existing
 * originals/ciphertext are already counted by statfs and are never subtracted
 * a second time. Only preflight models later cleanup; each live stage reserves
 * its next actual allocation without credit for an unfinished cleanup. */
export async function inspectCloudLifecycleCapacity(policy,{phase='preflight'}={}) {
  const c=parseCloudBackupLifecycle(policy.cloudLifecycle);need(policy.role==='cloud'&&policy.deletionEnabled===true&&c.registryRoot===policy.registryRoot&&c.maxSourceBytes===policy.maxSourceBytes&&['preflight','outbox','delivery'].includes(phase),'E_LIFECYCLE_CONFIG');
  const configured=await trustedPipeline(c);need(equal(configured.raw.candidatePolicy,policy),'E_LIFECYCLE_PIPELINE');
  const roots=[...new Set([...Object.values(policy.capacityRoots),c.registryRoot,c.pipelineRoot])],volumes=[];for(const root of roots){const s=await fs.lstat(root,{bigint:true}),space=await fs.statfs(root,{bigint:true});need(s.isDirectory()&&!s.isSymbolicLink()&&space.bsize>0n&&space.bavail>=0n,'E_LIFECYCLE_SPACE');volumes.push({filesystem:String(s.dev),available:space.bavail*space.bsize});}
  need(new Set(volumes.map(v=>v.filesystem)).size===1,'E_LIFECYCLE_FILESYSTEM');const S=BigInt(policy.maxSourceBytes),C=BigInt(policy.maxCipherBytes),meta=8n*65536n+16n*262144n,overhead=2n*65536n+8n*4096n,growth=16n*1024n**2n;
  const phases=[{phase:'backup',additional:3n*S+growth+meta},{phase:'outbox',additional:2n*S+C+growth+meta+overhead},{phase:'delivery',additional:S+2n*C+growth+meta+2n*overhead}];
  const required=phase==='preflight'?phases.reduce((n,p)=>p.additional>n?p.additional:n,0n):C+meta+overhead,available=volumes.reduce((n,v)=>v.available<n?v.available:n,volumes[0].available),minimum=BigInt(policy.minimumFreeBytes)>2n*1024n**3n?BigInt(policy.minimumFreeBytes):2n*1024n**3n;
  return {format:'tongzhou-cloud-backup-phase-capacity-v1',phase,ready:available>=required+minimum,availableBytes:String(available),additionalPeakBytes:String(required),minimumFreeBytes:String(minimum),existingBytesAlreadyIncluded:true,futureCleanupCreditedAsCurrentFree:false,phases:phases.map(p=>({phase:p.phase,additionalPeakBytes:String(p.additional)})),filesystem:volumes[0].filesystem};
}
