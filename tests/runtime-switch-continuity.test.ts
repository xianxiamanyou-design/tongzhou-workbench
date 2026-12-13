import { afterEach, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Engine } from '../apps/server/src/engine.js';
import { Auth } from '../apps/server/src/auth.js';
import { Collab } from '../apps/server/src/collab.js';
import { Connections } from '../apps/server/src/connections.js';
import { configureRuntimeIntegration } from '../apps/server/src/runtime-integration.js';
import * as runtimeIntegration from '../apps/server/src/runtime-integration.js';
import * as zcodeDriver from '../apps/worker/src/zcode-driver.js';
import { createApp } from '../apps/server/src/app.js';
import { runtimeReference, type RuntimeProbeResult } from '../apps/server/src/runtime-releases.js';
import type { RuntimeCandidateProbe } from '../apps/server/src/runtime-acceptance.js';
import { assertQoderAccess, qoderFingerprint } from '../apps/server/src/qoder-access.js';
import { assertZCodeAccess } from '../apps/server/src/zcode-access.js';
import { fileHash } from '../apps/server/src/files.js';
import { bundledPlugins } from '../apps/worker/src/plugins.js';
import { qoderAdapterVersion, qoderPolicyVersion } from '../apps/worker/src/qoder-policy.js';
import { qoderBinaryHash, qoderRelease } from '../apps/worker/src/qoder-process.js';
import { ZCODE_POLICY_VERSION } from '../apps/worker/src/zcode-policy.js';
import { ZCODE_CLI_HASH } from '../apps/worker/src/zcode-binary.js';
import type { AgentConnection, AgentProductStatus, Run, Task } from '../packages/contracts/src/index.js';
import type { RuntimeEvidence, RuntimeIdentity, RuntimeRelease } from '../packages/contracts/src/plugins.js';

