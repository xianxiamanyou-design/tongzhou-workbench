import { createMockHostEngine } from './mock-host-engine.js';
import { describe, expect, it } from "vitest";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../apps/server/src/engine.js";
import { Auth } from "../apps/server/src/auth.js";
import { Collab } from "../apps/server/src/collab.js";
import { Engineering } from "../apps/server/src/engineering.js";
import { backup, restore } from "../scripts/backup.js";
import { id } from "../apps/server/src/store.js";
import type { RuntimeContext } from "../apps/worker/src/connectors.js";

const temp = () => mkdtemp(join(tmpdir(), "relay-engineering-"));
async function waitFor(check: () => boolean) {
  const end = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > end) throw Error("等待状态超时");
    await new Promise((r) => setTimeout(r, 10));
  }
}
async function fixture(factory?: () => any) {
  const root = await temp();
  const engine = createMockHostEngine(root, factory);
  const auth = new Auth(engine.store);
  const owner = auth.bootstrap(
    auth.prepareBootstrap()!,
    "工程负责人",
    "test-password",
  );
  const collab = new Collab(engine, auth);
  const engineering = new Engineering(engine, collab);
  const project = collab.createProject(owner.user.id, { name: "工程项目" });
  const invite = collab.createInvite(project.id, owner.user.id);
  const member = collab.acceptInvite(
    invite.token,
    undefined,
    "工程成员",
    "test-password",
  );
  for (const connection of engine.store.all<any>("agent_connection"))
    engine.store.put("agent_connection", {
      ...connection,
      ownerId: owner.user.id,
      state: "enabled",
      health: "ready",
      configVersion: 1,
      projectIds: [...new Set([...(connection.projectIds ?? []), project.id])],
      defaultModel: "simulated-a",
      models: [{ id: "simulated-a", name: "模拟模型 A", supportedReasoningEfforts: ["low", "medium", "high"] }],
    });
  return { root, engine, auth, owner, member, collab, engineering, project };
}
const sections = (suffix = "") => ({
  goal: `做成真实可用的平台${suffix}`,
  constraints: "本地、低成本、人工确认模型调用",
  decisions: "聊天和 AI 工作分开，因为普通交流不应消耗额度",
  openQuestions: "跨设备执行仍待验证",
  workingAgreement: "只使用受控工具；测试证据与 AI 自述分开",
});

