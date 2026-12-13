import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { cliArgs, fixtureTransport, isMain, jsonFile, loginFixture } from './cross-device-http.js';

const ownerSchema = z.object({ synthetic: z.literal(true), origin: z.string().url(), caFile: z.string(),
  username: z.string(), password: z.string(), projectId: z.string(), memberId: z.string(),
}).strict();
const operationSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('ticket') }).strict(),
  z.object({ op: z.literal('approve'), deviceId: z.guid(), code: z.string().regex(/^[A-F0-9]{8}$/) }).strict(),
  z.object({ op: z.literal('revoke'), deviceId: z.guid() }).strict(),
  z.object({ op: z.literal('removeMember') }).strict(),
  z.object({ op: z.literal('devices') }).strict(),
]);
/** An independent browser-session client of the actual owner APIs. */
export async function ownerOperation(configFile: string, raw: unknown) {
  const config = ownerSchema.parse(jsonFile(configFile)), operation = operationSchema.parse(raw);
  const transport = fixtureTransport(config.origin, readFileSync(config.caFile), '127.0.0.1');
  const session = await loginFixture(transport, config.origin, { username: config.username, password: config.password });
  const path = operation.op === 'ticket' ? '/api/connection-onboarding/ticket'
    : operation.op === 'devices' ? '/api/devices'
    : operation.op === 'removeMember' ? `/api/projects/${config.projectId}/members/${config.memberId}/remove`
    : `/api/devices/${operation.deviceId}/${operation.op}`;
  const body = operation.op === 'ticket' ? { agent: 'codex', name: '合成跨设备 Codex' }
    : operation.op === 'approve' ? { code: operation.code } : {};
  const response = await transport(config.origin + path, { method: operation.op === 'devices' ? 'GET' : 'POST',
    redirect: 'error', credentials: 'omit', headers: { 'content-type': 'application/json', origin: config.origin,
      cookie: session.cookie, 'x-relay-csrf': session.csrf },
    ...(operation.op === 'devices' ? {} : { body: JSON.stringify(body) }) });
  if (response.status !== 200) throw Error('fixture-owner-operation-rejected');
  return { ownerPid: process.pid, data: await response.json() };
}
if (isMain(import.meta.url)) {
  try {
    const args = cliArgs();
    const result = await ownerOperation(args.get('--config')!, JSON.parse(args.get('--operation')!));
    // Captured privately by the harness parent; tickets are never its public log.
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch { process.stderr.write('cross-device-owner-failed\n'); process.exitCode = 1; }
}
