import {afterEach, describe, expect, it, vi} from 'vitest';
import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {createHash, generateKeyPairSync, randomUUID} from 'node:crypto';
import {join, resolve} from 'node:path';

const {exportEncryptedBackupDelivery: publish, encryptedDeliveryCli} = await import(new URL('../scripts/cloud-backup-delivery.mjs', import.meta.url).href);
const {encryptRecipientBackupEnvelope: encrypt, decryptRecipientBackupEnvelope: decrypt} = await import(new URL('../scripts/cloud-backup-envelope.mjs', import.meta.url).href);
const uid = process.getuid!(), gid = process.getgid!();
// All identities and plaintext below are synthetic. This is local POSIX SGID
// inheritance evidence, not a Linux root installation or SSH delivery test.
const artifacts = resolve('.local/aliyun-deployment-20261011/daily-prepared-20261013/mac-backup-receiver-20261013');
const pair = generateKeyPairSync('rsa', {modulusLength: 3072});
const publicKey = Buffer.from(pair.publicKey.export({type: 'spki', format: 'pem'}));
const privateKey = Buffer.from(pair.privateKey.export({type: 'pkcs8', format: 'pem'}));
const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const writeJson = (path: string, value: unknown) => fs.writeFile(path, JSON.stringify(value) + '\n', {mode: 0o600});
const readJson = async (path: string) => JSON.parse(await fs.readFile(path, 'utf8'));
afterEach(() => {vi.restoreAllMocks();}); // Preserve every fixture, including rejected/failed material.

async function fixture() {
  await fs.mkdir(artifacts, {recursive: true, mode: 0o700}); expect((await fs.lstat(artifacts)).mode & 0o7777).toBe(0o700);
  const root = await fs.mkdtemp(join(artifacts, 'synthetic-delivery-')); await fs.chmod(root, 0o700);
  const sourceOutboxRoot = join(root, 'outbox'), deliveryRoot = join(root, 'delivery');
  await fs.mkdir(sourceOutboxRoot, {mode: 0o700}); await fs.mkdir(deliveryRoot, {mode: 0o2750}); await fs.chmod(deliveryRoot, 0o2750);
  const binding = {jobId: randomUUID(), operationsConfigSha256: '1'.repeat(64), sourceIdentity: '2'.repeat(64), serviceConfigurationIdentity: '3'.repeat(64), backupManifestSha256: '4'.repeat(64), outboxConfigSha256: '5'.repeat(64)};
  const recipientSpkiSha256 = sha(pair.publicKey.export({type: 'spki', format: 'der'})), itemId = sha(JSON.stringify({...binding, recipientSpkiSha256})), source = join(sourceOutboxRoot, `item-${itemId}`);
  await fs.mkdir(source, {mode: 0o700}); const plaintext = Buffer.from('合成密文交付测试；不是用户资料。\n'.repeat(4000));
  const cipher = await encrypt({source: async function* () {for (let n = 0; n < plaintext.length; n += 17003) yield plaintext.subarray(n, n + 17003);}, expectedPlaintextBytes: plaintext.length, expectedPlaintextSha256: sha(plaintext), output: join(source, 'backup.tzenc'), publicKey, recipientSpkiSha256, binding, maxBytes: 1024 ** 2});
  const intent = {format: 'tongzhou-encrypted-backup-outbox-intent-v1', itemId, binding, recipientSpkiSha256, delivery: 'not-configured'};
  const ready: any = {format: 'tongzhou-encrypted-backup-outbox-ready-v1', status: 'ready', itemId, binding, recipientSpkiSha256, plaintextBytes: cipher.plaintextBytes, plaintextSha256: cipher.plaintextSha256, envelopeBytes: cipher.envelopeBytes, envelopeSha256: cipher.envelopeSha256, archiveChildExits: [{exitCode: 0, signal: null, spawnError: false}, {exitCode: 0, signal: null, spawnError: false}], delivery: 'not-configured'};
  await writeJson(join(source, 'intent.json'), intent); await writeJson(join(source, 'ready.json'), ready);
  const config: any = {format: 'tongzhou-encrypted-backup-delivery-v1', sourceOutboxRoot, deliveryRoot, publisherUid: uid, deliveryGid: gid, expectedOutboxConfigSha256: binding.outboxConfigSha256, expectedOperationsConfigSha256: binding.operationsConfigSha256, expectedSourceIdentity: binding.sourceIdentity, expectedServiceConfigurationIdentity: binding.serviceConfigurationIdentity, recipientSpkiSha256, maxItemBytes: 1024 ** 2, maxStoredBytes: 8 * 1024 ** 2, minFreeBytes: 1024 ** 2};
  return {root, source, sourceOutboxRoot, deliveryRoot, target: join(deliveryRoot, `item-${itemId}`), itemId, ready, intent, config, plaintext, run: (signal?: AbortSignal) => publish(config, {itemId, signal}), saveReady: () => writeJson(join(source, 'ready.json'), ready)};
}
async function sourceSnapshot(f: Awaited<ReturnType<typeof fixture>>) {
  const result: Record<string, unknown> = {};
  for (const name of ['', 'backup.tzenc', 'intent.json', 'ready.json']) {
    const path = name ? join(f.source, name) : f.source, s = await fs.lstat(path, {bigint: true});
    result[name] = {metadata: ['dev', 'ino', 'size', 'mode', 'uid', 'gid', 'nlink', 'mtimeNs', 'ctimeNs'].map(k => String((s as any)[k])), hash: name ? sha(await fs.readFile(path)) : null};
  }
  return result;
}
async function emptyDelivery(f: Awaited<ReturnType<typeof fixture>>) {expect(await fs.readdir(f.deliveryRoot)).toEqual([]);}

