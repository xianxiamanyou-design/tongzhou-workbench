import {afterEach, describe, expect, it, vi} from 'vitest';
import fs from 'node:fs/promises';
import childProcess from 'node:child_process';
import {EventEmitter} from 'node:events';
import {PassThrough, Writable} from 'node:stream';
import {createHash} from 'node:crypto';
import {homedir} from 'node:os';
import {join} from 'node:path';

const {createSshBackupTransport: connect} = await import(new URL('../scripts/cloud-backup-ssh-transport.mjs', import.meta.url).href);
const sha = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
const directories: string[] = [];
const actualSpawnSync = childProcess.spawnSync.bind(childProcess);
afterEach(async context => {
  vi.restoreAllMocks(); vi.useRealTimers();
  // Only this test's known, synthetic fixtures are removable. Failed fixtures
  // stay available for diagnosis. These contain no real keys or host entries.
  if (context.task.result?.state !== 'fail') for (const path of directories.splice(0)) await fs.rm(path, {recursive: true});
  else directories.length = 0;
});

async function fixture() {
  const root = await fs.mkdtemp(join(homedir(), '.tongzhou-synthetic-ssh-')); directories.push(root); await fs.chmod(root, 0o700);
  const privateIdentityPath = join(root, 'synthetic-key'), knownHostsPath = join(root, 'synthetic-known-hosts');
  const hostText = '# SYNTHETIC ONLY; no real host key\n';
  await fs.writeFile(privateIdentityPath, 'SYNTHETIC ONLY; not a usable private key\n', {mode: 0o600});
  await fs.writeFile(knownHostsPath, hostText, {mode: 0o600});
  const config = {format: 'tongzhou-backup-ssh-transport-v1', host: '192.0.2.1', port: 22, user: 'tongzhou-backup-pull', hostKeyAlias: 'tongzhou-backup-cloud', privateIdentityPath, knownHostsPath, expectedKnownHostsSha256: sha(hostText), requestTimeoutMs: 15000};
  return {root, config};
}

// Synthetic process boundary: real local file checks, but no network, real
// credentials, real remote command, SSH server or authentication claim.
function processDouble(onRequest?: (m: any, child: any) => void, options: {holdWrite?: boolean; ignoreTerm?: boolean; holdEnd?: boolean} = {}) {
  const child: any = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  const sent: any[] = []; let closed = false; let releaseWrite: (() => void) | undefined;
  child.finish = (code = 0, signal: string | null = null) => {if (closed) return; closed = true; child.stdout.end(); child.stderr.end(); child.emit('close', code, signal);};
  child.reply = (id: number, response: any) => child.stdout.write(JSON.stringify({id, response}) + '\n');
  child.kill = vi.fn((signal: string) => {if (signal === 'SIGTERM' && options.ignoreTerm) return true; queueMicrotask(() => child.finish(null, signal)); return true;});
  child.stdin = new Writable({highWaterMark: options.holdWrite ? 1 : 16384,
    write(bytes, _encoding, callback) {
      const m = JSON.parse(bytes.toString()); sent.push(m);
      if (options.holdWrite) releaseWrite = () => callback(); else callback();
      queueMicrotask(() => onRequest ? onRequest(m, child) : child.reply(m.id, {ok: true}));
    },
    final(callback) {callback(); if (!options.holdEnd) queueMicrotask(() => child.finish());},
  });
  const spawn = vi.spyOn(childProcess, 'spawn').mockImplementation(() => child);
  return {child, spawn, sent, releaseWrite: () => releaseWrite?.()};
}
const list = {op: 'list', after: null, limit: 10};
async function eventually(predicate: () => boolean) {await vi.waitFor(() => expect(predicate()).toBe(true), {timeout: 2000, interval: 5});}

