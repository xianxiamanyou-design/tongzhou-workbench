import { afterEach, expect, it, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../apps/server/src/store.js";
import { createRuntimeReleaseManager, runtimeReference, type RuntimeCandidateDescriptor, type RuntimeProbeResult,
  type RuntimeReleaseDependencies } from "../apps/server/src/runtime-releases.js";
import type { AgentConnection } from "../packages/contracts/src/index.js";
import type { CapabilityId, RuntimeEvidence, RuntimeIdentity, RuntimeRelease } from "../packages/contracts/src/plugins.js";
import { fileHash } from "../apps/server/src/files.js";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const action of cleanup.splice(0)) await action(); });
const identity = (version: string): RuntimeIdentity => ({ deviceId: "local-mac", platform: "darwin", arch: "arm64",
  upstreamVersion: version, binaryHash: hash(`binary:${version}`), runtimeFingerprint: hash(`runtime:${version}`), policyHash: hash("policy-v1") });
const baseChecks = (): RuntimeEvidence["checks"] => ["runtime.identity", "protocol.handshake", "model.catalog", "files.controlled"]
  .map(id => ({ id: id as CapabilityId, provider: id === "files.controlled" ? "platform" : "native", status: "supported", detail: "合成契约测试证据" }));
const probe = (release: RuntimeRelease): RuntimeProbeResult => ({ identity: release.identity, model: null, state: "passed",
  simulated: false, checks: baseChecks(), records: [{ kind: "inspection", id: randomUUID(), hash: hash("inspection fixture") }], detail: "合成身份与兼容检查" });

async function fixture(overrides: Partial<RuntimeReleaseDependencies> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "tongzhou-releases-")), store = new Store(dir);
  cleanup.push(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const connection: AgentConnection = { id: "connection-fixture", agent: "codex", ownerId: "owner", quotaGroup: "gpt-subscription",
    createdAt: new Date().toISOString(), state: "enabled", configVersion: 1, deviceId: "local-mac", health: "ready",
    defaultModel: "fixture-model", models: [{ id: "fixture-model", name: "Fixture" }] };
  store.put("agent_connection", connection);
  store.put("product_inspection", { id: "codex", detail: "original formal inspection", realTaskVerified: true });
  store.put("version", { id: "original-project-version", hash: "original-project-hash", body: "项目最新成果" });
  const descriptor = (version: string): RuntimeCandidateDescriptor => ({ upstreamVersion: version, digest: hash(`release:${version}`), identity: identity(version),
    source: { url: "https://github.com/openai/codex/releases/tag/fixture", publisherId: "openai", verification: {
      method: "publisher-signature", receiptHash: hash("fixture-only-signature-receipt"), verifiedAt: new Date().toISOString() } },
    license: { spdx: "NOASSERTION", sourceUrl: "https://github.com/openai/codex" }, changeKind: "text" });
  const dependencies: RuntimeReleaseDependencies = {
    store, ownerConnection: (_actor, id) => store.get("agent_connection", id),
    candidateDescriptor: vi.fn(async (_c, input) => descriptor(input.upstreamVersion)),
    inspectCandidate: vi.fn(async (_c, r) => probe(r)),
    observe: vi.fn(async (_c, r) => r.identity),
    onSwitch: vi.fn((c, ref) => { store.put("agent_connection", { ...c, configVersion: (c.configVersion ?? 1) + 1, runtimeRef: ref }); }),
    onReplacement: vi.fn(c => { store.put("agent_connection", { ...c, health: "unchecked", configVersion: (c.configVersion ?? 1) + 1 }); }),
    ...overrides,
  };
  const manager = createRuntimeReleaseManager(dependencies);
  const prepare = (version = "fixture-v1") => manager.prepare("owner", connection.id, { upstreamVersion: version });
  const activate = async (version = "fixture-v1") => { const r = await prepare(version); await manager.inspect("owner", connection.id, r.id); await manager.activate("owner", connection.id, r.id); return r; };
  return { store, manager, connection, dependencies, descriptor, prepare, activate };
}

