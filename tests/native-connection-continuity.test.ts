import { expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { connectionContinuityValue, assertNativeContinuityIdle } from '../scripts/migrate-native-connections.js';
import type { AgentConnection } from '../packages/contracts/src/index.js';
import type { RuntimeIdentity } from '../packages/contracts/src/plugins.js';

const previous: RuntimeIdentity = { deviceId: 'local-mac', platform: 'darwin', arch: 'arm64', upstreamVersion: 'official-1',
  binaryHash: '1'.repeat(64), policyHash: '2'.repeat(64), runtimeFingerprint: '3'.repeat(64) };
const current: RuntimeIdentity = { ...previous, policyHash: '4'.repeat(64), runtimeFingerprint: '5'.repeat(64) };
const connection = () => ({ id: 'existing-entry', agent: 'codex', ownerId: 'owner', name: '保留原名称', state: 'enabled',
  deviceId: 'local-mac', projectIds: ['original-project'], defaultModel: 'original-model', configVersion: 9,
  runtimeIdentity: previous, realTaskVerified: true, health: 'ready', deviceGrant: { old: true },
  capabilityReport: { stale: true }, recheckReason: { old: true } } as unknown as AgentConnection);
it('advances only installation metadata, preserves identity and scope, and does not turn historical acceptance into a new task result', () => {
  const before = connection(), snapshot = JSON.stringify(before);
  const after = connectionContinuityValue(before, current, '6'.repeat(64));
  for (const key of ['id', 'ownerId', 'name', 'agent', 'projectIds', 'defaultModel', 'configVersion', 'health'] as const)
    expect(after[key]).toEqual(before[key]);
  expect(after.runtimeIdentity).toEqual(current);
  expect(after.realTaskVerified).toBe(false);
  expect(after.nativeContinuity).toMatchObject({ previousIdentity: previous, currentIdentity: current,
    historicalTaskVerified: true, currentTaskVerified: false, realModelCalls: 0 });
  expect(after).not.toHaveProperty('deviceGrant'); expect(after).not.toHaveProperty('capabilityReport');
  expect(after).not.toHaveProperty('recheckReason'); expect(JSON.stringify(before)).toBe(snapshot);
});
it('keeps ZCode unavailable and does not create a subscription, model or execution permission', () => {
  const before = { ...connection(), agent: 'zcode', health: 'unavailable', realTaskVerified: false, defaultModel: '' } as AgentConnection;
  const after = connectionContinuityValue(before, current, '6'.repeat(64));
  expect(after.health).toBe('unavailable'); expect(after.defaultModel).toBe('');
  expect(after.nativeContinuity.historicalTaskVerified).toBe(false);
  expect(after).not.toHaveProperty('releaseState'); expect(after).not.toHaveProperty('deviceGrant');
});
it('refuses replacements, different devices and managed or candidate entries instead of inheriting old acceptance', () => {
  for (const patch of [{ deviceId: 'windows-device' }, { platform: 'win32' }, { arch: 'x64' },
    { upstreamVersion: 'official-2' }, { binaryHash: '9'.repeat(64) }, { policyHash: previous.policyHash }])
    expect(() => connectionContinuityValue(connection(), { ...current, ...patch } as RuntimeIdentity, '6'.repeat(64))).toThrow();
  for (const patch of [{ agent: 'model-api' }, { deviceLocalConnectionId: 'remote' }, { deviceId: 'another-mac' },
    { runtimeRef: {} }, { runtimeAcceptanceId: 'candidate' }, { state: 'disabled' }, { runtimeIdentity: undefined }])
    expect(() => connectionContinuityValue({ ...connection(), ...patch } as AgentConnection, current, '6'.repeat(64))).toThrow();
  expect(() => connectionContinuityValue(connection(), current, 'unreviewed')).toThrow();
});
it('unknown and active work, old previews and selected runtimes block the whole maintenance transaction', () => {
  const db = new DatabaseSync(':memory:'); db.exec('CREATE TABLE objects(kind TEXT,id TEXT,body TEXT)');
  try {
    for (const [kind, body] of [['run', { state: 'running' }], ['run', { state: 'unknown' }],
      ['run', { state: 'future-new-state' }], ['run', {}], ['execution_request', { state: 'pending' }], ['runtime_selection', {}]]) {
      db.prepare('INSERT INTO objects VALUES(?,?,?)').run(kind as string, 'entry', JSON.stringify(body));
      expect(() => assertNativeContinuityIdle(db)).toThrow(); db.exec('DELETE FROM objects');
    }
    for (const state of ['succeeded', 'failed', 'stopped'])
      db.prepare('INSERT INTO objects VALUES(?,?,?)').run('run', state, JSON.stringify({ state }));
    expect(() => assertNativeContinuityIdle(db)).not.toThrow();
  } finally { db.close(); }
});
