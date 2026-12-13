import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { createPortal, loadConfig, makePasswordRecord } from './server.mjs';
import { writePasswordFile } from './make-password.mjs';

const PASSWORD = 'synthetic-test-password-only';
const password = await makePasswordRecord(PASSWORD);
const sha = (data) => createHash('sha256').update(data).digest('hex');

async function fixture(t, overrides = {}) {
  const directory = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'tongzhou-download-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const publicDirectory = path.join(directory, 'public 中文 空格');
  await fs.mkdir(publicDirectory);
  await fs.writeFile(path.join(publicDirectory, 'gate.html'), '<form method="post" action="/session"><input name="csrf" value="{{CSRF_TOKEN}}"><input name="password" type="password"><p>{{ERROR}}</p></form>');
  await fs.writeFile(path.join(publicDirectory, 'index.html'), '<h1>PRIVATE_DOWNLOAD_INDEX</h1><form method="post" action="/logout"><input name="csrf" value="{{CSRF_TOKEN}}"></form>');
  await fs.writeFile(path.join(publicDirectory, 'portal.css'), 'body { color: #123; }');
  await fs.writeFile(path.join(publicDirectory, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  const downloads = [];
  for (const id of ['mac-arm64', 'mac-intel', 'windows-x64', 'checksums']) {
    const body = Buffer.from(`Synthetic ${id} installer fixture\n`, 'utf8');
    const filename = id === 'checksums' ? 'SHA256SUMS.txt' : `同舟 C63 ${id}.zip`;
    const filePath = path.join(directory, filename);
    await fs.writeFile(filePath, body);
    downloads.push({ id, path: filePath, filename, size: body.length, sha256: sha(body) });
  }
  const config = { publicOrigin: 'http://localhost', publicDirectory, password, downloads, ...overrides };
  const servers = [];
  t.after(async () => { for (const server of servers) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); } });
  async function start(configuration = config) {
    const server = await createPortal(configuration);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const origin = new URL(configuration.publicOrigin);
    async function request(url = '/', { method = 'GET', cookie, body, headers = {} } = {}) {
      const response = await new Promise((resolve, reject) => {
        const req = http.request({ hostname: '127.0.0.1', port: server.address().port, path: url, method, agent: false, headers: {
          Host: origin.host,
          ...(origin.protocol === 'https:' ? { 'X-Forwarded-Proto': 'https', 'X-Real-IP': '192.0.2.10' } : {}),
          ...(cookie ? { Cookie: cookie } : {}),
          ...(body !== undefined ? { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body), Origin: origin.origin } : {}),
          ...headers,
        } }, (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, buffer: Buffer.concat(chunks), body: Buffer.concat(chunks).toString('utf8') }));
          res.on('error', reject);
        });
        req.on('error', reject);
        req.end(body);
      });
      return response;
    }
    request.server = server;
    return request;
  }
  return { config, directory, publicDirectory, downloads, start };
}
const cookieFrom = (response, fragment) => (response.headers['set-cookie'] ?? []).find((c) => c.split('=')[0].includes(fragment))?.split(';')[0];
const csrfFrom = (response) => /name="csrf" value="([A-Za-z0-9_-]+)"/.exec(response.body)?.[1];
async function gate(request) {
  const response = await request('/');
  assert.equal(response.status, 200);
  return { cookie: cookieFrom(response, 'gate'), csrf: csrfFrom(response) };
}
async function login(request, pending) {
  const original = pending ?? await gate(request);
  const response = await request('/session', { method: 'POST', cookie: original.cookie, body: new URLSearchParams({ csrf: original.csrf, password: PASSWORD }).toString() });
  assert.equal(response.status, 303);
  assert.equal(response.headers.location, '/');
  return { response, cookie: cookieFrom(response, 'download'), original };
}

