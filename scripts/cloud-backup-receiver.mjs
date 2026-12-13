/** Private POSIX ciphertext receiver. The caller obtains configuration and an
 * authenticated, bounded transport through its trusted administrative channel.
 * No network CLI, private key, plaintext, remote acknowledgement or scheduler.
 * A completed receipt is pending locally; GCM authentication is a separate step.
 */
import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {createHash} from 'node:crypto';
import {dirname, isAbsolute, join, resolve} from 'node:path';
import {inspectRecipientBackupEnvelope, MAX_PLAINTEXT_BYTES} from './cloud-backup-envelope.mjs';
import {backupTransferProfile} from './cloud-backup-transfer-profile.mjs';

const JSON_LIMIT = 65536, RESERVE = 65536, RECORD_LIMIT = 256;
const CONFIG_KEYS = ['format', 'destRoot', 'expectedDeliveryConfigurationSha256', 'expectedOutboxConfigSha256', 'expectedOperationsConfigSha256', 'expectedSourceIdentity', 'expectedServiceConfigurationIdentity', 'recipientSpkiSha256', 'maxItemBytes', 'maxStoredBytes', 'minFreeBytes', 'chunkBytes'];
const BINDING_KEYS = ['jobId', 'operationsConfigSha256', 'sourceIdentity', 'serviceConfigurationIdentity', 'backupManifestSha256', 'outboxConfigSha256'];
const DESCRIPTOR_KEYS = ['format', 'status', 'itemId', 'binding', 'recipientSpkiSha256', 'plaintextBytes', 'plaintextSha256', 'envelopeBytes', 'envelopeSha256', 'sourceReadySha256', 'deliveryConfigurationSha256', 'gcmAuthenticated'];
const ID_KEYS = ['dev', 'ino', 'size', 'mode', 'uid', 'gid', 'nlink', 'mtimeNs', 'ctimeNs'];
const PARTIAL_NAMES = ['backup.partial', 'cursor.ndjson', 'delivery.json', 'intent.json'];
const COMPLETE_NAMES = ['backup.tzenc', 'cursor.ndjson', 'delivery.json', 'intent.json', 'receipt.pending.json'];
class ReceiverError extends Error {constructor(code, details = {}) {super(code); this.code = code; Object.assign(this, details);}}
const need = (value, code) => {if (!value) throw new ReceiverError(code);};
const abort = signal => need(!signal?.aborted, 'E_CANCELLED');
const sha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const positive = value => Number.isSafeInteger(value) && value > 0;
const canonical = value => Buffer.from(JSON.stringify(value) + '\n');
const fields = (value, keys, code = 'E_FIELDS') => need(value && Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)), code);
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const inode = (a, b) => a.dev === b.dev && a.ino === b.ino;
const same = (a, b) => ID_KEYS.every(key => a[key] === b[key]);
const stableDirectory = (a, b) => ['dev', 'ino', 'mode', 'uid', 'gid'].every(key => a[key] === b[key]);
const absolute = value => need(typeof value === 'string' && value.length <= 4096 && isAbsolute(value) && resolve(value) === value && !/[\\\x00-\x1f\x7f]/.test(value), 'E_PATH');
const errorCode = error => error?.code && /^E_[A-Z0-9_]{1,80}$/.test(error.code) ? error.code : ['ENOSPC', 'EDQUOT'].includes(error?.code) ? 'E_STORAGE_FULL' : 'E_IO';
const parse = bytes => {try {return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));} catch {throw new ReceiverError('E_JSON');}};
async function exists(path) {try {return await fs.lstat(path, {bigint: true});} catch (error) {if (error.code === 'ENOENT') return null; throw error;}}

