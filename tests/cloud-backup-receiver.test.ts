import {afterEach, describe, expect, it, vi} from 'vitest';
import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {createHash, randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const {receiveEncryptedBackup: receive} = await import(new URL('../scripts/cloud-backup-receiver.mjs', import.meta.url).href);
const uid = process.getuid!(), gid = process.getgid!();
const artifacts = resolve('.local/aliyun-deployment-20261011/daily-prepared-20261013/receiver-protocol-20261013/mac');
const idKeys = ['dev', 'ino', 'size', 'mode', 'uid', 'gid', 'nlink', 'mtimeNs', 'ctimeNs'];
const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const encode = (value: unknown) => Buffer.from(JSON.stringify(value) + '\n');
const readJson = async (path: string) => JSON.parse(await fs.readFile(path, 'utf8'));
afterEach(() => {vi.restoreAllMocks();});

// This is an explicit SYNTHETIC transport, with real bounded local ciphertext
// file reads/stat/hash/fsync and real current UID/GID. Its v3 envelope contains
// synthetic ciphertext/tag/wrapped-key markers, never a real key or plaintext.
// It proves neither independent publisher/reader accounts nor SSH/cloud/GCM.
async function fixture(plaintextBytes = 100003, peerChunkLimit = 32768) {
  await fs.mkdir(artifacts, {recursive: true, mode: 0o700}); expect((await fs.lstat(artifacts)).mode & 0o7777).toBe(0o700);
  const root = await fs.mkdtemp(join(artifacts, 'synthetic-receiver-')); await fs.chmod(root, 0o700);
  const destRoot = join(root, 'private-receiver'); await fs.mkdir(destRoot, {mode: 0o700});
  const binding = {jobId: randomUUID(), operationsConfigSha256: '1'.repeat(64), sourceIdentity: '2'.repeat(64), serviceConfigurationIdentity: '3'.repeat(64), backupManifestSha256: '4'.repeat(64), outboxConfigSha256: '5'.repeat(64)};
  const recipientSpkiSha256 = '6'.repeat(64), deliveryConfigurationSha256 = '7'.repeat(64), itemId = sha(JSON.stringify({...binding, recipientSpkiSha256}));
  const header = {format: 'tongzhou-private-offsite-backup', version: 3, keyAlgorithm: 'RSA-3072-OAEP-SHA256', algorithm: 'AES-256-GCM', recipientSpkiSha256, wrappedKey: Buffer.alloc(384, 65).toString('base64'), nonce: '8'.repeat(24), plaintextBytes, plaintextSha256: sha('SYNTHETIC: no plaintext or decryption'), binding};
  const json = Buffer.from(JSON.stringify(header)), length = Buffer.alloc(4); length.writeUInt32BE(json.length);
  const ciphertext = Buffer.concat([Buffer.from('TONGZHOU-RSA3072-AES256GCM-v3\n'), length, json, Buffer.alloc(header.plaintextBytes, 83), Buffer.alloc(16, 84)]);
  const source = join(root, 'synthetic-source.tzenc'); await fs.writeFile(source, ciphertext, {mode: 0o640}); await fs.chmod(source, 0o640);
  const ready = {format: 'tongzhou-encrypted-backup-outbox-ready-v1', status: 'ready', itemId, binding, recipientSpkiSha256, plaintextBytes: header.plaintextBytes, plaintextSha256: header.plaintextSha256, envelopeBytes: ciphertext.length, envelopeSha256: sha(ciphertext), archiveChildExits: [{exitCode: 0, signal: null, spawnError: false}, {exitCode: 0, signal: null, spawnError: false}], delivery: 'not-configured'};
  const descriptor = {format: 'tongzhou-encrypted-backup-delivery-item-v1', status: 'ready', itemId, binding, recipientSpkiSha256, plaintextBytes: ready.plaintextBytes, plaintextSha256: ready.plaintextSha256, envelopeBytes: ready.envelopeBytes, envelopeSha256: ready.envelopeSha256, sourceReadySha256: sha(Buffer.from(JSON.stringify(ready, null, 2) + '\n')), deliveryConfigurationSha256, gcmAuthenticated: false};
  const config: any = {format: 'tongzhou-encrypted-backup-receiver-v1', destRoot, expectedDeliveryConfigurationSha256: deliveryConfigurationSha256, expectedOutboxConfigSha256: binding.outboxConfigSha256, expectedOperationsConfigSha256: binding.operationsConfigSha256, expectedSourceIdentity: binding.sourceIdentity, expectedServiceConfigurationIdentity: binding.serviceConfigurationIdentity, recipientSpkiSha256, maxItemBytes: 1024 ** 2, maxStoredBytes: 8 * 1024 ** 2, minFreeBytes: 1024 ** 2, chunkBytes: 32768};
  const identity = async () => {const s = await fs.lstat(source, {bigint: true}); return Object.fromEntries(idKeys.map(key => [key, String((s as any)[key])]));};
  const requests: any[] = [];
  const transport = async (req: any): Promise<any> => {
    requests.push(JSON.parse(JSON.stringify(req))); const fileIdentity = await identity(), bytes = encode(descriptor), descriptorSha256 = sha(bytes);
    if (req.op === 'describe') return {format: 'tongzhou-encrypted-backup-delivery-reader-description-v1', descriptor: JSON.parse(JSON.stringify(descriptor)), descriptorBase64: bytes.toString('base64'), descriptorSha256, fileIdentity};
    expect(req.op).toBe('read'); expect(req.itemId).toBe(itemId); expect(req.fileIdentity).toEqual(fileIdentity); expect(req.descriptorSha256).toBe(descriptorSha256); expect(req.length).toBeLessThanOrEqual(peerChunkLimit);
    const h = await fs.open(source, constants.O_RDONLY | constants.O_NOFOLLOW); const part = Buffer.alloc(req.length);
    try {const r = await h.read(part, 0, part.length, req.offset); expect(r.bytesRead).toBe(part.length); expect(await identity()).toEqual(fileIdentity);} finally {await h.close();}
    return {format: 'tongzhou-encrypted-backup-delivery-reader-chunk-v1', itemId, descriptorSha256, fileIdentity, offset: req.offset, length: req.length, dataBase64: part.toString('base64'), chunkSha256: sha(part)};
  };
  const target = join(destRoot, `item-${itemId}`);
  return {root, destRoot, target, source, itemId, descriptor, config, ciphertext, requests, transport, run: (custom = transport, signal?: AbortSignal) => receive(config, {itemId, transport: custom, signal}), cleanup: () => fs.rm(root, {recursive: true})};
}
async function interrupted(f: Awaited<ReturnType<typeof fixture>>, count = 2) {
  let reads = 0;
  const result = await f.run(async req => {if (req.op === 'read' && ++reads > count) throw Object.assign(new Error('SYNTHETIC network loss'), {code: 'ECONNRESET'}); return f.transport(req);}).catch((e: any) => e);
  expect(result).toMatchObject({code: 'E_TRANSPORT', status: 'interrupted', committed: false, resumeAvailable: true, offset: count * f.config.chunkBytes});
  expect(await fs.readdir(f.destRoot)).toEqual([`item-${f.itemId}`]); return result;
}
async function snapshot(f: Awaited<ReturnType<typeof fixture>>) {return Object.fromEntries(await Promise.all((await fs.readdir(f.target)).sort().map(async name => {const s = await fs.lstat(join(f.target, name), {bigint: true}); return [name, {hash: sha(await fs.readFile(join(f.target, name))), stat: idKeys.map(key => String((s as any)[key]))}];})));}

describe.skipIf(process.platform === 'win32' || uid === 0)('private ciphertext receiver, SYNTHETIC local transport/current UID/GID', () => {
  it('v2 verifies full larger blocks and the final short block without changing receipt authority', async () => {
    const f = await fixture(600007, 256 * 1024); f.config.format = 'tongzhou-encrypted-backup-receiver-v2'; f.config.chunkBytes = 256 * 1024;
    const r = await f.run(); expect(r).toMatchObject({status: 'received', durable: true, gcmAuthenticated: false, remoteAcknowledged: false});
    expect(await fs.readFile(join(f.target, 'backup.tzenc'))).toEqual(f.ciphertext);
    const reads = f.requests.filter(x => x.op === 'read'); expect(reads.map(x => x.offset)).toEqual([0, 256 * 1024, 512 * 1024]);
    expect(reads.map(x => x.length)).toEqual([256 * 1024, 256 * 1024, f.ciphertext.length - 512 * 1024]); await f.cleanup();
  });
  it('v2 interruption resumes only the synced larger prefix on an explicit later attempt', async () => {
    const f = await fixture(600007, 256 * 1024); f.config.format = 'tongzhou-encrypted-backup-receiver-v2'; f.config.chunkBytes = 256 * 1024;
    await interrupted(f, 1); f.requests.length = 0;
    const r = await f.run(); expect(r).toMatchObject({status: 'received', resumedFromOffset: 256 * 1024});
    expect(f.requests.filter(x => x.op === 'read').map(x => x.offset)).toEqual([256 * 1024, 512 * 1024]);
    expect(await fs.readFile(join(f.target, 'backup.tzenc'))).toEqual(f.ciphertext); await f.cleanup();
  });
  it.each(['legacy', 'oversized'] as const)('rejects %s large blocks before contacting the transport', async condition => {
    const f = await fixture(600007); f.config.chunkBytes = condition === 'legacy' ? 256 * 1024 : 256 * 1024 + 1;
    if (condition === 'oversized') f.config.format = 'tongzhou-encrypted-backup-receiver-v2';
    await expect(f.run()).rejects.toMatchObject({code: 'E_BUDGET'}); expect(f.requests).toEqual([]); await f.cleanup();
  });
  it('a v2 client stops against a legacy peer without automatically changing profiles or retrying', async () => {
    const f = await fixture(600007); f.config.format = 'tongzhou-encrypted-backup-receiver-v2'; f.config.chunkBytes = 256 * 1024;
    await expect(f.run()).rejects.toMatchObject({code: 'E_TRANSPORT', committed: false, offset: 0});
    expect(f.requests.filter(x => x.op === 'read')).toHaveLength(1); expect(f.config.chunkBytes).toBe(256 * 1024); await f.cleanup();
  });
  it('stores a private durable ciphertext and only a pending local confirmation, then rehashes before reuse', async () => {
    const f = await fixture(), result = await f.run();
    expect(result).toMatchObject({status: 'received', reused: false, resumedFromOffset: 0, confirmation: 'pending-local', remoteAcknowledged: false, gcmAuthenticated: false, durable: true});
    expect((await fs.readdir(f.target)).sort()).toEqual(['backup.tzenc', 'cursor.ndjson', 'delivery.json', 'intent.json', 'receipt.pending.json']);
    expect(await fs.readFile(join(f.target, 'backup.tzenc'))).toEqual(f.ciphertext);
    expect((await fs.lstat(f.destRoot)).mode & 0o7777).toBe(0o700); expect((await fs.lstat(f.target)).mode & 0o7777).toBe(0o700);
    for (const name of await fs.readdir(f.target)) {const s = await fs.lstat(join(f.target, name)); expect(s.uid).toBe(uid); expect(s.gid).toBe(gid); expect(s.mode & 0o7777).toBe(0o600); expect(s.nlink).toBe(1);}
    const before = await snapshot(f), read = vi.spyOn(fs, 'open'); const repeated = await f.run();
    expect(repeated).toMatchObject({reused: true, gcmAuthenticated: false, confirmation: 'pending-local'}); expect(read.mock.calls.some(([p]) => p === join(f.target, 'backup.tzenc'))).toBe(true);
    expect(await snapshot(f)).toEqual(before); expect(f.requests.every(req => ['describe', 'read'].includes(req.op))).toBe(true); await f.cleanup();
  });
  it('resumes only from a synced cursor and re-reads every retained byte without duplicate requests', async () => {
    const f = await fixture(); await interrupted(f); const partial = join(f.target, 'backup.partial'), s = await fs.lstat(partial), prefix = await fs.readFile(partial);
    expect(prefix).toEqual(f.ciphertext.subarray(0, 65536)); f.requests.length = 0;
    const result = await f.run(); expect(result).toMatchObject({reused: false, resumedFromOffset: 65536});
    expect(f.requests.filter(req => req.op === 'read').map(req => req.offset)).toEqual([65536, 98304]); expect((await fs.lstat(join(f.target, 'backup.tzenc'))).ino).toBe(s.ino); expect(await fs.readFile(join(f.target, 'backup.tzenc'))).toEqual(f.ciphertext); await f.cleanup();
  });
  it('retains the last durable cursor after cancellation and resumes when allowed', async () => {
    const f = await fixture(), controller = new AbortController(); let reads = 0;
    await expect(f.run(async req => {const response = await f.transport(req); if (req.op === 'read' && ++reads === 2) controller.abort(); return response;}, controller.signal)).rejects.toMatchObject({code: 'E_CANCELLED', status: 'interrupted', offset: 32768, resumeAvailable: true});
    expect((await fs.lstat(join(f.target, 'backup.partial'))).size).toBe(32768); expect(await f.run()).toMatchObject({resumedFromOffset: 32768}); await f.cleanup();
  });
  it('can resume cancellation after the verified data and cursor handles close', async () => {
    const f = await fixture(), controller = new AbortController(), open = fs.open.bind(fs); let cancelled = false;
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const h = await open(...args);
      if (args[0] === join(f.target, 'cursor.ndjson') && Number(args[1]) & constants.O_CREAT) {const close = h.close.bind(h); h.close = async () => {await close(); if (!cancelled) {cancelled = true; controller.abort();}};}
      return h;
    });
    await expect(f.run(f.transport, controller.signal)).rejects.toMatchObject({code: 'E_CANCELLED', status: 'interrupted', offset: f.ciphertext.length, resumeAvailable: true});
    expect(await fs.readdir(f.target)).not.toContain('receipt.pending.json'); expect(await f.run()).toMatchObject({resumedFromOffset: f.ciphertext.length}); await f.cleanup();
  });
  it.each(['bytes', 'cursor-hash', 'cursor-offset', 'trailing-cursor', 'extra-bytes', 'missing-cursor', 'extra-file', 'changed-source-id', 'changed-descriptor', 'changed-config'] as const)('preserves and refuses %s partial material', async condition => {
    const f = await fixture(); await interrupted(f); const data = join(f.target, 'backup.partial'), cursor = join(f.target, 'cursor.ndjson');
    if (condition === 'bytes') {const b = await fs.readFile(data); b[10] ^= 1; await fs.writeFile(data, b);}
    if (condition === 'cursor-hash' || condition === 'cursor-offset') {const lines = (await fs.readFile(cursor, 'utf8')).trimEnd().split('\n').map(x => JSON.parse(x)); if (condition === 'cursor-hash') lines[1].prefixSha256 = '0'.repeat(64); else lines[1].offset++; await fs.writeFile(cursor, lines.map(x => JSON.stringify(x) + '\n').join(''));}
    if (condition === 'trailing-cursor') await fs.appendFile(cursor, '{');
    if (condition === 'extra-bytes') await fs.appendFile(data, 'SYNTHETIC unexpected byte');
    if (condition === 'missing-cursor') await fs.rename(cursor, join(f.root, 'preserved-cursor.ndjson'));
    if (condition === 'extra-file') await fs.writeFile(join(f.target, 'foreign.json'), 'SYNTHETIC retained material', {mode: 0o600});
    if (condition === 'changed-source-id') await fs.writeFile(f.source, f.ciphertext);
    if (condition === 'changed-descriptor') f.descriptor.deliveryConfigurationSha256 = '9'.repeat(64);
    if (condition === 'changed-config') f.config.maxStoredBytes++;
    const before = await snapshot(f); await expect(f.run()).rejects.toMatchObject({committed: false, resumeAvailable: false}); expect(await snapshot(f)).toEqual(before); expect(await fs.readdir(f.destRoot)).not.toContain('.receiver.lock');
  });
  it.each(['bytes', 'descriptor', 'receipt', 'hardlink', 'symlink', 'mode'] as const)('fully revalidates and rejects %s in a completed item', async condition => {
    const f = await fixture(); await f.run(); const data = join(f.target, 'backup.tzenc');
    if (condition === 'bytes') {const b = await fs.readFile(data); b[b.length - 1] ^= 1; await fs.writeFile(data, b);}
    if (condition === 'descriptor') await fs.appendFile(join(f.target, 'delivery.json'), ' ');
    if (condition === 'receipt') await fs.appendFile(join(f.target, 'receipt.pending.json'), ' ');
    if (condition === 'hardlink') await fs.link(data, join(f.root, 'synthetic-extra-link'));
    if (condition === 'symlink') {await fs.rename(data, join(f.root, 'preserved-cipher')); await fs.symlink(join(f.root, 'preserved-cipher'), data);}
    if (condition === 'mode') await fs.chmod(data, 0o640);
    const before = await snapshot(f); await expect(f.run()).rejects.toMatchObject({committed: false}); expect(await snapshot(f)).toEqual(before);
  });
  it('does not open, read, reclaim or overwrite an unknown persistent root lock', async () => {
    const f = await fixture(), lock = join(f.destRoot, '.receiver.lock'); await fs.writeFile(lock, 'SYNTHETIC unknown lock', {mode: 0o600}); const open = vi.spyOn(fs, 'open');
    await expect(f.run()).rejects.toMatchObject({code: 'E_RECEIVER_BUSY', resumeAvailable: false}); expect(open.mock.calls.some(([p]) => p === lock)).toBe(false); expect(f.requests).toEqual([]); expect(await fs.readFile(lock, 'utf8')).toBe('SYNTHETIC unknown lock');
  });
  it('counts retained files and cursor overhead against storage and free-space budgets', async () => {
    const f = await fixture(), retained = join(f.destRoot, 'synthetic-retained.bin'); await fs.writeFile(retained, Buffer.alloc(2 * 1024 ** 2, 83), {mode: 0o600}); f.config.maxStoredBytes = f.config.maxItemBytes + 65536;
    const open = vi.spyOn(fs, 'open'); await expect(f.run()).rejects.toMatchObject({code: 'E_STORAGE_BUDGET'}); expect(open.mock.calls.some(([p]) => p === retained)).toBe(false); expect(await fs.readdir(f.destRoot)).toEqual(['synthetic-retained.bin']);
    f.config.maxStoredBytes = 8 * 1024 ** 2; f.config.minFreeBytes = 8_000_000_000_000_000; await expect(f.run()).rejects.toMatchObject({code: 'E_DISK_SPACE'}); expect(await fs.readdir(f.destRoot)).toEqual(['synthetic-retained.bin']);
  });
  it('serializes the shared root before any transport request and capacity decision', async () => {
    const f = await fixture(); let entered!: () => void, release!: () => void;
    const began = new Promise<void>(r => {entered = r;}), wait = new Promise<void>(r => {release = r;});
    const pending = f.run(async req => {if (req.op === 'describe') {entered(); await wait;} return f.transport(req);}); await began;
    try {await expect(f.run()).rejects.toMatchObject({code: 'E_RECEIVER_BUSY'});} finally {release();}
    expect(await pending).toMatchObject({status: 'received'}); await f.cleanup();
  });
  it.each(['offset', 'identity', 'length', 'hash', 'base64', 'extra-field'] as const)('rejects a %s chunk without writing it, retaining a valid cursor', async condition => {
    const f = await fixture();
    await expect(f.run(async req => {const response = await f.transport(req); if (req.op === 'read') {if (condition === 'offset') response.offset++; if (condition === 'identity') response.fileIdentity = {...response.fileIdentity, ino: '1'}; if (condition === 'length') response.length--; if (condition === 'hash') response.chunkSha256 = '0'.repeat(64); if (condition === 'base64') response.dataBase64 = response.dataBase64.slice(0, -1) + '_'; if (condition === 'extra-field') (response as any).command = '/bin/sh';} return response;})).rejects.toMatchObject({status: 'interrupted', resumeAvailable: true, offset: 0});
    expect((await fs.lstat(join(f.target, 'backup.partial'))).size).toBe(0); expect(await f.run()).toMatchObject({resumedFromOffset: 0}); await f.cleanup();
  });
  it('fails an inaccurate descriptor before any item or chunk is created', async () => {
    const f = await fixture(); f.descriptor.sourceReadySha256 = '0'.repeat(64); await expect(f.run()).rejects.toMatchObject({code: 'E_SOURCE_READY', resumeAvailable: false}); expect(await fs.readdir(f.destRoot)).toEqual([]); expect(f.requests).toHaveLength(1);
  });
  it('does not produce a completion receipt on loss during describe', async () => {
    const f = await fixture(); await expect(f.run(async () => {throw Object.assign(Error('SYNTHETIC disconnected'), {code: 'ECONNRESET'});})).rejects.toMatchObject({code: 'E_TRANSPORT', committed: false, resumeAvailable: false});
    expect(await fs.readdir(f.destRoot)).toEqual([]);
  });
  it('checks the whole file even when every supplied chunk has a valid individual hash', async () => {
    const f = await fixture(); await expect(f.run(async req => {const response = await f.transport(req); if (req.op === 'read' && req.offset === 32768) {const b = Buffer.from(response.dataBase64, 'base64'); b[100] ^= 1; response.dataBase64 = b.toString('base64'); response.chunkSha256 = sha(b);} return response;})).rejects.toMatchObject({code: 'E_ENVELOPE_HASH', committed: false, resumeAvailable: false});
    expect(await fs.readdir(f.target)).not.toContain('receipt.pending.json'); expect(await readJson(join(f.target, 'failure.json'))).toMatchObject({error: 'E_ENVELOPE_HASH'});
  });
  it('preserves terminal disk-full material and refuses continuation', async () => {
    const f = await fixture(), open = fs.open.bind(fs); let failed = false;
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {const h = await open(...args); if (args[0] === join(f.target, 'backup.partial')) {const write = h.write.bind(h); h.write = (async (...a: any[]) => {if (!failed) {failed = true; throw Object.assign(Error('SYNTHETIC full disk'), {code: 'ENOSPC'});} return (write as any)(...a);}) as typeof h.write;} return h;});
    await expect(f.run()).rejects.toMatchObject({code: 'E_STORAGE_FULL', status: 'failed', resumeAvailable: false}); expect(failed).toBe(true); expect(await readJson(join(f.target, 'failure.json'))).toMatchObject({error: 'E_STORAGE_FULL'}); expect(await fs.readdir(f.destRoot)).not.toContain('.receiver.lock'); await expect(f.run()).rejects.toMatchObject({code: 'E_ITEM_INCOMPLETE'});
  });
  it('reports a cipher close fault as uncommitted even when the OS close succeeded', async () => {
    const f = await fixture(), open = fs.open.bind(fs); let failed = false;
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {const h = await open(...args); if (args[0] === join(f.target, 'backup.partial') && Number(args[1]) & constants.O_CREAT) {const close = h.close.bind(h); h.close = async () => {await close(); if (!failed) {failed = true; throw Object.assign(Error('SYNTHETIC post-close failure'), {code: 'EIO'});}};} return h;});
    await expect(f.run()).rejects.toMatchObject({code: 'E_CLOSE', committed: false, resumeAvailable: false}); expect(await readJson(join(f.target, 'failure.json'))).toMatchObject({error: 'E_CLOSE'}); expect(await fs.readdir(f.target)).not.toContain('receipt.pending.json'); await expect(f.run()).rejects.toMatchObject({code: 'E_ITEM_INCOMPLETE'});
  });
  it('marks a pending receipt close fault uncommitted and refuses reuse', async () => {
    const f = await fixture(), open = fs.open.bind(fs); let failed = false;
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const h = await open(...args); if (args[0] === join(f.target, 'receipt.pending.json') && Number(args[1]) & constants.O_CREAT) {const close = h.close.bind(h); h.close = async () => {await close(); if (!failed) {failed = true; throw Object.assign(Error('SYNTHETIC receipt close fault'), {code: 'EIO'});}};} return h;
    });
    await expect(f.run()).rejects.toMatchObject({code: 'E_CLOSE', committed: false, resumeAvailable: false}); expect(await fs.readFile(join(f.target, 'backup.tzenc'))).toEqual(f.ciphertext); expect(await readJson(join(f.target, 'failure.json'))).toMatchObject({error: 'E_CLOSE'}); await expect(f.run()).rejects.toMatchObject({code: 'E_ITEM_INCOMPLETE'});
  });
  it('closes a newly created partial handle when its first stat fails', async () => {
    const f = await fixture(), open = fs.open.bind(fs); let failed = false, closed = false;
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const h = await open(...args); if (args[0] === join(f.target, 'backup.partial') && Number(args[1]) & constants.O_CREAT) {const stat = h.stat.bind(h), close = h.close.bind(h); h.stat = (async (...a: any[]) => {if (!failed) {failed = true; throw Object.assign(Error('SYNTHETIC partial first stat failure'), {code: 'EIO'});} return (stat as any)(...a);}) as typeof h.stat; h.close = async () => {await close(); closed = true;};} return h;
    });
    await expect(f.run()).rejects.toMatchObject({code: 'E_IO', committed: false, resumeAvailable: false}); expect(closed).toBe(true); expect(await readJson(join(f.target, 'failure.json'))).toMatchObject({error: 'E_IO'});
  });
  it.each(['sync', 'close'] as const)('keeps committed data after lock cleanup %s failure', async fault => {
    const f = await fixture(), open = fs.open.bind(fs), unlink = fs.unlink.bind(fs); let removed = false, failed = false;
    vi.spyOn(fs, 'unlink').mockImplementation(async path => {await unlink(path); if (path === join(f.destRoot, '.receiver.lock')) removed = true;});
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const h = await open(...args);
      if (args[0] === f.destRoot && Number(args[1]) & constants.O_DIRECTORY) {
        if (fault === 'sync') {
          const sync = h.sync.bind(h); h.sync = async () => {if (removed && !failed) {failed = true; throw Object.assign(Error('SYNTHETIC lock removal sync fault'), {code: 'EIO'});} await sync();};
        } else {
          const close = h.close.bind(h); h.close = async () => {await close(); if (removed && !failed) {failed = true; throw Object.assign(Error('SYNTHETIC lock removal close fault'), {code: 'EIO'});}};
        }
      }
      return h;
    });
    await expect(f.run()).rejects.toMatchObject({code: 'E_LOCK_RELEASE_UNCERTAIN', status: 'received', committed: true, reused: false, resumedFromOffset: 0, confirmation: 'pending-local', gcmAuthenticated: false}); expect(failed).toBe(true); expect(await fs.readFile(join(f.target, 'backup.tzenc'))).toEqual(f.ciphertext); expect(await fs.readdir(f.target)).not.toContain('failure.json');
    removed = false; failed = false;
    await expect(f.run()).rejects.toMatchObject({code: 'E_LOCK_RELEASE_UNCERTAIN', status: 'received', committed: true, reused: true, resumedFromOffset: f.ciphertext.length});
    expect(await f.run()).toMatchObject({reused: true}); await f.cleanup();
  });
  it('preserves uncertain first-stat-failed lock creation as a persistent fence', async () => {
    const f = await fixture(), open = fs.open.bind(fs), lock = join(f.destRoot, '.receiver.lock'); let failed = false, closed = false;
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {const h = await open(...args); if (args[0] === lock && Number(args[1]) & constants.O_CREAT) {const stat = h.stat.bind(h), close = h.close.bind(h); h.stat = (async (...a: any[]) => {if (!failed) {failed = true; throw Object.assign(Error('SYNTHETIC first stat failure'), {code: 'EIO'});} return (stat as any)(...a);}) as typeof h.stat; h.close = async () => {await close(); closed = true;};} return h;});
    await expect(f.run()).rejects.toMatchObject({code: 'E_IO'}); expect(closed).toBe(true); expect(await fs.readdir(f.destRoot)).toEqual(['.receiver.lock']); await expect(f.run()).rejects.toMatchObject({code: 'E_RECEIVER_BUSY'});
  });
  it('keeps an unremoved root lock after commit without deleting completed data', async () => {
    const f = await fixture(), unlink = fs.unlink.bind(fs);
    vi.spyOn(fs, 'unlink').mockImplementation(async path => {if (path === join(f.destRoot, '.receiver.lock')) throw Object.assign(Error('SYNTHETIC lock unlink fault'), {code: 'EIO'}); await unlink(path);});
    await expect(f.run()).rejects.toMatchObject({code: 'E_LOCK_RELEASE_UNCERTAIN', status: 'received', committed: true}); expect(await fs.readFile(join(f.target, 'backup.tzenc'))).toEqual(f.ciphertext); expect(await fs.readdir(f.target)).not.toContain('failure.json'); await expect(f.run()).rejects.toMatchObject({code: 'E_RECEIVER_BUSY'});
  });
  it('does not claim completion or reclaim an actual killed child in the exclusive-link publication gap', async () => {
    const f = await fixture();
    const childCode = `
      import fs from 'node:fs/promises';
      import {createHash} from 'node:crypto';
      import {pathToFileURL} from 'node:url';
      const x = JSON.parse(process.argv[1]);
      const {receiveEncryptedBackup} = await import(pathToFileURL(x.receiver).href);
      const keys = ['dev','ino','size','mode','uid','gid','nlink','mtimeNs','ctimeNs'];
      const hash = b => createHash('sha256').update(b).digest('hex');
      const originalLink = fs.link.bind(fs);
      fs.link = async (from, to) => {await originalLink(from, to); process.kill(process.pid, 'SIGKILL');};
      const transport = async req => {
        const stat = await fs.lstat(x.source, {bigint:true});
        const fileIdentity = Object.fromEntries(keys.map(k => [k,String(stat[k])]));
        const bytes = Buffer.from(JSON.stringify(x.descriptor)+'\\n'), descriptorSha256 = hash(bytes);
        if (req.op === 'describe') return {format:'tongzhou-encrypted-backup-delivery-reader-description-v1',descriptor:x.descriptor,descriptorBase64:bytes.toString('base64'),descriptorSha256,fileIdentity};
        const h = await fs.open(x.source, 'r'), part = Buffer.alloc(req.length);
        try {const r = await h.read(part,0,part.length,req.offset); if (r.bytesRead !== part.length) throw Error('SYNTHETIC short read');} finally {await h.close();}
        return {format:'tongzhou-encrypted-backup-delivery-reader-chunk-v1',itemId:x.itemId,descriptorSha256,fileIdentity,offset:req.offset,length:req.length,dataBase64:part.toString('base64'),chunkSha256:hash(part)};
      };
      await receiveEncryptedBackup(x.config,{itemId:x.itemId,transport});
      process.exitCode = 90;
    `;
    const child = spawn(process.execPath, ['--input-type=module', '--eval', childCode, JSON.stringify({config: f.config, itemId: f.itemId, source: f.source, descriptor: f.descriptor, receiver: fileURLToPath(new URL('../scripts/cloud-backup-receiver.mjs', import.meta.url))})], {stdio: ['ignore', 'pipe', 'pipe']});
    let stderr = ''; child.stderr.on('data', part => {stderr = (stderr + part.toString()).slice(0, 4096);});
    const closed = await new Promise<{code: number | null; signal: NodeJS.Signals | null}>((resolveClose, reject) => {child.on('error', reject); child.on('close', (code, signal) => resolveClose({code, signal}));});
    expect(closed, stderr).toEqual({code: null, signal: 'SIGKILL'});
    const a = await fs.lstat(join(f.target, 'backup.partial')), b = await fs.lstat(join(f.target, 'backup.tzenc'));
    expect(a.ino).toBe(b.ino); expect(a.nlink).toBe(2); expect(b.nlink).toBe(2); expect(await fs.readFile(join(f.target, 'backup.tzenc'))).toEqual(f.ciphertext);
    expect(await fs.readdir(f.target)).not.toContain('receipt.pending.json'); expect(await fs.readdir(f.destRoot)).toContain('.receiver.lock');
    const before = await snapshot(f); await expect(f.run()).rejects.toMatchObject({code: 'E_RECEIVER_BUSY', committed: false, resumeAvailable: false}); expect(await snapshot(f)).toEqual(before);
  });
  it('uses anchored directories and preserves a replaced item directory', async () => {
    const f = await fixture(), displaced = join(f.root, 'preserved-own-item'); let changed = false;
    await expect(f.run(async req => {const response = await f.transport(req); if (req.op === 'read' && !changed) {changed = true; await fs.rename(f.target, displaced); await fs.mkdir(f.target, {mode: 0o700}); await fs.writeFile(join(f.target, 'foreign.json'), 'SYNTHETIC foreign preserved', {mode: 0o600});} return response;})).rejects.toMatchObject({code: 'E_RECEIVER_UNCOMMITTED', committed: false});
    expect(await fs.readdir(f.target)).toEqual(['foreign.json']); expect(await fs.readFile(join(f.target, 'foreign.json'), 'utf8')).toBe('SYNTHETIC foreign preserved'); expect(await fs.readdir(f.destRoot)).toContain('.receiver.lock');
  });
  it.each(['root-mode', 'root-symlink', 'unknown-config', 'zero-chunk', 'oversized-chunk', 'unknown-option'] as const)('rejects %s boundaries before receiving', async condition => {
    const f = await fixture(); if (condition === 'root-mode') await fs.chmod(f.destRoot, 0o750); if (condition === 'root-symlink') {const original = join(f.root, 'preserved-private-root'); await fs.rename(f.destRoot, original); await fs.symlink(original, f.destRoot);} if (condition === 'unknown-config') f.config.command = '/bin/sh'; if (condition === 'zero-chunk') f.config.chunkBytes = 0; if (condition === 'oversized-chunk') f.config.chunkBytes = 32769;
    await expect(condition === 'unknown-option' ? receive(f.config, {itemId: f.itemId, transport: f.transport, configOwnerUid: 0}) : f.run()).rejects.toBeTruthy(); expect(f.requests).toEqual([]);
  });
  it('does not create a lock when already cancelled', async () => {const f = await fixture(), controller = new AbortController(); controller.abort(); await expect(f.run(f.transport, controller.signal)).rejects.toMatchObject({code: 'E_CANCELLED'}); expect(await fs.readdir(f.destRoot)).toEqual([]); await f.cleanup();});
});
