import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import fs from 'node:fs/promises';
import {join, resolve} from 'node:path';
import childProcess from 'node:child_process';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';

const mocks = vi.hoisted(() => ({connect: vi.fn(), receive: vi.fn()}));
vi.mock('../scripts/cloud-backup-ssh-transport.mjs', () => ({createSshBackupTransport: mocks.connect}));
vi.mock('../scripts/cloud-backup-receiver.mjs', () => ({receiveEncryptedBackup: mocks.receive}));
const {pullEncryptedBackups: pull, backupPullCli: cli} = await import(new URL('../scripts/cloud-backup-pull.mjs', import.meta.url).href);
const roots: string[] = [];
const id = (n: number) => n.toString(16).padStart(64, '0');
const item = (n: number) => ({itemId: id(n), descriptorSha256: 'd'.repeat(64), envelopeBytes: 100, envelopeSha256: 'e'.repeat(64)});
const page = (items: any[] = [], nextAfter: string | null = null) => ({format: 'tongzhou-encrypted-backup-delivery-reader-list-v1', items, nextAfter});
const receipt = (x: any) => ({...x, durable: true, gcmAuthenticated: false, remoteAcknowledged: false, reused: false, resumedFromOffset: 0});
const read = async (p: string) => JSON.parse(await fs.readFile(p, 'utf8'));
const exists = async (p: string) => fs.lstat(p).then(() => true, () => false);
async function fixture() {
  const parent = resolve('.local/test-cloud-backup-pull'); await fs.mkdir(parent, {recursive: true, mode: 0o700});
  const root = await fs.mkdtemp(join(parent, 'synthetic-')); roots.push(root); await fs.chmod(root, 0o700);
  for (const dir of ['state', 'received', 'credentials']) await fs.mkdir(join(root, dir), {mode: 0o700});
  const config = {format: 'tongzhou-encrypted-backup-pull-v1', stateDir: join(root, 'state'), maxItems: 2, maxRunMs: 60000, ssh: {privateIdentityPath: join(root, 'credentials', 'synthetic-key'), knownHostsPath: join(root, 'credentials', 'synthetic-hosts')}, receiver: {destRoot: join(root, 'received')}};
  const configPath = join(root, 'config.json'); await fs.writeFile(configPath, JSON.stringify(config), {mode: 0o600});
  const session = {request: vi.fn().mockResolvedValue(page()), close: vi.fn().mockResolvedValue({exitCode: 0, signal: null})};
  mocks.connect.mockResolvedValue(session);
  mocks.receive.mockImplementation(async (_c: any, {itemId}: any) => receipt({...item(1), itemId}));
  return {root, config, configPath, session, state: join(root, 'state', 'status.json'), lock: join(root, 'state', '.pull.lock')};
}
beforeEach(() => {mocks.connect.mockReset(); mocks.receive.mockReset();});
afterEach(async () => {vi.restoreAllMocks(); for (const path of roots.splice(0)) await fs.rm(path, {recursive: true, force: true});});

