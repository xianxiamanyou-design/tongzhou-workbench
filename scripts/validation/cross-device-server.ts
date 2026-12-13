import { createServer, type Server } from 'node:https';
import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { Engine } from '../../apps/server/src/engine.js';
import { Auth } from '../../apps/server/src/auth.js';
import { Collab } from '../../apps/server/src/collab.js';
import { createApp } from '../../apps/server/src/app.js';
import { readServiceProfile } from '../../apps/server/src/service-profile.js';
import { readExportPackage } from '../../apps/server/src/export-download.js';
import { deviceConnectTicketSchema } from '../../packages/contracts/src/connection-onboarding.js';
import { cliArgs, isMain, reportSchema, sha256 } from './cross-device-http.js';

type HostOptions = { directory: string; origin: string; certificate: string; key: string; ca: string; bundle?: string };
const operationSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('approve'), deviceId: z.guid(), code: z.string().regex(/^[A-F0-9]{8}$/) }).strict(),
  z.object({ op: z.literal('revoke'), deviceId: z.guid() }).strict(),
  z.object({ op: z.literal('removeMember') }).strict(),
  z.object({ op: z.literal('restart') }).strict(),
  z.object({ op: z.literal('offline') }).strict(),
]);
const tokenEqual = (a: string, b: string) => {
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};
async function bodyJson(req: IncomingMessage) {
  const parts: Buffer[] = []; let bytes = 0;
  for await (const part of req) {
    bytes += part.length; if (bytes > 32768) throw Error('fixture-body-limit'); parts.push(part);
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown;
}
const send = (res: ServerResponse, status: number, data: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
};

/** A loopback-only TLS fixture for QEMU's 10.0.2.2 host gateway. No prod hook. */
export async function startCrossDeviceServer(options: HostOptions) {
  const origin = new URL(options.origin);
  if (origin.protocol !== 'https:' || !['127.0.0.1', '10.0.2.2'].includes(origin.hostname) ||
      origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash ||
      options.origin !== origin.origin || !origin.port || Number(origin.port) === 4317)
    throw Error('fixture-origin-must-be-explicit-loopback-or-qemu-gateway');
  const directory = resolve(options.directory), official = resolve('.local');
  const within = relative(official, directory);
  if (!within || (within !== '..' && !within.startsWith(`..${sep}`) && !isAbsolute(within))) throw Error('fixture-directory-must-be-independent');
  // A fresh path is required. Existing fixtures and production data cannot be opened.
  if (await realpath(dirname(directory)) !== dirname(directory)) throw Error('fixture-parent-must-be-ordinary');
  await mkdir(directory, { mode: 0o700 });
  const ca = await readFile(options.ca), cert = await readFile(options.certificate), key = await readFile(options.key);
  await writeFile(join(directory, 'ca.pem'), ca, { mode: 0o600 });
  const accessToken = randomBytes(32).toString('hex'), password = randomBytes(20).toString('hex');
  const ownerConfigPath = join(directory, 'owner-fixture.json');
  const dataRoot = join(directory, 'synthetic-data'); await mkdir(dataRoot, { mode: 0o700 });
  let runtimeCalls = 0, claimRequests = 0, restarts = 0, backendPort = 0, changing = false;
  const ownerPids = new Set<number>();
  const noRuntime = () => { runtimeCalls++; throw Error('fixture-model-execution-forbidden'); };
  let engine = new Engine(dataRoot, noRuntime, true, 'friends');
  const auth = new Auth(engine.store), owner = auth.bootstrap(auth.prepareBootstrap()!, '合成跨机负责人', password);
  const collab = new Collab(engine, auth), project = collab.createProject(owner.user.id, { name: '合成跨电脑交付' });
  const member = collab.acceptInvite(collab.createInvite(project.id, owner.user.id).token, undefined, '合成跨机成员', password);
  const task = engine.createTask({ title: '合成固定文稿', goal: '网络验收，不调用模型', criteria: '逐文件哈希一致',
    kind: 'document', developer: 'codex', reviewer: 'hermes' }, project.id, owner.user.id);
  const version = await engine.manualVersion(task.id, '# 合成跨设备文稿\n\n中文与空格路径。此文稿由测试固定写入，未调用模型。\n', owner.user.id);
  engine.adopt(task.id, version.id, owner.user.id, null);
  const exported = await engine.export(task.id), expectedBytes = await readExportPackage(engine, collab, exported.exportId, owner.user.id);
  const expectedArchiveHash = sha256(expectedBytes);
  await writeFile(ownerConfigPath, JSON.stringify({ synthetic: true, origin: origin.origin, caFile: join(directory, 'ca.pem'),
    username: owner.user.username, password, projectId: project.id, memberId: member.user.id }), { mode: 0o600 });
  await writeFile(join(directory, 'guest-input.json'), JSON.stringify({ format: 'tongzhou-cross-device-input', synthetic: true,
    origin: origin.origin, caFile: 'ca.pem', accessToken }), { mode: 0o600 });
  const profile = readServiceProfile({ RELAY_SERVICE_MODE: 'friends', RELAY_PUBLIC_ORIGIN: origin.origin, RELAY_TRUSTED_PROXY_IPS: '127.0.0.1' });
  let app = await createApp(engine, 0, undefined, undefined, profile);
  async function listenBackend() {
    backendPort = Number(new URL(await app.listen({ host: '127.0.0.1', port: 0 })).port);
  }
  await listenBackend();
  async function ownerRequest(operation: unknown) {
    const result = await promisify(execFile)(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./cross-device-owner.ts', import.meta.url)),
      '--config', ownerConfigPath, '--operation', JSON.stringify(operation)], { cwd: resolve('.'), timeout: 45000, maxBuffer: 65536 });
    const receipt = z.object({ ownerPid: z.number().int().positive(), data: z.unknown() }).strict().parse(JSON.parse(result.stdout));
    if (receipt.ownerPid === process.pid) throw Error('fixture-owner-process-not-independent');
    ownerPids.add(receipt.ownerPid); return receipt;
  }
  async function restartBackend() {
    if (changing) throw Error('fixture-restart-in-progress'); changing = true;
    try {
      backendPort = 0; await app.close(); await engine.shutdown();
      engine = new Engine(dataRoot, noRuntime, true, 'friends');
      app = await createApp(engine, 0, undefined, undefined, profile); await listenBackend(); restarts++;
    } finally { changing = false; }
  }
  const summary = () => ({ synthetic: true, modelCalls: runtimeCalls, runRecords: engine.store.all('run').length,
    claimRequests, backendRestarts: restarts, ownerClientSeparateProcess: ownerPids.size > 0,
    allConnectionsDisabled: engine.store.all<any>('agent_connection').every(c => c.state === 'disabled' && !c.deviceGrant && !c.realTaskVerified),
    connections: engine.store.all('agent_connection').length });
  async function serve(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('cache-control', 'no-store');
    const path = req.url?.split('?')[0] ?? '';
    if (path.startsWith('/validation/v1/')) {
      const token = typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ') ? req.headers.authorization.slice(7) : '';
      if (!tokenEqual(token, accessToken)) { send(res, 403, { error: 'fixture-authorization-required' }); return; }
      try {
        if (path === '/validation/v1/config' && req.method === 'GET') {
          const receipt = await ownerRequest({ op: 'ticket' }), ticket = deviceConnectTicketSchema.parse(receipt.data);
          send(res, 200, { synthetic: true, ticket, member: { username: member.user.username, password }, serverPlatform: process.platform,
            exportId: exported.exportId, versionId: version.id, expectedArchiveHash, ownerPid: receipt.ownerPid }); return;
        }
        if (path === '/validation/v1/advance' && req.method === 'POST') {
          const op = operationSchema.parse(await bodyJson(req));
          if (op.op === 'offline') {
            backendPort = 0; send(res, 200, { synthetic: true, offline: true }); return;
          }
          if (op.op === 'restart') {
            await restartBackend(); const view = await ownerRequest({ op: 'devices' });
            const devices = z.array(z.object({ online: z.boolean() }).passthrough()).parse(view.data);
            send(res, 200, { ...summary(), devicesOffline: devices.every(d => !d.online), ownerPid: view.ownerPid }); return;
          }
          const receipt = await ownerRequest(op);
          send(res, 200, { synthetic: true, ownerPid: receipt.ownerPid, done: true }); return;
        }
        if (path === '/validation/v1/summary' && req.method === 'GET') { send(res, 200, summary()); return; }
        if (path === '/validation/v1/report' && req.method === 'POST') {
          const report = reportSchema.parse(await bodyJson(req));
          const reportBytes = Buffer.from(JSON.stringify(report, null, 2) + '\n');
          await writeFile(join(directory, 'guest-report.json'), reportBytes, { mode: 0o600 });
          send(res, 200, { received: true, reportHash: sha256(reportBytes) }); return;
        }
        if (path === '/validation/v1/bundle' && req.method === 'GET' && options.bundle) {
          const bytes = await readFile(options.bundle);
          if (bytes.length > 256 * 1024 * 1024) throw Error('fixture-bundle-limit');
          res.writeHead(200, { 'content-type': 'application/zip', 'content-length': String(bytes.length) }); res.end(bytes); return;
        }
        send(res, 404, { error: 'fixture-route-not-found' });
      } catch { send(res, 400, { error: 'fixture-operation-failed' }); }
      return;
    }
    if (path === '/executor/v1/claim') claimRequests++;
    if (!backendPort) { send(res, 503, { error: 'fixture-backend-offline' }); return; }
    const headers = { ...req.headers, host: origin.host, 'x-forwarded-proto': 'https',
      'x-forwarded-host': origin.host, 'x-forwarded-for': req.socket.remoteAddress ?? '127.0.0.1' };
    delete headers.forwarded;
    const upstream = httpRequest({ host: '127.0.0.1', port: backendPort, path: req.url, method: req.method, headers }, incoming => {
      res.writeHead(incoming.statusCode!, incoming.headers); incoming.pipe(res);
    });
    upstream.on('error', () => { if (!res.headersSent) send(res, 502, { error: 'fixture-upstream-failed' }); else res.destroy(); });
    req.pipe(upstream); req.on('close', () => { if (req.aborted) upstream.destroy(); }); res.on('close', () => upstream.destroy());
  }
  const edge: Server = createServer({ cert, key }, (req, res) => void serve(req, res));
  await new Promise<void>((yes, no) => { edge.once('error', no); edge.listen(Number(origin.port), '127.0.0.1', () => yes()); });
  let closed = false;
  return { directory, origin: origin.origin, summary,
    close: async () => {
      if (closed) return; closed = true;
      edge.closeAllConnections(); await new Promise<void>((yes, no) => edge.close(e => e ? no(e) : yes()));
      await app.close(); await engine.shutdown();
    } };
}
if (isMain(import.meta.url)) {
  try {
    const args = cliArgs(), server = await startCrossDeviceServer({ directory: args.get('--directory')!, origin: args.get('--origin')!,
      certificate: args.get('--certificate')!, key: args.get('--key')!, ca: args.get('--ca')!, bundle: args.get('--bundle') });
    process.stdout.write(JSON.stringify({ ready: true, synthetic: true, directory: server.directory, origin: server.origin,
      guestInput: join(server.directory, 'guest-input.json'), ca: join(server.directory, 'ca.pem') }) + '\n');
    let closing = false;
    const close = async () => { if (closing) return; closing = true; await server.close(); process.exit(0); };
    process.on('SIGINT', () => void close()); process.on('SIGTERM', () => void close());
    process.stdin.setEncoding('utf8'); process.stdin.on('data', data => { if (String(data).trim() === 'stop') void close(); });
    process.stdin.on('end', () => void close());
  } catch { process.stderr.write('cross-device-server-failed\n'); process.exitCode = 1; }
}