test('anonymous users cannot retrieve the index, downloads, checksums or unknown resources', async (t) => {
  const f = await fixture(t);
  const request = await f.start();
  const response = await request('/');
  assert.match(response.body, /type="password"/);
  assert.doesNotMatch(response.body, /PRIVATE_DOWNLOAD_INDEX/);
  assert.match(response.headers['cache-control'], /no-store/);
  assert.match(response.headers['content-security-policy'], /script-src 'none'/);
  assert.equal(response.headers['x-frame-options'], 'DENY');
  assert.equal(response.headers['x-content-type-options'], 'nosniff');
  assert.equal(response.headers['referrer-policy'], 'same-origin');
  for (const item of f.downloads) {
    assert.equal((await request(`/downloads/${item.id}`)).status, 401);
    const head = await request(`/downloads/${item.id}`, { method: 'HEAD' });
    assert.equal(head.status, 401);
    assert.equal(head.buffer.length, 0);
  }
  for (const url of ['/index.html', '/manifest.json', '/api', '/api/projects', '/downloads/other', '/assets/index.html', '/assets/../index.html', '/assets/%2e%2e/index.html', '/downloads/mac-arm64?token=foo', '//downloads/mac-arm64', '/downloads/../index.html']) {
    const result = await request(url);
    assert.equal(result.status, 404, url);
    assert.doesNotMatch(result.body, /PRIVATE_DOWNLOAD_INDEX|Synthetic|tongzhou-download-/);
  }
  assert.equal((await request('/assets/portal.css')).status, 200);
  assert.equal((await request('/assets/logo.svg')).status, 200);
});

test('password login, all four downloads, checksums and HEAD use the same authorization', async (t) => {
  const f = await fixture(t);
  const request = await f.start();
  const auth = await login(request);
  const index = await request('/', { cookie: auth.cookie });
  assert.match(index.body, /PRIVATE_DOWNLOAD_INDEX/);
  assert.equal(index.headers['referrer-policy'], 'same-origin');
  assert.ok(csrfFrom(index));
  assert.doesNotMatch(index.body, new RegExp(PASSWORD));
  for (const item of f.downloads) {
    const result = await request(`/downloads/${item.id}`, { cookie: auth.cookie });
    assert.equal(result.status, 200);
    assert.equal(result.buffer.length, item.size);
    assert.equal(sha(result.buffer), item.sha256);
    assert.equal(result.headers['x-checksum-sha256'], item.sha256);
    assert.match(result.headers['content-disposition'], /attachment;/);
    assert.match(result.headers['content-disposition'], /filename\*=UTF-8''/);
    const head = await request(`/downloads/${item.id}`, { method: 'HEAD', cookie: auth.cookie });
    assert.equal(head.status, 200);
    assert.equal(head.buffer.length, 0);
    assert.equal(Number(head.headers['content-length']), item.size);
  }
  assert.equal((await request('/api/projects', { cookie: auth.cookie })).status, 404);
});

