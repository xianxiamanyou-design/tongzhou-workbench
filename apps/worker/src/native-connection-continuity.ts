/** Read-only continuity of installation metadata after one audited source change.
 * This receipt grants no model/task/device authority and never rewrites history. */
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { release } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { AgentConnection } from '../../../packages/contracts/src/index.js';
import { runtimeIdentitySchema, type RuntimeIdentity } from '../../../packages/contracts/src/plugins.js';

const transition = 'c61.1-to-c62-dsh-continuity-20261023' as const;
const agents = ['codex', 'hermes', 'qoder-cn', 'zcode'] as const;
const digest = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
const sha = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const reject = (): never => { throw Error('原连接的本机兼容记录需要重新核对；未继承任务、模型或设备许可'); };
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f]/.test(value);

export interface NativeConnectionContinuityReceipt {
  kind: 'audited-native-connection-continuity-v1'; format: 1; transition: typeof transition;
  connectionId: string; ownerId: string; agent: typeof agents[number];
  connectionBinding: string; machineBinding: string; osRelease: string;
  previousIdentity: RuntimeIdentity; currentIdentity: RuntimeIdentity;
  reviewArchiveHash: string; checkedAt: string; realModelCalls: 0; currentTaskVerified: false;
}
const receiptKeys = ['kind', 'format', 'transition', 'connectionId', 'ownerId', 'agent', 'connectionBinding', 'machineBinding',
  'osRelease', 'previousIdentity', 'currentIdentity', 'reviewArchiveHash', 'checkedAt', 'realModelCalls', 'currentTaskVerified'];
const sameIdentity = (a: unknown, b: unknown) => {
  const left = runtimeIdentitySchema.parse(a), right = runtimeIdentitySchema.parse(b);
  return (Object.keys(left) as (keyof RuntimeIdentity)[]).every(key => left[key] === right[key]);
};
type Declaration = Record<string, unknown> & { kind: 'audited-source-continuity-v2'; reviewHash: string };
function declaration(c: AgentConnection): Declaration | undefined {
  const value = (c as AgentConnection & { nativeContinuity?: unknown }).nativeContinuity as unknown;
  if (value === undefined || object(value) && ['audited-source-continuity', 'unavailable-zcode-diagnostic-refresh'].includes(value.kind as string)) return;
  if (!object(value) || value.kind !== 'audited-source-continuity-v2' || !sha(value.reviewHash)) return reject();
  return value as Declaration;
}

/** Stable owner/configuration scope only; health and observations may change. */
export function connectionContinuityBinding(c: AgentConnection): string {
  return digest(JSON.stringify({ id: c.id, ownerId: c.ownerId, agent: c.agent, deviceId: c.deviceId,
    configVersion: c.configVersion ?? 1, defaultModel: c.defaultModel ?? null, projectIds: c.projectIds ?? [],
    inheritedInstructionSnapshots: c.info?.inheritedInstructionSnapshots ?? [] }));
}

