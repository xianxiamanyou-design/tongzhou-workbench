import {afterEach, expect, it} from 'vitest';
import {mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, chmodSync, symlinkSync, writeFileSync, existsSync, statSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {spawn, spawnSync} from 'node:child_process';
import {createServer} from 'node:http';
import {pathToFileURL} from 'node:url';
import {nativeDeviceConnectFrameSchema} from '../packages/contracts/src/connection-onboarding.js';
import {isPreparedIndependentConnect, runNativeDeviceConnect} from '../scripts/device-connect-native.js';

const roots: string[] = [];
// This case performs seven separate operations with real private NTFS audits.
// Keep each production operation's deadline; allow the fixture's whole sequence.
const repeatedPrivateAuditTestTimeout = process.platform === 'win32' ? 90_000 : 20_000;
afterEach(() => {for (const root of roots.splice(0)) rmSync(root, {recursive: true, force: true});});
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tongzhou-native-connect-'))); roots.push(root); chmodSync(root, 0o700);
  const storage = join(root, '私有 安装目录', 'executor'), ticketPath = join(root, '下载 接入票.json');
  const now = Date.now(), deviceId = randomUUID(), connectionId = randomUUID();
  const ticket = {version: 1, agent: 'codex', name: '本人 Codex', serviceOrigin: 'https://fixture.invalid', pairingId: randomUUID(), pairingToken: 'a'.repeat(64), expiresAt: new Date(now + 300000).toISOString()};
  writeFileSync(ticketPath, JSON.stringify(ticket), {mode: 0o644});
  const paths: string[] = []; let approved = false;
  const transport: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname; paths.push(path);
    let value: unknown;
    if (path === '/executor/v1/claim') value = {deviceId, confirmationCode: 'A1B2C3D4', state: 'awaiting_approval'};
    else if (path === `/executor/v1/devices/${deviceId}/onboarding-status`) value = {deviceId, state: approved ? 'active' : 'awaiting_approval', canConfirm: !approved, expiresAt: new Date(now + 300000).toISOString()};
    else if (path === `/executor/v1/devices/${deviceId}`) {
      if (!approved) return new Response('not approved', {status: 401});
      value = {deviceId, ownerId: 'fixture-owner', lastSequence: 0, expiresAt: new Date(now + 86400000).toISOString(), executionAuthorized: false};
    } else if (path === `/executor/v1/devices/${deviceId}/connections`) {
      const request = JSON.parse(String(init?.body));
      value = {deviceId, connectionId, localConnectionId: request.localConnectionId, configVersion: 1, executionAuthorized: false};
    } else if (path === `/executor/v1/devices/${deviceId}/connections/${connectionId}`) value = {connectionId, configVersion: 1, agent: 'codex', state: 'disabled', inspection: null};
    else throw Error('unexpected synthetic endpoint');
    return new Response(JSON.stringify(value), {headers: {'content-type': 'application/json'}});
  };
  const options = {transport, clock: () => now, platform: 'darwin' as const, arch: 'arm64'};
  return {root, storage, ticketPath, ticket, paths, options, approve: () => {approved = true;}};
}

