/** Fixed POSIX SSH pull transport. trustedConfig must come from the caller's
 * administrative channel; accepting an object does not prove root authority.
 * No CLI, command override, network retry, agent, user SSH config or key reads.
 * Callers must await close() before reporting an entire retrieval successful.
 */
import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import childProcess from 'node:child_process';
import {createHash} from 'node:crypto';
import {isIP} from 'node:net';
import {dirname, isAbsolute, resolve} from 'node:path';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {backupTransferProfile} from './cloud-backup-transfer-profile.mjs';

const SSH = '/usr/bin/ssh', USER = 'tongzhou-backup-pull', ALIAS = 'tongzhou-backup-cloud', COMMAND = 'tongzhou-backup-reader-v1';
const REQUEST_LIMIT = 4096, REQUEST_COUNT = 524300, FILE_LIMIT = 1024 * 1024;
const STOP_GRACE_MS = 500, CLOSE_DEADLINE_MS = 3000;
const CONFIG_KEYS = ['format', 'host', 'port', 'user', 'hostKeyAlias', 'privateIdentityPath', 'knownHostsPath', 'expectedKnownHostsSha256', 'requestTimeoutMs'];
const ID_KEYS = ['dev', 'ino', 'size', 'mode', 'uid', 'gid', 'nlink', 'mtimeNs', 'ctimeNs'];
class TransportError extends Error {constructor(code) {super(code); this.code = code;}}
const need = (value, code) => {if (!value) throw new TransportError(code);};
const error = code => new TransportError(code);
const same = (a, b) => ID_KEYS.every(key => a[key] === b[key]);
const directorySame = (a, b) => ['dev', 'ino', 'mode', 'uid', 'gid'].every(key => a[key] === b[key]);
const plain = value => value && Object.getPrototypeOf(value) === Object.prototype;
const aborted = signal => need(!signal?.aborted, 'E_CANCELLED');
const absolute = value => need(typeof value === 'string' && value.length <= 4096 && isAbsolute(value) && resolve(value) === value && !/[\\\x00-\x1f\x7f]/.test(value), 'E_SSH_PATH');
// OpenSSH closes inherited extra FDs at startup (verified using ssh -G -F
// /dev/fd/3 on this Mac). Its credential filenames also undergo configuration
// token/environment expansion. Administrative credentials therefore require
// isolated ASCII paths without whitespace, quotes, %, $, or shell punctuation;
// project/destination paths may still be Chinese. Hold FDs for identity checks,
// but never pretend that /dev/fd/3 or /dev/fd/4 survives real SSH startup.
const credentialPath = value => {absolute(value); need(/^\/[A-Za-z0-9._/-]+$/.test(value), 'E_SSH_CREDENTIAL_PATH');};

function configuration(raw) {
  need(plain(raw) && Object.keys(raw).length === CONFIG_KEYS.length && CONFIG_KEYS.every(key => Object.hasOwn(raw, key)), 'E_SSH_CONFIG');
  const c = Object.fromEntries(CONFIG_KEYS.map(key => [key, raw[key]]));
  need(backupTransferProfile(c.format, 'ssh') && c.user === USER && c.hostKeyAlias === ALIAS, 'E_SSH_CONFIG');
  need(typeof c.host === 'string' && c.host === c.host.toLowerCase() && c.host.length <= 253 && /^[\x21-\x7e]+$/.test(c.host), 'E_SSH_HOST');
  if (isIP(c.host) === 6) need(new URL(`http://[${c.host}]`).hostname === `[${c.host}]`, 'E_SSH_HOST');
  else if (!isIP(c.host)) need(!/^[0-9.]+$/.test(c.host) && c.host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)), 'E_SSH_HOST');
  need(Number.isSafeInteger(c.port) && c.port >= 1 && c.port <= 65535, 'E_SSH_CONFIG');
  need(typeof c.expectedKnownHostsSha256 === 'string' && /^[a-f0-9]{64}$/.test(c.expectedKnownHostsSha256), 'E_SSH_CONFIG');
  need(Number.isSafeInteger(c.requestTimeoutMs) && c.requestTimeoutMs >= 15000 && c.requestTimeoutMs <= 60000, 'E_SSH_CONFIG');
  credentialPath(c.privateIdentityPath); credentialPath(c.knownHostsPath); need(c.privateIdentityPath !== c.knownHostsPath, 'E_SSH_CONFIG');
  return Object.freeze(c);
}
/** Pure validation for inert configuration preparation; no selected file read. */
export function validateSshBackupTransportConfiguration(raw) {return configuration(raw);}

