/** Fixed local maintenance chain: verified backup -> recipient encryption ->
 * ciphertext publication. No model, network, timer installation, admission
 * bootstrap or automatic retry. Explicit candidate lifecycle releases only
 * proven temporary trees. Unknown attempts retain their lock.
 * A known publication failure can be resumed explicitly without another backup.
 */
import fs from 'node:fs/promises';
import {createProtectedMaintenanceSourceVerifier} from './cloud-maintenance-source.mjs';
import {constants} from 'node:fs';
import childProcess from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {dirname, isAbsolute, join, resolve, sep,relative} from 'node:path';
import {fileURLToPath} from 'node:url';
import {inspectBackupCandidatePolicy,registerBackupCopy} from './cloud-backup-policy.mjs';
import {inspectCloudLifecycleCapacity,cloudLifecycleContext,restoredVerificationFromReceipt} from './cloud-backup-lifecycle.mjs';

const SELF = fileURLToPath(import.meta.url), LIMIT = 262144;
const KEYS = ['format', 'stateRoot', 'publisherUid', 'sourceIdentity', 'serviceConfigurationIdentity', 'recipientSpkiSha256', 'deadlineMs', 'pipelineSha256', 'node', 'operations', 'outbox', 'delivery', 'dependencies'];
const BINDING = ['jobId', 'operationsConfigSha256', 'sourceIdentity', 'serviceConfigurationIdentity', 'backupManifestSha256', 'outboxConfigSha256'];
const DELIVERY = ['format', 'sourceOutboxRoot', 'deliveryRoot', 'publisherUid', 'deliveryGid', 'expectedOutboxConfigSha256', 'expectedOperationsConfigSha256', 'expectedSourceIdentity', 'expectedServiceConfigurationIdentity', 'recipientSpkiSha256', 'maxItemBytes', 'maxStoredBytes', 'minFreeBytes'];
const STAT = ['dev', 'ino', 'uid', 'gid', 'mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs'];
const digest = x => createHash('sha256').update(x).digest('hex');
const hash = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const uuid = x => typeof x === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(x);
const plain = x => x && Object.getPrototypeOf(x) === Object.prototype;
const same = (a, b) => STAT.every(k => a[k] === b[k]);
const anchor = (a, b) => ['dev', 'ino', 'uid', 'gid', 'mode'].every(k => a[k] === b[k]);
const json = x => Buffer.from(JSON.stringify(x) + '\n');
class PipelineError extends Error {constructor(code, unknown = false) {super(code); this.code = code; this.unknown = unknown;}}
const need = (x, code, unknown = false) => {if (!x) throw new PipelineError(code, unknown);};
const errorCode = e => /^E_[A-Z0-9_]{1,80}$/.test(e?.code) ? e.code : ['ENOSPC', 'EDQUOT'].includes(e?.code) ? 'E_STORAGE_FULL' : 'E_PIPELINE_IO';
const fields = (x, keys, code) => need(plain(x) && Object.keys(x).length === keys.length && keys.every(k => Object.hasOwn(x, k)), code);
const absolute = p => need(typeof p === 'string' && p.length <= 4096 && isAbsolute(p) && resolve(p) === p && !/[\\\x00-\x1f\x7f]/.test(p), 'E_PIPELINE_PATH');
const overlaps = (a, b) => a === b || a.startsWith(b + sep) || b.startsWith(a + sep);
const parse = b => {try {return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(b));} catch {throw new PipelineError('E_PIPELINE_JSON');}};
async function stat(p) {try {return await fs.lstat(p, {bigint: true});} catch (e) {if (e.code === 'ENOENT') return null; throw e;}}
async function directories(p, owner, privateLeaf = false) {
  const result = [];
  for (let q = p;; q = dirname(q)) {
    const s = await fs.lstat(q, {bigint: true});
    need(s.isDirectory() && !s.isSymbolicLink() && (s.uid === 0n || s.uid === owner) && !(s.mode & 0o022n), 'E_PIPELINE_DIRECTORY');
    if (q === p && privateLeaf) need(s.uid === owner && (s.mode & 0o7777n) === 0o700n, 'E_PIPELINE_PRIVATE_DIRECTORY');
    result.push({path: q, before: s}); if (dirname(q) === q) return result;
  }
}
async function recheck(dirs) {for (const d of dirs) need(anchor(d.before, await fs.lstat(d.path, {bigint: true})), 'E_PIPELINE_DIRECTORY_CHANGED', true);}
async function sync(p) {const h = await fs.open(p, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); try {await h.sync();} finally {await h.close();}}
async function ownedFile(p, owner, {expected, collect = true, privateFile = false, limit = LIMIT} = {}) {
  await directories(dirname(p), owner); const s = await fs.lstat(p, {bigint: true});
  need(s.isFile() && !s.isSymbolicLink() && s.uid === owner && s.nlink === 1n && !(s.mode & 0o7022n) && s.size > 0n && s.size <= BigInt(limit) && (!privateFile || (s.mode & 0o7777n) === 0o600n), 'E_PIPELINE_FILE');
  const h = await fs.open(p, constants.O_RDONLY | constants.O_NOFOLLOW), sum = createHash('sha256'), parts = [], buf = Buffer.alloc(65536); let total = 0;
  try {
    need(same(s, await h.stat({bigint: true})), 'E_PIPELINE_FILE_CHANGED');
    for (;;) {const r = await h.read(buf, 0, buf.length, null); if (!r.bytesRead) break; total += r.bytesRead; need(total <= limit, 'E_PIPELINE_FILE_SIZE'); const b = buf.subarray(0, r.bytesRead); sum.update(b); if (collect) parts.push(Buffer.from(b));}
    need(BigInt(total) === s.size && same(s, await h.stat({bigint: true})) && same(s, await fs.lstat(p, {bigint: true})), 'E_PIPELINE_FILE_CHANGED');
    const sha256 = sum.digest('hex'); need(!expected || expected === sha256, 'E_PIPELINE_PIN'); return {before: s, sha256, bytes: collect ? Buffer.concat(parts) : undefined};
  } finally {await h.close();}
}
async function publish(p, value) {
  const bytes = json(value); need(bytes.length <= LIMIT, 'E_PIPELINE_RECORD_SIZE'); const h = await fs.open(p, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {for (let n = 0; n < bytes.length;) {const r = await h.write(bytes, n, bytes.length - n, n); need(r.bytesWritten > 0, 'E_PIPELINE_WRITE'); n += r.bytesWritten;} await h.sync(); return {before: await h.stat({bigint: true}), bytes};}
  finally {await h.close(); await sync(dirname(p));}
}
function configuration(raw) {
  fields(raw, [...KEYS,...(Object.hasOwn(raw??{},'candidatePolicy')?['candidatePolicy']:[])], 'E_PIPELINE_CONFIG'); const c = Object.fromEntries(KEYS.map(k => [k, raw[k]]));
  if(raw.candidatePolicy!==undefined)c.candidatePolicy=raw.candidatePolicy;
  need(c.format === 'tongzhou-backup-pipeline-v1' && Number.isSafeInteger(c.publisherUid) && c.publisherUid > 0 && c.publisherUid === process.getuid(), 'E_PIPELINE_IDENTITY');
  absolute(c.stateRoot); need(['sourceIdentity', 'serviceConfigurationIdentity', 'recipientSpkiSha256', 'pipelineSha256'].every(k => hash(c[k])), 'E_PIPELINE_CONFIG');
  need(Number.isSafeInteger(c.deadlineMs) && c.deadlineMs >= 60000 && c.deadlineMs <= 3600000, 'E_PIPELINE_DEADLINE');
  fields(c.node, ['path', 'sha256'], 'E_PIPELINE_CONFIG'); absolute(c.node.path); need(hash(c.node.sha256) && c.node.path === process.execPath, 'E_PIPELINE_NODE');
  for (const stage of ['operations', 'outbox', 'delivery']) {
    const keys = ['entryPath', 'entrySha256', 'configPath', 'configSha256', ...(stage === 'operations' ? ['loaderPath', 'loaderSha256'] : stage === 'delivery' ? ['configurationIdentity'] : [])];
    fields(c[stage], keys, 'E_PIPELINE_CONFIG'); for (const k of keys) if (k.endsWith('Path')) absolute(c[stage][k]); else need(hash(c[stage][k]), 'E_PIPELINE_CONFIG');
  }
  need(Array.isArray(c.dependencies) && c.dependencies.length >= 1 && c.dependencies.length <= 16, 'E_PIPELINE_DEPENDENCIES');
  const paths = new Set(); for (const d of c.dependencies) {fields(d, ['path', 'sha256'], 'E_PIPELINE_CONFIG'); absolute(d.path); need(hash(d.sha256) && !paths.has(d.path), 'E_PIPELINE_DEPENDENCIES'); paths.add(d.path);}
  return c;
}
async function context(c, owner) {
  const files = new Map(), parents = new Map();
  const pin = async (path, sha256, collect = true, limit = LIMIT) => {const dirs = await directories(dirname(path), owner); for (const d of dirs) parents.set(d.path, d); const f = await ownedFile(path, owner, {expected: sha256, collect, limit}); files.set(path, f); return collect ? parse(f.bytes) : null;};
  await pin(SELF, c.pipelineSha256, false); await pin(c.node.path, c.node.sha256, false, 256 * 1024 ** 2);
  for (const s of ['operations', 'outbox', 'delivery']) await pin(c[s].entryPath, c[s].entrySha256, false);
  await pin(c.operations.loaderPath, c.operations.loaderSha256, false);
  for (const d of c.dependencies) await pin(d.path, d.sha256, false);
  const ops = await pin(c.operations.configPath, c.operations.configSha256), out = await pin(c.outbox.configPath, c.outbox.configSha256), delivery = await pin(c.delivery.configPath, c.delivery.configSha256);
  need(plain(ops) && ['tongzhou-backup-operations-v1', 'tongzhou-backup-operations-v2'].includes(ops.format) && hash(ops.profileSha256), 'E_PIPELINE_OPERATIONS'); absolute(ops.profilePath);
  const profile = await pin(ops.profilePath, ops.profileSha256); need(plain(profile) && profile.serviceUid === c.publisherUid && profile.nodePath === c.node.path && profile.nodeSha256 === c.node.sha256 && ops.dataRoot === profile.dataRoot && ops.serviceConfigurationIdentity === c.serviceConfigurationIdentity, 'E_PIPELINE_PROFILE');
  absolute(profile.workingDirectory); let maintenanceDirectory, maintenanceVerifier;
  if (ops.maintenanceSource !== undefined) {
    const m=ops.maintenanceSource; fields(m,['format','workingDirectory','publicSourceManifestPath','publicSourceManifestSha256'],'E_PIPELINE_SOURCE');
    need(m.format==='tongzhou-backup-maintenance-source-v1' && hash(m.publicSourceManifestSha256),'E_PIPELINE_SOURCE');absolute(m.workingDirectory);absolute(m.publicSourceManifestPath);
    need(!overlaps(m.workingDirectory,profile.workingDirectory) && !overlaps(m.workingDirectory,m.publicSourceManifestPath) && !overlaps(profile.workingDirectory,m.publicSourceManifestPath),'E_PIPELINE_SOURCE');
    for(const root of [ops.dataRoot,ops.operationsRoot,ops.backupsRoot,out.outboxRoot,delivery.deliveryRoot]){absolute(root);need(!overlaps(m.workingDirectory,root) && !overlaps(m.publicSourceManifestPath,root),'E_PIPELINE_OVERLAP');}
    for(const d of await directories(m.workingDirectory,owner))parents.set(d.path,d);
    // Pin the complete operator-supplied inventory now. The operations entry
    // additionally verifies every represented file/link before backend access.
    const manifest=await pin(m.publicSourceManifestPath,m.publicSourceManifestSha256,true,8*1024**2);
    fields(manifest,['format','files','links'],'E_PIPELINE_SOURCE');need(manifest.format==='tongzhou-public-source-v1' && Array.isArray(manifest.files) && manifest.files.length>=4 && manifest.files.length<=50000 && Array.isArray(manifest.links) && manifest.links.length<=50000,'E_PIPELINE_SOURCE');
    maintenanceVerifier=await createProtectedMaintenanceSourceVerifier(m,Number(owner));
    maintenanceDirectory=m.workingDirectory;
  }
  need(c.operations.entryPath === join(maintenanceDirectory ?? profile.workingDirectory, 'scripts/cloud-backup-operations.ts') && c.operations.loaderPath === join(profile.workingDirectory, 'node_modules/tsx/dist/loader.mjs') && digest(JSON.stringify([profile.nodePath, profile.nodeSha256, profile.workingDirectory, profile.publicSourceManifestSha256])) === c.sourceIdentity, 'E_PIPELINE_SOURCE');
  need(plain(out) && out.format === 'tongzhou-encrypted-backup-outbox-v1' && out.operationsConfigPath === c.operations.configPath && out.operationsConfigSha256 === c.operations.configSha256 && out.expectedSourceIdentity === c.sourceIdentity && out.expectedServiceConfigurationIdentity === c.serviceConfigurationIdentity && out.recipientSpkiSha256 === c.recipientSpkiSha256, 'E_PIPELINE_OUTBOX');
  if(c.candidatePolicy?.cloudLifecycle||out.cloudLifecycle){const l=c.candidatePolicy?.cloudLifecycle;need(l&&JSON.stringify(l)===JSON.stringify(out.cloudLifecycle)&&l.pipelineRoot===c.stateRoot,'E_PIPELINE_LIFECYCLE');const dependency=join(dirname(SELF),'cloud-backup-lifecycle.mjs');need(c.dependencies.some(d=>d.path===dependency)&&files.has(dependency),'E_PIPELINE_LIFECYCLE_PIN');}
  fields(delivery, DELIVERY, 'E_PIPELINE_DELIVERY'); const normalized = Object.fromEntries(DELIVERY.map(k => [k, delivery[k]]));
  need(delivery.format === 'tongzhou-encrypted-backup-delivery-v1' && delivery.publisherUid === c.publisherUid && delivery.sourceOutboxRoot === out.outboxRoot && delivery.expectedOutboxConfigSha256 === c.outbox.configSha256 && delivery.expectedOperationsConfigSha256 === c.operations.configSha256 && delivery.expectedSourceIdentity === c.sourceIdentity && delivery.expectedServiceConfigurationIdentity === c.serviceConfigurationIdentity && delivery.recipientSpkiSha256 === c.recipientSpkiSha256 && digest(JSON.stringify(normalized)) === c.delivery.configurationIdentity, 'E_PIPELINE_DELIVERY');
  // Phase capacity may replace the old aggregate model only when its fixed
  // policy preserves every actual child's free-space floor. Reject a lower
  // policy at read-only inspection, before any lock or child can be started.
  if(c.candidatePolicy?.cloudLifecycle){const minima=[ops.budget?.minimumFreeBytes,out.minFreeBytes,delivery.minFreeBytes];need(minima.every(n=>Number.isSafeInteger(n)&&n>0)&&Number.isSafeInteger(c.candidatePolicy.minimumFreeBytes)&&c.candidatePolicy.minimumFreeBytes>=Math.max(...minima),'E_PIPELINE_LIFECYCLE_MINIMUM');}
  need(c.outbox.entryPath.endsWith('/scripts/cloud-backup-outbox.mjs') && c.delivery.entryPath.endsWith('/scripts/cloud-backup-delivery.mjs'), 'E_PIPELINE_ENTRY');
  for (const p of [ops.dataRoot, ops.operationsRoot, ops.backupsRoot, out.outboxRoot, delivery.deliveryRoot, profile.workingDirectory, ...(maintenanceDirectory?[maintenanceDirectory]:[]), ...files.keys()]) {absolute(p); need(!overlaps(c.stateRoot, p), 'E_PIPELINE_OVERLAP');}
  return {ops, outbox: out, delivery, profile, files, async include(path, f) {for (const d of await directories(dirname(path), owner)) parents.set(d.path, d); files.set(path, f);}, async fixed() {await maintenanceVerifier?.verify(); await recheck([...parents.values()]); for (const [p, f] of files) need(same(f.before, await fs.lstat(p, {bigint: true})), 'E_PIPELINE_INPUT_CHANGED', true);}};
}

// This preflight adds the three stages' reservations on each filesystem.
// Individual stages still enforce their own checks after admission is drained.
// No content is copied, old backup is deleted, or retention candidate approved.
async function capacity(c, ctx, signal) {
  let candidatePolicy;
  if(c.candidatePolicy){need(c.candidatePolicy.role==='cloud'&&c.candidatePolicy.copyRoot===ctx.delivery.deliveryRoot&&c.candidatePolicy.recipientSpkiSha256===c.recipientSpkiSha256&&c.candidatePolicy.capacityRoots.original===ctx.ops.dataRoot&&c.candidatePolicy.capacityRoots['working-backup']===ctx.ops.backupsRoot&&c.candidatePolicy.capacityRoots.outbox===ctx.outbox.outboxRoot,'E_PIPELINE_CANDIDATE_POLICY');candidatePolicy=await inspectBackupCandidatePolicy(c.candidatePolicy);}
  const uid = BigInt(c.publisherUid), captures = new Map(), coordinationParent = join(ctx.ops.dataRoot, 'data'), ordinaryNames = new Map(); let entries = 0, sourceBytes = 0n, attachmentBytes = 0n, socialFiles = 0;
  const withoutCoordination = names => names.filter(n => !['workbench.sqlite-wal', 'workbench.sqlite-shm'].includes(n)).sort();
  const abort = () => need(!signal?.aborted, 'E_CANCELLED');
  const capture = async p => {
    abort(); need(++entries <= 100000, 'E_PIPELINE_CAPACITY_ENTRIES');
    const s = await fs.lstat(p, {bigint: true});
    const deliveryGroupDirectory = p === ctx.delivery.deliveryRoot && s.isDirectory() && s.gid === BigInt(ctx.delivery.deliveryGid) && (s.mode & 0o7777n) === 0o2750n;
    need(!s.isSymbolicLink() && (s.isDirectory() || s.isFile()) && s.uid === uid && (!(s.mode & 0o7022n) || deliveryGroupDirectory) && (s.isDirectory() || s.nlink === 1n), 'E_PIPELINE_CAPACITY_FILE');
    if (captures.has(p)) need(same(captures.get(p), s), 'E_PIPELINE_CAPACITY_SOURCE_CHANGED');
    captures.set(p, s); return s;
  };
  const snapshot = async () => {
    abort();
    for (const [p, before] of captures) {
      const now = await fs.lstat(p, {bigint: true});
      if (p === coordinationParent && before.isDirectory()) need(anchor(before, now) && JSON.stringify(withoutCoordination(await fs.readdir(p))) === JSON.stringify(ordinaryNames.get(p)), 'E_PIPELINE_CAPACITY_SOURCE_CHANGED');
      else need(same(before, now), 'E_PIPELINE_CAPACITY_SOURCE_CHANGED');
    }
    // A newly-created empty WAL may belong to our read-only SQLite open. A
    // non-empty or replaced WAL is actual pending data and cannot be ignored.
    const wal = join(coordinationParent, 'workbench.sqlite-wal'), current = await stat(wal);
    if (!captures.has(wal) && current) need(current.isFile() && !current.isSymbolicLink() && current.uid === uid && current.nlink === 1n && (current.mode & 0o7777n) === 0o600n && current.size === 0n, 'E_PIPELINE_CAPACITY_SOURCE_CHANGED');
  };
  const ceil = (n, block) => (n + block - 1n) / block * block;
  for (const root of [ctx.ops.dataRoot, ctx.ops.backupsRoot, ctx.outbox.outboxRoot, ctx.delivery.deliveryRoot]) await directories(root, uid);
  const disk = await fs.statfs(ctx.ops.backupsRoot, {bigint: true}); need(disk.bsize > 0n && disk.bavail >= 0n, 'E_PIPELINE_CAPACITY_SPACE');
  const selected = async (p, relativePath, depth = 0) => {
    need(depth <= 128, 'E_PIPELINE_CAPACITY_DEPTH'); const s = await capture(p);
    if (s.isDirectory()) {sourceBytes += disk.bsize; const names = await fs.readdir(p); if (p === coordinationParent) ordinaryNames.set(p, withoutCoordination(names)); for (const n of names) await selected(join(p, n), relativePath + '/' + n, depth + 1);}
    else if (relativePath === 'data/workbench.sqlite-shm') captures.delete(p); // SQLite read locks may update coordination metadata.
    else sourceBytes += ceil(s.size, disk.bsize); // Include WAL bytes that may grow the DB at the stop/checkpoint.
  };
  for (const n of ['data', 'artifacts', 'exports', 'imports', 'handoffs', 'browser-evidence']) if (await stat(join(ctx.ops.dataRoot, n))) await selected(join(ctx.ops.dataRoot, n), n);
  const dbPath = join(ctx.ops.dataRoot, 'data/workbench.sqlite'); need(captures.has(dbPath), 'E_PIPELINE_CAPACITY_DATABASE');
  const {DatabaseSync} = await import('node:sqlite'), db = new DatabaseSync(dbPath, {readOnly: true});
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');
    const expectedSchema=Object.hasOwn(ctx.profile,'expectedDatabaseSchemaVersion')?ctx.profile.expectedDatabaseSchemaVersion:21;need((expectedSchema===21||expectedSchema===22||expectedSchema===23)&&db.prepare('PRAGMA user_version').get().user_version===expectedSchema,'E_PIPELINE_CAPACITY_SCHEMA');
    const stmt = db.prepare("SELECT json_extract(body,'$.id') AS id,json_extract(body,'$.size') AS size,json_extract(body,'$.previewSize') AS previewSize FROM objects WHERE kind='social_attachment' AND json_extract(body,'$.state')='bound'");
    const seen = new Set(); for (const row of stmt.iterate()) {
      abort(); need(++socialFiles <= 50000 && uuid(row.id) && Number.isSafeInteger(row.size) && row.size >= 0 && (row.previewSize === null || Number.isSafeInteger(row.previewSize) && row.previewSize >= 0), 'E_PIPELINE_CAPACITY_SOURCE_SIZE');
      need(!seen.has(row.id), 'E_PIPELINE_CAPACITY_SOURCE_SIZE'); seen.add(row.id);
      const folder = join(ctx.ops.dataRoot, 'social-attachments', row.id);
      for (const p of [join(ctx.ops.dataRoot, 'social-attachments'), folder]) need((await capture(p)).isDirectory(), 'E_PIPELINE_CAPACITY_FILE');
      for (const [name, size] of [['original', row.size], ...(row.previewSize === null ? [] : [['preview', row.previewSize]])]) {const s = await capture(join(folder, name)); need(s.isFile() && s.size === BigInt(size), 'E_PIPELINE_CAPACITY_SOURCE_SIZE');}
      const rounded = disk.bsize * 2n + ceil(BigInt(row.size), disk.bsize) + (row.previewSize === null ? 0n : ceil(BigInt(row.previewSize), disk.bsize)); attachmentBytes += rounded; sourceBytes += rounded;
    }
  } finally {db.close();}
  const stored = async (p, depth = 0) => {
    need(depth <= 128, 'E_PIPELINE_CAPACITY_DEPTH'); const s = await capture(p); let n = s.blocks * 512n > s.size ? s.blocks * 512n : s.size;
    if (s.isDirectory()) for (const name of await fs.readdir(p)) n += await stored(join(p, name), depth + 1);
    return n;
  };
  const operationBudget = ctx.ops.budget;
  need(plain(operationBudget) && ['maxJobBytes', 'maxStoredBytes', 'minimumFreeBytes'].every(k => Number.isSafeInteger(operationBudget[k]) && operationBudget[k] > 0) && ['maxJobBytes', 'maxStoredBytes', 'minFreeBytes'].every(k => Number.isSafeInteger(ctx.outbox[k]) && ctx.outbox[k] > 0) && ['maxItemBytes', 'maxStoredBytes', 'minFreeBytes'].every(k => Number.isSafeInteger(ctx.delivery[k]) && ctx.delivery[k] > 0), 'E_PIPELINE_CAPACITY_CONFIG');
  // Only opaque bound attachment copies use the two materialized trees. The
  // SQLite/WAL/other-input allowance and independently reserved cipher copies
  // remain unchanged. Actual stage files and free space are still rechecked.
  const reservation = 3n * (sourceBytes - attachmentBytes) + 2n * attachmentBytes + 16n * 1024n ** 2n, stages = [], groups = new Map(), reasons = [];
  for (const [name, root, maxJob, maxStored, minimum] of [
    ['backup', ctx.ops.backupsRoot, operationBudget.maxJobBytes, operationBudget.maxStoredBytes, operationBudget.minimumFreeBytes],
    ['outbox', ctx.outbox.outboxRoot, ctx.outbox.maxJobBytes, ctx.outbox.maxStoredBytes, ctx.outbox.minFreeBytes],
    ['delivery', ctx.delivery.deliveryRoot, ctx.delivery.maxItemBytes, ctx.delivery.maxStoredBytes, ctx.delivery.minFreeBytes],
  ]) {
    const used = await stored(root), s = captures.get(root), space = await fs.statfs(root, {bigint: true});
    need(space.bsize > 0n && space.bavail >= 0n, 'E_PIPELINE_CAPACITY_SPACE');
    const extra = BigInt(maxJob) + (name === 'backup' ? 0n : 65536n), available = space.bsize * space.bavail;
    if (used + extra > BigInt(maxStored)) reasons.push('E_PIPELINE_CAPACITY_' + name.toUpperCase() + '_STORE');
    stages.push({stage: name, filesystem: String(s.dev), storedBytes: String(used), reservedBytes: String(extra), maxStoredBytes: String(maxStored), minimumFreeBytes: String(minimum)});
    const key = String(s.dev), old = groups.get(key);
    groups.set(key, {filesystem: key, availableBytes: old && old.availableBytes < available ? old.availableBytes : available, reservedBytes: (old?.reservedBytes ?? 0n) + extra, minimumFreeBytes: old && old.minimumFreeBytes > BigInt(minimum) ? old.minimumFreeBytes : BigInt(minimum)});
  }
  // Also reserve bounded future receipts. The pipeline attempt already exists
  // during run, and its current bytes are included in the observed free space.
  const metadataMinimum = BigInt(Math.max(operationBudget.minimumFreeBytes, ctx.outbox.minFreeBytes, ctx.delivery.minFreeBytes));
  for (const root of [c.stateRoot, ctx.ops.operationsRoot]) {
    await directories(root, uid); const s = await capture(root), space = await fs.statfs(root, {bigint: true});
    need(space.bsize > 0n && space.bavail >= 0n, 'E_PIPELINE_CAPACITY_SPACE');
    const key = String(s.dev), old = groups.get(key), available = space.bsize * space.bavail, extra = 8n * BigInt(LIMIT);
    groups.set(key, {filesystem: key, availableBytes: old && old.availableBytes < available ? old.availableBytes : available, reservedBytes: (old?.reservedBytes ?? 0n) + extra, minimumFreeBytes: old && old.minimumFreeBytes > metadataMinimum ? old.minimumFreeBytes : metadataMinimum});
  }
  if (reservation > BigInt(operationBudget.maxJobBytes)) reasons.unshift('E_PIPELINE_CAPACITY_BACKUP_JOB');
  // A tar contains padding/headers and the envelope adds authenticated metadata.
  // Stage checks use the full actual archive; this lower bound catches a source
  // that cannot possibly fit before stopping the app, without claiming a fit.
  if (sourceBytes + 16384n > BigInt(ctx.outbox.maxJobBytes)) reasons.push('E_PIPELINE_CAPACITY_OUTBOX_JOB');
  if (sourceBytes + 16384n > BigInt(ctx.delivery.maxItemBytes)) reasons.push('E_PIPELINE_CAPACITY_DELIVERY_JOB');
  const phaseCapacity=c.candidatePolicy?.cloudLifecycle?await inspectCloudLifecycleCapacity(c.candidatePolicy):null;
  const filesystems = phaseCapacity?[{filesystem:phaseCapacity.filesystem,availableBytes:phaseCapacity.availableBytes,reservedBytes:phaseCapacity.additionalPeakBytes,minimumFreeBytes:phaseCapacity.minimumFreeBytes,sufficient:phaseCapacity.ready}]:[...groups.values()].map(g => {
    const sufficient = g.availableBytes >= g.reservedBytes + g.minimumFreeBytes;
    if (!sufficient) reasons.push('E_PIPELINE_CAPACITY_DISK');
    return {...Object.fromEntries(Object.entries(g).map(([k, v]) => [k, typeof v === 'bigint' ? String(v) : v])), sufficient};
  });
  if(phaseCapacity&&!phaseCapacity.ready)reasons.push('E_PIPELINE_CAPACITY_DISK');
  // A configured retention count is a preference, not storage evidence. Report
  // how many *additional maximum reservations* the observed budgets permit;
  // this neither counts verified snapshots nor authorizes removing any file.
  const requested = ctx.ops.retainSuccessful ?? 7;
  need(Number.isSafeInteger(requested) && requested > 0 && requested <= 100, 'E_PIPELINE_CAPACITY_CONFIG');
  const positiveFloor = (available, perRun) => available > 0n ? available / perRun : 0n;
  const reservationLimits = [
    ...stages.map(s => ({scope: s.stage, additionalReservations: positiveFloor(BigInt(s.maxStoredBytes) - BigInt(s.storedBytes), BigInt(s.reservedBytes))})),
    ...[...groups.values()].map(g => ({scope: 'filesystem:' + g.filesystem, additionalReservations: positiveFloor(g.availableBytes - g.minimumFreeBytes, g.reservedBytes)})),
  ];
  const availableReservations = reservationLimits.reduce((n, s) => s.additionalReservations < n ? s.additionalReservations : n, reservationLimits[0].additionalReservations);
  const sourceCeilings = [
    {stage: 'backup', bytes: BigInt(operationBudget.maxJobBytes) > 16n * 1024n ** 2n ? (BigInt(operationBudget.maxJobBytes) - 16n * 1024n ** 2n) / 2n : 0n},
    {stage: 'outbox', bytes: BigInt(ctx.outbox.maxJobBytes) > 16384n ? BigInt(ctx.outbox.maxJobBytes) - 16384n : 0n},
    {stage: 'delivery', bytes: BigInt(ctx.delivery.maxItemBytes) > 16384n ? BigInt(ctx.delivery.maxItemBytes) - 16384n : 0n},
  ];
  const sourceCeiling = sourceCeilings.reduce((n, s) => s.bytes < n ? s.bytes : n, sourceCeilings[0].bytes);
  if(candidatePolicy){if(!candidatePolicy.ready)reasons.push(...candidatePolicy.reasons);if(sourceBytes>BigInt(c.candidatePolicy.maxSourceBytes))reasons.push('E_POLICY_SOURCE_BUDGET');}
  await snapshot(); await ctx.fixed();
  return {format: 'tongzhou-backup-pipeline-capacity-v1', ready: reasons.length === 0, reasons: [...new Set(reasons)], ...(candidatePolicy?{candidatePolicy}:{}),...(phaseCapacity?{phaseCapacity}:{}), selectedRoundedBytes: String(sourceBytes), includesPendingWal: true, operationReservationBytes: String(reservation), boundAttachments: socialFiles, stages, filesystems,
    reservationModel: {ordinaryRoundedBytes: String(sourceBytes - attachmentBytes), attachmentRoundedBytes: String(attachmentBytes), ordinaryCopies: 3, opaqueAttachmentCopies: 2, fixedGrowthBytes: String(16n * 1024n ** 2n)},
    sourceLimits: {maximumSelectedRoundedBytesFromBudgets: String(sourceCeiling), limitingStages: sourceCeilings.filter(s => s.bytes === sourceCeiling).map(s => s.stage), bound: 'any-composition-upper-bound; ordinary-input-still-reserves-three-copies', archiveFitGuaranteed: false},
    retention: {requestedSuccessful: requested, deletionEnabled: false, minimumCountGuaranteed: false, additionalMaximumReservations: String(availableReservations), requestedNewMaximumReservationsFit: availableReservations >= BigInt(requested), reservationLimits: reservationLimits.map(s => ({scope: s.scope, additionalReservations: String(s.additionalReservations)})), assurance: 'observed-space-only; not-verified-snapshot-count-or-future-schedule'},
    assurance: 'current-metadata-and-conservative-reservations; stages-recheck-actual-archive', childStarted: false};
}

