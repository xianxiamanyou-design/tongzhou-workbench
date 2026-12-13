import { z } from "zod";
import { randomUUID } from "node:crypto";
import type { AgentConnection, AgentInfo, AgentProductStatus, CodeVersion, ExecutionRequest, Run, Task } from "../../../packages/contracts/src/index.js";
import { runtimeReferenceSchema, type RuntimeEvidence, type RuntimeIdentity, type RuntimeReference, type RuntimeRelease } from "../../../packages/contracts/src/plugins.js";
import type { Engine } from "./engine.js";
import type { Connections } from "./connections.js";
import type { Store } from "./store.js";
import { fileHash } from "./files.js";
import { runtimeReference, type RuntimeProbeResult, type RuntimeReleaseManager } from "./runtime-releases.js";

const stepName = z.enum(["develop", "revise", "review"]);
const step = z.object({ clientRequestId: z.guid(), requestId: z.guid().optional(),
  runId: z.guid().optional(), inputVersionId: z.guid().optional() }).strict();
export const runtimeAcceptanceSchema = z.object({
  id: z.guid(), ownerId: z.string().min(1), connectionId: z.string().min(1), releaseId: z.guid(),
  candidateConnectionId: z.guid(), projectId: z.guid(), taskId: z.guid(),
  model: z.string().trim().min(1).max(200), baseConfigVersion: z.number().int().positive(),
  createdAt: z.string().datetime(), expiresAt: z.string().datetime(),
  steps: z.object({ develop: step.optional(), revise: step.optional(), review: step.optional() }).strict(),
  state: z.enum(["active", "closed"]),
}).strict();
export type RuntimeAcceptance = z.infer<typeof runtimeAcceptanceSchema>;
export interface CandidateConnection extends AgentConnection { runtimeAcceptanceId: string; runtimeCandidateFor: string }
export interface RuntimeCandidateProbe {
  id: string; connectionId: string; releaseId: string; identity: RuntimeIdentity;
  models: NonNullable<AgentConnection["models"]>; verificationFingerprint?: string;
  report?: AgentProductStatus; createdAt: string; invalidatedAt?: string;
  info?: AgentInfo;
}
export interface AcceptanceScope { taskId: string; requestId: string; role: string; allowTests?: boolean }
const fail = (message: string): never => { throw Object.assign(Error(message), { statusCode: 409 }); };
const equalRef = (a: unknown, b: unknown) => JSON.stringify(runtimeReferenceSchema.parse(a)) === JSON.stringify(runtimeReferenceSchema.parse(b));
const active = new Set(["queued", "running", "waiting_approval", "stopping", "unknown"]);
export const CANDIDATE_DOCUMENT_GOAL = "只使用 workbench_tool 在 document.md 中写入恰好两行：\n同舟候选运行时文稿验收\n版本冻结验证";
export const CANDIDATE_DOCUMENT_CRITERIA = "仅 document.md，禁止 Shell、联网、测试、安装；保留准确版本。修订和只读审阅须另行逐次确认。";
const candidateDocument = (role: "develop" | "revise") =>
  "同舟候选运行时文稿验收\n版本冻结验证" + (role === "revise" ? "\n候选修订验证完成" : "");
function exactCandidateVersion(store: Store, suite: RuntimeAcceptance, run: Run, role: "develop" | "revise") {
  if (!run.outputVersionId) fail("候选文稿缺少固定成果");
  const v = store.get<CodeVersion>("version", run.outputVersionId!);
  if (v.taskId !== suite.taskId || v.runId !== run.id || v.hash !== fileHash(v.files) || v.partial)
    fail("候选文稿成果或哈希不完整");
  if (v.files.length !== 1 || v.files[0]?.path !== "document.md" || v.files[0].content.trim() !== candidateDocument(role))
    fail("候选生成或修订未满足固定文稿样本，保留成果但不继续下一步或记录通过");
  return v;
}

