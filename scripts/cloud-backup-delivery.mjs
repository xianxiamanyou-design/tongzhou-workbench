/** Ciphertext-only POSIX delivery exporter. No network, account installation,
 * private keys, plaintext archives, lifecycle commands or source mutation.
 * The object API trusts its caller to obtain the pinned configuration through
 * an authenticated administrative channel. Validation is not issuer proof.
 * The CLI additionally requires an actual root-owned immutable config chain;
 * it has no synthetic owner override and is not a browser-facing interface.
 */
import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {createHash} from 'node:crypto';
import {dirname, isAbsolute, join, relative, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {inspectRecipientBackupEnvelope, MAX_PLAINTEXT_BYTES} from './cloud-backup-envelope.mjs';

const CHUNK = 65536, JSON_LIMIT = 65536, RESERVE = 65536;
const CONFIG_KEYS = ['format', 'sourceOutboxRoot', 'deliveryRoot', 'publisherUid', 'deliveryGid', 'expectedOutboxConfigSha256', 'expectedOperationsConfigSha256', 'expectedSourceIdentity', 'expectedServiceConfigurationIdentity', 'recipientSpkiSha256', 'maxItemBytes', 'maxStoredBytes', 'minFreeBytes'];
const BINDING_KEYS = ['jobId', 'operationsConfigSha256', 'sourceIdentity', 'serviceConfigurationIdentity', 'backupManifestSha256', 'outboxConfigSha256'];
const READY_KEYS = ['format', 'status', 'itemId', 'binding', 'recipientSpkiSha256', 'plaintextBytes', 'plaintextSha256', 'envelopeBytes', 'envelopeSha256', 'archiveChildExits', 'delivery'];
const ID_KEYS = ['dev', 'ino', 'size', 'mode', 'uid', 'gid', 'nlink', 'mtimeNs', 'ctimeNs'];
class DeliveryError extends Error {constructor(code, details = {}) {super(code); this.code = code; Object.assign(this, details);}}
const need = (value, code) => {if (!value) throw new DeliveryError(code);};
const abort = signal => need(!signal?.aborted, 'E_CANCELLED');
const sha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const positive = value => Number.isSafeInteger(value) && value > 0;
const inode = (a, b) => a.dev === b.dev && a.ino === b.ino;
const same = (a, b) => ID_KEYS.every(key => a[key] === b[key]);
const stableDirectory = (a, b) => ['dev', 'ino', 'mode', 'uid', 'gid'].every(key => a[key] === b[key]);
const fields = (value, keys) => need(value && Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)), 'E_FIELDS');
const absolute = value => need(typeof value === 'string' && value.length <= 4096 && isAbsolute(value) && resolve(value) === value && !/[\\\x00-\x1f\x7f]/.test(value), 'E_PATH');
const below = (a, b) => {const p = relative(a, b); return !p || p !== '..' && !p.startsWith('../') && !isAbsolute(p);};
const parse = bytes => {try {return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));} catch {throw new DeliveryError('E_JSON');}};
const encode = value => {const bytes = Buffer.from(JSON.stringify(value) + '\n'); need(bytes.length <= JSON_LIMIT, 'E_JSON_SIZE'); return bytes;};
const errorCode = error => error?.code && /^E_[A-Z0-9_]{1,80}$/.test(error.code) ? error.code : ['ENOSPC', 'EDQUOT'].includes(error?.code) ? 'E_STORAGE_FULL' : 'E_IO';
async function exists(path) {try {return await fs.lstat(path, {bigint: true});} catch (error) {if (error.code === 'ENOENT') return null; throw error;}}

function configuration(raw) {
  fields(raw, CONFIG_KEYS); const c = Object.fromEntries(CONFIG_KEYS.map(key => [key, raw[key]]));
  need(c.format === 'tongzhou-encrypted-backup-delivery-v1', 'E_CONFIG');
  absolute(c.sourceOutboxRoot); absolute(c.deliveryRoot);
  need(!below(c.sourceOutboxRoot, c.deliveryRoot) && !below(c.deliveryRoot, c.sourceOutboxRoot), 'E_OVERLAP');
  need(positive(c.publisherUid) && c.publisherUid <= 4294967294 && c.publisherUid === process.getuid() && positive(c.deliveryGid) && c.deliveryGid <= 4294967294, 'E_PUBLISHER');
  need(CONFIG_KEYS.slice(5, 10).every(key => sha(c[key])), 'E_CONFIG');
  need([c.maxItemBytes, c.maxStoredBytes, c.minFreeBytes].every(positive) && c.maxItemBytes <= MAX_PLAINTEXT_BYTES && c.maxStoredBytes >= c.maxItemBytes + RESERVE, 'E_BUDGET');
  return Object.freeze(c);
}

