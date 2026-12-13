import http from 'node:http';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes, scrypt as rawScrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { isIP } from 'node:net';

const scrypt = promisify(rawScrypt);
const HASH_OPTIONS = Object.freeze({ N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
const MAX_FILE = 32 * 1024 * 1024;
const DEFAULT_ASSETS = Object.freeze({
  '/assets/portal.css': ['portal.css', 'text/css; charset=utf-8'],
  '/assets/logo.svg': ['logo.svg', 'image/svg+xml'],
});
const safeText = (value) => String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const digest = (value) => createHash('sha256').update(value).digest('hex');
const randomToken = () => randomBytes(32).toString('base64url');
const equal = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};
const loopback = (address) => address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';

export async function makePasswordRecord(password) {
  if (typeof password !== 'string' || Buffer.byteLength(password) < 16 || Buffer.byteLength(password) > 256) throw new Error('Password must be 16–256 UTF-8 bytes');
  const salt = randomBytes(32).toString('hex');
  const hash = (await scrypt(password, Buffer.from(salt, 'hex'), 64, HASH_OPTIONS)).toString('hex');
  return { algorithm: 'scrypt', salt, hash, N: 32768, r: 8, p: 1 };
}

function validatePassword(record) {
  if (!record || record.algorithm !== 'scrypt' || !/^[a-f0-9]{64}$/.test(record.salt) || !/^[a-f0-9]{128}$/.test(record.hash)
    || record.N !== 32768 || record.r !== 8 || record.p !== 1) throw new Error('Invalid password record');
}

// Every path is deployment configuration, never a value supplied by a visitor.
async function regularFile(filename, maximum, privateFile = false) {
  if (!path.isAbsolute(filename) || path.normalize(filename) !== filename) throw new Error('File path must be absolute and canonical');
  const root = path.parse(filename).root;
  let part = root;
  for (const component of filename.slice(root.length).split(path.sep)) {
    part = path.join(part, component);
    const stat = await fs.lstat(part);
    if (stat.isSymbolicLink()) throw new Error('Symbolic links are not allowed');
    if (part === filename && !stat.isFile()) throw new Error('A regular file is required');
  }
  const handle = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size > maximum || (privateFile && (before.mode & 0o077) !== 0)) throw new Error('Invalid file or file permissions');
    // A replaced/growing file must never make readFile allocate unbounded memory.
    const storage = Buffer.alloc(before.size + 1);
    let length = 0;
    while (length < storage.length) {
      const { bytesRead } = await handle.read(storage, length, storage.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    const result = storage.subarray(0, length);
    const after = await handle.stat();
    if (result.length !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) throw new Error('File changed while reading');
    return result;
  } finally { await handle.close(); }
}

export async function loadConfig(configPath) {
  const config = JSON.parse(await regularFile(configPath, 64 * 1024, true));
  if (process.env.PUBLIC_ORIGIN) config.publicOrigin = process.env.PUBLIC_ORIGIN;
  config.password = JSON.parse(await regularFile(config.passwordFile, 4096, true));
  return config;
}

export async function createPortal(config) {
  const origin = new URL(config.publicOrigin);
  const secure = origin.protocol === 'https:';
  if (origin.origin !== config.publicOrigin || origin.username || origin.password
    || (!secure && !(origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)))) throw new Error('A canonical HTTPS public origin is required; HTTP is limited to loopback tests');
  validatePassword(config.password);
  if (!path.isAbsolute(config.publicDirectory)) throw new Error('publicDirectory must be absolute');
  const now = config.now ?? Date.now;
  const sessionTtl = config.sessionTtlMs ?? 8 * 60 * 60 * 1000;
  const gateTtl = config.gateTtlMs ?? 15 * 60 * 1000;
  const maxSessions = config.maxSessions ?? 512;
  const maxGates = config.maxGates ?? 1024;
  const maxGatesPerSource = Math.min(32, Math.max(1, Math.floor(maxGates / 4)));
  const rateWindow = config.rateWindowMs ?? 15 * 60 * 1000;
  const rateLimit = config.rateLimit ?? 10;
  if (![sessionTtl, gateTtl, maxSessions, maxGates, rateWindow, rateLimit].every((n) => Number.isSafeInteger(n) && n > 0)
    || sessionTtl > 24 * 60 * 60 * 1000 || maxSessions > 4096 || maxGates > 4096) throw new Error('Invalid resource limits');
  const templates = {};
  for (const name of ['gate', 'index']) {
    templates[name] = (await regularFile(path.join(config.publicDirectory, `${name}.html`), 512 * 1024)).toString('utf8');
    if (!templates[name].includes('{{CSRF_TOKEN}}')) throw new Error('CSRF template slot is missing');
  }
  const assets = new Map();
  for (const [url, [file, type]] of Object.entries(DEFAULT_ASSETS)) {
    assets.set(url, { body: await regularFile(path.join(config.publicDirectory, file), 512 * 1024), type });
  }
  const downloads = new Map();
  let totalBytes = 0;
  for (const entry of config.downloads ?? []) {
    if (!entry || !['mac-arm64', 'mac-intel', 'windows-x64', 'checksums'].includes(entry.id) || downloads.has(`/downloads/${entry.id}`)
      || typeof entry.filename !== 'string' || !/^[^/\\\x00-\x1f\x7f]{1,200}$/.test(entry.filename)
      || !Number.isSafeInteger(entry.size) || entry.size < 1 || entry.size > MAX_FILE || !/^[a-f0-9]{64}$/.test(entry.sha256)) throw new Error('Invalid download manifest');
    const body = await regularFile(entry.path, MAX_FILE);
    if (body.length !== entry.size || digest(body) !== entry.sha256) throw new Error('Download integrity check failed');
    totalBytes += body.length;
    if (totalBytes > 64 * 1024 * 1024 || downloads.size >= 8) throw new Error('Download manifest exceeds resource limit');
    downloads.set(`/downloads/${entry.id}`, Object.freeze({ ...entry }));
  }
  if (downloads.size === 0) throw new Error('At least one verified download is required');
  const sessions = new Map();
  const gates = new Map();
  const rates = new Map();
  let activeHashes = 0;
  let activeDownloads = 0;
  const sessionCookie = secure ? '__Host-tz-download' : 'tz-download-local';
  const gateCookie = secure ? '__Host-tz-gate' : 'tz-gate-local';
  const cookie = (name, value, lifetime) => `${name}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.max(0, Math.floor(lifetime / 1000))}${secure ? '; Secure' : ''}`;
  function cleanup() {
    const time = now();
    for (const map of [sessions, gates, rates]) for (const [key, item] of map) if (item.expires <= time) map.delete(key);
  }
  function cookies(req) {
    const result = new Map();
    for (const part of (req.headers.cookie ?? '').split(';')) {
      const at = part.indexOf('=');
      if (at < 1) continue;
      const key = part.slice(0, at).trim();
      if (result.has(key)) return new Map();
      result.set(key, part.slice(at + 1).trim());
    }
    return result;
  }
  function stateFor(map, token) {
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return undefined;
    const state = map.get(digest(token));
    return state && state.expires > now() ? state : undefined;
  }
  function sourceAddress(req) {
    const forwarded = req.headers['x-real-ip'];
    return secure && typeof forwarded === 'string' && isIP(forwarded) ? forwarded : req.socket.remoteAddress;
  }
  function baseHeaders(res) {
    res.setHeader('Cache-Control', 'no-store, private, max-age=0');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    // Native same-origin form POSTs need their Origin preserved. no-referrer
    // serializes that header as null in browsers; cross-origin referrers stay hidden.
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'self'; img-src 'self'; font-src 'self'; script-src 'none'; connect-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'");
    if (secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  }
  function send(req, res, status, body, type = 'text/plain; charset=utf-8') {
    res.statusCode = status;
    res.setHeader('Content-Type', type);
    res.setHeader('Content-Length', Buffer.byteLength(body));
    res.end(req.method === 'HEAD' ? undefined : body);
  }
  function gate(req, res, error = '', status = 200) {
    let state = stateFor(gates, cookies(req).get(gateCookie));
    // Probes and link checkers must never consume a login form slot.
    if (req.method === 'HEAD') {
      const html = templates.gate.replaceAll('{{CSRF_TOKEN}}', state?.csrf ?? '0'.repeat(43)).replaceAll('{{ERROR}}', safeText(error));
      return send(req, res, status, html, 'text/html; charset=utf-8');
    }
    if (!state) {
      const source = digest(sourceAddress(req));
      let sourceCount = 0;
      for (const item of gates.values()) if (item.source === source) sourceCount++;
      if (sourceCount >= maxGatesPerSource) {
        res.setHeader('Retry-After', String(Math.ceil(gateTtl / 1000)));
        return send(req, res, 429, '打开的登录页面较多，请使用原页面或稍后再试。');
      }
      if (gates.size >= maxGates) return send(req, res, 503, '访问繁忙，请稍后再试。');
      const token = randomToken();
      state = { csrf: randomToken(), expires: now() + gateTtl, source };
      gates.set(digest(token), state);
      res.setHeader('Set-Cookie', cookie(gateCookie, token, gateTtl));
    }
    const html = templates.gate.replaceAll('{{CSRF_TOKEN}}', state.csrf).replaceAll('{{ERROR}}', safeText(error));
    send(req, res, status, html, 'text/html; charset=utf-8');
  }
  function acceptAttempt(ip) {
    const key = digest(ip);
    let rate = rates.get(key);
    if (!rate) {
      if (rates.size >= 4096) return false;
      rate = { count: 0, expires: now() + rateWindow };
      rates.set(key, rate);
    }
    rate.count++;
    return rate.count <= rateLimit;
  }
  async function form(req) {
    if (!/^application\/x-www-form-urlencoded(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '')) throw new Error('bad-form');
    const length = req.headers['content-length'];
    if (length && (!/^\d+$/.test(length) || Number(length) > 2048)) throw new Error('body-large');
    let size = 0;
    const parts = [];
    for await (const part of req) {
      size += part.length;
      if (size > 2048) throw new Error('body-large');
      parts.push(part);
    }
    const params = new URLSearchParams(Buffer.concat(parts).toString('utf8'));
    if ([...params.keys()].some((key) => !['csrf', 'password'].includes(key))
      || params.getAll('csrf').length !== 1 || params.getAll('password').length > 1) throw new Error('bad-form');
    return params;
  }
  const server = http.createServer({ maxHeaderSize: 8192, requestTimeout: 15000, headersTimeout: 10000 }, async (req, res) => {
    baseHeaders(res);
    try {
      cleanup();
      if (!loopback(req.socket.remoteAddress) || req.headers.host !== origin.host
        || (secure && req.headers['x-forwarded-proto'] !== 'https')
        || req.rawHeaders.filter((v, i) => i % 2 === 0 && v.toLowerCase() === 'host').length !== 1) return send(req, res, 400, '请求地址无效。');
      const route = req.url;
      if (typeof route !== 'string' || route.length > 1024 || !route.startsWith('/') || /[?%\\#]/.test(route)) return send(req, res, 404, '未找到页面。');
      const read = req.method === 'GET' || req.method === 'HEAD';
      const jar = cookies(req);
      const session = stateFor(sessions, jar.get(sessionCookie));
      if (read && assets.has(route)) {
        const asset = assets.get(route);
        return send(req, res, 200, asset.body, asset.type);
      }
      if (read && route === '/') {
        if (!session) return gate(req, res);
        return send(req, res, 200, templates.index.replaceAll('{{CSRF_TOKEN}}', session.csrf), 'text/html; charset=utf-8');
      }
      if (read && downloads.has(route)) {
        if (!session) return send(req, res, 401, '请先输入访问密码。');
        if (activeDownloads >= 2) { res.setHeader('Retry-After', '3'); return send(req, res, 503, '下载繁忙，请稍后再试。'); }
        activeDownloads++;
        // Register before file I/O: a client can disconnect while the file is being verified.
        let completed;
        const finished = new Promise((resolve) => {
          completed = resolve;
          res.once('finish', completed);
          res.once('close', completed);
          if (res.destroyed || res.writableFinished) completed();
        });
        try {
          const file = downloads.get(route);
          const body = await regularFile(file.path, MAX_FILE);
          if (res.destroyed || res.writableEnded) return;
          if (body.length !== file.size || digest(body) !== file.sha256) throw new Error('download-integrity');
          res.setHeader('Content-Disposition', `attachment; filename="download${path.extname(file.filename).replace(/[^.a-zA-Z0-9]/g, '')}"; filename*=UTF-8''${encodeURIComponent(file.filename).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`);
          res.setHeader('X-Checksum-SHA256', file.sha256);
          res.setHeader('Accept-Ranges', 'none');
          send(req, res, 200, body, 'application/octet-stream');
          await finished;
        } catch {
          if (!res.destroyed && !res.writableEnded) {
            send(req, res, 503, '安装包暂不可用，请联系站点所有者。');
            await finished;
          }
        } finally {
          res.off('finish', completed);
          res.off('close', completed);
          activeDownloads--;
        }
        return;
      }
      if (req.method === 'POST' && (route === '/session' || route === '/logout')) {
        if (req.headers.origin !== origin.origin || (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) return send(req, res, 403, '页面来源不匹配，请重新打开本站。');
        let params;
        try { params = await form(req); } catch { return send(req, res, 400, '提交格式无效。'); }
        if (route === '/logout') {
          if (!session || !equal(params.get('csrf'), session.csrf)) return send(req, res, 403, '页面已过期，请重新打开。');
          sessions.delete(digest(jar.get(sessionCookie)));
          res.setHeader('Set-Cookie', [cookie(sessionCookie, '', 0), cookie(gateCookie, '', 0)]);
          res.writeHead(303, { Location: '/' });
          return res.end();
        }
        const pending = stateFor(gates, jar.get(gateCookie));
        if (!pending || !equal(params.get('csrf'), pending.csrf)) return gate(req, res, '页面已过期，请再次输入访问密码。', 403);
        if (!acceptAttempt(sourceAddress(req))) { res.setHeader('Retry-After', String(Math.ceil(rateWindow / 1000))); return gate(req, res, '尝试次数较多，请稍后再试。', 429); }
        const password = params.get('password') ?? '';
        if (Buffer.byteLength(password) < 1 || Buffer.byteLength(password) > 256) return gate(req, res, '访问密码不正确，请重新输入。', 401);
        if (activeHashes >= 2 || sessions.size >= maxSessions) { res.setHeader('Retry-After', '3'); return gate(req, res, '访问繁忙，请稍后再试。', 503); }
        let match;
        activeHashes++;
        try {
          const actual = await scrypt(password, Buffer.from(config.password.salt, 'hex'), 64, HASH_OPTIONS);
          match = timingSafeEqual(actual, Buffer.from(config.password.hash, 'hex'));
        } finally { activeHashes--; }
        if (!match) return gate(req, res, '访问密码不正确，请重新输入。', 401);
        // Re-check after asynchronous hashing: expiry/logout/concurrent submissions cannot reuse this gate.
        if (gates.get(digest(jar.get(gateCookie))) !== pending || pending.expires <= now() || sessions.size >= maxSessions) return gate(req, res, '页面已过期，请重新打开。', 403);
        gates.delete(digest(jar.get(gateCookie)));
        if (jar.get(sessionCookie)) sessions.delete(digest(jar.get(sessionCookie)));
        const token = randomToken();
        sessions.set(digest(token), { csrf: randomToken(), expires: now() + sessionTtl });
        res.setHeader('Set-Cookie', [cookie(sessionCookie, token, sessionTtl), cookie(gateCookie, '', 0)]);
        res.writeHead(303, { Location: '/' });
        return res.end();
      }
      return send(req, res, 404, '未找到页面。');
    } catch {
      if (!res.headersSent) send(req, res, 500, '暂时无法处理，请稍后再试。');
      else res.destroy();
    }
  });
  server.keepAliveTimeout = 5000;
  server.maxRequestsPerSocket = 100;
  server.on('clientError', (_error, socket) => { if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); });
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (!process.env.PORTAL_CONFIG) throw new Error('PORTAL_CONFIG is required');
    const config = await loadConfig(path.resolve(process.env.PORTAL_CONFIG));
    if (!Number.isSafeInteger(config.port) || config.port < 1024 || config.port > 65535) throw new Error('Invalid port');
    const server = await createPortal(config);
    server.listen(config.port, '127.0.0.1', () => process.stdout.write('Download portal listening on loopback.\n'));
    server.on('error', () => { process.stderr.write('Download portal listener failed.\n'); process.exitCode = 1; });
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
      server.close(() => process.exit(0));
      setTimeout(() => { server.closeAllConnections(); process.exit(1); }, 10000).unref();
    });
  } catch { process.stderr.write('Download portal configuration or integrity check failed.\n'); process.exitCode = 1; }
}