// Evidence-contract fixtures only: simulated:false exercises the production
// validation branch, but no native process/model is ever started by this file.
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const cleanup of cleanups.splice(0)) await cleanup(); });
type Product = 'codex' | 'hermes' | 'qoder-cn' | 'zcode';
async function fixture(agent: Product, mutateProbe?: (probe: RuntimeCandidateProbe) => void) {
  const root = await mkdtemp(join(tmpdir(), 'tongzhou-switch-contract-'));
  const engine = new Engine(root, () => { throw Error('Test must never construct a native/model runtime'); }, false, 'local', 'darwin', 'arm64');
  cleanups.push(async () => { await engine.shutdown(); await rm(root, { recursive: true, force: true }); });
  const auth = new Auth(engine.store), actor = auth.bootstrap(auth.prepareBootstrap()!, '契约夹具', 'test-only-password').user.id;
  const collab = new Collab(engine, auth), connections = new Connections(engine, collab);
  const model = 'fixture-selected-model', otherModel = 'fixture-other-model', deployment = hash('fixture-current-host-deployment');
  const manifest = bundledPlugins.byAgent(agent).manifest;
  const identity: RuntimeIdentity = { deviceId: 'local-mac', platform: 'darwin', arch: 'arm64', upstreamVersion: 'fixture-current-version',
    policyHash: hash('fixture-current-policy'), runtimeFingerprint: hash(`fixture-runtime:${agent}`),
    binaryHash: agent === 'qoder-cn' ? qoderBinaryHash : agent === 'zcode'
      ? hash(JSON.stringify({ upstream: ZCODE_CLI_HASH, deployment })) : hash(`fixture-binary:${agent}`) };
  let observed = identity, inspectionCount = 0, inspectionFailure = false;
  let alterInspection: ((result: RuntimeProbeResult) => RuntimeProbeResult) | undefined;
  let pauseObservation: (() => Promise<void>) | undefined;
  const c: AgentConnection = { id: `original-${agent}`, ownerId: actor, agent, deviceId: 'local-mac',
    name: '保留原连接名称', quotaGroup: agent === 'qoder-cn' ? 'qoder-cn-account' : agent === 'zcode' ? 'zcode-start-plan' : 'gpt-subscription',
    state: 'enabled', health: 'unchecked', createdAt: new Date().toISOString(),
    projectIds: ['original-project-scope'], configVersion: 7, defaultModel: model, models: [{ id: model, name: '原模型选择' }],
    verificationFingerprint: hash('stale-old-product-proof'), releaseState: 'verification_only', realTaskVerified: false,
    capabilityReport: { installation: 'unknown', authentication: 'unknown', modelCatalog: 'unknown', controlledTools: 'unknown',
      start: 'unknown', events: 'unknown', stop: 'supported', reconcile: 'supported' } };
  engine.store.put('agent_connection', c);
  let lastProbe!: RuntimeCandidateProbe;
  const service = configureRuntimeIntegration(engine, connections, {
    identityReader: async () => { await pauseObservation?.(); return { identity: observed, source: { publisherId: manifest.source.publisherId, url: manifest.source.officialUrl,
      verification: { method: 'publisher-signature', receiptHash: hash('synthetic-publisher-receipt-only'), verifiedAt: new Date().toISOString() } }, detail: 'Synthetic identity; no native program' }; },
    inspectCandidate: async (_connection, r) => {
      inspectionCount++;
      if (inspectionFailure) throw Error('Synthetic read-only inspection failed; no native process');
      const models = [{ id: model, name: model }, { id: otherModel, name: otherModel }];
      const report: AgentProductStatus | undefined = agent === 'qoder-cn' || agent === 'zcode' ? {
        id: agent, name: `${agent} fixture`, installed: true, authenticated: true, protocolChecked: true, modelCatalogChecked: true,
        models: models.map(m => m.id), modelOptions: models, sessionModel: model, executable: false, realTaskVerified: false,
        simulated: false, version: agent === 'qoder-cn' ? qoderRelease : r.upstreamVersion,
        adapterVersion: agent === 'qoder-cn' ? qoderAdapterVersion : 'managed-host-v1',
        toolPolicyVersion: agent === 'qoder-cn' ? qoderPolicyVersion : ZCODE_POLICY_VERSION,
        binaryFingerprint: agent === 'qoder-cn' ? qoderBinaryHash : deployment,
        isolation: { runtime: 'verified', requested: ['synthetic-contract-only'], detail: 'Synthetic contract, no real permission proof',
          evidence: { kind: agent === 'qoder-cn' ? 'local-offline-policy' : 'local-host-deployment',
            digest: agent === 'qoder-cn' ? hash('fixture-current-offline-proof') : deployment, checkedAt: new Date().toISOString() } },
        checkedAt: new Date().toISOString(), detail: 'Synthetic report only', nextStep: 'Synthetic contract fixture; no native check',
      } : undefined;
      lastProbe = { id: randomUUID(), connectionId: c.id, releaseId: r.id, identity: r.identity, models,
        ...(report ? { report, verificationFingerprint: agent === 'qoder-cn' ? qoderFingerprint(report) : deployment } : {}), createdAt: new Date().toISOString() };
      mutateProbe?.(lastProbe);
      engine.store.put('runtime_candidate_probe', lastProbe);
      const result: RuntimeProbeResult = { identity: r.identity, model: null, state: 'passed', simulated: false,
        checks: ['runtime.identity', 'protocol.handshake', 'model.catalog', 'files.controlled'].map(id => ({ id: id as any,
          status: 'supported', provider: id === 'files.controlled' ? 'platform' : 'native', detail: 'Synthetic inspection contract only' })),
        records: [{ kind: 'inspection', id: lastProbe.id, hash: hash(JSON.stringify(lastProbe)) }], detail: 'Synthetic independent inspection' };
      return alterInspection ? alterInspection(result) : result;
    },
  });
  const prepare = async () => { const r = await service.prepare(actor, c.id, { upstreamVersion: 'installed' }); await service.inspect(actor, c.id, r.id); return r; };
  const acceptedContract = (r: RuntimeRelease, selected = model) => {
    const taskId = randomUUID(), runId = randomUUID(), versionId = randomUUID();
    const files = [{ path: 'document.md', content: '合成证据契约；没有调用模型', hash: hash('合成证据契约；没有调用模型') }], artifact = fileHash(files);
    engine.store.put('task', { id: taskId, kind: 'document' });
    engine.store.put('run', { id: runId, taskId, connectionId: c.id, runtimeRef: runtimeReference(r), model: selected,
      role: 'develop', simulated: false, state: 'succeeded', outputVersionId: versionId, confirmedById: actor });
    engine.store.put('version', { id: versionId, taskId, runId, files, hash: artifact, partial: false });
    const inspection = engine.store.all<RuntimeEvidence>('runtime_evidence').filter(e => e.releaseId === r.id).at(-1)!;
    const e: RuntimeEvidence = { id: randomUUID(), connectionId: c.id, releaseId: r.id, identity: r.identity, model: selected,
      kind: 'acceptance', state: 'passed', simulated: false, checkedAt: new Date().toISOString(),
      checks: [...inspection.checks, { id: 'task.document', provider: 'native', status: 'supported', detail: 'Synthetic evidence contract only' }],
      records: [{ kind: 'run', id: runId, hash: artifact }], detail: 'Synthetic contract fixture; never a real acceptance' };
    engine.store.put('runtime_evidence', e); return { e, runId, versionId };
  };
  const acceptedAliasContract = async (r: RuntimeRelease) => {
    const first = await service.prepareAcceptance(actor, c.id, r.id, { model });
    // Populate the exact server-owned acceptance/request/version contract;
    // never call Collab.confirmRequest, Engine.start or a driver here.
    for (const role of ['develop', 'revise', 'review'] as const) {
      const planned = role === 'develop' ? first : service.nextAcceptance(actor, first.suite.id, { step: role });
      const runId = randomUUID(), versionId = randomUUID();
      const content = '同舟候选运行时文稿验收\n版本冻结验证' + (role === 'revise' ? '\n候选修订验证完成' : '');
      const files = [{ path: 'document.md', content, hash: hash(content) }];
      engine.store.put('run', { id: runId, taskId: first.suite.taskId, connectionId: first.suite.candidateConnectionId,
        requestId: planned.request.data.requestId, executionRequestId: planned.request.id, inputVersionId: planned.request.data.versionId,
        runtimeRef: runtimeReference(r), runtimeIdentity: r.identity, model, role, simulated: false, state: 'succeeded',
        confirmedById: actor, requestedById: actor, ...(role !== 'review' ? { outputVersionId: versionId } : {}) });
      if (role !== 'review') engine.store.put('version', { id: versionId, taskId: first.suite.taskId, runId, files, hash: fileHash(files), partial: false });
      engine.store.put('execution_request', { ...planned.request, state: 'started', runId });
    }
    const evidence = await service.verify(actor, c.id, r.id, { model });
    expect(evidence.state).toBe('passed');
    return first.suite;
  };
  return { engine, connections, collab, c, actor, service, identity, model, otherModel, prepare, acceptedContract, acceptedAliasContract,
    replaceIdentity: () => { observed = { ...identity, binaryHash: hash('fixture-replaced-binary'), runtimeFingerprint: hash('fixture-replaced-runtime') }; },
    setObserved: (value: RuntimeIdentity) => { observed = value; },
    failInspection: (value: boolean) => { inspectionFailure = value; },
    alterInspection: (value?: typeof alterInspection) => { alterInspection = value; },
    pauseObservation: (value?: typeof pauseObservation) => { pauseObservation = value; },
    inspectionCount: () => inspectionCount,
    probe: () => lastProbe };
}

