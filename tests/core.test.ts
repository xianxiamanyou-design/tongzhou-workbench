import { createMockHostEngine } from './mock-host-engine.js';
import { describe, it, expect, vi } from "vitest";
import { mkdtemp, symlink, readFile, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { expectPlatformCodeTest, hasPlatformCodeSandbox, unsupportedCodeSandbox } from './platform-code-test.js';
vi.mock('node:child_process', async importOriginal => {
  const original = await importOriginal<typeof import('node:child_process')>();
  return {...original, spawn: vi.fn(original.spawn)};
});
import { Engine } from "../apps/server/src/engine.js";
import { Store, id } from "../apps/server/src/store.js";
import { createApp } from "../apps/server/src/app.js";
import { Auth } from "../apps/server/src/auth.js";
import {
  example,
  materialize,
  collect,
  fileHash,
  securePath,
  runTests,
} from "../apps/server/src/files.js";
import { MockRuntime } from "../apps/worker/src/mock.js";
import type { Run, CodeVersion } from "../packages/contracts/src/index.js";
import {
  HermesRuntime,
  UncertainRunError,
  type Runtime,
  type RuntimeContext,
} from "../apps/worker/src/connectors.js";
import { backup, restore } from "../scripts/backup.js";
import { Rpc } from '../apps/worker/src/rpc.js';
const temp = () => mkdtemp(join(tmpdir(), "relay-test-"));
const task = {
  title: "Test",
  goal: "Filter todos",
  criteria: "Tests pass",
  developer: "codex",
  reviewer: "hermes",
};
async function waitFor(fn: () => boolean) {
  const end = Date.now() + 10000;
  while (!fn()) {
    if (Date.now() > end) throw Error("状态未达到");
    await new Promise((r) => setTimeout(r, 25));
  }
}
describe("真实业务边界（模拟执行器，无模型调用）", () => {
  it("拒绝跨目录和符号链接，源示例可完整复制", async () => {
    const root = await temp();
    await materialize(join(root, "workspace"), example);
    expect(fileHash(await collect(join(root, "workspace")))).toBe(
      fileHash(example),
    );
    await expect(
      securePath(join(root, "workspace"), "../secret"),
    ).rejects.toThrow();
    await expect(securePath(join(root, "workspace"), ".env")).rejects.toThrow();
    await symlink("/private/tmp", join(root, "workspace/src/link"));
    await expect(
      securePath(join(root, "workspace"), "src/link/test.mjs"),
    ).rejects.toThrow("符号链接");
  });
  it("受限测试有真实退出码，不能读宿主资料、写项目外文件或联网", async () => {
    const root = await temp();
    await materialize(join(root, "workspace"), example);
    const beforeSpawn = vi.mocked(spawn).mock.calls.length;
    const result = await runTests(join(root, "workspace"));
    expectPlatformCodeTest(result, 'passed', fileHash(example));
    const secret = join(root, "outside.txt");
    await writeFile(secret, "sentinel");
    await writeFile(
      join(root, "workspace/tests/boundary.test.mjs"),
      `import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import net from 'node:net';test('write denied',()=>assert.throws(()=>fs.writeFileSync(${JSON.stringify(secret)},'overwrite')));test('network denied',async()=>{await new Promise((r,j)=>{const s=net.connect({host:'127.0.0.1',port:4317});s.on('error',r);s.on('connect',()=>{s.destroy();j(Error('network unexpectedly connected'));});});});`,
    );
    const beforeHash = fileHash(await collect(join(root, 'workspace')));
    const check = await runTests(join(root, "workspace"));
    expectPlatformCodeTest(check, 'passed', beforeHash);
    expect(await readFile(secret, "utf8")).toBe("sentinel");
    expect(fileHash(await collect(join(root, 'workspace')))).toBe(beforeHash);
    const calls = vi.mocked(spawn).mock.calls.slice(beforeSpawn);
    expect(calls).toHaveLength(hasPlatformCodeSandbox ? 2 : 0);
    for (const call of calls) expect(call[0]).toBe('/usr/bin/sandbox-exec');
  });
  it("项目默认 .local 目录中的示例也能运行隔离测试", async () => {
    await mkdir(resolve(".local/tmp"), { recursive: true });
    const root = await mkdtemp(join(resolve(".local/tmp"), "test-home-"));
    await materialize(join(root, "workspace"), example);
    const result = await runTests(join(root, "workspace"));
    expectPlatformCodeTest(result, 'passed', fileHash(example));
    const privateFile = join(root, "private.txt");
    await writeFile(privateFile, "sentinel");
    await writeFile(
      join(root, "workspace/tests/private.test.mjs"),
      `import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs'; test('private read denied', () => assert.throws(() => fs.readFileSync(${JSON.stringify(privateFile)}, 'utf8')));`,
    );
    expectPlatformCodeTest(await runTests(join(root, "workspace")));
    expect(await readFile(privateFile, 'utf8')).toBe('sentinel');
  });
  it("测试改写源码时不认定原版本通过，审阅仍看到原固定版本", async () => {
    const root = await temp();
    const engine = createMockHostEngine(root, () => ({
        start: async (ctx) => {
          if (ctx.role === "review") {
            const tested = await ctx.tool({ action: "test" });
            const original = await ctx.tool({
              action: "read",
              path: "src/probe.mjs",
            });
            return {
              output: `${original.content.trim()} / ${tested.status}`,
              stopped: false,
            };
          }
          await ctx.tool({
            action: "write",
            path: "src/probe.mjs",
            content: "export const value = 0;\n",
          });
          await ctx.tool({
            action: "write",
            path: "tests/mutation.test.mjs",
            content:
              'import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs"; test("mutate", async () => { fs.writeFileSync(new URL("../src/probe.mjs", import.meta.url), "export const value = 1;\\n"); assert.equal((await import("../src/probe.mjs")).value, 1); });\n',
          });
          return { output: "fixture", stopped: false };
        },
        cancel: async () => {},
        close() {},
      }));
    const t = engine.createTask(task);
    engine.start(t.id, { requestId: id(), role: "develop" });
    await waitFor(() => engine.detail(t.id).runs[0].state === "succeeded");
    const version = engine.detail(t.id).versions[0];
    const result = await engine.testVersion(t.id, version.id);
    expectPlatformCodeTest(result, 'failed', version.hash);
    expect(result.afterCodeHash).toBe(hasPlatformCodeSandbox ? version.hash : undefined);
    const review = engine.start(t.id, {
      requestId: id(),
      role: "review",
      versionId: version.id,
      allowTests: true,
    });
    await waitFor(
      () =>
        engine.detail(t.id).runs.find((r) => r.id === review.id)?.state ===
        "succeeded",
    );
    expect(engine.detail(t.id).reviews[0].text).toContain("value = 0");
    expect(fileHash(await collect(join(root, "workspaces", review.id)))).toBe(
      version.hash,
    );
    await engine.shutdown();
  });
  it("长测试日志事件仍是可解析的摘要", async () => {
    const engine = createMockHostEngine(await temp(), () => ({
        start: async (ctx) => {
          await ctx.tool({
            action: "write",
            path: "tests/noisy.test.mjs",
            content:
              'import test from "node:test"; test("noisy", () => console.log("x\\n".repeat(40000)));\n',
          });
          await ctx.tool({ action: "test" });
          return { output: "done", stopped: false };
        },
        cancel: async () => {},
        close() {},
      }));
    const t = engine.createTask(task);
    engine.start(t.id, { requestId: id(), role: "develop", allowTests: true });
    await waitFor(() => engine.detail(t.id).runs[0].state === "succeeded");
    const event = engine.detail(t.id).events.find((e) => e.kind === "test")!;
    const version = engine.detail(t.id).versions[0];
    expectPlatformCodeTest(version.test, 'passed', version.hash);
    expect(JSON.parse(event.text)).toMatchObject({status: version.test.status, exitCode: version.test.exitCode, codeHash: version.hash});
    if (hasPlatformCodeSandbox) expect(version.test.output.length).toBeGreaterThan(50000);
    else expect(version.test.output).toBe(unsupportedCodeSandbox);
    expect(event.text.length).toBeLessThan(1000);
    await engine.shutdown();
  });
  it("完整开发、固定版本审阅、采纳、不同导出与离线恢复", async () => {
    const root = await temp();
    const engine = createMockHostEngine(root, () => new MockRuntime());
    const t = engine.createTask(task);
    const n = engine.addNote(t.id, "Do not mutate inputs");
    const input = {
      requestId: id(),
      role: "develop",
      noteIds: [n.id],
      allowTests: true,
    };
    const r = engine.start(t.id, input);
    expect(engine.start(t.id, input).id).toBe(r.id);
    expect(() =>
      engine.start(t.id, { requestId: id(), role: "develop" }),
    ).toThrow("在途");
    await waitFor(() => engine.detail(t.id).runs[0].state === "succeeded");
    const v = engine.detail(t.id).versions[0];
    expectPlatformCodeTest(v.test, 'passed', v.hash);
    expect(v.diff).toContain("status");
    expect(v.partial).toBe(false);
    expect(fileHash(example)).not.toBe(v.hash);
    const rr = engine.start(t.id, {
      requestId: id(),
      role: "review",
      versionId: v.id,
    });
    await waitFor(
      () =>
        engine.detail(t.id).runs.find((x) => x.id === rr.id)?.state ===
        "succeeded",
    );
    const d = engine.detail(t.id);
    expect(d.reviews[0].versionId).toBe(v.id);
    expect(d.versions).toHaveLength(1);
    expect(d.task.adoptedVersionId).toBeUndefined();
    expect(d.runs).toHaveLength(2); // No automatic revision call.
    const revision = engine.start(t.id, {
      requestId: id(),
      role: "revise",
      versionId: v.id,
      feedback: d.reviews[0].text,
      allowTests: true,
    });
    await waitFor(
      () =>
        engine.detail(t.id).runs.find((r) => r.id === revision.id)?.state ===
        "succeeded",
    );
    const revised = engine.detail(t.id).versions[1];
    expect(engine.detail(t.id).versions[0].hash).toBe(v.hash);
    expect(revised.parentId).toBe(v.id);
    const runCount = engine.detail(t.id).runs.length;
    const retest = engine.testVersion(t.id, revised.id);
    expect(() => engine.testVersion(t.id, revised.id)).toThrow("补测进行中");
    expect(() =>
      engine.start(t.id, {
        requestId: id(),
        role: "review",
        versionId: revised.id,
      }),
    ).toThrow("在途");
    expectPlatformCodeTest(await retest, 'passed', revised.hash);
    expect(engine.detail(t.id).runs).toHaveLength(runCount);
    expect(engine.detail(t.id).versions[1].testHistory).toHaveLength(2);
    expect(engine.detail(t.id).versions[1].hash).toBe(revised.hash);
    expect(fileHash(await collect(join(root, "artifacts", revised.id)))).toBe(
      revised.hash,
    );
    engine.adopt(t.id, revised.id);
    const ex1 = await engine.export(t.id),
      ex2 = await engine.export(t.id);
    expect(ex1.path).not.toBe(ex2.path);
    expectPlatformCodeTest(await runTests(ex1.path), 'passed', revised.hash);
    await engine.shutdown();
    // SQLite may keep a stale shared-memory file after a clean close. It has no
    // committed data and must not prevent or enter an offline backup.
    await writeFile(join(root, "data/workbench.sqlite-shm"), "stale-shm");
    await writeFile(join(root, "data/workbench.sqlite-wal"), "");
    const bk = join(await temp(), "backup");
    await backup(root, bk);
    const restored = join(await temp(), "restored");
    await restore(bk, restored);
    const next = createMockHostEngine(restored, () => new MockRuntime());
    expect(next.detail(t.id).task.adoptedVersionId).toBe(revised.id);
    expect(next.detail(t.id).reviews).toHaveLength(1);
    expect(next.detail(t.id).versions[1].testHistory).toHaveLength(2);
    await next.shutdown();
  });
  it("补测拒绝其他任务的版本和不完整成果；实际模型覆盖旧检查快照", async () => {
    const engine = createMockHostEngine(await temp(), () => ({
        start: async (ctx) => {
          ctx.session("session-local", undefined, "model-at-run");
          return { output: "finished", stopped: false };
        },
        cancel: async () => {},
        close() {},
      }));
    const first = engine.createTask(task);
    const second = engine.createTask(task);
    engine.start(first.id, { requestId: id(), role: "develop" });
    await waitFor(() => engine.detail(first.id).runs[0].state === "succeeded");
    const version = engine.detail(first.id).versions[0];
    expect(engine.detail(first.id).runs[0].model).toBe("model-at-run");
    expect(() => engine.testVersion(second.id, version.id)).toThrow("本任务");
    const result = await engine.testVersion(first.id, version.id);
    expectPlatformCodeTest(result, 'passed', version.hash);
    expect(engine.detail(first.id).versions[0].test.codeHash).toBe(
      version.hash,
    );
    await engine.shutdown();
  });
  it("普通记录不启动 AI；审阅不能修改代码；授权拒绝有效", async () => {
    const root = await temp();
    let starts = 0;
    let blocked = false;
    const fake: Runtime = {
      start: async (ctx: RuntimeContext) => {
        starts++;
        await ctx.tool({ action: "read", path: "README.md" });
        const result = await ctx.tool({ action: "test" });
        expect(result.error).toContain("未授权");
        return { output: "done", stopped: false };
      },
      cancel: async () => {},
      close() {},
    };
    const engine = createMockHostEngine(root, () => fake);
    const t = engine.createTask(task);
    engine.addNote(t.id, "<script>unsafe</script>");
    expect(starts).toBe(0);
    engine.start(t.id, { requestId: id(), role: "develop" });
    await waitFor(() =>
      engine.detail(t.id).approvals.some((a) => a.state === "pending"),
    );
    const a = engine.detail(t.id).approvals[0];
    engine.decide(a.id, false);
    await waitFor(() => engine.detail(t.id).runs[0].state === "succeeded");
    expect(engine.detail(t.id).versions[0].test.status).toBe("not_run");
    const v = engine.detail(t.id).versions[0];
    fake.start = async (ctx) => {
      try {
        await ctx.tool({
          action: "write",
          path: "README.md",
          content: "overwrite",
        });
      } catch {
        blocked = true;
      }
      return { output: "review", stopped: false };
    };
    engine.start(t.id, { requestId: id(), role: "review", versionId: v.id });
    await waitFor(() => engine.detail(t.id).reviews.length === 1);
    expect(blocked).toBe(true);
    expect(
      engine.detail(t.id).versions[0].files.find((f) => f.path === "README.md")
        ?.content,
    ).not.toBe("overwrite");
    await engine.shutdown();
  });
  it("测试后继续改动时，不把旧测试标成当前成果通过", async () => {
    const root = await temp();
    const engine = createMockHostEngine(root, () => ({
        start: async (ctx) => {
          const tested = await ctx.tool({ action: "test" });
          expectPlatformCodeTest(tested);
          await ctx.tool({
            action: "write",
            path: "README.md",
            content: "# Changed after testing\n",
          });
          return {
            output: "Tests were run before final change",
            stopped: false,
          };
        },
        cancel: async () => {},
        close() {},
      }));
    const t = engine.createTask(task);
    engine.start(t.id, { requestId: id(), role: "develop", allowTests: true });
    await waitFor(() => engine.detail(t.id).runs[0].state === "succeeded");
    const v = engine.detail(t.id).versions[0];
    expect(v.test.status).toBe("not_run");
    expect(v.test.output).toContain("当前成果已变化");
    expect(v.test.codeHash).not.toBe(v.hash);
    await engine.shutdown();
  });
  it("停止请求不冒充执行完成，收到结束证据才标记已停止", async () => {
    const engine = createMockHostEngine(await temp(), () => new MockRuntime());
    const t = engine.createTask(task);
    const run = engine.start(t.id, { requestId: id(), role: "develop" });
    await waitFor(() => engine.detail(t.id).runs[0].state === "running");
    await engine.stop(run.id);
    expect(engine.detail(t.id).runs[0].state).toBe("stopping");
    await waitFor(() => engine.detail(t.id).runs[0].state === "stopped");
    expect(engine.detail(t.id).versions[0].partial).toBe(true);
    await engine.shutdown();
  });
  it("准备阶段立即停止不再短暂回到运行中", async () => {
    const engine = createMockHostEngine(await temp(), () => new MockRuntime());
    const t = engine.createTask(task);
    const run = engine.start(t.id, { requestId: id(), role: "develop" });
    await engine.stop(run.id);
    await waitFor(() => engine.detail(t.id).runs[0].state === "stopped");
    expect(
      engine
        .detail(t.id)
        .events.filter((e) => e.kind === "state")
        .map((e) => e.text),
    ).toEqual(["queued", "stopping", "stopped"]);
    await engine.shutdown();
  });
  it("分段凭据形状的输出在异常结束后也不泄漏", async () => {
    const fake = "sk-SYNTHETICONLY1234567890";
    const engine = createMockHostEngine(await temp(), () => ({
        start: async (ctx) => {
          ctx.event("text", fake.slice(0, 6));
          ctx.event("text", fake.slice(6));
          throw Error("synthetic failure");
        },
        cancel: async () => {},
        close() {},
      }));
    const t = engine.createTask(task);
    engine.start(t.id, { requestId: id(), role: "develop" });
    await waitFor(() => engine.detail(t.id).runs[0].state === "failed");
    const d = engine.detail(t.id);
    expect(d.runs[0].output).not.toContain(fake);
    expect(
      d.events
        .filter((e) => e.kind === "text")
        .map((e) => e.text)
        .join(""),
    ).not.toContain(fake);
    await engine.shutdown();
  });
  it("异常退出保留部分成果，未知任务重启后不自动执行", async () => {
    const root = await temp();
    const engine = createMockHostEngine(root, () => ({
        start: async () => {
          throw new UncertainRunError("执行器异常，状态待核实");
        },
        cancel: async () => {},
        close() {},
      }));
    const t = engine.createTask(task);
    engine.start(t.id, { requestId: id(), role: "develop" });
    await waitFor(() => engine.detail(t.id).runs[0].state === "unknown");
    expect(engine.detail(t.id).versions[0].partial).toBe(true);
    await engine.shutdown();
    let called = false;
    const next = createMockHostEngine(root, () => {
        called = true;
        return new MockRuntime();
      });
    expect(() =>
      next.start(t.id, { requestId: id(), role: "develop" }),
    ).toThrow("待核实");
    expect(called).toBe(false);
    await next.shutdown();
  });
  it("Hermes 请求发出后协议进程失联时保持待核实并阻止新调用", async () => {
    const root = await temp();
    const entry = join(root, "fake-hermes.mjs");
    await writeFile(
      entry,
      `import {createInterface} from 'node:readline'; const rl=createInterface({input:process.stdin}); rl.on('line',line=>{const m=JSON.parse(line); if(m.method==='session/prompt') return process.exit(42); const result=m.method==='initialize'?{protocolVersion:1}:m.method==='session/new'?{sessionId:'synthetic-session',models:{currentModelId:'NO-MODEL'}}:m.method==='_workbench/session_info'?{sessionId:'synthetic-session',model:'NO-MODEL',agentModel:'NO-MODEL'}:{}; if(m.id!==undefined)process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');});\n`,
      { mode: 0o600 },
    );
    let children = 0;
    // Keep a real subprocess/RPC disconnect, using the fixed Node executable
    // rather than a POSIX shebang or any installed Hermes identity on Windows.
    const engine = createMockHostEngine(join(root, "data-root"), () => new HermesRuntime((_args, cwd, env) => {
      children++;
      return new Rpc(process.execPath, [entry], cwd, env);
    }));
    try {
      const t = engine.createTask({
        ...task,
        developer: "hermes",
        reviewer: "codex",
      });
      engine.start(t.id, { requestId: id(), role: "develop" });
      await waitFor(() => engine.detail(t.id).runs[0].state === "unknown");
      expect(() =>
        engine.start(t.id, { requestId: id(), role: "develop" }),
      ).toThrow("待核实");
      expect(children).toBe(1);
    } finally {
      await engine.shutdown();
    }
  });
  it("本地会话、Host、来源和 CSRF 都由后端检查", async () => {
    const engine = createMockHostEngine(await temp(), () => new MockRuntime());
    const auth = new Auth(engine.store);
    const token = auth.prepareBootstrap()!;
    const owner = auth.bootstrap(token, "owner", "example-password-123");
    const app = await createApp(engine);
    const headers = { host: "127.0.0.1:4317" };
    expect((await app.inject({ url: "/api/home", headers })).statusCode).toBe(
      401,
    );
    expect((await app.inject({ url: "/%61pi/home", headers })).statusCode).toBe(
      401,
    );
    expect(
      (
        await app.inject({
          url: "/%61pi/tasks",
          method: "POST",
          headers,
          payload: task,
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          url: "/api/session",
          headers: { host: "evil.test:4317" },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          url: "/api/session",
          headers: { ...headers, origin: "https://evil.test" },
        })
      ).statusCode,
    ).toBe(403);
    const cookie = `relay_session=${owner.token}`;
    const response = await app.inject({
      url: "/api/session",
      headers: { ...headers, cookie },
    });
    expect(
      (
        await app.inject({
          url: "/api/tasks",
          method: "POST",
          headers: { ...headers, cookie },
          payload: task,
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          url: "/%61pi/tasks",
          method: "POST",
          headers: { ...headers, cookie },
          payload: task,
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          url: "/api/tasks",
          method: "POST",
          headers: { ...headers, cookie, "x-relay-csrf": response.json().csrf },
          payload: task,
        })
      ).statusCode,
    ).toBe(200);
    await app.close();
    await engine.shutdown();
  });
});