/** Only a cooperative signal is sent. There is no forced kill: a backup child
 * must be allowed to restore admission and its app before it actually closes.
 * Until close, the pipeline retains the durable attempt and exclusive lock.
 */
async function child(c, ctx, stage, argument, signal,attemptToken) {
  const ref = stage === 'backup' ? c.operations : c[stage], args = stage === 'backup' ? ['--import', ref.loaderPath, ref.entryPath, 'run', '--config', ref.configPath] : [ref.entryPath, stage === 'outbox' ? 'prepare' : 'export', '--config', ref.configPath, stage === 'outbox' ? '--job-id' : '--item-id', argument];
  if(stage==='outbox'&&c.candidatePolicy?.cloudLifecycle)args.push('--pipeline-attempt',attemptToken);
  const result = {closed: false, pid: null, exitCode: null, signal: null, spawnError: false, outputError: null, stdoutBytes: 0, stderrBytes: 0, stderrSha256: null, outputSha256: null, value: null};
  const bytes = [], stderr = createHash('sha256'); let proc, stopped = false;
  const stop = () => {if (proc && !stopped) {stopped = true; try {proc.kill('SIGTERM');} catch {result.outputError ??= 'E_PIPELINE_SIGNAL';}}};
  try {proc = childProcess.spawn(c.node.path, args, {cwd: ctx.profile.workingDirectory, env: {PATH: '/usr/bin:/bin', NODE_OPTIONS: '', NODE_DISABLE_COMPILE_CACHE: '1', TSX_DISABLE_CACHE: '1', TMPDIR: c.stateRoot}, stdio: ['ignore', 'pipe', 'pipe']});}
  catch {return {...result, closed: true, spawnError: true};}
  result.pid = Number.isInteger(proc.pid) && proc.pid > 0 ? proc.pid : null;
  signal.addEventListener('abort', stop, {once: true}); if (signal.aborted) stop();
  proc.on('error', () => {result.spawnError = true;});
  proc.stdout.on('data', b => {const data = Buffer.from(b); result.stdoutBytes += data.length; if (result.stdoutBytes <= LIMIT) bytes.push(data); else {result.outputError = 'E_PIPELINE_OUTPUT_SIZE'; stop();}});
  proc.stderr.on('data', b => {const data = Buffer.from(b); result.stderrBytes += data.length; stderr.update(data); if (result.stderrBytes > LIMIT) {result.outputError ??= 'E_PIPELINE_OUTPUT_SIZE'; stop();}});
  for (const stream of [proc.stdout, proc.stderr]) stream.on('error', () => {result.outputError ??= 'E_PIPELINE_OUTPUT_STREAM'; stop();});
  await new Promise(done => proc.once('close', (exitCode, signalled) => {result.closed = true; result.exitCode = exitCode; result.signal = signalled; done();}));
  signal.removeEventListener('abort', stop); result.stderrSha256 = stderr.digest('hex');
  const stdout = Buffer.concat(bytes); result.outputSha256 = digest(stdout);
  if (!result.outputError && !result.spawnError) try {need(stdout.length > 0 && stdout.length <= LIMIT, 'E_PIPELINE_OUTPUT'); const text = new TextDecoder('utf-8', {fatal: true}).decode(stdout); need(/^\{[^\r\n]*\}\n?$/.test(text), 'E_PIPELINE_OUTPUT'); result.value = JSON.parse(text); need(plain(result.value), 'E_PIPELINE_OUTPUT');} catch {result.outputError = 'E_PIPELINE_OUTPUT';}
  return result;
}
function closed(r) {need(plain(r) && r.closed === true, 'E_PIPELINE_CHILD_UNKNOWN', true);}
function successful(r) {closed(r); need(!r.spawnError && !r.outputError && Number.isInteger(r.pid) && r.pid > 0 && r.exitCode === 0 && r.signal === null && plain(r.value), 'E_PIPELINE_CHILD', true);}
function backupValue(c, ctx, r) {
  successful(r); const v = r.value;
  need(v.format === (ctx.ops.format.endsWith('v2') ? 'tongzhou-backup-operation-v2' : 'tongzhou-backup-operation-v1') && v.status === 'complete' && uuid(v.jobId) && v.configurationIdentity === c.operations.configSha256 && v.sourceIdentity === c.sourceIdentity && v.serviceConfigurationIdentity === c.serviceConfigurationIdentity && v.statusSaved === true && v.backupVerified === true && v.verificationVerified === true && v.lockRetained === false && v.error === null && v.coreError === null && (ctx.ops.format.endsWith('v1') || v.gateRecovery === 'reopened'), 'E_PIPELINE_BACKUP_RESULT', true);
  return v.jobId;
}
function readyValue(c, jobId, r) {
  successful(r); const v = r.value, b = v.binding; need(plain(b) && Object.keys(b).length === BINDING.length && BINDING.every(k => Object.hasOwn(b, k)), 'E_PIPELINE_BINDING', true);
  need(v.format === 'tongzhou-encrypted-backup-outbox-ready-v1' && v.status === 'ready' && b.jobId === jobId && b.operationsConfigSha256 === c.operations.configSha256 && b.sourceIdentity === c.sourceIdentity && b.serviceConfigurationIdentity === c.serviceConfigurationIdentity && b.outboxConfigSha256 === c.outbox.configSha256 && hash(b.backupManifestSha256) && v.recipientSpkiSha256 === c.recipientSpkiSha256 && v.itemId === digest(JSON.stringify({...Object.fromEntries(BINDING.map(k => [k, b[k]])), recipientSpkiSha256: c.recipientSpkiSha256})) && hash(v.envelopeSha256) && Number.isSafeInteger(v.envelopeBytes) && v.envelopeBytes > 0 && Array.isArray(v.archiveChildExits) && v.archiveChildExits.length === 2 && v.archiveChildExits.every(e => plain(e) && e.exitCode === 0 && e.signal === null && e.spawnError === false), 'E_PIPELINE_READY_RESULT', true);
  return v;
}
function deliveryValue(c, ready, r) {
  successful(r); const v = r.value;
  need(v.format === 'tongzhou-encrypted-backup-delivery-item-v1' && v.status === 'ready' && v.itemId === ready.itemId && JSON.stringify(v.binding) === JSON.stringify(ready.binding) && v.envelopeSha256 === ready.envelopeSha256 && v.envelopeBytes === ready.envelopeBytes && v.plaintextSha256 === ready.plaintextSha256 && v.plaintextBytes === ready.plaintextBytes && v.recipientSpkiSha256 === c.recipientSpkiSha256 && v.deliveryConfigurationSha256 === c.delivery.configurationIdentity && v.gcmAuthenticated === false && v.delivery === 'awaiting-retrieval' && v.configurationAuthority === 'root-owned-fixed-file', 'E_PIPELINE_DELIVERY_RESULT', true);
}
function knownFailure(stage, r) {
  if (r.closed !== true) return false;
  if (r.spawnError && r.pid === null) return true;
  const v = r.value; if (r.signal !== null || r.outputError || r.exitCode !== 1 || !plain(v) || v.status !== 'failed' || !/^E_[A-Z0-9_]{1,80}$/.test(v.error)) return false;
  if (stage === 'backup') return ['tongzhou-backup-operation-v1', 'tongzhou-backup-operation-v2'].includes(v.format) && v.lockRetained === false && !['blocked', 'unknown'].includes(v.gateRecovery) && v.error !== 'E_WORK_UNKNOWN';
  return v.format === `tongzhou-encrypted-backup-${stage === 'outbox' ? 'outbox' : 'delivery'}-error-v1` && !['E_LOCK_RELEASE_UNCERTAIN', 'E_PUBLICATION_UNCOMMITTED','E_LIFECYCLE_UNCERTAIN'].includes(v.error);
}
async function record(p, uid) {return parse((await ownedFile(p, uid, {privateFile: true})).bytes);}
function completed(raw, id, configSha256, authority) {
  need(plain(raw) && raw.format === 'tongzhou-backup-pipeline-result-v1' && raw.attemptId === id && raw.configurationSha256 === configSha256 && raw.evidenceAuthority === authority && ['complete', 'failed'].includes(raw.status) && typeof raw.publicationPending === 'boolean' && typeof raw.unknown === 'boolean', 'E_PIPELINE_HISTORY'); return raw;
}
async function settledAttempt(path, id, configSha256, authority, uid) {
  const started = await record(join(path, 'started.json'), uid); need(started.format === 'tongzhou-backup-pipeline-started-v1' && started.attemptId === id && started.configurationSha256 === configSha256 && started.evidenceAuthority === authority, 'E_PIPELINE_HISTORY');
  need(await stat(join(path, 'result.json')) && await stat(join(path, 'settled.json')), 'E_PIPELINE_UNFINISHED', true);
  const f = await ownedFile(join(path, 'result.json'), uid, {privateFile: true}), r = completed(parse(f.bytes), id, configSha256, authority), s = await record(join(path, 'settled.json'), uid);
  fields(s, ['format', 'attemptId', 'configurationSha256', 'resultSha256', 'lockReleased'], 'E_PIPELINE_HISTORY');
  need(s.format === 'tongzhou-backup-pipeline-settled-v1' && s.attemptId === id && s.configurationSha256 === configSha256 && s.resultSha256 === f.sha256 && s.lockReleased === true, 'E_PIPELINE_UNFINISHED', true);
  if(r.unknown){const recovered=await record(join(path,'publication-recovery.json'),uid),intent=await ownedFile(join(path,'publication-recovery-intent.json'),uid,{privateFile:true});need(recovered.format==='tongzhou-backup-publication-recovery-v1'&&recovered.attemptId===id&&recovered.configurationSha256===configSha256&&recovered.resultSha256===f.sha256&&recovered.intentSha256===intent.sha256&&recovered.backupRepeated===false&&recovered.childRestarted===false,'E_PIPELINE_UNFINISHED',true);return {...r,unknown:false,status:'failed'};}
  return r;
}
/** Explicit publication-only reconciliation. A dropped reply is recoverable
 * only when every started child has an actual successful close record and the
 * fixed ciphertext plus completed cleanup receipt prove the same job. Unknown
 * backup results, live/unclosed children and half-cleanups keep the old lock. */