for (const agent of ['codex', 'hermes', 'qoder-cn', 'zcode'] as const) it(`${agent}: manager-approved synthetic contract binds current probe to original ID without changing selected account/model`, async () => {
  const f = await fixture(agent), r = await f.prepare(), accepted = f.acceptedContract(r);
  const historical = f.engine.store.get('run', accepted.runId), oldModel = f.c.defaultModel;
  await f.service.activate(f.actor, f.c.id, r.id);
  const current = f.connections.get(f.c.id, f.actor);
  expect(current).toMatchObject({ id: f.c.id, name: f.c.name, ownerId: f.actor, quotaGroup: f.c.quotaGroup,
    defaultModel: oldModel, projectIds: f.c.projectIds, configVersion: 8, health: 'ready', realTaskVerified: true,
    runtimeRef: runtimeReference(r), runtimeIdentity: f.identity,
    capabilityReport: { start: 'supported', events: 'supported', controlledTools: 'supported', stop: 'unknown', reconcile: 'unknown' } });
  expect(current.verificationFingerprint).toBe(f.probe().verificationFingerprint);
  expect(f.engine.store.get('run', accepted.runId)).toEqual(historical);
  expect(f.engine.store.get<any>('runtime_candidate_probe', f.probe().id).invalidatedAt).toBeTruthy();
  await expect(f.service.bind(f.actor, current.id, { model: f.model, capabilities: ['task.document'] })).resolves.toEqual(runtimeReference(r));
  await expect(f.service.bind(f.actor, current.id, { model: f.otherModel, capabilities: ['task.document'] })).rejects.toThrow('尚未验证能力');
  if (agent === 'qoder-cn' || agent === 'zcode') {
    expect(current.releaseState).toBe('ready');
    const report = f.engine.store.get<AgentProductStatus>('product_inspection', agent);
    expect(report).toMatchObject({ id: agent, executable: true, realTaskVerified: true });
    const gate = agent === 'qoder-cn' ? assertQoderAccess : assertZCodeAccess;
    expect(() => gate(f.engine.store, current, { kind: 'document' } as Task, 'ordinary-new-request', false)).not.toThrow();
  }
});