async function anchors(path, uid, leases) {
  const entries = [];
  for (let p = path;; p = dirname(p)) {
    const before = await fs.lstat(p, {bigint: true});
    need(before.isDirectory() && !before.isSymbolicLink() && (before.uid === 0n || before.uid === uid) && !(before.mode & 0o022n), 'E_SSH_DIRECTORY');
    if (p === path) need(before.uid === uid && (before.mode & 0o7777n) === 0o700n, 'E_SSH_PRIVATE_DIRECTORY');
    const h = p === path ? await fs.open(p, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW) : null;
    const e = {path: p, before, h}; if (h) leases.add(e); entries.push(e);
    need((!h || same(before, await h.stat({bigint: true}))) && same(before, await fs.lstat(p, {bigint: true})), 'E_SSH_DIRECTORY_CHANGED');
    if (dirname(p) === p) break;
  }
  return entries;
}
async function unchanged(e) {need(same(e.before, await e.h.stat({bigint: true})) && same(e.before, await fs.lstat(e.path, {bigint: true})), 'E_SSH_FILE_CHANGED');}
async function opened(path, uid, leases) {
  const before = await fs.lstat(path, {bigint: true});
  need(before.isFile() && !before.isSymbolicLink() && before.uid === uid && before.nlink === 1n && (before.mode & 0o7777n) === 0o600n && before.size > 0n && before.size <= BigInt(FILE_LIMIT), 'E_SSH_PRIVATE_FILE');
  const h = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW), e = {path, before, h}; leases.add(e); await unchanged(e); return e;
}
async function check(files, directories) {
  for (const e of directories) {
    const compare = e.h ? same : directorySame;
    need(compare(e.before, await fs.lstat(e.path, {bigint: true})) && (!e.h || compare(e.before, await e.h.stat({bigint: true}))), 'E_SSH_DIRECTORY_CHANGED');
  }
  for (const e of files) await unchanged(e);
}
async function closeFiles(leases) {
  let failed = false;
  for (const e of [...leases].reverse()) {try {await e.h.close();} catch {failed = true;} finally {leases.delete(e);}}
  need(!failed, 'E_SSH_FILE_CLOSE');
}
async function knownHostsDigest(e) {
  // The SSH private identity is never read or hashed by this module.
  const bytes = Buffer.alloc(Number(e.before.size)); let n = 0;
  while (n < bytes.length) {const r = await e.h.read(bytes, n, bytes.length - n, n); need(r.bytesRead > 0, 'E_SSH_FILE_CHANGED'); n += r.bytesRead;}
  await unchanged(e); return createHash('sha256').update(bytes).digest('hex');
}