/** Pure validation. A missing model is allowed for metadata continuity only. */
export function validateNativeConnectionContinuityReceipt(receipt: unknown, c: AgentConnection, current: RuntimeIdentity,
  machineBinding: string, reviewHash: string): NativeConnectionContinuityReceipt | undefined {
  const claimed = declaration(c); if (!claimed) return;
  if (!object(receipt) || Object.keys(receipt).sort().join('|') !== [...receiptKeys].sort().join('|') ||
    receipt.kind !== 'audited-native-connection-continuity-v1' || receipt.format !== 1 || receipt.transition !== transition ||
    receipt.realModelCalls !== 0 || receipt.currentTaskVerified !== false || !sha(receipt.reviewArchiveHash) ||
    !sha(receipt.connectionBinding) || !sha(receipt.machineBinding) || !sha(machineBinding) || !sha(reviewHash) ||
    receipt.machineBinding !== machineBinding || claimed.reviewHash !== reviewHash ||
    !text(receipt.osRelease) || !text(receipt.checkedAt) || !Number.isFinite(Date.parse(receipt.checkedAt)) ||
    new Date(receipt.checkedAt).toISOString() !== receipt.checkedAt ||
    !text(c.id) || !text(c.ownerId) || !agents.includes(c.agent as typeof agents[number]) ||
    receipt.connectionId !== c.id || receipt.ownerId !== c.ownerId || receipt.agent !== c.agent ||
    receipt.connectionBinding !== connectionContinuityBinding(c) || c.state !== 'enabled' || c.deviceId !== 'local-mac' ||
    c.runtimeRef !== undefined || c.deviceLocalConnectionId !== undefined ||
    (c as AgentConnection & { runtimeAcceptanceId?: unknown; removal?: unknown }).runtimeAcceptanceId !== undefined ||
    (c as AgentConnection & { removal?: unknown }).removal !== undefined || c.executionKind === 'model-api' || c.api !== undefined)
    return reject();
  const previous = runtimeIdentitySchema.parse(receipt.previousIdentity), next = runtimeIdentitySchema.parse(receipt.currentIdentity);
  if (previous.platform !== 'darwin' || previous.arch !== 'arm64' || previous.deviceId !== 'local-mac' ||
    (['deviceId', 'platform', 'arch', 'upstreamVersion', 'binaryHash'] as const).some(key => previous[key] !== next[key]) ||
    previous.policyHash === next.policyHash || previous.runtimeFingerprint === next.runtimeFingerprint ||
    !sameIdentity(next, current) || !sameIdentity(next, c.runtimeIdentity) ||
    claimed.transition !== transition || claimed.osRelease !== receipt.osRelease ||
    claimed.currentTaskVerified !== false || claimed.realModelCalls !== 0 ||
    !sameIdentity(claimed.previousIdentity, previous) || !sameIdentity(claimed.currentIdentity, next)) return reject();
  return structuredClone(receipt) as unknown as NativeConnectionContinuityReceipt;
}

/** The archive records the exact four host policies reviewed by maintenance.
 * Additional explanatory metadata grants nothing; policy rows are strict. */
export function validateNativeContinuityReviewArchive(archive: unknown, receipt: NativeConnectionContinuityReceipt): void {
  if (!object(archive) || archive.kind !== 'audited-c62-native-source-review' || archive.format !== 1 ||
    archive.transition !== transition || archive.transition !== receipt.transition || archive.reviewedCompatible !== true ||
    archive.realModelCalls !== 0 || archive.permissionsGranted !== false || !Array.isArray(archive.policies) ||
    archive.policies.length !== agents.length) return reject();
  const seen = new Set<string>();
  for (const row of archive.policies) {
    if (!object(row) || Object.keys(row).sort().join('|') !== 'afterPolicyHash|agent|beforePolicyHash' ||
      !agents.includes(row.agent as typeof agents[number]) || seen.has(row.agent as string) ||
      !sha(row.beforePolicyHash) || !sha(row.afterPolicyHash) || row.beforePolicyHash === row.afterPolicyHash) return reject();
    seen.add(row.agent as string);
    if (row.agent === receipt.agent && (row.beforePolicyHash !== receipt.previousIdentity.policyHash ||
      row.afterPolicyHash !== receipt.currentIdentity.policyHash)) return reject();
  }
}

function host() {
  if (process.platform !== 'darwin' || process.arch !== 'arm64' || typeof process.getuid !== 'function' ||
    !Number.isSafeInteger(process.getuid())) return reject();
  return process.getuid();
}
function exactRoot(root: string) {
  if (typeof root !== 'string' || !isAbsolute(root) || resolve(root) !== root || /[\u0000-\u001f]/.test(root)) return reject();
}
/** Only this physical Mac, OS user and canonical data directory; no fallback. */
export async function nativeContinuityMachineBinding(root: string): Promise<string> {
  const uid = host(); exactRoot(root);
  const canonical = await realpath(root); if (canonical !== root) return reject();
  const output = await new Promise<string>((resolveOutput, rejectOutput) => {
    execFile('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'],
      { timeout: 5000, maxBuffer: 32768, env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8' },
      (error, stdout) => error ? rejectOutput(Error('本机身份尚未核实，未沿用兼容记录')) : resolveOutput(stdout));
  });
  const matches = [...output.matchAll(/"IOPlatformUUID"\s*=\s*"([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})"/ig)];
  if (matches.length !== 1 || /^0{8}-0{4}-0{4}-0{4}-0{12}$/.test(matches[0][1])) return reject();
  return digest(JSON.stringify(['tongzhou-native-continuity-owner-v1', process.platform, process.arch,
    `${matches[0][1].toLowerCase()}:${uid}`, canonical]));
}