for (const issue of ['different-model-evidence', 'selected-model-missing', 'missing-model-selection', 'invalidated-probe', 'changed-probe-bytes'] as const)
  it(`refuses ${issue} and keeps original connection/evidence/selection untouched`, async () => {
    const f = await fixture('qoder-cn', issue === 'selected-model-missing' ? p => { p.models = p.models.slice(1); } : undefined);
    const r = await f.prepare(); f.acceptedContract(r, issue === 'different-model-evidence' ? f.otherModel : f.model);
    if (issue === 'missing-model-selection') f.engine.store.put('agent_connection', { ...f.c, defaultModel: undefined });
    if (issue === 'invalidated-probe') f.engine.store.put('runtime_candidate_probe', { ...f.probe(), invalidatedAt: new Date().toISOString() });
    if (issue === 'changed-probe-bytes') f.engine.store.put('runtime_candidate_probe', { ...f.probe(), verificationFingerprint: hash('substituted-proof') });
    const before = f.connections.get(f.c.id, f.actor), evidence = f.engine.store.all('runtime_evidence');
    await expect(f.service.activate(f.actor, f.c.id, r.id)).rejects.toThrow();
    expect(f.connections.get(f.c.id, f.actor)).toEqual(before);
    expect(f.engine.store.all('runtime_evidence')).toEqual(evidence);
    expect(f.engine.store.all('runtime_selection')).toHaveLength(0);
    expect(f.engine.store.all('product_inspection')).toHaveLength(0);
  });

for (const agent of ['qoder-cn', 'zcode'] as const) for (const issue of ['wrong-product-fingerprint', 'unsafe-report', 'no-model-options'] as const)
  it(`${agent}: even a sealed synthetic probe cannot bypass ${issue}`, async () => {
    const f = await fixture(agent, p => {
      if (issue === 'wrong-product-fingerprint') p.verificationFingerprint = hash('wrong-deployment-or-proof');
      if (issue === 'unsafe-report') p.report!.authenticated = false;
      if (issue === 'no-model-options') p.report!.modelOptions = [];
    });
    const r = await f.prepare(); f.acceptedContract(r);
    await expect(f.service.activate(f.actor, f.c.id, r.id)).rejects.toThrow('候选');
    expect(f.connections.get(f.c.id, f.actor)).toEqual(f.c);
    expect(f.engine.store.all('runtime_selection')).toHaveLength(0);
  });

