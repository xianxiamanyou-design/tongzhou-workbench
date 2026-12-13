import { afterEach, expect, it } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../apps/server/src/engine.js";
import { Auth } from "../apps/server/src/auth.js";
import { Collab } from "../apps/server/src/collab.js";
import { Connections } from "../apps/server/src/connections.js";
import { configureRuntimeIntegration, runtimeIdentityChange } from "../apps/server/src/runtime-integration.js";
import { runtimeReference } from "../apps/server/src/runtime-releases.js";
import { assertRuntimeAcceptanceAccess } from "../apps/server/src/runtime-acceptance.js";
import type { AgentConnection, Run } from "../packages/contracts/src/index.js";
import type { RuntimeIdentity } from "../packages/contracts/src/plugins.js";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });
const identity: RuntimeIdentity = { deviceId: "local-mac", platform: "darwin", arch: "arm64", upstreamVersion: "fixture-v1",
  binaryHash: hash("fixture-only-binary"), runtimeFingerprint: hash("fixture-only-runtime"), policyHash: hash("fixture-only-policy") };
async function fixture(simulated = true, serviceMode: "local" | "friends" = "local", wrongContentAt?: "develop" | "revise") {
  const root = await mkdtemp(join(tmpdir(), "tongzhou-candidate-flow-"));
  const engine = new Engine(root, () => ({
    async start(ctx) {
      if (ctx.role !== "review") await ctx.tool({ action: "write", path: "document.md",
        content: "同舟候选运行时文稿验收\n版本冻结验证" + (ctx.role === "revise" ? "\n候选修订验证完成" : "") +
          (ctx.role === wrongContentAt ? "。" : "") });
      else await ctx.tool({ action: "read", path: "document.md" });
      return { output: "合成受控文稿样本，无模型调用", stopped: false };
    }, async cancel() {}, close() {},
  }), simulated, serviceMode, "darwin", "arm64");
  cleanups.push(async () => { await engine.shutdown(); await rm(root, { recursive: true, force: true }); });
  const auth = new Auth(engine.store), actor = auth.bootstrap(auth.prepareBootstrap()!, "候选测试", "test-only-password").user.id;
  const collab = new Collab(engine, auth), connections = new Connections(engine, collab);
  const c: AgentConnection = { id: "agent-connection-codex", agent: "codex", ownerId: actor, deviceId: "local-mac",
    quotaGroup: "gpt-subscription", createdAt: new Date().toISOString(), state: "enabled", configVersion: 1, health: "ready",
    defaultModel: "fixture-model", models: [{ id: "fixture-model", name: "Fixture" }], projectIds: [],
    info: { id: "codex", name: "Codex fixture", model: "fixture-model", provider: "fixture", version: "fixture-v1",
      available: true, protocol: true, quotaGroup: "gpt-subscription", detail: "合成测试",
      capabilities: { tools: true, cancel: true, reconcile: false } } };
  engine.store.put("agent_connection", c);
  let observed = identity, reads = 0, unreadable = false;
  const publisherReads: boolean[] = [];
  const service = configureRuntimeIntegration(engine, connections, {
    identityReader: async (_c, _expected, verifyPublisher = false) => { reads++; publisherReads.push(verifyPublisher); if (unreadable) throw Error("合成文件不可读"); return { identity: observed,
      source: { url: "https://github.com/openai/codex/releases/tag/fixture-only", publisherId: "openai", verification: {
        method: "publisher-signature", receiptHash: hash("fixture-signature-only"), verifiedAt: new Date().toISOString() } }, detail: "测试来源注入，无 CLI" }; },
    inspectCandidate: async (_c, r) => {
      const id = randomUUID();
      engine.store.put("runtime_candidate_probe", { id, connectionId: c.id, releaseId: r.id, identity: r.identity,
        models: c.models, createdAt: new Date().toISOString() });
      return { identity: r.identity, model: null, state: "passed", simulated: false, detail: "合成兼容检查",
        checks: ["runtime.identity", "protocol.handshake", "model.catalog", "files.controlled"].map(id => ({ id: id as any,
          provider: id === "files.controlled" ? "platform" : "native", status: "supported", detail: "fixture" })),
        records: [{ kind: "inspection", id, hash: hash("fixture-inspection") }] };
    },
  });
  const candidate = async () => { const r = await service.prepare(actor, c.id, { upstreamVersion: "installed" });
    await service.inspect(actor, c.id, r.id); return r; };
  const finish = async (requestId: string) => {
    const run = collab.confirmRequest(requestId, actor);
    const until = Date.now() + 4000;
    while (["queued", "running", "waiting_approval", "stopping"].includes(engine.store.get<Run>("run", run.id).state)) {
      if (Date.now() > until) throw Error("合成候选验收等待超时");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    return engine.store.get<Run>("run", run.id);
  };
  return { root, engine, collab, connections, actor, c, service, candidate, finish,
    replace: () => { observed = { ...identity, binaryHash: hash("externally-replaced") }; },
    observe: (next: RuntimeIdentity) => { observed = next; },
    unreadable: () => { unreadable = true; }, reads: () => reads, publisherReads };
}

it("installed准备只在正式descriptor核对一次来源，不重复挂载来源镜像", async () => {
  const f = await fixture(); await f.service.prepare(f.actor, f.c.id, { upstreamVersion: "installed" });
  expect(f.publisherReads).toEqual([false, true]);
  expect(f.engine.store.all("run")).toHaveLength(0);
});

it("候选生成→修订→准确审阅逐次主人确认；模拟完成不能启用或伪装真实验收", async () => {
  const f = await fixture(), r = await f.candidate(), original = f.engine.store.get("agent_connection", f.c.id);
  const first = await f.service.prepareAcceptance(f.actor, f.c.id, r.id, { model: "fixture-model" });
  expect(first.request.state).toBe("pending"); expect(f.engine.store.all("run")).toHaveLength(0);
  expect(first.preview.connection.runtimeRef?.releaseId).toBe(r.id);
  expect(f.engine.store.get("agent_connection", f.c.id)).toEqual(original);
  expect(() => f.service.nextAcceptance(f.actor, first.suite.id, { step: "revise" })).toThrow("确认");
  const develop = await f.finish(first.request.id); expect(develop.state).toBe("succeeded");
  const revised = f.service.nextAcceptance(f.actor, first.suite.id, { step: "revise" });
  // The literal expected body is separated from explanatory punctuation, and
  // the prior generation goal cannot be mistaken for the revision's line count.
  expect(revised.request.data.feedback?.match(/```text\n([\s\S]*?)\n```/)?.[1])
    .toBe("同舟候选运行时文稿验收\n版本冻结验证\n候选修订验证完成");
  expect(revised.request.data.feedback).toContain("修订后应恰好有三行");
  const revise = await f.finish(revised.request.id); expect(revise.inputVersionId).toBe(develop.outputVersionId);
  const reviewing = f.service.nextAcceptance(f.actor, first.suite.id, { step: "review" });
  const review = await f.finish(reviewing.request.id); expect(review.inputVersionId).toBe(revise.outputVersionId);
  const evidence = await f.service.verify(f.actor, f.c.id, r.id, { model: "fixture-model" });
  expect(evidence.state).toBe("passed"); expect(evidence.simulated).toBe(true); expect(evidence.records).toHaveLength(3);
  await expect(f.service.activate(f.actor, f.c.id, r.id)).rejects.toThrow("真实验收");
  expect(f.engine.store.all("runtime_selection")).toHaveLength(0);
});

it.each(["develop", "revise"] as const)("%s执行成功但正文多句号，不准备下一任务或修改原证据", async role => {
  const f = await fixture(true, "local", role), r = await f.candidate();
  const first = await f.service.prepareAcceptance(f.actor, f.c.id, r.id, { model: "fixture-model" });
  let done = await f.finish(first.request.id);
  if (role === "revise") {
    const next = f.service.nextAcceptance(f.actor, first.suite.id, { step: "revise" });
    done = await f.finish(next.request.id);
  }
  expect(done.state).toBe("succeeded");
  const versions = f.engine.store.all("version"), runs = f.engine.store.all("run"), requests = f.engine.store.all("execution_request");
  const suite = f.engine.store.get("runtime_acceptance", first.suite.id);
  expect(() => f.service.nextAcceptance(f.actor, first.suite.id, { step: role === "develop" ? "revise" : "review" }))
    .toThrow("未满足固定文稿样本");
  expect(f.engine.store.all("version")).toEqual(versions);
  expect(f.engine.store.all("run")).toEqual(runs);
  expect(f.engine.store.all("execution_request")).toEqual(requests);
  expect(f.engine.store.get("runtime_acceptance", first.suite.id)).toEqual(suite);
  expect(f.engine.store.all("runtime_selection")).toHaveLength(0);
});

it("候选别名只允许登记的固定私有文稿，拒绝外部任务、旧配置、未知运行切换及恢复旧探针", async () => {
  const f = await fixture(), r = await f.candidate(), first = await f.service.prepareAcceptance(f.actor, f.c.id, r.id, { model: "fixture-model" });
  const alias = f.engine.store.get<AgentConnection>("agent_connection", first.suite.candidateConnectionId);
  const task = f.engine.store.get<any>("task", first.suite.taskId);
  expect(() => assertRuntimeAcceptanceAccess(f.engine.store, alias, { ...task, goal: "其他任务" }, first.request.data.requestId)).toThrow("私有文稿");
  expect(() => assertRuntimeAcceptanceAccess(f.engine.store, alias, task, randomUUID())).toThrow("私有文稿");
  f.engine.store.put("run", { id: randomUUID(), connectionId: alias.id, state: "unknown" });
  await expect(f.service.activate(f.actor, f.c.id, r.id)).rejects.toThrow("待核实");
  f.engine.store.put("agent_connection", { ...f.c, configVersion: 2 });
  expect(() => f.collab.confirmRequest(first.request.id, f.actor)).toThrow("旧配置");
  const probe: any = f.engine.store.all("runtime_candidate_probe")[0];
  f.engine.store.put("runtime_candidate_probe", { ...probe, invalidatedAt: new Date().toISOString() });
  await expect(f.service.prepareAcceptance(f.actor, f.c.id, r.id, { model: "fixture-model" })).rejects.toThrow("恢复后失效");
});

it("legacy 接入检查冻结实际身份，外部覆盖在模型前撤销预览与 Goal 许可且保留成果", async () => {
  const f = await fixture(false);
  await f.service.recordChecked(f.actor, f.c.id);
  const checked = f.engine.store.get<AgentConnection>("agent_connection", f.c.id);
  f.engine.store.put("execution_request", { id: randomUUID(), connectionId: f.c.id, state: "pending" });
  const goalId = randomUUID();
  f.engine.store.put("work_goal", { id: goalId, state: "active", developer: { connectionId: f.c.id } });
  f.engine.store.put("goal_grant", { id: randomUUID(), goalId });
  f.engine.store.put("version", { id: randomUUID(), body: "最新项目成果" });
  f.replace();
  await expect(f.engine.runtimeSupport!.assert({ connectionId: f.c.id, runtimeIdentity: checked.runtimeIdentity } as Run)).rejects.toThrow("已变化");
  expect(f.engine.store.get<AgentConnection>("agent_connection", f.c.id)).toMatchObject({ configVersion: checked.configVersion! + 1, health: "unchecked" });
  expect(f.engine.store.all<any>("execution_request")[0].state).toBe("expired");
  expect(f.engine.store.get<any>("work_goal", goalId).state).toBe("paused");
  expect(f.engine.store.all<any>("goal_grant")[0].revokedAt).toBeTruthy();
  expect(f.engine.store.all<any>("version")[0].body).toBe("最新项目成果");
});

it("共享服务只读目录，不允许候选检查借用主机身份或运行时", async () => {
  const f = await fixture(true, "friends");
  expect(f.service.catalog(f.actor, f.c.id).plugins).toHaveLength(9);
  await expect(f.candidate()).rejects.toMatchObject({ statusCode: 403 });
  await expect(f.service.recordChecked(f.actor, f.c.id)).rejects.toMatchObject({ statusCode: 403 });
  expect(f.engine.store.all("runtime_release")).toHaveLength(0);
});

it("启动只读核对已冻结身份；未改变时不写基线、协议记录或自动授予许可", async () => {
  const f = await fixture(false); await f.service.recordChecked(f.actor, f.c.id);
  const before = f.engine.store.all("agent_connection"), checks = f.engine.store.all("runtime_evidence");
  expect(await f.service.startupCheck()).toEqual({ checked: 1, unchanged: 1, invalidated: [] });
  expect(f.engine.store.all("agent_connection")).toEqual(before);
  expect(f.engine.store.all("runtime_evidence")).toEqual(checks);
  expect(f.engine.store.all("run")).toHaveLength(0);
});

it("启动变化使准确选择待重检，并撤销旧预览与 Goal 许可；旧证据及成果不被重写", async () => {
  const f = await fixture(false); await f.service.recordChecked(f.actor, f.c.id);
  const r = await f.candidate(), at = new Date().toISOString();
  f.engine.store.put("runtime_selection", { id: `runtime-selection:${f.c.id}`, ownerId: f.actor, connectionId: f.c.id,
    stable: runtimeReference(r), history: [], state: "active", generation: 1, selectedAt: at });
  const c = f.engine.store.get<AgentConnection>("agent_connection", f.c.id);
  f.engine.store.put("agent_connection", { ...c, runtimeRef: runtimeReference(r) });
  f.engine.store.put("execution_request", { id: randomUUID(), connectionId: c.id, state: "pending" });
  const goalId = randomUUID(); f.engine.store.put("work_goal", { id: goalId, state: "active", developer: { connectionId: c.id } });
  f.engine.store.put("goal_grant", { id: randomUUID(), goalId });
  const evidence = f.engine.store.all("runtime_evidence");
  f.engine.store.put("version", { id: randomUUID(), body: "既有成果" }); f.replace();
  expect((await f.service.startupCheck()).invalidated.map(c => c.connectionId)).toEqual([c.id]);
  expect(f.service.catalog(f.actor, c.id).selection?.state).toBe("needs-recheck");
  expect(f.engine.store.get<AgentConnection>("agent_connection", c.id)).toMatchObject({ health: "unchecked", runtimeIdentity: identity });
  expect(f.engine.store.get<AgentConnection>("agent_connection", c.id).recheckReason).toMatchObject({code:'runtime-changed',changedFields:['binaryHash']});
  expect(f.engine.store.all<any>("execution_request")[0].state).toBe("expired");
  expect(f.engine.store.get<any>("work_goal", goalId).state).toBe("paused");
  expect(f.engine.store.all<any>("goal_grant")[0].revokedAt).toBeTruthy();
  expect(f.engine.store.all("runtime_evidence")).toEqual(evidence);
  expect(f.engine.store.all<any>("version")[0].body).toBe("既有成果");
});

it("启动无法读取已有身份、ready缺基线都暂停，不采纳当前版本或调用协议检查", async () => {
  const f = await fixture(false);
  expect((await f.service.startupCheck()).invalidated).toHaveLength(1);
  expect(f.reads()).toBe(0);
  expect(f.engine.store.get<AgentConnection>("agent_connection", f.c.id)).toMatchObject({ health: "unchecked" });
  expect(f.engine.store.get<AgentConnection>("agent_connection", f.c.id).recheckReason?.code).toBe('baseline-missing');
  await f.service.recordChecked(f.actor, f.c.id); const baseline = f.engine.store.get<AgentConnection>("agent_connection", f.c.id).runtimeIdentity;
  expect(f.engine.store.get<AgentConnection>("agent_connection", f.c.id).recheckReason).toBeUndefined();
  f.unreadable();
  expect((await f.service.startupCheck()).invalidated).toHaveLength(1);
  expect(f.engine.store.get<AgentConnection>("agent_connection", f.c.id).runtimeIdentity).toEqual(baseline);
  expect(f.engine.store.get<AgentConnection>("agent_connection", f.c.id).recheckReason?.code).toBe('identity-unavailable');
  expect(f.engine.store.all("runtime_evidence")).toHaveLength(0);
});

it('repeated startup preserves an already blocked revision, but a second binary replacement invalidates it again', async () => {
  const f = await fixture(false); await f.service.recordChecked(f.actor, f.c.id);
  f.replace(); await f.service.startupCheck();
  const blocked = f.engine.store.get<AgentConnection>('agent_connection', f.c.id);
  expect(blocked.recheckReason?.observationHash).toMatch(/^[a-f0-9]{64}$/);
  const binding = {id:randomUUID(),connectionId:f.c.id,status:'ready'};
  f.engine.store.put('session_binding',binding);
  await f.service.startupCheck();
  const savedBinding = f.engine.store.get('session_binding',binding.id);
  await f.service.startupCheck();
  expect(f.engine.store.get('agent_connection', f.c.id)).toEqual(blocked);
  expect(f.engine.store.get('session_binding',binding.id)).toEqual(savedBinding);
  // No second increment does not mean that new stale authority is accepted.
  const request = {id:randomUUID(),connectionId:f.c.id,state:'pending'};
  f.engine.store.put('execution_request',request);
  await f.service.startupCheck();
  expect(f.engine.store.get<any>('execution_request',request.id).state).toBe('expired');
  expect(f.engine.store.get('agent_connection',f.c.id)).toEqual(blocked);
  f.observe({...identity,binaryHash:hash('second-replacement')});
  await f.service.startupCheck();
  const changed = f.engine.store.get<AgentConnection>('agent_connection',f.c.id);
  expect(changed.configVersion).toBe(blocked.configVersion!+1);
  expect(changed.recheckReason?.observationHash).not.toBe(blocked.recheckReason?.observationHash);
  expect(changed).toMatchObject({health:'unchecked',realTaskVerified:false,runtimeIdentity:identity});
  expect(f.engine.store.all('run')).toHaveLength(0);
});

it('repeated unreadable-runtime diagnosis stays blocked without repeatedly changing configuration', async () => {
  const f = await fixture(false); await f.service.recordChecked(f.actor, f.c.id);
  f.unreadable(); await f.service.startupCheck();
  const blocked = f.engine.store.get<AgentConnection>('agent_connection',f.c.id);
  await f.service.startupCheck();
  expect(f.engine.store.get('agent_connection',f.c.id)).toEqual(blocked);
  expect(blocked).toMatchObject({health:'unchecked',realTaskVerified:false,recheckReason:{code:'identity-unavailable'}});
});

it('accurately distinguishes policy and device changes without guessing login or network state',()=>{
  expect(runtimeIdentityChange(identity,identity)).toBeUndefined();
  expect(runtimeIdentityChange(identity,{...identity,policyHash:hash('new-permission-policy')})).toMatchObject({code:'policy-changed',changedFields:['policyHash']});
  expect(runtimeIdentityChange(identity,{...identity,deviceId:'other-device',policyHash:hash('new-policy')})).toMatchObject({code:'device-changed',changedFields:['deviceId','policyHash']});
});

it("启动跳过模拟、friends及已配对设备，设备身份继续由执行设备复核", async () => {
  for (const [simulated, profile] of [[true, "local"], [false, "friends"]] as const) {
    const f = await fixture(simulated, profile);
    expect(await f.service.startupCheck()).toEqual({ checked: 0, unchanged: 0, invalidated: [] }); expect(f.reads()).toBe(0);
  }
  const f = await fixture(false);
  f.engine.store.put("agent_connection", { ...f.c, deviceId: "paired-device", deviceLocalConnectionId: "device-codex", runtimeIdentity: identity });
  expect(await f.service.startupCheck()).toEqual({ checked: 0, unchanged: 0, invalidated: [] }); expect(f.reads()).toBe(0);
});

it("反复接入检查不借缺准确tuple的历史成功记录重新点亮真实任务与事件", async () => {
  const f = await fixture(false), oldRun = { id: randomUUID(), connectionId: f.c.id, agent: f.c.agent,
    simulated: false, state: "succeeded", model: f.c.defaultModel, confirmedById: f.actor, output: "不可更改的旧正文" };
  f.engine.store.put("run", oldRun);
  for (let i = 0; i < 2; i++) {
    const c = f.engine.store.get<AgentConnection>("agent_connection", f.c.id);
    // Reproduce the legacy check's broad historical-success display assignment.
    f.engine.store.put("agent_connection", { ...c, realTaskVerified: true,
      capabilityReport: { installation: "supported", authentication: "supported", modelCatalog: "supported", controlledTools: "supported",
        start: "supported", events: "supported", stop: "unknown", reconcile: "unknown" } });
    await f.service.recordChecked(f.actor, f.c.id);
    expect(f.engine.store.get<AgentConnection>("agent_connection", f.c.id)).toMatchObject({ realTaskVerified: false,
      capabilityReport: { start: "unknown", events: "unknown", controlledTools: "supported" } });
  }
  expect(f.engine.store.get("run", oldRun.id)).toEqual(oldRun);
});

it("仅合成的非模拟成功准确identity/ref/model记录允许真实任务显示，模拟和实际模型不同均不借用", async () => {
  const f = await fixture(false); await f.service.recordChecked(f.actor, f.c.id);
  const run = { id: randomUUID(), connectionId: f.c.id, agent: f.c.agent, simulated: false, state: "succeeded",
    model: f.c.defaultModel, actualModel: f.c.defaultModel, confirmedById: f.actor, runtimeIdentity: identity };
  f.engine.store.put("run", { ...run, simulated: true });
  await f.service.recordChecked(f.actor, f.c.id);
  expect(f.engine.store.get<AgentConnection>("agent_connection", f.c.id).realTaskVerified).toBe(false);
  f.engine.store.put("run", { ...run, actualModel: "different-reported-model" });
  await f.service.recordChecked(f.actor, f.c.id);
  expect(f.engine.store.get<AgentConnection>("agent_connection", f.c.id).realTaskVerified).toBe(false);
  f.engine.store.put("run", run);
  await f.service.recordChecked(f.actor, f.c.id);
  expect(f.engine.store.get<AgentConnection>("agent_connection", f.c.id)).toMatchObject({ realTaskVerified: true,
    capabilityReport: { start: "supported", events: "supported" } });
  expect(f.engine.store.all("runtime_selection")).toHaveLength(0);
});

it("切换准确引用、策略或默认模型后旧真实tuple不点亮；缺optional引用也不匹配", async () => {
  const f = await fixture(false); await f.service.recordChecked(f.actor, f.c.id);
  const r = await f.candidate(), ref = runtimeReference(r);
  const run = { id: randomUUID(), connectionId: f.c.id, agent: f.c.agent, simulated: false, state: "succeeded",
    model: f.c.defaultModel, confirmedById: f.actor, runtimeIdentity: identity, runtimeRef: ref };
  f.engine.store.put("run", run);
  const c = f.engine.store.get<AgentConnection>("agent_connection", f.c.id);
  for (const mismatch of [{ runtimeRef: undefined }, { runtimeRef: { ...ref, releaseId: randomUUID() } },
    { runtimeRef: ref, defaultModel: "other-requested-model" }]) {
    f.engine.store.put("agent_connection", { ...c, ...mismatch });
    await f.service.recordChecked(f.actor, f.c.id);
    expect(f.engine.store.get<AgentConnection>("agent_connection", f.c.id)).toMatchObject({ realTaskVerified: false,
      capabilityReport: { start: "unknown", events: "unknown" } });
  }
  f.engine.store.put("agent_connection", { ...c, runtimeRef: ref });
  f.engine.store.put("run", { ...run, runtimeIdentity: { ...identity, policyHash: hash("old-policy") } });
  await f.service.recordChecked(f.actor, f.c.id);
  expect(f.engine.store.get<AgentConnection>("agent_connection", f.c.id).realTaskVerified).toBe(false);
  f.engine.store.put("run", run); await f.service.recordChecked(f.actor, f.c.id);
  expect(f.engine.store.get<AgentConnection>("agent_connection", f.c.id).realTaskVerified).toBe(true);
});