async function reconcileClosedPublication(c,ctx,rootAttemptId,uid,authority,lockPath) {
  if(!c.candidatePolicy?.cloudLifecycle)return;
  const base=join(c.stateRoot,'attempt-'+rootAttemptId);if(!await stat(base))return;await directories(base,uid,true);
  const candidates=[base,...(await fs.readdir(base)).filter(n=>/^publish-[a-f0-9-]{36}$/.test(n)).map(n=>join(base,n))];
  for(const path of candidates){if(!await stat(join(path,'result.json'))||await stat(join(path,'publication-recovery.json'))&&await stat(join(path,'settled.json')))continue;const resultFile=await ownedFile(join(path,'result.json'),uid,{privateFile:true}),r=completed(parse(resultFile.bytes),path===base?rootAttemptId:path.slice(path.lastIndexOf('/')+9),digest(json(c)),authority);
    if(!r.unknown)continue;need(r.status==='failed'&&r.publicationPending&&uuid(r.backupJobId)&&r.recordSaved===true,'E_PIPELINE_UNFINISHED',true);
    const started=await record(join(path,'started.json'),uid);need(started.attemptId===r.attemptId&&started.configurationSha256===r.configurationSha256&&started.evidenceAuthority===authority,'E_PIPELINE_HISTORY');
    const closes=[];for(const stage of ['backup','outbox','delivery']){if(await stat(join(path,stage+'.started.json'))){const f=await ownedFile(join(path,stage+'.closed.json'),uid,{privateFile:true}),v=parse(f.bytes);need(v.closed===true&&Number.isInteger(v.pid)&&v.pid>0&&v.exitCode===0&&v.signal===null&&v.spawnError===false,'E_PIPELINE_CHILD_UNKNOWN',true);closes.push({stage,sha256:f.sha256});}}
    need(closes.some(s=>s.stage==='outbox'),'E_PIPELINE_UNFINISHED',true);
    const jobId=r.backupJobId,root=ctx.outbox.outboxRoot,status=await record(join(ctx.ops.backupsRoot,'job-'+jobId,'status.json'),uid),b={jobId,operationsConfigSha256:c.operations.configSha256,sourceIdentity:c.sourceIdentity,serviceConfigurationIdentity:c.serviceConfigurationIdentity,backupManifestSha256:status.backupManifestSha256,outboxConfigSha256:c.outbox.configSha256};need(hash(b.backupManifestSha256),'E_PIPELINE_HISTORY');const itemId=digest(JSON.stringify({...b,recipientSpkiSha256:c.recipientSpkiSha256}));need(r.itemId===null||r.itemId===itemId,'E_PIPELINE_HISTORY');const readyFile=await ownedFile(join(root,'item-'+itemId,'ready.json'),uid,{privateFile:true});
    // An unparseable child reply may not supply itemId; derive it only from
    // the operation's fixed manifest and exact binding, never a new backup.
    const ready=parse(readyFile.bytes);readyValue(c,jobId,{closed:true,pid:1,exitCode:0,signal:null,spawnError:false,outputError:null,value:ready});
    const cipher=await ownedFile(join(root,'item-'+ready.itemId,'backup.tzenc'),uid,{privateFile:true,collect:false,limit:c.candidatePolicy.maxCipherBytes});need(cipher.sha256===ready.envelopeSha256&&Number(cipher.before.size)===ready.envelopeBytes,'E_PIPELINE_READY_RESULT',true);
    const lifecycle=await cloudLifecycleContext(c.candidatePolicy.cloudLifecycle,{backupsRoot:ctx.ops.backupsRoot,outboxRoot:root,sourceIdentity:c.sourceIdentity,serviceConfigurationIdentity:c.serviceConfigurationIdentity,recipientSpkiSha256:c.recipientSpkiSha256,operationsConfigSha256:c.operations.configSha256,outboxConfigSha256:c.outbox.configSha256});await restoredVerificationFromReceipt(lifecycle,{jobId,itemId:ready.itemId,ready});
    const intent={format:'tongzhou-backup-publication-recovery-intent-v1',attemptId:r.attemptId,rootAttemptId,configurationSha256:r.configurationSha256,resultSha256:resultFile.sha256,closed:closes,itemId:ready.itemId,cipherSha256:ready.envelopeSha256,backupRepeated:false,childRestarted:false},intentPath=join(path,'publication-recovery-intent.json');
    if(await stat(intentPath))need(JSON.stringify(await record(intentPath,uid))===JSON.stringify(intent),'E_PIPELINE_HISTORY');else{need(await stat(lockPath),'E_PIPELINE_UNFINISHED',true);await publish(intentPath,intent);}
    if(await stat(lockPath)){const lock=await ownedFile(lockPath,uid,{privateFile:true}),v=parse(lock.bytes);need(v.format==='tongzhou-backup-pipeline-lock-v1'&&v.attemptId===r.attemptId&&v.configurationSha256===r.configurationSha256,'E_PIPELINE_LOCK_CHANGED',true);await ctx.fixed();need(same(lock.before,await fs.lstat(lockPath,{bigint:true})),'E_PIPELINE_LOCK_CHANGED',true);await fs.unlink(lockPath);await sync(c.stateRoot);}
    const recovery={format:'tongzhou-backup-publication-recovery-v1',attemptId:r.attemptId,configurationSha256:r.configurationSha256,resultSha256:resultFile.sha256,intentSha256:digest(json(intent)),backupRepeated:false,childRestarted:false};if(await stat(join(path,'publication-recovery.json')))need(JSON.stringify(await record(join(path,'publication-recovery.json'),uid))===JSON.stringify(recovery),'E_PIPELINE_HISTORY');else await publish(join(path,'publication-recovery.json'),recovery);
    if(!await stat(join(path,'settled.json')))await publish(join(path,'settled.json'),{format:'tongzhou-backup-pipeline-settled-v1',attemptId:r.attemptId,configurationSha256:r.configurationSha256,resultSha256:resultFile.sha256,lockReleased:true});
  }
}
/** Read-only installation check. It does not create identity/attempt records,
 * acquire a maintenance lock, or start any of the three stage children.
 */
