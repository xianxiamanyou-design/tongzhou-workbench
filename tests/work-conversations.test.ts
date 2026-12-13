import { createMockHostEngine } from './mock-host-engine.js';
import { describe, expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../apps/server/src/engine.js";
import { Auth } from "../apps/server/src/auth.js";
import { Collab } from "../apps/server/src/collab.js";
import { Connections } from "../apps/server/src/connections.js";
import { WorkConversations } from "../apps/server/src/work-conversations.js";
import { TaskManager } from "../apps/server/src/task-management.js";
import { createApp } from "../apps/server/src/app.js";
import { MockRuntime } from "../apps/worker/src/mock.js";
import { Skills } from "../apps/server/src/skills.js";
import { Store, id } from "../apps/server/src/store.js";
import { backup, restore } from "../scripts/backup.js";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "relay-work-chat-")),
    engine = createMockHostEngine(root, () => new MockRuntime()),
    auth = new Auth(engine.store);
  const owner = auth.bootstrap(
      auth.prepareBootstrap()!,
      "项目负责人",
      "test-password",
    ),
    collab = new Collab(engine, auth),
    connections = new Connections(engine, collab);
  const p = collab.createProject(owner.user.id, { name: "工作对话" }),
    member = collab.acceptInvite(
      collab.createInvite(p.id, owner.user.id).token,
      undefined,
      "同组成员",
      "test-password",
    );
  for (const c of engine.store.all<any>("agent_connection")) {
    await connections.check(c.id, owner.user.id);
    await connections.update(c.id, owner.user.id, {
      projectIds: [...c.projectIds, p.id],
    });
  }
  const work = new WorkConversations(collab, connections),
    app = await createApp(engine);
  const call = (url: string, user: {token?: string; csrf?: string} = owner, body?: any) =>
    app.inject({
      url,
      method: body === undefined ? "GET" : "POST",
      headers: {
        host: "127.0.0.1:4317",
        cookie: `relay_session=${user.token}`,
        "x-relay-csrf": user.csrf,
      },
      payload: body,
    });
  const create = () =>
    work.create(p.id, owner.user.id, {
      clientId: id(),
      title: "协作写作",
      kind: "document",
    });
  const grant = () =>
    work.updateAccess(p.id, owner.user.id, {
      revision: work.access(p.id, owner.user.id).revision,
      writerIds: [member.user.id],
    });
  const input = () => ({
    clientId: id(),
    text: "只说明普通聊天不调用 AI",
    mode: "execute",
    selection: { connectionId: "agent-connection-codex", model: "simulated-a" },
  });
  const close = async () => {
    await app.close();
    await engine.shutdown();
  };
  return {
    root,
    engine,
    auth,
    collab,
    connections,
    p,
    owner,
    member,
    work,
    app,
    call,
    create,
    grant,
    input,
    close,
  };
}
it("子对话管理：权限、并发、归档恢复、回收站与个人置顶", async()=>{
  const f=await fixture();
  try {
    const c=await f.create(), manager=new TaskManager(f.collab);
    expect(()=>manager.update(c.taskId,f.member.user.id,{revision:0,action:"delete"})).toThrow("仅创建者");
    manager.update(c.taskId,f.member.user.id,{revision:0,action:"pin"});
    expect(manager.list(f.member.user.id).find(s=>s.taskId===c.taskId)?.preference.pinned).toBe(true);
    expect(manager.list(f.owner.user.id).find(s=>s.taskId===c.taskId)?.preference.pinned).toBe(false);
    manager.update(c.taskId,f.owner.user.id,{revision:0,action:"rename",title:"重命名对话"});
    expect(f.work.detail(c.id,f.owner.user.id).conversation.title).toBe("重命名对话");
    expect(()=>manager.update(c.taskId,f.owner.user.id,{revision:0,action:"archive"})).toThrow("已变化");
    manager.update(c.taskId,f.owner.user.id,{revision:1,action:"archive"});
    expect(manager.state(c.taskId).archived).toBe(true);
    manager.update(c.taskId,f.owner.user.id,{revision:2,action:"unarchive"});
    const turn=f.work.prepare(c.id,f.owner.user.id,f.input());
    manager.update(c.taskId,f.owner.user.id,{revision:3,action:"delete"});
    expect(f.engine.store.get<any>("execution_request",turn.requestId).state).toBe("cancelled");
    expect(()=>f.work.detail(c.id,f.owner.user.id)).toThrow("回收站");
    expect(()=>f.work.prepare(c.id,f.owner.user.id,f.input())).toThrow("回收站");
    manager.update(c.taskId,f.owner.user.id,{revision:4,action:"restore"});
    expect(f.work.detail(c.id,f.owner.user.id).conversation.title).toBe("重命名对话");
    expect(f.engine.store.get<any>("execution_request",turn.requestId).state).toBe("cancelled");
    f.engine.store.put("run",{id:id(),taskId:c.taskId,state:"unknown"});
    expect(()=>manager.update(c.taskId,f.owner.user.id,{revision:5,action:"delete"})).toThrow("待核实");
    const forbidden=await f.call(`/api/tasks/${c.taskId}/manage`,f.member,{revision:5,action:"delete"});
    expect(forbidden.statusCode).toBe(403);
    await f.collab.removeMember(f.p.id,f.member.user.id,f.owner.user.id);
    expect(manager.list(f.member.user.id).some(s=>s.taskId===c.taskId)).toBe(false);
    expect(()=>manager.update(c.taskId,f.member.user.id,{revision:5,action:"pin"})).toThrow();
  } finally { await f.close(); }
});

