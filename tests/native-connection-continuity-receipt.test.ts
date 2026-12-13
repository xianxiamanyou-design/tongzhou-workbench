import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { release, tmpdir } from 'node:os';
import type { AgentConnection } from '../packages/contracts/src/index.js';
import type { RuntimeIdentity } from '../packages/contracts/src/plugins.js';
import { connectionContinuityBinding, nativeContinuityMachineBinding, readNativeConnectionContinuity,
  validateNativeConnectionContinuityReceipt, validateNativeContinuityReviewArchive,
  type NativeConnectionContinuityReceipt } from '../apps/worker/src/native-connection-continuity.js';

const probe = vi.hoisted(() => ({ calls: 0, output: '"IOPlatformUUID" = "12345678-1234-1234-1234-123456789abc"',
  beforeReply: undefined as (() => void) | undefined, fail: false }));
vi.mock('node:child_process', () => ({ execFile: (file: string, args: string[], options: any, callback: Function) => {
  expect(file).toBe('/usr/sbin/ioreg'); expect(args).toEqual(['-rd1', '-c', 'IOPlatformExpertDevice']);
  expect(options.env).toEqual({ PATH: '/usr/bin:/bin' }); probe.calls++; probe.beforeReply?.();
  callback(probe.fail ? Error('synthetic unavailable') : null, probe.output, '');
} }));
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const transition = 'c61.1-to-c62-dsh-continuity-20261023' as const;
const agents = ['codex', 'hermes', 'qoder-cn', 'zcode'] as const;
const machine = 'a'.repeat(64), reviewHash = 'b'.repeat(64);
const previous: RuntimeIdentity = { deviceId: 'local-mac', platform: 'darwin', arch: 'arm64', upstreamVersion: 'official-1',
  binaryHash: '1'.repeat(64), policyHash: '2'.repeat(64), runtimeFingerprint: '3'.repeat(64) };
const current: RuntimeIdentity = { ...previous, policyHash: '4'.repeat(64), runtimeFingerprint: '5'.repeat(64) };
function fixture(agent: typeof agents[number] = 'codex') {
  const c = { id: 'original-connection', ownerId: 'original-owner', agent, deviceId: 'local-mac', state: 'enabled',
    configVersion: 3, projectIds: ['selected-project'], defaultModel: 'existing-model', models: [{ id: 'existing-model', name: 'Existing' }],
    createdAt: '2026-10-23T00:00:00.000Z', quotaGroup: 'existing-subscription', runtimeIdentity: structuredClone(current),
    health: 'ready', realTaskVerified: false,
    nativeContinuity: { kind: 'audited-source-continuity-v2', transition, reviewHash, osRelease: release(),
      previousIdentity: structuredClone(previous), currentIdentity: structuredClone(current),
      currentTaskVerified: false, realModelCalls: 0 } } as AgentConnection;
  const archive = { kind: 'audited-c62-native-source-review', format: 1, transition,
    reviewedCompatible: true, realModelCalls: 0, permissionsGranted: false,
    policies: agents.map(agent => ({ agent, beforePolicyHash: previous.policyHash, afterPolicyHash: current.policyHash })) };
  const receipt: NativeConnectionContinuityReceipt = { kind: 'audited-native-connection-continuity-v1', format: 1, transition,
    connectionId: c.id, ownerId: c.ownerId, agent, connectionBinding: connectionContinuityBinding(c), machineBinding: machine,
    osRelease: release(), previousIdentity: structuredClone(previous), currentIdentity: structuredClone(current),
    reviewArchiveHash: hash(JSON.stringify(archive)), checkedAt: '2026-10-23T01:00:00.000Z', realModelCalls: 0, currentTaskVerified: false };
  return { c, receipt, archive, run: () => validateNativeConnectionContinuityReceipt(receipt, c, current, machine, reviewHash) };
}
const roots: string[] = [];
beforeEach(() => { probe.calls = 0; probe.output = '"IOPlatformUUID" = "12345678-1234-1234-1234-123456789abc"'; probe.beforeReply = undefined; probe.fail = false; });
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); vi.restoreAllMocks(); });

