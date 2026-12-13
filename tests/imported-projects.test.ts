import { createMockHostEngine } from './mock-host-engine.js';
import { describe, expect, it } from "vitest";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../apps/server/src/engine.js";
import { Auth } from "../apps/server/src/auth.js";
import { createApp } from "../apps/server/src/app.js";
import { Collab } from "../apps/server/src/collab.js";
import { ImportedProjects } from "../apps/server/src/imported-projects.js";
import { id } from "../apps/server/src/store.js";
import { backup, restore } from "../scripts/backup.js";
import type { RuntimeContext } from "../apps/worker/src/connectors.js";
import { expectPlatformCodeTest } from './platform-code-test.js';

const files = {
  "package.json": JSON.stringify({ name: "sample", type: "module", scripts: { test: "node --test" } }),
  "src/app.mjs": "export const answer = 1;\n",
  "tests/app.test.mjs": "import { test } from 'node:test'; import { strict as assert } from 'node:assert'; import { answer } from '../src/app.mjs'; test('answer', () => assert.equal(answer, 1));\n",
  "index.html": "<!doctype html><html><head><link rel=\"stylesheet\" href=\"style.css\"></head><body><h1>Safe</h1><a href=\"https://example.invalid/leave\">外链</a><script src=\"script.js\"></script></body></html>",
  "style.css": "body { color: green; }",
  "script.js": "document.body.dataset.ready = 'yes';",
};
const upload = (extra: Record<string, string> = {}) => ({
  name: "我的工程", description: "测试工程",
  files: Object.entries({ ...files, ...extra }).map(([path, content]) => ({ path, data: Buffer.from(content).toString("base64") })),
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "relay-import-test-"));
  const seen: RuntimeContext[] = [];
  const engine = createMockHostEngine(root, () => ({
    async start(ctx) {
      seen.push(ctx);
      ctx.session("SIMULATED", undefined, ctx.model);
      expect((await ctx.tool({ action: "list" })).files).toEqual(["src/app.mjs"]);
      await expect(ctx.tool({ action: "read", path: "tests/app.test.mjs" })).rejects.toThrow();
      await expect(ctx.tool({ action: "write", path: "../escape", content: "x" })).rejects.toThrow();
      if (ctx.role === "review") {
        await expect(ctx.tool({ action: "write", path: "src/app.mjs", content: "bad" })).rejects.toThrow();
        return { output: "【模拟审阅】未发现问题", stopped: false };
      }
      await ctx.tool({ action: "write", path: "src/app.mjs", content: "export const answer = 1; // revised\n" });
      const result = await ctx.tool({ action: "test" });
      expectPlatformCodeTest(result);
      return { output: "【模拟开发】改动并测试", stopped: false };
    }, async cancel() {}, close() {},
  }));
  const auth = new Auth(engine.store);
  const owner = auth.bootstrap(auth.prepareBootstrap()!, "测试负责人", "owner-password-123");
  const app = await createApp(engine, 4317);
  const ownerHeaders = { host: "127.0.0.1:4317", cookie: `relay_session=${owner.token}`, "x-relay-csrf": owner.csrf };
  const call = async (url: string, method: "GET" | "POST", headers: Record<string, string>, payload?: unknown): Promise<any> =>
    await app.inject({ url, method, headers, ...(payload !== undefined ? { payload } : {}) } as any);
  return { root, engine, auth, app, owner, ownerHeaders, call, seen };
}
async function waitFor(fn: () => boolean) {
  const end = Date.now() + 8000;
  while (!fn()) { if (Date.now() > end) throw Error("运行未结束"); await new Promise((resolve) => setTimeout(resolve, 20)); }
}