function configuration(raw) {
  need(raw && Object.getPrototypeOf(raw) === Object.prototype && Object.keys(raw).length === CONFIG_KEYS.length && CONFIG_KEYS.every(key => Object.hasOwn(raw, key)), 'E_CONFIG');
  const c = Object.fromEntries(CONFIG_KEYS.map(key => [key, raw[key]]));
  const profile = backupTransferProfile(c.format, 'receiver');
  need(profile, 'E_CONFIG'); absolute(c.destRoot);
  need(CONFIG_KEYS.slice(2, 8).every(key => sha(c[key])), 'E_CONFIG');
  need([c.maxItemBytes, c.maxStoredBytes, c.minFreeBytes, c.chunkBytes].every(positive) && c.maxItemBytes <= MAX_PLAINTEXT_BYTES && c.maxStoredBytes >= c.maxItemBytes + RESERVE && c.chunkBytes >= 4096 && c.chunkBytes <= profile.chunkBytes, 'E_BUDGET');
  return Object.freeze(c);
}
/** Structural validation only; no transport, storage mutation or file reads. */
export {configuration as validateBackupReceiverConfiguration};
function description(response, itemId, c) {
  fields(response, ['format', 'descriptor', 'descriptorBase64', 'descriptorSha256', 'fileIdentity'], 'E_PROTOCOL');
  need(response.format === 'tongzhou-encrypted-backup-delivery-reader-description-v1', 'E_PROTOCOL');
  const d = response.descriptor; fields(d, DESCRIPTOR_KEYS, 'E_DESCRIPTOR'); fields(d.binding, BINDING_KEYS, 'E_BINDING');
  need(Object.keys(d).join(',') === DESCRIPTOR_KEYS.join(',') && Object.keys(d.binding).join(',') === BINDING_KEYS.join(','), 'E_DESCRIPTOR');
  const b = d.binding;
  need(typeof b.jobId === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(b.jobId) && BINDING_KEYS.slice(1).every(key => sha(b[key])), 'E_BINDING');
  need(b.operationsConfigSha256 === c.expectedOperationsConfigSha256 && b.sourceIdentity === c.expectedSourceIdentity && b.serviceConfigurationIdentity === c.expectedServiceConfigurationIdentity && b.outboxConfigSha256 === c.expectedOutboxConfigSha256 && d.recipientSpkiSha256 === c.recipientSpkiSha256 && d.deliveryConfigurationSha256 === c.expectedDeliveryConfigurationSha256, 'E_BINDING');
  need(d.format === 'tongzhou-encrypted-backup-delivery-item-v1' && d.status === 'ready' && d.itemId === itemId && digest(JSON.stringify({...b, recipientSpkiSha256: d.recipientSpkiSha256})) === itemId && d.gcmAuthenticated === false, 'E_DESCRIPTOR');
  need(positive(d.plaintextBytes) && positive(d.envelopeBytes) && d.plaintextBytes <= c.maxItemBytes && d.envelopeBytes <= c.maxItemBytes && d.envelopeBytes > d.plaintextBytes && ['plaintextSha256', 'envelopeSha256', 'sourceReadySha256', 'deliveryConfigurationSha256'].every(key => sha(d[key])), 'E_DESCRIPTOR');
  const ready = {format: 'tongzhou-encrypted-backup-outbox-ready-v1', status: 'ready', itemId, binding: b, recipientSpkiSha256: d.recipientSpkiSha256, plaintextBytes: d.plaintextBytes, plaintextSha256: d.plaintextSha256, envelopeBytes: d.envelopeBytes, envelopeSha256: d.envelopeSha256, archiveChildExits: [{exitCode: 0, signal: null, spawnError: false}, {exitCode: 0, signal: null, spawnError: false}], delivery: 'not-configured'};
  // Match outbox.publish's existing evidence bytes, not the compact transport.
  need(digest(Buffer.from(JSON.stringify(ready, null, 2) + '\n')) === d.sourceReadySha256, 'E_SOURCE_READY');
  const bytes = canonical(d); need(bytes.length <= JSON_LIMIT && typeof response.descriptorBase64 === 'string' && bytes.toString('base64') === response.descriptorBase64 && digest(bytes) === response.descriptorSha256, 'E_DESCRIPTOR_HASH');
  fields(response.fileIdentity, ID_KEYS, 'E_REMOTE_IDENTITY');
  need(Object.keys(response.fileIdentity).join(',') === ID_KEYS.join(',') && ID_KEYS.every(key => typeof response.fileIdentity[key] === 'string' && /^(0|[1-9][0-9]*)$/.test(response.fileIdentity[key]) && response.fileIdentity[key].length <= 30), 'E_REMOTE_IDENTITY');
  const id = response.fileIdentity;
  need(BigInt(id.size) === BigInt(d.envelopeBytes) && (BigInt(id.mode) & 0o7777n) === 0o640n && (BigInt(id.mode) & 0o170000n) === 0o100000n && id.nlink === '1', 'E_REMOTE_IDENTITY');
  // Snapshot transport-owned objects before subsequent asynchronous work.
  return JSON.parse(JSON.stringify(response));
}
async function request(transport, req, signal) {
  abort(signal); let response;
  try {response = await transport(req);} catch (error) {if (signal?.aborted) throw new ReceiverError('E_CANCELLED'); throw new ReceiverError('E_TRANSPORT', {transportCode: errorCode(error)});}
  abort(signal); return response;
}
function chunk(response, req) {
  fields(response, ['format', 'itemId', 'descriptorSha256', 'fileIdentity', 'offset', 'length', 'dataBase64', 'chunkSha256'], 'E_PROTOCOL');
  need(response.format === 'tongzhou-encrypted-backup-delivery-reader-chunk-v1' && response.itemId === req.itemId && response.descriptorSha256 === req.descriptorSha256 && equal(response.fileIdentity, req.fileIdentity) && response.offset === req.offset && response.length === req.length && typeof response.dataBase64 === 'string' && response.dataBase64.length === 4 * Math.ceil(req.length / 3) && sha(response.chunkSha256), 'E_PROTOCOL');
  const bytes = Buffer.from(response.dataBase64, 'base64'); need(bytes.length === req.length && bytes.toString('base64') === response.dataBase64 && digest(bytes) === response.chunkSha256, 'E_CHUNK_HASH'); return bytes;
}

