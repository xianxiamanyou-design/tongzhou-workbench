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

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "relay-personal-workspace-"));
  const engine = createMockHostEngine(root, () => new MockRuntime());
  const auth = new Auth(engine.store);
  const owner = auth.bootstrap(auth.prepareBootstrap()!, "个人负责人", "test-password-123");
  const collab = new Collab(engine, auth);
  const connections = new Connections(engine, collab);
  const discussion = new Discussion(engine, collab, connections, new Engineering(engine, collab));
  const project = collab.createProject(owner.user.id, { name: "我的书稿", visibility: "private" });
  for (const connection of engine.store.all<any>("agent_connection"))
    await connections.check(connection.id, owner.user.id);
  return { root, engine, auth, owner, collab, connections, discussion, project };
}
async function done(engine: Engine, runId: string) {
  const end = Date.now() + 8000;
  while (engine.store.get<any>("run", runId).state !== "succeeded") {
    if (Date.now() > end) throw Error("模拟回答未结束");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("独思间项目转换与个人默认 AI", () => {
  it("个人聊天按默认 AI 回答，@另一入口只影响本次；普通笔记不调用模型", async () => {
    const f = await setup();
    try {
      const actor = f.owner.user.id;
      const peer = f.auth.registerInvited("旁观者", "test-password-123");
      expect(() => f.collab.project(f.project.id, peer.id)).toThrow();
      f.discussion.setPreference(f.project.id, actor, { connectionId: "agent-connection-codex", model: "simulated-a", effort: "low" });
      f.collab.sendMessage(f.project.id, actor, { clientId: id(), text: "只是记下一条想法" });
      expect(f.engine.store.all("run")).toHaveLength(0);
      const firstId = id();
      const first = f.discussion.personalChat(f.project.id, actor, { clientId: firstId, text: "先讨论这条想法" });
      expect(first.run).toBeDefined();
      await done(f.engine, first.run!.id);
      const again = f.discussion.personalChat(f.project.id, actor, { clientId: firstId, text: "先讨论这条想法" });
      expect(again.request.id).toBe(first.request.id);
      expect(f.engine.store.all("run")).toHaveLength(1);
      const second = f.discussion.personalChat(f.project.id, actor, {
        clientId: id(), text: "@我的 Mac hermes 也来回答", connectionId: "agent-connection-hermes", model: "simulated-b",
      });
      await done(f.engine, second.run!.id);
      expect(second.request.input).toContain("先讨论这条想法");
      expect(second.request.input).toContain("模拟回答");
      expect(second.request.input).not.toContain("只能使用本次提供的内容");
      expect(second.request.connectionId).toBe("agent-connection-hermes");
      expect(f.discussion.preference(f.project.id, actor)?.connectionId).toBe("agent-connection-codex");
      const third = f.discussion.personalChat(f.project.id, actor, { clientId: id(), text: "继续和默认 AI 讨论" });
      expect(third.request.connectionId).toBe("agent-connection-codex");
      await done(f.engine, third.run!.id);
      const entries = f.discussion.list(f.project.id, actor).items;
      expect(entries.filter((entry) => entry.kind === "message")).toHaveLength(4);
      expect(entries.filter((entry) => entry.kind === "question")).toHaveLength(0);
      expect(entries.filter((entry) => entry.kind === "answer")).toHaveLength(3);
      expect(entries.find((entry) => entry.objectId === first.message.id)?.requests?.[0].runState).toBe("succeeded");
      expect(() => f.discussion.personalChat(f.project.id, peer.id, { clientId: id(), text: "越权", connectionId: "agent-connection-codex", model: "simulated-a" })).toThrow();
    } finally { await f.engine.shutdown(); }
  });

  it("单人转协作再转单人，成员与邀请受控，历史与备份仍对应原项目", async () => {
    const f = await setup();
    try {
      const owner = f.owner.user.id;
      const note = f.collab.sendMessage(f.project.id, owner, { clientId: id(), text: "原本私人的想法" });
      f.discussion.setPreference(f.project.id, owner, { connectionId: "agent-connection-codex", model: "simulated-a" });
      const shared = f.collab.shareProject(f.project.id, owner);
      expect(shared.id).toBe(f.project.id);
      expect(shared.visibility).toBe("shared");
      expect(f.discussion.list(f.project.id, owner).items.some((item) => item.objectId === note.id)).toBe(true);
      const invited = f.collab.createInvite(f.project.id, owner);
      const member = f.collab.acceptInvite(invited.token, undefined, "新队友", "test-password-123").user;
      expect(() => f.collab.privatizeProject(f.project.id, owner)).toThrow("其他成员");
      await f.collab.removeMember(f.project.id, member.id, owner);
      const unused = f.collab.createInvite(f.project.id, owner);
      const privateAgain = f.collab.privatizeProject(f.project.id, owner);
      expect(privateAgain.visibility).toBe("private");
      expect(() => f.collab.project(f.project.id, member.id)).toThrow();
      expect(() => f.collab.invitePreview(unused.token)).toThrow();
      expect(f.collab.messages(f.project.id, owner)[0].id).toBe(note.id);
      expect(f.engine.store.all<any>("project_transition").map((item) => item.to)).toEqual(["shared", "private"]);
      await f.engine.shutdown();
      const copy = join(await mkdtemp(join(tmpdir(), "relay-personal-backup-")), "backup");
      await backup(f.root, copy);
      const restored = join(await mkdtemp(join(tmpdir(), "relay-personal-restored-")), "data");
      await restore(copy, restored);
      const next = createMockHostEngine(restored, () => { throw Error("恢复不应调用 AI"); });
      try {
        expect(next.store.get<any>("project", f.project.id).visibility).toBe("private");
        expect(next.store.get<any>("message", note.id).text).toBe("原本私人的想法");
        expect(next.store.get<any>("personal_chat_preference", `${f.project.id}:${owner}`).model).toBe("simulated-a");
      } finally { await next.shutdown(); }
    } finally { try { await f.engine.shutdown(); } catch { /* already closed */ } }
  });

  it("状态待核实的运行阻止转换；转换使旧待确认请求失效", async () => {
    const f = await setup();
    try {
      const actor = f.owner.user.id;
      const prepared = f.discussion.create(f.project.id, actor, {
        clientId: id(), question: "讨论下一步", targets: [{ connectionId: "agent-connection-codex", model: "simulated-a" }],
      });
      const request = prepared.requests[0];
      f.engine.store.put("run", { id: id(), taskId: prepared.task.id, state: "unknown" });
      expect(() => f.collab.shareProject(f.project.id, actor)).toThrow("状态待核实");
      expect(f.collab.project(f.project.id, actor).visibility).toBe("private");
      const uncertain = f.engine.store.all<any>("run").find((item) => item.taskId === prepared.task.id)!;
      f.engine.store.put("run", { ...uncertain, state: "failed" });
      f.collab.shareProject(f.project.id, actor);
      expect(f.engine.store.get<any>("execution_request", request.id).state).toBe("expired");
      expect(f.engine.store.get<any>("execution_request", request.id).closeReason).toContain("转为共享");
    } finally { await f.engine.shutdown(); }
  });
});
