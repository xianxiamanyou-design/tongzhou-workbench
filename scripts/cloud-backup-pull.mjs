/** One bounded, explicitly scheduled encrypted-backup collection attempt.
 * Uses the existing read-only SSH transport and durable receiver. It never
 * runs a remote maintenance command, acknowledges/decrypts/deletes a backup,
 * reconnects within an attempt, or reclaims an unknown lock.
 */
import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {createHash, randomUUID} from 'node:crypto';
import {dirname, isAbsolute, join, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {notifyMacBackupFailure} from './cloud-backup-notification.mjs';
import {createSshBackupTransport} from './cloud-backup-ssh-transport.mjs';
import {receiveEncryptedBackup} from './cloud-backup-receiver.mjs';
import {inspectBackupCandidatePolicy,registerBackupCopy,registerExpectedBackupReceive,checkpointExpectedBackupReceive,expectedBackupReceiveForResume} from './cloud-backup-policy.mjs';

const LIMIT = 65536;
const FORMAT = 'tongzhou-encrypted-backup-pull-v1';
const LARGE_BLOCK_FORMAT = 'tongzhou-encrypted-backup-pull-v2';
const KEYS = ['format', 'stateDir', 'maxItems', 'maxRunMs', 'ssh', 'receiver'];
const STAT = ['dev', 'ino', 'mode', 'uid', 'gid', 'nlink', 'size', 'mtimeNs', 'ctimeNs'];
const sha = x => createHash('sha256').update(x).digest('hex');
const hash = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const plain = x => x && Object.getPrototypeOf(x) === Object.prototype;
class PullError extends Error {constructor(code) {super(code); this.code = code;}}
const need = (x, code) => {if (!x) throw new PullError(code);};
const code = e => /^E_[A-Z0-9_]{1,80}$/.test(e?.code) ? e.code : ['ENOSPC', 'EDQUOT'].includes(e?.code) ? 'E_STORAGE_FULL' : 'E_PULL_IO';
const same = (a, b) => STAT.every(k => a[k] === b[k]);
const inode = (a, b) => ['dev', 'ino', 'mode', 'uid', 'gid'].every(k => a[k] === b[k]);
const json = x => Buffer.from(JSON.stringify(x) + '\n');
const fields = (x, keys, error) => need(plain(x) && Object.keys(x).length === keys.length && keys.every(k => Object.hasOwn(x, k)), error);
const absolute = p => need(typeof p === 'string' && p.length <= 4096 && isAbsolute(p) && resolve(p) === p && !/[\\\x00-\x1f\x7f]/.test(p), 'E_PULL_PATH');
const overlap = (a, b) => a === b || a.startsWith(b + sep) || b.startsWith(a + sep);
async function stat(path) {try {return await fs.lstat(path, {bigint: true});} catch (e) {if (e.code === 'ENOENT') return null; throw e;}}
async function directories(path, uid) {
  const result = [];
  for (let p = path;; p = dirname(p)) {
    const s = await fs.lstat(p, {bigint: true});
    need(s.isDirectory() && !s.isSymbolicLink() && (s.uid === 0n || s.uid === uid) && !(s.mode & 0o022n), 'E_PULL_DIRECTORY');
    if (p === path) need(s.uid === uid && (s.mode & 0o7777n) === 0o700n, 'E_PULL_PRIVATE_DIRECTORY');
    result.push({path: p, before: s}); if (dirname(p) === p) return result;
  }
}
async function recheck(dirs) {for (const e of dirs) need(inode(e.before, await fs.lstat(e.path, {bigint: true})), 'E_PULL_DIRECTORY_CHANGED');}
async function readPrivate(path, uid) {
  const before = await stat(path); if (!before) return null;
  need(before.isFile() && !before.isSymbolicLink() && before.uid === uid && before.nlink === 1n && (before.mode & 0o7777n) === 0o600n && before.size > 0n && before.size <= BigInt(LIMIT), 'E_PULL_PRIVATE_FILE');
  const h = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    need(same(before, await h.stat({bigint: true})), 'E_PULL_FILE_CHANGED'); const bytes = Buffer.alloc(Number(before.size));
    for (let n = 0; n < bytes.length;) {const r = await h.read(bytes, n, bytes.length - n, n); need(r.bytesRead > 0, 'E_PULL_FILE_CHANGED'); n += r.bytesRead;}
    need(same(before, await h.stat({bigint: true})) && same(before, await fs.lstat(path, {bigint: true})), 'E_PULL_FILE_CHANGED');
    let value; try {value = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));} catch {throw new PullError('E_PULL_JSON');}
    return {value, before, bytes};
  } finally {await h.close();}
}
async function createPrivate(path, bytes) {
  const h = await fs.open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {for (let n = 0; n < bytes.length;) {const r = await h.write(bytes, n, bytes.length - n, n); need(r.bytesWritten > 0, 'E_PULL_WRITE'); n += r.bytesWritten;} await h.sync(); return await h.stat({bigint: true});}
  finally {await h.close();}
}
async function syncDirectory(path) {const h = await fs.open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); try {await h.sync();} finally {await h.close();}}
function configuration(raw) {
  fields(raw, [...KEYS,...(Object.hasOwn(raw??{},'candidatePolicy')?['candidatePolicy']:[])], 'E_PULL_CONFIG'); const c = Object.fromEntries(KEYS.map(k => [k, raw[k]]));
  if(raw.candidatePolicy!==undefined){c.candidatePolicy=raw.candidatePolicy;need(c.format===LARGE_BLOCK_FORMAT&&c.candidatePolicy.role==='mac'&&c.candidatePolicy.copyRoot===c.receiver.destRoot&&c.candidatePolicy.recipientSpkiSha256===c.receiver.recipientSpkiSha256&&c.maxItems===1&&c.receiver.maxStoredBytes===c.candidatePolicy.maxStoredBytes&&c.receiver.maxItemBytes===c.candidatePolicy.maxCipherBytes&&c.receiver.chunkBytes===262144,'E_PULL_CANDIDATE_POLICY');}
  need([FORMAT, LARGE_BLOCK_FORMAT].includes(c.format) && plain(c.ssh) && plain(c.receiver), 'E_PULL_CONFIG');
  if (c.format === LARGE_BLOCK_FORMAT) {
    need(c.ssh.format === 'tongzhou-backup-ssh-transport-v2' && c.receiver.format === 'tongzhou-encrypted-backup-receiver-v2', 'E_PULL_CONFIG');
  } else {
    need(c.ssh.format !== 'tongzhou-backup-ssh-transport-v2' && c.receiver.format !== 'tongzhou-encrypted-backup-receiver-v2', 'E_PULL_CONFIG');
  }
  absolute(c.stateDir); absolute(c.receiver.destRoot); absolute(c.ssh.privateIdentityPath); absolute(c.ssh.knownHostsPath);
  need(!overlap(c.stateDir, c.receiver.destRoot) && !overlap(c.stateDir, dirname(c.ssh.privateIdentityPath)) && !overlap(c.stateDir, dirname(c.ssh.knownHostsPath)), 'E_PULL_DIRECTORY_OVERLAP');
  need(Number.isSafeInteger(c.maxItems) && c.maxItems >= 1 && c.maxItems <= 50 && Number.isSafeInteger(c.maxRunMs) && c.maxRunMs >= 60000 && c.maxRunMs <= 3600000, 'E_PULL_BUDGET');
  return c;
}
/** Reuse the exact pull structure checks before preparing an inert cycle. */
export {configuration as validateBackupPullConfiguration};
function oldState(raw, configSha256) {
  if (!raw) return {nextAfter: null, lastSuccessAt: null, previousStatus: null};
  fields(raw, ['format', 'configurationSha256', 'nextAfter', 'lastSuccessAt', 'lastAttempt'], 'E_PULL_STATE');
  need(raw.format === 'tongzhou-encrypted-backup-pull-state-v1' && raw.configurationSha256 === configSha256 && (raw.nextAfter === null || hash(raw.nextAfter)), 'E_PULL_STATE');
  need(raw.lastSuccessAt === null || typeof raw.lastSuccessAt === 'string' && Number.isFinite(Date.parse(raw.lastSuccessAt)), 'E_PULL_STATE');
  need(plain(raw.lastAttempt) && ['passed', 'failed'].includes(raw.lastAttempt.status) && typeof raw.lastAttempt.code === 'string', 'E_PULL_STATE');
  return {...raw, previousStatus: raw.lastAttempt.status + ':' + raw.lastAttempt.code};
}
function listing(raw, after, limit) {
  fields(raw, ['format', 'items', 'nextAfter'], 'E_PULL_LIST');
  need(raw.format === 'tongzhou-encrypted-backup-delivery-reader-list-v1' && Array.isArray(raw.items) && raw.items.length <= limit, 'E_PULL_LIST');
  let previous = after;
  for (const x of raw.items) {
    fields(x, ['itemId', 'descriptorSha256', 'envelopeBytes', 'envelopeSha256'], 'E_PULL_LIST');
    need(hash(x.itemId) && hash(x.descriptorSha256) && hash(x.envelopeSha256) && Number.isSafeInteger(x.envelopeBytes) && x.envelopeBytes > 0 && (previous === null || x.itemId > previous), 'E_PULL_LIST'); previous = x.itemId;
  }
  need(raw.nextAfter === null || raw.items.length === limit && raw.nextAfter === previous, 'E_PULL_LIST'); return raw;
}

