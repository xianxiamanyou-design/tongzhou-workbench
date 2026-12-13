import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { z } from "zod";
import type {
  Task,
  CodeVersion,
  SourceSnapshot,
} from "../../../packages/contracts/src/index.js";
import type {
  ExternalHandoff,
  WorkItem,
} from "../../../packages/contracts/src/project-work.js";
import { ProjectWork, cleanText, conflict, denied } from "./project-work.js";
import { ImportedProjects } from "./imported-projects.js";
import { resolveSkills } from "./skills.js";
import {
  collect,
  diffFiles,
  fileHash,
  hash,
  saveSnapshot,
  securePath,
} from "./files.js";
import { id, now } from "./store.js";
const inputSchema = z
  .object({
    taskId: z.guid(),
    baseVersionId: z.guid().optional(),
    workItemId: z.guid().optional(),
    sourceIds: z.array(z.guid()).max(5).default([]),
    skillVersionIds: z.array(z.guid()).max(5).default([]),
    instructions: z.string().max(8000).default(""),
  })
  .strict();
const returnedSchema = z
  .object({
    revision: z.number().int(),
    files: z
      .array(
        z
          .object({
            path: z.string().max(400),
            content: z.string().max(256 * 1024),
          })
          .strict(),
      )
      .min(1)
      .max(30),
    reportedModel: z.string().trim().max(100).default(""),
  })
  .strict();
