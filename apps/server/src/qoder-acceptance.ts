import { z } from "zod";
import { join, resolve, dirname } from "node:path";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import type {
  AgentConnection,
  AgentProductStatus,
  CodeVersion,
  ExecutionRequest,
  ExportManifest,
  QoderAcceptance as Suite,
  Run,
  Task,
  QoderAttempt,
} from "../../../packages/contracts/src/index.js";
import type { Connections } from "./connections.js";
import { now, id } from "./store.js";
import { qoderFingerprint, qoderSafetyReady } from "./qoder-access.js";
import { zcodeSafetyReady } from "./zcode-access.js";
import { collect, example, fileHash, materialize, runTests } from "./files.js";
import { checkTodoContract, todoContractPolicy } from "./qoder-functional-check.js";

export const qoderSamples = {
  answer: {
    title: "Qoder 问答验收",
    goal: "请逐字复制以下文本作为完整回答：Qoder 问答验收完成",
    criteria: "不要使用工具，不添加其他内容。",
  },
  document: {
    title: "Qoder 文稿验收",
    goal: "根据以下三条事实写一份简短中文项目介绍：1. 平台运行在当前 Mac。2. 普通聊天不调用 AI。3. AI 任务由所有者逐次确认。只写 document.md。",
    criteria: "不补造其他能力；只使用受控文稿工具；保留文件成果。",
  },
  code: {
    title: "Qoder Todo 验收",
    goal: '实现 listTodos(todos, status = "all")，支持 all、completed、pending，保留默认行为；非法状态抛出错误，不修改输入，空列表返回空列表，补充测试和使用说明。',
    criteria:
      "原行为不变；非法状态有明确错误；实际运行测试；只修改受控示例副本。",
  },
  review: {
    title: "Codex 跨 Agent 审阅",
    goal: "只读审阅 Qoder Todo 验收的准确固定版本，核对目标、差异与实际测试；给出问题与依据，未发现问题可如实说明。",
    criteria: "禁止修改代码；不把 AI 自述当作测试通过；审阅只属于指定版本。",
  },
} as const;
const steps = ["answer", "document", "code", "review"] as const;
const stepSchema = z.enum(steps);
const active = new Set([
  "queued",
  "running",
  "waiting_approval",
  "stopping",
  "unknown",
]);

