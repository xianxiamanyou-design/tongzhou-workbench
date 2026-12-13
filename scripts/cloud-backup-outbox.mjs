/** Trusted POSIX encrypted outbox preparation. No network, service commands,
 * private recipient keys, plaintext archive files, retries or source mutation.
 * Explicit candidate lifecycle may release the exactly proven recovery tree.
 * Historical Ops/Profile/Gated schemas are read-only fixed formats below.
 */
import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {createHash, createPublicKey, randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {dirname, isAbsolute, join, relative, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import * as envelope from './cloud-backup-envelope.mjs';
import {createProtectedMaintenanceSourceVerifier} from './cloud-maintenance-source.mjs';
import {parseCloudBackupLifecycle,cloudLifecycleContext,releaseVerifiedRecovery,restoredVerificationFromReceipt,assertRecoveryLifecycleSettled} from './cloud-backup-lifecycle.mjs';

/** @typedef {{format:'tongzhou-encrypted-backup-outbox-v1', operationsConfigPath:string, operationsConfigSha256:string,
 * expectedSourceIdentity:string, expectedServiceConfigurationIdentity:string, recipientPublicKeyPath:string,
 * recipientPublicKeySha256:string, recipientSpkiSha256:string, outboxRoot:string, maxJobBytes:number,
 * maxStoredBytes:number, minFreeBytes:number, archiveHelperSha256:string}} OutboxConfig */
const HELPER = fileURLToPath(new URL('./cloud-backup-archive.py', import.meta.url));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const sha = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const uuid = x => typeof x === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(x);
class OutboxError extends Error {constructor(code) {super(code); this.code = code;}}
const need = (v, c) => {if (!v) throw new OutboxError(c);};
const abort = signal => need(!signal?.aborted, 'E_CANCELLED');
const keys = ['dev', 'ino', 'size', 'mode', 'uid', 'nlink', 'mtimeNs', 'ctimeNs'];
const same = (a, b) => keys.every(k => a[k] === b[k]);
const inode = (a, b) => a.dev === b.dev && a.ino === b.ino;
const metadata = s => Object.fromEntries(keys.map(k => [k, String(s[k])]));
const fields = (v, required, optional = []) => need(v && typeof v === 'object' && !Array.isArray(v) && required.every(k => Object.hasOwn(v, k)) && Object.keys(v).every(k => required.includes(k) || optional.includes(k)), 'E_FIELDS');
const absolute = p => need(typeof p === 'string' && p.length <= 4096 && isAbsolute(p) && resolve(p) === p && !/[\\\x00-\x1f\x7f]/.test(p), 'E_PATH');
const below = (a, b) => {const p = relative(a, b); return !p || p !== '..' && !p.startsWith('../') && !isAbsolute(p);};
const overlap = (a, b) => below(a, b) || below(b, a);
const positive = v => Number.isSafeInteger(v) && v > 0;
const json = bytes => {try {return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));} catch {throw new OutboxError('E_JSON');}};
async function exists(p) {try {return await fs.lstat(p, {bigint: true});} catch (e) {if (e.code === 'ENOENT') return null; throw e;}}
async function directory(p, uid, privateLeaf = false, immutable = false) {
  absolute(p); let leaf;
  for (let at = p;; at = dirname(at)) {
    const s = await fs.lstat(at, {bigint: true});
    need(s.isDirectory() && !s.isSymbolicLink() && (s.uid === 0n || s.uid === BigInt(uid)) && (!(s.mode & 0o022n) || !immutable && s.uid === 0n && Boolean(s.mode & 0o1000n)), 'E_DIRECTORY');
    if (at === p) {leaf = s; if (privateLeaf) need(s.uid === BigInt(uid) && (s.mode & 0o7777n) === 0o700n, 'E_PRIVATE_DIRECTORY');}
    if (dirname(at) === at) break;
  } return leaf;
}
async function file(p, uid, limit, immutable = false, collect = false) {
  await directory(dirname(p), uid, !immutable, immutable); const s = await fs.lstat(p, {bigint: true});
  need(s.isFile() && !s.isSymbolicLink() && s.nlink === 1n && s.uid === BigInt(uid) && s.size <= BigInt(limit) && (immutable ? !(s.mode & 0o022n) : (s.mode & 0o7777n) === 0o600n), 'E_FILE');
  const h = await fs.open(p, constants.O_RDONLY | constants.O_NOFOLLOW), digest = createHash('sha256'), chunks = []; let count = 0;
  try {
    need(same(s, await h.stat({bigint: true})), 'E_FILE_CHANGED'); const buf = Buffer.alloc(65536);
    for (;;) {const r = await h.read(buf, 0, buf.length, null); if (!r.bytesRead) break; count += r.bytesRead; need(count <= limit, 'E_SIZE'); const b = buf.subarray(0, r.bytesRead); digest.update(b); if (collect) chunks.push(Buffer.from(b));}
    need(BigInt(count) === s.size && same(s, await h.stat({bigint: true})) && same(s, await fs.lstat(p, {bigint: true})), 'E_FILE_CHANGED');
    return {sha256: digest.digest('hex'), identity: metadata(s), bytes: collect ? Buffer.concat(chunks) : undefined};
  } finally {await h.close();}
}
async function pinned(p, expected, owner, limit = 32768, collect = true) {const f = await file(p, owner, limit, true, collect); need(!expected || f.sha256 === expected, 'E_PIN_CHANGED'); return f;}
function config(raw) {
  fields(raw, ['format', 'operationsConfigPath', 'operationsConfigSha256', 'expectedSourceIdentity', 'expectedServiceConfigurationIdentity', 'recipientPublicKeyPath', 'recipientPublicKeySha256', 'recipientSpkiSha256', 'outboxRoot', 'maxJobBytes', 'maxStoredBytes', 'minFreeBytes', 'archiveHelperSha256'],['cloudLifecycle']);
  if(raw.cloudLifecycle!==undefined)parseCloudBackupLifecycle(raw.cloudLifecycle);
  need(raw.format === 'tongzhou-encrypted-backup-outbox-v1' && ['operationsConfigSha256', 'expectedSourceIdentity', 'expectedServiceConfigurationIdentity', 'recipientPublicKeySha256', 'recipientSpkiSha256', 'archiveHelperSha256'].every(k => sha(raw[k])), 'E_CONFIG');
  ['operationsConfigPath', 'recipientPublicKeyPath', 'outboxRoot'].forEach(k => absolute(raw[k])); need([raw.maxJobBytes, raw.maxStoredBytes, raw.minFreeBytes].every(positive) && raw.maxStoredBytes >= raw.maxJobBytes && raw.maxJobBytes <= envelope.MAX_PLAINTEXT_BYTES, 'E_BUDGET'); return raw;
}
function operations(raw) {
  const active = raw?.format === 'tongzhou-backup-operations-v2';
  fields(raw, ['format', 'profilePath', 'profileSha256', 'serviceConfigurationIdentity', 'dataRoot', 'operationsRoot', 'backupsRoot', 'purpose', 'maintenanceWindow', 'budget', ...(active ? ['coordinatorPath', 'coordinatorSha256', 'gatedConfigPath', 'gatedConfigSha256'] : [])], ['retainSuccessful', 'maintenanceSource']);
  need(raw.format === `tongzhou-backup-operations-v${active ? 2 : 1}` && sha(raw.profileSha256) && sha(raw.serviceConfigurationIdentity) && ['daily-backup', 'synthetic-validation'].includes(raw.purpose), 'E_OPERATIONS_CONFIG');
  ['profilePath', 'dataRoot', 'operationsRoot', 'backupsRoot', ...(active ? ['coordinatorPath', 'gatedConfigPath'] : [])].forEach(k => absolute(raw[k]));
  fields(raw.maintenanceWindow, ['approved', 'mode', 'timezone', 'durationMinutes'], ['start']);
  need(raw.maintenanceWindow.approved === true && raw.maintenanceWindow.mode === (active ? 'active-gated' : 'inactive-only') && raw.maintenanceWindow.timezone === 'Asia/Shanghai' && typeof (raw.maintenanceWindow.start ?? '03:30') === 'string' && /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/.test(raw.maintenanceWindow.start ?? '03:30') && positive(raw.maintenanceWindow.durationMinutes) && raw.maintenanceWindow.durationMinutes <= 30, 'E_OPERATIONS_CONFIG');
  fields(raw.budget, ['maxStoredBytes', 'maxJobBytes', 'minimumFreeBytes']); need(Object.values(raw.budget).every(positive) && raw.budget.maxStoredBytes >= raw.budget.maxJobBytes && raw.budget.maxJobBytes > 16 * 1024 ** 2 && raw.budget.minimumFreeBytes >= 1024 ** 2 && positive(raw.retainSuccessful ?? 7) && (raw.retainSuccessful ?? 7) <= 100, 'E_OPERATIONS_CONFIG');
  if (raw.maintenanceSource !== undefined) {const m=raw.maintenanceSource; fields(m,['format','workingDirectory','publicSourceManifestPath','publicSourceManifestSha256']); need(m.format==='tongzhou-backup-maintenance-source-v1' && sha(m.publicSourceManifestSha256),'E_OPERATIONS_CONFIG'); absolute(m.workingDirectory); absolute(m.publicSourceManifestPath); need(!overlap(m.workingDirectory,m.publicSourceManifestPath),'E_OVERLAP');}
  if (active) need(sha(raw.coordinatorSha256) && sha(raw.gatedConfigSha256) && raw.coordinatorPath.endsWith('/scripts/cloud-gated-backup.ts') && raw.gatedConfigPath.endsWith('.json'), 'E_OPERATIONS_CONFIG'); return {raw, active};
}
function profile(raw) {
  const pkeys = ['format', 'unit', 'serviceUser', 'serviceUid', 'workingDirectory', 'dataRoot', 'nodePath', 'nodeSha256', 'publicSourceManifestPath', 'publicSourceManifestSha256', 'unitFiles', 'port', 'publicOrigin', 'serviceMode', 'trustedProxyIps', 'startStopPrivilege']; fields(raw, pkeys,['expectedDatabaseSchemaVersion']);
  need(raw.format === 'tongzhou-systemd-backup-v1' && typeof raw.unit === 'string' && typeof raw.serviceUser === 'string' && /^tongzhou-[a-z0-9][a-z0-9-]{0,80}\.service$/.test(raw.unit) && /^[a-z_][a-z0-9_-]{0,31}$/.test(raw.serviceUser) && positive(raw.serviceUid) && raw.serviceUid <= 4294967294, 'E_PROFILE');
  ['workingDirectory', 'dataRoot', 'nodePath', 'publicSourceManifestPath'].forEach(k => absolute(raw[k])); need(!overlap(raw.workingDirectory, raw.dataRoot) && !below(raw.dataRoot, raw.nodePath) && !below(raw.dataRoot, raw.publicSourceManifestPath) && sha(raw.nodeSha256) && sha(raw.publicSourceManifestSha256), 'E_PROFILE');
  need(Array.isArray(raw.unitFiles) && raw.unitFiles.length > 0 && raw.unitFiles.length <= 32, 'E_PROFILE'); const units = new Set();
  for (const u of raw.unitFiles) {fields(u, ['path', 'sha256']); absolute(u.path); need(sha(u.sha256) && !units.has(u.path) && (u.path === `/etc/systemd/system/${raw.unit}` || u.path.startsWith(`/etc/systemd/system/${raw.unit}.d/`) && /^[A-Za-z0-9_-]+\.conf$/.test(relative(`/etc/systemd/system/${raw.unit}.d`, u.path))), 'E_PROFILE'); units.add(u.path);}
  need(units.has(`/etc/systemd/system/${raw.unit}`) && Number.isInteger(raw.port) && raw.port >= 1024 && raw.port <= 65535 && raw.serviceMode === 'friends' && ['direct', 'sudo-n'].includes(raw.startStopPrivilege), 'E_PROFILE');
  need(typeof raw.publicOrigin === 'string', 'E_PROFILE'); let origin; try {origin = new URL(raw.publicOrigin);} catch {throw new OutboxError('E_PROFILE');} need(origin.protocol === 'https:' && !origin.username && !origin.password && origin.origin === raw.publicOrigin && origin.pathname === '/' && !origin.search && !origin.hash, 'E_PROFILE');
  need(Array.isArray(raw.trustedProxyIps) && raw.trustedProxyIps.length > 0 && raw.trustedProxyIps.length <= 2 && new Set(raw.trustedProxyIps).size === raw.trustedProxyIps.length && raw.trustedProxyIps.every(ip => ['127.0.0.1', '::1'].includes(ip)), 'E_PROFILE');
  if(Object.hasOwn(raw,'expectedDatabaseSchemaVersion'))need(raw.expectedDatabaseSchemaVersion===21||raw.expectedDatabaseSchemaVersion===22||raw.expectedDatabaseSchemaVersion===23,'E_PROFILE_DATABASE_SCHEMA');
  const p = {...Object.fromEntries(pkeys.map(k => [k, raw[k]])),...(Object.hasOwn(raw,'expectedDatabaseSchemaVersion')?{expectedDatabaseSchemaVersion:raw.expectedDatabaseSchemaVersion}:{})};
  // Exactly cloud-systemd-backup.ts createSystemdBackupAdapter line 435.
  return {p, cid: hash(JSON.stringify({...p, unitFiles: [...p.unitFiles].sort((a, b) => a.path.localeCompare(b.path)), trustedProxyIps: [...p.trustedProxyIps].sort()})), sid: hash(JSON.stringify([p.nodePath, p.nodeSha256, p.workingDirectory, p.publicSourceManifestSha256]))};
}
function allowed(p) {
  const imported = s => s.length > 0 && s.length <= 400 && s.split('/').every(x => x && x !== '.' && x !== '..' && !x.startsWith('.') && !/[\x00-\x1f\x7f\\]/.test(x));
  if (p === 'data/workbench.sqlite' || p === 'data/upstream-updates.json' || /^social-attachments\/[0-9a-f-]{36}\/(?:original|preview)$/.test(p) || /^handoffs\/[0-9a-f-]{36}\/task\.md$/.test(p) || /^browser-evidence\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.png$/.test(p) || /^exports\/(?:todo|document)-[A-Za-z0-9-]+\/delivery\/(?:evidence\.json|evidence\/[0-9a-f-]{36}\.png)$/.test(p)) return true;
  if (/^artifacts\/[0-9a-f-]{36}\/(?:document\.md|README\.md|package\.json|(?:src|tests)\/[a-zA-Z0-9_./-]+\.(?:js|mjs|json|md))$/.test(p) || /^exports\/(?:todo|document)-[A-Za-z0-9-]+\/(?:delivery\/summary\.md|document\.md|README\.md|package\.json|(?:src|tests)\/[a-zA-Z0-9_./-]+\.(?:js|mjs|json|md))$/.test(p)) return true;
  const m = /^(?:imports|artifacts)\/([0-9a-f-]{36})\/(.+)$/.exec(p), e = /^exports\/project-[A-Za-z0-9-]+\/(.+)$/.exec(p); return Boolean(m && imported(m[2]) || e && (e[1] === 'delivery/summary.md' || imported(e[1])));
}
async function inventory(root, uid, maxBytes, verification = false) {
  const directories = {}, files = new Map(); let count = 0, total = 0;
  const walk = async (p, prefix) => {
    need(++count <= 100000, 'E_INVENTORY_LIMIT'); const s = await directory(p, uid, true); directories[prefix] = metadata(s);
    const names = (await fs.readdir(p)).sort();
    for (const name of names) {need(++count <= 100000 && name && name !== '.' && name !== '..' && !/[\\\x00-\x1f\x7f]/.test(name), 'E_INVENTORY_LIMIT'); const key = prefix ? prefix + '/' + name : name, at = join(p, name), st = await fs.lstat(at, {bigint: true});
      if (st.isDirectory()) await walk(at, key);
      else {need((!verification && key === 'manifest.json' || allowed(key) || verification && ['data/workbench.sqlite-wal', 'data/workbench.sqlite-shm'].includes(key) && st.size === 0n), 'E_BACKUP_SCOPE'); const f = await file(at, uid, maxBytes); total += Number(st.size); need(total <= maxBytes, 'E_JOB_BUDGET'); files.set(key, f);}
    } need(same(s, await fs.lstat(p, {bigint: true})), 'E_DIRECTORY_CHANGED');
  }; await walk(root, ''); return {root, directories, files, total};
}
async function manifest(inv, uid) {
  const f = await file(join(inv.root, 'manifest.json'), uid, 4 * 1024 ** 2, false, true), m = json(f.bytes); fields(m, ['version', 'createdAt', 'files']);
  need([14,15].includes(m.version) && typeof m.createdAt === 'string' && Number.isFinite(Date.parse(m.createdAt)) && Array.isArray(m.files) && m.files.length > 0 && m.files.length <= 100000, 'E_MANIFEST'); const selected = new Set(['manifest.json']);
  for (const entry of m.files) {fields(entry, ['path', 'hash']); need(typeof entry.path === 'string' && allowed(entry.path) && sha(entry.hash) && !selected.has(entry.path) && inv.files.get(entry.path)?.sha256 === entry.hash, 'E_MANIFEST'); selected.add(entry.path);}
  need(selected.has('data/workbench.sqlite') && inv.files.size === selected.size && [...inv.files.keys()].every(k => selected.has(k)), 'E_BACKUP_CHANGED'); return f.sha256;
}
async function coldIdentity(inv,expectedDatabaseSchemaVersion=21) {
  need(expectedDatabaseSchemaVersion===21||expectedDatabaseSchemaVersion===22||expectedDatabaseSchemaVersion===23,'E_VERIFICATION_DATABASE');
  // Exact pure coldBackupInputIdentity selected-file/hash algorithm; strengthen
  // it with the full private tree inventory, schema and attachment binding.
  const files = new Map([...inv.files].filter(([p]) => !p.startsWith('social-attachments/') && !['data/workbench.sqlite-wal', 'data/workbench.sqlite-shm'].includes(p)));
  const dbFile = join(inv.root, 'data/workbench.sqlite'), s = await fs.lstat(dbFile, {bigint: true}); const db = new DatabaseSync(dbFile, {readOnly: true});
  try {
    db.exec('PRAGMA query_only=ON'); need(db.prepare('PRAGMA user_version').get().user_version === expectedDatabaseSchemaVersion && db.prepare('PRAGMA quick_check(1)').get().quick_check === 'ok', 'E_VERIFICATION_DATABASE');
    for (const a of db.prepare("SELECT json_extract(body,'$.id') AS id,json_extract(body,'$.size') AS size,json_extract(body,'$.hash') AS hash,json_extract(body,'$.previewSize') AS previewSize,json_extract(body,'$.previewHash') AS previewHash FROM objects WHERE kind='social_attachment' AND json_extract(body,'$.state')='bound'").all()) {
      need(/^[0-9a-f-]{36}$/.test(a.id) && Number.isSafeInteger(a.size) && a.size >= 0 && sha(a.hash) && (a.previewHash === null || sha(a.previewHash) && Number.isSafeInteger(a.previewSize) && a.previewSize >= 0), 'E_ATTACHMENT_REFERENCE');
      for (const [part, size, digest] of [['original', a.size, a.hash], ...(a.previewHash ? [['preview', a.previewSize, a.previewHash]] : [])]) {const p = `social-attachments/${a.id}/${part}`, f = inv.files.get(p); need(f && f.sha256 === digest && f.identity.size === String(size), 'E_ATTACHMENT_REFERENCE'); files.set(p, f);}
    }
    need(same(s, await fs.lstat(dbFile, {bigint: true})), 'E_VERIFICATION_CHANGED');
  } finally {db.close();}
  need(files.size === [...inv.files.keys()].filter(p => !['data/workbench.sqlite-wal', 'data/workbench.sqlite-shm'].includes(p)).length, 'E_VERIFICATION_SCOPE'); const digest = createHash('sha256');
  for (const p of [...files.keys()].sort()) {const f = files.get(p); digest.update(JSON.stringify([p, f.identity.size, f.sha256]) + '\n');} return digest.digest('hex');
}
const coreKeys = ['format', 'jobId', 'status', 'configurationIdentity', 'dataRootHash', 'initialState', 'stopCalled', 'startCalled', 'backupCompleted', 'verificationCompleted', 'serviceRecovery', 'operationError', 'serviceRecoveryError', 'cleanupError', 'receiptError', 'receiptSaved', 'lockRetained', 'stages', 'linuxAdapterVerified'];
const statusKeys = ['format', 'status', 'jobId', 'configurationIdentity', 'serviceConfigurationIdentity', 'sourceIdentity', 'dataRootHash', 'error', 'coreError', 'statusSaved', 'alertSaved', 'lockRetained', 'backupVerified', 'verificationVerified', 'storedBytes', 'reservedBytes', 'freeBytes', 'retentionCandidates', 'deletionEnabled'];
function verifiedCore(c, cid, dataHash, active) {
  fields(c, coreKeys); need(c.format === 'tongzhou-cold-backup-v1' && c.status === 'complete' && uuid(c.jobId) && c.configurationIdentity === cid && c.dataRootHash === dataHash && c.initialState === (active ? 'active' : 'inactive') && c.stopCalled === active && c.startCalled === active && c.backupCompleted === true && c.verificationCompleted === true && c.serviceRecovery === (active ? 'restored' : 'not-required') && c.receiptSaved === true && c.lockRetained === false && ['operationError', 'serviceRecoveryError', 'cleanupError', 'receiptError'].every(k => c[k] === null) && c.linuxAdapterVerified === false && Array.isArray(c.stages) && c.stages.every(v => typeof v === 'string'), 'E_CORE_NOT_VERIFIED');
}
async function history(c, ops, prof, jobId, uid, owner, lifecycle) {
  const o = ops.raw, active = ops.active, version = active ? 2 : 1, dataHash = hash(o.dataRoot), base = {configurationIdentity: c.operationsConfigSha256, serviceConfigurationIdentity: prof.cid, sourceIdentity: prof.sid, dataRootHash: dataHash, profileSha256: o.profileSha256, ...(active ? {coordinatorSha256: o.coordinatorSha256, gatedConfigSha256: o.gatedConfigSha256} : {})};
  for (const p of [o.dataRoot, o.operationsRoot, o.backupsRoot]) await directory(p, uid, true);
  need(!await exists(join(o.operationsRoot, '.run.lock')) && !await exists(join(o.dataRoot, '.tongzhou-cold-backup.lock')), 'E_HISTORY_LOCKED');
  const names = await fs.readdir(o.operationsRoot); need(names.length <= 100000 && names.every(n => ['identity.json', 'alerts'].includes(n)), 'E_OPERATIONS_UNKNOWN');
  const receipts = []; const read = async (p, limit = 32768) => {const f = await file(p, uid, limit, false, true); receipts.push({path: p, identity: f.identity, sha256: f.sha256}); return {...f, raw: json(f.bytes)};};
  const identity = (await read(join(o.operationsRoot, 'identity.json'))).raw; fields(identity, ['format', ...Object.keys(base)]); need(identity.format === `tongzhou-backup-operations-identity-v${version}` && Object.keys(base).every(k => identity[k] === base[k]), 'E_OPERATIONS_IDENTITY');
  if (names.includes('alerts')) {const alerts = join(o.operationsRoot, 'alerts'); await directory(alerts, uid, true); const catalog = await fs.readdir(alerts); need(catalog.length <= 100000, 'E_ALERT_CATALOG'); for (const n of catalog) {need(/^alert-[a-f0-9-]{36}\.json$/.test(n), 'E_ALERT_CATALOG'); const a = (await read(join(alerts, n))).raw; fields(a, ['format', 'at', 'jobId', 'configurationIdentity', 'error', 'coreError', 'statusSaved', 'lockRetained']); need(a.format === 'tongzhou-backup-alert-v1', 'E_ALERT_CATALOG'); need(!(a.configurationIdentity === base.configurationIdentity && a.jobId === jobId), 'E_JOB_FAILURE_ALERT');}}
  const root = join(o.backupsRoot, `job-${jobId}`); await directory(root, uid, true);
  if(lifecycle){const status=json((await file(join(root,'status.json'),uid,4*1024**2,false,true)).bytes),b={jobId,operationsConfigSha256:c.operationsConfigSha256,sourceIdentity:prof.sid,serviceConfigurationIdentity:prof.cid,backupManifestSha256:status.backupManifestSha256,outboxConfigSha256:lifecycle.outboxConfigSha256};await assertRecoveryLifecycleSettled(lifecycle,hash(JSON.stringify({...b,recipientSpkiSha256:c.recipientSpkiSha256})));}
  const children = (await fs.readdir(root)).sort(); need(JSON.stringify(children) === JSON.stringify(['backup', 'core-receipt.json', 'job.json', 'started.json', 'status.json', ...(lifecycle&&!children.includes('verification')?[]:['verification'])]), 'E_JOB_CONTENT');
  const marker = (await read(join(root, 'job.json'))).raw; fields(marker, ['format', ...Object.keys(base), 'jobId', 'attemptId', 'createdAt', 'purpose']); need(marker.format === `tongzhou-backup-job-v${version}` && marker.jobId === jobId && uuid(marker.attemptId) && typeof marker.createdAt === 'string' && Number.isFinite(Date.parse(marker.createdAt)) && marker.purpose === o.purpose && Object.keys(base).every(k => marker[k] === base[k]), 'E_JOB_IDENTITY');
  const extra = active ? ['gatedJobId', 'gatedReceiptSha256', 'gateRecovery'] : [], started = (await read(join(root, 'started.json'))).raw;
  fields(started, [...statusKeys, ...extra]); need(started.format === `tongzhou-backup-operation-v${version}` && started.jobId === jobId && started.configurationIdentity === base.configurationIdentity && started.sourceIdentity === prof.sid && started.serviceConfigurationIdentity === prof.cid && started.dataRootHash === dataHash && started.status === 'failed' && started.error === 'E_JOB_NOT_TERMINAL' && started.statusSaved === false && started.backupVerified === false && started.verificationVerified === false, 'E_STARTED_RECEIPT');
  const s = (await read(join(root, 'status.json'), 4 * 1024 ** 2)).raw; fields(s, [...statusKeys, ...extra, 'coreReceiptSha256', 'backupManifestSha256', 'verificationIdentity']);
  need(s.format === `tongzhou-backup-operation-v${version}` && s.status === 'complete' && s.jobId === jobId && s.configurationIdentity === base.configurationIdentity && s.serviceConfigurationIdentity === prof.cid && s.sourceIdentity === prof.sid && s.dataRootHash === dataHash && s.statusSaved === true && s.alertSaved === false && s.lockRetained === false && s.backupVerified === true && s.verificationVerified === true && s.error === null && s.coreError === null && s.deletionEnabled === false && ['coreReceiptSha256', 'backupManifestSha256', 'verificationIdentity'].every(k => sha(s[k])) && ['storedBytes', 'reservedBytes', 'freeBytes'].every(k => typeof s[k] === 'string' && /^\d+$/.test(s[k])) && Array.isArray(s.retentionCandidates) && s.retentionCandidates.every(uuid), 'E_JOB_NOT_VERIFIED');
  const cf = await read(join(root, 'core-receipt.json')); need(cf.sha256 === s.coreReceiptSha256, 'E_CORE_CHANGED'); verifiedCore(cf.raw, prof.cid, dataHash, active);
  let managementRoot;
  if (active) {
    // Hash historical coordinator as inert bytes only. Never import/execute it.
    need(o.coordinatorPath === join(prof.p.workingDirectory, 'scripts/cloud-gated-backup.ts'), 'E_COORDINATOR_PATH'); await pinned(o.coordinatorPath, o.coordinatorSha256, owner, 1024 ** 2, false);
    const g = json((await pinned(o.gatedConfigPath, o.gatedConfigSha256, owner)).bytes); fields(g, ['format', 'profilePath', 'profileSha256', 'serviceConfigurationIdentity', 'serviceSourceIdentity', 'admissionConfigPath', 'admissionConfigSha256', 'routeProfilePath', 'routeProfileSha256', 'dataRoot', 'managementRoot', 'drainTimeoutMs']);
    ['profilePath', 'admissionConfigPath', 'routeProfilePath', 'dataRoot', 'managementRoot'].forEach(k => absolute(g[k])); need(g.format === 'tongzhou-gated-backup-v1' && g.profilePath === o.profilePath && g.profileSha256 === o.profileSha256 && g.dataRoot === o.dataRoot && g.serviceConfigurationIdentity === prof.cid && g.serviceSourceIdentity === prof.sid && sha(g.admissionConfigSha256) && sha(g.routeProfileSha256) && Number.isSafeInteger(g.drainTimeoutMs) && g.drainTimeoutMs >= 100 && g.drainTimeoutMs <= 300000, 'E_GATED_CONFIG');
    managementRoot = g.managementRoot; await directory(managementRoot, uid, true); const catalog = await fs.readdir(managementRoot); need(catalog.length <= 100000 && catalog.every(n => n === 'identity.json' || /^(?:owner|intent|result|drain|cold|emergency)-[a-f0-9-]{36}\.json$/.test(n)), 'E_GATED_HISTORY_UNKNOWN'); for (const n of catalog.sort()) {const p = join(managementRoot, n), s = await fs.lstat(p, {bigint: true}); need(s.isFile() && !s.isSymbolicLink() && s.nlink === 1n && s.uid === BigInt(uid) && (s.mode & 0o7777n) === 0o600n, 'E_GATED_HISTORY_UNKNOWN'); receipts.push({path: p, identity: metadata(s)});}
    need(![o.dataRoot, o.operationsRoot, o.backupsRoot, prof.p.workingDirectory, c.outboxRoot].some(p => overlap(p, managementRoot)), 'E_OVERLAP');
    const gi = (await read(join(managementRoot, 'identity.json'))).raw, expected = {format: 'tongzhou-gated-management-v1', configurationIdentity: o.gatedConfigSha256, serviceConfigurationIdentity: prof.cid, serviceSourceIdentity: prof.sid, admissionConfigurationIdentity: g.admissionConfigSha256, routeProfileIdentity: g.routeProfileSha256, dataRootHash: dataHash}; fields(gi, Object.keys(expected)); need(Object.keys(expected).every(k => gi[k] === expected[k]), 'E_GATED_IDENTITY');
    need(uuid(s.gatedJobId) && sha(s.gatedReceiptSha256) && s.gateRecovery === 'reopened', 'E_GATED_RECEIPT'); const gf = await read(join(managementRoot, `result-${s.gatedJobId}.json`)), r = gf.raw; fields(r, ['format', 'action', 'jobId', 'status', 'configurationIdentity', 'gateInstanceId', 'attemptId', 'originalInstanceId', 'finalInstanceId', 'gateRecovery', 'gateState', 'emergencyAttemptId', 'emergencyError', 'error', 'gateError', 'core', 'receiptSaved', 'lockRetained']);
    need(gf.sha256 === s.gatedReceiptSha256 && r.format === 'tongzhou-gated-backup-result-v1' && r.action === 'run' && r.jobId === s.gatedJobId && r.status === 'complete' && r.configurationIdentity === o.gatedConfigSha256 && uuid(r.gateInstanceId) && uuid(r.attemptId) && typeof r.originalInstanceId === 'string' && r.originalInstanceId.length > 0 && typeof r.finalInstanceId === 'string' && r.finalInstanceId.length > 0 && r.originalInstanceId !== r.finalInstanceId && r.gateRecovery === 'reopened' && r.gateState === null && ['emergencyAttemptId', 'emergencyError', 'error', 'gateError'].every(k => r[k] === null) && r.receiptSaved === true && r.lockRetained === false && JSON.stringify(r.core) === JSON.stringify(cf.raw), 'E_GATED_RECEIPT');
  }
  const backup = await inventory(join(root, 'backup'), uid, c.maxJobBytes); need(await manifest(backup, uid) === s.backupManifestSha256, 'E_MANIFEST_CHANGED');
  // Validate the source DB too; a mismatched backup/verification pair cannot
  // borrow the other one's bound schema through otherwise valid hashes.
  const backupDatabase=new DatabaseSync(join(backup.root,'data/workbench.sqlite'),{readOnly:true});try{need(backupDatabase.prepare('PRAGMA user_version').get().user_version===(prof.p.expectedDatabaseSchemaVersion??21)&&backupDatabase.prepare('PRAGMA quick_check(1)').get().quick_check==='ok','E_VERIFICATION_DATABASE');}finally{backupDatabase.close();}
  const lifecycleBinding={jobId,operationsConfigSha256:c.operationsConfigSha256,sourceIdentity:prof.sid,serviceConfigurationIdentity:prof.cid,backupManifestSha256:s.backupManifestSha256,outboxConfigSha256:lifecycle?.outboxConfigSha256},lifecycleItem=lifecycle?hash(JSON.stringify({...lifecycleBinding,recipientSpkiSha256:c.recipientSpkiSha256})):null;
  if(lifecycle)await assertRecoveryLifecycleSettled(lifecycle,lifecycleItem);
  const verification=lifecycle&&!children.includes('verification')?await restoredVerificationFromReceipt(lifecycle,{jobId,itemId:lifecycleItem,ready:json((await file(join(c.outboxRoot,'item-'+lifecycleItem,'ready.json'),uid,65536,false,true)).bytes)}):await inventory(join(root,'verification'),uid,c.maxJobBytes,true);
  if(!verification.lifecycleReceipt)need(await coldIdentity(verification,prof.p.expectedDatabaseSchemaVersion??21)===s.verificationIdentity,'E_VERIFICATION_CHANGED');else need(verification.lifecycleReceipt.historyEvidence===undefined&&verification.lifecycleReceipt.binding.backupManifestSha256===s.backupManifestSha256,'E_VERIFICATION_CHANGED');
  return {backup, verification, manifestSha256: s.backupManifestSha256, managementRoot, evidence: {receipts, marker, started, status: s, core: cf.raw}};
}
async function syncDirectory(p) {const h = await fs.open(p, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY); try {await h.sync();} finally {await h.close();}}
async function writeAll(h, b) {for (let n = 0; n < b.length;) {const r = await h.write(b, n, b.length - n, n); need(r.bytesWritten > 0, 'E_WRITE'); n += r.bytesWritten;}}
// Same no-replace/fsync/two-link commitment and inode-only revocation semantics
// as publishBackupEvidence, kept independent of historical executable modules.
async function publish(p, value, uid, signal, expectedDirectory) {
  const fixedDirectory = async () => {const d = await directory(dirname(p), uid, true); need(!expectedDirectory || inode(d, expectedDirectory), 'E_ITEM_CHANGED');};
  abort(signal); await fixedDirectory(); need(!await exists(p), 'E_TARGET_EXISTS'); const temp = join(dirname(p), `.publication-${randomUUID()}.tmp`), b = Buffer.from(JSON.stringify(value, null, 2) + '\n'); need(b.length <= 65536, 'E_EVIDENCE_SIZE'); let h, s, linked = false;
  try {
    h = await fs.open(temp, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); s = await h.stat({bigint: true}); await writeAll(h, b); await h.sync(); abort(signal); await fixedDirectory();
    need(inode(s, await fs.lstat(temp, {bigint: true})), 'E_PUBLICATION_CHANGED'); await fs.link(temp, p); linked = true; const canonical = await fs.lstat(p, {bigint: true}); need(inode(s, canonical) && canonical.uid === BigInt(uid) && (canonical.mode & 0o7777n) === 0o600n && canonical.nlink === 2n && (await h.stat({bigint: true})).nlink === 2n, 'E_PUBLICATION_CHANGED'); await syncDirectory(dirname(p)); abort(signal); await fixedDirectory();
    const temporary = await fs.lstat(temp, {bigint: true}), committed = await fs.lstat(p, {bigint: true}); need(inode(s, temporary) && inode(s, committed) && temporary.nlink === 2n && committed.nlink === 2n && committed.uid === BigInt(uid) && (committed.mode & 0o7777n) === 0o600n, 'E_PUBLICATION_CHANGED'); await fs.unlink(temp); abort(signal); await syncDirectory(dirname(p)); await fixedDirectory(); await h.close(); h = undefined;
  } catch (e) {
    let revoked = !linked;
    if (linked && s) try {
      let usable = false; if (h) try {usable = inode(s, await h.stat({bigint: true}));} catch { /* A close can complete before reporting failure. */ }
      if (!usable) {const canonical = await fs.lstat(p, {bigint: true}); need(inode(s, canonical) && canonical.isFile() && canonical.uid === BigInt(uid) && (canonical.mode & 0o7777n) === 0o600n, 'E_PUBLICATION_CHANGED'); if (h) try {await h.close();} catch { /* Already closed or unusable. */ } h = await fs.open(p, constants.O_RDWR | constants.O_NOFOLLOW);}
      need(inode(s, await h.stat({bigint: true})), 'E_PUBLICATION_CHANGED'); await h.truncate(0); await writeAll(h, Buffer.from('{"format":"tongzhou-backup-evidence-uncommitted-v1","status":"failed"}\n')); await h.sync(); revoked = true;
    } catch {revoked = false; try {const canonical = await fs.lstat(p, {bigint: true}); need(inode(s, canonical) && canonical.isFile() && canonical.uid === BigInt(uid), 'E_PUBLICATION_CHANGED'); if (!await exists(temp)) await fs.link(p, temp); await syncDirectory(dirname(p));} catch { /* Preserve original intent and all uncertain publication files. */ }}
    if (h) try {await h.close();} catch {revoked = false;}
    if (!linked && s) try {if (inode(s, await fs.lstat(temp, {bigint: true}))) await fs.unlink(temp);} catch { /* Preserve uncertainty. */ }
    throw new OutboxError(revoked ? e.code && /^E_[A-Z0-9_]+$/.test(e.code) ? e.code : 'E_PUBLICATION' : 'E_PUBLICATION_UNCOMMITTED');
  }
}
async function storage(root) {
  let bytes = 0n, entries = 0;
  const walk = async p => {need(++entries <= 100000, 'E_STORAGE_ENTRIES'); const s = await fs.lstat(p, {bigint: true}); need(!s.isSymbolicLink() && (s.isFile() || s.isDirectory()), 'E_STORAGE_TYPE'); bytes += s.blocks * 512n > s.size ? s.blocks * 512n : s.size; if (s.isDirectory()) for (const n of await fs.readdir(p)) await walk(join(p, n)); need(same(s, await fs.lstat(p, {bigint: true})), 'E_STORAGE_CHANGED');}; await walk(root); return bytes;
}
const snapshot = h => JSON.stringify({backup: {directories: h.backup.directories, files: [...h.backup.files]}, verification: {directories: h.verification.directories, files: [...h.verification.files]}, evidence: h.evidence});
function archiveInput(inv) {return {format: 'tongzhou-backup-archive-input-v1', root: inv.root, directories: inv.directories, files: ['manifest.json', ...[...inv.files.keys()].filter(p => p !== 'manifest.json').sort()].map(path => ({path, identity: inv.files.get(path).identity, sha256: inv.files.get(path).sha256}))};}
async function* archiveStream(inv, maxBytes, owner, helperHash, signal, exits, recheck) {
  abort(signal); await recheck(); await pinned(HELPER, helperHash, owner, 1024 ** 2, false); const input = Buffer.from(JSON.stringify(archiveInput(inv))); need(input.length <= 16 * 1024 ** 2, 'E_ARCHIVE_INVENTORY');
  const child = spawn('/usr/bin/python3', ['-I', HELPER], {shell: false, env: {PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8'}, cwd: '/', stdio: ['pipe', 'pipe', 'pipe']});
  let ended = false, sent = false, stderrBytes = 0, stdinError = false, bytes = 0;
  const settled = new Promise(resolve => {child.once('error', () => {ended = true; resolve({exitCode: null, signal: null, spawnError: true});}); child.once('close', (exitCode, termSignal) => {ended = true; resolve({exitCode, signal: termSignal, spawnError: false});});});
  const terminate = () => {if (!ended && !sent) {sent = true; child.kill('SIGTERM');}};
  child.stderr.on('data', b => {stderrBytes += b.length; if (stderrBytes > 4096) terminate();}); child.stdin.on('error', () => {stdinError = true; terminate();}); signal?.addEventListener('abort', terminate, {once: true});
  try {
    abort(signal); child.stdin.end(input);
    for await (const b of child.stdout) {abort(signal); bytes += b.length; need(bytes <= maxBytes, 'E_JOB_BUDGET'); yield b;}
    const status = await settled; exits.push(status); abort(signal); need(status.exitCode === 0 && status.signal === null && !status.spawnError && !stdinError && stderrBytes === 0, 'E_ARCHIVE_CHILD_FAILED');
    await pinned(HELPER, helperHash, owner, 1024 ** 2, false); await recheck();
  } finally {terminate(); const status = await settled; if (!exits.includes(status)) exits.push(status); signal?.removeEventListener('abort', terminate);}
}
/** Config owner override is an in-process synthetic-test seam; absent from CLI.
 * @param {string} configPath @param {{jobId:string,signal?:AbortSignal,configOwnerUid?:number}} options */
export async function prepareEncryptedOutbox(configPath, options) {
  need(process.platform !== 'win32' && process.getuid && constants.O_NOFOLLOW, 'E_POSIX_REQUIRED'); fields(options, ['jobId'], ['signal', 'configOwnerUid','pipelineAttempt']); need(uuid(options.jobId), 'E_JOB_ID'); absolute(configPath); abort(options.signal);
  const uid = process.getuid(), owner = options.configOwnerUid ?? 0; need(Number.isInteger(owner) && owner >= 0, 'E_CONFIG_OWNER');
  const rootFile = await pinned(configPath, null, owner), c = config(json(rootFile.bytes)), opFile = await pinned(c.operationsConfigPath, c.operationsConfigSha256, owner), ops = operations(json(opFile.bytes)), o = ops.raw, profileFile = await pinned(o.profilePath, o.profileSha256, owner), prof = profile(json(profileFile.bytes));
  need(prof.p.serviceUid === uid && prof.p.dataRoot === o.dataRoot && prof.cid === o.serviceConfigurationIdentity && prof.cid === c.expectedServiceConfigurationIdentity && prof.sid === c.expectedSourceIdentity, 'E_PROFILE_CONTEXT');
  const protectedRoots = [o.dataRoot, o.operationsRoot, o.backupsRoot, prof.p.workingDirectory], publicFiles = [configPath, c.operationsConfigPath, o.profilePath, c.recipientPublicKeyPath];
  need(new Set(publicFiles).size === publicFiles.length && protectedRoots.every((r, i) => protectedRoots.slice(i + 1).every(s => !overlap(r, s))) && !protectedRoots.some(r => overlap(r, c.outboxRoot)) && !publicFiles.some(p => protectedRoots.some(r => below(r, p)) || below(c.outboxRoot, p)) && ![prof.p.nodePath, prof.p.publicSourceManifestPath, HELPER, ...(ops.active ? [o.gatedConfigPath] : [])].some(p => overlap(c.outboxRoot, p)), 'E_OVERLAP');
  let maintenance;
  if (o.maintenanceSource) {const m=o.maintenanceSource; need([...protectedRoots,c.outboxRoot,...publicFiles].every(p=>!overlap(p,m.workingDirectory) && !overlap(p,m.publicSourceManifestPath)),'E_OVERLAP'); maintenance=await createProtectedMaintenanceSourceVerifier(m,owner);}
  const recipientFile = await pinned(c.recipientPublicKeyPath, c.recipientPublicKeySha256, owner, 4096), publicKey = recipientFile.bytes;
  let key; try {need(publicKey.toString('ascii').startsWith('-----BEGIN PUBLIC KEY-----\n'), 'E_PUBLIC_KEY'); key = createPublicKey(publicKey);} catch {throw new OutboxError('E_PUBLIC_KEY');}
  need(key.asymmetricKeyType === 'rsa' && key.asymmetricKeyDetails.modulusLength === 3072 && key.asymmetricKeyDetails.publicExponent === 65537n && key.export({type: 'spki', format: 'pem'}) === publicKey.toString('utf8') && hash(key.export({type: 'spki', format: 'der'})) === c.recipientSpkiSha256, 'E_PUBLIC_KEY');
  const lifecycle=c.cloudLifecycle?await cloudLifecycleContext(c.cloudLifecycle,{backupsRoot:o.backupsRoot,outboxRoot:c.outboxRoot,sourceIdentity:prof.sid,serviceConfigurationIdentity:prof.cid,recipientSpkiSha256:c.recipientSpkiSha256,operationsConfigSha256:c.operationsConfigSha256,outboxConfigSha256:rootFile.sha256}):undefined;
  need(Boolean(lifecycle)===Boolean(options.pipelineAttempt),'E_LIFECYCLE_ATTEMPT');
  const helperFile = await pinned(HELPER, c.archiveHelperSha256, owner, 1024 ** 2, false); const outboxStat = await directory(c.outboxRoot, uid, true); const h = await history(c, ops, prof, options.jobId, uid, owner,lifecycle), initial = snapshot(h);
  const binding = {jobId: options.jobId, operationsConfigSha256: c.operationsConfigSha256, sourceIdentity: prof.sid, serviceConfigurationIdentity: prof.cid, backupManifestSha256: h.manifestSha256, outboxConfigSha256: rootFile.sha256};
  let itemStat, encryptedFile; const itemId = hash(JSON.stringify({...binding, recipientSpkiSha256: c.recipientSpkiSha256})), itemRoot = join(c.outboxRoot, `item-${itemId}`), output = join(itemRoot, 'backup.tzenc'), exits = [];
  const intent = {format: 'tongzhou-encrypted-backup-outbox-intent-v1', itemId, binding, recipientSpkiSha256: c.recipientSpkiSha256, delivery: 'not-configured'};
  const recheck = async () => {
    await maintenance?.verify();
    abort(options.signal); for (const [p, expected, limit] of [[configPath, rootFile, 32768], [c.operationsConfigPath, opFile, 32768], [o.profilePath, profileFile, 32768], [c.recipientPublicKeyPath, recipientFile, 4096], [HELPER, helperFile, 1024 ** 2]]) {const f = await pinned(p, expected.sha256, owner, limit, false); need(JSON.stringify(f.identity) === JSON.stringify(expected.identity), 'E_CONFIG_CHANGED');} need(inode(outboxStat, await directory(c.outboxRoot, uid, true)), 'E_OUTBOX_CHANGED'); if (itemStat) need(inode(itemStat, await directory(itemRoot, uid, true)), 'E_ITEM_CHANGED'); if (encryptedFile) {const f = await file(output, uid, c.maxJobBytes); need(f.sha256 === encryptedFile.sha256 && JSON.stringify(f.identity) === JSON.stringify(encryptedFile.identity), 'E_CIPHERTEXT_CHANGED');} need(snapshot(await history(c, ops, prof, options.jobId, uid, owner,lifecycle)) === initial, 'E_INPUT_CHANGED');
  };
  const verifyReady = async () => {
    await directory(itemRoot, uid, true); need(JSON.stringify((await fs.readdir(itemRoot)).sort()) === JSON.stringify(['backup.tzenc', 'intent.json', 'ready.json']), 'E_OUTBOX_UNKNOWN');
    need(JSON.stringify(json((await file(join(itemRoot, 'intent.json'), uid, 65536, false, true)).bytes)) === JSON.stringify(intent), 'E_INTENT_CHANGED'); const r = json((await file(join(itemRoot, 'ready.json'), uid, 65536, false, true)).bytes);
    fields(r, ['format', 'status', 'itemId', 'binding', 'recipientSpkiSha256', 'plaintextBytes', 'plaintextSha256', 'envelopeBytes', 'envelopeSha256', 'archiveChildExits', 'delivery']);
    need(r.format === 'tongzhou-encrypted-backup-outbox-ready-v1' && r.status === 'ready' && r.itemId === itemId && JSON.stringify(r.binding) === JSON.stringify(binding) && r.recipientSpkiSha256 === c.recipientSpkiSha256 && r.delivery === 'not-configured' && positive(r.plaintextBytes) && r.plaintextBytes <= c.maxJobBytes && positive(r.envelopeBytes) && r.envelopeBytes <= c.maxJobBytes && sha(r.plaintextSha256) && sha(r.envelopeSha256) && Array.isArray(r.archiveChildExits) && r.archiveChildExits.length === 2 && r.archiveChildExits.every(s => {fields(s, ['exitCode', 'signal', 'spawnError']); return s.exitCode === 0 && s.signal === null && s.spawnError === false;}), 'E_READY_DAMAGED');
    const inspected = await envelope.inspectRecipientBackupEnvelope({source: output, expectedBinding: binding, recipientSpkiSha256: c.recipientSpkiSha256, expectedEnvelopeSha256: r.envelopeSha256, maxBytes: c.maxJobBytes, signal: options.signal});
    need(inspected.plaintextBytes === r.plaintextBytes && inspected.plaintextSha256 === r.plaintextSha256 && inspected.envelopeBytes === r.envelopeBytes, 'E_READY_DAMAGED'); await recheck(); return r;
  };
  if (await exists(itemRoot)) {itemStat = await directory(itemRoot, uid, true); need(await exists(join(itemRoot, 'ready.json')), 'E_OUTBOX_INCOMPLETE'); const ready = await verifyReady();if(lifecycle)await releaseVerifiedRecovery(lifecycle,{ready,history:h,pipelineAttempt:options.pipelineAttempt}); return {...ready, reused: true};}
  const capacity = async () => {const stored = await storage(c.outboxRoot), current = await exists(itemRoot) ? await storage(itemRoot) : 0n, remaining = BigInt(c.maxJobBytes) - current, disk = await fs.statfs(c.outboxRoot, {bigint: true}); need(remaining >= 0n && stored + remaining <= BigInt(c.maxStoredBytes), 'E_STORAGE_BUDGET'); need(disk.bavail * disk.bsize >= remaining + BigInt(c.minFreeBytes), 'E_DISK_SPACE');};
  await capacity(); await recheck(); await fs.mkdir(itemRoot, {mode: 0o700}); itemStat = await directory(itemRoot, uid, true); await syncDirectory(c.outboxRoot); await publish(join(itemRoot, 'intent.json'), intent, uid, options.signal, itemStat);
  const digest = createHash('sha256'); let plaintextBytes = 0; const tarLimit = c.maxJobBytes - 16384; need(tarLimit > 0, 'E_JOB_BUDGET');
  for await (const part of archiveStream(h.backup, tarLimit, owner, c.archiveHelperSha256, options.signal, exits, recheck)) {plaintextBytes += part.length; digest.update(part);}
  const plaintextSha256 = digest.digest('hex'); await capacity(); await recheck();
  const encrypted = await envelope.encryptRecipientBackupEnvelope({source: () => archiveStream(h.backup, tarLimit, owner, c.archiveHelperSha256, options.signal, exits, recheck), expectedPlaintextBytes: plaintextBytes, expectedPlaintextSha256: plaintextSha256, output, publicKey, recipientSpkiSha256: c.recipientSpkiSha256, binding, maxBytes: tarLimit, signal: options.signal});
  need(exits.length === 2 && exits.every(s => s.exitCode === 0 && s.signal === null && !s.spawnError) && encrypted.envelopeBytes <= c.maxJobBytes, 'E_ARCHIVE_NOT_VERIFIED'); need(inode(itemStat, await directory(itemRoot, uid, true)), 'E_ITEM_CHANGED'); const inspected = await envelope.inspectRecipientBackupEnvelope({source: output, expectedBinding: binding, recipientSpkiSha256: c.recipientSpkiSha256, expectedEnvelopeSha256: encrypted.envelopeSha256, maxBytes: c.maxJobBytes, signal: options.signal}); need(inspected.envelopeBytes === encrypted.envelopeBytes && inspected.plaintextBytes === plaintextBytes && inspected.plaintextSha256 === plaintextSha256, 'E_CIPHERTEXT_CHANGED'); encryptedFile = await file(output, uid, c.maxJobBytes); need(encryptedFile.sha256 === encrypted.envelopeSha256, 'E_CIPHERTEXT_CHANGED'); await capacity(); await recheck();
  const ready = {format: 'tongzhou-encrypted-backup-outbox-ready-v1', status: 'ready', itemId, binding, recipientSpkiSha256: c.recipientSpkiSha256, plaintextBytes, plaintextSha256, envelopeBytes: encrypted.envelopeBytes, envelopeSha256: encrypted.envelopeSha256, archiveChildExits: exits, delivery: 'not-configured'};
  await publish(join(itemRoot, 'ready.json'), ready, uid, options.signal, itemStat);if(lifecycle)await releaseVerifiedRecovery(lifecycle,{ready,history:h,pipelineAttempt:options.pipelineAttempt}); return {...ready, reused: false};
}
export async function encryptedOutboxCli(argv, emit = value => process.stdout.write(JSON.stringify(value) + '\n')) {
  const controller = new AbortController(), stop = () => controller.abort(); process.on('SIGTERM', stop); process.on('SIGINT', stop);
  try {need([5,7].includes(argv.length) && argv[0] === 'prepare', 'E_CLI'); const args = {}; for (let i = 1; i < argv.length; i += 2) {need(['--config', '--job-id','--pipeline-attempt'].includes(argv[i]) && !Object.hasOwn(args, argv[i]), 'E_CLI'); args[argv[i]] = argv[i + 1];} need(args['--config'] && args['--job-id'], 'E_CLI'); emit(await prepareEncryptedOutbox(args['--config'], {jobId: args['--job-id'], signal: controller.signal,...(args['--pipeline-attempt']?{pipelineAttempt:args['--pipeline-attempt']}: {})})); return 0;
  } catch (e) {emit({format: 'tongzhou-encrypted-backup-outbox-error-v1', status: 'failed', error: e.code && /^E_[A-Z0-9_]{1,80}$/.test(e.code) ? e.code : 'E_OUTBOX_FAILED', delivery: 'not-configured'}); return 1;
  } finally {process.removeListener('SIGTERM', stop); process.removeListener('SIGINT', stop);}
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {process.exitCode = 1; encryptedOutboxCli(process.argv.slice(2)).then(code => {process.exitCode = code;}).catch(() => {process.exitCode = 1;});}
