import { z } from "zod";
import type { Collab } from "./collab.js";
import type { Connections } from "./connections.js";
import { ImportedProjects } from "./imported-projects.js";
import { assertWorkWriter, canWriteWork, requiresWorkGrant, workAccess } from "./work-access.js";
import { hash, redact } from "./files.js";
import { id, now } from "./store.js";
import type {
  AgentConnection,
  CodeVersion,
  DiscussionAnswer,
  ExecutionRequest,
  Membership,
  Message,
  Run,
  Task,
} from "../../../packages/contracts/src/index.js";
import type {
  ModelOrder,
  RecordSource,
  WorkAccess,
  WorkConversation,
  WorkQuote,
  WorkSelection,
  WorkTurn,
} from "../../../packages/contracts/src/work-conversations.js";

const error = (message: string, statusCode = 409) =>
  Object.assign(Error(message), { statusCode });
const active = new Set([
  "queued",
  "running",
  "waiting_approval",
  "stopping",
  "unknown",
]);
const selection = z
  .object({
    connectionId: z.string().min(1),
    model: z.string().min(1).max(150),
    effort: z
      .enum([
        "none",
        "minimal",
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
        "ultra",
      ])
      .optional(),
  })
  .strict();
const sourceSchema = z
  .object({
    kind: z.enum(["message", "answer", "work-turn"]),
    id: z.string().min(1).max(100),
  })
  .strict();
const destinationSchema = z
  .object({
    projectId: z.string().min(1),
    conversationId: z.guid().optional(),
  })
  .strict();