function argv(c) {
  const options = {
    BatchMode: 'yes', IdentityAgent: 'none', IdentitiesOnly: 'yes', IdentityFile: c.privateIdentityPath, CertificateFile: 'none',
    PKCS11Provider: 'none', SecurityKeyProvider: 'none', AddKeysToAgent: 'no',
    ForwardAgent: 'no', ForwardX11: 'no', ForwardX11Trusted: 'no', ClearAllForwardings: 'yes', ExitOnForwardFailure: 'yes', Tunnel: 'no',
    RequestTTY: 'no', PermitLocalCommand: 'no', ControlMaster: 'no', ControlPath: 'none', ControlPersist: 'no',
    ProxyCommand: 'none', ProxyJump: 'none', ProxyUseFdpass: 'no',
    StrictHostKeyChecking: 'yes', HostKeyAlias: ALIAS, UserKnownHostsFile: c.knownHostsPath, GlobalKnownHostsFile: '/dev/null',
    KnownHostsCommand: 'none', UpdateHostKeys: 'no', VerifyHostKeyDNS: 'no', CheckHostIP: 'no',
    PasswordAuthentication: 'no', KbdInteractiveAuthentication: 'no', GSSAPIAuthentication: 'no', HostbasedAuthentication: 'no',
    PreferredAuthentications: 'publickey', PubkeyAuthentication: 'yes', NumberOfPasswordPrompts: '0',
    CanonicalizeHostname: 'no', CanonicalizeFallbackLocal: 'no', ConnectionAttempts: '1', ConnectTimeout: '15',
    ServerAliveInterval: '5', ServerAliveCountMax: '1', TCPKeepAlive: 'no', LogLevel: 'ERROR', EscapeChar: 'none', SendEnv: '-*',
  };
  if (process.platform === 'darwin') options.UseKeychain = 'no';
  return ['-F', '/dev/null', '-T', '-x', ...Object.entries(options).flatMap(([key, value]) => ['-o', `${key}=${value}`]), '-l', USER, '-p', String(c.port), '--', c.host, COMMAND];
}

/** Local configuration and selected-file inspection only. The SSH private
 * identity is opened for metadata checks, never read. No child or connection. */
export async function inspectSshBackupTransport(trustedConfig, {signal} = {}) {
  need(process.platform !== 'win32' && typeof process.getuid === 'function' && constants.O_NOFOLLOW && constants.O_DIRECTORY, 'E_POSIX_REQUIRED');
  const c = configuration(trustedConfig), uid = BigInt(process.getuid()), leases = new Set();
  try {
    aborted(signal);
    const directories = [...await anchors(dirname(c.privateIdentityPath), uid, leases), ...await anchors(dirname(c.knownHostsPath), uid, leases)];
    const identity = await opened(c.privateIdentityPath, uid, leases), knownHosts = await opened(c.knownHostsPath, uid, leases);
    need(await knownHostsDigest(knownHosts) === c.expectedKnownHostsSha256, 'E_SSH_HOST_PIN');
    await check([identity, knownHosts], directories); aborted(signal);
    return {format:'tongzhou-backup-ssh-local-preflight-v1',ready:true,scope:'local-configuration-and-selected-files',transferFormat:c.format,privateIdentityBodyRead:false,networkChecked:false,remoteAuthenticated:false};
  } catch (failure) {
    throw error(failure instanceof TransportError ? failure.code : 'E_SSH_SETUP');
  } finally {
    await closeFiles(leases);
  }
}

/** One process, one outstanding request, pinned files, no reconnect or retry.
 * close() is idempotent and waits for actual child close plus local FD cleanup.
 * Failed requests wait for the same terminal cleanup before rejecting.
 */
