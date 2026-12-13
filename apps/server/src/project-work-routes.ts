import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { ProjectWork } from "./project-work.js";
import { ExternalHandoffs } from "./external-handoffs.js";
import { BrowserVerifications } from "./browser-verification.js";
import { ImportedProjects } from "./imported-projects.js";
import type { Collab } from "./collab.js";
import { fileHash, saveSnapshot } from "./files.js";
import { id, now } from "./store.js";
import { join } from "node:path";
import { staticSample } from "../../../packages/examples/static-sample.js";
import { Continuations } from './continuity.js';
export function projectWorkRoutes(
  app: FastifyInstance,
  collab: Collab,
  userId: (req: any) => string,
) {
  const work = new ProjectWork(collab),
    handoffs = new ExternalHandoffs(work),
    browser = new BrowserVerifications(work), continuations = new Continuations(collab);
  const key = (req: any) => req.params.id;
  const samples = new Set<string>();
  app.addHook("onClose", () => browser.close());
  app.addHook("onReady", async () => {
    if (!collab.engine.simulated)
      await browser.environment.reconcileInstances();
  });
  app.get("/api/projects/:id/work-items", async (req) =>
    work.list(key(req), userId(req)),
  );
  app.get<{Params:{id:string};Querystring:{after?:string}}>('/api/tasks/:id/continuations',async req=>
    continuations.list(req.params.id,userId(req),req.query.after===undefined?0:Number(req.query.after)));
  app.post<{Params:{id:string}}>('/api/tasks/:id/continuations',async req=>
    continuations.capture(req.params.id,userId(req),req.body));
  app.get<{Params:{id:string}}>('/api/continuations/:id',async req=>continuations.get(req.params.id,userId(req)));
  app.get("/api/projects/:id/work-sources", async (req) =>
    work.sources(key(req), userId(req)),
  );
  app.get("/api/projects/:id/work-overview", async (req) =>
    work.overview(key(req), userId(req)),
  );
  app.post("/api/projects/:id/work-items", async (req) =>
    work.create(key(req), userId(req), req.body),
  );
  app.post("/api/work-items/:id", async (req) =>
    work.update(key(req), userId(req), req.body),
  );
  app.get("/api/versions/:id/comments", async (req) =>
    work.comments(key(req), userId(req)),
  );
  app.post("/api/versions/:id/comments", async (req) =>
    work.comment(key(req), userId(req), req.body),
  );
  app.post("/api/comments/:id/resolve", async (req) =>
    work.resolveComment(key(req), userId(req), req.body),
  );
  app.post("/api/versions/:id/feedback", async (req) =>
    work.feedback(key(req), userId(req), req.body),
  );
  app.get("/api/tasks/:id/timeline", async (req) =>
    work.timeline(key(req), userId(req)),
  );
  app.post("/api/work-inbox/read", async (req) =>
    work.markRead(
      userId(req),
      z
        .object({ itemId: z.string().max(150) })
        .strict()
        .parse(req.body).itemId,
    ),
  );
  app.get("/api/projects/:id/external-handoffs", async (req) =>
    handoffs.list(key(req), userId(req)),
  );
  app.post("/api/external-handoffs/preview", async (req) =>
    handoffs.preview(userId(req), req.body),
  );
  app.post("/api/external-handoffs", async (req) =>
    handoffs.create(userId(req), req.body),
  );
  app.get("/api/external-handoffs/:id", async (req) =>
    handoffs.get(key(req), userId(req)),
  );
  app.get("/api/external-handoffs/:id/download", async (req, reply) => {
    const h = await handoffs.get(key(req), userId(req));
    return reply
      .header(
        "Content-Disposition",
        `attachment; filename="handoff-${h.id.slice(0, 8)}.md"`,
      )
      .type("text/plain; charset=utf-8")
      .send(h.input);
  });
  app.post("/api/external-handoffs/:id/state", async (req) =>
    handoffs.state(key(req), userId(req), req.body),
  );
  app.post(
    "/api/external-handoffs/:id/return-preview",
    { bodyLimit: 2 * 1024 * 1024 },
    async (req) => handoffs.returnPreview(key(req), userId(req), req.body),
  );
  app.post(
    "/api/external-handoffs/:id/return",
    { bodyLimit: 2 * 1024 * 1024 },
    async (req) => handoffs.saveReturn(key(req), userId(req), req.body),
  );
  app.get("/api/browser-verification/capability", async (req) => ({
    ...browser.capability(),
    canCheckEnvironment: userId(req) === "local-owner",
  }));
  app.get("/api/projects/:id/browser-verifications", async (req) => {
    collab.project(key(req), userId(req));
    return collab.store
      .all<any>("browser_verification")
      .filter((b) => b.projectId === key(req));
  });
  app.post("/api/browser-verification/environment/check", async (req) => {
    if (userId(req) !== "local-owner")
      throw Object.assign(Error("仅主机所有者可以检查隔离环境"), {
        statusCode: 403,
      });
    z.object({}).strict().parse(req.body);
    if (collab.engine.simulated)
      throw Object.assign(Error("模拟环境不启动真实隔离检查"), {
        statusCode: 409,
      });
    if (
      collab.engine.store
        .all<any>("run")
        .some((r) =>
          [
            "queued",
            "running",
            "waiting_approval",
            "stopping",
            "unknown",
          ].includes(r.state),
        )
    )
      throw Object.assign(Error("请先结束或核实当前运行"), { statusCode: 409 });
    await browser.environment.check();
    return { ...browser.capability(), canCheckEnvironment: true };
  });
  app.get("/api/versions/:id/browser-verifications", async (req) =>
    browser.list(key(req), userId(req)),
  );
  app.get("/api/versions/:id/browser-preflight", async (req) =>
    browser.preflight(key(req), userId(req)),
  );
  app.post("/api/versions/:id/browser-verifications", async (req) =>
    browser.prepare(key(req), userId(req), req.body),
  );
  app.get("/api/browser-evidence/:id", async (req, reply) =>
    reply.type("image/png").send(await browser.image(key(req), userId(req))),
  );
  app.post("/api/project-work/sample", async (req) => {
    const d = z
        .object({ clientId: z.guid() })
        .strict()
        .parse(req.body),
      actor = userId(req);
    const lock = `${actor}:${d.clientId}`;
    if (samples.has(lock))
      throw Object.assign(Error("正在建立样本，请稍后刷新"), {
        statusCode: 409,
      });
    samples.add(lock);
    try {
      const importer = new ImportedProjects(collab.engine, collab),
        upload = {
          name: "小网页 · 交接与验收样本",
          description:
            "独立非敏感样本；预置计数按钮缺陷，用于手动交接和后续浏览器验收。",
          files: Object.entries(staticSample).map(([path, content]) => ({
            path,
            data: Buffer.from(content).toString("base64"),
          })),
        };
      const result = await importer.confirm(actor, {
        requestId: d.clientId,
        previewHash: importer.preview(upload).hash,
        upload,
      });
      const prior = collab.store
        .all<any>("task")
        .find((t) => t.projectId === result.project.id);
      if (prior) return { ...result, task: prior };
      const files = await importer.scope(
          result.snapshot,
          result.snapshot.files.map((f) => f.path),
        ),
        versionId = id();
      await saveSnapshot(
        join(collab.engine.root, "artifacts"),
        versionId,
        files,
        "imported",
        files.map((f) => f.path),
      );
      const task = collab.engine.createTask(
        {
          title: "修复网页计数按钮",
          goal: "按钮每点击一次，计数增加 1；保持清除按钮和页面布局。",
          criteria: "从 0 点击两次得到 2；清除后为 0；手机尺寸可阅读。",
          kind: "code",
          developer: "hermes",
          reviewer: "codex",
        },
        result.project.id,
        actor,
      );
      collab.store.put("task", {
        ...task,
        importSnapshotId: result.snapshot.id,
        fileScope: files.map((f) => f.path),
        baselineFiles: files,
      });
      collab.store.put("version", {
        id: versionId,
        taskId: task.id,
        authorId: actor,
        files,
        hash: fileHash(files),
        diff: "",
        summary: "内置非敏感网页样本（存在预置缺陷；未通过交互验收）",
        createdAt: now(),
        partial: false,
        test: {
          command: "",
          cwd: "",
          exitCode: null,
          output: "未运行代码或交互检查",
          status: "not_run",
          source: "platform",
          at: now(),
        },
      });
      return {
        ...result,
        task: collab.store.get<any>("task", task.id),
        versionId,
      };
    } finally {
      samples.delete(lock);
    }
  });
  return { work, browser, handoffs };
}