describe.skipIf(process.platform === 'win32')('fixed SSH ciphertext pull transport', () => {
  it('v2 carries a bounded larger response through the same fixed command without retry', async () => {
    const f = await fixture(); f.config.format = 'tongzhou-backup-ssh-transport-v2';
    const response = {dataBase64: Buffer.alloc(256 * 1024, 83).toString('base64')};
    const proc = processDouble((m, child) => {
      const raw = Buffer.from(JSON.stringify({id: m.id, response}) + '\n');
      for (let at = 0; at < raw.length; at += 16000) child.stdout.write(raw.subarray(at, at + 16000));
    });
    const t = await connect(f.config); expect(await t.request(list)).toEqual(response);
    expect(await t.close()).toMatchObject({exitCode: 0}); expect(proc.spawn).toHaveBeenCalledTimes(1);
    expect((proc.spawn.mock.calls[0][1] as string[]).slice(-3)).toEqual(['--', '192.0.2.1', 'tongzhou-backup-reader-v1']);
  });
  it('v2 still closes on oversized responses without a second connection', async () => {
    const f = await fixture(); f.config.format = 'tongzhou-backup-ssh-transport-v2';
    const proc = processDouble((_m, child) => child.stdout.write(Buffer.alloc(512 * 1024, 65)));
    const t = await connect(f.config); await expect(t.request(list)).rejects.toMatchObject({code: 'E_SSH_RESPONSE_SIZE'});
    await expect(t.close()).rejects.toMatchObject({code: 'E_SSH_RESPONSE_SIZE'}); expect(proc.spawn).toHaveBeenCalledTimes(1);
  });
  it('uses one isolated process and monotonic requests; never reads the private key in the controller', async () => {
    const f = await fixture(), proc = processDouble(), open = fs.open.bind(fs), keyRead = vi.fn();
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const h = await open(...args);
      if (args[0] === f.config.privateIdentityPath) {h.read = keyRead as any; h.readFile = keyRead as any;}
      return h;
    });
    const t = await connect(f.config);
    expect(await t.request(list)).toEqual({ok: true}); expect(await t.request(list)).toEqual({ok: true});
    expect(proc.sent.map(x => x.id)).toEqual([1, 2]); expect(proc.spawn).toHaveBeenCalledTimes(1); expect(keyRead).not.toHaveBeenCalled();
    const [exe, args, options] = proc.spawn.mock.calls[0] as any;
    expect(exe).toBe('/usr/bin/ssh'); expect(args.slice(-3)).toEqual(['--', '192.0.2.1', 'tongzhou-backup-reader-v1']);
    expect(options).toEqual({shell: false, env: {PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C'}, stdio: ['pipe', 'pipe', 'pipe']});
    for (const value of ['StrictHostKeyChecking=yes', 'IdentityAgent=none', 'ClearAllForwardings=yes', 'PermitLocalCommand=no', 'ProxyCommand=none', 'ControlMaster=no', 'PasswordAuthentication=no', 'UpdateHostKeys=no']) expect(args).toContain(value);
    expect(await t.close()).toMatchObject({exitCode: 0}); expect(await t.close()).toMatchObject({exitCode: 0});
    await expect(t.request(list)).rejects.toMatchObject({code: 'E_SSH_CLOSED'});
  });
  it('the installed OpenSSH accepts and resolves the exact options offline using -G', async () => {
    const f = await fixture(), proc = processDouble(), t = await connect(f.config);
    const args = proc.spawn.mock.calls[0][1] as string[];
    const result = actualSpawnSync('/usr/bin/ssh', ['-G', ...args], {encoding: 'utf8', env: {PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C'}, timeout: 5000});
    expect(result.status, result.stderr).toBe(0); expect(result.signal).toBeNull();
    const values = Object.fromEntries(result.stdout.trim().split('\n').map(line => {const i = line.indexOf(' '); return [line.slice(0, i), line.slice(i + 1)];}));
    expect(values).toMatchObject({user: 'tongzhou-backup-pull', hostname: '192.0.2.1', hostkeyalias: 'tongzhou-backup-cloud', identityagent: 'none', identitiesonly: 'yes', stricthostkeychecking: 'true', passwordauthentication: 'no', clearallforwardings: 'yes', permitlocalcommand: 'no', requesttty: 'false', userknownhostsfile: f.config.knownHostsPath, identityfile: f.config.privateIdentityPath});
    expect(values.localforward).toBeUndefined(); expect(values.remoteforward).toBeUndefined(); await t.close();
  });
  it.each(['extra-command', 'wrong-user', 'host-injection', 'unexpanded-env', 'percent-token', 'relative-path', 'bad-timeout', 'pin-mismatch'] as const)('rejects %s without starting SSH', async issue => {
    const f = await fixture(), proc = processDouble(), c: any = {...f.config};
    if (issue === 'extra-command') c.command = 'sh'; if (issue === 'wrong-user') c.user = 'root';
    if (issue === 'host-injection') c.host = '-oProxyCommand=evil'; if (issue === 'unexpanded-env') c.privateIdentityPath += '${HOME}';
    if (issue === 'percent-token') c.privateIdentityPath += '%d'; if (issue === 'relative-path') c.privateIdentityPath = 'key';
    if (issue === 'bad-timeout') c.requestTimeoutMs = 1; if (issue === 'pin-mismatch') c.expectedKnownHostsSha256 = '0'.repeat(64);
    await expect(connect(c)).rejects.toBeInstanceOf(Error); expect(proc.spawn).not.toHaveBeenCalled();
  });
  it.each(['symlink', 'hardlink', 'key-mode', 'parent-mode'] as const)('rejects %s credential storage before SSH', async issue => {
    const f = await fixture(), proc = processDouble();
    if (issue === 'symlink') {await fs.rename(f.config.privateIdentityPath, join(f.root, 'original')); await fs.symlink('original', f.config.privateIdentityPath);}
    if (issue === 'hardlink') await fs.link(f.config.privateIdentityPath, join(f.root, 'extra'));
    if (issue === 'key-mode') await fs.chmod(f.config.privateIdentityPath, 0o644);
    if (issue === 'parent-mode') await fs.chmod(f.root, 0o755);
    await expect(connect(f.config)).rejects.toBeInstanceOf(Error); expect(proc.spawn).not.toHaveBeenCalled();
  });
  it('waits for a completed write and drain even when the response arrives first', async () => {
    const f = await fixture(), proc = processDouble(undefined, {holdWrite: true}), t = await connect(f.config); let completed = false;
    const request = t.request(list).then((v: any) => {completed = true; return v;});
    await eventually(() => proc.sent.length === 1); expect(completed).toBe(false);
    proc.releaseWrite(); expect(await request).toEqual({ok: true}); await t.close();
  });
  it('refuses a concurrent request without sending it and allows the original response', async () => {
    const f = await fixture(), proc = processDouble(() => {}), t = await connect(f.config), first = t.request(list);
    await eventually(() => proc.sent.length === 1); await expect(t.request(list)).rejects.toMatchObject({code: 'E_SSH_BUSY'});
    proc.child.reply(1, {ok: true}); expect(await first).toEqual({ok: true}); expect(proc.sent).toHaveLength(1); await t.close();
  });
  it.each(['wrong-id', 'duplicate', 'malformed', 'oversized', 'truncated', 'remote-error', 'unsolicited-prefix'] as const)('fails closed on %s without reconnection', async issue => {
    const f = await fixture(); const proc = processDouble((m, child) => {
      if (issue === 'wrong-id') child.reply(m.id + 1, {});
      if (issue === 'duplicate') child.stdout.write(JSON.stringify({id: m.id, response: {}}) + '\n' + JSON.stringify({id: m.id, response: {}}) + '\n');
      if (issue === 'malformed') child.stdout.write('{\n');
      if (issue === 'oversized') child.stdout.write(Buffer.alloc(128 * 1024, 65));
      if (issue === 'truncated') {child.stdout.write('{'); child.stdout.end();}
      if (issue === 'remote-error') child.reply(m.id, {error: 'E_SOURCE_CHANGED'});
      if (issue === 'unsolicited-prefix') child.stdout.write('Welcome to this server\n');
    }); const t = await connect(f.config);
    await expect(t.request(list)).rejects.toBeInstanceOf(Error); await expect(t.close()).rejects.toBeInstanceOf(Error);
    expect(proc.spawn).toHaveBeenCalledTimes(1); expect(proc.child.kill).toHaveBeenCalled();
  });
  it('detects credential replacement while the request is outstanding', async () => {
    const f = await fixture(), proc = processDouble(() => {}), t = await connect(f.config), pending = t.request(list);
    const rejected = expect(pending).rejects.toMatchObject({code: 'E_SSH_DIRECTORY_CHANGED'});
    await eventually(() => proc.sent.length === 1); await fs.rename(f.config.privateIdentityPath, join(f.root, 'old-synthetic'));
    await fs.writeFile(f.config.privateIdentityPath, 'SYNTHETIC replacement', {mode: 0o600}); proc.child.reply(1, {});
    await rejected; await expect(t.close()).rejects.toBeInstanceOf(Error);
  });
  it('refuses an oversize request without sending it', async () => {
    const f = await fixture(), proc = processDouble(), t = await connect(f.config);
    await expect(t.request({op: 'read', unexpected: 'a'.repeat(4096)})).rejects.toMatchObject({code: 'E_SSH_REQUEST_SIZE'});
    expect(proc.sent).toEqual([]); await expect(t.close()).rejects.toMatchObject({code: 'E_SSH_REQUEST_SIZE'});
  });
  it('cancellation waits for actual close and escalates only the same unresponsive process', async () => {
    const f = await fixture(), controller = new AbortController(), proc = processDouble(() => {}, {ignoreTerm: true}), t = await connect(f.config, {signal: controller.signal});
    const pending = t.request(list), rejected = expect(pending).rejects.toMatchObject({code: 'E_CANCELLED'}); await eventually(() => proc.sent.length === 1);
    controller.abort(); await rejected;
    expect(proc.child.kill.mock.calls.map((x: any[]) => x[0])).toEqual(['SIGTERM', 'SIGKILL']);
    await expect(t.close()).rejects.toMatchObject({code: 'E_CANCELLED'}); expect(proc.spawn).toHaveBeenCalledTimes(1);
  });
  it('a nonzero child close cannot be reported as a successful session', async () => {
    const f = await fixture(), proc = processDouble(() => {}), t = await connect(f.config), pending = t.request(list);
    const rejected = expect(pending).rejects.toMatchObject({code: 'E_SSH_EXIT'}); await eventually(() => proc.sent.length === 1); proc.child.finish(255);
    await rejected; await expect(t.close()).rejects.toMatchObject({code: 'E_SSH_EXIT'});
  });
  it('times out one request and never retries it', async () => {
    const f = await fixture(), proc = processDouble(() => {}), t = await connect(f.config); vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
    const pending = t.request(list), rejected = expect(pending).rejects.toMatchObject({code: 'E_SSH_TIMEOUT'});
    await vi.advanceTimersByTimeAsync(15001); await rejected; expect(proc.spawn).toHaveBeenCalledTimes(1);
    await expect(t.close()).rejects.toMatchObject({code: 'E_SSH_TIMEOUT'});
  });
});
