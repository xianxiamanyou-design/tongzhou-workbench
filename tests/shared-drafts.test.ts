import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import * as Y from "yjs";
import {
  HocuspocusProvider,
  HocuspocusProviderWebsocket,
} from "@hocuspocus/provider";
import { Store } from "../apps/server/src/store.js";
import { Auth } from "../apps/server/src/auth.js";
import { Collab } from "../apps/server/src/collab.js";
import type { Engine } from "../apps/server/src/engine.js";
import { SharedDrafts } from "../apps/server/src/shared-drafts.js";
import { validateSharedDraftArchive } from "../apps/server/src/shared-drafts-archive.js";
import { localServiceProfile } from "../apps/server/src/service-profile.js";
import type { SharedDraftSaved } from "../packages/contracts/src/shared-drafts.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
async function until(check: () => boolean, timeout = 4000) {
  const end = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > end) throw Error("等待协作状态超时");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "relay-shared-draft-")),
    store = new Store(root),
    auth = new Auth(store);
  const owner = auth.bootstrap(auth.prepareBootstrap()!, "所有者", "password1");
  const people = [
    owner,
    ...["成员二", "成员三"].map((name) => {
      const user = auth.registerInvited(name, "password1");
      return { user, ...auth.createSession(user.id) };
    }),
  ];
  const projectId = randomUUID(),
    taskId = randomUUID();
  store.put("project", {
    id: projectId,
    ownerId: owner.user.id,
    visibility: "shared",
    name: "合成共享项目",
    createdAt: new Date().toISOString(),
  });
  const members = people
    .slice(1)
    .map((p) =>
      store.put("membership", {
        id: randomUUID(),
        projectId,
        userId: p.user.id,
        joinedVia: "social",
      }),
    );
  store.put("work_access", {
    id: `work-access:${projectId}`,
    projectId,
    revision: 1,
    writers: members.map((m) => ({ userId: m.userId, membershipId: m.id })),
    updatedAt: new Date().toISOString(),
  });
  store.put("task", {
    id: taskId,
    ownerId: owner.user.id,
    projectId,
    kind: "document",
    workConversationId: "synthetic-work",
    title: "共享文稿",
  });
  store.put("version", {
    id: "fixed-original",
    taskId,
    partial: false,
    files: [{ path: "document.md", content: "# 原稿\n" }],
  });
  const server = createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port,
    profile = localServiceProfile(port),
    origin = `http://127.0.0.1:${port}`;
  const collab = new Collab({ store } as Engine, auth);
  const drafts = new SharedDrafts({
    store,
    auth,
    collab,
    profile,
    seedDocument: () => ({
      content: "# 原稿\n",
      parentVersionId: "fixed-original",
    }),
  });
  drafts.attach(server);
  const clients: {
    provider: HocuspocusProvider;
    socket: HocuspocusProviderWebsocket;
    doc: Y.Doc;
    saved?: SharedDraftSaved;
  }[] = [];
  const connect = async (
    person = people[0],
    documentTask = taskId,
    suppliedTicket?: string,
  ) => {
    const ticket = drafts.issueTicket(documentTask, person.token),
      doc = new Y.Doc();
    class BrowserSocket extends WebSocket {
      constructor(url: string) {
        super(url, {
          headers: { origin, cookie: `relay_session=${person.token}` },
        });
      }
    }
    const socket = new HocuspocusProviderWebsocket({
      url: `ws://127.0.0.1:${port}/api/shared-drafts/ws`,
      WebSocketPolyfill: BrowserSocket,
      autoConnect: false,
      maxAttempts: 1,
    });
    const client: {
      provider: HocuspocusProvider;
      socket: HocuspocusProviderWebsocket;
      doc: Y.Doc;
      saved?: SharedDraftSaved;
    } = { doc, socket, provider: undefined as any };
    client.provider = new HocuspocusProvider({
      document: doc,
      name: ticket.documentName,
      token: suppliedTicket ?? ticket.token,
      websocketProvider: socket,
      onStateless: ({ payload }) => {
        client.saved = JSON.parse(payload);
      },
      onAuthenticationFailed: () => socket.disconnect(),
      onDisconnect: () => socket.disconnect(),
      onClose: () => socket.disconnect(),
    });
    clients.push(client);
    client.provider.attach();
    await socket.connect();
    await until(
      () => client.provider.isSynced || socket.status === "disconnected",
    );
    if (!client.provider.isSynced) throw Error("协作连接被拒绝");
    return client;
  };
  cleanups.push(async () => {
    for (const c of clients) {
      c.socket.disconnect();
      c.provider.destroy();
      c.socket.destroy();
      c.doc.destroy();
    }
    await drafts.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  return {
    root,
    store,
    auth,
    people,
    projectId,
    taskId,
    drafts,
    connect,
    origin,
    port,
    members,
    clients,
  };
}

describe("多人共享 TXT/Markdown 草稿（真实同源 WebSocket）", () => {
  it("三账号并发编辑收敛，收到持久确认后刷新仍保留，固定快照不随后续编辑改变", async () => {
    const f = await fixture(),
      a = await f.connect(f.people[0]),
      b = await f.connect(f.people[1]),
      c = await f.connect(f.people[2]);
    for (const [index, client] of [a, b, c].entries())
      client.doc.getText("content").insert(0, `成员${index + 1} `);
    await until(
      () =>
        [a, b, c].every(
          (client) =>
            client.doc.getText("content").toString() ===
            f.drafts.state(f.taskId, f.people[0].user.id).content,
        ) && f.drafts.state(f.taskId, f.people[0].user.id).revision >= 3,
    );
    const state = f.drafts.state(f.taskId, f.people[0].user.id);
    expect(state.content).toContain("成员1");
    expect(state.content).toContain("成员2");
    expect(state.content).toContain("成员3");
    await until(() => !!a.saved && a.saved.revision === state.revision);
    expect(f.store.all("shared_draft_update")).toHaveLength(3);
    const snapshot = f.drafts.snapshot(f.taskId, f.people[0].user.id, {
      revision: state.revision,
      stateVector: state.stateVector,
    });
    expect(snapshot.content).toBe(state.content);
    a.doc.getText("content").insert(0, "下一轮 ");
    await until(
      () =>
        f.drafts.state(f.taskId, f.people[0].user.id).revision > state.revision,
    );
    expect(f.store.get<any>("shared_draft_snapshot", snapshot.id).content).toBe(
      state.content,
    );
    const refreshed = await f.connect();
    expect(refreshed.doc.getText("content").toString()).toBe(
      f.drafts.state(f.taskId, f.people[0].user.id).content,
    );
    expect(() =>
      f.drafts.snapshot(f.taskId, f.people[0].user.id, {
        revision: state.revision,
        stateVector: state.stateVector,
      }),
    ).toThrow("已更新");
  });
  it("撤权与退出关闭旧连接，旧会话票和重新加入的membership不能重用", async () => {
    const f = await fixture(),
      c = await f.connect(f.people[1]),
      old = f.drafts.issueTicket(f.taskId, f.people[1].token);
    f.store.delete("membership", f.members[0].id);
    f.drafts.revalidate();
    await until(() => c.socket.status !== "connected");
    c.doc.getText("content").insert(0, "离线旧稿 ");
    expect(f.drafts.state(f.taskId, f.people[0].user.id).content).not.toContain(
      "离线旧稿",
    );
    expect(() => f.drafts.issueTicket(f.taskId, f.people[1].token)).toThrow();
    f.store.put("membership", { ...f.members[0], id: randomUUID() });
    expect(
      f.drafts.issueTicket(f.taskId, f.people[1].token).state.canWrite,
    ).toBe(false);
    const a = await f.connect();
    f.auth.revoke(f.people[0].token);
    f.drafts.revalidate();
    await until(() => a.socket.status !== "connected");
    expect(() => f.drafts.issueTicket(f.taskId, f.people[0].token)).toThrow(
      "请先登录",
    );
    expect(old.token).not.toContain(f.people[1].token);
  });
  it("阅读者的恶意更新被拒绝，UTF8超限不进入库或同伴", async () => {
    const f = await fixture();
    f.store.put("work_access", {
      id: `work-access:${f.projectId}`,
      projectId: f.projectId,
      revision: 2,
      writers: [],
    });
    const reader = await f.connect(f.people[1]);
    reader.doc.getText("content").insert(0, "恶意 ");
    await until(() => reader.socket.status !== "connected");
    expect(f.drafts.state(f.taskId, f.people[0].user.id).content).toBe(
      "# 原稿\n",
    );
    const owner = await f.connect();
    owner.doc.getText("content").insert(0, "中".repeat(70_000));
    await until(() => owner.socket.status !== "connected");
    expect(f.store.all("shared_draft_update")).toHaveLength(0);
    expect(f.drafts.state(f.taskId, f.people[0].user.id).content).toBe(
      "# 原稿\n",
    );
  });
  it("写入许可收回后立即拒绝旧连接的更新，无需等待周期扫描；重新授权也不能复用旧票", async () => {
    const f = await fixture(),
      owner = await f.connect(),
      member = await f.connect(f.people[1]),
      oldTicket = f.drafts.issueTicket(f.taskId, f.people[1].token),
      before = f.drafts.state(f.taskId, f.people[0].user.id);
    const access = f.store.get<any>("work_access", `work-access:${f.projectId}`);
    f.store.put("work_access", { ...access, revision: 2, writers: [] });
    // Deliberately do not call revalidate(): the message itself must recheck.
    member.doc.getText("content").insert(0, "撤权后不应发布 ");
    await until(() => member.socket.status !== "connected");
    expect(f.drafts.state(f.taskId, f.people[0].user.id)).toMatchObject({
      content: before.content,
      revision: before.revision,
      stateVector: before.stateVector,
    });
    expect(owner.doc.getText("content").toString()).toBe(before.content);
    expect(f.store.all("shared_draft_update")).toHaveLength(0);
    f.store.put("work_access", { ...access, revision: 3 });
    await expect(f.connect(f.people[1], f.taskId, oldTicket.token)).rejects.toThrow("拒绝");
    const fresh = await f.connect(f.people[1]);
    fresh.doc.getText("content").insert(0, "重新授权的新连接 ");
    await until(() => f.drafts.state(f.taskId, f.people[0].user.id).revision === before.revision + 1);
    expect(f.drafts.state(f.taskId, f.people[0].user.id).content).toContain("重新授权的新连接");
    expect(f.drafts.state(f.taskId, f.people[0].user.id).content).not.toContain("撤权后不应发布");
  });
  it("维护先冻结并排空，已有持久稿保留，暂停后不接受新票或旧连接编辑", async () => {
    const f = await fixture(),
      a = await f.connect();
    a.doc.getText("content").insert(0, "备份内容 ");
    await until(
      () => f.drafts.state(f.taskId, f.people[0].user.id).revision === 1,
    );
    const frozen = await f.drafts.freezeAndFlush();
    expect(frozen.frozen).toBe(true);
    expect(frozen.clients).toBe(0);
    expect(() => f.drafts.issueTicket(f.taskId, f.people[0].token)).toThrow(
      "维护",
    );
    a.doc.getText("content").insert(0, "维护中本地 ");
    expect(f.drafts.state(f.taskId, f.people[0].user.id).content).not.toContain(
      "维护中本地",
    );
    f.drafts.resume();
    const fresh = await f.connect();
    expect(fresh.doc.getText("content").toString()).toContain("备份内容");
    expect(fresh.doc.getText("content").toString()).not.toContain("维护中本地");
  });
  it("拒绝跨站与URL凭据，限制五连接和两份活动文稿", async () => {
    const f = await fixture();
    const denied = async (path: string, origin: string) => {
      const ws = new WebSocket(`ws://127.0.0.1:${f.port}${path}`, {
        headers: { origin, cookie: `relay_session=${f.people[0].token}` },
      });
      const status = await new Promise<number>((resolve) => {
        ws.on("unexpected-response", (_req, res) => {
          res.resume();
          resolve(res.statusCode!);
        });
        ws.on("error", () => {});
      });
      ws.terminate();
      return status;
    };
    expect(await denied("/api/shared-drafts/ws", "https://evil.example")).toBe(
      403,
    );
    expect(
      await denied("/api/shared-drafts/ws?token=forbidden", f.origin),
    ).toBe(403);
    for (let i = 0; i < 5; i++) await f.connect(f.people[i % 3]);
    expect(await denied("/api/shared-drafts/ws", f.origin)).toBe(429);
  });
  it("两个文稿上限与会话绑定的单次票在认证阶段执行", async () => {
    const f = await fixture(),
      owner = f.people[0];
    await f.connect();
    const second = randomUUID(),
      third = randomUUID();
    for (const id of [second, third])
      f.store.put("task", { id, projectId: f.projectId, kind: "document" });
    await f.connect(owner, second);
    await expect(f.connect(owner, third)).rejects.toThrow("拒绝");
    const ticket = f.drafts.issueTicket(f.taskId, owner.token);
    await expect(
      f.connect(f.people[1], f.taskId, ticket.token),
    ).rejects.toThrow("拒绝");
    await expect(f.connect(owner, f.taskId, ticket.token)).rejects.toThrow(
      "拒绝",
    );
  });
  it("数据库写入失败回滚且不广播成功，重新打开数据库仍是最后确认稿", async () => {
    const f = await fixture(),
      a = await f.connect(),
      b = await f.connect(f.people[1]);
    const before = f.drafts.state(f.taskId, f.people[0].user.id);
    const original = f.store.put.bind(f.store),
      spy = vi.spyOn(f.store, "put").mockImplementation(((
        kind: string,
        value: any,
      ) => {
        if (kind === "shared_draft_checkpoint")
          throw Error("synthetic disk failure");
        return original(kind, value);
      }) as typeof f.store.put);
    try {
      a.doc.getText("content").insert(0, "不能确认的修改 ");
      await until(() => a.socket.status !== "connected");
    } finally {
      spy.mockRestore();
    }
    expect(b.doc.getText("content").toString()).toBe(before.content);
    expect(f.drafts.state(f.taskId, f.people[0].user.id).revision).toBe(
      before.revision,
    );
    expect(f.store.all("shared_draft_update")).toHaveLength(0);
    b.doc.getText("content").insert(0, "真正保存 ");
    await until(
      () => f.drafts.state(f.taskId, f.people[0].user.id).revision === 1,
    );
    await f.drafts.freezeAndFlush();
    const reopened = new Store(f.root),
      auth = new Auth(reopened),
      collab = new Collab({ store: reopened } as Engine, auth),
      drafts = new SharedDrafts({
        store: reopened,
        auth,
        collab,
        profile: localServiceProfile(),
        seedDocument: () => ({ content: "错误的新基线" }),
      });
    try {
      const persisted = drafts.state(f.taskId, f.people[0].user.id);
      expect(persisted.content).toContain("真正保存");
      expect(persisted.content).not.toContain("不能确认");
      expect(persisted.content).not.toContain("错误的新基线");
      expect(persisted.epoch).toBe(before.epoch);
    } finally {
      await drafts.close();
      reopened.close();
    }
  });
  it("备份校验完整Yjs、日志与固定快照；历史成员撤权不会使已保存正文无效", async () => {
    const f = await fixture(),
      a = await f.connect(f.people[1]);
    a.doc.getText("content").insert(0, "历史成员的内容 ");
    await until(
      () => f.drafts.state(f.taskId, f.people[0].user.id).revision === 1,
    );
    const state = f.drafts.state(f.taskId, f.people[0].user.id);
    f.drafts.snapshot(f.taskId, f.people[1].user.id, {
      revision: state.revision,
      stateVector: state.stateVector,
    });
    f.store.delete("membership", f.members[0].id);
    const rows = f.store.db
      .prepare("SELECT id,kind,body FROM objects")
      .all() as { id: string; kind: string; body: string }[];
    const records = new Map(
      rows.map((row) => [
        row.id,
        { kind: row.kind, value: JSON.parse(row.body) },
      ]),
    );
    expect(() => validateSharedDraftArchive(records)).not.toThrow();
    const kinds = [
      "shared_draft_checkpoint",
      "shared_draft_update",
      "shared_draft_snapshot",
    ];
    const corruptions: ((r: typeof records) => void)[] = [
      (r) => {
        [...r.values()].find((v) => v.kind === kinds[0])!.value.hash =
          "0".repeat(64);
      },
      (r) => {
        [...r.values()].find((v) => v.kind === kinds[0])!.value.state =
          "not-base64";
      },
      (r) => {
        [...r.values()].find((v) => v.kind === kinds[0])!.value.stateVector =
          "AA==";
      },
      (r) => {
        [...r.values()].find((v) => v.kind === kinds[0])!.value.projectId =
          "missing-project";
      },
      (r) => {
        r.delete("fixed-original");
      },
      (r) => {
        [...r.values()].find((v) => v.kind === kinds[1])!.value.createdById =
          "missing-user";
      },
      (r) => {
        const entry = [...r.entries()].find(([, v]) => v.kind === kinds[1])!;
        r.delete(entry[0]);
      },
      (r) => {
        [...r.values()].find((v) => v.kind === kinds[2])!.value.content =
          "偷换快照";
      },
      (r) => {
        [...r.values()].find(
          (v) => v.kind === kinds[2],
        )!.value.parentVersionId = "missing-version";
      },
    ];
    for (const corrupt of corruptions) {
      const copy = structuredClone(records);
      corrupt(copy);
      expect(() => validateSharedDraftArchive(copy)).toThrow("共享文稿备份");
    }
  });
});