/** Server-owned, exact private samples only. A candidate connection is not a general grant. */
export function assertRuntimeAcceptanceAccess(store: Store, connection: AgentConnection, task: Task,
  requestId: string, scope?: AcceptanceScope, historical = false): RuntimeAcceptance | undefined {
  const c = connection as CandidateConnection;
  if (!c.runtimeAcceptanceId) return undefined;
  const suite = runtimeAcceptanceSchema.parse(store.get("runtime_acceptance", c.runtimeAcceptanceId));
  const original = store.get<AgentConnection>("agent_connection", suite.connectionId);
  const release = store.get<RuntimeRelease>("runtime_release", suite.releaseId);
  const project = store.get<any>("project", suite.projectId);
  const match = Object.entries(suite.steps).find(([, ref]) => ref?.clientRequestId === requestId);
  if ((!historical && (suite.state !== "active" || Date.parse(suite.expiresAt) <= Date.now() ||
    suite.baseConfigVersion !== (original.configVersion ?? 1) ||
    original.state === "archived" || (original as any).removal)) ||
    suite.candidateConnectionId !== c.id || suite.connectionId !== c.runtimeCandidateFor ||
    suite.ownerId !== c.ownerId || original.ownerId !== c.ownerId || original.agent !== c.agent ||
    release.connectionId !== original.id || release.ownerId !== original.ownerId ||
    !c.runtimeRef || !equalRef(c.runtimeRef, runtimeReference(release)) ||
    suite.projectId !== task.projectId || suite.taskId !== task.id || task.kind !== "document" ||
    task.ownerId !== suite.ownerId || project.ownerId !== suite.ownerId || project.visibility !== "private" ||
    task.goal !== CANDIDATE_DOCUMENT_GOAL || task.criteria !== CANDIDATE_DOCUMENT_CRITERIA ||
    c.defaultModel !== suite.model || c.models?.length !== 1 || c.models[0]?.id !== suite.model ||
    task.importSnapshotId || task.sessionBindingId || task.comparisonId || task.contextVersionId || task.handoffId || !match ||
    (scope && (scope.taskId !== task.id || scope.requestId !== requestId || scope.role !== match[0] || scope.allowTests)))
    fail("候选入口只允许服务器登记、逐次确认的私有文稿验收；旧配置或其他任务不能借用许可");
  return suite;
}

