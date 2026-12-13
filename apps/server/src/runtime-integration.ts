import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { AgentConnection, AgentInfo, AgentProductStatus, ConnectionRecheckReason, ExecutionRequest, Run, Task } from "../../../packages/contracts/src/index.js";
import { runtimeIdentitySchema, runtimePrepareSchema, runtimeReferenceSchema, type CapabilityId, type RuntimeEvidence, type RuntimeIdentity, type RuntimeRelease } from "../../../packages/contracts/src/plugins.js";
import { bundledPlugins } from "../../worker/src/plugins.js";
import { inspectInstalledRuntime, type InstalledRuntime } from "../../worker/src/runtime-identity.js";
import { checkQoderCN } from "../../worker/src/qoder-process.js";
import { checkZCodeHost } from "../../worker/src/zcode-driver.js";
import { ZCODE_POLICY_VERSION } from "../../worker/src/zcode-policy.js";
import { ZCODE_CLI_HASH } from "../../worker/src/zcode-binary.js";
import { readNativeConnectionContinuity, connectionContinuityBinding } from "../../worker/src/native-connection-continuity.js";
import { qoderFingerprint, qoderSafetyReady } from "./qoder-access.js";
import { zcodeSafetyReady } from "./zcode-access.js";
import type { Engine } from "./engine.js";
import type { Connections } from "./connections.js";
import { createRuntimeReleaseManager, runtimeReference, type RuntimeProbeResult } from "./runtime-releases.js";
import { assertRuntimeAcceptanceAccess, createRuntimeAcceptance, type AcceptanceScope, type CandidateConnection,
  type RuntimeCandidateProbe, type RuntimeAcceptance } from "./runtime-acceptance.js";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const sameIdentity = (a: unknown, b: unknown) => JSON.stringify(runtimeIdentitySchema.parse(a)) === JSON.stringify(runtimeIdentitySchema.parse(b));
const identityFields = ["deviceId", "platform", "arch", "upstreamVersion", "binaryHash", "policyHash", "runtimeFingerprint"] as const;
/** Classification uses the observed identity only, never an inferred account or
 * network state. The former identity and its acceptance records are retained. */
export function runtimeIdentityChange(expected: RuntimeIdentity, current: RuntimeIdentity): ConnectionRecheckReason | undefined {
  const before = runtimeIdentitySchema.parse(expected), after = runtimeIdentitySchema.parse(current);
  const changedFields = identityFields.filter(field => before[field] !== after[field]);
  if (!changedFields.length) return;
  const deviceChanged = changedFields.some(field => ["deviceId", "platform", "arch"].includes(field));
  const runtimeChanged = changedFields.some(field => ["upstreamVersion", "binaryHash"].includes(field));
  const code = deviceChanged ? "device-changed" : runtimeChanged ? "runtime-changed"
    : changedFields.includes("policyHash") ? "policy-changed" : "runtime-changed";
  const detail = code === "device-changed" ? "所属设备、系统或架构与原检查不同，请在对应电脑重新检查"
    : code === "policy-changed" ? "执行或权限规则已更新，原通过记录保留为历史；需要检查当前版本"
    : "Agent 程序或准确版本已改变，原通过记录保留为历史；需要检查当前版本";
  return { code, detail, changedFields, checkedAt: new Date().toISOString(),
    observationHash: hash(JSON.stringify({ before, after })) };
}
const recheck = (code: ConnectionRecheckReason["code"], detail: string): ConnectionRecheckReason =>
  ({ code, detail, checkedAt: new Date().toISOString() });
const taskEvidenceReport = (c: AgentConnection, verified: boolean): NonNullable<AgentConnection["capabilityReport"]> => ({
  installation: "unknown", authentication: "unknown", modelCatalog: "unknown", controlledTools: "unknown",
  stop: "unknown", reconcile: "unknown", ...c.capabilityReport,
  start: verified ? "supported" : "unknown", events: verified ? "supported" : "unknown",
});
const fail = (detail: string): never => { throw Object.assign(Error(detail), { statusCode: 409, state: "blocked" }); };
const continuityScope = (c: AgentConnection) => JSON.stringify({
  binding: connectionContinuityBinding(c), declaration: c.nativeContinuity, state: c.state,
  identity: c.runtimeIdentity, runtimeRef: c.runtimeRef, deviceLocalConnectionId: c.deviceLocalConnectionId,
  candidate: (c as CandidateConnection).runtimeAcceptanceId, removal: (c as any).removal,
});
export interface RuntimeIntegrationOptions {
  identityReader?: (connection: AgentConnection, expected?: RuntimeIdentity, verifyPublisher?: boolean) => Promise<InstalledRuntime>;
  inspectCandidate?: (connection: AgentConnection, release: RuntimeRelease) => Promise<RuntimeProbeResult>;
}

