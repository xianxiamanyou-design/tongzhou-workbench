/** Local operations only. V1 requires an already inactive app. Explicit V2
 * uses the fixed admission coordinator for an already managed/open gate.
 * Neither version installs timers, bootstraps admission, deletes or retries.
 */
import fs from 'node:fs/promises';
import type {FileHandle} from 'node:fs/promises';
import {constants} from 'node:fs';
import type {BigIntStats} from 'node:fs';
import {createHash, randomUUID} from 'node:crypto';
import {dirname, isAbsolute, join, relative, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {runColdBackup} from './cloud-cold-backup.js';
import type {ColdBackupAdapters, ColdBackupReceipt, ColdServiceObservation} from './cloud-cold-backup.js';
import {coldBackupInputIdentity, createSystemdBackupAdapter, createMaintenanceSourceVerifier, parseSystemdBackupProfile, withMaintenanceSignals} from './cloud-systemd-backup.js';
import type {SystemdBackupProfile} from './cloud-systemd-backup.js';
import type {GatedBackupBindings, GatedBackupConfig, GatedBackupResult} from './cloud-gated-backup.js';

export interface BackupOperationsConfig {
  format: 'tongzhou-backup-operations-v1';
  profilePath: string;
  profileSha256: string;
  serviceConfigurationIdentity: string;
  dataRoot: string;
  operationsRoot: string;
  backupsRoot: string;
  purpose: 'daily-backup' | 'synthetic-validation';
  maintenanceWindow: {approved: true; mode: 'inactive-only'; timezone: 'Asia/Shanghai'; start: string; durationMinutes: number};
  budget: {maxStoredBytes: number; maxJobBytes: number; minimumFreeBytes: number};
  retainSuccessful: number;
  /** Operator-owned local configuration, not a web-selected executable. */
  maintenanceSource?: {format: 'tongzhou-backup-maintenance-source-v1'; workingDirectory: string; publicSourceManifestPath: string; publicSourceManifestSha256: string};
}
export interface ActiveGatedBackupOperationsConfig extends Omit<BackupOperationsConfig, 'format' | 'maintenanceWindow'> {
  format: 'tongzhou-backup-operations-v2';
  maintenanceWindow: {approved: true; mode: 'active-gated'; timezone: 'Asia/Shanghai'; start: string; durationMinutes: number};
  coordinatorPath: string; coordinatorSha256: string; gatedConfigPath: string; gatedConfigSha256: string;
}
type OperationsConfig = BackupOperationsConfig | ActiveGatedBackupOperationsConfig;
export interface BackupOperationResult {
  format: 'tongzhou-backup-operation-v1' | 'tongzhou-backup-operation-v2';
  status: 'complete' | 'failed';
  jobId: string | null;
  configurationIdentity: string | null;
  serviceConfigurationIdentity: string | null;
  sourceIdentity: string | null;
  dataRootHash: string | null;
  error: string | null;
  coreError: string | null;
  statusSaved: boolean;
  alertSaved: boolean;
  lockRetained: boolean;
  backupVerified: boolean;
  verificationVerified: boolean;
  storedBytes: string | null;
  reservedBytes: string | null;
  freeBytes: string | null;
  retentionCandidates: string[];
  deletionEnabled: false;
  gatedJobId?: string | null;
  gatedReceiptSha256?: string | null;
  gateRecovery?: GatedBackupResult['gateRecovery'] | null;
}
class OperationsError extends Error {constructor(public code: string) {super(code);}}
function need(value: unknown, code: string): asserts value {if (!value) throw new OperationsError(code);}
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const sha = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
const sameInode = (a: BigIntStats, b: BigIntStats) => a.ino === b.ino && a.dev === b.dev;
const sameFile = (a: BigIntStats, b: BigIntStats) => sameInode(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
const below = (parent: string, child: string) => {const r = relative(parent, child); return !r || r !== '..' && !r.startsWith('../') && !isAbsolute(r);};
const overlaps = (a: string, b: string) => below(a, b) || below(b, a);
function absolute(value: unknown): asserts value is string {need(typeof value === 'string' && isAbsolute(value) && resolve(value) === value && value.length <= 4096 && !/[\\\x00-\x1f\x7f]/.test(value), 'E_OPERATIONS_PATH');}
function fields(raw: unknown, required: readonly string[], optional: readonly string[] = []): asserts raw is Record<string, any> {need(raw !== null && typeof raw === 'object' && !Array.isArray(raw) && required.every(k => Object.hasOwn(raw, k)) && Object.keys(raw).every(k => required.includes(k) || optional.includes(k)), 'E_OPERATIONS_FIELDS');}
const positive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const code = (error: unknown, fallback: string) => error instanceof OperationsError ? error.code : error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' && /^E_[A-Z0-9_]{1,64}$/.test(error.code) ? error.code : fallback;
const ownFile = (s: BigIntStats, uid: number) => s.isFile() && !s.isSymbolicLink() && s.nlink === 1n && s.uid === BigInt(uid) && (s.mode & 0o7777n) === 0o600n;
const ceil = (bytes: bigint, block: bigint) => (bytes + block - 1n) / block * block;
const growthReserve = 16n * 1024n * 1024n;

function commonConfig(raw: unknown, format: OperationsConfig['format'], mode: OperationsConfig['maintenanceWindow']['mode'], extra: string[] = []) {
  const required = ['format', 'profilePath', 'profileSha256', 'serviceConfigurationIdentity', 'dataRoot', 'operationsRoot', 'backupsRoot', 'purpose', 'maintenanceWindow', 'budget']; fields(raw, [...required, ...extra], ['retainSuccessful', 'maintenanceSource']);
  need(raw.format === format && sha(raw.profileSha256) && sha(raw.serviceConfigurationIdentity) && (raw.purpose === 'daily-backup' || raw.purpose === 'synthetic-validation'), 'E_OPERATIONS_CONFIG');
  for (const key of ['profilePath', 'dataRoot', 'operationsRoot', 'backupsRoot']) absolute(raw[key]); need(raw.profilePath.endsWith('.json'), 'E_OPERATIONS_PROFILE');
  const roots = [raw.dataRoot, raw.operationsRoot, raw.backupsRoot]; for (let i = 0; i < roots.length; i++) {need(!below(roots[i], raw.profilePath), 'E_OPERATIONS_OVERLAP'); for (let j = i + 1; j < roots.length; j++) need(!overlaps(roots[i], roots[j]), 'E_OPERATIONS_OVERLAP');}
  fields(raw.maintenanceWindow, ['approved', 'mode', 'timezone', 'durationMinutes'], ['start']); const start = raw.maintenanceWindow.start ?? '03:30';
  need(raw.maintenanceWindow.approved === true && raw.maintenanceWindow.mode === mode && raw.maintenanceWindow.timezone === 'Asia/Shanghai' && typeof start === 'string' && /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/.test(start) && positive(raw.maintenanceWindow.durationMinutes) && raw.maintenanceWindow.durationMinutes <= 30, 'E_MAINTENANCE_WINDOW');
  fields(raw.budget, ['maxStoredBytes', 'maxJobBytes', 'minimumFreeBytes']); need(Object.values(raw.budget).every(positive) && raw.budget.maxStoredBytes >= raw.budget.maxJobBytes && raw.budget.maxJobBytes > Number(growthReserve) && raw.budget.minimumFreeBytes >= 1024 * 1024, 'E_STORAGE_BUDGET');
  const retain = raw.retainSuccessful ?? 7; need(positive(retain) && retain <= 100, 'E_RETENTION');
  if (raw.maintenanceSource !== undefined) {const m = raw.maintenanceSource; fields(m, ['format', 'workingDirectory', 'publicSourceManifestPath', 'publicSourceManifestSha256']); need(m.format === 'tongzhou-backup-maintenance-source-v1' && sha(m.publicSourceManifestSha256), 'E_MAINTENANCE_SOURCE'); absolute(m.workingDirectory); absolute(m.publicSourceManifestPath); need(!below(m.workingDirectory, m.publicSourceManifestPath) && roots.every(root => !overlaps(root, m.workingDirectory) && !overlaps(root, m.publicSourceManifestPath)), 'E_OPERATIONS_OVERLAP');}
  return {format: raw.format, profilePath: raw.profilePath, profileSha256: raw.profileSha256, serviceConfigurationIdentity: raw.serviceConfigurationIdentity, dataRoot: raw.dataRoot, operationsRoot: raw.operationsRoot, backupsRoot: raw.backupsRoot, purpose: raw.purpose, maintenanceWindow: Object.freeze({...raw.maintenanceWindow, start}), budget: Object.freeze({...raw.budget}), retainSuccessful: retain, ...(raw.maintenanceSource === undefined ? {} : {maintenanceSource: Object.freeze({...raw.maintenanceSource})})};
}
/** Existing callers deliberately remain V1-only. */
export function parseBackupOperationsConfig(raw: unknown): Readonly<BackupOperationsConfig> {return Object.freeze(commonConfig(raw, 'tongzhou-backup-operations-v1', 'inactive-only')) as Readonly<BackupOperationsConfig>;}
export function parseActiveGatedBackupOperationsConfig(raw: unknown): Readonly<ActiveGatedBackupOperationsConfig> {
  const base = commonConfig(raw, 'tongzhou-backup-operations-v2', 'active-gated', ['coordinatorPath', 'coordinatorSha256', 'gatedConfigPath', 'gatedConfigSha256']);
  const value = raw as Record<string, any>; for (const key of ['coordinatorPath', 'gatedConfigPath']) absolute(value[key]);
  need(sha(value.coordinatorSha256) && sha(value.gatedConfigSha256) && value.coordinatorPath.endsWith('/scripts/cloud-gated-backup.ts') && value.gatedConfigPath.endsWith('.json') && ![base.dataRoot, base.operationsRoot, base.backupsRoot].some(r => below(r, value.coordinatorPath) || below(r, value.gatedConfigPath)), 'E_GATED_OPERATIONS_CONFIG');
  return Object.freeze({...base, coordinatorPath: value.coordinatorPath, coordinatorSha256: value.coordinatorSha256, gatedConfigPath: value.gatedConfigPath, gatedConfigSha256: value.gatedConfigSha256}) as Readonly<ActiveGatedBackupOperationsConfig>;
}
function parseOperationsConfig(raw: unknown): Readonly<OperationsConfig> {return raw && typeof raw === 'object' && 'format' in raw && raw.format === 'tongzhou-backup-operations-v2' ? parseActiveGatedBackupOperationsConfig(raw) : parseBackupOperationsConfig(raw);}
export function withinMaintenanceWindow(config: Readonly<OperationsConfig>, now: Date) {
  need(Number.isFinite(now.getTime()), 'E_CLOCK'); const time = new Intl.DateTimeFormat('en-GB', {timeZone: 'Asia/Shanghai', hourCycle: 'h23', hour: '2-digit', minute: '2-digit'}).format(now), [hour, minute] = time.split(':').map(Number), [startHour, startMinute] = config.maintenanceWindow.start.split(':').map(Number);
  return (hour * 60 + minute - startHour * 60 - startMinute + 1440) % 1440 < config.maintenanceWindow.durationMinutes;
}
async function privateDirectory(path: string, uid: number) {
  absolute(path);
  for (let at = path;; at = dirname(at)) {const s = await fs.lstat(at, {bigint: true}); need(s.isDirectory() && !s.isSymbolicLink() && (s.uid === BigInt(uid) || s.uid === 0n) && (!(s.mode & 0o022n) || s.uid === 0n && Boolean(s.mode & 0o1000n)), 'E_PRIVATE_DIRECTORY'); if (at === path) need(s.uid === BigInt(uid) && (s.mode & 0o7777n) === 0o700n, 'E_PRIVATE_DIRECTORY'); if (dirname(at) === at) break;}
  return fs.lstat(path, {bigint: true});
}
async function absent(path: string) {try {await fs.lstat(path);} catch (error: any) {if (error.code === 'ENOENT') return; throw error;} throw new OperationsError('E_TARGET_EXISTS');}
async function exists(path: string) {try {return await fs.lstat(path, {bigint: true});} catch (error: any) {if (error.code === 'ENOENT') return null; throw error;}}
async function readBounded(h: FileHandle, limit: number) {const bytes = Buffer.alloc(limit + 1); let total = 0; for (;;) {need(total <= limit, 'E_EVIDENCE_SIZE'); const n = await h.read(bytes, total, bytes.length - total, null); if (!n.bytesRead) return bytes.subarray(0, total); total += n.bytesRead;}}
async function readOwned(path: string, uid: number, limit = 32768) {
  const before = await fs.lstat(path, {bigint: true}); need(ownFile(before, uid) && before.size <= BigInt(limit), 'E_EVIDENCE_FILE'); const h = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {need(sameFile(before, await h.stat({bigint: true})), 'E_EVIDENCE_CHANGED'); const bytes = await readBounded(h, limit); need(bytes.length <= limit && sameFile(before, await h.stat({bigint: true})) && sameFile(before, await fs.lstat(path, {bigint: true})), 'E_EVIDENCE_CHANGED'); return bytes;} finally {await h.close();}
}
async function trustedConfig(path: string, owner = 0) {
  absolute(path); for (let at = dirname(path);; at = dirname(at)) {const s = await fs.lstat(at, {bigint: true}); need(s.isDirectory() && !s.isSymbolicLink() && (s.uid === BigInt(owner) || s.uid === 0n) && !(s.mode & 0o022n), 'E_CONFIG_DIRECTORY'); if (dirname(at) === at) break;}
  const before = await fs.lstat(path, {bigint: true}); need(before.isFile() && !before.isSymbolicLink() && before.uid === BigInt(owner) && before.nlink === 1n && !(before.mode & 0o022n) && before.size <= 32768n, 'E_ROOT_CONFIG'); const h = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {need(sameFile(before, await h.stat({bigint: true})), 'E_CONFIG_CHANGED'); const bytes = await readBounded(h, 32768); need(bytes.length <= 32768 && sameFile(before, await h.stat({bigint: true})) && sameFile(before, await fs.lstat(path, {bigint: true})), 'E_CONFIG_CHANGED'); let raw: unknown; try {raw = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));} catch {throw new OperationsError('E_CONFIG_JSON');} return {config: parseOperationsConfig(raw), identity: hash(bytes), fileIdentity: before};} finally {await h.close();}
}
async function pinnedRootJson(path: string, expected: string, owner = 0) {
  absolute(path); for (let at = dirname(path);; at = dirname(at)) {const s = await fs.lstat(at, {bigint: true}); need(s.isDirectory() && !s.isSymbolicLink() && (s.uid === 0n || s.uid === BigInt(owner)) && !(s.mode & 0o022n), 'E_PROFILE_DIRECTORY'); if (dirname(at) === at) break;}
  const before = await fs.lstat(path, {bigint: true}); need(before.isFile() && !before.isSymbolicLink() && before.uid === BigInt(owner) && before.nlink === 1n && !(before.mode & 0o022n) && before.size <= 32768n, 'E_PROFILE_FILE'); const h = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {need(sameFile(before, await h.stat({bigint: true})), 'E_PROFILE_CHANGED'); const bytes = await readBounded(h, 32768); need(bytes.length <= 32768 && hash(bytes) === expected && sameFile(before, await h.stat({bigint: true})) && sameFile(before, await fs.lstat(path, {bigint: true})), 'E_PROFILE_CHANGED'); let raw: unknown; try {raw = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));} catch {throw new OperationsError('E_PROFILE_JSON');} return {raw, identity: before};} finally {await h.close();}
}
async function pinnedProfile(path: string, expected: string, owner = 0) {return parseSystemdBackupProfile((await pinnedRootJson(path, expected, owner)).raw);}
async function pinnedCoordinator(path: string, expected: string, owner: number) {
  absolute(path); for (let at = dirname(path);; at = dirname(at)) {const s = await fs.lstat(at, {bigint: true}); need(s.isDirectory() && !s.isSymbolicLink() && (s.uid === 0n || s.uid === BigInt(owner)) && !(s.mode & 0o022n), 'E_COORDINATOR_DIRECTORY'); if (dirname(at) === at) break;}
  const s = await fs.lstat(path, {bigint: true}); need(s.isFile() && !s.isSymbolicLink() && s.nlink === 1n && s.uid === BigInt(owner) && !(s.mode & 0o022n), 'E_COORDINATOR_FILE'); const h = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {need(sameFile(s, await h.stat({bigint: true})), 'E_COORDINATOR_CHANGED'); const digest = createHash('sha256'), bytes = Buffer.alloc(65536); let total = 0n; for (;;) {const r = await h.read(bytes, 0, bytes.length, null); if (!r.bytesRead) break; total += BigInt(r.bytesRead); digest.update(bytes.subarray(0, r.bytesRead));} need(total === s.size && digest.digest('hex') === expected && sameFile(s, await h.stat({bigint: true})) && sameFile(s, await fs.lstat(path, {bigint: true})), 'E_COORDINATOR_CHANGED'); return s;} finally {await h.close();}
}
async function writeAll(h: FileHandle, bytes: Buffer) {for (let offset = 0; offset < bytes.length;) {const n = await h.write(bytes, offset, bytes.length - offset, offset); need(n.bytesWritten > 0, 'E_WRITE'); offset += n.bytesWritten;}}
async function syncDirectory(path: string) {const h = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY); try {await h.sync();} finally {await h.close();}}
/** Atomic, no-replace publication. An incomplete temporary hard link makes the
 * canonical file nlink=2, which readers refuse. After the durable canonical link
 * is synced, deleting only our redundant temp and syncing the directory again
 * makes the final nlink=1 commitment durable. A failure withdraws completion
 * through the exact created FD; unresolved revocation is an explicit error.
 */
