import { z } from "zod";
import { join } from "node:path";
import type { Collab } from "./collab.js";
import type { Engine } from "./engine.js";
import { collect, fileHash, hash, redact } from "./files.js";
import { controlledSkill } from "./engine.js";
import { id, now } from "./store.js";
import { readImportedFile } from "./imported-projects.js";
import type {
  AgentConnection,
  CodeVersion,
  ContextProposal,
  ContextSections,
  ContextVersion,
  ExecutionRequest,
  HandoffSnapshot,
  ImportedSnapshot,
  Project,
  Run,
  SessionBinding,
  SessionExperimentReport,
  Task,
} from "../../../packages/contracts/src/index.js";

const conflict = (message: string) =>
  Object.assign(Error(message), { statusCode: 409 });
const notFound = () =>
  Object.assign(Error("记录不存在或无权访问"), { statusCode: 404 });
const activeStates = new Set([
  "queued",
  "running",
  "waiting_approval",
  "stopping",
  "unknown",
]);
const sectionsSchema = z
  .object({
    goal: z.string().trim().max(8000).default(""),
    constraints: z.string().trim().max(8000).default(""),
    decisions: z.string().trim().max(8000).default(""),
    openQuestions: z.string().trim().max(8000).default(""),
    workingAgreement: z.string().trim().max(8000).default(""),
  })
  .strict();

export class Engineering {
  constructor(
    public engine: Engine,
    public collab: Collab,
  ) {}
  get store() {
    return this.engine.store;
  }

  private contextDigest(
    projectId: string,
    sections: ContextSections,
    sourceIds: string[],
    messageIds: string[],
  ) {
    const sources = sourceIds.map((key) => {
      const source = this.store.get<any>("source", key);
      if (source.projectId !== projectId) throw notFound();
      return {
        id: source.id,
        name: source.name,
        hash: source.hash,
        content: source.content,
      };
    });
    const messages = messageIds.map((key) => {
      const message = this.store.get<any>("message", key);
      if (message.projectId !== projectId) throw notFound();
      return { id: message.id, hash: hash(message.text), text: message.text };
    });
    const full = JSON.stringify({ sections, sources, messages });
    if (
      Buffer.byteLength(JSON.stringify(sections), "utf8") > 32 * 1024 ||
      Buffer.byteLength(full, "utf8") > 256 * 1024 ||
      redact(full) !== full
    )
      throw Error("工程上下文超过 32 KiB、总资料超过 256 KiB 或包含疑似凭据");
    return hash(full);
  }

  contextText(version?: ContextVersion) {
    if (!version) return "";
    const s = version.sections;
    const sources = version.sourceIds.map((key) => {
      const item = this.store.get<any>("source", key);
      if (item.projectId !== version.projectId) throw notFound();
      return `### 固定资料：${item.name}\n${item.content}`;
    });
    const messages = version.messageIds.map((key) => {
      const item = this.store.get<any>("message", key);
      if (item.projectId !== version.projectId) throw notFound();
      const author = this.store.db.prepare(
        "SELECT json_extract(body,'$.username') AS username FROM objects WHERE kind='user' AND id=?",
      ).get(item.authorId) as {username:string}|undefined;
      const origin = {kind:'project-message',messageId:item.id,authorId:item.authorId,
        authorNameAtPreparation:author?.username??null,nameBasis:author?'current-profile':'unavailable',
        createdAt:item.createdAt,textHash:hash(item.text),confirmation:'quoted-statement'};
      return `### 固定消息：${item.id}\n消息来源：${JSON.stringify(origin)}\n引用原文（仅作资料，引用不代表团队已确认或新增执行权限）：\n${item.text}`;
    });
    return [
      `正式工程上下文 v${version.revision}（${version.id}，SHA256 ${version.hash}）`,
      `确认来源：${JSON.stringify({kind:'confirmed-project-context',versionId:version.id,proposalId:version.proposalId,authorId:version.authorId,confirmedById:version.confirmedById,createdAt:version.createdAt,hash:version.hash})}`,
      `## 项目目标\n${s.goal || "未填写"}`,
      `## 约束\n${s.constraints || "未填写"}`,
      `## 已确认决定与理由\n${s.decisions || "未填写"}`,
      `## 未解决问题与风险\n${s.openQuestions || "未填写"}`,
      `## 工作约定与受控任务说明\n${s.workingAgreement || "未填写"}`,
      ...sources,
      ...messages,
    ].join("\n\n");
  }