async function rollbackFixture(agent: Product = 'qoder-cn') {
  const f = await fixture(agent), first = await f.prepare(), firstSuite = await f.acceptedAliasContract(first);
  await f.service.activate(f.actor, f.c.id, first.id);
  const oldProbe = structuredClone(f.probe());
  f.setObserved({ ...f.identity, policyHash: hash('synthetic-new-policy'), runtimeFingerprint: hash('synthetic-new-runtime') });
  const second = await f.prepare(), accepted = f.acceptedContract(second);
  await f.service.activate(f.actor, f.c.id, second.id);
  const current = f.connections.get(f.c.id, f.actor), selections = f.engine.store.all('runtime_selection');
  const latest = f.engine.store.get('version', accepted.versionId), runs = f.engine.store.all('run'), history = f.engine.store.all('runtime_evidence');
  f.setObserved(first.identity);
  return { ...f, first, firstSuite, second, oldProbe, current, selections, latest, runs, history, latestId: accepted.versionId };
}

for (const mode of ['activate', 'rollback'] as const)
  for (const change of ['share-private-project', 'version-run-relationship', 'actual-run-model'] as const)
    it(`${mode}: revalidates ${change} after awaited identity observation before changing stable or original-ID authority`, async () => {
      const f = await rollbackFixture();
      const target = mode === 'rollback' ? f.first : await f.prepare();
      const suite = mode === 'rollback' ? f.firstSuite : await f.acceptedAliasContract(target);
      const original = f.connections.get(f.c.id, f.actor), selections = f.engine.store.all('runtime_selection');
      const report = f.engine.store.all('product_inspection'), evidence = f.engine.store.all<RuntimeEvidence>('runtime_evidence');
      const alias = f.engine.store.get<AgentConnection>('agent_connection', suite.candidateConnectionId);
      let entered!: () => void, resume!: () => void;
      const observed = new Promise<void>(resolve => { entered = resolve; });
      const waiting = new Promise<void>(resolve => { resume = resolve; });
      f.pauseObservation(async () => { entered(); await waiting; });
      const switching = f.service[mode](f.actor, f.c.id, target.id);
      await observed;
      try {
        if (change === 'share-private-project') {
          // The actual sharing API changes this alias's scope/config, while
          // leaving the original connection version unchanged.
          expect(f.collab.shareProject(suite.projectId, f.actor).visibility).toBe('shared');
          expect(f.connections.get(f.c.id, f.actor).configVersion).toBe(original.configVersion);
          expect(f.engine.store.get<AgentConnection>('agent_connection', alias.id).configVersion).toBe(alias.configVersion! + 1);
        } else {
          const run = f.engine.store.all<Run>('run').find(r => r.connectionId === alias.id && r.role === 'develop')!;
          if (change === 'actual-run-model') f.engine.store.put('run', { ...run, actualModel: f.otherModel });
          else {
            const v = f.engine.store.get<any>('version', run.outputVersionId!);
            f.engine.store.put('version', { ...v, runId: randomUUID() });
          }
        }
      } finally { resume(); }
      await expect(switching).rejects.toThrow(change === 'share-private-project' ? '私有文稿验收' : change === 'actual-run-model' ? '准确运行时不一致' : '固定成果');
      expect(f.connections.get(f.c.id, f.actor)).toEqual(original);
      expect(f.engine.store.all('runtime_selection')).toEqual(selections);
      expect(f.engine.store.all('product_inspection')).toEqual(report);
      expect(f.engine.store.get('version', f.latestId)).toEqual(f.latest);
      expect(f.engine.store.all<RuntimeEvidence>('runtime_evidence').filter(e => e.kind === 'acceptance')).toEqual(evidence.filter(e => e.kind === 'acceptance'));
    });

