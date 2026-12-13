import {afterEach, describe, expect, it, vi} from 'vitest';
import fs from 'node:fs/promises';
import {constants, createReadStream} from 'node:fs';
import {spawn} from 'node:child_process';
import type {ChildProcess} from 'node:child_process';
import {createHash, randomBytes, randomUUID} from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {Store} from '../apps/server/src/store.js';
import {backup, restore} from '../scripts/backup.js';
import {admissionControl, startAdmissionProxy} from '../scripts/cloud-admission-proxy.js';
import type {AdmissionProxyConfig, AdmissionStatus} from '../scripts/cloud-admission-proxy.js';
import {coldBackupInputIdentity, inspectColdWorkState} from '../scripts/cloud-systemd-backup.js';
import type {SystemdBackupProfile} from '../scripts/cloud-systemd-backup.js';
import type {ColdBackupAdapters, ColdServiceObservation} from '../scripts/cloud-cold-backup.js';
import {gatedBackupCli, inspectGatedAdmission, openPreparedAdmission, parseGatedBackupConfig, prepareGatedOwner, runGatedColdBackup} from '../scripts/cloud-gated-backup.js';
import type {GatedBackupBindings, GatedBackupConfig} from '../scripts/cloud-gated-backup.js';

// Real HTTP/Unix, child-process lifetime, SQLite and backup/restore on this host.
// Service/edge observations are explicit synthetic bindings, not systemd/TLS.
const uid = process.getuid!(), serviceIdentity = '1'.repeat(64), sourceIdentity = '2'.repeat(64);
const hash = (v: Buffer | string) => createHash('sha256').update(v).digest('hex');
const fileHash = async (p: string) => {const h = createHash('sha256'); for await (const b of createReadStream(p)) h.update(b); return h.digest('hex');};
const nodeHash = fileHash(process.execPath), fixtures: {cleanup(): Promise<void>}[] = [];
const deferred = () => {let resolve!: () => void; const promise = new Promise<void>(r => {resolve = r;}); return {promise, resolve};};
const delay = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
async function freePort() {const s = net.createServer(); await new Promise<void>(r => s.listen(0, '127.0.0.1', r)); const p = (s.address() as net.AddressInfo).port; await new Promise<void>(r => s.close(() => r())); return p;}
async function request(port: number, path = '/', headers: http.OutgoingHttpHeaders = {}) {return new Promise<{status: number; text: string}>((resolve, reject) => {const req = http.get({host: '127.0.0.1', port, path, agent: false, headers}, res => {const chunks: Buffer[] = []; res.on('data', b => chunks.push(b)); res.once('end', () => resolve({status: res.statusCode!, text: Buffer.concat(chunks).toString()})); res.on('error', reject);}); req.on('error', reject);});}
const parse = async (p: string) => JSON.parse(await fs.readFile(p, 'utf8'));
async function fixture() {
  const root = resolve(`.local/g-${randomBytes(4).toString('hex')}`); await fs.mkdir(root, {mode: 0o700}); const dataRoot = join(root, 'd'), stateRoot = join(root, 's'), managementRoot = join(root, 'm'), jobs = join(root, 'j'); for (const p of [dataRoot, stateRoot, managementRoot, jobs]) await fs.mkdir(p, {mode: 0o700});
  const store = new Store(join(dataRoot, 'data')); store.put('document', {id: randomUUID(), title: '合成接线验证', content: 'nonempty synthetic backup document'}); store.close();
  const artifact = randomUUID(); await fs.mkdir(join(dataRoot, 'artifacts', artifact), {recursive: true, mode: 0o700}); await fs.writeFile(join(dataRoot, 'artifacts', artifact, 'document.md'), 'synthetic independent restore evidence', {mode: 0o600});
  const upstreamPort = await freePort(), listenPort = await freePort(), backendPath = join(root, 'backend.mjs');
  await fs.writeFile(backendPath, `import http from 'node:http';
const held=new Set();const server=http.createServer((req,res)=>{if(req.url==='/release'){for(const r of held)r.end('end');res.end('released');return;}if(req.url==='/sse'){res.writeHead(200,{'content-type':'text/event-stream'});held.add(res);res.on('close',()=>held.delete(res));res.write('data: synthetic\\n\\n');return;}req.resume();req.on('end',()=>{res.writeHead(200,{'connection':'close'});res.end('synthetic backend');});});server.listen(${upstreamPort},'127.0.0.1',()=>process.stdout.write('ready\\n'));process.on('SIGTERM',()=>server.close(()=>process.exit(0)));`, {mode: 0o600});
  let child: ChildProcess | undefined, instance = randomUUID(), stopped: string | null = null, workOverride: 'idle' | 'busy' | 'unknown' | undefined, sourceSafe = true, routeEpoch = 'synthetic-edge-one';
  const launch = async () => {instance = randomUUID(); child = spawn(process.execPath, [backendPath], {stdio: ['ignore', 'pipe', 'ignore']}); await new Promise<void>((accept, reject) => {const deadline = setTimeout(() => reject(Error('synthetic backend startup timeout')), 3000); child!.stdout!.once('data', () => {clearTimeout(deadline); accept();}); child!.once('error', e => {clearTimeout(deadline); reject(e);}); child!.once('exit', () => {clearTimeout(deadline); reject(Error('synthetic backend exited'));});});};
  const shutdown = async () => {if (!child || child.exitCode !== null) return; const current = child; await new Promise<void>((accept, reject) => {current.once('exit', (code, signal) => code === 0 && signal === null ? accept() : reject(Error('synthetic backend did not exit cleanly'))); current.kill('SIGTERM');}); child = undefined;}; await launch();
  const admission: AdmissionProxyConfig = {format: 'tongzhou-admission-proxy-v1', serviceUid: uid, nodePath: process.execPath, nodeSha256: await nodeHash, sourcePath: fileURLToPath(new URL('../scripts/cloud-admission-proxy.ts', import.meta.url)), sourceSha256: await fileHash(fileURLToPath(new URL('../scripts/cloud-admission-proxy.ts', import.meta.url))), stateRoot, controlSocket: join(stateRoot, 'c'), dataRoot, listenPort, upstreamPort, publicOrigin: 'https://localhost:2444', edgeIp: '127.0.0.1'}, admissionConfigPath = join(root, 'a.json'); await fs.writeFile(admissionConfigPath, JSON.stringify(admission), {mode: 0o600}); const gate = await startAdmissionProxy(admissionConfigPath, {testOwnerUid: uid});
  const profile: SystemdBackupProfile = {format: 'tongzhou-systemd-backup-v1', unit: 'tongzhou-gated-synthetic.service', serviceUser: 'tongzhou', serviceUid: uid, workingDirectory: '/opt/tongzhou/gated-synthetic-source', dataRoot, nodePath: process.execPath, nodeSha256: await nodeHash, publicSourceManifestPath: '/opt/tongzhou/synthetic-source.json', publicSourceManifestSha256: sourceIdentity, unitFiles: [{path: '/etc/systemd/system/tongzhou-gated-synthetic.service', sha256: sourceIdentity}], port: upstreamPort, publicOrigin: admission.publicOrigin, serviceMode: 'friends', trustedProxyIps: ['127.0.0.1'], expectedDatabaseSchemaVersion:23,startStopPrivilege: 'direct'};
  const profilePath = join(root, 'p.json'), routeProfilePath = join(root, 'r.json'), configPath = join(root, 'g.json'); await fs.writeFile(profilePath, JSON.stringify(profile), {mode: 0o600}); await fs.writeFile(routeProfilePath, JSON.stringify({synthetic: true}), {mode: 0o600});
  const config: GatedBackupConfig = {format: 'tongzhou-gated-backup-v1', profilePath, profileSha256: await fileHash(profilePath), serviceConfigurationIdentity: serviceIdentity, serviceSourceIdentity: sourceIdentity, admissionConfigPath, admissionConfigSha256: await fileHash(admissionConfigPath), routeProfilePath, routeProfileSha256: await fileHash(routeProfilePath), dataRoot, managementRoot, drainTimeoutMs: 180}; await fs.writeFile(configPath, JSON.stringify(config), {mode: 0o600});
  const status = async () => await admissionControl(admission.controlSocket, {action: 'status'}) as AdmissionStatus;
  const inspect = async (): Promise<ColdServiceObservation> => {const active = Boolean(child && child.exitCode === null); return {configurationIdentity: serviceIdentity, sourceIdentity, sourceSafe, state: active ? 'active' : 'inactive', pid: active ? child!.pid! : 0, instanceId: active ? instance : null, stoppedInstanceId: active ? null : stopped, cleanStop: !active && stopped !== null, processesStopped: !active, listenerClosed: !active, ready: active && (await request(upstreamPort)).status === 200, coldDataIdentity: active ? null : await coldBackupInputIdentity(dataRoot,23)};};
  const calls = {stop: vi.fn(async (s: ColdServiceObservation) => {stopped = s.instanceId; await shutdown();}), start: vi.fn(async () => {await launch();}), backup: vi.fn(backup), restore: vi.fn(restore), close: vi.fn(async () => undefined)};
  const adapters: ColdBackupAdapters = {inspect, beforeStop: async s => ({configurationIdentity: serviceIdentity, pid: s.pid, instanceId: s.instanceId, workState: workOverride ?? await inspectColdWorkState(dataRoot,23)}), stop: calls.stop, start: calls.start, backup: calls.backup, restore: calls.restore};
  const bindings: GatedBackupBindings = {configOwnerUid: uid, entryPath: join(profile.workingDirectory, 'scripts/cloud-gated-backup.ts'), adapter: async () => ({configurationIdentity: serviceIdentity, sourceIdentity, adapters, close: calls.close, probeReference: async () => undefined}), gateRuntime: async (_c, _p, s) => hash('synthetic-real-socket:' + s.instanceId), route: async () => ({format: 'tongzhou-nginx-admission-observation-v1', profileIdentity: config.routeProfileSha256, configurationIdentity: sourceIdentity, sourceIdentity, activationReceiptSha256: sourceIdentity, edgeInstanceId: routeEpoch, publicOrigin: admission.publicOrigin, listenPort: 2444, gatePort: listenPort, upstreamPort, ready: true})};
  const headers = {host: 'localhost:2444', 'x-forwarded-proto': 'https', 'x-forwarded-for': '203.0.113.5'};
  const prepare = () => prepareGatedOwner(configPath, {bindings}), open = () => openPreparedAdmission(configPath, {bindings});
  const bootstrap = async () => {expect(await prepare()).toMatchObject({status: 'complete', gateRecovery: 'closed'}); expect(await open()).toMatchObject({status: 'complete', gateRecovery: 'reopened'});};
  const run = async (signal?: AbortSignal, hooks: {backup?: ColdBackupAdapters['backup']; restore?: ColdBackupAdapters['restore']} = {}) => {const job = join(jobs, randomUUID()); await fs.mkdir(job, {mode: 0o700}); return {job, result: await runGatedColdBackup(configPath, {dataRoot, configurationIdentity: serviceIdentity, backupTarget: join(job, 'backup'), verificationTarget: join(job, 'verification'), receiptPath: join(job, 'core.json'), signal}, {bindings, ...hooks})};};
  const stream = () => new Promise<{req: http.ClientRequest; res: http.IncomingMessage}>((accept, reject) => {const req = http.get({host: '127.0.0.1', port: listenPort, path: '/sse', headers, agent: false}, res => {res.once('data', () => accept({req, res})); res.on('error', () => undefined);}); req.on('error', reject);});
  const f = {root, dataRoot, managementRoot, jobs, configPath, config, admission, gate, bindings, adapters, calls, status, prepare, open, bootstrap, run, stream, shutdown, inspect, headers, request: () => request(listenPort, '/', headers), get pid() {return child?.pid;}, set work(value: typeof workOverride) {workOverride = value;}, set sourceSafe(value: boolean) {sourceSafe = value;}, set routeEpoch(value: string) {routeEpoch = value;}, async cleanup() {if (child) await request(upstreamPort, '/release').catch(() => undefined); await gate.close().catch(() => undefined); await shutdown(); await fs.rm(root, {recursive: true, force: true});}};
  fixtures.push(f); return f;
}
afterEach(async () => {vi.restoreAllMocks(); for (const f of fixtures.splice(0)) await f.cleanup();});