// Source/delivery leaf directories have real FD anchors. Immutable ancestors
// are checked by identity without requiring directory-list permission; /etc
// may intentionally grant the service only traversal. Writable same-UID
// processes remain inside the caller's trust boundary, as in outbox.
async function anchors(path, uid, leases, options = {}) {
  absolute(path); const entries = [];
  for (let p = path;; p = dirname(p)) {
    const s = await fs.lstat(p, {bigint: true});
    need(s.isDirectory() && !s.isSymbolicLink() && (s.uid === 0n || !options.rootOnly && s.uid === BigInt(uid)) && (!(s.mode & 0o022n) || !options.rootOnly && s.uid === 0n && Boolean(s.mode & 0o1000n)), 'E_DIRECTORY');
    if (p === path && options.mode !== undefined) need(s.uid === BigInt(uid) && (s.mode & 0o7777n) === BigInt(options.mode) && (options.gid === undefined || s.gid === BigInt(options.gid)), options.code ?? 'E_DIRECTORY_MODE');
    const h = !options.metadataOnly && p === path ? await fs.open(p, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW) : null, e = {path: p, h, before: s}; if (h) leases.add(e); entries.push(e);
    need((!h || same(s, await h.stat({bigint: true}))) && same(s, await fs.lstat(p, {bigint: true})), 'E_DIRECTORY_CHANGED');
    if (dirname(p) === p) break;
  }
  return entries;
}
async function checkAnchors(entries, exactLeaf = false) {
  for (const [index, e] of entries.entries()) {
    const named = await fs.lstat(e.path, {bigint: true}), fd = e.h ? await e.h.stat({bigint: true}) : named;
    need(stableDirectory(e.before, fd) && stableDirectory(e.before, named) && (!exactLeaf || index !== 0 || same(e.before, fd) && same(e.before, named)), 'E_DIRECTORY_CHANGED');
  }
}
async function close(e, leases) {
  try {await e.h.close();} catch {try {await e.h.close();} catch { /* A close may already have completed. */ } throw new DeliveryError('E_CLOSE');}
  finally {leases.delete(e);}
}
async function closeAll(leases) {
  let failed = false;
  for (const e of [...leases].reverse()) try {await close(e, leases);} catch {failed = true;}
  need(!failed, 'E_CLOSE');
}
async function openedFile(path, uid, mode, limit, leases, gid) {
  const s = await fs.lstat(path, {bigint: true});
  need(s.isFile() && !s.isSymbolicLink() && s.nlink === 1n && s.uid === BigInt(uid) && (s.mode & 0o7777n) === BigInt(mode) && s.size <= BigInt(limit) && (gid === undefined || s.gid === BigInt(gid)), 'E_FILE');
  const h = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW), e = {path, h, before: s}; leases.add(e);
  await unchanged(e); return e;
}
async function unchanged(e) {need(same(e.before, await e.h.stat({bigint: true})) && same(e.before, await fs.lstat(e.path, {bigint: true})), 'E_FILE_CHANGED');}
async function hashFile(e, signal, collect = false) {
  const hash = createHash('sha256'), chunks = [], b = Buffer.alloc(CHUNK), size = Number(e.before.size); let n = 0;
  while (n < size) {abort(signal); const r = await e.h.read(b, 0, Math.min(CHUNK, size - n), n); need(r.bytesRead > 0, 'E_FILE_CHANGED'); const part = b.subarray(0, r.bytesRead); hash.update(part); if (collect) chunks.push(Buffer.from(part)); n += r.bytesRead;}
  await unchanged(e); return {sha256: hash.digest('hex'), bytes: collect ? Buffer.concat(chunks) : undefined};
}
async function writeAll(h, bytes, position = 0) {for (let n = 0; n < bytes.length;) {const r = await h.write(bytes, n, bytes.length - n, position + n); need(r.bytesWritten > 0, 'E_WRITE'); n += r.bytesWritten;}}

