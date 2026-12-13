import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { appendFile, chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { release } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Engine } from '../apps/server/src/engine.js';
import { Auth } from '../apps/server/src/auth.js';
import { Collab } from '../apps/server/src/collab.js';
import { Connections } from '../apps/server/src/connections.js';
import { configureRuntimeIntegration } from '../apps/server/src/runtime-integration.js';
import { runtimeReference, type RuntimeProbeResult } from '../apps/server/src/runtime-releases.js';
import type { RuntimeCandidateProbe } from '../apps/server/src/runtime-acceptance.js';
import { fileHash } from '../apps/server/src/files.js';
import { bundledPlugins } from '../apps/worker/src/plugins.js';
import { connectionContinuityBinding, nativeContinuityMachineBinding,
  type NativeConnectionContinuityReceipt } from '../apps/worker/src/native-connection-continuity.js';
import type { AgentConnection, Run } from '../packages/contracts/src/index.js';
import type { RuntimeEvidence, RuntimeIdentity, RuntimeRelease } from '../packages/contracts/src/plugins.js';

// The actual receipt/archive reader is never mocked. Only the physical Mac's
// identity query is synthetic; any attempt to launch a CLI fails this suite.
const hardware = vi.hoisted(() => ({ calls: 0, beforeReply: undefined as (() => void) | undefined }));
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const forbidden = () => { throw Error('This synthetic suite must not launch an Agent or shell'); };
  return { ...actual, spawn: forbidden, spawnSync: forbidden, exec: forbidden, execSync: forbidden, execFileSync: forbidden,
    execFile: (file: string, args: string[], options: any, callback: Function) => {
      expect(file).toBe('/usr/sbin/ioreg');
      expect(args).toEqual(['-rd1', '-c', 'IOPlatformExpertDevice']);
      expect(options.env).toEqual({ PATH: '/usr/bin:/bin' }); hardware.calls++; hardware.beforeReply?.();
      callback(null, '"IOPlatformUUID" = "12345678-1234-1234-1234-123456789abc"', '');
    } };
});

const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const agents = ['codex', 'hermes', 'qoder-cn', 'zcode'] as const;
type Agent = typeof agents[number];
const entries = ['startup', 'record', 'assert'] as const;
type Entry = typeof entries[number];
const transition = 'c61.1-to-c62-dsh-continuity-20261023' as const;
const previous: RuntimeIdentity = { deviceId: 'local-mac', platform: 'darwin', arch: 'arm64',
  upstreamVersion: 'synthetic-v1', binaryHash: hash('synthetic-binary'),
  policyHash: hash('synthetic-old-policy'), runtimeFingerprint: hash('synthetic-old-runtime') };
const current: RuntimeIdentity = { ...previous, policyHash: hash('synthetic-current-policy'),
  runtimeFingerprint: hash('synthetic-current-runtime') };
const base = fileURLToPath(new URL('../.local/agent-evolution-c62-20261023/compatibility/tests/', import.meta.url));
const cleanup: (() => Promise<void>)[] = [];
beforeEach(() => { hardware.calls = 0; hardware.beforeReply = undefined; });
afterEach(async () => { hardware.beforeReply = undefined; for (const done of cleanup.splice(0).reverse()) await done(); });