it('suppresses daily identity discovery only for an exactly bound private independent trial', () => {
  const f = fixture(), root = join(f.root, '私有 安装目录');
  mkdirSync(join(root, 'activations'), {recursive: true, mode: 0o700}); chmodSync(root, 0o700);
  const installation = {releaseId: 'preview.43', version: '0.3.0-preview.43', target: 'darwin-arm64' as const,
    sourceHash: 'a'.repeat(64), activationId: randomUUID()};
  const write = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value), {mode: 0o600});
  const marker = join(root, 'independent-trial.json'), pointer = join(root, 'current.json');
  const active = join(root, 'activations', installation.activationId + '.json');
  write(marker, {format: 'tongzhou-independent-trial', schemaVersion: 1, port: 4382});
  write(pointer, {schemaVersion: 1, activationId: installation.activationId, releaseId: installation.releaseId, dataId: installation.activationId});
  write(active, {...installation, schemaVersion: 1, dataId: installation.activationId});
  expect(isPreparedIndependentConnect(f.storage, undefined, undefined)).toBe(false);
  expect(isPreparedIndependentConnect(f.storage, installation, '1')).toBe(true);
  for (const flag of ['', '0', 'true']) expect(() => isPreparedIndependentConnect(f.storage, installation, flag)).toThrow();
  expect(() => isPreparedIndependentConnect(f.storage, undefined, '1')).toThrow();
  expect(() => isPreparedIndependentConnect(join(root, 'other'), installation, '1')).toThrow();
  expect(() => isPreparedIndependentConnect(f.storage, {...installation, sourceHash: 'b'.repeat(64)}, '1')).toThrow();
  write(marker, {format: 'tongzhou-independent-trial', schemaVersion: 1, port: 4317});
  expect(() => isPreparedIndependentConnect(f.storage, installation, '1')).toThrow();
  write(marker, {format: 'tongzhou-independent-trial', schemaVersion: 1, port: 4382, extra: true});
  expect(() => isPreparedIndependentConnect(f.storage, installation, '1')).toThrow();
  rmSync(marker); symlinkSync(active, marker);
  expect(() => isPreparedIndependentConnect(f.storage, installation, '1')).toThrow();
});

it('the real prepared entry leaves daily legacy records untouched and refuses a forged isolation flag', () => {
  const f = fixture(), root = join(f.root, '私有 安装目录');
  mkdirSync(join(root, 'activations'), {recursive: true, mode: 0o700}); chmodSync(root, 0o700);
  const installation = {releaseId: 'preview.43', version: '0.3.0-preview.43', target: 'darwin-arm64',
    sourceHash: 'a'.repeat(64), activationId: randomUUID()};
  const put = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value), {mode: 0o600});
  put(join(root, 'independent-trial.json'), {format: 'tongzhou-independent-trial', schemaVersion: 1, port: 4382});
  put(join(root, 'current.json'), {schemaVersion: 1, activationId: installation.activationId, releaseId: installation.releaseId, dataId: installation.activationId});
  put(join(root, 'activations', installation.activationId + '.json'), {...installation, schemaVersion: 1, dataId: installation.activationId});
  const legacy = join(f.root, '.local', 'executor-device'); mkdirSync(legacy, {recursive: true, mode: 0o700});
  const sentinel = join(legacy, 'device-identity.json'); writeFileSync(sentinel, 'daily sentinel', {mode: 0o600});
  const env = {PATH: '', NODE_NO_WARNINGS: '1', RELAY_DEVICE_DATA_DIR: f.storage, RELAY_DEVICE_LEGACY_DIRS: '[]',
    RELAY_PREPARED_CONNECT_INSTALLATION: JSON.stringify(installation), RELAY_PREPARED_CONNECT_ISOLATED: '1',
    ...(process.platform === 'win32' ? {SystemRoot: process.env.SystemRoot, USERPROFILE: process.env.USERPROFILE, LOCALAPPDATA: process.env.LOCALAPPDATA} : {})};
  const status = (override: Record<string, string> = {}) => spawnSync(process.execPath, ['--import', pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href,
    resolve('scripts/device-connect-native.ts'), 'connect-status'], {cwd: f.root, shell: false, encoding: 'utf8', timeout: 30000, env: {...env, ...override}});
  const isolated = status(); expect(isolated.status, isolated.stderr).toBe(0);
  expect(JSON.parse(isolated.stdout)).toMatchObject({stage: 'not_joined'});
  expect(existsSync(f.storage)).toBe(false); expect(readFileSync(sentinel, 'utf8')).toBe('daily sentinel');
  for (const override of [{RELAY_PREPARED_CONNECT_ISOLATED: 'true'}, {RELAY_DEVICE_LEGACY_DIRS: JSON.stringify([legacy])}] as Record<string, string>[]) {
    const invalid = status(override); expect(invalid.status).toBe(1);
    expect(JSON.parse(invalid.stdout)).toMatchObject({diagnosticCode: 'TZ_CONNECT_ARGUMENTS'});
  }
  expect(readFileSync(sentinel, 'utf8')).toBe('daily sentinel');
}, process.platform === 'win32' ? 90000 : 20000);

