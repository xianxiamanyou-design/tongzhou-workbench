import { request } from 'node:https';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

/** Test-only transport: trust this fixture CA for this request, never globally. */
export function fixtureTransport(origin: string, ca: Buffer, connectHost?: string): typeof fetch {
  const base = new URL(origin);
  if (base.protocol !== 'https:' || base.username || base.password || base.pathname !== '/' || base.search || base.hash)
    throw Error('invalid-fixture-origin');
  return async (input, init) => {
    const url = new URL(String(input));
    if (url.origin !== base.origin || init?.redirect !== 'error') throw Error('fixture-transport-origin');
    return await new Promise<Response>((yes, no) => {
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      // A host-side owner client connects to loopback, while the HTTP Host is
      // the configured guest origin. Both names must be in the fixture SAN.
      headers.host = url.host;
      const body = init?.body === undefined ? undefined : Buffer.from(String(init.body));
      if (body) headers['content-length'] = String(body.length);
      const req = request({ protocol: 'https:', hostname: connectHost ?? url.hostname, port: url.port,
        path: url.pathname + url.search, method: init?.method ?? 'GET', headers, ca,
        rejectUnauthorized: true, signal: init?.signal ?? undefined, timeout: 15000 }, res => {
        const chunks: Buffer[] = []; let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > 65 * 1024 * 1024) { req.destroy(Error('fixture-response-size')); return; }
          chunks.push(chunk);
        });
        res.on('error', no);
        res.on('end', () => {
          const responseHeaders = new Headers();
          for (const [key, value] of Object.entries(res.headers)) {
            if (Array.isArray(value)) for (const part of value) responseHeaders.append(key, part);
            else if (value !== undefined) responseHeaders.set(key, value);
          }
          yes(new Response(Buffer.concat(chunks), { status: res.statusCode!, headers: responseHeaders }));
        });
      });
      req.on('error', no); req.on('timeout', () => req.destroy(Error('fixture-request-timeout')));
      req.end(body);
    });
  };
}

export const inputSchema = z.object({ format: z.literal('tongzhou-cross-device-input'), synthetic: z.literal(true),
  origin: z.string().url(), caFile: z.string().min(1).max(4096), accessToken: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
const checkNames = ['configuredOrigin', 'eightDigitCode', 'singleClaimRequest', 'nativePrivateStorage', 'pendingCannotRegister',
  'duplicateJoinNoNetwork', 'identityPreserved', 'ownerSeparateProcess', 'registeredDisabled', 'finishRepeatDisabled',
  'finishStableIdentity', 'serverRejectsConsumedTicket', 'onlineWithoutExecution', 'downloadAuthorized', 'allDeliveryHashes',
  'networkFailureNoRetry', 'restartOfflineUntilHeartbeat', 'restartNoModelRetry', 'reconnectWithoutRePairing',
  'identityAfterRestart', 'revokedCannotAuthenticate', 'revokedCannotHeartbeat', 'revokedReadOnlyStatus',
  'oldDownloadCookieRevoked', 'zeroModelCalls', 'twoClaimRequestsOnly'] as const;
const checksSchema = z.object(Object.fromEntries(checkNames.map(name => [name, z.boolean().optional()]))).strict();
export const reportSchema = z.object({ format: z.literal('tongzhou-cross-device-report'), synthetic: z.literal(true),
  successful: z.boolean(), platform: z.enum(['darwin', 'win32', 'linux']), arch: z.enum(['x64', 'arm64']),
  nodeVersion: z.string().regex(/^v[0-9.]+$/), clientPid: z.number().int().positive(),
  systemType: z.enum(['Darwin', 'Windows_NT', 'Linux']), systemRelease: z.string().regex(/^[a-zA-Z0-9._+-]{1,80}$/),
  crossOperatingSystems: z.boolean(), serverPlatform: z.enum(['darwin', 'win32', 'linux']).optional(),
  ownerClientSeparateProcess: z.boolean(), executionAuthorized: z.literal(false), modelCalls: z.literal(0),
  checks: checksSchema,
  failedStage: z.enum(['configure', 'join', 'pendingApproval', 'duplicateJoin', 'approve', 'finish', 'duplicateClaim',
    'heartbeat', 'download', 'networkFailure', 'restart', 'revoke', 'memberRevocation']).optional(),
  archiveHash: z.string().regex(/^[a-f0-9]{64}$/).optional(), archiveFiles: z.number().int().min(1).max(2048).optional(),
}).strict();
export type CrossDeviceReport = z.infer<typeof reportSchema>;
export const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
export function jsonFile(path: string) {
  const bytes = readFileSync(path); if (bytes.length > 128 * 1024) throw Error('fixture-json-size');
  return JSON.parse(bytes.toString('utf8')) as unknown;
}
export function cliArgs(argv = process.argv.slice(2)) {
  const values = new Map<string, string>();
  for (let n = 0; n < argv.length; n += 2) {
    if (!/^--[a-z-]+$/.test(argv[n] ?? '') || !argv[n + 1] || values.has(argv[n]!)) throw Error('fixture-arguments');
    values.set(argv[n]!, argv[n + 1]!);
  }
  return values;
}
export const isMain = (url: string) => Boolean(process.argv[1] && fileURLToPath(url) === resolve(process.argv[1]));
export async function loginFixture(transport: typeof fetch, origin: string, account: { username: string; password: string }) {
  const response = await transport(origin + '/api/login', { method: 'POST', redirect: 'error', credentials: 'omit',
    headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(account) });
  if (response.status !== 200) throw Error('fixture-login-rejected');
  const raw = z.object({ csrf: z.string().min(1) }).passthrough().parse(await response.json());
  const cookie = response.headers.get('set-cookie')?.split(';')[0];
  if (!cookie?.startsWith('relay_session=') || !response.headers.get('set-cookie')?.includes('Secure')) throw Error('fixture-secure-cookie');
  return { cookie, csrf: raw.csrf };
}
