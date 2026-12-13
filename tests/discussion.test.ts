import { createMockHostEngine } from './mock-host-engine.js';
import { describe, expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../apps/server/src/engine.js";
import { Auth } from "../apps/server/src/auth.js";
import { Collab } from "../apps/server/src/collab.js";
import { Connections } from "../apps/server/src/connections.js";
import { Engineering } from "../apps/server/src/engineering.js";
import { Discussion } from "../apps/server/src/discussion.js";
import { MockRuntime } from "../apps/worker/src/mock.js";
import { id } from "../apps/server/src/store.js";
import { backup, restore } from "../scripts/backup.js";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "relay-discussion-"));
  const engine = createMockHostEngine(root, () => new MockRuntime());
  const auth = new Auth(engine.store);
  const owner = auth.bootstrap(
    auth.prepareBootstrap()!,
    "协作负责人",
    "test-password-123",
  );
  const collab = new Collab(engine, auth);
  const connections = new Connections(engine, collab);
  const engineering = new Engineering(engine, collab);
  const discussion = new Discussion(engine, collab, connections, engineering);
  const project = collab.createProject(owner.user.id, { name: "多 AI 讨论" });
  const invite = collab.createInvite(project.id, owner.user.id);
  const member = collab.acceptInvite(
    invite.token,
    undefined,
    "协作队友",
    "test-password-123",
  );
  for (const connection of engine.store.all<any>("agent_connection")) {
    await connections.check(connection.id, owner.user.id);
    await connections.update(connection.id, owner.user.id, {
      projectIds: [...connection.projectIds, project.id],
    });
  }
  const targets = [
    { connectionId: "agent-connection-codex", model: "simulated-a" },
    { connectionId: "agent-connection-hermes", model: "simulated-b" },
  ];
  return {
    root,
    engine,
    auth,
    owner,
    member,
    collab,
    discussion,
    project,
    targets,
  };
}
async function waitFor(fn: () => boolean) {
  const end = Date.now() + 6000;
  while (!fn()) {
    if (Date.now() > end) throw Error("模拟问答未结束");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("多人、多 AI 问答与项目会话", () => {
  it("共享聊天 @AI 使用连接默认模型，等待所有者确认，重试不重复调用", async () => {
    const f = await fixture();
    try {
      const clientId = id();
      const text = `@${f.engine.store.get<any>("agent_connection", f.targets[0].connectionId).name} 请帮我们梳理下一步`;
      const created = f.discussion.sharedMention(f.project.id, f.member.user.id, {
        clientId, text, connectionIds: [f.targets[0].connectionId],
      });
      expect(created.requests).toHaveLength(1);
      expect(created.requests[0].state).toBe("pending");
      expect(created.requests[0].modelAtRequest).toBe("simulated-a");
      expect(created.requests[0].effortAtRequest).toBeUndefined();
      expect(f.engine.store.all("run")).toHaveLength(0);
      const again = f.discussion.sharedMention(f.project.id, f.member.user.id, {
        clientId, text, connectionIds: [f.targets[0].connectionId],
      });
      expect(again.message.id).toBe(created.message.id);
      expect(again.requests[0].id).toBe(created.requests[0].id);
      expect(f.engine.store.all("run")).toHaveLength(0);
      expect(() => f.collab.confirmRequest(created.requests[0].id, f.member.user.id)).toThrow();
      const run = f.collab.confirmRequest(created.requests[0].id, f.owner.user.id);
      await waitFor(() => f.engine.store.get<any>("run", run.id).state === "succeeded");
      expect(f.discussion.list(f.project.id, f.member.user.id).items.find((item) => item.objectId === created.message.id)?.requests?.[0].runState).toBe("succeeded");
      expect(f.engine.store.all("run")).toHaveLength(1);
    } finally { await f.engine.shutdown(); }
  });
  it("共享 @ 只接受已授权且在正文准确出现的 AI；普通消息不生成请求", async () => {
    const f = await fixture();
    try {
      const hermes = f.engine.store.get<any>("agent_connection", f.targets[1].connectionId);
      f.engine.store.put("agent_connection", { ...hermes, defaultModel: "simulated-b" });
      const text = `@${f.engine.store.get<any>("agent_connection", f.targets[0].connectionId).name} 和 @${hermes.name} 都看看`;
      const created = f.discussion.sharedMention(f.project.id, f.member.user.id, {
        clientId: id(), text, connectionIds: f.targets.map((target) => target.connectionId),
      });
      expect(created.requests).toHaveLength(2);
      expect(created.requests.map((request) => request.modelAtRequest)).toEqual(["simulated-a", "simulated-b"]);
      expect(created.requests[0].input).toBe(created.requests[1].input);
      expect(f.engine.store.all("run")).toHaveLength(0);
      f.collab.sendMessage(f.project.id, f.member.user.id, { clientId: id(), text: "普通聊天" });
      expect(f.engine.store.all("execution_request")).toHaveLength(2);
      expect(() => f.discussion.sharedMention(f.project.id, f.member.user.id, {
        clientId: id(), text: "不带提及", connectionIds: [f.targets[0].connectionId],
      })).toThrow("@AI");
      expect(() => f.discussion.sharedMention(f.project.id, f.member.user.id, {
        clientId: id(), text: `@${hermes.name}X 不是准确昵称`, connectionIds: [f.targets[1].connectionId],
      })).toThrow("@AI");
      expect(() => f.discussion.sharedMention(f.project.id, f.member.user.id, {
        clientId: id(), text, connectionIds: [f.targets[0].connectionId, f.targets[0].connectionId],
      })).toThrow("重复");
      const personal = f.collab.createProject(f.owner.user.id, { name: "不共享的项目", visibility: "private" });
      expect(() => f.discussion.sharedMention(personal.id, f.member.user.id, {
        clientId: id(), text, connectionIds: [f.targets[0].connectionId],
      })).toThrow();
      expect(f.engine.store.all("message")).toHaveLength(2);
    } finally { await f.engine.shutdown(); }
  });
  it("问答接收方的思考强度须来自该连接的模型目录", async () => {
    const f = await fixture();
    try {
      const input = { clientId: id(), question: "测试强度", targets: [{ ...f.targets[0], effort: "high" }] };
      const created = f.discussion.create(f.project.id, f.member.user.id, input);
      expect(created.requests[0].effortAtRequest).toBe("high");
      expect(created.requests[0].data.effort).toBe("high");
      expect(() => f.discussion.create(f.project.id, f.member.user.id, {
        clientId: id(), question: "错误强度", targets: [{ ...f.targets[0], effort: "max" }],
      })).toThrow("思考强度");
    } finally { await f.engine.shutdown(); }
  });
  it("两个 AI 分别确认、共用固定输入，回答发布后可引用搜索；普通消息不调用模型", async () => {
    const f = await fixture();
    try {
      const first = f.collab.sendMessage(f.project.id, f.member.user.id, {
        clientId: id(),
        text: "保留项目讨论的原意",
      });
      const input = {
        clientId: id(),
        question: "这句话有哪些不确定之处？",
        targets: f.targets,
        messageIds: [first.id],
      };
      const preview = f.discussion.preview(
        f.project.id,
        f.member.user.id,
        input,
      );
      expect(preview.input).toContain(first.text);
      expect(f.engine.store.all("run")).toHaveLength(0);
      const question = f.discussion.create(
        f.project.id,
        f.member.user.id,
        input,
      );
      expect(question.requests).toHaveLength(2);
      expect(
        f.discussion.create(f.project.id, f.member.user.id, input).task.id,
      ).toBe(question.task.id);
      expect(f.engine.store.all("run")).toHaveLength(0);
      expect(() =>
        f.collab.createRequest(question.task.id, f.member.user.id, {
          requestId: id(),
          role: "answer",
          connectionId: f.targets[0].connectionId,
          model: f.targets[0].model,
          useSkill: false,
        }),
      ).toThrow();
      const run1 = f.collab.confirmRequest(
        question.requests[0].id,
        f.owner.user.id,
      );
      await waitFor(
        () => f.engine.store.get<any>("run", run1.id).state === "succeeded",
      );
      const answer1 = f.engine.store.all<any>("discussion_answer")[0];
      expect(answer1.text).toContain("模拟回答");
      f.collab.sendMessage(f.project.id, f.member.user.id, {
        clientId: id(),
        text: "晚到的新讨论不得进入旧请求",
      });
      expect(question.requests[1].input).toBe(question.requests[0].input);
      expect(question.requests[1].input).not.toContain("晚到的新讨论");
      const run2 = f.collab.confirmRequest(
        question.requests[1].id,
        f.owner.user.id,
      );
      await waitFor(
        () => f.engine.store.get<any>("run", run2.id).state === "succeeded",
      );
      const entries = f.discussion.list(f.project.id, f.member.user.id).items;
      const answerEntry = entries.find(
        (entry) => entry.kind === "answer" && entry.objectId === answer1.id,
      )!;
      const reply = f.collab.sendMessage(f.project.id, f.member.user.id, {
        clientId: id(),
        text: "我想继续讨论这个答案",
        replyToEntryId: answerEntry.id,
      });
      expect(
        f.discussion
          .list(f.project.id, f.member.user.id)
          .items.find((entry) => entry.objectId === reply.id)?.reply?.author,
      ).toBe(answer1.connectionName);
      expect(
        f.discussion.search(f.project.id, f.member.user.id, "模拟回答").items,
      ).toHaveLength(2);
      expect(f.engine.store.all("run")).toHaveLength(2);
    } finally {
      await f.engine.shutdown();
    }
  });

  it("越权引用和搜索被拒绝；问答工具被禁止且失败不发布回答", async () => {
    const f = await fixture();
    try {
      const privateProject = f.collab.createProject(f.owner.user.id, {
        name: "私人对照",
      });
      const other = f.collab.sendMessage(privateProject.id, f.owner.user.id, {
        clientId: id(),
        text: "私人消息",
      });
      const foreignEntry = f.engine.store.timeline(privateProject.id)[0];
      expect(() =>
        f.collab.sendMessage(f.project.id, f.member.user.id, {
          clientId: id(),
          text: "越权引用",
          replyToEntryId: foreignEntry.id,
        }),
      ).toThrow();
      expect(() =>
        f.discussion.search(privateProject.id, f.member.user.id, "私人"),
      ).toThrow();
      expect(() =>
        f.discussion.create(f.project.id, f.member.user.id, {
          clientId: id(),
          question: "越权读取？",
          targets: [f.targets[0]],
          messageIds: [other.id],
        }),
      ).toThrow();
      f.engine.factory = () => ({
        start: async (ctx) => {
          await expect(
            ctx.tool({ action: "read", path: "document.md" }),
          ).rejects.toThrow("禁止使用工具");
          ctx.session("SIMULATED-TOOL-DENIAL", undefined, ctx.model);
          return { output: "", stopped: false };
        },
        cancel: async () => {},
        close: () => {},
      });
      const question = f.discussion.create(f.project.id, f.member.user.id, {
        clientId: id(),
        question: "试问",
        targets: [f.targets[0]],
      });
      const run = f.collab.confirmRequest(
        question.requests[0].id,
        f.owner.user.id,
      );
      await waitFor(
        () => f.engine.store.get<any>("run", run.id).state === "failed",
      );
      expect(f.engine.store.all("discussion_answer")).toHaveLength(0);
    } finally {
      await f.engine.shutdown();
    }
  });

  it("升级前后的历史项目和新问答引用可备份恢复", async () => {
    const f = await fixture();
    try {
      const message = f.collab.sendMessage(f.project.id, f.owner.user.id, {
        clientId: id(),
        text: "需要备份的讨论",
      });
      const question = f.discussion.create(f.project.id, f.owner.user.id, {
        clientId: id(),
        question: "备份后还在吗？",
        targets: [f.targets[0]],
        messageIds: [message.id],
      });
      expect(
        f.discussion
          .list(f.project.id, f.owner.user.id)
          .items.map((item) => item.objectId),
      ).toContain(question.task.id);
      await f.engine.shutdown();
      const backupPath = join(
        await mkdtemp(join(tmpdir(), "relay-discussion-backup-")),
        "copy",
      );
      await backup(f.root, backupPath);
      const restoredPath = join(
        await mkdtemp(join(tmpdir(), "relay-discussion-restore-")),
        "copy",
      );
      await restore(backupPath, restoredPath);
      const restored = createMockHostEngine(restoredPath, () => new MockRuntime());
      expect(
        restored.store.timeline(f.project.id).map((item) => item.objectId),
      ).toContain(message.id);
      expect(
        restored.store.get<any>("task", question.task.id).fixedInput,
      ).toContain(message.text);
      await restored.shutdown();
    } catch (error) {
      throw error;
    }
  });
});