type Pin = { path: string; stat: BigIntStats };
const sameDirectory = (a: BigIntStats, b: BigIntStats) => a.isDirectory() && b.isDirectory() &&
  (['dev', 'ino', 'birthtimeNs', 'mode', 'uid', 'gid'] as const).every(key => a[key] === b[key]);
const sameFile = (a: BigIntStats, b: BigIntStats) => a.isFile() && b.isFile() &&
  (['dev', 'ino', 'birthtimeNs', 'size', 'mtimeNs', 'ctimeNs', 'mode', 'uid', 'gid', 'nlink'] as const).every(key => a[key] === b[key]);
async function recheck(pins: Pin[]) {
  for (const pin of pins) if (!sameDirectory(pin.stat, await lstat(pin.path, { bigint: true }))) return reject();
}
async function privateBytes(root: string, file: string, maximum: number): Promise<{ bytes: Buffer; pins: Pin[] }> {
  const uid = BigInt(host()), pins: Pin[] = [];
  for (let path = dirname(file);; path = dirname(path)) {
    const stat = await lstat(path, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink() ||
      ((path === root || path.startsWith(root + '/')) && (stat.uid !== uid || (stat.mode & 0o077n)))) return reject();
    pins.push({ path, stat }); if (dirname(path) === path) break;
  }
  const before = await lstat(file, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.uid !== uid || (before.mode & 0o077n) ||
    before.size < 1n || before.size > BigInt(maximum)) return reject();
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!sameFile(before, await fd.stat({ bigint: true }))) return reject();
    const bytes = Buffer.alloc(Number(before.size)); let at = 0;
    while (at < bytes.length) { const { bytesRead } = await fd.read(bytes, at, bytes.length - at, at); if (!bytesRead) return reject(); at += bytesRead; }
    if ((await fd.read(Buffer.alloc(1), 0, 1, at)).bytesRead || !sameFile(before, await fd.stat({ bigint: true })) ||
      !sameFile(before, await lstat(file, { bigint: true }))) return reject();
    await recheck(pins); return { bytes, pins };
  } finally { await fd.close(); }
}
function parse(bytes: Buffer): unknown {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { return reject(); }
}

/** Missing/legacy declarations are inapplicable. Any invalid v2 proof fails closed. */
export async function readNativeConnectionContinuity(root: string, c: AgentConnection, current: RuntimeIdentity):
Promise<NativeConnectionContinuityReceipt | undefined> {
  const claimed = declaration(c); if (!claimed) return;
  host(); exactRoot(root); if (await realpath(root) !== root) return reject();
  const stored = await privateBytes(root, join(root, 'proofs', 'connection-continuity', `${claimed.reviewHash}.json`), 32 * 1024);
  if (digest(stored.bytes) !== claimed.reviewHash) return reject();
  const receipt = validateNativeConnectionContinuityReceipt(parse(stored.bytes), c, current,
    await nativeContinuityMachineBinding(root), claimed.reviewHash);
  if (!receipt || receipt.osRelease !== release()) return reject();
  const archive = await privateBytes(root, join(root, 'proofs', 'maintenance-reviews', `${receipt.reviewArchiveHash}.json`), 512 * 1024);
  if (digest(archive.bytes) !== receipt.reviewArchiveHash) return reject();
  validateNativeContinuityReviewArchive(parse(archive.bytes), receipt);
  // Reopen exact immutable files after the asynchronous machine/archive checks;
  // same content in replacement directories cannot inherit the earlier pins.
  await recheck(stored.pins); await recheck(archive.pins);
  const finalReceipt = await privateBytes(root, join(root, 'proofs', 'connection-continuity', `${claimed.reviewHash}.json`), 32 * 1024);
  const finalArchive = await privateBytes(root, join(root, 'proofs', 'maintenance-reviews', `${receipt.reviewArchiveHash}.json`), 512 * 1024);
  if (digest(finalReceipt.bytes) !== claimed.reviewHash || digest(finalArchive.bytes) !== receipt.reviewArchiveHash) return reject();
  await recheck(stored.pins); await recheck(archive.pins);
  return receipt;
}
