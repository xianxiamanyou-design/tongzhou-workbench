import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { AgentConnection, CodeVersion, Run } from "../../../packages/contracts/src/index.js";
import {
  runtimeBindSchema, runtimeEvidenceSchema, runtimeIdentitySchema, runtimePrepareSchema,
  runtimeReferenceSchema, runtimeReleaseSchema,
  type CapabilityId, type CapabilityRecord, type PluginManifest, type RuntimeChange,
  type RuntimeEvidence, type RuntimeIdentity, type RuntimeReference, type RuntimeRelease,
  type RuntimeSelection,
} from "../../../packages/contracts/src/plugins.js";
import { bundledPlugins, type PluginRegistry } from "../../worker/src/plugins.js";
import type { Store } from "./store.js";
import { assertRuntimeAcceptanceAccess, type RuntimeAcceptance, type CandidateConnection } from "./runtime-acceptance.js";
import { fileHash } from "./files.js";

export interface RuntimeCandidateDescriptor {
  upstreamVersion: string;
  digest: string;
  identity: RuntimeIdentity;
  source: RuntimeRelease["source"];
  license: RuntimeRelease["license"];
  /** Determined by reviewed release metadata, never the web caller. */
  changeKind: RuntimeChange;
}
export type RuntimeProbeResult = Pick<RuntimeEvidence,
  "identity" | "model" | "state" | "simulated" | "checks" | "records" | "detail">;
export interface RuntimeReleaseDependencies {
  store: Pick<Store, "all" | "get" | "put" | "transaction">;
  registry?: PluginRegistry;
  ownerConnection(actor: string, connectionId: string): AgentConnection;
  /** Resolve only trusted publication metadata; must not install or invoke a model. */
  candidateDescriptor?(connection: AgentConnection, input: z.infer<typeof runtimePrepareSchema>): Promise<RuntimeCandidateDescriptor>;
  /** Fresh, read-only identity. A managed release can select an existing parallel runtime. */
  observe?(connection: AgentConnection, release: RuntimeRelease): Promise<RuntimeIdentity>;
  /** Independent candidate checks; must not apply the formal product inspection. */
  inspectCandidate?(connection: AgentConnection, release: RuntimeRelease): Promise<RuntimeProbeResult>;
  /** Explicitly initiated, isolated acceptance using existing task/permission controls. */
  verifyCandidate?(connection: AgentConnection, release: RuntimeRelease, model: string): Promise<RuntimeProbeResult>;
  /** Synchronous, in the store transaction: bump config, expire previews/grants, pause Goals. */
  onSwitch?(connection: AgentConnection, ref: RuntimeReference, previous: RuntimeReference | undefined,
    mode: "activate" | "rollback"): void;
  /** Synchronous: disable affected execution without rewriting historical evidence/artifacts. */
  onReplacement?(connection: AgentConnection, reason: string): void;
  now?: () => string;
}
const active = new Set(["queued", "running", "waiting_approval", "stopping", "unknown"]);
const requirement = (change: RuntimeChange): RuntimeRelease["validationRequirement"] =>
  change === "text" ? "inspection" : change === "protocol" ? "compatibility" : "acceptance";
const rank = { inspection: 0, compatibility: 1, acceptance: 2 };
const sameIdentity = (a: RuntimeIdentity, b: RuntimeIdentity) =>
  ["deviceId", "platform", "arch", "upstreamVersion", "binaryHash", "runtimeFingerprint", "policyHash"]
    .every(k => a[k as keyof RuntimeIdentity] === b[k as keyof RuntimeIdentity]);
const sameReference = (a: RuntimeReference, b: RuntimeReference) =>
  ["releaseId", "pluginId", "pluginVersion", "upstreamVersion", "digest", "runtimeFingerprint", "policyHash"]
    .every(k => a[k as keyof RuntimeReference] === b[k as keyof RuntimeReference]);
