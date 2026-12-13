import { z } from "zod";
import type {
  AgentConnection,
  CodeVersion,
  ExecutionRequest,
  GoalAssignment,
  GoalGrant,
  PlanVersion,
  Run,
  Task,
  WorkGoal,
} from "../../../packages/contracts/src/index.js";
import type { Collab } from "./collab.js";
import { startSchema } from "./engine.js";
import { hash, redact } from "./files.js";
import { id, now } from "./store.js";
import { resolveSkills } from "./skills.js";
import { Continuations } from './continuity.js';
import { goalRelations } from './goal-relations.js';
import {assertDeviceGoalConnection,assertDeviceGoalConfiguration} from './device-goal.js';

const choice = z
  .object({
    connectionId: z.string(),
    model: z.string().min(1),
    effort: startSchema.shape.effort,
  })
  .strict();
const input = z
  .object({
    clientId: z.guid(),
    planVersionId: z.guid(),
    baseVersionId: z.guid().optional(),
    skillVersionIds: z.array(z.guid()).max(5).default([]),
    developer: choice,
    reviewer: choice.optional(),
    maxSteps: z.number().int().min(1).max(10).default(3),
    maxMinutes: z.number().int().min(1).max(120).default(30),
    allowTests: z.boolean().default(false),
    allowRevision: z.boolean().default(false),
    continuityVersion: z.literal(1).optional(),
  })
  .strict();
const inFlight = new Set([
  "queued",
  "running",
  "waiting_approval",
  "stopping",
  "unknown",
]);