export function createRuntimeAcceptance(engine: Engine, connections: Connections, releases: RuntimeReleaseManager) {
  const store = engine.store, collab = connections.collab;
  const owner = (actor: string, key: string) => {
    const suite = runtimeAcceptanceSchema.parse(store.get("runtime_acceptance", key));
    if (suite.ownerId !== actor) throw Object.assign(Error("只有候选连接所有者可操作验收"), { statusCode: 403 });
    connections.get(suite.connectionId, actor);
    return suite;
  };
  const priorRun = (suite: RuntimeAcceptance, name: "develop" | "revise") => {
    const ref = suite.steps[name];
    if (!ref?.requestId) fail("请先预览并由所有者确认前一步验收");
    const request = store.get<ExecutionRequest>("execution_request", ref!.requestId!);
    if (!request.runId || request.state !== "started") fail("前一步尚未由所有者确认执行");
    const run = store.get<Run>("run", request.runId!);
    if (active.has(run.state)) fail("前一步仍在执行或待核实，不能推进或重试");
    if (run.state !== "succeeded" || !run.outputVersionId) fail("前一步未成功保存文稿；保留失败记录，请核实后新建验收");
    exactCandidateVersion(store, suite, run, name);
    return run;
  };
  const next = (actor: string, key: string, raw: unknown) => {
    const input = z.object({ step: stepName }).strict().parse(raw), suite = owner(actor, key);
    if (suite.state !== "active" || Date.parse(suite.expiresAt) <= Date.now()) fail("候选验收已关闭或过期，请重新准备");
    const original = connections.get(suite.connectionId, actor);
    if ((original.configVersion ?? 1) !== suite.baseConfigVersion) fail("原连接配置已变化，旧候选验收失效");
    const existing = suite.steps[input.step];
    if (existing?.requestId) return { suite, request: store.get<ExecutionRequest>("execution_request", existing.requestId),
      preview: engine.preview(suite.taskId, store.get<ExecutionRequest>("execution_request", existing.requestId).data) };
    let inputVersionId: string | undefined, feedback = "";
    if (input.step === "revise") {
      inputVersionId = priorRun(suite, "develop").outputVersionId;
      feedback = "本次是修订阶段，生成阶段的两行是原稿；修订后应恰好有三行。只使用受控文稿工具，保留原有两行，再追加第三行。" +
        "下方代码块内是完整目标正文，不得增加句号、标题、引号或代码围栏本身：\n```text\n" + candidateDocument("revise") + "\n```";
    } else if (input.step === "review") {
      inputVersionId = priorRun(suite, "revise").outputVersionId;
      feedback = "只读审阅此准确文稿版本，核对三行内容和修订；不得写入文件、运行测试、使用 Shell 或联网。";
    }
    const ref = { clientRequestId: randomUUID(), ...(inputVersionId ? { inputVersionId } : {}) };
    const planned: RuntimeAcceptance = { ...suite, steps: { ...suite.steps, [input.step]: ref } };
    store.put("runtime_acceptance", planned);
    const request = collab.createRequest(suite.taskId, actor, { requestId: ref.clientRequestId, role: input.step,
      connectionId: suite.candidateConnectionId, model: suite.model, versionId: inputVersionId,
      noteIds: [], sourceIds: [], messageIds: [], feedback, useSkill: false, allowTests: false });
    const saved: RuntimeAcceptance = { ...planned, steps: { ...planned.steps, [input.step]: { ...ref, requestId: request.id } } };
    store.put("runtime_acceptance", saved);
    return { suite: saved, request, preview: engine.preview(suite.taskId, request.data) };
  };
  return {
    async prepare(actor: string, connectionId: string, releaseId: string, raw: unknown) {
      const input = z.object({ model: z.string().trim().min(1).max(200) }).strict().parse(raw);
      const c = connections.get(connectionId, actor);
      if (c.deviceLocalConnectionId || engine.serviceMode !== "local") fail("设备候选验收须在所属设备适配；主机不会借用或替代设备执行");
      const directory = releases.catalog(actor, connectionId, input.model), r = directory.releases.find(r => r.id === releaseId);
      if (!r) fail("候选发行不属于此连接");
      const checked = directory.evidence.filter(e => e.releaseId === releaseId).at(-1);
      if (!checked || checked.state !== "passed" || checked.kind === "acceptance") fail("先通过独立候选兼容检查，再准备真实文稿样本");
      const probe = store.all<RuntimeCandidateProbe>("runtime_candidate_probe").filter(p => p.releaseId === releaseId && p.connectionId === c.id && !p.invalidatedAt).at(-1);
      if (!probe) fail("候选独立模型与策略检查缺失或恢复后失效，请重新检查");
      const models = probe!.models;
      if (!models.some(m => m.id === input.model)) fail("请选择此候选已独立检查的明确模型");
      if (store.all<Run>("run").some(run => active.has(run.state) && (run.connectionId === c.id || run.quotaGroup === c.quotaGroup)))
        fail("原连接或同订阅仍有在途或待核实运行，暂不能准备真实验收");
      const id = randomUUID(), candidateConnectionId = randomUUID();
      const project = collab.createProject(actor, { name: `${c.name ?? c.agent} 候选文稿验收`, visibility: "private",
        description: "仅固定合成文稿；每个生成、修订、只读审阅分别预览并由所有者确认。不会启用稳定版本。" });
      const clone: CandidateConnection = { ...structuredClone(c), id: candidateConnectionId,
        name: `${c.name ?? c.agent} 候选验收入口`, runtimeAcceptanceId: id, runtimeCandidateFor: c.id,
        runtimeRef: runtimeReference(r!), runtimeIdentity: r!.identity, health: "ready", state: "enabled", releaseState: "verification_only",
        projectIds: [project.id], configVersion: 1, defaultModel: input.model, models: models.filter(m => m.id === input.model),
        verificationFingerprint: probe?.verificationFingerprint ?? c.verificationFingerprint,
        info: probe?.info ?? c.info,
        realTaskVerified: false, deviceGrant: undefined, createdAt: new Date().toISOString(),
        quotaGroup: c.agent === "model-api" ? `model-api:${candidateConnectionId}` : c.quotaGroup };
      store.put("agent_connection", clone);
      const task = engine.createTask({ title: "候选准确版本文稿闭环", developer: c.agent, reviewer: c.agent,
        developerConnectionId: clone.id, reviewerConnectionId: clone.id, kind: "document",
        goal: CANDIDATE_DOCUMENT_GOAL,
        criteria: CANDIDATE_DOCUMENT_CRITERIA }, project.id, actor);
      const suite: RuntimeAcceptance = { id, ownerId: actor, connectionId: c.id, releaseId,
        candidateConnectionId, projectId: project.id, taskId: task.id, model: input.model,
        baseConfigVersion: c.configVersion ?? 1, createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(), steps: {}, state: "active" };
      store.put("runtime_acceptance", suite);
      return next(actor, id, { step: "develop" });
    },
    next,
    status(actor: string, key: string) {
      const suite = owner(actor, key);
      return { suite, steps: Object.fromEntries(Object.entries(suite.steps).map(([name, ref]) => {
        const request = ref?.requestId ? store.get<ExecutionRequest>("execution_request", ref.requestId) : undefined;
        const run = request?.runId ? store.get<Run>("run", request.runId) : undefined;
        return [name, { request, run }];
      })) };
    },
    evidence(c: AgentConnection, r: RuntimeRelease, model: string): RuntimeProbeResult {
      const suite = store.all<RuntimeAcceptance>("runtime_acceptance").filter(s => s.connectionId === c.id && s.releaseId === r.id && s.model === model).at(-1);
      if (!suite) return { identity: r.identity, model, state: "blocked", simulated: engine.simulated, checks: [], records: [],
        detail: "先准备候选文稿样本，逐次预览并确认生成、修订和只读审阅，再收集准确证据" };
      const runs: Run[] = [], versions: CodeVersion[] = [];
      for (const name of ["develop", "revise", "review"] as const) {
        const ref = suite.steps[name], request = ref?.requestId && store.get<ExecutionRequest>("execution_request", ref.requestId);
        const run = request && request.runId && store.get<Run>("run", request.runId);
        if (!run || run.state !== "succeeded" || run.confirmedById !== c.ownerId ||
          run.connectionId !== suite.candidateConnectionId || !run.runtimeRef || !equalRef(run.runtimeRef, runtimeReference(r)) ||
          run.model !== model || run.requestId !== ref!.clientRequestId || run.role !== name)
          return { identity: r.identity, model, state: "blocked", simulated: engine.simulated, checks: [], records: [],
            detail: `候选 ${name} 样本尚未由所有者成功完成；失败、未知或旧版本不能代替` };
        assertRuntimeAcceptanceAccess(store, store.get("agent_connection", suite.candidateConnectionId), store.get("task", suite.taskId), run.requestId);
        if (name !== "develop" && run.inputVersionId !== ref!.inputVersionId) fail("修订或审阅没有对应预览的准确父版本");
        runs.push(run);
        if (name !== "review") {
          versions.push(exactCandidateVersion(store, suite, run, name));
        }
      }
      const compatibility = store.all<RuntimeEvidence>("runtime_evidence").filter(e => e.releaseId === r.id && e.kind !== "acceptance" && e.state === "passed").at(-1);
      if (!compatibility) fail("候选独立兼容检查记录缺失");
      return { identity: r.identity, model, state: "passed", simulated: runs.some(run => run.simulated),
        checks: [...compatibility!.checks, { id: "task.document", provider: "native", status: "supported", detail: "同候选准确版本完成文稿生成与修订" },
          { id: "task.review", provider: "native", status: "supported", detail: "只读审阅准确修订版本；原父版本与哈希保留" }],
        records: runs.map((run, i) => ({ kind: "run", id: run.id, hash: versions[Math.min(i, 1)].hash })),
        detail: "仅证明此设备、运行时和模型的固定文稿闭环；代码、停止、浏览器及其他模型仍需各自验收" };
    },
  };
}