test('HTTPS proxy requires exact origin and supplies host-only secure cookies', async (t) => {
  const f = await fixture(t, { publicOrigin: 'https://downloads.example.test' });
  const request = await f.start();
  assert.equal((await request('/', { headers: { Host: 'attacker.example' } })).status, 400);
  assert.equal((await request('/', { headers: { 'X-Forwarded-Proto': 'http' } })).status, 400);
  const pending = await gate(request);
  const form = new URLSearchParams({ csrf: pending.csrf, password: PASSWORD }).toString();
  for (const headers of [{ Origin: 'https://attacker.example' }, { Origin: 'null' }, { Origin: '' }, { 'Sec-Fetch-Site': 'cross-site' }]) {
    assert.equal((await request('/session', { method: 'POST', cookie: pending.cookie, body: form, headers })).status, 403);
  }
  const wrongPassword = await request('/session', { method: 'POST', cookie: pending.cookie, body: new URLSearchParams({ csrf: pending.csrf, password: 'wrong' }).toString(), headers: { 'Sec-Fetch-Site': 'same-origin' } });
  assert.equal(wrongPassword.status, 401);
  assert.match(wrongPassword.body, /访问密码不正确/);
  assert.equal(wrongPassword.headers['referrer-policy'], 'same-origin');
  const auth = await login(request, pending);
  const value = auth.response.headers['set-cookie'].find((item) => item.startsWith('__Host-tz-download='));
  assert.match(value, /; Secure/);
  assert.match(value, /; HttpOnly/);
  assert.match(value, /; SameSite=Strict/);
  assert.match(value, /; Path=\//);
  assert.doesNotMatch(value, /Domain=/);
  assert.equal((await request('/', { cookie: auth.cookie })).headers['strict-transport-security'], 'max-age=31536000');
});

test('wrong passwords, CSRF, malformed body, duplicate fields and fixed redirects', async (t) => {
  const f = await fixture(t);
  const request = await f.start();
  const pending = await gate(request);
  const post = (body) => request('/session', { method: 'POST', cookie: pending.cookie, body });
  assert.equal((await post(new URLSearchParams({ csrf: pending.csrf, password: 'wrong' }).toString())).status, 401);
  assert.equal((await post(new URLSearchParams({ csrf: '中'.repeat(43), password: PASSWORD }).toString())).status, 403);
  assert.equal((await post(`csrf=${pending.csrf}&csrf=${pending.csrf}&password=${PASSWORD}`)).status, 400);
  assert.equal((await post(`csrf=${pending.csrf}&password=${PASSWORD}&password=${PASSWORD}`)).status, 400);
  assert.equal((await post(`csrf=${pending.csrf}&password=${PASSWORD}&redirect=https://attacker.example`)).status, 400);
  assert.equal((await post(`csrf=${pending.csrf}&password=${'x'.repeat(300)}`)).status, 401);
  assert.equal((await post(`csrf=${pending.csrf}&password=${'x'.repeat(2100)}`)).status, 400);
  assert.equal((await request('/session', { method: 'POST', cookie: pending.cookie, body: '{}', headers: { 'Content-Type': 'application/json' } })).status, 400);
  assert.equal((await request('/logout')).status, 404);
  await login(request, pending);
  assert.equal((await post(`csrf=${pending.csrf}&password=${PASSWORD}`)).status, 403, 'consumed gate cannot mint a second session');
});

test('per-source rate limiting expires and forged X-Forwarded-For does not bypass it', async (t) => {
  let time = 1000;
  const f = await fixture(t, { now: () => time, rateLimit: 2, rateWindowMs: 2000 });
  const request = await f.start();
  const pending = await gate(request);
  const body = new URLSearchParams({ csrf: pending.csrf, password: 'wrong' }).toString();
  assert.equal((await request('/session', { method: 'POST', cookie: pending.cookie, body })).status, 401);
  assert.equal((await request('/session', { method: 'POST', cookie: pending.cookie, body })).status, 401);
  const blocked = await request('/session', { method: 'POST', cookie: pending.cookie, body, headers: { 'X-Forwarded-For': '198.51.100.99', 'X-Real-IP': '198.51.100.99' } });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers['retry-after'], '2');
  time += 2001;
  await login(request, pending);
});

test('logout revokes original session and expiry never restores it', async (t) => {
  let time = 1000;
  const f = await fixture(t, { now: () => time, sessionTtlMs: 2000 });
  const request = await f.start();
  const auth = await login(request);
  const index = await request('/', { cookie: auth.cookie });
  assert.equal((await request('/logout', { method: 'POST', cookie: auth.cookie, body: 'csrf=wrong' })).status, 403);
  assert.equal((await request('/downloads/checksums', { cookie: auth.cookie })).status, 200);
  const logout = await request('/logout', { method: 'POST', cookie: auth.cookie, body: `csrf=${csrfFrom(index)}` });
  assert.equal(logout.status, 303);
  assert.ok(logout.headers['set-cookie'].every((c) => c.includes('Max-Age=0')));
  assert.equal((await request('/downloads/checksums', { cookie: auth.cookie })).status, 401);
  const newer = await login(request);
  time += 2001;
  assert.equal((await request('/downloads/checksums', { cookie: newer.cookie })).status, 401);
  assert.doesNotMatch((await request('/', { cookie: newer.cookie })).body, /PRIVATE_DOWNLOAD_INDEX/);
});

