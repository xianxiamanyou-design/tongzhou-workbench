import { expect, it } from 'vitest';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fixtureTransport, inputSchema, reportSchema, sha256 } from '../scripts/validation/cross-device-http.js';
import { verifyFixtureDelivery } from '../scripts/validation/cross-device-client.js';
import { deliveryZip } from '../apps/server/src/export-download.js';
import { startCrossDeviceServer } from '../scripts/validation/cross-device-server.js';

async function freePort() {
  const listener = createServer();
  await new Promise<void>(yes => listener.listen(0, '127.0.0.1', yes));
  const address = listener.address();
  if (!address || typeof address === 'string') throw Error('fixture-port');
  const port = address.port; await new Promise<void>(yes => listener.close(() => yes())); return port;
}
async function tlsFixture(root: string) {
  const ca = join(root, 'ca.pem'), caKey = join(root, 'ca.key'), cert = join(root, 'server.pem'), key = join(root, 'server.key'), csr = join(root, 'server.csr');
  const openssl = promisify(execFile);
  await openssl('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', caKey, '-out', ca, '-days', '1', '-subj', '/CN=Tongzhou Synthetic Test CA']);
  await openssl('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', csr, '-subj', '/CN=Tongzhou Synthetic Test Server']);
  const ext = join(root, 'server-ext.cnf');
  await writeFile(ext, 'subjectAltName=IP:127.0.0.1,IP:10.0.2.2\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n');
  await openssl('openssl', ['x509', '-req', '-in', csr, '-CA', ca, '-CAkey', caKey, '-CAserial', join(root, 'ca.srl'), '-CAcreateserial', '-out', cert, '-days', '1', '-extfile', ext]);
  return { ca, cert, key };
}

it.skipIf(!['darwin', 'win32'].includes(process.platform))('真实 HTTPS、独立 server/owner/device 进程验证配对、禁用登记、下载与故障撤权，零模型调用', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tongzhou-cross-device-'))), tls = await tlsFixture(root),
    fixture = join(root, 'host-fixture'), origin = `https://127.0.0.1:${await freePort()}`;
  const server = spawn(process.execPath, ['--import', 'tsx', 'scripts/validation/cross-device-server.ts', '--directory', fixture,
    '--origin', origin, '--certificate', tls.cert, '--key', tls.key, '--ca', tls.ca], { cwd: resolve('.'), stdio: ['pipe', 'pipe', 'pipe'] });
  let serverOutput = '', serverError = '';
  server.stdout.on('data', bytes => { serverOutput += bytes.toString(); }); server.stderr.on('data', bytes => { serverError += bytes.toString(); });
  try {
    const ready = await new Promise<any>((yes, no) => {
      const timer = setTimeout(() => no(Error('fixture-server-ready-timeout')), 45000);
      server.once('exit', code => { clearTimeout(timer); no(Error('fixture-server-exited-' + code + ':' + serverError)); });
      server.stdout.on('data', () => {
        const line = serverOutput.split('\n').find(text => text.startsWith('{'));
        if (line) { clearTimeout(timer); yes(JSON.parse(line)); }
      });
    });
    expect(ready).toMatchObject({ ready: true, synthetic: true, origin });
    const inputFile = join(fixture, 'guest-input.json'), input = inputSchema.parse(JSON.parse(await readFile(inputFile, 'utf8'))),
      transport = fixtureTransport(origin, await readFile(join(fixture, 'ca.pem')));
    const noAuthorization = await transport(origin + '/validation/v1/config', { redirect: 'error' });
    expect(noAuthorization.status).toBe(403);
    await expect(fixtureTransport(origin, Buffer.from('untrusted'))(origin + '/api/bootstrap-status', { redirect: 'error' })).rejects.toThrow();
    const reportFile = join(root, 'client-report.json');
    const client = await promisify(execFile)(process.execPath, ['--import', 'tsx', 'scripts/validation/cross-device-client.ts',
      '--input', inputFile, '--directory', join(root, '客户端 中文 空格'), '--report', reportFile], { cwd: resolve('.'), timeout: 100000, maxBuffer: 32768 });
    const report = reportSchema.parse(JSON.parse(client.stdout));
    expect(report.successful, JSON.stringify(report)).toBe(true);
    expect(report.clientPid).not.toBe(server.pid); expect(report.ownerClientSeparateProcess).toBe(true);
    expect(Object.values(report.checks).every(Boolean)).toBe(true); expect(report.modelCalls).toBe(0);
    expect(JSON.parse(await readFile(join(fixture, 'guest-report.json'), 'utf8'))).toEqual(report);
    expect(JSON.parse(await readFile(reportFile, 'utf8'))).toEqual(report);
    const summary = await transport(origin + '/validation/v1/summary', { redirect: 'error', headers: { authorization: 'Bearer ' + input.accessToken } });
    expect(await summary.json()).toMatchObject({ modelCalls: 0, runRecords: 0, claimRequests: 2, backendRestarts: 1,
      ownerClientSeparateProcess: true, allConnectionsDisabled: true, connections: 1 });
    expect(serverOutput).not.toContain(input.accessToken); expect(client.stdout).not.toContain(input.accessToken);
    expect(client.stdout).not.toContain('pairingToken'); expect(client.stdout).not.toContain('deviceToken');
  } finally {
    if (server.exitCode === null) {
      server.stdin.write('stop\n');
      await new Promise<void>(yes => { const timer = setTimeout(() => { server.kill('SIGTERM'); yes(); }, 10000); server.once('exit', () => { clearTimeout(timer); yes(); }); });
    }
    await rm(root, { recursive: true, force: true });
  }
}, 120000);

