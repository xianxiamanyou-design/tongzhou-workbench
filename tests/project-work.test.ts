import { createMockHostEngine } from './mock-host-engine.js';
import { describe, it, expect, vi } from "vitest";
import {
  mkdtemp,
  readFile,
  writeFile,
  symlink,
  rename,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { Engine } from "../apps/server/src/engine.js";
import { Auth } from "../apps/server/src/auth.js";
import { Collab } from "../apps/server/src/collab.js";
import { Connections } from "../apps/server/src/connections.js";
import { createApp } from "../apps/server/src/app.js";
import { MockRuntime } from "../apps/worker/src/mock.js";
import { ProjectWork } from "../apps/server/src/project-work.js";
import { ExternalHandoffs } from "../apps/server/src/external-handoffs.js";
import { BrowserVerifications } from "../apps/server/src/browser-verification.js";
import { SimulatedBrowserSession } from "../apps/worker/src/mock-browser.js";
import { Store, id } from "../apps/server/src/store.js";
import { backup, restore } from "../scripts/backup.js";

async function fixture(runtime?: any) {
  const root = await mkdtemp(join(tmpdir(), "relay-project-work-"));
  const engine = createMockHostEngine(root, runtime ?? (() => new MockRuntime())),
    auth = new Auth(engine.store);
  const owner = auth.bootstrap(
    auth.prepareBootstrap()!,
    "项目负责人",
    "test-only-password",
  );
  const collab = new Collab(engine, auth),
    project = collab.createProject(owner.user.id, { name: "项目推进测试" });
  const member = collab.acceptInvite(
    collab.createInvite(project.id, owner.user.id).token,
    undefined,
    "项目成员",
    "test-only-password",
  );
  const connections = new Connections(engine, collab);
  for (const c of engine.store.all<any>("agent_connection")) {
    await connections.check(c.id, owner.user.id);
    await connections.update(c.id, owner.user.id, {
      projectIds: [...c.projectIds, project.id],
    });
  }
  const app = await createApp(engine),
    work = new ProjectWork(collab),
    handoffs = new ExternalHandoffs(work);
  const task = engine.createTask(
    {
      title: "项目文稿",
      goal: "准确说明协作边界",
      criteria: "不夸大能力",
      kind: "document",
      developer: "codex",
      reviewer: "hermes",
    },
    project.id,
    owner.user.id,
  );
  const call = (url: string, actor: any = owner, payload?: any) =>
    app.inject({
      url,
      method: payload === undefined ? "GET" : "POST",
      headers: {
        host: "127.0.0.1:4317",
        cookie: `relay_session=${actor.token}`,
        "x-relay-csrf": actor.csrf,
      },
      payload,
    });
  const close = async () => {
    await app.close();
    await engine.shutdown();
  };
  const sample = async () => {
    const r = await call("/api/project-work/sample", owner, { clientId: id() });
    expect(r.statusCode, r.body).toBe(200);
    return r.json();
  };
  return {
    root,
    engine,
    auth,
    owner,
    member,
    collab,
    project,
    task,
    app,
    call,
    work,
    handoffs,
    close,
    sample,
  };
}
async function until(check: () => boolean) {
  const deadline = Date.now() + 6000;
  while (!check()) {
    if (Date.now() > deadline) throw Error("模拟运行未完成");
    await new Promise((r) => setTimeout(r, 10));
  }
}
async function makeHandoff(
  f: Awaited<ReturnType<typeof fixture>>,
  taskId = f.task.id,
  baseVersionId?: string,
) {
  const p = await f.handoffs.preview(f.owner.user.id, {
    taskId,
    baseVersionId,
  });
  return f.handoffs.create(f.owner.user.id, {
    clientId: id(),
    previewHash: p.inputHash,
    input: p.data,
  });
}

describe("项目推进、人工交接与浏览器证据（仅模拟模型）", () => {
  it("个人 Todo 的工作项事件可订阅，其他账号仍不能读取", async () => {
    const f = await fixture();
    await f.app.listen({ host: "127.0.0.1", port: 0 });
    const port = (f.app.server.address() as { port: number }).port;
    let response: IncomingMessage | undefined;
    const request = httpRequest({
      host: "127.0.0.1",
      port,
      path: "/api/projects/todo-example/events",
      headers: {
        host: "127.0.0.1:4317",
        cookie: `relay_session=${f.owner.token}`,
      },
    });
    const ready = new Promise<IncomingMessage>((resolve, reject) => {
      request.on("response", (r) => {
        response = r;
        resolve(r);
      });
      request.on("error", reject);
    });
    request.end();
    try {
      await until(
        () =>
          Boolean(response) || f.engine.bus.listenerCount("project-event") > 0,
      );
      f.work.create("todo-example", f.owner.user.id, {
        clientId: id(),
        title: "个人工作项",
      });
      const res = await ready;
      expect(res.statusCode).toBe(200);
      let received = "";
      res.on("data", (b: Buffer) => {
        received += b.toString();
      });
      await until(() => received.includes("event: refresh"));
      expect(
        (await f.call("/api/projects/todo-example/events", f.member))
          .statusCode,
      ).toBe(404);
      expect(
        (await f.call("/api/projects/not-a-project/events")).statusCode,
      ).toBe(400);
      expect(f.engine.store.all("run")).toHaveLength(0);
    } finally {
      response?.destroy();
      request.destroy();
      await f.close();
    }
  });
  it("人负责的工作项与 AI 分离；自行认领、权限、并发和完成确认", async () => {
    const f = await fixture();
    try {
      const input = {
        clientId: id(),
        title: "整理网页修改要求",
        taskIds: [f.task.id],
      };
      const w = f.work.create(f.project.id, f.owner.user.id, input);
      expect(f.work.create(f.project.id, f.owner.user.id, input).id).toBe(w.id);
      const claimed = f.work.update(w.id, f.member.user.id, {
        revision: 1,
        assigneeId: f.member.user.id,
      });
      expect(() =>
        f.work.update(w.id, f.owner.user.id, { revision: 1, state: "doing" }),
      ).toThrow("更新");
      expect(() =>
        f.work.update(w.id, f.member.user.id, {
          revision: claimed.revision,
          state: "done",
        }),
      ).toThrow("负责人");
      expect(() =>
        f.work.update(w.id, f.member.user.id, {
          revision: claimed.revision,
          assigneeId: f.owner.user.id,
        }),
      ).toThrow();
      const pending = f.work.update(w.id, f.member.user.id, {
        revision: claimed.revision,
        state: "acceptance",
        blocker: "等待负责人验收",
      });
      const inbox = f.work
        .inbox(f.owner.user.id)
        .find((i) => i.targetId === w.id)!;
      f.work.markRead(f.owner.user.id, inbox.id);
      expect(f.work.list(f.project.id, f.owner.user.id)[0].state).toBe(
        "acceptance",
      );
      expect(
        f.work.inbox(f.owner.user.id).find((i) => i.id === inbox.id)?.read,
      ).toBe(true);
      const done = f.work.update(w.id, f.owner.user.id, {
        revision: pending.revision,
        state: "done",
        blocker: "",
      });
      expect(done.completedById).toBe(f.owner.user.id);
      expect(() =>
        f.work.update(w.id, f.member.user.id, {
          revision: done.revision,
          state: "doing",
        }),
      ).toThrow();
      expect(f.engine.store.all("run")).toHaveLength(0);
    } finally {
      await f.close();
    }
  });
  it("跨项目来源、私人工作项和成员移除后待办/详情全部拒绝", async () => {
    const f = await fixture();
    try {
      const privateProject = f.collab.createProject(f.owner.user.id, {
        name: "私人",
        visibility: "private",
      });
      const message = f.collab.sendMessage(f.project.id, f.owner.user.id, {
        clientId: id(),
        text: "需要完成的事",
      });
      expect(() =>
        f.work.create(privateProject.id, f.owner.user.id, {
          clientId: id(),
          title: "越权引用",
          source: { kind: "message", id: message.id },
        }),
      ).toThrow();
      const w = f.work.create(f.project.id, f.owner.user.id, {
        clientId: id(),
        title: "交给成员",
        assigneeId: f.member.user.id,
      });
      expect(f.work.inbox(f.member.user.id)).toHaveLength(1);
      expect(
        (
          await f.call(
            `/api/projects/${privateProject.id}/work-items`,
            f.member,
          )
        ).statusCode,
      ).toBe(404);
      await f.collab.removeMember(
        f.project.id,
        f.member.user.id,
        f.owner.user.id,
      );
      expect(f.work.inbox(f.member.user.id)).toHaveLength(0);
      expect(
        (
          await f.call(`/api/work-items/${w.id}`, f.member, {
            revision: 1,
            state: "doing",
          })
        ).statusCode,
      ).toBe(404);
    } finally {
      await f.close();
    }
  });
  it("文稿交接预览、固定任务包、返回差异和独立版本；无模型记录", async () => {
    const f = await fixture();
    try {
      const first = await f.engine.manualVersion(
        f.task.id,
        "# 原稿\n",
        f.owner.user.id,
      );
      const h = await makeHandoff(f, f.task.id, first.id);
      expect(h.input).toContain(first.hash);
      const current = f.handoffs.state(h.id, f.owner.user.id, {
        revision: h.revision,
        state: "awaiting_return",
      });
      const newer = await f.engine.manualVersion(
        f.task.id,
        "# 其他成员的新稿\n",
        f.member.user.id,
        first.id,
      );
      const input = {
        revision: current.revision,
        files: [
          { path: "document.md", content: "# 人工返回\n普通聊天不调用 AI。" },
        ],
        reportedModel: "用户填写的模型",
      };
      const p = await f.handoffs.returnPreview(h.id, f.owner.user.id, input);
      expect(p.conflict).toBe(true);
      const v = await f.handoffs.saveReturn(h.id, f.owner.user.id, {
        previewHash: p.hash,
        input,
      });
      expect(v).toMatchObject({
        parentId: first.id,
        conflict: true,
        partial: false,
      });
      expect(v.summary).toContain("用户提供");
      expect(v.runId).toBeUndefined();
      expect(v.test.status).toBe("not_run");
      expect(f.engine.detail(f.task.id).versions.map((v) => v.id)).toEqual([
        first.id,
        newer.id,
        v.id,
      ]);
      expect(
        await readFile(
          join(f.root, "artifacts", first.id, "document.md"),
          "utf8",
        ),
      ).toBe("# 原稿\n");
      await expect(
        f.handoffs.saveReturn(h.id, f.owner.user.id, {
          previewHash: p.hash,
          input,
        }),
      ).rejects.toThrow();
      expect(
        f.work.timeline(f.task.id, f.owner.user.id).versions.at(-1)?.external[0]
          .id,
      ).toBe(h.id);
      expect(f.engine.store.all("run")).toHaveLength(0);
    } finally {
      await f.close();
    }
  });
  it("回传拒绝超限、疑似凭据、非约定文件、旧页面及无权用户", async () => {
    const f = await fixture();
    try {
      const h = await makeHandoff(f);
      for (const files of [
        [{ path: "../document.md", content: "x" }],
        [{ path: "document.md", content: "sk-SYNTHETICONLY1234567890" }],
        [{ path: "document.md", content: "字".repeat(70000) }],
        [{ path: "document.md", content: "" }],
        [
          { path: "document.md", content: "x" },
          { path: "extra.md", content: "x" },
        ],
      ])
        await expect(
          f.handoffs.returnPreview(h.id, f.owner.user.id, {
            revision: 1,
            files,
          }),
        ).rejects.toThrow();
      await expect(
        f.handoffs.returnPreview(h.id, f.member.user.id, {
          revision: 1,
          files: [{ path: "document.md", content: "x" }],
        }),
      ).rejects.toThrow();
      f.handoffs.state(h.id, f.owner.user.id, {
        revision: 1,
        state: "cancelled",
      });
      await expect(
        f.handoffs.returnPreview(h.id, f.owner.user.id, {
          revision: 1,
          files: [{ path: "document.md", content: "x" }],
        }),
      ).rejects.toThrow();
      expect(f.engine.detail(f.task.id).versions).toHaveLength(0);
    } finally {
      await f.close();
    }
  });
  it("交接包被篡改或父目录换成符号链接时不可读取", async () => {
    const f = await fixture();
    try {
      const h = await makeHandoff(f),
        path = join(f.root, "handoffs", h.id, "task.md");
      await writeFile(path, "变更");
      await expect(f.handoffs.get(h.id, f.owner.user.id)).rejects.toThrow(
        "校验",
      );
      await writeFile(path, h.input);
      await rename(
        join(f.root, "handoffs", h.id),
        join(f.root, "saved-handoff"),
      );
      await symlink(
        join(f.root, "saved-handoff"),
        join(f.root, "handoffs", h.id),
      );
      await expect(f.handoffs.get(h.id, f.owner.user.id)).rejects.toThrow(
        "符号链接",
      );
    } finally {
      await f.close();
    }
  });
  it("批注绑定准确版本和行范围，转工作项/修订不执行；旧确认被拒绝", async () => {
    const f = await fixture();
    try {
      const v1 = await f.engine.manualVersion(
        f.task.id,
        "# 标题\n内容",
        f.owner.user.id,
      );
      const v2 = await f.engine.manualVersion(
        f.task.id,
        "# 新稿",
        f.member.user.id,
        v1.id,
      );
      const c = f.work.comment(v1.id, f.member.user.id, {
        clientId: id(),
        text: "改标题",
        file: "document.md",
        startLine: 1,
      });
      expect(f.work.inbox(f.owner.user.id).find(row=>row.id===`comment:${c.id}`)).toMatchObject({
        kind:"comment",targetId:v1.id,taskId:f.task.id,commentId:c.id,
      });
      expect(f.work.comments(v2.id, f.owner.user.id)).toHaveLength(0);
      expect(() =>
        f.work.comment(v1.id, f.owner.user.id, {
          clientId: id(),
          text: "越界",
          file: "document.md",
          startLine: 8,
        }),
      ).toThrow();
      expect(() =>
        f.work.feedback(v2.id, f.owner.user.id, { commentIds: [c.id] }),
      ).toThrow();
      expect(
        f.work.feedback(v1.id, f.owner.user.id, { commentIds: [c.id] })
          .feedback,
      ).toContain(v1.hash);
      const w = f.work.create(f.project.id, f.member.user.id, {
        clientId: id(),
        title: c.text,
        source: { kind: "comment", id: c.id },
      });
      expect(w.state).toBe("todo");
      f.work.resolveComment(c.id, f.owner.user.id, {
        revision: 1,
        resolved: true,
      });
      expect(() =>
        f.work.resolveComment(c.id, f.member.user.id, {
          revision: 1,
          resolved: false,
        }),
      ).toThrow("更新");
      expect(f.engine.store.all("run")).toHaveLength(0);
    } finally {
      await f.close();
    }
  });
  it("人工修正文稿导出保留外部原稿来源，但不继承旧版浏览器验收", async () => {
    const f = await fixture();
    try {
      const h = await makeHandoff(f);
      const input = {
        revision: 1,
        files: [{ path: "document.md", content: "# 外部原稿\n需要修正的描述" }],
      };
      const p = await f.handoffs.returnPreview(h.id, f.owner.user.id, input);
      const original = await f.handoffs.saveReturn(h.id, f.owner.user.id, {
        input,
        previewHash: p.hash,
      });
      f.engine.store.put("browser_verification", {
        id: id(),
        versionId: original.id,
        versionHash: original.hash,
        screenshots: [],
      });
      const corrected = await f.engine.manualVersion(
        f.task.id,
        "# 已核实介绍\n人工修正后的内容",
        f.owner.user.id,
        original.id,
      );
      f.engine.adopt(f.task.id, corrected.id, f.owner.user.id, null);
      const result = await f.engine.export(f.task.id);
      const evidence = JSON.parse(
        await readFile(join(result.path, "delivery/evidence.json"), "utf8"),
      );
      expect(evidence.versionId).toBe(corrected.id);
      expect(evidence.externalHandoffs).toHaveLength(1);
      expect(evidence.externalHandoffs[0]).toMatchObject({
        returnedVersionId: original.id,
        appliesTo: "ancestor",
      });
      expect(evidence.lineage.map((v: any) => v.id)).toEqual([
        corrected.id,
        original.id,
      ]);
      expect(evidence.browser).toEqual([]);
      const summary = await readFile(
        join(result.path, "delivery/summary.md"),
        "utf8",
      );
      expect(summary).toContain("上游原稿来源");
      expect(summary).toContain("不代表当前版本已经通过旧版验收");
      expect(f.engine.store.all("run")).toHaveLength(0);
    } finally {
      await f.close();
    }
  });
  it("导出来源追溯拒绝循环或跨任务父版本，不能带出其他任务的交接信息", async () => {
    const f = await fixture();
    try {
      const v = await f.engine.manualVersion(
        f.task.id,
        "正文",
        f.owner.user.id,
      );
      f.engine.adopt(f.task.id, v.id, f.owner.user.id, null);
      f.engine.store.put("version", { ...v, parentId: v.id });
      await expect(f.engine.export(f.task.id)).rejects.toThrow("来源链");
      const other = f.engine.createTask(
        {
          title: "另一任务",
          goal: "不导出私人交接",
          criteria: "不串用",
          kind: "document",
          developer: "codex",
          reviewer: "hermes",
        },
        f.project.id,
        f.owner.user.id,
      );
      const otherVersion = await f.engine.manualVersion(
        other.id,
        "其他内容",
        f.owner.user.id,
      );
      f.engine.store.put("version", { ...v, parentId: otherVersion.id });
      await expect(f.engine.export(f.task.id)).rejects.toThrow("来源链");
    } finally {
      await f.close();
    }
  });
  it("独立网页样本、人工回传、接续任务继承文件范围和原始资源", async () => {
    const f = await fixture();
    try {
      const s = await f.sample(),
        original = f.engine.store.get<any>("version", s.versionId),
        h = await makeHandoff(f, s.task.id, s.versionId);
      const input = {
        revision: 1,
        files: original.files.map((v: any) => ({
          path: v.path,
          content:
            v.path === "app.js" ? v.content.replace("+= 2", "+= 1") : v.content,
        })),
      };
      const p = await f.handoffs.returnPreview(h.id, f.owner.user.id, input),
        v = await f.handoffs.saveReturn(h.id, f.owner.user.id, {
          previewHash: p.hash,
          input,
        });
      expect(v.hash).not.toBe(original.hash);
      const c = f.engine.store.get<any>(
        "agent_connection",
        "agent-connection-codex",
      );
      const continued = await f.call(
        `/api/projects/${s.project.id}/continuations`,
        f.owner,
        {
          requestId: id(),
          baseVersionId: v.id,
          title: "下一轮",
          goal: "改善布局",
          criteria: "保持交互",
          request: "改善布局",
          developerConnectionId: c.id,
          reviewerConnectionId: "agent-connection-hermes",
          model: c.defaultModel,
        },
      );
      expect(continued.statusCode, continued.body).toBe(200);
      expect(continued.json().task).toMatchObject({
        importSnapshotId: s.snapshot.id,
        fileScope: s.task.fileScope,
        baseVersionId: v.id,
      });
      expect(continued.json().task.baselineFiles).toEqual(v.files);
      const adopt = await f.call(`/api/tasks/${s.task.id}/adopt`, f.owner, {
        versionId: v.id,
        expectedAdoptedVersionId: null,
      });
      expect(adopt.statusCode, adopt.body).toBe(200);
      const exp = await f.call(`/api/tasks/${s.task.id}/export`, f.owner, {});
      expect(exp.statusCode, exp.body).toBe(200);
      expect(await readFile(join(exp.json().path, "app.js"), "utf8")).toContain(
        "+= 1",
      );
      const delivered = JSON.parse(
        await readFile(
          join(exp.json().path, "delivery", "evidence.json"),
          "utf8",
        ),
      );
      expect(delivered.versionId).toBe(v.id);
      expect(delivered.externalHandoffs[0].source).toBe("豆包 · 人工交接");
      expect(delivered.externalHandoffs[0].usage).toBe("未知");
      expect(
        await readFile(
          join(f.root, "artifacts", original.id, "app.js"),
          "utf8",
        ),
      ).toContain("+= 2");
      expect(f.engine.store.all("run")).toHaveLength(0);
      // Continue-from must verify unmodified source resources too, not only selected version files.
      await writeFile(
        join(f.root, "imports", s.snapshot.id, "style.css"),
        "tampered",
      );
      const invalid = await f.call(
        `/api/projects/${s.project.id}/continuations`,
        f.owner,
        {
          requestId: id(),
          baseVersionId: v.id,
          title: "不应创建",
          goal: "继续",
          criteria: "资源一致",
          request: "继续",
          developerConnectionId: c.id,
          reviewerConnectionId: "agent-connection-hermes",
          model: c.defaultModel,
        },
      );
      expect(invalid.statusCode).not.toBe(200);
      expect(invalid.body).toContain("文件已变化");
    } finally {
      await f.close();
    }
  });
  it("真实浏览器隔离未通过时，准备入口拒绝且不会调用模型", async () => {
    const f = await fixture();
    try {
      const s = await f.sample();
      const resourceCheck = await f.call(
        `/api/versions/${s.versionId}/browser-preflight`,
      );
      expect(resourceCheck.statusCode, resourceCheck.body).toBe(200);
      expect(resourceCheck.json().entries).toContain("index.html");
      expect(
        resourceCheck
          .json()
          .files.every((x: any) => /^[a-f0-9]{64}$/.test(x.hash)),
      ).toBe(true);
      // Private project existence is concealed by the existing authorization layer.
      expect(
        (
          await f.call(
            `/api/versions/${s.versionId}/browser-preflight`,
            f.member,
          )
        ).statusCode,
      ).toBe(404);
      f.engine.simulated = false;
      const cap = await f.call("/api/browser-verification/capability");
      expect(cap.json().available).toBe(false);
      expect(cap.json().reason).toContain("隔离环境");
      const attempt = await f.call(
        `/api/versions/${s.versionId}/browser-verifications`,
        f.owner,
        {
          clientId: id(),
          connectionId: "agent-connection-codex",
          model: "simulated-a",
          goal: "检查",
        },
      );
      expect(attempt.statusCode, attempt.body).toBe(409);
      f.engine.simulated = true;
      expect(f.engine.store.all("run")).toHaveLength(0);
      expect(s.project.visibility).toBe("private");
    } finally {
      await f.close();
    }
  });
  it("浏览器无法证明停止时不发布成功，并继续阻止新运行", async () => {
    const f = await fixture(() => ({
      async start() {
        return { output: "已检查", stopped: false };
      },
      async cancel() {},
      close() {},
    }));
    const close = vi
      .spyOn(SimulatedBrowserSession.prototype, "close")
      .mockRejectedValue(Error("termination unverified"));
    try {
      const s = await f.sample();
      const connection = f.engine.store.get<any>(
        "agent_connection",
        "agent-connection-codex",
      );
      const prep = await f.call(
        `/api/versions/${s.versionId}/browser-verifications`,
        f.owner,
        {
          clientId: id(),
          connectionId: connection.id,
          model: connection.defaultModel,
          goal: "检查",
        },
      );
      expect(prep.statusCode, prep.body).toBe(200);
      const confirmed = await f.call(
        `/api/requests/${prep.json().request.id}/confirm`,
        f.owner,
        {},
      );
      expect(confirmed.statusCode, confirmed.body).toBe(200);
      await until(() => f.engine.store.all<any>("run")[0]?.state === "unknown");
      await until(
        () =>
          f.engine.store.all<any>("browser_verification")[0]?.state ===
          "unknown",
      );
      expect(f.engine.store.all<any>("review")).toHaveLength(0);
      expect(f.engine.store.all<any>("run")[0].error).toContain("尚未核实");
      const next = await f.call(
        `/api/versions/${s.versionId}/browser-verifications`,
        f.owner,
        {
          clientId: id(),
          connectionId: connection.id,
          model: connection.defaultModel,
          goal: "再次检查",
        },
      );
      expect(next.statusCode, next.body).toBe(200);
      const refused = await f.call(
        `/api/requests/${next.json().request.id}/confirm`,
        f.owner,
        {},
      );
      expect(refused.statusCode, refused.body).toBe(409);
      expect(f.engine.store.all("run")).toHaveLength(1);
    } finally {
      close.mockRestore();
      await f.close();
    }
  });
  it("浏览器模拟请求走所有者确认、真实工具回传结构及固定版本，不伪造代码审阅", async () => {
    let image = false;
    const f = await fixture(() => ({
      async start(ctx: any) {
        expect(ctx.browserTool).toBeTypeOf("function");
        expect(ctx.input).not.toContain("count += 2");
        expect(ctx.input).not.toContain("现有文件：");
        await expect(
          ctx.tool({ action: "read", path: "app.js" }),
        ).rejects.toThrow("浏览器验收");
        await ctx.browserTool({ action: "snapshot" });
        const result = await ctx.browserTool({ action: "screenshot" });
        image = result.imageUrl.startsWith("data:image/png;base64,");
        return { output: "【模拟】观察报告，不是真实页面验收", stopped: false };
      },
      async cancel() {},
      close() {},
    }));
    try {
      const s = await f.sample(),
        before = f.engine.store.get<any>("version", s.versionId).hash;
      const c = f.engine.store.get<any>(
        "agent_connection",
        "agent-connection-codex",
      );
      const body = {
        clientId: id(),
        connectionId: c.id,
        model: c.defaultModel,
        entry: "index.html",
        goal: "检查按钮",
      };
      const prep = await f.call(
        `/api/versions/${s.versionId}/browser-verifications`,
        f.owner,
        body,
      );
      expect(prep.statusCode, prep.body).toBe(200);
      const repeated = await f.call(
        `/api/versions/${s.versionId}/browser-verifications`,
        f.owner,
        body,
      );
      expect(repeated.json().request.id).toBe(prep.json().request.id);
      const reopened = await f.call(
        `/api/versions/${s.versionId}/browser-verifications`,
        f.owner,
        { ...body, clientId: id() },
      );
      expect(reopened.statusCode, reopened.body).toBe(200);
      expect(reopened.json().request.id).toBe(prep.json().request.id);
      expect(f.engine.store.all("run")).toHaveLength(0);
      const confirmed = await f.call(
        `/api/requests/${prep.json().request.id}/confirm`,
        f.owner,
        {},
      );
      expect(confirmed.statusCode, confirmed.body).toBe(200);
      await until(
        () =>
          f.engine.store.all<any>("browser_verification")[0]?.state ===
          "succeeded",
      );
      expect(image).toBe(true);
      expect(f.engine.detail(s.task.id).reviews).toHaveLength(0);
      const report = f.engine.store.all<any>("browser_verification")[0];
      expect(report.simulated).toBe(true);
      expect(report.actions).toHaveLength(2);
      expect(report.screenshots).toHaveLength(1);
      expect(
        (
          await f.call(
            `/api/browser-evidence/${report.screenshots[0].id}`,
            f.member,
          )
        ).statusCode,
      ).toBe(404);
      expect(
        (await f.call(`/api/browser-evidence/${report.screenshots[0].id}`))
          .headers["content-type"],
      ).toContain("image/png");
      expect(f.engine.store.get<any>("version", s.versionId).hash).toBe(before);
      expect(f.engine.store.all("run")).toHaveLength(1);
      const adopt = await f.call(`/api/tasks/${s.task.id}/adopt`, f.owner, {
        versionId: s.versionId,
        expectedAdoptedVersionId: null,
      });
      expect(adopt.statusCode).toBe(200);
      const exported = await f.call(
        `/api/tasks/${s.task.id}/export`,
        f.owner,
        {},
      );
      expect(exported.statusCode, exported.body).toBe(200);
      const manifest = JSON.parse(
        await readFile(
          join(exported.json().path, "delivery", "evidence.json"),
          "utf8",
        ),
      );
      expect(manifest.browser[0].simulated).toBe(true);
      expect(manifest.browser[0].versionHash).toBe(before);
      expect(manifest.browser[0].screenshots).toHaveLength(1);
      const pixels = await readFile(
        join(exported.json().path, manifest.browser[0].screenshots[0].path),
      );
      expect(pixels.length).toBeGreaterThan(0);
    } finally {
      await f.close();
    }
  });
  it("浏览器工具的动作上限、停止和撤权立即生效", async () => {
    let allowed = true;
    const browser = new SimulatedBrowserSession(
      () => {
        if (!allowed) throw Error("撤权");
      },
      () => {},
      2,
    );
    await browser.open("index.html");
    await browser.action({ action: "snapshot" });
    await browser.action({ action: "screenshot" });
    await expect(browser.action({ action: "snapshot" })).rejects.toThrow(
      "上限",
    );
    allowed = false;
    await expect(browser.action({ action: "snapshot" })).rejects.toThrow(
      "撤权",
    );
    allowed = true;
    await browser.close();
    await expect(browser.action({ action: "snapshot" })).rejects.toThrow(
      "停止",
    );
  });
  it("浏览器证据备份恢复保留图片、撤销旧准备且不重跑", async () => {
    const f = await fixture();
    let closed = false;
    try {
      const s = await f.sample();
      const input = {
        clientId: id(),
        connectionId: "agent-connection-codex",
        model: "simulated-a",
        entry: "index.html",
        goal: "模拟流程检查",
      };
      const prepared = await f.call(
        `/api/versions/${s.versionId}/browser-verifications`,
        f.owner,
        input,
      );
      expect(prepared.statusCode, prepared.body).toBe(200);
      const confirmed = await f.call(
        `/api/requests/${prepared.json().request.id}/confirm`,
        f.owner,
        {},
      );
      expect(confirmed.statusCode).toBe(200);
      await until(
        () =>
          f.engine.store.all<any>("browser_verification")[0]?.state ===
          "succeeded",
      );
      const report = f.engine.store.all<any>("browser_verification")[0];
      const pending = await f.call(
        `/api/versions/${s.versionId}/browser-verifications`,
        f.owner,
        { ...input, clientId: id() },
      );
      expect(pending.statusCode, pending.body).toBe(200);
      await f.close();
      closed = true;
      const area = await mkdtemp(join(tmpdir(), "relay-browser-backup-"));
      await backup(f.root, join(area, "backup"));
      await restore(join(area, "backup"), join(area, "restored"));
      const store = new Store(join(area, "restored", "data"));
      try {
        expect(store.get<any>("browser_verification", report.id).state).toBe(
          "succeeded",
        );
        expect(
          store
            .all<any>("browser_verification")
            .filter((b) => b.state === "stopped"),
        ).toHaveLength(1);
        expect(store.all("run")).toHaveLength(1);
        expect(store.all("session")).toHaveLength(0);
        const image = report.screenshots[0];
        expect(
          await readFile(
            join(
              area,
              "restored",
              "browser-evidence",
              report.id,
              `${image.id}.png`,
            ),
          ),
        ).toEqual(
          await readFile(
            join(f.root, "browser-evidence", report.id, `${image.id}.png`),
          ),
        );
      } finally {
        store.close();
      }
    } finally {
      if (!closed) await f.close();
    }
  });
  it("新记录、交接包、版本和读状态可备份恢复，恢复后不调用模型", async () => {
    const f = await fixture();
    let closed = false;
    try {
      const v = await f.engine.manualVersion(
        f.task.id,
        "# 已记录成果",
        f.owner.user.id,
      );
      const h = await makeHandoff(f, f.task.id, v.id);
      const w = f.work.create(f.project.id, f.owner.user.id, {
        clientId: id(),
        title: "恢复后继续",
        assigneeId: f.owner.user.id,
      });
      const c = f.work.comment(v.id, f.member.user.id, {
        clientId: id(),
        text: "待处理",
      });
      await f.close();
      closed = true;
      const area = await mkdtemp(join(tmpdir(), "relay-work-backup-"));
      await backup(f.root, join(area, "backup"));
      await restore(join(area, "backup"), join(area, "restored"));
      const store = new Store(join(area, "restored", "data"));
      try {
        expect(store.get<any>("work_item", w.id).title).toBe(w.title);
        expect(store.get<any>("artifact_comment", c.id).versionHash).toBe(
          v.hash,
        );
        expect(
          await readFile(
            join(area, "restored", "handoffs", h.id, "task.md"),
            "utf8",
          ),
        ).toBe(h.input);
        expect(store.all("run")).toHaveLength(0);
        expect(store.all("session")).toHaveLength(0);
      } finally {
        store.close();
      }
    } finally {
      if (!closed) await f.close();
    }
  });
});