it('uses a private version-independent identity, leaves source untouched and requires manual approval before registration', async () => {
  const f = fixture();
  const joined = await runNativeDeviceConnect('connect-join', f.storage, f.ticketPath, f.options);
  expect(joined).toMatchObject({state: 'connect', stage: 'awaiting_confirmation', confirmationCode: 'A1B2C3D4', exitCode: 0});
  expect(f.paths).toEqual(['/executor/v1/claim']);
  expect(existsSync(join(f.storage, 'executor-device/device-identity.json'))).toBe(true);
  expect(existsSync(join(f.root, 'source/.local'))).toBe(false);
  expect(await runNativeDeviceConnect('connect-finish', f.storage, undefined, f.options)).toMatchObject({stage: 'unverified', diagnosticCode: 'TZ_CONNECT_FINISH', exitCode: 1});
  expect(f.paths.some(path => path.endsWith('/connections'))).toBe(false);
  expect(await runNativeDeviceConnect('connect-status', f.storage, undefined, f.options)).toMatchObject({stage: 'awaiting_confirmation', exitCode: 0});
  f.approve();
  expect(await runNativeDeviceConnect('connect-status', f.storage, undefined, f.options)).toMatchObject({stage: 'confirmed', exitCode: 0});
  expect(await runNativeDeviceConnect('connect-finish', f.storage, undefined, f.options)).toMatchObject({stage: 'registered', exitCode: 0});
  expect(f.paths.some(path => /task|grant|inspection|heartbeat/.test(path))).toBe(false);
  const identity = readFileSync(join(f.storage, 'executor-device/device-identity.json'));
  expect(await runNativeDeviceConnect('connect-join', f.storage, f.ticketPath, f.options)).toMatchObject({diagnosticCode: 'TZ_CONNECT_EXISTING', exitCode: 1});
  expect(await runNativeDeviceConnect('connect-join', f.storage, join(f.root, '不存在的票.json'), f.options)).toMatchObject({diagnosticCode: 'TZ_CONNECT_EXISTING', exitCode: 1});
  expect(f.paths.filter(path => path === '/executor/v1/claim')).toHaveLength(1);
  expect(readFileSync(join(f.storage, 'executor-device/device-identity.json'))).toEqual(identity);
}, repeatedPrivateAuditTestTimeout);

