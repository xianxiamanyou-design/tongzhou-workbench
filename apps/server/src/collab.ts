import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { Auth } from "./auth.js";
import { Engine, startSchema } from "./engine.js";
import { hash, redact } from "./files.js";
import { id, now } from "./store.js";
import { assertQoderAccess } from "./qoder-access.js";
import { assertZCodeAccess } from './zcode-access.js';
import {assertDeviceDocumentAccess} from './device-access.js';
import { ExecutionControls } from './execution-control.js';
import { Continuations } from './continuity.js';
import { resolveSkills } from "./skills.js";
import { assertWorkTaskWriter, canWriteWork, requiresWorkGrant } from "./work-access.js";
import { projectActive, projectManagement, assertProjectActive } from "./project-state.js";
import type {
  AgentId,
  AgentConnection,
  ExecutionRequest,
  Invitation,
  Membership,
  Message,
  Note,
  Project,
  Run,
  SourceSnapshot,
  Task,
  User,
  CodeVersion,
} from "../../../packages/contracts/src/index.js";

const denied = () =>
  Object.assign(Error("记录不存在或无权访问"), { statusCode: 404 });
const conflict = (message: string) =>
  Object.assign(Error(message), { statusCode: 409 });
const tokenHash = (token: string) =>
  createHash("sha256").update(token).digest("hex");
const sourceMax = 200 * 1024;