describe.skipIf(process.platform === 'win32' || uid === 0)('ciphertext delivery exporter (synthetic local publisher UID/GID)', () => {
  it('copies only ciphertext, inherits SGID, preserves the source, decrypts the copy, and reuses unchanged files', async () => {
    const f = await fixture(), original = await sourceSnapshot(f), result = await f.run();
    expect(result).toMatchObject({status: 'ready', reused: false, gcmAuthenticated: false, delivery: 'awaiting-retrieval'});
    expect(result.configurationAuthority).toBeUndefined(); expect((await fs.readdir(f.target)).sort()).toEqual(['backup.tzenc', 'delivery.json', 'intent.json']);
    const dir = await fs.lstat(f.target); expect(dir.mode & 0o7777).toBe(0o750); expect(dir.uid).toBe(uid); expect(dir.gid).toBe(gid);
    expect((await fs.lstat(f.deliveryRoot)).mode & 0o7777).toBe(0o2750);
    for (const [name, mode] of [['backup.tzenc', 0o640], ['delivery.json', 0o640], ['intent.json', 0o600]] as const) {
      const s = await fs.lstat(join(f.target, name)); expect(s.mode & 0o7777).toBe(mode); expect(s.uid).toBe(uid); expect(s.gid).toBe(gid); expect(s.nlink).toBe(1);
    }
    const a = await fs.lstat(join(f.source, 'backup.tzenc')), b = await fs.lstat(join(f.target, 'backup.tzenc')); expect(a.ino).not.toBe(b.ino);
    expect(await fs.readFile(join(f.target, 'backup.tzenc'))).toEqual(await fs.readFile(join(f.source, 'backup.tzenc')));
    const description = await readJson(join(f.target, 'delivery.json')); expect(description).toMatchObject({binding: f.ready.binding, envelopeSha256: f.ready.envelopeSha256, gcmAuthenticated: false});
    expect(JSON.stringify(description)).not.toContain(f.root); expect(JSON.stringify(description)).not.toContain('archiveChildExits');
    // A receiving Mac stores its own copy privately. Existing v3 decrypt must
    // keep rejecting the deliberately group-readable server delivery tree.
    const received = join(f.root, 'receiver.tzenc'); await fs.copyFile(join(f.target, 'backup.tzenc'), received, constants.COPYFILE_EXCL); await fs.chmod(received, 0o600);
    await decrypt({source: received, output: join(f.root, 'receiver.synthetic.txt'), privateKey, expectedBinding: f.ready.binding, expectedEnvelopeSha256: f.ready.envelopeSha256});
    expect(await fs.readFile(join(f.root, 'receiver.synthetic.txt'))).toEqual(f.plaintext);
    const before = await fs.lstat(join(f.target, 'backup.tzenc'), {bigint: true}); expect((await f.run()).reused).toBe(true); expect(await fs.lstat(join(f.target, 'backup.tzenc'), {bigint: true})).toMatchObject({ino: before.ino, mtimeNs: before.mtimeNs, ctimeNs: before.ctimeNs}); expect(await sourceSnapshot(f)).toEqual(original);
  });

  it.each(['ready-hash', 'length', 'binding', 'recipient', 'intent', 'unknown-source', 'missing-ready', 'source-mode', 'file-mode', 'symlink', 'hardlink', 'header'] as const)('rejects %s source defects before creating delivery', async condition => {
    const f = await fixture(), ciphertext = join(f.source, 'backup.tzenc');
    if (condition === 'ready-hash') {f.ready.envelopeSha256 = '0'.repeat(64); await f.saveReady();}
    if (condition === 'length') {f.ready.envelopeBytes--; await f.saveReady();}
    if (condition === 'binding') {f.ready.binding.sourceIdentity = '0'.repeat(64); await f.saveReady();}
    if (condition === 'recipient') {f.ready.recipientSpkiSha256 = '0'.repeat(64); await f.saveReady();}
    if (condition === 'intent') {await writeJson(join(f.source, 'intent.json'), {...f.intent, delivery: 'delivered'});}
    if (condition === 'unknown-source') await fs.writeFile(join(f.source, 'private-key.pem'), 'synthetic forbidden marker', {mode: 0o600});
    if (condition === 'missing-ready') await fs.unlink(join(f.source, 'ready.json'));
    if (condition === 'source-mode') await fs.chmod(f.source, 0o750);
    if (condition === 'file-mode') await fs.chmod(ciphertext, 0o640);
    if (condition === 'symlink') {await fs.rename(ciphertext, join(f.root, 'cipher-preserved')); await fs.symlink(join(f.root, 'cipher-preserved'), ciphertext);}
    if (condition === 'hardlink') await fs.link(ciphertext, join(f.root, 'extra-link'));
    if (condition === 'header') {const bytes = await fs.readFile(ciphertext); bytes[0] ^= 1; await fs.writeFile(ciphertext, bytes); f.ready.envelopeSha256 = sha(bytes); await f.saveReady();}
    const open = vi.spyOn(fs, 'open'); await expect(f.run()).rejects.toBeTruthy(); await emptyDelivery(f);
    expect(open.mock.calls.some(([path]) => String(path).endsWith('/private-key.pem'))).toBe(false);
  });
  it.each(['no-sgid', 'writable-group', 'wrong-gid', 'overlap', 'root-claim', 'unknown-field', 'unknown-option'] as const)('rejects %s configuration or directory boundaries', async condition => {
    const f = await fixture();
    if (condition === 'no-sgid') await fs.chmod(f.deliveryRoot, 0o750);
    if (condition === 'writable-group') await fs.chmod(f.deliveryRoot, 0o2770);
    if (condition === 'wrong-gid') f.config.deliveryGid = gid + 1;
    if (condition === 'overlap') f.config.deliveryRoot = f.sourceOutboxRoot;
    if (condition === 'root-claim') f.config.publisherUid = 0;
    if (condition === 'unknown-field') f.config.executable = '/bin/sh';
    await expect(condition === 'unknown-option' ? publish(f.config, {itemId: f.itemId, configOwnerUid: 0}) : f.run()).rejects.toBeTruthy(); await emptyDelivery(f);
  });
  it('counts retained failures/unknown files without opening their bodies and enforces storage/free-space reserves', async () => {
    const f = await fixture(), retained = join(f.deliveryRoot, 'retained.bin'); await fs.writeFile(retained, Buffer.alloc(2 * 1024 ** 2), {mode: 0o600}); f.config.maxStoredBytes = f.config.maxItemBytes + 65536;
    const open = vi.spyOn(fs, 'open'); await expect(f.run()).rejects.toMatchObject({code: 'E_STORAGE_BUDGET'}); expect(open.mock.calls.some(([path]) => path === retained)).toBe(false); expect(await fs.readdir(f.deliveryRoot)).toEqual(['retained.bin']);
    f.config.maxStoredBytes = 8 * 1024 ** 2; f.config.minFreeBytes = 8_000_000_000_000_000; await expect(f.run()).rejects.toMatchObject({code: 'E_DISK_SPACE'}); expect(await fs.readdir(f.deliveryRoot)).toEqual(['retained.bin']);
  });
  it('uses leaf directory FDs while accepting an immutable traversal-only ancestor', async () => {
    const f = await fixture(); await fs.chmod(f.root, 0o111);
    try {expect(await f.run()).toMatchObject({status: 'ready', reused: false});} finally {await fs.chmod(f.root, 0o700);}
  });
  it('does not read or reclaim an unknown persistent export lock', async () => {
    const f = await fixture(), lock = join(f.deliveryRoot, '.export.lock'); await fs.writeFile(lock, 'synthetic unknown lock retained', {mode: 0o600});
    const open = vi.spyOn(fs, 'open'); await expect(f.run()).rejects.toMatchObject({code: 'E_DELIVERY_BUSY'}); expect(open.mock.calls.some(([path]) => path === lock)).toBe(false);
    expect(await fs.readFile(lock, 'utf8')).toBe('synthetic unknown lock retained'); expect(await fs.readdir(f.deliveryRoot)).toEqual(['.export.lock']);
  });
  it('serializes two different items sharing a one-item budget and rejects excess retained storage', async () => {
    const first = await fixture(), second = await fixture(); second.config.deliveryRoot = first.deliveryRoot;
    for (const f of [first, second]) {f.config.maxItemBytes = f.ready.envelopeBytes; f.config.maxStoredBytes = first.ready.envelopeBytes + 65536 + 32768;}
    const statfs = fs.statfs.bind(fs); let release!: () => void, entered!: () => void, gated = false;
    const blocked = new Promise<void>(r => {release = r;}), began = new Promise<void>(r => {entered = r;});
    vi.spyOn(fs, 'statfs').mockImplementation((async (...args: Parameters<typeof fs.statfs>) => {if (!gated && args[0] === first.deliveryRoot) {gated = true; entered(); await blocked;} return statfs(...args);}) as typeof fs.statfs);
    const pending = first.run(); await began;
    try {await expect(second.run()).rejects.toMatchObject({code: 'E_DELIVERY_BUSY'});} finally {release();}
    expect(await pending).toMatchObject({reused: false}); await expect(second.run()).rejects.toMatchObject({code: 'E_STORAGE_BUDGET'});
    expect(await fs.readdir(first.deliveryRoot)).toEqual([`item-${first.itemId}`]); expect((await first.run()).reused).toBe(true);
  });
  it.each(['ciphertext', 'description', 'intent', 'extra', 'missing', 'private-mode', 'linked-copy', 'changed-config'] as const)('preserves and rejects existing %s instead of overwriting', async condition => {
    const f = await fixture(); await f.run(); const path = join(f.target, 'backup.tzenc');
    if (condition === 'ciphertext') {const b = await fs.readFile(path); b[b.length - 1] ^= 1; await fs.writeFile(path, b);}
    if (condition === 'description') await fs.appendFile(join(f.target, 'delivery.json'), ' ');
    if (condition === 'intent') await fs.appendFile(join(f.target, 'intent.json'), ' ');
    if (condition === 'extra') await fs.writeFile(join(f.target, 'foreign.txt'), 'preserve', {mode: 0o600});
    if (condition === 'missing') await fs.unlink(join(f.target, 'delivery.json'));
    if (condition === 'private-mode') await fs.chmod(f.target, 0o700);
    if (condition === 'linked-copy') await fs.link(path, join(f.root, 'extra-copy-link'));
    if (condition === 'changed-config') f.config.maxStoredBytes++;
    const bytes = await fs.readFile(path), names = await fs.readdir(f.target); await expect(f.run()).rejects.toBeTruthy(); expect(await fs.readFile(path)).toEqual(bytes); expect(await fs.readdir(f.target)).toEqual(names);
  });
  it('retains cancelled partial material and refuses automatic continuation', async () => {
    const f = await fixture(), controller = new AbortController(), open = fs.open.bind(fs); let cancelled = false;
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const h = await open(...args); if (args[0] === join(f.target, 'backup.tzenc') && Number(args[1]) & constants.O_CREAT) {const write = h.write.bind(h); h.write = (async (...a: any[]) => {const r = await (write as any)(...a); if (!cancelled) {cancelled = true; controller.abort();} return r;}) as typeof h.write;} return h;
    });
    await expect(f.run(controller.signal)).rejects.toMatchObject({code: 'E_CANCELLED'}); expect(cancelled).toBe(true); expect((await fs.lstat(f.target)).mode & 0o7777).toBe(0o700); expect(await readJson(join(f.target, 'failure.json'))).toMatchObject({status: 'failed', error: 'E_CANCELLED'});
    const retained = await fs.readFile(join(f.target, 'backup.tzenc')); await expect(f.run()).rejects.toMatchObject({code: 'E_DELIVERY_INCOMPLETE'}); expect(await fs.readFile(join(f.target, 'backup.tzenc'))).toEqual(retained);
  });
  it('detects source changes while copying and preserves the changed source plus private incomplete delivery', async () => {
    const f = await fixture(), open = fs.open.bind(fs); let copying = false, changed = false;
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const h = await open(...args);
      if (args[0] === join(f.target, 'backup.tzenc') && Number(args[1]) & constants.O_CREAT) copying = true;
      if (args[0] === join(f.source, 'backup.tzenc')) {const read = h.read.bind(h); h.read = (async (...a: any[]) => {const r = await (read as any)(...a); if (copying && !changed) {changed = true; const b = await fs.readFile(join(f.source, 'backup.tzenc')); b[0] ^= 1; await fs.writeFile(join(f.source, 'backup.tzenc'), b);} return r;}) as typeof h.read;}
      return h;
    });
    await expect(f.run()).rejects.toMatchObject({code: 'E_FILE_CHANGED'}); expect(changed).toBe(true); expect(sha(await fs.readFile(join(f.source, 'backup.tzenc')))).not.toBe(f.ready.envelopeSha256); expect((await fs.lstat(f.target)).mode & 0o7777).toBe(0o700); await expect(f.run()).rejects.toBeTruthy();
  });
  it('holds directory FDs and leaves a foreign replacement untouched', async () => {
    const f = await fixture(), open = fs.open.bind(fs), displaced = join(f.root, 'displaced-own-item'); let replaced = false;
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const h = await open(...args); if (!replaced && args[0] === join(f.target, 'backup.tzenc') && Number(args[1]) & constants.O_CREAT) {replaced = true; await fs.rename(f.target, displaced); await fs.mkdir(f.target, {mode: 0o700}); await fs.writeFile(join(f.target, 'foreign.txt'), 'foreign preserved', {mode: 0o600});} return h;
    });
    await expect(f.run()).rejects.toMatchObject({code: 'E_PUBLICATION_UNCOMMITTED'}); expect(replaced).toBe(true); expect(await fs.readdir(f.target)).toEqual(['foreign.txt']); expect(await fs.readFile(join(f.target, 'foreign.txt'), 'utf8')).toBe('foreign preserved'); expect(await fs.readdir(displaced)).toContain('intent.json');
  });
  it('withdraws group visibility after a directory close actually succeeds then reports failure', async () => {
    const f = await fixture(), open = fs.open.bind(fs); let failed = false;
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const h = await open(...args); if (args[0] === f.target && Number(args[1]) & constants.O_DIRECTORY) {const close = h.close.bind(h); h.close = async () => {const s = await h.stat(); await close(); if (!failed && (s.mode & 0o7777) === 0o750) {failed = true; throw Object.assign(Error('synthetic post-close failure'), {code: 'EIO'});}};} return h;
    });
    await expect(f.run()).rejects.toMatchObject({code: 'E_CLOSE'}); expect(failed).toBe(true); expect((await fs.lstat(f.target)).mode & 0o7777).toBe(0o700); expect(await readJson(join(f.target, 'failure.json'))).toMatchObject({status: 'failed', error: 'E_CLOSE'}); await expect(f.run()).rejects.toMatchObject({code: 'E_DELIVERY_INCOMPLETE'});
  });
  it('closes a newly opened data FD even if its first fstat fails', async () => {
    const f = await fixture(), open = fs.open.bind(fs); let failed = false, closed = false;
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const h = await open(...args); if (args[0] === join(f.target, 'backup.tzenc') && Number(args[1]) & constants.O_CREAT) {
        const stat = h.stat.bind(h), close = h.close.bind(h); h.stat = (async (...a: any[]) => {if (!failed) {failed = true; throw Object.assign(Error('synthetic first fstat failure'), {code: 'EIO'});} return (stat as any)(...a);}) as typeof h.stat;
        h.close = async () => {await close(); closed = true;};
      } return h;
    });
    await expect(f.run()).rejects.toMatchObject({code: 'E_IO'}); expect(failed).toBe(true); expect(closed).toBe(true); expect((await fs.lstat(f.target)).mode & 0o7777).toBe(0o700);
    expect(await readJson(join(f.target, 'failure.json'))).toMatchObject({status: 'failed'}); expect(await fs.readdir(f.deliveryRoot)).not.toContain('.export.lock'); await expect(f.run()).rejects.toMatchObject({code: 'E_DELIVERY_INCOMPLETE'});
  });
  it('closes the first-stat-failed lock FD and preserves uncertain lock creation without claiming its identity', async () => {
    const f = await fixture(), open = fs.open.bind(fs), lock = join(f.deliveryRoot, '.export.lock'); let failed = false, closed = false;
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const h = await open(...args); if (args[0] === lock && Number(args[1]) & constants.O_CREAT) {
        const stat = h.stat.bind(h), close = h.close.bind(h); h.stat = (async (...a: any[]) => {if (!failed) {failed = true; throw Object.assign(Error('synthetic lock first fstat failure'), {code: 'EIO'});} return (stat as any)(...a);}) as typeof h.stat;
        h.close = async () => {await close(); closed = true;};
      } return h;
    });
    await expect(f.run()).rejects.toMatchObject({code: 'E_IO'}); expect(failed).toBe(true); expect(closed).toBe(true); expect(await fs.readdir(f.deliveryRoot)).toEqual(['.export.lock']);
    await expect(f.run()).rejects.toMatchObject({code: 'E_DELIVERY_BUSY'}); expect((await fs.lstat(lock)).size).toBe(0);
  });
  it('retains the root lock as a fence when an uncertain visible item cannot be withdrawn', async () => {
    const f = await fixture(), open = fs.open.bind(fs); let failed = false;
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const h = await open(...args); if (args[0] === f.target && Number(args[1]) & constants.O_DIRECTORY) {
        const close = h.close.bind(h), chmod = h.chmod.bind(h);
        h.close = async () => {const s = await h.stat(); await close(); if (!failed && (s.mode & 0o7777) === 0o750) {failed = true; throw Object.assign(Error('synthetic post-close failure'), {code: 'EIO'});}};
        h.chmod = async mode => {if (failed && mode === 0o700) throw Object.assign(Error('synthetic withdrawal failure'), {code: 'EIO'}); await chmod(mode);};
      } return h;
    });
    await expect(f.run()).rejects.toMatchObject({code: 'E_PUBLICATION_UNCOMMITTED'}); expect(failed).toBe(true); expect((await fs.lstat(f.target)).mode & 0o7777).toBe(0o750);
    expect(await fs.readdir(f.deliveryRoot)).toContain('.export.lock'); await expect(f.run()).rejects.toMatchObject({code: 'E_DELIVERY_BUSY'});
  });
  it.each(['sync', 'close'] as const)('reports committed data when post-unlink lock cleanup %s fails, without withdrawing it', async fault => {
    const f = await fixture(), open = fs.open.bind(fs), unlink = fs.unlink.bind(fs); let removed = false, failed = false, attemptedWithdrawal = false;
    vi.spyOn(fs, 'unlink').mockImplementation(async path => {await unlink(path); if (path === join(f.deliveryRoot, '.export.lock')) removed = true;});
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const h = await open(...args);
      if (args[0] === f.deliveryRoot && Number(args[1]) & constants.O_DIRECTORY) {
        if (fault === 'sync') {const sync = h.sync.bind(h); h.sync = async () => {if (removed && !failed) {failed = true; throw Object.assign(Error('synthetic lock removal sync failure'), {code: 'EIO'});} await sync();};}
        else {const close = h.close.bind(h); h.close = async () => {await close(); if (removed && !failed) {failed = true; throw Object.assign(Error('synthetic lock removal post-close failure'), {code: 'EIO'});}};}
      }
      if (args[0] === f.target && Number(args[1]) & constants.O_DIRECTORY) {const chmod = h.chmod.bind(h); h.chmod = async mode => {if (removed && mode === 0o700) {attemptedWithdrawal = true; throw Object.assign(Error('withdrawal must not be attempted after commit'), {code: 'EIO'});} await chmod(mode);};}
      return h;
    });
    await expect(f.run()).rejects.toMatchObject({code: 'E_LOCK_RELEASE_UNCERTAIN', committed: true, itemId: f.itemId, delivery: 'awaiting-retrieval'});
    expect(removed).toBe(true); expect(failed).toBe(true); expect(attemptedWithdrawal).toBe(false); expect((await fs.lstat(f.target)).mode & 0o7777).toBe(0o750);
    expect(await fs.readdir(f.deliveryRoot)).toEqual([`item-${f.itemId}`]); expect(await f.run()).toMatchObject({status: 'ready', reused: true});
  });
  it('does not create anything when already cancelled', async () => {const f = await fixture(), controller = new AbortController(); controller.abort(); await expect(f.run(controller.signal)).rejects.toMatchObject({code: 'E_CANCELLED'}); await emptyDelivery(f);});
  it('CLI rejects owner overrides, commands and user-owned config without claiming root authority', async () => {
    const f = await fixture(), configPath = join(f.root, 'synthetic.config.json'); await writeJson(configPath, f.config);
    for (const args of [['export', '--config', configPath], ['export', '--config', configPath, '--item-id', f.itemId, '--config-owner-uid', String(uid)], ['export', '--config', configPath, '--command', '/bin/sh'], ['export', '--config', configPath, '--item-id', f.itemId]]) {
      const emit = vi.fn(); expect(await encryptedDeliveryCli(args, emit)).toBe(1); expect(emit.mock.calls[0][0]).toMatchObject({status: 'failed', delivery: 'not-exported'}); expect(emit.mock.calls[0][0].configurationAuthority).toBeUndefined();
    }
    await emptyDelivery(f);
  });
});
