/** Offline maintenance orchestration only. Trusted management adapters must
 * observe the exact service/configuration and await each operation's completion.
 * They are not a sandbox or an atomic OS invocation compare-and-swap. This file
 * installs no scheduler, handles no HTTP request, and does not switch data roots.
 * The actual Linux service adapter remains separately unverified.
 */
import fs from 'node:fs/promises';
import type {FileHandle} from 'node:fs/promises';
import {constants} from 'node:fs';
import type {BigIntStats} from 'node:fs';
import {dirname, isAbsolute, join, relative, resolve} from 'node:path';
import {createHash, randomUUID} from 'node:crypto';

export interface ColdServiceObservation {
  configurationIdentity: string; // SHA256 of fixed unit/source/node/data/user/digests.
  state: 'active' | 'inactive' | 'unknown';
  pid: number;
  instanceId: string | null;
  stoppedInstanceId: string | null; // Proven stop of this invocation, not historical exit 0.
  cleanStop: boolean;
  processesStopped: boolean;
  listenerClosed: boolean;
  ready: boolean;
  sourceSafe: boolean;
  sourceIdentity: string; // Fixed program/runtime identity; never active database bytes.
  coldDataIdentity: string | null; // Cold backup input digest; exclude this maintenance lock.
}
export interface ColdWorkObservation {
  configurationIdentity: string;
  pid: number;
  instanceId: string | null;
  workState: 'idle' | 'busy' | 'unknown';
}
export interface ColdBackupOptions {
  dataRoot: string;
  backupTarget: string;
  verificationTarget: string;
  receiptPath: string;
  configurationIdentity: string;
  signal?: AbortSignal;
}
export interface ColdBackupAdapters {
  inspect(): Promise<ColdServiceObservation>;
  beforeStop(original: Readonly<ColdServiceObservation>): Promise<ColdWorkObservation>;
  stop(original: Readonly<ColdServiceObservation>): Promise<void>;
  start(original: Readonly<ColdServiceObservation>): Promise<void>;
  backup?(root: string, newTarget: string): Promise<unknown>;
  restore?(backup: string, newVerification: string): Promise<unknown>;
}
export interface ColdBackupReceipt {
  format: 'tongzhou-cold-backup-v1';
  jobId: string;
  status: 'complete' | 'failed';
  configurationIdentity: string | null;
  dataRootHash: string | null;
  initialState: 'active' | 'inactive' | 'unknown' | null;
  stopCalled: boolean;
  startCalled: boolean;
  backupCompleted: boolean;
  verificationCompleted: boolean;
  serviceRecovery: 'not-required' | 'original-still-running' | 'restored' | 'blocked' | 'failed';
  operationError: string | null;
  serviceRecoveryError: string | null;
  cleanupError: string | null;
  receiptError: string | null;
  receiptSaved: boolean;
  lockRetained: boolean;
  stages: string[];
  linuxAdapterVerified: false;
}
class ColdError extends Error {constructor(public code: string) {super(code);}}
function need(ok: unknown, code: string): asserts ok {if (!ok) throw new ColdError(code);}
const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const inode = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino;
const uid = () => BigInt(process.getuid!());
const aborted = (signal?: AbortSignal) => {if (signal?.aborted) throw new ColdError('E_CANCELLED');};
const instance = (value: unknown): value is string | null => value === null || typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value);
function path(value: unknown): asserts value is string {
  need(typeof value === 'string' && value.length <= 4096 && isAbsolute(value) && resolve(value) === value && !/[\\\x00-\x1f\x7f]/.test(value), 'E_PATH');
}
function overlaps(a: string, b: string) {
  const below = (parent: string, child: string) => {const r = relative(parent, child); return !r || !r.startsWith('../') && r !== '..' && !isAbsolute(r);};
  return below(a, b) || below(b, a);
}
async function privateDirectory(directory: string) {
  path(directory); need(process.platform !== 'win32' && process.getuid && constants.O_NOFOLLOW, 'E_POSIX_REQUIRED');
  for (let cursor = directory;; cursor = dirname(cursor)) {
    const s = await fs.lstat(cursor, {bigint: true});
    need(s.isDirectory() && !s.isSymbolicLink() && (s.uid === uid() || s.uid === 0n), 'E_DIRECTORY');
    need(!(s.mode & 0o022n) || s.uid === 0n && Boolean(s.mode & 0o1000n), 'E_DIRECTORY');
    if (cursor === directory) need(s.uid === uid() && (s.mode & 0o777n) === 0o700n, 'E_PRIVATE_DIRECTORY');
    if (dirname(cursor) === cursor) break;
  }
  return fs.lstat(directory, {bigint: true});
}
async function absent(p: string) {
  try {await fs.lstat(p);} catch (e: any) {if (e.code === 'ENOENT') return; throw e;}
  throw new ColdError('E_TARGET_EXISTS');
}
function ownFile(s: BigIntStats) {need(s.isFile() && s.uid === uid() && s.nlink === 1n && (s.mode & 0o7777n) === 0o600n, 'E_FILE_IDENTITY');}
async function ownUnlink(p: string, expected: BigIntStats) {
  let s; try {s = await fs.lstat(p, {bigint: true});} catch (e: any) {if (e.code === 'ENOENT') return; throw e;}
  need(s.isFile() && s.uid === uid() && inode(s, expected), 'E_FILE_IDENTITY'); await fs.unlink(p);
}
async function writeAll(h: FileHandle, bytes: Buffer) {
  for (let offset = 0; offset < bytes.length;) {const r = await h.write(bytes, offset, bytes.length - offset, offset); need(r.bytesWritten > 0, 'E_WRITE'); offset += r.bytesWritten;}
}
async function readSmall(h: FileHandle, expected: Buffer) {
  const s = await h.stat({bigint: true}); need(s.size === BigInt(expected.length) && expected.length <= 16384, 'E_FILE_CHANGED');
  const bytes = Buffer.alloc(expected.length); let offset = 0;
  while (offset < bytes.length) {const r = await h.read(bytes, offset, bytes.length - offset, offset); need(r.bytesRead > 0, 'E_FILE_CHANGED'); offset += r.bytesRead;}
  need(bytes.equals(expected), 'E_FILE_CHANGED');
}
// Existing backup.ts produces a new tree but its manifest inherits umask.
// Harden only the newly created, adapter-owned artifacts; never repair source.
async function privateTree(root: string) {
  const walk = async (p: string): Promise<void> => {
    const before = await fs.lstat(p, {bigint: true}); need(before.uid === uid() && !before.isSymbolicLink(), 'E_ARTIFACT_PRIVATE');
    if (before.isDirectory()) {
      need((before.mode & 0o7777n) === 0o700n, 'E_ARTIFACT_PRIVATE');
      for (const name of await fs.readdir(p)) await walk(join(p, name));
      need(inode(before, await fs.lstat(p, {bigint: true})), 'E_ARTIFACT_CHANGED');
    } else {
      need(before.isFile() && before.nlink === 1n, 'E_ARTIFACT_PRIVATE'); const h = await fs.open(p, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {const opened = await h.stat({bigint: true}); need(inode(before, opened) && opened.nlink === 1n && opened.uid === uid(), 'E_ARTIFACT_CHANGED'); await h.chmod(0o600); const after = await h.stat({bigint: true}); ownFile(after); need(inode(after, await fs.lstat(p, {bigint: true})), 'E_ARTIFACT_CHANGED');}
      finally {await h.close();}
    }
  };
  await walk(root);
}
function observation(raw: ColdServiceObservation, expected: string): Readonly<ColdServiceObservation> {
  need(raw && raw.configurationIdentity === expected, 'E_CONFIGURATION_CHANGED');
  need(['active', 'inactive', 'unknown'].includes(raw.state) && Number.isSafeInteger(raw.pid) && raw.pid >= 0 && instance(raw.instanceId) && instance(raw.stoppedInstanceId) && hash(raw.sourceIdentity) && (raw.coldDataIdentity === null || hash(raw.coldDataIdentity)), 'E_OBSERVATION');
  for (const key of ['cleanStop', 'processesStopped', 'listenerClosed', 'ready', 'sourceSafe'] as const) need(typeof raw[key] === 'boolean', 'E_OBSERVATION');
  if (raw.state === 'active') need(raw.pid > 0 && raw.instanceId !== null && !raw.processesStopped && !raw.listenerClosed, 'E_OBSERVATION');
  if (raw.state === 'inactive') need(raw.pid === 0 && raw.instanceId === null && !raw.ready, 'E_OBSERVATION');
  return Object.freeze({...raw});
}
function cold(s: ColdServiceObservation, original: ColdServiceObservation, active: boolean) {
  need(s.state === 'inactive' && s.pid === 0 && s.processesStopped && s.listenerClosed && s.sourceSafe && hash(s.coldDataIdentity), 'E_NOT_COLD');
  if (active) need(s.cleanStop && s.stoppedInstanceId === original.instanceId, 'E_STOP_NOT_CLEAN');
}

/** Returns only safe fixed error codes. No arbitrary commands, retries or
 * background operation timeout races. A supplied operation must settle only
 * after its real copy/stop/start has completed. Cancellation is checked between
 * stages; finally never passes the cancelled signal to service recovery.
 */
export async function runColdBackup(input: ColdBackupOptions, adapters: ColdBackupAdapters): Promise<ColdBackupReceipt> {
  const result: ColdBackupReceipt = {format: 'tongzhou-cold-backup-v1', jobId: randomUUID(), status: 'failed', configurationIdentity: null, dataRootHash: null, initialState: null, stopCalled: false, startCalled: false, backupCompleted: false, verificationCompleted: false, serviceRecovery: 'not-required', operationError: null, serviceRecoveryError: null, cleanupError: null, receiptError: null, receiptSaved: false, lockRetained: false, stages: [], linuxAdapterVerified: false};
  let o: ColdBackupOptions | undefined, original: Readonly<ColdServiceObservation> | undefined, dataStat: BigIntStats | undefined, coldIdentity: string | undefined;
  let lock: FileHandle | undefined, lockIdentity: BigIntStats | undefined, lockBytes: Buffer | undefined, lockPath: string | undefined, lockHealthy = true, phase = 'E_PREPARATION_FAILED';
  const checkRoot = async () => {need(o && dataStat && inode(dataStat, await privateDirectory(o.dataRoot)), 'E_SOURCE_CHANGED');};
  const lockOwner = async () => {
    need(lock && lockIdentity && lockPath, 'E_LOCK_IDENTITY'); const s = await lock.stat({bigint: true}); ownFile(s);
    need(inode(lockIdentity, s) && inode(s, await fs.lstat(lockPath, {bigint: true})), 'E_LOCK_IDENTITY');
  };
  const checkpoint = async (stage: string) => {
    try {
      await lockOwner(); if (lockBytes) await readSmall(lock!, lockBytes);
      const bytes = Buffer.from(JSON.stringify({format: result.format, jobId: result.jobId, ownerPid: process.pid, configurationIdentity: result.configurationIdentity, dataRootHash: result.dataRootHash, initialState: result.initialState, stage, operationError: result.operationError, serviceRecoveryError: result.serviceRecoveryError, serviceRecovery: result.serviceRecovery}));
      await lock!.truncate(0); await writeAll(lock!, bytes); await lock!.sync(); await readSmall(lock!, bytes); await lockOwner(); lockBytes = bytes; result.stages.push(stage);
    } catch {lockHealthy = false; throw new ColdError('E_CHECKPOINT_FAILED');}
  };
  const inspect = async () => {await checkRoot(); await lockOwner(); const s = observation(await adapters.inspect(), o!.configurationIdentity); if (original) need(s.sourceIdentity === original.sourceIdentity, 'E_SOURCE_CONTEXT_CHANGED'); return s;};
  const requireCold = async () => {const s = await inspect(); cold(s, original!, original!.state === 'active'); if (coldIdentity) need(s.coldDataIdentity === coldIdentity, 'E_SOURCE_CHANGED'); else coldIdentity = s.coldDataIdentity!; return s;};
  try {
    need(input && Object.keys(input).every(k => ['dataRoot', 'backupTarget', 'verificationTarget', 'receiptPath', 'configurationIdentity', 'signal'].includes(k)), 'E_ARGUMENT');
    o = {...input}; for (const p of [o.dataRoot, o.backupTarget, o.verificationTarget, o.receiptPath]) path(p);
    need(hash(o.configurationIdentity) && (!o.signal || typeof o.signal.aborted === 'boolean'), 'E_ARGUMENT');
    need(adapters && ['inspect', 'beforeStop', 'stop', 'start'].every(k => typeof (adapters as any)[k] === 'function') && (!adapters.backup || typeof adapters.backup === 'function') && (!adapters.restore || typeof adapters.restore === 'function'), 'E_ARGUMENT');
    const paths = [o.dataRoot, o.backupTarget, o.verificationTarget, o.receiptPath];
    for (let i = 0; i < paths.length; i++) for (let j = i + 1; j < paths.length; j++) need(!overlaps(paths[i], paths[j]), 'E_PATH_OVERLAP');
    result.configurationIdentity = o.configurationIdentity; result.dataRootHash = digest(o.dataRoot);
    dataStat = await privateDirectory(o.dataRoot);
    for (const p of [o.backupTarget, o.verificationTarget, o.receiptPath]) {await privateDirectory(dirname(p)); await absent(p);}
    aborted(o.signal); lockPath = join(o.dataRoot, '.tongzhou-cold-backup.lock'); phase = 'E_LOCK_FAILED';
    try {lock = await fs.open(lockPath, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);}
    catch (e: any) {if (e.code === 'EEXIST') {result.lockRetained = true; throw new ColdError('E_LOCK_HELD');} throw e;}
    // Cleanup identity is exclusively the created FD, never a pathname guess.
    lockIdentity = await lock.stat({bigint: true}); await lockOwner(); await checkpoint('lock-acquired');
    phase = 'E_INSPECTION_FAILED'; original = await inspect(); result.initialState = original.state;
    need(original.state !== 'unknown' && original.sourceSafe, 'E_INITIAL_UNSAFE');
    if (original.state === 'inactive') {cold(original, original, false); coldIdentity = original.coldDataIdentity!;} else need(original.ready, 'E_INITIAL_UNSAFE');
    aborted(o.signal); phase = 'E_WORK_CHECK_FAILED'; const work = await adapters.beforeStop(original);
    need(work && work.configurationIdentity === o.configurationIdentity && work.pid === original.pid && work.instanceId === original.instanceId && work.workState === 'idle', 'E_WORK_NOT_IDLE');
    const current = await inspect(); need(current.state === original.state && current.pid === original.pid && current.instanceId === original.instanceId && current.sourceSafe && (original.state !== 'active' || current.ready), 'E_INSTANCE_CHANGED');
    if (original.state === 'active') {
      aborted(o.signal); await checkpoint('stop-intent'); phase = 'E_STOP_FAILED'; result.stopCalled = true; await adapters.stop(original);
    }
    phase = 'E_COLD_CHECK_FAILED'; await requireCold(); await checkpoint('cold-confirmed');
    aborted(o.signal); phase = 'E_BACKUP_FAILED'; await absent(o.backupTarget); await checkpoint('backup-intent'); await requireCold();
    await (adapters.backup ?? (async (root, target) => (await import('./backup.js')).backup(root, target)))(o.dataRoot, o.backupTarget);
    await privateTree(o.backupTarget); await requireCold(); result.backupCompleted = true; await checkpoint('backup-completed');
    aborted(o.signal); phase = 'E_VERIFICATION_FAILED'; await absent(o.verificationTarget); await checkpoint('verification-intent'); await requireCold();
    await (adapters.restore ?? (async (source, target) => (await import('./backup.js')).restore(source, target)))(o.backupTarget, o.verificationTarget);
    await privateTree(o.verificationTarget); await requireCold(); result.verificationCompleted = true; await checkpoint('verification-completed'); aborted(o.signal);
  } catch (error) {result.operationError = error instanceof ColdError ? error.code : phase;}
  finally {
    // A stop error can still leave the exact original invocation cleanly stopped.
    // Re-observe rather than retry stop or start an unrecognized service.
    if (original?.state === 'active' && result.stopCalled) {
      try {
        const now = await inspect();
        if (now.state === 'active' && now.pid === original.pid && now.instanceId === original.instanceId && now.ready && now.sourceSafe) result.serviceRecovery = 'original-still-running';
        else {
          cold(now, original, true); if (coldIdentity) need(now.coldDataIdentity === coldIdentity, 'E_SOURCE_CHANGED'); else coldIdentity = now.coldDataIdentity!;
          // A failed diagnostic checkpoint does not forbid safe recovery while
          // our exclusive inode is still held; preserve its damaged lock later.
          if (lockHealthy) try {await checkpoint('restart-intent');} catch {result.operationError ??= 'E_CHECKPOINT_FAILED';}
          await requireCold(); result.startCalled = true; result.serviceRecovery = 'failed'; let startFailed = false;
          try {await adapters.start(original);} catch {startFailed = true; result.serviceRecoveryError = 'E_START_FAILED';}
          const restarted = await inspect();
          need(restarted.state === 'active' && restarted.pid !== original.pid && restarted.instanceId !== original.instanceId && restarted.ready && restarted.sourceSafe, 'E_RESTART_NOT_READY');
          result.serviceRecovery = 'restored'; if (startFailed) result.serviceRecoveryError = 'E_START_FAILED';
        }
      } catch (error) {
        result.serviceRecovery = result.startCalled ? 'failed' : 'blocked';
        result.serviceRecoveryError ??= error instanceof ColdError ? error.code : result.startCalled ? 'E_RESTART_OBSERVATION_FAILED' : 'E_RECOVERY_UNSAFE';
      }
    } else if (original?.state === 'inactive') {
      try {await requireCold();} catch {result.serviceRecoveryError = 'E_INACTIVE_STATE_CHANGED'; result.serviceRecovery = 'blocked';}
    }
    if (lock) {
      // Durable final observations are written while the maintenance lock is
      // still held. The historical receipt is published after lock cleanup so
      // it can report cleanup failure rather than claim premature completion.
      if (lockHealthy && lockIdentity) try {await checkpoint('terminal-observed');} catch {result.operationError ??= 'E_CHECKPOINT_FAILED';}
      let safeToRemove = false;
      try {await lockOwner(); if (lockBytes) await readSmall(lock, lockBytes); safeToRemove = lockHealthy;} catch {result.cleanupError = 'E_LOCK_DAMAGED';}
      try {await lock.close();} catch {result.cleanupError = 'E_LOCK_CLEANUP_FAILED'; safeToRemove = false;}
      if (safeToRemove && lockIdentity && lockPath) {try {await ownUnlink(lockPath, lockIdentity);} catch {result.cleanupError = 'E_LOCK_CLEANUP_FAILED';}}
      else if (!result.cleanupError) result.cleanupError = 'E_LOCK_DAMAGED';
      try {await fs.lstat(lockPath!); result.lockRetained = true;} catch (e: any) {if (e.code !== 'ENOENT') {result.cleanupError = 'E_LOCK_CLEANUP_FAILED'; result.lockRetained = true;}}
    }
  }
  result.status = result.operationError || result.serviceRecoveryError || result.cleanupError || !result.backupCompleted || !result.verificationCompleted ? 'failed' : 'complete';
  // Preflight failures have no authority to create a file at rejected paths.
  if (o && dataStat && result.configurationIdentity) {
    try {await privateDirectory(dirname(o.receiptPath)); await absent(o.receiptPath); await saveReceipt(o.receiptPath, result); result.receiptSaved = true;}
    catch {result.receiptError = 'E_RECEIPT_FAILED'; result.status = 'failed';}
  }
  return result;
}

async function saveReceipt(output: string, result: ColdBackupReceipt) {
  const temp = join(dirname(output), `.tongzhou-cold-receipt-${randomUUID()}.tmp`); let h: FileHandle | undefined, identity: BigIntStats | undefined, linked = false, failure = false, finalAttempted = false;
  const encode = (value: ColdBackupReceipt) => Buffer.from(JSON.stringify(value, null, 2) + '\n');
  const pending = encode({...result, status: 'failed', receiptSaved: false, receiptError: 'E_RECEIPT_UNCOMMITTED'}), bytes = encode({...result, receiptSaved: true});
  need(bytes.length <= 16384 && pending.length <= 16384, 'E_RECEIPT_FAILED');
  try {
    h = await fs.open(temp, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); identity = await h.stat({bigint: true}); ownFile(identity);
    // A diagnostic pending receipt cannot claim completion if publication or
    // withdrawal cleanup fails. Keep the exact created fd through finalization.
    await writeAll(h, pending); await h.sync(); await readSmall(h, pending); need(inode(identity, await fs.lstat(temp, {bigint: true})), 'E_FILE_IDENTITY');
    await fs.link(temp, output); linked = true;
    const canonical = await fs.open(output, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {const s = await canonical.stat({bigint: true}); need(inode(s, identity) && s.uid === uid() && s.nlink === 2n && (s.mode & 0o7777n) === 0o600n, 'E_FILE_IDENTITY'); await readSmall(canonical, pending); need(inode(s, await fs.lstat(output, {bigint: true})), 'E_FILE_IDENTITY');}
    finally {await canonical.close();}
    await ownUnlink(temp, identity); ownFile(await h.stat({bigint: true})); need(inode(identity, await fs.lstat(output, {bigint: true})), 'E_FILE_IDENTITY');
    finalAttempted = true; await h.truncate(0); await writeAll(h, bytes); await h.sync(); await readSmall(h, bytes);
    ownFile(await h.stat({bigint: true})); need(inode(identity, await fs.lstat(output, {bigint: true})), 'E_FILE_IDENTITY'); await h.close(); h = undefined;
  } catch {failure = true;}
  // Best-effort rollback uses our still-held inode, never a replacement path.
  // If the filesystem also refuses rollback and withdrawal, the fixed failure
  // code is authoritative; no crash/hardware recovery guarantee is inferred.
  if (failure && finalAttempted && h) try {await h.truncate(0); await writeAll(h, pending); await h.sync(); await readSmall(h, pending);} catch { /* Report failure; never infer completion. */ }
  // Close and every own-inode cleanup is independently attempted.
  if (h) try {await h.close();} catch {failure = true;}
  if (identity) try {await ownUnlink(temp, identity);} catch {failure = true;}
  else if (h) failure = true;
  if (failure && linked && identity) try {await ownUnlink(output, identity);} catch { /* Foreign target is retained. */ }
  if (failure) throw new ColdError('E_RECEIPT_FAILED');
}