export async function publishBackupEvidence(path: string, value: unknown, uid = process.getuid!(), signal?: AbortSignal) {
  const cancelled = () => need(!signal?.aborted, 'E_CANCELLED'); cancelled();
  await privateDirectory(dirname(path), uid); await absent(path); const temp = join(dirname(path), `.publication-${randomUUID()}.tmp`), bytes = Buffer.from(JSON.stringify(value, null, 2) + '\n'); need(bytes.length <= 4 * 1024 * 1024, 'E_EVIDENCE_SIZE');
  let h: FileHandle | undefined, identity: BigIntStats | undefined, linked = false;
  try {
    h = await fs.open(temp, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); identity = await h.stat({bigint: true}); need(ownFile(identity, uid), 'E_EVIDENCE_FILE'); await writeAll(h, bytes); await h.sync(); cancelled();
    need(sameInode(identity, await fs.lstat(temp, {bigint: true})), 'E_EVIDENCE_CHANGED'); await fs.link(temp, path); linked = true; const canonical = await fs.lstat(path, {bigint: true}); need(sameInode(identity, canonical) && canonical.nlink === 2n && canonical.uid === BigInt(uid) && (canonical.mode & 0o7777n) === 0o600n, 'E_EVIDENCE_CHANGED'); await syncDirectory(dirname(path));
    cancelled(); const current = await fs.lstat(temp, {bigint: true}); need(sameInode(identity, current) && current.nlink === 2n && sameInode(current, await fs.lstat(path, {bigint: true})), 'E_EVIDENCE_CHANGED'); await fs.unlink(temp); cancelled(); await syncDirectory(dirname(path)); await h.close(); h = undefined;
  } catch (error) {
    let revoked = !linked;
    if (linked && identity) try {
      // Do not edit a pathname-selected foreign replacement. Only this created
      // inode can be marked uncommitted, even when its canonical link moved.
      if (!h) {const s = await fs.lstat(path, {bigint: true}); need(sameInode(s, identity) && s.isFile() && s.uid === BigInt(uid), 'E_EVIDENCE_CHANGED'); h = await fs.open(path, constants.O_RDWR | constants.O_NOFOLLOW);}
      need(sameInode(identity, await h.stat({bigint: true})), 'E_EVIDENCE_CHANGED'); const failed = Buffer.from(JSON.stringify({format: 'tongzhou-backup-evidence-uncommitted-v1', status: 'failed', error: 'E_EVIDENCE_PUBLICATION'}) + '\n'); await h.truncate(0); await writeAll(h, failed); await h.sync(); revoked = true;
    } catch { /* Explicit unknown publication; never return saved completion. */ }
    if (h) try {await h.close();} catch {revoked = false;}
    // Never guess-delete foreign files or backups. Uncommitted canonical nlink=2
    // remains visibly unusable; preserve it and its temp for diagnosis.
    if (!linked && identity) try {const s = await fs.lstat(temp, {bigint: true}); if (sameInode(s, identity) && ownFile(s, uid)) await fs.unlink(temp);} catch { /* Preserve unknown state. */ }
    throw new OperationsError(revoked ? code(error, 'E_EVIDENCE_PUBLICATION') : 'E_EVIDENCE_UNCOMMITTED');
  }
}
async function streamHash(path: string, uid: number) {
  const before = await fs.lstat(path, {bigint: true}); need(ownFile(before, uid), 'E_EVIDENCE_FILE'); const h = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {need(sameFile(before, await h.stat({bigint: true})), 'E_EVIDENCE_CHANGED'); const digest = createHash('sha256'), bytes = Buffer.alloc(65536); let total = 0; for (;;) {const n = await h.read(bytes, 0, bytes.length, null); if (!n.bytesRead) break; total += n.bytesRead; digest.update(bytes.subarray(0, n.bytesRead));} need(BigInt(total) === before.size && sameFile(before, await h.stat({bigint: true})) && sameFile(before, await fs.lstat(path, {bigint: true})), 'E_EVIDENCE_CHANGED'); return digest.digest('hex');} finally {await h.close();}
}
/** Capacity includes unknown directories by metadata only; no credential reads. */
export async function storedBackupBytes(root: string): Promise<bigint> {
  let total = 0n, entries = 0;
  const walk = async (path: string): Promise<void> => {need(++entries <= 100000, 'E_STORAGE_ENTRIES'); const before = await fs.lstat(path, {bigint: true}); need(!before.isSymbolicLink(), 'E_STORAGE_LINK'); need(before.isDirectory() || before.isFile(), 'E_STORAGE_TYPE'); total += before.blocks * 512n > before.size ? before.blocks * 512n : before.size; if (before.isDirectory()) for (const name of await fs.readdir(path)) await walk(join(path, name)); need(sameFile(before, await fs.lstat(path, {bigint: true})), 'E_STORAGE_CHANGED');};
  await walk(root); return total;
}
async function selectedInputReservation(root: string, block: bigint) {
  // A committed WAL can be much larger than the main database before its
  // next checkpoint. Include those bytes; SHM contains coordination only.
  let total = 0n, attachments = 0n, entries = 0; const walk = async (path: string, relativePath: string): Promise<void> => {need(++entries <= 100000, 'E_STORAGE_ENTRIES'); const s = await fs.lstat(path, {bigint: true}); need(!s.isSymbolicLink() && (s.isDirectory() || s.isFile()), 'E_SOURCE_SIZE'); if (s.isDirectory()) {total += block; for (const name of await fs.readdir(path)) await walk(join(path, name), `${relativePath}/${name}`);} else if (relativePath !== 'data/workbench.sqlite-shm') total += ceil(s.size, block);};
  for (const folder of ['data', 'artifacts', 'exports', 'imports', 'handoffs', 'browser-evidence']) if (await exists(join(root, folder))) await walk(join(root, folder), folder);
  const db = new DatabaseSync(join(root, 'data/workbench.sqlite'), {readOnly: true});
  try {db.exec('PRAGMA query_only=ON'); const rows = db.prepare("SELECT json_extract(body,'$.id') AS id,json_extract(body,'$.size') AS size,json_extract(body,'$.previewSize') AS previewSize FROM objects WHERE kind='social_attachment' AND json_extract(body,'$.state')='bound'").all() as {id: string; size: number; previewSize: number | null}[]; const seen = new Set<string>(); for (const item of rows) {need(uuid(item.id) && !seen.has(item.id) && Number.isSafeInteger(item.size) && item.size >= 0 && (item.previewSize === null || Number.isSafeInteger(item.previewSize) && item.previewSize >= 0), 'E_SOURCE_SIZE'); seen.add(item.id);
    const folder = join(root, 'social-attachments', item.id); for (const p of [join(root, 'social-attachments'), folder]) {const s = await fs.lstat(p, {bigint: true}); need(s.isDirectory() && !s.isSymbolicLink() && s.uid === BigInt(process.getuid!()) && !(s.mode & 0o022n), 'E_SOURCE_SIZE');}
    for (const [name, size] of [['original', item.size], ...(item.previewSize === null ? [] : [['preview', item.previewSize]])] as [string, number][]) {const s = await fs.lstat(join(folder, name), {bigint: true}); need(s.isFile() && !s.isSymbolicLink() && s.nlink === 1n && s.uid === BigInt(process.getuid!()) && !(s.mode & 0o022n) && s.size === BigInt(size), 'E_SOURCE_SIZE');}
    attachments += block * 2n + ceil(BigInt(item.size), block) + (item.previewSize === null ? 0n : ceil(BigInt(item.previewSize), block));}}
  finally {db.close();}
  // The job materializes a backup and a verification tree. Bound attachments
  // are copied as exactly sized opaque bytes in each, never written into SQLite
  // or a rollback journal. Keep the third-tree allowance for ALL other input
  // (including DB/WAL), plus the existing fixed growth/receipt headroom.
  // Encryption and delivery reserve their own space outside this job.
  return 3n * total + 2n * attachments + growthReserve;
}
interface ManagedAdapter {configurationIdentity: string; sourceIdentity: string; adapters: ColdBackupAdapters; close(): Promise<void>}
export interface BackupOperationsBindings {
  /** Synthetic tests may use their actual account; CLI always requires root config. */
  configOwnerUid?: number;
  entryPath?: string;
  now(): Date;
  adapter(profile: Readonly<SystemdBackupProfile>): Promise<ManagedAdapter>;
  filesystem(path: string): Promise<{blockSize: bigint; availableBytes: bigint}>;
  /** Local synthetic seams, never accepted in JSON or CLI arguments. */
  gatedBindings?: GatedBackupBindings;
  coordinatorEntryPath?: string;
}
const realBindings: BackupOperationsBindings = {now: () => new Date(), adapter: createSystemdBackupAdapter, filesystem: async path => {const s = await fs.statfs(path, {bigint: true}); return {blockSize: s.bsize, availableBytes: s.bavail * s.bsize};}};
async function operationsSource(config: Readonly<OperationsConfig>, profile: Readonly<SystemdBackupProfile>, entry: string, owner: number) {
  need(entry === join(config.maintenanceSource?.workingDirectory ?? profile.workingDirectory, 'scripts/cloud-backup-operations.ts'), 'E_OPERATIONS_SOURCE');
  if (!config.maintenanceSource) return undefined;
  const m = config.maintenanceSource; need(!overlaps(m.workingDirectory, profile.workingDirectory) && !below(profile.workingDirectory, m.publicSourceManifestPath), 'E_OPERATIONS_SOURCE');
  return createMaintenanceSourceVerifier(m, owner);
}
const newResult = (): BackupOperationResult => ({format: 'tongzhou-backup-operation-v1', status: 'failed', jobId: null, configurationIdentity: null, serviceConfigurationIdentity: null, sourceIdentity: null, dataRootHash: null, error: null, coreError: null, statusSaved: false, alertSaved: false, lockRetained: false, backupVerified: false, verificationVerified: false, storedBytes: null, reservedBytes: null, freeBytes: null, retentionCandidates: [], deletionEnabled: false});
function requireInactive(s: Awaited<ReturnType<ColdBackupAdapters['inspect']>>) {need(s.state === 'inactive' && s.pid === 0 && s.instanceId === null && s.processesStopped && s.listenerClosed && !s.ready && s.sourceSafe && sha(s.coldDataIdentity), 'E_AUTOMATION_REQUIRES_INACTIVE');}
async function activeGatedContext(config: Readonly<ActiveGatedBackupOperationsConfig>, profile: Readonly<SystemdBackupProfile>, sourceIdentity: string, bindings: BackupOperationsBindings) {
  const owner = bindings.configOwnerUid ?? 0;
  const fixedPath = fileURLToPath(new URL('./cloud-gated-backup.ts', import.meta.url)), backendCoordinator = join(profile.workingDirectory, 'scripts/cloud-gated-backup.ts'); need(config.maintenanceSource ? config.coordinatorPath === backendCoordinator : config.coordinatorPath === fixedPath && (bindings.coordinatorEntryPath === fixedPath || config.coordinatorPath === backendCoordinator), 'E_COORDINATOR_CONTEXT');
  const source = await pinnedCoordinator(config.coordinatorPath, config.coordinatorSha256, owner);
  // Delay this fixed import: the coordinator imports publishBackupEvidence.
  const module: typeof import('./cloud-gated-backup.js') = await import(pathToFileURL(config.coordinatorPath).href); need(sameFile(source, await fs.lstat(config.coordinatorPath, {bigint: true})), 'E_COORDINATOR_CHANGED');
  const loaded = await pinnedRootJson(config.gatedConfigPath, config.gatedConfigSha256, owner), gated = module.parseGatedBackupConfig(loaded.raw);
  need(gated.profilePath === config.profilePath && gated.profileSha256 === config.profileSha256 && gated.serviceConfigurationIdentity === config.serviceConfigurationIdentity && gated.serviceSourceIdentity === sourceIdentity && gated.dataRoot === config.dataRoot && ![config.operationsRoot, config.backupsRoot, config.dataRoot, profile.workingDirectory].some(root => overlaps(root, gated.managementRoot)), 'E_GATED_OPERATIONS_CONTEXT');
  const managementIdentity = await privateDirectory(gated.managementRoot, profile.serviceUid);
  const fixed = async () => {need(sameFile(source, await fs.lstat(config.coordinatorPath, {bigint: true})), 'E_COORDINATOR_CHANGED'); const now = await pinnedRootJson(config.gatedConfigPath, config.gatedConfigSha256, owner); need(sameFile(loaded.identity, now.identity), 'E_GATED_CONFIG_CHANGED'); need(sameInode(managementIdentity, await privateDirectory(gated.managementRoot, profile.serviceUid)), 'E_GATED_MANAGEMENT_CHANGED');};
  const inspect = async () => {await fixed(); const s = await module.inspectGatedAdmission(config.gatedConfigPath, {bindings: bindings.gatedBindings}); need(s.configurationIdentity === config.gatedConfigSha256 && !s.coordinatorLockHeld && !s.finalizationBlocked && s.gate.mode === 'open' && !s.gate.drained && !s.gate.tainted && !s.gate.stopping, 'E_AUTOMATION_REQUIRES_MANAGED_OPEN_GATE'); await fixed(); return s;};
  return {module, gated, fixed, inspect};
}
type ActiveContext = Awaited<ReturnType<typeof activeGatedContext>>;
// Match backup.ts's version-14 public artifact scope before reading old files.
function backupPath(path: string) {
  const imported = (p: string) => p.length > 0 && p.length <= 400 && p.split('/').every(part => part && part !== '.' && part !== '..' && !part.startsWith('.') && !/[\x00-\x1f\x7f\\]/.test(part));
  if (path === 'data/workbench.sqlite' || path === 'data/upstream-updates.json' || /^social-attachments\/[0-9a-f-]{36}\/(?:original|preview)$/.test(path) || /^handoffs\/[0-9a-f-]{36}\/task\.md$/.test(path) || /^browser-evidence\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.png$/.test(path) || /^exports\/(?:todo|document)-[A-Za-z0-9-]+\/delivery\/(?:evidence\.json|evidence\/[0-9a-f-]{36}\.png)$/.test(path)) return true;
  if (/^artifacts\/[0-9a-f-]{36}\/(?:document\.md|README\.md|package\.json|(?:src|tests)\/[a-zA-Z0-9_./-]+\.(?:js|mjs|json|md))$/.test(path) || /^exports\/(?:todo|document)-[A-Za-z0-9-]+\/(?:delivery\/summary\.md|document\.md|README\.md|package\.json|(?:src|tests)\/[a-zA-Z0-9_./-]+\.(?:js|mjs|json|md))$/.test(path)) return true;
  const match = /^(?:imports|artifacts)\/([0-9a-f-]{36})\/(.+)$/.exec(path), exported = /^exports\/project-[A-Za-z0-9-]+\/(.+)$/.exec(path); return Boolean(match && imported(match[2]) || exported && (exported[1] === 'delivery/summary.md' || imported(exported[1])));
}
async function backupManifestIdentity(root: string, uid: number) {
  const actual = new Set<string>(); let entries = 0; const walk = async (directory: string, prefix: string): Promise<void> => {need(++entries <= 100000, 'E_BACKUP_MANIFEST'); await privateDirectory(directory, uid); for (const name of await fs.readdir(directory)) {need(++entries <= 100000, 'E_BACKUP_MANIFEST'); const s = await fs.lstat(join(directory, name), {bigint: true}); need(!s.isSymbolicLink(), 'E_BACKUP_CHANGED'); if (s.isDirectory()) await walk(join(directory, name), prefix + name + '/'); else {need(ownFile(s, uid) && (prefix + name === 'manifest.json' || backupPath(prefix + name)), 'E_BACKUP_CHANGED'); actual.add(prefix + name);}}}; await walk(root, '');
  const bytes = await readOwned(join(root, 'manifest.json'), uid, 4 * 1024 * 1024); let manifest: any; try {manifest = JSON.parse(bytes.toString('utf8'));} catch {throw new OperationsError('E_BACKUP_MANIFEST');} fields(manifest, ['version', 'createdAt', 'files']); need([14,15].includes(manifest.version) && typeof manifest.createdAt === 'string' && Array.isArray(manifest.files) && manifest.files.length <= 100000, 'E_BACKUP_MANIFEST'); const expected = new Set<string>(['manifest.json']);
  for (const item of manifest.files) {fields(item, ['path', 'hash']); need(typeof item.path === 'string' && item.path.length <= 4096 && item.path.split('/').every((p: string) => p && p !== '.' && p !== '..') && !/[\\\x00-\x1f\x7f]/.test(item.path) && sha(item.hash) && !expected.has(item.path) && actual.has(item.path), 'E_BACKUP_MANIFEST'); expected.add(item.path);}
  need(actual.size === expected.size && [...actual].every(path => expected.has(path)), 'E_BACKUP_CHANGED'); for (const item of manifest.files) need(await streamHash(join(root, item.path), uid) === item.hash, 'E_BACKUP_CHANGED'); return hash(bytes);
}
function verifiedCore(receipt: any, serviceIdentity: string, dataRootHash: string, active = false) {
  need(receipt && receipt.format === 'tongzhou-cold-backup-v1' && receipt.status === 'complete' && uuid(receipt.jobId) && receipt.configurationIdentity === serviceIdentity && receipt.dataRootHash === dataRootHash && receipt.initialState === (active ? 'active' : 'inactive') && receipt.stopCalled === active && receipt.startCalled === active && receipt.backupCompleted === true && receipt.verificationCompleted === true && receipt.serviceRecovery === (active ? 'restored' : 'not-required') && receipt.receiptSaved === true && receipt.lockRetained === false && ['operationError', 'serviceRecoveryError', 'cleanupError', 'receiptError'].every(k => receipt[k] === null), 'E_CORE_NOT_VERIFIED');
}
function verifiedGated(result: any, config: Readonly<ActiveGatedBackupOperationsConfig>, core: unknown) {
  need(result && result.format === 'tongzhou-gated-backup-result-v1' && result.action === 'run' && result.status === 'complete' && result.configurationIdentity === config.gatedConfigSha256 && uuid(result.jobId) && uuid(result.gateInstanceId) && uuid(result.attemptId) && typeof result.originalInstanceId === 'string' && typeof result.finalInstanceId === 'string' && result.originalInstanceId !== result.finalInstanceId && result.gateRecovery === 'reopened' && result.error === null && result.gateError === null && result.emergencyError === null && result.emergencyAttemptId === null && result.receiptSaved === true && result.lockRetained === false && JSON.stringify(result.core) === JSON.stringify(core), 'E_GATED_RECEIPT_NOT_VERIFIED');
  verifiedCore(core, config.serviceConfigurationIdentity, hash(config.dataRoot), true);
}
export async function verifiedRetentionCandidates(config: Readonly<OperationsConfig>, identity: {configurationIdentity: string; sourceIdentity: string}, uid = process.getuid!(), configOwner = 0) {
  const successes: {jobId: string; createdAt: string}[] = [], failedJobs = new Set<string>(); let unfinishedAttempt: string | undefined;
  let gated: Readonly<GatedBackupConfig> | undefined,expectedDatabaseSchemaVersion:21|22|23=21;
  try {
    const profile=await pinnedProfile(config.profilePath,config.profileSha256,configOwner);expectedDatabaseSchemaVersion=profile.expectedDatabaseSchemaVersion??21;
    if (config.format === 'tongzhou-backup-operations-v2') {
      let coordinator = fileURLToPath(new URL('./cloud-gated-backup.ts', import.meta.url));
      if (config.maintenanceSource) {const profile = await pinnedProfile(config.profilePath, config.profileSha256, configOwner); await operationsSource(config, profile, join(config.maintenanceSource.workingDirectory, 'scripts/cloud-backup-operations.ts'), configOwner); coordinator = join(profile.workingDirectory, 'scripts/cloud-gated-backup.ts');}
      need(config.coordinatorPath === coordinator, 'E_COORDINATOR_CONTEXT'); await pinnedCoordinator(config.coordinatorPath, config.coordinatorSha256, configOwner); const module: typeof import('./cloud-gated-backup.js') = await import(pathToFileURL(config.coordinatorPath).href); gated = module.parseGatedBackupConfig((await pinnedRootJson(config.gatedConfigPath, config.gatedConfigSha256, configOwner)).raw); need(gated.profilePath === config.profilePath && gated.profileSha256 === config.profileSha256 && gated.dataRoot === config.dataRoot && gated.serviceConfigurationIdentity === config.serviceConfigurationIdentity && gated.serviceSourceIdentity === identity.sourceIdentity, 'E_GATED_HISTORY_CONTEXT'); await privateDirectory(gated.managementRoot, uid); need(!await exists(join(gated.managementRoot, '.gated-backup.lock')) && !await exists(join(gated.managementRoot, '.finalization-failed.json')), 'E_GATED_HISTORY_UNKNOWN');
    }
    await privateDirectory(config.operationsRoot, uid); if (await exists(join(config.operationsRoot, '.run.lock'))) {const held = JSON.parse((await readOwned(join(config.operationsRoot, '.run.lock'), uid)).toString()); need(held.format === (gated ? 'tongzhou-backup-operations-identity-v2' : 'tongzhou-backup-operations-identity-v1') && held.configurationIdentity === identity.configurationIdentity && uuid(held.attemptId), 'E_OPERATIONS_LOCK_CHANGED'); unfinishedAttempt = held.attemptId;}
    const alerts = join(config.operationsRoot, 'alerts'); if (await exists(alerts)) {await privateDirectory(alerts, uid); const names = await fs.readdir(alerts); need(names.length <= 100000, 'E_ALERT_CATALOG'); for (const name of names) {need(/^alert-[a-f0-9-]{36}\.json$/.test(name), 'E_ALERT_CATALOG'); const item = JSON.parse((await readOwned(join(alerts, name), uid)).toString()); need(item.format === 'tongzhou-backup-alert-v1', 'E_ALERT_CATALOG'); if (item.configurationIdentity === identity.configurationIdentity && uuid(item.jobId)) failedJobs.add(item.jobId);}}
  } catch {return [];}
  for (const name of await fs.readdir(config.backupsRoot)) {
    if (!/^job-[a-f0-9-]{36}$/.test(name)) continue; const root = join(config.backupsRoot, name);
    try {
      await privateDirectory(root, uid); need((await fs.readdir(root)).every(child => ['job.json', 'started.json', 'status.json', 'core-receipt.json', 'backup', 'verification'].includes(child)), 'E_JOB_UNKNOWN_CONTENT'); const marker = JSON.parse((await readOwned(join(root, 'job.json'), uid)).toString()), status = JSON.parse((await readOwned(join(root, 'status.json'), uid, 4 * 1024 * 1024)).toString());
      need(marker.format === (gated ? 'tongzhou-backup-job-v2' : 'tongzhou-backup-job-v1') && marker.jobId === name.slice(4) && uuid(marker.jobId) && !failedJobs.has(marker.jobId) && uuid(marker.attemptId) && marker.attemptId !== unfinishedAttempt && typeof marker.createdAt === 'string' && !Number.isNaN(Date.parse(marker.createdAt)) && marker.configurationIdentity === identity.configurationIdentity && marker.serviceConfigurationIdentity === config.serviceConfigurationIdentity && marker.profileSha256 === config.profileSha256 && marker.sourceIdentity === identity.sourceIdentity && marker.dataRootHash === hash(config.dataRoot), 'E_JOB_IDENTITY');
      need(status.format === (gated ? 'tongzhou-backup-operation-v2' : 'tongzhou-backup-operation-v1') && status.status === 'complete' && status.statusSaved === true && status.error === null && status.jobId === marker.jobId && status.configurationIdentity === marker.configurationIdentity && status.sourceIdentity === marker.sourceIdentity && status.backupVerified === true && status.verificationVerified === true && sha(status.coreReceiptSha256) && sha(status.backupManifestSha256) && sha(status.verificationIdentity), 'E_JOB_NOT_VERIFIED');
      const coreBytes = await readOwned(join(root, 'core-receipt.json'), uid), core = JSON.parse(coreBytes.toString()); need(hash(coreBytes) === status.coreReceiptSha256, 'E_CORE_RECEIPT_CHANGED'); verifiedCore(core, config.serviceConfigurationIdentity, marker.dataRootHash, Boolean(gated));
      if (gated && config.format === 'tongzhou-backup-operations-v2') {need(marker.coordinatorSha256 === config.coordinatorSha256 && marker.gatedConfigSha256 === config.gatedConfigSha256 && uuid(status.gatedJobId) && sha(status.gatedReceiptSha256), 'E_GATED_JOB_IDENTITY'); const actual = await readOwned(join(gated.managementRoot, `result-${status.gatedJobId}.json`), uid), receipt = JSON.parse(actual.toString()); need(hash(actual) === status.gatedReceiptSha256 && receipt.jobId === status.gatedJobId, 'E_GATED_RECEIPT_CHANGED'); verifiedGated(receipt, config, core);}
      await privateDirectory(join(root, 'verification'), uid); need(await backupManifestIdentity(join(root, 'backup'), uid) === status.backupManifestSha256 && await coldBackupInputIdentity(join(root, 'verification'),expectedDatabaseSchemaVersion) === status.verificationIdentity, 'E_JOB_CHANGED'); successes.push({jobId: marker.jobId, createdAt: marker.createdAt});
    } catch { /* Unknown/failed/incomplete/changed directories are always retained. */ }
  }
  successes.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.jobId.localeCompare(a.jobId)); return successes.slice(config.retainSuccessful).map(x => x.jobId);
}

