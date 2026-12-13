/** Linux maintenance entry point. No scheduler, remote access, credentials or
 * unit editing. A reviewed profile binds public inputs, never mutable PIDs or
 * ExecStart/Environment output. Linux execution is still separately unverified.
 */
import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import type {BigIntStats} from 'node:fs';
import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {request} from 'node:http';
import {createConnection} from 'node:net';
import {dirname, isAbsolute, join, relative, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {runColdBackup} from './cloud-cold-backup.js';
import type {ColdBackupAdapters, ColdServiceObservation} from './cloud-cold-backup.js';

export interface SystemdBackupProfile {
  format: 'tongzhou-systemd-backup-v1';
  unit: string;
  serviceUser: string;
  serviceUid: number;
  workingDirectory: string;
  dataRoot: string;
  nodePath: string;
  nodeSha256: string;
  publicSourceManifestPath: string;
  publicSourceManifestSha256: string;
  unitFiles: {path: string; sha256: string}[];
  port: number;
  publicOrigin: string;
  serviceMode: 'friends';
  trustedProxyIps: ('127.0.0.1' | '::1')[];
  startStopPrivilege: 'direct' | 'sudo-n';
  /** Omitted historical profiles remain exactly schema 21. New profiles pin
   * their actual supported schema; this field is part of configurationIdentity. */
  expectedDatabaseSchemaVersion?:21|22|23;
}
class AdapterError extends Error {constructor(public code: string) {super(code);}}
function need(value: unknown, code: string): asserts value {if (!value) throw new AdapterError(code);}
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const isHash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const sameInode = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino;
const sameFile = (a: BigIntStats, b: BigIntStats) => sameInode(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
function absolute(value: unknown): asserts value is string {
  need(typeof value === 'string' && value.length <= 4096 && isAbsolute(value) && resolve(value) === value && !/[\\\x00-\x1f\x7f]/.test(value), 'E_PROFILE_PATH');
}
function object(value: unknown, keys: readonly string[]): asserts value is Record<string, any> {
  need(value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k)), 'E_PROFILE_FIELDS');
}
function below(parent: string, child: string) {const r = relative(parent, child); return !r || r !== '..' && !r.startsWith('../') && !isAbsolute(r);}
const profileKeys = ['format', 'unit', 'serviceUser', 'serviceUid', 'workingDirectory', 'dataRoot', 'nodePath', 'nodeSha256', 'publicSourceManifestPath', 'publicSourceManifestSha256', 'unitFiles', 'port', 'publicOrigin', 'serviceMode', 'trustedProxyIps', 'startStopPrivilege'] as const;

export function parseSystemdBackupProfile(raw: unknown): Readonly<SystemdBackupProfile> {
  object(raw, [...profileKeys,...(raw&&typeof raw==='object'&&Object.hasOwn(raw,'expectedDatabaseSchemaVersion')?['expectedDatabaseSchemaVersion']:[])]);
  need(raw.format === 'tongzhou-systemd-backup-v1' && typeof raw.unit === 'string' && /^tongzhou-[a-z0-9][a-z0-9-]{0,80}\.service$/.test(raw.unit) && typeof raw.serviceUser === 'string' && /^[a-z_][a-z0-9_-]{0,31}$/.test(raw.serviceUser), 'E_PROFILE_SERVICE');
  need(Number.isSafeInteger(raw.serviceUid) && raw.serviceUid > 0 && raw.serviceUid <= 4294967294, 'E_PROFILE_UID');
  for (const key of ['workingDirectory', 'dataRoot', 'nodePath', 'publicSourceManifestPath']) absolute(raw[key]);
  need(!below(raw.workingDirectory, raw.dataRoot) && !below(raw.dataRoot, raw.workingDirectory) && !below(raw.dataRoot, raw.nodePath) && !below(raw.dataRoot, raw.publicSourceManifestPath), 'E_PROFILE_OVERLAP');
  need(isHash(raw.nodeSha256) && isHash(raw.publicSourceManifestSha256), 'E_PROFILE_HASH');
  need(Array.isArray(raw.unitFiles) && raw.unitFiles.length > 0 && raw.unitFiles.length <= 32, 'E_PROFILE_UNIT_FILES');
  const unitPaths = new Set<string>();
  for (const item of raw.unitFiles) {
    object(item, ['path', 'sha256']); absolute(item.path);
    need(isHash(item.sha256) && !unitPaths.has(item.path) && (item.path === `/etc/systemd/system/${raw.unit}` || item.path.startsWith(`/etc/systemd/system/${raw.unit}.d/`) && /^[A-Za-z0-9_-]+\.conf$/.test(relative(`/etc/systemd/system/${raw.unit}.d`, item.path))), 'E_PROFILE_UNIT_FILES');
    unitPaths.add(item.path);
  }
  need(unitPaths.has(`/etc/systemd/system/${raw.unit}`), 'E_PROFILE_UNIT_FILES');
  need(Number.isInteger(raw.port) && raw.port >= 1024 && raw.port <= 65535 && raw.serviceMode === 'friends', 'E_PROFILE_MODE');
  need(typeof raw.publicOrigin === 'string', 'E_PROFILE_ORIGIN');
  let origin: URL; try {origin = new URL(raw.publicOrigin);} catch {throw new AdapterError('E_PROFILE_ORIGIN');}
  need(origin.protocol === 'https:' && !origin.username && !origin.password && origin.origin === raw.publicOrigin && origin.pathname === '/' && !origin.search && !origin.hash, 'E_PROFILE_ORIGIN');
  need(Array.isArray(raw.trustedProxyIps) && raw.trustedProxyIps.length > 0 && raw.trustedProxyIps.length <= 2 && new Set(raw.trustedProxyIps).size === raw.trustedProxyIps.length && raw.trustedProxyIps.every((ip: unknown) => ip === '127.0.0.1' || ip === '::1'), 'E_PROFILE_PROXY');
  need(raw.startStopPrivilege === 'direct' || raw.startStopPrivilege === 'sudo-n', 'E_PROFILE_PRIVILEGE');
  if(Object.hasOwn(raw,'expectedDatabaseSchemaVersion'))need(raw.expectedDatabaseSchemaVersion===21||raw.expectedDatabaseSchemaVersion===22||raw.expectedDatabaseSchemaVersion===23,'E_PROFILE_DATABASE_SCHEMA');
  return Object.freeze({...Object.fromEntries(profileKeys.map(k => [k, raw[k]])), unitFiles: Object.freeze(raw.unitFiles.map((f: any) => Object.freeze({...f}))), trustedProxyIps: Object.freeze([...raw.trustedProxyIps]),...(Object.hasOwn(raw,'expectedDatabaseSchemaVersion')?{expectedDatabaseSchemaVersion:raw.expectedDatabaseSchemaVersion}:{})}) as Readonly<SystemdBackupProfile>;
}