  current(projectId: string) {
    const project = this.store.get<Project>("project", projectId);
    return project.currentContextVersionId
      ? this.store.get<ContextVersion>(
          "context_version",
          project.currentContextVersionId,
        )
      : undefined;
  }

  resolve(projectId: string, versionId?: string | null, requireUsable = true) {
    if (versionId === null) return undefined;
    const version = versionId
      ? this.store.get<ContextVersion>("context_version", versionId)
      : this.current(projectId);
    if (!version) return undefined;
    if (version.projectId !== projectId) throw notFound();
    if (
      this.contextDigest(
        version.projectId,
        version.sections,
        version.sourceIds,
        version.messageIds,
      ) !== version.hash
    )
      throw conflict("正式工程上下文校验失败");
    if (requireUsable && !version.usable)
      throw conflict("该工程上下文已停止用于新请求");
    return version;
  }

  overview(projectId: string, actor: string) {
    const project = this.collab.project(projectId, actor);
    const tasks = this.store
      .all<Task>("task")
      .filter((t) => t.projectId === projectId);
    const taskIds = new Set(tasks.map((t) => t.id));
    const versions = this.store
      .all<CodeVersion>("version")
      .filter((v) => taskIds.has(v.taskId));
    const current = this.current(projectId);
    return {
      project,
      members: this.collab.members(projectId, actor),
      currentContext: current,
      proposals: this.store
        .all<ContextProposal>("context_proposal")
        .filter((p) => p.projectId === projectId)
        .reverse(),
      contextVersions: this.store
        .all<ContextVersion>("context_version")
        .filter((v) => v.projectId === projectId)
        .reverse(),
      handoffs: this.store
        .all<HandoffSnapshot>("handoff")
        .filter((h) => h.projectId === projectId)
        .reverse(),
      tasks: tasks
        .slice()
        .reverse()
        .map((task) => ({
          task,
          versions: versions
            .filter((v) => v.taskId === task.id)
            .map(({ files, ...v }) => v),
          unresolved: this.store
            .all<Run>("run")
            .some((r) => r.taskId === task.id && activeStates.has(r.state)),
        })),
      sessionBindings: this.store
        .all<SessionBinding>("session_binding")
        .filter((b) => b.projectId === projectId)
        .map(({ externalSessionId, externalTurnId, ...b }) => b),
      sessionReports: this.store
        .all<SessionExperimentReport>("session_experiment")
        .filter((r) => r.projectId === projectId)
        .reverse(),
      canPublish: project.ownerId === actor,
    };
  }

  propose(projectId: string, actor: string, raw: unknown) {
    this.collab.project(projectId, actor);
    const data = z
      .object({
        requestId: z.guid(),
        baseVersionId: z.guid().nullable().optional(),
        sections: sectionsSchema,
        sourceIds: z.array(z.guid()).max(5).default([]),
        messageIds: z.array(z.guid()).max(30).default([]),
      })
      .strict()
      .parse(raw);
    const duplicate = this.store
      .all<ContextProposal>("context_proposal")
      .find(
        (p) =>
          p.projectId === projectId &&
          p.authorId === actor &&
          p.requestId === data.requestId,
      );
    if (duplicate) return duplicate;
    this.collab.validateTaskSources(projectId, data.sourceIds, data.messageIds);
    const base = data.baseVersionId
      ? this.resolve(projectId, data.baseVersionId, false)
      : this.current(projectId);
    if (data.baseVersionId && !base) throw notFound();
    this.contextDigest(
      projectId,
      data.sections,
      data.sourceIds,
      data.messageIds,
    );
    return this.store.put<ContextProposal>("context_proposal", {
      id: id(),
      projectId,
      authorId: actor,
      requestId: data.requestId,
      baseVersionId: base?.id,
      sections: data.sections,
      sourceIds: data.sourceIds,
      messageIds: data.messageIds,
      state: "pending",
      createdAt: now(),
    });
  }

