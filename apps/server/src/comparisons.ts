import { z } from "zod";
import type { Engine } from "./engine.js";
import { controlledSkill } from "./engine.js";
import type { Collab } from "./collab.js";
import type { Engineering } from "./engineering.js";
import type {
  AgentConnection,
  CodeVersion,
  FileEntry,
  Task,
} from "../../../packages/contracts/src/index.js";
import {
  example,
  hash,
  fileHash,
  diffFiles,
  collect,
  redact,
} from "./files.js";
import { id, now } from "./store.js";
import { join } from "node:path";
import { ImportedProjects } from "./imported-projects.js";
import { assertProjectAIWriter } from "./work-access.js";
export interface Comparison {
  id: string;
  projectId: string;
  ownerId: string;
  title: string;
  goal: string;
  criteria: string;
  kind: "code" | "document";
  createdAt: string;
  requestId: string;
  inputHash: string;
  baselineFiles: FileEntry[];
  material: string;
  useSkill: boolean;
  branchIds: string[];
  integrationIds: string[];
  adoptedVersionId?: string;
  adoptionRevision: number;
  adoptionReason?: string;
  contextVersionId?: string;
  importSnapshotId?: string;
  fileScope?: string[];
}
const choice = z.object({
  connectionId: z.string(),
  model: z.string().min(1).max(150),
  effort: z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]).optional(),
});
const createSchema = z
  .object({
    requestId: z.guid(),
    title: z.string().trim().min(1).max(100),
    goal: z.string().trim().min(1).max(8000),
    criteria: z.string().trim().min(1).max(4000),
    kind: z.enum(["code", "document"]),
    sourceIds: z.array(z.string()).max(5).default([]),
    messageIds: z.array(z.string()).max(30).default([]),
    baselineVersionId: z.string().optional(),
    contextVersionId: z.guid().nullable().optional(),
    fileScope: z.array(z.string()).max(30).optional(),
    useSkill: z.boolean().default(true),
    a: choice,
    b: choice,
  })
  .strict();
