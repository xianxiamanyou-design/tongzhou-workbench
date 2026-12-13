/** Offline transport envelope for an already validated cold-backup archive.
 * Does not create/restore a backup, contact a service, or load account profiles.
 * POSIX only: NTFS ACL assurance requires a separate native implementation.
 * v2: magic | uint32be JSON length | canonical JSON AAD | ciphertext | GCM tag.
 * v1 read compatibility is explicit; v1 has no AAD or stored plaintext hash.
 * https://nodejs.org/docs/latest-v24.x/api/crypto.html#ciphersetaadbuffer-options
 */
import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {createCipheriv, createDecipheriv, createHash, randomBytes, createPublicKey, createPrivateKey, publicEncrypt, privateDecrypt, constants as cryptoConstants} from 'node:crypto';
import {dirname, isAbsolute, resolve, join} from 'node:path';
import {fileURLToPath} from 'node:url';

export const CHUNK_BYTES = 64 * 1024;
export const MAX_PLAINTEXT_BYTES = 16 * 1024 ** 3;
const HEADER_LIMIT = 4096, TAG_BYTES = 16;
const V1 = Buffer.from('TONGZHOU-AES256GCM-v1\n');
const V2 = Buffer.from('TONGZHOU-AES256GCM-v2\n');
class EnvelopeError extends Error { constructor(code) { super(code); this.code = code; } }
const need = (value, code) => { if (!value) throw new EnvelopeError(code); };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const abort = signal => { if (signal?.aborted) throw new EnvelopeError('E_ABORTED'); };
const identityKeys = ['dev', 'ino', 'size', 'mode', 'uid', 'nlink', 'mtimeNs', 'ctimeNs'];
const same = (a, b) => identityKeys.every(key => a[key] === b[key]);
const inode = (a, b) => a.dev === b.dev && a.ino === b.ino;

