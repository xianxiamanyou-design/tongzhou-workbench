import { z } from "zod";
import type { FastifyInstance } from "fastify";
import { Collab } from "./collab.js";
import { Social, type SocialReceipt } from "./social.js";
import { SocialAttachments } from "./social-attachments.js";
import { id, now } from "./store.js";
import { hash, redact } from "./files.js";
import { assertProjectActive } from "./project-state.js";
import type {
  CodeVersion,
  Project,
} from "../../../packages/contracts/src/index.js";
import type { SocialWorkCard } from "../../../packages/contracts/src/social.js";
import type {
  ProjectUserInvitation,
  ProjectUserInvitationView,
  SocialWorkInput,
  SocialWorkPreviewView,
  SocialWorkResult,
} from "../../../packages/contracts/src/social-work.js";
const denied = () =>
  Object.assign(Error("记录不存在或无权访问"), { statusCode: 404 });
const conflict = (text: string) =>
  Object.assign(Error(text), { statusCode: 409 });
const selection = z
  .array(z.string().min(1).max(128))
  .max(20)
  .default([])
  .refine((v) => new Set(v).size === v.length, "不能重复选择");
const inputSchema = z
  .object({
    mode: z.enum(["new", "existing"]),
    projectId: z.string().max(128).optional(),
    name: z.string().trim().min(1).max(100).optional(),
    description: z.string().trim().max(1000).default(""),
    userIds: selection,
    conversationId: z.string().max(128).optional(),
    messageIds: selection,
    attachmentIds: selection,
    shareCard: z.boolean().default(true),
  })
  .strict();
interface WorkPreview {
  id: string;
  actorId: string;
  input: SocialWorkInput;
  selectionHash: string;
  projectVisibility?: Project["visibility"];
  source?: { name: string; content: string; hash: string };
  expiresAt: string;
  result?: SocialWorkResult;
}
const disclosure =
  "接受后可查看项目全部已发布历史、任务、资料和成果，并可聊天。发起 AI 工作需要负责人另行授权，实际调用仍由 AI 所有者确认。";