describe('audited native continuity receipt is metadata only', () => {
  it.each(agents)('checks exact %s metadata and returns a detached receipt without changing connections', agent => {
    const f = fixture(agent), snapshot = JSON.stringify(f.c), result = f.run();
    expect(result).toEqual(f.receipt); expect(result).not.toBe(f.receipt);
    result!.currentIdentity.binaryHash = 'f'.repeat(64);
    expect(f.receipt.currentIdentity.binaryHash).toBe(current.binaryHash);
    expect(JSON.stringify(f.c)).toBe(snapshot); expect(probe.calls).toBe(0);
  });
  it('permits absent/default unavailable model metadata without granting task capability', () => {
    const f = fixture('zcode'); delete f.c.defaultModel; f.c.models = []; f.c.health = 'unavailable';
    f.receipt.connectionBinding = connectionContinuityBinding(f.c);
    expect(f.run()?.currentTaskVerified).toBe(false); expect(f.c).not.toHaveProperty('deviceGrant');
    f.c.defaultModel = 'not-in-catalog'; f.receipt.connectionBinding = connectionContinuityBinding(f.c);
    expect(f.run()?.realModelCalls).toBe(0); expect(f.c.health).toBe('unavailable');
  });
  it('keeps observation changes outside the immutable owner and scope binding', () => {
    const f = fixture(), before = connectionContinuityBinding(f.c);
    f.c.health = 'unchecked'; f.c.checkedAt = '2026-10-23T02:00:00.000Z';
    expect(connectionContinuityBinding(f.c)).toBe(before); expect(f.run()).toBeDefined();
  });
  it.each(['id', 'ownerId', 'agent', 'deviceId', 'configVersion', 'defaultModel', 'projectIds', 'instructions'])('rejects changed connection scope: %s', key => {
    const f = fixture();
    if (key === 'instructions') f.c.info = { inheritedInstructionSnapshots: [{ path: '/synthetic/instruction', hash: 'f'.repeat(64) }] } as any;
    else (f.c as any)[key] = key === 'configVersion' ? 4 : key === 'projectIds' ? ['other-project'] : 'other';
    expect(f.run).toThrow();
  });
  it.each([{ state: 'disabled' }, { state: 'archived' }, { runtimeRef: {} }, { runtimeAcceptanceId: 'candidate' },
    { deviceLocalConnectionId: 'remote' }, { removal: {} }, { executionKind: 'model-api' }, { api: {} }])('rejects managed, remote, disabled or removed connections %j', patch => {
    const f = fixture(); Object.assign(f.c, patch); expect(f.run).toThrow();
  });
  it.each(['platform', 'arch', 'deviceId', 'upstreamVersion', 'binaryHash', 'policyHash', 'runtimeFingerprint'])('requires accurate observed current identity: %s', key => {
    const f = fixture(), changed = { ...current, [key]: key.endsWith('Hash') || key === 'runtimeFingerprint' ? 'f'.repeat(64) : 'other' };
    expect(() => validateNativeConnectionContinuityReceipt(f.receipt, f.c, changed as RuntimeIdentity, machine, reviewHash)).toThrow();
  });
  it('does not accept the pre-migration connection or an unchanged policy', () => {
    const f = fixture(); f.c.runtimeIdentity = previous; expect(f.run).toThrow();
    f.c.runtimeIdentity = current; f.receipt.previousIdentity.policyHash = current.policyHash; expect(f.run).toThrow();
  });
  it.each(['transition', 'osRelease', 'previousIdentity', 'currentIdentity', 'currentTaskVerified', 'realModelCalls', 'reviewHash'])('requires matching saved declaration: %s', key => {
    const f = fixture(); (f.c.nativeContinuity as any)[key] = key === 'currentTaskVerified' ? true : key === 'realModelCalls' ? 1 : 'different';
    expect(f.run).toThrow();
  });
  it.each(['extra', 'missing', 'kind', 'format', 'checkedAt', 'machineBinding', 'reviewArchiveHash', 'currentTaskVerified', 'realModelCalls'])('rejects malformed or authority-bearing receipt: %s', key => {
    const f = fixture();
    if (key === 'extra') (f.receipt as any).executionAllowed = true;
    else if (key === 'missing') delete (f.receipt as any).checkedAt;
    else (f.receipt as any)[key] = key === 'currentTaskVerified' ? true : key === 'realModelCalls' ? 1 : 'invalid';
    expect(f.run).toThrow();
  });
  it('requires the caller machine and exact referenced receipt hash', () => {
    const f = fixture();
    expect(() => validateNativeConnectionContinuityReceipt(f.receipt, f.c, current, 'c'.repeat(64), reviewHash)).toThrow();
    expect(() => validateNativeConnectionContinuityReceipt(f.receipt, f.c, current, machine, 'c'.repeat(64))).toThrow();
  });
  it('returns inapplicable for absent/legacy continuity and rejects unknown contracts', async () => {
    const f = fixture(); delete f.c.nativeContinuity;
    expect(f.run()).toBeUndefined(); expect(await readNativeConnectionContinuity('/not-read', f.c, current)).toBeUndefined();
    f.c.nativeContinuity = { kind: 'audited-source-continuity' } as any; expect(f.run()).toBeUndefined();
    f.c.nativeContinuity = { kind: 'unavailable-zcode-diagnostic-refresh' } as any;
    expect(f.run()).toBeUndefined(); expect(await readNativeConnectionContinuity('/not-read', f.c, current)).toBeUndefined();
    f.c.nativeContinuity = { kind: 'new-unreviewed-contract' } as any; expect(f.run).toThrow(); expect(probe.calls).toBe(0);
  });
});