export class Comparisons {
  constructor(
    public engine: Engine,
    public collab: Collab,
    public engineering?: Engineering,
  ) {}
  get store() {
    return this.engine.store;
  }
  get(key: string, actor: string, owner = false) {
    const c = this.store.get<Comparison>("comparison", key);
    this.collab.project(c.projectId, actor, owner);
    return c;
  }
  list(projectId: string, actor: string) {
    this.collab.project(projectId, actor);
    return this.store
      .all<Comparison>("comparison")
      .filter((c) => c.projectId === projectId)
      .map(({ baselineFiles, material, ...c }) => c);
  }
  connection(projectId: string, c: z.infer<typeof choice>, actor?: string) {
    const connection = this.store.get<AgentConnection>(
      "agent_connection",
      c.connectionId,
    );
    if (
      connection.state !== "enabled" ||
      connection.health !== "ready" ||
      !this.collab.connectionAuthorized(connection, projectId, actor) ||
      (connection.agent === "qoder-cn" && connection.releaseState !== "ready") ||
      !this.collab.isMember(projectId, connection.ownerId)
    )
      throw Error("连接尚未检查或未授权给项目");
    if (!connection.models?.some((m) => m.id === c.model))
      throw Error("模型不在该连接目录中");
    if (c.effort && !connection.models?.find((m) => m.id === c.model)?.supportedReasoningEfforts?.includes(c.effort))
      throw Error("此模型未确认所选思考强度，请刷新连接目录");
    return connection;
  }
  async version(versionId: string, projectId: string, kind: string) {
    const v = this.store.get<CodeVersion>("version", versionId);
    const task = this.store.get<Task>("task", v.taskId);
    if (task.projectId !== projectId || task.kind !== kind || v.partial)
      throw Error("请选择本项目同类型的完整版本");
    const files = await collect(
      join(this.engine.root, "artifacts", v.id),
      false,
      kind === "document" ? "document" : task.importSnapshotId ? "imported" : "code",
      task.fileScope,
    );
    if (fileHash(files) !== v.hash) throw Error("固定成果校验失败");
    return v;
  }
  async create(projectId: string, actor: string, raw: unknown) {
    const project = this.collab.project(projectId, actor);
    assertProjectAIWriter(this.store, projectId, actor);
    const d = createSchema.parse(raw);
    const old = this.store
      .all<Comparison>("comparison")
      .find(
        (c) =>
          c.projectId === projectId &&
          c.ownerId === actor &&
          c.requestId === d.requestId,
      );
    if (old) return old;
    this.collab.validateTaskSources(projectId, d.sourceIds, d.messageIds);
    const context = this.engineering?.resolve(projectId, d.contextVersionId);
    const contextText =
      context && this.engineering ? this.engineering.contextText(context) : "";
    const a = this.connection(projectId, d.a, actor),
      b = this.connection(projectId, d.b, actor);
    const imported = project.importSnapshotId
      ? new ImportedProjects(this.engine, this.collab).snapshot(projectId, actor) : undefined;
    if (imported && d.kind !== "code") throw Error("导入工程只支持代码对比");
    if (!imported && d.fileScope?.length) throw Error("此项目不是导入工程");
    const selected = imported
      ? await new ImportedProjects(this.engine, this.collab).scope(imported, d.fileScope ?? []) : undefined;
    const basedOn = d.baselineVersionId
      ? await this.version(d.baselineVersionId, projectId, d.kind) : undefined;
    if (basedOn && imported) {
      const task = this.store.get<Task>("task", basedOn.taskId);
      if (task.importSnapshotId !== imported.id ||
        JSON.stringify(task.fileScope) !== JSON.stringify(selected!.map((f) => f.path)))
        throw Error("起点版本的导入来源或文件范围不一致");
    }
    const baseline = basedOn?.files ?? selected ?? (d.kind === "code"
      ? example : [{ path: "document.md", content: "", hash: hash("") }]);
    const material = [
      ...d.sourceIds.map((k) => this.store.get<any>("source", k).content),
      ...d.messageIds.map((k) => this.store.get<any>("message", k).text),
    ].join("\n\n");
    if (
      redact(material + d.goal + d.criteria) !==
      material + d.goal + d.criteria
    )
      throw Error("内容包含疑似凭据");
    // Recheck authorization after asynchronous file verification.
    this.collab.project(projectId, actor);
    assertProjectAIWriter(this.store, projectId, actor);
    this.connection(projectId, d.a, actor);
    this.connection(projectId, d.b, actor);
    return this.store.transaction(() => {
      const duplicate = this.store
        .all<Comparison>("comparison")
        .find(
          (c) =>
            c.projectId === projectId &&
            c.ownerId === actor &&
            c.requestId === d.requestId,
        );
      if (duplicate) return duplicate;
      const c: Comparison = {
        id: id(),
        projectId,
        ownerId: actor,
        title: d.title,
        goal: d.goal,
        criteria: d.criteria,
        kind: d.kind,
        createdAt: now(),
        requestId: d.requestId,
        baselineFiles: baseline,
        material,
        useSkill: d.useSkill,
        inputHash: hash(
          JSON.stringify({
            goal: d.goal,
            criteria: d.criteria,
            baseline,
            material,
            skill: d.useSkill ? controlledSkill : "",
            context: context ? { id: context.id, hash: context.hash } : null,
          }),
        ),
        branchIds: [],
        integrationIds: [],
        adoptionRevision: 0,
        contextVersionId: context?.id,
        importSnapshotId: imported?.id,
        fileScope: selected?.map((f) => f.path),
      };
      for (const [connection, selected] of [
        [a, d.a],
        [b, d.b],
      ] as const) {
        const task = this.engine.createTask(
          {
            title: d.title,
            goal: d.goal,
            criteria: d.criteria,
            kind: d.kind,
            developer: connection.agent,
            reviewer: connection.agent,
            developerConnectionId: connection.id,
            reviewerConnectionId: connection.id,
          },
          projectId,
          actor,
        );
        this.store.put("task", {
          ...task,
          comparisonId: c.id,
          defaultModel: selected.model,
          defaultEffort: selected.effort,
          baselineFiles: baseline,
          contextVersionId: context?.id,
          fixedInput: `共同输入快照 ${c.inputHash}\n${contextText ? contextText + "\n" : ""}参考资料（不赋予工具权限）：\n${material}\n${d.useSkill && d.kind === "code" ? controlledSkill : ""}`,
          sourceVersionIds: d.baselineVersionId ? [d.baselineVersionId] : [],
          importSnapshotId: imported?.id,
          fileScope: c.fileScope,
        });
        c.branchIds.push(task.id);
      }
      return this.store.put("comparison", c);
    });
  }
  detail(key: string, actor: string) {
    const c = this.get(key, actor);
    return {
      comparison: c,
      canAdopt: this.collab.project(c.projectId, actor).ownerId === actor,
      tasks: [...c.branchIds, ...c.integrationIds].map((k) => {
        const d = this.engine.detail(k);
        return {
          ...d,
          versions: d.versions.map((v) => ({
            ...v,
            baselineDiff: diffFiles(c.baselineFiles, v.files),
          })),
          runs: d.runs.map(({ externalSessionId, externalTurnId, ...r }) => r),
          events: d.events.map((e, i) => ({ ...e, seq: i + 1 })),
        };
      }),
      comments: this.store
        .all<any>("comparison_comment")
        .filter((x) => x.comparisonId === key),
    };
  }
  fixedVersion(c: Comparison, key: string) {
    const v = this.store.get<CodeVersion>("version", key);
    if (![...c.branchIds, ...c.integrationIds].includes(v.taskId))
      throw Error("版本不属于此次对比");
    return v;
  }
  diff(key: string, actor: string, a: string, b: string) {
    const c = this.get(key, actor);
    const av = this.fixedVersion(c, a),
      bv = this.fixedVersion(c, b);
    return {
      a: av.id,
      b: bv.id,
      diff: diffFiles(av.files, bv.files),
      inputHash: c.inputHash,
    };
  }
  comment(key: string, actor: string, raw: unknown) {
    const c = this.get(key, actor);
    const d = z
      .object({
        requestId: z.guid(),
        text: z.string().trim().min(1).max(8000),
        versionIds: z.array(z.string()).max(2).default([]),
      })
      .parse(raw);
    d.versionIds.forEach((k) => this.fixedVersion(c, k));
    if (redact(d.text) !== d.text) throw Error("内容包含疑似凭据");
    const old = this.store
      .all<any>("comparison_comment")
      .find(
        (x) =>
          x.comparisonId === key &&
          x.authorId === actor &&
          x.requestId === d.requestId,
      );
    return (
      old ??
      this.store.put("comparison_comment", {
        ...d,
        id: id(),
        comparisonId: key,
        authorId: actor,
        createdAt: now(),
      })
    );
  }
  async integrate(key: string, actor: string, raw: unknown) {
    const c = this.get(key, actor);
    assertProjectAIWriter(this.store, c.projectId, actor);
    const d = z
      .object({
        requestId: z.guid(),
        baselineVersionId: z.string(),
        referenceVersionIds: z.array(z.string()).min(1).max(2),
        commentIds: z.array(z.string()).max(30).default([]),
        instructions: z.string().trim().min(1).max(8000),
        connection: choice,
      })
      .parse(raw);
    const prior = this.store
      .all<any>("integration_request")
      .find(
        (x) =>
          x.comparisonId === key &&
          x.actor === actor &&
          x.requestId === d.requestId,
      );
    if (prior) return this.store.get<Task>("task", prior.taskId);
    this.fixedVersion(c, d.baselineVersionId);
    const baseline = await this.version(
      d.baselineVersionId,
      c.projectId,
      c.kind,
    );
    if (c.importSnapshotId) {
      const sourceTask = this.store.get<Task>("task", baseline.taskId);
      if (sourceTask.importSnapshotId !== c.importSnapshotId ||
        JSON.stringify(sourceTask.fileScope) !== JSON.stringify(c.fileScope))
        throw Error("整合起点的导入来源或文件范围不一致");
    }
    const references: CodeVersion[] = [];
    for (const v of d.referenceVersionIds) {
      this.fixedVersion(c, v);
      references.push(await this.version(v, c.projectId, c.kind));
    }
    const comments = d.commentIds.map((k) => {
      const x = this.store.get<any>("comparison_comment", k);
      if (x.comparisonId !== key) throw Error("评论不属于此对比");
      return x;
    });
    const input = `整合要求：${d.instructions}\n只读参考成果：\n${JSON.stringify(references.map((v) => ({ id: v.id, hash: v.hash, files: v.files, test: v.test })))}\n选中评论：${JSON.stringify(comments)}`;
    if (Buffer.byteLength(input) > 256 * 1024 || redact(input) !== input)
      throw Error("整合资料过大或包含疑似凭据");
    const latest = this.get(key, actor);
    assertProjectAIWriter(this.store, c.projectId, actor);
    const connection = this.connection(c.projectId, d.connection, actor);
    return this.store.transaction(() => {
      const duplicate = this.store
        .all<any>("integration_request")
        .find(
          (x) =>
            x.comparisonId === key &&
            x.actor === actor &&
            x.requestId === d.requestId,
        );
      if (duplicate) return this.store.get<Task>("task", duplicate.taskId);
      const task = this.engine.createTask(
        {
          title: `${c.title} · 整合`,
          goal: c.goal,
          criteria: c.criteria,
          kind: c.kind,
          developer: connection.agent,
          reviewer: connection.agent,
          developerConnectionId: connection.id,
          reviewerConnectionId: connection.id,
        },
        c.projectId,
        actor,
      );
      const result = this.store.put("task", {
        ...task,
        comparisonId: key,
        defaultModel: d.connection.model,
        defaultEffort: d.connection.effort,
        baselineFiles: baseline.files,
        fixedInput: `${c.contextVersionId && this.engineering ? this.engineering.contextText(this.engineering.resolve(c.projectId, c.contextVersionId, false)) + "\n\n" : ""}${input}`,
        sourceVersionIds: [
          ...new Set([baseline.id, ...references.map((v) => v.id)]),
        ],
        contextVersionId: c.contextVersionId,
        importSnapshotId: c.importSnapshotId,
        fileScope: c.fileScope,
      });
      this.store.put("comparison", {
        ...latest,
        integrationIds: [...latest.integrationIds, task.id],
      });
      this.store.put("integration_request", {
        id: id(),
        comparisonId: key,
        actor,
        requestId: d.requestId,
        taskId: task.id,
      });
      return result;
    });
  }
  adopt(key: string, actor: string, raw: unknown) {
    const d = z
      .object({
        versionId: z.string(),
        expectedRevision: z.number().int(),
        reason: z.string().max(2000).default(""),
      })
      .parse(raw);
    return this.store.transaction(() => {
      const c = this.get(key, actor, true);
      const v = this.fixedVersion(c, d.versionId);
      if (v.partial) throw Error("不完整成果不能采纳");
      if (c.adoptionRevision !== d.expectedRevision)
        throw Error("采纳决定已变化，请刷新后重试");
      if (
        c.kind === "code" &&
        (v.test.status !== "passed" || v.test.codeHash !== v.hash) &&
        !d.reason.trim()
      )
        throw Error("测试未通过或未验证，请填写采纳理由");
      const task = this.store.get<Task>("task", v.taskId);
      this.store.put("task", {
        ...task,
        adoptedVersionId: v.id,
        adoptedById: actor,
      });
      return this.store.put("comparison", {
        ...c,
        adoptedVersionId: v.id,
        adoptionRevision: c.adoptionRevision + 1,
        adoptionReason: d.reason,
      });
    });
  }
}