function readyRecord(raw, intent, itemId, c) {
  fields(raw, READY_KEYS); fields(raw.binding, BINDING_KEYS); const b = Object.fromEntries(BINDING_KEYS.map(key => [key, raw.binding[key]]));
  need(typeof b.jobId === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(b.jobId) && BINDING_KEYS.slice(1).every(key => sha(b[key])), 'E_BINDING');
  need(JSON.stringify(b) === JSON.stringify(raw.binding) && b.operationsConfigSha256 === c.expectedOperationsConfigSha256 && b.sourceIdentity === c.expectedSourceIdentity && b.serviceConfigurationIdentity === c.expectedServiceConfigurationIdentity && b.outboxConfigSha256 === c.expectedOutboxConfigSha256, 'E_BINDING');
  need(raw.format === 'tongzhou-encrypted-backup-outbox-ready-v1' && raw.status === 'ready' && raw.itemId === itemId && digest(JSON.stringify({...b, recipientSpkiSha256: c.recipientSpkiSha256})) === itemId && raw.recipientSpkiSha256 === c.recipientSpkiSha256 && raw.delivery === 'not-configured', 'E_READY');
  need(positive(raw.plaintextBytes) && positive(raw.envelopeBytes) && raw.plaintextBytes <= c.maxItemBytes && raw.envelopeBytes <= c.maxItemBytes && sha(raw.plaintextSha256) && sha(raw.envelopeSha256), 'E_READY');
  need(Array.isArray(raw.archiveChildExits) && raw.archiveChildExits.length === 2 && raw.archiveChildExits.every(exit => {fields(exit, ['exitCode', 'signal', 'spawnError']); return exit.exitCode === 0 && exit.signal === null && exit.spawnError === false;}), 'E_READY');
  fields(intent, ['format', 'itemId', 'binding', 'recipientSpkiSha256', 'delivery']);
  need(JSON.stringify(intent) === JSON.stringify({format: 'tongzhou-encrypted-backup-outbox-intent-v1', itemId, binding: b, recipientSpkiSha256: c.recipientSpkiSha256, delivery: 'not-configured'}), 'E_INTENT');
  return raw;
}

// Count all retained files, including failed items, without reading bodies.
async function stored(root, uid) {
  let total = 0n, count = 0;
  const walk = async (p, depth) => {
    need(++count <= 10000 && depth <= 16, 'E_STORAGE_ENTRIES'); const s = await fs.lstat(p, {bigint: true});
    need(!s.isSymbolicLink() && s.uid === BigInt(uid) && (s.isDirectory() || s.isFile() && s.nlink === 1n), 'E_STORAGE_TYPE');
    total += s.blocks * 512n > s.size ? s.blocks * 512n : s.size;
    if (s.isDirectory()) for (const n of await fs.readdir(p)) {need(n && !/[\\\x00-\x1f\x7f]/.test(n), 'E_STORAGE_TYPE'); await walk(join(p, n), depth + 1);}
    need(same(s, await fs.lstat(p, {bigint: true})), 'E_STORAGE_CHANGED');
  };
  await walk(root, 0); return total;
}
async function capacity(c, bytes) {
  need(await stored(c.deliveryRoot, c.publisherUid) + BigInt(bytes + RESERVE) <= BigInt(c.maxStoredBytes), 'E_STORAGE_BUDGET');
  const disk = await fs.statfs(c.deliveryRoot, {bigint: true}); need(disk.bavail * disk.bsize >= BigInt(bytes) + BigInt(RESERVE) + BigInt(c.minFreeBytes), 'E_DISK_SPACE');
}
async function createdFile(path, c, leases) {
  const h = await fs.open(path, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600), e = {path, h, before: null}; leases.add(e); e.before = await h.stat({bigint: true});
  need(e.before.isFile() && e.before.nlink === 1n && e.before.uid === BigInt(c.publisherUid) && e.before.gid === BigInt(c.deliveryGid) && (e.before.mode & 0o7777n) === 0o600n && same(e.before, await fs.lstat(path, {bigint: true})), 'E_GROUP_INHERITANCE'); return e;
}
async function writeJson(path, value, c, leases, publicRead = false) {
  const e = await createdFile(path, c, leases), bytes = encode(value); await writeAll(e.h, bytes); await e.h.sync();
  need(inode(e.before, await fs.lstat(path, {bigint: true})), 'E_TARGET_CHANGED');
  if (publicRead) {await e.h.chmod(0o640); await e.h.sync();}
  e.before = await e.h.stat({bigint: true}); need(e.before.gid === BigInt(c.deliveryGid) && (e.before.mode & 0o7777n) === (publicRead ? 0o640n : 0o600n), 'E_GROUP_INHERITANCE');
  need((await hashFile(e)).sha256 === digest(bytes), 'E_TARGET_HASH'); await close(e, leases); return e.before;
}
async function deliveryFiles(path, c, intent, description, leases, signal) {
  need(JSON.stringify((await fs.readdir(path)).sort()) === JSON.stringify(['backup.tzenc', 'delivery.json', 'intent.json']), 'E_DELIVERY_INCOMPLETE');
  for (const [name, value, mode] of [['intent.json', intent, 0o600], ['delivery.json', description, 0o640]]) {
    const e = await openedFile(join(path, name), c.publisherUid, mode, JSON_LIMIT, leases, c.deliveryGid), r = await hashFile(e, signal, true);
    need(r.sha256 === digest(encode(value)), 'E_DELIVERY_CHANGED'); await close(e, leases);
  }
  const e = await openedFile(join(path, 'backup.tzenc'), c.publisherUid, 0o640, c.maxItemBytes, leases, c.deliveryGid);
  need(e.before.size === BigInt(description.envelopeBytes) && (await hashFile(e, signal)).sha256 === description.envelopeSha256, 'E_DELIVERY_CHANGED'); await close(e, leases);
}