export async function runBackupOperations(configPath: string, options: {signal?: AbortSignal; bindings?: BackupOperationsBindings} = {}): Promise<BackupOperationResult> {
  const result = newResult(), b = options.bindings ?? realBindings, uid = process.getuid!(), attemptId = randomUUID(); let maintenance: Awaited<ReturnType<typeof operationsSource>>, loaded: Awaited<ReturnType<typeof trustedConfig>> | undefined, profile: Readonly<SystemdBackupProfile> | undefined, managed: ManagedAdapter | undefined, active: ActiveContext | undefined, activeOriginal: ColdServiceObservation | undefined, gatedResult: GatedBackupResult | undefined, jobRoot: string | undefined, lock: FileHandle | undefined, lockIdentity: BigIntStats | undefined, lockPath: string | undefined, lockBytes: Buffer | undefined, phase = 'E_PREPARATION_FAILED', stageError: string | undefined, publicationUncertain = false, coordinatorUncertain = false; const rootIdentities = new Map<string, BigIntStats>();
  const aborted = () => need(!options.signal?.aborted, 'E_CANCELLED');
  const configFixed = async () => {need(loaded && sameFile(loaded.fileIdentity, await fs.lstat(configPath, {bigint: true})), 'E_CONFIG_CHANGED'); const current = await trustedConfig(configPath, b.configOwnerUid ?? 0); need(current.identity === loaded.identity, 'E_CONFIG_CHANGED'); await pinnedProfile(loaded.config.profilePath, loaded.config.profileSha256, b.configOwnerUid ?? 0); await maintenance?.verify(); await active?.fixed(); for (const [root, identity] of rootIdentities) need(sameInode(identity, await privateDirectory(root, uid)), 'E_OPERATIONS_DIRECTORY_CHANGED');};
  const alert = async () => {if (!loaded) return; const base = loaded.config.operationsRoot, root = join(base, 'alerts'), pinned = rootIdentities.get(base); need(pinned && sameInode(pinned, await privateDirectory(base, uid)), 'E_OPERATIONS_DIRECTORY_CHANGED'); if (!await exists(root)) await fs.mkdir(root, {mode: 0o700}); await privateDirectory(root, uid); await publishBackupEvidence(join(root, `alert-${randomUUID()}.json`), {format: 'tongzhou-backup-alert-v1', at: b.now().toISOString(), jobId: result.jobId, configurationIdentity: result.configurationIdentity, error: result.error, coreError: result.coreError, statusSaved: result.statusSaved, lockRetained: result.lockRetained}, uid); result.alertSaved = true;};
  const checkLock = async () => {need(lock, 'E_OPERATIONS_LOCK_CHANGED'); const held = await lock.stat({bigint: true}); need(lockIdentity && ownFile(held, uid) && sameInode(held, lockIdentity) && sameInode(held, await fs.lstat(lockPath!, {bigint: true})) && lockBytes && held.size === BigInt(lockBytes.length), 'E_OPERATIONS_LOCK_CHANGED'); const bytes = Buffer.alloc(lockBytes.length); let n = 0; while (n < bytes.length) {const chunk = await lock.read(bytes, n, bytes.length - n, n); need(chunk.bytesRead > 0, 'E_OPERATIONS_LOCK_CHANGED'); n += chunk.bytesRead;} need(bytes.equals(lockBytes), 'E_OPERATIONS_LOCK_CHANGED');};
  const cleanupLock = async () => {
    if (!lock) return; let healthy = false;
    try {await checkLock(); healthy = !publicationUncertain && !coordinatorUncertain;} catch {result.error ??= 'E_OPERATIONS_LOCK_CHANGED';}
    try {await lock.close(); lock = undefined;} catch {healthy = false; result.error ??= 'E_OPERATIONS_LOCK_CLEANUP';}
    if (healthy) try {const current = await fs.lstat(lockPath!, {bigint: true}); need(lockIdentity && ownFile(current, uid) && sameInode(current, lockIdentity), 'E_OPERATIONS_LOCK_CHANGED'); await fs.unlink(lockPath!); await syncDirectory(dirname(lockPath!));} catch {result.error ??= 'E_OPERATIONS_LOCK_CLEANUP';}
    result.lockRetained = Boolean(await exists(lockPath!));
  };
  try {
    loaded = await trustedConfig(configPath, b.configOwnerUid ?? 0); const c = loaded.config; if (c.format === 'tongzhou-backup-operations-v2') Object.assign(result, {format: 'tongzhou-backup-operation-v2', gatedJobId: null, gatedReceiptSha256: null, gateRecovery: null}); result.configurationIdentity = loaded.identity; result.dataRootHash = hash(c.dataRoot); result.serviceConfigurationIdentity = c.serviceConfigurationIdentity;
    for (const root of [c.dataRoot, c.operationsRoot, c.backupsRoot]) rootIdentities.set(root, await privateDirectory(root, uid)); need(!below(c.operationsRoot, configPath) && !below(c.backupsRoot, configPath) && !below(c.dataRoot, configPath), 'E_OPERATIONS_OVERLAP');
    aborted(); need(withinMaintenanceWindow(c, b.now()), 'E_OUTSIDE_MAINTENANCE_WINDOW');
    profile = await pinnedProfile(c.profilePath, c.profileSha256, b.configOwnerUid ?? 0); need(profile.dataRoot === c.dataRoot && profile.serviceUid === uid, 'E_PROFILE_CONTEXT');
    const entry = b.entryPath ?? fileURLToPath(import.meta.url); need(![c.dataRoot, c.operationsRoot, c.backupsRoot].some(root => overlaps(root, profile!.workingDirectory)), 'E_OPERATIONS_SOURCE'); maintenance = await operationsSource(c, profile, entry, b.configOwnerUid ?? 0);
    managed = await b.adapter(profile); need(managed.configurationIdentity === c.serviceConfigurationIdentity && sha(managed.sourceIdentity), 'E_PROFILE_CONTEXT'); result.sourceIdentity = managed.sourceIdentity;
    if (c.format === 'tongzhou-backup-operations-v1') requireInactive(await managed.adapters.inspect()); else active = await activeGatedContext(c, profile, managed.sourceIdentity, b);
    const identity = {format: active ? 'tongzhou-backup-operations-identity-v2' : 'tongzhou-backup-operations-identity-v1', configurationIdentity: loaded.identity, serviceConfigurationIdentity: c.serviceConfigurationIdentity, sourceIdentity: managed.sourceIdentity, dataRootHash: result.dataRootHash, profileSha256: c.profileSha256, ...(c.format === 'tongzhou-backup-operations-v2' ? {coordinatorSha256: c.coordinatorSha256, gatedConfigSha256: c.gatedConfigSha256} : {})}; const identityPath = join(c.operationsRoot, 'identity.json');
    if (await exists(identityPath)) need(JSON.stringify(JSON.parse((await readOwned(identityPath, uid)).toString())) === JSON.stringify(identity), 'E_OPERATIONS_IDENTITY_CHANGED'); else {need((await fs.readdir(c.operationsRoot)).every(x => x === 'alerts'), 'E_OPERATIONS_UNMARKED'); await publishBackupEvidence(identityPath, identity, uid);}
    lockPath = join(c.operationsRoot, '.run.lock'); phase = 'E_OPERATIONS_LOCK_FAILED'; try {lock = await fs.open(lockPath, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);} catch (error: any) {if (error.code === 'EEXIST') {result.lockRetained = true; throw new OperationsError('E_OPERATIONS_LOCK_HELD');} throw error;} lockIdentity = await lock.stat({bigint: true}); need(ownFile(lockIdentity, uid), 'E_OPERATIONS_LOCK_CHANGED'); lockBytes = Buffer.from(JSON.stringify({...identity, attemptId, ownerPid: process.pid})); await writeAll(lock, lockBytes); await lock.sync(); await syncDirectory(c.operationsRoot);
    if (active) {try {const s = await managed.adapters.inspect(); need(s.state === 'active' && s.pid > 0 && s.instanceId !== null && s.ready && s.sourceSafe, 'E_AUTOMATION_REQUIRES_ACTIVE'); activeOriginal = Object.freeze({...s}); await active.inspect();} catch (e) {coordinatorUncertain = true; throw e;}}
    const capacity = async (newJob: boolean, authorizeStage = true) => {
      aborted(); if (authorizeStage) need(withinMaintenanceWindow(c, b.now()), 'E_OUTSIDE_MAINTENANCE_WINDOW'); await configFixed(); const space = await b.filesystem(c.backupsRoot); need(space.blockSize > 0n && space.availableBytes >= 0n, 'E_SPACE_OBSERVATION'); const reserved = BigInt(c.budget.maxJobBytes), stored = await storedBackupBytes(c.backupsRoot), remaining = newJob ? reserved : reserved - await storedBackupBytes(jobRoot!); const estimate = await selectedInputReservation(c.dataRoot, space.blockSize);
      result.storedBytes = stored.toString(); result.reservedBytes = reserved.toString(); result.freeBytes = space.availableBytes.toString(); need(estimate <= reserved && remaining >= 0n, 'E_JOB_BUDGET'); need(stored + (newJob ? reserved : remaining) <= BigInt(c.budget.maxStoredBytes), 'E_STORAGE_BUDGET_EXHAUSTED'); need(space.availableBytes >= (newJob ? reserved : remaining) + BigInt(c.budget.minimumFreeBytes), 'E_DISK_SPACE');
    };
    phase = 'E_CAPACITY_FAILED'; await capacity(true); aborted(); need(withinMaintenanceWindow(c, b.now()), 'E_OUTSIDE_MAINTENANCE_WINDOW');
    result.retentionCandidates = await verifiedRetentionCandidates(c, {configurationIdentity: loaded.identity, sourceIdentity: managed.sourceIdentity}, uid, b.configOwnerUid ?? 0); aborted(); need(withinMaintenanceWindow(c, b.now()), 'E_OUTSIDE_MAINTENANCE_WINDOW'); result.jobId = randomUUID(); jobRoot = join(c.backupsRoot, `job-${result.jobId}`); await absent(jobRoot); await fs.mkdir(jobRoot, {mode: 0o700}); rootIdentities.set(jobRoot, await privateDirectory(jobRoot, uid));
    await publishBackupEvidence(join(jobRoot, 'job.json'), {...identity, format: active ? 'tongzhou-backup-job-v2' : 'tongzhou-backup-job-v1', jobId: result.jobId, attemptId, createdAt: b.now().toISOString(), purpose: c.purpose}, uid);
    await publishBackupEvidence(join(jobRoot, 'started.json'), {...result, status: 'failed', error: 'E_JOB_NOT_TERMINAL', statusSaved: false}, uid);
    const original = managed.adapters, guarded: ColdBackupAdapters = {
      inspect: async () => {await configFixed(); const s = await original.inspect(); requireInactive(s); return s;}, beforeStop: async s => {requireInactive(s); return original.beforeStop(s);}, stop: async () => {throw new OperationsError('E_AUTOMATION_FORBIDS_STOP');}, start: async () => {throw new OperationsError('E_AUTOMATION_FORBIDS_START');},
      backup: async (root, target) => {try {await capacity(false); await (original.backup ?? (async (source, destination) => (await import('./backup.js')).backup(source, destination)))(root, target); await capacity(false, false);} catch (error) {stageError = code(error, 'E_BACKUP_FAILED'); throw error;}},
      restore: async (source, target) => {try {await capacity(false); await (original.restore ?? (async (backup, verification) => (await import('./backup.js')).restore(backup, verification)))(source, target); await capacity(false, false);} catch (error) {stageError = code(error, 'E_VERIFICATION_FAILED'); throw error;}},
    };
    phase = 'E_BACKUP_OPERATION_FAILED'; const coreOptions = {dataRoot: c.dataRoot, backupTarget: join(jobRoot, 'backup'), verificationTarget: join(jobRoot, 'verification'), receiptPath: join(jobRoot, 'core-receipt.json'), configurationIdentity: c.serviceConfigurationIdentity, signal: options.signal}; let gatedReceiptSha256: string | undefined;
    let receipt: ColdBackupReceipt;
    if (active && c.format === 'tongzhou-backup-operations-v2') {
      await active.fixed(); aborted(); need(withinMaintenanceWindow(c, b.now()), 'E_OUTSIDE_MAINTENANCE_WINDOW'); coordinatorUncertain = true;
      gatedResult = await active.module.runGatedColdBackup(c.gatedConfigPath, coreOptions, {bindings: b.gatedBindings, backup: guarded.backup, restore: guarded.restore}); result.gatedJobId = gatedResult.jobId; result.gateRecovery = gatedResult.gateRecovery; result.coreError = gatedResult.core?.operationError ?? gatedResult.core?.serviceRecoveryError ?? gatedResult.core?.cleanupError ?? gatedResult.core?.receiptError ?? null;
      await active.fixed(); need(uuid(gatedResult.jobId) && gatedResult.receiptSaved, 'E_GATED_RECEIPT_MISSING'); const actual = await readOwned(join(active.gated.managementRoot, `result-${gatedResult.jobId}.json`), uid); need(JSON.stringify(JSON.parse(actual.toString())) === JSON.stringify(gatedResult), 'E_GATED_RECEIPT_CHANGED'); gatedReceiptSha256 = hash(actual); result.gatedReceiptSha256 = gatedReceiptSha256;
      // Coordinator finally has settled. Gate openness is not backend proof:
      // independently bind either its restored invocation or our original one.
      const backend = await managed.adapters.inspect(), restored = gatedResult.core?.startCalled === true;
      need(backend.state === 'active' && backend.ready && backend.sourceSafe && backend.configurationIdentity === c.serviceConfigurationIdentity && backend.sourceIdentity === result.sourceIdentity && backend.pid > 0 && (restored ? gatedResult.core?.serviceRecovery === 'restored' && backend.instanceId === gatedResult.finalInstanceId && backend.instanceId !== gatedResult.originalInstanceId : activeOriginal !== undefined && backend.instanceId === activeOriginal.instanceId && backend.pid === activeOriginal.pid), 'E_GATED_BACKEND_UNCONFIRMED');
      coordinatorUncertain = gatedResult.error === 'E_WORK_UNKNOWN' || gatedResult.lockRetained || ['blocked', 'unknown'].includes(gatedResult.gateRecovery) || Boolean(gatedResult.emergencyError) || Boolean(await exists(join(active.gated.managementRoot, '.gated-backup.lock'))) || Boolean(await exists(join(active.gated.managementRoot, '.finalization-failed.json'))) || Boolean(await exists(join(c.dataRoot, '.tongzhou-cold-backup.lock')));
      if (!coordinatorUncertain) try {await active.inspect();} catch (e) {coordinatorUncertain = true; throw e;}
      need(gatedResult.status === 'complete' && gatedResult.core, stageError ?? gatedResult.error ?? 'E_GATED_BACKUP_FAILED'); receipt = gatedResult.core; verifiedGated(gatedResult, c, receipt);
    } else receipt = await runColdBackup(coreOptions, guarded);
    result.coreError = receipt.operationError ?? receipt.serviceRecoveryError ?? receipt.cleanupError ?? receipt.receiptError;
    need(receipt.status === 'complete', stageError ?? 'E_CORE_NOT_VERIFIED'); verifiedCore(receipt, c.serviceConfigurationIdentity, result.dataRootHash!, Boolean(active)); aborted(); const coreBytes = await readOwned(join(jobRoot, 'core-receipt.json'), uid); need(JSON.stringify(JSON.parse(coreBytes.toString())) === JSON.stringify(receipt), 'E_CORE_RECEIPT_CHANGED'); const backupManifestSha256 = await backupManifestIdentity(join(jobRoot, 'backup'), uid); aborted(); const verificationIdentity = await coldBackupInputIdentity(join(jobRoot, 'verification'),profile.expectedDatabaseSchemaVersion??21); aborted();
    await configFixed(); result.backupVerified = true; result.verificationVerified = true; aborted(); const closing = managed; managed = undefined; await closing.close(); await checkLock(); aborted();
    result.status = 'complete'; const terminal = {...result, statusSaved: true, coreReceiptSha256: hash(coreBytes), backupManifestSha256, verificationIdentity}; phase = 'E_STATUS_PUBLICATION_FAILED'; await publishBackupEvidence(join(jobRoot, 'status.json'), terminal, uid, options.signal); result.statusSaved = true; await cleanupLock(); need(!result.error && !result.lockRetained, 'E_OPERATIONS_LOCK_CLEANUP');
  } catch (error) {result.status = 'failed'; result.statusSaved = false; result.error ??= code(error, phase); publicationUncertain = code(error, phase) === 'E_EVIDENCE_UNCOMMITTED';}
  finally {
    if (managed) try {await managed.close();} catch {result.status = 'failed'; result.error ??= 'E_ADAPTER_CLOSE';}
    try {await cleanupLock();} catch {result.status = 'failed'; result.error ??= 'E_OPERATIONS_LOCK_CLEANUP'; result.lockRetained = true;}
    if (result.status !== 'complete') {
      if (jobRoot) try {need(sameInode(rootIdentities.get(jobRoot)!, await privateDirectory(jobRoot, uid)), 'E_OPERATIONS_DIRECTORY_CHANGED'); if (!await exists(join(jobRoot, 'status.json'))) {await publishBackupEvidence(join(jobRoot, 'status.json'), {...result, statusSaved: true}, uid); result.statusSaved = true;}} catch {result.error ??= 'E_STATUS_PUBLICATION_FAILED';}
      try {await alert();} catch {result.alertSaved = false; result.error ??= 'E_ALERT_PUBLICATION_FAILED';}
    }
  }
  return result;
}