describe('source review archive', () => {
  it('requires the exact four reviewed host pairs while retaining explanatory evidence', () => {
    const f = fixture(); expect(() => validateNativeContinuityReviewArchive({ ...f.archive, explanation: 'synthetic review' }, f.receipt)).not.toThrow();
  });
  it.each(['missing', 'duplicate', 'extra-policy', 'extra-row-field', 'before', 'after', 'unreviewed', 'grant', 'model', 'transition'])('rejects incompatible source archive: %s', kind => {
    const f = fixture();
    if (kind === 'missing') f.archive.policies.pop();
    if (kind === 'duplicate') f.archive.policies[1] = f.archive.policies[0];
    if (kind === 'extra-policy') f.archive.policies.push(f.archive.policies[0]);
    if (kind === 'extra-row-field') (f.archive.policies[0] as any).executionAllowed = true;
    if (kind === 'before') f.archive.policies[0].beforePolicyHash = 'f'.repeat(64);
    if (kind === 'after') f.archive.policies[0].afterPolicyHash = 'f'.repeat(64);
    if (kind === 'unreviewed') f.archive.reviewedCompatible = false;
    if (kind === 'grant') f.archive.permissionsGranted = true;
    if (kind === 'model') f.archive.realModelCalls = 1;
    if (kind === 'transition') (f.archive as any).transition = 'other';
    expect(() => validateNativeContinuityReviewArchive(f.archive, f.receipt)).toThrow();
  });
});