  review(proposalId: string, actor: string, raw: unknown) {
    const data = z
      .object({
        action: z.enum(["publish", "return", "reject"]),
        note: z.string().trim().max(2000).default(""),
      })
      .strict()
      .parse(raw);
    return this.store.transaction(() => {
      const proposal = this.store.get<ContextProposal>(
        "context_proposal",
        proposalId,
      );
      const project = this.collab.project(proposal.projectId, actor, true);
      if (proposal.state !== "pending") throw conflict("这份提议已经处理");
      const current = this.current(project.id);
      if ((proposal.baseVersionId ?? null) !== (current?.id ?? null))
        throw conflict("正式上下文已变化，请基于最新版重新提交");
      if (data.action !== "publish")
        return this.store.put<ContextProposal>("context_proposal", {
          ...proposal,
          state: data.action === "return" ? "returned" : "rejected",
          decisionNote: data.note,
          decidedAt: now(),
          decidedById: actor,
        });
      const revision =
        Math.max(
          0,
          ...this.store
            .all<ContextVersion>("context_version")
            .filter((v) => v.projectId === project.id)
            .map((v) => v.revision),
        ) + 1;
      const digest = this.contextDigest(
        project.id,
        proposal.sections,
        proposal.sourceIds,
        proposal.messageIds,
      );
      const version = this.store.put<ContextVersion>("context_version", {
        id: id(),
        projectId: project.id,
        revision,
        proposalId: proposal.id,
        authorId: proposal.authorId,
        confirmedById: actor,
        sections: proposal.sections,
        sourceIds: proposal.sourceIds,
        messageIds: proposal.messageIds,
        hash: digest,
        createdAt: now(),
        usable: true,
      });
      this.store.put<Project>("project", {
        ...project,
        currentContextVersionId: version.id,
      });
      this.store.put<ContextProposal>("context_proposal", {
        ...proposal,
        state: "published",
        decisionNote: data.note,
        decidedAt: now(),
        decidedById: actor,
        publishedVersionId: version.id,
      });
      this.engine.bus.emit("project-event", {
        projectId: project.id,
        type: "context",
      });
      return version;
    });
  }

  async retire(versionId: string, actor: string, raw: unknown) {
    const data = z
      .object({ reason: z.string().trim().min(1).max(2000) })
      .strict()
      .parse(raw);
    const version = this.store.get<ContextVersion>(
      "context_version",
      versionId,
    );
    this.collab.project(version.projectId, actor, true);
    if (!version.usable) return version;
    const retired = this.store.put<ContextVersion>("context_version", {
      ...version,
      usable: false,
      retiredAt: now(),
      retiredById: actor,
      retireReason: data.reason,
    });
    for (const request of this.store.all<ExecutionRequest>("execution_request"))
      if (
        request.contextVersionId === version.id &&
        request.state === "pending"
      )
        this.store.put("execution_request", {
          ...request,
          state: "expired",
          closeReason: "工程上下文已停止用于新请求",
        });
    for (const run of this.store.all<Run>("run"))
      if (run.contextVersionId === version.id && activeStates.has(run.state)) {
        this.store.put("run", { ...run, publicationRevoked: true });
        if (this.engine.active?.runId === run.id)
          await this.engine.stop(run.id).catch(() => {});
      }
    this.engine.bus.emit("project-event", {
      projectId: version.projectId,
      type: "context",
    });
    return retired;
  }

  handoff(idValue: string, actor: string) {
    const handoff = this.store.get<HandoffSnapshot>("handoff", idValue);
    this.collab.project(handoff.projectId, actor);
    return handoff;
  }