// Failure withdrawal only changes the exact item inode created by this call.
// No retained partial item, replacement directory or source is ever cleaned up.
async function withdraw(path, expected, root, c, code) {
  const leases = new Set();
  try {
    const a = await anchors(c.deliveryRoot, c.publisherUid, leases, {mode: 0o2750, gid: c.deliveryGid, code: 'E_DELIVERY_DIRECTORY'}); need(inode(root, a[0].before), 'E_DIRECTORY_CHANGED');
    const s = await fs.lstat(path, {bigint: true}); need(inode(s, expected) && s.isDirectory() && s.uid === BigInt(c.publisherUid), 'E_TARGET_CHANGED');
    const h = await fs.open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW), e = {path, h, before: s}; leases.add(e); need(same(s, await h.stat({bigint: true})), 'E_TARGET_CHANGED');
    await h.chmod(0o700); await h.sync(); await checkAnchors(a); need(inode(expected, await fs.lstat(path, {bigint: true})), 'E_TARGET_CHANGED');
    // Withdrawal clears SGID. Its private failure marker need not inherit the
    // delivery group, especially when publisher is not a member of that group.
    const marker = join(path, 'failure.json'), m = await fs.open(marker, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600), f = {path: marker, h: m, before: null}; leases.add(f); f.before = await m.stat({bigint: true});
    need(f.before.isFile() && f.before.uid === BigInt(c.publisherUid) && f.before.nlink === 1n && (f.before.mode & 0o7777n) === 0o600n && inode(f.before, await fs.lstat(marker, {bigint: true})), 'E_TARGET_CHANGED');
    await writeAll(m, encode({format: 'tongzhou-encrypted-backup-delivery-uncommitted-v1', status: 'failed', error: code})); await m.sync(); await close(f, leases);
    await h.sync(); await a[0].h.sync();
  } finally {await closeAll(leases);}
}

async function releaseLock(c, expectedRoot, expectedLock) {
  const leases = new Set(), path = join(c.deliveryRoot, '.export.lock');
  try {
    const a = await anchors(c.deliveryRoot, c.publisherUid, leases, {mode: 0o2750, gid: c.deliveryGid, code: 'E_DELIVERY_DIRECTORY'}); need(inode(expectedRoot, a[0].before), 'E_DIRECTORY_CHANGED');
    const e = await openedFile(path, c.publisherUid, 0o600, JSON_LIMIT, leases, c.deliveryGid); need(same(expectedLock, e.before), 'E_LOCK_CHANGED'); await close(e, leases);
    await checkAnchors(a); need(same(expectedLock, await fs.lstat(path, {bigint: true})), 'E_LOCK_CHANGED'); await fs.unlink(path); await a[0].h.sync(); await checkAnchors(a);
  } finally {await closeAll(leases);}
}