describe('gated local cold-backup coordination', () => {
  it('requires pinned local configuration, bounded deadlines and separate private roots', async () => {
    const f = await fixture(); expect(Object.isFrozen(parseGatedBackupConfig(f.config))).toBe(true);
    for (const change of [{command: '/bin/sh'}, {profileSha256: {}}, {drainTimeoutMs: 0}, {drainTimeoutMs: 300001}, {dataRoot: f.managementRoot}, {routeProfilePath: join(f.managementRoot, 'r')}, {publicUrl: 'https://example.test'}]) expect(() => parseGatedBackupConfig({...f.config, ...change})).toThrow(/^E_GATED_/);
    await fs.chmod(f.configPath, 0o666); expect(await f.prepare()).toMatchObject({status: 'failed', receiptSaved: false}); expect(f.calls.stop).not.toHaveBeenCalled(); expect((await f.status()).mode).toBe('closed');
  });
  it('persists a private owner before claiming a fresh gate, never opens or starts implicitly', async () => {
    const f = await fixture(); const r = await f.prepare(); expect(r).toMatchObject({status: 'complete', gateRecovery: 'closed', receiptSaved: true, lockRetained: false}); expect(await f.status()).toMatchObject({mode: 'drained', drained: true, activeRequests: 0}); expect((await f.request()).status).toBe(503); expect(f.calls.stop).not.toHaveBeenCalled(); expect(f.calls.start).not.toHaveBeenCalled();
    const owner = await parse(join(f.managementRoot, `owner-${f.gate.instanceId}.json`)); expect(owner.ownerToken).toMatch(/^[a-f0-9]{64}$/); expect(JSON.stringify(r)).not.toContain(owner.ownerToken); expect((await fs.stat(join(f.managementRoot, `owner-${f.gate.instanceId}.json`))).mode & 0o777).toBe(0o600);
    expect(await f.prepare()).toMatchObject({status: 'failed', error: 'E_GATE_NOT_FRESH'}); expect((await f.status()).mode).toBe('drained'); expect(await f.open()).toMatchObject({status: 'complete', gateRecovery: 'reopened'});
  });
  it('refuses an already-open unknown owner without replacing it', async () => {
    const f = await fixture(), lease = {instanceId: f.gate.instanceId, attemptId: randomUUID(), ownerToken: randomBytes(32).toString('hex')}; await admissionControl(f.admission.controlSocket, {action: 'drain', ...lease}); await admissionControl(f.admission.controlSocket, {action: 'reopen', ...lease});
    const {result} = await f.run(); expect(result).toMatchObject({status: 'failed', error: 'E_GATE_UNMANAGED_OWNER', core: null}); expect((await f.status()).mode).toBe('open'); expect(f.calls.stop).not.toHaveBeenCalled(); expect((await fs.readdir(f.managementRoot)).some(n => n.startsWith('owner-'))).toBe(false);
  });
  it('rejects initially closed and inactive inputs without automatically opening or starting', async () => {
    const f = await fixture(); expect((await f.run()).result.error).toBe('E_GATE_INITIAL_CLOSED'); await f.prepare(); await f.shutdown(); expect(await f.open()).toMatchObject({status: 'failed', error: 'E_BACKEND_NOT_READY'}); expect((await f.status()).mode).toBe('drained'); expect(f.calls.start).not.toHaveBeenCalled(); expect(f.calls.backup).not.toHaveBeenCalled();
  });
  it('backs up nonempty SQLite and artifacts, independently restores, and reuses only the same instance owner across jobs', async () => {
    const f = await fixture(); await f.bootstrap(); const ownerPath = join(f.managementRoot, `owner-${f.gate.instanceId}.json`), ownerBytes = await fs.readFile(ownerPath), originalPid = f.pid;
    const {job, result} = await f.run(); expect(result).toMatchObject({status: 'complete', gateRecovery: 'reopened', lockRetained: false, receiptSaved: true, core: {status: 'complete', stopCalled: true, startCalled: true, serviceRecovery: 'restored', backupCompleted: true, verificationCompleted: true}}); expect(f.pid).not.toBe(originalPid); expect((await f.request()).status).toBe(200);
    const db = new DatabaseSync(join(job, 'verification/data/workbench.sqlite'), {readOnly: true}); expect((db.prepare("SELECT COUNT(*) AS count FROM objects WHERE kind='document'").get() as {count: number}).count).toBe(1); db.close(); expect((await parse(join(job, 'backup/manifest.json'))).files.length).toBeGreaterThan(1);
    const second = (await f.run()).result; expect(second.status).toBe('complete'); expect(second.attemptId).not.toBe(result.attemptId); expect(await fs.readFile(ownerPath)).toEqual(ownerBytes); expect(f.calls.stop).toHaveBeenCalledTimes(2); expect(f.calls.start).toHaveBeenCalledTimes(2); expect(await inspectGatedAdmission(f.configPath, {bindings: f.bindings})).toMatchObject({coordinatorLockHeld: false, gate: {mode: 'open'}});
  });
  it('times out a real continuing SSE, cancels its own drain, and never stops or copies', async () => {
    const f = await fixture(); await f.bootstrap(); const held = await f.stream(), pid = f.pid; const {result} = await f.run(); expect(result).toMatchObject({status: 'failed', error: 'E_DRAIN_DEADLINE', gateRecovery: 'cancelled', core: null, lockRetained: false}); expect(await f.status()).toMatchObject({mode: 'open', drained: false, activeRequests: 1}); expect(held.res.destroyed).toBe(false); expect((await f.request()).status).toBe(200); expect(f.pid).toBe(pid); expect(f.calls.stop).not.toHaveBeenCalled(); expect(f.calls.backup).not.toHaveBeenCalled(); held.req.destroy();
  });
  it('cancels a known busy race before stop while unknown work remains closed and retained', async () => {
    const f = await fixture(); await f.bootstrap(); const before = f.adapters.beforeStop; let count = 0; f.adapters.beforeStop = async s => {if (++count === 2) f.work = 'busy'; return before(s);}; const busy = (await f.run()).result; expect(busy).toMatchObject({status: 'failed', error: 'E_WORK_BUSY', gateRecovery: 'cancelled'}); expect(f.calls.stop).not.toHaveBeenCalled();
    f.work = undefined; count = 0; f.adapters.beforeStop = async s => {if (++count === 2) f.work = 'unknown'; return before(s);}; const unknown = (await f.run()).result; expect(unknown).toMatchObject({status: 'failed', error: 'E_WORK_UNKNOWN', gateRecovery: 'blocked', lockRetained: true}); expect((await f.status()).mode).toBe('drained'); expect(f.calls.stop).not.toHaveBeenCalled();
  });
  it('recognizes busy during the core recheck without treating its stop intent as an actual stop', async () => {
    const f = await fixture(); await f.bootstrap(); const before = f.adapters.beforeStop; let count = 0; f.adapters.beforeStop = async s => {if (++count === 3) f.work = 'busy'; return before(s);}; const result = (await f.run()).result;
    expect(result).toMatchObject({status: 'failed', error: 'E_WORK_BUSY', gateRecovery: 'cancelled', core: {stopCalled: false}}); expect(f.calls.stop).not.toHaveBeenCalled(); expect(f.calls.backup).not.toHaveBeenCalled(); expect((await f.status()).mode).toBe('open');
  });
  it('keeps unknown work closed even when it becomes idle before recovery observation', async () => {
    const f = await fixture(); await f.bootstrap(); const before = f.adapters.beforeStop; let count = 0; f.adapters.beforeStop = async s => {if (++count === 4) return {...await before(s), workState: 'unknown'}; return before(s);}; const result = (await f.run()).result;
    expect(result).toMatchObject({status: 'failed', error: 'E_WORK_UNKNOWN', gateRecovery: 'blocked', lockRetained: true, core: {stopCalled: true, serviceRecovery: 'original-still-running'}}); expect(f.calls.stop).not.toHaveBeenCalled(); expect(f.calls.start).not.toHaveBeenCalled(); expect((await f.status()).mode).toBe('drained');
  });
  it('recovers the real backend and admission after a copy failure while retaining the original failure', async () => {
    const f = await fixture(); await f.bootstrap(); const pid = f.pid, copy = vi.fn(async () => {throw Object.assign(Error('synthetic private error detail'), {code: 'EACCES'});}); const {result} = await f.run(undefined, {backup: copy}); expect(result).toMatchObject({status: 'failed', error: 'E_BACKUP_FAILED', gateRecovery: 'reopened', core: {serviceRecovery: 'restored', stopCalled: true, startCalled: true, status: 'failed'}}); expect(f.pid).not.toBe(pid); expect((await f.request()).status).toBe(200); expect(copy).toHaveBeenCalledTimes(1); expect(f.calls.start).toHaveBeenCalledTimes(1); expect(JSON.stringify(result)).not.toContain('private error');
  });
  it('waits for an in-progress real copy before cancellation recovery and then reports failed', async () => {
    const f = await fixture(); await f.bootstrap(); const entered = deferred(), release = deferred(), cancel = new AbortController(); let settled = false;
    const task = f.run(cancel.signal, {backup: async (root, target) => {entered.resolve(); await release.promise; return backup(root, target);}}).then(r => {settled = true; return r;}); await entered.promise; cancel.abort(); await delay(35); expect(settled).toBe(false); expect(f.pid).toBeUndefined(); expect((await f.status()).mode).toBe('drained'); expect(f.calls.start).not.toHaveBeenCalled(); release.resolve(); const {result} = await task; expect(result).toMatchObject({status: 'failed', error: 'E_CANCELLED', gateRecovery: 'reopened', core: {backupCompleted: true, verificationCompleted: false, serviceRecovery: 'restored'}}); expect((await f.request()).status).toBe(200); expect(f.calls.start).toHaveBeenCalledTimes(1);
  });
  it('records cancellation arriving during admission recovery without undoing verified recovery', async () => {
    const f = await fixture(); await f.bootstrap(); const cancel = new AbortController(); f.bindings.control = async (socket, command) => {const result = await admissionControl(socket, command); if (command.action === 'reopen') cancel.abort(); return result;}; const result = (await f.run(cancel.signal)).result;
    expect(result).toMatchObject({status: 'failed', error: 'E_CANCELLED', gateRecovery: 'reopened', receiptSaved: true, lockRetained: false, core: {status: 'complete', serviceRecovery: 'restored'}}); expect((await f.status()).mode).toBe('open'); expect(f.calls.start).toHaveBeenCalledTimes(1);
  });
  it('does not reopen when the route generation changes even though the cold core restores the service', async () => {
    const f = await fixture(); await f.bootstrap(); const {result} = await f.run(undefined, {backup: async (root, target) => {const r = await backup(root, target); f.routeEpoch = 'synthetic-reloaded-edge'; return r;}}); expect(result.status).toBe('failed'); expect(result.gateRecovery).toBe('blocked'); expect(result.lockRetained).toBe(true); expect(result.core?.serviceRecovery).toBe('restored'); expect((await f.status()).mode).toBe('drained'); expect((await request(f.admission.upstreamPort)).status).toBe(200);
  });
  it('closes its exact existing open gate when the entry route witness is unknown, without stopping the backend', async () => {
    const f = await fixture(); await f.bootstrap(); const held = await f.stream(); f.bindings.route = async () => {throw Object.assign(Error('synthetic route proof unavailable'), {code: 'E_ROUTE_ROOT_INSPECTION'});}; const result = (await f.run()).result;
    expect(result).toMatchObject({status: 'failed', error: 'E_ROUTE_ROOT_INSPECTION', gateRecovery: 'blocked', gateState: 'draining', lockRetained: true, emergencyError: null, core: null}); expect(result.emergencyAttemptId).toMatch(/^[a-f0-9-]{36}$/); expect(await f.status()).toMatchObject({mode: 'draining', drained: false, activeRequests: 1}); expect(held.res.destroyed).toBe(false); expect((await f.request()).status).toBe(503); expect(f.calls.stop).not.toHaveBeenCalled(); expect(f.calls.backup).not.toHaveBeenCalled(); held.req.destroy();
  });
  it('compensates a route change during reopening with one new drain and preserves the failed result', async () => {
    const f = await fixture(); await f.bootstrap(); const commands: string[] = []; f.bindings.control = async (socket, command) => {commands.push(command.action); const result = await admissionControl(socket, command); if (command.action === 'reopen') f.routeEpoch = 'synthetic-edge-changed-during-reopen'; return result;}; const result = (await f.run()).result;
    expect(result).toMatchObject({status: 'failed', gateRecovery: 'blocked', gateError: 'E_ROUTE_CHANGED', gateState: 'drained', emergencyError: null, lockRetained: true, core: {serviceRecovery: 'restored'}}); expect(commands.filter(c => c === 'drain')).toHaveLength(2); expect(commands.filter(c => c === 'reopen')).toHaveLength(1); expect(f.calls.stop).toHaveBeenCalledTimes(1); expect(f.calls.start).toHaveBeenCalledTimes(1); expect((await f.status()).mode).toBe('drained'); expect((await f.request()).status).toBe(503);
  });
  it('compensates a route-proof failure during the explicit first opening too', async () => {
    const f = await fixture(); await f.prepare(); const route = f.bindings.route!; let opened = false; f.bindings.control = async (socket, command) => {const result = await admissionControl(socket, command); if (command.action === 'reopen') opened = true; return result;}; f.bindings.route = async (...args) => {if (opened) throw Error('synthetic witness transport failure'); return route(...args);}; const result = await f.open();
    expect(result).toMatchObject({status: 'failed', error: 'E_ROUTE_OBSERVATION', gateRecovery: 'blocked', gateState: 'drained', lockRetained: true, emergencyError: null}); expect((await f.status()).mode).toBe('drained'); expect(f.calls.stop).not.toHaveBeenCalled(); expect(f.calls.start).not.toHaveBeenCalled();
  });
  it('refuses changed owner/configuration and cold locks before explicit opening', async () => {
    const f = await fixture(); await f.prepare(); const lock = join(f.dataRoot, '.tongzhou-cold-backup.lock'); await fs.writeFile(lock, 'synthetic held cold lock', {mode: 0o600}); expect(await f.open()).toMatchObject({status: 'failed', error: 'E_BACKEND_COLD_LOCK'}); await fs.unlink(lock);
    const ownerPath = join(f.managementRoot, `owner-${f.gate.instanceId}.json`), owner = await parse(ownerPath); owner.ownerToken = randomBytes(32).toString('hex'); await fs.writeFile(ownerPath, JSON.stringify(owner), {mode: 0o600}); expect(await f.open()).toMatchObject({status: 'failed', error: 'E_CONTROL_OWNER'}); expect((await f.status()).mode).toBe('drained');
  });
  it('queries the same attempt after lost drain/reopen replies without sending either action twice', async () => {
    const f = await fixture(); const commands: string[] = []; f.bindings.control = async (socket, command) => {commands.push(command.action); const result = await admissionControl(socket, command); if (command.action !== 'status') throw Error('synthetic reply lost after commit'); return result;}; expect(await f.prepare()).toMatchObject({status: 'complete', gateRecovery: 'closed'}); expect(await f.open()).toMatchObject({status: 'complete'}); const result = (await f.run()).result; expect(result.status).toBe('complete'); expect(commands.filter(a => a === 'drain')).toHaveLength(2); expect(commands.filter(a => a === 'reopen')).toHaveLength(2); expect(f.calls.stop).toHaveBeenCalledTimes(1); expect(f.calls.start).toHaveBeenCalledTimes(1);
  });
  it('rejects concurrent jobs without a second drain/stop/copy and retains unknown existing locks', async () => {
    const f = await fixture(); await f.bootstrap(); const entered = deferred(), release = deferred(); const first = f.run(undefined, {backup: async (root, target) => {entered.resolve(); await release.promise; return backup(root, target);}}); await entered.promise; const second = (await f.run()).result; expect(second).toMatchObject({status: 'failed', error: 'E_GATED_LOCK_HELD', lockRetained: true}); expect(f.calls.stop).toHaveBeenCalledTimes(1); release.resolve(); expect((await first).result.status).toBe('complete');
    const lock = join(f.managementRoot, '.gated-backup.lock'); await fs.writeFile(lock, 'unknown existing lock', {mode: 0o600}); expect((await f.run()).result.error).toBe('E_GATED_LOCK_HELD'); expect(await fs.readFile(lock, 'utf8')).toBe('unknown existing lock');
  });
  it('blocks later jobs if terminal publication succeeds but lock-removal durability fails', async () => {
    const f = await fixture(); await f.bootstrap(); const original = fs.open.bind(fs); let failed = false;
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const h = await original(...args); if (!failed && args[0] === f.managementRoot && Number(args[1]) === (constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY) && f.calls.start.mock.calls.length && !await fs.lstat(join(f.managementRoot, '.gated-backup.lock')).catch(() => null)) {failed = true; return new Proxy(h, {get(target, key) {if (key === 'sync') return async () => {throw Error('synthetic final directory sync failure');}; const value = Reflect.get(target, key, target); return typeof value === 'function' ? value.bind(target) : value;}});} return h;
    });
    const result = (await f.run()).result; expect(result).toMatchObject({status: 'failed', error: 'E_GATED_FINALIZATION'}); expect(failed).toBe(true); expect((await parse(join(f.managementRoot, '.finalization-failed.json'))).jobId).toBe(result.jobId); expect((await f.run()).result.error).toBe('E_GATED_FINALIZATION_BARRIER'); expect(f.calls.stop).toHaveBeenCalledTimes(1); expect((await f.status()).mode).toBe('open');
  });
  it('rejects CLI arbitrary commands and relative paths using safe codes only', async () => {
    for (const argv of [[], ['run', '--config', '/x', '--command', '/bin/sh'], ['inspect', '--config', '../private']]) {const output: unknown[] = []; expect(await gatedBackupCli(argv, r => output.push(r))).toBe(1); expect(output).toHaveLength(1); expect(output[0]).toMatchObject({format: 'tongzhou-gated-backup-error-v1', error: expect.stringMatching(/^E_GATED_/)});}
  });
});
