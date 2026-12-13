/** Bounded ciphertext-only POSIX reader for a future fixed SSH ForceCommand.
 * No network, shell, upload, receipt, deletion, private key or source-outbox IO.
 * Object callers obtain configuration from a trusted administrative channel;
 * only the CLI additionally proves actual root ownership of its fixed config.
 * Both entry points require an actual separate non-root reader account;
 * fixtures cannot override file ownership or the process's real UID/GID.
 */
import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {createHash} from 'node:crypto';
import {dirname, isAbsolute, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {MAX_PLAINTEXT_BYTES} from './cloud-backup-envelope.mjs';
import {backupTransferProfile} from './cloud-backup-transfer-profile.mjs';

const JSON_LIMIT = 65536, REQUEST_LIMIT = 4096, CHUNK_LIMIT = 32768, ENTRY_LIMIT = 10000;
const MAX_SESSION_REQUESTS = 524300;
const CONFIG_KEYS = ['format', 'deliveryRoot', 'sourcePublisherUid', 'deliveryGid', 'readerUid', 'expectedDeliveryConfigurationSha256', 'expectedOutboxConfigSha256', 'expectedOperationsConfigSha256', 'expectedSourceIdentity', 'expectedServiceConfigurationIdentity', 'recipientSpkiSha256', 'maxItemBytes'];
const PIN_KEYS = CONFIG_KEYS.slice(5);
const BINDING_KEYS = ['jobId', 'operationsConfigSha256', 'sourceIdentity', 'serviceConfigurationIdentity', 'backupManifestSha256', 'outboxConfigSha256'];
const DESCRIPTOR_KEYS = ['format', 'status', 'itemId', 'binding', 'recipientSpkiSha256', 'plaintextBytes', 'plaintextSha256', 'envelopeBytes', 'envelopeSha256', 'sourceReadySha256', 'deliveryConfigurationSha256', 'gcmAuthenticated'];
const ID_KEYS = ['dev', 'ino', 'size', 'mode', 'uid', 'gid', 'nlink', 'mtimeNs', 'ctimeNs'];
const HEADER_KEYS = ['format', 'version', 'keyAlgorithm', 'algorithm', 'recipientSpkiSha256', 'wrappedKey', 'nonce', 'plaintextBytes', 'plaintextSha256', 'binding'];
const MAGIC = Buffer.from('TONGZHOU-RSA3072-AES256GCM-v3\n');
class ReaderError extends Error {constructor(code) {super(code); this.code = code;}}
const need = (value, code) => {if (!value) throw new ReaderError(code);};
const sha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const positive = value => Number.isSafeInteger(value) && value > 0;
const fields = (value, keys, code) => need(value && Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)), code);
const absolute = value => need(typeof value === 'string' && value.length <= 4096 && isAbsolute(value) && resolve(value) === value && !/[\\\x00-\x1f\x7f]/.test(value), 'E_CONFIG');
const same = (a, b) => ID_KEYS.every(key => a[key] === b[key]);
const encode = value => Buffer.from(JSON.stringify(value) + '\n');
const parse = bytes => {try {return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));} catch {throw new ReaderError('E_JSON');}};
const safeError = error => error instanceof ReaderError ? error.code : 'E_IO';
const identity = stat => {
  const value = Object.fromEntries(ID_KEYS.map(key => [key, String(stat[key])]));
  need(ID_KEYS.every(key => /^(0|[1-9][0-9]*)$/.test(value[key]) && value[key].length <= 30), 'E_FILE'); return value;
};
function expectedIdentity(raw) {
  fields(raw, ID_KEYS, 'E_REQUEST');
  // JSON member order is not part of the file identity. Exact fields and
  // unsigned decimal values still bind the request to the described file.
  need(ID_KEYS.every(key => typeof raw[key] === 'string' && /^(0|[1-9][0-9]*)$/.test(raw[key]) && raw[key].length <= 30), 'E_REQUEST');
  return raw;
}
function configuration(raw) {
  fields(raw, CONFIG_KEYS, 'E_CONFIG'); const c = Object.fromEntries(CONFIG_KEYS.map(key => [key, raw[key]]));
  need(backupTransferProfile(c.format, 'reader'), 'E_CONFIG'); absolute(c.deliveryRoot);
  need([c.sourcePublisherUid, c.deliveryGid, c.readerUid].every(value => positive(value) && value <= 4294967294), 'E_IDENTITY');
  need(c.readerUid === process.getuid() && c.readerUid === process.geteuid() && c.readerUid !== c.sourcePublisherUid && process.getgid() === process.getegid() && [process.getgid(), ...process.getgroups()].includes(c.deliveryGid), 'E_READER');
  need(CONFIG_KEYS.slice(5, 11).every(key => sha(c[key])), 'E_CONFIG');
  need(positive(c.maxItemBytes) && c.maxItemBytes <= MAX_PLAINTEXT_BYTES, 'E_CONFIG'); return Object.freeze(c);
}
function requestRecord(raw, format = 'tongzhou-encrypted-backup-delivery-reader-v1') {
  const profile = backupTransferProfile(format, 'reader'); need(profile, 'E_REQUEST');
  need(raw && Object.getPrototypeOf(raw) === Object.prototype, 'E_REQUEST');
  if (raw.op === 'list') {fields(raw, ['op', 'after', 'limit'], 'E_REQUEST'); need((raw.after === null || sha(raw.after)) && positive(raw.limit) && raw.limit <= 50, 'E_REQUEST');}
  else if (raw.op === 'describe') {fields(raw, ['op', 'itemId'], 'E_REQUEST'); need(sha(raw.itemId), 'E_REQUEST');}
  else if (raw.op === 'read') {
    fields(raw, ['op', 'itemId', 'descriptorSha256', 'fileIdentity', 'offset', 'length'], 'E_REQUEST');
    need(sha(raw.itemId) && sha(raw.descriptorSha256) && Number.isSafeInteger(raw.offset) && raw.offset >= 0 && positive(raw.length) && raw.length <= profile.chunkBytes, 'E_REQUEST'); expectedIdentity(raw.fileIdentity);
  } else throw new ReaderError('E_REQUEST');
  return raw;
}
/** Pure wire validation, with no filesystem or identity-ownership claim. */
export function validateEncryptedBackupDeliveryReaderRequest(request, format) {return structuredClone(requestRecord(request, format));}
async function closed(entry, leases) {
  try {await entry.h.close();} catch {try {await entry.h.close();} catch {} throw new ReaderError('E_CLOSE');}
  finally {leases.delete(entry);}
}
async function closeAll(leases) {let failed = false; for (const entry of [...leases].reverse()) try {await closed(entry, leases);} catch {failed = true;} need(!failed, 'E_CLOSE');}
async function unchanged(entry) {need(same(entry.before, await entry.h.stat({bigint: true})) && same(entry.before, await fs.lstat(entry.path, {bigint: true})), 'E_CHANGED');}
async function anchor(path, c, leases, mode, rootOnly = false) {
  const entries = [];
  for (let p = path;; p = dirname(p)) {
    const stat = await fs.lstat(p, {bigint: true});
    need(stat.isDirectory() && !stat.isSymbolicLink() && (stat.uid === 0n || !rootOnly && stat.uid === BigInt(c.sourcePublisherUid)) && !(stat.mode & 0o022n), 'E_DIRECTORY');
    if (p === path && mode !== undefined) need(stat.uid === BigInt(c.sourcePublisherUid) && stat.gid === BigInt(c.deliveryGid) && (stat.mode & 0o7777n) === BigInt(mode), 'E_DIRECTORY');
    // Ancestors may grant traversal without listing; the fixed leaf has a FD.
    const h = p === path && !rootOnly ? await fs.open(p, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW) : null;
    const entry = {path: p, h, before: stat}; if (h) leases.add(entry); entries.push(entry);
    need((!h || same(stat, await h.stat({bigint: true}))) && same(stat, await fs.lstat(p, {bigint: true})), 'E_CHANGED');
    if (dirname(p) === p) break;
  }
  return entries;
}
async function checkAnchors(entries, exactLeaf = true, closedFd = false) {
  for (const [index, entry] of entries.entries()) {
    const named = await fs.lstat(entry.path, {bigint: true}), fd = entry.h && !closedFd ? await entry.h.stat({bigint: true}) : named;
    const keys = exactLeaf && index === 0 ? ID_KEYS : ['dev', 'ino', 'mode', 'uid', 'gid'];
    need(keys.every(key => entry.before[key] === named[key] && entry.before[key] === fd[key]), 'E_CHANGED');
  }
}
async function lockAbsent(c) {
  try {await fs.lstat(join(c.deliveryRoot, '.export.lock'), {bigint: true});}
  catch (error) {if (error.code === 'ENOENT') return; throw new ReaderError('E_DELIVERY_BUSY');}
  throw new ReaderError('E_DELIVERY_BUSY');
}
function validFile(stat, c, mode, limit) {
  need(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1n && stat.uid === BigInt(c.sourcePublisherUid) && stat.gid === BigInt(c.deliveryGid) && (stat.mode & 0o7777n) === BigInt(mode) && stat.size > 0n && stat.size <= BigInt(limit), 'E_FILE');
}
async function opened(path, c, mode, limit, leases) {
  const before = await fs.lstat(path, {bigint: true}); validFile(before, c, mode, limit);
  const h = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW), entry = {path, h, before}; leases.add(entry); await unchanged(entry); return entry;
}
async function exact(entry, position, length) {
  const result = Buffer.alloc(length); for (let n = 0; n < length;) {const read = await entry.h.read(result, n, length - n, position + n); need(read.bytesRead > 0, 'E_CHANGED'); n += read.bytesRead;} return result;
}
function descriptor(raw, bytes, itemId, c) {
  fields(raw, DESCRIPTOR_KEYS, 'E_DESCRIPTOR'); fields(raw.binding, BINDING_KEYS, 'E_BINDING');
  const binding = Object.fromEntries(BINDING_KEYS.map(key => [key, raw.binding[key]]));
  need(Object.keys(raw).join(',') === DESCRIPTOR_KEYS.join(',') && JSON.stringify(binding) === JSON.stringify(raw.binding) && encode(raw).equals(bytes), 'E_DESCRIPTOR');
  need(typeof binding.jobId === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(binding.jobId) && BINDING_KEYS.slice(1).every(key => sha(binding[key])), 'E_BINDING');
  need(binding.operationsConfigSha256 === c.expectedOperationsConfigSha256 && binding.sourceIdentity === c.expectedSourceIdentity && binding.serviceConfigurationIdentity === c.expectedServiceConfigurationIdentity && binding.outboxConfigSha256 === c.expectedOutboxConfigSha256, 'E_BINDING');
  need(raw.format === 'tongzhou-encrypted-backup-delivery-item-v1' && raw.status === 'ready' && raw.itemId === itemId && raw.recipientSpkiSha256 === c.recipientSpkiSha256 && digest(JSON.stringify({...binding, recipientSpkiSha256: c.recipientSpkiSha256})) === itemId && raw.deliveryConfigurationSha256 === c.expectedDeliveryConfigurationSha256 && raw.gcmAuthenticated === false, 'E_DESCRIPTOR');
  need([raw.plaintextBytes, raw.envelopeBytes].every(positive) && raw.plaintextBytes <= c.maxItemBytes && raw.envelopeBytes <= c.maxItemBytes && raw.envelopeBytes > raw.plaintextBytes && [raw.plaintextSha256, raw.envelopeSha256, raw.sourceReadySha256].every(sha), 'E_DESCRIPTOR');
  // ready.json is private in the old outbox. Reconstruct its exact writer
  // record instead of opening the original outbox or intent.json.
  const ready = {format: 'tongzhou-encrypted-backup-outbox-ready-v1', status: 'ready', itemId, binding, recipientSpkiSha256: raw.recipientSpkiSha256, plaintextBytes: raw.plaintextBytes, plaintextSha256: raw.plaintextSha256, envelopeBytes: raw.envelopeBytes, envelopeSha256: raw.envelopeSha256, archiveChildExits: [{exitCode: 0, signal: null, spawnError: false}, {exitCode: 0, signal: null, spawnError: false}], delivery: 'not-configured'};
  // outbox.publish writes its immutable evidence with two-space indentation.
  // delivery.json and the wire protocol are compact, but that must not change
  // the hash of the already-published source-ready record.
  need(digest(Buffer.from(JSON.stringify(ready, null, 2) + '\n')) === raw.sourceReadySha256, 'E_SOURCE_DESCRIPTOR'); return raw;
}
/** Pure canonical delivery.json validation. Pins need a trusted origin; this
 * function does not prove a root config, a file owner, ciphertext SHA or GCM. */
