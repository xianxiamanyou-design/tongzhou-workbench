/** Trusted local maintenance. Public HTTP draining is additional evidence;
 * the existing cold core and Linux adapter remain the authority for stopping,
 * cold data, and recovery. This module installs nothing and retries no action.
 */
import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import type {BigIntStats} from 'node:fs';
import type {FileHandle} from 'node:fs/promises';
import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {dirname, isAbsolute, join, relative, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {admissionControl, parseAdmissionProxyConfig} from './cloud-admission-proxy.js';
import type {AdmissionCommand, AdmissionProxyConfig, AdmissionStatus} from './cloud-admission-proxy.js';
import {runColdBackup} from './cloud-cold-backup.js';
import type {ColdBackupAdapters, ColdBackupOptions, ColdBackupReceipt, ColdServiceObservation} from './cloud-cold-backup.js';
import {createSystemdBackupAdapter, parseSystemdBackupProfile, procText, withMaintenanceSignals} from './cloud-systemd-backup.js';
import type {SystemdBackupProfile} from './cloud-systemd-backup.js';
import {publishBackupEvidence} from './cloud-backup-operations.js';
import {createNginxAdmissionWitness, parseNginxAdmissionProfile} from './cloud-nginx-admission-route.js';

export interface GatedBackupConfig {
  format: 'tongzhou-gated-backup-v1';
  profilePath: string; profileSha256: string; serviceConfigurationIdentity: string; serviceSourceIdentity: string;
  admissionConfigPath: string; admissionConfigSha256: string;
  routeProfilePath: string; routeProfileSha256: string;
  dataRoot: string; managementRoot: string; drainTimeoutMs: number;
}
export interface GatedBackupResult {
  format: 'tongzhou-gated-backup-result-v1'; action: 'prepare-owner' | 'open-prepared' | 'run'; jobId: string;
  status: 'complete' | 'failed'; configurationIdentity: string | null; gateInstanceId: string | null; attemptId: string | null;
  originalInstanceId: string | null; finalInstanceId: string | null;
  gateRecovery: 'not-required' | 'reopened' | 'cancelled' | 'closed' | 'blocked' | 'unknown';
  gateState: AdmissionStatus['mode'] | null; emergencyAttemptId: string | null; emergencyError: string | null;
  error: string | null; gateError: string | null; core: ColdBackupReceipt | null; receiptSaved: boolean; lockRetained: boolean;
}
type Managed = Awaited<ReturnType<typeof createSystemdBackupAdapter>>;
/** Explicit synthetic seams for local tests, never accepted by the CLI/config. */
export interface GatedBackupBindings {
  configOwnerUid?: number; entryPath?: string;
  adapter?(profile: Readonly<SystemdBackupProfile>): Promise<Managed>;
  gateRuntime?(config: Readonly<AdmissionProxyConfig>, configPath: string, status: Readonly<AdmissionStatus>): Promise<string>;
  route?(profilePath: string, profileSha256: string): Promise<Record<string, unknown>>;
  control?(socket: string, command: AdmissionCommand): ReturnType<typeof admissionControl>;
}
interface Owner {
  format: 'tongzhou-gated-owner-v1'; configurationIdentity: string; gateInstanceId: string; gateRuntimeIdentity: string;
  gateConfigurationIdentity: string; gateSourceIdentity: string; attemptId: string; ownerToken: string;
}
class GatedError extends Error {code: string; constructor(code: string) {super(code); this.code = code;}}
function need(value: unknown, code: string): asserts value {if (!value) throw new GatedError(code);}
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const sha = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const uuid = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v);
const sameInode = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino;
const sameFile = (a: BigIntStats, b: BigIntStats) => sameInode(a, b) && a.size === b.size && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs && a.mode === b.mode && a.uid === b.uid && a.nlink === b.nlink;
const ownFile = (s: BigIntStats, uid: number) => s.isFile() && !s.isSymbolicLink() && s.nlink === 1n && s.uid === BigInt(uid) && (s.mode & 0o7777n) === 0o600n;
const code = (e: unknown, fallback: string) => {const value = e && typeof e === 'object' && 'code' in e ? e.code : undefined; return typeof value === 'string' && /^E_[A-Z0-9_]{1,80}$/.test(value) ? value : fallback;};
function path(v: unknown): asserts v is string {need(typeof v === 'string' && isAbsolute(v) && resolve(v) === v && v.length <= 4096 && !/[\\\x00-\x1f\x7f]/.test(v), 'E_GATED_PATH');}
function fields(v: unknown, keys: string[]): asserts v is Record<string, any> {need(v !== null && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k)), 'E_GATED_FIELDS');}
const beneath = (a: string, b: string) => {const r = relative(a, b); return !r || r !== '..' && !r.startsWith('../') && !isAbsolute(r);};
export function parseGatedBackupConfig(raw: unknown): Readonly<GatedBackupConfig> {
  fields(raw, ['format', 'profilePath', 'profileSha256', 'serviceConfigurationIdentity', 'serviceSourceIdentity', 'admissionConfigPath', 'admissionConfigSha256', 'routeProfilePath', 'routeProfileSha256', 'dataRoot', 'managementRoot', 'drainTimeoutMs']);
  need(raw.format === 'tongzhou-gated-backup-v1' && ['profileSha256', 'serviceConfigurationIdentity', 'serviceSourceIdentity', 'admissionConfigSha256', 'routeProfileSha256'].every(k => sha(raw[k])) && Number.isSafeInteger(raw.drainTimeoutMs) && raw.drainTimeoutMs >= 100 && raw.drainTimeoutMs <= 300000, 'E_GATED_CONFIG');
  for (const k of ['profilePath', 'admissionConfigPath', 'routeProfilePath', 'dataRoot', 'managementRoot']) path(raw[k]);
  need(!beneath(raw.dataRoot, raw.managementRoot) && !beneath(raw.managementRoot, raw.dataRoot) && !['profilePath', 'admissionConfigPath', 'routeProfilePath'].some(k => beneath(raw.dataRoot, raw[k]) || beneath(raw.managementRoot, raw[k])), 'E_GATED_OVERLAP');
  return Object.freeze({...raw}) as Readonly<GatedBackupConfig>;
}
async function directory(root: string, uid: number, privateRoot = false) {
  path(root); let identity!: BigIntStats;
  for (let at = root;; at = dirname(at)) {const s = await fs.lstat(at, {bigint: true}); need(s.isDirectory() && !s.isSymbolicLink() && (s.uid === 0n || s.uid === BigInt(uid)) && !(s.mode & 0o022n), 'E_GATED_DIRECTORY'); if (at === root) {identity = s; if (privateRoot) need(s.uid === BigInt(uid) && (s.mode & 0o7777n) === 0o700n, 'E_GATED_PRIVATE');} if (dirname(at) === at) break;} return identity;
}
async function exists(p: string) {try {return await fs.lstat(p, {bigint: true});} catch (e: any) {if (e.code === 'ENOENT') return null; throw e;}}
async function read(p: string, owner: number, immutable: boolean, limit = 32768) {
  await directory(dirname(p), owner); const s = await fs.lstat(p, {bigint: true}); need(s.isFile() && !s.isSymbolicLink() && s.nlink === 1n && s.uid === BigInt(owner) && s.size <= BigInt(limit) && (immutable ? !(s.mode & 0o022n) : ownFile(s, owner)), 'E_GATED_FILE');
  const h = await fs.open(p, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {need(sameFile(s, await h.stat({bigint: true})), 'E_GATED_INPUT_CHANGED'); const bytes = Buffer.alloc(limit + 1); let n = 0; for (;;) {need(n <= limit, 'E_GATED_SIZE'); const r = await h.read(bytes, n, bytes.length - n, null); if (!r.bytesRead) break; n += r.bytesRead;} need(n <= limit && sameFile(s, await h.stat({bigint: true})) && sameFile(s, await fs.lstat(p, {bigint: true})), 'E_GATED_INPUT_CHANGED'); return {bytes: bytes.subarray(0, n), identity: s};} finally {await h.close();}
}
function json(bytes: Buffer): unknown {try {return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));} catch {throw new GatedError('E_GATED_JSON');}}
async function syncDirectory(root: string) {const h = await fs.open(root, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY); try {await h.sync();} finally {await h.close();}}
async function writeAll(h: FileHandle, bytes: Buffer) {for (let n = 0; n < bytes.length;) {const r = await h.write(bytes, n, bytes.length - n, n); need(r.bytesWritten > 0, 'E_GATED_WRITE'); n += r.bytesWritten;}}
async function program(p: string, expected: string, owner: number) {
  await directory(dirname(p), owner); const s = await fs.lstat(p, {bigint: true}); need(s.isFile() && !s.isSymbolicLink() && s.nlink === 1n && s.uid === BigInt(owner) && !(s.mode & 0o022n), 'E_GATED_PROGRAM'); const h = await fs.open(p, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {need(sameFile(s, await h.stat({bigint: true})), 'E_GATED_INPUT_CHANGED'); const digest = createHash('sha256'), bytes = Buffer.alloc(65536); let total = 0n; for (;;) {const r = await h.read(bytes, 0, bytes.length, null); if (!r.bytesRead) break; total += BigInt(r.bytesRead); digest.update(bytes.subarray(0, r.bytesRead));} need(total === s.size && digest.digest('hex') === expected && sameFile(s, await h.stat({bigint: true})) && sameFile(s, await fs.lstat(p, {bigint: true})), 'E_GATED_INPUT_CHANGED'); return s;} finally {await h.close();}
}
function status(raw: unknown): AdmissionStatus {
  fields(raw, ['format', 'instanceId', 'attemptId', 'configurationIdentity', 'sourceIdentity', 'mode', 'drained', 'activeRequests', 'completedRequests', 'failedRequests', 'cancelledRequests', 'tainted', 'stopping', 'error']);
  need(raw.format === 'tongzhou-admission-status-v1' && uuid(raw.instanceId) && (raw.attemptId === null || uuid(raw.attemptId)) && sha(raw.configurationIdentity) && sha(raw.sourceIdentity) && ['closed', 'draining', 'drained', 'open'].includes(raw.mode) && ['drained', 'tainted', 'stopping'].every(k => typeof raw[k] === 'boolean') && ['activeRequests', 'completedRequests', 'failedRequests', 'cancelledRequests'].every(k => Number.isSafeInteger(raw[k]) && raw[k] >= 0) && (raw.error === null || typeof raw.error === 'string' && /^E_[A-Z0-9_]{1,80}$/.test(raw.error)), 'E_GATE_STATUS');
  need(!raw.drained || raw.mode === 'drained' && raw.activeRequests === 0 && raw.attemptId !== null && !raw.tainted && !raw.stopping, 'E_GATE_STATUS'); return raw as AdmissionStatus;
}
/** Real Linux process + kernel sockets, rather than control JSON alone. */
async function gateRuntime(c: Readonly<AdmissionProxyConfig>, configPath: string, s: Readonly<AdmissionStatus>) {
  need(process.platform === 'linux', 'E_GATED_LINUX_REQUIRED'); const uid = c.serviceUid;
  const lock = await read(join(c.stateRoot, '.proxy.lock'), uid, false, 4096), v = json(lock.bytes); fields(v, ['format', 'instanceId', 'configurationIdentity', 'sourceIdentity', 'ownerPid']);
  need(v.format === 'tongzhou-admission-process-v1' && v.instanceId === s.instanceId && v.configurationIdentity === s.configurationIdentity && v.sourceIdentity === s.sourceIdentity && Number.isSafeInteger(v.ownerPid) && v.ownerPid > 1, 'E_GATE_PROCESS'); const pid = v.ownerPid, boot = (await procText('/proc/sys/kernel/random/boot_id', 128)).trim();
  const p = `/proc/${pid}`, stat = await procText(`${p}/stat`, 8192), start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]; need(/^\d+$/.test(start), 'E_GATE_PROCESS');
  const ids = (await procText(`${p}/status`, 65536)).match(/^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)$/m); need(ids && ids.slice(1).every(x => Number(x) === uid) && await fs.readlink(`${p}/exe`) === c.nodePath, 'E_GATE_PROCESS');
  const argv = (await procText(`${p}/cmdline`, 32768)).split('\0'); need(argv.pop() === '' && JSON.stringify(argv) === JSON.stringify([c.nodePath, c.sourcePath, 'serve', '--config', configPath]), 'E_GATE_PROCESS');
  const socket = await fs.lstat(c.controlSocket, {bigint: true}); need(socket.isSocket() && socket.uid === BigInt(uid) && socket.nlink === 1n && (socket.mode & 0o7777n) === 0o700n, 'E_GATE_SOCKET');
  const fds = new Set<string>(); for (const fd of await fs.readdir(`${p}/fd`)) {try {const link = await fs.readlink(`${p}/fd/${fd}`), match = link.match(/^socket:\[(\d+)\]$/); if (match) fds.add(match[1]);} catch (e: any) {if (e.code !== 'ENOENT') throw e;}}
  const tcp: string[] = []; for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) for (const line of (await procText(file, 4 * 1024 * 1024)).trim().split('\n').slice(1)) {const r = line.trim().split(/\s+/); if (r[3] === '0A' && Number.parseInt(r[1].split(':')[1], 16) === c.listenPort) {need(r[1].split(':')[0] === '0100007F' && fds.has(r[9]), 'E_GATE_LISTENER'); tcp.push(r[9]);}}
  need(tcp.length === 1, 'E_GATE_LISTENER'); const unix = (await procText('/proc/net/unix', 4 * 1024 * 1024)).trimEnd().split('\n').slice(1).map(line => line.trimStart().match(/^(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)(?:\s+(.*))?$/)).filter((r): r is RegExpMatchArray => Boolean(r && r[8] === c.controlSocket)); need(unix.length === 1 && unix[0][4] === '00010000' && fds.has(unix[0][7]), 'E_GATE_SOCKET');
  const again = await procText(`${p}/stat`, 8192); need(sameFile(lock.identity, await fs.lstat(join(c.stateRoot, '.proxy.lock'), {bigint: true})) && sameInode(socket, await fs.lstat(c.controlSocket, {bigint: true})) && boot === (await procText('/proc/sys/kernel/random/boot_id', 128)).trim() && start === again.slice(again.lastIndexOf(')') + 2).split(' ')[19], 'E_GATE_PROCESS_CHANGED');
  return hash(JSON.stringify({boot, pid, start, lockDev: String(lock.identity.dev), lockIno: String(lock.identity.ino), socketDev: String(socket.dev), socketIno: String(socket.ino), tcp, unix: unix[0][7]}));
}
async function context(configPath: string, bindings: GatedBackupBindings = {}) {
  path(configPath); const uid = process.getuid!(), rootOwner = bindings.configOwnerUid ?? 0;
  const loaded = await read(configPath, rootOwner, true), config = parseGatedBackupConfig(json(loaded.bytes)), configurationIdentity = hash(loaded.bytes);
  const profileFile = await read(config.profilePath, rootOwner, true), admissionFile = await read(config.admissionConfigPath, rootOwner, true), routeFile = await read(config.routeProfilePath, rootOwner, true);
  need(hash(profileFile.bytes) === config.profileSha256 && hash(admissionFile.bytes) === config.admissionConfigSha256 && hash(routeFile.bytes) === config.routeProfileSha256, 'E_GATED_INPUT_CHANGED');
  const profile = parseSystemdBackupProfile(json(profileFile.bytes)), admission = parseAdmissionProxyConfig(json(admissionFile.bytes));
  need(profile.serviceUid === uid && admission.serviceUid === uid && profile.dataRoot === config.dataRoot && admission.dataRoot === config.dataRoot && profile.nodePath === admission.nodePath && profile.nodeSha256 === admission.nodeSha256 && profile.port === admission.upstreamPort && profile.publicOrigin === admission.publicOrigin && profile.trustedProxyIps.includes('127.0.0.1'), 'E_GATED_CONTEXT');
  need(admission.sourcePath === join(profile.workingDirectory, 'scripts/cloud-admission-proxy.ts') || bindings.gateRuntime, 'E_GATED_CONTEXT');
  if (!bindings.route) {const route = parseNginxAdmissionProfile(json(routeFile.bytes)); need(route.managerUid === uid && route.nodePath === profile.nodePath && route.nodeSha256 === profile.nodeSha256 && route.helperPath === join(profile.workingDirectory, 'scripts/cloud-nginx-admission-route.ts') && route.publicOrigin === profile.publicOrigin && route.gatePort === admission.listenPort && route.upstreamPort === profile.port, 'E_GATED_CONTEXT');}
  need((bindings.entryPath ?? fileURLToPath(import.meta.url)) === join(profile.workingDirectory, 'scripts/cloud-gated-backup.ts') && ![profile.workingDirectory, admission.stateRoot, config.dataRoot].some(r => beneath(r, config.managementRoot) || beneath(config.managementRoot, r)) && !beneath(config.managementRoot, configPath), 'E_GATED_OVERLAP');
  const roots = new Map<string, BigIntStats>(); for (const r of [config.managementRoot, config.dataRoot, admission.stateRoot]) roots.set(r, await directory(r, uid, true));
  const managed = await (bindings.adapter ?? createSystemdBackupAdapter)(profile);
  try {
    need(managed.configurationIdentity === config.serviceConfigurationIdentity && managed.sourceIdentity === config.serviceSourceIdentity, 'E_GATED_CONTEXT');
    const pins = new Map([[configPath, loaded], [config.profilePath, profileFile], [config.admissionConfigPath, admissionFile], [config.routeProfilePath, routeFile]]), ownerPins = new Map<string, Awaited<ReturnType<typeof read>>>();
    const programs = new Map([[admission.sourcePath, await program(admission.sourcePath, admission.sourceSha256, rootOwner)], [admission.nodePath, await program(admission.nodePath, admission.nodeSha256, rootOwner)]]);
    const fixed = async () => {for (const [p, pin] of pins) {const now = await read(p, rootOwner, true); need(sameFile(pin.identity, now.identity) && now.bytes.equals(pin.bytes), 'E_GATED_INPUT_CHANGED');} for (const [p, pin] of ownerPins) {const now = await read(p, uid, false, 4096); need(sameFile(pin.identity, now.identity) && now.bytes.equals(pin.bytes), 'E_GATE_OWNER_CHANGED');} for (const [p, pin] of programs) {await directory(dirname(p), rootOwner); need(sameFile(pin, await fs.lstat(p, {bigint: true})), 'E_GATED_INPUT_CHANGED');} for (const [r, stat] of roots) need(sameInode(stat, await directory(r, uid, true)), 'E_GATED_DIRECTORY_CHANGED');};
    const publish = async (name: string, value: unknown, signal?: AbortSignal) => {await fixed(); await publishBackupEvidence(join(config.managementRoot, name), value, uid, signal); await fixed();};
    const identityPath = join(config.managementRoot, 'identity.json'), identity = {format: 'tongzhou-gated-management-v1', configurationIdentity, serviceConfigurationIdentity: config.serviceConfigurationIdentity, serviceSourceIdentity: config.serviceSourceIdentity, admissionConfigurationIdentity: config.admissionConfigSha256, routeProfileIdentity: config.routeProfileSha256, dataRootHash: hash(config.dataRoot)};
    if (await exists(identityPath)) {const prior = await read(identityPath, uid, false, 4096); need(JSON.stringify(json(prior.bytes)) === JSON.stringify(identity), 'E_GATED_MANAGEMENT_CHANGED'); ownerPins.set(identityPath, prior);}
    else {need((await fs.readdir(config.managementRoot)).length === 0, 'E_GATED_MANAGEMENT_UNKNOWN'); await publish('identity.json', identity); ownerPins.set(identityPath, await read(identityPath, uid, false, 4096));}
    const control = async (command: AdmissionCommand) => {const raw = await (bindings.control ?? admissionControl)(admission.controlSocket, command); if ('error' in raw && !('format' in raw)) throw new GatedError(typeof raw.error === 'string' && /^E_CONTROL_[A-Z0-9_]{1,64}$/.test(raw.error) ? raw.error : 'E_GATE_CONTROL'); return status(raw);};
    let gateRuntimeIdentity: string | undefined, gateInstanceId: string | undefined, routeIdentity: string | undefined;
    const gate = async (owner?: Owner, attemptId = owner?.attemptId) => {
      await fixed(); const observed = await control(owner ? {action: 'status', instanceId: owner.gateInstanceId, attemptId: attemptId!, ownerToken: owner.ownerToken} : {action: 'status'});
      need(observed.configurationIdentity === config.admissionConfigSha256 && observed.sourceIdentity === hash(admission.sourceSha256 + admission.nodeSha256) && !observed.tainted && !observed.stopping, 'E_GATE_UNSAFE');
      const runtime = await (bindings.gateRuntime ?? gateRuntime)(admission, config.admissionConfigPath, observed); need(sha(runtime), 'E_GATE_PROCESS');
      if (gateInstanceId) need(observed.instanceId === gateInstanceId && runtime === gateRuntimeIdentity, 'E_GATE_INSTANCE_CHANGED'); else {gateInstanceId = observed.instanceId; gateRuntimeIdentity = runtime;}
      if (owner) need(owner.configurationIdentity === configurationIdentity && owner.gateInstanceId === observed.instanceId && owner.gateRuntimeIdentity === runtime && owner.gateConfigurationIdentity === observed.configurationIdentity && owner.gateSourceIdentity === observed.sourceIdentity && observed.attemptId === attemptId, 'E_GATE_OWNER_CHANGED');
      await fixed(); return observed;
    };
    const witness = bindings.route ? undefined : await createNginxAdmissionWitness({profilePath: config.routeProfilePath, profileSha256: config.routeProfileSha256});
    const route = async () => {await fixed(); let w: Record<string, unknown> | Awaited<ReturnType<NonNullable<typeof witness>['inspect']>>; try {w = bindings.route ? await bindings.route(config.routeProfilePath, config.routeProfileSha256) : await witness!.inspect();} catch (e) {const reason = code(e, 'E_ROUTE_OBSERVATION'); throw new GatedError(reason.startsWith('E_ROUTE_') ? reason : 'E_ROUTE_OBSERVATION');} need(w.format === 'tongzhou-nginx-admission-observation-v1' && w.profileIdentity === config.routeProfileSha256 && w.publicOrigin === admission.publicOrigin && w.gatePort === admission.listenPort && w.upstreamPort === profile.port && w.listenPort === Number(new URL(admission.publicOrigin).port || 443) && w.ready === true && sha(w.configurationIdentity) && sha(w.sourceIdentity) && typeof w.edgeInstanceId === 'string' && sha(w.activationReceiptSha256), 'E_ROUTE_UNSAFE'); const id = hash(JSON.stringify(w)); if (routeIdentity) need(id === routeIdentity, 'E_ROUTE_CHANGED'); else routeIdentity = id; await fixed(); return id;};
    const service = async () => {await fixed(); const s = await managed.adapters.inspect(); need(s.configurationIdentity === config.serviceConfigurationIdentity && s.sourceIdentity === config.serviceSourceIdentity && s.sourceSafe, 'E_BACKEND_CONTEXT'); return s;};
    const active = async (original?: ColdServiceObservation) => {const s = await service(); need(s.state === 'active' && s.ready && s.pid > 0 && typeof s.instanceId === 'string' && (!original || s.pid === original.pid && s.instanceId === original.instanceId), 'E_BACKEND_NOT_READY'); return s;};
    const noColdLock = async () => {await fixed(); need(!await exists(join(config.dataRoot, '.tongzhou-cold-backup.lock')), 'E_BACKEND_COLD_LOCK');};
    const ownerPath = (instance: string) => join(config.managementRoot, `owner-${instance}.json`);
    const owner = async (s: AdmissionStatus) => {need(await exists(ownerPath(s.instanceId)), 'E_GATE_UNMANAGED_OWNER'); const loadedOwner = await read(ownerPath(s.instanceId), uid, false, 4096), v = json(loadedOwner.bytes); fields(v, ['format', 'configurationIdentity', 'gateInstanceId', 'gateRuntimeIdentity', 'gateConfigurationIdentity', 'gateSourceIdentity', 'attemptId', 'ownerToken']); need(v.format === 'tongzhou-gated-owner-v1' && v.configurationIdentity === configurationIdentity && v.gateInstanceId === s.instanceId && v.gateRuntimeIdentity === gateRuntimeIdentity && v.gateConfigurationIdentity === s.configurationIdentity && v.gateSourceIdentity === s.sourceIdentity && uuid(v.attemptId) && sha(v.ownerToken), 'E_GATE_OWNER_CHANGED'); ownerPins.set(ownerPath(s.instanceId), loadedOwner); return v as Owner;};
    return {config, configurationIdentity, admission, profile, managed, fixed, publish, control, gate, route, service, active, noColdLock, owner, ownerPath, get gateRuntimeIdentity() {return gateRuntimeIdentity!;}};
  } catch (e) {await managed.close(); throw e;}
}
type Context = Awaited<ReturnType<typeof context>>;
function newResult(action: GatedBackupResult['action']): GatedBackupResult {return {format: 'tongzhou-gated-backup-result-v1', action, jobId: randomUUID(), status: 'failed', configurationIdentity: null, gateInstanceId: null, attemptId: null, originalInstanceId: null, finalInstanceId: null, gateRecovery: 'not-required', gateState: null, emergencyAttemptId: null, emergencyError: null, error: null, gateError: null, core: null, receiptSaved: false, lockRetained: false};}
async function emergencyClose(c: Context, r: GatedBackupResult) {
  // There is no cross-service CAS. Compensate after an observed route change,
  // through our still-exact gate/owner only, without treating old flows as done.
  r.gateRecovery = 'blocked';
  try {
    const s = await c.gate(), owner = await c.owner(s); await c.gate(owner, s.attemptId!); r.gateInstanceId = s.instanceId; r.gateState = s.mode;
    if (s.mode !== 'open') return;
    const attempt = randomUUID(); r.emergencyAttemptId = attempt;
    await c.publish(`emergency-${r.jobId}.json`, {format: 'tongzhou-gated-emergency-close-v1', configurationIdentity: c.configurationIdentity, jobId: r.jobId, gateInstanceId: s.instanceId, previousAttemptId: s.attemptId, attemptId: attempt, error: r.gateError ?? r.error});
    await c.gate(owner, s.attemptId!);
    try {await c.control({action: 'drain', instanceId: s.instanceId, attemptId: attempt, ownerToken: owner.ownerToken});} catch {}
    const closed = await reconcile(c, owner, attempt, ['draining', 'drained'], Date.now() + c.config.drainTimeoutMs); r.gateState = closed.mode;
  } catch (e) {r.emergencyError = code(e, 'E_EMERGENCY_CLOSE_UNKNOWN'); r.gateState = null;}
}
async function operation(configPath: string, action: GatedBackupResult['action'], work: (c: Context, result: GatedBackupResult) => Promise<void>, bindings?: GatedBackupBindings, signal?: AbortSignal) {
  const result = newResult(action); let c: Context | undefined, h: FileHandle | undefined, lockStat: BigIntStats | undefined, lockBytes: Buffer | undefined, lockPath: string | undefined, uncertain = false;
  try {
    c = await context(configPath, bindings); result.configurationIdentity = c.configurationIdentity; need(!await exists(join(c.config.managementRoot, '.finalization-failed.json')), 'E_GATED_FINALIZATION_BARRIER'); lockPath = join(c.config.managementRoot, '.gated-backup.lock');
    try {h = await fs.open(lockPath, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);} catch (e: any) {if (e.code === 'EEXIST') {result.lockRetained = true; throw new GatedError('E_GATED_LOCK_HELD');} throw e;}
    lockBytes = Buffer.from(JSON.stringify({format: 'tongzhou-gated-lock-v1', configurationIdentity: c.configurationIdentity, jobId: result.jobId, action, ownerPid: process.pid})); await writeAll(h, lockBytes); await h.sync(); lockStat = await h.stat({bigint: true}); need(ownFile(lockStat, process.getuid!()), 'E_GATED_LOCK_CHANGED'); await syncDirectory(c.config.managementRoot);
    await c.publish(`intent-${result.jobId}.json`, {format: 'tongzhou-gated-intent-v1', configurationIdentity: c.configurationIdentity, jobId: result.jobId, action});
    await work(c, result); result.status = result.error || result.gateError || result.core?.status === 'failed' ? 'failed' : 'complete';
  } catch (e) {result.error ??= code(e, 'E_GATED_OPERATION'); result.status = 'failed'; if (c && ['run', 'open-prepared'].includes(action) && [result.error, result.gateError].some(value => value?.startsWith('E_ROUTE_'))) await emergencyClose(c, result); uncertain = result.gateRecovery === 'unknown' || result.gateRecovery === 'blocked';}
  finally {
    if (c) try {await c.managed.close();} catch {result.status = 'failed'; result.error ??= 'E_ADAPTER_CLOSE'; uncertain = true;}
    if (c && h && lockPath && lockStat && lockBytes) {
      try {await c.fixed(); const now = await read(lockPath, process.getuid!(), false, 4096); need(sameInode(lockStat, now.identity) && sameInode(lockStat, await h.stat({bigint: true})) && now.bytes.equals(lockBytes), 'E_GATED_LOCK_CHANGED');
        if (signal?.aborted) {result.error ??= 'E_CANCELLED'; result.status = 'failed';}
        result.lockRetained = uncertain; await c.publish(`result-${result.jobId}.json`, {...result, receiptSaved: true}, result.status === 'complete' ? signal : undefined); if (result.status === 'complete') need(!signal?.aborted, 'E_CANCELLED'); result.receiptSaved = true;
        await h.close(); h = undefined; if (!uncertain) {const s = await fs.lstat(lockPath, {bigint: true}); need(sameInode(lockStat, s) && ownFile(s, process.getuid!()), 'E_GATED_LOCK_CHANGED'); await fs.unlink(lockPath); await syncDirectory(c.config.managementRoot);}
      } catch (e) {
        result.status = 'failed'; result.error ??= code(e, 'E_GATED_FINALIZATION'); uncertain = true;
        // A complete-looking historical receipt cannot authorize another job
        // after uncertain publication/unlink durability. Never overwrite a
        // prior barrier; a present or malformed barrier is always blocking.
        try {if (!await exists(join(c.config.managementRoot, '.finalization-failed.json'))) await c.publish('.finalization-failed.json', {format: 'tongzhou-gated-finalization-failed-v1', jobId: result.jobId, configurationIdentity: result.configurationIdentity, error: result.error});} catch {
          // If the just-unlinked lock is gone, leave an exclusive new blocker
          // for this exact job. This is not a retry of any service action.
          try {await c.fixed(); if (!await exists(lockPath)) {const barrier = await fs.open(lockPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); try {await writeAll(barrier, lockBytes); await barrier.sync(); await syncDirectory(c.config.managementRoot);} finally {await barrier.close();}}} catch { /* Unwritable storage remains explicit failed/unknown. */ }
        }
      }
    }
    if (h) try {await h.close();} catch {result.error ??= 'E_GATED_LOCK_CLEANUP'; result.status = 'failed';}
    if (lockPath) try {result.lockRetained = Boolean(await exists(lockPath));} catch {result.lockRetained = true; result.status = 'failed'; result.error ??= 'E_GATED_LOCK_CLEANUP';}
  }
  return result;
}
async function reconcile(c: Context, owner: Owner, attempt: string, expected: AdmissionStatus['mode'][], until: number) {
  for (;;) {try {const s = await c.gate(owner, attempt); if (expected.includes(s.mode)) return s;} catch (e) {if (e instanceof GatedError && ['E_GATE_INSTANCE_CHANGED', 'E_GATE_OWNER_CHANGED', 'E_GATE_UNSAFE', 'E_CONTROL_OWNER', 'E_CONTROL_INSTANCE'].includes(e.code)) throw e;} if (Date.now() >= until) throw new GatedError('E_GATE_CONTROL_UNCERTAIN'); await new Promise<void>(accept => setTimeout(accept, 25));}
}
export async function prepareGatedOwner(configPath: string, options: {bindings?: GatedBackupBindings} = {}) {
  return operation(configPath, 'prepare-owner', async (c, r) => {
    await c.route(); await c.noColdLock(); const s = await c.gate(); need(s.mode === 'closed' && s.attemptId === null && s.activeRequests === 0, 'E_GATE_NOT_FRESH'); need(!await exists(c.ownerPath(s.instanceId)), 'E_GATE_OWNER_EXISTS');
    const owner: Owner = {format: 'tongzhou-gated-owner-v1', configurationIdentity: c.configurationIdentity, gateInstanceId: s.instanceId, gateRuntimeIdentity: c.gateRuntimeIdentity, gateConfigurationIdentity: s.configurationIdentity, gateSourceIdentity: s.sourceIdentity, attemptId: randomUUID(), ownerToken: randomBytes(32).toString('hex')};
    r.gateInstanceId = s.instanceId; r.attemptId = owner.attemptId; r.gateRecovery = 'unknown'; await c.publish(`owner-${s.instanceId}.json`, owner); await c.owner(s);
    try {await c.control({action: 'drain', instanceId: s.instanceId, attemptId: owner.attemptId, ownerToken: owner.ownerToken});} catch { /* One action only; query its real result after a lost reply. */ }
    const current = await reconcile(c, owner, owner.attemptId, ['drained'], Date.now() + c.config.drainTimeoutMs); need(current.drained && current.activeRequests === 0, 'E_GATE_NOT_DRAINED'); await c.route(); r.gateRecovery = 'closed';
  }, options.bindings);
}
export async function openPreparedAdmission(configPath: string, options: {bindings?: GatedBackupBindings} = {}) {
  return operation(configPath, 'open-prepared', async (c, r) => {
    const s = await c.gate(), owner = await c.owner(s); r.gateInstanceId = s.instanceId; r.attemptId = s.attemptId; need(s.attemptId === owner.attemptId && s.drained && s.activeRequests === 0, 'E_GATE_NOT_PREPARED');
    await c.route(); const backend = await c.active(); r.originalInstanceId = backend.instanceId; await c.noColdLock(); await c.gate(owner); await c.route(); await c.active(backend); r.gateRecovery = 'unknown';
    try {await c.control({action: 'reopen', instanceId: s.instanceId, attemptId: owner.attemptId, ownerToken: owner.ownerToken});} catch {}
    const opened = await reconcile(c, owner, owner.attemptId, ['open'], Date.now() + c.config.drainTimeoutMs); need(!opened.drained, 'E_GATE_STATUS'); await c.route(); await c.active(backend); r.finalInstanceId = backend.instanceId; r.gateRecovery = 'reopened';
  }, options.bindings);
}
export async function runGatedColdBackup(configPath: string, input: ColdBackupOptions, options: {bindings?: GatedBackupBindings; backup?: ColdBackupAdapters['backup']; restore?: ColdBackupAdapters['restore']} = {}) {
  return operation(configPath, 'run', async (c, r) => {
    need(input && input.configurationIdentity === c.config.serviceConfigurationIdentity && input.dataRoot === c.config.dataRoot && Object.keys(input).every(k => ['dataRoot', 'backupTarget', 'verificationTarget', 'receiptPath', 'configurationIdentity', 'signal'].includes(k)), 'E_GATED_ARGUMENT');
    const targets = [input.backupTarget, input.verificationTarget, input.receiptPath];
    for (const p of targets) {path(p); need(![c.config.managementRoot, c.admission.stateRoot, c.config.dataRoot, c.profile.workingDirectory].some(root => beneath(root, p) || beneath(p, root)), 'E_GATED_OVERLAP'); await directory(dirname(p), process.getuid!(), true); need(!await exists(p), 'E_GATED_TARGET_EXISTS');}
    for (let i = 0; i < targets.length; i++) for (let j = i + 1; j < targets.length; j++) need(!beneath(targets[i], targets[j]) && !beneath(targets[j], targets[i]), 'E_GATED_OVERLAP');
    const cancelled = () => need(!input.signal?.aborted, 'E_CANCELLED'); cancelled(); await c.route(); await c.noColdLock(); const initial = await c.gate(); need(initial.mode === 'open' && !initial.drained, 'E_GATE_INITIAL_CLOSED'); const owner = await c.owner(initial);
    await c.gate(owner, initial.attemptId!); const original = await c.active(); r.originalInstanceId = original.instanceId; const work = await c.managed.adapters.beforeStop(original); need(work.workState === 'idle', work.workState === 'busy' ? 'E_WORK_BUSY' : 'E_WORK_UNKNOWN');
    r.gateInstanceId = initial.instanceId; r.attemptId = randomUUID(); const attempt = r.attemptId; let drainIssued = false, coreEntered = false, actualStopIssued = false, guardedFailure: string | undefined;
    const gateClosed = async () => {await c.route(); const s = await c.gate(owner, attempt); need(s.mode === 'drained' && s.drained && s.activeRequests === 0, 'E_GATE_NOT_DRAINED');};
    try {
      cancelled(); await c.publish(`drain-${r.jobId}.json`, {format: 'tongzhou-gated-drain-intent-v1', configurationIdentity: c.configurationIdentity, jobId: r.jobId, gateInstanceId: initial.instanceId, attemptId: attempt}); r.gateRecovery = 'unknown'; drainIssued = true;
      try {await c.control({action: 'drain', instanceId: initial.instanceId, attemptId: attempt, ownerToken: owner.ownerToken});} catch {}
      const until = Date.now() + c.config.drainTimeoutMs;
      for (;;) {cancelled(); const s = await c.gate(owner, attempt); if (s.drained && s.activeRequests === 0) break; need(s.mode === 'draining', 'E_GATE_UNSAFE'); need(Date.now() < until, 'E_DRAIN_DEADLINE'); await new Promise<void>(accept => setTimeout(accept, 25));}
      await gateClosed(); await c.active(original); const idle = await c.managed.adapters.beforeStop(original); need(idle.workState === 'idle', idle.workState === 'busy' ? 'E_WORK_BUSY' : 'E_WORK_UNKNOWN'); cancelled();
      await c.publish(`cold-${r.jobId}.json`, {format: 'tongzhou-gated-cold-intent-v1', configurationIdentity: c.configurationIdentity, jobId: r.jobId, gateInstanceId: initial.instanceId, attemptId: attempt, originalInstanceId: original.instanceId});
      const a = c.managed.adapters, guarded: ColdBackupAdapters = {
        inspect: () => a.inspect(), beforeStop: async s => {try {await gateClosed(); need(s.state === 'active' && s.pid === original.pid && s.instanceId === original.instanceId, 'E_BACKEND_INSTANCE_CHANGED'); const w = await a.beforeStop(s); need(w.configurationIdentity === s.configurationIdentity && w.pid === s.pid && w.instanceId === s.instanceId, 'E_WORK_UNKNOWN'); need(w.workState === 'idle', w.workState === 'busy' ? 'E_WORK_BUSY' : 'E_WORK_UNKNOWN'); return w;} catch (e) {guardedFailure = code(e, 'E_WORK_UNKNOWN'); throw e;}},
        stop: async s => {try {await gateClosed(); await c.active(original); const w = await a.beforeStop(s); need(w.configurationIdentity === s.configurationIdentity && w.pid === s.pid && w.instanceId === s.instanceId, 'E_WORK_UNKNOWN'); need(w.workState === 'idle', w.workState === 'busy' ? 'E_WORK_BUSY' : 'E_WORK_UNKNOWN'); await gateClosed(); actualStopIssued = true; await a.stop(s);} catch (e) {guardedFailure = code(e, 'E_STOP_GUARD'); throw e;}},
        start: s => a.start(s),
        backup: async (root, target) => {try {await gateClosed(); return await (options.backup ?? a.backup ?? (async (source, destination) => (await import('./backup.js')).backup(source, destination)))(root, target);} catch (e) {guardedFailure = code(e, 'E_BACKUP_FAILED'); throw e;}},
        restore: async (source, target) => {try {await gateClosed(); return await (options.restore ?? a.restore ?? (async (backup, verification) => (await import('./backup.js')).restore(backup, verification)))(source, target);} catch (e) {guardedFailure = code(e, 'E_VERIFICATION_FAILED'); throw e;}},
      };
      coreEntered = true; r.core = await runColdBackup(input, guarded); if (r.core.status !== 'complete') r.error = guardedFailure ?? r.core.operationError ?? r.core.serviceRecoveryError ?? r.core.cleanupError ?? r.core.receiptError ?? 'E_COLD_BACKUP_FAILED';
      if (input.signal?.aborted) r.error ??= 'E_CANCELLED';
    } catch (e) {r.error ??= code(e, 'E_GATED_BACKUP');}
    finally {
      if (drainIssued) try {
        await c.route(); const observed = await c.gate(owner, attempt); need(['draining', 'drained'].includes(observed.mode), 'E_GATE_RECOVERY_UNSAFE'); await c.noColdLock(); const current = await c.active();
        if (!actualStopIssued) {
          need(current.pid === original.pid && current.instanceId === original.instanceId && ['E_DRAIN_DEADLINE', 'E_WORK_BUSY', 'E_CANCELLED'].includes(r.error ?? ''), 'E_GATE_RECOVERY_UNSAFE'); const w = await c.managed.adapters.beforeStop(original); need(w.workState !== 'unknown', 'E_WORK_UNKNOWN');
          // Cancellation of a bounded SSE drain allows its existing streams to
          // continue. It is never a drained/cold acknowledgement.
          const s = await c.gate(owner, attempt); need(['draining', 'drained'].includes(s.mode), 'E_GATE_RECOVERY_UNSAFE');
          try {await c.control({action: 'cancel-drain', instanceId: initial.instanceId, attemptId: attempt, ownerToken: owner.ownerToken});} catch {}
          await reconcile(c, owner, attempt, ['open'], Date.now() + c.config.drainTimeoutMs); r.gateRecovery = 'cancelled';
        } else {
          need(r.error !== 'E_WORK_UNKNOWN' && r.core && ['restored', 'original-still-running'].includes(r.core.serviceRecovery) && !r.core.lockRetained && r.core.cleanupError === null && r.core.receiptError === null && r.core.receiptSaved, 'E_GATE_RECOVERY_UNSAFE');
          need(r.core.serviceRecovery === 'restored' ? current.pid !== original.pid && current.instanceId !== original.instanceId : current.pid === original.pid && current.instanceId === original.instanceId, 'E_GATE_RECOVERY_UNSAFE');
          const w = await c.managed.adapters.beforeStop(current); need(w.workState === 'idle', w.workState === 'busy' ? 'E_WORK_BUSY' : 'E_WORK_UNKNOWN'); await gateClosed(); await c.active(current); await c.noColdLock();
          try {await c.control({action: 'reopen', instanceId: initial.instanceId, attemptId: attempt, ownerToken: owner.ownerToken});} catch {}
          await reconcile(c, owner, attempt, ['open'], Date.now() + c.config.drainTimeoutMs); r.gateRecovery = 'reopened';
        }
        await c.route(); await c.active(current); await c.noColdLock(); r.finalInstanceId = current.instanceId;
      } catch (e) {r.gateError = code(e, 'E_GATE_RECOVERY_FAILED'); r.gateRecovery = 'blocked'; r.error ??= r.gateError;}
    }
    if (input.signal?.aborted) r.error ??= 'E_CANCELLED';
    need(r.error === null && r.gateError === null && r.core?.status === 'complete' && r.gateRecovery === 'reopened', r.error ?? 'E_GATED_BACKUP_FAILED');
  }, options.bindings, input.signal);
}
/** Query only: never claims an owner, repeats an action, or opens admission. */
export async function inspectGatedAdmission(configPath: string, options: {bindings?: GatedBackupBindings} = {}) {
  const c = await context(configPath, options.bindings); try {await c.route(); const s = await c.gate(); const owner = await c.owner(s); const observed = await c.gate(owner, s.attemptId!); return {format: 'tongzhou-gated-inspection-v1', configurationIdentity: c.configurationIdentity, gate: observed, coordinatorLockHeld: Boolean(await exists(join(c.config.managementRoot, '.gated-backup.lock'))), finalizationBlocked: Boolean(await exists(join(c.config.managementRoot, '.finalization-failed.json')))};} finally {await c.managed.close();}
}
export async function gatedBackupCli(argv: string[], emit: (value: unknown) => void = v => process.stdout.write(JSON.stringify(v) + '\n')) {
  try {
    const action = argv[0], keys = action === 'run' ? ['--config', '--backup', '--verify', '--receipt'] : ['--config']; need(['prepare-owner', 'open-prepared', 'inspect', 'run'].includes(action) && argv.length === keys.length * 2 + 1, 'E_GATED_CLI'); const args = new Map<string, string>(); for (let i = 1; i < argv.length; i += 2) {need(keys.includes(argv[i]) && !args.has(argv[i]), 'E_GATED_CLI'); path(argv[i + 1]); args.set(argv[i], argv[i + 1]);} need(keys.every(k => args.has(k)), 'E_GATED_CLI');
    let result: GatedBackupResult | Awaited<ReturnType<typeof inspectGatedAdmission>>;
    if (action === 'prepare-owner') result = await prepareGatedOwner(args.get('--config')!); else if (action === 'open-prepared') result = await openPreparedAdmission(args.get('--config')!); else if (action === 'inspect') result = await inspectGatedAdmission(args.get('--config')!); else result = await withMaintenanceSignals(async signal => {const c = parseGatedBackupConfig(json((await read(args.get('--config')!, 0, true)).bytes)); return runGatedColdBackup(args.get('--config')!, {dataRoot: c.dataRoot, configurationIdentity: c.serviceConfigurationIdentity, backupTarget: args.get('--backup')!, verificationTarget: args.get('--verify')!, receiptPath: args.get('--receipt')!, signal});});
    emit(result); return 'status' in result && result.status !== 'complete' ? 1 : 0;
  } catch (e) {emit({format: 'tongzhou-gated-backup-error-v1', error: code(e, 'E_GATED_CLI_FAILED')}); return 1;}
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exitCode = await gatedBackupCli(process.argv.slice(2));