test('expired gates, duplicate cookies and bounded gate/session collections fail closed', async (t) => {
  let time = 1000;
  const f = await fixture(t, { now: () => time, gateTtlMs: 1000, maxGates: 1, maxSessions: 1 });
  const request = await f.start();
  const pending = await gate(request);
  assert.equal((await request('/')).status, 429);
  time += 1001;
  assert.equal((await request('/session', { method: 'POST', cookie: pending.cookie, body: `csrf=${pending.csrf}&password=${PASSWORD}` })).status, 403);
  time += 1001;
  const auth = await login(request);
  assert.equal((await request('/downloads/checksums', { cookie: `${auth.cookie}; ${auth.cookie}` })).status, 401);
  const another = await gate(request);
  assert.equal((await request('/session', { method: 'POST', cookie: another.cookie, body: `csrf=${another.csrf}&password=${PASSWORD}` })).status, 503);
});

test('startup rejects unknown or duplicate ids, bad digests, missing files and symlinks', async (t) => {
  const f = await fixture(t);
  for (const downloads of [
    [{ ...f.downloads[0], id: 'unexpected' }],
    [f.downloads[0], f.downloads[0]],
    [{ ...f.downloads[0], sha256: '0'.repeat(64) }],
    [{ ...f.downloads[0], size: 33 * 1024 * 1024 }],
    [{ ...f.downloads[0], path: path.join(f.directory, 'missing.zip') }],
    [{ ...f.downloads[0], filename: '../bad.zip' }],
  ]) await assert.rejects(createPortal({ ...f.config, downloads }));
  const link = path.join(f.directory, 'link.zip');
  await fs.symlink(f.downloads[0].path, link);
  await assert.rejects(createPortal({ ...f.config, downloads: [{ ...f.downloads[0], path: link }] }), /Symbolic links/);
  const dirLink = path.join(f.directory, 'public-link');
  await fs.symlink(f.publicDirectory, dirLink);
  await assert.rejects(createPortal({ ...f.config, publicDirectory: dirLink }), /Symbolic links/);
  for (const publicOrigin of ['http://downloads.example.test', 'https://downloads.example.test/', 'https://name:password@downloads.example.test', 'https://downloads.example.test/path']) {
    await assert.rejects(createPortal({ ...f.config, publicOrigin }));
  }
});

test('downloads reject changed bytes, removed files and replaced symlinks after startup without leaking paths', async (t) => {
  const f = await fixture(t);
  const request = await f.start();
  const auth = await login(request);
  const first = f.downloads[0];
  await fs.writeFile(first.path, Buffer.alloc(first.size, 'z'));
  const changed = await request(`/downloads/${first.id}`, { cookie: auth.cookie });
  assert.equal(changed.status, 503);
  assert.doesNotMatch(changed.body, /zzzz|tongzhou-download-|public 中文/);
  assert.equal(changed.headers['content-disposition'], undefined);
  await fs.unlink(f.downloads[1].path);
  assert.equal((await request(`/downloads/${f.downloads[1].id}`, { cookie: auth.cookie })).status, 503);
  await fs.unlink(f.downloads[2].path);
  await fs.symlink(f.downloads[3].path, f.downloads[2].path);
  assert.equal((await request(`/downloads/${f.downloads[2].id}`, { cookie: auth.cookie })).status, 503);
});