export class SocialWork {
  constructor(
    public collab: Collab,
    public social: Social,
    public attachments: SocialAttachments,
  ) {}
  private get store() {
    return this.collab.store;
  }
  private targets(actor: string, data: SocialWorkInput) {
    if (data.userIds.includes(actor))
      throw conflict("你已经是项目负责人，不必邀请自己");
    for (const target of data.userIds)
      if (!this.social.isFriend(actor, target))
        throw conflict("只能邀请自己的好友，请先添加好友");
    if (data.conversationId)
      this.social.conversation(data.conversationId, actor);
    const existing =
      data.mode === "existing"
        ? this.collab.project(data.projectId ?? "", actor, true)
        : undefined;
    if (existing) assertProjectActive(this.store, existing.id);
    const members = existing
      ? this.collab.members(existing.id, actor).map((m) => m.id)
      : [actor];
    if (
      new Set([...members, ...data.userIds]).size >
      this.collab.maxProjectMembers
    )
      throw conflict(
        `项目最多 ${this.collab.maxProjectMembers} 人，请减少选择`,
      );
    if (data.mode === "new" && !data.name) throw conflict("请填写项目名称");
    return existing;
  }
  private async selection(actor: string, data: SocialWorkInput) {
    const pieces: string[] = [],
      receipts: string[] = [];
    for (const key of data.messageIds ?? []) {
      const message = this.social.message(key, actor);
      if (
        !data.conversationId ||
        message.conversationId !== data.conversationId
      )
        throw denied();
      receipts.push(`message:${message.id}:${hash(message.text)}`);
      if (message.text)
        pieces.push(
          `### ${this.social.messageAuthor(message.id, actor).nickname} · ${message.createdAt}\n\n${message.text}`,
        );
    }
    for (const key of data.attachmentIds ?? []) {
      const file = await this.attachments.readPlainText(key, actor);
      const record = this.store.get<any>("social_attachment", key);
      if (!data.conversationId || record.conversationId !== data.conversationId)
        throw denied();
      receipts.push(`attachment:${key}:${file.hash}`);
      pieces.push(`### 文件：${file.name}\n\n${file.content}`);
    }
    // A later file read may yield after an earlier message or file was authorized.
    this.checkSelectionAccess(actor, data);
    const content = pieces.join("\n\n---\n\n");
    if (
      Buffer.byteLength(content, "utf8") > 200 * 1024 ||
      content.includes("\0") ||
      redact(content) !== content
    )
      throw conflict("所选内容过大或包含疑似凭据，请减少选择或先移除凭据");
    return {
      selectionHash: hash(
        JSON.stringify({ receipts, contentHash: hash(content) }),
      ),
      source: content
        ? { name: "聊天约定.md", content, hash: hash(content) }
        : undefined,
    };
  }
  private checkSelectionAccess(actor: string, data: SocialWorkInput) {
    for (const messageId of data.messageIds ?? []) {
      const message = this.social.message(messageId, actor);
      if (message.conversationId !== data.conversationId) throw denied();
    }
    for (const attachmentId of data.attachmentIds ?? []) {
      const record = this.store.get<any>("social_attachment", attachmentId);
      if (record.state !== "bound" || !record.messageId) throw denied();
      const message = this.social.message(record.messageId, actor);
      if (
        record.conversationId !== data.conversationId ||
        message.conversationId !== data.conversationId ||
        !message.attachmentIds.includes(attachmentId)
      )
        throw denied();
    }
  }
  async preview(actor: string, input: unknown): Promise<SocialWorkPreviewView> {
    const data = inputSchema.parse(input),
      project = this.targets(actor, data),
      selection = await this.selection(actor, data);
    this.targets(actor, data);
    this.checkSelectionAccess(actor, data);
    const record = this.store.put<WorkPreview>("social_work_preview", {
      id: id(),
      actorId: actor,
      input: data,
      ...selection,
      projectVisibility: project?.visibility,
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    });
    // Bound pending drafts; no new project or invitation exists until confirmation.
    for (const old of this.store.all<WorkPreview>("social_work_preview"))
      if (Date.parse(old.expiresAt) <= Date.now() && !old.result)
        this.store.delete("social_work_preview", old.id);
    return {
      id: record.id,
      projectName: project?.name ?? data.name!,
      collaborators: data.userIds.map((key) => ({
        id: key,
        name: this.social.profile(key).nickname,
      })),
      disclosure:
        project?.visibility === "private"
          ? `此私人项目将转为共享，原有项目聊天、任务、资料和成果会向接受邀请的成员开放。${disclosure}`
          : disclosure,
      privateProject: project?.visibility === "private",
      source: selection.source,
      expiresAt: record.expiresAt,
    };
  }
  async confirm(
    actor: string,
    key: string,
    input: unknown,
  ): Promise<SocialWorkResult> {
    z.object({ confirmed: z.literal(true) })
      .strict()
      .parse(input);
    const saved = this.store.get<WorkPreview>("social_work_preview", key);
    if (saved.actorId !== actor) throw denied();
    if (saved.result) {
      this.collab.project(saved.result.project.id, actor, true);
      return saved.result;
    }
    if (Date.parse(saved.expiresAt) <= Date.now())
      throw conflict("预览已过期，请重新准备");
    const current = this.targets(actor, saved.input),
      selected = await this.selection(actor, saved.input);
    if (
      current?.visibility !== saved.projectVisibility ||
      selected.selectionHash !== saved.selectionHash
    )
      throw conflict("内容或项目共享范围已改变，请重新预览");
    const result = this.store.transaction(() => {
      const committed = this.store.get<WorkPreview>("social_work_preview", key);
      if (committed.result) {
        this.collab.project(committed.result.project.id, actor, true);
        return committed.result;
      }
      // Permissions may change while an attachment read yields to another request.
      this.checkSelectionAccess(actor, saved.input);
      const projectNow = this.targets(actor, saved.input);
      if (projectNow?.visibility !== saved.projectVisibility)
        throw conflict("项目共享范围已改变，请重新预览");
      const project = projectNow
        ? this.collab.shareProject(projectNow.id, actor)
        : this.collab.createProject(actor, {
            name: saved.input.name,
            description: saved.input.description,
            visibility: "shared",
          });
      const invitations = saved.input.userIds
        .filter((target) => !this.collab.isMember(project.id, target))
        .map((target) =>
          this.invite(project.id, actor, {
            targetUserId: target,
            clientId: `${saved.id}-${target}`,
          }),
        );
      const source = selected.source
        ? this.collab.createSource(project.id, actor, {
            name: selected.source.name,
            content: selected.source.content,
            origin: `社交内容明确转存：${saved.id}`,
          })
        : undefined;
      if (saved.input.conversationId && saved.input.shareCard)
        this.social.sendMessage(saved.input.conversationId, actor, {
          clientId: `work-${saved.id}`,
          text: "邀请你一起工作",
          workCard: {
            kind: "project",
            projectId: project.id,
            title: project.name,
          },
        });
      const value = { project, invitations, source };
      this.store.put("social_work_preview", { ...saved, result: value });
      return value;
    });
    this.social.notify([actor, ...saved.input.userIds]);
    return result;
  }
  invite(projectId: string, actor: string, input: unknown) {
    const data = z
      .object({
        targetUserId: z.string().min(1).max(128),
        clientId: z.string().min(8).max(256),
      })
      .strict()
      .parse(input);
    return this.store.transaction(() => {
      const project = this.collab.project(projectId, actor, true);
      assertProjectActive(this.store, projectId);
      if (project.visibility !== "shared")
        throw conflict("请先预览并确认将私人项目转为共享");
      if (!this.social.isFriend(actor, data.targetUserId))
        throw conflict("只能邀请自己的好友");
      const inputHash = hash(JSON.stringify({ projectId, ...data })),
        receipt = this.store
          .all<SocialReceipt>("social_receipt")
          .find(
            (r) =>
              r.actorId === actor &&
              r.scope === "project-invitation" &&
              r.clientId === data.clientId,
          );
      if (receipt) {
        if (receipt.inputHash !== inputHash)
          throw conflict("同一邀请标识不能更改对象");
        return this.invitationView(
          this.store.get<ProjectUserInvitation>(
            "project_user_invitation",
            receipt.resultId,
          ),
        );
      }
      const old = this.store
        .all<ProjectUserInvitation>("project_user_invitation")
        .find((x) => x.fromUserId === actor && x.clientId === data.clientId);
      if (old) {
        if (old.projectId !== projectId || old.toUserId !== data.targetUserId)
          throw conflict("同一邀请标识不能更改对象");
        return this.invitationView(old);
      }
      if (this.collab.isMember(projectId, data.targetUserId))
        throw conflict("对方已经是项目成员");
      if (
        this.collab.members(projectId, actor).length >=
        this.collab.maxProjectMembers
      )
        throw conflict("项目成员已满");
      const pending = this.store
        .all<ProjectUserInvitation>("project_user_invitation")
        .find(
          (x) =>
            x.projectId === projectId &&
            x.toUserId === data.targetUserId &&
            x.state === "pending" &&
            Date.parse(x.expiresAt) > Date.now(),
        );
      const invite =
        pending ??
        this.store.put<ProjectUserInvitation>("project_user_invitation", {
          id: id(),
          projectId,
          fromUserId: actor,
          toUserId: data.targetUserId,
          clientId: data.clientId,
          state: "pending",
          createdAt: now(),
          expiresAt: new Date(Date.now() + 86400_000).toISOString(),
        });
      this.store.put<SocialReceipt>("social_receipt", {
        id: id(),
        actorId: actor,
        scope: "project-invitation",
        clientId: data.clientId,
        inputHash,
        resultId: invite.id,
      });
      this.social.notify([actor, data.targetUserId]);
      return this.invitationView(invite);
    });
  }
  private invitationView(
    invite: ProjectUserInvitation,
  ): ProjectUserInvitationView {
    const project = this.store.get<Project>("project", invite.projectId);
    return {
      ...invite,
      projectName: project.name,
      fromName: this.social.profile(invite.fromUserId).nickname,
      toName: this.social.profile(invite.toUserId).nickname,
      disclosure,
    };
  }
  invitations(actor: string) {
    if (!this.social.userExists(actor)) throw denied();
    return this.store
      .all<ProjectUserInvitation>("project_user_invitation")
      .filter(
        (x) =>
          (x.toUserId === actor || x.fromUserId === actor) &&
          x.state === "pending" &&
          Date.parse(x.expiresAt) > Date.now(),
      )
      .filter((x) => {
        try {
          const p = this.collab.project(x.projectId, x.fromUserId, true);
          return (
            p.visibility === "shared" &&
            this.social.isFriend(x.fromUserId, x.toUserId)
          );
        } catch {
          return false;
        }
      })
      .map((x) => this.invitationView(x));
  }
  decide(key: string, actor: string, action: "accept" | "reject" | "cancel") {
    if (!this.social.userExists(actor)) throw denied();
    const record = this.store.transaction(() => {
      const invite = this.store.get<ProjectUserInvitation>(
        "project_user_invitation",
        key,
      );
      if (
        action === "cancel"
          ? invite.fromUserId !== actor
          : invite.toUserId !== actor
      )
        throw denied();
      const state =
        action === "accept"
          ? "accepted"
          : action === "reject"
            ? "rejected"
            : "cancelled";
      if (invite.state === state) return invite;
      if (
        invite.state !== "pending" ||
        Date.parse(invite.expiresAt) <= Date.now()
      )
        throw conflict("邀请已处理或过期");
      if (action === "accept") {
        const project = this.collab.project(
          invite.projectId,
          invite.fromUserId,
          true,
        );
        assertProjectActive(this.store, project.id);
        if (
          project.visibility !== "shared" ||
          !this.social.isFriend(invite.fromUserId, actor)
        )
          throw conflict("邀请条件已改变，请重新邀请");
        if (!this.collab.isMember(project.id, actor)) {
          if (
            this.collab.members(project.id, invite.fromUserId).length >=
            this.collab.maxProjectMembers
          )
            throw conflict("项目成员已满");
          this.store.put("membership", {
            id: id(),
            projectId: project.id,
            userId: actor,
            joinedVia: "social",
            joinedAt: now(),
          });
        }
      }
      return this.store.put<ProjectUserInvitation>("project_user_invitation", {
        ...invite,
        state,
        decidedAt: now(),
      });
    });
    this.social.notify([record.fromUserId, record.toUserId]);
    this.collab.engine.bus.emit("project-event", {
      projectId: record.projectId,
      type: "members",
    });
    return record;
  }
  card(actor: string, card: SocialWorkCard): SocialWorkCard {
    const project = this.collab.project(card.projectId, actor);
    if (card.kind === "project") {
      if (card.taskId || card.versionId) throw denied();
      return { kind: "project", projectId: project.id, title: project.name };
    }
    const task = this.collab.task(card.taskId ?? "", actor);
    if (task.projectId !== project.id) throw denied();
    if (card.kind === "task") {
      if (card.versionId) throw denied();
      return {
        kind: "task",
        projectId: project.id,
        taskId: task.id,
        title: task.title,
      };
    }
    const version = this.store.get<CodeVersion>(
      "version",
      card.versionId ?? "",
    );
    if (version.taskId !== task.id) throw denied();
    return {
      kind: "version",
      projectId: project.id,
      taskId: task.id,
      versionId: version.id,
      title: `${task.title} · 固定成果 ${version.id.slice(0, 8)}`,
    };
  }
  cardView(actor: string, card: SocialWorkCard): SocialWorkCard {
    try {
      return this.card(actor, card);
    } catch {
      return { ...card, title: "工作内容（暂无访问权限）" };
    }
  }
}
export function socialWorkRoutes(
  app: FastifyInstance,
  work: SocialWork,
  actor: (req: any) => string,
) {
  app.post("/api/social/work/preview", async (req) =>
    work.preview(actor(req), req.body),
  );
  app.post("/api/social/work/previews/:id/confirm", async (req) =>
    work.confirm(actor(req), (req.params as any).id, req.body),
  );
  app.get("/api/social/project-invitations", async (req) =>
    work.invitations(actor(req)),
  );
  for (const action of ["accept", "reject", "cancel"] as const)
    app.post(`/api/social/project-invitations/:id/${action}`, async (req) =>
      work.decide((req.params as any).id, actor(req), action),
    );
  app.post("/api/projects/:id/user-invitations", async (req) =>
    work.invite((req.params as any).id, actor(req), req.body),
  );
}