function auditedPath(path) {
  need(typeof path === 'string' && path.length <= 4096 && isAbsolute(path) && resolve(path) === path && !/[\\\x00-\x1f\x7f]/.test(path), 'E_PATH');
  return path;
}
async function privateParent(path) {
  need(process.platform !== 'win32' && typeof process.getuid === 'function' && constants.O_NOFOLLOW, 'E_POSIX_REQUIRED');
  const parent = dirname(auditedPath(path)), uid = BigInt(process.getuid());
  let cursor = parent;
  while (true) {
    const stat = await fs.lstat(cursor, {bigint: true});
    need(stat.isDirectory() && !stat.isSymbolicLink() && (stat.uid === uid || stat.uid === 0n), 'E_DIRECTORY');
    // A root-owned sticky temporary ancestor cannot rename another user's
    // private 0700 leaf. Non-sticky writable ancestors are rejected.
    need(!(stat.mode & 0o022n) || stat.uid === 0n && Boolean(stat.mode & 0o1000n), 'E_DIRECTORY_WRITABLE');
    if (cursor === parent) need(stat.uid === uid && (stat.mode & 0o777n) === 0o700n, 'E_PRIVATE_DIRECTORY');
    const next = dirname(cursor); if (next === cursor) break; cursor = next;
  }
  return await fs.lstat(parent, {bigint: true});
}
async function absent(path) {
  try { await fs.lstat(path); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  throw new EnvelopeError('E_TARGET_EXISTS');
}
function privateFile(stat, key = false, expectedLinks = 1n) {
  need(stat.isFile() && stat.nlink === expectedLinks && stat.uid === BigInt(process.getuid()) && !(stat.mode & 0o077n) && Boolean(stat.mode & 0o400n) && !(stat.mode & 0o7100n), 'E_PRIVATE_FILE');
  if (key) need(stat.size === 32n && (stat.mode & 0o777n) === 0o600n, 'E_KEY_FILE');
}
async function sourceFile(path, limit, key = false, expectedLinks = 1n) {
  const parent = await privateParent(path);
  const handle = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await handle.stat({bigint: true}); privateFile(before, key, expectedLinks);
    need(before.size <= BigInt(limit), 'E_SIZE_LIMIT');
    need(same(before, await fs.lstat(path, {bigint: true})), 'E_SOURCE_CHANGED');
    return {path, handle, before, parent, size: Number(before.size)};
  } catch (error) { await handle.close(); throw error; }
}
async function unchanged(source) {
  need(same(source.before, await source.handle.stat({bigint: true})) && same(source.before, await fs.lstat(source.path, {bigint: true})), 'E_SOURCE_CHANGED');
  need(inode(source.parent, await privateParent(source.path)), 'E_DIRECTORY_CHANGED');
}
async function* chunks(handle, start, size, signal) {
  const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  for (let position = 0; position < size;) {
    abort(signal);
    const {bytesRead} = await handle.read(buffer, 0, Math.min(CHUNK_BYTES, size - position), start + position);
    need(bytesRead > 0, 'E_SOURCE_CHANGED'); position += bytesRead;
    yield buffer.subarray(0, bytesRead); // Reused only after the consumer's awaited write.
  }
}
async function hashSource(source, signal) {
  const hash = createHash('sha256');
  for await (const part of chunks(source.handle, 0, source.size, signal)) hash.update(part);
  await unchanged(source); return hash.digest('hex');
}
async function exact(handle, position, size) {
  need(size <= HEADER_LIMIT + V2.length + 4 + 32, 'E_HEADER_LIMIT');
  const buffer = Buffer.alloc(size); let offset = 0;
  while (offset < size) { const {bytesRead} = await handle.read(buffer, offset, size - offset, position + offset); need(bytesRead > 0, 'E_FORMAT'); offset += bytesRead; }
  return buffer;
}
async function write(handle, buffer, position, signal) {
  for (let offset = 0; offset < buffer.length;) {
    abort(signal); const {bytesWritten} = await handle.write(buffer, offset, buffer.length - offset, position + offset);
    need(bytesWritten > 0, 'E_WRITE'); offset += bytesWritten;
  }
  return position + buffer.length;
}
async function temporary(output) {
  const path = join(dirname(output), `.tongzhou-envelope-${process.pid}-${randomBytes(16).toString('hex')}.tmp`);
  const handle = await fs.open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  let identity;
  try {
    // Cleanup ownership comes only from the fd we created. A pathname can
    // already refer to a same-UID replacement before its first observation.
    identity = await handle.stat({bigint: true});
    need(identity.isFile() && identity.nlink === 1n && identity.uid === BigInt(process.getuid()), 'E_TEMP_IDENTITY');
    need(inode(identity, await fs.lstat(path, {bigint: true})), 'E_TEMP_IDENTITY');
    await handle.chmod(0o600);
    const opened = await handle.stat({bigint: true}); need(inode(identity, opened), 'E_TEMP_IDENTITY'); privateFile(opened);
    return {path, handle, identity};
  } catch (error) {
    let incomplete = false;
    if (!identity) try { identity = await handle.stat({bigint: true}); } catch { incomplete = true; }
    if (identity) try { await removeOwn(path, identity); } catch { incomplete = true; }
    // Keep the created inode alive until ownership-based cleanup is finished.
    // Closing first permits immediate inode reuse on filesystems such as ext4.
    try { await handle.close(); } catch { incomplete = true; }
    if (incomplete) throw new EnvelopeError('E_CLEANUP_INCOMPLETE');
    throw error;
  }
}
async function removeOwn(path, expected) {
  let actual; try { actual = await fs.lstat(path, {bigint: true}); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  need(actual.isFile() && actual.uid === BigInt(process.getuid()) && inode(actual, expected), 'E_CLEANUP_IDENTITY');
  await fs.unlink(path);
}
async function closeTemp(temp) { if (temp.handle) { await temp.handle.close(); temp.handle = undefined; } }
async function verifyTemp(temp, expectedBytes, expectedHash, signal) {
  // Retain the original created fd through publication and cleanup. A closed
  // (dev, ino) pair is not a generation identifier when an inode is recycled.
  await temp.handle.sync();
  const source = await sourceFile(temp.path, expectedBytes);
  try { need(source.size === expectedBytes && inode(source.before, temp.identity) && await hashSource(source, signal) === expectedHash, 'E_TEMP_HASH'); temp.verified = {stat: source.before, bytes: expectedBytes, hash: expectedHash}; }
  finally { await source.handle.close(); }
}
async function publish(temp, output, parent, signal, publications) {
  abort(signal); need(inode(parent, await privateParent(output)), 'E_DIRECTORY_CHANGED');
  need(temp.verified && same(temp.verified.stat, await fs.lstat(temp.path, {bigint: true})), 'E_TEMP_CHANGED');
  await fs.link(temp.path, output); // Atomic no-replace publication; no rename overwrite.
  // A successful pathname link can still have linked a foreign replacement.
  // Only our still-open created inode authorizes removal of the final name.
  // An unproven link remains an explicit incomplete operation, never a guess.
  const publication = [output, null]; publications.push(publication);
  const linked = await fs.lstat(output, {bigint: true});
  if (inode(linked, temp.verified.stat)) publication[1] = temp.verified.stat;
  need(linked.isFile() && inode(linked, temp.verified.stat) && ['size', 'mode', 'uid', 'mtimeNs'].every(key => linked[key] === temp.verified.stat[key]), 'E_TEMP_CHANGED');
  const canonical = await sourceFile(output, temp.verified.bytes, false, 2n);
  try { need(canonical.size === temp.verified.bytes && await hashSource(canonical, signal) === temp.verified.hash, 'E_TEMP_HASH'); }
  finally { await canonical.handle.close(); }
}
function options(input, decrypt) {
  const allowed = ['source', 'output', 'keyFile', 'maxBytes', 'signal', ...(decrypt ? ['allowLegacyV1', 'expectedSha256'] : [])];
  need(input && Object.keys(input).every(key => allowed.includes(key)), 'E_ARGUMENT');
  const result = {...input, maxBytes: input.maxBytes ?? MAX_PLAINTEXT_BYTES};
  for (const key of ['source', 'output', 'keyFile']) auditedPath(result[key]);
  need(new Set([result.source, result.output, result.keyFile]).size === 3, 'E_PATH_COLLISION');
  need(Number.isSafeInteger(result.maxBytes) && result.maxBytes > 0 && result.maxBytes <= MAX_PLAINTEXT_BYTES, 'E_SIZE_LIMIT');
  need(result.signal === undefined || typeof result.signal.aborted === 'boolean', 'E_ARGUMENT');
  if (decrypt) {
    need(result.allowLegacyV1 === undefined || typeof result.allowLegacyV1 === 'boolean', 'E_ARGUMENT');
    need(result.expectedSha256 === undefined || typeof result.expectedSha256 === 'string' && /^[a-f0-9]{64}$/.test(result.expectedSha256), 'E_ARGUMENT');
  }
  return result;
}
function errorCode(error) { return error instanceof EnvelopeError ? error.code : error.code === 'EEXIST' ? 'E_TARGET_EXISTS' : ['ENOSPC', 'EDQUOT'].includes(error.code) ? 'E_STORAGE_FULL' : 'E_IO'; }
async function cleanup(temps, publications, committed) {
  let failure;
  if (!committed) for (const [path, identity] of publications.reverse()) {
    if (!identity) {failure = true; continue;}
    try { await removeOwn(path, identity); } catch { failure = true; }
  }
  for (const temp of temps) if (temp) { try { await removeOwn(temp.path, temp.identity); } catch { failure = true; } }
  // Close even on a rejected removal, but only after all ownership decisions.
  for (const temp of temps) if (temp) { try { await closeTemp(temp); } catch { failure = true; } }
  if (failure) throw new EnvelopeError('E_CLEANUP_INCOMPLETE');
}
async function finish(sources, temps, publications, committed) {
  let incomplete = false;
  for (const source of sources) if (source) { try { await source.handle.close(); } catch { incomplete = true; } }
  try { await cleanup(temps, publications, committed); } catch { incomplete = true; }
  if (incomplete) throw new EnvelopeError('E_CLEANUP_INCOMPLETE');
}

export async function encryptBackupEnvelope(input) {
  const o = options(input, false); abort(o.signal);
  const outputParent = await privateParent(o.output), keyParent = await privateParent(o.keyFile);
  await absent(o.output); await absent(o.keyFile);
  let source, dataTemp, keyTemp, key, committed = false; const publications = [];
  try {
    source = await sourceFile(o.source, o.maxBytes);
    const plaintextSha256 = await hashSource(source, o.signal);
    key = randomBytes(32); const nonce = randomBytes(12);
    const header = Buffer.from(JSON.stringify({format: 'tongzhou-private-offsite-backup', version: 2, algorithm: 'AES-256-GCM', plaintextBytes: source.size, plaintextSha256, nonce: nonce.toString('hex')}));
    need(header.length <= HEADER_LIMIT, 'E_HEADER_LIMIT');
    const length = Buffer.alloc(4); length.writeUInt32BE(header.length);
    const aad = Buffer.concat([V2, length, header]);
    const cipher = createCipheriv('aes-256-gcm', key, nonce, {authTagLength: TAG_BYTES}); cipher.setAAD(aad);
    dataTemp = await temporary(o.output); keyTemp = await temporary(o.keyFile);
    await write(keyTemp.handle, key, 0, o.signal); await keyTemp.handle.sync(); await closeTemp(keyTemp);
    const hash = createHash('sha256'), encryptedHash = createHash('sha256'); encryptedHash.update(aad);
    let position = await write(dataTemp.handle, aad, 0, o.signal);
    for await (const part of chunks(source.handle, 0, source.size, o.signal)) {
      hash.update(part); const encrypted = cipher.update(part); encryptedHash.update(encrypted);
      position = await write(dataTemp.handle, encrypted, position, o.signal);
    }
    const end = cipher.final(), tag = cipher.getAuthTag(); encryptedHash.update(end); encryptedHash.update(tag);
    position = await write(dataTemp.handle, end, position, o.signal); position = await write(dataTemp.handle, tag, position, o.signal);
    need(hash.digest('hex') === plaintextSha256, 'E_SOURCE_CHANGED'); await unchanged(source);
    const envelopeSha256 = encryptedHash.digest('hex'); await verifyTemp(dataTemp, position, envelopeSha256, o.signal);
    const verifiedKey = await sourceFile(keyTemp.path, 32, true);
    try { need(sha(await exact(verifiedKey.handle, 0, 32)) === sha(key), 'E_KEY_CHANGED'); await unchanged(verifiedKey); keyTemp.verified = {stat: verifiedKey.before, bytes: 32, hash: sha(key)}; }
    finally { await verifiedKey.handle.close(); }
    await unchanged(source);
    await publish(keyTemp, o.keyFile, keyParent, o.signal, publications);
    await publish(dataTemp, o.output, outputParent, o.signal, publications); committed = true;
    return {operation: 'encrypt', format: 'tongzhou-private-offsite-backup-v2', plaintextBytes: source.size, plaintextSha256, envelopeBytes: position, envelopeSha256, authenticatedHeader: true, plaintextHashBound: true, sourceUnchanged: true, chunkBytes: CHUNK_BYTES, keyBytes: 32, keyMode: '0600', keyPrinted: false};
  } catch (error) { throw new EnvelopeError(errorCode(error)); }
  finally { key?.fill(0); await finish([source], [dataTemp, keyTemp], publications, committed); }
}

async function envelopeHeader(source, o) {
  const magic = await exact(source.handle, 0, V2.length);
  if (magic.equals(V1)) {
    need(o.allowLegacyV1 === true, 'E_LEGACY_V1_REQUIRES_EXPLICIT_OPT_IN');
    need(source.size >= V1.length + 12 + TAG_BYTES, 'E_FORMAT');
    const prefix = await exact(source.handle, 0, V1.length + 12 + TAG_BYTES);
    const bytes = source.size - prefix.length; need(bytes <= o.maxBytes, 'E_SIZE_LIMIT');
    return {version: 1, prefix, nonce: prefix.subarray(V1.length, V1.length + 12), tag: prefix.subarray(V1.length + 12), start: prefix.length, bytes};
  }
  need(magic.equals(V2), 'E_FORMAT');
  const lengthBytes = await exact(source.handle, V2.length, 4), length = lengthBytes.readUInt32BE();
  need(length > 0 && length <= HEADER_LIMIT, 'E_HEADER_LIMIT');
  const json = await exact(source.handle, V2.length + 4, length); let header;
  try { header = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(json)); } catch { throw new EnvelopeError('E_FORMAT'); }
  need(header && Object.keys(header).join(',') === 'format,version,algorithm,plaintextBytes,plaintextSha256,nonce' && header.format === 'tongzhou-private-offsite-backup' && header.version === 2 && header.algorithm === 'AES-256-GCM' && Number.isSafeInteger(header.plaintextBytes) && header.plaintextBytes >= 0 && typeof header.plaintextSha256 === 'string' && typeof header.nonce === 'string' && /^[a-f0-9]{64}$/.test(header.plaintextSha256) && /^[a-f0-9]{24}$/.test(header.nonce) && Buffer.from(JSON.stringify(header)).equals(json), 'E_FORMAT');
  need(header.plaintextBytes <= o.maxBytes, 'E_SIZE_LIMIT');
  const prefix = Buffer.concat([magic, lengthBytes, json]);
  need(source.size === prefix.length + header.plaintextBytes + TAG_BYTES, 'E_FORMAT');
  return {version: 2, prefix, header, nonce: Buffer.from(header.nonce, 'hex'), tag: await exact(source.handle, source.size - TAG_BYTES, TAG_BYTES), start: prefix.length, bytes: header.plaintextBytes};
}
export async function decryptBackupEnvelope(input) {
  const o = options(input, true); abort(o.signal);
  const parent = await privateParent(o.output); await absent(o.output);
  let source, keySource, temp, key, committed = false; const publications = [];
  try {
    source = await sourceFile(o.source, o.maxBytes + HEADER_LIMIT + V2.length + 4 + TAG_BYTES);
    const envelopeSha256 = await hashSource(source, o.signal), parsed = await envelopeHeader(source, o);
    keySource = await sourceFile(o.keyFile, 32, true); key = await exact(keySource.handle, 0, 32);
    const decipher = createDecipheriv('aes-256-gcm', key, parsed.nonce, {authTagLength: TAG_BYTES});
    if (parsed.version === 2) decipher.setAAD(parsed.prefix);
    decipher.setAuthTag(parsed.tag); temp = await temporary(o.output);
    const plainHash = createHash('sha256'), secondHash = createHash('sha256'); secondHash.update(parsed.prefix); let position = 0;
    for await (const part of chunks(source.handle, parsed.start, parsed.bytes, o.signal)) {
      secondHash.update(part); const plain = decipher.update(part); plainHash.update(plain); position = await write(temp.handle, plain, position, o.signal);
    }
    let end; try { end = decipher.final(); } catch { throw new EnvelopeError('E_AUTHENTICATION_FAILED'); }
    plainHash.update(end); position = await write(temp.handle, end, position, o.signal);
    if (parsed.version === 2) secondHash.update(parsed.tag);
    need(secondHash.digest('hex') === envelopeSha256, 'E_SOURCE_CHANGED'); await unchanged(source);
    const plaintextSha256 = plainHash.digest('hex'); need(position === parsed.bytes, 'E_PLAINTEXT_LENGTH');
    if (parsed.version === 2) need(plaintextSha256 === parsed.header.plaintextSha256, 'E_PLAINTEXT_HASH');
    if (o.expectedSha256 !== undefined) need(plaintextSha256 === o.expectedSha256, 'E_EXPECTED_HASH');
    need(sha(await exact(keySource.handle, 0, 32)) === sha(key), 'E_KEY_CHANGED'); await unchanged(keySource);
    await verifyTemp(temp, position, plaintextSha256, o.signal); await unchanged(source); await unchanged(keySource);
    await publish(temp, o.output, parent, o.signal, publications); committed = true;
    return {operation: 'decrypt', format: `tongzhou-private-offsite-backup-v${parsed.version}`, plaintextBytes: position, plaintextSha256, envelopeBytes: source.size, envelopeSha256, gcmAuthenticated: true, authenticatedHeader: parsed.version === 2, plaintextHashBound: parsed.version === 2, legacyV1ExplicitlyAllowed: parsed.version === 1, sourceUnchanged: true, chunkBytes: CHUNK_BYTES, keyPrinted: false};
  } catch (error) { throw new EnvelopeError(errorCode(error)); }
  finally { key?.fill(0); await finish([source, keySource], [temp], publications, committed); }
}