export async function inspectBackupPipeline(trustedConfig, {bindings} = {}) {
  need(typeof process.getuid === 'function' && constants.O_NOFOLLOW && (process.platform === 'linux' || bindings?.synthetic === true), 'E_PIPELINE_PLATFORM');
  const c = configuration(structuredClone(trustedConfig)), owner = BigInt(bindings?.synthetic === true ? process.getuid() : 0), dirs = await directories(c.stateRoot, BigInt(c.publisherUid), true), ctx = await context(c, owner);
  await ctx.fixed(); const space = await capacity(c, ctx); await recheck(dirs); return {format: 'tongzhou-backup-pipeline-check-v1', status: 'checked', configurationSha256: digest(json(c)), sourceIdentity: c.sourceIdentity, serviceConfigurationIdentity: c.serviceConfigurationIdentity, evidenceAuthority: bindings?.synthetic === true ? 'synthetic-stage-boundaries' : 'native-root-inputs', lockPresent: Boolean(await stat(join(c.stateRoot, '.pipeline.lock'))), backupStarted: false, childStarted: false, modelCalled: false, delivery: 'configured-not-run', capacity: space};
}

/** Configuration and optional synthetic bindings come from the trusted local
 * administrator only. CLI has no test bindings, arbitrary command, clock
 * override, lock-clearing, or admission-opening options.
 */