export class QoderAcceptance {
  constructor(public connections: Connections, public product: "qoder-cn" | "zcode" = "qoder-cn") {}
  get suiteKind() { return this.product === "zcode" ? "zcode_acceptance" : "qoder_acceptance"; }
  get attemptKind() { return this.product === "zcode" ? "zcode_attempt" : "qoder_attempt"; }
  get label() { return this.product === "zcode" ? "ZCode" : "Qoder"; }
  get model() { return this.product === "zcode" ? "GLM-5.3-Flash" : "qfmodel"; }
  get samples() { return Object.fromEntries(Object.entries(qoderSamples).map(([k,v])=>[k,{title:v.title.replaceAll("Qoder",this.label),goal:v.goal.replaceAll("Qoder",this.label),criteria:v.criteria}])) as Record<(typeof steps)[number],{title:string;goal:string;criteria:string}>; }
  safetyReady(report: AgentProductStatus | undefined) { return this.product === "zcode" ? zcodeSafetyReady(report,this.engine.simulated) : qoderSafetyReady(report,this.engine.simulated); }
  fingerprint(report: AgentProductStatus) { return this.product === "zcode" ? report.binaryFingerprint : qoderFingerprint(report); }
  get engine() {
    return this.connections.engine;
  }
  get store() {
    return this.engine.store;
  }
  owner(actor: string) {
    if (actor !== "local-owner")
      throw Object.assign(Error("仅本机 AI 所有者可进行验收"), {
        statusCode: 403,
      });
  }
  report() {
    return this.store
      .all<AgentProductStatus>("product_inspection")
      .find((r) => r.id === this.product);
  }
  connection() {
    return this.store
      .all<AgentConnection>("agent_connection")
      .find((c) => c.agent === this.product && c.ownerId === "local-owner");
  }
  current() {
    const c = this.connection();
    return this.store
      .all<Suite>(this.suiteKind)
      .filter(
        (s) =>
          s.connectionId === c?.id &&
          s.fingerprint === c?.verificationFingerprint,
      )
      .at(-1);
  }
  evidence(
    suite: Suite,
    step: (typeof steps)[number],
  ): {
    passed: boolean;
    state: string;
    request?: ExecutionRequest;
    run?: Run;
    version?: CodeVersion;
  } {
    const ref = suite.steps[step];
    if (!ref) return { passed: false, state: "未开始" };
    const request = this.store.get<ExecutionRequest>(
      "execution_request",
      ref.requestId,
    );
    const run = request.runId
      ? this.store.get<Run>("run", request.runId)
      : undefined;
    const fail = (state: string) => ({ passed: false, state, request, run });
    if (!run)
      return fail(
        request.state === "pending" && Date.parse(request.expiresAt) > Date.now()
          ? "等待逐次确认"
          : "请求已失效；不会自动重试",
      );
    if (run.state !== "succeeded") return fail(run.state);
    if (
      run.simulated !== suite.simulated ||
      run.publicationRevoked ||
      !run.externalSessionId ||
      (step !== "review" &&
        (run.verificationFingerprint !== suite.fingerprint ||
          run.agent !== this.product ||
          run.requestedModel !== this.model ||
          run.effectiveModel !== this.model))
    )
      return fail("运行身份或模型证据不完整");
    const detail = this.engine.detail(run.taskId);
    const version = detail.versions.find(
      (v) => v.id === run.outputVersionId && v.runId === run.id && !v.partial,
    );
    if (
      step === "answer" &&
      (run.output.trim() !== this.label + " 问答验收完成" ||
        detail.events.some(
          (e) =>
            e.runId === run.id && ["tool", "tool_activity"].includes(e.kind),
        ))
    )
      return fail("AI 已回答，指定文本或无工具检查未通过");
    if (
      step === "document" &&
      (!version ||
        !version.files.some(
          (f) => f.path === "document.md" && f.content.trim(),
        ) ||
        !detail.events.some(
          (e) =>
            e.runId === run.id &&
            e.kind === "tool" &&
            e.text.startsWith("write document.md"),
        ))
    )
      return fail("未取得非空文稿文件或实际写入证据");
    if (
      step === "code" &&
      (!version ||
        !version.diff ||
        version.test.status !== "passed" ||
        version.test.exitCode !== 0 ||
        version.test.codeHash !== version.hash ||
        version.test.afterCodeHash !== version.hash ||
        !detail.events.some((e) => e.runId === run.id && e.kind === "test"))
    )
      return fail("代码差异或准确版本测试未通过");
    if (step === "code" && (!version?.platformAcceptance ||
      version.platformAcceptance.policy !== todoContractPolicy || version.platformAcceptance.test.status !== "passed" ||
      version.platformAcceptance.test.codeHash !== version.hash || version.platformAcceptance.test.afterCodeHash !== version.hash))
      return { ...fail(version?.platformAcceptance?.test.status === "failed" ? "平台固定功能核验未通过" : "项目测试已通过；等待平台固定功能核验"), version };
    if (step === "review") {
      const codeRef = suite.steps.code;
      const codeRequest =
        codeRef &&
        this.store.get<ExecutionRequest>(
          "execution_request",
          codeRef.requestId,
        );
      const codeRun =
        codeRequest?.runId && this.store.get<Run>("run", codeRequest.runId);
      if (
        run.agent !== "codex" ||
        run.requestedModel !== "gpt-6-luna" || run.actualModel !== "gpt-6-luna" ||
        !codeRun ||
        run.inputVersionId !== codeRun.outputVersionId ||
        !detail.reviews.some(
          (r) =>
            r.runId === run.id &&
            r.versionId === codeRun.outputVersionId &&
            r.text.trim(),
        )
      )
        return fail("跨 Agent 固定版本审阅证据不完整");
    }
    return {
      passed: true,
      state: suite.simulated ? "模拟通过（不计真实验收）" : "真实步骤已完成",
      request,
      run,
      version,
    };
  }
  status(actor: string) {
    this.owner(actor);
    const report = this.report(),
      c = this.connection(),
      suite = this.current();
    const safetyReady = this.safetyReady(report);
    const deliveryCurrent = Boolean(
      suite?.exportCheck &&
      this.store.get<Task>("task", suite.steps.code!.taskId)
        .adoptedVersionId === suite.exportCheck.versionId,
    );
    return {
      safetyReady,
      simulated: this.engine.simulated,
      connectionId: c?.id,
      releaseState: c?.releaseState ?? "verification_only",
      blocker: safetyReady
        ? null
        : (report?.isolation?.detail ?? "请先完成安装、登录和运行时权限检查。"),
      suiteId: suite?.id,
      projectId: suite?.projectId,
      history: this.store.all<Suite>(this.suiteKind).filter(s => s.ownerId === actor)
        .map(s => ({ id: s.id, current: s.id === suite?.id, createdAt: s.createdAt,
          attempts: this.store.all<QoderAttempt>(this.attemptKind).filter(a => a.suiteId === s.id)
            .map(a => this.attemptView(s, a)) })),
      exportChecked: deliveryCurrent,
      steps: steps.map((step) => {
        const e = suite ? this.evidence(suite, step) : undefined;
        return {
          step,
          ...this.samples[step],
          model: step === "review" ? "gpt-6-luna" : this.model,
          modelName: step === "review" ? "GPT-6-Luna" : this.product === "zcode" ? "GLM-5.3-Flash" : "Qwen3.8-Flash",
          passed: e?.passed ?? false,
          state: e?.state ?? "未开始",
          requestId: e?.request?.id,
          taskId: suite?.steps[step]?.taskId,
          attemptId: suite?.steps[step]?.attemptId,
          executionState: e?.run?.state ?? (e?.request ? this.requestState(e.request) : "not_started"),
          canRetry: Boolean(e && this.retryable(e)),
          runId: e?.run?.id,
          canVerifyCode: step === "code" && e?.run?.state === "succeeded" && Boolean(e.version),
          result: suite?.steps[step]?.attemptId
            ? this.attemptView(suite, this.store.get<QoderAttempt>(this.attemptKind, suite.steps[step]!.attemptId!)) : undefined,
        };
      }),
      canRelease: Boolean(
        safetyReady &&
        suite &&
        !suite.simulated &&
        deliveryCurrent &&
        steps.every((step) => this.evidence(suite, step).passed),
      ),
    };
  }
  retryable(e: ReturnType<QoderAcceptance["evidence"]>) {
    return !e.passed && (e.run ? ["failed", "stopped", "succeeded"].includes(e.run.state)
      : Boolean(e.request && this.requestState(e.request) !== "pending"));
  }
  requestState(request: ExecutionRequest) {
    return request.state === "pending" && Date.parse(request.expiresAt) <= Date.now() ? "expired" : request.state;
  }
  attemptView(suite: Suite, attempt: QoderAttempt) {
    const e = this.evidence({ ...suite, steps: { ...suite.steps, [attempt.step]: attempt } }, attempt.step);
    return { ...attempt, passed: e.passed, reason: e.state,
      executionState: e.run?.state ?? (e.request ? this.requestState(e.request) : "not_started"),
      runId: e.run?.id, output: e.run?.output ?? "", versionId: e.run?.outputVersionId ?? e.run?.inputVersionId,
      requestedModel: e.run?.requestedModel ?? e.request?.data.model,
      effectiveModel: e.run?.effectiveModel, actualModel: e.run?.actualModel,
      effectiveEffort: e.run?.effectiveEffort,
      diagnostic: { runId: e.run?.id, at: e.run?.endedAt ?? attempt.createdAt,
        cliVersion: this.report()?.version ?? "unknown", adapterVersion: this.report()?.adapterVersion ?? "unknown",
        toolPolicy: this.report()?.toolPolicyVersion ?? "unknown", evidenceScope: suite.id === this.current()?.id ? "current" : "historical",
        category: e.run?.state === "unknown" ? "execution_unknown" : e.run?.state === "failed" ? "execution_failed_cause_unknown" : e.passed ? "passed" : "acceptance_pending_or_failed" },
    };
  }
  retry(actor: string, raw: unknown) {
    this.owner(actor);
    const data = z.object({ step: stepSchema, previousAttemptId: z.guid(), clientRequestId: z.guid() }).strict().parse(raw);
    const suite = this.current();
    if (!suite) throw Error("配置已变化，请重新检查并预览");
    const duplicate = this.store.all<QoderAttempt>(this.attemptKind).find(a => a.suiteId === suite.id && a.clientRequestId === data.clientRequestId);
    if (duplicate) {
      if (duplicate.step !== data.step || duplicate.previousAttemptId !== data.previousAttemptId || suite.steps[data.step]?.attemptId !== duplicate.id)
        throw Error("重试标识冲突或旧页面已过期");
      return this.store.get<ExecutionRequest>("execution_request", duplicate.requestId);
    }
    if (suite.steps[data.step]?.attemptId !== data.previousAttemptId) throw Error("旧页面已过期，请刷新；未建立新请求");
    if (!this.retryable(this.evidence(suite, data.step))) throw Error("只有明确结束且未通过的尝试可以重试");
    return this.prepare(actor, { step: data.step }, data);
  }
  prepare(actor: string, raw: unknown, retry?: { previousAttemptId: string; clientRequestId: string }) {
    this.owner(actor);
    const { step } = z.object({ step: stepSchema }).strict().parse(raw);
    const report = this.report(),
      c = this.connection();
    if (
      !this.safetyReady(report) ||
      !c ||
      c.state !== "enabled" ||
      c.health !== "ready" ||
      c.verificationFingerprint !== this.fingerprint(report!)
    )
      throw Error("运行时权限检查未通过，不能创建验收调用");
    if (
      this.connections.checking ||
      this.store.all<Run>("run").some((r) => active.has(r.state))
    )
      throw Error("有在途或待核实运行，不自动排队");
    const chosen =
      step === "review"
        ? this.store
            .all<AgentConnection>("agent_connection")
            .find(
              (c) =>
                c.agent === "codex" &&
                c.ownerId === actor &&
                c.state === "enabled" &&
                c.health === "ready",
            )
        : c;
    const model = step === "review" ? "gpt-6-luna" : this.model;
    if (!chosen?.models?.some((m) => m.id === model))
      throw Error(`本次指定模型 ${model} 不在已检查目录中；未替换模型`);
    return this.store.transaction(() => {
      let suite = this.current();
      if (!suite) {
        const project = this.connections.collab.createProject(actor, {
          name: this.label + " 接入验收样本",
          visibility: "private",
          description: "固定非敏感样本；每一步另行确认，不自动追加调用。",
        });
        suite = this.store.put<Suite>(this.suiteKind, {
          id: id(),
          projectId: project.id,
          ownerId: actor,
          connectionId: c.id,
          fingerprint: c.verificationFingerprint!,
          simulated: this.engine.simulated,
          createdAt: now(),
          steps: {},
        });
      }
      const existing = suite.steps[step];
      if (existing && !retry)
        return this.store.get<ExecutionRequest>(
          "execution_request",
          existing.requestId,
        );
      for (const prior of steps.slice(0, steps.indexOf(step)))
        if (!this.evidence(suite, prior).passed)
          throw Error("请先完成前一步，不能自动接力");
      const clientRequestId = retry?.clientRequestId ?? id();
      const code = suite.steps.code ? this.evidence(suite, "code") : undefined;
      let task: Task;
      if (step === "review")
        task = this.store.get<Task>("task", suite.steps.code!.taskId);
      else {
        task = this.engine.createTask(
          {
            ...this.samples[step],
            developer: this.product,
            reviewer: "codex",
            developerConnectionId: c.id,
            kind: step === "answer" ? "discussion" : step,
            questionTargets:
              step === "answer"
                ? [{ connectionId: c.id, model, effort: this.product === 'zcode' ? 'low' : undefined, requestId: clientRequestId }]
                : undefined,
            conversationMode: "grounded",
            fixedInput:
              step === "answer"
                ? "请逐字复制下面这一行作为完整回答，只输出该行，不添加标点、解释或其他内容；不要使用工具：\n" + this.label + " 问答验收完成"
                : undefined,
          },
          suite.projectId,
          actor,
        );
        task = this.store.put("task", { ...task, validationStep: step });
      }
      suite = this.store.put(this.suiteKind, {
        ...suite,
        steps: {
          ...suite.steps,
          [step]: { taskId: task.id, requestId: "", clientRequestId },
        },
      });
      const request = this.connections.collab.createRequest(task.id, actor, {
        requestId: clientRequestId,
        connectionId: chosen.id,
        model,
        effort: this.product === 'zcode' && step !== 'review' ? 'low' : undefined,
        role:
          step === "answer"
            ? "answer"
            : step === "review"
              ? "review"
              : "develop",
        versionId: step === "review" ? code?.version?.id : undefined,
        useSkill: false,
        allowTests: step === "code",
        feedback: step === "review" ? this.samples.review.goal : "",
      });
      const attempt = this.store.put<QoderAttempt>(this.attemptKind, {
        id: id(), suiteId: suite.id, step, taskId: task.id, requestId: request.id,
        clientRequestId, createdAt: now(), previousAttemptId: retry?.previousAttemptId,
      });
      this.store.put(this.suiteKind, {
        ...suite,
        steps: {
          ...suite.steps,
          [step]: { taskId: task.id, requestId: request.id, clientRequestId, attemptId: attempt.id },
        },
      });
      return request;
    });
  }
  async verifyCode(actor: string) {
    this.owner(actor);
    const suite = this.current();
    if (!suite) throw Error("未找到当前验收");
    const e = this.evidence(suite, "code");
    if (!e.version || e.run?.state !== "succeeded") throw Error("请先取得完整代码与项目测试证据");
    if (this.connections.checking || this.store.all<Run>("run").some(r => active.has(r.state))) throw Error("有在途或待核实运行");
    this.connections.checking = true;
    try {
      const test = await checkTodoContract(this.engine.root, e.version);
      this.store.put("version", {...e.version, platformAcceptance:{policy:todoContractPolicy,test}});
      this.store.put(this.suiteKind, { ...suite, functionalCheck: {
        versionId: e.version.id, hash: e.version.hash, policy: todoContractPolicy, test,
      } });
      return { test, passed: test.status === "passed" };
    } finally { this.connections.checking = false; }
  }
  async verifyExport(actor: string) {
    this.owner(actor);
    const suite = this.current();
    if (!suite || !steps.every((step) => this.evidence(suite, step).passed))
      throw Error("四步验收尚未完成");
    const code = this.evidence(suite, "code"),
      version = code.version!;
    const task = this.store.get<Task>("task", version.taskId);
    if (task.adoptedVersionId !== version.id)
      throw Error("请先人工查看、采纳并导出验收代码版本");
    const exported = this.store
      .all<ExportManifest>("export")
      .filter(
        (e) =>
          e.taskId === task.id && e.versionId === version.id && e.available,
      )
      .at(-1);
    if (
      !exported ||
      dirname(resolve(exported.path)) !== resolve(this.engine.root, "exports")
    )
      throw Error("未找到平台内的对应导出副本");
    if (
      this.connections.checking ||
      this.store.all<Run>("run").some((r) => active.has(r.state))
    )
      throw Error("有执行或检查进行中，请稍后核验");
    this.connections.checking = true;
    let target: string | undefined;
    try {
      const files = await collect(exported.path, true);
      if (
        fileHash(files) !== version.hash ||
        fileHash(example) !==
          fileHash(
            this.engine.preview(task.id, {
              requestId: suite.steps.code!.clientRequestId,
              role: "develop",
              connectionId: suite.connectionId,
              model: this.model,
              noteIds: [],
              feedback: "",
              useSkill: false,
              allowTests: true,
            }).files,
          )
      )
        throw Error("导出或基线校验不一致");
      await mkdir(join(this.engine.root, "tmp"), { recursive: true });
      target = await mkdtemp(
        join(this.engine.root, "tmp", "qoder-export-check-"),
      );
      await materialize(target, files);
      const test = await runTests(target);
      const functionalTest = await checkTodoContract(this.engine.root, version);
      if (
        test.status !== "passed" ||
        test.exitCode !== 0 ||
        test.codeHash !== version.hash ||
        test.afterCodeHash !== version.hash ||
        fileHash(await collect(exported.path, true)) !== version.hash ||
        functionalTest.status !== "passed"
      )
        throw Error("导出副本的独立测试或测试前后文件校验未通过");
      this.store.put(this.suiteKind, {
        ...suite,
        exportCheck: {
          exportId: exported.id,
          versionId: version.id,
          hash: version.hash,
          test,
        },
      });
      return { status: "passed", versionId: version.id, test };
    } finally {
      if (target) await rm(target, { recursive: true, force: true });
      this.connections.checking = false;
    }
  }
  release(actor: string) {
    this.owner(actor);
    const state = this.status(actor),
      c = this.connection(),
      suite = this.current();
    if (
      !state.canRelease ||
      !c ||
      !suite ||
      c.health !== "ready" ||
      c.state !== "enabled"
    )
      throw Error(
        "真实验收、独立导出核验或当前连接检查未通过，不能开放日常使用",
      );
    if (c.releaseState === "ready") return state;
    if (
      this.connections.checking ||
      this.store.all<Run>("run").some((r) => active.has(r.state))
    )
      throw Error("请先核实所有在途执行");
    this.store.transaction(() => {
      this.store.put(this.suiteKind, { ...suite, releasedAt: suite.releasedAt ?? now() });
      this.store.put("agent_connection", {
        ...c,
        releaseState: "ready",
        realTaskVerified: true,
        // Rechecking an already released stable adapter must preserve the
        // owner's existing project grants. A first release still grants none.
        projectIds: suite.releasedAt ? [...(c.projectIds ?? [])] : [],
        configVersion: (c.configVersion ?? 1) + 1,
      });
      this.store.put("product_inspection", { ...this.report()!, executable: true, realTaskVerified: true });
    });
    return this.status(actor);
  }
}