describe("实际工程导入（模拟连接器，实际文件与本机受限测试）", () => {
  it("预检、私有权限、共享、固定文件范围、验证、审阅、采纳导出与恢复", async () => {
    const f = await fixture();
    try {
      const original = join(f.root, "original-app.mjs");
      await writeFile(original, files["src/app.mjs"]);
      const submitted = upload({ ".env": "API_KEY=private-secret", "node_modules/lib.js": "cache" });
      const pre = (await f.call("/api/imports/preview", "POST", f.ownerHeaders, submitted)).json();
      expect(pre.accepted).toHaveLength(Object.keys(files).length);
      expect(pre.excluded.map((item: any) => item.path)).toEqual([".env", "node_modules/lib.js"]);
      expect(pre.profiles).toEqual(["node_test", "static"]);
      const requestId = id();
      const imported = (await f.call("/api/imports/confirm", "POST", f.ownerHeaders, { requestId, previewHash: pre.hash, upload: submitted })).json();
      const repeated = (await f.call("/api/imports/confirm", "POST", f.ownerHeaders, { requestId, previewHash: pre.hash, upload: submitted })).json();
      expect(repeated.project.id).toBe(imported.project.id);
      expect(f.engine.store.all<any>("import_snapshot")).toHaveLength(1);
      expect(imported.project.visibility).toBe("private");
      const member = f.auth.registerInvited("第二账号", "member-password-123");
      const signed = f.auth.login("第二账号", "member-password-123");
      const memberHeaders = { host: "127.0.0.1:4317", cookie: `relay_session=${signed.token}`, "x-relay-csrf": signed.csrf };
      expect((await f.call(`/api/projects/${imported.project.id}/import`, "GET", memberHeaders)).statusCode).toBe(404);
      expect((await f.call(`/api/projects/${imported.project.id}/import/file?path=src%2Fapp.mjs`, "GET", memberHeaders)).statusCode).toBe(404);
      expect((await f.call(`/api/projects/${imported.project.id}/invitations`, "POST", f.ownerHeaders, {})).statusCode).toBe(409);
      expect((await f.call(`/api/projects/${imported.project.id}/share`, "POST", memberHeaders, { confirmed: true })).statusCode).toBe(404);
      expect((await f.call(`/api/projects/${imported.project.id}/share`, "POST", f.ownerHeaders, { confirmed: true })).statusCode).toBe(200);
      const invitation = (await f.call(`/api/projects/${imported.project.id}/invitations`, "POST", f.ownerHeaders, {})).json();
      expect((await f.call("/api/invitations/accept", "POST", memberHeaders, { token: invitation.token })).statusCode).toBe(200);
      expect((await f.call(`/api/projects/${imported.project.id}/import`, "GET", memberHeaders)).statusCode).toBe(200);
      expect((await f.call(`/api/projects/${imported.project.id}/import/file?path=..%2Foutside`, "GET", memberHeaders)).statusCode).toBe(400);
      expect((await f.call(`/api/projects/${imported.project.id}/import/file?path=.env`, "GET", memberHeaders)).statusCode).toBe(404);
      expect((await f.call("/api/tasks", "POST", memberHeaders, { projectId: imported.project.id, kind: "code", title: "改进", goal: "保留行为", criteria: "测试通过", developer: "codex", reviewer: "hermes", fileScope: ["style.css"] })).statusCode).toBe(200);
      const created = (await f.call("/api/tasks", "POST", memberHeaders, { projectId: imported.project.id, kind: "code", title: "改进", goal: "保留行为", criteria: "测试通过", developer: "codex", reviewer: "hermes", fileScope: ["src/app.mjs"] })).json();
      expect(created.baselineFiles.map((item: any) => item.path)).toEqual(["src/app.mjs"]);
      expect((await f.call("/api/tasks", "POST", memberHeaders, { projectId: imported.project.id, kind: "code", title: "坏范围", goal: "无", criteria: "无", developer: "codex", reviewer: "hermes", fileScope: ["index.html", "missing"] })).statusCode).toBe(404);
      const projectVerification = (await f.call(`/api/projects/${imported.project.id}/import/verify`, "POST", memberHeaders, {})).json();
      expectPlatformCodeTest(projectVerification.result);
      const staticPage = await f.call(`/api/projects/${imported.project.id}/import/preview`, "GET", memberHeaders);
      expect(staticPage.headers["content-security-policy"]).toContain("connect-src 'none'");
      expect(staticPage.headers["content-security-policy"]).toContain("script-src 'none'");
      expect(staticPage.body).not.toContain("document.body.dataset.ready");
      expect(staticPage.body).not.toContain("https://example.invalid/leave");
      const connection = f.engine.store.get<any>("agent_connection", "agent-connection-codex");
      f.engine.store.put("agent_connection", { ...connection, projectIds: [...connection.projectIds, imported.project.id], health: "ready", models: [{ id: "simulated-codex" }], defaultModel: "simulated-codex" });
      const run = f.engine.start(created.id, { requestId: id(), role: "develop", allowTests: true });
      await waitFor(() => f.engine.store.get<any>("run", run.id).state === "succeeded");
      const version = f.engine.detail(created.id).versions[0];
      expect(version.files).toHaveLength(1);
      expectPlatformCodeTest(version.test, 'passed', version.hash);
      const hermes = f.engine.store.get<any>("agent_connection", "agent-connection-hermes");
      f.engine.store.put("agent_connection", { ...hermes, projectIds: [...hermes.projectIds, imported.project.id], health: "ready", models: [{ id: "simulated-hermes" }], defaultModel: "simulated-hermes" });
      const review = f.engine.start(created.id, { requestId: id(), role: "review", versionId: version.id });
      await waitFor(() => f.engine.store.get<any>("run", review.id).state === "succeeded");
      expect(f.engine.detail(created.id).reviews[0].versionId).toBe(version.id);
      expect((await f.call(`/api/tasks/${created.id}/adopt`, "POST", memberHeaders, { versionId: version.id, expectedAdoptedVersionId: null })).statusCode).toBe(404);
      expect((await f.call(`/api/tasks/${created.id}/adopt`, "POST", f.ownerHeaders, { versionId: version.id, expectedAdoptedVersionId: null })).statusCode).toBe(200);
      const exported = (await f.call(`/api/tasks/${created.id}/export`, "POST", f.ownerHeaders, {})).json();
      expect(await readFile(join(exported.path, "src/app.mjs"), "utf8")).toContain("revised");
      expect(await readFile(join(exported.path, "index.html"), "utf8")).toBe(files["index.html"]);
      expect(await readFile(original, "utf8")).toBe(files["src/app.mjs"]);
      expect((await readFile(join(exported.path, "delivery/summary.md"), "utf8"))).toContain(imported.snapshot.rootHash);
      expect((await f.call(`/api/projects/${imported.project.id}/members/${member.id}/remove`, "POST", f.ownerHeaders, {})).statusCode).toBe(200);
      expect((await f.call(`/api/projects/${imported.project.id}/import`, "GET", memberHeaders)).statusCode).toBe(404);
      expect((await f.call(`/api/projects/${imported.project.id}/import/preview`, "GET", memberHeaders)).statusCode).toBe(404);
      const runsBefore = f.engine.store.all<any>("run").length;
      await f.app.close(); await f.engine.shutdown();
      const backupPath = join(await mkdtemp(join(tmpdir(), "relay-import-backup-")), "backup");
      await backup(f.root, backupPath);
      const restored = join(await mkdtemp(join(tmpdir(), "relay-import-restore-")), "restored");
      await restore(backupPath, restored);
      const next = createMockHostEngine(restored, () => { throw Error("恢复不应执行模型"); });
      try {
        expect(next.store.all<any>("import_snapshot")).toHaveLength(1);
        expect(next.store.all<any>("run")).toHaveLength(runsBefore);
        expect(next.store.all<any>("export")[0].path.startsWith(restored)).toBe(true);
      } finally { await next.shutdown(); }
    } finally {
      try { await f.app.close(); } catch { /* already closed after backup */ }
      try { await f.engine.shutdown(); } catch { /* already closed after backup */ }
    }
  });
  it("拒绝伪造路径、变更后的确认、疑似密钥和超限内容", async () => {
    const f = await fixture();
    try {
      for (const path of ["../escape", "/absolute", "src//bad", "src/./bad", "src\\bad", "C:/escape", "C:escape", "src/app.mjs:secret"]) {
        const bad = upload({ [path]: "unsafe" });
        expect((await f.call("/api/imports/preview", "POST", f.ownerHeaders, bad)).statusCode).toBe(400);
      }
      const big = upload({ "huge.txt": "x".repeat(256 * 1024 + 1) });
      const preview = (await f.call("/api/imports/preview", "POST", f.ownerHeaders, big)).json();
      expect(preview.excluded).toContainEqual({ path: "huge.txt", reason: "文本文件超过 256 KiB" });
      const changed = upload({ "src/app.mjs": "export const answer=2;" });
      expect((await f.call("/api/imports/confirm", "POST", f.ownerHeaders, { requestId: id(), previewHash: preview.hash, upload: changed })).statusCode).toBe(409);
      const credentials = upload({ "src/secrets.js": "const password = 'abcde0123456789secret';" });
      expect((await f.call("/api/imports/preview", "POST", f.ownerHeaders, credentials)).json().excluded.some((item: any) => item.path === "src/secrets.js")).toBe(true);
      const tooMany = { ...upload(), files: Array.from({ length: 501 }, (_, index) => ({ path: `file-${index}.txt`, data: "eA==" })) };
      expect((await f.call("/api/imports/preview", "POST", f.ownerHeaders, tooMany)).statusCode).toBe(400);
      const oversizedAsset = { ...upload(), files: [...upload().files, { path: "oversized.png", data: Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(2 * 1024 * 1024)]).toString("base64") }] };
      expect((await f.call("/api/imports/preview", "POST", f.ownerHeaders, oversizedAsset)).json().excluded).toContainEqual({ path: "oversized.png", reason: "静态资源超限或格式不符" });
      const withDependency = upload({ "package.json": JSON.stringify({ dependencies: { unsafe: "1.0" } }) });
      expect((await f.call("/api/imports/preview", "POST", f.ownerHeaders, withDependency)).json().profiles).toEqual(["static"]);
      const piece = Buffer.alloc(256 * 1024, "x").toString("base64");
      expect(() => new ImportedProjects(f.engine, new Collab(f.engine, f.auth)).preview({
        name: "过大工程", description: "", files: Array.from({ length: 81 }, (_, index) => ({ path: `file-${index}.txt`, data: piece })),
      })).toThrow("20 MiB");
      expect(f.engine.store.all<any>("import_snapshot")).toHaveLength(0);
    } finally { await f.app.close(); await f.engine.shutdown(); }
  });
  it("导入工程 A/B 共用固定起点、工作区彼此隔离，整合走第三份副本", async () => {
    const f = await fixture();
    try {
      const submitted = upload();
      const pre = (await f.call("/api/imports/preview", "POST", f.ownerHeaders, submitted)).json();
      const imported = (await f.call("/api/imports/confirm", "POST", f.ownerHeaders, { requestId: id(), previewHash: pre.hash, upload: submitted })).json();
      for (const name of ["codex", "hermes"]) {
        const connection = f.engine.store.get<any>("agent_connection", `agent-connection-${name}`);
        f.engine.store.put("agent_connection", { ...connection, projectIds: [...connection.projectIds, imported.project.id], health: "ready", models: [{ id: `simulated-${name}` }], defaultModel: `simulated-${name}` });
      }
      const comparison = (await f.call(`/api/projects/${imported.project.id}/comparisons`, "POST", f.ownerHeaders, {
        requestId: id(), title: "并行改进", goal: "同一起点", criteria: "验证通过", kind: "code", fileScope: ["src/app.mjs"],
        a: { connectionId: "agent-connection-codex", model: "simulated-codex" },
        b: { connectionId: "agent-connection-hermes", model: "simulated-hermes" },
      })).json();
      expect(comparison.branchIds).toHaveLength(2);
      for (const taskId of comparison.branchIds) {
        const task = f.engine.detail(taskId).task;
        expect(task.importSnapshotId).toBe(imported.snapshot.id);
        expect(task.fileScope).toEqual(["src/app.mjs"]);
        const run = f.engine.start(taskId, { requestId: id(), role: "develop", allowTests: true });
        await waitFor(() => f.engine.store.get<any>("run", run.id).state === "succeeded");
      }
      const [a, b] = comparison.branchIds.map((taskId: string) => f.engine.detail(taskId).versions[0]);
      expectPlatformCodeTest(a.test, 'passed', a.hash); expectPlatformCodeTest(b.test, 'passed', b.hash);
      expect(a.id).not.toBe(b.id);
      const integration = (await f.call(`/api/comparisons/${comparison.id}/integrations`, "POST", f.ownerHeaders, {
        requestId: id(), baselineVersionId: a.id, referenceVersionIds: [b.id], instructions: "保留测试通过的行为", connection: { connectionId: "agent-connection-codex", model: "simulated-codex" },
      })).json();
      expect(integration.id).not.toBe(comparison.branchIds[0]);
      expect(integration.sourceVersionIds).toEqual([a.id, b.id]);
      const finalRun = f.engine.start(integration.id, { requestId: id(), role: "develop", allowTests: true });
      await waitFor(() => f.engine.store.get<any>("run", finalRun.id).state === "succeeded");
      const merged = f.engine.detail(integration.id).versions[0];
      expectPlatformCodeTest(merged.test, 'passed', merged.hash);
      expect(new Set(f.seen.map((ctx) => ctx.cwd)).size).toBe(3);
      expect((await f.call(`/api/comparisons/${comparison.id}/adopt`, "POST", f.ownerHeaders, { versionId: merged.id, expectedRevision: 0, reason: "已核对测试" })).statusCode).toBe(200);
      const exported = (await f.call(`/api/comparisons/${comparison.id}/export`, "POST", f.ownerHeaders, {})).json();
      expect(await readFile(join(exported.path, "src/app.mjs"), "utf8")).toContain("revised");
      expect(await readFile(join(f.root, "imports", imported.snapshot.id, "src/app.mjs"), "utf8")).toBe(files["src/app.mjs"]);
    } finally { await f.app.close(); await f.engine.shutdown(); }
  });
});