/** trustedConfig is private administrator-supplied data, never a web request.
 * Failures leave the previous scan cursor intact. Scheduled future attempts
 * may resume known partial files; an unknown retained lock always stops them.
 */
export async function pullEncryptedBackups(trustedConfig, {signal,resumeItemId} = {}) {
  need(process.platform !== 'win32' && typeof process.getuid === 'function' && constants.O_NOFOLLOW, 'E_POSIX_REQUIRED');
  const c = configuration(structuredClone(trustedConfig)), uid = BigInt(process.getuid()), configSha256 = sha(json(c));
  const dirs = await directories(c.stateDir, uid); await directories(c.receiver.destRoot, uid);
  need(resumeItemId===undefined||c.candidatePolicy&&hash(resumeItemId),'E_PULL_RESUME_ARGUMENT');
  let expectedResume;if(c.candidatePolicy){const preflight=await inspectBackupCandidatePolicy(c.candidatePolicy,{resumeItemId,receiver:c.receiver});need(preflight.ready,preflight.reasons[0]);if(resumeItemId)expectedResume=await expectedBackupReceiveForResume(c.candidatePolicy,{itemId:resumeItemId,receiver:c.receiver});}
  const lockPath = join(c.stateDir, '.pull.lock'), statePath = join(c.stateDir, 'status.json');
  need(!await stat(lockPath), 'E_PULL_BUSY');
  const old = await readPrivate(statePath, uid), previous = oldState(old?.value, configSha256);
  await recheck(dirs); let lock;
  try {lock = await createPrivate(lockPath, json({format: 'tongzhou-encrypted-backup-pull-lock-v1', attemptId: randomUUID(), configurationSha256: configSha256}));}
  catch (e) {throw new PullError(e.code === 'EEXIST' ? 'E_PULL_BUSY' : code(e));}
  const result = {format: 'tongzhou-encrypted-backup-pull-result-v1', status: 'failed', code: 'E_PULL_UNFINISHED', startedAt: new Date().toISOString(), finishedAt: null, items: [], sshClosed: false, gcmAuthenticated: false, remoteAcknowledged: false, notificationSuggested: false};
  const aborter = new AbortController(), onAbort = () => aborter.abort(); let session, page, nextAfter = previous.nextAfter, terminalStateWritten = false,expected;
  signal?.addEventListener('abort', onAbort, {once: true}); if (signal?.aborted) onAbort();
  const timeout = setTimeout(onAbort, c.maxRunMs);
  try {
    await syncDirectory(c.stateDir); need(!aborter.signal.aborted, 'E_CANCELLED');
    session = await createSshBackupTransport(c.ssh, {signal: aborter.signal});
    page = expectedResume?{items:[{itemId:expectedResume.itemId,descriptorSha256:expectedResume.descriptorSha256,envelopeBytes:expectedResume.remote.descriptor.envelopeBytes,envelopeSha256:expectedResume.cipherSha256}],nextAfter:expectedResume.scanNextAfter}:listing(await session.request({op: 'list', after: previous.nextAfter, limit: c.maxItems}), previous.nextAfter, c.maxItems);
    for (const item of page.items) {
      need(!aborter.signal.aborted, 'E_CANCELLED'); await recheck(dirs);
      if(c.candidatePolicy){const remote=await session.request({op:'describe',itemId:item.itemId});expected=await registerExpectedBackupReceive(c.candidatePolicy,{receiver:c.receiver,remote,scanNextAfter:page.nextAfter});need(expected.descriptorSha256===item.descriptorSha256&&expected.cipherSha256===item.envelopeSha256&&expected.remote.descriptor.envelopeBytes===item.envelopeBytes,'E_PULL_LIST_CHANGED');if(expectedResume)need(JSON.stringify(expected.remote)===JSON.stringify(expectedResume.remote),'E_POLICY_EXPECTED_CHANGED');}
      const receipt = await receiveEncryptedBackup(c.receiver, {itemId: item.itemId, transport: req => c.candidatePolicy&&req.op==='describe'?structuredClone(expected.remote):session.request(req), signal: aborter.signal});
      need(receipt.descriptorSha256 === item.descriptorSha256 && receipt.envelopeSha256 === item.envelopeSha256 && receipt.envelopeBytes === item.envelopeBytes && receipt.durable === true && receipt.gcmAuthenticated === false && receipt.remoteAcknowledged === false, 'E_PULL_LIST_CHANGED');
      if(c.candidatePolicy)await registerBackupCopy(c.candidatePolicy,{itemId:item.itemId});
      result.items.push({itemId: item.itemId, envelopeBytes: receipt.envelopeBytes, envelopeSha256: receipt.envelopeSha256, reused: receipt.reused, resumedFromOffset: receipt.resumedFromOffset});
    }
    await session.close(); session = null; result.sshClosed = true;
    need(!aborter.signal.aborted, 'E_CANCELLED'); await recheck(dirs); nextAfter = page.nextAfter; result.status = 'passed'; result.code = 'OK';
  } catch (e) {result.code = code(e);if(c.candidatePolicy&&expected)try{const saved=await checkpointExpectedBackupReceive(c.candidatePolicy,{itemId:expected.itemId,receiver:c.receiver});result.resumeAvailable=true;result.pendingItemId=expected.itemId;result.resumeOffset=saved.offset;}catch(failure){result.resumeAvailable=false;result.checkpointCode=code(failure);}}
  finally {
    if (session) {try {await session.close(); result.sshClosed = true;} catch (e) {result.closeCode = code(e); if (result.status === 'passed') {result.status = 'failed'; result.code = result.closeCode;}}}
    clearTimeout(timeout); signal?.removeEventListener('abort', onAbort);
  }
  result.finishedAt = new Date().toISOString();
  result.notificationSuggested = result.status === 'failed' && previous.previousStatus !== result.status + ':' + result.code;
  const state = {format: 'tongzhou-encrypted-backup-pull-state-v1', configurationSha256: configSha256, nextAfter: result.status === 'passed' ? nextAfter : previous.nextAfter, lastSuccessAt: result.status === 'passed' ? result.finishedAt : previous.lastSuccessAt, lastAttempt: result};
  const temp = join(c.stateDir, '.status-' + randomUUID()); let tempIdentity;
  try {
    await recheck(dirs); tempIdentity = await createPrivate(temp, json(state)); await recheck(dirs);
    const current = await stat(statePath); need(old ? current && same(old.before, current) : !current, 'E_PULL_STATE_CHANGED');
    need(same(tempIdentity, await fs.lstat(temp, {bigint: true})), 'E_PULL_FILE_CHANGED');
    await fs.rename(temp, statePath); tempIdentity = null; await syncDirectory(c.stateDir); await recheck(dirs); terminalStateWritten = true;
    need(same(lock, await fs.lstat(lockPath, {bigint: true})), 'E_PULL_LOCK_CHANGED'); await fs.unlink(lockPath); await syncDirectory(c.stateDir); await recheck(dirs);
  } catch (e) {
    // Keep the lock on uncertain persistence; a status file with a retained
    // lock must never be presented as a settled successful attempt.
    if (tempIdentity) try {if (same(tempIdentity, await fs.lstat(temp, {bigint: true}))) await fs.unlink(temp);} catch {}
    throw new PullError(terminalStateWritten ? 'E_PULL_CLEANUP_UNCERTAIN' : code(e));
  }
  return result;
}