async function anchors(path, uid, leases) {
  const entries = [];
  for (let p = path;; p = dirname(p)) {
    const s = await fs.lstat(p, {bigint: true});
    need(s.isDirectory() && !s.isSymbolicLink() && (s.uid === 0n || s.uid === BigInt(uid)) && (!(s.mode & 0o022n) || s.uid === 0n && Boolean(s.mode & 0o1000n)), 'E_DIRECTORY');
    if (p === path) need(s.uid === BigInt(uid) && (s.mode & 0o7777n) === 0o700n, 'E_PRIVATE_DIRECTORY');
    const h = p === path ? await fs.open(p, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW) : null, e = {path: p, h, before: s}; if (h) leases.add(e); entries.push(e);
    need((!h || same(s, await h.stat({bigint: true}))) && same(s, await fs.lstat(p, {bigint: true})), 'E_DIRECTORY_CHANGED');
    if (dirname(p) === p) break;
  }
  return entries;
}
async function checkAnchors(entries) {for (const e of entries) {const named = await fs.lstat(e.path, {bigint: true}), fd = e.h ? await e.h.stat({bigint: true}) : named; need(stableDirectory(e.before, named) && stableDirectory(e.before, fd), 'E_DIRECTORY_CHANGED');}}
async function close(e, leases) {try {await e.h.close();} catch {try {await e.h.close();} catch {} throw new ReceiverError('E_CLOSE');} finally {leases.delete(e);}}
async function closeAll(leases) {let failed = false; for (const e of [...leases].reverse()) try {await close(e, leases);} catch {failed = true;} need(!failed, 'E_CLOSE');}
function privateFile(s, uid, limit) {need(s.isFile() && !s.isSymbolicLink() && s.uid === BigInt(uid) && s.nlink === 1n && (s.mode & 0o7777n) === 0o600n && s.size <= BigInt(limit), 'E_PRIVATE_FILE');}
async function unchanged(e) {need(same(e.before, await e.h.stat({bigint: true})) && same(e.before, await fs.lstat(e.path, {bigint: true})), 'E_FILE_CHANGED');}
async function opened(path, uid, limit, leases, writable = false) {
  const s = await fs.lstat(path, {bigint: true}); privateFile(s, uid, limit);
  const h = await fs.open(path, (writable ? constants.O_RDWR : constants.O_RDONLY) | constants.O_NOFOLLOW), e = {path, h, before: s}; leases.add(e); await unchanged(e); return e;
}
async function created(path, uid, leases) {
  const h = await fs.open(path, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600), e = {path, h, before: null}; leases.add(e); e.before = await h.stat({bigint: true}); privateFile(e.before, uid, 0); await unchanged(e); return e;
}
async function refresh(e, uid, size) {const s = await e.h.stat({bigint: true}); privateFile(s, uid, size); need(inode(e.before, s) && s.size === BigInt(size) && same(s, await fs.lstat(e.path, {bigint: true})), 'E_FILE_CHANGED'); e.before = s;}
async function writeAll(e, bytes, offset) {for (let n = 0; n < bytes.length;) {const r = await e.h.write(bytes, n, bytes.length - n, offset + n); need(r.bytesWritten > 0, 'E_WRITE'); n += r.bytesWritten;}}
async function exact(e, offset, length) {const b = Buffer.alloc(length); for (let n = 0; n < length;) {const r = await e.h.read(b, n, length - n, offset + n); need(r.bytesRead > 0, 'E_FILE_CHANGED'); n += r.bytesRead;} return b;}
async function small(e, signal) {abort(signal); const b = await exact(e, 0, Number(e.before.size)); await unchanged(e); return b;}
async function writeJson(path, value, uid, leases) {
  const bytes = canonical(value); need(bytes.length <= JSON_LIMIT, 'E_JSON_SIZE'); const e = await created(path, uid, leases); await writeAll(e, bytes, 0); await e.h.sync(); await refresh(e, uid, bytes.length); need((await small(e)).equals(bytes), 'E_TARGET_HASH'); const identity = e.before; await close(e, leases); return identity;
}
async function verifyJson(path, bytes, uid, leases, signal) {const e = await opened(path, uid, JSON_LIMIT, leases); need((await small(e, signal)).equals(bytes), 'E_LOCAL_IDENTITY'); await close(e, leases);}
async function names(path, expected) {need(equal((await fs.readdir(path)).sort(), [...expected].sort()), 'E_ITEM_INCOMPLETE');}
async function stored(root, uid) {
  let total = 0n, count = 0;
  const walk = async (p, depth) => {need(++count <= 10000 && depth <= 16, 'E_STORAGE_ENTRIES'); const s = await fs.lstat(p, {bigint: true}); need(!s.isSymbolicLink() && s.uid === BigInt(uid) && (s.isDirectory() && (s.mode & 0o7777n) === 0o700n || s.isFile() && s.nlink === 1n && (s.mode & 0o7777n) === 0o600n), 'E_STORAGE_TYPE'); total += s.blocks * 512n > s.size ? s.blocks * 512n : s.size; if (s.isDirectory()) for (const name of await fs.readdir(p)) {need(name && !/[\\\x00-\x1f\x7f]/.test(name), 'E_STORAGE_TYPE'); await walk(join(p, name), depth + 1);} need(same(s, await fs.lstat(p, {bigint: true})), 'E_STORAGE_CHANGED');};
  await walk(root, 0); return total;
}
async function capacity(c, uid, remaining) {
  // Journal space is included alongside ciphertext; failures and foreign files
  // retained in the private tree count against the same locked root budget.
  const extra = BigInt(remaining + RESERVE + RECORD_LIMIT * (Math.ceil(remaining / c.chunkBytes) + 1));
  need(await stored(c.destRoot, uid) + extra <= BigInt(c.maxStoredBytes), 'E_STORAGE_BUDGET'); const disk = await fs.statfs(c.destRoot, {bigint: true}); need(disk.bavail * disk.bsize >= extra + BigInt(c.minFreeBytes), 'E_DISK_SPACE');
}
function cursorRecord(offset, chunkSha256, prefixSha256) {return {offset, chunkSha256, prefixSha256};}
async function appendCursor(e, record, uid) {const b = canonical(record); need(b.length <= RECORD_LIMIT, 'E_CURSOR'); await unchanged(e); const old = Number(e.before.size); await writeAll(e, b, old); await e.h.sync(); await refresh(e, uid, old + b.length);}
async function verifyCursor(journal, data, d, c, signal) {
  const hash = createHash('sha256'); let offset = 0, position = 0, pending = Buffer.alloc(0), records = 0;
  const processRecord = async bytes => {
    need(++records <= Math.ceil(d.envelopeBytes / c.chunkBytes) + 1 && bytes.length > 0 && bytes.length < RECORD_LIMIT, 'E_CURSOR');
    const r = parse(bytes); fields(r, ['offset', 'chunkSha256', 'prefixSha256'], 'E_CURSOR'); need(canonical(r).subarray(0, -1).equals(bytes) && Number.isSafeInteger(r.offset) && sha(r.prefixSha256), 'E_CURSOR');
    if (records === 1) need(equal(r, cursorRecord(0, null, digest(Buffer.alloc(0)))), 'E_CURSOR');
    else {const length = Math.min(c.chunkBytes, d.envelopeBytes - offset); need(length > 0 && r.offset === offset + length && sha(r.chunkSha256) && r.offset <= Number(data.before.size), 'E_CURSOR'); const part = await exact(data, offset, length); need(digest(part) === r.chunkSha256, 'E_PARTIAL_HASH'); hash.update(part); need(hash.copy().digest('hex') === r.prefixSha256, 'E_PARTIAL_HASH'); offset = r.offset;}
  };
  while (position < Number(journal.before.size)) {
    abort(signal); const b = await exact(journal, position, Math.min(c.chunkBytes, Number(journal.before.size) - position)); position += b.length; pending = Buffer.concat([pending, b]);
    for (let end; (end = pending.indexOf(10)) !== -1;) {await processRecord(pending.subarray(0, end)); pending = pending.subarray(end + 1);}
    need(pending.length < RECORD_LIMIT, 'E_CURSOR');
  }
  need(records > 0 && pending.length === 0 && data.before.size === BigInt(offset), 'E_CURSOR'); await unchanged(journal); await unchanged(data); return {hash, offset};
}
async function inspect(data, d, c, signal) {
  const result = await inspectRecipientBackupEnvelope({source: data.path, expectedBinding: d.binding, recipientSpkiSha256: d.recipientSpkiSha256, expectedEnvelopeSha256: d.envelopeSha256, maxBytes: c.maxItemBytes, signal});
  need(result.envelopeBytes === d.envelopeBytes && result.plaintextBytes === d.plaintextBytes && result.plaintextSha256 === d.plaintextSha256 && result.gcmAuthenticated === false, 'E_ENVELOPE_DESCRIPTOR'); await unchanged(data);
}
async function releaseLock(c, uid, rootIdentity, lockIdentity) {
  const leases = new Set(), path = join(c.destRoot, '.receiver.lock');
  try {const root = await anchors(c.destRoot, uid, leases); need(inode(rootIdentity, root[0].before), 'E_DIRECTORY_CHANGED'); const e = await opened(path, uid, JSON_LIMIT, leases); need(same(lockIdentity, e.before), 'E_LOCK_CHANGED'); await close(e, leases); await checkAnchors(root); need(same(lockIdentity, await fs.lstat(path, {bigint: true})), 'E_LOCK_CHANGED'); await fs.unlink(path); await root[0].h.sync(); await checkAnchors(root);} finally {await closeAll(leases);}
}
/** Candidate policy reuses the exact receiver descriptor/cursor validators.
 * These helpers perform no network request, deletion, resume or lock reclaim. */