// v3 is a separate recipient protocol. Historical v1/v2 bytes and entry points
// deliberately do not use these options, key parsers or durable publication.
const V3 = Buffer.from('TONGZHOU-RSA3072-AES256GCM-v3\n');
const RECIPIENT_FORMAT = 'tongzhou-private-offsite-backup-v3';
const BINDING_KEYS = ['jobId', 'operationsConfigSha256', 'sourceIdentity', 'serviceConfigurationIdentity', 'backupManifestSha256', 'outboxConfigSha256'];
const HEADER_KEYS = ['format', 'version', 'keyAlgorithm', 'algorithm', 'recipientSpkiSha256', 'wrappedKey', 'nonce', 'plaintextBytes', 'plaintextSha256', 'binding'];
const digestString = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
function recipientBinding(value) {
  need(record(value) && Object.keys(value).length === BINDING_KEYS.length && BINDING_KEYS.every(key => Object.hasOwn(value, key)), 'E_BINDING');
  need(typeof value.jobId === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value.jobId) && BINDING_KEYS.slice(1).every(key => digestString(value[key])), 'E_BINDING');
  return Object.fromEntries(BINDING_KEYS.map(key => [key, value[key]]));
}
function recipientKey(bytes, privateKey = false) {
  const code = privateKey ? 'E_PRIVATE_KEY' : 'E_RECIPIENT_KEY';
  need(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= 4096, code);
  const kind = privateKey ? 'PRIVATE KEY' : 'PUBLIC KEY';
  // Reject private-as-public coercion, legacy PKCS1, mixed armor, CRLF,
  // encrypted PEM, trailing data and noncanonical encodings before crypto.
  need(new RegExp(`^-----BEGIN ${kind}-----\\n(?:[A-Za-z0-9+/]{1,64}={0,2}\\n)+-----END ${kind}-----\\n$`).test(bytes.toString('ascii')), code);
  let key;
  try { key = privateKey ? createPrivateKey({key: bytes, format: 'pem', type: 'pkcs8'}) : createPublicKey({key: bytes, format: 'pem', type: 'spki'}); }
  catch { throw new EnvelopeError(code); }
  need(key.asymmetricKeyType === 'rsa' && key.asymmetricKeyDetails?.modulusLength === 3072 && key.asymmetricKeyDetails?.publicExponent === 65537n, code);
  const canonical = key.export({format: 'pem', type: privateKey ? 'pkcs8' : 'spki'});
  need(Buffer.from(canonical).equals(bytes), code);
  const publicPart = privateKey ? createPublicKey(key) : key;
  return {key, recipientSpkiSha256: sha(publicPart.export({format: 'der', type: 'spki'}))};
}
function recipientOptions(input, operation) {
  const extra = operation === 'encrypt' ? ['expectedPlaintextBytes', 'expectedPlaintextSha256', 'publicKey', 'recipientSpkiSha256', 'binding'] : operation === 'decrypt' ? ['privateKey', 'expectedBinding', 'expectedEnvelopeSha256'] : ['expectedBinding', 'recipientSpkiSha256', 'expectedEnvelopeSha256'];
  const allowed = ['source', 'maxBytes', 'signal', ...(operation === 'inspect' ? [] : ['output']), ...extra];
  need(record(input) && Object.keys(input).every(key => allowed.includes(key)), 'E_ARGUMENT');
  const result = {...input, maxBytes: input.maxBytes ?? MAX_PLAINTEXT_BYTES};
  need(Number.isSafeInteger(result.maxBytes) && result.maxBytes > 0 && result.maxBytes <= MAX_PLAINTEXT_BYTES, 'E_SIZE_LIMIT');
  need(result.signal === undefined || typeof result.signal?.aborted === 'boolean', 'E_ARGUMENT');
  if (operation !== 'inspect') auditedPath(result.output);
  if (operation === 'encrypt') {
    need(typeof result.source === 'function' && Number.isSafeInteger(result.expectedPlaintextBytes) && result.expectedPlaintextBytes >= 0 && result.expectedPlaintextBytes <= result.maxBytes && digestString(result.expectedPlaintextSha256) && digestString(result.recipientSpkiSha256), 'E_ARGUMENT');
    result.binding = recipientBinding(result.binding);
    result.recipient = recipientKey(result.publicKey);
    need(result.recipient.recipientSpkiSha256 === result.recipientSpkiSha256, 'E_RECIPIENT_MISMATCH');
  } else {
    auditedPath(result.source);
    if (operation === 'decrypt') { need(result.source !== result.output, 'E_PATH_COLLISION'); result.recipient = recipientKey(result.privateKey, true); }
    else need(result.recipientSpkiSha256 === undefined || digestString(result.recipientSpkiSha256), 'E_ARGUMENT');
    if (result.expectedBinding !== undefined) result.expectedBinding = recipientBinding(result.expectedBinding);
    need(result.expectedEnvelopeSha256 === undefined || digestString(result.expectedEnvelopeSha256), 'E_ARGUMENT');
  }
  return result;
}
async function recipientHeader(source, o) {
  const magic = await exact(source.handle, 0, V3.length); need(magic.equals(V3), 'E_FORMAT');
  const lengthBytes = await exact(source.handle, V3.length, 4), length = lengthBytes.readUInt32BE();
  need(length > 0 && length <= HEADER_LIMIT, 'E_HEADER_LIMIT');
  const json = await exact(source.handle, V3.length + 4, length); let header;
  try { header = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(json)); } catch { throw new EnvelopeError('E_FORMAT'); }
  need(record(header) && Object.keys(header).join(',') === HEADER_KEYS.join(',') && header.format === 'tongzhou-private-offsite-backup' && header.version === 3 && header.keyAlgorithm === 'RSA-3072-OAEP-SHA256' && header.algorithm === 'AES-256-GCM' && digestString(header.recipientSpkiSha256) && typeof header.wrappedKey === 'string' && /^[A-Za-z0-9+/]{512}$/.test(header.wrappedKey) && typeof header.nonce === 'string' && /^[a-f0-9]{24}$/.test(header.nonce) && Number.isSafeInteger(header.plaintextBytes) && header.plaintextBytes >= 0 && digestString(header.plaintextSha256), 'E_FORMAT');
  let binding; try { binding = recipientBinding(header.binding); } catch { throw new EnvelopeError('E_FORMAT'); }
  need(JSON.stringify(binding) === JSON.stringify(header.binding) && Buffer.from(JSON.stringify(header)).equals(json), 'E_FORMAT');
  const wrappedKey = Buffer.from(header.wrappedKey, 'base64'); need(wrappedKey.length === 384 && wrappedKey.toString('base64') === header.wrappedKey, 'E_FORMAT');
  need(header.plaintextBytes <= o.maxBytes, 'E_SIZE_LIMIT');
  const prefix = Buffer.concat([magic, lengthBytes, json]); need(source.size === prefix.length + header.plaintextBytes + TAG_BYTES, 'E_FORMAT');
  if (o.expectedBinding !== undefined) need(JSON.stringify(binding) === JSON.stringify(o.expectedBinding), 'E_BINDING_MISMATCH');
  const recipient = o.recipient?.recipientSpkiSha256 ?? o.recipientSpkiSha256;
  if (recipient !== undefined) need(recipient === header.recipientSpkiSha256, 'E_RECIPIENT_MISMATCH');
  return {prefix, header, wrappedKey, nonce: Buffer.from(header.nonce, 'hex'), tag: await exact(source.handle, source.size - TAG_BYTES, TAG_BYTES), start: prefix.length, bytes: header.plaintextBytes};
}
async function syncRecipientParent(output, parent) {
  need(inode(parent, await privateParent(output)), 'E_DIRECTORY_CHANGED');
  const handle = await fs.open(dirname(output), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { need(inode(parent, await handle.stat({bigint: true})), 'E_DIRECTORY_CHANGED'); await handle.sync(); need(inode(parent, await privateParent(output)), 'E_DIRECTORY_CHANGED'); }
  finally { await handle.close(); }
}
async function publishRecipient(temp, output, parent, signal, publications) {
  await publish(temp, output, parent, signal, publications);
  abort(signal); await removeOwn(temp.path, temp.identity);
  const canonical = await sourceFile(output, temp.verified.bytes);
  try {
    need(inode(canonical.before, temp.identity) && canonical.size === temp.verified.bytes && await hashSource(canonical, signal) === temp.verified.hash, 'E_TEMP_HASH');
    await canonical.handle.sync(); await unchanged(canonical);
  } finally { await canonical.handle.close(); }
  await syncRecipientParent(output, parent); abort(signal);
}
async function finishRecipient(sources, temps, publications, committed, output, parent) {
  await finish(sources, temps, publications, committed);
  // Failed publication/temporary cleanup must also persist removal. A failure
  // here remains an explicit incomplete operation, never a complete receipt.
  if (!committed && parent && temps.some(Boolean)) {
    try { await syncRecipientParent(output, parent); } catch { throw new EnvelopeError('E_CLEANUP_INCOMPLETE'); }
  }
}
function recipientReceipt(operation, parsed, envelopeBytes, envelopeSha256) {
  return {operation, format: RECIPIENT_FORMAT, plaintextBytes: parsed.plaintextBytes, plaintextSha256: parsed.plaintextSha256, envelopeBytes, envelopeSha256, recipientSpkiSha256: parsed.recipientSpkiSha256, binding: parsed.binding, chunkBytes: CHUNK_BYTES, keyPrinted: false};
}
export async function encryptRecipientBackupEnvelope(input) {
  let o, parent, temp, key, committed = false; const publications = [];
  try {
    o = recipientOptions(input, 'encrypt'); abort(o.signal); parent = await privateParent(o.output); await absent(o.output);
    key = randomBytes(32); const nonce = randomBytes(12);
    const wrappedKey = publicEncrypt({key: o.recipient.key, padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256'}, key);
    const header = {format: 'tongzhou-private-offsite-backup', version: 3, keyAlgorithm: 'RSA-3072-OAEP-SHA256', algorithm: 'AES-256-GCM', recipientSpkiSha256: o.recipientSpkiSha256, wrappedKey: wrappedKey.toString('base64'), nonce: nonce.toString('hex'), plaintextBytes: o.expectedPlaintextBytes, plaintextSha256: o.expectedPlaintextSha256, binding: o.binding};
    const json = Buffer.from(JSON.stringify(header)); need(json.length <= HEADER_LIMIT, 'E_HEADER_LIMIT');
    const length = Buffer.alloc(4); length.writeUInt32BE(json.length); const prefix = Buffer.concat([V3, length, json]);
    const cipher = createCipheriv('aes-256-gcm', key, nonce, {authTagLength: TAG_BYTES}); cipher.setAAD(prefix);
    temp = await temporary(o.output); const hash = createHash('sha256'), encryptedHash = createHash('sha256'); encryptedHash.update(prefix);
    let position = await write(temp.handle, prefix, 0, o.signal), bytes = 0, emptyChunks = 0;
    const stream = o.source(); need(stream && typeof stream[Symbol.asyncIterator] === 'function', 'E_SOURCE_STREAM');
    for await (const supplied of stream) {
      abort(o.signal); need(Buffer.isBuffer(supplied), 'E_SOURCE_STREAM');
      // Empty archives are valid; an iterator cannot evade the byte budget
      // indefinitely by yielding only empty buffers.
      if (supplied.length === 0) { need(++emptyChunks <= 16, 'E_SOURCE_STREAM'); continue; }
      emptyChunks = 0;
      need(supplied.length <= o.expectedPlaintextBytes - bytes, 'E_PLAINTEXT_LENGTH');
      for (let offset = 0; offset < supplied.length; offset += CHUNK_BYTES) {
        abort(o.signal); const part = supplied.subarray(offset, offset + CHUNK_BYTES); bytes += part.length; hash.update(part);
        const encrypted = cipher.update(part); encryptedHash.update(encrypted); position = await write(temp.handle, encrypted, position, o.signal);
      }
    }
    abort(o.signal); need(bytes === o.expectedPlaintextBytes, 'E_PLAINTEXT_LENGTH'); need(hash.digest('hex') === o.expectedPlaintextSha256, 'E_PLAINTEXT_HASH');
    const end = cipher.final(), tag = cipher.getAuthTag(); encryptedHash.update(end); encryptedHash.update(tag);
    position = await write(temp.handle, end, position, o.signal); position = await write(temp.handle, tag, position, o.signal);
    const envelopeSha256 = encryptedHash.digest('hex'); await verifyTemp(temp, position, envelopeSha256, o.signal);
    await publishRecipient(temp, o.output, parent, o.signal, publications); committed = true;
    return {...recipientReceipt('encrypt-recipient', header, position, envelopeSha256), authenticatedHeader: true, plaintextHashBound: true, sourceVerified: true, keyStorage: 'memory-only', durable: true};
  } catch (error) { throw new EnvelopeError(errorCode(error)); }
  finally { key?.fill(0); await finishRecipient([], [temp], publications, committed, o?.output, parent); }
}
export async function inspectRecipientBackupEnvelope(input) {
  let source;
  try {
    const o = recipientOptions(input, 'inspect'); abort(o.signal);
    source = await sourceFile(o.source, o.maxBytes + HEADER_LIMIT + V3.length + 4 + TAG_BYTES);
    const parsed = await recipientHeader(source, o), envelopeSha256 = await hashSource(source, o.signal);
    if (o.expectedEnvelopeSha256 !== undefined) need(envelopeSha256 === o.expectedEnvelopeSha256, 'E_EXPECTED_HASH');
    return {...recipientReceipt('inspect-recipient', parsed.header, source.size, envelopeSha256), structurallyVerified: true, gcmAuthenticated: false, sourceUnchanged: true};
  } catch (error) { throw new EnvelopeError(errorCode(error)); }
  finally { if (source) try { await source.handle.close(); } catch { throw new EnvelopeError('E_CLEANUP_INCOMPLETE'); } }
}
export async function decryptRecipientBackupEnvelope(input) {
  let o, parent, source, temp, key, committed = false; const publications = [];
  try {
    o = recipientOptions(input, 'decrypt'); abort(o.signal); parent = await privateParent(o.output); await absent(o.output);
    source = await sourceFile(o.source, o.maxBytes + HEADER_LIMIT + V3.length + 4 + TAG_BYTES);
    const envelopeSha256 = await hashSource(source, o.signal), parsed = await recipientHeader(source, o);
    if (o.expectedEnvelopeSha256 !== undefined) need(envelopeSha256 === o.expectedEnvelopeSha256, 'E_EXPECTED_HASH');
    try { key = privateDecrypt({key: o.recipient.key, padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256'}, parsed.wrappedKey); }
    catch { throw new EnvelopeError('E_AUTHENTICATION_FAILED'); }
    need(key.length === 32, 'E_AUTHENTICATION_FAILED');
    const decipher = createDecipheriv('aes-256-gcm', key, parsed.nonce, {authTagLength: TAG_BYTES}); decipher.setAAD(parsed.prefix); decipher.setAuthTag(parsed.tag);
    temp = await temporary(o.output); const hash = createHash('sha256'), secondHash = createHash('sha256'); secondHash.update(parsed.prefix); let position = 0;
    for await (const part of chunks(source.handle, parsed.start, parsed.bytes, o.signal)) {
      secondHash.update(part); const plain = decipher.update(part); hash.update(plain); position = await write(temp.handle, plain, position, o.signal);
    }
    let end; try { end = decipher.final(); } catch { throw new EnvelopeError('E_AUTHENTICATION_FAILED'); }
    hash.update(end); position = await write(temp.handle, end, position, o.signal); secondHash.update(parsed.tag);
    need(secondHash.digest('hex') === envelopeSha256, 'E_SOURCE_CHANGED'); await unchanged(source);
    const plaintextSha256 = hash.digest('hex'); need(position === parsed.bytes, 'E_PLAINTEXT_LENGTH'); need(plaintextSha256 === parsed.header.plaintextSha256, 'E_PLAINTEXT_HASH');
    await verifyTemp(temp, position, plaintextSha256, o.signal); await unchanged(source);
    await source.handle.close(); source = undefined;
    await publishRecipient(temp, o.output, parent, o.signal, publications); committed = true;
    return {...recipientReceipt('decrypt-recipient', parsed.header, parsed.start + parsed.bytes + TAG_BYTES, envelopeSha256), gcmAuthenticated: true, authenticatedHeader: true, plaintextHashBound: true, recipientMatched: true, sourceUnchanged: true, keyStorage: 'memory-only', durable: true};
  } catch (error) { throw new EnvelopeError(errorCode(error)); }
  finally { key?.fill(0); await finishRecipient([source], [temp], publications, committed, o?.output, parent); }
}
async function recipientCli(args) {
  if (args.length === 1 && args[0] === '--help') { console.log('Usage: node scripts/cloud-backup-envelope.mjs decrypt-recipient --source ABS --output NEW_ABS --private-key-file ABS [--max-bytes N] [--expected-binding-file ABS] [--expected-envelope-sha256 HEX]\nPOSIX owned 0700 parents and a single-link owned 0600 canonical RSA-3072 PKCS8 private key are required. Only safe metadata is printed.'); return; }
  const values = {}, mapping = {'--source': 'source', '--output': 'output', '--private-key-file': 'privateKeyFile', '--max-bytes': 'maxBytes', '--expected-binding-file': 'bindingFile', '--expected-envelope-sha256': 'expectedEnvelopeSha256'};
  for (let i = 0; i < args.length; i++) { const field = mapping[args[i]]; need(field && values[field] === undefined && i + 1 < args.length && !args[i + 1].startsWith('--'), 'E_ARGUMENT'); values[field] = args[++i]; }
  for (const field of ['source', 'output', 'privateKeyFile']) auditedPath(values[field]);
  if (values.bindingFile !== undefined) auditedPath(values.bindingFile);
  const paths = [values.source, values.output, values.privateKeyFile, ...(values.bindingFile === undefined ? [] : [values.bindingFile])]; need(new Set(paths).size === paths.length, 'E_PATH_COLLISION');
  if (values.maxBytes !== undefined) { need(/^[1-9][0-9]*$/.test(values.maxBytes), 'E_ARGUMENT'); values.maxBytes = Number(values.maxBytes); }
  const controller = new AbortController(); let interrupted, privateKey, keySource, bindingSource;
  const stop = signal => { interrupted = signal; controller.abort(); }, sigint = () => stop('SIGINT'), sigterm = () => stop('SIGTERM');
  process.on('SIGINT', sigint); process.on('SIGTERM', sigterm);
  try {
    keySource = await sourceFile(values.privateKeyFile, 4096); need((keySource.before.mode & 0o777n) === 0o600n, 'E_PRIVATE_KEY_FILE');
    privateKey = await exact(keySource.handle, 0, keySource.size); await unchanged(keySource); recipientKey(privateKey, true);
    let expectedBinding;
    if (values.bindingFile !== undefined) {
      bindingSource = await sourceFile(values.bindingFile, 2048); need((bindingSource.before.mode & 0o777n) === 0o600n, 'E_BINDING_FILE');
      let value; try { value = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(await exact(bindingSource.handle, 0, bindingSource.size))); } catch { throw new EnvelopeError('E_BINDING'); }
      expectedBinding = recipientBinding(value); await unchanged(bindingSource);
    }
    await keySource.handle.close(); keySource = undefined;
    if (bindingSource) { await bindingSource.handle.close(); bindingSource = undefined; }
    console.log(JSON.stringify({status: 'complete', ...(await decryptRecipientBackupEnvelope({source: values.source, output: values.output, privateKey, expectedBinding, expectedEnvelopeSha256: values.expectedEnvelopeSha256, maxBytes: values.maxBytes, signal: controller.signal}))}));
  } catch (error) { console.error(JSON.stringify({status: 'failed', code: errorCode(error)})); process.exitCode = interrupted === 'SIGTERM' ? 143 : interrupted ? 130 : 65; }
  finally { privateKey?.fill(0); await finish([keySource, bindingSource], [], [], true); process.removeListener('SIGINT', sigint); process.removeListener('SIGTERM', sigterm); }
}
async function cli(args) {
  if (args[0] === 'decrypt-recipient') return recipientCli(args.slice(1));
  if (args.length === 1 && args[0] === '--help') {
    console.log('Usage: node scripts/cloud-backup-envelope.mjs encrypt|decrypt --source ABS --output NEW_ABS --key-file ABS [--max-bytes N]\nDecrypt only: [--allow-legacy-v1] [--expected-sha256 HEX]\nPOSIX owned private 0700 parent directories are required; keys are exclusive 0600 files. This tool transports an existing archive; backup/restore validation is separate.'); return;
  }
  const operation = args.shift(); need(['encrypt', 'decrypt'].includes(operation), 'E_ARGUMENT');
  const values = {}, mapping = {'--source': 'source', '--output': 'output', '--key-file': 'keyFile', '--max-bytes': 'maxBytes', '--expected-sha256': 'expectedSha256'};
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === '--allow-legacy-v1') { need(operation === 'decrypt' && values.allowLegacyV1 === undefined, 'E_ARGUMENT'); values.allowLegacyV1 = true; continue; }
    const field = mapping[flag]; need(field && values[field] === undefined && i + 1 < args.length && !args[i + 1].startsWith('--'), 'E_ARGUMENT'); values[field] = args[++i];
  }
  if (values.maxBytes !== undefined) { need(/^[1-9][0-9]*$/.test(values.maxBytes), 'E_ARGUMENT'); values.maxBytes = Number(values.maxBytes); }
  const controller = new AbortController(); let interrupted;
  const stop = signal => { interrupted = signal; controller.abort(); };
  const sigint = () => stop('SIGINT'), sigterm = () => stop('SIGTERM');
  process.on('SIGINT', sigint); process.on('SIGTERM', sigterm);
  try { console.log(JSON.stringify({status: 'complete', ...(await (operation === 'encrypt' ? encryptBackupEnvelope : decryptBackupEnvelope)({...values, signal: controller.signal}))})); }
  catch (error) { console.error(JSON.stringify({status: 'failed', code: errorCode(error)})); process.exitCode = interrupted === 'SIGTERM' ? 143 : interrupted ? 130 : 65; }
  finally { process.removeListener('SIGINT', sigint); process.removeListener('SIGTERM', sigterm); }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  cli(process.argv.slice(2)).catch(error => { console.error(JSON.stringify({status: 'failed', code: errorCode(error)})); process.exitCode = 65; });
}