export function renderBackupTimer(config: Readonly<BackupOperationsConfig>, profile: Readonly<SystemdBackupProfile>, configPath: string) {
  return renderTimer(parseBackupOperationsConfig(config), parseSystemdBackupProfile(profile), configPath);
}
export function renderActiveGatedBackupTimer(config: Readonly<ActiveGatedBackupOperationsConfig>, profile: Readonly<SystemdBackupProfile>, configPath: string, gated: Readonly<GatedBackupConfig>) {
  config = parseActiveGatedBackupOperationsConfig(config); profile = parseSystemdBackupProfile(profile);
  fields(gated, ['format', 'profilePath', 'profileSha256', 'serviceConfigurationIdentity', 'serviceSourceIdentity', 'admissionConfigPath', 'admissionConfigSha256', 'routeProfilePath', 'routeProfileSha256', 'dataRoot', 'managementRoot', 'drainTimeoutMs']);
  absolute(gated.managementRoot); need(gated.format === 'tongzhou-gated-backup-v1' && gated.profilePath === config.profilePath && gated.profileSha256 === config.profileSha256 && gated.serviceConfigurationIdentity === config.serviceConfigurationIdentity && gated.dataRoot === config.dataRoot && ![config.dataRoot, config.operationsRoot, config.backupsRoot, profile.workingDirectory].some(root => overlaps(root, gated.managementRoot)), 'E_GATED_OPERATIONS_CONTEXT');
  return renderTimer(config, profile, configPath, gated.managementRoot);
}
function renderTimer(config: Readonly<OperationsConfig>, profile: Readonly<SystemdBackupProfile>, configPath: string, managementRoot?: string) {
  absolute(configPath); need(profile.dataRoot === config.dataRoot && profile.serviceMode === 'friends', 'E_PROFILE_CONTEXT'); const active = config.format === 'tongzhou-backup-operations-v2', unit = profile.unit.replace(/\.service$/, active ? '-cold-backup-active-gated' : '-cold-backup'), entry = join(config.maintenanceSource?.workingDirectory ?? profile.workingDirectory, 'scripts/cloud-backup-operations.ts'), loader = join(profile.workingDirectory, 'node_modules/tsx/dist/loader.mjs');
  // v239 trims assignment whitespace, then consumes this path without unquoting.
  need(!/^[ \t\n\r]|[ \t\n\r]$/.test(profile.workingDirectory), 'E_TIMER_WORKING_DIRECTORY');
  const word = (value: string) => {need(!/[%$\\\x00-\x1f\x7f]/.test(value), 'E_TIMER_ARGUMENT'); return `"${value.replaceAll('"', '\\"')}"`;};
  const runtime = `/run/${unit}`, writable = [config.dataRoot, config.operationsRoot, config.backupsRoot]; if (active) {need(managementRoot, 'E_GATED_OPERATIONS_CONTEXT'); writable.push(managementRoot, runtime);}
  const service = `[Unit]\nDescription=Tongzhou local cold backup (${active ? 'managed active admission gate' : 'inactive app only'})\n\n[Service]\nType=oneshot\nUser=${profile.serviceUser}\nGroup=${profile.serviceUser}\nWorkingDirectory=${profile.workingDirectory}\nExecStart=${[profile.nodePath, '--import', loader, entry, 'run', '--config', configPath].map(word).join(' ')}\nRestart=no\nRemainAfterExit=no\nTimeoutStartSec=infinity\nTimeoutStopSec=infinity\nUMask=0077\nNoNewPrivileges=${active ? 'no' : 'yes'}\n${active ? `RuntimeDirectory=${unit}\nRuntimeDirectoryMode=0700\nEnvironment="TMPDIR=${runtime}" "NODE_COMPILE_CACHE=${runtime}/node"\n` : ''}PrivateTmp=yes\nProtectSystem=strict\nProtectHome=yes\nReadWritePaths=${writable.map(word).join(' ')}\n`;
  const timer = `[Unit]\nDescription=Tongzhou local backup window (not installed by this tool)\n\n[Timer]\nOnCalendar=*-*-* ${config.maintenanceWindow.start}:00 Asia/Shanghai\nPersistent=false\nAccuracySec=1s\nRandomizedDelaySec=0\nUnit=${unit}.service\n\n[Install]\nWantedBy=timers.target\n`; return {unit, service, timer};
}
export async function prepareBackupTimer(configPath: string, newDirectory: string, bindings: BackupOperationsBindings = realBindings) {
  absolute(newDirectory); const loaded = await trustedConfig(configPath, bindings.configOwnerUid ?? 0), c = loaded.config, uid = process.getuid!(); const profile = await pinnedProfile(c.profilePath, c.profileSha256, bindings.configOwnerUid ?? 0); need(profile.serviceUid === uid && profile.dataRoot === c.dataRoot, 'E_PROFILE_CONTEXT'); const maintenance = await operationsSource(c, profile, bindings.entryPath ?? fileURLToPath(import.meta.url), bindings.configOwnerUid ?? 0);
  for (const root of [c.dataRoot, c.operationsRoot, c.backupsRoot]) {await privateDirectory(root, uid); need(!overlaps(root, profile.workingDirectory), 'E_OPERATIONS_SOURCE');}
  for (const root of [c.dataRoot, c.operationsRoot, c.backupsRoot, profile.workingDirectory, configPath, c.profilePath, ...(c.maintenanceSource ? [c.maintenanceSource.workingDirectory, c.maintenanceSource.publicSourceManifestPath] : [])]) need(!overlaps(root, newDirectory), 'E_OPERATIONS_OVERLAP'); await privateDirectory(dirname(newDirectory), uid); await absent(newDirectory); const managed = await bindings.adapter(profile); try {need(managed.configurationIdentity === c.serviceConfigurationIdentity && sha(managed.sourceIdentity), 'E_PROFILE_CONTEXT'); const active = c.format === 'tongzhou-backup-operations-v2' ? await activeGatedContext(c, profile, managed.sourceIdentity, bindings) : undefined;
    if (active) {need(!overlaps(active.gated.managementRoot, newDirectory), 'E_OPERATIONS_OVERLAP'); await active.inspect();}
    const files = c.format === 'tongzhou-backup-operations-v2' ? renderActiveGatedBackupTimer(c, profile, configPath, active!.gated) : renderBackupTimer(c, profile, configPath); await fs.mkdir(newDirectory, {mode: 0o700}); const destinationIdentity = await privateDirectory(newDirectory, uid);
    for (const [name, bytes] of [[`${files.unit}.service`, files.service], [`${files.unit}.timer`, files.timer]]) {const h = await fs.open(join(newDirectory, name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); try {await writeAll(h, Buffer.from(bytes)); await h.sync();} finally {await h.close();}} await syncDirectory(newDirectory);
    need(sameFile(loaded.fileIdentity, await fs.lstat(configPath, {bigint: true})) && (await trustedConfig(configPath, bindings.configOwnerUid ?? 0)).identity === loaded.identity, 'E_CONFIG_CHANGED'); await pinnedProfile(c.profilePath, c.profileSha256, bindings.configOwnerUid ?? 0); await maintenance?.verify(); await active?.fixed(); need(sameInode(destinationIdentity, await privateDirectory(newDirectory, uid)), 'E_OPERATIONS_DIRECTORY_CHANGED'); const closing = {format: active ? 'tongzhou-backup-timer-preparation-v2' : 'tongzhou-backup-timer-preparation-v1', configurationIdentity: loaded.identity, profileSha256: c.profileSha256, serviceConfigurationIdentity: managed.configurationIdentity, sourceIdentity: managed.sourceIdentity, ...(c.format === 'tongzhou-backup-operations-v2' ? {coordinatorSha256: c.coordinatorSha256, gatedConfigSha256: c.gatedConfigSha256, permissionPrerequisites: 'exact-readonly-nginx-inspect/exact-app-start-stop/exact-app-ref'} : {}), unit: files.unit, serviceSha256: hash(files.service), timerSha256: hash(files.timer), installed: false, enabled: false, deletionEnabled: false}; await publishBackupEvidence(join(newDirectory, 'preparation.json'), closing, uid); return closing;
  } finally {await managed.close();}
}
export async function backupOperationsCli(argv: string[], emit: (value: unknown) => void = value => process.stdout.write(JSON.stringify(value) + '\n')) {
  try {const action = argv[0], keys = action === 'run' ? ['--config'] : action === 'prepare-timer' ? ['--config', '--output'] : []; need(keys.length && argv.length === 1 + keys.length * 2, 'E_OPERATIONS_CLI'); const args = new Map<string, string>(); for (let i = 1; i < argv.length; i += 2) {need(keys.includes(argv[i]) && !args.has(argv[i]), 'E_OPERATIONS_CLI'); absolute(argv[i + 1]); args.set(argv[i], argv[i + 1]);} need(keys.every(k => args.has(k)), 'E_OPERATIONS_CLI'); if (action === 'prepare-timer') {emit(await prepareBackupTimer(args.get('--config')!, args.get('--output')!)); return 0;} const result = await withMaintenanceSignals(signal => runBackupOperations(args.get('--config')!, {signal})); emit(result); return result.status === 'complete' && result.statusSaved ? 0 : 1;
  } catch (error) {emit({format: 'tongzhou-backup-operations-error-v1', error: code(error, 'E_OPERATIONS_PREPARATION'), installed: false}); return 1;}
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {process.exitCode = 1; void backupOperationsCli(process.argv.slice(2)).then(exit => {process.exitCode = exit;}).catch(() => {process.exitCode = 1;});}