export async function createSshBackupTransport(trustedConfig, {signal} = {}) {
  need(process.platform !== 'win32' && typeof process.getuid === 'function' && constants.O_NOFOLLOW && constants.O_DIRECTORY, 'E_POSIX_REQUIRED');
  const c = configuration(trustedConfig), responseLimit = backupTransferProfile(c.format, 'ssh').responseBytes;
  const uid = BigInt(process.getuid()), leases = new Set(); let directories, identity, knownHosts, child;
  try {
    aborted(signal);
    directories = [...await anchors(dirname(c.privateIdentityPath), uid, leases), ...await anchors(dirname(c.knownHostsPath), uid, leases)];
    identity = await opened(c.privateIdentityPath, uid, leases); knownHosts = await opened(c.knownHostsPath, uid, leases);
    need(await knownHostsDigest(knownHosts) === c.expectedKnownHostsSha256, 'E_SSH_HOST_PIN'); await check([identity, knownHosts], directories); aborted(signal);
    child = childProcess.spawn(SSH, argv(c), {shell: false, env: {PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C'}, stdio: ['pipe', 'pipe', 'pipe']});
  } catch (failure) {
    try {await closeFiles(leases);} catch {throw error('E_SSH_FILE_CLOSE');}
    throw error(failure instanceof TransportError ? failure.code : 'E_SSH_SETUP');
  }

  const files = [identity, knownHosts]; let pending = null, count = 0, fragment = Buffer.alloc(0), fatal = null, ending = false, actualClosed = false;
  let stopTimer = null, closeTimer = null, finalized = false, finishResolve;
  const completion = new Promise(resolveResult => {finishResolve = resolveResult;});
  const clearPendingTimer = () => {if (pending?.timer) clearTimeout(pending.timer);};
  const stop = failure => {
    if (!fatal) fatal = failure;
    ending = true; clearPendingTimer(); if (closeTimer) {clearTimeout(closeTimer); closeTimer = null;}
    if (actualClosed) return;
    child.stdin.destroy();
    if (!stopTimer) {
      try {child.kill('SIGTERM');} catch {}
      stopTimer = setTimeout(() => {if (!actualClosed) try {child.kill('SIGKILL');} catch {}}, STOP_GRACE_MS);
    }
  };
  const safeStop = code => stop(error(code));
  const onAbort = () => safeStop('E_CANCELLED');
  signal?.addEventListener('abort', onAbort, {once: true});
  child.on('error', () => safeStop('E_SSH_PROCESS'));
  child.stdin.on('error', () => safeStop('E_SSH_WRITE'));
  child.stdout.on('error', () => safeStop('E_SSH_READ'));
  child.stderr.on('error', () => safeStop('E_SSH_PROCESS'));
  // Drain but retain no stderr bytes, keys, path text or server diagnostics.
  child.stderr.on('data', () => {});

  const settle = async p => {
    if (p.settling || !p.writeDone || !p.hasResponse || fatal) return;
    p.settling = true;
    try {
      await check(files, directories); await nextTurn();
      if (fatal || actualClosed || ending || pending !== p) return;
      clearTimeout(p.timer); pending = null; p.resolve(p.response);
    } catch (failure) {stop(error(failure instanceof TransportError ? failure.code : 'E_SSH_FILE_CHANGED'));}
  };
  const line = bytes => {
    need(bytes.length > 0 && bytes.length + 1 <= responseLimit, 'E_SSH_RESPONSE_SIZE');
    let message; try {message = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));} catch {throw error('E_SSH_PROTOCOL');}
    need(plain(message) && Object.keys(message).length === 2 && Object.hasOwn(message, 'id') && Object.hasOwn(message, 'response'), 'E_SSH_PROTOCOL');
    need(pending && !pending.hasResponse && Number.isSafeInteger(message.id) && message.id === pending.id, 'E_SSH_CORRELATION');
    need(!plain(message.response) || !Object.hasOwn(message.response, 'error'), 'E_SSH_REMOTE');
    pending.response = message.response; pending.hasResponse = true;
  };
  child.stdout.on('data', supplied => {
    if (fatal) return;
    try {
      const bytes = Buffer.isBuffer(supplied) ? supplied : Buffer.from(supplied); let start = 0;
      while (start < bytes.length) {
        const lf = bytes.indexOf(10, start), end = lf < 0 ? bytes.length : lf, part = bytes.subarray(start, end);
        need(fragment.length + part.length + 1 <= responseLimit, 'E_SSH_RESPONSE_SIZE'); fragment = Buffer.concat([fragment, part]);
        if (lf < 0) break;
        line(fragment); fragment = Buffer.alloc(0); start = lf + 1;
      }
      if (pending) void settle(pending);
    } catch (failure) {stop(error(failure instanceof TransportError ? failure.code : 'E_SSH_PROTOCOL'));}
  });
  child.stdout.on('end', () => {if (fragment.length) safeStop('E_SSH_TRUNCATED');});
  child.on('close', (exitCode, exitSignal) => {
    actualClosed = true; if (stopTimer) clearTimeout(stopTimer); if (closeTimer) clearTimeout(closeTimer); clearPendingTimer();
    if (!fatal && (exitCode !== 0 || exitSignal !== null)) fatal = error('E_SSH_EXIT');
    if (!fatal && (!ending || pending || fragment.length)) fatal = error(fragment.length ? 'E_SSH_TRUNCATED' : 'E_SSH_CLOSED_EARLY');
    signal?.removeEventListener('abort', onAbort);
    void (async () => {
      try {await check(files, directories);} catch (failure) {if (!fatal) fatal = error(failure instanceof TransportError ? failure.code : 'E_SSH_FILE_CHANGED');}
      try {await closeFiles(leases);} catch {if (!fatal) fatal = error('E_SSH_FILE_CLOSE');}
      finalized = true; if (pending) {const p = pending; pending = null; p.reject(fatal || error('E_SSH_CLOSED_EARLY'));}
      finishResolve({error: fatal, exitCode, signal: exitSignal});
    })();
  });
  if (signal?.aborted) onAbort();

  const write = (bytes, p) => new Promise((resolveWrite, rejectWrite) => {
    let callbackDone = false, drainDone = false, settled = false;
    const cleanup = () => {child.stdin.off('drain', onDrain); child.stdin.off('close', onClose);};
    const complete = () => {if (!settled && callbackDone && drainDone) {settled = true; cleanup(); resolveWrite();}};
    const fail = () => {if (!settled) {settled = true; cleanup(); rejectWrite(error('E_SSH_WRITE'));}};
    const onDrain = () => {drainDone = true; complete();}, onClose = () => fail();
    child.stdin.on('drain', onDrain); child.stdin.on('close', onClose);
    try {
      const accepted = child.stdin.write(bytes, failure => {if (failure) fail(); else {callbackDone = true; complete();}});
      drainDone = accepted; complete();
    } catch {fail();}
    // p remains outstanding until both the write callback and backpressure
    // drain complete; a response that arrives earlier is only staged.
  });
  return Object.freeze({
    async request(request) {
      if (ending || actualClosed || finalized) {const result = await completion; throw result.error || error('E_SSH_CLOSED');}
      need(!pending, 'E_SSH_BUSY');
      let bytes;
      try {
        need(plain(request) && count < REQUEST_COUNT, 'E_SSH_REQUEST');
        bytes = Buffer.from(JSON.stringify({id: count + 1, request}) + '\n'); need(bytes.length <= REQUEST_LIMIT, 'E_SSH_REQUEST_SIZE');
      } catch (failure) {stop(error(failure instanceof TransportError ? failure.code : 'E_SSH_REQUEST')); const result = await completion; throw result.error;}
      count += 1;
      return new Promise((resolveResponse, rejectResponse) => {
        const p = {id: count, resolve: resolveResponse, reject: rejectResponse, writeDone: false, hasResponse: false, settling: false, response: undefined, timer: null}; pending = p;
        p.timer = setTimeout(() => safeStop('E_SSH_TIMEOUT'), c.requestTimeoutMs);
        void (async () => {
          try {await check(files, directories); aborted(signal); if (fatal || actualClosed || ending) return; await write(bytes, p); p.writeDone = true; await settle(p);}
          catch (failure) {stop(error(failure instanceof TransportError ? failure.code : 'E_SSH_WRITE'));}
        })();
      });
    },
    async close() {
      if (!ending && !actualClosed) {
        if (pending) safeStop('E_SSH_CLOSED_EARLY');
        else {
          ending = true; closeTimer = setTimeout(() => safeStop('E_SSH_CLOSE_TIMEOUT'), CLOSE_DEADLINE_MS);
          try {child.stdin.end();} catch {safeStop('E_SSH_WRITE');}
        }
      }
      const result = await completion; if (result.error) throw result.error;
      return Object.freeze({format: 'tongzhou-backup-ssh-session-closed-v1', exitCode: 0, signal: null});
    },
  });
}