export function validateBackupReceiverDescription(trustedConfig,response,itemId) {
  const c=configuration(structuredClone(trustedConfig)),remote=description(response,itemId,c);
  return {remote,receiverConfigurationSha256:digest(JSON.stringify(c))};
}
export async function inspectBackupReceiverSavedCopy(trustedConfig,{itemId,remote:expectedRemote}={}) {
  const c=configuration(structuredClone(trustedConfig)),remote=description(expectedRemote,itemId,c),d=remote.descriptor,uid=process.getuid(),leases=new Set(),path=join(c.destRoot,'item-'+itemId);let root;
  const serial=s=>Object.fromEntries(ID_KEYS.map(k=>[k,String(s[k])])),anchorId=s=>Object.fromEntries(['dev','ino','uid','gid','mode'].map(k=>[k,String(s[k])]));
  try{root=await anchors(c.destRoot,uid,leases);need(!await exists(join(c.destRoot,'.receiver.lock')),'E_RECEIVER_BUSY');const item=await anchors(path,uid,leases),complete=Boolean(await exists(join(path,'receipt.pending.json')));await names(path,complete?COMPLETE_NAMES:PARTIAL_NAMES);
    const configurationSha256=digest(JSON.stringify(c)),intent={format:'tongzhou-encrypted-backup-receiver-intent-v1',itemId,receiverConfigurationSha256:configurationSha256,descriptorSha256:remote.descriptorSha256,fileIdentity:remote.fileIdentity,envelopeBytes:d.envelopeBytes,envelopeSha256:d.envelopeSha256};await verifyJson(join(path,'intent.json'),canonical(intent),uid,leases);await verifyJson(join(path,'delivery.json'),canonical(d),uid,leases);
    const data=await opened(join(path,complete?'backup.tzenc':'backup.partial'),uid,c.maxItemBytes,leases),journal=await opened(join(path,'cursor.ndjson'),uid,RECORD_LIMIT*(Math.ceil(c.maxItemBytes/c.chunkBytes)+1),leases),saved=await verifyCursor(journal,data,d,c),prefixSha256=saved.hash.copy().digest('hex');
    if(complete){need(saved.offset===d.envelopeBytes&&prefixSha256===d.envelopeSha256,'E_COMPLETE_HASH');await inspect(data,d,c);const p={format:'tongzhou-encrypted-backup-receiver-pending-v1',status:'received',itemId,receiverConfigurationSha256:configurationSha256,descriptorSha256:remote.descriptorSha256,envelopeBytes:d.envelopeBytes,envelopeSha256:d.envelopeSha256,sourceReadySha256:d.sourceReadySha256,deliveryConfigurationSha256:d.deliveryConfigurationSha256,confirmation:'pending-local',remoteAcknowledged:false,gcmAuthenticated:false,durable:true};await verifyJson(join(path,'receipt.pending.json'),canonical(p),uid,leases);}
    const files=[];for(const name of complete?COMPLETE_NAMES:PARTIAL_NAMES){const e=await opened(join(path,name),uid,name==='backup.partial'||name==='backup.tzenc'?c.maxItemBytes:name==='cursor.ndjson'?RECORD_LIMIT*(Math.ceil(c.maxItemBytes/c.chunkBytes)+1):JSON_LIMIT,leases);files.push({name,identity:serial(e.before)});}
    await checkAnchors(item);await checkAnchors(root);return {format:'tongzhou-backup-receiver-saved-copy-v1',itemId,jobId:d.binding.jobId,descriptorSha256:remote.descriptorSha256,envelopeSha256:d.envelopeSha256,receiverConfigurationSha256:configurationSha256,rootIdentity:anchorId(root[0].before),itemIdentity:serial(item[0].before),complete,offset:saved.offset,prefixSha256,files};
  }finally{await closeAll(leases);}
}
async function markFailure(target, itemIdentity, c, uid, code) {
  const leases = new Set();
  try {const root = await anchors(c.destRoot, uid, leases), item = await anchors(target, uid, leases); need(inode(itemIdentity, item[0].before), 'E_DIRECTORY_CHANGED'); await writeJson(join(target, 'failure.json'), {format: 'tongzhou-encrypted-backup-receiver-failure-v1', status: 'failed', error: code, resumeAvailable: false}, uid, leases); await item[0].h.sync(); await root[0].h.sync(); await checkAnchors(item); await checkAnchors(root);} finally {await closeAll(leases);}
}