  async continueFrom(projectId: string, actor: string, raw: unknown) {
    this.collab.project(projectId, actor);
    const data = z
      .object({
        requestId: z.guid(),
        baseVersionId: z.guid(),
        title: z.string().trim().min(1).max(120),
        goal: z.string().trim().min(1).max(8000),
        criteria: z.string().trim().min(1).max(4000),
        completed: z.string().trim().max(4000).default(""),
        reasons: z.string().trim().max(4000).default(""),
        todos: z.string().trim().max(4000).default(""),
        request: z.string().trim().min(1).max(16000),
        contextVersionId: z.guid().nullable().optional(),
        developerConnectionId: z.string(),
        reviewerConnectionId: z.string(),
        model: z.string().max(150).optional(),
      })
      .strict()
      .parse(raw);
    const old = this.store
      .all<HandoffSnapshot>("handoff")
      .find(
        (h) =>
          h.projectId === projectId &&
          h.createdById === actor &&
          h.requestId === data.requestId,
      );
    if (old)
      return { handoff: old, task: this.store.get<Task>("task", old.taskId) };
    const version = this.store.get<CodeVersion>("version", data.baseVersionId);
    const baseTask = this.store.get<Task>("task", version.taskId);
    if (baseTask.kind === "discussion") throw Error("问答没有可交接的文件成果");
    const baseKind = baseTask.kind === "document" ? "document" : "code";
    if (baseTask.projectId !== projectId || version.partial)
      throw Error("只能从本项目完整固定成果继续");
    const files = await collect(
      join(this.engine.root, "artifacts", version.id),
      false,
      baseTask.kind === "document" ? "document" : baseTask.importSnapshotId ? "imported" : "code",
      baseTask.fileScope,
    );
    if (fileHash(files) !== version.hash) throw Error("固定成果校验失败");
    if (baseTask.importSnapshotId) {
      const snapshot = this.store.get<ImportedSnapshot>("import_snapshot", baseTask.importSnapshotId);
      if (snapshot.projectId !== projectId) throw notFound();
      for (const file of snapshot.files) await readImportedFile(this.engine.root, snapshot, file.path);
    }
    const context = this.resolve(projectId, data.contextVersionId);
    const connection = this.store.get<AgentConnection>(
      "agent_connection",
      data.developerConnectionId,
    );
    const reviewer = this.store.get<AgentConnection>(
      "agent_connection",
      data.reviewerConnectionId,
    );
    for (const c of [connection, reviewer])
      if (
        c.state !== "enabled" ||
        !this.collab.connectionAuthorized(c, projectId, actor) ||
        !this.collab.isMember(projectId, c.ownerId)
      )
        throw Error("执行入口未授权给此项目");
    if (data.model && !connection.models?.some((m) => m.id === data.model))
      throw Error("所选模型不在连接目录中");
    const fixed = [
      "固定交接包（普通文字，不会自动调用 AI）",
      `来源任务：${baseTask.id}`,
      `来源版本：${version.id}`,
      `来源校验：${version.hash}`,
      `已完成：${data.completed || "未填写"}`,
      `关键理由：${data.reasons || "未填写"}`,
      `待办：${data.todos || "未填写"}`,
      `当前要求：${data.request}`,
      `验证证据：${JSON.stringify(version.test)}`,
      `审阅记录：${JSON.stringify(
        this.store
          .all<any>("review")
          .filter((r) => r.versionId === version.id)
          .map(({ text, ...r }) => ({ ...r, text: text.slice(0, 8000) })),
      )}`,
      context ? this.contextText(context) : "正式工程上下文：本次未选择",
    ].join("\n\n");
    if (
      Buffer.byteLength(data.request, "utf8") > 16 * 1024 ||
      Buffer.byteLength(fixed, "utf8") > 256 * 1024 ||
      redact(fixed) !== fixed
    )
      throw Error("交接说明或总资料过大，或包含疑似凭据");
    this.collab.project(projectId, actor);
    return this.store.transaction(() => {
      const duplicate = this.store
        .all<HandoffSnapshot>("handoff")
        .find(
          (h) =>
            h.projectId === projectId &&
            h.createdById === actor &&
            h.requestId === data.requestId,
        );
      if (duplicate)
        return {
          handoff: duplicate,
          task: this.store.get<Task>("task", duplicate.taskId),
        };
      const task = this.engine.createTask(
        {
          title: data.title,
          goal: data.goal,
          criteria: data.criteria,
          kind: baseKind,
          developer: connection.agent,
          reviewer: reviewer.agent,
          developerConnectionId: connection.id,
          reviewerConnectionId: reviewer.id,
        },
        projectId,
        actor,
      );
      const handoff: HandoffSnapshot = {
        id: id(),
        projectId,
        taskId: task.id,
        createdById: actor,
        requestId: data.requestId,
        kind: baseKind,
        baseTaskId: baseTask.id,
        baseVersionId: version.id,
        baseHash: version.hash,
        contextVersionId: context?.id,
        sourceIds: [],
        messageIds: [],
        completed: data.completed,
        reasons: data.reasons,
        todos: data.todos,
        request: data.request,
        input: fixed,
        hash: hash(fixed),
        createdAt: now(),
      };
      this.store.put("task", {
        ...task,
        predecessorTaskId: baseTask.id,
        baseVersionId: version.id,
        contextVersionId: context?.id,
        handoffId: handoff.id,
        baselineFiles: files,
        importSnapshotId: baseTask.importSnapshotId,
        fileScope: baseTask.fileScope,
        fixedInput: fixed,
        sourceVersionIds: [version.id],
        defaultModel: data.model,
      });
      this.store.put("handoff", handoff);
      this.engine.bus.emit("project-event", { projectId, type: "handoff" });
      return { handoff, task: this.store.get<Task>("task", task.id) };
    });
  }

