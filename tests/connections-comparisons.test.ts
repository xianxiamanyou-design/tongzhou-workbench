import { createMockHostEngine } from './mock-host-engine.js';
import { describe, it, expect } from "vitest";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../apps/server/src/engine.js";
import { Auth } from "../apps/server/src/auth.js";
import { Collab } from "../apps/server/src/collab.js";
import { Connections } from "../apps/server/src/connections.js";
import { Comparisons } from "../apps/server/src/comparisons.js";
import { MockRuntime } from "../apps/worker/src/mock.js";
import type { RuntimeContext } from "../apps/worker/src/connectors.js";
import { id } from "../apps/server/src/store.js";
import { backup, restore } from "../scripts/backup.js";
import { fileHash, example, diffFiles } from "../apps/server/src/files.js";
import { expectPlatformCodeTest, hasPlatformCodeSandbox } from './platform-code-test.js';
async function fixture(inspect?: (ctx: RuntimeContext) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "relay-next-"));
  const engine = createMockHostEngine(root, () => {
    const runtime = new MockRuntime();
    const start = runtime.start.bind(runtime);
    runtime.start = async ctx => { await inspect?.(ctx); return start(ctx); };
    return runtime;
  });
  const auth = new Auth(engine.store),
    owner = auth.bootstrap(
      auth.prepareBootstrap()!,
      "测试负责人",
      "test-password",
    );
  const collab = new Collab(engine, auth),
    connections = new Connections(engine, collab),
    comparisons = new Comparisons(engine, collab);
  const project = collab.createProject(owner.user.id, { name: "双方案试验" });
  const invite = collab.createInvite(project.id, owner.user.id),
    member = collab.acceptInvite(
      invite.token,
      undefined,
      "测试成员",
      "test-password",
    );
  for (const c of engine.store.all<any>("agent_connection")) {
    await connections.check(c.id, owner.user.id);
    await connections.update(c.id, owner.user.id, {
      projectIds: [...c.projectIds, project.id],
    });
  }
  const a = { connectionId: "agent-connection-codex", model: "simulated-a" },
    b = { connectionId: "agent-connection-hermes", model: "simulated-b" };
  const create = (kind: "document" | "code" = "document") =>
    comparisons.create(project.id, owner.user.id, {
      requestId: id(),
      title: "双方案",
      goal: "保留行为增加筛选",
      criteria: "说明清楚并验证",
      kind,
      a,
      b,
    });
  async function run(taskId: string, extra: any = {}) {
    const r = collab.createRequest(taskId, member.user.id, {
      requestId: id(),
      role: "develop",
      allowTests: true,
      useSkill: false,
      ...extra,
    });
    const run = collab.confirmRequest(r.id, owner.user.id);
    const end = Date.now() + 10000;
    while (engine.active) {
      if (Date.now() > end) throw Error("timeout");
      await new Promise((r) => setTimeout(r, 20));
    }
    return engine.store.get<any>("run", run.id);
  }
  return {
    root,
    engine,
    owner,
    member,
    collab,
    connections,
    comparisons,
    project,
    a,
    b,
    create,
    run,
  };
}
describe("连接与双方案，模拟入口", () => {
  it("思考强度按模型目录校验、固定到请求和运行，不允许请求快照被改写", async () => {
    const seen: string[] = [];
    const f = await fixture(async ctx => { seen.push(ctx.effort ?? "default"); });
    try {
      const c = await f.create();
      const taskId = c.branchIds[0];
      expect(() => f.collab.createRequest(taskId, f.member.user.id, {
        requestId: id(), role: "develop", effort: "max",
      })).toThrow("思考强度");
      const request = f.collab.createRequest(taskId, f.member.user.id, {
        requestId: id(), role: "develop", effort: "high",
      });
      expect(request.effortAtRequest).toBe("high");
      f.engine.store.put("execution_request", { ...request, data: { ...request.data, effort: "low" } });
      expect(() => f.collab.confirmRequest(request.id, f.owner.user.id)).toThrow("思考强度快照");
      f.engine.store.put("execution_request", request);
      const run = f.collab.confirmRequest(request.id, f.owner.user.id);
      while (f.engine.active) await new Promise(resolve => setTimeout(resolve, 20));
      expect(seen).toEqual(["high"]);
      expect(f.engine.store.get<any>("run", run.id).requestedEffort).toBe("high");
    } finally { await f.engine.shutdown(); }
  });
  it("跨会话修订固定指定版本：晚到新版和另一分支不进入交接，副本路径独立", async () => {
    const seen: { cwd: string; input: string; file: string }[] = [];
    const f = await fixture(async ctx => {
      seen.push({ cwd: ctx.cwd, input: ctx.input, file: await readFile(join(ctx.cwd, "document.md"), "utf8") });
    });
    try {
      const c = await f.create();
      const [a, b] = c.branchIds;
      const av = await f.engine.manualVersion(a, "# A-固定版本\n保留工程约定-A", f.owner.user.id);
      await f.engine.manualVersion(b, "# B-隔离成果\n不得出现在A中", f.owner.user.id);
      const request = f.collab.createRequest(a, f.member.user.id, {
        requestId: id(), role: "revise", versionId: av.id, feedback: "本次意见-保持原义", useSkill: false,
      });
      const frozenInput = request.input;
      await f.engine.manualVersion(a, "# A-晚到新版\n不得替换已确认输入", f.owner.user.id, av.id);
      expect(f.engine.store.all("run")).toHaveLength(0);
      const run = f.collab.confirmRequest(request.id, f.owner.user.id);
      const deadline = Date.now() + 10000;
      while (f.engine.active) {
        if (Date.now() > deadline) throw Error("timeout");
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      expect(seen).toHaveLength(1);
      expect(seen[0].cwd).toBe(join(f.root, "workspaces", run.id));
      expect(seen[0].input).toBe(frozenInput);
      expect(seen[0].input).toContain(av.id);
      expect(seen[0].input).toContain(av.hash);
      expect(seen[0].input).toContain("本次意见-保持原义");
      expect(seen[0].input).not.toContain("晚到新版");
      expect(seen[0].input).not.toContain("B-隔离成果");
      expect(seen[0].file).toBe(av.files[0].content);
      const final = f.engine.store.get<any>("run", run.id);
      expect(final.state).toBe("succeeded");
      expect(f.engine.store.get<any>("version", final.outputVersionId).parentId).toBe(av.id);
      expect(await readFile(join(f.root, "artifacts", av.id, "document.md"), "utf8")).toBe(av.files[0].content);
    } finally { await f.engine.shutdown(); }
  });
  it("多文件完全相同的差异为空，不产生误导性的空白面板", () => {
    expect(diffFiles(example, example)).toBe("");
  });
  it("修订保留本次差异，同时展示相对公共基线的累计变化", async () => {
    const f = await fixture();
    try {
      const c = await f.create();
      await f.run(c.branchIds[0]);
      const first = f.engine.detail(c.branchIds[0]).versions[0];
      await f.run(c.branchIds[0], { role: "revise", versionId: first.id, feedback: "保持原文" });
      const versions = f.comparisons.detail(c.id, f.owner.user.id).tasks[0].versions;
      expect(versions[1].diff).toBe("");
      expect(versions[1].baselineDiff).toContain("协作文稿");
      expect(versions[1].parentId).toBe(first.id);
    } finally { await f.engine.shutdown(); }
  });
  it("首轮分支必须使用共同起点和要求，不能暗中追加不同输入", async () => {
    const f = await fixture();
    try {
      const c = await f.create();
      expect(() => f.collab.createRequest(c.branchIds[0], f.owner.user.id, {
        requestId: id(), role: "develop", feedback: "只给 A 的不同要求",
      })).toThrow("共同输入");
      expect(f.engine.store.all("execution_request")).toHaveLength(0);
    } finally { await f.engine.shutdown(); }
  });
  it("提前提交的第二份开发请求不能在分支完成后再次启动", async () => {
    const f = await fixture();
    try {
      const c = await f.create();
      const old = f.collab.createRequest(c.branchIds[0], f.owner.user.id, {requestId:id(),role:"develop"});
      await f.run(c.branchIds[0]);
      expect(() => f.collab.confirmRequest(old.id, f.owner.user.id)).toThrow("已完成");
      expect(f.engine.store.all("run")).toHaveLength(1);
    } finally { await f.engine.shutdown(); }
  });
  it("同产品不同连接按具体所有者路由，撤权失效且历史保留", async () => {
    const f = await fixture();
    try {
      const original = f.engine.store.get<any>("agent_connection", f.a.connectionId);
      const other = f.engine.store.put("agent_connection", { ...original, id: id(), ownerId: f.member.user.id, name: "成员的模拟连接" });
      const c = await f.create();
      const request = f.collab.createRequest(c.branchIds[0], f.owner.user.id, { requestId: id(), role: "develop", connectionId: other.id, model: "simulated-b" });
      expect(request.ownerId).toBe(f.member.user.id);
      expect(() => f.collab.confirmRequest(request.id, f.owner.user.id)).toThrow();
      await f.connections.update(other.id, f.member.user.id, { projectIds: [] });
      expect(() => f.collab.confirmRequest(request.id, f.member.user.id)).toThrow();
      expect(f.engine.store.get<any>("execution_request", request.id).closeReason).toContain("授权");
      expect(f.comparisons.get(c.id, f.owner.user.id).id).toBe(c.id);
    } finally { await f.engine.shutdown(); }
  });
  it("重复创建不产生额外分支，分支内容固定且不能引用其他对比成果", async () => {
    const f = await fixture();
    try {
      const data = { requestId: id(), title: "重复", goal: "写稿", criteria: "完整", kind: "document", a: f.a, b: f.b };
      const [a,b] = await Promise.all([f.comparisons.create(f.project.id, f.owner.user.id, data), f.comparisons.create(f.project.id, f.owner.user.id, data)]);
      expect(a.id).toBe(b.id); expect(f.engine.store.all("task")).toHaveLength(2);
      await f.run(a.branchIds[0]); const v = f.engine.detail(a.branchIds[0]).versions[0];
      const other = await f.create();
      expect(() => f.comparisons.comment(other.id, f.owner.user.id, { requestId:id(), text:"越界引用", versionIds:[v.id] })).toThrow();
      expect(() => f.collab.createRequest(a.branchIds[0], f.owner.user.id, {requestId:id(),role:"develop",connectionId:f.b.connectionId,model:f.b.model})).toThrow("固定执行配置");
    } finally { await f.engine.shutdown(); }
  });
  it("本人在新项目可选原连接，队友不自动获得调用许可；检查和设置零模型", async () => {
    const f = await fixture();
    try {
      const p = f.collab.createProject(f.owner.user.id, { name: "尚未授权" });
      expect(f.connections.list(f.member.user.id, f.project.id)).toHaveLength(
        2,
      );
      expect(f.connections.list(f.owner.user.id, p.id)).toHaveLength(2);
      f.collab.acceptInvite(f.collab.createInvite(p.id,f.owner.user.id).token,f.member.user.id);
      expect(f.connections.list(f.member.user.id,p.id)).toHaveLength(0);
      expect(f.engine.store.get<any>("agent_connection",f.a.connectionId).projectIds).not.toContain(p.id);
      await expect(
        f.connections.update(f.a.connectionId, f.member.user.id, {
          name: "冒领",
        }),
      ).rejects.toThrow("无权");
      expect(f.engine.store.all("run")).toHaveLength(0);
      await expect(
        f.connections.update(f.a.connectionId, f.owner.user.id, {
          defaultModel: "unknown",
        }),
      ).rejects.toThrow("模型");
    } finally {
      await f.engine.shutdown();
    }
  });
  it("默认模型变化不修改已提交请求，重复确认只有一次运行", async () => {
    const f = await fixture();
    try {
      const c = await f.create();
      const request = f.collab.createRequest(c.branchIds[0], f.member.user.id, {
        requestId: id(),
        role: "develop",
      });
      await f.connections.update(f.a.connectionId, f.owner.user.id, {
        defaultModel: "simulated-b",
      });
      const first = f.collab.confirmRequest(request.id, f.owner.user.id);
      expect(f.collab.confirmRequest(request.id, f.owner.user.id).id).toBe(
        first.id,
      );
      expect(first.requestedModel).toBe("simulated-a");
    } finally {
      await f.engine.shutdown();
    }
  });
  it("停用取消待办、停止在途并隔离晚到成果，启用不恢复旧请求", async () => {
    const f = await fixture();
    try {
      const c = await f.create();
      const pending = f.collab.createRequest(c.branchIds[0], f.member.user.id, {
        requestId: id(),
        role: "develop",
      });
      const r = await f.collab.confirmRequest(pending.id, f.owner.user.id);
      const another = f.collab.createRequest(c.branchIds[0], f.member.user.id, {
        requestId: id(),
        role: "develop",
      });
      await f.connections.update(f.a.connectionId, f.owner.user.id, {
        state: "disabled",
      });
      expect(f.engine.store.get<any>("run", r.id).publicationRevoked).toBe(
        true,
      );
      expect(
        f.engine.store.get<any>("execution_request", another.id).state,
      ).toBe("cancelled");
      await f.connections.update(f.a.connectionId, f.owner.user.id, {
        state: "enabled",
      });
      expect(
        f.engine.store.get<any>("agent_connection", f.a.connectionId).health,
      ).toBe("unchecked");
      expect(() =>
        f.collab.confirmRequest(another.id, f.owner.user.id),
      ).toThrow();
    } finally {
      await f.engine.shutdown();
    }
  });
  for (const kind of ["document", "code"] as const)
    it(`${kind} A/B 起点隔离、固定引用整合、采纳及导出`, async () => {
      const f = await fixture();
      try {
        const c = await f.create(kind);
        const [a, b] = c.branchIds;
        expect(f.engine.store.all("run")).toHaveLength(0);
        expect(fileHash(f.engine.store.get<any>("task", a).baselineFiles)).toBe(
          fileHash(f.engine.store.get<any>("task", b).baselineFiles),
        );
        expect((await f.run(a)).state).toBe("succeeded");
        const av = f.engine.detail(a).versions[0];
        expect(f.engine.detail(b).versions).toHaveLength(0);
        expect((await f.run(b)).state).toBe("succeeded");
        const bv = f.engine.detail(b).versions[0];
        expect(
          f.comparisons.diff(c.id, f.member.user.id, av.id, bv.id).inputHash,
        ).toBe(c.inputHash);
        const comment = f.comparisons.comment(c.id, f.member.user.id, {
          requestId: id(),
          text: "保留两份优点",
          versionIds: [av.id, bv.id],
        });
        const integration = await f.comparisons.integrate(
          c.id,
          f.owner.user.id,
          {
            requestId: id(),
            baselineVersionId: av.id,
            referenceVersionIds: [av.id, bv.id],
            commentIds: [comment.id],
            instructions: "整合并验证",
            connection: f.a,
          },
        );
        expect(f.engine.detail(integration.id).versions).toHaveLength(0);
        expect((await f.run(integration.id)).state).toBe("succeeded");
        const merged = f.engine.detail(integration.id).versions[0];
        expect(f.engine.detail(a).versions[0].hash).toBe(av.hash);
        if (kind === "code") {
          expectPlatformCodeTest(merged.test, 'passed', merged.hash);
          expect(fileHash(example)).toBe(fileHash(c.baselineFiles));
        }
        expect(() =>
          f.comparisons.adopt(c.id, f.member.user.id, {
            versionId: merged.id,
            expectedRevision: 0,
          }),
        ).toThrow();
        const requiresUnverifiedReason = kind === "code" && !hasPlatformCodeSandbox;
        if (requiresUnverifiedReason) {
          expect(() => f.comparisons.adopt(c.id, f.owner.user.id, {
            versionId: merged.id,
            expectedRevision: 0,
          })).toThrow("测试未通过或未验证，请填写采纳理由");
          expect(f.comparisons.get(c.id, f.owner.user.id).adoptedVersionId).toBeUndefined();
          expect(f.comparisons.get(c.id, f.owner.user.id).adoptionRevision).toBe(0);
          expect(f.engine.detail(integration.id).task.adoptedVersionId).toBeUndefined();
        }
        const reason = requiresUnverifiedReason ? "当前系统未执行代码测试；所有者核对固定版本后人工采纳" : "";
        f.comparisons.adopt(c.id, f.owner.user.id, {
          versionId: merged.id,
          expectedRevision: 0,
          reason,
        });
        expect(f.comparisons.get(c.id, f.owner.user.id).adoptionReason).toBe(reason);
        expect(f.engine.detail(integration.id).versions[0].hash).toBe(merged.hash);
        expect(() =>
          f.comparisons.adopt(c.id, f.owner.user.id, {
            versionId: av.id,
            expectedRevision: 0,
          }),
        ).toThrow("变化");
        const exported = await f.engine.export(integration.id);
        const second = await f.engine.export(integration.id);
        expect(second.path).not.toBe(exported.path);
        expect(
          await readFile(join(exported.path, "delivery/summary.md"), "utf8"),
        ).toContain(av.id);
        await f.engine.shutdown();
        const target = join(f.root, "backup"),
          restored = join(f.root, "restore");
        await backup(f.root, target);
        await restore(target, restored);
        const recovered = createMockHostEngine(restored, () => new MockRuntime());
        expect(
          recovered.store.get<any>("comparison", c.id).adoptedVersionId,
        ).toBe(merged.id);
        expect(recovered.store.get<any>("comparison", c.id).adoptionReason).toBe(reason);
        if (kind === "code") expectPlatformCodeTest(recovered.store.get<any>("version", merged.id).test, 'passed', merged.hash);
        expect(
          recovered.store.get<any>("agent_connection", f.a.connectionId).health,
        ).toBe("unchecked");
        await recovered.shutdown();
      } finally {
        try {
          await f.engine.shutdown();
        } catch {}
      }
    });
});
