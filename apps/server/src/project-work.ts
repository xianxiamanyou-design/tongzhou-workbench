import { z } from "zod";
import type { Collab } from "./collab.js";
import type {
  Task,
  CodeVersion,
} from "../../../packages/contracts/src/index.js";
import type {
  WorkItem,
  WorkSource,
  ArtifactComment,
  ExternalHandoff,
  BrowserVerification,
  WorkInboxItem,
} from "../../../packages/contracts/src/project-work.js";
import { hash, redact } from "./files.js";
import { id, now } from "./store.js";
import { validateWorkRelations, unfinishedPrerequisites } from "./work-relations.js";

export const conflict = (message = "内容已更新，请刷新后再操作") =>
  Object.assign(Error(message), { statusCode: 409 });
export const denied = () =>
  Object.assign(Error("记录不存在或无权访问"), { statusCode: 404 });
export const cleanText = (value: string) => {
  if (value.includes("\0") || redact(value) !== value)
    throw Error("内容包含疑似凭据或非文本字符");
  return value;
};
const sourceSchema = z
  .object({
    kind: z.enum(["message", "plan", "review", "comment", "browser", "task"]),
    id: z.string().min(1).max(100),
  })
  .strict();
const fields = {
  title: z.string().trim().min(1).max(120),
  description: z.string().max(8000),
  criteria: z.string().max(4000),
  assigneeId: z.string().max(100).nullable(),
  priority: z.enum(["normal", "high", "low"]),
  category: z.enum(["main", "blocker", "efficiency", "quality", "later"]),
  prerequisiteIds: z.array(z.guid()).max(20),
  relatedIds: z.array(z.guid()).max(20),
  taskIds: z.array(z.guid()).max(20),
  blocker: z.string().max(2000),
};
export class ProjectWork {
  constructor(public collab: Collab) {}
  get store() {
    return this.collab.store;
  }
  changed(projectId: string) {
    this.collab.engine.bus.emit("project-event", { projectId });
  }
  source(projectId: string, source?: WorkSource) {
    if (!source) return;
    const kinds = {
      message: "message",
      plan: "plan_version",
      review: "review",
      comment: "artifact_comment",
      browser: "browser_verification",
      task: "task",
    };
    const value = this.store.get<any>(kinds[source.kind], source.id);
    const ownerProject =
      value.projectId ?? this.store.get<Task>("task", value.taskId).projectId;
    if (ownerProject !== projectId) throw denied();
    return value;
  }
  validateLinks(
    projectId: string,
    assignee: string | undefined,
    taskIds: string[],
  ) {
    if (assignee && !this.collab.isMember(projectId, assignee))
      throw Error("负责人必须是当前项目成员");
    if (
      new Set(taskIds).size !== taskIds.length ||
      taskIds.some(
        (key) => this.store.get<Task>("task", key).projectId !== projectId,
      )
    )
      throw Error("关联任务不属于此项目或重复");
  }
  validateRelations(projectId: string, candidate: Pick<WorkItem, "id" | "prerequisiteIds" | "relatedIds">) {
    const items = new Map(this.store.all<WorkItem>("work_item")
      .filter(w => w.projectId === projectId).map(w => [w.id, w]));
    items.set(candidate.id, { ...items.get(candidate.id), ...candidate } as WorkItem);
    validateWorkRelations([...items.values()]);
  }
  list(projectId: string, actor: string) {
    this.collab.project(projectId, actor);
    return this.store
      .all<WorkItem>("work_item")
      .filter((w) => w.projectId === projectId);
  }
  sources(projectId: string, actor: string) {
    this.collab.project(projectId, actor);
    const tasks = new Set(
      this.store
        .all<Task>("task")
        .filter((t) => t.projectId === projectId)
        .map((t) => t.id),
    );
    const kinds = {
      plan: "plan_version",
      review: "review",
      browser: "browser_verification",
    } as const;
    return Object.entries(kinds).flatMap(([kind, table]) =>
      this.store
        .all<any>(table)
        .filter(
          (value) => value.projectId === projectId || tasks.has(value.taskId),
        )
        .map((value) => ({
          kind,
          id: value.id,
          title: `${kind === "plan" ? "计划" : kind === "review" ? "审阅意见" : "浏览器记录"} · ${value.id.slice(0, 8)}`,
          text: (
            value.content ??
            value.text ??
            value.observations ??
            value.goal ??
            ""
          ).slice(0, 4000),
          taskId: value.taskId,
        })),
    );
  }
  create(projectId: string, actor: string, raw: unknown) {
    this.collab.project(projectId, actor);
    const d = z
      .object({
        ...fields,
        description: fields.description.default(""),
        criteria: fields.criteria.default(""),
        assigneeId: fields.assigneeId.optional(),
        priority: fields.priority.default("normal"),
        category: fields.category.default("main"),
        prerequisiteIds: fields.prerequisiteIds.default([]),
        relatedIds: fields.relatedIds.default([]),
        taskIds: fields.taskIds.default([]),
        blocker: fields.blocker.default(""),
        source: sourceSchema.optional(),
        clientId: z.guid(),
      })
      .strict()
      .parse(raw);
    cleanText(JSON.stringify(d));
    for (const value of Object.values(d))
      if (typeof value === "string") cleanText(value);
    this.source(projectId, d.source);
    this.validateLinks(projectId, d.assigneeId ?? undefined, d.taskIds);
    const project = this.collab.project(projectId, actor);
    if (d.assigneeId && d.assigneeId !== actor && project.ownerId !== actor)
      throw Error("只有项目负责人能分配给其他成员");
    const previous = this.list(projectId, actor).find(
      (w) => w.clientId === d.clientId && w.authorId === actor,
    );
    if (previous) return previous;
    const w: WorkItem = {
      ...d,
      id: id(),
      projectId,
      authorId: actor,
      assigneeId: d.assigneeId ?? undefined,
      state: "todo",
      revision: 1,
      createdAt: now(),
      updatedAt: now(),
    };
    this.validateRelations(projectId, w);
    this.store.put("work_item", w);
    this.collab.engine.bus.emit('work-relations-changed',{projectId});
    this.changed(projectId);
    return w;
  }
  update(key: string, actor: string, raw: unknown) {
    const old = this.store.get<WorkItem>("work_item", key),
      p = this.collab.project(old.projectId, actor);
    const d = z
      .object({
        ...Object.fromEntries(
          Object.entries(fields).map(([k, v]) => [k, v.optional()]),
        ),
        revision: z.number().int(),
        state: z.enum(["todo", "doing", "acceptance", "done"]).optional(),
      })
      .strict()
      .parse(raw) as Partial<WorkItem> & {
      revision: number;
      assigneeId?: string | null;
    };
    cleanText(JSON.stringify(d));
    for (const value of Object.values(d))
      if (typeof value === "string") cleanText(value);
    if (d.revision !== old.revision) throw conflict();
    const owner = p.ownerId === actor;
    const claiming = !old.assigneeId && d.assigneeId === actor;
    if (
      !owner &&
      old.assigneeId !== actor &&
      !(old.authorId === actor && !old.assigneeId) &&
      !claiming
    )
      throw denied();
    if (!owner && d.assigneeId !== undefined && d.assigneeId !== actor)
      throw Error("成员只能自行认领，分配请由负责人操作");
    if (!owner && (d.state === "done" || old.state === "done"))
      throw Error("最终完成或重新打开须由项目负责人确认");
    if (
      !owner &&
      claiming &&
      Object.keys(d).some((k) => !["revision", "assigneeId"].includes(k))
    )
      throw Error("请先认领再修改工作项");
    const next = {
      ...old,
      ...d,
      assigneeId:
        d.assigneeId === null ? undefined : (d.assigneeId ?? old.assigneeId),
      revision: old.revision + 1,
      updatedAt: now(),
      completedById:
        d.state === "done" ? actor : d.state ? undefined : old.completedById,
    } as WorkItem;
    this.validateLinks(p.id, next.assigneeId, next.taskIds);
    this.validateRelations(p.id, next);
    this.store.put("work_item", next);
    this.collab.engine.bus.emit('work-relations-changed',{projectId:p.id});
    this.changed(p.id);
    return next;
  }
  version(key: string, actor: string) {
    const version = this.store.get<CodeVersion>("version", key),
      task = this.collab.task(version.taskId, actor);
    return { version, task };
  }
  comments(key: string, actor: string) {
    this.version(key, actor);
    return this.store
      .all<ArtifactComment>("artifact_comment")
      .filter((c) => c.versionId === key);
  }
  comment(key: string, actor: string, raw: unknown) {
    const { version, task } = this.version(key, actor);
    const d = z
      .object({
        text: z.string().trim().min(1).max(4000),
        file: z.string().max(400).optional(),
        startLine: z.number().int().positive().optional(),
        endLine: z.number().int().positive().optional(),
        screenshotId: z.guid().optional(),
        clientId: z.guid(),
      })
      .strict()
      .parse(raw);
    cleanText(d.text);
    const file = version.files.find((f) => f.path === d.file);
    if (d.file && !file) throw Error("批注文件不属于此固定版本");
    if (
      (d.startLine &&
        (!file || d.startLine > file.content.split("\n").length)) ||
      (d.endLine &&
        (!d.startLine ||
          d.endLine < d.startLine ||
          d.endLine > file!.content.split("\n").length))
    )
      throw Error("批注行范围无效");
    if (
      d.screenshotId &&
      !this.store
        .all<BrowserVerification>("browser_verification")
        .some(
          (v) =>
            v.versionId === key &&
            v.screenshots.some((s) => s.id === d.screenshotId),
        )
    )
      throw Error("截图不属于此版本");
    const prior = this.comments(key, actor).find(
      (c) => c.clientId === d.clientId && c.authorId === actor,
    );
    if (prior) return prior;
    const c: ArtifactComment = {
      ...d,
      id: id(),
      projectId: task.projectId,
      taskId: task.id,
      versionId: key,
      versionHash: version.hash,
      authorId: actor,
      state: "open",
      revision: 1,
      createdAt: now(),
    };
    this.store.put("artifact_comment", c);
    this.changed(task.projectId);
    return c;
  }
  resolveComment(key: string, actor: string, raw: unknown) {
    const c = this.store.get<ArtifactComment>("artifact_comment", key);
    this.collab.project(c.projectId, actor);
    const d = z
      .object({ revision: z.number().int(), resolved: z.boolean() })
      .strict()
      .parse(raw);
    if (c.revision !== d.revision) throw conflict();
    const next = {
      ...c,
      state: d.resolved ? ("resolved" as const) : ("open" as const),
      revision: c.revision + 1,
      resolvedById: d.resolved ? actor : undefined,
      resolvedAt: d.resolved ? now() : undefined,
    };
    this.store.put("artifact_comment", next);
    this.changed(c.projectId);
    return next;
  }
  feedback(key: string, actor: string, raw: unknown) {
    const { version } = this.version(key, actor);
    const d = z
      .object({ commentIds: z.array(z.guid()).min(1).max(20) })
      .strict()
      .parse(raw);
    if (new Set(d.commentIds).size !== d.commentIds.length)
      throw Error("批注不能重复");
    const comments = d.commentIds.map((c) =>
      this.store.get<ArtifactComment>("artifact_comment", c),
    );
    if (comments.some((c) => c.versionId !== key))
      throw Error("只能引用此准确版本的意见");
    const text =
      `来自固定版本 ${key}（${version.hash}）的人工意见：\n` +
      comments
        .map(
          (c) =>
            `[${c.id}] ${c.file ?? "成果"}${c.startLine ? `:${c.startLine}` : ""}${c.screenshotId ? ` 截图 ${c.screenshotId}` : ""}\n${c.text}`,
        )
        .join("\n\n");
    if (text.length > 8000) throw Error("选中意见超过单次修订范围，请减少选择");
    return { versionId: key, feedback: text, hash: hash(text) };
  }
  timeline(taskId: string, actor: string) {
    const task = this.collab.task(taskId, actor),
      detail = this.collab.engine.detail(taskId);
    return {
      task,
      versions: detail.versions.map((v) => ({
        id: v.id,
        parentId: v.parentId,
        hash: v.hash,
        createdAt: v.createdAt,
        authorId: v.authorId,
        isAdopted: task.adoptedVersionId === v.id,
        isLatest: detail.versions.at(-1)?.id === v.id,
        partial: v.partial,
        test: v.test,
        run: detail.runs.find((r) => r.id === v.runId)
          ? {
              id: v.runId,
              simulated: detail.runs.find((r) => r.id === v.runId)!.simulated,
            }
          : undefined,
        external: this.store
          .all<ExternalHandoff>("external_handoff")
          .filter((h) => h.returnedVersionId === v.id),
        reviews: detail.reviews.filter((r) => r.versionId === v.id),
        browser: this.store
          .all<BrowserVerification>("browser_verification")
          .filter((b) => b.versionId === v.id),
        comments: this.comments(v.id, actor),
      })),
    };
  }
  inbox(actor: string): WorkInboxItem[] {
    const projects = this.collab.projects(actor),
      visible = new Set(projects.map((p) => p.id)),
      rows: Omit<WorkInboxItem, "read">[] = [];
    for (const w of this.store
      .all<WorkItem>("work_item")
      .filter((w) => visible.has(w.projectId) && w.state !== "done")) {
      if (
        w.state === "acceptance" &&
        projects.find((p) => p.id === w.projectId)?.ownerId === actor
      )
        rows.push({
          id: `acceptance:${w.id}`,
          projectId: w.projectId,
          kind: "acceptance",
          targetId: w.id,
          title: `验收：${w.title}`,
        });
      else if (w.assigneeId === actor)
        rows.push({
          id: `work:${w.id}`,
          projectId: w.projectId,
          kind: "work",
          targetId: w.id,
          title: w.title,
        });
    }
    for (const c of this.store
      .all<ArtifactComment>("artifact_comment")
      .filter((c) => visible.has(c.projectId) && c.state === "open"))
      rows.push({
        id: `comment:${c.id}`,
        projectId: c.projectId,
        kind: "comment",
        targetId: c.versionId,
        taskId: c.taskId,
        commentId: c.id,
        title: c.text.slice(0, 120),
      });
    for (const h of this.store
      .all<ExternalHandoff>("external_handoff")
      .filter(
        (h) =>
          visible.has(h.projectId) &&
          h.authorId === actor &&
          h.state === "awaiting_return",
      ))
      rows.push({
        id: `handoff:${h.id}`,
        projectId: h.projectId,
        kind: "handoff",
        targetId: h.id,
        taskId: h.taskId,
        title: "豆包成果待导回",
      });
    const read = new Set(
      this.store
        .all<any>("work_inbox_read")
        .filter((r) => r.ownerId === actor)
        .map((r) => r.itemId),
    );
    return rows.map((r) => ({ ...r, read: read.has(r.id) }));
  }
  markRead(actor: string, itemId: string) {
    const row = this.inbox(actor).find((r) => r.id === itemId);
    if (!row) throw denied();
    this.store.put("work_inbox_read", {
      id: `inbox-${hash(`${actor}:${itemId}`)}`,
      ownerId: actor,
      itemId,
      projectId: row.projectId,
      at: now(),
    });
    return { read: true };
  }
  overview(projectId: string, actor: string) {
    const work = this.list(projectId, actor),
      tasks = this.store
        .all<Task>("task")
        .filter((t) => t.projectId === projectId);
    return {
      work,
      adopted: tasks
        .filter((t) => t.adoptedVersionId)
        .map((t) => ({
          taskId: t.id,
          title: t.title,
          versionId: t.adoptedVersionId,
        })),
      blocked: work.flatMap(w => {
        const waiting = unfinishedPrerequisites(w, work);
        return w.blocker || waiting.length ? [{ ...w, blocker: [w.blocker, waiting.length ? `等待前置：${waiting.join("、")}` : ""].filter(Boolean).join("；") }] : [];
      }),
      remaining: work.filter((w) => w.state !== "done").length,
    };
  }
}