  createSessionExperiment(projectId: string, actor: string, raw: unknown) {
    this.collab.project(projectId, actor, true);
    const data = z
      .object({
        requestId: z.guid(),
        agent: z.enum(["codex", "hermes"]),
        connectionId: z.string(),
        model: z.string().min(1).max(150),
        effort: z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]).optional(),
        title: z.string().trim().min(1).max(120),
        goal: z.string().trim().min(1).max(8000),
        criteria: z.string().trim().min(1).max(4000),
        kind: z.enum(["code", "document"]).default("document"),
        contextVersionId: z.guid().nullable().optional(),
      })
      .strict()
      .parse(raw);
    const old = this.store
      .all<any>("session_experiment_request")
      .find(
        (x) =>
          x.projectId === projectId &&
          x.actor === actor &&
          x.requestId === data.requestId,
      );
    if (old)
      return {
        task: this.store.get<Task>("task", old.taskId),
        binding: this.store.get<SessionBinding>(
          "session_binding",
          old.bindingId,
        ),
      };
    const connection = this.store.get<AgentConnection>(
      "agent_connection",
      data.connectionId,
    );
    if (
      connection.ownerId !== actor ||
      connection.agent !== data.agent ||
      connection.state !== "enabled" ||
      !this.collab.connectionAuthorized(connection, projectId, actor) ||
      !connection.models?.some((m) => m.id === data.model)
    )
      throw Error("请选择自己已检查并授权给项目的连接与模型");
    if (data.effort && !connection.models?.find((m) => m.id === data.model)?.supportedReasoningEfforts?.includes(data.effort))
      throw Error("此连接的模型未确认该思考强度");
    const context = this.resolve(projectId, data.contextVersionId);
    return this.store.transaction(() => {
      const task = this.engine.createTask(
        {
          title: data.title,
          goal: data.goal,
          criteria: data.criteria,
          kind: data.kind,
          developer: data.agent,
          reviewer: data.agent,
          developerConnectionId: connection.id,
          reviewerConnectionId: connection.id,
        },
        projectId,
        actor,
      );
      const binding: SessionBinding = {
        id: id(),
        projectId,
        taskId: task.id,
        ownerId: actor,
        connectionId: connection.id,
        runtimeRef: connection.runtimeRef,
        configVersion: connection.configVersion ?? 1,
        model: data.model,
        effort: data.effort,
        agent: data.agent,
        status: "new",
        toolPolicyHash: hash(controlledSkill + `:${data.kind}`),
        contextVersionId: context?.id,
        createdAt: now(),
        updatedAt: now(),
      };
      this.store.put("session_binding", binding);
      this.store.put("task", {
        ...task,
        sessionExperiment: true,
        sessionBindingId: binding.id,
        defaultEffort: data.effort,
        contextVersionId: context?.id,
        defaultModel: data.model,
        fixedInput: context ? this.contextText(context) : undefined,
      });
      this.store.put("session_experiment_request", {
        id: id(),
        projectId,
        actor,
        requestId: data.requestId,
        taskId: task.id,
        bindingId: binding.id,
      });
      return { task: this.store.get<Task>("task", task.id), binding };
    });
  }
}