export class ExternalHandoffs {
  private busy = new Set<string>();
  constructor(public work: ProjectWork) {}
  get collab() {
    return this.work.collab;
  }
  get store() {
    return this.work.store;
  }
  get engine() {
    return this.collab.engine;
  }
  private policy(task: Task) {
    return task.kind === "document"
      ? ("document" as const)
      : ("imported" as const);
  }
  async base(task: Task, versionId?: string) {
    if (versionId) {
      const v = this.store.get<CodeVersion>("version", versionId);
      if (v.taskId !== task.id || v.partial)
        throw Error("请选择本任务的完整固定版本");
      const files = await collect(
        join(this.engine.root, "artifacts", v.id),
        false,
        this.policy(task),
        task.fileScope,
      );
      if (fileHash(files) !== v.hash) throw Error("固定成果校验失败");
      return files;
    }
    return (
      task.baselineFiles ?? [
        { path: "document.md", content: "", hash: hash("") },
      ]
    );
  }
  list(projectId: string, actor: string) {
    this.collab.project(projectId, actor);
    return this.store
      .all<ExternalHandoff>("external_handoff")
      .filter((h) => h.projectId === projectId);
  }
  async get(key: string, actor: string) {
    const h = this.store.get<ExternalHandoff>("external_handoff", key);
    this.collab.project(h.projectId, actor);
    const relative = `handoffs/${h.id}/task.md`;
    const input = await readFile(
      await securePath(this.engine.root, relative, "imported", [relative]),
      "utf8",
    );
    if (hash(input) !== h.inputHash) throw Error("交接包校验失败");
    this.collab.project(h.projectId, actor);
    return { ...h, input };
  }
  async preview(actor: string, raw: unknown) {
    const d = inputSchema.parse(raw),
      task = this.collab.task(d.taskId, actor);
    if (
      task.kind !== "document" &&
      (!task.importSnapshotId ||
        !this.store
          .get<any>("import_snapshot", task.importSnapshotId)
          .profiles.includes("static"))
    )
      throw Error("人工交接仅支持文稿和已导入的小网页");
    if (
      d.workItemId &&
      this.store.get<WorkItem>("work_item", d.workItemId).projectId !==
        task.projectId
    )
      throw denied();
    this.collab.validateTaskSources(task.projectId, d.sourceIds, []);
    const files = await this.base(task, d.baseVersionId),
      skills = resolveSkills(this.store, task, d.skillVersionIds, actor);
    const sources = d.sourceIds.map((key) =>
      this.store.get<SourceSnapshot>("source", key),
    );
    const input = cleanText(
      `# 人工交接任务：${task.title}\n\n目标：${task.goal}\n完成标准：${task.criteria}\n补充要求：${d.instructions || "无"}\n\n来源版本：${d.baseVersionId ?? "任务基线"}\n校验值：${fileHash(files)}\n允许返回：${files.map((f) => f.path).join(", ")}\n请仅返回上述文件的完整正文，保持文件名，不附加凭据、压缩包或安装命令。平台不会从这里获得你的豆包账号，也不会自动执行返回内容。\n\n` +
        files.map((f) => `## 文件 ${f.path}\n\n${f.content}\n`).join("\n") +
        sources.map((s) => `\n## 选定资料 ${s.name}\n${s.content}`).join("\n") +
        skills
          .map(
            (s) =>
              `\n## 选定 Skill ${s.name} / ${s.id} / ${s.hash}\n` +
              s.files.map((f) => `### ${f.path}\n${f.content}`).join("\n"),
          )
          .join("\n"),
    );
    if (Buffer.byteLength(input) > 512 * 1024)
      throw Error("交接包超过 512 KiB，请缩小选定资料");
    this.collab.task(task.id, actor);
    return {
      data: d,
      projectId: task.projectId,
      input,
      inputHash: hash(input),
      baseHash: fileHash(files),
      allowedFiles: files.map((f) => f.path),
    };
  }
  async create(actor: string, raw: unknown) {
    const d = z
      .object({
        clientId: z.guid(),
        previewHash: z.string().length(64),
        input: inputSchema,
      })
      .strict()
      .parse(raw);
    const old = this.store
      .all<ExternalHandoff>("external_handoff")
      .find((h) => h.clientId === d.clientId && h.authorId === actor);
    if (old) {
      this.collab.project(old.projectId, actor);
      if (old.inputHash !== d.previewHash || old.taskId !== d.input.taskId)
        throw conflict();
      return this.get(old.id, actor);
    }
    if (this.busy.has(d.clientId)) throw conflict("正在保存此交接，请稍后刷新");
    this.busy.add(d.clientId);
    try {
      const p = await this.preview(actor, d.input);
      if (p.inputHash !== d.previewHash) throw conflict("资料变化，请重新预览");
      const key = id(),
        relative = `handoffs/${key}/task.md`,
        path = await securePath(this.engine.root, relative, "imported", [
          relative,
        ]);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeFile(path, p.input, { flag: "wx", mode: 0o600 });
      this.collab.project(p.projectId, actor);
      const h: ExternalHandoff = {
        id: key,
        projectId: p.projectId,
        taskId: p.data.taskId,
        workItemId: p.data.workItemId,
        authorId: actor,
        assistant: "doubao",
        state: "prepared",
        baseVersionId: p.data.baseVersionId,
        baseHash: p.baseHash,
        allowedFiles: p.allowedFiles,
        input: "",
        inputHash: p.inputHash,
        sourceIds: p.data.sourceIds,
        skillVersionIds: p.data.skillVersionIds,
        revision: 1,
        clientId: d.clientId,
        createdAt: now(),
        updatedAt: now(),
      };
      this.store.put("external_handoff", h);
      this.work.changed(p.projectId);
      return { ...h, input: p.input };
    } finally {
      this.busy.delete(d.clientId);
    }
  }
  state(key: string, actor: string, raw: unknown) {
    const h = this.store.get<ExternalHandoff>("external_handoff", key),
      p = this.collab.project(h.projectId, actor);
    const d = z
      .object({
        revision: z.number().int(),
        state: z.enum(["awaiting_return", "cancelled"]),
      })
      .strict()
      .parse(raw);
    if (h.authorId !== actor && p.ownerId !== actor) throw denied();
    if (h.revision !== d.revision) throw conflict();
    if (["returned", "cancelled"].includes(h.state))
      throw conflict("此交接已结束");
    const next = {
      ...h,
      state: d.state,
      revision: h.revision + 1,
      updatedAt: now(),
    };
    this.store.put("external_handoff", next);
    this.work.changed(h.projectId);
    return next;
  }
  async returnPreview(key: string, actor: string, raw: unknown) {
    const h = await this.get(key, actor),
      task = this.collab.task(h.taskId, actor);
    const p = this.collab.project(h.projectId, actor),
      d = returnedSchema.parse(raw);
    if (h.authorId !== actor && p.ownerId !== actor) throw denied();
    if (h.revision !== d.revision) throw conflict();
    if (!["prepared", "awaiting_return"].includes(h.state))
      throw conflict("此交接已结束");
    cleanText(d.reportedModel);
    if (
      d.files.length !== h.allowedFiles.length ||
      new Set(d.files.map((f) => f.path)).size !== d.files.length ||
      d.files.some((f) => !h.allowedFiles.includes(f.path))
    )
      throw Error("请完整返回约定文件，不得新增、遗漏或重复文件");
    const importer = new ImportedProjects(this.engine, this.collab);
    const preview = importer.preview({
      name: "外部回传预检",
      files: d.files.map((f) => ({
        path: f.path,
        data: Buffer.from(f.content).toString("base64"),
      })),
    });
    if (preview.excluded.length)
      throw Error(
        preview.excluded.map((f) => `${f.path}：${f.reason}`).join("；"),
      );
    const bytes = d.files.reduce((n, f) => n + Buffer.byteLength(f.content), 0);
    if (bytes > (task.kind === "document" ? 200000 : 256 * 1024))
      throw Error("回传正文超过本次文件范围上限");
    const before = await this.base(task, h.baseVersionId);
    if (fileHash(before) !== h.baseHash) throw conflict("交接起点已变化");
    const files = d.files
      .map((f) => ({ ...f, hash: hash(f.content) }))
      .sort((a, b) => a.path.localeCompare(b.path));
    if (task.kind === "document" && !files[0].content.trim())
      throw Error("文稿不能为空");
    const latest = this.engine.detail(task.id).versions.at(-1);
    const previewHash = hash(
      JSON.stringify({
        key,
        revision: d.revision,
        files,
        reportedModel: d.reportedModel,
      }),
    );
    return {
      files,
      diff: diffFiles(before, files),
      hash: previewHash,
      baseVersionId: h.baseVersionId,
      conflict: Boolean(latest && latest.id !== h.baseVersionId),
      reportedModel: d.reportedModel,
    };
  }
  async saveReturn(key: string, actor: string, raw: unknown) {
    const d = z
      .object({ previewHash: z.string().length(64), input: returnedSchema })
      .strict()
      .parse(raw);
    if (this.busy.has(key)) throw conflict("正在保存返回成果");
    this.busy.add(key);
    try {
      const p = await this.returnPreview(key, actor, d.input);
      if (p.hash !== d.previewHash)
        throw conflict("返回内容已变化，请重新预检");
      const h = this.store.get<ExternalHandoff>("external_handoff", key),
        task = this.collab.task(h.taskId, actor),
        keyVersion = id();
      await saveSnapshot(
        join(this.engine.root, "artifacts"),
        keyVersion,
        p.files,
        this.policy(task),
        task.fileScope,
      );
      this.collab.project(task.projectId, actor);
      if (
        this.store.get<ExternalHandoff>("external_handoff", key).revision !==
        h.revision
      )
        throw conflict();
      const v: CodeVersion = {
        id: keyVersion,
        taskId: task.id,
        parentId: h.baseVersionId,
        authorId: actor,
        files: p.files,
        hash: fileHash(p.files),
        diff: p.diff,
        summary: `豆包 · 人工交接；模型：${p.reportedModel ? `${p.reportedModel}（用户提供）` : "未知"}；平台未自动调用豆包，内部工具和用量未知。`,
        test: {
          command: "",
          cwd: "",
          exitCode: null,
          output:
            task.kind === "document"
              ? "人工回传文件校验；不运行代码"
              : "仅文件校验，未运行测试或交互验收",
          at: now(),
          source: "platform",
          status: "not_run",
        },
        createdAt: now(),
        partial: false,
        conflict: p.conflict,
      };
      this.store.transaction(() => {
        const latest = this.engine.detail(task.id).versions.at(-1);
        v.conflict = Boolean(latest && latest.id !== h.baseVersionId);
        this.store.put("version", v);
        this.store.put("external_handoff", {
          ...h,
          state: "returned",
          revision: h.revision + 1,
          updatedAt: now(),
          returnedVersionId: v.id,
          reportedModel: p.reportedModel || undefined,
        });
      });
      this.work.changed(task.projectId);
      return v;
    } finally {
      this.busy.delete(key);
    }
  }
}