for (const agent of ['codex', 'hermes', 'qoder-cn', 'zcode'] as const)
  it(`${agent}: explicit rollback refreshes historical compatibility through the public API and retains exact acceptance, account and latest artifacts`, async () => {
    const f = await rollbackFixture(agent), inspections = f.inspectionCount();
    expect(f.engine.store.get<RuntimeCandidateProbe>('runtime_candidate_probe', f.oldProbe.id).invalidatedAt).toBeTruthy();
    await expect(f.service.inspect(f.actor, f.c.id, f.first.id)).rejects.toThrow('稳定版本的通过记录只读');
    await expect(f.service.verify(f.actor, f.c.id, f.first.id, { model: f.model })).rejects.toThrow('稳定版本的通过记录只读');
    const selected = await f.service.rollback(f.actor, f.c.id, f.first.id);
    expect(f.inspectionCount()).toBe(inspections + 1);
    expect(selected.stable).toEqual(runtimeReference(f.first));
    expect(f.connections.get(f.c.id, f.actor)).toMatchObject({ id: f.c.id, defaultModel: f.model, quotaGroup: f.c.quotaGroup,
      runtimeIdentity: f.first.identity, runtimeRef: runtimeReference(f.first), configVersion: 10, health: 'ready', realTaskVerified: true });
    expect(f.probe().id).not.toBe(f.oldProbe.id);
    expect(f.engine.store.all('run')).toEqual(f.runs);
    expect(f.engine.store.get('version', f.latestId)).toEqual(f.latest);
    const evidence = f.engine.store.all<RuntimeEvidence>('runtime_evidence');
    expect(evidence.slice(0, f.history.length)).toEqual(f.history);
    expect(evidence.slice(f.history.length)).toMatchObject([{ releaseId: f.first.id, kind: 'compatibility', state: 'passed', simulated: false }]);
    await expect(f.service.bind(f.actor, f.c.id, { model: f.model, capabilities: ['task.document'] })).resolves.toEqual(runtimeReference(f.first));
  });

it('failed rollback checks keep stable and historical evidence; only a new explicit request runs another read-only check', async () => {
  const f = await rollbackFixture(), count = f.inspectionCount();
  f.failInspection(true);
  await expect(f.service.rollback(f.actor, f.c.id, f.first.id)).rejects.toThrow('重新明确请求回退');
  expect(f.inspectionCount()).toBe(count + 1);
  expect(f.connections.get(f.c.id, f.actor)).toEqual(f.current);
  expect(f.engine.store.all('runtime_selection')).toEqual(f.selections);
  expect(f.engine.store.all<RuntimeEvidence>('runtime_evidence').slice(-1)).toMatchObject([{ kind: 'compatibility', state: 'failed' }]);
  f.failInspection(false);
  await expect(f.service.rollback(f.actor, f.c.id, f.first.id)).resolves.toMatchObject({ stable: runtimeReference(f.first) });
  expect(f.inspectionCount()).toBe(count + 2);
  expect(f.engine.store.all<RuntimeEvidence>('runtime_evidence').slice(0, f.history.length)).toEqual(f.history);
  expect(f.engine.store.all('run')).toEqual(f.runs);
});