it("只有所有者管理候选，网页不能传路径、命令、pass 或降低验证强度", async () => {
  const f = await fixture();
  await expect(f.manager.prepare("member", f.connection.id, { upstreamVersion: "fixture" })).rejects.toThrow("所有者");
  expect(() => f.manager.catalog("member", f.connection.id)).toThrow("所有者");
  for (const body of [{ executable: "/tmp/arbitrary" }, { command: "echo test" }, { passed: true }, { changeKind: "text" }])
    await expect(f.manager.prepare("owner", f.connection.id, { upstreamVersion: "fixture", ...body })).rejects.toThrow();
  expect(f.dependencies.candidateDescriptor).not.toHaveBeenCalled();
});

it("无可信来源或设备身份就明确blocked，官方发现与哈希不会被视为验收", async () => {
  const f = await fixture({ candidateDescriptor: undefined });
  await expect(f.prepare()).rejects.toMatchObject({ state: "blocked", statusCode: 409 });
  const unverified = f.descriptor("fixture-v1"); delete unverified.source.verification;
  f.dependencies.candidateDescriptor = async () => unverified;
  await expect(f.prepare()).rejects.toThrow("发行者身份");
  f.dependencies.candidateDescriptor = async () => ({ ...f.descriptor("fixture-v1"), identity: { ...identity("fixture-v1"), deviceId: "other-device" } });
  await expect(f.prepare()).rejects.toThrow("准确设备");
  expect(f.store.all("runtime_release")).toHaveLength(0);
});

it("发行与检查记录为不可变快照；未知能力不获得支持", async () => {
  const f = await fixture(), r = await f.prepare();
  const originalDigest = r.digest; r.digest = hash("caller mutation");
  expect(f.store.get<RuntimeRelease>("runtime_release", r.id).digest).toBe(originalDigest);
  const evidence = await f.manager.inspect("owner", f.connection.id, r.id);
  evidence.checks[0].detail = "caller mutation";
  expect(f.store.get<RuntimeEvidence>("runtime_evidence", evidence.id).checks[0].detail).not.toBe("caller mutation");
  const directory = f.manager.catalog("owner", f.connection.id, "fixture-model");
  expect(directory.capabilities.find(c => c.id === "task.document")?.status).toBe("unknown");
  await expect(f.manager.bind("owner", f.connection.id, { model: "fixture-model", capabilities: ["shell.arbitrary"] })).rejects.toThrow();
});

it("候选失败与缺真实检查hook不触碰稳定通过记录、正式接入与项目成果", async () => {
  const f = await fixture(), stable = await f.activate();
  const baseline = f.manager.catalog("owner", f.connection.id);
  const original = f.store.get("product_inspection", "codex"), project = f.store.get("version", "original-project-version");
  const candidate = await f.prepare("fixture-v2");
  f.dependencies.inspectCandidate = async (_c, r) => ({ ...probe(r), state: "failed", detail: "candidate fixture failure" });
  expect((await f.manager.inspect("owner", f.connection.id, candidate.id)).state).toBe("failed");
  expect((await f.manager.verify("owner", f.connection.id, candidate.id, { model: "fixture-model" })).state).toBe("blocked");
  await expect(f.manager.activate("owner", f.connection.id, candidate.id)).rejects.toThrow("最近候选检查未通过");
  const current = f.manager.catalog("owner", f.connection.id);
  expect(current.selection).toEqual(baseline.selection);
  expect(current.evidence.filter(e => e.releaseId === stable.id)).toEqual(baseline.evidence);
  expect(f.store.get("product_inspection", "codex")).toEqual(original);
  expect(f.store.get("version", "original-project-version")).toEqual(project);
  await expect(f.manager.inspect("owner", f.connection.id, stable.id)).rejects.toThrow("稳定版本的通过记录只读");
});

it("在途与待核实运行阻止切换，成功切换及回退都保留最新成果", async () => {
  const f = await fixture(), first = await f.activate(), second = await f.prepare("fixture-v2");
  await f.manager.inspect("owner", f.connection.id, second.id);
  f.store.put("run", { id: "unknown-fixture", connectionId: f.connection.id, agent: "codex", state: "unknown" });
  await expect(f.manager.activate("owner", f.connection.id, second.id)).rejects.toThrow("待核实");
  f.store.put("run", { id: "unknown-fixture", connectionId: f.connection.id, agent: "codex", state: "failed" });
  await f.manager.activate("owner", f.connection.id, second.id);
  f.store.put("version", { id: "new-project-version", hash: "latest-hash", body: "升级后新成果" });
  await f.manager.rollback("owner", f.connection.id, first.id);
  expect(f.manager.reference(f.connection.id)?.releaseId).toBe(first.id);
  expect(f.store.get<any>("agent_connection", f.connection.id).configVersion).toBe(4);
  expect(f.store.get<any>("version", "new-project-version").body).toBe("升级后新成果");
  expect(f.store.all("runtime_release")).toHaveLength(2);
});