describe("工程上下文、固定交接包与会话实验", () => {
  it("成员只能提议、负责人发布；并发旧提议冲突，普通聊天不会自动进入上下文", async () => {
    const f = await fixture();
    try {
      const chat = f.collab.sendMessage(f.project.id, f.member.user.id, {
        clientId: id(),
        text: "这只是普通聊天，不应自动进入 AI",
      });
      const first = f.engineering.propose(f.project.id, f.member.user.id, {
        requestId: id(),
        baseVersionId: null,
        sections: sections(),
        sourceIds: [],
        messageIds: [],
      });
      const stale = f.engineering.propose(f.project.id, f.owner.user.id, {
        requestId: id(),
        baseVersionId: null,
        sections: sections("二"),
        sourceIds: [],
        messageIds: [],
      });
      expect(() =>
        f.engineering.review(first.id, f.member.user.id, {
          action: "publish",
          note: "",
        }),
      ).toThrow();
      const published = f.engineering.review(first.id, f.owner.user.id, {
        action: "publish",
        note: "确认",
      }) as any;
      expect(published.revision).toBe(1);
      expect(f.engineering.contextText(published)).not.toContain(chat.text);
      expect(() =>
        f.engineering.review(stale.id, f.owner.user.id, {
          action: "publish",
          note: "",
        }),
      ).toThrow("正式上下文已变化");
      const overview = f.engineering.overview(f.project.id, f.member.user.id);
      expect(overview.currentContext?.id).toBe(published.id);
      expect(overview.canPublish).toBe(false);
    } finally {
      await f.engine.shutdown();
    }
  });

  it("请求固定旧上下文；发布新版不改写请求，停用旧版会让待确认请求失效", async () => {
    const f = await fixture();
    try {
      const p1 = f.engineering.propose(f.project.id, f.owner.user.id, {
        requestId: id(),
        baseVersionId: null,
        sections: sections("一"),
        sourceIds: [],
        messageIds: [],
      });
      const v1 = f.engineering.review(p1.id, f.owner.user.id, {
        action: "publish",
        note: "",
      }) as any;
      const task = f.engine.createTask(
        {
          title: "固定上下文任务",
          goal: "写稿",
          criteria: "完整",
          developer: "codex",
          reviewer: "hermes",
          kind: "document",
          contextVersionId: v1.id,
          fixedInput: f.engineering.contextText(v1),
        },
        f.project.id,
        f.owner.user.id,
      );
      const request = f.collab.createRequest(task.id, f.member.user.id, {
        requestId: id(),
        role: "develop",
      });
      const frozen = request.input;
      const p2 = f.engineering.propose(f.project.id, f.owner.user.id, {
        requestId: id(),
        baseVersionId: v1.id,
        sections: sections("二"),
        sourceIds: [],
        messageIds: [],
      });
      const v2 = f.engineering.review(p2.id, f.owner.user.id, {
        action: "publish",
        note: "",
      }) as any;
      expect(v2.id).not.toBe(v1.id);
      expect(
        f.engine.store.get<any>("execution_request", request.id).input,
      ).toBe(frozen);
      await f.engineering.retire(v1.id, f.owner.user.id, {
        reason: "约束已经失效",
      });
      expect(
        f.engine.store.get<any>("execution_request", request.id),
      ).toMatchObject({ state: "expired", contextVersionId: v1.id });
      expect(() =>
        f.collab.confirmRequest(request.id, f.owner.user.id),
      ).toThrow("已经关闭");
    } finally {
      await f.engine.shutdown();
    }
  });

  it("从完整成果生成可校验交接包和独立新任务；禁止跨项目引用", async () => {
    const f = await fixture();
    try {
      const task = f.engine.createTask(
        {
          title: "原稿",
          goal: "写原稿",
          criteria: "完整",
          developer: "codex",
          reviewer: "hermes",
          kind: "document",
        },
        f.project.id,
        f.owner.user.id,
      );
      const version = await f.engine.manualVersion(
        task.id,
        "# 固定原稿\n\n内容",
        f.owner.user.id,
      );
      const result = await f.engineering.continueFrom(
        f.project.id,
        f.member.user.id,
        {
          requestId: id(),
          baseVersionId: version.id,
          title: "接续稿",
          goal: "补充结尾",
          criteria: "保留原文",
          completed: "主体完成",
          reasons: "保留结构",
          todos: "补结尾",
          request: "新增一段结语",
          contextVersionId: null,
          developerConnectionId: "agent-connection-codex",
          reviewerConnectionId: "agent-connection-hermes",
          model: "simulated-a",
        },
      );
      expect(result.task.id).not.toBe(task.id);
      expect(result.task.baseVersionId).toBe(version.id);
      expect(result.handoff.hash).toMatch(/^[a-f0-9]{64}$/);
      expect(result.handoff.input).toContain("新增一段结语");
      expect(
        await readFile(
          join(f.root, "artifacts", version.id, "document.md"),
          "utf8",
        ),
      ).toBe("# 固定原稿\n\n内容");
      const other = f.collab.createProject(f.owner.user.id, {
        name: "另一个项目",
      });
      expect(
        f.engineering.continueFrom(other.id, f.owner.user.id, {
          requestId: id(),
          baseVersionId: version.id,
          title: "越界",
          goal: "越界",
          criteria: "越界",
          request: "越界",
          contextVersionId: null,
          developerConnectionId: "agent-connection-codex",
          reviewerConnectionId: "agent-connection-hermes",
        }),
      ).rejects.toThrow("本项目");
    } finally {
      await f.engine.shutdown();
    }
  });

  it("实验任务只在准确父版本上续接同一平台会话，并记录跨进程报告", async () => {
    const seen: RuntimeContext[] = [];
    const f = await fixture(() => ({
      start: async (ctx: RuntimeContext) => {
        seen.push(ctx);
        const sessionId = ctx.resume?.sessionId ?? "platform-session-1";
        ctx.session(sessionId, ctx.resume ? "turn-2" : "turn-1", ctx.model);
        await ctx.tool({
          action: "write",
          path: "document.md",
          content: ctx.resume
            ? "# 第二轮\n\n基于上一轮修订"
            : "# 第一轮\n\n初稿",
        });
        return { output: ctx.resume ? "续接完成" : "首轮完成", stopped: false };
      },
      cancel: async () => {},
      close() {},
    }));
    try {
      const created = f.engineering.createSessionExperiment(
        f.project.id,
        f.owner.user.id,
        {
          requestId: id(),
          agent: "codex",
          connectionId: "agent-connection-codex",
          model: "simulated-a",
          effort: "low",
          title: "Codex 续接",
          goal: "两轮文稿",
          criteria: "留下真实绑定证据",
          kind: "document",
          contextVersionId: null,
        },
      );
      f.engine.start(created.task.id, {
        requestId: id(),
        role: "develop",
        connectionId: "agent-connection-codex",
        model: "simulated-a",
        effort: "low",
      });
      await waitFor(
        () => f.engine.detail(created.task.id).runs[0]?.state === "succeeded",
      );
      const first = f.engine.detail(created.task.id).versions[0];
      expect(() =>
        f.engine.start(created.task.id, {
          requestId: id(),
          role: "revise",
          versionId: id(),
          connectionId: "agent-connection-codex",
          model: "simulated-a",
          effort: "low",
        }),
      ).toThrow();
      f.engine.start(created.task.id, {
        requestId: id(),
        role: "revise",
        versionId: first.id,
        feedback: "补充",
        connectionId: "agent-connection-codex",
        model: "simulated-a",
        effort: "low",
      });
      await waitFor(
        () =>
          f.engine.detail(created.task.id).runs.length === 2 &&
          f.engine.detail(created.task.id).runs[1].state === "succeeded",
      );
      expect(seen[0].resume).toBeUndefined();
      expect(seen.map((ctx) => ctx.effort)).toEqual(["low", "low"]);
      expect(seen[1].resume).toMatchObject({
        sessionId: "platform-session-1",
        lastTurnId: "turn-1",
      });
      const binding = f.engine.store.get<any>(
        "session_binding",
        created.binding.id,
      );
      expect(binding).toMatchObject({
        status: "ready",
        externalSessionId: "platform-session-1",
        externalTurnId: "turn-2",
        effort: "low",
      });
      expect(
        f.engine.store
          .all<any>("session_experiment")
          .some((r) => r.stage === "restart" && r.status === "passed"),
      ).toBe(true);
    } finally {
      await f.engine.shutdown();
    }
  });

  it("实验执行器未报告平台会话时不发布可误认的完整成果", async () => {
    const f = await fixture(() => ({
      start: async (ctx: RuntimeContext) => {
        await ctx.tool({
          action: "write",
          path: "document.md",
          content: "# 缺少会话标识",
        });
        return { output: "执行器错误地省略了会话标识", stopped: false };
      },
      cancel: async () => {},
      close() {},
    }));
    try {
      const created = f.engineering.createSessionExperiment(
        f.project.id,
        f.owner.user.id,
        {
          requestId: id(),
          agent: "codex",
          connectionId: "agent-connection-codex",
          model: "simulated-a",
          title: "缺失会话标识",
          goal: "验证失败关闭",
          criteria: "不发布完整成果",
          kind: "document",
          contextVersionId: null,
        },
      );
      f.engine.start(created.task.id, {
        requestId: id(),
        role: "develop",
        connectionId: "agent-connection-codex",
        model: "simulated-a",
      });
      await waitFor(
        () => f.engine.detail(created.task.id).runs[0]?.state === "failed",
      );
      expect(f.engine.detail(created.task.id).versions).toHaveLength(0);
      expect(
        f.engine.store.get<any>("session_binding", created.binding.id).status,
      ).toBe("failed");
    } finally {
      await f.engine.shutdown();
    }
  });

  it("第 5 版备份保留上下文和交接引用，但恢复后会话绑定必须重新检查", async () => {
    const f = await fixture();
    let bindingId = "";
    try {
      const proposal = f.engineering.propose(f.project.id, f.owner.user.id, {
        requestId: id(),
        baseVersionId: null,
        sections: sections(),
        sourceIds: [],
        messageIds: [],
      });
      const context = f.engineering.review(proposal.id, f.owner.user.id, {
        action: "publish",
        note: "",
      }) as any;
      const created = f.engineering.createSessionExperiment(
        f.project.id,
        f.owner.user.id,
        {
          requestId: id(),
          agent: "codex",
          connectionId: "agent-connection-codex",
          model: "simulated-a",
          title: "恢复检查",
          goal: "检查",
          criteria: "检查",
          kind: "document",
          contextVersionId: context.id,
        },
      );
      bindingId = created.binding.id;
    } finally {
      await f.engine.shutdown();
    }
    const source = join(await temp(), "backup");
    await backup(f.root, source);
    const target = join(await temp(), "restored");
    await restore(source, target);
    const restored = createMockHostEngine(target, undefined);
    expect(restored.store.get<any>("session_binding", bindingId)).toMatchObject(
      { status: "needs_recheck" },
    );
    expect(restored.store.all<any>("context_version")).toHaveLength(1);
    await restored.shutdown();
  });
});