it('报告严格白名单拒绝token、密码和原始错误，网络验收不伪装成模型验收', () => {
  const report = { format: 'tongzhou-cross-device-report', synthetic: true, successful: false, platform: 'win32', arch: 'x64',
    nodeVersion: 'v24.16.0', clientPid: 42, ownerClientSeparateProcess: true, executionAuthorized: false, modelCalls: 0,
    systemType: 'Windows_NT', systemRelease: '10.0.20348', crossOperatingSystems: true, serverPlatform: 'darwin',
    checks: { registeredDisabled: true }, failedStage: 'heartbeat' };
  expect(reportSchema.parse(report)).toEqual(report);
  for (const patch of [{ deviceToken: 'secret' }, { password: 'secret' }, { rawError: 'secret' }, { modelCalls: 1 }, { executionAuthorized: true }, { synthetic: false },
    { checks: { accidentalSecretValue: true } }])
    expect(() => reportSchema.parse({ ...report, ...patch })).toThrow();
});

it('独立ZIP校验发现CRC篡改、清单hash不一致和额外未列文件', () => {
  const exportId = '00000000-0000-4000-8000-000000000001', versionId = '00000000-0000-4000-8000-000000000002', document = Buffer.from('合成正文'),
    manifest = Buffer.from(JSON.stringify({ format: 'tongzhou-delivery', exportId, versionId, files: [{ path: 'document.md', hash: sha256(document) }] }));
  const fixed = [{ path: 'document.md', bytes: document }, { path: 'delivery/file-manifest.json', bytes: manifest }];
  const good = deliveryZip(fixed, '2026-10-01T00:00:00Z'), expected = { exportId, versionId, expectedArchiveHash: sha256(good) };
  expect(verifyFixtureDelivery(good, expected)).toEqual({ archiveHash: sha256(good), archiveFiles: 2 });
  const corrupt = Buffer.from(good); corrupt[30 + Buffer.byteLength('document.md')]! ^= 1;
  expect(() => verifyFixtureDelivery(corrupt, { ...expected, expectedArchiveHash: sha256(corrupt) })).toThrow('crc');
  const wrongManifest = deliveryZip([{ path: 'document.md', bytes: Buffer.from('changed') }, fixed[1]!], '2026-10-01T00:00:00Z');
  expect(() => verifyFixtureDelivery(wrongManifest, { ...expected, expectedArchiveHash: sha256(wrongManifest) })).toThrow('file-hash');
  const unlisted = deliveryZip([...fixed, { path: 'extra.md', bytes: Buffer.from('unexpected') }], '2026-10-01T00:00:00Z');
  expect(() => verifyFixtureDelivery(unlisted, { ...expected, expectedArchiveHash: sha256(unlisted) })).toThrow('unlisted-files');
});

it('服务端拒绝公网/局域网绑定、正式4317端口以及正式数据目录', async () => {
  for (const origin of ['https://0.0.0.0:14417', 'https://192.168.1.2:14417', 'https://127.0.0.1:4317', 'http://127.0.0.1:14417'])
    await expect(startCrossDeviceServer({ directory: '/unused', origin, certificate: '/unused', key: '/unused', ca: '/unused' })).rejects.toThrow('fixture-origin');
  await expect(startCrossDeviceServer({ directory: resolve('.local'), origin: 'https://127.0.0.1:14417', certificate: '/unused', key: '/unused', ca: '/unused' })).rejects.toThrow('fixture-directory');
});