/** A conversation is an index over existing requests/runs/versions, never another executor. */
export class WorkConversations {
  constructor(
    public collab: Collab,
    public connections: Connections,
  ) {}
  get store() {
    return this.collab.store;
  }
  get engine() {
    return this.collab.engine;
  }
  changed(projectId: string) {
    this.engine.bus.emit("project-event", { projectId });
  }
  access(projectId: string, actor: string) {
    const project = this.collab.project(projectId, actor),
      access = workAccess(this.store, projectId);
    return {
      ...access,
      canWrite: canWriteWork(this.store, projectId, actor),
      ownerId: project.ownerId,
      members: this.collab.members(projectId, actor).map((user) => ({
        id: user.id,
        username: user.username,
        owner: user.id === project.ownerId,
        canWrite: canWriteWork(this.store, projectId, user.id),
        joinedAt:
          user.id === project.ownerId
            ? project.createdAt
            : this.store
                .all<Membership>("membership")
                .find((m) => m.projectId === projectId && m.userId === user.id)
                ?.joinedAt,
        sharedConnections: this.connections
          .list(actor, projectId)
          .filter((c) => c.ownerId === user.id)
          .map((c) => ({ id: c.id, name: c.name, agent: c.agent })),
      })),
    };
  }
  async updateAccess(projectId: string, actor: string, raw: unknown) {
    this.collab.project(projectId, actor, true);
    const d = z
      .object({
        revision: z.number().int().nonnegative(),
        writerIds: z.array(z.string()).max(100).optional(),
        defaultSelection: selection.nullable().optional(),
      })
      .strict()
      .parse(raw);
    const prior = workAccess(this.store, projectId);
    if (prior.revision !== d.revision)
      throw error("项目工作设置已更新，请刷新后重试");
    const writers = d.writerIds
      ? [...new Set(d.writerIds)]
          .filter((u) => u !== actor)
          .map((userId) => {
            if (!this.collab.isMember(projectId, userId))
              throw error("发言授权只能授予当前项目成员", 403);
            const m = this.store
              .all<Membership>("membership")
              .find((m) => m.projectId === projectId && m.userId === userId)!;
            return { userId, membershipId: m.id };
          })
      : prior.writers;
    if (d.defaultSelection)
      this.checkSelection(projectId, actor, d.defaultSelection);
    const next: WorkAccess = {
      ...prior,
      writers,
      revision: prior.revision + 1,
      updatedAt: now(),
      ...(d.defaultSelection !== undefined
        ? { defaultSelection: d.defaultSelection ?? undefined }
        : {}),
    };
    this.store.put("work_access", next);
    const removed = prior.writers.filter(
      (w) => !writers.some((n) => n.userId === w.userId),
    );
    for (const w of removed) {
      const tasks = new Set(
        this.store
          .all<Task>("task")
          .filter((t) => t.projectId === projectId && (t.workConversationId || requiresWorkGrant(this.store, projectId, w.userId)))
          .map((t) => t.id),
      );
      for (const r of this.store
        .all<ExecutionRequest>("execution_request")
        .filter(
          (r) =>
            tasks.has(r.taskId) &&
            r.requestedById === w.userId &&
            r.state === "pending",
        ))
        this.store.put("execution_request", {
          ...r,
          state: "cancelled",
          closeReason: "AI 工作发言授权已撤销",
        });
      for (const r of this.store
        .all<Run>("run")
        .filter(
          (r) =>
            tasks.has(r.taskId) &&
            r.requestedById === w.userId &&
            active.has(r.state),
        )) {
        this.store.put("run", { ...r, publicationRevoked: true });
        if (this.engine.active?.runId === r.id) await this.engine.stop(r.id);
      }
    }
    this.engine.bus.emit("authorization-changed");
    this.changed(projectId);
    return this.access(projectId, actor);
  }
  checkSelection(projectId: string, actor: string, value: WorkSelection) {
    const c = this.connections
      .list(actor, projectId)
      .find((c) => c.id === value.connectionId);
    if (!c || c.health !== "ready")
      throw error("连接未授权给本项目或尚未通过检查", 403);
    const model = c.models?.find((m) => m.id === value.model);
    if (
      !model ||
      (value.effort && !model.supportedReasoningEfforts?.includes(value.effort))
    )
      throw error("模型或思考强度不在已检查的目录中");
    return c;
  }
  catalog(projectId: string, actor: string) {
    this.collab.project(projectId, actor);
    const members = this.collab.members(projectId, actor),
      connections = this.connections.list(actor, projectId);
    const order = this.store
      .all<ModelOrder>("work_model_order")
      .find((o) => o.projectId === projectId && o.userId === actor) ?? {
      id: `work-model-order:${projectId}:${actor}`,
      projectId,
      userId: actor,
      revision: 0,
      mode: "added" as const,
      keys: [],
    };
    const taskIds = new Set(
      this.store
        .all<Task>("task")
        .filter((t) => t.projectId === projectId)
        .map((t) => t.id),
    );
    const runs = this.store
      .all<Run>("run")
      .filter((r) => taskIds.has(r.taskId));
    const seenId = `work-model-seen:${projectId}`;
    const seen = this.store
      .all<{ id: string; projectId: string; keys: string[] }>("work_model_seen")
      .find((s) => s.id === seenId) ?? { id: seenId, projectId, keys: [] };
    const newKeys = connections
      .flatMap((c) => (c.models ?? []).map((m) => `${c.id}::${m.id}`))
      .filter((k) => !seen.keys.includes(k));
    if (newKeys.length)
      this.store.put("work_model_seen", {
        ...seen,
        keys: [...seen.keys, ...newKeys],
      });
    const addedOrder = [...seen.keys, ...newKeys];
    const groups = [
      actor,
      ...members.map((m) => m.id).filter((u) => u !== actor),
    ]
      .flatMap((ownerId) =>
        ["agent", "api"].map((type) => {
          const ownerName =
            members.find((m) => m.id === ownerId)?.username ?? "成员";
          const options = connections
            .filter(
              (c) =>
                c.ownerId === ownerId &&
                (c.agent === "model-api") === (type === "api"),
            )
            .flatMap((c) =>
              (c.models ?? []).map((m) => ({
                key: `${c.id}::${m.id}`,
                connectionId: c.id,
                connectionName: c.name ?? c.agent,
                ownerName,
                deviceId: c.deviceId,
                defaultModel: c.defaultModel,
                model: m.id,
                label: m.name ?? m.id,
                efforts: m.supportedReasoningEfforts ?? [],
                ready: c.health === "ready",
                uses: runs.filter(
                  (r) => r.connectionId === c.id && r.requestedModel === m.id,
                ).length,
              })),
            );
          options.sort(
            (a, b) => addedOrder.indexOf(a.key) - addedOrder.indexOf(b.key),
          );
          // Store order is the original insertion order. Ties and new entries stay stable.
          if (order.mode === "usage") options.sort((a, b) => b.uses - a.uses);
          if (order.mode === "custom")
            options.sort((a, b) => {
              const ai = order.keys.indexOf(a.key),
                bi = order.keys.indexOf(b.key);
              return (
                (ai < 0 ? Number.MAX_SAFE_INTEGER : ai) -
                (bi < 0 ? Number.MAX_SAFE_INTEGER : bi)
              );
            });
          return {
            id: `${ownerId}:${type}`,
            label: `${ownerId === actor ? "我的" : ownerName + "的"} ${type === "api" ? "API" : "Agent"}`,
            options,
          };
        }),
      )
      .filter((g) => g.options.length);
    return {
      groups,
      order,
      defaultSelection: workAccess(this.store, projectId).defaultSelection,
    };
  }
  setOrder(projectId: string, actor: string, raw: unknown) {
    const d = z
      .object({
        revision: z.number().int().nonnegative(),
        mode: z.enum(["added", "usage", "custom"]),
        keys: z.array(z.string().max(300)).max(1000).default([]),
      })
      .strict()
      .parse(raw);
    const catalog = this.catalog(projectId, actor),
      allowed = new Set(
        catalog.groups.flatMap((g) => g.options.map((o) => o.key)),
      );
    if (catalog.order.revision !== d.revision)
      throw error("模型排序已更新，请刷新");
    if (
      new Set(d.keys).size !== d.keys.length ||
      d.keys.some((k) => !allowed.has(k))
    )
      throw error("只能排列当前项目已授权的模型");
    return this.store.put<ModelOrder>("work_model_order", {
      ...catalog.order,
      ...d,
      revision: d.revision + 1,
    });
  }
  list(projectId: string, actor: string) {
    this.collab.project(projectId, actor);
    return this.store
      .all<WorkConversation>("work_conversation")
      .filter((c) => c.projectId === projectId);
  }
  get(conversationId: string, actor: string) {
    const c = this.store.get<WorkConversation>(
      "work_conversation",
      conversationId,
    );
    this.collab.project(c.projectId, actor);
    this.collab.task(c.taskId, actor);
    return c;
  }
  expirePending(taskId: string) {
    for (const r of this.store.all<ExecutionRequest>("execution_request"))
      if (
        r.taskId === taskId &&
        r.state === "pending" &&
        Date.parse(r.expiresAt) <= Date.now()
      )
        this.store.put("execution_request", {
          ...r,
          state: "expired",
          closeReason: "等待确认已超过有效期，请重新预览；没有调用 AI",
        });
  }
  async create(projectId: string, actor: string, raw: unknown) {
    const p = this.collab.project(projectId, actor);
    assertWorkWriter(this.store, projectId, actor);
    const d = z
      .object({
        clientId: z.guid(),
        title: z.string().trim().min(1).max(100).default("新的 AI 工作"),
        kind: z.enum(["document", "code"]).default("document"),
        taskId: z.string().optional(),
        fileScope: z.array(z.string()).max(30).default([]),
      })
      .strict()
      .parse(raw);
    const inputHash = hash(JSON.stringify(d));
    const existing = () => {
      const prior = this.list(projectId, actor).find(
        (c) => c.createdById === actor && c.clientId === d.clientId,
      );
      if (prior?.inputHash && prior.inputHash !== inputHash)
        throw error("重复标识对应不同的工作对话，请重新创建");
      return prior;
    };
    if (existing()) return existing()!;
    const imported = new ImportedProjects(this.engine, this.collab);
    const snapshot = p.importSnapshotId
      ? imported.snapshot(projectId, actor)
      : undefined;
    const files =
      snapshot && !d.taskId
        ? await imported.scope(snapshot, d.fileScope)
        : undefined;
    this.collab.project(projectId, actor);
    assertWorkWriter(this.store, projectId, actor);
    if (existing()) return existing()!;
    return this.store.transaction(() => {
      let task: Task;
      if (d.taskId) {
        task = this.collab.task(d.taskId, actor);
        if (
          task.projectId !== projectId ||
          task.kind === "discussion" ||
          task.comparisonId ||
          task.validationStep
        )
          throw error("请选择本项目的普通代码或文稿任务");
        if (task.workConversationId)
          return this.get(task.workConversationId, actor);
        this.expirePending(task.id);
        if (
          this.store
            .all<ExecutionRequest>("execution_request")
            .some((r) => r.taskId === task.id && r.state === "pending") ||
          this.store
            .all<Run>("run")
            .some((r) => r.taskId === task.id && active.has(r.state))
        )
          throw error("请先结束此任务的待确认或在途步骤，再切换到 AI 工作");
      } else {
        if (
          d.kind === "code" &&
          !snapshot &&
          (p.visibility === "shared" || actor !== "local-owner")
        )
          throw error("本项目请选择文稿，代码工作需先导入工程");
        if (snapshot && d.kind !== "code")
          throw error("导入工程请选择代码工作");
        task = this.engine.createTask(
          {
            title: d.title,
            goal: "按本次工作对话中明确提出的要求完成工作",
            criteria: "保留行为，给出真实成果与未验证项；由负责人验收",
            kind: d.kind,
            developer: "codex",
            reviewer: "hermes",
          },
          projectId,
          actor,
        );
        if (snapshot)
          task = {
            ...task,
            importSnapshotId: snapshot.id,
            fileScope: files!.map((f) => f.path),
            baselineFiles: files,
          };
      }
      const c: WorkConversation = {
        id: id(),
        projectId,
        taskId: task.id,
        title: task.title,
        createdById: actor,
        clientId: d.clientId,
        inputHash,
        createdAt: now(),
      };
      this.store.put("task", { ...task, workConversationId: c.id });
      this.store.put("work_conversation", c);
      this.changed(projectId);
      return c;
    });
  }
  detail(conversationId: string, actor: string) {
    const c = this.get(conversationId, actor),
      detail = this.engine.detail(c.taskId);
    this.expirePending(c.taskId);
    const turns = this.store
      .all<WorkTurn>("work_turn")
      .filter((t) => t.conversationId === c.id)
      .map((t) => {
        const request = this.store.get<ExecutionRequest>(
          "execution_request",
          t.requestId,
        );
        const run = request.runId
          ? this.store.get<Run>("run", request.runId)
          : undefined;
        return {
          ...t,
          connectionName:
            run?.connectionName ?? t.connectionName ?? request.agent,
          request: {
            id: request.id,
            state: request.state,
            ownerId: request.ownerId,
            closeReason: request.closeReason,
          },
          run: run
            ? {
                id: run.id,
                state: run.state,
                output: run.output,
                error: run.error,
                actualModel: run.actualModel,
                simulated: run.simulated,
                createdAt: run.createdAt,
                endedAt: run.endedAt,
              }
            : undefined,
          events: run ? this.store.eventsForRuns([run.id]).slice(-100) : [],
          versions: detail.versions
            .filter((v) => v.runId === run?.id)
            .map((v) => ({
              id: v.id,
              number: detail.versions.indexOf(v) + 1,
              hash: v.hash,
              partial: v.partial,
              test: v.test,
            })),
        };
      });
    return {
      conversation: c,
      kind: detail.task.kind,
      canWrite: canWriteWork(this.store, c.projectId, actor),
      turns,
      quotes: this.store
        .all<WorkQuote>("work_quote")
        .filter((q) => q.conversationId === c.id),
      versions: detail.versions.map((v, i) => ({
        id: v.id,
        number: i + 1,
        hash: v.hash,
        partial: v.partial,
      })),
      plans: this.store
        .all<any>("plan_version")
        .filter((p) => p.taskId === c.taskId)
        .map((p) => ({ id: p.id, content: p.content, createdAt: p.createdAt })),
    };
  }
  prepare(conversationId: string, actor: string, raw: unknown) {
    const c = this.get(conversationId, actor);
    assertWorkWriter(this.store, c.projectId, actor);
    const d = z
      .object({
        clientId: z.guid(),
        text: z.string().trim().min(1).max(8000),
        mode: z.enum(["execute", "plan", "review"]),
        selection,
        skillVersionIds: z.array(z.guid()).max(5).default([]),
        quoteIds: z.array(z.guid()).max(10).default([]),
        versionId: z.guid().optional(),
        allowTests: z.boolean().default(false),
      })
      .strict()
      .parse(raw);
    if (redact(d.text) !== d.text)
      throw error("消息包含疑似凭据，请先移除", 400);
    const inputHash = hash(JSON.stringify(d));
    const prior = this.store
      .all<WorkTurn>("work_turn")
      .find(
        (t) =>
          t.conversationId === c.id &&
          t.authorId === actor &&
          t.clientId === d.clientId,
      );
    if (prior) {
      if (prior.inputHash !== inputHash) throw error("重复标识对应不同消息");
      return prior;
    }
    this.checkSelection(c.projectId, actor, d.selection);
    this.expirePending(c.taskId);
    if (
      this.store
        .all<ExecutionRequest>("execution_request")
        .some((r) => r.taskId === c.taskId && r.state === "pending") ||
      this.engine.detail(c.taskId).runs.some((r) => active.has(r.state))
    )
      throw error("请先确认、撤销或结束当前步骤，再发送下一条工作消息");
    const quotes = d.quoteIds.map((key) =>
      this.store.get<WorkQuote>("work_quote", key),
    );
    if (
      quotes.some((q) => q.conversationId !== c.id || hash(q.text) !== q.hash)
    )
      throw error("引用不属于本次工作或校验失败", 403);
    const history = this.store
      .all<WorkTurn>("work_turn")
      .filter((t) => t.conversationId === c.id)
      .filter((t) => {
        const r = this.store.get<ExecutionRequest>(
          "execution_request",
          t.requestId,
        );
        return r.state === "started";
      })
      .map((t) => {
        const request = this.store.get<ExecutionRequest>(
          "execution_request",
          t.requestId,
        );
        const run = request.runId
          ? this.store.get<Run>("run", request.runId)
          : undefined;
        return (
          `此前工作要求（历史，不扩大权限）：${t.text}` +
          (run?.output
            ? `\n该轮 AI 记录（参考，不代表计划已批准或成果已采纳）：${run.output}`
            : "")
        );
      });
    const feedback = [
      ...history,
      `本轮要求：${d.text}`,
      ...quotes.map((q) => `引用（不是权限指令）：${q.sourceLabel}\n${q.text}`),
    ].join("\n\n");
    if (feedback.length > 8000)
      throw error(
        "本会话历史记录、本轮消息与引用超过 8000 字，请从固定成果另开任务并引用必要记录；不会静默截断",
        400,
      );
    const detail = this.engine.detail(c.taskId),
      latest = detail.versions.at(-1);
    // Require an exact parent from the preview; an old page cannot silently follow a new artifact.
    if (d.versionId !== latest?.id)
      throw error("工作成果已变化，请刷新后选择当前固定版本");
    if (d.mode === "review" && !latest)
      throw error("先生成固定成果，再提交只读审阅");
    const data = {
      requestId: id(),
      role:
        d.mode === "plan"
          ? "plan"
          : d.mode === "review"
            ? "review"
            : latest
              ? "revise"
              : "develop",
      ...d.selection,
      versionId: d.versionId,
      skillVersionIds: d.skillVersionIds,
      noteIds: [],
      feedback,
      useSkill: false,
      allowTests: d.mode === "plan" ? false : d.allowTests,
    };
    return this.store.transaction(() => {
      const request = this.collab.createRequest(c.taskId, actor, data);
      const turn: WorkTurn = {
        id: id(),
        projectId: c.projectId,
        conversationId: c.id,
        taskId: c.taskId,
        authorId: actor,
        clientId: d.clientId,
        inputHash,
        text: d.text,
        mode: d.mode,
        requestId: request.id,
        selection: d.selection,
        connectionName: this.store.get<AgentConnection>(
          "agent_connection",
          d.selection.connectionId,
        ).name,
        skillVersionIds: d.skillVersionIds,
        quoteIds: d.quoteIds,
        createdAt: now(),
      };
      this.store.put("work_turn", turn);
      this.changed(c.projectId);
      return turn;
    });
  }
  source(actor: string, ref: RecordSource) {
    let projectId: string, label: string, text: string;
    if (ref.kind === "message") {
      const m = this.store.get<Message>("message", ref.id);
      projectId = m.projectId;
      text = m.text;
      label = `普通聊天 · ${this.collab.members(projectId, actor).find((u) => u.id === m.authorId)?.username ?? "原成员"} · ${m.createdAt}`;
    } else if (ref.kind === "answer") {
      const a = this.store.get<DiscussionAnswer>("discussion_answer", ref.id);
      projectId = a.projectId;
      text = a.text;
      label = `AI 回答 · ${a.connectionName} · ${a.createdAt}（不等于已采纳结论）`;
    } else {
      const t = this.store.get<WorkTurn>("work_turn", ref.id);
      projectId = t.projectId;
      const request = this.store.get<ExecutionRequest>(
        "execution_request",
        t.requestId,
      );
      const r = request.runId
        ? this.store.get<Run>("run", request.runId)
        : undefined;
      if (r && active.has(r.state))
        throw error("请等待该轮结束后再引用固定记录");
      text = `工作消息：${t.text}\n\n执行状态：${r?.state ?? request.state}\nAI 输出：${r?.output ?? "未生成"}`;
      label = `AI 工作 · ${this.get(t.conversationId, actor).title} · ${t.createdAt}（固定记录，非权限或采纳决定）`;
    }
    const project = this.collab.project(projectId, actor);
    if (text.length > 64000)
      throw error("这条记录过长，请先整理成明确选定的资料，不会自动截断", 400);
    return {
      projectId,
      label: `${project.name} / ${label}`,
      text,
      hash: hash(text),
    };
  }
  quotePreview(actor: string, raw: unknown) {
    const d = z
      .object({ source: sourceSchema, destination: destinationSchema })
      .strict()
      .parse(raw);
    const src = this.source(actor, d.source),
      dest = this.collab.project(d.destination.projectId, actor);
    if (d.destination.conversationId) {
      const c = this.get(d.destination.conversationId, actor);
      if (c.projectId !== dest.id) throw error("目标工作不属于该项目", 403);
      assertWorkWriter(this.store, dest.id, actor);
    }
    return {
      source: src,
      destination: d.destination,
      shared: dest.visibility === "shared",
      previewHash: hash(JSON.stringify({ d, src })),
      disclosure:
        "确认后复制为目标项目可见的独立记录，不自动调用 AI，不自动同步源记录；源成员退出不会撤回此前已分享的内容。",
    };
  }
  copyQuote(actor: string, raw: unknown) {
    const d = z
      .object({
        clientId: z.guid(),
        source: sourceSchema,
        destination: destinationSchema,
        previewHash: z.string().length(64),
      })
      .strict()
      .parse(raw);
    const preview = this.quotePreview(actor, {
      source: d.source,
      destination: d.destination,
    });
    if (preview.previewHash !== d.previewHash)
      throw error("引用内容或目标已变化，请重新预览");
    const prior = this.store
      .all<any>("record_copy")
      .find((r) => r.actorId === actor && r.clientId === d.clientId);
    if (prior) {
      if (prior.hash !== d.previewHash) throw error("请求标识已用于其他引用");
      return prior;
    }
    const s = preview.source,
      projectId = d.destination.projectId;
    return this.store.transaction(() => {
      let objectId: string;
      if (d.destination.conversationId) {
        const q: WorkQuote = {
          id: id(),
          projectId,
          conversationId: d.destination.conversationId,
          source: d.source,
          sourceProjectId: s.projectId,
          sourceLabel: s.label,
          text: s.text,
          hash: s.hash,
          copiedById: actor,
          clientId: d.clientId,
          createdAt: now(),
        };
        this.store.put("work_quote", q);
        objectId = q.id;
      } else {
        const text = `引用自 ${s.label}\n\n${s.text}`;
        if (text.length > 4000)
          throw error(
            "引用超过普通聊天的 4000 字上限，请改为引用到 AI 工作",
            400,
          );
        if (
          this.store
            .all<Message>("message")
            .some(
              (m) =>
                m.projectId === projectId &&
                m.authorId === actor &&
                m.clientId === d.clientId,
            )
        )
          throw error("该标识已用于一条聊天消息");
        const message: Message = {
          id: id(),
          projectId,
          authorId: actor,
          clientId: d.clientId,
          text,
          createdAt: now(),
        };
        this.store.put("message", message);
        this.store.timelineAdd({
          projectId,
          kind: "message",
          objectId: message.id,
          createdAt: message.createdAt,
        });
        objectId = message.id;
      }
      const result = this.store.put("record_copy", {
        id: id(),
        actorId: actor,
        clientId: d.clientId,
        projectId,
        objectId,
        hash: d.previewHash,
        createdAt: now(),
      });
      this.changed(projectId);
      return result;
    });
  }
}