/** Receives one fixed item through explicit describe/read requests. Unknown
 * retained locks and invalid partials are never read/reclaimed/overwritten.
 * Normal interruption preserves a synced cursor; resume hashes all saved bytes.
 */
export async function receiveEncryptedBackup(trustedConfig, options) {
  need(process.platform !== 'win32' && typeof process.getuid === 'function' && constants.O_NOFOLLOW && constants.O_DIRECTORY, 'E_POSIX_REQUIRED');
  need(options && Object.getPrototypeOf(options) === Object.prototype && Object.keys(options).every(key => ['itemId', 'transport', 'signal'].includes(key)) && sha(options.itemId) && typeof options.transport === 'function' && (options.signal === undefined || typeof options.signal?.aborted === 'boolean'), 'E_ARGUMENT');
  const c = configuration(trustedConfig), uid = process.getuid(), configurationSha256 = digest(JSON.stringify(c)), {itemId, transport, signal} = options;
  const target = join(c.destRoot, `item-${itemId}`), lockPath = join(c.destRoot, '.receiver.lock'), leases = new Set(); let root, item, lock, data, journal, offset = 0, resumedFromOffset = 0, mutable = false, safeCursor = false, receipt, committed = false, reused = false, releaseAttempted = false;
  try {
    abort(signal); root = await anchors(c.destRoot, uid, leases);
    // No PID inference and no read of a foreign/retained lock body.
    need(!await exists(lockPath), 'E_RECEIVER_BUSY'); await checkAnchors(root);
    try {lock = await writeJson(lockPath, {format: 'tongzhou-encrypted-backup-receiver-lock-v1', itemId, receiverConfigurationSha256: configurationSha256}, uid, leases);} catch (error) {if (error?.code === 'EEXIST') throw new ReceiverError('E_RECEIVER_BUSY'); throw error;}
    await root[0].h.sync();
    const remote = description(await request(transport, {op: 'describe', itemId}, signal), itemId, c), d = remote.descriptor;
    const intent = {format: 'tongzhou-encrypted-backup-receiver-intent-v1', itemId, receiverConfigurationSha256: configurationSha256, descriptorSha256: remote.descriptorSha256, fileIdentity: remote.fileIdentity, envelopeBytes: d.envelopeBytes, envelopeSha256: d.envelopeSha256};
    receipt = {format: 'tongzhou-encrypted-backup-receiver-pending-v1', status: 'received', itemId, receiverConfigurationSha256: configurationSha256, descriptorSha256: remote.descriptorSha256, envelopeBytes: d.envelopeBytes, envelopeSha256: d.envelopeSha256, sourceReadySha256: d.sourceReadySha256, deliveryConfigurationSha256: d.deliveryConfigurationSha256, confirmation: 'pending-local', remoteAcknowledged: false, gcmAuthenticated: false, durable: true};
    const existing = await exists(target);
    if (existing) {
      item = await anchors(target, uid, leases); const complete = Boolean(await exists(join(target, 'receipt.pending.json')));
      await names(target, complete ? COMPLETE_NAMES : PARTIAL_NAMES);
      await verifyJson(join(target, 'intent.json'), canonical(intent), uid, leases, signal); await verifyJson(join(target, 'delivery.json'), canonical(d), uid, leases, signal);
      data = await opened(join(target, complete ? 'backup.tzenc' : 'backup.partial'), uid, c.maxItemBytes, leases, !complete);
      journal = await opened(join(target, 'cursor.ndjson'), uid, RECORD_LIMIT * (Math.ceil(d.envelopeBytes / c.chunkBytes) + 1), leases, !complete);
      const restored = await verifyCursor(journal, data, d, c, signal); offset = restored.offset; resumedFromOffset = offset;
      if (complete) {
        need(offset === d.envelopeBytes && restored.hash.digest('hex') === d.envelopeSha256, 'E_COMPLETE_HASH'); await inspect(data, d, c, signal);
        await verifyJson(join(target, 'receipt.pending.json'), canonical(receipt), uid, leases, signal); await names(target, COMPLETE_NAMES); await checkAnchors(item); await checkAnchors(root); await closeAll(leases);
        committed = true; reused = true; releaseAttempted = true; await releaseLock(c, uid, root[0].before, lock); lock = undefined;
        return {...receipt, reused: true, resumedFromOffset: offset};
      }
      safeCursor = true; await capacity(c, uid, d.envelopeBytes - offset); mutable = true;
      await receive(restored.hash);
    } else {
      await capacity(c, uid, d.envelopeBytes); await checkAnchors(root); abort(signal); await fs.mkdir(target, {mode: 0o700}); mutable = true;
      item = await anchors(target, uid, leases); await root[0].h.sync();
      await writeJson(join(target, 'intent.json'), intent, uid, leases); await writeJson(join(target, 'delivery.json'), d, uid, leases);
      data = await created(join(target, 'backup.partial'), uid, leases); journal = await created(join(target, 'cursor.ndjson'), uid, leases);
      await data.h.sync(); await appendCursor(journal, cursorRecord(0, null, digest(Buffer.alloc(0))), uid); await item[0].h.sync(); await root[0].h.sync(); safeCursor = true;
      await receive(createHash('sha256'));
    }
    async function receive(hash) {
      while (offset < d.envelopeBytes) {
        abort(signal); await checkAnchors(root); await checkAnchors(item); await unchanged(data); await unchanged(journal);
        const req = {op: 'read', itemId, descriptorSha256: remote.descriptorSha256, fileIdentity: remote.fileIdentity, offset, length: Math.min(c.chunkBytes, d.envelopeBytes - offset)};
        const bytes = chunk(await request(transport, req, signal), req);
        abort(signal); await checkAnchors(root); await checkAnchors(item); await unchanged(data); await unchanged(journal);
        safeCursor = false; await writeAll(data, bytes, offset); await data.h.sync(); await refresh(data, uid, offset + bytes.length); hash.update(bytes);
        await appendCursor(journal, cursorRecord(offset + bytes.length, digest(bytes), hash.copy().digest('hex')), uid); offset += bytes.length; safeCursor = true;
      }
      need(hash.digest('hex') === d.envelopeSha256, 'E_ENVELOPE_HASH'); await inspect(data, d, c, signal);
    }
    await names(target, PARTIAL_NAMES); await checkAnchors(item); await checkAnchors(root); await data.h.sync(); await journal.h.sync(); await close(data, leases); await close(journal, leases); abort(signal);
    // link is an exclusive namespace publication; rename could overwrite a
    // retained foreign file. The only unlink here removes our verified source
    // name after the new name identifies that same ciphertext inode.
    safeCursor = false; const partial = join(target, 'backup.partial'), final = join(target, 'backup.tzenc');
    need(same(data.before, await fs.lstat(partial, {bigint: true})), 'E_FILE_CHANGED'); await fs.link(partial, final);
    const linked = await fs.lstat(final, {bigint: true}); need(inode(data.before, linked) && linked.nlink === 2n && same(linked, await fs.lstat(partial, {bigint: true})), 'E_PUBLICATION');
    await checkAnchors(item); await checkAnchors(root); await fs.unlink(partial); await item[0].h.sync();
    const verified = await opened(final, uid, c.maxItemBytes, leases); need(inode(data.before, verified.before), 'E_PUBLICATION'); await inspect(verified, d, c, signal); await close(verified, leases);
    await writeJson(join(target, 'receipt.pending.json'), receipt, uid, leases); await item[0].h.sync(); await root[0].h.sync(); await names(target, COMPLETE_NAMES); await checkAnchors(item); await checkAnchors(root); abort(signal); await closeAll(leases);
    committed = true; releaseAttempted = true; await releaseLock(c, uid, root[0].before, lock); lock = undefined;
    return {...receipt, reused: false, resumedFromOffset};
  } catch (error) {
    if (committed) throw new ReceiverError('E_LOCK_RELEASE_UNCERTAIN', {...receipt, committed: true, reused, resumedFromOffset});
    let code = errorCode(error), resumable = mutable && safeCursor && ['E_TRANSPORT', 'E_CANCELLED', 'E_PROTOCOL', 'E_CHUNK_HASH'].includes(code), fenced = false;
    // Verify/sync the retained cursor once more before advertising resume. A
    // close failure makes this a failed operation even if the OS closed the FD.
    if (resumable) try {
      // Cancellation can arrive during a successful close immediately before
      // publication. Reopen that exact inode to verify the durable partial;
      // a stale closed handle must not turn a valid cursor into a fake failure.
      if (!leases.has(data)) {const saved = data.before; data = await opened(data.path, uid, c.maxItemBytes, leases, true); need(same(saved, data.before), 'E_FILE_CHANGED');}
      if (!leases.has(journal)) {const saved = journal.before; journal = await opened(journal.path, uid, RECORD_LIMIT * (Math.ceil(c.maxItemBytes / c.chunkBytes) + 1), leases, true); need(same(saved, journal.before), 'E_FILE_CHANGED');}
      await unchanged(data); await unchanged(journal); await data.h.sync(); await journal.h.sync(); await names(target, PARTIAL_NAMES); await checkAnchors(item); await checkAnchors(root); await item[0].h.sync(); await root[0].h.sync();
    } catch (failure) {code = errorCode(failure); resumable = false;}
    try {await closeAll(leases);} catch {code = 'E_CLOSE'; resumable = false;}
    if (mutable && !resumable && item) try {await markFailure(target, item[0].before, c, uid, code);} catch {fenced = true;}
    if (lock && !releaseAttempted && !fenced) try {releaseAttempted = true; await releaseLock(c, uid, root[0].before, lock); lock = undefined;} catch {fenced = true;}
    if (fenced) throw new ReceiverError('E_RECEIVER_UNCOMMITTED', {status: 'failed', committed: false, itemId, resumeAvailable: false, causeCode: code});
    throw new ReceiverError(code, {status: resumable ? 'interrupted' : 'failed', committed: false, itemId, resumeAvailable: resumable, offset, ...(error?.transportCode ? {transportCode: error.transportCode} : {})});
  }
}