export function validateEncryptedBackupDeliveryDescriptor(descriptorBytes, trustedPins, itemId) {
  fields(trustedPins, PIN_KEYS, 'E_CONFIG');
  need(PIN_KEYS.slice(0, 6).every(key => sha(trustedPins[key])) && positive(trustedPins.maxItemBytes) && trustedPins.maxItemBytes <= MAX_PLAINTEXT_BYTES, 'E_CONFIG');
  need(sha(itemId) && Buffer.isBuffer(descriptorBytes) && descriptorBytes.length > 0 && descriptorBytes.length <= JSON_LIMIT, 'E_DESCRIPTOR');
  return descriptor(parse(descriptorBytes), descriptorBytes, itemId, trustedPins);
}
async function envelopeHeader(file, d) {
  need((await exact(file, 0, MAGIC.length)).equals(MAGIC), 'E_ENVELOPE');
  const length = (await exact(file, MAGIC.length, 4)).readUInt32BE(); need(length > 0 && length <= 4096 && MAGIC.length + 4 + length + 16 < d.envelopeBytes, 'E_ENVELOPE');
  const bytes = await exact(file, MAGIC.length + 4, length), h = parse(bytes); fields(h, HEADER_KEYS, 'E_ENVELOPE');
  need(Object.keys(h).join(',') === HEADER_KEYS.join(',') && Buffer.from(JSON.stringify(h)).equals(bytes) && h.format === 'tongzhou-private-offsite-backup' && h.version === 3 && h.keyAlgorithm === 'RSA-3072-OAEP-SHA256' && h.algorithm === 'AES-256-GCM' && h.recipientSpkiSha256 === d.recipientSpkiSha256 && h.plaintextBytes === d.plaintextBytes && h.plaintextSha256 === d.plaintextSha256 && JSON.stringify(h.binding) === JSON.stringify(d.binding) && typeof h.nonce === 'string' && /^[a-f0-9]{24}$/.test(h.nonce) && typeof h.wrappedKey === 'string' && /^[A-Za-z0-9+/]{512}$/.test(h.wrappedKey) && Buffer.from(h.wrappedKey, 'base64').toString('base64') === h.wrappedKey && d.envelopeBytes === MAGIC.length + 4 + length + h.plaintextBytes + 16, 'E_ENVELOPE');
}
async function cipherHash(file) {
  const hash = createHash('sha256'), b = Buffer.alloc(CHUNK_LIMIT), size = Number(file.before.size);
  for (let n = 0; n < size;) {const r = await file.h.read(b, 0, Math.min(b.length, size - n), n); need(r.bytesRead > 0, 'E_CHANGED'); hash.update(b.subarray(0, r.bytesRead)); n += r.bytesRead;}
  await unchanged(file); return hash.digest('hex');
}
async function itemNames(path) {
  const directory = await fs.opendir(path), names = [];
  try {for await (const entry of directory) {need(names.length < 3, 'E_INCOMPLETE'); names.push(entry.name);}}
  finally {try {await directory.close();} catch (error) {if (error.code !== 'ERR_DIR_CLOSED') throw new ReaderError('E_CLOSE');}}
  return names.sort();
}
async function item(c, itemId, leases, listing = false) {
  const path = join(c.deliveryRoot, `item-${itemId}`), stat = await fs.lstat(path, {bigint: true});
  need(stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === BigInt(c.sourcePublisherUid) && stat.gid === BigInt(c.deliveryGid), 'E_DIRECTORY');
  if (listing && [0o700n, 0o2700n].includes(stat.mode & 0o7777n)) return null;
  need((stat.mode & 0o7777n) === 0o750n, 'E_INCOMPLETE');
  const anchors = await anchor(path, c, leases, 0o750), names = await itemNames(path);
  if (listing && !names.includes('delivery.json')) {await checkAnchors(anchors); await closed(anchors[0], leases); return null;}
  need(JSON.stringify(names) === JSON.stringify(['backup.tzenc', 'delivery.json', 'intent.json']), 'E_INCOMPLETE');
  const intent = {path: join(path, 'intent.json'), before: await fs.lstat(join(path, 'intent.json'), {bigint: true})}; validFile(intent.before, c, 0o600, JSON_LIMIT);
  const descFile = await opened(join(path, 'delivery.json'), c, 0o640, JSON_LIMIT, leases), descBytes = await exact(descFile, 0, Number(descFile.before.size));
  const d = descriptor(parse(descBytes), descBytes, itemId, c), ciphertext = await opened(join(path, 'backup.tzenc'), c, 0o640, c.maxItemBytes, leases);
  need(ciphertext.before.size === BigInt(d.envelopeBytes), 'E_ENVELOPE'); await envelopeHeader(ciphertext, d);
  const recheck = async () => {await unchanged(descFile); await unchanged(ciphertext); need(same(intent.before, await fs.lstat(intent.path, {bigint: true})), 'E_CHANGED'); await checkAnchors(anchors); need(JSON.stringify(await itemNames(path)) === JSON.stringify(names), 'E_CHANGED');};
  await recheck(); return {d, descBytes, descFile, ciphertext, anchors, recheck};
}
async function listIds(c) {
  const directory = await fs.opendir(c.deliveryRoot), ids = []; let n = 0;
  try {for await (const entry of directory) {need(++n <= ENTRY_LIMIT, 'E_LIST_LIMIT'); if (entry.name === '.export.lock') throw new ReaderError('E_DELIVERY_BUSY'); need(/^item-[a-f0-9]{64}$/.test(entry.name), 'E_DELIVERY_SET'); ids.push(entry.name.slice(5));}}
  finally {try {await directory.close();} catch (error) {if (error.code !== 'ERR_DIR_CLOSED') throw new ReaderError('E_CLOSE');}}
  return ids.sort();
}
/** Returns one strict list/description/chunk response, or a safe error code.
 * list returns bounded readable candidates without a whole-cipher SHA check;
 * it verifies their exact descriptor, file set, permissions and v3 header.
 * describe additionally streams the
 * whole cipher SHA once. read verifies the described FD identity and a bounded
 * block; receiving callers must verify the final complete cipher SHA and GCM.
 */