export async function runBackupPipeline(trustedConfig, {signal, resumeAttemptId, bindings, configurationFile} = {}) {
  need(typeof process.getuid === 'function' && constants.O_NOFOLLOW && (process.platform === 'linux' || bindings?.synthetic === true), 'E_PIPELINE_PLATFORM');
  const c = configuration(structuredClone(trustedConfig)), uid = BigInt(c.publisherUid), owner = BigInt(bindings?.synthetic === true ? process.getuid() : 0), authority = bindings?.synthetic === true ? 'synthetic-stage-boundaries' : 'native-root-inputs', configSha256 = digest(json(c));
  if (resumeAttemptId !== undefined) need(uuid(resumeAttemptId), 'E_PIPELINE_ATTEMPT');
  const dirs = await directories(c.stateRoot, uid, true), ctx = await context(c, owner), lockPath = join(c.stateRoot, '.pipeline.lock');
  if (configurationFile) {absolute(configurationFile.path); need(!overlaps(c.stateRoot, configurationFile.path), 'E_PIPELINE_OVERLAP'); const f = await ownedFile(configurationFile.path, owner, {expected: configurationFile.sha256}); need(JSON.stringify(parse(f.bytes)) === JSON.stringify(trustedConfig), 'E_PIPELINE_CONFIG_CHANGED'); await ctx.include(configurationFile.path, f);}
  if(resumeAttemptId)await reconcileClosedPublication(c,ctx,resumeAttemptId,uid,authority,lockPath);
  need(!await stat(lockPath), 'E_PIPELINE_BUSY'); const names = await fs.readdir(c.stateRoot); need(names.length <= 10001 && names.every(n => n === 'identity.json' || /^attempt-[a-f0-9-]{36}$/.test(n)), 'E_PIPELINE_CATALOG');
  const identity = {format: 'tongzhou-backup-pipeline-identity-v1', configurationSha256: configSha256, evidenceAuthority: authority};
  if (names.includes('identity.json')) need(JSON.stringify(await record(join(c.stateRoot, 'identity.json'), uid)) === JSON.stringify(identity), 'E_PIPELINE_IDENTITY_CHANGED');
  else {need(names.length === 0, 'E_PIPELINE_UNMARKED'); await publish(join(c.stateRoot, 'identity.json'), identity);}
  let original;
  for (const name of names.filter(n => n.startsWith('attempt-'))) {
    const id = name.slice(8); need(uuid(id), 'E_PIPELINE_CATALOG'); const path = join(c.stateRoot, name); await directories(path, uid, true);
    const old = await settledAttempt(path, id, configSha256, authority, uid);
    for (const recovery of (await fs.readdir(path)).filter(n => n.startsWith('publish-'))) {const rid = recovery.slice(8); need(uuid(rid), 'E_PIPELINE_CATALOG'); await directories(join(path, recovery), uid, true); const rr = await settledAttempt(join(path, recovery), rid, configSha256, authority, uid); need(rr.resumedFrom === id && rr.backupJobId === old.backupJobId, 'E_PIPELINE_RESUME_BINDING', true);}
    let resolved = false;
    if (await stat(join(path, 'resolved.json'))) {const link = await record(join(path, 'resolved.json'), uid); fields(link, ['format', 'attemptId', 'resolvedBy', 'configurationSha256'], 'E_PIPELINE_HISTORY'); need(link.format === 'tongzhou-backup-pipeline-resolved-v1' && link.attemptId === id && uuid(link.resolvedBy) && link.configurationSha256 === configSha256, 'E_PIPELINE_HISTORY'); const rr = await settledAttempt(join(path, 'publish-' + link.resolvedBy), link.resolvedBy, configSha256, authority, uid); need(rr.status === 'complete' && !rr.publicationPending && rr.resumedFrom === id && rr.backupJobId === old.backupJobId, 'E_PIPELINE_RESUME_BINDING', true); resolved = true;}
    if (id === resumeAttemptId) {need(!resolved, 'E_PIPELINE_ALREADY_RESOLVED'); original = old;}
    if (old.publicationPending && !resolved && id !== resumeAttemptId) throw new PipelineError('E_PIPELINE_PUBLICATION_PENDING');
  }
  if (resumeAttemptId) need(original?.status === 'failed' && original.publicationPending && uuid(original.backupJobId), 'E_PIPELINE_NOT_RESUMABLE');
  const attemptId = randomUUID(), path = original ? join(c.stateRoot, 'attempt-' + resumeAttemptId, 'publish-' + attemptId) : join(c.stateRoot, 'attempt-' + attemptId), control = new AbortController(), cancel = () => control.abort();
  const result = {format: 'tongzhou-backup-pipeline-result-v1', attemptId, configurationSha256: configSha256, evidenceAuthority: authority, resumedFrom: resumeAttemptId ?? null, status: 'failed', error: null, backupJobId: original?.backupJobId ?? null, itemId: null, publicationPending: Boolean(original), unknown: false, startedAt: new Date().toISOString(), finishedAt: null, childStages: [], delivery: 'not-published', gcmAuthenticated: false, remoteAcknowledged: false, recordSaved: false, settledSaved: false, lockRetained: true};
  await recheck(dirs); let lock; try {lock = await publish(lockPath, {format: 'tongzhou-backup-pipeline-lock-v1', attemptId, configurationSha256: configSha256, pid: process.pid});} catch (e) {if (e.code === 'EEXIST') throw new PipelineError('E_PIPELINE_BUSY'); throw e;} let attemptCreated = false, settled = false, unresolvedChild = false;
  signal?.addEventListener('abort', cancel, {once: true}); if (signal?.aborted) cancel(); const deadline = setTimeout(cancel, c.deadlineMs);
  const phase = async (stage, argument) => {
    if(c.candidatePolicy?.cloudLifecycle&&stage!=='backup'){const space=await inspectCloudLifecycleCapacity(c.candidatePolicy,{phase:stage});need(space.ready,'E_PIPELINE_PHASE_SPACE');}
    need(!control.signal.aborted, 'E_CANCELLED'); await ctx.fixed(); await recheck(dirs); await publish(join(path, stage + '.started.json'), {stage, argument: argument ?? null, configurationSha256: configSha256});
    unresolvedChild = true; const r = await (bindings?.synthetic === true && bindings.runStage ? bindings.runStage(c, ctx, stage, argument, control.signal,{pipelineAttempt:relative(c.stateRoot,path)}) : child(c, ctx, stage, argument, control.signal,relative(c.stateRoot,path))); closed(r);
    await publish(join(path, stage + '.closed.json'), r); unresolvedChild = false; result.childStages.push({stage, exitCode: r.exitCode, signal: r.signal, closed: r.closed, pid: r.pid}); await ctx.fixed();
    if (stage === 'backup' && uuid(r.value?.jobId)) result.backupJobId = r.value.jobId;
    if (r.exitCode !== 0 || r.signal !== null || r.spawnError || r.outputError) throw new PipelineError(knownFailure(stage, r) ? r.value?.error ?? 'E_PIPELINE_CHILD_START' : 'E_PIPELINE_CHILD_UNKNOWN', !knownFailure(stage, r));
    return r;
  };
  try {
    await fs.mkdir(path, {mode: 0o700}); attemptCreated = true; await publish(join(path, 'started.json'), {format: 'tongzhou-backup-pipeline-started-v1', attemptId, configurationSha256: configSha256, evidenceAuthority: authority, resumedFrom: resumeAttemptId ?? null, startedAt: result.startedAt});
    if (!original) {result.capacity = await capacity(c, ctx, control.signal); need(result.capacity.ready, result.capacity.reasons[0]); const r = await phase('backup'); result.backupJobId = backupValue(c, ctx, r); result.publicationPending = true;}
    else {const oldPath = join(c.stateRoot, 'attempt-' + resumeAttemptId), prior = await record(join(oldPath, 'backup.closed.json'), uid); need(backupValue(c, ctx, prior) === original.backupJobId, 'E_PIPELINE_RESUME_BINDING', true);}
    const ready = readyValue(c, result.backupJobId, await phase('outbox', result.backupJobId)); result.itemId = ready.itemId;
    deliveryValue(c, ready, await phase('delivery', ready.itemId)); need(!control.signal.aborted, 'E_CANCELLED');
    if(c.candidatePolicy)await registerBackupCopy(c.candidatePolicy,{itemId:ready.itemId});
    await ctx.fixed(); await recheck(dirs); result.status = 'complete'; result.publicationPending = false; result.delivery = 'awaiting-retrieval';
  } catch (e) {result.error = errorCode(e); result.unknown = Boolean(e.unknown || unresolvedChild);}
  finally {clearTimeout(deadline); signal?.removeEventListener('abort', cancel);}
  result.finishedAt = new Date().toISOString();
  let resultSha256;
  try {
    need(attemptCreated, 'E_PIPELINE_ATTEMPT_CREATE', true); await ctx.fixed(); await recheck(dirs); const intended = {...result, recordSaved: true}; resultSha256 = digest(json(intended));
    await publish(join(path, 'result.json'), intended); result.recordSaved = true;
    settled = !result.unknown;
  } catch (e) {result.error = errorCode(e); result.status = 'failed'; result.unknown = true; settled = false;}
  if (settled) try {
    const current = await ownedFile(lockPath, uid, {privateFile: true}); need(same(lock.before, current.before) && current.bytes.equals(lock.bytes), 'E_PIPELINE_LOCK_CHANGED', true); await recheck(dirs); await fs.unlink(lockPath); await sync(c.stateRoot); result.lockRetained = false;
    await publish(join(path, 'settled.json'), {format: 'tongzhou-backup-pipeline-settled-v1', attemptId, configurationSha256: configSha256, resultSha256, lockReleased: true}); result.settledSaved = true;
    if (result.status === 'complete' && original) await publish(join(c.stateRoot, 'attempt-' + resumeAttemptId, 'resolved.json'), {format: 'tongzhou-backup-pipeline-resolved-v1', attemptId: resumeAttemptId, resolvedBy: attemptId, configurationSha256: configSha256});
  } catch (e) {result.error = errorCode(e); result.status = 'failed'; result.unknown = true;}
  return result;
}