export class Collab {
  readonly controls: ExecutionControls;
  constructor(
    public engine: Engine,
    public auth: Auth,
    public maxProjectMembers = 10,
  ) {
    this.controls = new ExecutionControls(this);
    engine.publishAllowed = (run) => {
      const current = this.store.get<any>("run", run.id);
      const projectId = this.projectForTask(run.taskId).id;
      const c = run.connectionId
        ? this.store.get<AgentConnection>("agent_connection", run.connectionId)
        : undefined;
      const contextOk =
        !run.contextVersionId ||
        (() => {
          try {
            return (
              this.store.get<any>("context_version", run.contextVersionId)
                .usable === true
            );
          } catch {
            return false;
          }
        })();
      if(c?.deviceLocalConnectionId){
        try{assertDeviceDocumentAccess(c,this.store.get<Task>('task',run.taskId),run.requestedModel,run.requestedEffort);}catch{return false;}
      }
      if (c?.agent === "qoder-cn"&&c.deviceId==='local-mac') {
        try { assertQoderAccess(this.store, c, this.store.get<Task>("task", run.taskId), run.requestId, engine.simulated); }
        catch { return false; }
      }
      if(c?.agent === 'zcode'&&c.deviceId==='local-mac') {
        try {assertZCodeAccess(this.store,c,this.store.get<Task>('task',run.taskId),run.requestId,engine.simulated);}
        catch {return false;}
      }
      try { resolveSkills(this.store, this.store.get<Task>("task", run.taskId), run.skillVersionIds ?? [], this.store.get<Task>("task", run.taskId).ownerId); }
      catch { return false; }
      const task = this.store.get<Task>("task", run.taskId);
      try { this.controls.assertRun(current); } catch { return false; }
      if ((task.workConversationId || requiresWorkGrant(this.store,projectId,run.requestedById ?? task.ownerId)) && !canWriteWork(this.store, projectId, run.requestedById ?? task.ownerId)) return false;
      return Boolean(
        !current.publicationRevoked &&
        projectActive(this.store, projectId) &&
        contextOk &&
        (!c ||
          (c.state === "enabled" &&
            this.connectionAuthorized(c, projectId, run.requestedById ?? task.ownerId) &&
            this.isMember(projectId, c.ownerId))) &&
        [run.requestedById, run.confirmedById].every(
          (userId) => !userId || this.isMember(projectId, userId),
        ),
      );
    };
  }
  get store() {
    return this.engine.store;
  }
  connectionAuthorized(connection: AgentConnection, projectId: string, actor?: string) {
    const project = this.store.get<Project>("project", projectId);
    return Boolean((actor === connection.ownerId && this.isMember(projectId, actor)) || connection.projectIds?.includes(projectId) ||
      (project.visibility === "private" && project.ownerId === connection.ownerId));
  }
  project(id: string, userId: string, ownerOnly = false) {
    const project = this.store.get<Project>("project", id);
    if (projectManagement(this.store, id).deleted || (ownerOnly ? project.ownerId !== userId : !this.isMember(id, userId)))
      throw denied();
    return project;
  }
  projectForTask(taskId: string) {
    const task = this.store.get<Task>("task", taskId);
    return this.store.get<Project>("project", task.projectId);
  }
  task(taskId: string, userId: string, ownerOnly = false) {
    const task = this.store.get<Task>("task", taskId);
    this.project(task.projectId, userId, ownerOnly);
    if (this.store.all<any>("task_management").some(s=>s.taskId===taskId&&s.deleted))
      throw Object.assign(Error("此对话已移入回收站，请先恢复"),{statusCode:409});
    return task;
  }
  isMember(projectId: string, userId: string) {
    const user = this.auth
      .users()
      .find((u) => u.id === userId && !u.disabledAt);
    if (!user) return false;
    const project = this.store
      .all<Project>("project")
      .find((p) => p.id === projectId);
    return Boolean(
      project &&
      !projectManagement(this.store, projectId).deleted &&
      (project.ownerId === userId ||
        (project.visibility !== "private" && this.store
          .all<Membership>("membership")
          .some((m) => m.projectId === projectId && m.userId === userId))),
    );
  }
  projects(userId: string) {
    return this.store
      .all<Project>("project")
      .filter((p) => this.isMember(p.id, userId) && projectActive(this.store, p.id));
  }
  createProject(userId: string, input: unknown) {
    const data = z
      .object({
        name: z.string().trim().min(1).max(100),
        description: z.string().trim().max(1000).default(""),
        visibility: z.enum(["private", "shared"]).default("shared"),
      })
      .parse(input);
    return this.store.put<Project>("project", {
      id: id(),
      ownerId: userId,
      name: data.name,
      description: data.description,
      visibility: data.visibility,
      createdAt: now(),
    });
  }
  members(projectId: string, userId: string) {
    const project = this.project(projectId, userId);
    const ids = [
      project.ownerId,
      ...this.store
        .all<Membership>("membership")
        .filter((m) => m.projectId === projectId)
        .map((m) => m.userId),
    ];
    return [...new Set(ids)]
      .map((key) => this.auth.users().find((u) => u.id === key))
      .filter((u): u is User => Boolean(u))
      .map((u) => this.auth.publicUser(u));
  }
  createInvite(projectId: string, userId: string) {
    const project = this.project(projectId, userId, true);
    assertProjectActive(this.store, projectId);
    if (project.visibility !== "shared")
      throw conflict("私人工程须先由负责人明确转为共享项目");
    if (this.members(projectId, userId).length >= this.maxProjectMembers)
      throw conflict(`项目成员已满（最多 ${this.maxProjectMembers} 人）`);
    const token = randomBytes(24).toString("hex");
    const invitation = this.store.put<Invitation>("invitation", {
      id: id(),
      projectId,
      tokenHash: tokenHash(token),
      createdById: userId,
      createdAt: now(),
      expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
      state: "pending",
    });
    return { id: invitation.id, token, expiresAt: invitation.expiresAt };
  }
  private validInvite(token: string) {
    const invitation = this.store
      .all<Invitation>("invitation")
      .find((x) => x.tokenHash === tokenHash(token));
    if (
      !invitation ||
      invitation.state !== "pending" ||
      Date.parse(invitation.expiresAt) < Date.now()
    )
      throw denied();
    assertProjectActive(this.store, invitation.projectId);
    return invitation;
  }
  shareProject(projectId: string, userId: string) {
    const project = this.project(projectId, userId, true);
    if (project.visibility === "shared") return project;
    this.assertNoActiveRuns(projectId);
    const next = this.store.transaction(() => {
      this.closePendingProjectRequests(projectId, "项目转为共享，请重新选择并确认 AI 接收范围");
      for (const connection of this.store.all<AgentConnection>("agent_connection"))
        if (connection.projectIds?.includes(projectId))
          this.store.put("agent_connection", { ...connection,
            projectIds: connection.projectIds.filter((key) => key !== projectId),
            configVersion: (connection.configVersion ?? 1) + 1 });
      this.invalidateBindings(projectId);
      this.store.put("project_transition", { id: id(), projectId, actorId: userId,
        from: "private", to: "shared", createdAt: now() });
      return this.store.put<Project>("project", { ...project, visibility: "shared" });
    });
    this.engine.bus.emit("project-event", { projectId, type: "visibility" });
    return next;
  }
  privatizeProject(projectId: string, userId: string) {
    const project = this.project(projectId, userId, true);
    if (project.visibility === "private") return project;
    if (this.store.all<Membership>("membership").some((m) => m.projectId === projectId))
      throw conflict("请先让其他成员退出或移除他们，再转为个人项目");
    this.assertNoActiveRuns(projectId);
    const next = this.store.transaction(() => {
      this.closePendingProjectRequests(projectId, "项目转为个人，请重新提交 AI 请求");
      for (const invite of this.store.all<Invitation>("invitation"))
        if (invite.projectId === projectId && invite.state === "pending")
          this.store.put("invitation", { ...invite, state: "revoked" });
      for (const connection of this.store.all<AgentConnection>("agent_connection"))
        if (connection.ownerId !== userId && connection.projectIds?.includes(projectId))
          this.store.put("agent_connection", { ...connection,
            projectIds: connection.projectIds.filter((key) => key !== projectId),
            configVersion: (connection.configVersion ?? 1) + 1 });
      this.invalidateBindings(projectId);
      this.store.put("project_transition", { id: id(), projectId, actorId: userId,
        from: "shared", to: "private", createdAt: now() });
      return this.store.put<Project>("project", { ...project, visibility: "private" });
    });
    this.engine.bus.emit("project-event", { projectId, type: "visibility" });
    return next;
  }
  private assertNoActiveRuns(projectId: string) {
    if (this.store.all<Run>("run").some((run) =>
      ["queued", "running", "waiting_approval", "stopping", "unknown"].includes(run.state) &&
      this.projectForTask(run.taskId).id === projectId))
      throw conflict("此项目仍有运行或状态待核实；请先处理，再转换工作站");
  }
  private closePendingProjectRequests(projectId: string, reason: string) {
    for (const request of this.store.all<ExecutionRequest>("execution_request"))
      if (request.projectId === projectId && request.state === "pending")
        this.store.put("execution_request", { ...request, state: "expired", closeReason: reason });
  }
  private invalidateBindings(projectId: string) {
    for (const binding of this.store.all<any>("session_binding"))
      if (binding.projectId === projectId)
        this.store.put("session_binding", { ...binding, status: "needs_recheck",
          failureReason: "项目共享范围已改变", updatedAt: now() });
  }
  invitePreview(token: string) {
    const invite = this.validInvite(token);
    const project = this.store.get<Project>("project", invite.projectId);
    return {
      projectName: project.name,
      expiresAt: invite.expiresAt,
      disclosure:
        "加入后可查看此共享项目全部已发布历史、任务和成果；你的私人项目不会共享。成员可选择将共享内容提交给页面列出的 AI 服务，但每次调用仍由 AI 所有者确认。",
    };
  }
  acceptInvite(
    token: string,
    existingUserId?: string,
    username?: string,
    password?: string,
  ) {
    return this.store.transaction(() => {
      const invite = this.validInvite(token);
      const project = this.store.get<Project>("project", invite.projectId);
      if (this.members(project.id, project.ownerId).length >= this.maxProjectMembers)
        throw conflict("项目成员已满");
      const user = existingUserId
        ? this.store.get<User>("user", existingUserId)
        : this.auth.registerInvited(username ?? "", password ?? "");
      if (project.ownerId === user.id || this.isMember(project.id, user.id))
        throw conflict("已经是项目成员");
      this.store.put<Membership>("membership", {
        id: id(),
        projectId: project.id,
        userId: user.id,
        joinedAt: now(),
      });
      this.store.put<Invitation>("invitation", {
        ...invite,
        state: "used",
        usedById: user.id,
      });
      return {
        projectId: project.id,
        user: this.auth.publicUser(user),
        ...(existingUserId ? {} : this.auth.createSession(user.id)),
      };
    });
  }
  revokeInvite(projectId: string, inviteId: string, userId: string) {
    this.project(projectId, userId, true);
    const invite = this.store.get<Invitation>("invitation", inviteId);
    if (invite.projectId !== projectId) throw denied();
    if (invite.state === "pending")
      this.store.put<Invitation>("invitation", { ...invite, state: "revoked" });
  }
  async removeMember(projectId: string, targetId: string, actorId: string) {
    const project = this.project(projectId, actorId);
    if (targetId === project.ownerId)
      throw conflict("项目负责人不能退出或被移除");
    if (actorId !== targetId && actorId !== project.ownerId) throw denied();
    const membership = this.store
      .all<Membership>("membership")
      .find((m) => m.projectId === projectId && m.userId === targetId);
    if (!membership) throw denied();
    this.store.delete("membership", membership.id);
    for (const request of this.store.all<ExecutionRequest>("execution_request"))
      if (
        request.projectId === projectId &&
        [request.requestedById, request.ownerId].includes(targetId) &&
        request.state === "pending"
      )
        this.store.put<ExecutionRequest>("execution_request", {
          ...request,
          state: "cancelled",
        });
    for (const run of this.store.all<any>("run"))
      if (
        [run.requestedById, run.confirmedById].includes(targetId) &&
        ["queued", "running", "waiting_approval", "stopping"].includes(
          run.state,
        ) &&
        this.projectForTask(run.taskId).id === projectId
      )
        await this.engine.stop(run.id).catch(() => {});
    this.engine.bus.emit("access-changed", { projectId, userId: targetId });
    this.engine.bus.emit("authorization-changed");
  }
  messages(projectId: string, userId: string) {
    this.project(projectId, userId);
    return this.store
      .all<Message>("message")
      .filter((m) => m.projectId === projectId);
  }
  sendMessage(projectId: string, userId: string, input: unknown) {
    this.project(projectId, userId);
    assertProjectActive(this.store, projectId);
    const data = z
      .object({
        clientId: z.guid(),
        text: z.string().trim().min(1).max(4000),
        replyToEntryId: z.guid().optional(),
      })
      .parse(input);
    const existing = this.store
      .all<Message>("message")
      .find(
        (m) =>
          m.projectId === projectId &&
          m.authorId === userId &&
          m.clientId === data.clientId,
      );
    if (existing) return existing;
    if (data.replyToEntryId) {
      const entry = this.store.timelineEntry(data.replyToEntryId);
      if (!entry || entry.projectId !== projectId || !["message", "answer"].includes(entry.kind))
        throw denied();
    }
    const message = this.store.transaction(() => {
      const next = this.store.put<Message>("message", {
        id: id(), projectId, authorId: userId, clientId: data.clientId,
        text: data.text, createdAt: now(), replyToEntryId: data.replyToEntryId,
      });
      this.store.timelineAdd({ projectId, kind: "message", objectId: next.id, createdAt: next.createdAt });
      return next;
    });
    this.engine.bus.emit("project-event", {
      projectId,
      type: "message",
      at: message.createdAt,
    });
    return message;
  }
  sources(projectId: string, userId: string) {
    this.project(projectId, userId);
    return this.store
      .all<SourceSnapshot>("source")
      .filter((s) => s.projectId === projectId);
  }
  createSource(projectId: string, userId: string, input: unknown) {
    this.project(projectId, userId);
    assertProjectActive(this.store, projectId);
    const data = z
      .object({
        name: z.string().trim().min(1).max(100),
        content: z.string().min(1),
        origin: z.string().max(200).optional(),
      })
      .parse(input);
    if (!/\.(md|txt)$/i.test(data.name)) throw Error("仅接受 .md 或 .txt 文本");
    if (
      Buffer.byteLength(data.content, "utf8") > sourceMax ||
      data.content.includes("\0") ||
      data.content.includes("�") ||
      redact(data.content) !== data.content
    )
      throw Error("资料过大、不是纯文本或包含疑似凭据");
    const source = this.store.put<SourceSnapshot>("source", {
      id: id(),
      projectId,
      authorId: userId,
      name: data.name,
      content: data.content,
      hash: hash(data.content),
      createdAt: now(),
      origin: data.origin,
    });
    this.engine.bus.emit("project-event", {
      projectId,
      type: "source",
      at: source.createdAt,
    });
    return source;
  }
  copyPrivate(projectId: string, userId: string, input: unknown) {
    this.project(projectId, userId);
    const data = z
      .object({
        kind: z.enum(["note", "message", "version"]),
        id: z.guid(),
      })
      .parse(input);
    let content = "",
      origin = "";
    if (data.kind === "note") {
      const note = this.store.get<Note>("note", data.id);
      this.task(note.taskId, userId);
      content = note.text;
      origin = `个人记录 ${note.id}`;
    } else if (data.kind === "message") {
      const message = this.store.get<Message>("message", data.id);
      this.project(message.projectId, userId);
      content = message.text;
      origin = `消息 ${message.id}`;
    } else {
      const version = this.store.get<CodeVersion>("version", data.id);
      this.task(version.taskId, userId);
      content = version.files
        .map((f) => `## ${f.path}\n\n\`\`\`text\n${f.content}\n\`\`\``)
        .join("\n\n");
      origin = `成果 ${version.id}`;
    }
    return this.createSource(projectId, userId, {
      name: `shared-${data.kind}.md`,
      content,
      origin,
    });
  }
  validateTaskSources(
    projectId: string,
    sourceIds: string[],
    messageIds: string[],
  ) {
    if (
      sourceIds.length > 5 ||
      new Set(sourceIds).size !== sourceIds.length ||
      new Set(messageIds).size !== messageIds.length ||
      messageIds.length > 30
    )
      throw Error("选择的资料数量不符合要求");
    let size = 0;
    for (const sourceId of sourceIds) {
      const source = this.store.get<SourceSnapshot>("source", sourceId);
      if (source.projectId !== projectId) throw denied();
      size += Buffer.byteLength(source.content, "utf8");
    }
    for (const messageId of messageIds) {
      const message = this.store.get<Message>("message", messageId);
      if (message.projectId !== projectId) throw denied();
      size += Buffer.byteLength(message.text, "utf8");
    }
    if (size > 256 * 1024) throw Error("选定资料超过 256 KiB，请缩小范围");
  }
  requests(projectId: string, userId: string) {
    this.project(projectId, userId);
    return this.store
      .all<ExecutionRequest>("execution_request")
      .filter((r) => r.projectId === projectId)
      .map((r) =>
        userId === r.ownerId || userId === r.requestedById
          ? r
          : { ...r, input: "", data: { ...r.data, feedback: "" } },
      );
  }
  createRequest(taskId: string, userId: string, raw: unknown) {
    const task = this.task(taskId, userId);
    assertWorkTaskWriter(this.store, task, userId);
    const data = startSchema.parse(raw);
    if (task.kind === "discussion") {
      if (userId !== task.ownerId || data.role !== "answer" ||
        !task.questionTargets?.some((target) => target.requestId === data.requestId &&
          target.connectionId === data.connectionId && target.model === data.model && target.effort === data.effort))
        throw denied();
    }
    const existing = this.store
      .all<ExecutionRequest>("execution_request")
      .find(
        (r) =>
          r.taskId === taskId &&
          r.requestedById === userId &&
          r.data.requestId === data.requestId,
      );
    if (existing) return existing;
    this.validateTaskSources(
      task.projectId,
      data.sourceIds ?? task.sourceIds ?? [],
      data.messageIds ?? task.messageIds ?? [],
    );
    const preview = this.engine.preview(taskId, data, userId);
    const agent = preview.agent;
    const ownerId = preview.connection.ownerId;
    if (task.comparisonId && data.role === "develop") {
      const prior = this.store
        .all<ExecutionRequest>("execution_request")
        .find((r) => r.taskId === taskId && r.role === "develop");
      if (
        prior &&
        (prior.connectionId !== preview.connection.id ||
          prior.modelAtRequest !== preview.model || prior.effortAtRequest !== preview.effort)
      )
        throw conflict("此分支已固定执行配置；更换配置请创建新对比");
      if (
        this.engine
          .detail(taskId)
          .runs.some((r) => r.role === "develop" && r.state === "succeeded")
      )
        throw conflict("此分支已完成，请选择固定版本修订");
    }
    if (!ownerId) throw Error("执行入口尚未绑定所有者");
    if (!this.isMember(task.projectId, ownerId))
      throw Error("此项目没有可用的 AI 所有者");
    const info = preview.connection.info ?? this.engine.agentInfo(agent);
    if (task.contextVersionId) {
      const context = this.store.get<any>(
        "context_version",
        task.contextVersionId,
      );
      if (context.projectId !== task.projectId || !context.usable)
        throw conflict("工程上下文已不可用于新请求");
    }
    if (task.handoffId) {
      const handoff = this.store.get<any>("handoff", task.handoffId);
      if (
        handoff.projectId !== task.projectId ||
        handoff.taskId !== task.id ||
        hash(handoff.input) !== handoff.hash
      )
        throw conflict("固定交接包校验失败");
    }
    return this.store.put<ExecutionRequest>("execution_request", {
      ...(preview.connection.api ? {apiDestination:{baseUrl:preview.connection.api.baseUrl,protocol:preview.connection.api.protocol,maxRounds:preview.connection.api.maxRounds,maxOutputTokens:preview.connection.api.maxOutputTokens}} : {}),
      id: id(),
      projectId: task.projectId,
      taskId,
      requestedById: userId,
      ownerId,
      agent,
      connectionId: preview.connection.id,
      configVersion: preview.connection.configVersion,
      runtimeRef: preview.connection.runtimeRef,
      runtimeIdentity: preview.connection.runtimeIdentity,
      modelAtRequest: preview.model,
      effortAtRequest: preview.effort,
      agentCheckedAt: info.checkedAt,
      quotaGroup: preview.connection.quotaGroup,
      role: data.role,
      inputHash: hash(preview.input),
      input: preview.input,
      data: {
        ...data,
        effort: preview.effort,
        connectionId: preview.connection.id,
        ...(preview.connection.defaultModel || data.model || task.defaultModel
          ? { model: preview.model }
          : {}),
      },
      createdAt: now(),
      expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
      state: "pending",
      contextVersionId: task.contextVersionId,
      handoffId: task.handoffId,
      sessionBindingId: task.sessionBindingId,
    });
  }
  cancelRequest(requestId: string, userId: string) {
    const request = this.store.get<ExecutionRequest>(
      "execution_request",
      requestId,
    );
    this.project(request.projectId, userId);
    if (![request.requestedById, request.ownerId].includes(userId))
      throw denied();
    if (request.state !== "pending") throw conflict("请求已无法取消");
    return this.store.put<ExecutionRequest>("execution_request", {
      ...request,
      state: userId === request.requestedById ? "cancelled" : "rejected",
    });
  }
  confirmRequest(requestId: string, userId: string, goalId?: string,
    delegation?: {delegationGrantId:string;controlRevision:number}) {
    const request = this.store.get<ExecutionRequest>(
      "execution_request",
      requestId,
    );
    this.project(request.projectId, userId);
    if ((request as any).goalId !== goalId) throw denied();
    if (userId !== request.ownerId && !delegation) throw denied();
    if (delegation && (userId === request.ownerId || goalId)) throw denied();
    if (delegation && request.requestedById !== userId) throw denied();
    if (request.state === "started" && request.runId)
      return this.store.get<
        import("../../../packages/contracts/src/index.js").Run
      >("run", request.runId);
    if (request.state !== "pending") throw conflict("请求已经关闭");
    if (!delegation && this.store.all<{projectId:string;controllerId:string}>('execution_control').some(c=>c.projectId===request.projectId&&c.controllerId!==userId))
      throw conflict('请先收回项目操作权，再确认新的调用');
    const task = this.task(request.taskId, userId);
    assertWorkTaskWriter(this.store, task, request.requestedById);
    if(request.continuationId) {
      const notes=new Continuations(this);
      if(notes.get(request.continuationId,userId).snapshot.goalId!==goalId)throw conflict('交班记录不属于此持续目标');
      const text=notes.executionContext(request.continuationId,userId,request.data.versionId);
      if(!request.data.feedback?.endsWith(text))throw conflict('请求缺少准确交班资料，请重新预览');
    }
    if (request.contextVersionId) {
      const context = this.store.get<any>(
        "context_version",
        request.contextVersionId,
      );
      if (!context.usable || context.projectId !== request.projectId)
        throw conflict("工程上下文已不可用于执行");
    }
    if (request.handoffId) {
      const handoff = this.store.get<any>("handoff", request.handoffId);
      if (
        handoff.taskId !== request.taskId ||
        hash(handoff.input) !== handoff.hash
      )
        throw conflict("固定交接包校验失败");
    }
    if (
      request.sessionBindingId &&
      request.sessionBindingId !== task.sessionBindingId
    )
      throw conflict("会话实验绑定已变化");
    if (
      task.comparisonId &&
      request.role === "develop" &&
      this.engine
        .detail(task.id)
        .runs.some((r) => r.role === "develop" && r.state === "succeeded")
    ) {
      this.store.put("execution_request", {
        ...request,
        state: "expired",
        closeReason: "此分支已完成，请基于固定版本修订",
      });
      throw conflict("此分支已完成，请基于固定版本修订");
    }
    if (!this.isMember(request.projectId, request.requestedById))
      throw conflict("请求人已离开项目");
    if (Date.parse(request.expiresAt) <= Date.now()) {
      this.store.put<ExecutionRequest>("execution_request", {
        ...request,
        state: "expired",
      });
      throw conflict("请求已过期，请重新提交");
    }
    const preview = this.engine.preview(request.taskId, request.data, request.requestedById);
    if (JSON.stringify(preview.connection.runtimeRef) !== JSON.stringify(request.runtimeRef))
      throw conflict('运行时版本已变化，请重新预览并提交');
    if (JSON.stringify(preview.connection.runtimeIdentity) !== JSON.stringify(request.runtimeIdentity))
      throw conflict('准确程序或策略检查已改变，请重新预览并确认');
    if (
      preview.connection.ownerId !== request.ownerId ||
      preview.connection.configVersion !== request.configVersion
    )
      throw conflict("连接身份或配置已变化，请重新提交");
    if (hash(preview.input) !== request.inputHash)
      throw conflict("任务资料已变化，请重新提交");
    if (request.modelAtRequest && preview.model !== request.modelAtRequest)
      throw conflict("入口的模型信息已变化，请重新提交请求并复核");
    if (request.effortAtRequest !== request.data.effort)
      throw conflict("思考强度快照已变化，请重新提交请求");
    return this.store.transaction(() => {
    const delegated = delegation ? this.controls.reserve(delegation.delegationGrantId,userId,request,delegation.controlRevision) : {};
    const run = this.engine.start(request.taskId, request.data, {
      executionRequestId: request.id,
      requestedById: request.requestedById,
      confirmedById: userId,
      ...delegated,
      continuationId: request.continuationId,
      ...(goalId ? { goalId } : {}),
    });
    if(delegation)this.controls.bind(delegation.delegationGrantId,request.id,run.id);
    this.store.put<ExecutionRequest>("execution_request", {
      ...request,
      state: "started",
      runId: run.id,
    });
    return run;
    });
  }
}
