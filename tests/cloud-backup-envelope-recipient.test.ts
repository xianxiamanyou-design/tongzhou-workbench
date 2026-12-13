import {afterEach, beforeAll, describe, expect, it, vi} from 'vitest';
import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createDecipheriv, createHash, generateKeyPairSync, privateDecrypt, constants as cryptoConstants} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const toolPath = fileURLToPath(new URL('../scripts/cloud-backup-envelope.mjs', import.meta.url));
const {encryptRecipientBackupEnvelope: encrypt, decryptRecipientBackupEnvelope: decrypt, inspectRecipientBackupEnvelope: inspect, CHUNK_BYTES} = await import(new URL('../scripts/cloud-backup-envelope.mjs', import.meta.url).href);
const roots: string[] = [], magic = Buffer.from('TONGZHOU-RSA3072-AES256GCM-v3\n');
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const binding = {jobId: '1659e276-4562-4d5f-82be-dcde3f2b2f10', operationsConfigSha256: '1'.repeat(64), sourceIdentity: '2'.repeat(64), serviceConfigurationIdentity: '3'.repeat(64), backupManifestSha256: '4'.repeat(64), outboxConfigSha256: '5'.repeat(64)};
let publicKey: Buffer, privateKey: Buffer, wrongPrivateKey: Buffer, recipientSpkiSha256: string;
beforeAll(() => {
  // Ephemeral fixture keys only: generated in memory, never a personal key.
  const pair = generateKeyPairSync('rsa', {modulusLength: 3072});
  publicKey = Buffer.from(pair.publicKey.export({type: 'spki', format: 'pem'}));
  privateKey = Buffer.from(pair.privateKey.export({type: 'pkcs8', format: 'pem'}));
  recipientSpkiSha256 = hash(pair.publicKey.export({type: 'spki', format: 'der'}));
  wrongPrivateKey = Buffer.from(generateKeyPairSync('rsa', {modulusLength: 3072}).privateKey.export({type: 'pkcs8', format: 'pem'}));
});
afterEach(async () => {vi.restoreAllMocks(); for (const root of roots.splice(0)) await fs.rm(root, {recursive: true, force: true});});
async function fixture(bytes = Buffer.from('合成收件人备份，中文与空格。\n')) {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), 'tz-recipient-')); roots.push(root); await fs.chmod(root, 0o700);
  return {root, bytes, output: join(root, '密文 空格.tzenc'), restored: join(root, '恢复 空格.tar')};
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
function enc(f: Fixture) {return {source: async function* () {yield f.bytes;}, output: f.output, expectedPlaintextBytes: f.bytes.length, expectedPlaintextSha256: hash(f.bytes), publicKey, recipientSpkiSha256, binding};}
function dec(f: Fixture) {return {source: f.output, output: f.restored, privateKey, expectedBinding: binding};}
async function missing(path: string) {await expect(fs.lstat(path)).rejects.toMatchObject({code: 'ENOENT'});}
async function noTemps(root: string) {expect((await fs.readdir(root)).filter(x => x.startsWith('.tongzhou-envelope-'))).toEqual([]);}
function parse(bytes: Buffer) {const length = bytes.readUInt32BE(magic.length), start = magic.length + 4 + length; return {header: JSON.parse(bytes.subarray(magic.length + 4, start).toString('utf8')), start, prefix: bytes.subarray(0, start)};}
function replaceHeader(bytes: Buffer, change: (header: any) => any) {
  const p = parse(bytes), next = change(p.header) ?? p.header, json = Buffer.from(JSON.stringify(next)), length = Buffer.alloc(4); length.writeUInt32BE(json.length);
  return Buffer.concat([magic, length, json, bytes.subarray(p.start)]);
}
async function hookWrites(kind: string, paths: string[]) {
  const actualOpen = fs.open.bind(fs); let partial = 0, calls = 0, maxWrite = 0, maxRead = 0;
  vi.spyOn(fs, 'open').mockImplementation(async (...args: any[]) => {
    const handle = await (actualOpen as any)(...args);
    const actualRead = handle.read.bind(handle); handle.read = async (...a: any[]) => {maxRead = Math.max(maxRead, a[2]); return actualRead(...a);};
    if (String(args[0]).includes('.tongzhou-envelope-') && (args[1] & constants.O_WRONLY)) {
      paths.push(String(args[0])); const actualWrite = handle.write.bind(handle);
      handle.write = async (...a: any[]) => {
        calls++; maxWrite = Math.max(maxWrite, a[2]);
        if (kind === 'zero') return {bytesWritten: 0, buffer: a[0]};
        if (kind === 'short' || calls === 1 && ['ENOSPC', 'EDQUOT'].includes(kind)) {const result = await actualWrite(a[0], a[1], Math.min(13, a[2]), a[3]); partial += result.bytesWritten; return result;}
        if (['ENOSPC', 'EDQUOT'].includes(kind)) throw Object.assign(Error('controlled real fd storage failure'), {code: kind});
        return actualWrite(...a);
      };
    }
    return handle;
  });
  return () => ({partial, calls, maxWrite, maxRead});
}

