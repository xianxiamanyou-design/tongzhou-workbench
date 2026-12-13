/** Trusted local maintenance only. This gate proves HTTP transport quiescence,
 * not backend task quiescence or protection from hostile same-UID/root peers.
 * Backend runtime/profile/readiness verification remains the manager's job.
 */
import fs from 'node:fs/promises';
import type {FileHandle} from 'node:fs/promises';
import {constants} from 'node:fs';
import type {BigIntStats} from 'node:fs';
import http from 'node:http';
import type {IncomingHttpHeaders, IncomingMessage, ServerResponse} from 'node:http';
import type {Duplex} from 'node:stream';
import net from 'node:net';
import {isIP} from 'node:net';
import {createHash, randomBytes, randomUUID, timingSafeEqual} from 'node:crypto';
import {dirname, isAbsolute, join, relative, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

export interface AdmissionProxyConfig {
  format: 'tongzhou-admission-proxy-v1'; serviceUid: number;
  nodePath: string; nodeSha256: string; sourcePath: string; sourceSha256: string;
  stateRoot: string; controlSocket: string; dataRoot: string;
  listenPort: number; upstreamPort: number; publicOrigin: string; edgeIp: '127.0.0.1';
  /** Explicit deployment opt-in; old configuration continues refusing upgrades. */
  sharedDraftWebSocket?: boolean;
}
export interface AdmissionStatus {
  format: 'tongzhou-admission-status-v1'; instanceId: string; attemptId: string | null;
  configurationIdentity: string; sourceIdentity: string;
  mode: 'closed' | 'draining' | 'drained' | 'open'; drained: boolean; activeRequests: number;
  completedRequests: number; failedRequests: number; cancelledRequests: number;
  tainted: boolean; stopping: boolean; error: string | null;
}
export type AdmissionCommand = {action: 'status'; instanceId?: string; attemptId?: string; ownerToken?: string} | {action: 'drain' | 'reopen' | 'cancel-drain'; instanceId: string; attemptId: string; ownerToken: string};
class AdmissionError extends Error {code: string; constructor(code: string) {super(code); this.code = code;}}
function need(condition: unknown, code: string): asserts condition {if (!condition) throw new AdmissionError(code);}
const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const sha = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const uuid = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(s);
const safeCode = (e: unknown, fallback: string) => e instanceof AdmissionError ? e.code : fallback;
const sameInode = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino;
const sameFile = (a: BigIntStats, b: BigIntStats) => sameInode(a, b) && a.size === b.size && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs && a.mode === b.mode && a.uid === b.uid && a.nlink === b.nlink;
const beneath = (a: string, b: string) => {const p = relative(a, b); return !p || p !== '..' && !p.startsWith('../') && !isAbsolute(p);};
function path(value: unknown): asserts value is string {need(typeof value === 'string' && isAbsolute(value) && resolve(value) === value && value.length <= 4096 && !/[\\\x00-\x1f\x7f]/.test(value), 'E_ADMISSION_PATH');}
function fields(value: unknown, required: string[], optional: string[] = []): asserts value is Record<string, any> {need(value !== null && typeof value === 'object' && !Array.isArray(value) && required.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => required.includes(key) || optional.includes(key)), 'E_ADMISSION_FIELDS');}
export function parseAdmissionProxyConfig(raw: unknown): Readonly<AdmissionProxyConfig> {
  fields(raw, ['format', 'serviceUid', 'nodePath', 'nodeSha256', 'sourcePath', 'sourceSha256', 'stateRoot', 'controlSocket', 'dataRoot', 'listenPort', 'upstreamPort', 'publicOrigin', 'edgeIp'], ['sharedDraftWebSocket']);
  need(raw.sharedDraftWebSocket === undefined || typeof raw.sharedDraftWebSocket === 'boolean', 'E_ADMISSION_CONFIG');
  need(raw.format === 'tongzhou-admission-proxy-v1' && Number.isSafeInteger(raw.serviceUid) && raw.serviceUid > 0 && sha(raw.nodeSha256) && sha(raw.sourceSha256) && raw.edgeIp === '127.0.0.1', 'E_ADMISSION_CONFIG');
  for (const key of ['nodePath', 'sourcePath', 'stateRoot', 'controlSocket', 'dataRoot']) path(raw[key]);
  need(dirname(raw.controlSocket) === raw.stateRoot && Buffer.byteLength(raw.controlSocket) <= 100 && !['identity.json', '.proxy.lock'].includes(relative(raw.stateRoot, raw.controlSocket)), 'E_CONTROL_PATH');
  need(!beneath(raw.stateRoot, raw.dataRoot) && !beneath(raw.dataRoot, raw.stateRoot) && ![raw.sourcePath, raw.nodePath].some(file => beneath(raw.stateRoot, file) || beneath(raw.dataRoot, file)), 'E_ADMISSION_OVERLAP');
  const port = (p: unknown) => typeof p === 'number' && Number.isInteger(p) && p >= 1024 && p <= 65535; need(port(raw.listenPort) && port(raw.upstreamPort) && raw.listenPort !== raw.upstreamPort, 'E_ADMISSION_PORT');
  need(typeof raw.publicOrigin === 'string' && raw.publicOrigin.length <= 2048, 'E_ADMISSION_ORIGIN'); let origin: URL; try {origin = new URL(raw.publicOrigin);} catch {throw new AdmissionError('E_ADMISSION_ORIGIN');}
  need(origin.protocol === 'https:' && !origin.username && !origin.password && origin.pathname === '/' && !origin.search && !origin.hash && origin.origin === raw.publicOrigin, 'E_ADMISSION_ORIGIN');
  return Object.freeze({...raw}) as Readonly<AdmissionProxyConfig>;
}
async function directory(root: string, uid: number, immutable = false) {
  path(root); for (let at = root;; at = dirname(at)) {const s = await fs.lstat(at, {bigint: true}); need(s.isDirectory() && !s.isSymbolicLink() && (s.uid === 0n || s.uid === BigInt(uid)) && !(s.mode & 0o022n), 'E_ADMISSION_DIRECTORY'); if (at === root && !immutable) need(s.uid === BigInt(uid) && (s.mode & 0o7777n) === 0o700n, 'E_ADMISSION_PRIVATE'); if (dirname(at) === at) break;} return fs.lstat(root, {bigint: true});
}
const privateFile = (s: BigIntStats, uid: number) => s.isFile() && s.nlink === 1n && s.uid === BigInt(uid) && (s.mode & 0o7777n) === 0o600n;
async function readFileBounded(file: string, limit: number, owner: number, immutable = false) {
  await directory(dirname(file), owner, immutable); const s = await fs.lstat(file, {bigint: true}); need(s.isFile() && !s.isSymbolicLink() && s.nlink === 1n && s.uid === BigInt(owner) && s.size <= BigInt(limit) && (immutable ? !(s.mode & 0o022n) : privateFile(s, owner)), 'E_ADMISSION_FILE'); const h = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {need(sameFile(s, await h.stat({bigint: true})), 'E_ADMISSION_FILE_CHANGED'); const buffer = Buffer.alloc(limit + 1); let total = 0; for (;;) {need(total <= limit, 'E_ADMISSION_SIZE'); const r = await h.read(buffer, total, buffer.length - total, null); if (!r.bytesRead) break; total += r.bytesRead;} need(sameFile(s, await h.stat({bigint: true})) && sameFile(s, await fs.lstat(file, {bigint: true})), 'E_ADMISSION_FILE_CHANGED'); return {bytes: buffer.subarray(0, total), identity: s};} finally {await h.close();}
}
async function stableHash(file: string, owner: number) {await directory(dirname(file), owner, true); const s = await fs.lstat(file, {bigint: true}); need(s.isFile() && !s.isSymbolicLink() && s.nlink === 1n && s.uid === BigInt(owner) && !(s.mode & 0o022n), 'E_ADMISSION_PROGRAM'); const h = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW); try {need(sameFile(s, await h.stat({bigint: true})), 'E_ADMISSION_PROGRAM_CHANGED'); const hash = createHash('sha256'), buffer = Buffer.alloc(65536); let total = 0n; for (;;) {const r = await h.read(buffer, 0, buffer.length, null); if (!r.bytesRead) break; total += BigInt(r.bytesRead); hash.update(buffer.subarray(0, r.bytesRead));} need(total === s.size && sameFile(s, await h.stat({bigint: true})) && sameFile(s, await fs.lstat(file, {bigint: true})), 'E_ADMISSION_PROGRAM_CHANGED'); return {sha256: hash.digest('hex'), identity: s};} finally {await h.close();}}
async function exists(file: string) {try {return await fs.lstat(file, {bigint: true});} catch (e: any) {if (e.code === 'ENOENT') return null; throw e;}}
async function syncDirectory(root: string) {const h = await fs.open(root, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY); try {await h.sync();} finally {await h.close();}}
async function writeAll(h: FileHandle, bytes: Buffer) {for (let at = 0; at < bytes.length;) {const r = await h.write(bytes, at, bytes.length - at, at); need(r.bytesWritten > 0, 'E_STATE_WRITE'); at += r.bytesWritten;}}
/** No replace. Uncommitted nlink=2 files and unknown temps fail closed on boot. */
async function publish(root: string, name: string, value: unknown, uid: number, rootIdentity: BigIntStats) {
  const fixed = async () => need(sameInode(rootIdentity, await directory(root, uid)), 'E_STATE_DIRECTORY_CHANGED'); await fixed(); const canonical = join(root, name), temp = join(root, `.publish-${randomUUID()}`); need(!await exists(canonical), 'E_STATE_EXISTS'); await fixed(); const h = await fs.open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); const original = await h.stat({bigint: true});
  try {need(privateFile(original, uid), 'E_STATE_FILE'); await writeAll(h, Buffer.from(JSON.stringify(value) + '\n')); await h.sync(); await fixed(); need(sameInode(original, await fs.lstat(temp, {bigint: true})), 'E_STATE_CHANGED'); await fs.link(temp, canonical); await syncDirectory(root); await fixed(); const current = await fs.lstat(canonical, {bigint: true}); need(sameInode(original, current) && current.nlink === 2n && sameInode(current, await fs.lstat(temp, {bigint: true})), 'E_STATE_CHANGED'); await fs.unlink(temp); await syncDirectory(root); await fixed(); await h.close(); const final = await fs.lstat(canonical, {bigint: true}); need(sameInode(original, final) && privateFile(final, uid), 'E_STATE_CHANGED'); return final;} catch {try {await h.close();} catch {} throw new AdmissionError('E_STATE_PUBLICATION');}
}
const hop = new Set(['connection', 'proxy-connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
const untrustedForward = (key: string) => key === 'forwarded' || key.startsWith('x-forwarded-') || ['x-real-ip', 'x-client-ip', 'client-ip', 'true-client-ip', 'cf-connecting-ip', 'fastly-client-ip'].includes(key);
function connectionTokens(headers: IncomingHttpHeaders) {const value = headers.connection; const list = value ? value.split(',').map(s => s.trim().toLowerCase()) : []; need(list.every(s => /^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(s)), 'E_HTTP_CONNECTION'); return new Set(list);}
function strip(headers: IncomingHttpHeaders, request = false): IncomingHttpHeaders {const extra = connectionTokens(headers), out: IncomingHttpHeaders = {}; for (const [key, value] of Object.entries(headers)) if (!hop.has(key) && !extra.has(key) && !(request && (untrustedForward(key) || key === 'expect'))) out[key] = value; return out;}
function validateRequest(req: IncomingMessage, config: Readonly<AdmissionProxyConfig>) {
  const raw = new Map<string, string[]>(); for (let i = 0; i < req.rawHeaders.length; i += 2) {const key = req.rawHeaders[i].toLowerCase(); raw.set(key, [...(raw.get(key) ?? []), req.rawHeaders[i + 1]]);}
  const one = (key: string, required = true) => {const values = raw.get(key) ?? []; need(values.length === (required ? 1 : values.length ? 1 : 0), 'E_HTTP_HEADERS'); return values[0];};
  const host = new URL(config.publicOrigin).host, peer = req.socket.remoteAddress?.replace(/^::ffff:/, ''); need(peer === config.edgeIp && one('host') === host && one('x-forwarded-proto') === 'https', 'E_HTTP_EDGE'); const client = one('x-forwarded-for'); need(typeof client === 'string' && isIP(client), 'E_HTTP_CLIENT_IP'); const origin = one('origin', false), forwardedHost = one('x-forwarded-host', false); need((origin === undefined || origin === config.publicOrigin) && (forwardedHost === undefined || forwardedHost === host) && req.headers['sec-fetch-site'] !== 'cross-site', 'E_HTTP_ORIGIN');
  for (const key of ['authorization', 'cookie', 'connection', 'content-type', 'sec-fetch-site']) one(key, false); need(!raw.has('forwarded'), 'E_HTTP_HEADERS'); need(typeof req.url === 'string' && req.url.startsWith('/') && !req.url.startsWith('//') && !/[\\#\x00-\x20\x7f]/.test(req.url), 'E_HTTP_TARGET'); const tokens = connectionTokens(req.headers); need(![...tokens].some(key => ['host', 'origin', 'cookie', 'authorization', 'content-length', 'content-type', 'x-csrf-token', 'x-xsrf-token', 'x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-host'].includes(key)), 'E_HTTP_CONNECTION');
  const headers = strip(req.headers, true); headers.host = host; headers['x-forwarded-for'] = client; headers['x-forwarded-proto'] = 'https'; headers['x-forwarded-host'] = host; return headers;
}
const SHARED_DRAFT_SOCKET = '/api/shared-drafts/ws', WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11', MAX_WS_FRAME = 2 * 1024 * 1024 + 65536;
function singleHandshakeHeader(message: IncomingMessage, key: string, required = true) {
  const values: string[] = []; for (let at = 0; at < message.rawHeaders.length; at += 2) if (message.rawHeaders[at].toLowerCase() === key) values.push(message.rawHeaders[at + 1]);
  need(values.length === (required ? 1 : values.length ? 1 : 0), 'E_HTTP_WS_HEADERS'); return values[0];
}
function validateSharedDraftUpgrade(req: IncomingMessage, config: Readonly<AdmissionProxyConfig>) {
  const headers = validateRequest(req, config);
  need(req.method === 'GET' && req.httpVersion === '1.1' && req.url === SHARED_DRAFT_SOCKET && singleHandshakeHeader(req, 'origin') === config.publicOrigin, 'E_HTTP_WS_TARGET');
  need(![...connectionTokens(req.headers)].some(token => token.startsWith('sec-websocket-')), 'E_HTTP_WS_HEADERS');
  need(singleHandshakeHeader(req, 'upgrade')?.toLowerCase() === 'websocket' && singleHandshakeHeader(req, 'sec-websocket-version') === '13' && connectionTokens(req.headers).has('upgrade'), 'E_HTTP_WS_VERSION');
  const key = singleHandshakeHeader(req, 'sec-websocket-key'); need(typeof key === 'string' && /^[A-Za-z0-9+/]{22}==$/.test(key) && Buffer.from(key, 'base64').length === 16 && Buffer.from(key, 'base64').toString('base64') === key, 'E_HTTP_WS_KEY');
  for (const name of ['sec-websocket-protocol', 'sec-websocket-extensions']) singleHandshakeHeader(req, name, false);
  need(!['content-length', 'transfer-encoding', 'expect', 'sec-websocket-accept'].some(name => req.headers[name] !== undefined), 'E_HTTP_WS_HEADERS');
  const protocols = req.headers['sec-websocket-protocol']; need(protocols === undefined || typeof protocols === 'string' && protocols.split(',').every(value => /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(value.trim())), 'E_HTTP_WS_PROTOCOL');
  delete headers['sec-websocket-extensions']; headers.connection = 'Upgrade'; headers.upgrade = 'websocket'; return {headers, key, protocols: new Set(protocols?.split(',').map(value => value.trim()) ?? [])};
}
function validSharedDraftResponse(response: IncomingMessage, key: string, protocols: Set<string>) {
  need(response.statusCode === 101 && singleHandshakeHeader(response, 'upgrade')?.toLowerCase() === 'websocket' && connectionTokens(response.headers).has('upgrade'), 'E_HTTP_WS_RESPONSE');
  singleHandshakeHeader(response, 'connection'); const accept = singleHandshakeHeader(response, 'sec-websocket-accept');
  need(accept === createHash('sha1').update(key + WS_GUID).digest('base64') && singleHandshakeHeader(response, 'sec-websocket-extensions', false) === undefined, 'E_HTTP_WS_RESPONSE');
  const protocol = singleHandshakeHeader(response, 'sec-websocket-protocol', false); need(protocol === undefined || protocols.has(protocol), 'E_HTTP_WS_RESPONSE');
  const headers = strip(response.headers); headers.connection = 'Upgrade'; headers.upgrade = 'websocket'; headers['sec-websocket-accept'] = accept; return headers;
}
function websocketMaintenanceFrame(masked: boolean) {
  const payload = Buffer.from([0x03, 0xf4, ...Buffer.from('maintenance; retain local draft')]); // 1012, never an application ACK.
  if (!masked) return Buffer.concat([Buffer.from([0x88, payload.length]), payload]);
  const mask = randomBytes(4), data = Buffer.from(payload); for (let at = 0; at < data.length; at++) data[at] ^= mask[at % 4]; return Buffer.concat([Buffer.from([0x88, 0x80 | payload.length]), mask, data]);
}
/** Frame-boundary relay so maintenance cannot insert a Close in a partial frame.
 * Bounded buffering also prevents one socket consuming unbounded gate memory.
 * This gate never interprets or acknowledges shared-draft application updates.
 */
class SharedDraftFrameRelay {
  private pending: Buffer = Buffer.alloc(0); private closing = false; private closeSent = false;
  constructor(private masked: boolean, private forward: (bytes: Buffer) => void, private maintenance: () => void, private closed: () => void = () => {}) {}
  push(bytes: Buffer) {
    // Process chunks without concatenating a hostile multi-frame chunk without a bound.
    for (let offset = 0; offset < bytes.length;) {
      const take = Math.min(bytes.length - offset, MAX_WS_FRAME + 14 - this.pending.length); need(take > 0, 'E_HTTP_WS_FRAME');
      this.pending = Buffer.concat([this.pending, bytes.subarray(offset, offset + take)]); offset += take; this.flush();
    }
  }
  private flush() {
    for (;;) {
      if (this.pending.length < 2) break;
      const first = this.pending[0], second = this.pending[1], opcode = first & 15, control = opcode >= 8;
      need(!(first & 0x70) && [0,1,2,8,9,10].includes(opcode) && Boolean(second & 128) === this.masked && (!control || Boolean(first & 128)), 'E_HTTP_WS_FRAME');
      let length = second & 127, header = 2;
      if (length === 126) {if (this.pending.length < 4) break; length = this.pending.readUInt16BE(2); header = 4; need(length >= 126, 'E_HTTP_WS_FRAME');}
      else if (length === 127) {if (this.pending.length < 10) break; const large = this.pending.readBigUInt64BE(2); need(large >= 65536n && large <= BigInt(MAX_WS_FRAME), 'E_HTTP_WS_FRAME'); length = Number(large); header = 10;}
      need(length <= MAX_WS_FRAME && (!control || length <= 125), 'E_HTTP_WS_FRAME'); const total = header + (this.masked ? 4 : 0) + length; if (this.pending.length < total) break;
      const frame = this.pending.subarray(0, total); this.pending = this.pending.subarray(total); if (opcode === 8) this.closed();
      if (!this.closeSent || opcode === 8 || opcode === 10) this.forward(frame);
      if (!this.pending.length) this.flushMaintenance();
    }
  }
  requestMaintenance() {this.closing = true; if (!this.pending.length) this.flushMaintenance();}
  private flushMaintenance() {if (this.closing && !this.closeSent) {this.closeSent = true; this.maintenance();}}
}
function refuse(res: ServerResponse, status: number, error: string) {if (!res.headersSent) {res.writeHead(status, {'content-type': 'application/json', 'connection': 'close', 'cache-control': 'no-store'}); res.end(JSON.stringify({error}));} else res.destroy();}

async function startAdmissionProxyInternal(configPath: string, options: {testOwnerUid?: number} = {}) {
  const owner = options.testOwnerUid ?? 0, uid = process.getuid?.(); need(uid !== undefined && process.platform !== 'win32', 'E_POSIX_REQUIRED'); path(configPath); const loaded = await readFileBounded(configPath, 32768, owner, true); let raw: unknown; try {raw = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(loaded.bytes));} catch {throw new AdmissionError('E_ADMISSION_JSON');} const config = parseAdmissionProxyConfig(raw);
  need(config.serviceUid === uid && config.sourcePath === fileURLToPath(import.meta.url) && config.nodePath === process.execPath && !beneath(config.stateRoot, configPath) && !beneath(config.dataRoot, configPath), 'E_ADMISSION_CONTEXT'); const source = await stableHash(config.sourcePath, owner), node = await stableHash(config.nodePath, owner); need(source.sha256 === config.sourceSha256 && node.sha256 === config.nodeSha256, 'E_ADMISSION_PROGRAM_CHANGED');
  const stateIdentity = await directory(config.stateRoot, uid), dataIdentity = await directory(config.dataRoot, uid), configurationIdentity = digest(loaded.bytes), sourceIdentity = digest(config.sourceSha256 + config.nodeSha256), instanceId = randomUUID(), pins = new Map<string, BigIntStats>([[configPath, loaded.identity], [config.sourcePath, source.identity], [config.nodePath, node.identity]]), processLockPath = join(config.stateRoot, '.proxy.lock');
  const identity = {format: 'tongzhou-admission-identity-v1', configurationIdentity, sourceIdentity, serviceUid: uid, dataRootHash: digest(config.dataRoot)}, identityPath = join(config.stateRoot, 'identity.json'), histories = await fs.readdir(config.stateRoot), records = new Map<string, any>(), usedAttempts = new Set<string>(); need(histories.length <= 10000, 'E_STATE_CAPACITY');
  const markerName = (kind: string, instance: string, attempt: string) => `${kind === 'reopen' ? 'opened' : kind === 'cancel-drain' ? 'cancelled' : 'closed'}-${instance}-${attempt}.json`;
  for (const name of histories) {need(name === 'identity.json' || /^(?:closed|opened|cancelled)-[a-f0-9-]{36}-[a-f0-9-]{36}\.json$/.test(name), 'E_STATE_UNKNOWN'); const record = await readFileBounded(join(config.stateRoot, name), 4096, uid); let value: any; try {value = JSON.parse(record.bytes.toString());} catch {throw new AdmissionError('E_STATE_UNKNOWN');} if (name === 'identity.json') need(JSON.stringify(value) === JSON.stringify(identity), 'E_STATE_IDENTITY'); else {fields(value, ['format', 'kind', 'instanceId', 'attemptId', 'configurationIdentity', 'sourceIdentity', 'dataRootHash', 'ownerTokenHash']); need(value.format === 'tongzhou-admission-closed-v1' && ['drain', 'shutdown', 'reopen', 'cancel-drain'].includes(value.kind) && uuid(value.instanceId) && uuid(value.attemptId) && sha(value.ownerTokenHash) && value.configurationIdentity === configurationIdentity && value.sourceIdentity === sourceIdentity && value.dataRootHash === identity.dataRootHash && name === markerName(value.kind, value.instanceId, value.attemptId), 'E_STATE_IDENTITY'); records.set(name, value);} pins.set(join(config.stateRoot, name), record.identity);}
  for (const value of records.values()) if (['reopen', 'cancel-drain'].includes(value.kind)) {const closed = records.get(markerName('drain', value.instanceId, value.attemptId)); need(closed?.kind === 'drain' && closed.ownerTokenHash === value.ownerTokenHash, 'E_STATE_IDENTITY');}
  need(!await exists(config.controlSocket) && !await exists(processLockPath), 'E_STATE_BUSY'); if (!histories.length) pins.set(identityPath, await publish(config.stateRoot, 'identity.json', identity, uid, stateIdentity)); else need(histories.includes('identity.json'), 'E_STATE_UNKNOWN');
  let lock: FileHandle | undefined, lockIdentity: BigIntStats | undefined, socketIdentity: BigIntStats | undefined, mode: AdmissionStatus['mode'] = 'closed', active = 0, completed = 0, failed = 0, cancelled = 0, tainted = false, stopping = false, error: string | null = null, current: {attemptId: string; ownerTokenHash: string; marked: boolean} | undefined; let queue = Promise.resolve(), closePromise: Promise<void> | undefined; const quiet: (() => void)[] = [], controls = new Set<net.Socket>(), refusedControls = new Set<net.Socket>(), sharedDraftTunnels = new Set<{drain: () => void}>();
  const drainSharedDraftTunnels = () => {for (const tunnel of sharedDraftTunnels) tunnel.drain();};
  const taint = (e: unknown) => {tainted = true; mode = 'closed'; error = safeCode(e, 'E_ADMISSION_UNCERTAIN'); drainSharedDraftTunnels();};
  const status = (): AdmissionStatus => ({format: 'tongzhou-admission-status-v1', instanceId, attemptId: current?.attemptId ?? null, configurationIdentity, sourceIdentity, mode, drained: !tainted && current?.marked === true && active === 0 && mode === 'drained', activeRequests: active, completedRequests: completed, failedRequests: failed, cancelledRequests: cancelled, tainted, stopping, error});
  const verifyOwned = async () => {
    need(sameInode(stateIdentity, await directory(config.stateRoot, uid)), 'E_ADMISSION_DIRECTORY_CHANGED');
    if (lock) need(lockIdentity && sameFile(lockIdentity, await lock.stat({bigint: true})) && sameFile(lockIdentity, await fs.lstat(processLockPath, {bigint: true})), 'E_PROCESS_LOCK_CHANGED');
    if (socketIdentity) {const s = await fs.lstat(config.controlSocket, {bigint: true}); need(sameInode(socketIdentity, s) && s.isSocket() && s.uid === BigInt(uid) && (s.mode & 0o7777n) === 0o700n && s.nlink === 1n, 'E_CONTROL_SOCKET_CHANGED');}
  };
  const verify = async () => {try {await verifyOwned(); need(sameInode(dataIdentity, await directory(config.dataRoot, uid)), 'E_ADMISSION_DIRECTORY_CHANGED'); for (const [file, expected] of pins) {if ([configPath, config.sourcePath, config.nodePath].includes(file)) await directory(dirname(file), owner, true); need(sameFile(expected, await fs.lstat(file, {bigint: true})), 'E_ADMISSION_INPUT_CHANGED');}} catch (e) {taint(e); throw e;}};
  const noColdLock = async () => {need(!await exists(join(config.dataRoot, '.tongzhou-cold-backup.lock')), 'E_BACKEND_COLD_LOCK');};
  const serialized = <T,>(task: () => Promise<T>): Promise<T> => {const next = queue.then(task); queue = next.then(() => undefined, () => undefined); return next;};
  const mark = async (kind: 'drain' | 'shutdown' | 'reopen' | 'cancel-drain', attemptId: string, ownerTokenHash: string) => {try {need(pins.size < 10000, 'E_STATE_CAPACITY'); const name = markerName(kind, instanceId, attemptId); pins.set(join(config.stateRoot, name), await publish(config.stateRoot, name, {format: 'tongzhou-admission-closed-v1', kind, instanceId, attemptId, configurationIdentity, sourceIdentity, dataRootHash: identity.dataRootHash, ownerTokenHash}, uid, stateIdentity));} catch (e) {taint(e); throw e;}};
  const becomeDrained = () => {if (!active && current?.marked && !tainted && mode !== 'open') mode = 'drained'; if (!active) for (const resolve of quiet.splice(0)) resolve();};
  const ready = () => new Promise<void>((accept, reject) => {const agent = new http.Agent({keepAlive: false, maxSockets: 1}); let requestClosed = false, responseClosed = true, successful = false, resultError = false, response: IncomingMessage | undefined; const settled = () => {if (requestClosed && responseClosed) {clearTimeout(deadline); agent.destroy(); successful && !resultError ? accept() : reject(new AdmissionError('E_BACKEND_NOT_READY'));}}; const req = http.request({host: '127.0.0.1', port: config.upstreamPort, method: 'HEAD', path: '/', agent, headers: {host: new URL(config.publicOrigin).host, 'x-forwarded-for': '127.0.0.1', 'x-forwarded-proto': 'https', 'x-forwarded-host': new URL(config.publicOrigin).host}}, res => {response = res; responseClosed = false; res.resume(); res.once('end', () => {successful = res.statusCode === 200 && res.complete;}); res.once('error', () => {resultError = true;}); res.once('close', () => {responseClosed = true; settled();});}); const deadline = setTimeout(() => {resultError = true; response?.destroy(); req.destroy();}, 1500); req.once('error', () => {resultError = true;}); req.once('close', () => {requestClosed = true; settled();}); req.end();});
  const command = async (raw: unknown) => serialized(async () => {
    try {fields(raw, ['action'], ['instanceId', 'attemptId', 'ownerToken']);} catch {throw new AdmissionError('E_CONTROL_FIELDS');} need(['status', 'drain', 'reopen', 'cancel-drain'].includes(raw.action), 'E_CONTROL_ACTION'); await verify();
    if (raw.action === 'status' && Object.keys(raw).length === 1) {becomeDrained(); return status();}
    need(uuid(raw.instanceId) && uuid(raw.attemptId) && sha(raw.ownerToken), 'E_CONTROL_FIELDS'); need(raw.instanceId === instanceId, 'E_CONTROL_INSTANCE'); const tokenHash = digest(raw.ownerToken); if (current) need(timingSafeEqual(Buffer.from(current.ownerTokenHash, 'hex'), Buffer.from(tokenHash, 'hex')), 'E_CONTROL_OWNER');
    if (raw.action === 'status') {need(current && raw.attemptId === current.attemptId, 'E_CONTROL_ATTEMPT'); becomeDrained(); return status();}
    need(!tainted && !stopping, 'E_CONTROL_CLOSED');
    if (raw.action === 'drain') {
      if (current?.attemptId === raw.attemptId) {need(mode !== 'open', 'E_CONTROL_ATTEMPT_OPENED'); becomeDrained(); return status();}
      need(!current || mode === 'open', 'E_CONTROL_ATTEMPT'); need(!usedAttempts.has(raw.attemptId), 'E_CONTROL_ATTEMPT_REUSED'); mode = 'draining'; current = {attemptId: raw.attemptId, ownerTokenHash: tokenHash, marked: false}; usedAttempts.add(raw.attemptId); drainSharedDraftTunnels(); await mark('drain', current.attemptId, tokenHash); current.marked = true; becomeDrained(); return status();
    }
    const cancellation = raw.action === 'cancel-drain'; need(current && current.attemptId === raw.attemptId && current.marked && (mode === 'drained' || mode === 'open' || cancellation && mode === 'draining') && (cancellation || active === 0), 'E_CONTROL_NOT_DRAINED'); const opening = current; const authorized = () => need(!tainted && !stopping && current === opening && current.attemptId === raw.attemptId && current.ownerTokenHash === tokenHash && current.marked && (mode === 'drained' || cancellation && mode === 'draining') && (cancellation || active === 0), 'E_CONTROL_CLOSED'); await noColdLock(); if (mode === 'open') return status(); authorized(); await ready(); authorized(); await verify(); authorized(); await noColdLock(); authorized(); await mark(cancellation ? 'cancel-drain' : 'reopen', current.attemptId, tokenHash); authorized(); await verify(); authorized(); await noColdLock(); authorized(); mode = 'open'; return status();
  });
  const handle = async (req: IncomingMessage, res: ServerResponse, expectContinue = false) => {
    if (mode !== 'open' || stopping || tainted) {refuse(res, 503, 'E_ADMISSION_CLOSED'); return;}
    let headers: IncomingHttpHeaders; try {headers = validateRequest(req, config); await verify(); await noColdLock();} catch (e) {const c = safeCode(e, 'E_HTTP_INVALID'); if (!c.startsWith('E_HTTP_')) taint(e); refuse(res, c.startsWith('E_HTTP_') ? 403 : 503, c); return;}
    if (mode !== 'open' || stopping || tainted) {refuse(res, 503, 'E_ADMISSION_CLOSED'); return;} if (res.destroyed || req.aborted || req.destroyed && !req.complete) return;
    active++; let inputDone = req.destroyed && req.complete, outputDone = false, upstreamDone = false, responseDone = true, released = false, outcome: 'complete' | 'failed' | 'cancelled' = 'complete', upstreamResponse: IncomingMessage | undefined;
    const settle = () => {if (!released && inputDone && outputDone && upstreamDone && responseDone) {released = true; req.socket.off('close', peerClosed); active--; if (outcome === 'complete') completed++; else if (outcome === 'failed') failed++; else cancelled++; becomeDrained();}};
    const agent = new http.Agent({keepAlive: false, maxSockets: 1}), upstream = http.request({host: '127.0.0.1', port: config.upstreamPort, method: req.method, path: req.url, headers, agent, maxHeaderSize: 16384}, response => {
      upstreamResponse = response; responseDone = false; response.once('end', () => {if (!response.complete) fail(); else if (!upstream.writableFinished) {req.unpipe(upstream); req.resume(); upstream.destroy();}}); response.once('close', () => {responseDone = true; if (!response.complete && outcome === 'complete') fail(); settle();}); response.once('error', fail);
      if (res.destroyed) {response.destroy(); return;} try {res.writeHead(response.statusCode ?? 502, strip(response.headers)); res.flushHeaders(); response.pipe(res);} catch {fail();}
    });
    const fail = () => {if (outcome !== 'cancelled') outcome = 'failed'; req.unpipe(upstream); req.resume(); upstreamResponse?.destroy(); upstream.destroy(); refuse(res, 502, 'E_UPSTREAM_FAILED'); settle();};
    // A final early response can detach Node's incoming message from the HTTP
    // parser. If its peer closes before the body completes, settle the readable
    // explicitly; never infer upload completion merely from response.finish.
    const peerClosed = () => {if ((!req.complete || !res.writableFinished) && outcome === 'complete') outcome = 'cancelled'; req.destroy(); res.destroy(); upstreamResponse?.destroy(); upstream.destroy();}; req.socket.once('close', peerClosed);
    upstream.once('error', fail); upstream.once('close', () => {upstreamDone = true; agent.destroy(); if (!inputDone) {req.unpipe(upstream); req.resume();} settle();});
    req.once('close', () => {if (!req.complete) {if (outcome === 'complete') outcome = 'cancelled'; req.unpipe(upstream); upstreamResponse?.destroy(); upstream.destroy(); res.destroy();} inputDone = true; settle();}); req.once('error', () => {if (outcome === 'complete') outcome = 'cancelled'; upstreamResponse?.destroy(); upstream.destroy(); res.destroy();});
    res.once('close', () => {outputDone = true; if (!res.writableFinished) {if (outcome === 'complete') outcome = 'cancelled'; req.unpipe(upstream); req.resume(); upstreamResponse?.destroy(); upstream.destroy();} settle();});
    if (expectContinue) res.writeContinue(); req.pipe(upstream);
  };
  const upgradeSharedDraft = async (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    let refused = false; const reject = (status: number) => {if (refused) return; refused = true; if (socket.writable) socket.end(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); else socket.destroy();};
    if (mode !== 'open' || stopping || tainted) {reject(503); return;}
    if (!config.sharedDraftWebSocket) {reject(405); return;} socket.pause();
    let handshake: ReturnType<typeof validateSharedDraftUpgrade>;
    try {handshake = validateSharedDraftUpgrade(req, config); need(head.length <= MAX_WS_FRAME + 14, 'E_HTTP_WS_FRAME'); await verify(); await noColdLock();}
    catch (e) {const code = safeCode(e, 'E_HTTP_WS_INVALID'); if (!code.startsWith('E_HTTP_')) taint(e); reject(code.startsWith('E_HTTP_') ? 403 : 503); return;}
    if (mode !== 'open' || stopping || tainted) {reject(503); return;} if (socket.destroyed) return;
    if (sharedDraftTunnels.size >= 5) {reject(429); return;}
    active++; let clientClosed = false, clientCloseFrame = false, backendCloseFrame = false, backendClosed = true, requestClosed = false, responseClosed = true, released = false, upgraded = false, draining = false;
    let outcome: 'complete' | 'failed' | 'cancelled' = 'complete', backend: Duplex | undefined, backendResponse: IncomingMessage | undefined, downstream: SharedDraftFrameRelay | undefined;
    let deadline: NodeJS.Timeout | undefined, closeDeadline: NodeJS.Timeout | undefined;
    const settle = () => {if (!released && clientClosed && backendClosed && requestClosed && responseClosed) {released = true; clearTimeout(deadline); clearTimeout(closeDeadline); sharedDraftTunnels.delete(tunnel); active--; if (outcome === 'complete') completed++; else if (outcome === 'failed') failed++; else cancelled++; becomeDrained();}};
    const fail = (status = 502) => {if (outcome !== 'cancelled') outcome = 'failed'; if (!upgraded) reject(status); else socket.destroy(); backendResponse?.destroy(); backend?.destroy(); upstream.destroy(); settle();};
    const write = (target: Duplex, source: Duplex, bytes: Buffer) => {if (target.destroyed || !target.writable) {fail(); return;} if (!target.write(bytes)) {source.pause(); target.once('drain', () => {if (!source.destroyed) source.resume();});}};
    const tunnel = {drain: () => {
      if (draining) return; draining = true;
      if (!upgraded) {outcome = 'cancelled'; reject(503); upstream.destroy(); return;}
      downstream?.requestMaintenance();
      // Close frames get a bounded chance to finish. Destruction is still not
      // quiet until both actual socket-close events have been observed.
      closeDeadline = setTimeout(() => {outcome = 'cancelled'; backend?.destroy(); socket.destroy(); upstream.destroy();}, 5000); closeDeadline.unref();
    }}; sharedDraftTunnels.add(tunnel);
    const agent = new http.Agent({keepAlive: false, maxSockets: 1});
    const upstream = http.request({host: '127.0.0.1', port: config.upstreamPort, method: 'GET', path: SHARED_DRAFT_SOCKET, headers: handshake.headers, agent, maxHeaderSize: 16384});
    socket.once('error', () => {outcome = 'cancelled'; backend?.destroy(); upstream.destroy();});
    socket.once('close', () => {clientClosed = true; if (!(clientCloseFrame && backendCloseFrame) && outcome === 'complete') outcome = 'cancelled'; backend?.destroy(); upstream.destroy(); settle();});
    socket.once('end', () => {if (backend && !backend.destroyed) backend.end(); else upstream.destroy();});
    upstream.once('socket', transport => {backend = transport; backendClosed = false; transport.once('error', () => {if (outcome !== 'cancelled') outcome = 'failed';}); transport.once('close', () => {backendClosed = true; if (upgraded && !socket.destroyed) socket.end(); settle();});});
    upstream.once('response', response => {backendResponse = response; responseClosed = false; outcome = 'failed'; clearTimeout(deadline); const status = response.statusCode ?? 502; reject(status >= 400 && status <= 599 ? status : 502); response.resume(); response.once('error', () => fail()); response.once('close', () => {responseClosed = true; upstream.destroy(); settle();});});
    upstream.once('upgrade', (response, transport, initial) => {
      clearTimeout(deadline); if (draining || mode !== 'open' || stopping || tainted || socket.destroyed) {outcome = 'cancelled'; transport.destroy(); reject(503); return;}
      let headers: IncomingHttpHeaders; try {headers = validSharedDraftResponse(response, handshake.key, handshake.protocols);} catch {transport.destroy(); fail(); return;}
      upgraded = true; backend = transport;
      try {let header = 'HTTP/1.1 101 Switching Protocols\r\n'; for (const [key, value] of Object.entries(headers)) if (value !== undefined) for (const item of Array.isArray(value) ? value : [value]) {need(!/[\r\n]/.test(String(item)), 'E_HTTP_WS_RESPONSE'); header += `${key}: ${item}\r\n`;} socket.write(header + '\r\n');
        const upstreamFrames = new SharedDraftFrameRelay(true, bytes => write(transport, socket, bytes), () => write(transport, socket, websocketMaintenanceFrame(true)), () => {clientCloseFrame = true;});
        downstream = new SharedDraftFrameRelay(false, bytes => write(socket, transport, bytes), () => write(socket, transport, websocketMaintenanceFrame(false)), () => {backendCloseFrame = true;});
        socket.on('data', bytes => {try {upstreamFrames.push(bytes);} catch {fail();}}); transport.on('data', bytes => {try {downstream!.push(bytes);} catch {fail();}});
        transport.once('end', () => {if (!socket.destroyed) socket.end();}); transport.once('error', () => fail());
        if (head.length) upstreamFrames.push(head); if (initial.length) downstream.push(initial); socket.resume(); transport.resume();
      } catch {fail();}
    });
    upstream.once('error', () => fail()); upstream.once('close', () => {requestClosed = true; agent.destroy(); settle();});
    deadline = setTimeout(() => fail(), 3000); deadline.unref(); upstream.end();
  };
  const server = http.createServer({requestTimeout: 0, headersTimeout: 10000, maxHeaderSize: 16384}, (req, res) => {void handle(req, res).catch(() => {taint(new AdmissionError('E_HTTP_INTERNAL')); refuse(res, 503, 'E_HTTP_INTERNAL');});}); server.on('checkContinue', (req, res) => {void handle(req, res, true).catch(() => {taint(new AdmissionError('E_HTTP_INTERNAL')); refuse(res, 503, 'E_HTTP_INTERNAL');});}); server.on('checkExpectation', (_req, res) => refuse(res, mode === 'open' ? 417 : 503, 'E_HTTP_EXPECTATION'));
  const unsupported = (_req: IncomingMessage, socket: Duplex) => socket.end(`HTTP/1.1 ${mode === 'open' ? '405 Method Not Allowed' : '503 Service Unavailable'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); server.on('connect', unsupported); server.on('upgrade', (req, socket, head) => {void upgradeSharedDraft(req, socket, head).catch(() => {taint(new AdmissionError('E_HTTP_WS_INTERNAL')); socket.destroy();});}); server.on('clientError', (_e, socket) => {if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');});
  let pendingCommands = 0;
  const control = net.createServer(socket => {socket.on('error', () => undefined); if (controls.size >= 16) {
    // Bound rejected transports as well as admitted commands. Wait for the
    // first request bytes so closing cannot race the client's identity check
    // and write; never parse, buffer or execute an over-capacity request.
    if (refusedControls.size >= 16) {socket.destroy(); return;}
    refusedControls.add(socket); const deadline = setTimeout(() => socket.destroy(), 5000);
    socket.once('close', () => {clearTimeout(deadline); refusedControls.delete(socket);});
    socket.once('data', () => {socket.end(JSON.stringify({error: 'E_CONTROL_CAPACITY'}) + '\n'); socket.destroySoon();});
    return;
  } controls.add(socket); const deadline = setTimeout(() => socket.destroy(), 5000); socket.once('close', () => {clearTimeout(deadline); controls.delete(socket);}); let buffer = Buffer.alloc(0), handled = false;
    socket.on('data', bytes => {if (handled) {socket.destroy(); return;} if (buffer.length + bytes.length > 2048) {handled = true; socket.end(JSON.stringify({error: 'E_CONTROL_SIZE'}) + '\n'); return;} buffer = Buffer.concat([buffer, bytes]); const at = buffer.indexOf(10); if (at < 0) return; handled = true; socket.pause(); if (at !== buffer.length - 1) {socket.end(JSON.stringify({error: 'E_CONTROL_FORMAT'}) + '\n'); return;} let raw: unknown; try {raw = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(buffer.subarray(0, at)));} catch {socket.end(JSON.stringify({error: 'E_CONTROL_FORMAT'}) + '\n'); return;} if (pendingCommands >= 16) {socket.end(JSON.stringify({error: 'E_CONTROL_CAPACITY'}) + '\n'); return;} pendingCommands++; void command(raw).then(value => {if (!socket.destroyed) socket.end(JSON.stringify(value) + '\n');}, e => {if (!safeCode(e, '').startsWith('E_CONTROL_') && !safeCode(e, '').startsWith('E_BACKEND_')) taint(e); if (!socket.destroyed) socket.end(JSON.stringify({error: safeCode(e, 'E_CONTROL_FAILED'), instanceId, attemptId: current?.attemptId ?? null}) + '\n');}).finally(() => {pendingCommands--;});});
  });
  const closeServer = (s: http.Server | net.Server) => new Promise<void>((accept, reject) => {if (!s.listening) {accept(); return;} s.close(e => e ? reject(new AdmissionError('E_SERVER_CLOSE')) : accept());});
  const close = () => {if (closePromise) return closePromise; stopping = true; if (!tainted) mode = 'draining'; drainSharedDraftTunnels(); const task = serialized(async () => {if (!tainted) try {await verify(); await mark('shutdown', randomUUID(), current?.ownerTokenHash ?? digest(randomBytes(32)));} catch (e) {taint(e);} if (active) await new Promise<void>(accept => quiet.push(accept)); await verifyOwned(); await closeServer(server); await verifyOwned(); for (const socket of [...controls, ...refusedControls]) socket.destroy(); await closeServer(control); need(!await exists(config.controlSocket), 'E_CONTROL_CLEANUP'); if (lock) {const expected = lockIdentity!; need(sameFile(expected, await lock.stat({bigint: true})) && sameFile(expected, await fs.lstat(processLockPath, {bigint: true})), 'E_PROCESS_LOCK_CHANGED'); await lock.close(); lock = undefined; need(sameFile(expected, await fs.lstat(processLockPath, {bigint: true})), 'E_PROCESS_LOCK_CHANGED'); await fs.unlink(processLockPath); await syncDirectory(config.stateRoot);} mode = 'closed'; need(!tainted, 'E_ADMISSION_SHUTDOWN_UNCERTAIN');}); closePromise = task.catch(e => {taint(e); closePromise = undefined; throw new AdmissionError(safeCode(e, 'E_ADMISSION_SHUTDOWN_UNCERTAIN'));}); return closePromise;};
  try {
    lock = await fs.open(processLockPath, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); await writeAll(lock, Buffer.from(JSON.stringify({format: 'tongzhou-admission-process-v1', instanceId, configurationIdentity, sourceIdentity, ownerPid: process.pid}))); await lock.sync(); lockIdentity = await lock.stat({bigint: true}); need(privateFile(lockIdentity, uid), 'E_PROCESS_LOCK'); await syncDirectory(config.stateRoot);
    await new Promise<void>((accept, reject) => {control.once('error', () => reject(new AdmissionError('E_CONTROL_LISTEN'))); const previous = process.umask(0o077); try {control.listen(config.controlSocket, () => accept());} finally {process.umask(previous);}}); socketIdentity = await fs.lstat(config.controlSocket, {bigint: true}); await verify(); await new Promise<void>((accept, reject) => {server.once('error', () => reject(new AdmissionError('E_HTTP_LISTEN'))); server.listen(config.listenPort, '127.0.0.1', accept);});
    server.on('error', () => taint(new AdmissionError('E_HTTP_SERVER'))); control.on('error', () => taint(new AdmissionError('E_CONTROL_SERVER'))); return {instanceId, configurationIdentity, sourceIdentity, controlSocket: config.controlSocket, listenPort: config.listenPort, close};
  } catch (e) {taint(e); try {await close();} catch {} throw new AdmissionError(safeCode(e, 'E_ADMISSION_START'));}
}
export async function startAdmissionProxy(configPath: string, options: {testOwnerUid?: number} = {}) {try {return await startAdmissionProxyInternal(configPath, options);} catch (e) {throw new AdmissionError(safeCode(e, 'E_ADMISSION_START'));}}

/** Logical ownership survives a dropped connection; tokens never appear in replies. */
async function admissionControlInternal(controlSocket: string, message: AdmissionCommand, timeoutMs = 5000) {
  path(controlSocket); need(Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 10000, 'E_CONTROL_TIMEOUT'); const uid = process.getuid!(); await directory(dirname(controlSocket), uid); const expected = await fs.lstat(controlSocket, {bigint: true}); need(expected.isSocket() && expected.uid === BigInt(uid) && expected.nlink === 1n && (expected.mode & 0o7777n) === 0o700n, 'E_CONTROL_SOCKET'); const bytes = Buffer.from(JSON.stringify(message) + '\n'); need(bytes.length <= 2048, 'E_CONTROL_SIZE');
  return await new Promise<AdmissionStatus | {error: string}>((accept, reject) => {const socket = net.createConnection(controlSocket); let buffer = Buffer.alloc(0), settled = false; const finish = (e?: Error, result?: AdmissionStatus | {error: string}) => {if (settled) return; settled = true; clearTimeout(deadline); socket.destroy(); e ? reject(e) : accept(result!);}; const deadline = setTimeout(() => finish(new AdmissionError('E_CONTROL_TIMEOUT')), timeoutMs); socket.once('connect', () => {void fs.lstat(controlSocket, {bigint: true}).then(s => {need(sameInode(s, expected), 'E_CONTROL_SOCKET_CHANGED'); socket.write(bytes);}).catch(() => finish(new AdmissionError('E_CONTROL_SOCKET_CHANGED')));}); socket.once('error', () => finish(new AdmissionError('E_CONTROL_CONNECTION'))); socket.once('end', () => {if (!settled) finish(new AdmissionError('E_CONTROL_INCOMPLETE'));}); socket.on('data', bytes => {if (buffer.length + bytes.length > 8192) {finish(new AdmissionError('E_CONTROL_SIZE')); return;} buffer = Buffer.concat([buffer, bytes]); const at = buffer.indexOf(10); if (at >= 0) {try {need(at === buffer.length - 1, 'E_CONTROL_FORMAT'); finish(undefined, JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(buffer.subarray(0, at))));} catch {finish(new AdmissionError('E_CONTROL_FORMAT'));}}});});
}
export async function admissionControl(controlSocket: string, message: AdmissionCommand, timeoutMs = 5000) {try {return await admissionControlInternal(controlSocket, message, timeoutMs);} catch (e) {throw new AdmissionError(safeCode(e, 'E_CONTROL_CONNECTION'));}}
export async function admissionProxyCli(argv: string[], emit: (value: unknown) => void = v => process.stdout.write(JSON.stringify(v) + '\n')) {
  try {need(argv.length === 3 && argv[0] === 'serve' && argv[1] === '--config', 'E_ADMISSION_CLI'); path(argv[2]); const proxy = await startAdmissionProxy(argv[2]); emit({format: 'tongzhou-admission-started-v1', instanceId: proxy.instanceId, configurationIdentity: proxy.configurationIdentity, sourceIdentity: proxy.sourceIdentity, mode: 'closed'}); let finishing = false; const shutdown = () => {if (finishing) return; finishing = true; void proxy.close().then(() => {process.off('SIGINT', shutdown); process.off('SIGTERM', shutdown);}, () => {process.exitCode = 1; emit({format: 'tongzhou-admission-error-v1', error: 'E_ADMISSION_SHUTDOWN'});});}; process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown); return 0;} catch (e) {emit({format: 'tongzhou-admission-error-v1', error: safeCode(e, 'E_ADMISSION_START')}); return 1;}
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exitCode = await admissionProxyCli(process.argv.slice(2));