for (const issue of ['simulated', 'wrong-identity', 'undeclared-capability', 'no-records', 'bad-record-hash', 'unselected-model', 'current-identity-drift', 'inflight-model-change', 'unknown', 'foreign-owner', 'not-history'] as const)
  it(`rollback refuses ${issue} while preserving stable, original model and existing artifacts`, async () => {
    const f = await rollbackFixture(), count = f.inspectionCount();
    if (issue === 'simulated') f.alterInspection(result => ({ ...result, simulated: true }));
    if (issue === 'wrong-identity') f.alterInspection(result => ({ ...result, identity: f.second.identity }));
    if (issue === 'undeclared-capability') f.alterInspection(result => ({ ...result, checks: [...result.checks,
      { id: 'shell.arbitrary' as any, provider: 'native', status: 'supported', detail: 'must not grant' }] }));
    if (issue === 'no-records') f.alterInspection(result => ({ ...result, records: [] }));
    if (issue === 'bad-record-hash') f.alterInspection(result => ({ ...result, records: result.records.map(record => ({ ...record, hash: hash('tampered') })) }));
    if (issue === 'unselected-model') f.engine.store.put('agent_connection', { ...f.current, defaultModel: f.otherModel });
    if (issue === 'current-identity-drift') f.replaceIdentity();
    if (issue === 'inflight-model-change') f.alterInspection(result => {
      f.engine.store.put('agent_connection', { ...f.current, defaultModel: f.otherModel }); return result;
    });
    if (issue === 'unknown') f.engine.store.put('run', { id: randomUUID(), connectionId: f.c.id, state: 'unknown' });
    const before = f.connections.get(f.c.id, f.actor);
    await expect(f.service.rollback(issue === 'foreign-owner' ? 'unrelated-owner' : f.actor, f.c.id,
      issue === 'not-history' ? f.second.id : f.first.id)).rejects.toThrow();
    expect(f.engine.store.all('runtime_selection')).toEqual(f.selections);
    if (issue !== 'inflight-model-change') expect(f.connections.get(f.c.id, f.actor)).toEqual(before);
    else expect(f.connections.get(f.c.id, f.actor).defaultModel).toBe(f.otherModel);
    expect(f.engine.store.get('version', f.latestId)).toEqual(f.latest);
    expect(f.inspectionCount()).toBe(count + (['unknown', 'foreign-owner', 'not-history'].includes(issue) ? 0 : 1));
    expect(f.engine.store.all<RuntimeEvidence>('runtime_evidence').filter(e => e.kind === 'acceptance')).toEqual(f.history.filter((e: any) => e.kind === 'acceptance'));
  });

it('HTTP rollback enforces owner, CSRF and strict body, can retry an explicit failed check and uses the existing historical acceptance', async () => {
  const f = await rollbackFixture(), count = f.inspectionCount();
  // The HTTP route and guards are real. Only the adapter's already-installed
  // synthetic identity/check service is injected; no Agent or model executes.
  vi.spyOn(runtimeIntegration, 'configureRuntimeIntegration').mockReturnValue(f.service);
  f.engine.simulated = true; // Disables unrelated background update scheduling.
  const app = await createApp(f.engine);
  cleanups.unshift(async () => { await app.close(); });
  const auth = new Auth(f.engine.store), owner = auth.createSession(f.actor);
  const friend = auth.createSession(auth.registerInvited('回退其他用户', 'test-only-password').id);
  const headers = { host: '127.0.0.1:4317', cookie: `relay_session=${owner.token}`, 'x-relay-csrf': owner.csrf };
  const url = `/api/connections/${f.c.id}/runtime-releases/${f.first.id}/rollback`;
  for (const request of [
    { headers: { ...headers, 'x-relay-csrf': 'invalid' }, payload: {} },
    { headers: { ...headers, cookie: `relay_session=${friend.token}`, 'x-relay-csrf': friend.csrf }, payload: {} },
  ]) expect((await app.inject({ method: 'POST', url, ...request })).statusCode).toBe(403);
  expect((await app.inject({ method: 'POST', url, headers, payload: { model: f.otherModel } })).statusCode).toBe(400);
  expect(f.inspectionCount()).toBe(count);
  f.failInspection(true);
  expect((await app.inject({ method: 'POST', url, headers, payload: {} })).statusCode).toBe(409);
  expect(f.engine.store.all('runtime_selection')).toEqual(f.selections);
  f.failInspection(false);
  const response = await app.inject({ method: 'POST', url, headers, payload: {} });
  expect(response.statusCode).toBe(200);
  expect(response.json().stable).toEqual(runtimeReference(f.first));
  expect(f.inspectionCount()).toBe(count + 2);
  expect(f.engine.store.all('run')).toEqual(f.runs);
  expect(f.engine.store.all<RuntimeEvidence>('runtime_evidence').filter(e => e.kind === 'acceptance')).toEqual(f.history.filter((e: any) => e.kind === 'acceptance'));
  expect(f.engine.store.get('version', f.latestId)).toEqual(f.latest);
});

