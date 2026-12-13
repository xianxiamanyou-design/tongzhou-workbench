import { expect, it } from 'vitest';
import type { AgentConnection } from '../packages/contracts/src/index.js';
import type { RuntimeIdentity } from '../packages/contracts/src/plugins.js';
import { unavailableZCodeContinuityValue, validateZCodeDiagnosticAssets, validateZCodeDiagnosticReview,
  type ZCodeDiagnosticReview } from '../scripts/migrate-zcode-diagnostics.js';

const previous: RuntimeIdentity = { deviceId: 'local-mac', platform: 'darwin', arch: 'arm64', upstreamVersion: '0.16.9',
  binaryHash: '1'.repeat(64), policyHash: '2'.repeat(64), runtimeFingerprint: '3'.repeat(64) };
const current: RuntimeIdentity = { ...previous, binaryHash: '4'.repeat(64), policyHash: '5'.repeat(64), runtimeFingerprint: '6'.repeat(64) };
const connection = () => ({ id: 'original-zcode', agent: 'zcode', name: '原连接', ownerId: 'owner', state: 'enabled',
  health: 'unavailable', releaseState: 'verification_only', realTaskVerified: false, deviceId: 'local-mac',
  defaultModel: 'old-model', configVersion: 22, projectIds: ['original-project'], runtimeIdentity: previous,
  verificationFingerprint: '7'.repeat(64), deviceGrant: { stale: true }, capabilityReport: { stale: true },
  recheckReason: { stale: true } } as unknown as AgentConnection);
it('refreshes only blocked diagnosis metadata while retaining owner, model, scope and the original identity as history', () => {
  const before = connection(), snapshot = JSON.stringify(before);
  const value = unavailableZCodeContinuityValue(before, current, '8'.repeat(64));
  for (const key of ['id', 'agent', 'name', 'ownerId', 'defaultModel', 'configVersion', 'projectIds', 'state'] as const)
    expect(value[key]).toEqual(before[key]);
  expect(value).toMatchObject({ health: 'unavailable', releaseState: 'verification_only', realTaskVerified: false,
    runtimeIdentity: current, nativeContinuity: { kind: 'unavailable-zcode-diagnostic-refresh', previousIdentity: previous,
      previousVerificationFingerprint: before.verificationFingerprint, historicalTaskVerified: false, currentTaskVerified: false, realModelCalls: 0 } });
  for (const field of ['deviceGrant', 'verificationFingerprint', 'capabilityReport', 'recheckReason']) expect(value).not.toHaveProperty(field);
  expect(JSON.stringify(before)).toBe(snapshot);
});
it('cannot use the diagnostic path for an available, accepted, managed, disabled, remote or different-account entry', () => {
  for (const patch of [{ health: 'ready' }, { releaseState: 'ready' }, { realTaskVerified: true }, { state: 'disabled' },
    { runtimeRef: {} }, { runtimeAcceptanceId: 'suite' }, { deviceLocalConnectionId: 'remote' }, { agent: 'codex' },
    { deviceId: 'another-mac' }])
    expect(() => unavailableZCodeContinuityValue({ ...connection(), ...patch } as AgentConnection, current, '8'.repeat(64))).toThrow();
  for (const patch of [{ upstreamVersion: '0.17.0' }, { deviceId: 'another-mac' }, { platform: 'win32' },
    { arch: 'x64' }, { policyHash: previous.policyHash }])
    expect(() => unavailableZCodeContinuityValue(connection(), { ...current, ...patch } as RuntimeIdentity, '8'.repeat(64))).toThrow();
  expect(() => unavailableZCodeContinuityValue(connection(), current, 'unknown')).toThrow();
});
it('allows only the independently rebuilt bridge and the unchanged existing dependency inventory', () => {
  const before = new Map([['relay-host-client.mjs', 'a'.repeat(64)], ['runtime/zcode.cjs', 'b'.repeat(64)],
    ['runtime/zcode-builtin.json', 'c'.repeat(64)]]);
  const after = new Map([...before, ['relay-host-client.mjs', 'd'.repeat(64)], ['dependency-files.json', 'e'.repeat(64)]]);
  expect(() => validateZCodeDiagnosticAssets(before, after, 'e'.repeat(64), 'e'.repeat(64), 'd'.repeat(64))).not.toThrow();
  for (const bad of [new Map([...after, ['runtime/zcode.cjs', 'f'.repeat(64)]]),
    new Map([...after, ['runtime/zcode-builtin.json', 'f'.repeat(64)]]), new Map([...after, ['unexpected.js', 'f'.repeat(64)]]),
    new Map([...after].filter(([path]) => path !== 'runtime/zcode.cjs')), new Map([...after, ['dependency-files.json', 'f'.repeat(64)]])])
    expect(() => validateZCodeDiagnosticAssets(before, bad, 'e'.repeat(64), 'e'.repeat(64), 'd'.repeat(64))).toThrow();
  expect(() => validateZCodeDiagnosticAssets(before, after, 'e'.repeat(64), 'f'.repeat(64), 'd'.repeat(64))).toThrow();
  expect(() => validateZCodeDiagnosticAssets(before, after, 'e'.repeat(64), 'e'.repeat(64), 'f'.repeat(64))).toThrow();
});
it('binds approval to the entire observed diagnostic result, cannot claim task success, and expires', () => {
  const observed = { format: 1, kind: 'unavailable-zcode-diagnostic-refresh', currentTaskVerified: false,
    modelCalled: false, currentManifestHash: '1'.repeat(64) } as Parameters<typeof validateZCodeDiagnosticReview>[1];
  const review = { ...observed, checkedAt: new Date().toISOString(), reason: '核对准确来源、原账号引用及独立构建，仍不允许任务执行。',
    reviewedCompatible: true } as ZCodeDiagnosticReview;
  expect(() => validateZCodeDiagnosticReview(review, observed)).not.toThrow();
  for (const patch of [{ currentTaskVerified: true }, { modelCalled: true }, { currentManifestHash: '2'.repeat(64) },
    { reviewedCompatible: false }, { reason: '通过' }, { checkedAt: '2000-01-01T00:00:00Z' }, { extra: 'unbound' }])
    expect(() => validateZCodeDiagnosticReview({ ...review, ...patch } as ZCodeDiagnosticReview, observed)).toThrow();
});