// Windows is excluded explicitly: these APIs enforce POSIX owner/mode/NOFOLLOW
// privacy and do not claim equivalent NTFS ACL assurance.
describe.skipIf(process.platform === 'win32')('v3 recipient envelope (POSIX privacy and durable streams)', () => {
  it('real RSA/OAEP and GCM bind all canonical metadata, round-trip exact bytes, and create no AES key file', async () => {
    const f = await fixture(Buffer.alloc(3 * CHUNK_BYTES + 173, 0x79)); let factoryCalls = 0;
    const result = await encrypt({...enc(f), source: () => {factoryCalls++; return (async function* () {yield f.bytes.subarray(0, 3); yield f.bytes.subarray(3);})();}});
    expect(factoryCalls).toBe(1); expect(result).toMatchObject({format: 'tongzhou-private-offsite-backup-v3', binding, recipientSpkiSha256, plaintextBytes: f.bytes.length, plaintextSha256: hash(f.bytes), authenticatedHeader: true, sourceVerified: true, keyStorage: 'memory-only', durable: true});
    const bytes = await fs.readFile(f.output), p = parse(bytes); expect(bytes.subarray(0, magic.length)).toEqual(magic);
    expect(Object.keys(p.header)).toEqual(['format', 'version', 'keyAlgorithm', 'algorithm', 'recipientSpkiSha256', 'wrappedKey', 'nonce', 'plaintextBytes', 'plaintextSha256', 'binding']);
    expect(Object.keys(p.header.binding)).toEqual(Object.keys(binding)); expect(p.header.binding).toEqual(binding);
    const key = privateDecrypt({key: privateKey, padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256'}, Buffer.from(p.header.wrappedKey, 'base64'));
    try {const cipher = createDecipheriv('aes-256-gcm', key, Buffer.from(p.header.nonce, 'hex')); cipher.setAAD(p.prefix); cipher.setAuthTag(bytes.subarray(bytes.length - 16)); expect(Buffer.concat([cipher.update(bytes.subarray(p.start, -16)), cipher.final()])).toEqual(f.bytes);} finally {key.fill(0);}
    expect(await inspect({source: f.output, expectedBinding: binding, recipientSpkiSha256, expectedEnvelopeSha256: result.envelopeSha256})).toMatchObject({structurallyVerified: true, gcmAuthenticated: false, envelopeSha256: hash(bytes)});
    expect(await decrypt({...dec(f), expectedEnvelopeSha256: result.envelopeSha256})).toMatchObject({gcmAuthenticated: true, recipientMatched: true, durable: true}); expect(await fs.readFile(f.restored)).toEqual(f.bytes);
    expect((await fs.readdir(f.root)).sort()).toEqual([f.restored.split('/').at(-1), f.output.split('/').at(-1)].sort());
    for (const path of [f.output, f.restored]) {const stat = await fs.stat(path); expect(stat.mode & 0o777).toBe(0o600); expect(stat.nlink).toBe(1);}
    await noTemps(f.root);
  });
  it('accepts empty plaintext and splits a large yielded buffer into bounded real writes and reads', async () => {
    const empty = await fixture(Buffer.alloc(0)); await encrypt(enc(empty)); await decrypt(dec(empty)); expect(await fs.readFile(empty.restored)).toEqual(Buffer.alloc(0));
    const f = await fixture(Buffer.alloc(11 * CHUNK_BYTES + 29, 3)), paths: string[] = [], counters = await hookWrites('normal', paths);
    await encrypt(enc(f)); await decrypt(dec(f)); expect(counters().maxWrite).toBeLessThanOrEqual(CHUNK_BYTES); expect(counters().maxRead).toBeLessThanOrEqual(CHUNK_BYTES); expect(counters().calls).toBeGreaterThan(20); expect(paths.length).toBe(2); await noTemps(f.root);
  });
  it('rejects a wrong recipient, trusted binding, or trusted envelope digest without plaintext', async () => {
    const f = await fixture(); await encrypt(enc(f));
    await expect(decrypt({...dec(f), privateKey: wrongPrivateKey})).rejects.toMatchObject({code: 'E_RECIPIENT_MISMATCH'});
    await expect(decrypt({...dec(f), expectedBinding: {...binding, sourceIdentity: '6'.repeat(64)}})).rejects.toMatchObject({code: 'E_BINDING_MISMATCH'});
    await expect(decrypt({...dec(f), expectedEnvelopeSha256: '0'.repeat(64)})).rejects.toMatchObject({code: 'E_EXPECTED_HASH'});
    await expect(inspect({source: f.output, recipientSpkiSha256: '0'.repeat(64)})).rejects.toMatchObject({code: 'E_RECIPIENT_MISMATCH'}); await missing(f.restored); await noTemps(f.root);
  });
  it.each(['binding', 'wrappedKey', 'nonce', 'plaintextSha256', 'ciphertext', 'tag', 'truncated', 'noncanonical', 'duplicate-key', 'malformed-array'] as const)('rejects %s corruption, preserving encrypted source and publishing no plaintext', async damage => {
    const f = await fixture(Buffer.alloc(CHUNK_BYTES + 31, 7)); await encrypt(enc(f)); let bytes = await fs.readFile(f.output);
    if (damage === 'binding') bytes = replaceHeader(bytes, h => {h.binding.operationsConfigSha256 = '6'.repeat(64);});
    if (damage === 'wrappedKey') bytes = replaceHeader(bytes, h => {h.wrappedKey = (h.wrappedKey[0] === 'A' ? 'B' : 'A') + h.wrappedKey.slice(1);});
    if (damage === 'nonce') bytes = replaceHeader(bytes, h => {h.nonce = '0'.repeat(24);});
    if (damage === 'plaintextSha256') bytes = replaceHeader(bytes, h => {h.plaintextSha256 = '0'.repeat(64);});
    if (damage === 'ciphertext') bytes[parse(bytes).start + 17] ^= 1;
    if (damage === 'tag') bytes[bytes.length - 1] ^= 1;
    if (damage === 'truncated') bytes = bytes.subarray(0, -1);
    if (damage === 'noncanonical') bytes = replaceHeader(bytes, h => ({version: h.version, ...h}));
    if (damage === 'malformed-array') bytes = replaceHeader(bytes, h => {h.binding.sourceIdentity = [h.binding.sourceIdentity];});
    if (damage === 'duplicate-key') {const p = parse(bytes), json = Buffer.from(p.prefix.subarray(magic.length + 4).toString().replace('"version":3', '"version":3,"version":3')), length = Buffer.alloc(4); length.writeUInt32BE(json.length); bytes = Buffer.concat([magic, length, json, bytes.subarray(p.start)]);}
    await fs.writeFile(f.output, bytes); await expect(decrypt({...dec(f), expectedBinding: undefined})).rejects.toBeTruthy(); expect(await fs.readFile(f.output)).toEqual(bytes); await missing(f.restored); await noTemps(f.root);
  });
  it.each(['short', 'long', 'hash', 'non-buffer'] as const)('verifies actual %s source proof before publishing ciphertext', async proof => {
    const f = await fixture(); let factoryCalls = 0;
    const source = () => {factoryCalls++; return (async function* () {yield proof === 'short' ? f.bytes.subarray(1) : proof === 'long' ? Buffer.concat([f.bytes, Buffer.from([0])]) : proof === 'hash' ? Buffer.alloc(f.bytes.length, 0) : new Uint8Array(f.bytes);})();};
    await expect(encrypt({...enc(f), source})).rejects.toMatchObject({code: proof === 'hash' ? 'E_PLAINTEXT_HASH' : proof === 'non-buffer' ? 'E_SOURCE_STREAM' : 'E_PLAINTEXT_LENGTH'}); expect(factoryCalls).toBe(1); await missing(f.output); await noTemps(f.root);
  });
  it('bounds an iterator yielding empty buffers indefinitely and closes it without output', async () => {
    const f = await fixture(Buffer.alloc(0)); let calls = 0, closed = false;
    const source = async function* () {try {while (true) {calls++; yield Buffer.alloc(0);}} finally {closed = true;}};
    await expect(encrypt({...enc(f), source})).rejects.toMatchObject({code: 'E_SOURCE_STREAM'}); expect(calls).toBe(17); expect(closed).toBe(true); await missing(f.output); await noTemps(f.root);
  });
  it.each(['private-as-public', 'RSA-2048', 'legacy-public', 'suffix', 'digest', 'binding-array', 'binding-extra'] as const)('rejects unsafe %s input before source access', async kind => {
    const f = await fixture(); let called = false; const args: any = {...enc(f), source: () => {called = true; return (async function* () {yield f.bytes;})();}};
    if (kind === 'private-as-public') args.publicKey = privateKey;
    if (kind === 'RSA-2048') args.publicKey = Buffer.from(generateKeyPairSync('rsa', {modulusLength: 2048}).publicKey.export({type: 'spki', format: 'pem'}));
    if (kind === 'legacy-public') args.publicKey = Buffer.from(publicKey.toString().replaceAll('PUBLIC KEY', 'RSA PUBLIC KEY'));
    if (kind === 'suffix') args.publicKey = Buffer.concat([publicKey, Buffer.from('\n')]);
    if (kind === 'digest') args.recipientSpkiSha256 = '0'.repeat(64);
    if (kind === 'binding-array') args.binding = {...binding, sourceIdentity: [binding.sourceIdentity]};
    if (kind === 'binding-extra') args.binding = {...binding, extra: true};
    await expect(encrypt(args)).rejects.toBeTruthy(); expect(called).toBe(false); await missing(f.output); await noTemps(f.root);
  });
  it('preserves duplicate targets and a publication race, with no overwrite or key file', async () => {
    const f = await fixture(), sentinel = Buffer.from('already completed'); await fs.writeFile(f.output, sentinel, {mode: 0o600}); await expect(encrypt(enc(f))).rejects.toMatchObject({code: 'E_TARGET_EXISTS'}); expect(await fs.readFile(f.output)).toEqual(sentinel);
    await fs.unlink(f.output); const actualLink = fs.link.bind(fs); vi.spyOn(fs, 'link').mockImplementation(async (source, target) => {await fs.writeFile(String(target), sentinel, {flag: 'wx', mode: 0o600}); return actualLink(source, target);});
    await expect(encrypt(enc(f))).rejects.toMatchObject({code: 'E_TARGET_EXISTS'}); expect(await fs.readFile(f.output)).toEqual(sentinel); await noTemps(f.root); vi.restoreAllMocks(); await fs.unlink(f.output); await encrypt(enc(f)); await fs.writeFile(f.restored, sentinel, {mode: 0o600}); await expect(decrypt(dec(f))).rejects.toMatchObject({code: 'E_TARGET_EXISTS'}); expect(await fs.readFile(f.restored)).toEqual(sentinel);
  });
  it.each(['short', 'zero', 'ENOSPC', 'EDQUOT'] as const)('handles controlled real fd %s writes and cleans incomplete output', async kind => {
    const f = await fixture(Buffer.alloc(CHUNK_BYTES + 17, 9)), paths: string[] = [], counts = await hookWrites(kind, paths);
    if (kind === 'short') {await encrypt(enc(f)); expect(counts().partial).toBeGreaterThan(f.bytes.length); await decrypt(dec(f)); expect(await fs.readFile(f.restored)).toEqual(f.bytes);}
    else {await expect(encrypt(enc(f))).rejects.toMatchObject({code: kind === 'zero' ? 'E_WRITE' : 'E_STORAGE_FULL'}); await missing(f.output);}
    expect(paths.length).toBeGreaterThan(0); await noTemps(f.root);
  });
  it.each(['zero', 'ENOSPC'] as const)('cleans a decrypt real fd %s failure without exposing final plaintext', async kind => {
    const f = await fixture(Buffer.alloc(CHUNK_BYTES + 2, 4)); await encrypt(enc(f)); const original = await fs.readFile(f.output), paths: string[] = []; await hookWrites(kind, paths); await expect(decrypt(dec(f))).rejects.toMatchObject({code: kind === 'zero' ? 'E_WRITE' : 'E_STORAGE_FULL'}); expect(await fs.readFile(f.output)).toEqual(original); await missing(f.restored); await noTemps(f.root);
  });
  it('cancellation during a multi-chunk source and decrypt temporary prevents publication', async () => {
    const f = await fixture(Buffer.alloc(3 * CHUNK_BYTES, 4)), controller = new AbortController(); let iteratorClosed = false;
    const source = async function* () {try {yield f.bytes.subarray(0, CHUNK_BYTES); controller.abort(); yield f.bytes.subarray(CHUNK_BYTES);} finally {iteratorClosed = true;}};
    await expect(encrypt({...enc(f), source, signal: controller.signal})).rejects.toMatchObject({code: 'E_ABORTED'}); expect(iteratorClosed).toBe(true); await missing(f.output); await noTemps(f.root);
    await encrypt(enc(f)); const decryptAbort = new AbortController(), originalOpen = fs.open.bind(fs); vi.spyOn(fs, 'open').mockImplementation(async (...args: any[]) => {const h = await (originalOpen as any)(...args); if (String(args[0]).includes('.tongzhou-envelope-')) decryptAbort.abort(); return h;});
    await expect(decrypt({...dec(f), signal: decryptAbort.signal})).rejects.toMatchObject({code: 'E_ABORTED'}); await missing(f.restored); await noTemps(f.root);
  });
  it.each(['encrypt', 'decrypt'] as const)('cancellation after the real %s publication link rolls back its own final file', async operation => {
    const f = await fixture(Buffer.alloc(CHUNK_BYTES + 1, 8)); if (operation === 'decrypt') await encrypt(enc(f));
    const controller = new AbortController(), actualLink = fs.link.bind(fs), target = operation === 'encrypt' ? f.output : f.restored; let linked = false;
    vi.spyOn(fs, 'link').mockImplementation(async (source, output) => {await actualLink(source, output); if (output === target) {linked = true; controller.abort();}});
    await expect(operation === 'encrypt' ? encrypt({...enc(f), signal: controller.signal}) : decrypt({...dec(f), signal: controller.signal})).rejects.toMatchObject({code: 'E_ABORTED'}); expect(linked).toBe(true); await missing(target); await noTemps(f.root);
  });
  it.each(['encrypt', 'decrypt'] as const)('a replaced temporary during recipient %s publication retains foreign bytes and reports incomplete cleanup', async operation => {
    const f = await fixture(); if (operation === 'decrypt') await encrypt(enc(f));
    const suppliedBytes = Buffer.from(f.bytes), originalCiphertext = operation === 'decrypt' ? await fs.readFile(f.output) : undefined;
    const target = operation === 'encrypt' ? f.output : f.restored, actualLink = fs.link.bind(fs);
    const sentinel = Buffer.from('foreign recipient fixture replacement');
    let replacement: string | undefined, originalInode: bigint | undefined, replacementInode: bigint | undefined;
    vi.spyOn(fs, 'link').mockImplementation(async (source, output) => {
      if (output === target) {
        originalInode = (await fs.lstat(source, {bigint: true})).ino;
        await fs.unlink(source); await fs.writeFile(source, sentinel, {flag: 'wx', mode: 0o600});
        replacement = String(source); replacementInode = (await fs.lstat(source, {bigint: true})).ino;
      }
      return actualLink(source, output);
    });
    let error: unknown; try {await (operation === 'encrypt' ? encrypt(enc(f)) : decrypt(dec(f)));} catch (caught) {error = caught;}
    expect(replacement).toBeDefined();
    expect(await fs.readFile(replacement!)).toEqual(sentinel); expect(await fs.readFile(target)).toEqual(sentinel);
    expect(replacementInode).not.toBe(originalInode);
    expect(error).toMatchObject({code: 'E_CLEANUP_INCOMPLETE'});
    expect(f.bytes).toEqual(suppliedBytes); if (originalCiphertext) expect(await fs.readFile(f.output)).toEqual(originalCiphertext);
  });
  it('a real ciphertext source change during decrypt is rejected without final plaintext', async () => {
    const f = await fixture(Buffer.alloc(2 * CHUNK_BYTES + 3, 4)); await encrypt(enc(f)); const originalOpen = fs.open.bind(fs); let changed = false;
    vi.spyOn(fs, 'open').mockImplementation(async (...args: any[]) => {
      const h = await (originalOpen as any)(...args); if (String(args[0]) === f.output) {const actualRead = h.read.bind(h); let bytesRead = 0; h.read = async (...a: any[]) => {const result = await actualRead(...a); bytesRead += result.bytesRead; if (!changed && bytesRead > f.bytes.length && a[3] > 0) {changed = true; const writer = await originalOpen(f.output, 'r+'); try {await writer.write(Buffer.from([0]), 0, 1, 0);} finally {await writer.close();}} return result;};} return h;
    });
    await expect(decrypt(dec(f))).rejects.toBeTruthy(); expect(changed).toBe(true); await missing(f.restored); await noTemps(f.root);
  });
  it('syncs the final file and output parent, and directory-sync failure rolls back the canonical file', async () => {
    const f = await fixture(), originalOpen = fs.open.bind(fs); let fileSyncs = 0, directorySyncs = 0, fail = false;
    vi.spyOn(fs, 'open').mockImplementation(async (...args: any[]) => {const h = await (originalOpen as any)(...args), sync = h.sync.bind(h); h.sync = async () => {if (String(args[0]) === f.root) {directorySyncs++; if (fail) {fail = false; throw Object.assign(Error('controlled fsync failure'), {code: 'EIO'});}} else fileSyncs++; return sync();}; return h;});
    await encrypt(enc(f)); expect(fileSyncs).toBeGreaterThanOrEqual(2); expect(directorySyncs).toBeGreaterThanOrEqual(1); await fs.unlink(f.output); fail = true; await expect(encrypt(enc(f))).rejects.toMatchObject({code: 'E_IO'}); await missing(f.output); await noTemps(f.root);
  });
  it('rejects symlink/hardlink source, output and nonprivate parent or private key file', async () => {
    const f = await fixture(); await encrypt(enc(f)); const linked = join(f.root, 'source-linked'); await fs.link(f.output, linked); await expect(decrypt(dec(f))).rejects.toMatchObject({code: 'E_PRIVATE_FILE'}); await fs.unlink(linked);
    const alias = join(f.root, 'source-symlink'); await fs.symlink(f.output, alias); await expect(decrypt({...dec(f), source: alias})).rejects.toBeTruthy(); await fs.symlink(f.output, f.restored); await expect(decrypt(dec(f))).rejects.toMatchObject({code: 'E_TARGET_EXISTS'}); await fs.unlink(f.restored);
    await fs.chmod(f.root, 0o755); await expect(decrypt(dec(f))).rejects.toMatchObject({code: 'E_PRIVATE_DIRECTORY'}); await fs.chmod(f.root, 0o700); await missing(f.restored);
  });
  it('decrypt-recipient CLI uses a strict private key file, safe metadata, and trusted binding', async () => {
    const f = await fixture(); const encrypted = await encrypt(enc(f)), keyFile = join(f.root, 'ephemeral-test.private.pem'), bindingFile = join(f.root, 'expected-binding.json'); await fs.writeFile(keyFile, privateKey, {mode: 0o600}); await fs.writeFile(bindingFile, JSON.stringify(binding), {mode: 0o600});
    const args = [toolPath, 'decrypt-recipient', '--source', f.output, '--output', f.restored, '--private-key-file', keyFile, '--expected-binding-file', bindingFile, '--expected-envelope-sha256', encrypted.envelopeSha256];
    const cli = spawnSync(process.execPath, args, {encoding: 'utf8'}); expect(cli.status).toBe(0); expect(cli.stderr).toBe(''); expect(JSON.parse(cli.stdout)).toMatchObject({status: 'complete', gcmAuthenticated: true, durable: true}); expect(cli.stdout).not.toContain('BEGIN'); expect(cli.stdout).not.toContain(keyFile); expect(await fs.readFile(f.restored)).toEqual(f.bytes);
    await fs.unlink(f.restored); await fs.chmod(keyFile, 0o644); const refused = spawnSync(process.execPath, args, {encoding: 'utf8'}); expect(refused.status).toBe(65); expect(refused.stdout).toBe(''); expect(JSON.parse(refused.stderr)).toMatchObject({status: 'failed', code: 'E_PRIVATE_FILE'}); expect(refused.stderr).not.toContain('BEGIN'); await missing(f.restored);
    await fs.chmod(keyFile, 0o600); await fs.writeFile(keyFile, publicKey); const wrong = spawnSync(process.execPath, args, {encoding: 'utf8'}); expect(wrong.status).toBe(65); expect(JSON.parse(wrong.stderr).code).toBe('E_PRIVATE_KEY'); await missing(f.restored); await noTemps(f.root);
  });
});