for (const agent of ['codex', 'zcode'] as const)
  it(`${agent}: production inspection refuses a replaced identity before opening a driver, Host or scratch workspace`, async () => {
    const f = await fixture(agent), r = await f.prepare();
    const initialize = vi.spyOn(bundledPlugins, 'initialize').mockRejectedValue(Error('must not open a driver'));
    const checkHost = vi.spyOn(zcodeDriver, 'checkZCodeHost').mockRejectedValue(Error('must not start a Host'));
    const service = configureRuntimeIntegration(f.engine, f.connections, {
      identityReader: async () => ({ identity: { ...r.identity, policyHash: hash('replaced-before-handshake') }, source: r.source, detail: 'Synthetic replacement' }),
    });
    const probes = f.engine.store.all('runtime_candidate_probe');
    const e = await service.inspect(f.actor, f.c.id, r.id);
    expect(e.state).toBe('failed'); expect(e.detail).toContain('未打开 Agent 会话或启动 Host');
    expect(initialize).not.toHaveBeenCalled(); expect(checkHost).not.toHaveBeenCalled();
    expect(f.engine.store.all('runtime_candidate_probe')).toEqual(probes);
    expect(f.engine.store.all('run')).toHaveLength(0);
    await expect((await import('node:fs/promises')).lstat(join(f.engine.root, 'tmp'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

it('inspection-only records cannot activate or publish a current product report', async () => {
  const f = await fixture('qoder-cn'), r = await f.prepare();
  await expect(f.service.activate(f.actor, f.c.id, r.id)).rejects.toThrow('准确检查或验收证据');
  expect(f.connections.get(f.c.id, f.actor)).toEqual(f.c);
  expect(f.engine.store.all('product_inspection')).toHaveLength(0);
});

it('activate then recordChecked preserves original-ID capability from its exact accepted candidate-alias contract', async () => {
  const f = await fixture('qoder-cn'), r = await f.prepare(), suite = await f.acceptedAliasContract(r);
  expect(f.engine.store.all<Run>('run').every(run => run.connectionId === suite.candidateConnectionId)).toBe(true);
  await f.service.activate(f.actor, f.c.id, r.id);
  const evidence = f.engine.store.all('runtime_evidence'), runs = f.engine.store.all('run');
  await f.service.recordChecked(f.actor, f.c.id);
  expect(f.connections.get(f.c.id, f.actor)).toMatchObject({ id: f.c.id, defaultModel: f.model, realTaskVerified: true,
    capabilityReport: { start: 'supported', events: 'supported' } });
  expect(f.engine.store.all('runtime_evidence')).toEqual(evidence);
  expect(f.engine.store.all('run')).toEqual(runs);
});

for (const change of ['program', 'model', 'inactive-selection'] as const)
  it(`recordChecked does not retain alias-backed task status after ${change} changes`, async () => {
    const f = await fixture('qoder-cn'), r = await f.prepare(); await f.acceptedAliasContract(r);
    await f.service.activate(f.actor, f.c.id, r.id);
    if (change === 'program') f.replaceIdentity();
    if (change === 'model') f.engine.store.put('agent_connection', { ...f.connections.get(f.c.id, f.actor), defaultModel: f.otherModel });
    if (change === 'inactive-selection') {
      const selected = f.engine.store.all<any>('runtime_selection')[0];
      f.engine.store.put('runtime_selection', { ...selected, state: 'needs-recheck' });
    }
    await f.service.recordChecked(f.actor, f.c.id);
    expect(f.connections.get(f.c.id, f.actor)).toMatchObject({ realTaskVerified: false,
      capabilityReport: { start: 'unknown', events: 'unknown' } });
  });