it('stores only a private HMAC-bound confirmation receipt and restores the valid code in a new process until human confirmation', async () => {
  const f = fixture(); let origin = '';
  const server = createServer(async (request, response) => {
    const result = await f.options.transport(origin + request.url, {method: request.method});
    response.writeHead(result.status, {'content-type': 'application/json'}); response.end(await result.text());
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
  writeFileSync(f.ticketPath, JSON.stringify({...f.ticket, serviceOrigin: origin}));
  try {
    expect(await runNativeDeviceConnect('connect-join', f.storage, f.ticketPath, f.options)).toMatchObject({confirmationCode: 'A1B2C3D4'});
    const receipt = readFileSync(join(f.storage, 'executor-device/device-confirmation-code.json'), 'utf8');
    const identity = JSON.parse(readFileSync(join(f.storage, 'executor-device/device-identity.json'), 'utf8'));
    expect(receipt).not.toContain(identity.deviceToken); expect(receipt).not.toContain(f.ticket.pairingToken);
    const status = async () => {
      const result = await new Promise<{code: number | null; stdout: string; stderr: string}>((resolveResult, reject) => {
        const child = spawn(process.execPath, ['--import', pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href,
          resolve('scripts/device-connect-native.ts'), 'connect-status'], {cwd: f.root, shell: false,
          env: {...process.env, NODE_OPTIONS: '', NODE_PATH: '', RELAY_DEVICE_DATA_DIR: f.storage, RELAY_DEVICE_LEGACY_DIRS: '[]'}});
        let stdout = '', stderr = ''; child.stdout.on('data', chunk => {stdout += chunk;}); child.stderr.on('data', chunk => {stderr += chunk;});
        child.on('error', reject); child.on('close', code => resolveResult({code, stdout, stderr}));
      });
      expect(result.code, result.stderr).toBe(0); expect(result.stderr).toBe('');
      expect(result.stdout.trim().split('\n')).toHaveLength(1); return nativeDeviceConnectFrameSchema.parse(JSON.parse(result.stdout));
    };
    expect(await status()).toMatchObject({stage: 'awaiting_confirmation', confirmationCode: 'A1B2C3D4'});
    f.approve();
    const confirmed = await status(); expect(confirmed.stage).toBe('confirmed'); expect(confirmed.confirmationCode).toBeUndefined();
    expect(readFileSync(join(f.storage, 'executor-device/device-confirmation-code.json'), 'utf8')).toBe(receipt);
    expect(f.paths.filter(path => path === '/executor/v1/claim')).toHaveLength(1);
  } finally {await new Promise<void>((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose()));}
});

it.each(['deviceId', 'origin', 'expiresAt', 'confirmationCode', 'hmac', 'extra'] as const)('rejects confirmation receipt tampering without showing a code or repeating claim: %s', async field => {
  const f = fixture(); await runNativeDeviceConnect('connect-join', f.storage, f.ticketPath, f.options);
  const path = join(f.storage, 'executor-device/device-confirmation-code.json'), raw = JSON.parse(readFileSync(path, 'utf8'));
  raw[field] = field === 'deviceId' ? randomUUID() : field === 'origin' ? 'https://other.invalid' : field === 'expiresAt' ? new Date(Date.now() + 60000).toISOString() :
    field === 'confirmationCode' ? 'FFFFFFFF' : field === 'hmac' ? '0'.repeat(64) : 'SYNTHETIC_EXTRA';
  writeFileSync(path, JSON.stringify(raw));
  const status = await runNativeDeviceConnect('connect-status', f.storage, undefined, f.options);
  expect(status).toMatchObject({stage: 'unverified', diagnosticCode: 'TZ_CONNECT_CONFIRMATION_CACHE', exitCode: 1});
  expect(status.confirmationCode).toBeUndefined();
  expect(await runNativeDeviceConnect('connect-join', f.storage, f.ticketPath, f.options)).toMatchObject({diagnosticCode: 'TZ_CONNECT_EXISTING'});
  expect(f.paths.filter(path => path === '/executor/v1/claim')).toHaveLength(1);
});

it('does not expose cached codes for expired, revoked or older cacheless identities, or reuse an orphan receipt', async () => {
  const f = fixture(); await runNativeDeviceConnect('connect-join', f.storage, f.ticketPath, f.options);
  const expired = await runNativeDeviceConnect('connect-status', f.storage, undefined, {...f.options, clock: () => Date.parse(f.ticket.expiresAt) + 1});
  expect(expired).toMatchObject({stage: 'unverified', diagnosticCode: 'TZ_CONNECT_PENDING'}); expect(expired.confirmationCode).toBeUndefined();
  const transport: typeof fetch = async () => new Response(JSON.stringify({deviceId: JSON.parse(readFileSync(join(f.storage, 'executor-device/device-identity.json'), 'utf8')).deviceId,
    state: 'revoked', canConfirm: false, expiresAt: f.ticket.expiresAt}), {headers: {'content-type': 'application/json'}});
  const revoked = await runNativeDeviceConnect('connect-status', f.storage, undefined, {...f.options, transport});
  expect(revoked.stage).toBe('revoked'); expect(revoked.confirmationCode).toBeUndefined();
  const path = join(f.storage, 'executor-device/device-confirmation-code.json'), receipt = readFileSync(path); rmSync(path);
  const legacy = await runNativeDeviceConnect('connect-status', f.storage, undefined, f.options);
  expect(legacy.stage).toBe('awaiting_confirmation'); expect(legacy.confirmationCode).toBeUndefined();
  expect(legacy.message).toContain('旧版没有可恢复');
  writeFileSync(path, receipt, {mode: 0o600}); rmSync(join(f.storage, 'executor-device/device-identity.json'));
  expect(await runNativeDeviceConnect('connect-join', f.storage, f.ticketPath, f.options)).toMatchObject({diagnosticCode: 'TZ_CONNECT_PENDING'});
  expect(f.paths.filter(path => path === '/executor/v1/claim')).toHaveLength(1);
});

it('status without identity is read-only, works without npm or cwd source and emits one bounded frame', () => {
  const f = fixture();
  const result = spawnSync(process.execPath, ['--import', pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href,
    resolve('scripts/device-connect-native.ts'), 'connect-status'], {
    cwd: f.root, shell: false, encoding: 'utf8', timeout: 15000,
    env: {PATH: '', NODE_NO_WARNINGS: '1', RELAY_DEVICE_DATA_DIR: f.storage,
      ...(process.platform === 'win32' ? {SystemRoot: process.env.SystemRoot, USERPROFILE: process.env.USERPROFILE, LOCALAPPDATA: process.env.LOCALAPPDATA} : {})},
  });
  expect(result.error, result.stderr).toBeUndefined(); expect(result.status, result.stderr).toBe(0); expect(result.stderr).toBe('');
  expect(nativeDeviceConnectFrameSchema.parse(JSON.parse(result.stdout))).toMatchObject({stage: 'not_joined', exitCode: 0});
  expect(result.stdout.trim().split('\n')).toHaveLength(1); expect(existsSync(f.storage)).toBe(false);
});

it('does not ignore legacy identity, pending intent or unknown claim markers to create another identity', async () => {
  const f = fixture(), legacy = join(f.root, '旧版 中文 source/.local/executor-device');
  mkdirSync(legacy, {recursive: true, mode: 0o700});
  for (const name of ['device-identity.json', 'device-connect-intent.json', 'device-connect-attempt.json']) {
    writeFileSync(join(legacy, name), 'legacy sentinel', {mode: 0o600});
    const options = {...f.options, legacyDirectories: [legacy]};
    expect(await runNativeDeviceConnect('connect-join', f.storage, f.ticketPath, options)).toMatchObject({stage: 'unverified', diagnosticCode: 'TZ_CONNECT_LEGACY_IDENTITY', exitCode: 1});
    expect(await runNativeDeviceConnect('connect-status', f.storage, undefined, options)).toMatchObject({diagnosticCode: 'TZ_CONNECT_LEGACY_IDENTITY'});
    expect(readFileSync(join(legacy, name), 'utf8')).toBe('legacy sentinel'); rmSync(join(legacy, name));
  }
  expect(f.paths).toEqual([]); expect(existsSync(f.storage)).toBe(false);
});

it('the public prepared entry detects identity in the old source cwd before reading a new ticket or claiming', () => {
  const f = fixture(), source = join(f.root, '旧版 中文 source'), legacy = join(source, '.local', 'executor-device');
  mkdirSync(legacy, {recursive: true, mode: 0o700});
  const identity = join(legacy, 'device-identity.json'); writeFileSync(identity, 'SYNTHETIC_OLD_IDENTITY', {mode: 0o600});
  const result = spawnSync(process.execPath, ['--import', pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href,
    resolve('scripts/device-connect-native.ts'), 'connect-join', '--ticket', join(f.root, '票根本不存在.json')], {
    cwd: source, encoding: 'utf8', timeout: 15000,
    env: {...process.env, NODE_OPTIONS: '', NODE_PATH: '', RELAY_DEVICE_DATA_DIR: f.storage, RELAY_DEVICE_LEGACY_DIRS: '[]'},
  });
  expect(result.status).toBe(1); expect(result.stderr).toBe('');
  expect(nativeDeviceConnectFrameSchema.parse(JSON.parse(result.stdout))).toMatchObject({diagnosticCode: 'TZ_CONNECT_LEGACY_IDENTITY', exitCode: 1});
  expect(result.stdout).not.toContain('SYNTHETIC_OLD_IDENTITY'); expect(existsSync(f.storage)).toBe(false);
  expect(readFileSync(identity, 'utf8')).toBe('SYNTHETIC_OLD_IDENTITY');
});

it('keeps an ambiguous claim blocked, exposes a fixed diagnostic and never leaks raw errors, token or selected path', async () => {
  const f = fixture(); let calls = 0;
  const transport: typeof fetch = async () => {calls++; throw Error(f.ticket.pairingToken + ' ' + f.ticketPath);};
  const options = {...f.options, transport};
  const result = await runNativeDeviceConnect('connect-join', f.storage, f.ticketPath, options);
  expect(result).toMatchObject({stage: 'unverified', diagnosticCode: 'TZ_CONNECT_JOIN', exitCode: 1});
  expect(JSON.stringify(result)).not.toContain(f.ticket.pairingToken); expect(JSON.stringify(result)).not.toContain(f.ticketPath);
  expect(await runNativeDeviceConnect('connect-join', f.storage, f.ticketPath, options)).toMatchObject({diagnosticCode: 'TZ_CONNECT_PENDING', exitCode: 1});
  expect(calls).toBe(1); expect(existsSync(join(f.storage, 'executor-device/device-connect-attempt.json'))).toBe(true);
});

it('rejects expired tickets, relative storage and unsafe private-directory links before claiming', async () => {
  const f = fixture();
  expect(await runNativeDeviceConnect('connect-join', 'relative', f.ticketPath, f.options)).toMatchObject({diagnosticCode: 'TZ_CONNECT_STORAGE', exitCode: 1});
  writeFileSync(f.ticketPath, JSON.stringify({...f.ticket, expiresAt: new Date(Date.now() - 1000).toISOString()}));
  expect(await runNativeDeviceConnect('connect-join', f.storage, f.ticketPath, f.options)).toMatchObject({diagnosticCode: 'TZ_CONNECT_TICKET', exitCode: 1});
  if (process.platform !== 'win32') {
    const target = join(f.root, 'ordinary'); mkdirSync(target, {mode: 0o700});
    const link = join(f.root, 'linked-storage'); symlinkSync(target, link);
    expect(await runNativeDeviceConnect('connect-status', link, undefined, f.options)).toMatchObject({diagnosticCode: 'TZ_CONNECT_STORAGE', exitCode: 1});
    const shared = join(f.root, 'shared-storage'); mkdirSync(shared, {mode: 0o755});
    // A private inherited umask can mask mkdir's mode; exercise an actually unsafe directory.
    chmodSync(shared, 0o755); expect(statSync(shared).mode & 0o777).toBe(0o755);
    expect(await runNativeDeviceConnect('connect-status', shared, undefined, f.options)).toMatchObject({diagnosticCode: 'TZ_CONNECT_STORAGE', exitCode: 1});
  }
  expect(f.paths).toEqual([]);
});

it('the public entry rejects extra executable arguments without creating identity or printing secrets', () => {
  const f = fixture();
  const result = spawnSync(process.execPath, ['--import', pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href,
    resolve('scripts/device-connect-native.ts'), 'connect-status', '--command', 'secret sentinel'], {
    cwd: f.root, encoding: 'utf8', timeout: 15000, env: {...process.env, NODE_OPTIONS: '', NODE_PATH: '', RELAY_DEVICE_DATA_DIR: f.storage},
  });
  expect(result.status).toBe(1); expect(result.stderr).toBe('');
  expect(nativeDeviceConnectFrameSchema.parse(JSON.parse(result.stdout))).toMatchObject({diagnosticCode: 'TZ_CONNECT_ARGUMENTS', exitCode: 1});
  expect(result.stdout).not.toContain('secret sentinel'); expect(existsSync(f.storage)).toBe(false);
});