const blocked = (detail: string): never => {
  throw Object.assign(Error(detail), { statusCode: 409, code: "runtime_candidate_blocked", state: "blocked" });
};
export function runtimeReference(release: RuntimeRelease): RuntimeReference {
  return runtimeReferenceSchema.parse({ releaseId: release.id, pluginId: release.pluginId,
    pluginVersion: release.pluginVersion, upstreamVersion: release.upstreamVersion,
    digest: release.digest, runtimeFingerprint: release.identity.runtimeFingerprint,
    policyHash: release.identity.policyHash });
}

/** Metadata and evidence only; no filesystem installation, code import or model loop. */
export function createRuntimeReleaseManager(deps: RuntimeReleaseDependencies) {
  const { store } = deps, registry = deps.registry ?? bundledPlugins;
  const now = deps.now ?? (() => new Date().toISOString());
  const busy = new Set<string>();
  const clone = <T>(v: T): T => structuredClone(v);
  const find = <T>(kind: string, id: string): T | undefined => store.all<T & { id: string }>(kind).find(r => r.id === id);
  const owner = (actor: string, connectionId: string) => {
    const c = deps.ownerConnection(actor, connectionId);
    if (c.id !== connectionId || c.ownerId !== actor)
      throw Object.assign(Error("只有连接所有者可以管理运行时版本"), { statusCode: 403 });
    if (c.state === "archived" || (c as any).removal) blocked("归档或删除的连接不能管理运行时");
    return c;
  };
  const current = (c: AgentConnection) => find<RuntimeSelection>("runtime_selection", `runtime-selection:${c.id}`);
  const release = (c: AgentConnection, releaseId: string) => {
    const r = runtimeReleaseSchema.parse(store.get<RuntimeRelease>("runtime_release", releaseId));
    if (r.ownerId !== c.ownerId || r.connectionId !== c.id)
      throw Object.assign(Error("候选版本不属于此连接"), { statusCode: 403 });
    return r;
  };
  const manifestFor = (c: AgentConnection, r?: RuntimeRelease) => {
    const m = r ? registry.get(r.pluginId).manifest : registry.byAgent(c.agent).manifest;
    if (m.agent !== c.agent || (r && (r.pluginVersion !== m.version || r.contractVersion !== m.contractVersion)))
      blocked("运行时插件身份或契约版本不兼容，需重新准备候选");
    if (m.status !== "available") blocked(`${m.name} 待适配`);
    return m;
  };
  const checkIdentityScope = (c: AgentConnection, r: RuntimeRelease, m = manifestFor(c, r)) => {
    if (r.identity.deviceId !== (c.deviceId ?? "local-mac")) blocked("候选运行时不属于连接的准确设备");
    if (!m.supportedSystems.includes(r.identity.platform)) blocked("插件不支持此运行时系统");
    const source = new URL(r.source.url), official = new URL(m.source.officialUrl);
    const officialRepo = official.hostname === "github.com" ? official.pathname.replace(/\/$/, "") : undefined;
    const matchingRepository = !officialRepo ||
      (source.hostname === "github.com" && (source.pathname === officialRepo || source.pathname.startsWith(`${officialRepo}/`))) ||
      (source.hostname === "api.github.com" && (source.pathname === `/repos${officialRepo}` || source.pathname.startsWith(`/repos${officialRepo}/`)));
    if (r.source.publisherId !== m.source.publisherId || !r.source.verification ||
      !m.source.releaseHosts.includes(source.hostname.toLowerCase()) || !matchingRepository || source.port || source.search || source.hash)
      blocked("候选来源或发行者身份尚未验证；文件哈希只能证明完整性");
  };
  const unchanged = (actor: string, original: AgentConnection) => {
    const fresh = owner(actor, original.id);
    if ((fresh.configVersion ?? 1) !== (original.configVersion ?? 1) || fresh.agent !== original.agent ||
      fresh.deviceId !== original.deviceId)
      blocked("连接已在检查期间改变，请重新准备或检查候选");
    return fresh;
  };
  const noActiveRun = (c: AgentConnection) => {
    const candidateIds = new Set(store.all<RuntimeAcceptance>("runtime_acceptance")
      .filter(s => s.connectionId === c.id).map(s => s.candidateConnectionId));
    if (store.all<Run>("run").some(r => active.has(r.state) &&
      (r.connectionId === c.id || (r.connectionId && candidateIds.has(r.connectionId)) ||
        (!r.connectionId && (!r.agent || r.agent === c.agent)))))
      blocked("连接存在执行中或待核实运行，不能切换或回退版本");
  };
  const immutable = <T extends { id: string }>(kind: string, value: T): T => {
    if (find(kind, value.id)) blocked("运行时发行和验收记录不可覆盖");
    store.put(kind, clone(value));
    return clone(value);
  };
  const locked = async <T>(c: AgentConnection, fn: () => Promise<T>): Promise<T> => {
    if (busy.has(c.id)) blocked("此连接正在检查或切换运行时，请稍后再试");
    busy.add(c.id);
    try { return await fn(); } finally { busy.delete(c.id); }
  };
  const candidateOnly = (c: AgentConnection, r: RuntimeRelease) => {
    const s = current(c);
    if (s && [s.stable, ...s.history].some(ref => ref.releaseId === r.id))
      blocked("稳定版本的通过记录只读；请准备独立候选进行检查");
  };
  const evidenceFor = (c: AgentConnection, r: RuntimeRelease) => store.all<RuntimeEvidence>("runtime_evidence")
    .filter(e => e.connectionId === c.id && e.releaseId === r.id)
    .map(e => runtimeEvidenceSchema.parse(e));
  const validateRunRecords = (c: AgentConnection, r: RuntimeRelease, e: RuntimeEvidence, historical = false) => {
    const runs = e.records.filter(record => record.kind === "run");
    if (!runs.length) blocked("真实验收缺少准确运行记录");
    const actualRuns: Run[] = [];
    for (const record of runs) {
      const run = store.get<Run & { runtimeRef?: RuntimeReference }>("run", record.id);
      if (run.connectionId !== c.id) {
        if (!run.connectionId) blocked("验收缺少准确候选连接");
        const candidate = store.get<CandidateConnection>("agent_connection", run.connectionId!);
        const suite = assertRuntimeAcceptanceAccess(store as Store, candidate, store.get("task", run.taskId), run.requestId, undefined, historical);
        if (!suite || suite.connectionId !== c.id || suite.releaseId !== r.id || suite.model !== e.model)
          blocked("验收运行不属于此连接的服务器登记候选样本");
        const step = suite!.steps[run.role as "develop" | "revise" | "review"];
        const request = step?.requestId && store.get<any>("execution_request", step.requestId);
        if (!request || request.runId !== run.id || request.state !== "started" || run.confirmedById !== c.ownerId)
          blocked("候选验收缺少逐次主人确认的准确请求与运行关系");
      }
      if (run.simulated || !["succeeded", "stopped"].includes(run.state) ||
        run.confirmedById !== c.ownerId ||
        !run.runtimeRef || !sameReference(run.runtimeRef, runtimeReference(r)) ||
        run.model !== e.model || (run.actualModel && run.actualModel !== e.model))
        blocked("真实验收运行与连接、模型或准确运行时不一致");
      actualRuns.push(run);
      if (run.state === "succeeded" && ["develop", "revise", "review"].includes(run.role)) {
        const versionId = run.role === "review" ? run.inputVersionId : run.outputVersionId;
        if (!versionId || !record.hash) blocked("真实文稿或代码验收缺少准确固定成果与哈希");
        const v = store.get<CodeVersion>("version", versionId!);
        if (v.hash !== record.hash || v.hash !== fileHash(v.files) || v.partial || v.taskId !== run.taskId ||
          (run.role !== "review" && v.runId !== run.id)) blocked("验收运行的固定成果、父版本或哈希不一致");
      }
    }
    for (const capability of e.checks.filter(check => check.id.startsWith("task.") && check.status === "supported")) {
      const matches = actualRuns.some(run => {
        if (capability.id === "task.answer") return run.state === "succeeded" && run.role === "answer";
        if (capability.id === "task.review") return run.state === "succeeded" && run.role === "review" && !!run.inputVersionId;
        const task = store.get<{ kind: string }>("task", run.taskId);
        return run.state === "succeeded" && ["develop", "revise"].includes(run.role) &&
          task.kind === (capability.id === "task.document" ? "document" : "code");
      });
      if (!matches) blocked(`真实运行不能证明此任务能力：${capability.id}`);
    }
    if (e.checks.some(check => check.id === "run.stop" && check.status === "supported") &&
      !actualRuns.some(run => run.state === "stopped")) blocked("停止能力缺少准确停止样本");
  };
  const validateEvidence = (c: AgentConnection, r: RuntimeRelease, e: RuntimeEvidence, historical = false) => {
    const m = manifestFor(c, r);
    if (!sameIdentity(r.identity, e.identity)) blocked("验收证据与候选的设备、系统、程序或策略不一致");
    for (const check of e.checks) {
      const declared = m.capabilities.find(cap => cap.id === check.id);
      if (!declared || declared.provider !== check.provider ||
        (declared.systems && !declared.systems.includes(r.identity.platform)) ||
        (check.status === "supported" && declared.declared !== "supported"))
        blocked("验收证据不能增加未声明、未知或归属不同的能力");
    }
    if (e.state === "passed" && (e.checks.some(check => check.status !== "supported") ||
      m.capabilities.filter(cap => cap.required).some(cap => !e.checks.some(check => check.id === cap.id))))
      blocked("通过证据缺少必需能力或包含未通过检查");
    if (e.state === "passed" && !e.records.length) blocked("通过证据缺少可追溯检查记录");
    if (e.checks.some(check => check.id === "tests.node" && check.status === "supported") &&
      !e.records.some(record => record.kind === "test" && record.exitCode === 0))
      blocked("测试能力缺少退出码为零的准确记录");
    if (e.kind === "acceptance" && e.state === "passed" && !e.simulated) validateRunRecords(c, r, e, historical);
  };
  /** The caller owns the connection lock and has checked release scope. Keeping
   * this separate lets an explicit historical rollback obtain fresh read-only
   * compatibility evidence without opening normal stable-version inspection. */
  const checkedProbe = async (actor: string, c: AgentConnection, r: RuntimeRelease,
    kind: "inspection" | "compatibility" | "acceptance", model?: string): Promise<RuntimeEvidence> => {
      let result: RuntimeProbeResult;
      const callback = kind === "acceptance" ? deps.verifyCandidate : deps.inspectCandidate;
      if (!callback) result = { identity: r.identity, model: model ?? null, state: "blocked", simulated: false,
        checks: [], records: [], detail: kind === "acceptance"
          ? "真实候选验收入口尚未适配；不会调用模型或借用稳定版通过记录"
          : "独立候选兼容检查入口尚未适配；正式连接和稳定证据保持原样" };
      else {
        try {
          result = kind === "acceptance"
            ? await deps.verifyCandidate!(clone(c), clone(r), model!)
            : await deps.inspectCandidate!(clone(c), clone(r));
        } catch (error) {
          result = { identity: r.identity, model: model ?? null, state: "failed", simulated: false,
            checks: [], records: [], detail: `候选检查失败：${error instanceof Error ? error.message : "未知错误"}`.slice(0, 2000) };
        }
      }
      unchanged(actor, c);
      let e: RuntimeEvidence;
      try {
        e = runtimeEvidenceSchema.parse({ ...result, id: randomUUID(), releaseId: r.id,
          connectionId: c.id, kind, checkedAt: now() });
        if (kind === "acceptance" && e.model !== model) blocked("验收返回了不同的模型，不能借用其通过记录");
        validateEvidence(c, r, e);
      } catch (error) {
        e = runtimeEvidenceSchema.parse({ id: randomUUID(), releaseId: r.id, connectionId: c.id,
          kind, checkedAt: now(), identity: r.identity, model: model ?? null,
          state: "blocked", simulated: false, checks: [], records: [],
          detail: `候选证据未通过校验：${error instanceof Error ? error.message : "未知错误"}`.slice(0, 2000) });
      }
      return immutable("runtime_evidence", e);
  };
  const probe = async (actor: string, connectionId: string, releaseId: string,
    kind: "inspection" | "compatibility" | "acceptance", model?: string): Promise<RuntimeEvidence> => {
    const c = owner(actor, connectionId);
    return locked(c, async () => {
      const r = release(c, releaseId); checkIdentityScope(c, r); candidateOnly(c, r);
      return checkedProbe(actor, c, r, kind, model);
    });
  };
  const capabilityRecords = (c: AgentConnection, r: RuntimeRelease, model?: string): CapabilityRecord[] => {
    const m = manifestFor(c, r), ref = runtimeReference(r);
    const evidence = evidenceFor(c, r).filter(e => sameIdentity(e.identity, r.identity) && (e.model === null || e.model === model));
    return m.capabilities.map(cap => {
      const e = [...evidence].reverse().find(e => e.checks.some(check => check.id === cap.id));
      const check = e?.checks.find(check => check.id === cap.id);
      const unavailable = cap.declared === "unsupported" || (cap.systems && !cap.systems.includes(r.identity.platform));
      const status = unavailable ? "unsupported"
        : e?.state === "passed" && !e.simulated ? check?.status ?? "unknown" : "unknown";
      return { ...cap, status, detail: status === "supported" ? check!.detail
        : unavailable ? "此插件或系统未开放该能力"
          : e?.detail ?? "尚无此设备、运行时和模型的准确验收证据",
        platform: r.identity.platform, deviceId: r.identity.deviceId, model,
        runtimeRef: ref, evidenceId: e?.id, checkedAt: e?.checkedAt };
    });
  };
  const acceptable = (c: AgentConnection, r: RuntimeRelease) => {
    const history = evidenceFor(c, r);
    if (history.at(-1)?.state !== "passed") blocked("最近候选检查未通过，稳定版本未改变");
    const latest = [...history].reverse().find(e => rank[e.kind] >= rank[r.validationRequirement]);
    if (!latest) return blocked("候选尚无准确检查或验收证据，稳定版本未改变");
    if (latest.state !== "passed" || latest.simulated)
      blocked(`候选尚未通过准确${r.validationRequirement === "acceptance" ? "真实验收" : "兼容检查"}，稳定版本未改变`);
    validateEvidence(c, r, latest, true);
    if (r.validationRequirement === "acceptance" && !latest.checks.some(c => c.id === "task.document" && c.status === "supported"))
      blocked("执行或权限变化需要真实文稿闭环证据");
    return latest;
  };
  const observe = async (c: AgentConnection, r: RuntimeRelease) => {
    if (!deps.observe) blocked("设备运行时身份检查尚未适配，不能声明兼容或切换版本");
    return runtimeIdentitySchema.parse(await deps.observe!(clone(c), clone(r)));
  };
  const replace = (c: AgentConnection, reason: string) => store.transaction(() => {
    const selection = current(c);
    if (selection) store.put("runtime_selection", { ...selection, state: "needs-recheck" as const });
    deps.onReplacement?.(clone(c), reason);
  });
  const switchRelease = async (actor: string, connectionId: string, releaseId: string,
    mode: "activate" | "rollback") => {
    const c = owner(actor, connectionId);
    return locked(c, async () => {
      const r = release(c, releaseId); checkIdentityScope(c, r); noActiveRun(c);
      const ref = runtimeReference(r);
      const historical = () => {
        if (!current(c)?.history.some(previous => sameReference(previous, ref)))
          blocked("只能回退到此连接曾启用的准确版本");
      };
      if (mode === "rollback") historical();
      if (!deps.onSwitch) blocked("版本切换与旧许可失效尚未接通，不能启用候选");
      if (mode === "rollback") {
        // Only the owner's explicit rollback may inspect a historical release.
        // A failed attempt is kept, not retried; another explicit request can
        // inspect again without overwriting stable or historical evidence.
        const inspected = await checkedProbe(actor, c, r, "compatibility");
        if (inspected.state !== "passed" || inspected.simulated)
          blocked("历史版本当前兼容检查未通过；稳定版本未改变，可修复后重新明确请求回退");
      }
      const accepted = acceptable(c, r);
      if (mode === "rollback" && accepted.kind === "acceptance" && accepted.model !== c.defaultModel)
        blocked("历史真实验收与原选定模型不一致；不会自动切换模型、账号或订阅");
      const observed = await observe(c, r);
      if (!sameIdentity(observed, r.identity))
        blocked("目标版本的程序或策略不一致；外部运行时须先恢复目标版本并重新检查");
      const fresh = unchanged(actor, c);
      if (mode === "rollback" && fresh.defaultModel !== c.defaultModel)
        blocked("回退检查期间原选定模型已改变；稳定版本未改变");
      return store.transaction(() => {
        noActiveRun(fresh);
        if (mode === "rollback") historical();
        // observe() awaited external identity checks. Re-read the immutable
        // evidence's live run/version/private-project relationships only after
        // that await, in this synchronous transaction before granting a switch.
        const finalEvidence = acceptable(fresh, r);
        if (finalEvidence.kind === "acceptance" && finalEvidence.model !== fresh.defaultModel)
          blocked("准确真实验收与原选定模型不一致；不会自动切换模型、账号或订阅");
        const previous = current(fresh);
        if (previous?.state === "active" && sameReference(previous.stable, ref)) return clone(previous);
        const history = previous ? [previous.stable, ...previous.history].filter((v, i, a) =>
          v.releaseId !== ref.releaseId && a.findIndex(x => x.releaseId === v.releaseId) === i) : [];
        const selection: RuntimeSelection = { id: `runtime-selection:${fresh.id}`, ownerId: fresh.ownerId,
          connectionId: fresh.id, stable: ref, history, generation: (previous?.generation ?? 0) + 1,
          selectedAt: now(), state: "active" };
        deps.onSwitch!(clone(fresh), clone(ref), previous?.stable && clone(previous.stable), mode);
        const switched = owner(actor, fresh.id);
        if ((switched.configVersion ?? 1) <= (fresh.configVersion ?? 1) ||
          !switched.runtimeRef || !sameReference(switched.runtimeRef, ref))
          blocked("核心版本切换未更新准确引用与配置，已回滚本次选择");
        store.put("runtime_selection", selection);
        return clone(selection);
      });
    });
  };
  const assertBinding = async (actor: string, connectionId: string, rawRef: unknown, rawScope: unknown) => {
    const c = owner(actor, connectionId), ref = runtimeReferenceSchema.parse(rawRef), scope = runtimeBindSchema.parse(rawScope);
    const selected = current(c);
    if (!selected || selected.state !== "active" || !sameReference(selected.stable, ref))
      blocked("准确运行时选择已改变或待重新检查；旧预览和许可不能继续使用");
    const r = release(c, ref.releaseId); checkIdentityScope(c, r);
    const identity = await observe(c, r);
    unchanged(actor, c);
    if (!sameIdentity(identity, r.identity)) {
      replace(c, "外部 Agent 程序、版本或执行策略已替换，需重新检查；历史通过记录保留");
      blocked("外部 Agent 运行时身份已改变，相关能力已暂停；请重新检查");
    }
    const caps = capabilityRecords(c, r, scope.model);
    for (const required of scope.capabilities)
      if (caps.find(cap => cap.id === required)?.status !== "supported")
        blocked(`此设备、运行时或模型尚未验证能力：${required}`);
    return clone(ref);
  };
  const snapshot = (actor: string, connectionId: string, rawScope: unknown): RuntimeReference | undefined => {
    const c = owner(actor, connectionId), scope = runtimeBindSchema.parse(rawScope), selection = current(c);
    if (!selection) { if (c.runtimeRef) blocked("连接存在准确引用但版本选择缺失，请重新检查"); return undefined; }
    if (selection.state !== "active") blocked("准确运行时待重新检查；旧预览和许可已失效");
    const r = release(c, selection.stable.releaseId); checkIdentityScope(c, r);
    const caps = capabilityRecords(c, r, scope.model);
    for (const required of scope.capabilities)
      if (caps.find(cap => cap.id === required)?.status !== "supported")
        blocked(`此设备、运行时或模型尚未验证能力：${required}`);
    return clone(selection.stable);
  };
  return {
    catalog(actor: string, connectionId?: string, model?: string) {
      if (!connectionId) return { plugins: registry.list(), releases: [], evidence: [], selection: undefined, capabilities: [] };
      const c = owner(actor, connectionId), selection = current(c);
      const releases = store.all<RuntimeRelease>("runtime_release").filter(r => r.connectionId === c.id && r.ownerId === actor);
      const evidence = store.all<RuntimeEvidence>("runtime_evidence").filter(e => e.connectionId === c.id);
      const m = registry.byAgent(c.agent).manifest;
      const platform = c.runtimeIdentity?.platform ?? c.deviceInspection?.windowsCodex?.identity.platform;
      const capabilities: CapabilityRecord[] = selection
        ? capabilityRecords(c, release(c, selection.stable.releaseId), model).map(cap => selection.state === "active" ? cap
          : { ...cap, status: "unknown", detail: "恢复或运行时变化后待重新检查；历史证据不恢复执行许可" })
        : m.capabilities.map(cap => ({ ...cap,
          status: cap.declared === "unsupported" || (!!platform && (!m.supportedSystems.includes(platform) ||
            (!!cap.systems && !cap.systems.includes(platform)))) ? "unsupported" : "unknown",
          platform, deviceId: c.deviceId, model,
          detail: "能力声明不等于此设备、运行时和模型已验收" }));
      return clone({ plugins: registry.list(), releases, evidence, selection, capabilities });
    },
    async prepare(actor: string, connectionId: string, raw: unknown): Promise<RuntimeRelease> {
      const c = owner(actor, connectionId), input = runtimePrepareSchema.parse(raw), m = manifestFor(c);
      if (input.expectedConfigVersion !== undefined && input.expectedConfigVersion !== (c.configVersion ?? 1))
        blocked("连接配置已改变，请重新打开候选准备");
      return locked(c, async () => {
        if (!deps.candidateDescriptor) blocked("候选来源和准确运行时身份尚未适配；发现官方更新不会自动安装或调用模型");
        const descriptor = await deps.candidateDescriptor!(clone(c), input);
        unchanged(actor, c);
        const r = runtimeReleaseSchema.parse({ ...descriptor, id: randomUUID(), ownerId: actor, connectionId: c.id,
          pluginId: m.id, pluginVersion: m.version, contractVersion: m.contractVersion,
          validationRequirement: requirement(descriptor.changeKind), createdAt: now() });
        if (r.upstreamVersion !== input.upstreamVersion) blocked("候选返回版本与所有者选择不一致");
        checkIdentityScope(c, r, m);
        return immutable("runtime_release", r);
      });
    },
    inspect(actor: string, connectionId: string, releaseId: string) {
      const c = owner(actor, connectionId), r = release(c, releaseId);
      return probe(actor, connectionId, releaseId, r.validationRequirement === "inspection" ? "inspection" : "compatibility");
    },
    verify(actor: string, connectionId: string, releaseId: string, raw: unknown) {
      const input = z.object({ model: z.string().trim().min(1).max(200) }).strict().parse(raw);
      return probe(actor, connectionId, releaseId, "acceptance", input.model);
    },
    activate: (actor: string, connectionId: string, releaseId: string) => switchRelease(actor, connectionId, releaseId, "activate"),
    rollback: (actor: string, connectionId: string, releaseId: string) => switchRelease(actor, connectionId, releaseId, "rollback"),
    assertBinding,
    snapshot,
    async bind(actor: string, connectionId: string, rawScope: unknown): Promise<RuntimeReference | undefined> {
      const c = owner(actor, connectionId), selected = current(c);
      runtimeBindSchema.parse(rawScope);
      // Historical, unmanaged connections retain the existing authorization chain.
      if (!selected) return undefined;
      return assertBinding(actor, connectionId, selected.stable, rawScope);
    },
    reference(connectionId: string): RuntimeReference | undefined {
      const selection = find<RuntimeSelection>("runtime_selection", `runtime-selection:${connectionId}`);
      return selection?.state === "active" ? clone(selection.stable) : undefined;
    },
  };
}
export type RuntimeReleaseManager = ReturnType<typeof createRuntimeReleaseManager>;