// Installation inspection is not permission to run a backup. A capacity
// refusal or existing lock must nevertheless be visible in the exit status;
// callers must not mistake "the configuration was inspected" for a pass.
export function backupPipelineCheckExitCode(result) {
  return result?.format === 'tongzhou-backup-pipeline-check-v1' && result.status === 'checked' &&
    result.childStarted === false && result.backupStarted === false &&
    result.lockPresent === false && result.capacity?.ready === true ? 0 : 1;
}

export async function backupPipelineCli(argv, emit = value => process.stdout.write(JSON.stringify(value) + '\n')) {
  const controller = new AbortController(), stop = () => controller.abort(); process.on('SIGTERM', stop); process.on('SIGINT', stop);
  try {
    const keys = ['run', 'check'].includes(argv[0]) ? ['--config'] : argv[0] === 'publish' ? ['--config', '--attempt-id'] : []; need(keys.length && argv.length === keys.length * 2 + 1, 'E_PIPELINE_CLI'); const args = {};
    for (let i = 1; i < argv.length; i += 2) {need(keys.includes(argv[i]) && !Object.hasOwn(args, argv[i]), 'E_PIPELINE_CLI'); args[argv[i]] = argv[i + 1];} absolute(args['--config']);
    const config = await ownedFile(args['--config'], 0n);
    if (argv[0] === 'check') {const result = await inspectBackupPipeline(parse(config.bytes)); need(same(config.before, await fs.lstat(args['--config'], {bigint: true})), 'E_PIPELINE_CONFIG_CHANGED'); emit(result); return backupPipelineCheckExitCode(result);}
    const result = await runBackupPipeline(parse(config.bytes), {signal: controller.signal, resumeAttemptId: args['--attempt-id'], configurationFile: {path: args['--config'], sha256: config.sha256}}); emit(result); return result.status === 'complete' && result.recordSaved && result.settledSaved && !result.lockRetained ? 0 : 1;
  } catch (e) {emit({format: 'tongzhou-backup-pipeline-error-v1', status: 'failed', error: errorCode(e)}); return 1;}
  finally {process.removeListener('SIGTERM', stop); process.removeListener('SIGINT', stop);}
}
if (process.argv[1] && resolve(process.argv[1]) === SELF) {process.exitCode = 1; backupPipelineCli(process.argv.slice(2)).then(code => {process.exitCode = code;}).catch(() => {process.exitCode = 1;});}