it("外部覆盖程序或权限策略变化使旧引用失效，准确新版证据不能继承", async () => {
  const f = await fixture(), stable = await f.activate(), ref = runtimeReference(stable);
  expect(f.manager.snapshot("owner", f.connection.id, { model: "fixture-model", capabilities: ["files.controlled"] })).toEqual(ref);
  f.dependencies.observe = async () => ({ ...stable.identity, binaryHash: hash("external replacement"), policyHash: hash("new permissions") });
  await expect(f.manager.assertBinding("owner", f.connection.id, ref, { model: "fixture-model", capabilities: ["files.controlled"] })).rejects.toThrow("已改变");
  expect(f.dependencies.onReplacement).toHaveBeenCalledTimes(1);
  expect(f.manager.catalog("owner", f.connection.id).selection?.state).toBe("needs-recheck");
  expect(() => f.manager.snapshot("owner", f.connection.id, { model: "fixture-model", capabilities: [] })).toThrow("旧预览和许可");
  expect(f.store.all("runtime_evidence")).toHaveLength(1);
});

it("执行变化必须真实准确验收；错模型、模拟运行、借用旧运行均不通过", async () => {
  const f = await fixture();
  f.dependencies.candidateDescriptor = async (_c, input) => ({ ...f.descriptor(input.upstreamVersion), changeKind: "execution" });
  const r = await f.prepare();
  await f.manager.inspect("owner", f.connection.id, r.id);
  await expect(f.manager.activate("owner", f.connection.id, r.id)).rejects.toThrow("准确检查或验收证据");
  f.dependencies.verifyCandidate = async (_c, release, model) => {
    const runId = randomUUID(), taskId = randomUUID(), versionId = randomUUID();
    const files = [{ path: "document.md", content: "合成证据契约样本", hash: hash("合成证据契约样本") }], artifactHash = fileHash(files);
    f.store.put("task", { id: taskId, kind: "document" });
    f.store.put("run", { id: runId, taskId, connectionId: f.connection.id, runtimeRef: runtimeReference(release), model,
      role: "develop", simulated: false, state: "succeeded", outputVersionId: versionId, confirmedById: f.connection.ownerId });
    f.store.put("version", { id: versionId, taskId, runId, hash: artifactHash, files, partial: false });
    return { ...probe(release), model, checks: [...baseChecks(), { id: "task.document", provider: "native", status: "supported", detail: "合成真实证据契约" }],
      records: [{ kind: "run", id: runId, hash: artifactHash }], detail: "只验证证据契约，无真实模型调用" };
  };
  const e = await f.manager.verify("owner", f.connection.id, r.id, { model: "fixture-model" });
  expect(e.state).toBe("passed");
  await f.manager.activate("owner", f.connection.id, r.id);
  await expect(f.manager.bind("owner", f.connection.id, { model: "other-model", capabilities: ["task.document"] })).rejects.toThrow("尚未验证能力");
  const next = await f.prepare("fixture-v2");
  f.dependencies.verifyCandidate = async (_c, release) => ({ ...probe(release), model: "other-model" });
  expect((await f.manager.verify("owner", f.connection.id, next.id, { model: "fixture-model" })).state).toBe("blocked");
  f.dependencies.verifyCandidate = async (_c, release) => ({ ...e, identity: release.identity, records: e.records });
  expect((await f.manager.verify("owner", f.connection.id, next.id, { model: "fixture-model" })).state).toBe("blocked");
});

it("不完整切换hook按事务撤回，检查期间配置变化也不能启用旧结果", async () => {
  const f = await fixture({ onSwitch: () => {} }), r = await f.prepare();
  await f.manager.inspect("owner", f.connection.id, r.id);
  await expect(f.manager.activate("owner", f.connection.id, r.id)).rejects.toThrow("未更新准确引用与配置");
  expect(f.store.all("runtime_selection")).toHaveLength(0);
  expect(f.store.get<AgentConnection>("agent_connection", f.connection.id).configVersion).toBe(1);
  f.dependencies.inspectCandidate = async (_c, release) => {
    const c = f.store.get<AgentConnection>("agent_connection", f.connection.id);
    f.store.put("agent_connection", { ...c, configVersion: 2 });
    return probe(release);
  };
  await expect(f.manager.inspect("owner", f.connection.id, r.id)).rejects.toThrow("检查期间改变");
  expect(f.store.all("runtime_evidence")).toHaveLength(1);
});