test('password tool stores only salted hash with private permissions, refuses overwrite; config permissions enforced', async (t) => {
  const f = await fixture(t);
  const passwordFile = path.join(f.directory, 'password.json');
  await writePasswordFile(passwordFile, PASSWORD);
  const content = await fs.readFile(passwordFile, 'utf8');
  const saved = JSON.parse(content);
  assert.doesNotMatch(content, new RegExp(PASSWORD));
  assert.equal(saved.algorithm, 'scrypt');
  assert.notEqual(saved.salt, password.salt);
  assert.equal((await fs.stat(passwordFile)).mode & 0o077, 0);
  await assert.rejects(writePasswordFile(passwordFile, 'another-test-password'));
  assert.equal(await fs.readFile(passwordFile, 'utf8'), content);
  await assert.rejects(makePasswordRecord('short'));
  const configFile = path.join(f.directory, 'portal.json');
  await fs.writeFile(configFile, JSON.stringify({ ...f.config, password: undefined, passwordFile }), { mode: 0o600 });
  assert.equal((await loadConfig(configFile)).password.hash, saved.hash);
  await fs.chmod(configFile, 0o644);
  await assert.rejects(loadConfig(configFile), /permissions/);
  await fs.chmod(configFile, 0o600);
  await fs.chmod(passwordFile, 0o644);
  await assert.rejects(loadConfig(configFile), /permissions/);
});

test('new process/server has no previous sessions; simultaneous use of one gate logs in at most once', async (t) => {
  const f = await fixture(t);
  const request = await f.start();
  const pending = await gate(request);
  const options = { method: 'POST', cookie: pending.cookie, body: `csrf=${pending.csrf}&password=${PASSWORD}` };
  const attempts = await Promise.all([request('/session', options), request('/session', options)]);
  assert.deepEqual(attempts.map((result) => result.status).sort(), [303, 403]);
  const authCookie = cookieFrom(attempts.find((result) => result.status === 303), 'download');
  const restarted = await f.start();
  assert.equal((await restarted('/downloads/checksums', { cookie: authCookie })).status, 401);
});

test('anonymous HEAD never allocates gates; one source cannot exhaust the global gate pool', async (t) => {
  let time = 1000;
  const f = await fixture(t, { publicOrigin: 'https://downloads.example.test', maxGates: 8, gateTtlMs: 1000, now: () => time });
  const request = await f.start();
  for (let i = 0; i < 12; i++) {
    const probe = await request('/', { method: 'HEAD' });
    assert.equal(probe.status, 200);
    assert.equal(probe.headers['set-cookie'], undefined);
    assert.equal(probe.buffer.length, 0);
  }
  const retained = await gate(request);
  assert.equal((await request('/')).status, 200);
  for (let i = 0; i < 12; i++) {
    const limited = await request('/', { headers: { 'X-Forwarded-For': `198.51.100.${i + 1}` } });
    assert.equal(limited.status, 429);
    assert.equal(limited.headers['set-cookie'], undefined);
  }
  assert.equal((await request('/', { cookie: retained.cookie })).status, 200, 'existing form remains usable');
  const otherSource = await request('/', { headers: { 'X-Real-IP': '192.0.2.20' } });
  assert.equal(otherSource.status, 200, 'a different trusted source can still open its form');
  assert.ok(cookieFrom(otherSource, 'gate'));
  time += 1001;
  assert.equal((await request('/')).status, 200, 'expired forms release the per-source quota');
});

test('two disconnects during file verification do not permanently occupy download slots', async (t) => {
  const f = await fixture(t);
  const request = await f.start();
  const auth = await login(request);
  let aborted = 0;
  // The async handler has entered regularFile before the next request listener
  // destroys the socket, reproducing a browser closing before response headers.
  request.server.on('request', (req, res) => {
    if (req.url === '/downloads/mac-arm64' && aborted < 2) {
      aborted++;
      res.destroy();
    }
  });
  await assert.rejects(request('/downloads/mac-arm64', { cookie: auth.cookie }), /socket hang up|ECONNRESET/);
  await assert.rejects(request('/downloads/mac-arm64', { cookie: auth.cookie }), /socket hang up|ECONNRESET/);
  // Bounded polling waits only for the already-started reads to finish; it does
  // not start another installation or repeat a model operation.
  let result;
  for (let attempt = 0; attempt < 20; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    result = await request('/downloads/mac-arm64', { cookie: auth.cookie });
    if (result.status !== 503) break;
  }
  assert.equal(aborted, 2);
  assert.equal(result.status, 200);
  assert.equal(sha(result.buffer), f.downloads[0].sha256);
});