// Real private local config/state/locks; transport and receiving are explicit
// synthetic service boundaries. No remote connection, real key or backup.
describe.skipIf(process.platform === 'win32')('bounded scheduled pull attempt, synthetic network boundaries', () => {
  it('requires explicit matching v2 profiles while preserving the one-hour deadline', async () => {
    const f = await fixture(); f.config.format = 'tongzhou-encrypted-backup-pull-v2';
    const c = {...f.config, ssh: {...f.config.ssh, format: 'tongzhou-backup-ssh-transport-v2'}, receiver: {...f.config.receiver, format: 'tongzhou-encrypted-backup-receiver-v2'}};
    expect(await pull(c)).toMatchObject({status: 'passed', sshClosed: true});
    const g = await fixture();
    await expect(pull({...c, stateDir: g.config.stateDir, maxRunMs: 3600001})).rejects.toMatchObject({code: 'E_PULL_BUDGET'});
  });
  it('rejects mixed transfer profiles before starting SSH', async () => {
    const f = await fixture();
    await expect(pull({...f.config, format: 'tongzhou-encrypted-backup-pull-v2'})).rejects.toMatchObject({code: 'E_PULL_CONFIG'});
    await expect(pull({...f.config, ssh: {...f.config.ssh, format: 'tongzhou-backup-ssh-transport-v2'}})).rejects.toMatchObject({code: 'E_PULL_CONFIG'});
    expect(mocks.connect).not.toHaveBeenCalled();
  });
  it('collects an empty page once, closes SSH and saves a private settled status', async () => {
    const f = await fixture(), r = await cli(['run', '--config', f.configPath]);
    expect(r).toMatchObject({status: 'passed', code: 'OK', sshClosed: true, gcmAuthenticated: false, remoteAcknowledged: false});
    expect(f.session.request).toHaveBeenCalledExactlyOnceWith({op: 'list', after: null, limit: 2}); expect(f.session.close).toHaveBeenCalledTimes(1);
    expect(await read(f.state)).toMatchObject({nextAfter: null, lastAttempt: {status: 'passed'}}); expect((await fs.stat(f.state)).mode & 0o777).toBe(0o600); expect(await exists(f.lock)).toBe(false);
  });
  it('does not publish success until the actual transport close resolves', async () => {
    const f = await fixture(); let release!: () => void; f.session.close.mockImplementation(() => new Promise<void>(r => {release = r;}));
    const work = pull(f.config); await vi.waitFor(() => expect(f.session.close).toHaveBeenCalledTimes(1));
    expect(await exists(f.state)).toBe(false); expect(await exists(f.lock)).toBe(true); release(); expect((await work).status).toBe('passed');
  });
  it('uses a durable pagination cursor and wraps only after a complete page without more items', async () => {
    const f = await fixture(); f.session.request.mockResolvedValueOnce(page([item(1), item(2)], id(2))).mockResolvedValueOnce(page([item(3)]));
    await pull(f.config); expect((await read(f.state)).nextAfter).toBe(id(2));
    await pull(f.config); expect(f.session.request).toHaveBeenLastCalledWith({op: 'list', after: id(2), limit: 2}); expect((await read(f.state)).nextAfter).toBeNull();
    expect(mocks.receive.mock.calls.map(x => x[1].itemId)).toEqual([id(1), id(2), id(3)]);
  });
  it('retains the previous successful cursor on a later interrupted item; the next attempt is explicit', async () => {
    const f = await fixture(); f.session.request.mockResolvedValueOnce(page([item(1), item(2)], id(2))).mockResolvedValueOnce(page([item(3)]));
    await pull(f.config); const old = await read(f.state);
    mocks.receive.mockRejectedValueOnce(Object.assign(new Error('synthetic interruption'), {code: 'E_TRANSPORT'}));
    const r = await pull(f.config), state = await read(f.state); expect(r).toMatchObject({status: 'failed', code: 'E_TRANSPORT', notificationSuggested: true});
    expect(state.nextAfter).toBe(id(2)); expect(state.lastSuccessAt).toBe(old.lastSuccessAt); expect(mocks.connect).toHaveBeenCalledTimes(2); expect(f.session.close).toHaveBeenCalledTimes(2);
  });
  it('deduplicates a repeated failure suggestion and allows a new failure notification after recovery', async () => {
    const f = await fixture(); mocks.connect.mockRejectedValue(Object.assign(new Error('synthetic SSH failure'), {code: 'E_SSH_EXIT'}));
    expect((await pull(f.config)).notificationSuggested).toBe(true); expect((await pull(f.config)).notificationSuggested).toBe(false);
    mocks.connect.mockResolvedValueOnce(f.session); expect((await pull(f.config)).status).toBe('passed');
    expect((await pull(f.config)).notificationSuggested).toBe(true);
  });
  it('treats a final SSH close failure as failure and does not advance the scan', async () => {
    const f = await fixture(); f.session.request.mockResolvedValue(page([item(1), item(2)], id(2))); f.session.close.mockRejectedValue(Object.assign(new Error(), {code: 'E_SSH_EXIT'}));
    const r = await pull(f.config); expect(r).toMatchObject({status: 'failed', code: 'E_SSH_EXIT', sshClosed: false}); expect((await read(f.state)).nextAfter).toBeNull(); expect(mocks.connect).toHaveBeenCalledTimes(1);
  });
  it.each(['extra-field', 'duplicate-id', 'reverse-order', 'path-id', 'bad-continuation', 'oversized-page'] as const)('rejects %s listing before receiving', async issue => {
    const f = await fixture(), data: any = page([item(1), item(2)]);
    if (issue === 'extra-field') data.command = 'ignored'; if (issue === 'duplicate-id') data.items[1] = item(1); if (issue === 'reverse-order') data.items.reverse();
    if (issue === 'path-id') data.items[0].itemId = '../file'; if (issue === 'bad-continuation') data.nextAfter = id(3); if (issue === 'oversized-page') data.items.push(item(3));
    f.session.request.mockResolvedValue(data); expect(await pull(f.config)).toMatchObject({status: 'failed', code: 'E_PULL_LIST'}); expect(mocks.receive).not.toHaveBeenCalled();
  });
  it('does not accept a receipt which differs from the listed exact ciphertext', async () => {
    const f = await fixture(); f.session.request.mockResolvedValue(page([item(1)])); mocks.receive.mockResolvedValue(receipt({...item(1), envelopeSha256: 'f'.repeat(64)}));
    expect(await pull(f.config)).toMatchObject({status: 'failed', code: 'E_PULL_LIST_CHANGED'}); expect((await read(f.state)).nextAfter).toBeNull();
  });
  it.each(['extra-option', 'overlap', 'bad-budget', 'public-state-dir'] as const)('rejects %s before connection', async issue => {
    const f = await fixture(), c: any = structuredClone(f.config);
    if (issue === 'extra-option') c.command = 'no'; if (issue === 'overlap') c.stateDir = c.receiver.destRoot; if (issue === 'bad-budget') c.maxItems = 0;
    if (issue === 'public-state-dir') await fs.chmod(c.stateDir, 0o755);
    await expect(pull(c)).rejects.toBeInstanceOf(Error); expect(mocks.connect).not.toHaveBeenCalled();
  });
  it.each(['config-symlink', 'config-hardlink', 'config-readable', 'state-symlink', 'state-corrupt', 'changed-config'] as const)('rejects %s persisted input before connection', async issue => {
    const f = await fixture();
    if (issue === 'config-symlink') {await fs.rename(f.configPath, join(f.root, 'original')); await fs.symlink('original', f.configPath);}
    if (issue === 'config-hardlink') await fs.link(f.configPath, join(f.root, 'link'));
    if (issue === 'config-readable') await fs.chmod(f.configPath, 0o644);
    if (issue === 'state-symlink') await fs.symlink(f.configPath, f.state);
    if (issue === 'state-corrupt') await fs.writeFile(f.state, '{broken', {mode: 0o600});
    if (issue === 'changed-config') {await pull(f.config); f.config.maxItems = 3; await fs.writeFile(f.configPath, JSON.stringify(f.config)); mocks.connect.mockClear();}
    await expect(cli(['run', '--config', f.configPath])).rejects.toBeInstanceOf(Error); expect(mocks.connect).not.toHaveBeenCalled();
  });
  it('does not inspect or reclaim a retained lock, or change existing status', async () => {
    const f = await fixture(); await pull(f.config); const old = await fs.readFile(f.state);
    await fs.writeFile(f.lock, 'unknown retained lock; not JSON', {mode: 0o600}); mocks.connect.mockClear();
    await expect(pull(f.config)).rejects.toMatchObject({code: 'E_PULL_BUSY'}); expect(await fs.readFile(f.state)).toEqual(old); expect(mocks.connect).not.toHaveBeenCalled();
  });
  it('allows only one active attempt and never interrupts the active collector', async () => {
    const f = await fixture(); let release!: (x: any) => void; f.session.request.mockImplementation(() => new Promise(r => {release = r;}));
    const first = pull(f.config); await vi.waitFor(() => expect(f.session.request).toHaveBeenCalledTimes(1));
    await expect(pull(f.config)).rejects.toMatchObject({code: 'E_PULL_BUSY'}); expect(f.session.close).not.toHaveBeenCalled(); release(page()); expect((await first).status).toBe('passed');
  });
  it('records pre-cancellation without starting SSH and releases only its own lock', async () => {
    const f = await fixture(), controller = new AbortController(); controller.abort();
    expect(await pull(f.config, {signal: controller.signal})).toMatchObject({status: 'failed', code: 'E_CANCELLED'}); expect(mocks.connect).not.toHaveBeenCalled(); expect(await exists(f.lock)).toBe(false);
  });
  it('leaves the lock and previous file intact if status is replaced during the attempt', async () => {
    const f = await fixture(); f.session.request.mockImplementation(async () => {await fs.writeFile(f.state, 'foreign state', {mode: 0o600}); return page();});
    await expect(pull(f.config)).rejects.toMatchObject({code: 'E_PULL_STATE_CHANGED'}); expect(await fs.readFile(f.state, 'utf8')).toBe('foreign state'); expect(await exists(f.lock)).toBe(true);
  });
  it('retains a recovery lock when final state publication fails, with no reconnect', async () => {
    const f = await fixture(); vi.spyOn(fs, 'rename').mockRejectedValue(Object.assign(new Error(), {code: 'ENOSPC'}));
    await expect(pull(f.config)).rejects.toMatchObject({code: 'E_STORAGE_FULL'}); expect(await exists(f.lock)).toBe(true); expect(await exists(f.state)).toBe(false); expect(mocks.connect).toHaveBeenCalledTimes(1);
  });
  it.skipIf(process.platform !== 'darwin').each([0, 1])('uses fixed notification text and keeps the original failure when notification exits %s', async exit => {
    const f = await fixture(); mocks.connect.mockRejectedValue(Object.assign(new Error('untrusted secret/command'), {code: 'E_SSH_EXIT'}));
    const spawn = vi.spyOn(childProcess, 'spawn').mockImplementation(() => {
      const child: any = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = vi.fn();
      queueMicrotask(() => child.emit('close', exit, null)); return child;
    });
    const r = await cli(['run', '--config', f.configPath, '--notify-macos']);
    expect(r).toMatchObject({status: 'failed', code: 'E_SSH_EXIT', notification: exit === 0 ? 'requested' : 'unavailable'});
    const [path, args, options]: any = spawn.mock.calls[0]; expect(path).toBe('/usr/bin/osascript'); expect(options.shell).toBe(false);
    expect(args).toHaveLength(2); expect(args[0]).toBe('-e'); expect(args[1]).toContain('同舟备份需要检查'); expect(args[1]).not.toContain('untrusted'); expect(args[1]).not.toContain(f.root);
    await cli(['run', '--config', f.configPath, '--notify-macos']); expect(spawn).toHaveBeenCalledTimes(1);
  });
});
