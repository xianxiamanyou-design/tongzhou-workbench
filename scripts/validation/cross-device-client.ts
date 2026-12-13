import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { release, type } from 'node:os';
import { z } from 'zod';
import { DeviceClient } from '../../apps/worker/src/device-client.js';
import { DeviceCredentialFile } from '../../apps/worker/src/device-credentials.js';
import { deviceConnectStatus, DeviceOnboardingError, finishDeviceConnect, joinDeviceFromTicket } from '../../apps/worker/src/device-onboarding.js';
import { ensureDevicePrivateDirectory } from '../../apps/worker/src/device-private-storage.js';
import { deviceConnectTicketSchema } from '../../packages/contracts/src/connection-onboarding.js';
import { cliArgs, fixtureTransport, inputSchema, isMain, jsonFile, loginFixture, reportSchema, sha256, type CrossDeviceReport } from './cross-device-http.js';

const configurationSchema = z.object({ synthetic: z.literal(true), ticket: deviceConnectTicketSchema,
  member: z.object({ username: z.string(), password: z.string() }).strict(), exportId: z.guid(),
  versionId: z.guid(), expectedArchiveHash: z.string().regex(/^[a-f0-9]{64}$/), ownerPid: z.number().int().positive(),
  serverPlatform: z.enum(['darwin', 'win32', 'linux']),
}).strict();
const crc32 = (bytes: Buffer) => {
  let result = 0xffffffff;
  for (const byte of bytes) { result ^= byte; for (let n = 0; n < 8; n++) result = (result & 1) ? (result >>> 1) ^ 0xedb88320 : result >>> 1; }
  return (result ^ 0xffffffff) >>> 0;
};
/** Independent bounded ZIP/CRC and fixed manifest hash verification. */
export function verifyFixtureDelivery(bytes: Buffer, expected: { expectedArchiveHash: string; exportId: string; versionId: string }) {
  if (bytes.length < 22 || bytes.length > 65 * 1024 * 1024 || sha256(bytes) !== expected.expectedArchiveHash) throw Error('fixture-archive-hash');
  const end = bytes.length - 22;
  if (bytes.readUInt32LE(end) !== 0x06054b50 || bytes.readUInt16LE(end + 20) !== 0 || bytes.readUInt16LE(end + 4) !== 0 || bytes.readUInt16LE(end + 6) !== 0) throw Error('fixture-archive-end');
  const count = bytes.readUInt16LE(end + 10), centralSize = bytes.readUInt32LE(end + 12), start = bytes.readUInt32LE(end + 16);
  if (count < 2 || count > 2048 || bytes.readUInt16LE(end + 8) !== count || start + centralSize !== end) throw Error('fixture-archive-directory');
  const entries = new Map<string, Buffer>(); let cursor = start;
  for (let n = 0; n < count; n++) {
    if (cursor + 46 > end || bytes.readUInt32LE(cursor) !== 0x02014b50 || bytes.readUInt16LE(cursor + 8) !== 0x0800 || bytes.readUInt16LE(cursor + 10) !== 0) throw Error('fixture-archive-format');
    const crc = bytes.readUInt32LE(cursor + 16), length = bytes.readUInt32LE(cursor + 24), nameLength = bytes.readUInt16LE(cursor + 28),
      extraLength = bytes.readUInt16LE(cursor + 30), commentLength = bytes.readUInt16LE(cursor + 32), offset = bytes.readUInt32LE(cursor + 42);
    const name = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(cursor + 46, cursor + 46 + nameLength));
    if (bytes.readUInt32LE(cursor + 20) !== length || offset + 30 > start || extraLength || commentLength ||
        !name || name.startsWith('/') || name.split('/').some(p => !p || p === '..' || p === '.') || /[\\\x00-\x1f:]/.test(name) || entries.has(name)) throw Error('fixture-archive-path');
    if (bytes.readUInt32LE(offset) !== 0x04034b50 || bytes.readUInt16LE(offset + 6) !== 0x0800 || bytes.readUInt16LE(offset + 8) !== 0 ||
        bytes.readUInt32LE(offset + 14) !== crc || bytes.readUInt32LE(offset + 18) !== length || bytes.readUInt32LE(offset + 22) !== length ||
        bytes.readUInt16LE(offset + 26) !== nameLength || bytes.readUInt16LE(offset + 28) !== 0 ||
        !bytes.subarray(offset + 30, offset + 30 + nameLength).equals(bytes.subarray(cursor + 46, cursor + 46 + nameLength))) throw Error('fixture-archive-local-header');
    const contentStart = offset + 30 + nameLength;
    if (contentStart + length > start) throw Error('fixture-archive-length');
    const content = bytes.subarray(contentStart, contentStart + length);
    if (crc32(content) !== crc) throw Error('fixture-archive-crc');
    entries.set(name, content); cursor += 46 + nameLength;
  }
  if (cursor !== end) throw Error('fixture-archive-directory-end');
  const rawManifest = entries.get('delivery/file-manifest.json'); if (!rawManifest) throw Error('fixture-archive-manifest');
  const manifest = z.object({ format: z.literal('tongzhou-delivery'), exportId: z.literal(expected.exportId), versionId: z.literal(expected.versionId),
    files: z.array(z.object({ path: z.string(), hash: z.string().regex(/^[a-f0-9]{64}$/) }).strict()).min(1).max(2047),
  }).passthrough().parse(JSON.parse(rawManifest.toString('utf8')));
  const seen = new Set<string>();
  for (const file of manifest.files) {
    const content = entries.get(file.path);
    if (!content || seen.has(file.path) || file.path === 'delivery/file-manifest.json' || sha256(content) !== file.hash) throw Error('fixture-file-hash');
    seen.add(file.path);
  }
  if (seen.size + 1 !== entries.size) throw Error('fixture-unlisted-files');
  return { archiveHash: sha256(bytes), archiveFiles: entries.size };
}

