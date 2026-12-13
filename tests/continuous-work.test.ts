import { createMockHostEngine } from './mock-host-engine.js';
import { describe, it, expect } from "vitest";
import { expectPlatformCodeTest, hasPlatformCodeSandbox } from './platform-code-test.js';
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../apps/server/src/engine.js";
import { Auth } from "../apps/server/src/auth.js";
import { Collab } from "../apps/server/src/collab.js";
import { Connections } from "../apps/server/src/connections.js";
import { Plans } from "../apps/server/src/plans.js";
import { Skills, resolveSkills } from "../apps/server/src/skills.js";
import { Goals } from "../apps/server/src/goals.js";
import { Usage } from "../apps/server/src/usage.js";
import { MockRuntime } from "../apps/worker/src/mock.js";
import { hermesUsage, qoderUsage } from "../apps/worker/src/account-usage.js";
import { backup, restore } from "../scripts/backup.js";
import { Store, id } from "../apps/server/src/store.js";
import type { RuntimeContext } from "../apps/worker/src/connectors.js";
import type {
  WorkGoal,
  PendingQuestion,
} from "../packages/contracts/src/index.js";

async function fixture(
  inspect?: (ctx: RuntimeContext) => Promise<void>,
  kind: "code" | "document" = "document",
) {
  const root = await mkdtemp(join(tmpdir(), "relay-continuous-"));
  const engine = createMockHostEngine(root, () => {
      const rt = new MockRuntime();
      const run = rt.start.bind(rt);
      rt.start = async (ctx) => {
        await inspect?.(ctx);
        return run(ctx);
      };
      return rt;
    });
  const auth = new Auth(engine.store),
    owner = auth.bootstrap(
      auth.prepareBootstrap()!,
      "流程负责人",
      "test-password",
    ).user.id;
  const collab = new Collab(engine, auth),
    connections = new Connections(engine, collab),
    plans = new Plans(collab),
    skills = new Skills(collab);
  const project = collab.createProject(owner, { name: "有界协作" });
  const invite = collab.createInvite(project.id, owner),
    member = collab.acceptInvite(
      invite.token,
      undefined,
      "成员",
      "test-password",
    ).user.id;
  for (const c of engine.store.all<any>("agent_connection")) {
    await connections.check(c.id, owner);
    await connections.update(c.id, owner, {
      projectIds: [...c.projectIds, project.id],
    });
  }
  const task = engine.createTask(
    {
      title: "保持行为",
      goal: "完善待办筛选",
      criteria: "测试并审阅",
      developer: "codex",
      reviewer: "hermes",
      kind,
    },
    project.id,
    owner,
  );
  const goals = new Goals(collab);
  const plan = plans.save(task.id, owner, {
    content: "阅读，改进，验证，审阅；不增加文件权限。",
  });
  plans.approve(plan.id, owner);
  const config = {
    clientId: id(),
    planVersionId: plan.id,
    developer: { connectionId: "agent-connection-codex", model: "simulated-a" },
    reviewer: { connectionId: "agent-connection-hermes", model: "simulated-b" },
    allowTests: true,
    allowRevision: true,
  };
  const close = async () => {
    goals.close();
    await engine.shutdown();
  };
  return {
    engine,
    root,
    collab,
    connections,
    plans,
    skills,
    goals,
    owner,
    member,
    project,
    task,
    plan,
    config,
    close,
  };
}
async function until(fn: () => boolean) {
  const end = Date.now() + 15000;
  while (!fn()) {
    if (Date.now() > end) throw Error("等待超时");
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("额度、计划、持续目标和 Skill", () => {
  it("v10 迁移保留历史原文，只让策略受影响的 Qoder 待执行授权失效", async () => {
    const f = await fixture();
    const historical = {
      id: id(),
      taskId: f.task.id,
      connectionId: "agent-connection-qoder-cn",
      input: "历史不可变输入",
      output: "历史不可变输出",
      state: "succeeded",
      simulated: false,
    };
    const c = f.engine.store.get<any>(
      "agent_connection",
      "agent-connection-codex",
    );
    f.engine.store.put("agent_connection", {
      ...c,
      id: "agent-connection-qoder-cn",
      agent: "qoder-cn",
      releaseState: "ready",
      realTaskVerified: true,
    });
    f.engine.store.put("run", historical);
    f.engine.store.put("execution_request", {
      id: "qoder-pending-fixture",
      connectionId: "agent-connection-qoder-cn",
      state: "pending",
    });
    f.engine.store.put("execution_request", {
      id: "codex-pending-fixture",
      connectionId: c.id,
      state: "pending",
    });
    f.engine.store.db.exec("PRAGMA user_version=10");
    await f.close();
    const migrated = new Store(join(f.root, "data"));
    try {
      expect(migrated.get("run", historical.id)).toEqual(historical);
      expect(
        migrated.get<any>("agent_connection", "agent-connection-qoder-cn")
          .releaseState,
      ).toBe("verification_only");
      expect(
        migrated.get<any>("execution_request", "qoder-pending-fixture").state,
      ).toBe("expired");
      expect(
        migrated.get<any>("execution_request", "codex-pending-fixture").state,
      ).toBe("pending");
      expect(migrated.db.prepare("PRAGMA user_version").get()).toMatchObject({
        user_version: 23,
      });
    } finally {
      migrated.close();
    }
  });
  it("技术失败不自动重试；重新授权后的单次重试仍计入原累计次数", async () => {
    let attempts = 0;
    const f = await fixture(async () => {
      if (++attempts === 1) throw Error("模拟连接中断");
    });
    try {
      const g = f.goals.create(f.task.id, f.owner, f.config);
      f.goals.authorize(g.id, f.owner);
      f.goals.start(g.id, f.owner);
      await until(
        () => f.goals.get(g.id, f.owner).state === "paused" && !f.engine.active,
      );
      expect(f.goals.get(g.id, f.owner).runIds).toHaveLength(1);
      expect(() => f.goals.retryEndedStep(g.id, f.owner)).toThrow();
      f.goals.authorize(g.id, f.owner);
      f.goals.retryEndedStep(g.id, f.owner);
      await until(() => f.goals.get(g.id, f.owner).state === "ready");
      expect(f.goals.get(g.id, f.owner).runIds).toHaveLength(3);
      expect(attempts).toBe(3);
    } finally {
      await f.close();
    }
  });
  it("不同所有者分别授权，负责人不能代替他人批准 AI", async () => {
    const f = await fixture();
    try {
      const c = f.engine.store.get<any>(
        "agent_connection",
        "agent-connection-hermes",
      );
      f.engine.store.put("agent_connection", { ...c, ownerId: f.member });
      const g = f.goals.create(f.task.id, f.owner, f.config);
      f.goals.authorize(g.id, f.owner);
      expect(() => f.goals.start(g.id, f.owner)).toThrow("授权");
      expect(f.engine.store.all("run")).toHaveLength(0);
      f.goals.authorize(g.id, f.member);
      f.goals.start(g.id, f.owner);
      await until(() => f.goals.get(g.id, f.owner).state === "ready");
      const review = f.engine
        .detail(f.task.id)
        .runs.find((r) => r.role === "review")!;
      expect(review.confirmedById).toBe(f.member);
    } finally {
      await f.close();
    }
  });
  it("停用后立即重新启用连接也不会复活旧的持续授权", async () => {
    const f = await fixture();
    try {
      const g = f.goals.create(f.task.id, f.owner, f.config);
      f.goals.authorize(g.id, f.owner);
      await f.connections.update("agent-connection-codex", f.owner, {
        state: "disabled",
      });
      await f.connections.update("agent-connection-codex", f.owner, {
        state: "enabled",
      });
      expect(
        f.goals.list(f.task.id, f.owner)[0].grants.every((a) => !a.valid),
      ).toBe(true);
      expect(() => f.goals.start(g.id, f.owner)).toThrow("授权");
      expect(f.engine.store.all("run")).toHaveLength(0);
    } finally {
      await f.close();
    }
  });
  it("状态待核实不能手动重试，也不能启动另一个 Goal 绕过", async () => {
    const f = await fixture();
    try {
      const g = f.goals.create(f.task.id, f.owner, f.config);
      f.goals.authorize(g.id, f.owner);
      const pending = {
        id: id(),
        taskId: f.task.id,
        connectionId: f.config.developer.connectionId,
        state: "unknown",
        role: "develop",
        goalId: g.id,
      };
      f.engine.store.put("run", pending);
      f.engine.store.put("work_goal", {
        ...g,
        runIds: [pending.id],
        state: "paused",
      });
      expect(() => f.goals.retryEndedStep(g.id, f.owner)).toThrow("未知");
      expect(() => f.goals.start(g.id, f.owner)).toThrow("待核实");
    } finally {
      await f.close();
    }
  });
  it("账号查询失败阻止 GPT 准备；并发及关闭不会写入过期数据库", async () => {
    const f = await fixture();
    try {
      let release!: () => void;
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      const u = new Usage(f.collab, async () => {
        await wait;
        throw Error("账号查询失败");
      });
      f.engine.simulated = false;
      const query = u.refresh("agent-connection-codex", f.owner);
      u.close();
      release();
      expect((await query).stale).toBe(true);
      expect(f.engine.store.all("usage_snapshot")).toHaveLength(0);
      const fail = new Usage(f.collab, async () => {
        throw Error("账号查询失败");
      });
      await expect(
        f.engine.beforeExecution!({
          connectionId: "agent-connection-codex",
        } as any),
      ).rejects.toThrow("核实共享 GPT 额度");
      fail.close();
      expect(f.engine.store.all("run")).toHaveLength(0);
    } finally {
      await f.close();
    }
  });
  it("停止澄清中的运行会使问题过期，不能向旧回调补答", async () => {
    const f = await fixture(async (ctx) => {
      await ctx.question!([
        { id: "q", header: "核对", question: "是否保持行为？" },
      ]);
    });
    try {
      const request = f.collab.createRequest(f.task.id, f.owner, {
        requestId: id(),
        role: "plan",
      });
      const run = f.collab.confirmRequest(request.id, f.owner);
      await until(() => f.engine.store.all("pending_question").length > 0);
      const q = f.engine.store.all<PendingQuestion>("pending_question")[0];
      await f.engine.stop(run.id);
      await until(() => !f.engine.active);
      expect(
        f.engine.store.get<PendingQuestion>("pending_question", q.id).state,
      ).toBe("expired");
      expect(() =>
        f.engine.answerQuestion(q.id, f.owner, { q: { answers: ["是"] } }),
      ).toThrow();
    } finally {
      await f.close();
    }
  });
  it("额度严格区分缺失、共享和不同单位", () => {
    expect(() => qoderUsage({ usage: {} })).toThrow();
    const q = qoderUsage({
      usage: {
        userType: "basic",
        isQuotaExceeded: false,
        userQuota: { total: 0, remaining: 0 },
        addOnQuota: { total: 200, remaining: 200, unit: "credits" },
      },
    });
    expect(q.status).toBe("available");
    expect(q.buckets).toHaveLength(2);
    expect(q.buckets[1].remaining).toBe(200);
    expect(() => hermesUsage({ provider: "anthropic", windows: [] })).toThrow();
    expect(
      hermesUsage({
        provider: "openai-codex",
        windows: [{ label: "weekly", used_percent: 15 }],
      }).buckets[0].remaining,
    ).toBe(85);
  });
  it("同账号查询合并，失败保留旧值，成员不能读取详细余额", async () => {
    const f = await fixture();
    try {
      let calls = 0;
      const usage = new Usage(f.collab, async () => {
        calls++;
        if (calls > 1) throw Error("unavailable");
        return {
          source: "fixture-official",
          status: "available",
          buckets: [{ label: "weekly", remaining: 61, total: 100, unit: "%" }],
          detail: "fixture",
        };
      });
      // Switch only the query service branch; no runtime is started in this case.
      f.engine.simulated = false;
      await Promise.all([
        usage.refresh("agent-connection-codex", f.owner),
        usage.refresh("agent-connection-hermes", f.owner),
      ]);
      expect(calls).toBe(1);
      expect(
        usage.view("agent-connection-hermes", f.owner).snapshot?.buckets[0]
          .remaining,
      ).toBe(61);
      expect(() => usage.view("agent-connection-codex", f.member)).toThrow(
        "所有者",
      );
      const snap = f.engine.store.all<any>("usage_snapshot")[0];
      f.engine.store.put("usage_snapshot", {
        ...snap,
        attemptedAt: "2000-01-01T00:00:00Z",
      });
      const failed = await usage.refresh("agent-connection-codex", f.owner);
      expect(failed.stale).toBe(true);
      expect(failed.buckets[0].remaining).toBe(61);
      expect(f.engine.store.all("run")).toHaveLength(0);
    } finally {
      await f.close();
    }
  });
  it("查询途中更换连接配置时不保存旧账户额度", async () => {
    const f = await fixture();
    try {
      let finish!: (value: any) => void;
      f.engine.simulated = false;
      const usage = new Usage(
        f.collab,
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const pending = usage.refresh("agent-connection-codex", f.owner);
      const rejected = expect(pending).rejects.toThrow("旧账户结果已丢弃");
      const c = f.engine.store.get<any>(
        "agent_connection",
        "agent-connection-codex",
      );
      f.engine.store.put("agent_connection", {
        ...c,
        configVersion: c.configVersion + 1,
      });
      finish({
        source: "old-account",
        status: "available",
        buckets: [{ label: "old", remaining: 90, unit: "%" }],
        detail: "fixture",
      });
      await rejected;
      expect(f.engine.store.all("usage_snapshot")).toHaveLength(0);
      usage.close();
    } finally {
      await f.close();
    }
  });
  it("只读计划无法写文件或测试，保存为计划而非成果", async () => {
    const f = await fixture(async (ctx) => {
      await expect(
        ctx.tool({ action: "write", path: "document.md", content: "bad" }),
      ).rejects.toThrow("计划模式");
      await expect(ctx.tool({ action: "test" })).rejects.toThrow("计划模式");
    });
    try {
      const r = f.collab.createRequest(f.task.id, f.owner, {
        requestId: id(),
        role: "plan",
      });
      f.collab.confirmRequest(r.id, f.owner);
      await until(() => !f.engine.active);
      expect(f.engine.detail(f.task.id).runs[0].state).toBe("succeeded");
      expect(f.engine.detail(f.task.id).versions).toHaveLength(0);
      expect(f.plans.list(f.task.id, f.owner)).toHaveLength(2);
      expect(
        await readFile(
          join(
            f.root,
            "workspaces",
            f.engine.detail(f.task.id).runs[0].id,
            "document.md",
          ),
          "utf8",
        ),
      ).toBe("");
      expect(() =>
        f.plans.approve(f.plans.list(f.task.id, f.owner).at(-1)!.id, f.member),
      ).toThrow();
    } finally {
      await f.close();
    }
  });
  it("Plan 与 Skill 不同版本不覆盖历史，未发布和私人内容不能暗中共享", async () => {
    const f = await fixture();
    try {
      const raw = {
        name: "写作",
        files: [
          { path: "SKILL.md", content: "写作时保留事实。" },
          { path: "references/check.md", content: "不要夸大" },
        ],
      };
      const privateVersion = f.skills.import(f.owner, raw);
      expect(() =>
        resolveSkills(f.engine.store, f.task, [privateVersion.id], f.owner),
      ).toThrow("私人 Skill");
      const first = f.skills.share(privateVersion.id, f.project.id, f.owner);
      expect(() =>
        resolveSkills(f.engine.store, f.task, [first.id], f.owner),
      ).toThrow();
      f.skills.publish(first.id, f.owner);
      const next = f.skills.import(
        f.owner,
        { ...raw, baseVersionId: first.id },
        f.project.id,
        first.skillId,
      );
      f.skills.publish(next.id, f.owner);
      expect(
        resolveSkills(f.engine.store, f.task, [first.id], f.owner)[0].hash,
      ).toBe(first.hash);
      const p2 = f.plans.save(f.task.id, f.owner, {
        content: "新计划",
        baseVersionId: f.plan.id,
      });
      expect(() =>
        f.plans.save(f.task.id, f.owner, {
          content: "旧页面",
          baseVersionId: f.plan.id,
        }),
      ).toThrow("新版本");
      expect(f.plans.list(f.task.id, f.owner)[0].content).toBe(f.plan.content);
      expect(p2.id).not.toBe(f.plan.id);
      f.skills.disable(first.skillId, f.owner, true);
      expect(() =>
        resolveSkills(f.engine.store, f.task, [first.id], f.owner),
      ).toThrow("停用");
    } finally {
      await f.close();
    }
  });
  it("Skill 拒绝路径绕过；脚本只标记不兼容，不执行", async () => {
    const f = await fixture();
    try {
      expect(() =>
        f.skills.import(f.owner, {
          name: "路径",
          files: [{ path: "../SKILL.md", content: "x" }],
        }),
      ).toThrow("路径");
      const v = f.skills.import(
        f.owner,
        {
          name: "脚本",
          files: [
            { path: "SKILL.md", content: "运行 scripts/run.sh" },
            { path: "scripts/run.sh", content: "echo never" },
          ],
        },
        f.project.id,
      );
      f.skills.publish(v.id, f.owner);
      expect(v.compatibility).toBe("partial");
      expect(() =>
        resolveSkills(f.engine.store, f.task, [v.id], f.owner),
      ).toThrow("脚本");
    } finally {
      await f.close();
    }
  });
  it("Skill 参考资料按需读取，其他版本资料不可读", async () => {
    let ref = "";
    const f = await fixture(async (ctx) => {
      const match = ctx.input.match(
        /skills\/([a-f0-9-]+)\/references\/check.md/,
      )!;
      ref = String(
        (
          await ctx.tool({
            action: "read",
            path: `skills/${match[1]}/references/check.md`,
          })
        ).content,
      );
      await expect(
        ctx.tool({
          action: "read",
          path: `skills/${id()}/references/check.md`,
        }),
      ).rejects.toThrow();
    });
    try {
      const v = f.skills.import(
        f.owner,
        {
          name: "受控资料",
          files: [
            { path: "SKILL.md", content: "按需参考" },
            { path: "references/check.md", content: "REF-PRIVATE-SNAPSHOT" },
          ],
        },
        f.project.id,
      );
      f.skills.publish(v.id, f.owner);
      const request = f.collab.createRequest(f.task.id, f.owner, {
        requestId: id(),
        role: "develop",
        skillVersionIds: [v.id],
      });
      expect(request.input).not.toContain("REF-PRIVATE-SNAPSHOT");
      f.collab.confirmRequest(request.id, f.owner);
      await until(() => !f.engine.active);
      expect(ref).toBe("REF-PRIVATE-SNAPSHOT");
    } finally {
      await f.close();
    }
  });
  it("澄清问题持久化，成员及过期重复答复不能扩大权限", async () => {
    const f = await fixture(async (ctx) => {
      await ctx.question!([
        {
          id: "style",
          header: "风格",
          question: "选择风格？",
          options: [{ label: "简洁", description: "短文" }],
        },
      ]);
    });
    try {
      const request = f.collab.createRequest(f.task.id, f.owner, {
        requestId: id(),
        role: "plan",
      });
      f.collab.confirmRequest(request.id, f.owner);
      await until(() => f.engine.store.all("pending_question").length > 0);
      const q = f.engine.store.all<PendingQuestion>("pending_question")[0];
      expect(() =>
        f.engine.answerQuestion(q.id, f.member, {
          style: { answers: ["简洁"] },
        }),
      ).toThrow();
      f.engine.answerQuestion(q.id, f.owner, { style: { answers: ["简洁"] } });
      expect(() =>
        f.engine.answerQuestion(q.id, f.owner, {
          style: { answers: ["重复"] },
        }),
      ).toThrow();
      await until(() => !f.engine.active);
      expect(
        f.engine.store.get<PendingQuestion>("pending_question", q.id).state,
      ).toBe("answered");
    } finally {
      await f.close();
    }
  });
  it("Goal 不经授权不调用，顺序开发审阅并停在待人工采纳", async () => {
    const seen: RuntimeContext[] = [];
    const f = await fixture(async (ctx) => {
      seen.push(ctx);
    });
    try {
      const g = f.goals.create(f.task.id, f.owner, f.config);
      expect(f.goals.create(f.task.id, f.owner, f.config).id).toBe(g.id);
      expect(() => f.goals.start(g.id, f.owner)).toThrow("授权");
      expect(f.engine.store.all("run")).toHaveLength(0);
      f.goals.authorize(g.id, f.owner);
      f.goals.start(g.id, f.owner);
      f.goals.start(g.id, f.owner);
      await until(() => f.goals.get(g.id, f.owner).state !== "running");
      const result = f.goals.get(g.id, f.owner);
      expect(result.reason).toContain("等待人工");
      expect(result.state).toBe("ready");
      expect(result.runIds).toHaveLength(2);
      expect(seen.map((c) => c.role)).toEqual(["develop", "review"]);
      expect(seen[1].input).toContain(result.latestVersionId);
      expect(f.engine.detail(f.task.id).task.adoptedVersionId).toBeUndefined();
      const req = f.engine.store.all<any>("execution_request")[0];
      expect(() => f.collab.confirmRequest(req.id, f.owner)).toThrow();
    } finally {
      await f.close();
    }
  });
  it("达到步骤上限保留未审阅状态；增加限额不清零，需要重新授权", async () => {
    const f = await fixture();
    try {
      const g = f.goals.create(f.task.id, f.owner, {
        ...f.config,
        maxSteps: 1,
      });
      f.goals.authorize(g.id, f.owner);
      f.goals.start(g.id, f.owner);
      await until(() => f.goals.get(g.id, f.owner).state === "exhausted");
      expect(f.goals.get(g.id, f.owner).reason).toContain("仍需审阅");
      f.goals.extend(g.id, f.owner, { maxSteps: 2, maxMinutes: 30 });
      expect(() => f.goals.start(g.id, f.owner)).toThrow("授权");
      f.goals.authorize(g.id, f.owner);
      f.goals.start(g.id, f.owner);
      await until(() => f.goals.get(g.id, f.owner).state === "ready");
      expect(f.goals.get(g.id, f.owner).runIds).toHaveLength(2);
    } finally {
      await f.close();
    }
  });
  it("暂停后续允许当前成果完成；不会偷偷追加审阅", async () => {
    const f = await fixture();
    try {
      const g = f.goals.create(f.task.id, f.owner, f.config);
      f.goals.authorize(g.id, f.owner);
      f.goals.start(g.id, f.owner);
      f.goals.control(g.id, f.owner, "pause");
      await until(() => !f.engine.active);
      expect(f.goals.get(g.id, f.owner).state).toBe("paused");
      expect(f.goals.get(g.id, f.owner).runIds).toHaveLength(1);
      expect(f.engine.detail(f.task.id).versions).toHaveLength(1);
    } finally {
      await f.close();
    }
  });
  it("撤销连接授权阻止晚到成果；技术失败不会重试", async () => {
    const f = await fixture();
    try {
      const g = f.goals.create(f.task.id, f.owner, f.config);
      f.goals.authorize(g.id, f.owner);
      f.goals.start(g.id, f.owner);
      await f.connections.update("agent-connection-codex", f.owner, {
        projectIds: [],
      });
      f.goals.reconcile();
      await until(() => !f.engine.active);
      expect(f.engine.detail(f.task.id).versions).toHaveLength(0);
      expect(f.goals.get(g.id, f.owner).state).toBe("paused");
      expect(f.goals.get(g.id, f.owner).runIds).toHaveLength(1);
    } finally {
      await f.close();
    }
  });
  it("有界 Todo 流程保留实际项目测试与准确审阅版本", async () => {
    const f = await fixture(undefined, "code");
    try {
      const g = f.goals.create(f.task.id, f.owner, {
        ...f.config,
        // Unsupported platforms must pause rather than claim that an unrun
        // test was verified or spend the bounded Goal on automatic revisions.
        allowRevision: hasPlatformCodeSandbox,
      });
      f.goals.authorize(g.id, f.owner);
      f.goals.start(g.id, f.owner);
      await until(() => f.goals.get(g.id, f.owner).state !== "running");
      let detail = f.engine.detail(f.task.id);
      expectPlatformCodeTest(detail.versions[0].test, 'passed', detail.versions[0].hash);
      if (hasPlatformCodeSandbox) {
        expect(f.goals.get(g.id, f.owner).state).toBe("ready");
        expect(f.goals.get(g.id, f.owner).runIds).toHaveLength(2);
      } else {
        const stopped = f.goals.get(g.id, f.owner);
        expect(stopped.state).toBe("paused");
        expect(stopped.reason).toContain("平台验证未通过，未授权自动修订");
        expect(stopped.runIds).toHaveLength(1);
        expect(detail.versions).toHaveLength(1);
        expect(detail.runs.map(run => run.role)).toEqual(["develop"]);
        expect(detail.reviews).toHaveLength(0);
        expect(detail.task.adoptedVersionId).toBeUndefined();
        const version = detail.versions[0];
        expect(version.testHistory!.length).toBeGreaterThanOrEqual(2);
        for (const test of version.testHistory!) expectPlatformCodeTest(test, 'passed', version.hash);
        expect(f.goals.list(f.task.id, f.owner)[0].grants.every(grant => !grant.valid)).toBe(true);
        expect(() => f.goals.start(g.id, f.owner)).toThrow("授权");
        expect(() => f.goals.retryEndedStep(g.id, f.owner)).toThrow("只可在明确结束");
        expect(f.engine.detail(f.task.id).runs).toHaveLength(1);
        // The owner may explicitly request a fixed-version read-only review;
        // its report never changes the unverified platform test into passing.
        const request = f.collab.createRequest(f.task.id, f.owner, {
          requestId: id(),
          role: "review",
          versionId: version.id,
          ...f.config.reviewer,
          allowTests: false,
        });
        expect(f.engine.detail(f.task.id).runs).toHaveLength(1);
        f.collab.confirmRequest(request.id, f.owner);
        await until(() => !f.engine.active);
        detail = f.engine.detail(f.task.id);
        expect(detail.runs).toHaveLength(2);
        expect(detail.runs.filter(run => run.role === "review")[0].state).toBe("succeeded");
        expect(detail.versions).toHaveLength(1);
        expect(detail.versions[0].hash).toBe(version.hash);
        expectPlatformCodeTest(detail.versions[0].test, 'passed', version.hash);
        expect(f.goals.get(g.id, f.owner).state).toBe("paused");
      }
      expect(detail.reviews[0].versionId).toBe(detail.versions[0].id);
    } finally {
      await f.close();
    }
  });
  it("新备份恢复保留计划及 Skill，持续授权与问题失效，目标不自动运行", async () => {
    const f = await fixture();
    let closed = false;
    try {
      const v = f.skills.import(
        f.owner,
        { name: "恢复", files: [{ path: "SKILL.md", content: "保留事实" }] },
        f.project.id,
      );
      f.skills.publish(v.id, f.owner);
      const g = f.goals.create(f.task.id, f.owner, {
        ...f.config,
        skillVersionIds: [v.id],
      });
      f.goals.authorize(g.id, f.owner);
      await f.close();
      closed = true;
      const snap = join(f.root, "backup"),
        target = join(f.root, "restored");
      await backup(f.root, snap);
      await restore(snap, target);
      const store = new Store(join(target, "data"));
      try {
        expect(store.get<WorkGoal>("work_goal", g.id).state).toBe("paused");
        expect(store.all<any>("goal_grant")[0].revokedAt).toBeTruthy();
        expect(store.all("run")).toHaveLength(0);
        expect(store.get<any>("skill_version", v.id).hash).toBe(v.hash);
      } finally {
        store.close();
      }
    } finally {
      if (!closed) await f.close();
    }
  });
});
