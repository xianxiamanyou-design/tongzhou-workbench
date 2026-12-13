/** Explicit local candidate only. Receipt keys are dedicated Ed25519 keys;
 * neither the SSH identity nor the RSA decryption key can sign a receipt.
 * Pending receiver evidence is read-only and is never relabelled successful. */
import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {createHash, createPrivateKey, createPublicKey, sign, verify, randomUUID,generateKeyPairSync} from 'node:crypto';
import {dirname, join, resolve, isAbsolute, relative, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import https from 'node:https';
import {DatabaseSync} from 'node:sqlite';
import {decryptRecipientBackupEnvelope,MAX_PLAINTEXT_BYTES} from './cloud-backup-envelope.mjs';

export const RECEIPT_PURPOSE = 'tongzhou-backup-restoration-confirmation-v1';
const DOMAIN = Buffer.from(RECEIPT_PURPOSE + '\n'), LIMIT = 65536;
const KEYS = ['format','jobId','itemId','cipherSha256','recipientSpkiSha256','descriptorSha256','backupManifestSha256','plaintextSha256','receivedAt','verifiedAt','verifiedFiles','restoreExitCode','gcmAuthenticated','restored','signerSpkiSha256'];
export const digest = x => createHash('sha256').update(x).digest('hex');
export const encode = x => Buffer.from(JSON.stringify(x) + '\n');
export const need = (value, code) => {if (!value) throw Object.assign(Error(code), {code});};
const hash = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const statKeys = ['dev','ino','uid','gid','mode','nlink','size','mtimeNs','ctimeNs'];
export const same = (a,b) => statKeys.every(k => a[k] === b[k]);
export const identity = s => Object.fromEntries(statKeys.map(k => [k,String(s[k])]));
export function absolute(p) {need(typeof p === 'string' && p.length <= 4096 && isAbsolute(p) && resolve(p) === p && !/[\\\x00-\x1f\x7f]/.test(p),'E_CONFIRM_PATH'); return p;}
export async function privateDirectory(p, mode = 0o700) {
  absolute(p); need(process.platform !== 'win32' && typeof process.getuid === 'function','E_CONFIRM_POSIX');
  const uid=BigInt(process.getuid()); let leaf;
  for(let q=p;;q=dirname(q)) {
    const s=await fs.lstat(q,{bigint:true});
    need(s.isDirectory()&&!s.isSymbolicLink()&&(s.uid===uid||s.uid===0n)&&(!(s.mode&0o022n)||s.uid===0n&&Boolean(s.mode&0o1000n)),'E_CONFIRM_DIRECTORY');
    if(q===p){need(s.uid===uid&&(s.mode&0o7777n)===BigInt(mode),'E_CONFIRM_PRIVATE_DIRECTORY');leaf=s;}
    if(dirname(q)===q)return leaf;
  }
}
export async function checkedFile(p,{limit=LIMIT,collect=true,mode=0o600}={}) {
  absolute(p); const s=await fs.lstat(p,{bigint:true});
  need(s.isFile()&&!s.isSymbolicLink()&&s.uid===BigInt(process.getuid())&&s.nlink===1n&&(s.mode&0o7777n)===BigInt(mode)&&s.size<=BigInt(limit),'E_CONFIRM_FILE');
  const h=await fs.open(p,constants.O_RDONLY|constants.O_NOFOLLOW), sum=createHash('sha256'), parts=[], buffer=Buffer.alloc(65536);
  try {need(same(s,await h.stat({bigint:true})),'E_CONFIRM_CHANGED');for(let n=0;n<Number(s.size);){const r=await h.read(buffer,0,Math.min(buffer.length,Number(s.size)-n),n);need(r.bytesRead>0,'E_CONFIRM_CHANGED');n+=r.bytesRead;sum.update(buffer.subarray(0,r.bytesRead));if(collect)parts.push(Buffer.from(buffer.subarray(0,r.bytesRead)));}need(same(s,await h.stat({bigint:true}))&&same(s,await fs.lstat(p,{bigint:true})),'E_CONFIRM_CHANGED');return {sha256:sum.digest('hex'),before:s,bytes:collect?Buffer.concat(parts):undefined};}finally{await h.close();}
}
export async function syncDirectory(p) {const h=await fs.open(p,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);try{await h.sync();}finally{await h.close();}}
export async function publish(p,value,{limit=LIMIT}={}) {
  const bytes=encode(value);need(Number.isSafeInteger(limit)&&limit>=1&&limit<=32*1024**2&&bytes.length<=limit,'E_CONFIRM_RECORD_SIZE');const h=await fs.open(p,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
  try{for(let n=0;n<bytes.length;){const r=await h.write(bytes,n,bytes.length-n,n);need(r.bytesWritten>0,'E_CONFIRM_WRITE');n+=r.bytesWritten;}await h.sync();}finally{await h.close();}await syncDirectory(dirname(p));
}
export async function readJson(p,options) {const f=await checkedFile(p,options);let value;try{value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(f.bytes));}catch{need(false,'E_CONFIRM_JSON');}return {...f,value};}
export function receiptKey(publicKey,expected) {const key=createPublicKey(publicKey);need(key.asymmetricKeyType==='ed25519','E_CONFIRM_SIGNER');const sha256=digest(key.export({format:'der',type:'spki'}));need(expected===undefined||expected===sha256,'E_CONFIRM_SIGNER');return {key,sha256};}
export function verifyBackupReceipt(raw,publicKey,expectedSigner) {
  need(raw&&Object.getPrototypeOf(raw)===Object.prototype&&Object.keys(raw).join(',')==='receiptId,payload,signature','E_CONFIRM_RECEIPT');
  const p=raw.payload;need(p&&Object.keys(p).join(',')===KEYS.join(',')&&p.format===RECEIPT_PURPOSE&&UUID.test(p.jobId)&&['itemId','cipherSha256','recipientSpkiSha256','descriptorSha256','backupManifestSha256','plaintextSha256','signerSpkiSha256'].every(k=>hash(p[k])),'E_CONFIRM_RECEIPT');
  need(['receivedAt','verifiedAt'].every(k=>typeof p[k]==='string'&&new Date(p[k]).toISOString()===p[k])&&Date.parse(p.receivedAt)<=Date.parse(p.verifiedAt)&&Number.isSafeInteger(p.verifiedFiles)&&p.verifiedFiles>0&&p.verifiedFiles<=100000&&p.restoreExitCode===0&&p.gcmAuthenticated===true&&p.restored===true,'E_CONFIRM_RECEIPT');
  const signer=receiptKey(publicKey,expectedSigner);need(signer.sha256===p.signerSpkiSha256&&typeof raw.signature==='string'&&/^[A-Za-z0-9+/]{86}==$/.test(raw.signature),'E_CONFIRM_SIGNATURE');
  const bytes=encode(p),signature=Buffer.from(raw.signature,'base64');need(raw.receiptId===digest(Buffer.concat([DOMAIN,bytes]))&&verify(null,Buffer.concat([DOMAIN,bytes]),signer.key,signature),'E_CONFIRM_SIGNATURE');return structuredClone(raw);
}
async function child(executable,args,signal) {
  need(!signal?.aborted,'E_CANCELLED');return new Promise((done,reject)=>{
    let p,bytes=0,failed=false;try{p=spawn(executable,args,{shell:false,env:{PATH:'/usr/bin:/bin',NODE_OPTIONS:'',TSX_DISABLE_CACHE:'1',NODE_DISABLE_COMPILE_CACHE:'1'},stdio:['ignore','pipe','pipe']});}catch{return reject(Object.assign(Error('E_CONFIRM_CHILD'),{code:'E_CONFIRM_CHILD'}));}
    const stop=()=>{failed=true;p.kill('SIGTERM');};signal?.addEventListener('abort',stop,{once:true});if(signal?.aborted)stop();
    for(const stream of [p.stdout,p.stderr]){stream.on('data',b=>{bytes+=b.length;if(bytes>LIMIT)stop();});stream.on('error',stop);}p.on('error',()=>{failed=true;});
    p.on('close',(exitCode,signalCode)=>{signal?.removeEventListener('abort',stop);if(failed||exitCode!==0||signalCode!==null)return reject(Object.assign(Error('E_CONFIRM_CHILD'),{code:'E_CONFIRM_CHILD'}));done({exitCode,signal:null,closed:true});});
  });
}
async function verificationEnvironment(c,{signal}={}) {
  need(!signal?.aborted,'E_CANCELLED');
  need(c?.format==='tongzhou-backup-local-verification-v1','E_CONFIRM_CONFIG');
  const expectedSchema=Object.hasOwn(c,'expectedDatabaseSchemaVersion')?c.expectedDatabaseSchemaVersion:21;need(expectedSchema===21||expectedSchema===22||expectedSchema===23,'E_CONFIRM_DATABASE_SCHEMA');
  for(const k of ['receivedRoot','workRoot','receiptsRoot'])await privateDirectory(c[k]);
  for(const k of ['decryptionKeyFile','signingKeyFile'])await privateDirectory(dirname(absolute(c[k])));
  need(c.decryptionKeyFile!==c.signingKeyFile,'E_CONFIRM_SIGNER_SEPARATION');
  const binaries=[c.python,c.extractor,c.node,c.restore,c.loader];
  need(binaries.every(x=>x&&hash(x.sha256)&&isAbsolute(x.path))&&c.node.path===process.execPath,'E_CONFIRM_PIN');
  const pins=[];for(const x of binaries){need(!signal?.aborted,'E_CANCELLED');const s=await fs.lstat(x.path,{bigint:true});need(s.isFile()&&!s.isSymbolicLink()&&!(s.mode&0o022n),'E_CONFIRM_PIN');const h=await fs.open(x.path,constants.O_RDONLY|constants.O_NOFOLLOW);try{const sum=createHash('sha256');for await(const b of h.createReadStream({autoClose:false})){need(!signal?.aborted,'E_CANCELLED');sum.update(b);}need(!signal?.aborted,'E_CANCELLED');need(sum.digest('hex')===x.sha256&&same(s,await h.stat({bigint:true}))&&same(s,await fs.lstat(x.path,{bigint:true})),'E_CONFIRM_PIN');pins.push({path:x.path,before:s});}finally{await h.close();}}
  return {expectedSchema,pins};
}
/** Local-only preflight. Check only the explicitly selected backup keys and
 * pinned restore files. No backup item, work tree, subprocess or receipt. */
export async function inspectBackupVerificationConfiguration(c,{signal}={}) {
  need(!signal?.aborted,'E_CANCELLED');
  const maximum=c?.maxRunMs??3600000;
  need(Number.isSafeInteger(maximum)&&maximum>=60000&&maximum<=3600000,'E_CONFIRM_DEADLINE');
  need(Number.isSafeInteger(c?.maxBytes)&&c.maxBytes>0&&c.maxBytes<=MAX_PLAINTEXT_BYTES&&Number.isSafeInteger(c.minimumFreeBytes)&&c.minimumFreeBytes>=0,'E_CONFIRM_SPACE');
  const {expectedSchema,pins}=await verificationEnvironment(c,{signal});let decryptBytes,signingBytes;
  const selected=[];
  try {
    const decrypt=await checkedFile(c.decryptionKeyFile,{limit:16384});decryptBytes=decrypt.bytes;selected.push({path:c.decryptionKeyFile,before:decrypt.before});
    // Match the recipient envelope's exact supported canonical PKCS8 identity.
    const kind='PRIVATE KEY';
    need(decryptBytes.length>0&&decryptBytes.length<=4096&&new RegExp(`^-----BEGIN ${kind}-----\\n(?:[A-Za-z0-9+/]{1,64}={0,2}\\n)+-----END ${kind}-----\\n$`).test(decryptBytes.toString('ascii')),'E_CONFIRM_RECIPIENT');
    let key;try{key=createPrivateKey({key:decryptBytes,format:'pem',type:'pkcs8'});}catch{need(false,'E_CONFIRM_RECIPIENT');}
    need(key.asymmetricKeyType==='rsa'&&key.asymmetricKeyDetails?.modulusLength===3072&&key.asymmetricKeyDetails?.publicExponent===65537n&&Buffer.from(key.export({format:'pem',type:'pkcs8'})).equals(decryptBytes),'E_CONFIRM_RECIPIENT');
    need(hash(c.recipientSpkiSha256)&&digest(createPublicKey(key).export({format:'der',type:'spki'}))===c.recipientSpkiSha256,'E_CONFIRM_RECIPIENT');
    const signing=await checkedFile(c.signingKeyFile,{limit:4096});signingBytes=signing.bytes;selected.push({path:c.signingKeyFile,before:signing.before});
    let signingKey;try{signingKey=createPrivateKey(signingBytes);}catch{need(false,'E_CONFIRM_SIGNER');}
    need(signingKey.asymmetricKeyType==='ed25519'&&hash(c.signerSpkiSha256),'E_CONFIRM_SIGNER');
    receiptKey(createPublicKey(signingKey).export({format:'pem',type:'spki'}),c.signerSpkiSha256);
    for(const pin of pins)need(same(pin.before,await fs.lstat(pin.path,{bigint:true})),'E_CONFIRM_PIN');
    for(const file of selected)need(same(file.before,await fs.lstat(file.path,{bigint:true})),'E_CONFIRM_CHANGED');
    need(!signal?.aborted,'E_CANCELLED');
    return {format:'tongzhou-backup-verification-local-preflight-v1',ready:true,scope:'local-configuration-and-selected-files',expectedDatabaseSchemaVersion:expectedSchema,pinnedPrograms:pins.length,selectedKeyIdentitiesMatched:true,restored:false,networkChecked:false};
  }finally{decryptBytes?.fill(0);signingBytes?.fill(0);}
}
/** All paths are private, trusted local configuration, never request data.
 * Pin exact executable/source SHA values before running the existing restore.
 * Failed work and a new immutable failed receipt are retained for inspection. */
async function verifyLocalBackup(c,{itemId,signal,recordWorkspaceProof=false}={}) {
  need(c?.format==='tongzhou-backup-local-verification-v1'&&hash(itemId),'E_CONFIRM_CONFIG');
  const {expectedSchema,pins}=await verificationEnvironment(c);
  const root=join(c.receivedRoot,'item-'+itemId);await privateDirectory(root);
  const descriptor=await readJson(join(root,'delivery.json')),pending=await readJson(join(root,'receipt.pending.json')),d=descriptor.value,p=pending.value;
  need(d.itemId===itemId&&d.status==='ready'&&d.gcmAuthenticated===false&&d.recipientSpkiSha256===c.recipientSpkiSha256&&hash(d.envelopeSha256)&&d.binding&&UUID.test(d.binding.jobId)&&digest(JSON.stringify({...d.binding,recipientSpkiSha256:d.recipientSpkiSha256}))===itemId,'E_CONFIRM_DESCRIPTOR');
  need(p.itemId===itemId&&p.descriptorSha256===descriptor.sha256&&p.envelopeSha256===d.envelopeSha256&&p.envelopeBytes===d.envelopeBytes&&p.confirmation==='pending-local'&&p.gcmAuthenticated===false&&p.remoteAcknowledged===false&&p.durable===true,'E_CONFIRM_PENDING');
  const attempt=randomUUID(),work=join(c.workRoot,'verify-'+attempt),failure=join(c.receiptsRoot,'failed-'+attempt+'.json');await fs.mkdir(work,{mode:0o700});await syncDirectory(c.workRoot);
  let decryptKey,signingBytes;
  try {
    const space=await fs.statfs(work,{bigint:true});need(Number.isSafeInteger(c.maxBytes)&&c.maxBytes>=d.envelopeBytes&&Number.isSafeInteger(c.minimumFreeBytes)&&c.minimumFreeBytes>=0&&space.bavail*space.bsize>=3n*BigInt(d.plaintextBytes)+BigInt(c.minimumFreeBytes),'E_CONFIRM_SPACE');
    decryptKey=(await checkedFile(c.decryptionKeyFile,{limit:16384})).bytes;
    const authenticated=await decryptRecipientBackupEnvelope({source:join(root,'backup.tzenc'),output:join(work,'archive.tar'),privateKey:decryptKey,expectedBinding:d.binding,expectedEnvelopeSha256:d.envelopeSha256,maxBytes:c.maxBytes,signal});decryptKey.fill(0);decryptKey=undefined;
    need(authenticated.gcmAuthenticated&&authenticated.recipientMatched&&authenticated.plaintextSha256===d.plaintextSha256&&authenticated.plaintextBytes===d.plaintextBytes,'E_CONFIRM_AUTHENTICATION');
    const extracted=join(work,'extracted'),restored=join(work,'restored');
    await child(c.python.path,[c.extractor.path,join(work,'archive.tar'),extracted,String(c.maxBytes)],signal);
    const manifest=await readJson(join(extracted,'manifest.json'),{limit:16*1024**2});need(manifest.sha256===d.binding.backupManifestSha256&&Array.isArray(manifest.value.files)&&manifest.value.files.length>0,'E_CONFIRM_MANIFEST');
    const checkSchema=path=>{const db=new DatabaseSync(path,{readOnly:true});try{need(db.prepare('PRAGMA user_version').get().user_version===expectedSchema&&db.prepare('PRAGMA quick_check(1)').get().quick_check==='ok','E_CONFIRM_DATABASE_SCHEMA');}finally{db.close();}};checkSchema(join(extracted,'data/workbench.sqlite'));
    for(const pin of pins)need(same(pin.before,await fs.lstat(pin.path,{bigint:true})),'E_CONFIRM_PIN');
    const restoredChild=await child(c.node.path,['--import',c.loader.path,c.restore.path,'restore',extracted,restored],signal);
    checkSchema(join(restored,'data/workbench.sqlite'));
    // The product restore validates the full manifest/database and intentionally
    // rewrites device-local paths. Verify all other restored bytes independently.
    for(const f of manifest.value.files){need(typeof f.path==='string'&&hash(f.hash)&&!isAbsolute(f.path)&&!f.path.includes('\\')&&f.path.split('/').every(n=>n&&n!=='.'&&n!=='..'),'E_CONFIRM_MANIFEST');const source=await checkedFile(join(extracted,f.path),{limit:c.maxBytes,collect:false});need(source.sha256===f.hash,'E_CONFIRM_RESTORE_HASH');const target=await checkedFile(join(restored,f.path),{limit:c.maxBytes,collect:false});if(f.path!=='data/workbench.sqlite')need(target.sha256===f.hash,'E_CONFIRM_RESTORE_HASH');}
    need(same(pending.before,await fs.lstat(join(root,'receipt.pending.json'),{bigint:true}))&&same(descriptor.before,await fs.lstat(join(root,'delivery.json'),{bigint:true})),'E_CONFIRM_CHANGED');
    need((await checkedFile(join(root,'backup.tzenc'),{limit:c.maxBytes,collect:false})).sha256===d.envelopeSha256,'E_CONFIRM_CHANGED');
    signingBytes=(await checkedFile(c.signingKeyFile,{limit:4096})).bytes;const signingKey=createPrivateKey(signingBytes);need(signingKey.asymmetricKeyType==='ed25519','E_CONFIRM_SIGNER');const signer=receiptKey(createPublicKey(signingKey).export({format:'pem',type:'spki'}),c.signerSpkiSha256);
    const payload={format:RECEIPT_PURPOSE,jobId:d.binding.jobId,itemId,cipherSha256:d.envelopeSha256,recipientSpkiSha256:d.recipientSpkiSha256,descriptorSha256:descriptor.sha256,backupManifestSha256:manifest.sha256,plaintextSha256:d.plaintextSha256,receivedAt:new Date(Number(pending.before.mtimeNs/1000000n)).toISOString(),verifiedAt:new Date().toISOString(),verifiedFiles:manifest.value.files.length,restoreExitCode:restoredChild.exitCode,gcmAuthenticated:true,restored:true,signerSpkiSha256:signer.sha256};
    const bytes=Buffer.concat([DOMAIN,encode(payload)]),receipt={receiptId:digest(bytes),payload,signature:sign(null,bytes,signingKey).toString('base64')};
    if(recordWorkspaceProof)await recordVerifiedWorkspace(c,{work,manifest:manifest.value,receipt,signal});
    await publish(join(c.receiptsRoot,'receipt-'+receipt.receiptId+'.json'),receipt);return receipt;
  }catch(e){await publish(failure,{format:'tongzhou-backup-verification-failure-v1',attemptId:attempt,itemId,error:/^E_[A-Z0-9_]+$/.test(e?.code)?e.code:'E_CONFIRM_FAILED',gcmAuthenticated:false,restored:false,remoteAcknowledged:false});throw e;}
  finally{decryptKey?.fill(0);signingBytes?.fill(0);}
}
export async function authenticateAndRestoreBackup(c,{itemId,signal,recordWorkspaceProof=false}={}) {
  const maximum=c?.maxRunMs??3600000;need(Number.isSafeInteger(maximum)&&maximum>=60000&&maximum<=3600000,'E_CONFIRM_DEADLINE');const control=new AbortController(),stop=()=>control.abort(),timer=setTimeout(stop,maximum);signal?.addEventListener('abort',stop,{once:true});if(signal?.aborted)stop();
  try{return await verifyLocalBackup(c,{itemId,signal:control.signal,recordWorkspaceProof});}finally{clearTimeout(timer);signal?.removeEventListener('abort',stop);}
}

const WORK_PROOF_LIMIT=32*1024**2;
const directoryIdentity=s=>Object.fromEntries(['dev','ino','uid','gid','mode'].map(k=>[k,String(s[k])]));
const contained=(root,path)=>{const value=relative(root,path);return value!==''&&value!=='..'&&!value.startsWith('..'+sep)&&!isAbsolute(value);};
const workFileNames=manifest=>['archive.tar','extracted/manifest.json',...manifest.files.flatMap(f=>['extracted/'+f.path,'restored/'+f.path])].sort();
async function workspaceInventory(c,work,expected,signal) {
  const files=[],directories=[],expectedSet=new Set(expected);let count=0;
  const walk=async(path,name='')=>{
    need(!signal?.aborted,'E_CANCELLED');need(++count<=300000,'E_CONFIRM_WORK_ENTRIES');
    const s=await fs.lstat(path,{bigint:true});need(!s.isSymbolicLink()&&s.uid===BigInt(process.getuid()),'E_CONFIRM_WORK_CHANGED');
    if(s.isDirectory()){
      need((s.mode&0o7777n)===0o700n,'E_CONFIRM_WORK_CHANGED');directories.push({path:name,identity:directoryIdentity(s)});
      for(const entry of (await fs.readdir(path)).sort()){need(entry&&!/[\\\x00-\x1f\x7f]/.test(entry),'E_CONFIRM_WORK_CHANGED');await walk(join(path,entry),name?name+'/'+entry:entry);}
      need(same(s,await fs.lstat(path,{bigint:true})),'E_CONFIRM_WORK_CHANGED');
    }else{
      need(s.isFile()&&s.nlink===1n&&expectedSet.has(name),'E_CONFIRM_WORK_CHANGED');
      const file=await checkedFile(path,{limit:c.maxBytes,collect:false});files.push({path:name,sha256:file.sha256,identity:identity(file.before)});
    }
  };await walk(work);
  need(JSON.stringify(files.map(x=>x.path).sort())===JSON.stringify(expected),'E_CONFIRM_WORK_SET');return {files,directories};
}
async function recordVerifiedWorkspace(c,{work,manifest,receipt,signal}) {
  need(contained(c.workRoot,work)&&dirname(work)===c.workRoot&&/^verify-[a-f0-9-]{36}$/.test(relative(c.workRoot,work)),'E_CONFIRM_WORK_PATH');
  const expected=workFileNames(manifest),inventory=await workspaceInventory(c,work,expected,signal);
  const byPath=new Map(inventory.files.map(x=>[x.path,x]));
  need(byPath.get('archive.tar')?.sha256===receipt.payload.plaintextSha256&&byPath.get('extracted/manifest.json')?.sha256===receipt.payload.backupManifestSha256,'E_CONFIRM_WORK_HASH');
  for(const f of manifest.files)need(byPath.get('extracted/'+f.path)?.sha256===f.hash&&(f.path==='data/workbench.sqlite'||byPath.get('restored/'+f.path)?.sha256===f.hash),'E_CONFIRM_WORK_HASH');
  const proof={format:'tongzhou-backup-verified-workspace-v1',receiptId:receipt.receiptId,itemId:receipt.payload.itemId,jobId:receipt.payload.jobId,workRoot:c.workRoot,workName:relative(c.workRoot,work),...inventory};
  await publish(join(c.receiptsRoot,'workspace-'+receipt.receiptId+'.json'),proof,{limit:WORK_PROOF_LIMIT});return proof;
}
/** Only an authenticated, manifest-verified workspace from this exact receipt
 * may be removed. Unknown/extra/changed files and interrupted cleanup stop.
 * Received ciphertext, other attempts, failed work and user data are untouched. */
export async function cleanupVerifiedBackupWorkspace(c,{receipt,signal}={}) {
  const verified=verifyBackupReceipt(receipt,c.signerPublicKey,c.signerSpkiSha256);await privateDirectory(c.workRoot);await privateDirectory(c.receiptsRoot);
  const saved=(await readJson(join(c.receiptsRoot,'receipt-'+verified.receiptId+'.json'))).value;need(JSON.stringify(saved)===JSON.stringify(verified),'E_CONFIRM_WORK_RECEIPT');
  const proofFile=await readJson(join(c.receiptsRoot,'workspace-'+verified.receiptId+'.json'),{limit:WORK_PROOF_LIMIT}),proof=proofFile.value;
  need(proof?.format==='tongzhou-backup-verified-workspace-v1'&&proof.receiptId===verified.receiptId&&proof.itemId===verified.payload.itemId&&proof.jobId===verified.payload.jobId&&proof.workRoot===c.workRoot&&/^verify-[a-f0-9-]{36}$/.test(proof.workName)&&Array.isArray(proof.files)&&Array.isArray(proof.directories),'E_CONFIRM_WORK_PROOF');
  const work=join(c.workRoot,proof.workName);need(dirname(work)===c.workRoot&&contained(c.workRoot,work),'E_CONFIRM_WORK_PATH');
  const intentPath=join(c.receiptsRoot,'cleanup-'+verified.receiptId+'.json'),donePath=join(c.receiptsRoot,'cleaned-'+verified.receiptId+'.json');
  try{const done=(await readJson(donePath)).value;need(done.format==='tongzhou-backup-workspace-cleaned-v1'&&done.receiptId===verified.receiptId&&done.proofSha256===proofFile.sha256,'E_CONFIRM_WORK_CHANGED');try{await fs.lstat(work);need(false,'E_CONFIRM_WORK_CHANGED');}catch(e){if(e.code!=='ENOENT')throw e;}return {...done,reused:true};}catch(e){if(e.code!=='ENOENT')throw e;}
  try{await fs.lstat(intentPath);need(false,'E_CONFIRM_WORK_CLEANUP_UNCERTAIN');}catch(e){if(e.code!=='ENOENT')throw e;}
  const manifest=await readJson(join(work,'extracted/manifest.json'),{limit:16*1024**2});need(manifest.sha256===verified.payload.backupManifestSha256&&Array.isArray(manifest.value.files),'E_CONFIRM_WORK_HASH');
  const inventory=await workspaceInventory(c,work,workFileNames(manifest.value),signal);need(JSON.stringify(inventory)===JSON.stringify({files:proof.files,directories:proof.directories}),'E_CONFIRM_WORK_CHANGED');
  await publish(intentPath,{format:'tongzhou-backup-workspace-cleanup-intent-v1',receiptId:verified.receiptId,proofSha256:proofFile.sha256});
  const directoryMap=new Map(proof.directories.map(dir=>[dir.path,dir]));
  for(const file of [...proof.files].sort((a,b)=>a.path==='archive.tar'?1:b.path==='archive.tar'?-1:b.path.localeCompare(a.path))){
    need(!signal?.aborted,'E_CANCELLED');for(let path=dirname(file.path);;path=dirname(path)){const dir=directoryMap.get(path==='.'?'':path);need(dir,'E_CONFIRM_WORK_PATH');const value=await privateDirectory(join(work,dir.path));need(JSON.stringify(directoryIdentity(value))===JSON.stringify(dir.identity),'E_CONFIRM_WORK_CHANGED');if(path==='.')break;}
    const path=join(work,file.path);need(contained(work,path),'E_CONFIRM_WORK_PATH');const actual=await checkedFile(path,{limit:c.maxBytes,collect:false});need(actual.sha256===file.sha256&&JSON.stringify(identity(actual.before))===JSON.stringify(file.identity),'E_CONFIRM_WORK_CHANGED');await fs.unlink(path);await syncDirectory(dirname(path));
  }
  for(const dir of [...proof.directories].sort((a,b)=>b.path.length-a.path.length)){const path=join(work,dir.path),actual=await privateDirectory(path);need(JSON.stringify(directoryIdentity(actual))===JSON.stringify(dir.identity),'E_CONFIRM_WORK_CHANGED');await fs.rmdir(path);await syncDirectory(dirname(path));}
  const done={format:'tongzhou-backup-workspace-cleaned-v1',receiptId:verified.receiptId,proofSha256:proofFile.sha256,files:proof.files.length,cleanedAt:new Date().toISOString()};await publish(donePath,done);return {...done,reused:false};
}
/** Creates NEW dedicated keys only; never imports or converts an SSH key. */
export async function createBackupReceiptSigningKey({privateKeyFile,publicKeyFile}) {
  absolute(privateKeyFile);absolute(publicKeyFile);need(privateKeyFile!==publicKeyFile,'E_CONFIRM_PATH');await privateDirectory(dirname(privateKeyFile));await privateDirectory(dirname(publicKeyFile));
  for(const p of [privateKeyFile,publicKeyFile]){try{await fs.lstat(p);need(false,'E_CONFIRM_KEY_EXISTS');}catch(e){if(e.code!=='ENOENT')throw e;}}
  const pair=generateKeyPairSync('ed25519'),secret=Buffer.from(pair.privateKey.export({format:'pem',type:'pkcs8'})),publicBytes=Buffer.from(pair.publicKey.export({format:'pem',type:'spki'}));
  try{for(const [p,b] of [[privateKeyFile,secret],[publicKeyFile,publicBytes]]){const h=await fs.open(p,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);try{await h.writeFile(b);await h.sync();}finally{await h.close();}await syncDirectory(dirname(p));}return {format:'tongzhou-backup-receipt-signing-key-v1',purpose:RECEIPT_PURPOSE,signerSpkiSha256:digest(pair.publicKey.export({format:'der',type:'spki'})),privateKeyPrinted:false};}finally{secret.fill(0);}
}
function confirmationShape(c) {
  const keys=['format','baseUrl','acksRoot','signerPublicKey','signerSpkiSha256','timeoutMs'],extras=c?.caFile!==undefined?['caFile','caSha256']:[];
  need(c&&Object.keys(c).length===keys.length+extras.length&&[...keys,...extras].every(k=>Object.hasOwn(c,k))&&c.format==='tongzhou-backup-signed-confirmation-https-v1'&&Number.isSafeInteger(c.timeoutMs)&&c.timeoutMs>=1000&&c.timeoutMs<=30000,'E_CONFIRM_HTTPS_CONFIG');
}
function confirmationOrigin(c) {
  const base=new URL(c.baseUrl);need(base.protocol==='https:'&&!base.username&&!base.password&&!base.search&&!base.hash&&base.pathname==='/'&&base.origin===c.baseUrl,'E_CONFIRM_HTTPS_URL');return base;
}
async function confirmationFiles(c) {
  await privateDirectory(c.acksRoot);
  let ca;if(c.caFile!==undefined){await privateDirectory(dirname(absolute(c.caFile)));const f=await checkedFile(c.caFile);need(hash(c.caSha256)&&f.sha256===c.caSha256,'E_CONFIRM_HTTPS_CA');ca=f.bytes;}
  return ca;
}
/** No TLS request, acknowledgement write, receipt generation or scheduler. */
export async function inspectBackupConfirmationConfiguration(c,{signal}={}) {
  need(!signal?.aborted,'E_CANCELLED');confirmationShape(c);need(hash(c.signerSpkiSha256),'E_CONFIRM_SIGNER');receiptKey(c.signerPublicKey,c.signerSpkiSha256);confirmationOrigin(c);await confirmationFiles(c);need(!signal?.aborted,'E_CANCELLED');
  return {format:'tongzhou-backup-confirmation-local-preflight-v1',ready:true,scope:'local-configuration-and-selected-files',caPinned:c.caFile!==undefined,networkChecked:false,remoteAcknowledged:false};
}
/** Independent signed HTTPS confirmation: no cookies, SSH command, redirects,
 * retries, global TLS changes or account credential. Optional CA is an exact
 * trusted administrator pin, useful for an isolated synthetic TLS fixture. */
export async function sendBackupReceipt(c,{receipt,signal}={}) {
  confirmationShape(c);
  const signed=verifyBackupReceipt(receipt,c.signerPublicKey,c.signerSpkiSha256),base=confirmationOrigin(c),ca=await confirmationFiles(c);
  const path=join(c.acksRoot,'ack-'+signed.receiptId+'.json'),bindingKeys=['jobId','itemId','cipherSha256','recipientSpkiSha256','descriptorSha256','backupManifestSha256','plaintextSha256'];
  const matches=server=>{const r=verifyBackupReceipt(server,c.signerPublicKey,c.signerSpkiSha256);need(bindingKeys.every(k=>r.payload[k]===signed.payload[k]),'E_CONFIRM_HTTPS_BINDING');return r;};
  try{const prior=(await readJson(path)).value;need(prior.format==='tongzhou-backup-independent-https-ack-v1'&&prior.originSha256===digest(base.origin)&&prior.localReceiptId===signed.receiptId&&prior.remoteAcknowledged===true,'E_CONFIRM_HTTPS_ACK');matches(prior.serverReceipt);return {...prior,reused:true};}catch(e){if(e.code!=='ENOENT')throw e;}
  need(!signal?.aborted,'E_CANCELLED');const target=new URL('/api/backups/'+signed.payload.itemId+'/confirm',base),body=encode(signed);
  const remote=await new Promise((done,reject)=>{
    let request,timer,responseValue,failure;const stop=()=>request.destroy(Object.assign(Error('E_CONFIRM_HTTPS_CANCELLED'),{code:'E_CONFIRM_HTTPS_CANCELLED'}));
    try{request=https.request(target,{method:'POST',agent:false,rejectUnauthorized:true,...(ca?{ca}:{}),headers:{'Content-Type':'application/json','Content-Length':body.length,'Accept':'application/json'}},response=>{
      const parts=[];let bytes=0;response.on('data',part=>{bytes+=part.length;if(bytes>8192){failure=Object.assign(Error('E_CONFIRM_HTTPS_RESPONSE'),{code:'E_CONFIRM_HTTPS_RESPONSE'});request.destroy(failure);}else parts.push(part);});response.on('error',e=>{failure=e;request.destroy(e);});
      response.on('end',()=>{try{need(response.statusCode===200,'E_CONFIRM_HTTPS_STATUS');const value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(parts)));need(value.format==='tongzhou-backup-server-confirmation-v1'&&value.itemId===signed.payload.itemId&&typeof value.confirmedAt==='string'&&Number.isFinite(Date.parse(value.confirmedAt)),'E_CONFIRM_HTTPS_RESPONSE');responseValue={confirmedAt:value.confirmedAt,receipt:matches(value.receipt)};}catch(e){failure=e;request.destroy(e);}});
    });}catch(e){reject(e);return;}
    request.on('error',e=>{failure=e;});request.on('close',()=>{clearTimeout(timer);signal?.removeEventListener('abort',stop);if(failure||!responseValue)reject(failure??Object.assign(Error('E_CONFIRM_HTTPS_CLOSED'),{code:'E_CONFIRM_HTTPS_CLOSED'}));else done(responseValue);});timer=setTimeout(stop,c.timeoutMs);signal?.addEventListener('abort',stop,{once:true});if(signal?.aborted)stop();else request.end(body);
  });
  const ack={format:'tongzhou-backup-independent-https-ack-v1',originSha256:digest(base.origin),localReceiptId:signed.receiptId,confirmedAt:remote.confirmedAt,serverReceipt:remote.receipt,remoteAcknowledged:true};await publish(path,ack);return {...ack,reused:false};
}
export async function backupConfirmationCli(argv,{signal}={}) {
  if(argv[0]==='keygen'){need(argv.length===5&&argv[1]==='--private-key-file'&&argv[3]==='--public-key-file','E_CONFIRM_ARGUMENT');return createBackupReceiptSigningKey({privateKeyFile:argv[2],publicKeyFile:argv[4]});}
  if(argv[0]==='send'){need(argv.length===5&&argv[1]==='--config'&&argv[3]==='--receipt','E_CONFIRM_ARGUMENT');await privateDirectory(dirname(absolute(argv[2])));await privateDirectory(dirname(absolute(argv[4])));return sendBackupReceipt((await readJson(argv[2])).value,{receipt:(await readJson(argv[4])).value,signal});}
  need(argv.length===5&&argv[0]==='verify'&&argv[1]==='--config'&&argv[3]==='--item-id','E_CONFIRM_ARGUMENT');await privateDirectory(dirname(absolute(argv[2])));const c=await readJson(argv[2]);return authenticateAndRestoreBackup(c.value,{itemId:argv[4],signal});
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){const control=new AbortController(),stop=()=>control.abort();process.once('SIGINT',stop);process.once('SIGTERM',stop);try{process.stdout.write(JSON.stringify(await backupConfirmationCli(process.argv.slice(2),{signal:control.signal}))+'\n');}catch(e){process.stdout.write(JSON.stringify({status:'failed',code:/^E_[A-Z0-9_]+$/.test(e?.code)?e.code:'E_CONFIRM_FAILED'})+'\n');process.exitCode=1;}finally{process.removeListener('SIGINT',stop);process.removeListener('SIGTERM',stop);}}