/** Caller-supplied config pins must come from a trusted administrative source.
 * This API never proves root ownership of an in-memory object. */
export async function exportEncryptedBackupDelivery(trustedConfig, options) {
  need(process.platform !== 'win32' && typeof process.getuid === 'function' && constants.O_NOFOLLOW && constants.O_DIRECTORY, 'E_POSIX_REQUIRED');
  need(options && Object.getPrototypeOf(options) === Object.prototype && sha(options.itemId) && Object.keys(options).every(key => ['itemId', 'signal'].includes(key)) && (options.signal === undefined || typeof options.signal?.aborted === 'boolean'), 'E_ARGUMENT');
  const c = configuration(trustedConfig), configurationSha256 = digest(JSON.stringify(c)), {itemId, signal} = options;
  const input = new Set(), output = new Set(), sourcePath = join(c.sourceOutboxRoot, `item-${itemId}`), target = join(c.deliveryRoot, `item-${itemId}`), lockPath = join(c.deliveryRoot, '.export.lock'); let created, deliveryRoot, lock, releaseAttempted = false, committed = false;
  try {
    abort(signal); const sourceRoot = await anchors(c.sourceOutboxRoot, c.publisherUid, input, {mode: 0o700}), sourceItem = await anchors(sourcePath, c.publisherUid, input, {mode: 0o700});
    need(JSON.stringify((await fs.readdir(sourcePath)).sort()) === JSON.stringify(['backup.tzenc', 'intent.json', 'ready.json']), 'E_SOURCE_SET');
    const readyFile = await openedFile(join(sourcePath, 'ready.json'), c.publisherUid, 0o600, JSON_LIMIT, input), intentFile = await openedFile(join(sourcePath, 'intent.json'), c.publisherUid, 0o600, JSON_LIMIT, input);
    const readyBytes = await hashFile(readyFile, signal, true), r = readyRecord(parse(readyBytes.bytes), parse((await hashFile(intentFile, signal, true)).bytes), itemId, c);
    const ciphertext = await openedFile(join(sourcePath, 'backup.tzenc'), c.publisherUid, 0o600, c.maxItemBytes, input); need(ciphertext.before.size === BigInt(r.envelopeBytes), 'E_SOURCE_LENGTH');
    const inspected = await inspectRecipientBackupEnvelope({source: ciphertext.path, expectedBinding: r.binding, recipientSpkiSha256: c.recipientSpkiSha256, expectedEnvelopeSha256: r.envelopeSha256, maxBytes: c.maxItemBytes, signal});
    need(inspected.envelopeBytes === r.envelopeBytes && inspected.plaintextBytes === r.plaintextBytes && inspected.plaintextSha256 === r.plaintextSha256 && inspected.gcmAuthenticated === false, 'E_SOURCE_HEADER');
    const recheckSource = async () => {abort(signal); await checkAnchors(sourceRoot, true); await checkAnchors(sourceItem, true); for (const e of [readyFile, intentFile, ciphertext]) await unchanged(e); need(JSON.stringify((await fs.readdir(sourcePath)).sort()) === JSON.stringify(['backup.tzenc', 'intent.json', 'ready.json']), 'E_SOURCE_SET');};
    await recheckSource(); deliveryRoot = await anchors(c.deliveryRoot, c.publisherUid, output, {mode: 0o2750, gid: c.deliveryGid, code: 'E_DELIVERY_DIRECTORY'});
    const intent = {format: 'tongzhou-encrypted-backup-delivery-intent-v1', itemId, sourceReadySha256: readyBytes.sha256, deliveryConfigurationSha256: configurationSha256};
    const description = {format: 'tongzhou-encrypted-backup-delivery-item-v1', status: 'ready', itemId, binding: r.binding, recipientSpkiSha256: r.recipientSpkiSha256, plaintextBytes: r.plaintextBytes, plaintextSha256: r.plaintextSha256, envelopeBytes: r.envelopeBytes, envelopeSha256: r.envelopeSha256, sourceReadySha256: readyBytes.sha256, deliveryConfigurationSha256: configurationSha256, gcmAuthenticated: false};
    // A retained/foreign lock is persistent uncertainty. Never inspect its
    // body, infer its owner from PID, or automatically reclaim it on a retry.
    need(!await exists(lockPath), 'E_DELIVERY_BUSY'); const existing = await exists(target);
    if (existing) {
      need(existing.isDirectory() && existing.uid === BigInt(c.publisherUid) && existing.gid === BigInt(c.deliveryGid) && (existing.mode & 0o7777n) === 0o750n, 'E_DELIVERY_INCOMPLETE');
      const item = await anchors(target, c.publisherUid, output, {mode: 0o750, gid: c.deliveryGid}); await deliveryFiles(target, c, intent, description, output, signal); await checkAnchors(item, true); await recheckSource(); await checkAnchors(deliveryRoot);
      await closeAll(input); await closeAll(output); return {...description, reused: true, delivery: 'awaiting-retrieval'};
    }
    await recheckSource(); await checkAnchors(deliveryRoot); abort(signal);
    try {lock = await writeJson(lockPath, {format: 'tongzhou-encrypted-backup-delivery-lock-v1', itemId, deliveryConfigurationSha256: configurationSha256}, c, output);} catch (error) {if (error?.code === 'EEXIST') throw new DeliveryError('E_DELIVERY_BUSY'); throw error;}
    await deliveryRoot[0].h.sync(); await capacity(c, r.envelopeBytes); await recheckSource(); await checkAnchors(deliveryRoot); abort(signal);
    await fs.mkdir(target, {mode: 0o2700}); created = await fs.lstat(target, {bigint: true});
    need(created.isDirectory() && created.uid === BigInt(c.publisherUid) && created.gid === BigInt(c.deliveryGid) && [0o700n, 0o2700n].includes(created.mode & 0o7777n), 'E_GROUP_INHERITANCE');
    const item = await anchors(target, c.publisherUid, output, {mode: Number(created.mode & 0o7777n), gid: c.deliveryGid}), itemFd = item[0];
    // Linux inherits SGID from the root without adding a supplementary group.
    // macOS mkdir may omit the bit despite inheriting the actual target GID.
    // Never repair a wrong GID or a pre-existing directory; fail if FD chmod
    // cannot establish SGID on this newly created, still-private inode.
    if ((created.mode & 0o7777n) === 0o700n) {await itemFd.h.chmod(0o2700); itemFd.before = await itemFd.h.stat({bigint: true}); need(inode(created, itemFd.before) && itemFd.before.gid === BigInt(c.deliveryGid) && (itemFd.before.mode & 0o7777n) === 0o2700n, 'E_GROUP_INHERITANCE'); await checkAnchors(item);}
    await deliveryRoot[0].h.sync();
    await writeJson(join(target, 'intent.json'), intent, c, output); await itemFd.h.sync();
    const data = await createdFile(join(target, 'backup.tzenc'), c, output), hash = createHash('sha256'), b = Buffer.alloc(CHUNK); let n = 0;
    while (n < r.envelopeBytes) {abort(signal); const part = await ciphertext.h.read(b, 0, Math.min(CHUNK, r.envelopeBytes - n), n); need(part.bytesRead > 0, 'E_FILE_CHANGED'); hash.update(b.subarray(0, part.bytesRead)); await writeAll(data.h, b.subarray(0, part.bytesRead), n); n += part.bytesRead;}
    need(hash.digest('hex') === r.envelopeSha256, 'E_SOURCE_HASH'); await recheckSource(); await checkAnchors(deliveryRoot); await checkAnchors(item);
    await data.h.sync(); need(inode(data.before, await fs.lstat(data.path, {bigint: true})), 'E_TARGET_CHANGED'); await data.h.chmod(0o640); await data.h.sync(); data.before = await data.h.stat({bigint: true});
    need(data.before.gid === BigInt(c.deliveryGid) && (data.before.mode & 0o7777n) === 0o640n && data.before.size === BigInt(r.envelopeBytes) && data.before.nlink === 1n && (await hashFile(data, signal)).sha256 === r.envelopeSha256, 'E_TARGET_HASH'); await close(data, output);
    await writeJson(join(target, 'delivery.json'), description, c, output, true); await itemFd.h.sync(); await deliveryFiles(target, c, intent, description, output, signal); await recheckSource(); await checkAnchors(item); await checkAnchors(deliveryRoot);
    // All source FD closes must complete before the item becomes group-readable.
    await closeAll(input); abort(signal); await itemFd.h.chmod(0o750); await itemFd.h.sync(); itemFd.before = await itemFd.h.stat({bigint: true});
    need(inode(created, itemFd.before) && (itemFd.before.mode & 0o7777n) === 0o750n && itemFd.before.gid === BigInt(c.deliveryGid), 'E_PUBLICATION');
    await deliveryRoot[0].h.sync(); await deliveryFiles(target, c, intent, description, output, signal); await checkAnchors(item, true); await checkAnchors(deliveryRoot); await closeAll(output);
    // Data is committed only after all verification, fsync and FD closes have
    // succeeded. Lock release is subsequent cleanup: its failure cannot undo
    // that durable item or race a new reader by withdrawing a committed item.
    committed = true;
    releaseAttempted = true; await releaseLock(c, deliveryRoot[0].before, lock); lock = undefined;
    return {...description, reused: false, delivery: 'awaiting-retrieval'};
  } catch (error) {
    if (committed) throw new DeliveryError('E_LOCK_RELEASE_UNCERTAIN', {committed: true, itemId, delivery: 'awaiting-retrieval'});
    let code = errorCode(error); try {await closeAll(input);} catch {code = 'E_CLOSE';} try {await closeAll(output);} catch {code = 'E_CLOSE';}
    let withdrawn = !created;
    if (created && deliveryRoot) try {await withdraw(target, created, deliveryRoot[0].before, c, code); withdrawn = true;} catch {code = 'E_PUBLICATION_UNCOMMITTED';}
    if (lock && !releaseAttempted && withdrawn) try {releaseAttempted = true; await releaseLock(c, deliveryRoot[0].before, lock); lock = undefined;} catch {code = 'E_PUBLICATION_UNCOMMITTED';}
    throw new DeliveryError(code);
  }
}