async function settled(
  f: Awaited<ReturnType<typeof fixture>>,
  requestId: string,
) {
  const r = f.collab.confirmRequest(requestId, f.owner.user.id);
  for (let i = 0; i < 200; i++) {
    if (
      ["succeeded", "failed", "stopped"].includes(
        f.engine.store.get<any>("run", r.id).state,
      )
    )
      return f.engine.store.get<any>("run", r.id);
    await new Promise((r) => setTimeout(r, 20));
  }
  throw Error("模拟超时");
}

describe("AI 工作对话、成员权限和主动引用（模拟连接器）", () => {
  it("工作创建去重并拒绝换正文复用标识；过期请求自动关闭但不自动执行", async () => {
    const f = await fixture();
    try {
      const body = { clientId: id(), title: "固定工作", kind: "document" };
      const c = await f.work.create(f.p.id, f.owner.user.id, body);
      expect((await f.work.create(f.p.id, f.owner.user.id, body)).id).toBe(
        c.id,
      );
      await expect(
        f.work.create(f.p.id, f.owner.user.id, { ...body, title: "被替换" }),
      ).rejects.toThrow(/不同/);
      const t = f.work.prepare(c.id, f.owner.user.id, f.input());
      const r = f.engine.store.get<any>("execution_request", t.requestId);
      f.engine.store.put("execution_request", {
        ...r,
        expiresAt: "2000-01-01T00:00:00Z",
      });
      expect(f.work.detail(c.id, f.owner.user.id).turns[0].request.state).toBe(
        "expired",
      );
      const next = f.work.prepare(c.id, f.owner.user.id, f.input());
      expect(next.requestId).not.toBe(t.requestId);
      expect(f.engine.store.all("run")).toHaveLength(0);
    } finally {
      await f.close();
    }
  });
  it("撤销在途工作发言权会终止工具与晚到发布，重新授权也不恢复该运行", async () => {
    const f = await fixture();
    try {
      await f.grant();
      const c = await f.create(),
        t = f.work.prepare(c.id, f.member.user.id, f.input());
      const run = f.collab.confirmRequest(t.requestId, f.owner.user.id);
      await f.work.updateAccess(f.p.id, f.owner.user.id, {
        revision: 1,
        writerIds: [],
      });
      expect(f.engine.publishAllowed!(run)).toBe(false);
      await f.grant();
      expect(f.engine.publishAllowed!(run)).toBe(false);
      for (let i = 0; i < 100 && f.engine.active; i++)
        await new Promise((r) => setTimeout(r, 15));
      expect(f.engine.detail(c.taskId).versions).toHaveLength(0);
      expect(f.engine.store.get<any>("run", run.id).publicationRevoked).toBe(
        true,
      );
    } finally {
      await f.close();
    }
  });
  it("默认仅负责人能发工作消息；成员仍可普通聊天，授权不会直接调用 AI", async () => {
    const f = await fixture();
    try {
      const c = await f.create();
      expect(f.work.access(f.p.id, f.member.user.id).canWrite).toBe(false);
      expect(() => f.work.prepare(c.id, f.member.user.id, f.input())).toThrow(
        /负责人/,
      );
      expect(
        (await f.call(`/api/work-conversations/${c.id}`, f.member as any))
          .statusCode,
      ).toBe(200);
      const m = f.collab.sendMessage(f.p.id, f.member.user.id, {
        clientId: id(),
        text: "普通交流",
      });
      expect(m.text).toBe("普通交流");
      await f.grant();
      const t = f.work.prepare(c.id, f.member.user.id, f.input());
      expect(f.work.detail(c.id, f.member.user.id).turns).toHaveLength(1);
      expect(f.engine.store.all("run")).toHaveLength(0);
      expect(() =>
        f.collab.confirmRequest(t.requestId, f.member.user.id),
      ).toThrow();
      expect((await settled(f, t.requestId)).state).toBe("succeeded");
    } finally {
      await f.close();
    }
  });
  it("撤销发言权关闭待执行请求，直接请求、预览和启动也不能绕过", async () => {
    const f = await fixture();
    try {
      await f.grant();
      const c = await f.create(),
        t = f.work.prepare(c.id, f.member.user.id, f.input());
      await f.work.updateAccess(f.p.id, f.owner.user.id, {
        revision: 1,
        writerIds: [],
      });
      expect(
        f.engine.store.get<any>("execution_request", t.requestId).state,
      ).toBe("cancelled");
      expect(() =>
        f.collab.confirmRequest(t.requestId, f.owner.user.id),
      ).toThrow();
      const body = f.engine.store.get<any>(
        "execution_request",
        t.requestId,
      ).data;
      expect(
        (await f.call(`/api/tasks/${c.taskId}/preview`, f.member as any, body))
          .statusCode,
      ).toBe(403);
      expect(
        (
          await f.call(`/api/tasks/${c.taskId}/requests`, f.member as any, {
            ...body,
            requestId: id(),
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (await f.call(`/api/tasks/${c.taskId}/runs`, f.owner, body)).statusCode,
      ).toBe(400);
      expect(f.engine.store.all("run")).toHaveLength(0);
    } finally {
      await f.close();
    }
  });
  it("移除再加入不会复活旧发言授权；被移除的账号不能读取工作及成员信息", async () => {
    const f = await fixture();
    try {
      await f.grant();
      const c = await f.create();
      await f.collab.removeMember(f.p.id, f.member.user.id, f.owner.user.id);
      for (const url of [
        `/api/work-conversations/${c.id}`,
        `/api/projects/${f.p.id}/work-access`,
        `/api/projects/${f.p.id}/work-models`,
      ])
        expect((await f.call(url, f.member as any)).statusCode).toBe(404);
      f.collab.acceptInvite(
        f.collab.createInvite(f.p.id, f.owner.user.id).token,
        f.member.user.id,
      );
      expect(f.work.access(f.p.id, f.member.user.id).canWrite).toBe(false);
    } finally {
      await f.close();
    }
  });
  it("项目默认模型仅负责人可改；固定请求不随默认值变化，过期设置拒绝", async () => {
    const f = await fixture();
    try {
      const c = await f.create(),
        a = f.input().selection;
      await f.work.updateAccess(f.p.id, f.owner.user.id, {
        revision: 0,
        defaultSelection: a,
      });
      const t = f.work.prepare(c.id, f.owner.user.id, f.input());
      await f.work.updateAccess(f.p.id, f.owner.user.id, {
        revision: 1,
        defaultSelection: {
          connectionId: "agent-connection-hermes",
          model: "simulated-b",
        },
      });
      expect(
        f.engine.store.get<any>("execution_request", t.requestId)
          .modelAtRequest,
      ).toBe("simulated-a");
      await expect(
        f.work.updateAccess(f.p.id, f.owner.user.id, {
          revision: 1,
          writerIds: [],
        }),
      ).rejects.toThrow(/更新/);
      await expect(
        f.work.updateAccess(f.p.id, f.member.user.id, {
          revision: 2,
          defaultSelection: a,
        }),
      ).rejects.toThrow();
      expect(f.engine.store.all("run")).toHaveLength(0);
    } finally {
      await f.close();
    }
  });
  it("按所有者与 Agent/API 分组，排序稳定可保存且不泄露认证或精确额度", async () => {
    const f = await fixture();
    try {
      const c = f.engine.store.get<any>(
        "agent_connection",
        "agent-connection-codex",
      );
      f.engine.store.put("agent_connection", {
        ...c,
        id: id(),
        ownerId: f.member.user.id,
        name: "队友 Agent",
        deviceId: "peer-mac",
        secret: "do-not-leak",
        quotaGroup: "private-quota",
        apiConfig: { keyRef: "do-not-leak" },
      });
      f.engine.store.put("agent_connection", {
        ...c,
        id: id(),
        ownerId: f.member.user.id,
        agent: "model-api",
        name: "队友 API",
        apiConfig: { keyRef: "do-not-leak" },
      });
      const cat = f.work.catalog(f.p.id, f.owner.user.id);
      expect(cat.groups.map((g) => g.label)).toEqual([
        "我的 Agent",
        "同组成员的 Agent",
        "同组成员的 API",
      ]);
      expect(JSON.stringify(cat)).not.toMatch(
        /do-not-leak|private-quota|keyRef/,
      );
      expect(cat.groups[1].options[0]).toMatchObject({
        ownerName: "同组成员", deviceId: "peer-mac",
      });
      const keys = cat.groups
        .flatMap((g) => g.options.map((o) => o.key))
        .reverse();
      f.work.setOrder(f.p.id, f.owner.user.id, {
        revision: 0,
        mode: "custom",
        keys,
      });
      expect(
        f.work.catalog(f.p.id, f.owner.user.id).groups[0].options[0]
          .connectionId,
      ).toBe("agent-connection-hermes");
      expect(f.work.catalog(f.p.id, f.member.user.id).order.mode).toBe("added");
      expect(() =>
        f.work.setOrder(f.p.id, f.owner.user.id, {
          revision: 1,
          mode: "custom",
          keys: ["unknown"],
        }),
      ).toThrow();
    } finally {
      await f.close();
    }
  });
  it("消息重试幂等，忙碌请求不排队；只读计划与后续修订绑定正确版本", async () => {
    const f = await fixture();
    try {
      const c = await f.create(),
        data = { ...f.input(), mode: "plan" },
        a = f.work.prepare(c.id, f.owner.user.id, data);
      expect(f.work.prepare(c.id, f.owner.user.id, data).id).toBe(a.id);
      expect(() =>
        f.work.prepare(c.id, f.owner.user.id, { ...data, text: "变化" }),
      ).toThrow(/不同/);
      expect(() => f.work.prepare(c.id, f.owner.user.id, f.input())).toThrow(
        /当前/,
      );
      expect((await settled(f, a.requestId)).state).toBe("succeeded");
      expect(f.engine.detail(c.taskId).versions).toHaveLength(0);
      expect(f.work.detail(c.id, f.owner.user.id).plans).toHaveLength(1);
      const b = f.work.prepare(c.id, f.owner.user.id, f.input());
      expect(
        f.engine.store.get<any>("execution_request", b.requestId).input,
      ).toContain("【模拟计划】");
      expect((await settled(f, b.requestId)).state).toBe("succeeded");
      const v = f.engine.detail(c.taskId).versions[0];
      expect(() => f.work.prepare(c.id, f.owner.user.id, f.input())).toThrow(
        /成果已变化/,
      );
      const next = f.work.prepare(c.id, f.owner.user.id, {
        ...f.input(),
        versionId: v.id,
      });
      expect(
        f.engine.store.get<any>("execution_request", next.requestId).role,
      ).toBe("revise");
    } finally {
      await f.close();
    }
  });
  it("Skill 固定已发布版本，新版本不静默替换，共享工作拒绝私人 Skill", async () => {
    const f = await fixture();
    try {
      const skills = new Skills(f.collab),
        c = await f.create(),
        raw = {
          name: "事实规则",
          files: [{ path: "SKILL.md", content: "不要夸大平台能力。" }],
        };
      const s = skills.import(f.owner.user.id, raw, f.p.id);
      skills.publish(s.id, f.owner.user.id);
      const t = f.work.prepare(c.id, f.owner.user.id, {
        ...f.input(),
        skillVersionIds: [s.id],
      });
      skills.import(
        f.owner.user.id,
        {
          ...raw,
          baseVersionId: s.id,
          files: [{ path: "SKILL.md", content: "新版规则。" }],
        },
        f.p.id,
        s.skillId,
      );
      expect(
        f.engine.store.get<any>("execution_request", t.requestId).input,
      ).toContain("不要夸大平台能力");
      expect((await settled(f, t.requestId)).state).toBe("succeeded");
      const privateSkill = skills.import(f.owner.user.id, raw),
        v = f.engine.detail(c.taskId).versions[0];
      expect(() =>
        f.work.prepare(c.id, f.owner.user.id, {
          ...f.input(),
          versionId: v.id,
          skillVersionIds: [privateSkill.id],
        }),
      ).toThrow(/私人/);
    } finally {
      await f.close();
    }
  });
  it("聊天到工作、工作到另一聊天的引用要明确预览；不调用模型且复制幂等", async () => {
    const f = await fixture();
    try {
      const c = await f.create(),
        m = f.collab.sendMessage(f.p.id, f.owner.user.id, {
          clientId: id(),
          text: "保留默认行为",
        }),
        source = { kind: "message" as const, id: m.id },
        destination = { projectId: f.p.id, conversationId: c.id };
      const preview = f.work.quotePreview(f.owner.user.id, {
          source,
          destination,
        }),
        data = {
          clientId: id(),
          source,
          destination,
          previewHash: preview.previewHash,
        };
      f.work.copyQuote(f.owner.user.id, data);
      f.work.copyQuote(f.owner.user.id, data);
      expect(f.work.detail(c.id, f.owner.user.id).quotes).toHaveLength(1);
      expect(f.engine.store.all("run")).toHaveLength(0);
      const quote = f.work.detail(c.id, f.owner.user.id).quotes[0];
      const t = f.work.prepare(c.id, f.owner.user.id, {
        ...f.input(),
        quoteIds: [quote.id],
      });
      expect(
        f.engine.store.get<any>("execution_request", t.requestId).input,
      ).toContain("保留默认行为");
      await settled(f, t.requestId);
      const target = f.collab.createProject(f.owner.user.id, {
          name: "另外的聊天",
          visibility: "private",
        }),
        from = { kind: "work-turn" as const, id: t.id },
        to = { projectId: target.id };
      const p = f.work.quotePreview(f.owner.user.id, {
        source: from,
        destination: to,
      });
      f.work.copyQuote(f.owner.user.id, {
        clientId: id(),
        source: from,
        destination: to,
        previewHash: p.previewHash,
      });
      expect(f.collab.messages(target.id, f.owner.user.id)[0].text).toContain(
        "工作消息",
      );
      expect(f.engine.store.all("run")).toHaveLength(1);
    } finally {
      await f.close();
    }
  });
  it("引用不能猜取私有记录或绕过工作发言权，旧预览和超长正文拒绝", async () => {
    const f = await fixture();
    try {
      const c = await f.create(),
        privateProject = f.collab.createProject(f.owner.user.id, {
          name: "私有",
          visibility: "private",
        }),
        m = f.collab.sendMessage(privateProject.id, f.owner.user.id, {
          clientId: id(),
          text: "私人想法",
        }),
        source = { kind: "message" as const, id: m.id },
        destination = { projectId: f.p.id, conversationId: c.id };
      expect(() =>
        f.work.quotePreview(f.member.user.id, { source, destination }),
      ).toThrow();
      const p = f.work.quotePreview(f.owner.user.id, { source, destination });
      expect(() =>
        f.work.copyQuote(f.owner.user.id, {
          clientId: id(),
          source,
          destination,
          previewHash: "0".repeat(64),
        }),
      ).toThrow(/变化/);
      const pub = f.collab.sendMessage(f.p.id, f.owner.user.id, {
        clientId: id(),
        text: "公开讨论",
      });
      expect(() =>
        f.work.quotePreview(f.member.user.id, {
          source: { kind: "message", id: pub.id },
          destination,
        }),
      ).toThrow(/负责人/);
      f.work.copyQuote(f.owner.user.id, {
        clientId: id(),
        source,
        destination,
        previewHash: p.previewHash,
      });
      expect(f.work.detail(c.id, f.member.user.id).quotes[0].text).toBe(
        "私人想法",
      );
    } finally {
      await f.close();
    }
  });
  it("新数据备份恢复保留记录与引用，待执行请求失效且不新增调用", async () => {
    const f = await fixture();
    const c = await f.create(),
      t = f.work.prepare(c.id, f.owner.user.id, f.input());
    const manager = new TaskManager(f.collab);
    manager.update(c.taskId,f.owner.user.id,{revision:0,action:"pin"});
    manager.update(c.taskId,f.owner.user.id,{revision:0,action:"archive"});
    await f.close();
    const b = join(f.root, "backup"),
      r = join(f.root, "restore");
    await backup(f.root, b);
    await restore(b, r);
    const store = new Store(join(r, "data"));
    try {
      expect(store.get<any>("work_conversation", c.id).taskId).toBe(c.taskId);
      expect(store.get<any>("execution_request", t.requestId).state).toBe(
        "expired",
      );
      expect(store.all("run")).toHaveLength(0);
      expect(store.all<any>("task_management").find(s=>s.taskId===c.taskId)?.archived).toBe(true);
      expect(store.all<any>("task_preference").find(s=>s.taskId===c.taskId)?.pinned).toBe(true);
    } finally {
      store.close();
    }
  });
});