export async function backupPullCli(argv, {signal} = {}) {
  need(process.platform !== 'win32' && typeof process.getuid === 'function', 'E_POSIX_REQUIRED');
  const resume=argv.length===5&&argv[0]==='resume'&&argv[3]==='--item-id'&&hash(argv[4]);
  const notify = argv.length === 4 && argv[3] === '--notify-macos';
  need((resume||((argv.length === 3 || notify) && argv[0] === 'run')) && argv[1] === '--config', 'E_PULL_ARGUMENT');
  if (notify) need(process.platform === 'darwin', 'E_MACOS_REQUIRED'); absolute(argv[2]);
  const uid = BigInt(process.getuid()), dirs = await directories(dirname(argv[2]), uid), config = await readPrivate(argv[2], uid);
  need(config, 'E_PULL_CONFIG_MISSING'); await recheck(dirs);
  const result = await pullEncryptedBackups(config.value, {signal,...(resume?{resumeItemId:argv[4]}:{})});
  need(same(config.before, await fs.lstat(argv[2], {bigint: true})), 'E_PULL_CONFIG_CHANGED'); await recheck(dirs);
  if (notify && result.notificationSuggested) result.notification = await notifyMacBackupFailure();
  return result;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const controller = new AbortController(), stop = () => controller.abort(); process.once('SIGTERM', stop); process.once('SIGINT', stop);
  try {const result = await backupPullCli(process.argv.slice(2), {signal: controller.signal}); process.stdout.write(JSON.stringify(result) + '\n'); if (result.status !== 'passed') process.exitCode = 1;}
  catch (e) {
    const notification = process.platform === 'darwin' && process.argv.at(-1) === '--notify-macos' ? await notifyMacBackupFailure() : undefined;
    process.stdout.write(JSON.stringify({format: 'tongzhou-encrypted-backup-pull-error-v1', status: 'failed', code: code(e), notification}) + '\n'); process.exitCode = 1;
  }
  finally {process.off('SIGTERM', stop); process.off('SIGINT', stop);}
}