async function secureParents(file: string, owner: number, directory = false) {
  for (let cursor = directory ? file : dirname(file);; cursor = dirname(cursor)) {
    const s = await fs.lstat(cursor, {bigint: true});
    need(s.isDirectory() && !s.isSymbolicLink() && s.uid === BigInt(owner) && !(s.mode & 0o022n), 'E_INPUT_DIRECTORY');
    if (dirname(cursor) === cursor) break;
  }
}
async function stableHash(file: string, owner?: number, readOnly = false): Promise<string> {
  const before = await fs.lstat(file, {bigint: true});
  need(before.isFile() && !before.isSymbolicLink() && before.nlink === 1n && (owner === undefined || before.uid === BigInt(owner)) && (!readOnly || !(before.mode & 0o022n)), 'E_INPUT_FILE');
  const h = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = await h.stat({bigint: true}); need(sameFile(before, opened), 'E_INPUT_CHANGED');
    const digest = createHash('sha256'), bytes = Buffer.alloc(64 * 1024); let offset = 0;
    for (;;) {const chunk = await h.read(bytes, 0, bytes.length, offset); if (!chunk.bytesRead) break; digest.update(bytes.subarray(0, chunk.bytesRead)); offset += chunk.bytesRead;}
    need(BigInt(offset) === before.size && sameFile(before, await h.stat({bigint: true})) && sameFile(before, await fs.lstat(file, {bigint: true})), 'E_INPUT_CHANGED');
    return digest.digest('hex');
  } finally {await h.close();}
}
async function smallFile(file: string, maximum: number, owner?: number): Promise<Buffer> {
  const before = await fs.lstat(file, {bigint: true});
  need(before.isFile() && !before.isSymbolicLink() && before.nlink === 1n && before.size <= BigInt(maximum) && (owner === undefined || before.uid === BigInt(owner)), 'E_INPUT_FILE');
  const h = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {need(sameFile(before, await h.stat({bigint: true})), 'E_INPUT_CHANGED'); const bytes = await h.readFile(); need(bytes.length <= maximum && sameFile(before, await h.stat({bigint: true})) && sameFile(before, await fs.lstat(file, {bigint: true})), 'E_INPUT_CHANGED'); return bytes;}
  finally {await h.close();}
}
export async function loadSystemdBackupProfile(file: string) {
  absolute(file);
  const owner = process.getuid?.(); need(owner !== undefined, 'E_LINUX_REQUIRED');
  for (let cursor = dirname(file);; cursor = dirname(cursor)) {const s = await fs.lstat(cursor, {bigint: true}); need(s.isDirectory() && !s.isSymbolicLink() && (s.uid === 0n || s.uid === BigInt(owner)) && !(s.mode & 0o022n), 'E_PROFILE_DIRECTORY'); if (dirname(cursor) === cursor) break;}
  const s = await fs.lstat(file, {bigint: true}); need(s.uid === 0n || s.uid === BigInt(owner), 'E_PROFILE_OWNER');
  need(!(s.mode & 0o022n) && (s.uid === 0n || (s.mode & 0o777n) === 0o600n), 'E_PROFILE_PRIVATE');
  let raw: unknown; try {raw = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(await smallFile(file, 32768, Number(s.uid))));} catch (error) {if (error instanceof AdapterError) throw error; throw new AdapterError('E_PROFILE_JSON');}
  return parseSystemdBackupProfile(raw);
}

interface PublicSourceManifest {format: 'tongzhou-public-source-v1'; files: {path: string; sha256: string}[]; links: {path: string; target: string}[]}
function publicSourceRelative(path: unknown): path is string {
  return typeof path === 'string' && path.length <= 800 && !/[\\\x00-\x1f\x7f]/.test(path) && /^(?:apps\/|packages\/|scripts\/|node_modules\/|dist\/|package(?:-lock)?\.json$|tsconfig\.json$)/.test(path) && path.split('/').every(p => p && p !== '.' && p !== '..' && !/^(?:\.env(?:\..*)?|\.npmrc|\.ssh|\.aws|\.config|\.claude|\.git|\.DS_Store|credentials?(?:\..*)?|id_(?:rsa|ed25519|ecdsa)(?:\..*)?)$/i.test(p)) && !/\.(?:pem|key|p12|pfx)$/i.test(path);
}
export function parsePublicSourceManifest(raw: unknown): PublicSourceManifest {
  object(raw, ['format', 'files', 'links']); need(raw.format === 'tongzhou-public-source-v1' && Array.isArray(raw.files) && raw.files.length >= 4 && raw.files.length <= 50000 && Array.isArray(raw.links) && raw.links.length <= 50000, 'E_SOURCE_MANIFEST');
  const paths = new Set<string>();
  for (const item of raw.files) {
    object(item, ['path', 'sha256']);
    need(publicSourceRelative(item.path) && isHash(item.sha256) && !paths.has(item.path), 'E_SOURCE_MANIFEST');
    paths.add(item.path);
  }
  need(['apps/server/src/main.ts', 'apps/server/src/service-profile.ts', 'node_modules/tsx/package.json', 'node_modules/tsx/dist/loader.mjs'].every(p => paths.has(p)), 'E_SOURCE_MANIFEST');
  const linkPaths = new Set<string>();
  for (const link of raw.links) {object(link, ['path', 'target']); need(publicSourceRelative(link.path) && !linkPaths.has(link.path) && typeof link.target === 'string' && link.target.length > 0 && link.target.length <= 4096 && !isAbsolute(link.target) && !/[\\\x00-\x1f\x7f]/.test(link.target), 'E_SOURCE_LINK_MANIFEST'); const fakeRoot = '/tongzhou-public-source'; const actual = resolve(fakeRoot, dirname(link.path), link.target); need(below(fakeRoot, actual) && publicSourceRelative(relative(fakeRoot, actual)), 'E_SOURCE_LINK_MANIFEST'); linkPaths.add(link.path);}
  return {format: raw.format, files: raw.files.map((f: any) => ({...f})).sort((a: any, b: any) => a.path.localeCompare(b.path)), links: raw.links.map((f: any) => ({...f})).sort((a: any, b: any) => a.path.localeCompare(b.path))};
}

/** A bounded subset of systemd's unit syntax for the reviewed inline public
 * deployment. No shell, specifiers, EnvironmentFile, credentials, auxiliary
 * Exec commands or implicit environment overrides are supported. */
function unitWords(text: string): string[] {
  const result: string[] = []; let word = '', quoted: string | null = null, started = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') {const next = text[++i]; need(next !== undefined && ['\\', '"', "'", ' '].includes(next), 'E_UNIT_SYNTAX'); word += next; started = true;}
    else if (quoted) {if (c === quoted) quoted = null; else word += c;}
    else if (c === '"' || c === "'") {quoted = c; started = true;}
    else if (/\s/.test(c)) {if (started) {result.push(word); word = ''; started = false;}}
    else {word += c; started = true;}
  }
  need(!quoted, 'E_UNIT_SYNTAX'); if (started) result.push(word); return result;
}
export function verifyPublicUnitConfiguration(profile: Readonly<SystemdBackupProfile>, files: readonly string[]) {
  const accepted: Record<string, Set<string>> = {Unit: new Set(['Description', 'After']), Service: new Set(['Type', 'User', 'Group', 'WorkingDirectory', 'ExecStart', 'Environment', 'Restart', 'TimeoutStopSec', 'KillSignal', 'KillMode', 'UMask', 'LimitCORE', 'NoNewPrivileges', 'PrivateTmp', 'ProtectSystem', 'ProtectHome', 'ReadWritePaths', 'CapabilityBoundingSet', 'CPUQuota', 'MemoryMax', 'TasksMax']), Install: new Set(['WantedBy'])};
  const env = new Map<string, string>(), values = new Map<string, string>();
  for (const file of files) {
    need(file.length <= 65536, 'E_UNIT_SIZE'); let section = '';
    for (const raw of file.split('\n')) {
      const line = raw.trim(); if (!line || line.startsWith('#') || line.startsWith(';')) continue;
      const header = /^\[(Unit|Service|Install)\]$/.exec(line); if (header) {section = header[1]; continue;}
      const match = /^([A-Za-z][A-Za-z0-9]*)=(.*)$/.exec(line); need(match && accepted[section]?.has(match[1]) && (!match[2].includes('%') || match[1] === 'CPUQuota' && /^[1-9][0-9]*%$/.test(match[2])) && !match[2].includes('$') && !/[\x00-\x1f\x7f]/.test(match[2]), 'E_UNIT_UNSUPPORTED');
      const [, key, value] = match;
      if (section === 'Service' && key === 'Environment') {
        need(value.trim().length > 0, 'E_UNIT_ENVIRONMENT');
        for (const assignment of unitWords(value)) {const at = assignment.indexOf('='); need(at > 0, 'E_UNIT_ENVIRONMENT'); const name = assignment.slice(0, at); need(['PORT', 'RELAY_SERVICE_MODE', 'RELAY_PUBLIC_ORIGIN', 'RELAY_TRUSTED_PROXY_IPS', 'RELAY_DATA_DIR', 'HOME', 'PATH', 'NODE_OPTIONS'].includes(name) && !env.has(name), 'E_UNIT_ENVIRONMENT'); env.set(name, assignment.slice(at + 1));}
      } else {const full = `${section}.${key}`; need(!values.has(full), 'E_UNIT_OVERRIDE'); values.set(full, value);}
    }
  }
  for (const [key, expected] of Object.entries({Type: 'simple', User: profile.serviceUser, Group: profile.serviceUser, WorkingDirectory: profile.workingDirectory, Restart: 'no', KillSignal: 'SIGTERM', KillMode: 'control-group', ReadWritePaths: profile.dataRoot})) need(values.get(`Service.${key}`) === expected, 'E_UNIT_PUBLIC_CONTEXT');
  need(JSON.stringify(unitWords(values.get('Service.ExecStart') ?? '')) === JSON.stringify([profile.nodePath, '--import', 'tsx', 'apps/server/src/main.ts']), 'E_UNIT_PUBLIC_CONTEXT');
  for (const [key, expected] of Object.entries({PORT: String(profile.port), RELAY_SERVICE_MODE: profile.serviceMode, RELAY_PUBLIC_ORIGIN: profile.publicOrigin, RELAY_TRUSTED_PROXY_IPS: profile.trustedProxyIps.join(','), RELAY_DATA_DIR: profile.dataRoot})) need(env.get(key) === expected, 'E_UNIT_PUBLIC_CONTEXT');
  if (env.has('HOME')) absolute(env.get('HOME'));
  if (env.has('PATH')) for (const item of env.get('PATH')!.split(':')) absolute(item);
  if (env.has('NODE_OPTIONS')) need(/^--max-old-space-size=[1-9][0-9]{1,4}$/.test(env.get('NODE_OPTIONS')!), 'E_UNIT_NODE_OPTIONS');
}