export async function runCrossDeviceClient(inputFile: string, directory: string, reportFile: string) {
  const input = inputSchema.parse(jsonFile(inputFile)), root = ensureDevicePrivateDirectory(resolve(directory));
  const transport = fixtureTransport(input.origin, readFileSync(resolve(dirname(inputFile), input.caFile)));
  let networkCalls = 0;
  const counted: typeof fetch = async (url, init) => { networkCalls++; return await transport(url, init); };
  const report: CrossDeviceReport = { format: 'tongzhou-cross-device-report', synthetic: true, successful: false,
    platform: process.platform as CrossDeviceReport['platform'], arch: process.arch as CrossDeviceReport['arch'],
    nodeVersion: process.version, clientPid: process.pid, ownerClientSeparateProcess: false,
    systemType: type() as CrossDeviceReport['systemType'], systemRelease: release(), crossOperatingSystems: false,
    executionAuthorized: false, modelCalls: 0, checks: {} };
  let stage: NonNullable<CrossDeviceReport['failedStage']> = 'configure';
  const check = (name: string, valid: boolean) => { report.checks[name] = valid; if (!valid) throw Error('fixture-check-failed'); };
  const control = async (path: string, body?: unknown) => {
    const response = await transport(input.origin + '/validation/v1/' + path, { method: body === undefined ? 'GET' : 'POST',
      redirect: 'error', credentials: 'omit', headers: { authorization: 'Bearer ' + input.accessToken,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    if (response.status !== 200) throw Error('fixture-control-rejected'); return await response.json() as any;
  };
  try {
    const config = configurationSchema.parse(await control('config'));
    report.serverPlatform = config.serverPlatform; report.crossOperatingSystems = config.serverPlatform !== process.platform;
    check('configuredOrigin', config.ticket.serviceOrigin === input.origin);
    const ticket = join(root, '合成 接入票.json'); writeFileSync(ticket, JSON.stringify(config.ticket), { mode: 0o600 });
    const deviceDirectory = join(root, '设备私有目录');
    stage = 'join'; const joined = await joinDeviceFromTicket(ticket, deviceDirectory, { transport: counted });
    check('eightDigitCode', /^[A-F0-9]{8}$/.test(joined.confirmationCode));
    check('singleClaimRequest', networkCalls === 1);
    check('nativePrivateStorage', true);
    const credential = new DeviceCredentialFile(deviceDirectory).load();
    const identityBefore = readFileSync(join(deviceDirectory, 'device-identity.json'));
    stage = 'pendingApproval'; let pendingRefused = false;
    try { await finishDeviceConnect(deviceDirectory, { transport: counted }); }
    catch (error) { pendingRefused = error instanceof DeviceOnboardingError && error.code === 'finish'; }
    check('pendingCannotRegister', pendingRefused);
    stage = 'duplicateJoin'; const beforeDuplicate = networkCalls; let duplicateRefused = false;
    try { await joinDeviceFromTicket(ticket, deviceDirectory, { transport: counted }); }
    catch (error) { duplicateRefused = error instanceof DeviceOnboardingError && error.code === 'existing'; }
    check('duplicateJoinNoNetwork', duplicateRefused && networkCalls === beforeDuplicate);
    check('identityPreserved', identityBefore.equals(readFileSync(join(deviceDirectory, 'device-identity.json'))));
    stage = 'approve'; const approved = await control('advance', { op: 'approve', deviceId: credential.deviceId, code: joined.confirmationCode });
    check('ownerSeparateProcess', Number.isInteger(approved.ownerPid) && approved.ownerPid > 0);
    report.ownerClientSeparateProcess = true;
    stage = 'finish'; const registered = await finishDeviceConnect(deviceDirectory, { transport: counted });
    check('registeredDisabled', registered.state === 'disabled');
    const connectionFile = join(deviceDirectory, 'connection-codex.json'), connectionBefore = readFileSync(connectionFile);
    check('finishRepeatDisabled', (await finishDeviceConnect(deviceDirectory, { transport: counted })).state === 'disabled');
    check('finishStableIdentity', connectionBefore.equals(readFileSync(connectionFile)));
    const client = new DeviceClient(input.origin, credential, counted);
    stage = 'duplicateClaim'; let reusedRejected = false;
    try { await new DeviceClient(input.origin, undefined, counted).claim(config.ticket.pairingToken,
      { name: config.ticket.name, platform: process.platform as 'darwin' | 'win32', arch: process.arch as 'arm64' | 'x64', clientVersion: '0.1.0', protocolVersion: 1 }); }
    catch (error) { reusedRejected = error instanceof Error && error.message.includes('HTTP 403'); }
    check('serverRejectsConsumedTicket', reusedRejected);
    stage = 'heartbeat'; const heartbeat = await client.heartbeat();
    check('onlineWithoutExecution', heartbeat.online && heartbeat.executionAuthorized === false);
    stage = 'download'; const memberSession = await loginFixture(transport, input.origin, config.member);
    const download = async () => await transport(input.origin + `/api/exports/${config.exportId}/download`,
      { redirect: 'error', credentials: 'omit', headers: { cookie: memberSession.cookie } });
    const packageResponse = await download(); check('downloadAuthorized', packageResponse.status === 200 && packageResponse.headers.get('content-type')?.includes('application/zip') === true);
    const archive = Buffer.from(await packageResponse.arrayBuffer()), proof = verifyFixtureDelivery(archive, config);
    Object.assign(report, proof); writeFileSync(join(root, '合成交付包.zip'), archive, { mode: 0o600 });
    check('allDeliveryHashes', true);
    stage = 'networkFailure'; await control('advance', { op: 'offline' });
    const beforeOffline = networkCalls; let offlineRejected = false;
    try { await client.heartbeat(); } catch { offlineRejected = true; }
    await new Promise(yes => setTimeout(yes, 100));
    check('networkFailureNoRetry', offlineRejected && networkCalls === beforeOffline + 1);
    stage = 'restart'; const restarted = await control('advance', { op: 'restart' });
    check('restartOfflineUntilHeartbeat', restarted.devicesOffline === true);
    check('restartNoModelRetry', restarted.modelCalls === 0 && restarted.runRecords === 0 && restarted.allConnectionsDisabled === true);
    check('reconnectWithoutRePairing', (await client.heartbeat()).online);
    check('identityAfterRestart', identityBefore.equals(readFileSync(join(deviceDirectory, 'device-identity.json'))));
    stage = 'revoke'; await control('advance', { op: 'revoke', deviceId: credential.deviceId });
    let identityRejected = false, heartbeatRejected = false;
    try { await client.identity(); } catch (error) { identityRejected = error instanceof Error && error.message.includes('HTTP 401'); }
    try { await client.heartbeat(); } catch (error) { heartbeatRejected = error instanceof Error && error.message.includes('HTTP 401'); }
    check('revokedCannotAuthenticate', identityRejected); check('revokedCannotHeartbeat', heartbeatRejected);
    check('revokedReadOnlyStatus', (await deviceConnectStatus(deviceDirectory, { transport: counted })).state === 'revoked');
    stage = 'memberRevocation'; await control('advance', { op: 'removeMember' });
    const denied = await download(); check('oldDownloadCookieRevoked', denied.status === 404);
    const summary = await control('summary');
    check('zeroModelCalls', summary.modelCalls === 0 && summary.runRecords === 0 && summary.allConnectionsDisabled === true);
    check('twoClaimRequestsOnly', summary.claimRequests === 2);
    report.successful = true;
  } catch { report.failedStage = stage; }
  const safeReport = reportSchema.parse(report), reportBytes = Buffer.from(JSON.stringify(safeReport, null, 2) + '\n');
  writeFileSync(reportFile, reportBytes, { mode: 0o600 });
  try { await control('report', safeReport); } catch { /* Local safe report is preserved when upload fails. */ }
  return safeReport;
}
if (isMain(import.meta.url)) {
  try {
    const args = cliArgs(), report = await runCrossDeviceClient(resolve(args.get('--input')!), args.get('--directory')!, resolve(args.get('--report')!));
    process.stdout.write(JSON.stringify(report) + '\n'); if (!report.successful) process.exitCode = 1;
  } catch { process.stderr.write('cross-device-client-preflight-failed\n'); process.exitCode = 1; }
}