it("历史回退只在准确历史引用内重验，不开放稳定版的普通检查或验收", async () => {
  const f = await fixture(), first = await f.activate(), second = await f.activate("fixture-v2");
  const selected = f.manager.catalog("owner", f.connection.id).selection!;
  f.store.put("runtime_selection", { ...selected, history: [{ ...selected.history[0], digest: hash("different historical digest") }] });
  vi.mocked(f.dependencies.inspectCandidate!).mockClear();
  await expect(f.manager.rollback("owner", f.connection.id, first.id)).rejects.toThrow("曾启用的准确版本");
  await expect(f.manager.inspect("owner", f.connection.id, first.id)).rejects.toThrow("稳定版本的通过记录只读");
  await expect(f.manager.verify("owner", f.connection.id, first.id, { model: "fixture-model" })).rejects.toThrow("稳定版本的通过记录只读");
  expect(f.dependencies.inspectCandidate).not.toHaveBeenCalled();
  expect(f.manager.reference(f.connection.id)?.releaseId).toBe(second.id);
});

it("历史回退检查缺失或来源不可信都不借用旧通过记录，原稳定选择保持", async () => {
  const f = await fixture(), first = await f.activate(); await f.activate("fixture-v2");
  const selection = f.manager.catalog("owner", f.connection.id).selection, priorEvidence = f.store.all("runtime_evidence");
  f.dependencies.inspectCandidate = undefined;
  await expect(f.manager.rollback("owner", f.connection.id, first.id)).rejects.toThrow("当前兼容检查未通过");
  expect(f.manager.catalog("owner", f.connection.id).selection).toEqual(selection);
  expect(f.store.all("runtime_evidence").slice(0, priorEvidence.length)).toEqual(priorEvidence);
  const inspections = vi.fn(async (_c: AgentConnection, r: RuntimeRelease) => probe(r)); f.dependencies.inspectCandidate = inspections;
  f.store.put("runtime_release", { ...first, source: { ...first.source, verification: undefined } });
  await expect(f.manager.rollback("owner", f.connection.id, first.id)).rejects.toThrow("发行者身份尚未验证");
  expect(inspections).not.toHaveBeenCalled(); expect(f.manager.catalog("owner", f.connection.id).selection).toEqual(selection);
});

it("历史回退检查占用同一busy锁，不递归调用公开inspect也不允许并发切换", async () => {
  const f = await fixture(), first = await f.activate(), second = await f.activate("fixture-v2");
  let release!: () => void, entered!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
  f.dependencies.inspectCandidate = async (_c, r) => { entered(); await waiting; return probe(r); };
  const rollback = f.manager.rollback("owner", f.connection.id, first.id);
  await started;
  await expect(f.manager.rollback("owner", f.connection.id, first.id)).rejects.toThrow("正在检查或切换");
  await expect(f.manager.activate("owner", f.connection.id, second.id)).rejects.toThrow("正在检查或切换");
  release();
  await expect(rollback).resolves.toMatchObject({ stable: runtimeReference(first) });
});

it("历史检查期间新增unknown或移除历史资格均阻止最终切换，不预先改当前stable", async () => {
  for (const issue of ["new-unknown", "history-removed"] as const) {
    const f = await fixture(), first = await f.activate(); await f.activate("fixture-v2");
    const selected = f.manager.catalog("owner", f.connection.id).selection!;
    f.dependencies.inspectCandidate = async (_c, r) => {
      if (issue === "new-unknown") f.store.put("run", { id: randomUUID(), connectionId: f.connection.id, state: "unknown" });
      else f.store.put("runtime_selection", { ...selected, history: [] });
      return probe(r);
    };
    await expect(f.manager.rollback("owner", f.connection.id, first.id)).rejects.toThrow(issue === "new-unknown" ? "待核实" : "曾启用的准确版本");
    expect(f.manager.reference(f.connection.id)).toEqual(selected.stable);
  }
});