// Explicit v239 properties. Do not request Environment, ExecStart or all props.
export const SYSTEMD_PROPERTIES = ['Id', 'LoadState', 'ActiveState', 'SubState', 'Job', 'MainPID', 'InvocationID', 'ExecMainPID', 'ExecMainCode', 'ExecMainStatus', 'ExecMainStartTimestampMonotonic', 'ExecMainExitTimestampMonotonic', 'Result', 'ControlGroup', 'User', 'WorkingDirectory', 'FragmentPath', 'DropInPaths', 'NeedDaemonReload', 'Type', 'KillMode', 'Restart'] as const;
export type SystemdShow = Record<typeof SYSTEMD_PROPERTIES[number], string>;
export function parseSystemdShow(text: string): SystemdShow {
  need(text.length <= 65536, 'E_SYSTEMD_SHOW'); const result: Record<string, string> = Object.create(null);
  for (const line of text.trimEnd().split('\n')) {const at = line.indexOf('='); need(at > 0, 'E_SYSTEMD_SHOW'); const key = line.slice(0, at); need((SYSTEMD_PROPERTIES as readonly string[]).includes(key) && !Object.hasOwn(result, key), 'E_SYSTEMD_SHOW'); result[key] = line.slice(at + 1);}
  need(SYSTEMD_PROPERTIES.every(k => Object.hasOwn(result, k)), 'E_SYSTEMD_SHOW');
  // v239 prints the (0,"/") no-job tuple as an empty Job= under -p.
  if (result.Job === '') result.Job = '0';
  for (const key of ['Job', 'MainPID', 'ExecMainPID', 'ExecMainCode', 'ExecMainStatus', 'ExecMainStartTimestampMonotonic', 'ExecMainExitTimestampMonotonic'] as const) need(/^\d+$/.test(result[key]), 'E_SYSTEMD_SHOW');
  need(!result.InvocationID || /^[a-f0-9]{32}$/.test(result.InvocationID), 'E_SYSTEMD_SHOW');
  return result as SystemdShow;
}
const settled = (s: SystemdShow) => s.Job === '0' && (s.ActiveState === 'active' && s.SubState === 'running' || s.ActiveState === 'inactive' && s.SubState === 'dead');
export interface SystemdInstance {bootId: string; invocationId: string; pid: number; started: string; priorExit: string; cgroup: string}
const instanceId = (s: SystemdInstance) => `${s.bootId}:${s.invocationId}:${s.pid}:${s.started}`;
function activeInstance(s: SystemdShow, bootId: string): SystemdInstance {
  need(settled(s) && s.ActiveState === 'active' && s.InvocationID && !/^0+$/.test(s.InvocationID) && Number.isSafeInteger(Number(s.MainPID)) && Number(s.MainPID) > 0 && s.ExecMainPID === s.MainPID && BigInt(s.ExecMainStartTimestampMonotonic) > 0n && s.ControlGroup.startsWith('/') && !s.ControlGroup.split('/').includes('..'), 'E_INSTANCE_UNKNOWN');
  return {bootId, invocationId: s.InvocationID, pid: Number(s.MainPID), started: s.ExecMainStartTimestampMonotonic, priorExit: s.ExecMainExitTimestampMonotonic, cgroup: s.ControlGroup};
}
export function provesNormalStop(s: SystemdShow, bootId: string, original: Readonly<SystemdInstance>): boolean {
  return settled(s) && s.ActiveState === 'inactive' && s.MainPID === '0' && bootId === original.bootId && s.InvocationID === original.invocationId && s.ExecMainPID === String(original.pid) && s.ExecMainStartTimestampMonotonic === original.started && BigInt(s.ExecMainExitTimestampMonotonic) > BigInt(original.started) && BigInt(s.ExecMainExitTimestampMonotonic) > BigInt(original.priorExit) && s.ExecMainCode === '1' && s.ExecMainStatus === '0' && s.Result === 'success';
}

