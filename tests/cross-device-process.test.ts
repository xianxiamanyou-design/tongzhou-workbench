import { expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureTransport } from '../scripts/validation/cross-device-http.js';
import { startCrossDeviceServer } from '../scripts/validation/cross-device-server.js';

it('真实HTTPS夹具拒绝非ASCII和缺失授权头后仍存活，不泄露内部错误', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tongzhou-cross-auth-')));
  let server: Awaited<ReturnType<typeof startCrossDeviceServer>> | undefined;
  try {
    const cert = join(root, 'certificate.pem'), key = join(root, 'private-key.pem'), config = join(root, 'openssl.cnf');
    await writeFile(config, '[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=Tongzhou Synthetic TLS\n[ext]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,digitalSignature,keyEncipherment,keyCertSign\n');
    await promisify(execFile)('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-config', config]);
    const listener = createServer();
    await new Promise<void>(yes => listener.listen(0, '127.0.0.1', yes));
    const address = listener.address();
    if (!address || typeof address === 'string') throw Error('fixture-port-unavailable');
    const origin = `https://127.0.0.1:${address.port}`;
    await new Promise<void>(yes => listener.close(() => yes()));
    server = await startCrossDeviceServer({ directory: join(root, 'host'), origin, certificate: cert, key, ca: cert });
    const transport = fixtureTransport(origin, await readFile(cert));
    const unauthorizedHeaders: Record<string, string>[] = [{ authorization: 'Bearer ' + 'é'.repeat(64) }, {}];
    for (const headers of unauthorizedHeaders) {
      const denied = await transport(origin + '/validation/v1/config', { redirect: 'error', headers });
      expect(denied.status).toBe(403);
      expect(await denied.json()).toEqual({ error: 'fixture-authorization-required' });
    }
    const stillAlive = await transport(origin + '/api/bootstrap-status', { redirect: 'error' });
    expect(stillAlive.status).toBe(200); expect(await stillAlive.json()).toEqual({ needed: false });
    expect(server.summary()).toMatchObject({ modelCalls: 0, runRecords: 0, claimRequests: 0 });
  } finally {
    await server?.close(); await rm(root, { recursive: true, force: true });
  }
}, 30000);