export async function readEncryptedBackupDelivery(trustedConfig, request) {
  const leases = new Set(), snapshots = []; let root;
  try {
    need(process.platform !== 'win32' && typeof process.getuid === 'function' && constants.O_NOFOLLOW && constants.O_DIRECTORY, 'E_POSIX_REQUIRED');
    const c = configuration(trustedConfig), r = requestRecord(request, c.format); root = await anchor(c.deliveryRoot, c, leases, 0o2750); await lockAbsent(c); let response;
    if (r.op === 'list') {
      const records = [], ids = (await listIds(c)).filter(id => r.after === null || id > r.after);
      for (const id of ids) {
        await lockAbsent(c); const entry = await item(c, id, leases, true); if (!entry) continue;
        await entry.recheck(); records.push({itemId: id, descriptorSha256: digest(entry.descBytes), envelopeBytes: entry.d.envelopeBytes, envelopeSha256: entry.d.envelopeSha256});
        snapshots.push(entry.descFile, entry.ciphertext, entry.anchors[0]);
        await closed(entry.ciphertext, leases); await closed(entry.descFile, leases); await closed(entry.anchors[0], leases);
        if (records.length > r.limit) break;
      }
      response = {format: 'tongzhou-encrypted-backup-delivery-reader-list-v1', items: records.slice(0, r.limit), nextAfter: records.length > r.limit ? records[r.limit - 1].itemId : null};
    } else {
      const entry = await item(c, r.itemId, leases), descriptorSha256 = digest(entry.descBytes), fileIdentity = identity(entry.ciphertext.before);
      if (r.op === 'describe') {
        need(await cipherHash(entry.ciphertext) === entry.d.envelopeSha256, 'E_CIPHER_HASH');
        response = {format: 'tongzhou-encrypted-backup-delivery-reader-description-v1', descriptor: entry.d, descriptorBase64: entry.descBytes.toString('base64'), descriptorSha256, fileIdentity};
      } else {
        need(descriptorSha256 === r.descriptorSha256 && ID_KEYS.every(key => fileIdentity[key] === r.fileIdentity[key]), 'E_EXPECTED_IDENTITY');
        need(r.offset <= entry.d.envelopeBytes && r.length <= entry.d.envelopeBytes - r.offset, 'E_RANGE');
        const bytes = await exact(entry.ciphertext, r.offset, r.length);
        response = {format: 'tongzhou-encrypted-backup-delivery-reader-chunk-v1', itemId: r.itemId, descriptorSha256, fileIdentity, offset: r.offset, length: r.length, dataBase64: bytes.toString('base64'), chunkSha256: digest(bytes)};
      }
      await entry.recheck();
      snapshots.push(entry.descFile, entry.ciphertext, entry.anchors[0]);
    }
    await lockAbsent(c); await checkAnchors(root); await closeAll(leases);
    for (const entry of snapshots) need(same(entry.before, await fs.lstat(entry.path, {bigint: true})), 'E_CHANGED');
    await checkAnchors(root, true, true); await lockAbsent(c); return response;
  } catch (error) {let code = safeError(error); try {await closeAll(leases);} catch {code = 'E_CLOSE';} throw new ReaderError(code);}
}
async function rootConfiguration(path) {
  absolute(path); const leases = new Set();
  try {
    const ancestors = await anchor(dirname(path), null, leases, undefined, true), before = await fs.lstat(path, {bigint: true});
    need(before.isFile() && !before.isSymbolicLink() && before.nlink === 1n && before.uid === 0n && !(before.mode & 0o022n) && !(before.mode & 0o7100n) && before.size > 0n && before.size <= 32768n, 'E_CONFIG_FILE');
    const h = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW), entry = {path, h, before}; leases.add(entry); await unchanged(entry);
    const bytes = await exact(entry, 0, Number(before.size)); await unchanged(entry); await checkAnchors(ancestors); await closeAll(leases); await checkAnchors(ancestors, true, true); need(same(before, await fs.lstat(path, {bigint: true})), 'E_CHANGED'); return parse(bytes);
  } finally {await closeAll(leases);}
}
async function* stdinLines(input) {
  let chunks = [], size = 0;
  for await (const supplied of input) {
    const bytes = Buffer.isBuffer(supplied) ? supplied : Buffer.from(supplied); let start = 0;
    while (start < bytes.length) {
      const newline = bytes.indexOf(10, start), end = newline < 0 ? bytes.length : newline, part = bytes.subarray(start, end);
      size += part.length; need(size < REQUEST_LIMIT, 'E_REQUEST_SIZE'); chunks.push(part);
      if (newline < 0) break;
      need(size > 0, 'E_REQUEST'); yield Buffer.concat(chunks, size); chunks = []; size = 0; start = newline + 1;
    }
  }
  need(size === 0, 'E_REQUEST_TRUNCATED');
}
/** Pure bounded framing for the administrator's serial SSH transport. */
export async function* parseEncryptedBackupDeliveryReaderMessages(input, format) {
  let id = 0;
  for await (const line of stdinLines(input)) {
    const message = parse(line); fields(message, ['id', 'request'], 'E_REQUEST');
    need(positive(message.id) && message.id === id + 1 && message.id <= MAX_SESSION_REQUESTS, 'E_REQUEST'); id = message.id;
    yield {id, request: validateEncryptedBackupDeliveryReaderRequest(message.request, format)};
  }
  need(id > 0, 'E_REQUEST');
}
const stdoutJson = value => new Promise((complete, fail) => {
  // Await the actual write callback, including writes that returned false.
  // This keeps the next ciphertext block behind stdout's backpressure.
  process.stdout.write(JSON.stringify(value) + '\n', error => error ? fail(error) : complete());
});
/** argv is fixed by the administrator, never SSH_ORIGINAL_COMMAND or stdin. */
export async function encryptedDeliveryReaderCli(argv, input = process.stdin, emit = stdoutJson) {
  try {
    need(Array.isArray(argv) && argv.length === 2 && argv[0] === '--config', 'E_CLI');
    const c = await rootConfiguration(argv[1]);
    // Serial bounded JSON-lines permits a single long-lived read-only SSH
    // process. One response per monotonically numbered request; each request
    // reopens and checks the exact delivery files and export lock independently.
    for await (const {id, request} of parseEncryptedBackupDeliveryReaderMessages(input, c.format)) {
      let response;
      try {response = await readEncryptedBackupDelivery(c, request);}
      catch (error) {await emit({id, response: {format: 'tongzhou-encrypted-backup-delivery-reader-error-v1', status: 'failed', error: safeError(error)}}); return 1;}
      await emit({id, response});
    }
    return 0;
  } catch (error) {try {await emit({format: 'tongzhou-encrypted-backup-delivery-reader-error-v1', status: 'failed', error: safeError(error)});} catch {} return 1;}
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {process.exitCode = 1; encryptedDeliveryReaderCli(process.argv.slice(2)).then(code => {process.exitCode = code;}).catch(() => {process.exitCode = 1;});}