async function systemctl(profile: Readonly<SystemdBackupProfile>, action: 'show' | 'stop' | 'start'): Promise<void | string> {
  const args = action === 'show' ? ['--no-ask-password', 'show', '--no-pager', `--property=${SYSTEMD_PROPERTIES.join(',')}`, '--', profile.unit] : ['--no-ask-password', '--no-block', action, '--', profile.unit];
  const sudo = action !== 'show' && profile.startStopPrivilege === 'sudo-n';
  return await new Promise((accept, reject) => {
    let output = '', overflow = false, timedOut = false; const child = spawn(sudo ? '/usr/bin/sudo' : '/usr/bin/systemctl', sudo ? ['-n', '/usr/bin/systemctl', ...args] : args, {stdio: ['ignore', 'pipe', 'ignore'], env: {PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C', SYSTEMD_PAGER: 'cat', SYSTEMD_COLORS: '0'}});
    // A client timeout is not a manager job result. Kill only this client and
    // wait for close; the adapter retains uncertain state and sends no retry.
    const timer = setTimeout(() => {timedOut = true; child.kill('SIGTERM');}, 10000);
    child.stdout.on('data', (chunk: Buffer) => {if (output.length + chunk.length <= 65536) output += chunk.toString('utf8'); else overflow = true;});
    child.once('error', () => {clearTimeout(timer); reject(new AdapterError('E_SYSTEMCTL_CLIENT'));});
    child.once('close', code => {clearTimeout(timer); if (timedOut || overflow || code !== 0) reject(new AdapterError('E_SYSTEMCTL_CLIENT')); else accept(action === 'show' ? output : undefined);});
  });
}
const align = (n: number, alignment: number) => Math.ceil(n / alignment) * alignment;
function dbusString(value: string) {const bytes = Buffer.from(value), result = Buffer.alloc(5 + bytes.length); result.writeUInt32LE(bytes.length); bytes.copy(result, 4); return result;}
/** Three fixed local D-Bus calls only; flags disable bus auto-start and do not
 * request interactive authorization. RefUnit requires an existing permission.
 * Protocol: https://dbus.freedesktop.org/doc/dbus-specification.html */
export function systemdRefMessage(member: 'Hello' | 'GetNameOwner' | 'RefUnit' | 'UnrefUnit', serial: number, unit: string): Buffer {
  need(Number.isInteger(serial) && serial > 0 && serial <= 0xffffffff && /^tongzhou-[a-z0-9][a-z0-9-]{0,80}\.service$/.test(unit), 'E_DBUS_ARGUMENT');
  const hello = member === 'Hello', busCall = hello || member === 'GetNameOwner'; need(busCall || member === 'RefUnit' || member === 'UnrefUnit', 'E_DBUS_ARGUMENT');
  const fields: Buffer[] = []; let size = 0;
  const field = (code: number, signature: 's' | 'o' | 'g', value: string) => {
    const pad = Buffer.alloc(align(size, 8) - size), prefix = Buffer.from([code, 1, signature.charCodeAt(0), 0]);
    const data = signature === 'g' ? Buffer.from([value.length, ...Buffer.from(value), 0]) : dbusString(value);
    fields.push(pad, prefix, data); size += pad.length + prefix.length + data.length;
  };
  field(1, 'o', busCall ? '/org/freedesktop/DBus' : '/org/freedesktop/systemd1');
  field(2, 's', busCall ? 'org.freedesktop.DBus' : 'org.freedesktop.systemd1.Manager'); field(3, 's', member);
  field(6, 's', busCall ? 'org.freedesktop.DBus' : 'org.freedesktop.systemd1'); if (!hello) field(8, 'g', 's');
  const body = hello ? Buffer.alloc(0) : dbusString(member === 'GetNameOwner' ? 'org.freedesktop.systemd1' : unit), fixed = Buffer.alloc(16); fixed[0] = 0x6c; fixed[1] = 1; fixed[2] = 2; fixed[3] = 1; fixed.writeUInt32LE(body.length, 4); fixed.writeUInt32LE(serial, 8); fixed.writeUInt32LE(size, 12);
  return Buffer.concat([fixed, ...fields, Buffer.alloc(align(16 + size, 8) - 16 - size), body]);
}
export interface SystemdRefReply {type: number; replySerial: number | null; sender: string | null; destination: string | null; signature: string; body: Buffer; littleEndian: boolean}
export function systemdRefReply(frame: Buffer): SystemdRefReply {
  need(frame.length >= 16 && (frame[0] === 0x6c || frame[0] === 0x42) && frame[3] === 1, 'E_DBUS_FRAME');
  const uint = (offset: number) => {need(offset + 4 <= frame.length, 'E_DBUS_FRAME'); return frame[0] === 0x6c ? frame.readUInt32LE(offset) : frame.readUInt32BE(offset);};
  const end = 16 + uint(12); need(end <= frame.length && align(end, 8) + uint(4) === frame.length && frame.length <= 1024 * 1024, 'E_DBUS_FRAME');
  let cursor = 16, replySerial: number | null = null, sender: string | null = null, destination: string | null = null, bodySignature = ''; const seen = new Set<number>();
  while (cursor < end) {
    cursor = align(cursor, 8); need(cursor + 4 <= end, 'E_DBUS_FRAME'); const code = frame[cursor++], sigLength = frame[cursor++];
    need(code > 0 && !seen.has(code) && sigLength === 1 && frame[cursor + 1] === 0, 'E_DBUS_FRAME'); seen.add(code); const signature = String.fromCharCode(frame[cursor]); cursor += 2;
    if (signature === 'u') {cursor = align(cursor, 4); const value = uint(cursor); cursor += 4; if (code === 5) replySerial = value;}
    else if (signature === 's' || signature === 'o') {cursor = align(cursor, 4); const length = uint(cursor); cursor += 4; need(cursor + length < end && frame[cursor + length] === 0, 'E_DBUS_FRAME'); const value = frame.subarray(cursor, cursor + length).toString('utf8'); if (code === 7) sender = value; if (code === 6) destination = value; cursor += length + 1;}
    else if (signature === 'g') {need(cursor < end, 'E_DBUS_FRAME'); const length = frame[cursor++]; need(cursor + length < end && frame[cursor + length] === 0, 'E_DBUS_FRAME'); if (code === 8) bodySignature = frame.subarray(cursor, cursor + length).toString('utf8'); cursor += length + 1;}
    else throw new AdapterError('E_DBUS_FRAME');
    need(cursor <= end && (code !== 5 || signature === 'u'), 'E_DBUS_FRAME');
  }
  need(cursor === end && (frame[1] !== 2 && frame[1] !== 3 || replySerial !== null && replySerial > 0), 'E_DBUS_FRAME'); return {type: frame[1], replySerial, sender, destination, signature: bodySignature, body: frame.subarray(align(end, 8)), littleEndian: frame[0] === 0x6c};
}
export function verifySystemdRefReply(reply: SystemdRefReply, sender: string, destination: string | null, stringBody: boolean): string | null {
  need(reply.sender === sender && (destination === null || reply.destination === destination), 'E_DBUS_REPLY_IDENTITY');
  need(reply.type === 2, 'E_UNIT_REF_DENIED');
  if (!stringBody) {need(reply.signature === '' && reply.body.length === 0, 'E_DBUS_REPLY_BODY'); return null;}
  need(reply.signature === 's' && reply.body.length >= 5, 'E_DBUS_REPLY_BODY'); const n = reply.littleEndian ? reply.body.readUInt32LE(0) : reply.body.readUInt32BE(0); need(n + 5 === reply.body.length && reply.body[n + 4] === 0, 'E_DBUS_REPLY_BODY'); const value = reply.body.subarray(4, 4 + n).toString('utf8'); need(/^:[0-9]+\.[0-9]+$/.test(value), 'E_DBUS_REPLY_BODY'); return value;
}
export interface UnitReference {assert(): void; close(): Promise<void>}
async function holdSystemdUnit(unit: string): Promise<UnitReference> {
  const socketPath = '/run/dbus/system_bus_socket'; await secureParents(socketPath, 0); const socketStat = await fs.lstat(socketPath); need(socketStat.isSocket() && socketStat.uid === 0 && !socketStat.isSymbolicLink(), 'E_UNIT_REF_SOCKET');
  const socket = createConnection(socketPath); let buffer = Buffer.alloc(0), authenticated = false, alive = true, serial = 0;
  const pending = new Map<number, {accept(reply: SystemdRefReply): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout>}>();
  let authAccept!: () => void, authReject!: (error: Error) => void;
  const auth = new Promise<void>((accept, reject) => {authAccept = accept; authReject = reject;});
  const fail = () => {alive = false; const error = new AdapterError('E_UNIT_REF_CONNECTION'); authReject(error); for (const item of pending.values()) {clearTimeout(item.timer); item.reject(error);} pending.clear(); socket.destroy();};
  const timer = setTimeout(fail, 5000);
  socket.once('connect', () => socket.write(`\0AUTH EXTERNAL ${Buffer.from(String(process.getuid!())).toString('hex')}\r\n`));
  socket.on('error', fail); socket.on('end', fail); socket.on('close', () => {alive = false;});
  socket.on('data', bytes => {
    try {
      need(buffer.length + bytes.length <= 1024 * 1024, 'E_DBUS_FRAME'); buffer = Buffer.concat([buffer, bytes]);
      if (!authenticated) {const end = buffer.indexOf('\r\n'); if (end < 0) {need(buffer.length <= 1024, 'E_DBUS_AUTH'); return;} need(/^OK [a-f0-9]{32}$/.test(buffer.subarray(0, end).toString()), 'E_DBUS_AUTH'); buffer = buffer.subarray(end + 2); authenticated = true; clearTimeout(timer); socket.write('BEGIN\r\n'); authAccept();}
      while (buffer.length >= 16) {
        need(buffer[0] === 0x6c || buffer[0] === 0x42, 'E_DBUS_FRAME'); const uint = (n: number) => buffer[0] === 0x6c ? buffer.readUInt32LE(n) : buffer.readUInt32BE(n);
        const size = align(16 + uint(12), 8) + uint(4); need(size <= 1024 * 1024, 'E_DBUS_FRAME'); if (buffer.length < size) break;
        const reply = systemdRefReply(buffer.subarray(0, size)); buffer = buffer.subarray(size); const item = reply.replySerial === null ? undefined : pending.get(reply.replySerial);
        if (item && (reply.type === 2 || reply.type === 3)) {clearTimeout(item.timer); pending.delete(reply.replySerial!); item.accept(reply);}
      }
    } catch {fail();}
  });
  let uniqueName: string | null = null, managerName = '';
  const call = async (member: 'Hello' | 'GetNameOwner' | 'RefUnit' | 'UnrefUnit') => {
    need(alive && authenticated, 'E_UNIT_REF_CONNECTION'); const id = ++serial;
    const reply = await new Promise<SystemdRefReply>((accept, reject) => {pending.set(id, {accept, reject, timer: setTimeout(() => {pending.delete(id); reject(new AdapterError('E_UNIT_REF_TIMEOUT')); fail();}, 5000)}); socket.write(systemdRefMessage(member, id, unit));});
    return verifySystemdRefReply(reply, member === 'Hello' || member === 'GetNameOwner' ? 'org.freedesktop.DBus' : managerName, uniqueName, member === 'Hello' || member === 'GetNameOwner');
  };
  try {await auth; uniqueName = await call('Hello'); managerName = (await call('GetNameOwner'))!; await call('RefUnit');}
  catch (error) {clearTimeout(timer); socket.destroy(); throw error;}
  return {assert() {need(alive, 'E_UNIT_REF_CONNECTION');}, async close() {if (alive) {try {await call('UnrefUnit');} finally {socket.destroy(); alive = false;}}}};
}
async function bootId() {const value = (await fs.readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim(); need(/^[a-f0-9-]{36}$/.test(value), 'E_BOOT_ID'); return value;}
export async function procText(path: string, maximum: number) {
  const h = await fs.open(path, constants.O_RDONLY);
  try {
    const buffer = Buffer.alloc(maximum + 1); let total = 0;
    // procfs seq files can return a short read before EOF. Keep this same FD's
    // position and read until EOF; a partial table must never mean port closed.
    for (;;) {const {bytesRead} = await h.read(buffer, total, buffer.length - total, null); if (!bytesRead) break; total += bytesRead; need(total <= maximum, 'E_PROC_SIZE');}
    return buffer.subarray(0, total).toString('utf8');
  } finally {await h.close();}
}
async function processesInCgroup(cgroup: string): Promise<number[]> {
  need(cgroup.startsWith('/') && !cgroup.split('/').some(p => p === '.' || p === '..') && !/[\\\x00-\x1f\x7f]/.test(cgroup), 'E_CGROUP'); const result: number[] = [];
  // v239 installations may use legacy, hybrid or unified cgroups. /proc is
  // authoritative and includes every descendant rather than only cgroup.procs.
  for (const name of await fs.readdir('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {const lines = (await procText(`/proc/${name}/cgroup`, 32768)).trim().split('\n');
      if (lines.some(line => {const match = /^\d+:([^:]*):(\/.*)$/.exec(line); return Boolean(match && (!match[1] || match[1].split(',').includes('name=systemd')) && (match[2] === cgroup || match[2].startsWith(cgroup + '/')));})) result.push(Number(name));
    } catch (e: any) {if (e.code !== 'ENOENT' && e.code !== 'ESRCH') throw new AdapterError('E_CGROUP_UNREADABLE');}
  }
  return result.sort((a, b) => a - b);
}
interface Listener {inode: string; loopback: boolean}
async function listeners(port: number): Promise<Listener[]> {
  const rows: Listener[] = [], hex = port.toString(16).toUpperCase().padStart(4, '0');
  for (const [table, loopback] of [['tcp', '0100007F'], ['tcp6', '00000000000000000000000001000000']] as const) {
    for (const line of (await procText(`/proc/net/${table}`, 4 * 1024 * 1024)).split('\n').slice(1)) {
      const fields = line.trim().split(/\s+/); if (fields.length < 10 || fields[3] !== '0A') continue;
      const [address, p] = fields[1].split(':'); if (p === hex) rows.push({inode: fields[9], loopback: address === loopback});
    }
  }
  return rows;
}
async function listenerOwned(pid: number, rows: Listener[]) {
  const sockets = new Set<string>();
  for (const fd of await fs.readdir(`/proc/${pid}/fd`)) {try {const link = await fs.readlink(`/proc/${pid}/fd/${fd}`); const m = /^socket:\[(\d+)\]$/.exec(link); if (m) sockets.add(m[1]);} catch (e: any) {if (e.code !== 'ENOENT') throw e;}}
  return rows.length > 0 && rows.every(row => row.loopback && sockets.has(row.inode));
}
async function verifyProcess(profile: Readonly<SystemdBackupProfile>, s: SystemdInstance) {
  need(await fs.readlink(`/proc/${s.pid}/exe`) === profile.nodePath && await fs.readlink(`/proc/${s.pid}/cwd`) === profile.workingDirectory, 'E_PROCESS_IDENTITY');
  const status = await procText(`/proc/${s.pid}/status`, 65536), ids = /^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)$/m.exec(status);
  need(ids && ids.slice(1).every(id => Number(id) === profile.serviceUid), 'E_PROCESS_UID');
  const argv = (await procText(`/proc/${s.pid}/cmdline`, 65536)).split('\0'); if (argv.at(-1) === '') argv.pop();
  need(JSON.stringify(argv) === JSON.stringify([profile.nodePath, '--import', 'tsx', 'apps/server/src/main.ts']), 'E_PROCESS_COMMAND');
  const pids = await processesInCgroup(s.cgroup); need(pids.includes(s.pid), 'E_PROCESS_CGROUP'); return pids;
}
async function ready(profile: Readonly<SystemdBackupProfile>): Promise<boolean> {
  // Fixed local HEAD only. The origin is validated configuration, used solely
  // for the Host header; no configurable URL is ever contacted.
  return await new Promise(accept => {const req = request({host: profile.trustedProxyIps.includes('127.0.0.1') ? '127.0.0.1' : '::1', port: profile.port, method: 'HEAD', path: '/', headers: {host: new URL(profile.publicOrigin).host, 'x-forwarded-proto': 'https', 'x-forwarded-for': '127.0.0.1'}}, res => {res.resume(); accept(res.statusCode === 200);}); req.setTimeout(2000, () => req.destroy()); req.once('error', () => accept(false)); req.end();});
}

const workTerminal: Record<string, ReadonlySet<string>> = {
  run: new Set(['succeeded', 'failed', 'stopped']), execution_request: new Set(['rejected', 'cancelled', 'started', 'expired']),
  device_execution: new Set(['closed']), agent_gateway_job: new Set(['submitted', 'imported', 'cancelled']),
  work_goal: new Set(['draft', 'paused', 'ready', 'exhausted']), browser_verification: new Set(['succeeded', 'failed', 'stopped']),
  // No such current contract exists; any future/legacy row is unverified.
  goal_assignment: new Set(),
};
const workActive: Record<string, ReadonlySet<string>> = {run: new Set(['queued', 'running', 'waiting_approval', 'stopping']), execution_request: new Set(['pending']), device_execution: new Set(['offered', 'started']), agent_gateway_job: new Set(['pending', 'claimed']), work_goal: new Set(['running']), browser_verification: new Set(['prepared', 'running', 'stopping']), goal_assignment: new Set()};
async function readonlyDatabase<T>(root: string, action: (db: DatabaseSync) => T,expectedDatabaseSchemaVersion:21|22|23=21): Promise<T> {
  need(expectedDatabaseSchemaVersion===21||expectedDatabaseSchemaVersion===22||expectedDatabaseSchemaVersion===23,'E_DATABASE_SCHEMA');
  for (const folder of [root, join(root, 'data')]) {const s = await fs.lstat(folder); need(s.isDirectory() && !s.isSymbolicLink(), 'E_DATABASE_DIRECTORY');}
  const file = join(root, 'data/workbench.sqlite'), before = await fs.lstat(file, {bigint: true});
  need(before.isFile() && !before.isSymbolicLink() && before.nlink === 1n, 'E_DATABASE_FILE');
  const db = new DatabaseSync(file, {readOnly: true});
  try {db.exec('PRAGMA query_only=ON'); need((db.prepare('PRAGMA user_version').get() as {user_version: number}).user_version === expectedDatabaseSchemaVersion && (db.prepare('PRAGMA quick_check(1)').get() as {quick_check: string}).quick_check === 'ok', 'E_DATABASE_SCHEMA'); need(sameInode(before, await fs.lstat(file, {bigint: true})), 'E_DATABASE_CHANGED'); const value = action(db); need(sameInode(before, await fs.lstat(file, {bigint: true})), 'E_DATABASE_CHANGED'); return value;}
  finally {db.close();}
}
export async function inspectColdWorkState(root: string,expectedDatabaseSchemaVersion:21|22|23=21): Promise<'idle' | 'busy' | 'unknown'> {
  try {return await readonlyDatabase(root, db => {
    const kinds = Object.keys(workTerminal); const rows = db.prepare(`SELECT kind,json_extract(body,'$.state') AS state FROM objects WHERE kind IN (${kinds.map(() => '?').join(',')})`).all(...kinds) as {kind: string; state: unknown}[];
    let busy = false;
    for (const row of rows) {if (typeof row.state !== 'string' || !workTerminal[row.kind].has(row.state) && !workActive[row.kind].has(row.state)) return 'unknown'; if (workActive[row.kind].has(row.state)) busy = true;}
    return busy ? 'busy' : 'idle';
  },expectedDatabaseSchemaVersion);} catch {return 'unknown';}
}

// Same selected input files as backup.ts paths()/allowed(), including bound
// social references only. Do not traverse worker secrets or the maintenance lock.
function importedRelative(path: string) {return path.length > 0 && path.length <= 400 && path.split('/').every(p => p && p !== '.' && p !== '..' && !p.startsWith('.') && !/[\x00-\x1f\x7f\\]/.test(p));}
function backupAllowed(path: string) {
  return /^social-attachments\/[0-9a-f-]{36}\/(?:original|preview)$/.test(path) || /^exports\/(?:todo|document)-[A-Za-z0-9-]+\/delivery\/(?:evidence\.json|evidence\/[0-9a-f-]{36}\.png)$/.test(path) || /^handoffs\/[0-9a-f-]{36}\/task\.md$/.test(path) || /^browser-evidence\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.png$/.test(path) || path === 'data/workbench.sqlite' || path === 'data/upstream-updates.json' || /^artifacts\/[0-9a-f-]{36}\/(?:document\.md|README\.md|package\.json|(?:src|tests)\/[a-zA-Z0-9_./-]+\.(?:js|mjs|json|md))$/.test(path) || /^exports\/(?:todo|document)-[A-Za-z0-9-]+\/(?:delivery\/summary\.md|document\.md|README\.md|package\.json|(?:src|tests)\/[a-zA-Z0-9_./-]+\.(?:js|mjs|json|md))$/.test(path) || (() => {const m = /^(?:imports|artifacts)\/([0-9a-f-]{36})\/(.+)$/.exec(path); if (m) return importedRelative(m[2]); const e = /^exports\/project-[A-Za-z0-9-]+\/(.+)$/.exec(path); return Boolean(e && (e[1] === 'delivery/summary.md' || importedRelative(e[1])));})();
}
async function optionalStat(path: string) {try {return await fs.lstat(path, {bigint: true});} catch (e: any) {if (e.code === 'ENOENT') return null; throw e;}}
export async function coldBackupInputIdentity(root: string,expectedDatabaseSchemaVersion:21|22|23=21): Promise<string> {
  absolute(root); need(!await optionalStat(join(root, 'server.lock')), 'E_SERVER_LOCK');
  const wal = await optionalStat(join(root, 'data/workbench.sqlite-wal')); need(!wal || wal.isFile() && !wal.isSymbolicLink() && wal.size === 0n, 'E_NONEMPTY_WAL');
  const files = new Map<string, {size?: number; hash?: string}>();
  const walk = async (directory: string, prefix: string): Promise<void> => {
    const before = await fs.lstat(directory, {bigint: true}); need(before.isDirectory() && !before.isSymbolicLink(), 'E_DATA_DIRECTORY');
    for (const entry of await fs.readdir(directory, {withFileTypes: true})) {
      need(!entry.isSymbolicLink(), 'E_DATA_LINK'); const key = prefix + entry.name;
      if (entry.isDirectory()) await walk(join(directory, entry.name), key + '/');
      else if (key !== 'data/workbench.sqlite-wal' && key !== 'data/workbench.sqlite-shm') {need(backupAllowed(key), 'E_DATA_SCOPE'); files.set(key, {});}
    }
    need(sameFile(before, await fs.lstat(directory, {bigint: true})), 'E_DATA_CHANGED');
  };
  await walk(join(root, 'data'), 'data/');
  for (const folder of ['artifacts', 'exports', 'imports', 'handoffs', 'browser-evidence']) if (await optionalStat(join(root, folder))) await walk(join(root, folder), `${folder}/`);
  const attachments = await readonlyDatabase(root, db => db.prepare("SELECT json_extract(body,'$.id') AS id,json_extract(body,'$.size') AS size,json_extract(body,'$.hash') AS hash,json_extract(body,'$.previewSize') AS previewSize,json_extract(body,'$.previewHash') AS previewHash FROM objects WHERE kind='social_attachment' AND json_extract(body,'$.state')='bound'").all(),expectedDatabaseSchemaVersion) as {id: string; size: number; hash: string; previewSize: number | null; previewHash: string | null}[];
  for (const item of attachments) {
    need(/^[0-9a-f-]{36}$/.test(item.id) && Number.isSafeInteger(item.size) && item.size >= 0 && isHash(item.hash) && (item.previewHash === null || isHash(item.previewHash) && Number.isSafeInteger(item.previewSize) && item.previewSize! >= 0), 'E_ATTACHMENT_REFERENCE');
    for (const folder of ['social-attachments', `social-attachments/${item.id}`]) {const s = await fs.lstat(join(root, folder)); need(s.isDirectory() && !s.isSymbolicLink(), 'E_ATTACHMENT_DIRECTORY');}
    files.set(`social-attachments/${item.id}/original`, {size: item.size, hash: item.hash});
    if (item.previewHash) files.set(`social-attachments/${item.id}/preview`, {size: item.previewSize!, hash: item.previewHash});
  }
  const digest = createHash('sha256');
  for (const key of [...files.keys()].sort()) {
    const file = join(root, key), before = await fs.lstat(file, {bigint: true}), expected = files.get(key)!;
    need(expected.size === undefined || before.size === BigInt(expected.size), 'E_ATTACHMENT_REFERENCE'); const hash = await stableHash(file);
    need(expected.hash === undefined || hash === expected.hash, 'E_ATTACHMENT_REFERENCE'); digest.update(JSON.stringify([key, before.size.toString(), hash]) + '\n');
  }
  need(!await optionalStat(join(root, 'server.lock')), 'E_SERVER_LOCK'); const afterWal = await optionalStat(join(root, 'data/workbench.sqlite-wal')); need(!afterWal || afterWal.isFile() && !afterWal.isSymbolicLink() && afterWal.size === 0n, 'E_NONEMPTY_WAL');
  return digest.digest('hex');
}

export interface SystemdBackupBindings {
  verifyInputs(): Promise<void>;
  show(): Promise<SystemdShow>;
  bootId(): Promise<string>;
  process(profile: Readonly<SystemdBackupProfile>, instance: SystemdInstance): Promise<number[]>;
  processes(cgroup: string): Promise<number[]>;
  listeners(port: number): Promise<Listener[]>;
  listenerOwned(pid: number, listeners: Listener[]): Promise<boolean>;
  ready(profile: Readonly<SystemdBackupProfile>): Promise<boolean>;
  work(root: string): Promise<'idle' | 'busy' | 'unknown'>;
  coldIdentity(root: string): Promise<string>;
  command(action: 'stop' | 'start'): Promise<void>;
  now(): number;
  wait(): Promise<void>;
  holdUnit?(): Promise<UnitReference>;
}
export interface PublicSourceTree extends Set<string> {links: Map<string, string>}
export function verifyPublicSourceLinks(expected: readonly {path: string; target: string}[], actual: ReadonlyMap<string, string>) {
  need(expected.length === actual.size && expected.every(link => actual.get(link.path) === link.target), 'E_SOURCE_LINK_CHANGED');
}
export async function publicSourceInventory(source: string, owner = 0): Promise<PublicSourceTree> {
  const files = new Set<string>() as PublicSourceTree; files.links = new Map<string, string>(); const links: string[] = [], directories = new Set<string>(), identities: {path: string; identity: BigIntStats}[] = [];
  const walk = async (path: string): Promise<void> => {
    const key = relative(source, path); need(['apps', 'packages', 'scripts', 'node_modules', 'dist'].includes(key) || publicSourceRelative(key), 'E_SOURCE_PRIVATE_INPUT'); const s = await fs.lstat(path, {bigint: true}); need(s.uid === BigInt(owner) && (s.isSymbolicLink() || !(s.mode & 0o022n)), 'E_SOURCE_TREE'); identities.push({path, identity: s});
    if (s.isSymbolicLink()) {const target = await fs.readlink(path); need(!isAbsolute(target) && !/[\\\x00-\x1f\x7f]/.test(target), 'E_SOURCE_LINK'); links.push(path); files.links.set(key, target); return;}
    if (s.isDirectory()) {directories.add(path); for (const name of await fs.readdir(path)) await walk(join(path, name));}
    else {need(s.isFile() && s.nlink === 1n, 'E_SOURCE_TREE'); files.add(path);}
  };
  for (const folder of ['apps', 'packages', 'scripts', 'node_modules', 'dist']) {const path = join(source, folder); if (await optionalStat(path)) await walk(path); else need(folder === 'dist', 'E_SOURCE_TREE');}
  for (const name of ['package.json', 'package-lock.json', 'tsconfig.json']) {const path = join(source, name); if (await optionalStat(path)) await walk(path); else need(name !== 'package.json', 'E_SOURCE_TREE');}
  for (const path of links) {const actual = await fs.realpath(path); need(below(source, actual) && (files.has(actual) || directories.has(actual)), 'E_SOURCE_LINK');}
  for (const {path, identity} of identities) need(sameFile(identity, await fs.lstat(path, {bigint: true})), 'E_SOURCE_CHANGED');
  return files;
}
export {createProtectedMaintenanceSourceVerifier as createMaintenanceSourceVerifier} from './cloud-maintenance-source.mjs';
/** The injectable boundary is for synthetic unit tests. CLI always uses Linux
 * bindings, whose validation runs before any lifecycle or core lock creation. */
export async function createSystemdBackupAdapter(raw: Readonly<SystemdBackupProfile>, testBindings?: SystemdBackupBindings): Promise<{configurationIdentity: string; sourceIdentity: string; adapters: ColdBackupAdapters; probeReference(): Promise<void>; close(): Promise<void>}> {
  const profile = parseSystemdBackupProfile(raw), configurationIdentity = sha(JSON.stringify({...profile, unitFiles: [...profile.unitFiles].sort((a, b) => a.path.localeCompare(b.path)), trustedProxyIps: [...profile.trustedProxyIps].sort()})), sourceIdentity = sha(JSON.stringify([profile.nodePath, profile.nodeSha256, profile.workingDirectory, profile.publicSourceManifestSha256]));
  const pinnedInputs = new Map<string, {identity: BigIntStats; hash: string}>();
  const verifyPinned = async (path: string, expected: string, code: string) => {
    const stat = await fs.lstat(path, {bigint: true}), cached = pinnedInputs.get(path);
    need(stat.uid === 0n && stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1n && !(stat.mode & 0o022n), code);
    if (!cached || !sameFile(cached.identity, stat)) {need(await stableHash(path, 0, true) === expected && sameFile(stat, await fs.lstat(path, {bigint: true})), code); pinnedInputs.set(path, {identity: stat, hash: expected});}
    else need(cached.hash === expected, code);
  };
  const productionVerify = async () => {
    need(process.platform === 'linux' && process.getuid?.() === profile.serviceUid && process.execPath === profile.nodePath, 'E_LINUX_SERVICE_UID');
    await secureParents(profile.workingDirectory, 0, true); await secureParents(profile.nodePath, 0); await secureParents(profile.publicSourceManifestPath, 0);
    await verifyPinned(profile.nodePath, profile.nodeSha256, 'E_NODE_CHANGED');
    await verifyPinned(profile.publicSourceManifestPath, profile.publicSourceManifestSha256, 'E_SOURCE_CHANGED');
    const bytes = await smallFile(profile.publicSourceManifestPath, 8 * 1024 * 1024, 0); need(sha(bytes) === profile.publicSourceManifestSha256, 'E_SOURCE_CHANGED');
    const manifest = parsePublicSourceManifest(JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes)));
    const inventory = await publicSourceInventory(profile.workingDirectory), represented = new Set<string>();
    verifyPublicSourceLinks(manifest.links, inventory.links);
    for (const file of manifest.files) {const path = await fs.realpath(join(profile.workingDirectory, file.path)); need(inventory.has(path), 'E_SOURCE_MANIFEST_COVERAGE'); await verifyPinned(path, file.sha256, 'E_SOURCE_CHANGED'); represented.add(path);}
    need(inventory.size === represented.size && [...inventory].every(path => represented.has(path)), 'E_SOURCE_MANIFEST_COVERAGE');
    const unitContents: string[] = [];
    for (const file of [...profile.unitFiles].sort((a, b) => a.path.localeCompare(b.path))) {await secureParents(file.path, 0); need(await stableHash(file.path, 0, true) === file.sha256, 'E_UNIT_CHANGED'); const bytes = await smallFile(file.path, 65536, 0); need(sha(bytes) === file.sha256, 'E_UNIT_CHANGED'); unitContents.push(new TextDecoder('utf-8', {fatal: true}).decode(bytes));}
    verifyPublicUnitConfiguration(profile, unitContents);
    const passwd = await smallFile('/etc/passwd', 1024 * 1024, 0); need(passwd.toString('utf8').split('\n').some(line => {const fields = line.split(':'); return fields[0] === profile.serviceUser && Number(fields[2]) === profile.serviceUid;}), 'E_SERVICE_USER');
  };
  const b: SystemdBackupBindings = testBindings ?? {verifyInputs: productionVerify, show: async () => parseSystemdShow(await systemctl(profile, 'show') as string), bootId, process: verifyProcess, processes: processesInCgroup, listeners, listenerOwned, ready, work:root=>inspectColdWorkState(root,profile.expectedDatabaseSchemaVersion??21), coldIdentity:root=>coldBackupInputIdentity(root,profile.expectedDatabaseSchemaVersion??21), command: async action => {await systemctl(profile, action);}, now: Date.now, wait: () => new Promise(accept => setTimeout(accept, 100)), holdUnit: () => holdSystemdUnit(profile.unit)};
  await b.verifyInputs();
  const fixedBoot = await b.bootId(); need(/^[a-f0-9-]{36}$/.test(fixedBoot), 'E_BOOT_ID');
  let captured: SystemdInstance | undefined, stopped: SystemdInstance | undefined, unresolved: {action: 'stop' | 'start'; original: SystemdInstance; job: string | null} | undefined;
  let stopIssued = false, startIssued = false, tainted = false, reference: UnitReference | undefined, startCandidate: string | undefined;
  const show = async () => {
    await b.verifyInputs(); reference?.assert(); need(await b.bootId() === fixedBoot, 'E_BOOT_CHANGED'); const s = await b.show(); reference?.assert(); need(await b.bootId() === fixedBoot, 'E_BOOT_CHANGED');
    need(s.Id === profile.unit && s.LoadState === 'loaded' && s.NeedDaemonReload === 'no' && s.User === profile.serviceUser && s.WorkingDirectory === profile.workingDirectory && s.FragmentPath === `/etc/systemd/system/${profile.unit}` && s.Type === 'simple' && s.KillMode === 'control-group' && s.Restart === 'no', 'E_UNIT_CONTEXT');
    const expected = profile.unitFiles.filter(f => f.path !== s.FragmentPath).map(f => f.path).sort(); need(JSON.stringify(s.DropInPaths ? s.DropInPaths.split(' ').sort() : []) === JSON.stringify(expected), 'E_UNIT_CONTEXT');
    return s;
  };
  const inspect = async (): Promise<ColdServiceObservation> => {
    const s = await show(), base: ColdServiceObservation = {configurationIdentity, state: 'unknown', pid: Number(s.MainPID), instanceId: null, stoppedInstanceId: null, cleanStop: false, processesStopped: false, listenerClosed: false, ready: false, sourceSafe: true, sourceIdentity, coldDataIdentity: null};
    const rows = await b.listeners(profile.port); base.listenerClosed = rows.length === 0;
    if (tainted) return base;
    if (unresolved && s.Job !== '0') {if (!unresolved.job) unresolved.job = s.Job; else if (unresolved.job !== s.Job) {tainted = true; return base;}}
    if (!settled(s)) return base;
    if (unresolved) {
      if (unresolved.job && s.Job !== '0' && s.Job !== unresolved.job) return base;
      if (unresolved.action === 'stop' && provesNormalStop(s, fixedBoot, unresolved.original)) {stopped = unresolved.original; unresolved = undefined;}
      else if (unresolved.action === 'start' && s.ActiveState === 'active' && s.InvocationID !== unresolved.original.invocationId && Number(s.MainPID) !== unresolved.original.pid) {
        const candidate = instanceId(activeInstance(s, fixedBoot)); if (startCandidate && startCandidate !== candidate) {tainted = true; return base;} startCandidate = candidate; unresolved = undefined;
      }
      else return base; // Old active plus unsettled stop never means available.
    }
    if (s.ActiveState === 'active') {
      const current = activeInstance(s, fixedBoot); await b.process(profile, current);
      if (!await b.listenerOwned(current.pid, rows)) return base;
      const healthy = await b.ready(profile), again = await show();
      if (!settled(again) || again.MainPID !== s.MainPID || again.InvocationID !== s.InvocationID || again.ExecMainStartTimestampMonotonic !== s.ExecMainStartTimestampMonotonic) return base;
      captured = current; return {...base, state: 'active', pid: current.pid, instanceId: instanceId(current), processesStopped: false, listenerClosed: false, ready: healthy};
    }
    if (s.MainPID !== '0') return base;
    const group = stopped?.cgroup ?? (s.ControlGroup || `/system.slice/${profile.unit}`);
    base.processesStopped = (await b.processes(group)).length === 0;
    if (!base.processesStopped || !base.listenerClosed) return base;
    if (stopped && !provesNormalStop(s, fixedBoot, stopped)) return base;
    if (await b.work(profile.dataRoot) !== 'idle') return {...base, sourceSafe: false};
    const coldDataIdentity = await b.coldIdentity(profile.dataRoot), again = await show();
    if (!settled(again) || again.ActiveState !== 'inactive' || again.MainPID !== '0' || (await b.listeners(profile.port)).length || (await b.processes(group)).length || stopped && !provesNormalStop(again, fixedBoot, stopped)) return base;
    if (await b.work(profile.dataRoot) !== 'idle') return {...base, sourceSafe: false};
    return {...base, state: 'inactive', pid: 0, processesStopped: true, listenerClosed: true, coldDataIdentity, cleanStop: Boolean(stopped), stoppedInstanceId: stopped ? instanceId(stopped) : null};
  };
  const operation = async (action: 'stop' | 'start', original: Readonly<ColdServiceObservation>) => {
    need(captured && original.instanceId === instanceId(captured) && original.pid === captured.pid, 'E_ORIGINAL_INSTANCE');
    need(action === 'stop' ? !stopIssued : !startIssued && stopIssued && stopped, 'E_OPERATION_ONCE');
    if (action === 'stop' && !reference) {need(b.holdUnit || testBindings, 'E_UNIT_REF_REQUIRED'); reference = b.holdUnit ? await b.holdUnit() : undefined;}
    const before = await inspect(); need(action === 'stop' ? before.state === 'active' && before.instanceId === original.instanceId && before.ready : before.state === 'inactive' && before.cleanStop && before.stoppedInstanceId === original.instanceId, 'E_OPERATION_CONTEXT');
    if (action === 'stop') stopIssued = true; else startIssued = true;
    const originalInstance = {...captured}; unresolved = {action, original: originalInstance, job: null};
    let clientFailed = false; try {await b.command(action);} catch {clientFailed = true;}
    const deadline = b.now() + 30000;
    for (;;) {
      const s = await show();
      if (s.Job !== '0') {if (!unresolved!.job) unresolved!.job = s.Job; else if (unresolved!.job !== s.Job) {tainted = true; throw new AdapterError('E_JOB_CHANGED');}}
      if (settled(s)) {
        if (action === 'stop' && provesNormalStop(s, fixedBoot, originalInstance)) {stopped = originalInstance; unresolved = undefined; break;}
        if (action === 'start' && s.ActiveState === 'active' && s.InvocationID !== originalInstance.invocationId && Number(s.MainPID) !== originalInstance.pid) {
          const current = activeInstance(s, fixedBoot); await b.process(profile, current);
          const candidate = instanceId(current); if (startCandidate && startCandidate !== candidate) {tainted = true; throw new AdapterError('E_INSTANCE_CHANGED');} startCandidate = candidate;
          const rows = await b.listeners(profile.port);
          if (await b.listenerOwned(current.pid, rows) && await b.ready(profile)) {unresolved = undefined; break;}
        }
      }
      if (b.now() >= deadline) throw new AdapterError('E_JOB_UNSETTLED');
      await b.wait();
    }
    const after = await inspect(); need(action === 'stop' ? after.state === 'inactive' && after.cleanStop : after.state === 'active' && after.ready, 'E_OPERATION_NOT_READY');
    if (clientFailed) throw new AdapterError('E_SYSTEMCTL_CLIENT');
  };
  // Unit context and all immutable inputs are checked before the core can
  // create its maintenance lock or any new backup/receipt artifact.
  await show();
  return {configurationIdentity, sourceIdentity, probeReference: async () => {await show(); need(b.holdUnit, 'E_UNIT_REF_REQUIRED'); const probe = await b.holdUnit(); try {probe.assert(); await show();} finally {await probe.close();}}, close: async () => {await reference?.close();}, adapters: {
    inspect,
    beforeStop: async original => {const before = await inspect(); need(before.state === original.state && before.pid === original.pid && before.instanceId === original.instanceId, 'E_WORK_INSTANCE'); const workState = await b.work(profile.dataRoot); const after = await inspect(); need(after.state === original.state && after.pid === original.pid && after.instanceId === original.instanceId, 'E_WORK_INSTANCE'); return {configurationIdentity, pid: original.pid, instanceId: original.instanceId, workState};},
    stop: async original => operation('stop', original), start: async original => operation('start', original),
  }};
}

export async function withMaintenanceSignals<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const cancel = new AbortController(), onSignal = () => cancel.abort(); process.on('SIGINT', onSignal); process.on('SIGTERM', onSignal);
  try {return await operation(cancel.signal);} finally {process.off('SIGINT', onSignal); process.off('SIGTERM', onSignal);}
}
export async function cloudSystemdBackupCli(argv: string[], emit: (result: unknown) => void = value => process.stdout.write(JSON.stringify(value) + '\n')): Promise<number> {
  let close: (() => Promise<void>) | undefined;
  try {
    const action = argv[0]; need(action === 'inspect' || action === 'run', 'E_CLI_ARGUMENT');
    const keys = action === 'inspect' ? ['--profile'] : ['--profile', '--backup', '--verify', '--receipt']; const args = new Map<string, string>();
    need(argv.length === 1 + keys.length * 2, 'E_CLI_ARGUMENT');
    for (let i = 1; i < argv.length; i += 2) {need(keys.includes(argv[i]) && !args.has(argv[i]), 'E_CLI_ARGUMENT'); absolute(argv[i + 1]); args.set(argv[i], argv[i + 1]);}
    need(keys.every(k => args.has(k)), 'E_CLI_ARGUMENT');
    const profile = await loadSystemdBackupProfile(args.get('--profile')!), adapter = await createSystemdBackupAdapter(profile); close = adapter.close;
    if (action === 'inspect') {const service = await adapter.adapters.inspect(), workState = await inspectColdWorkState(profile.dataRoot,profile.expectedDatabaseSchemaVersion??21); emit({format: 'tongzhou-systemd-inspection-v1', configurationIdentity: adapter.configurationIdentity, service, workState, linuxAdapterVerified: false}); return service.state !== 'unknown' && service.sourceSafe && workState === 'idle' ? 0 : 1;}
    return await withMaintenanceSignals(async signal => {const receipt = await runColdBackup({dataRoot: profile.dataRoot, backupTarget: args.get('--backup')!, verificationTarget: args.get('--verify')!, receiptPath: args.get('--receipt')!, configurationIdentity: adapter.configurationIdentity, signal}, adapter.adapters); emit(receipt); return receipt.status === 'complete' ? 0 : 1;});
  } catch (error) {emit({format: 'tongzhou-systemd-backup-error-v1', code: error instanceof AdapterError ? error.code : 'E_SYSTEMD_BACKUP_FAILED', linuxAdapterVerified: false}); return 1;}
  finally {if (close) try {await close();} catch { /* Closing a local reference sends no service command. */ }}
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exitCode = await cloudSystemdBackupCli(process.argv.slice(2));