describe.runIf(process.platform === 'darwin' && process.arch === 'arm64')('private synthetic proof files, mocked hardware query', () => {
  async function stored() {
    const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), '同舟 连续性-'))); fs.chmodSync(root, 0o700); roots.push(root);
    const f = fixture(); f.receipt.machineBinding = await nativeContinuityMachineBinding(root);
    const archiveDir = join(root, 'proofs/maintenance-reviews'), receiptDir = join(root, 'proofs/connection-continuity');
    fs.mkdirSync(archiveDir, { recursive: true, mode: 0o700 }); fs.mkdirSync(receiptDir, { mode: 0o700 });
    const archivePath = join(archiveDir, f.receipt.reviewArchiveHash + '.json'); fs.writeFileSync(archivePath, JSON.stringify(f.archive), { mode: 0o600 });
    const bytes = JSON.stringify(f.receipt), sum = hash(bytes), receiptPath = join(receiptDir, sum + '.json');
    (f.c.nativeContinuity as any).reviewHash = sum; fs.writeFileSync(receiptPath, bytes, { mode: 0o600 });
    return { ...f, root, receiptPath, archivePath, receiptDir, read: () => readNativeConnectionContinuity(root, f.c, current) };
  }
  it('reads a valid receipt and exact archive without executing an Agent or changing any files', async () => {
    const f = await stored(), before = fs.readFileSync(f.receiptPath); expect(await f.read()).toEqual(f.receipt);
    expect(fs.readFileSync(f.receiptPath)).toEqual(before); expect(probe.calls).toBe(2);
  });
  it.each(['receipt-tamper', 'archive-tamper', 'missing-archive', 'receipt-link', 'archive-hardlink', 'parent-link', 'parent-public', 'file-public', 'oversized'])('rejects invalid proof storage: %s', async kind => {
    const f = await stored();
    if (kind === 'receipt-tamper') fs.appendFileSync(f.receiptPath, ' ');
    if (kind === 'archive-tamper') fs.appendFileSync(f.archivePath, ' ');
    if (kind === 'missing-archive') fs.unlinkSync(f.archivePath);
    if (kind === 'receipt-link') { fs.renameSync(f.receiptPath, f.receiptPath + '.original'); fs.symlinkSync(f.receiptPath + '.original', f.receiptPath); }
    if (kind === 'archive-hardlink') fs.linkSync(f.archivePath, join(f.root, 'copy'));
    if (kind === 'parent-link') { fs.renameSync(f.receiptDir, f.receiptDir + '.original'); fs.symlinkSync(f.receiptDir + '.original', f.receiptDir); }
    if (kind === 'parent-public') fs.chmodSync(f.receiptDir, 0o755);
    if (kind === 'file-public') fs.chmodSync(f.receiptPath, 0o644);
    if (kind === 'oversized') fs.writeFileSync(f.receiptPath, Buffer.alloc(32769));
    await expect(f.read()).rejects.toThrow();
  });
  it('detects a proof directory replaced during machine observation even with identical receipt bytes', async () => {
    const f = await stored(); probe.beforeReply = () => {
      fs.renameSync(f.receiptDir, f.receiptDir + '.old'); fs.mkdirSync(f.receiptDir, { mode: 0o700 });
      fs.copyFileSync(f.receiptPath.replace(f.receiptDir, f.receiptDir + '.old'), f.receiptPath);
    };
    await expect(f.read()).rejects.toThrow();
  });
  it.each(['unavailable', 'malformed', 'duplicate', 'zero'])('never falls back when hardware identity is %s', async kind => {
    const f = await stored();
    if (kind === 'unavailable') probe.fail = true;
    if (kind === 'malformed') probe.output = 'not a machine identity';
    if (kind === 'duplicate') probe.output += '\n' + probe.output;
    if (kind === 'zero') probe.output = '"IOPlatformUUID" = "00000000-0000-0000-0000-000000000000"';
    await expect(f.read()).rejects.toThrow();
  });
  it('rejects an OS version change separately from hardware continuity', async () => {
    const f = await stored(); f.receipt.osRelease = 'different-os'; (f.c.nativeContinuity as any).osRelease = 'different-os';
    const bytes = JSON.stringify(f.receipt), sum = hash(bytes); (f.c.nativeContinuity as any).reviewHash = sum;
    fs.writeFileSync(join(f.receiptDir, sum + '.json'), bytes, { mode: 0o600 });
    await expect(f.read()).rejects.toThrow();
  });
});