async function rootConfiguration(path) {
  const leases = new Set();
  try {
    const chain = await anchors(dirname(path), 0, leases, {rootOnly: true, metadataOnly: true}), s = await fs.lstat(path, {bigint: true});
    need(s.isFile() && !s.isSymbolicLink() && s.nlink === 1n && s.uid === 0n && !(s.mode & 0o022n) && !(s.mode & 0o7100n) && s.size <= 32768n, 'E_CONFIG_FILE');
    const h = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW), e = {path, h, before: s}; leases.add(e); await unchanged(e); const r = await hashFile(e, undefined, true); await checkAnchors(chain, true); await closeAll(leases); return parse(r.bytes);
  } finally {await closeAll(leases);}
}
export async function encryptedDeliveryCli(argv, emit = value => process.stdout.write(JSON.stringify(value) + '\n')) {
  const controller = new AbortController(), stop = () => controller.abort(); let exported; process.on('SIGINT', stop); process.on('SIGTERM', stop);
  try {
    need(argv.length === 5 && argv[0] === 'export', 'E_CLI'); const args = {};
    for (let i = 1; i < argv.length; i += 2) {need(['--config', '--item-id'].includes(argv[i]) && !Object.hasOwn(args, argv[i]), 'E_CLI'); args[argv[i]] = argv[i + 1];}
    absolute(args['--config']); need(sha(args['--item-id']), 'E_CLI');
    exported = await exportEncryptedBackupDelivery(await rootConfiguration(args['--config']), {itemId: args['--item-id'], signal: controller.signal}); emit({...exported, configurationAuthority: 'root-owned-fixed-file'}); return 0;
  } catch (error) {
    // Output failure cannot undo a completed export or relabel it uncommitted.
    emit(exported || error?.committed === true ? {format: 'tongzhou-encrypted-backup-delivery-error-v1', status: 'exported', itemId: exported?.itemId ?? error.itemId, error: exported ? 'E_OUTPUT' : errorCode(error), delivery: 'awaiting-retrieval', receiptOutputComplete: false} : {format: 'tongzhou-encrypted-backup-delivery-error-v1', status: 'failed', error: errorCode(error), delivery: 'not-exported'}); return 1;
  }
  finally {process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop);}
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {process.exitCode = 1; encryptedDeliveryCli(process.argv.slice(2)).then(code => {process.exitCode = code;}).catch(() => {process.exitCode = 1;});}
