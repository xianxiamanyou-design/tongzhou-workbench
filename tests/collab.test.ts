import { createMockHostEngine } from './mock-host-engine.js';
import { describe, it, expect } from "vitest";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../apps/server/src/engine.js";
import { Auth } from "../apps/server/src/auth.js";
import { createApp } from "../apps/server/src/app.js";
import { MockRuntime } from "../apps/worker/src/mock.js";
import { renderDelivery } from "../apps/server/src/delivery.js";
import { id } from "../apps/server/src/store.js";
import { backup, restore } from "../scripts/backup.js";
import type { CodeVersion, Run, Task, TaskDetail, ExportManifest } from "../packages/contracts/src/index.js";

const temp = () => mkdtemp(join(tmpdir(), "relay-collab-"));
async function waitFor(fn: () => boolean) {
  const end = Date.now() + 5000;
  while (!fn()) { if (Date.now() > end) throw Error("执行未结束"); await new Promise((r) => setTimeout(r, 20)); }
}
describe("第二阶段：隔离、文稿和请求交接（模拟入口）", () => {
  it("文稿执行只能读写 document.md，不能调用代码测试", async () => {
    const engine = createMockHostEngine(await temp(), () => ({
      start: async (ctx) => {
        await expect(ctx.tool({ action: "write", path: "src/escape.mjs", content: "bad" })).rejects.toThrow();
        await expect(ctx.tool({ action: "test" })).rejects.toThrow("文稿任务禁止");
        await ctx.tool({ action: "write", path: "document.md", content: "# 安全稿\n正文" });
        return { output: "done", stopped: false };
      },
      cancel: async () => {}, close() {},
    }));
    const t = engine.createTask({ title: "文稿", goal: "撰写", criteria: "完整", developer: "codex", reviewer: "hermes", kind: "document" });
    engine.start(t.id, { requestId: id(), role: "develop" });
    await waitFor(() => engine.detail(t.id).runs[0]?.state === "succeeded");
    expect(engine.detail(t.id).versions[0].files).toHaveLength(1);
    expect(engine.detail(t.id).versions[0].test.status).toBe("not_run");
    await engine.shutdown();
  });
  it("导出说明只计算精确版本的审阅，区分模拟和失败，保留生成时原话", () => {
    const task: Task = { id: id(), projectId: "todo-example", ownerId: "local-owner", deviceId: "local-mac", title: "稿件", goal: "稿件", criteria: "完整", developer: "codex", reviewer: "hermes", createdAt: "2026-01-01", adoptedVersionId: "v2", kind: "document" };
    const v1: CodeVersion = { id: "v1", taskId: task.id, runId: "dev", files: [{ path: "document.md", content: "# 第一版", hash: "x" }], hash: "hash1", diff: "", summary: "尚未进行独立 Agent 审阅", test: { command: "", cwd: "", exitCode: null, output: "", at: "2026-01-01", source: "platform", status: "not_run" }, createdAt: "2026-01-01", partial: false };
    const v2: CodeVersion = { ...v1, id: "v2", hash: "hash2" };
    const run = (runId: string, versionId: string, state: Run["state"], simulated = false): Run => ({ id: runId, taskId: task.id, role: "review", agent: "hermes", state, requestId: id(), inputVersionId: versionId, noteIds: [], input: "", model: "GPT", provider: "subscription", quotaGroup: "gpt-subscription", createdAt: "2026-01-02", endedAt: "2026-01-02", output: "", simulated });
    const detail: TaskDetail = { task, notes: [], versions: [v1, v2], runs: [run("old", "v1", "succeeded"), run("mock", "v2", "succeeded", true), run("failed", "v2", "failed")], reviews: [ { id: id(), taskId: task.id, runId: "old", versionId: "v1", text: "旧版意见", createdAt: "2026-01-02" }, { id: id(), taskId: task.id, runId: "mock", versionId: "v2", text: "模拟意见", createdAt: "2026-01-02" } ], approvals: [], events: [] };
    const output = renderDelivery(detail, v2, "2026-01-03");
    expect(output).toContain("模拟审阅");
    expect(output).toContain("最近一次审阅尝试：failed");
    expect(output).not.toContain("旧版意见");
    expect(output).toContain("开发时记录");
    expect(output).toContain("尚未进行独立 Agent 审阅");
    expect(output).toContain("未运行代码测试");
    detail.reviews = []; detail.runs = [run("old", "v1", "succeeded")];
    expect(renderDelivery(detail, v2, "2026-01-03")).toContain("尚无该版本的已完成审阅报告");
  });
  it("两账号隔离、人工文稿和 AI 所有者确认；恢复不保留会话邀请", async () => {
    const root = await temp();
    const engine = createMockHostEngine(root, () => new MockRuntime());
    const auth = new Auth(engine.store);
    const owner = auth.bootstrap(auth.prepareBootstrap()!, "owner", "owner-password-123");
    const app = await createApp(engine, 4317);
    const host = { host: "127.0.0.1:4317" };
    const ownerHeaders = { ...host, cookie: `relay_session=${owner.token}`, "x-relay-csrf": owner.csrf };
    const call = async (url: string, method: "GET" | "POST", headers: Record<string, string>, payload?: unknown): Promise<any> => await app.inject({ url, method, headers, payload: payload as any } as any);
    const personal = engine.createTask({ title: "Private", goal: "private", criteria: "private", developer: "codex", reviewer: "hermes" });
    const project = (await call("/api/projects", "POST", ownerHeaders, { name: "Shared" })).json();
    for (const c of engine.store.all<any>("agent_connection")) {
      expect((await call(`/api/connections/${c.id}/update`, "POST", ownerHeaders, { projectIds: [...c.projectIds, project.id] })).statusCode).toBe(200);
    }
    const expiredInvite = (await call(`/api/projects/${project.id}/invitations`, "POST", ownerHeaders, {})).json();
    const expiredRecord = engine.store.get<any>("invitation", expiredInvite.id);
    engine.store.put("invitation", { ...expiredRecord, expiresAt: "2000-01-01T00:00:00.000Z" });
    expect((await call("/api/invitations/preview", "POST", host, { token: expiredInvite.token })).statusCode).toBe(404);
    const revokedInvite = (await call(`/api/projects/${project.id}/invitations`, "POST", ownerHeaders, {})).json();
    await call(`/api/projects/${project.id}/invitations/${revokedInvite.id}/revoke`, "POST", ownerHeaders, {});
    expect((await call("/api/invitations/preview", "POST", host, { token: revokedInvite.token })).statusCode).toBe(404);
    const invitation = (await call(`/api/projects/${project.id}/invitations`, "POST", ownerHeaders, {})).json();
    expect((await call("/api/invitations/preview", "POST", host, { token: invitation.token })).json().disclosure).toContain("全部已发布历史");
    const accepted = await call("/api/invitations/accept", "POST", host, { token: invitation.token, username: "member", password: "member-password-123" });
    expect(accepted.statusCode).toBe(200);
    const member = accepted.json().user;
    const memberHeaders = { ...host, cookie: accepted.headers["set-cookie"]!.toString().split(";")[0], "x-relay-csrf": accepted.json().csrf };
    expect((await call("/api/invitations/accept", "POST", host, { token: invitation.token, username: "again", password: "example-password-123" })).statusCode).toBe(404);
    expect((await call(`/api/tasks/${personal.id}`, "GET", memberHeaders)).statusCode).toBe(404);
    expect((await call("/api/events", "GET", memberHeaders)).statusCode).toBe(403);
    expect((await call(`/api/tasks/${personal.id}/preview`, "POST", memberHeaders, { requestId: id(), role: "develop" })).statusCode).toBe(404);
    expect((await call("/api/home", "GET", memberHeaders)).json().tasks).toHaveLength(0);
    const message = (await call(`/api/projects/${project.id}/messages`, "POST", memberHeaders, { clientId: id(), text: "请保留原意" })).json();
    expect((await call(`/api/projects/${project.id}/messages`, "POST", memberHeaders, { clientId: message.clientId, text: "请保留原意" })).json().id).toBe(message.id);
    const source = (await call(`/api/projects/${project.id}/sources`, "POST", memberHeaders, { name: "brief.md", content: "# 资料\n请写短稿" })).json();
    expect((await call(`/api/projects/${project.id}/sources`, "POST", memberHeaders, { name: "secrets.md", content: "sk-SYNTHETICONLY1234567890" })).statusCode).toBe(400);
    expect((await call(`/api/projects/${project.id}/sources`, "POST", memberHeaders, { name: "secret.md", content: "ok", path: "../../private" })).statusCode).toBe(400);
    const doc = (await call("/api/tasks", "POST", memberHeaders, { projectId: project.id, kind: "document", title: "短稿", goal: "写一篇短稿", criteria: "有标题", developer: "codex", reviewer: "hermes", sourceIds: [source.id], messageIds: [message.id] })).json();
    expect(doc.id).toBeTruthy();
    const perStep = (await call(`/api/tasks/${doc.id}/preview`, "POST", memberHeaders, { requestId: id(), role: "develop", sourceIds: [], messageIds: [message.id] })).json();
    expect(perStep.input).toContain("请保留原意");
    expect(perStep.input).not.toContain("# 资料");
    expect((await call(`/api/tasks/${doc.id}/preview`, "POST", memberHeaders, { requestId: id(), role: "develop", sourceIds: [id()] })).statusCode).toBe(404);
    expect((await call(`/api/tasks/${doc.id}/runs`, "POST", memberHeaders, { requestId: id(), role: "develop" })).statusCode).toBe(403);
    const manual = (await call(`/api/tasks/${doc.id}/manual-version`, "POST", memberHeaders, { content: "# 人工稿\nhello" })).json();
    expect(manual.files[0].path).toBe("document.md");
    const second = (await call(`/api/tasks/${doc.id}/manual-version`, "POST", ownerHeaders, { content: "# 负责人稿", parentId: manual.id })).json();
    const conflicted = (await call(`/api/tasks/${doc.id}/manual-version`, "POST", memberHeaders, { content: "# 队友另稿", parentId: manual.id })).json();
    expect(conflicted.conflict).toBe(true);
    expect(engine.detail(doc.id).versions).toHaveLength(3);
    expect((await call(`/api/tasks/${doc.id}/adopt`, "POST", memberHeaders, { versionId: manual.id })).statusCode).toBe(404);
    expect((await call(`/api/tasks/${doc.id}/adopt`, "POST", ownerHeaders, { versionId: second.id, expectedAdoptedVersionId: null })).statusCode).toBe(200);
    expect((await call(`/api/tasks/${doc.id}/adopt`, "POST", ownerHeaders, { versionId: conflicted.id, expectedAdoptedVersionId: null })).statusCode).toBe(409);
    const exported = (await call(`/api/tasks/${doc.id}/export`, "POST", memberHeaders, {})).json();
    expect((await readFile(join(exported.path, "document.md"), "utf8"))).toBe("# 负责人稿");
    expect((await readFile(join(exported.path, "delivery/summary.md"), "utf8"))).toContain("未运行代码测试");
    expect(engine.detail(doc.id).runs).toHaveLength(0);
    const data = { requestId: id(), role: "review", versionId: manual.id };
    const request = (await call(`/api/tasks/${doc.id}/requests`, "POST", memberHeaders, data)).json();
    expect(request.state).toBe("pending");
    expect(request.modelAtRequest).toBe("未知");
    expect(request.quotaGroup).toBe("gpt-subscription");
    expect(engine.detail(doc.id).runs).toHaveLength(0);
    expect((await call(`/api/requests/${request.id}/confirm`, "POST", memberHeaders, {})).statusCode).toBe(404);
    const first = (await call(`/api/requests/${request.id}/confirm`, "POST", ownerHeaders, {})).json();
    expect(first.id).toBeTruthy();
    expect((await call(`/api/requests/${request.id}/confirm`, "POST", ownerHeaders, {})).json().id).toBe(first.id);
    await waitFor(() => engine.detail(doc.id).runs[0]?.state === "succeeded");
    expect(engine.detail(doc.id).runs).toHaveLength(1);
    expect(engine.detail(doc.id).reviews[0].versionId).toBe(manual.id);
    expect((await call(`/api/tasks/${doc.id}/versions/${manual.id}/download`, "GET", memberHeaders)).statusCode).toBe(200);
    const pending = (await call(`/api/tasks/${doc.id}/requests`, "POST", memberHeaders, { requestId: id(), role: "review", versionId: second.id })).json();
    await call(`/api/projects/${project.id}/members/${member.id}/remove`, "POST", ownerHeaders, {});
    expect((await call(`/api/requests/${pending.id}/confirm`, "POST", ownerHeaders, {})).statusCode).toBe(409);
    expect((await call(`/api/projects/${project.id}/messages`, "GET", memberHeaders)).statusCode).toBe(404);
    await app.close(); await engine.shutdown();
    const dir = join(await temp(), "backup"); await backup(root, dir);
    const restored = join(await temp(), "restored"); await restore(dir, restored);
    const next = createMockHostEngine(restored, () => new MockRuntime());
    expect(next.detail(doc.id).versions).toHaveLength(3);
    expect(new Auth(next.store).session(owner.token)).toBeUndefined();
    const restoredExport = next.store.all<ExportManifest>("export")[0];
    expect(restoredExport.available).toBe(true);
    expect(restoredExport.path.startsWith(restored)).toBe(true);
    expect(await readFile(join(restoredExport.path, "document.md"), "utf8")).toBe("# 负责人稿");
    await next.shutdown();
  });
});