async function fixture(agent: Agent = 'codex', simulated = false, missingModel = false) {
  await mkdir(base, { recursive: true, mode: 0o700 });
  const root = await realpath(await mkdtemp(join(base, '运行时 连续性 '))); await chmod(root, 0o700);
  let starts = 0;
  const engine = new Engine(root, () => {
    starts++; throw Error('No runtime is needed to validate installation continuity');
  }, simulated, 'local', 'darwin', 'arm64');
  cleanup.push(async () => { await engine.shutdown(); await rm(root, { recursive: true, force: true }); });
  const auth = new Auth(engine.store), actor = auth.bootstrap(auth.prepareBootstrap()!, '合成维护测试', 'synthetic-test-password').user.id;
  const collab = new Collab(engine, auth), connections = new Connections(engine, collab);
  const c: AgentConnection = { id: `original-${agent}`, ownerId: actor, agent, productId: agent,
    executionKind: 'native-agent', deviceId: 'local-mac', state: 'enabled', createdAt: '2026-10-23T00:00:00.000Z',
    configVersion: 4, projectIds: ['original-project'], quotaGroup: 'original-subscription',
    ...(missingModel ? {} : { defaultModel: 'original-model' }),
    models: missingModel ? [] : [{ id: 'original-model', name: 'Synthetic original model' }],
    runtimeIdentity: structuredClone(current), health: missingModel ? 'unavailable' : 'ready',
    realTaskVerified: false, releaseState: missingModel ? 'verification_only' : 'ready',
    nativeContinuity: { kind: 'audited-source-continuity-v2', transition, reviewHash: '0'.repeat(64),
      previousIdentity: structuredClone(previous), currentIdentity: structuredClone(current), osRelease: release(),
      historicalTaskVerified: !missingModel, currentTaskVerified: false, realModelCalls: 0 } };
  const archive = { kind: 'audited-c62-native-source-review', format: 1, transition,
    reviewedCompatible: true, realModelCalls: 0, permissionsGranted: false,
    policies: agents.map(agent => ({ agent, beforePolicyHash: previous.policyHash, afterPolicyHash: current.policyHash })) };
  const archiveBytes = JSON.stringify(archive), archiveHash = hash(archiveBytes);
  const receipt: NativeConnectionContinuityReceipt = { kind: 'audited-native-connection-continuity-v1', format: 1, transition,
    connectionId: c.id, ownerId: actor, agent, connectionBinding: connectionContinuityBinding(c),
    machineBinding: await nativeContinuityMachineBinding(root), osRelease: release(),
    previousIdentity: structuredClone(previous), currentIdentity: structuredClone(current),
    reviewArchiveHash: archiveHash, checkedAt: '2026-10-23T01:00:00.000Z', realModelCalls: 0, currentTaskVerified: false };
  const receiptBytes = JSON.stringify(receipt), receiptHash = hash(receiptBytes);
  c.nativeContinuity!.reviewHash = receiptHash;
  const receiptDir = join(root, 'proofs/connection-continuity'), archiveDir = join(root, 'proofs/maintenance-reviews');
  await mkdir(receiptDir, { recursive: true, mode: 0o700 }); await mkdir(archiveDir, { mode: 0o700 });
  const receiptPath = join(receiptDir, receiptHash + '.json'), archivePath = join(archiveDir, archiveHash + '.json');
  await writeFile(receiptPath, receiptBytes, { mode: 0o600 }); await writeFile(archivePath, archiveBytes, { mode: 0o600 });
  engine.store.put('agent_connection', c);
  // This is explicitly a database fixture, not evidence of an actual model call.
  const history = { id: randomUUID(), connectionId: c.id, agent, state: 'succeeded', simulated: false,
    model: c.defaultModel, actualModel: c.defaultModel, confirmedById: actor,
    runtimeIdentity: structuredClone(previous), output: '合成的旧身份记录，必须原样保留' };
  const version = { id: randomUUID(), body: '已保存成果，禁止迁移改写', hash: hash('unchanged-version') };
  engine.store.put('run', history); engine.store.put('version', version);
  let observed = structuredClone(current), reads = 0, lastProbe: RuntimeCandidateProbe | undefined;
  const manifest = bundledPlugins.byAgent(agent).manifest;
  const service = configureRuntimeIntegration(engine, connections, { identityReader: async () => {
    reads++; return { identity: structuredClone(observed), source: { url: manifest.source.officialUrl,
      publisherId: manifest.source.publisherId, verification: { method: 'publisher-signature',
        receiptHash: hash('synthetic-publisher-contract-not-a-real-signature'), verifiedAt: new Date().toISOString() } },
      detail: 'Synthetic identity, no CLI or network' };
  }, inspectCandidate: async (_connection, r) => {
    // Exercise the real manager/consumer with synthetic evidence relationships;
    // these flags never mean that this test performed real native acceptance.
    lastProbe = { id: randomUUID(), connectionId: c.id, releaseId: r.id, identity: r.identity,
      models: structuredClone(c.models!), createdAt: new Date().toISOString() };
    engine.store.put('runtime_candidate_probe', lastProbe);
    const result: RuntimeProbeResult = { identity: r.identity, model: null, state: 'passed', simulated: false,
      checks: ['runtime.identity', 'protocol.handshake', 'model.catalog', 'files.controlled'].map(id => ({ id: id as any,
        status: 'supported', provider: id === 'files.controlled' ? 'platform' : 'native', detail: 'Synthetic inspection contract only' })),
      records: [{ kind: 'inspection', id: lastProbe.id, hash: hash(JSON.stringify(lastProbe)) }],
      detail: 'Synthetic inspection contract only; no process/model was started' };
    return result;
  } });
  const saved = () => engine.store.get<AgentConnection>('agent_connection', c.id);
  const invoke = (entry: Entry) => entry === 'startup' ? service.startupCheck()
    : entry === 'record' ? service.recordChecked(saved().ownerId, c.id)
      : engine.runtimeSupport!.assert({ connectionId: c.id, runtimeIdentity: structuredClone(current),
        model: saved().defaultModel, agent } as Run);
  const authority = () => {
    const request = { id: randomUUID(), connectionId: c.id, state: 'pending' };
    const goal = { id: randomUUID(), state: 'active', developer: { connectionId: c.id } };
    const grant = { id: randomUUID(), goalId: goal.id };
    engine.store.put('execution_request', request); engine.store.put('work_goal', goal); engine.store.put('goal_grant', grant);
    return { request, goal, grant };
  };
  const unchangedHistory = (expectedRuns = 1) => {
    expect(engine.store.get('run', history.id)).toEqual(history);
    expect(engine.store.get('version', version.id)).toEqual(version);
    expect(engine.store.all('run')).toHaveLength(expectedRuns); expect(starts).toBe(0);
  };
  const prepare = async () => {
    const r = await service.prepare(actor, c.id, { upstreamVersion: 'installed' });
    await service.inspect(actor, c.id, r.id); return r;
  };
  const acceptanceContract = (r: RuntimeRelease, model = c.defaultModel!) => {
    const taskId = randomUUID(), runId = randomUUID(), versionId = randomUUID();
    const content = '合成管理版本验收数据；本测试没有调用真实模型';
    const files = [{ path: 'document.md', content, hash: hash(content) }], artifact = fileHash(files);
    const run = { id: runId, taskId, connectionId: c.id, agent, runtimeRef: runtimeReference(r), runtimeIdentity: r.identity,
      model, actualModel: model, role: 'develop', simulated: false, state: 'succeeded', outputVersionId: versionId, confirmedById: actor };
    const acceptedVersion = { id: versionId, taskId, runId, files, hash: artifact, partial: false };
    engine.store.put('task', { id: taskId, kind: 'document' }); engine.store.put('run', run); engine.store.put('version', acceptedVersion);
    const inspection = engine.store.all<RuntimeEvidence>('runtime_evidence').filter(e => e.releaseId === r.id).at(-1)!;
    const evidence: RuntimeEvidence = { id: randomUUID(), connectionId: c.id, releaseId: r.id, identity: r.identity,
      model, kind: 'acceptance', state: 'passed', simulated: false, checkedAt: new Date().toISOString(),
      checks: [...inspection.checks, { id: 'task.document', provider: 'native', status: 'supported', detail: 'Synthetic acceptance contract only' }],
      records: [{ kind: 'run', id: runId, hash: artifact }], detail: 'Synthetic evidence relationships, never real model acceptance' };
    engine.store.put('runtime_evidence', evidence);
    return { evidence, run, version: acceptedVersion };
  };
  return { root, engine, service, actor, c, saved, invoke, authority, unchangedHistory, receiptPath, archivePath,
    prepare, acceptanceContract, probe: () => lastProbe!,
    observe: (value: RuntimeIdentity) => { observed = structuredClone(value); }, reads: () => reads };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function blocked(f: Fixture, entry: Entry) {
  const before = f.saved(), { request, goal, grant } = f.authority();
  if (entry === 'startup') expect((await f.service.startupCheck()).invalidated.map(v => v.connectionId)).toEqual([f.c.id]);
  else await expect(f.invoke(entry)).rejects.toThrow();
  expect(f.saved()).toMatchObject({ health: 'unchecked', realTaskVerified: false,
    releaseState: before.releaseState, runtimeIdentity: before.runtimeIdentity });
  expect(f.engine.store.get<any>('execution_request', request.id).state).toBe('expired');
  expect(f.engine.store.get<any>('work_goal', goal.id).state).toBe('paused');
  expect(f.engine.store.get<any>('goal_grant', grant.id).revokedAt).toBeTruthy();
  f.unchangedHistory();
}

describe.runIf(process.platform === 'darwin' && process.arch === 'arm64')('runtime consumes real private continuity receipts', () => {
  it.each(['codex', 'hermes', 'qoder-cn'] as const)('%s refreshes a legacy connection after a fresh check without granting old task success', async agent => {
    const f = await fixture(agent);
    const legacy = { ...f.saved(), runtimeIdentity: structuredClone(previous),
      releaseState: agent === 'qoder-cn' ? 'verification_only' as const : 'ready' as const,
      nativeContinuity: { ...f.saved().nativeContinuity!, kind: 'audited-source-continuity' as const,
        transition: 'c38-agent-diagnostics-20261014' as const } };
    f.engine.store.put('agent_connection', legacy);
    const { request, goal, grant } = f.authority();
    expect((await f.service.startupCheck()).invalidated.map(row => row.connectionId)).toEqual([legacy.id]);
    expect(f.engine.store.get<any>('execution_request', request.id).state).toBe('expired');
    expect(f.engine.store.get<any>('work_goal', goal.id).state).toBe('paused');
    expect(f.engine.store.get<any>('goal_grant', grant.id).revokedAt).toBeTruthy();
    // Synthetic successful no-body protocol check; it does not supply task evidence.
    f.engine.store.put('agent_connection', { ...f.saved(), health: 'ready' });
    await f.service.recordChecked(f.actor, legacy.id);
    expect(f.saved()).toMatchObject({ id: legacy.id, ownerId: legacy.ownerId, defaultModel: legacy.defaultModel,
      projectIds: legacy.projectIds, runtimeIdentity: current, health: 'ready', realTaskVerified: false,
      releaseState: legacy.releaseState, nativeContinuity: legacy.nativeContinuity });
    const after = f.saved();
    expect(await f.service.startupCheck()).toEqual({ checked: 1, unchanged: 1, invalidated: [] });
    expect(f.saved()).toEqual(after); expect(hardware.calls).toBe(1); f.unchangedHistory();
    expect(f.engine.store.all('runtime_evidence')).toHaveLength(0);
  });

  it.each(agents)('%s preserves exact installation/release metadata across all three entry points, never promotes old success', async agent => {
    const f = await fixture(agent), before = f.saved(), bytes = await readFile(f.receiptPath);
    expect(await f.service.startupCheck()).toEqual({ checked: 1, unchanged: 1, invalidated: [] });
    expect(f.saved()).toEqual(before);
    await f.service.recordChecked(f.actor, f.c.id);
    await f.invoke('assert');
    expect(f.saved()).toMatchObject({ id: before.id, runtimeIdentity: current, configVersion: 4,
      releaseState: 'ready', realTaskVerified: false, health: 'ready', projectIds: before.projectIds,
      capabilityReport: { start: 'unknown', events: 'unknown' } });
    expect(f.saved().nativeContinuity).toEqual(before.nativeContinuity);
    expect(await readFile(f.receiptPath)).toEqual(bytes); expect(hardware.calls).toBeGreaterThanOrEqual(4);
    expect(f.engine.store.all('runtime_evidence')).toHaveLength(0); f.unchangedHistory();
  });

  it.each(entries.flatMap(entry => ['missing', 'tampered'].map(damage => [entry, damage] as const)))(
    '%s rejects a %s review archive and revokes only pending authority', async (entry, damage) => {
      const f = await fixture();
      if (damage === 'missing') await rm(f.archivePath); else await appendFile(f.archivePath, ' ');
      await blocked(f, entry);
    });

  it.each(entries.flatMap(entry => ['binary', 'device'].map(change => [entry, change] as const)))(
    '%s keeps the accurate %s diagnosis ahead of continuity failure', async (entry, change) => {
      const f = await fixture();
      f.observe(change === 'binary' ? { ...current, binaryHash: hash('replacement-binary') }
        : { ...current, deviceId: 'different-device' });
      await blocked(f, entry);
      expect(f.saved().recheckReason).toMatchObject({ code: change === 'binary' ? 'runtime-changed' : 'device-changed',
        changedFields: [change === 'binary' ? 'binaryHash' : 'deviceId'] });
    });

  it.each(entries)('%s rejects configuration, model, project scope and owner changes despite the same installation', async entry => {
    for (const patch of [{ configVersion: 5 }, { defaultModel: 'other-model' },
      { projectIds: ['other-project'] }, { ownerId: 'different-owner' }]) {
      const f = await fixture(); f.engine.store.put('agent_connection', { ...f.saved(), ...patch });
      await blocked(f, entry);
    }
  });

  it('the manager cannot check another owner connection or read its private continuity proof', async () => {
    const f = await fixture(), before = f.saved(), calls = hardware.calls;
    await expect(f.service.recordChecked('different-owner', f.c.id)).rejects.toMatchObject({ statusCode: 403 });
    expect(f.saved()).toEqual(before); expect(hardware.calls).toBe(calls); expect(f.reads()).toBe(0); f.unchangedHistory();
  });

  it('ZCode with no model keeps its unavailable diagnostics and cannot acquire daily release from continuity', async () => {
    const f = await fixture('zcode', false, true);
    expect((await f.service.startupCheck()).unchanged).toBe(1);
    await f.service.recordChecked(f.actor, f.c.id);
    expect(f.saved()).toMatchObject({ health: 'unavailable', releaseState: 'verification_only', realTaskVerified: false, models: [] });
    expect(f.saved().defaultModel).toBeUndefined(); expect(f.saved().deviceGrant).toBeUndefined(); f.unchangedHistory();
  });

  it('simulated entry points do not consume local maintenance files, including an injected identity reader', async () => {
    const f = await fixture('codex', true), calls = hardware.calls; await rm(f.archivePath);
    expect(await f.service.startupCheck()).toEqual({ checked: 0, unchanged: 0, invalidated: [] });
    await f.service.recordChecked(f.actor, f.c.id); await f.invoke('assert');
    expect(hardware.calls).toBe(calls); expect(f.saved().health).toBe('ready'); f.unchangedHistory();
  });

  it.each(['absent', 'audited-source-continuity', 'unavailable-zcode-diagnostic-refresh'])(
    '%s continuity keeps the existing behavior without requiring new receipt files', async kind => {
      const f = await fixture(), c = f.saved(), calls = hardware.calls;
      if (kind === 'absent') delete c.nativeContinuity;
      else c.nativeContinuity = { ...c.nativeContinuity!, kind } as any;
      f.engine.store.put('agent_connection', c); await rm(f.archivePath);
      expect((await f.service.startupCheck()).unchanged).toBe(1);
      await f.service.recordChecked(f.actor, f.c.id); await f.invoke('assert');
      expect(hardware.calls).toBe(calls); expect(f.saved().realTaskVerified).toBe(false); f.unchangedHistory();
    });

  it('a valid startup result does not cache away later archive removal before a tool/runtime assertion', async () => {
    const f = await fixture(); expect((await f.service.startupCheck()).unchanged).toBe(1);
    await rm(f.archivePath); await blocked(f, 'assert');
  });

  it('a connection edited during receipt IO cannot receive the earlier check result', async () => {
    const f = await fixture(); hardware.beforeReply = () => {
      const c = f.saved(); f.engine.store.put('agent_connection', { ...c, projectIds: ['changed-during-check'] });
    };
    await expect(f.service.recordChecked(f.actor, f.c.id)).rejects.toThrow('检查期间连接配置已变化');
    expect(f.saved().projectIds).toEqual(['changed-during-check']); expect(f.saved().realTaskVerified).toBe(false); f.unchangedHistory();
  });

  it('an execution assertion rejects scope changed during receipt IO before any runtime or tool starts', async () => {
    const f = await fixture(); hardware.beforeReply = () => {
      const c = f.saved(); f.engine.store.put('agent_connection', { ...c, projectIds: ['changed-during-execution-check'] });
    };
    await expect(f.invoke('assert')).rejects.toThrow('检查期间连接范围或兼容记录已变化');
    expect(f.saved().projectIds).toEqual(['changed-during-execution-check']);
    expect(f.saved().realTaskVerified).toBe(false); f.unchangedHistory();
  });

  it('startup does not report unchanged when scope changes while its private receipt is being verified', async () => {
    const f = await fixture(); hardware.beforeReply = () => {
      const c = f.saved(); f.engine.store.put('agent_connection', { ...c, projectIds: ['changed-during-startup'] });
    };
    await blocked(f, 'startup');
    expect(f.saved().projectIds).toEqual(['changed-during-startup']);
  });

  it.each(['codex', 'hermes'] as const)('%s: exact manager-approved synthetic acceptance retires the receipt and survives later checks', async agent => {
    const f = await fixture(agent), before = f.saved(), receiptBytes = await readFile(f.receiptPath);
    const r = await f.prepare(), accepted = f.acceptanceContract(r), { request, goal, grant } = f.authority();
    const evidenceBefore = f.engine.store.all('runtime_evidence');
    expect(f.saved().realTaskVerified).toBe(false);
    const selection = await f.service.activate(f.actor, f.c.id, r.id);
    expect(selection).toMatchObject({ state: 'active', stable: runtimeReference(r), generation: 1 });
    const switched = f.saved();
    expect(switched).toMatchObject({ id: before.id, ownerId: before.ownerId, defaultModel: before.defaultModel,
      quotaGroup: before.quotaGroup, projectIds: before.projectIds, configVersion: 5, runtimeIdentity: current,
      runtimeRef: runtimeReference(r), releaseState: 'ready', health: 'ready', realTaskVerified: true });
    expect(switched.nativeContinuity).toBeUndefined();
    const retirements = f.engine.store.all<any>('native_continuity_retirement');
    expect(retirements).toHaveLength(1);
    expect(retirements[0]).toMatchObject({ connectionId: before.id, ownerId: before.ownerId,
      previous: before.nativeContinuity, replacement: runtimeReference(r), acceptanceEvidenceId: accepted.evidence.id,
      reason: 'exact-managed-acceptance' });
    expect(f.engine.store.get<any>('execution_request', request.id).state).toBe('expired');
    expect(f.engine.store.get<any>('work_goal', goal.id).state).toBe('paused');
    expect(f.engine.store.get<any>('goal_grant', grant.id).revokedAt).toBeTruthy();
    expect(f.engine.store.all('runtime_evidence')).toEqual(evidenceBefore);
    expect(await readFile(f.receiptPath)).toEqual(receiptBytes);
    // No old private file remains necessary after new exact acceptance. Files
    // are removed solely within this disposable fixture to detect stale reads.
    await rm(f.archivePath); await rm(f.receiptPath); const calls = hardware.calls;
    expect(await f.service.startupCheck()).toEqual({ checked: 1, unchanged: 1, invalidated: [] });
    await f.service.recordChecked(f.actor, f.c.id);
    await f.engine.runtimeSupport!.assert({ connectionId: before.id, agent, model: before.defaultModel,
      runtimeIdentity: current, runtimeRef: runtimeReference(r), role: 'develop', taskId: accepted.run.taskId } as Run);
    expect(hardware.calls).toBe(calls); expect(f.saved().realTaskVerified).toBe(true);
    expect(f.engine.store.all('native_continuity_retirement')).toEqual(retirements);
    expect(f.engine.store.get('run', accepted.run.id)).toEqual(accepted.run);
    expect(f.engine.store.get('version', accepted.version.id)).toEqual(accepted.version);
    f.unchangedHistory(2);
  });

  it.each(['no-acceptance', 'simulated-evidence', 'simulated-run', 'failed-evidence', 'wrong-model', 'changed-probe'])(
    'manager refuses %s without retiring the unmanaged receipt or rewriting historical data', async issue => {
      const f = await fixture(), r = await f.prepare();
      const accepted = issue === 'no-acceptance' ? undefined : f.acceptanceContract(r, issue === 'wrong-model' ? 'other-model' : undefined);
      if (issue === 'simulated-evidence') f.engine.store.put('runtime_evidence', { ...accepted!.evidence, simulated: true });
      if (issue === 'simulated-run') f.engine.store.put('run', { ...accepted!.run, simulated: true });
      if (issue === 'failed-evidence') f.engine.store.put('runtime_evidence', { ...accepted!.evidence, state: 'failed' });
      if (issue === 'changed-probe') f.engine.store.put('runtime_candidate_probe', { ...f.probe(), models: [] });
      const before = f.saved(), evidence = f.engine.store.all('runtime_evidence'), runs = f.engine.store.all('run');
      await expect(f.service.activate(f.actor, f.c.id, r.id)).rejects.toThrow();
      expect(f.saved()).toEqual(before); expect(f.saved().realTaskVerified).toBe(false);
      expect(f.engine.store.all('native_continuity_retirement')).toHaveLength(0);
      expect(f.engine.store.all('runtime_selection')).toHaveLength(0);
      expect(f.engine.store.all('runtime_evidence')).toEqual(evidence); expect(f.engine.store.all('run')).toEqual(runs);
      expect((await f.service.startupCheck()).unchanged).toBe(1);
      f.unchangedHistory(accepted ? 2 : 1);
    });

  it('a failed final manager transaction rolls back receipt retirement and its connection switch together', async () => {
    const f = await fixture(), r = await f.prepare(); f.acceptanceContract(r);
    const before = f.saved(), { request, goal, grant } = f.authority();
    const originalPut = f.engine.store.put.bind(f.engine.store);
    const write = vi.spyOn(f.engine.store, 'put').mockImplementation((kind, value: any) => {
      if (kind === 'runtime_selection') throw Error('Synthetic final database write failed');
      return originalPut(kind, value);
    });
    try { await expect(f.service.activate(f.actor, f.c.id, r.id)).rejects.toThrow('Synthetic final database write failed'); }
    finally { write.mockRestore(); }
    expect(f.saved()).toEqual(before); expect(f.engine.store.all('native_continuity_retirement')).toHaveLength(0);
    expect(f.engine.store.all('runtime_selection')).toHaveLength(0);
    expect(f.engine.store.get('execution_request', request.id)).toEqual(request);
    expect(f.engine.store.get('work_goal', goal.id)).toEqual(goal);
    expect(f.engine.store.get('goal_grant', grant.id)).toEqual(grant);
    expect((await f.service.startupCheck()).unchanged).toBe(1); f.unchangedHistory(2);
  });
});