/** Binds reviewed adapters to existing Engine permissions; no web-supplied executable. */
export function configureRuntimeIntegration(engine: Engine, connections: Connections, options: RuntimeIntegrationOptions = {}) {
  const { store } = engine;
  const identityReader = options.identityReader ?? ((c, expected, verifyPublisher = false) => inspectInstalledRuntime(c, engine.root,
    { platform: engine.hostPlatform, arch: engine.hostArch, expected, verifyPublisher }));
  const host = (c: AgentConnection) => {
    if (c.deviceLocalConnectionId) fail("设备候选接入须在所属设备适配，主机不能借用身份或凭据");
    if (engine.serviceMode !== "local") throw Object.assign(Error("共享服务只提供目录元数据，不检查或执行主机 Agent"), { statusCode: 403 });
    engine.assertNativeHostConnection(c);
  };
  const invalidate = (connection: AgentConnection, reason: string, switching?: { ref: ReturnType<typeof runtimeReference>; identity: RuntimeIdentity },
    diagnosis: ConnectionRecheckReason = recheck("runtime-changed", reason)) => {
    const c = store.get<AgentConnection>("agent_connection", connection.id), at = new Date().toISOString();
    const observationHash = diagnosis.observationHash ?? hash(JSON.stringify({
      code: diagnosis.code, detail: diagnosis.detail, fields: diagnosis.changedFields,
      expected: c.runtimeIdentity, selected: c.runtimeRef,
    }));
    // Re-observing the same blocked installation after a restart does not
    // constitute another configuration change. Still revoke any newly created
    // dependent authority below; the marker itself never establishes readiness.
    const alreadyBlocked = !switching && c.health === "unchecked" && c.realTaskVerified === false &&
      !c.deviceGrant && c.capabilityReport?.start === "unknown" && c.capabilityReport.events === "unknown" &&
      c.recheckReason?.observationHash === observationHash;
    if (!alreadyBlocked) store.put("agent_connection", { ...c, configVersion: (c.configVersion ?? 1) + 1,
      ...(switching ? { runtimeRef: switching.ref, runtimeIdentity: switching.identity } : { health: "unchecked" as const, realTaskVerified: false }),
      recheckReason: switching ? undefined : { ...diagnosis, observationHash },
      realTaskVerified: false, capabilityReport: taskEvidenceReport(c, false), deviceGrant: undefined });
    const aliases = new Set(store.all<RuntimeAcceptance>("runtime_acceptance").filter(s => s.connectionId === c.id).map(s => s.candidateConnectionId));
    for (const request of store.all<any>("execution_request"))
      if ((request.connectionId === c.id || aliases.has(request.connectionId)) && request.state === "pending")
        store.put("execution_request", { ...request, state: "expired", closeReason: reason });
    for (const binding of store.all<any>("session_binding")) if ((binding.connectionId === c.id || aliases.has(binding.connectionId)) &&
      (binding.status !== "needs_recheck" || binding.failureReason !== reason))
      store.put("session_binding", { ...binding, status: "needs_recheck", failureReason: reason, updatedAt: at });
    for (const goal of store.all<any>("work_goal").filter(g => g.developer?.connectionId === c.id || g.reviewer?.connectionId === c.id)) {
      if (goal.state !== "paused" || !goal.pauseRequested || goal.reason !== reason)
        store.put("work_goal", { ...goal, state: "paused", pauseRequested: true, reason });
      for (const grant of store.all<any>("goal_grant")) if (grant.goalId === goal.id && !grant.revokedAt)
        store.put("goal_grant", { ...grant, revokedAt: at });
    }
    for (const suite of store.all<RuntimeAcceptance>("runtime_acceptance").filter(s => s.connectionId === c.id && s.state === "active")) {
      store.put("runtime_acceptance", { ...suite, state: "closed" });
      const candidate = store.get<AgentConnection>("agent_connection", suite.candidateConnectionId);
      store.put("agent_connection", { ...candidate, state: "disabled", health: "unchecked", deviceGrant: undefined });
    }
    for (const probe of store.all<RuntimeCandidateProbe>("runtime_candidate_probe").filter(p => p.connectionId === c.id && !p.invalidatedAt))
      store.put("runtime_candidate_probe", { ...probe, invalidatedAt: at });
    engine.bus.emit("authorization-changed");
  };
  let acceptance: ReturnType<typeof createRuntimeAcceptance>;
  const independentProbe = async (c: AgentConnection, r: RuntimeRelease): Promise<RuntimeProbeResult> => {
    host(c);
    if (options.inspectCandidate) return options.inspectCandidate(c, r);
    if (engine.simulated) return { identity: r.identity, model: null, state: "blocked", simulated: true,
      checks: [], records: [], detail: "模拟服务不会启动真实 Agent 或伪造通过记录" };
    const observed = await identityReader(c, r.identity);
    if (!sameIdentity(observed.identity, r.identity))
      fail("目标版本的程序或策略不一致；未打开 Agent 会话或启动 Host，请先恢复准确版本再检查");
    const tmp = join(engine.root, "tmp"); await mkdir(tmp, { recursive: true, mode: 0o700 });
    const cwd = await mkdtemp(join(tmp, "runtime-candidate-"));
    try {
      let info: AgentInfo, models: NonNullable<AgentConnection["models"]>, controlled: boolean,
        verificationFingerprint: string | undefined, report: AgentProductStatus | undefined;
      if (c.agent === "qoder-cn") {
        report = await checkQoderCN(engine.root, c.defaultModel); models = report.modelOptions ?? [];
        controlled = qoderSafetyReady(report, false); verificationFingerprint = qoderFingerprint(report);
        info = { id: c.agent, name: "Qoder CN", version: report.version ?? "未知", model: report.sessionModel ?? "未知",
          provider: "Qoder CN", available: report.installed, protocol: report.protocolChecked,
          detail: report.detail, quotaGroup: c.quotaGroup, capabilities: { tools: controlled, cancel: false, reconcile: false } };
      } else if (c.agent === "zcode") {
        const result = await checkZCodeHost(engine.root); info = result.info; models = result.models;
        controlled = true; verificationFingerprint = result.fingerprint;
        report = { id: "zcode", name: "ZCode", installed: true, authenticated: true,
          protocolChecked: true, modelCatalogChecked: true, realTaskVerified: false,
          models: models.map(m => m.id), modelOptions: models, executable: false,
          nextStep: "候选文稿生成、修订、审阅须逐次由所有者确认", simulated: false,
          version: r.upstreamVersion, detail: info.detail, adapterVersion: "managed-host-v1",
          binaryFingerprint: result.fingerprint, toolPolicyVersion: ZCODE_POLICY_VERSION,
          isolation: { runtime: "verified", requested: ["independent-candidate-host", "restricted-tools"], detail: "独立候选 Host，无正文空会话",
            evidence: { kind: "local-host-deployment", digest: result.fingerprint, checkedAt: new Date().toISOString() } },
          checkedAt: new Date().toISOString() };
      } else {
        const services = await bundledPlugins.initialize(c.agent, { root: engine.root, platform: engine.hostPlatform, connection: c });
        const driver = services.driver!;
        info = await driver.inspect(cwd); models = (await driver.models(cwd)).models;
        const prepared = await driver.prepare(cwd, c.defaultModel ?? models[0]?.id);
        controlled = prepared.controlledTools; verificationFingerprint = prepared.verificationFingerprint;
      }
      const state = info.available && info.protocol && controlled && models.length ? "passed" : "blocked";
      if (c.agent === 'deepseek-harness' && JSON.stringify(store.get<AgentConnection>('agent_connection',c.id)) !== JSON.stringify(c))
        fail('DSH 配置在候选检查期间已改变，保留新设置；旧检查不写入新连接');
      const record: RuntimeCandidateProbe = { id: randomUUID(), connectionId: c.id, releaseId: r.id,
        identity: observed.identity, models, verificationFingerprint, info, report, createdAt: new Date().toISOString() };
      store.put("runtime_candidate_probe", record);
      return { identity: observed.identity, model: null, state, simulated: false,
        checks: [
          { id: "runtime.identity", provider: "native", status: "supported", detail: "当前程序与执行策略摘要" },
          { id: "protocol.handshake", provider: "native", status: info.protocol ? "supported" : "unknown", detail: "独立无正文协议检查" },
          ...(c.agent === 'deepseek-harness' ? [] : [{ id: "model.catalog" as const, provider: "native" as const,
            status: models.length ? "supported" as const : "unknown" as const, detail: "候选独立模型目录" }]),
          { id: "files.controlled", provider: "platform", status: controlled ? "supported" : "unknown", detail: "受控工具与原生工具关闭策略核对" },
        ], records: [{ kind: "inspection", id: record.id, hash: hash(JSON.stringify(record)) }],
        detail: state === "passed" ? "独立兼容检查通过；没有发送任务正文，不继承稳定版真实任务通过记录" : "候选检查未完成，稳定连接保持原样" };
    } finally { await rm(cwd, { recursive: true, force: true }); }
  };
  const releases = createRuntimeReleaseManager({ store, ownerConnection: (actor, id) => connections.get(id, actor),
    candidateDescriptor: async (c, input) => {
      host(c);
      if (engine.simulated && !options.identityReader) fail("模拟服务没有真实安装身份，不伪造候选来源");
      const current = await identityReader(c, undefined, true);
      if (current.identity.upstreamVersion !== input.upstreamVersion) fail(`实际安装版本为 ${current.identity.upstreamVersion}，不会安装其他版本`);
      return { identity: current.identity, upstreamVersion: current.identity.upstreamVersion,
        digest: current.identity.binaryHash, source: current.source, license: bundledPlugins.byAgent(c.agent).manifest.license,
        changeKind: "execution" };
    },
    observe: async (c, r) => { host(c); return (await identityReader(c, r.identity)).identity; },
    inspectCandidate: independentProbe,
    verifyCandidate: async (c, r, model) => { host(c); return acceptance.evidence(c, r, model); },
    onSwitch: (c, ref, _previous, mode) => {
      // The manager has already checked immutable acceptance records, fresh
      // identity and idle state. Bind that exact probe to the original entry;
      // retaining an old product fingerprint would make its legacy gate reject
      // the newly accepted runtime (or display an obsolete capability report).
      const r = store.get<RuntimeRelease>("runtime_release", ref.releaseId);
      const probe = store.all<RuntimeCandidateProbe>("runtime_candidate_probe")
        .filter(p => p.connectionId === c.id && p.releaseId === r.id).at(-1);
      if (!probe || probe.invalidatedAt || !sameIdentity(probe.identity, r.identity))
        return fail(mode === "rollback" ? "历史版本缺少当前有效检查；请重新准备并检查，未恢复旧执行许可"
          : "当前候选检查已失效，请重新检查；原连接和稳定版本保持");
      const history = store.all<RuntimeEvidence>("runtime_evidence")
        .filter(e => e.connectionId === c.id && e.releaseId === r.id);
      const inspection = history.filter(e => e.kind !== "acceptance").at(-1);
      const evidence = history.filter(e => e.kind === "acceptance").at(-1);
      if (!inspection || inspection.state !== "passed" || inspection.simulated ||
        !sameIdentity(inspection.identity, r.identity) || !inspection.records.some(record =>
          record.kind === "inspection" && record.id === probe.id && record.hash === hash(JSON.stringify(probe))))
        fail("候选检查内容或指纹已改变，不能绑定旧检查；原连接保持");
      if (!c.defaultModel || !probe.models.some(m => m.id === c.defaultModel) ||
        !evidence || evidence.state !== "passed" || evidence.simulated ||
        !sameIdentity(evidence.identity, r.identity) || evidence.model !== c.defaultModel ||
        !evidence.checks.some(check => check.id === "task.document" && check.status === "supported"))
        return fail("原选定模型没有此候选的准确真实文稿验收；不会自动切换模型、账号或订阅");
      const report = probe.report;
      if (c.agent === "qoder-cn" && (!qoderSafetyReady(report, false) ||
          probe.verificationFingerprint !== qoderFingerprint(report!) || report!.binaryFingerprint !== r.identity.binaryHash ||
          !report!.modelOptions?.some(m => m.id === c.defaultModel)))
        fail("Qoder 当前候选权限或模型证据不匹配，未恢复旧许可");
      if (c.agent === "zcode" && (!zcodeSafetyReady(report, false) ||
          probe.verificationFingerprint !== report!.binaryFingerprint ||
          r.identity.binaryHash !== hash(JSON.stringify({ upstream: ZCODE_CLI_HASH, deployment: probe.verificationFingerprint })) ||
          !report!.modelOptions?.some(m => m.id === c.defaultModel)))
        fail("ZCode 当前候选部署或模型证据不匹配，未恢复旧许可");
      const status = (id: CapabilityId) => evidence.checks.find(check => check.id === id)?.status ?? "unknown";
      const capabilityReport: NonNullable<AgentConnection["capabilityReport"]> = {
        installation: status("runtime.identity"), authentication: "supported", modelCatalog: status("model.catalog"),
        controlledTools: status("files.controlled"), start: "supported", events: "supported",
        stop: status("run.stop"), reconcile: status("run.reconcile"),
      };
      // Invalidates old previews, grants, Goals and probe reuse first, inside
      // the manager's transaction. Historical runs/evidence remain unchanged.
      invalidate(c, "运行时已切换；旧预览失效，持续目标暂停并需重新确认", { ref, identity: r.identity });
      const saved = connections.get(c.id, c.ownerId);
      // Fresh, exact managed acceptance supersedes metadata continuity. Keep
      // its old declaration for audit, but do not require an unmanaged receipt
      // on the newly accepted managed path. Failed/simulated switches never get here.
      const retired = saved.nativeContinuity?.kind === 'audited-source-continuity-v2' ? saved.nativeContinuity : undefined;
      if (retired) store.put("native_continuity_retirement", {
        id: `native-continuity:${hash(JSON.stringify([c.id, retired.reviewHash, r.id]))}`,
        connectionId: c.id, ownerId: c.ownerId, previous: retired, replacement: ref,
        acceptanceEvidenceId: evidence.id, reason: "exact-managed-acceptance", recordedAt: new Date().toISOString(),
      });
      const checkedInfo = probe.info ?? saved.info;
      store.put("agent_connection", { ...saved, models: structuredClone(probe.models),
        nativeContinuity: retired ? undefined : saved.nativeContinuity,
        verificationFingerprint: probe.verificationFingerprint, health: "ready", realTaskVerified: true,
        ...(c.agent === "qoder-cn" || c.agent === "zcode" || c.agent === "deepseek-harness" ? { releaseState: "ready" as const } : {}),
        capabilityReport, ...(checkedInfo ? { info: { ...checkedInfo, model: c.defaultModel,
          checkedAt: evidence.checkedAt, capabilities: { tools: capabilityReport.controlledTools === "supported",
            cancel: capabilityReport.stop === "supported", reconcile: capabilityReport.reconcile === "supported" } } } : {}) });
      if (report) store.put("product_inspection", { ...structuredClone(report), executable: true, realTaskVerified: true,
        nextStep: "已验证原选定模型的准确文稿；审阅、代码、停止及其他模型仍按各自能力证据检查。" });
    },
    onReplacement: (c, reason) => invalidate(c, reason),
  });
  acceptance = createRuntimeAcceptance(engine, connections, releases);
  const capabilities = (run?: Run, scope?: AcceptanceScope): CapabilityId[] => {
    const caps: CapabilityId[] = ["runtime.identity", "files.controlled"];
    const role = run?.role ?? scope?.role, taskId = run?.taskId ?? scope?.taskId;
    const task = taskId ? store.get<Task>("task", taskId) : undefined;
    if (role === "review") caps.push("task.review");
    else if (role === "answer") caps.push("task.answer");
    else if (role === "plan") caps.push("work.plan");
    else if (task) caps.push(task.kind === "document" ? "task.document" : "task.code");
    if (scope?.allowTests) caps.push("tests.node");
    if (run?.goalId) caps.push("work.goal");
    if (run?.skillVersionIds?.length) caps.push("skill.text");
    if (run?.browserVerificationId) caps.push("browser.static", "browser.images");
    return caps;
  };
  const candidateScope = (c: CandidateConnection, run?: Run, scope?: AcceptanceScope) => {
    const s = scope ?? (run && { taskId: run.taskId, requestId: run.requestId, role: run.role });
    if (!s) fail("候选入口需要准确登记的验收步骤，不能用于普通任务");
    const suite = assertRuntimeAcceptanceAccess(store, c, store.get("task", s!.taskId), s!.requestId, s!);
    if (run && (run.goalId || run.browserVerificationId || run.skillVersionIds?.length || run.sessionBindingId))
      fail("候选文稿验收不能增加 Goal、浏览器、Skill 或会话权限");
    if (run) {
      const step = suite!.steps[run.role as "develop" | "revise" | "review"];
      const request = step?.requestId && store.get<ExecutionRequest>("execution_request", step.requestId);
      if (!request || run.executionRequestId !== request.id || request.state !== "started" || request.runId !== run.id ||
        run.confirmedById !== suite!.ownerId || run.requestedById !== suite!.ownerId ||
        run.model !== suite!.model || run.role !== request.role || run.inputVersionId !== step!.inputVersionId ||
        request.inputHash !== hash(run.input) || request.data.allowTests || request.data.useSkill ||
        request.data.sourceIds?.length || request.data.noteIds?.length || request.data.messageIds?.length ||
        request.data.skillVersionIds?.length || request.data.answerIds?.length || request.data.planVersionId)
        fail("候选运行缺少此步骤逐次主人确认的准确请求、输入或父版本，未继续调用模型或工具");
    }
  };
  engine.runtimeSupport = {
    snapshot(c, model, run, scope?: AcceptanceScope) {
      if ((c as CandidateConnection).runtimeAcceptanceId) { candidateScope(c as CandidateConnection, run, scope); return; }
      const ref = releases.snapshot(c.ownerId, c.id, { model, capabilities: capabilities(run, scope) });
      if (ref && (!c.runtimeRef || JSON.stringify(c.runtimeRef) !== JSON.stringify(ref))) fail("连接与稳定版本引用不一致，请重新检查");
      if (!ref && !engine.simulated && !c.deviceLocalConnectionId && !c.runtimeIdentity)
        fail("连接尚无本次接入检查的准确程序与策略身份，请重新检查");
    },
    async assert(run) {
      if (!run.connectionId) return;
      const c = store.get<AgentConnection>("agent_connection", run.connectionId);
      // Device runs carry their own inspected runtime and private local grant.
      // Recheck the current coordinator authority on every start/tool; never
      // replace missing device evidence with this server's Agent installation.
      if (c.deviceLocalConnectionId) {
        if ((c as CandidateConnection).runtimeAcceptanceId || !engine.deviceExecution)
          fail("设备任务通道尚未开放，不能借用主机的 Agent 身份或执行许可");
        await engine.deviceExecution!.prepare(run);
        return;
      }
      if ((c as CandidateConnection).runtimeAcceptanceId) {
        candidateScope(c as CandidateConnection, run);
        if (engine.simulated) return;
        const r = store.get<RuntimeRelease>("runtime_release", run.runtimeRef!.releaseId);
        const current = await identityReader(c, r.identity);
        if (!sameIdentity(current.identity, r.identity)) fail("候选程序或策略已改变，不能继续调用模型或工具");
      } else if (!engine.simulated) {
        if (run.runtimeRef) await releases.assertBinding(c.ownerId, c.id, run.runtimeRef,
          { model: run.model, capabilities: capabilities(run) });
        else {
          const captured = (run as Run & { runtimeIdentity?: RuntimeIdentity }).runtimeIdentity;
          if (!captured || !c.runtimeIdentity || !sameIdentity(captured, c.runtimeIdentity))
            fail("连接没有与此次预览一致的准确运行时身份，请重新检查接入后确认");
          const expected = runtimeIdentitySchema.parse(captured);
          const fresh = await identityReader(c, expected);
          if (!sameIdentity(fresh.identity, captured)) {
            invalidate(c, "外部运行时或执行策略已覆盖；旧预览失效，持续目标暂停并需重新检查", undefined,
              runtimeIdentityChange(expected, fresh.identity));
            fail("实际运行时或执行策略已变化，未继续调用模型或工具");
          }
          try { await readNativeConnectionContinuity(engine.root, c, fresh.identity); }
          catch {
            invalidate(c, "本次升级的兼容记录无法核对；原连接保留，需要修复维护记录", undefined,
              recheck("policy-changed", "升级兼容记录缺失、改变或不再对应当前连接，未继续调用模型或工具"));
            fail("升级兼容记录无法核对，未继续调用模型或工具");
          }
          const latest = store.get<AgentConnection>("agent_connection", c.id);
          if ((c.nativeContinuity?.kind === 'audited-source-continuity-v2' || latest.nativeContinuity?.kind === 'audited-source-continuity-v2') &&
              continuityScope(c) !== continuityScope(latest))
            fail("检查期间连接范围或兼容记录已变化，未继续调用模型或工具");
        }
      }
    },
    async runtime(run, c) {
      if (c?.deviceLocalConnectionId)
        fail("设备 Agent 必须经设备任务通道执行，不能退回服务主机运行");
      if (!c || engine.simulated) return engine.factory(run.agent, c);
      await engine.runtimeSupport!.assert(run);
      if (!run.runtimeRef) return engine.factory(run.agent, c);
      const services = await bundledPlugins.initialize(run.runtimeRef.pluginId, { root: engine.root, platform: engine.hostPlatform, connection: c });
      return services.driver!.runtime(engine.root, c.verificationFingerprint);
    },
  };
  return { ...releases, prepareAcceptance: acceptance.prepare, nextAcceptance: acceptance.next, acceptanceStatus: acceptance.status,
    async startupCheck() {
      const result: { checked: number; unchanged: number; invalidated: { connectionId: string; reason: string }[] } =
        { checked: 0, unchanged: 0, invalidated: [] };
      if (engine.simulated || engine.serviceMode !== "local") return result;
      const candidates = store.all<AgentConnection>("agent_connection").filter(c =>
        !c.deviceLocalConnectionId && (!c.deviceId || c.deviceId === "local-mac") &&
        !(c as CandidateConnection).runtimeAcceptanceId && c.state !== "archived" && !(c as any).removal &&
        (c.runtimeIdentity || c.health === "ready"));
      for (const c of candidates) {
        result.checked++;
        let diagnosis: ConnectionRecheckReason | undefined;
        if (!c.runtimeIdentity) diagnosis = recheck("baseline-missing", "启动发现接入没有准确程序与策略基线；需重新检查，不能沿用旧许可");
        else {
          try {
            host(c);
            const expected = runtimeIdentitySchema.parse(c.runtimeIdentity);
            // An expected identity skips Codex --version/signature checks. No
            // Agent protocol/model, publisher verification, or metadata network.
            const current = await identityReader(c, expected, false);
            diagnosis = runtimeIdentityChange(expected, current.identity);
            if (!diagnosis) {
              try { await readNativeConnectionContinuity(engine.root, c, current.identity); }
              catch { diagnosis = recheck("policy-changed", "升级兼容记录缺失、改变或不再对应当前连接；原连接保留，需要修复维护记录"); }
            }
            const latest = store.get<AgentConnection>("agent_connection", c.id);
            if (!diagnosis && (c.nativeContinuity?.kind === 'audited-source-continuity-v2' || latest.nativeContinuity?.kind === 'audited-source-continuity-v2') &&
                continuityScope(c) !== continuityScope(latest))
              diagnosis = recheck("policy-changed", "启动核对期间连接范围或兼容记录已变化，需重新检查；原连接保留");
            const selection = releases.catalog(c.ownerId, c.id).selection;
            if (!diagnosis && selection && !sameIdentity(store.get<RuntimeRelease>("runtime_release", selection.stable.releaseId).identity, current.identity))
              diagnosis = recheck("version-selection-mismatch", "实际运行时与已选择的准确版本不一致，需要检查并选择当前版本");
          } catch { diagnosis = recheck("identity-unavailable", "暂不能只读核对程序与策略身份，请检查安装和文件；没有启动 Agent 或调用模型"); }
        }
        if (!diagnosis) { result.unchanged++; continue; }
        store.transaction(() => {
          invalidate(c, diagnosis!.detail, undefined, diagnosis!);
          for (const selection of store.all<any>("runtime_selection").filter(s => s.connectionId === c.id))
            store.put("runtime_selection", { ...selection, state: "needs-recheck" });
        });
        result.invalidated.push({ connectionId: c.id, reason: diagnosis.detail });
      }
      return result;
    },
    async recordChecked(actor: string, id: string) {
      const c = connections.get(id, actor); host(c);
      if (engine.simulated && !options.identityReader) return;
      let current: InstalledRuntime;
      try {
        current = await identityReader(c);
      }
      catch (error) {
        store.transaction(() => {
          invalidate(c, "准确程序或执行策略检查未通过；旧预览失效，持续目标暂停", undefined,
            recheck("identity-unavailable", "程序与策略身份检查未通过，请检查安装和文件；原成果及历史记录保留"));
          const selection = releases.catalog(actor, id).selection;
          if (selection) store.put("runtime_selection", { ...selection, state: "needs-recheck" });
        });
        fail(`准确运行时身份检查未通过，连接保持未检查：${error instanceof Error ? error.message : "未知错误"}`);
      }
      if (!engine.simulated) {
        const changed = c.nativeContinuity?.kind === 'audited-source-continuity-v2' && c.runtimeIdentity
          ? runtimeIdentityChange(c.runtimeIdentity, current!.identity) : undefined;
        if (changed) {
          store.transaction(() => invalidate(c, changed.detail, undefined, changed));
          fail("实际运行时或执行策略已变化；需要核对此新版本，原兼容记录不授予新许可");
        }
        try { await readNativeConnectionContinuity(engine.root, c, current!.identity); }
        catch {
          store.transaction(() => invalidate(c, "本次升级的兼容记录无法核对；原连接保留，需要修复维护记录", undefined,
            recheck("policy-changed", "升级兼容记录缺失、改变或不再对应当前连接，未沿用旧任务或设备许可")));
          fail("升级兼容记录无法核对，连接保持未检查；原成果及历史记录保留");
        }
      }
      const fresh = connections.get(id, actor);
      if ((c.configVersion ?? 1) !== (fresh.configVersion ?? 1) ||
          (c.nativeContinuity?.kind === 'audited-source-continuity-v2' || fresh.nativeContinuity?.kind === 'audited-source-continuity-v2') &&
          continuityScope(c) !== continuityScope(fresh))
        fail("检查期间连接配置已变化，请重试");
      return store.transaction(() => {
        const selection = releases.catalog(actor, id).selection;
        const changed = !fresh.runtimeIdentity || !sameIdentity(fresh.runtimeIdentity, current!.identity);
        const managedChanged = !!selection && !sameIdentity(store.get<RuntimeRelease>("runtime_release", selection.stable.releaseId).identity, current!.identity);
        if (changed || managedChanged) invalidate(fresh, "准确运行时检查已变化；旧预览失效，持续目标暂停并需重新确认", undefined,
          fresh.runtimeIdentity ? runtimeIdentityChange(fresh.runtimeIdentity, current!.identity)
            ?? recheck("version-selection-mismatch", "实际运行时与已选择的准确版本不一致，需要选择并验收当前版本")
            : recheck("baseline-missing", "此连接尚无准确程序与策略基线"));
        if (managedChanged) store.put("runtime_selection", { ...selection!, state: "needs-recheck" });
        const saved = connections.get(id, actor);
        const originalTupleVerified = !!saved.defaultModel && store.all<Run>("run").some(run => {
          if (run.connectionId !== saved.id || run.agent !== saved.agent || run.state !== "succeeded" ||
            run.simulated !== false || run.confirmedById !== saved.ownerId || run.model !== saved.defaultModel ||
            (run.actualModel !== undefined && run.actualModel !== saved.defaultModel)) return false;
          const identity = runtimeIdentitySchema.safeParse(run.runtimeIdentity);
          if (!identity.success || !sameIdentity(identity.data, current!.identity)) return false;
          if (run.runtimeRef === undefined || saved.runtimeRef === undefined)
            return run.runtimeRef === undefined && saved.runtimeRef === undefined;
          const oldRef = runtimeReferenceSchema.safeParse(run.runtimeRef), newRef = runtimeReferenceSchema.safeParse(saved.runtimeRef);
          return oldRef.success && newRef.success && JSON.stringify(oldRef.data) === JSON.stringify(newRef.data);
        });
        // Candidate runs deliberately belong to a private alias, not the
        // original connection. Only an active exact managed selection and its
        // immutable, non-simulated acceptance may preserve their task status.
        const directory = releases.catalog(actor, id, saved.defaultModel);
        const active = directory.selection?.state === "active" ? directory.selection : undefined;
        const selected = active && directory.releases.find(r => r.id === active.stable.releaseId);
        const document = directory.capabilities.find(cap => cap.id === "task.document" && cap.status === "supported");
        const accepted = document && directory.evidence.find(e => e.id === document.evidenceId);
        const managedVerified = !!saved.defaultModel && !!saved.runtimeRef && !!active && !!selected &&
          JSON.stringify(runtimeReferenceSchema.parse(saved.runtimeRef)) === JSON.stringify(active.stable) &&
          JSON.stringify(runtimeReference(selected)) === JSON.stringify(active.stable) &&
          sameIdentity(selected.identity, current!.identity) && accepted?.kind === "acceptance" &&
          accepted.state === "passed" && !accepted.simulated && accepted.model === saved.defaultModel &&
          sameIdentity(accepted.identity, current!.identity);
        const realTaskVerified = originalTupleVerified || managedVerified;
        store.put("agent_connection", { ...saved, runtimeIdentity: current!.identity,
          recheckReason: managedChanged ? recheck("version-selection-mismatch", "实际运行时与已选择的准确版本不一致，需要选择并验收当前版本") : undefined,
          realTaskVerified, capabilityReport: taskEvidenceReport(saved, realTaskVerified),
          health: managedChanged ? "unchecked" : fresh.health });
        return current!.identity;
      });
    },
    async installed(actor: string, id: string) {
      const c = connections.get(id, actor); host(c);
      if (engine.simulated && !options.identityReader) fail("模拟服务没有真实安装身份");
      return identityReader(c, undefined, true);
    },
    async prepare(actor: string, id: string, raw: unknown) {
      const input = runtimePrepareSchema.parse(raw);
      if (input.upstreamVersion === "installed") {
        const c = connections.get(id, actor); host(c);
        if (engine.simulated && !options.identityReader) fail("模拟服务不读取真实运行时");
        // Resolve the label without preparing publisher artifacts twice. The
        // release manager still performs the authoritative fresh source check.
        const current = await identityReader(c, undefined, false);
        return releases.prepare(actor, id, { ...input, upstreamVersion: current.identity.upstreamVersion });
      }
      return releases.prepare(actor, id, input);
    },
  };
}