/** One bounded scheduler. All model work still uses Collab's requests and Engine's tools. */
export class Goals {
  private closing = false;
  private advancing = new Set<string>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  constructor(public collab: Collab) {
    const engine = collab.engine;
    for (const g of this.store.all<WorkGoal>("work_goal")) {
      if (g.state === "running")
        this.store.put("work_goal", {
          ...g,
          state: "paused",
          reason: "服务重启；请核实状态并重新授权",
          pauseRequested: true,
        });
      this.revoke(g.id);
    }
    for (const q of this.store
      .all<any>("pending_question")
      .filter((q) => q.state === "pending"))
      this.store.put("pending_question", { ...q, state: "expired" });
    const prior = engine.publishAllowed;
    engine.publishAllowed = (run) =>
      prior?.(run) !== false &&
      (!run.goalId ||
        this.valid(this.store.get<WorkGoal>("work_goal", run.goalId)));
    engine.deviceGoalAdmission = (task,connection,data,metadata) => {
      const g=this.store.get<WorkGoal>('work_goal',metadata.goalId);
      this.assertSupportedConnections(g);
      const a=g.runIds.length===0?g.developer:g.reviewer;
      const request=metadata.executionRequestId
        ?this.store.get<ExecutionRequest>('execution_request',metadata.executionRequestId):undefined;
      if(g.taskId!==task.id||g.state!=='running'||g.pauseRequested||!this.valid(g)||g.runIds.length>=2||
        !a||a.connectionId!==connection.id||metadata.confirmedById!==a.ownerId||metadata.requestedById!==g.ownerId||
        data.model!==a.model||data.effort!==a.effort||data.role!==(g.runIds.length===0?'develop':'review')||
        data.planVersionId!==g.planVersionId||JSON.stringify(data.skillVersionIds)!==JSON.stringify(g.skillVersionIds)||
        data.versionId!==g.latestVersionId||metadata.delegationGrantId||
        !request||request.state!=='pending'||request.goalId!==g.id||request.continuationId!==metadata.continuationId||
        !metadata.continuationId||g.continuationIds?.at(-1)!==metadata.continuationId||
        JSON.stringify(startSchema.parse(request.data))!==JSON.stringify(data))
        throw Error('设备 Goal 只能执行当前已授权的准确步骤，不能借用旧目标直接调用');
      const remaining=Date.parse(g.deadline!)-Date.now();
      if(remaining<1000)throw Error('设备接力累计时限已用完');
      return Math.min(remaining,connection.deviceGrant!.goalPolicy!.maxStepDurationMs);
    };
    engine.bus.on("run-settled", (runId: string) => {
      if (this.closing) return;
      const run = this.store.get<Run>("run", runId);
      if (run.goalId) void this.advance(run.goalId).catch(() => {});
    });
    engine.bus.on("authorization-changed", () => this.reconcile());
    engine.bus.on('work-relations-changed',()=>{if(!this.closing)this.reconcile();});
  }
  get store() {
    return this.collab.store;
  }
  get(key: string, actor: string) {
    const g = this.store.get<WorkGoal>("work_goal", key);
    this.collab.project(g.projectId, actor);
    return g;
  }
  list(taskId: string, actor: string) {
    this.collab.task(taskId, actor);
    this.reconcile();
    return this.store
      .all<WorkGoal>("work_goal")
      .filter((g) => g.taskId === taskId)
      .map((g) => ({
        ...g,
        workRelations:g.continuityVersion===1?(()=>{
          const relation=goalRelations(this.store,this.store.get<Task>('task',g.taskId));
          return {...relation,matches:relation.hash===g.workRelationHash};
        })():undefined,
        grants: this.store
          .all<GoalGrant>("goal_grant")
          .filter((a) => a.goalId === g.id)
          .map((a) => ({
            ownerId: a.ownerId,
            valid:
              !a.revokedAt &&
              a.expiresAt > now() &&
              a.scopeHash === g.scopeHash,
          })),
      }));
  }
  create(taskId: string, actor: string, raw: unknown) {
    const task = this.collab.task(taskId, actor);
    this.collab.project(task.projectId, actor, true);
    if (
      task.kind === "discussion" ||
      task.comparisonId ||
      task.sessionBindingId
    )
      throw Error(
        "Goal 使用独立工程任务；问答、对比分支和会话实验请先另开任务",
      );
    const submitted = input.parse(raw);
    // New Goals always use exact handoffs. The optional input field only
    // supports recovering a previously submitted legacy request below; a
    // client cannot omit it to select the old scheduler or larger limits.
    const d = { ...submitted, continuityVersion: 1 as const };
    const duplicate = this.store
      .all<WorkGoal>("work_goal")
      .find((g) => g.clientId === d.clientId && g.ownerId === actor);
    if (duplicate) {
      if (duplicate.taskId !== taskId) throw Error("请求标识已占用");
      if(duplicate.continuityVersion===1||submitted.continuityVersion===1)
        if(duplicate.creationHash!==hash(JSON.stringify(d)))throw Error('同一目标请求的内容不同');
      return duplicate;
    }
    if(d.maxSteps>3||d.maxMinutes>30)
      throw Error('准确接力首轮最多 3 步、30 分钟；另开目标须重新授权');
    if (
      this.store
        .all<WorkGoal>("work_goal")
        .some(
          (g) =>
            g.taskId === taskId &&
            ["draft", "running", "paused"].includes(g.state),
        )
    )
      throw Error("此任务已有未结束 Goal，请继续或关闭原目标");
    const assign = (c: z.infer<typeof choice>): GoalAssignment => {
      const connection = this.store.get<AgentConnection>(
        "agent_connection",
        c.connectionId,
      );
      const preview=this.collab.engine.preview(
        taskId,
        startSchema.parse({
          requestId: id(),
          role: "develop",
          ...c,
          planVersionId: d.planVersionId,
          skillVersionIds: d.skillVersionIds,
        }),
      );
      assertDeviceGoalConnection(connection,task);
      return {
        ...c,
        ...(connection.deviceId!=='local-mac'?{effort:preview.effort}:{}),
        ownerId: connection.ownerId,
        configVersion: connection.configVersion ?? 1,
        runtimeRef: connection.runtimeRef,
        ...(connection.deviceId!=='local-mac'?{deviceScope:{
          protocolVersion:3 as const,deviceId:connection.deviceId!,approvalId:connection.deviceGrant!.approvalId,
        }}:{}),
      };
    };
    if (
      d.baseVersionId &&
      !this.collab.engine
        .detail(taskId)
        .versions.some((v) => v.id === d.baseVersionId && !v.partial)
    )
      throw Error("起点不是此任务的完整版本");
    const g: WorkGoal = {
      ...d,
      id: id(),
      taskId,
      projectId: task.projectId,
      ownerId: actor,
      developer: assign(d.developer),
      reviewer: d.reviewer ? assign(d.reviewer) : undefined,
      scopeHash: "",
      createdAt: now(),
      state: "draft",
      reason: "等待项目负责人启动及各 AI 所有者授权",
      runIds: [],
      nextRole: "develop",
      feedback: "",
      latestVersionId: d.baseVersionId,
      ...(d.continuityVersion===1?{creationHash:hash(JSON.stringify(d)),continuationIds:[],workRelationHash:goalRelations(this.store,task).hash}:{}),
    };
    this.assertSupportedConnections(g);
    g.scopeHash = this.scope(g);
    return this.store.transaction(()=>{
      this.store.put("work_goal",g);
      return this.checkpoint(g);
    });
  }
  private checkpoint(g:WorkGoal) {
    if(g.continuityVersion!==1)return g;
    const view=new Continuations(this.collab).captureForGoal(g.id);
    const current=this.store.get<WorkGoal>('work_goal',g.id);
    return this.store.put<WorkGoal>('work_goal',{...current,continuationIds:[...new Set([...(current.continuationIds??[]),view.snapshot.id])]});
  }
  private scope(g: WorkGoal) {
    const task = this.store.get<Task>("task", g.taskId);
    return hash(
      JSON.stringify([
        g.taskId,
        task.goal,
        task.criteria,
        task.fileScope,
        task.baselineFiles,
        task.fixedInput,
        task.contextVersionId,
        (task.sourceIds ?? []).map((key) => this.store.get<any>("source", key)),
        (task.messageIds ?? []).map((key) =>
          this.store.get<any>("message", key),
        ),
        g.planVersionId,
        g.skillVersionIds,
        g.developer,
        g.reviewer,
        g.baseVersionId,
        g.maxSteps,
        g.maxMinutes,
        g.allowTests,
        g.allowRevision,
        ...(g.continuityVersion===1?[{continuityVersion:1,workRelationHash:g.workRelationHash}]:[]),
        ...(g.developer.deviceScope?[{localWorkspace:task.localWorkspace??null}]:[]),
      ]),
    );
  }
  private valid(g: WorkGoal, grants = true) {
    try {
      if (
        g.scopeHash !== this.scope(g) ||
        !this.collab.isMember(g.projectId, g.ownerId)
      )
        return false;
      const task = this.store.get<Task>("task", g.taskId);
      this.assertSupportedConnections(g);
      if(g.continuityVersion===1) {
        const relations=goalRelations(this.store,task);
        if(relations.hash!==g.workRelationHash||relations.blockers.length)return false;
      }
      resolveSkills(this.store, task, g.skillVersionIds, task.ownerId);
      const p = this.store.get<PlanVersion>("plan_version", g.planVersionId);
      if (
        p.taskId !== g.taskId ||
        hash(p.content) !== p.hash ||
        !this.store
          .all<any>("plan_approval")
          .some((a) => a.planVersionId === p.id && a.hash === p.hash)
      )
        return false;
      return [g.developer, g.reviewer]
        .filter((a): a is GoalAssignment => Boolean(a))
        .every((a) => {
          const c = this.store.get<AgentConnection>(
            "agent_connection",
            a.connectionId,
          );
          return (
            c.ownerId === a.ownerId &&
            c.configVersion === a.configVersion &&
            JSON.stringify(c.runtimeRef) === JSON.stringify(a.runtimeRef) &&
            c.state === "enabled" &&
            c.health === "ready" &&
            this.collab.isMember(g.projectId, a.ownerId) &&
            this.collab.connectionAuthorized(c, g.projectId, g.ownerId) &&
            c.models?.some(
              (m) =>
                m.id === a.model &&
                (!a.effort || m.supportedReasoningEfforts?.includes(a.effort)),
            ) &&
            (!grants ||
              this.store
                .all<GoalGrant>("goal_grant")
                .some(
                  (t) =>
                    t.goalId === g.id &&
                    t.ownerId === a.ownerId &&
                    t.scopeHash === g.scopeHash &&
                    !t.revokedAt &&
                    t.expiresAt > now(),
                ))
          );
        });
    } catch {
      return false;
    }
  }
  authorize(key: string, actor: string) {
    const g = this.get(key, actor);
    if (![g.developer.ownerId, g.reviewer?.ownerId].includes(actor))
      throw Error("无可授权的有效配置");
    this.assertSupportedConnections(g);
    if(g.continuityVersion===1) {
      const relations=goalRelations(this.store,this.store.get<Task>('task',g.taskId));
      if(relations.hash!==g.workRelationHash)throw Error('工作范围或前置关系已经改变，请建立新的准确接力目标');
      if(relations.blockers.length)throw Error(relations.blockers.join('；').slice(0,1500));
    }
    if (
      ![g.developer.ownerId, g.reviewer?.ownerId].includes(actor) ||
      !["draft", "paused", "exhausted"].includes(g.state) ||
      !this.valid(g, false)
    )
      throw Error("无可授权的有效配置");
    return this.store.put<GoalGrant>("goal_grant", {
      id: `${g.id}:${actor}`,
      goalId: g.id,
      ownerId: actor,
      scopeHash: g.scopeHash,
      createdAt: now(),
      expiresAt: new Date(Date.now() + 86400000).toISOString(),
    });
  }
  start(key: string, actor: string) {
    const g = this.get(key, actor);
    this.collab.project(g.projectId, actor, true);
    if (g.state === "running") return g;
    this.assertSupportedConnections(g);
    if (g.state === "ready" || !this.valid(g))
      throw Error("请取得各 AI 所有者的有效授权");
    if (g.runIds.length >= g.maxSteps || (g.deadline && g.deadline <= now()))
      throw Error("累计限额已用完；调整总限额并重新授权，不会清空历史");
    if (this.store.all<Run>("run").some((r) => inFlight.has(r.state)))
      throw Error("有在途或待核实任务；本目标不会排队自动执行");
    const next: WorkGoal = {
      ...g,
      state: "running",
      reason: "按已批准范围推进",
      pauseRequested: false,
      startedAt: g.startedAt ?? now(),
      deadline:
        g.deadline ?? new Date(Date.now() + g.maxMinutes * 60000).toISOString(),
    };
    this.store.put("work_goal", next);
    this.arm(next);
    void this.advance(key);
    return next;
  }
  private assertSupportedConnections(g: WorkGoal) {
    const task=this.store.get<Task>('task',g.taskId);
    for(const a of [g.developer,g.reviewer])if(a)
      assertDeviceGoalConnection(this.store.get<AgentConnection>('agent_connection',a.connectionId),task,a);
    assertDeviceGoalConfiguration(this.store,g,task);
  }
  control(key: string, actor: string, action: "pause" | "stop" | "close") {
    const g = this.get(key, actor);
    if (![g.ownerId, g.developer.ownerId, g.reviewer?.ownerId].includes(actor))
      throw Error("无权控制此目标");
    this.store.put("work_goal", {
      ...g,
      state: action === "close" ? "exhausted" : "paused",
      pauseRequested: true,
      reason:
        action === "pause"
          ? "暂停后续：当前步骤可以结束"
          : "已撤销后续授权并请求停止",
    });
    if (action !== "pause") {
      this.revoke(key);
      for (const run of this.store
        .all<Run>("run")
        .filter((r) => r.goalId === key && inFlight.has(r.state)))
        void this.collab.engine.stop(run.id).catch(() => {});
    }
    return this.get(key, actor);
  }
  extend(key: string, actor: string, raw: unknown) {
    const g = this.get(key, actor);
    this.collab.project(g.projectId, actor, true);
    if(g.developer.deviceScope&&g.startedAt)
      throw Error('设备两步接力开始后不能延长本机固定时限；请核实结束后另建并授权目标');
    const d = z
      .object({
        maxSteps: z.number().int().min(1).max(10),
        maxMinutes: z.number().int().min(1).max(120),
      })
      .strict()
      .parse(raw);
    if(g.continuityVersion===1&&(d.maxSteps>3||d.maxMinutes>30))throw Error('准确接力首轮最多 3 步、30 分钟');
    if (
      g.state === "running" ||
      g.state === "ready" ||
      this.store
        .all<Run>("run")
        .some((r) => r.goalId === key && inFlight.has(r.state)) ||
      d.maxSteps < g.maxSteps ||
      d.maxMinutes < g.maxMinutes
    )
      throw Error("仅能在明确结束后增加累计上限");
    const updated = {
      ...g,
      ...d,
      state: "paused" as const,
      deadline: g.startedAt
        ? new Date(Date.parse(g.startedAt) + d.maxMinutes * 60000).toISOString()
        : undefined,
      reason: "限额已更新，请各所有者重新授权",
    };
    this.assertSupportedConnections(updated);
    updated.scopeHash = this.scope(updated);
    this.revoke(key);
    return this.store.put("work_goal", updated);
  }
  retryEndedStep(key: string, actor: string) {
    const g = this.get(key, actor);
    this.collab.project(g.projectId, actor, true);
    if(g.developer.deviceScope)
      throw Error('设备两步接力不重复执行已结束步骤；请保留原记录，核实后另建并授权目标');
    const last = g.runIds.at(-1)
      ? this.store.get<Run>("run", g.runIds.at(-1)!)
      : undefined;
    if (
      g.state !== "paused" ||
      !last ||
      !["failed", "stopped"].includes(last.state) ||
      !this.valid(g) ||
      g.runIds.length >= g.maxSteps ||
      g.deadline! <= now()
    )
      throw Error(
        "只可在明确结束、限额内且重新授权后手动重试；未知状态不能重试",
      );
    this.store.put("goal_settled", {
      id: `goal-settled:${last.id}`,
      runId: last.id,
      goalId: key,
      manualRetryBy: actor,
      at: now(),
    });
    return this.start(key, actor);
  }
  private revoke(key: string) {
    for (const a of this.store
      .all<GoalGrant>("goal_grant")
      .filter((a) => a.goalId === key && !a.revokedAt))
      this.store.put("goal_grant", { ...a, revokedAt: now() });
  }
  reconcile() {
    for (const g of this.store.all<WorkGoal>("work_goal"))
      if (
        (g.state === "running" ||
          this.store
            .all<GoalGrant>("goal_grant")
            .some((a) => a.goalId === g.id && !a.revokedAt)) &&
        !this.valid(g, false)
      ) {
        this.revoke(g.id);
        this.store.put("work_goal", {
          ...g,
          state: "paused",
          pauseRequested: true,
          reason: "成员、Skill、连接或前置事项变化；持续授权失效",
        });
        for (const r of this.store
          .all<Run>("run")
          .filter((r) => r.goalId === g.id && inFlight.has(r.state)))
          void this.collab.engine.stop(r.id).catch(() => {});
      }
  }
  private arm(g: WorkGoal) {
    clearTimeout(this.timers.get(g.id));
    const t = setTimeout(
      () => {
        const current = this.store.get<WorkGoal>("work_goal", g.id);
        this.control(g.id, current.ownerId, "stop");
      },
      Math.max(0, Date.parse(g.deadline!) - Date.now()),
    );
    t.unref();
    this.timers.set(g.id, t);
  }
  private async advance(key: string) {
    if (this.closing || this.advancing.has(key)) return;
    this.advancing.add(key);
    try {
      let g = this.store.get<WorkGoal>("work_goal", key);
      const last = g.runIds.at(-1)
        ? this.store.get<Run>("run", g.runIds.at(-1)!)
        : undefined;
      if(last?.state==='unknown'&&g.continuityVersion===1)throw Error('上一步状态待核实；没有重新执行或继续接力');
      if (last && inFlight.has(last.state)) return;
      const settled = this.store
        .all<{ runId: string }>("goal_settled")
        .some((s) => s.runId === last?.id);
      if (last && !settled) {
        if (last.state !== "succeeded")
          throw Error(
            "上一步失败或停止；不自动重试，请检查结果并重新授权后手动重试",
          );
        if (last.role === "review") {
          const match = last.output.match(/GOAL_REVIEW:\s*(\{[^\n]+\})/);
          if (!match)
            throw Error("审阅结论未提供可识别的修订判断，请人工查看报告");
          const result = z
            .object({
              needsRevision: z.boolean(),
              issues: z.array(z.string().max(2000)).max(10),
            })
            .parse(JSON.parse(match[1]));
          if (result.needsRevision) {
            if (!g.allowRevision || !result.issues.length)
              throw Error("审阅需要修订，请人工确认范围");
            g = {
              ...g,
              nextRole: "revise",
              feedback: result.issues.join("\n").slice(0, 7000),
            };
          } else
            g = {
              ...g,
              state: "ready",
              reason: "审阅报告未请求继续修订；等待人工验收与采纳",
            };
        } else {
          if (!last.outputVersionId) throw Error("未保存完整成果");
          const v = this.store.get<CodeVersion>(
            "version",
            last.outputVersionId,
          );
          if (v.partial) throw Error("成果不完整");
          g = { ...g, latestVersionId: v.id };
          const task = this.store.get<Task>("task", g.taskId);
          if (task.kind !== "document") {
            if (!g.allowTests)
              throw Error("尚未授权平台验证，请人工验证后另开任务");
            const test = await this.collab.engine.testVersion(g.taskId, v.id);
            if (this.closing) return;
            if (test.status !== "passed") {
              if (!g.allowRevision)
                throw Error("平台验证未通过，未授权自动修订");
              g = {
                ...g,
                nextRole: "revise",
                feedback: `平台验证未通过：${JSON.stringify(test).slice(0, 6000)}`,
              };
            } else
              g = g.reviewer
                ? { ...g, nextRole: "review", feedback: "" }
                : {
                    ...g,
                    state: "ready",
                    reason: "已验证，等待人工验收；未指定独立审阅",
                  };
          } else
            g = g.reviewer
              ? { ...g, nextRole: "review", feedback: "" }
              : {
                  ...g,
                  state: "ready",
                  reason: "文稿已固定，等待人工核验事实与采纳",
                };
        }
        // Re-read pause/revocation after awaited tests; never overwrite a concurrent stop.
        const current = this.store.get<WorkGoal>("work_goal", key);
        g = {
          ...g,
          pauseRequested: current.pauseRequested,
          state:
            current.pauseRequested && g.state !== "ready" ? "paused" : g.state,
        };
        this.store.transaction(() => {
          this.store.put("goal_settled", {
            id: `goal-settled:${last.id}`,
            runId: last.id,
            goalId: key,
          });
          this.store.put("work_goal", g);
          g=this.checkpoint(g);
        });
      }
      if (this.closing || g.state !== "running" || g.pauseRequested) return;
      if (!this.valid(g)) throw Error("持续授权已失效，请重新检查");
      if (g.runIds.length >= g.maxSteps || g.deadline! <= now()) {
        const ended=this.store.put<WorkGoal>("work_goal", {
          ...g,
          state: "exhausted",
          reason:
            g.nextRole === "review"
              ? "达到限额；最新版本仍需审阅"
              : "达到累计限额，未追加调用",
        });
        this.checkpoint(ended);
        return;
      }
      const a = g.nextRole === "review" ? g.reviewer! : g.developer;
      let feedback =
        g.nextRole === "review"
          ? '只读审阅准确版本。报告后单独一行返回 GOAL_REVIEW:{"needsRevision":false,"issues":[]}，有确切问题才设为 true 并列出依据。不请求新权限。'
          : g.feedback;
      let continuationId:string|undefined;
      if(g.continuityVersion===1) {
        // A newer human artifact makes this fail instead of silently selecting it.
        g=this.checkpoint(g);
        continuationId=g.continuationIds!.at(-1)!;
        feedback+=new Continuations(this.collab).executionContext(continuationId,g.ownerId,g.latestVersionId);
      }
      const request = this.collab.createRequest(g.taskId, g.ownerId, {
        requestId: id(),
        role: g.nextRole,
        connectionId: a.connectionId,
        model: a.model,
        effort: a.effort,
        versionId: g.latestVersionId,
        planVersionId: g.planVersionId,
        skillVersionIds: g.skillVersionIds,
        feedback,
        allowTests: g.allowTests,
      });
      this.store.put("execution_request", { ...request, goalId: g.id,continuationId });
      const run = this.collab.confirmRequest(request.id, a.ownerId, g.id);
      this.store.put("work_goal", {
        ...g,
        runIds: [...g.runIds, run.id],
        reason: `正在执行第 ${g.runIds.length + 1}/${g.maxSteps} 步`,
      });
    } catch (e: any) {
      if (this.closing) return;
      const g = this.store.get<WorkGoal>("work_goal", key);
      this.revoke(key);
      for (const r of this.store
        .all<any>("execution_request")
        .filter((r) => r.goalId === key && r.state === "pending"))
        this.store.put("execution_request", {
          ...r,
          state: "expired",
          closeReason: "持续步骤未启动，请重新授权",
        });
      const paused=this.store.put<WorkGoal>("work_goal", {
        ...g,
        state: "paused",
        reason: redact(e.message).slice(0, 1000),
        pauseRequested: true,
      });
      // A damaged source must not hide the original error or start a retry loop.
      try{this.checkpoint(paused);}catch{}
    } finally {
      this.advancing.delete(key);
      if (
        !this.closing &&
        !["running", "paused"].includes(
          this.store.get<WorkGoal>("work_goal", key).state,
        )
      ) {
        clearTimeout(this.timers.get(key));
        this.timers.delete(key);
      }
    }
  }
  close() {
    this.closing = true;
    for (const g of this.store
      .all<WorkGoal>("work_goal")
      .filter((g) => g.state === "running"))
      this.store.put("work_goal", {
        ...g,
        state: "paused",
        pauseRequested: true,
        reason: "服务停止；须重新授权后继续",
      });
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}
