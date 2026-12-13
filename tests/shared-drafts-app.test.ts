import { afterEach, describe, expect, it } from "vitest";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import {
  HocuspocusProvider,
  HocuspocusProviderWebsocket,
} from "@hocuspocus/provider";
import * as Y from "yjs";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { createApp } from "../apps/server/src/app.js";
import { createMockHostEngine } from "./mock-host-engine.js";
import { Auth } from "../apps/server/src/auth.js";
import { Collab } from "../apps/server/src/collab.js";
import { Connections } from "../apps/server/src/connections.js";
import { WorkConversations } from "../apps/server/src/work-conversations.js";
import { localServiceProfile } from "../apps/server/src/service-profile.js";
import { Store } from "../apps/server/src/store.js";
import { MockRuntime } from "../apps/worker/src/mock.js";
import type { RuntimeContext } from "../apps/worker/src/connectors.js";
import { readSharedDraftStyleNonce } from "../apps/web/src/shared-drafts.js";
import { backup, restore } from "../scripts/backup.js";
import type {
  SharedDraftSaved,
  SharedDraftSnapshot,
  SharedDraftState,
  SharedDraftTicket,
} from "../packages/contracts/src/shared-drafts.js";

const reportRoot = resolve(
  ".local/shared-drafts-chain-20261015",
  `${Date.now()}-${process.pid}`,
);
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function until(check: () => boolean, timeout = 8000) {
  const end = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > end) throw Error("整链状态等待超时");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
async function report(name: string, value: unknown) {
  await mkdir(reportRoot, { recursive: true, mode: 0o700 });
  await writeFile(
    join(reportRoot, `${name}.json`),
    JSON.stringify(value, null, 2),
  );
}
type Person = {
  user: { id: string; username: string };
  token: string;
  csrf: string;
};
async function fixture(delayMs = 0) {
  await mkdir(reportRoot, { recursive: true, mode: 0o700 });
  const area = await mkdtemp(join(reportRoot, "synthetic-")),
    root = join(area, "source"),
    web = join(area, "web");
  await mkdir(web, { recursive: true });
  await writeFile(
    join(web, "index.html"),
    "<!doctype html><html><head><title>合成协作文稿验收</title></head><body><main>仅合成测试</main></body></html>",
  );
  const captured: string[] = [];
  class RecordingMock extends MockRuntime {
    override async start(ctx: RuntimeContext) {
      captured.push(ctx.input);
      if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
      return super.start(ctx);
    }
  }
  const engine = createMockHostEngine(root, () => new RecordingMock()),
    auth = new Auth(engine.store),
    owner: Person = auth.bootstrap(
      auth.prepareBootstrap()!,
      "合成所有者",
      "synthetic-password",
    );
  const collab = new Collab(engine, auth),
    connections = new Connections(engine, collab),
    project = collab.createProject(owner.user.id, { name: "HTTP与WS合成验收" });
  engine.store.put("project", { ...project, visibility: "shared" });
  const people: Person[] = [
    owner,
    ...["合成成员二", "合成成员三"].map((username) => {
      const user = auth.registerInvited(username, "synthetic-password");
      engine.store.put("membership", {
        id: randomUUID(),
        projectId: project.id,
        userId: user.id,
        joinedVia: "social",
        createdAt: new Date().toISOString(),
      });
      return { user, ...auth.createSession(user.id) };
    }),
  ];
  await connections.check("agent-connection-codex", owner.user.id);
  const connection = engine.store.get<any>(
    "agent_connection",
    "agent-connection-codex",
  );
  await connections.update(connection.id, owner.user.id, {
    projectIds: [...connection.projectIds, project.id],
  });
  const work = new WorkConversations(collab, connections);
  work.updateAccess(project.id, owner.user.id, {
    revision: 0,
    writerIds: people.slice(1).map((person) => person.user.id),
  });
  const task = engine.createTask(
    {
      title: "第一份合成文稿",
      goal: "核对固定版本输入",
      criteria: "禁止偷换输入",
      kind: "document",
      developer: "codex",
      reviewer: "hermes",
    },
    project.id,
    owner.user.id,
  );
  const seed = await engine.manualVersion(
    task.id,
    "# 固定原稿\n",
    owner.user.id,
  );
  const profile = localServiceProfile(0),
    app = await createApp(engine, 0, undefined, web, profile);
  await app.listen({ host: "127.0.0.1", port: 0 });
  const port = (app.server.address() as { port: number }).port,
    origin = `http://127.0.0.1:${port}`;
  (profile.hosts as Set<string>).add(`127.0.0.1:${port}`);
  (profile.origins as Set<string>).add(origin);
  const clients: {
    doc: Y.Doc;
    provider: HocuspocusProvider;
    socket: HocuspocusProviderWebsocket;
    saved?: SharedDraftSaved;
    taskId: string;
  }[] = [];
  let closed = false;
  const stop = async () => {
    if (closed) return;
    closed = true;
    for (const c of clients) {
      c.socket.disconnect();
      c.provider.destroy();
      c.socket.destroy();
      c.doc.destroy();
    }
    await app.close();
    await engine.shutdown();
  };
  cleanups.push(async () => {
    await stop();
    await rm(area, { recursive: true, force: true });
  });
  async function call<T = any>(path: string, body?: unknown, person = owner) {
    const started = performance.now();
    const response = await fetch(`${origin}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        origin,
        cookie: `relay_session=${person.token}`,
        "x-relay-csrf": person.csrf,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const value = await response.json();
    if (!response.ok)
      throw Error(`${path}: ${response.status} ${JSON.stringify(value)}`);
    return {
      value: value as T,
      ms: performance.now() - started,
      status: response.status,
      headers: response.headers,
    };
  }
  async function connect(taskId = task.id, person = owner) {
    const ticket = (
        await call<SharedDraftTicket>(
          `/api/tasks/${taskId}/shared-draft/ticket`,
          {},
          person,
        )
      ).value,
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
    const client: (typeof clients)[number] = {
      doc,
      socket,
      taskId,
      provider: undefined as any,
    };
    client.provider = new HocuspocusProvider({
      name: ticket.documentName,
      token: ticket.token,
      document: doc,
      websocketProvider: socket,
      onStateless: ({ payload }) => {
        client.saved = JSON.parse(payload);
      },
      onClose: () => socket.disconnect(),
      onDisconnect: () => socket.disconnect(),
      onAuthenticationFailed: () => socket.disconnect(),
    });
    clients.push(client);
    client.provider.attach();
    await socket.connect();
    await until(() => client.provider.isSynced);
    return client;
  }
  async function publish(taskId = task.id) {
    const state = (
      await call<SharedDraftState>(`/api/tasks/${taskId}/shared-draft`)
    ).value;
    const snapshot = (
      await call<SharedDraftSnapshot>(
        `/api/tasks/${taskId}/shared-draft/snapshot`,
        { revision: state.revision, stateVector: state.stateVector },
      )
    ).value;
    const version = (
      await call(`/api/tasks/${taskId}/manual-version`, {
        content: snapshot.content,
        parentId: snapshot.parentVersionId,
      })
    ).value;
    return { state, snapshot, version };
  }
  async function prepare(versionId: string) {
    return (
      await call(`/api/tasks/${task.id}/requests`, {
        requestId: randomUUID(),
        role: "revise",
        versionId,
        feedback: "使用已选固定版本，只核对模拟链路",
        connectionId: "agent-connection-codex",
        model: "simulated-a",
        noteIds: [],
        sourceIds: [],
        messageIds: [],
        useSkill: false,
        allowTests: false,
      })
    ).value;
  }
  return {
    area,
    root,
    engine,
    auth,
    collab,
    connections,
    project,
    people,
    owner,
    task,
    seed,
    app,
    origin,
    call,
    connect,
    publish,
    prepare,
    stop,
    clients,
    captured,
  };
}

describe("createApp 真实HTTP/WS、固定输入与小库恢复整链（仅合成资料）", () => {
  it("活跃Hocuspocus客户端不预先销毁时app.close仍有界完成，最后确认正文经停服备份恢复保持", async () => {
    const f = await fixture(),
      owner = await f.connect(),
      peer = await f.connect(f.task.id, f.people[1]);
    owner.doc.getText("content").insert(0, "停服前固定快照\n");
    await until(() => (owner.saved?.revision ?? 0) >= 1);
    const fixed = await f.publish();
    peer.doc.getText("content").insert(0, "最后确认的停服正文\n");
    await until(() => (peer.saved?.revision ?? 0) > fixed.state.revision);
    const expected = (
      await f.call<SharedDraftState>(`/api/tasks/${f.task.id}/shared-draft`)
    ).value;
    expect(owner.socket.status).toBe("connected");
    expect(peer.socket.status).toBe("connected");
    const before = performance.now();
    let timeout: NodeJS.Timeout | undefined;
    try {
      // Do not disconnect/destroy any client before this promise resolves.
      await Promise.race([
        f.app.close(),
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(
            () => reject(Error("app.close未在2秒内排空活跃共同编辑连接")),
            2000,
          );
          timeout.unref();
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
    const appCloseMs = performance.now() - before;
    expect(f.app.server.listening).toBe(false);
    expect(f.app.server.listenerCount("upgrade")).toBe(0);
    await until(
      () =>
        [owner, peer].every(
          (client) => client.socket.status === "disconnected",
        ),
      500,
    );
    await f.stop();
    const archived = join(f.area, "shutdown-backup"),
      recovered = join(f.area, "shutdown-restored");
    await backup(f.root, archived);
    await restore(archived, recovered);
    const store = new Store(join(recovered, "data")),
      document = new Y.Doc();
    try {
      const checkpoint = store.get<any>(
        "shared_draft_checkpoint",
        `shared-draft:${f.task.id}`,
      );
      Y.applyUpdate(document, Buffer.from(checkpoint.state, "base64"));
      expect(document.getText("content").toString()).toBe(expected.content);
      expect(checkpoint.hash).toBe(expected.hash);
      expect(checkpoint.revision).toBe(expected.revision);
      expect(
        store.get<any>("shared_draft_snapshot", fixed.snapshot.id).content,
      ).toBe(fixed.snapshot.content);
    } finally {
      document.destroy();
      store.close();
    }
    await report("active-websocket-shutdown", {
      simulatedOnly: true,
      modelCalls: 0,
      status: "passed",
      activeClientsBeforeClose: 2,
      clientDestroyedBeforeAppClose: false,
      appCloseMs,
      lastConfirmedDraftRestored: true,
      fixedSnapshotRestored: true,
      upgradeListenerRemoved: true,
    });
  });
  it("退出登录成功后立即关闭旧共同编辑连接，对方随后广播的正文不能再到旧连接", async () => {
    const f = await fixture(),
      ownerClient = await f.connect(),
      peer = await f.connect(f.task.id, f.people[1]);
    const before = ownerClient.doc.getText("content").toString(),
      oldRevision = ownerClient.saved?.revision ?? 0;
    expect((await f.call("/api/logout", {})).value.done).toBe(true);
    const started = performance.now();
    peer.doc.getText("content").insert(0, "退出登录之后才产生的正文\n");
    // Below the one-second sweep interval: logout itself must close admission.
    await until(() => ownerClient.socket.status === "disconnected", 250);
    const closeAfterLogoutMs = performance.now() - started;
    await until(() => (peer.saved?.revision ?? 0) > oldRevision);
    expect(ownerClient.doc.getText("content").toString()).toBe(before);
    expect(ownerClient.saved?.revision ?? 0).toBe(oldRevision);
    expect(
      (
        await f.call<SharedDraftState>(
          `/api/tasks/${f.task.id}/shared-draft`,
          undefined,
          f.people[1],
        )
      ).value.content,
    ).toContain("退出登录之后才产生的正文");
    await report("logout-revocation", {
      simulatedOnly: true,
      modelCalls: 0,
      status: "passed",
      closeAfterLogoutMs,
      oldSocketReceivedLaterBroadcast: false,
    });
  });
  it("HTML与CSP逐请求nonce一致，CodeMirror读取nonce；固定快照经manualVersion进入请求后不被共享编辑或AI回写替换", async () => {
    const f = await fixture();
    const htmlResponse = await fetch(f.origin),
      html = await htmlResponse.text(),
      nonce = html.match(/name="tongzhou-style-nonce" content="([^"]+)"/)?.[1];
    expect(nonce).toBeTruthy();
    expect(htmlResponse.headers.get("content-security-policy")).toContain(
      `'nonce-${nonce}'`,
    );
    expect(htmlResponse.headers.get("content-security-policy")).toContain(
      "style-src-attr 'unsafe-inline'",
    );
    const readNonce = readSharedDraftStyleNonce({
      querySelector: (selector: string) =>
        selector === 'meta[name="tongzhou-style-nonce"]'
          ? { content: nonce }
          : null,
    } as Pick<Document, "querySelector">);
    expect(
      EditorState.create({
        extensions: [EditorView.cspNonce.of(readNonce!)],
      }).facet(EditorView.cspNonce),
    ).toBe(nonce);
    const nextHtml = await (await fetch(f.origin)).text();
    expect(nextHtml).not.toContain(`content="${nonce}"`);
    const client = await f.connect();
    client.doc.getText("content").insert(0, "固定输入标记-A\n");
    await until(() => (client.saved?.revision ?? 0) >= 1);
    const fixed = await f.publish(),
      request = await f.prepare(fixed.version.id),
      originalInput = request.input;
    expect(request.data.versionId).toBe(fixed.version.id);
    expect(originalInput).toContain("固定输入标记-A");
    client.doc.getText("content").insert(0, "后到共享修改-B\n");
    await until(() => (client.saved?.revision ?? 0) > fixed.state.revision);
    expect(f.engine.store.get<any>("execution_request", request.id).input).toBe(
      originalInput,
    );
    const run = (await f.call(`/api/requests/${request.id}/confirm`, {})).value;
    await until(() => !f.engine.active);
    const storedRun = f.engine.store.get<any>("run", run.id);
    expect(storedRun.state).toBe("succeeded");
    expect(storedRun.inputVersionId).toBe(fixed.version.id);
    expect(storedRun.input).toBe(originalInput);
    expect(storedRun.input).not.toContain("后到共享修改-B");
    expect(f.captured).toEqual([originalInput]);
    const after = (
      await f.call<SharedDraftState>(`/api/tasks/${f.task.id}/shared-draft`)
    ).value;
    expect(after.content).toContain("后到共享修改-B");
    expect(after.content).not.toContain("这是模拟生成的文稿");
    expect(
      f.engine.store.get<any>("shared_draft_snapshot", fixed.snapshot.id)
        .content,
    ).toBe(fixed.snapshot.content);
    await report("http-ws-fixed-input", {
      simulatedOnly: true,
      modelCalls: 0,
      status: "passed",
      htmlNonceMatchesHeader: true,
      codeMirrorNonceFacet: true,
      requestFixedVersionPreserved: true,
      subsequentDraftAndAgentOutputSeparated: true,
      taskId: f.task.id,
      snapshotId: fixed.snapshot.id,
      runId: run.id,
      runtime: process.version,
      platform: process.platform,
    });
  });

  it("停服后小库backup与独立restore保留共享正文和固定快照，撤销接管与登录", async () => {
    const f = await fixture(),
      client = await f.connect();
    client.doc.getText("content").insert(0, "备份应保留的共享正文\n");
    await until(() => (client.saved?.revision ?? 0) === 1);
    const fixed = await f.publish(),
      grant = f.collab.controls.create(f.project.id, f.owner.user.id, {
        memberId: f.people[1].user.id,
        connectionId: "agent-connection-codex",
        model: "simulated-a",
        taskId: f.task.id,
      });
    const control = f.collab.controls.control(f.project.id, f.owner.user.id),
      checkpoint = f.engine.store.get<any>(
        "shared_draft_checkpoint",
        `shared-draft:${f.task.id}`,
      ),
      snapshot = f.engine.store.get<any>(
        "shared_draft_snapshot",
        fixed.snapshot.id,
      );
    await f.stop();
    const backupPath = join(f.area, "backup"),
      restoredPath = join(f.area, "restored");
    await backup(f.root, backupPath);
    await restore(backupPath, restoredPath);
    const restored = new Store(join(restoredPath, "data"));
    try {
      expect(restored.get("shared_draft_checkpoint", checkpoint.id)).toEqual(
        checkpoint,
      );
      expect(restored.get("shared_draft_snapshot", snapshot.id)).toEqual(
        snapshot,
      );
      expect(
        restored.get<any>("execution_delegation", grant.id).revokedAt,
      ).toEqual(expect.any(String));
      const recoveredControl = restored.get<any>(
        "execution_control",
        control.id,
      );
      expect(recoveredControl.controllerId).toBe(f.owner.user.id);
      expect(recoveredControl.revision).toBeGreaterThan(control.revision);
      expect(restored.all("session")).toHaveLength(0);
      expect(
        await readFile(
          join(restoredPath, "artifacts", fixed.version.id, "document.md"),
          "utf8",
        ),
      ).toBe(fixed.snapshot.content);
    } finally {
      restored.close();
    }
    const manifest = JSON.parse(
      await readFile(join(backupPath, "manifest.json"), "utf8"),
    );
    const archiveFileSizes = await Promise.all(
      manifest.files.map(
        async (file: { path: string }) =>
          (await stat(join(backupPath, file.path))).size,
      ),
    );
    await report("backup-restore", {
      simulatedOnly: true,
      modelCalls: 0,
      status: "passed",
      sharedDraftAndSnapshotExact: true,
      delegationRevoked: true,
      controlReturnedToOwner: true,
      sessionsRemoved: true,
      archiveFileCount: manifest.files.length,
      archiveBytes: archiveFileSizes.reduce((sum, size) => sum + size, 0),
      temporaryDataRemovedAfterTest: true,
    });
  });

  it("五个WS客户端、两文稿与单个模拟原生任务并行，记录六十次编辑的同步和API耗时与本Mac进程RSS", async () => {
    const f = await fixture(750),
      second = f.engine.createTask(
        {
          title: "第二份合成文稿",
          goal: "小负载测量",
          criteria: "仅记录本机",
          kind: "document",
          developer: "codex",
          reviewer: "hermes",
        },
        f.project.id,
        f.owner.user.id,
      );
    const clients = [
      await f.connect(f.task.id, f.people[0]),
      await f.connect(f.task.id, f.people[1]),
      await f.connect(f.task.id, f.people[2]),
      await f.connect(second.id, f.people[0]),
      await f.connect(second.id, f.people[1]),
    ];
    const fixed = await f.publish(),
      request = await f.prepare(fixed.version.id),
      rssStart = process.memoryUsage().rss;
    let rssPeak = rssStart;
    const run = (await f.call(`/api/requests/${request.id}/confirm`, {})).value,
      apiMs: number[] = [],
      syncMs: number[] = [];
    let editsDuringRun = 0;
    const start = performance.now();
    for (let index = 0; index < 60; index++) {
      const client = clients[index % clients.length],
        before = client.saved?.revision ?? 0,
        began = performance.now();
      if (f.engine.active) editsDuringRun++;
      client.doc
        .getText("content")
        .insert(client.doc.getText("content").length, ` ${index}`);
      await until(() => (client.saved?.revision ?? 0) > before);
      const response = await f.call<SharedDraftState>(
        `/api/tasks/${client.taskId}/shared-draft`,
      );
      await until(() =>
        clients
          .filter((peer) => peer.taskId === client.taskId)
          .every(
            (peer) =>
              peer.doc.getText("content").toString() === response.value.content,
          ),
      );
      syncMs.push(performance.now() - began);
      apiMs.push(response.ms);
      rssPeak = Math.max(rssPeak, process.memoryUsage().rss);
    }
    await until(() => !f.engine.active);
    expect(f.captured).toHaveLength(1);
    expect(f.engine.store.get<any>("run", run.id).state).toBe("succeeded");
    expect(editsDuringRun).toBeGreaterThan(0);
    expect(f.engine.store.all("shared_draft_checkpoint")).toHaveLength(2);
    expect(
      f.engine.store.all("shared_draft_update").length,
    ).toBeLessThanOrEqual(64);
    const distribution = (values: number[]) => {
      const ordered = [...values].sort((a, b) => a - b);
      return {
        p50: ordered[Math.floor(ordered.length * 0.5)],
        p95: ordered[Math.floor(ordered.length * 0.95)],
        max: ordered.at(-1),
      };
    };
    const rssEnd = process.memoryUsage().rss;
    rssPeak = Math.max(rssPeak, rssEnd);
    await report("load-mac", {
      simulatedOnly: true,
      modelCalls: 0,
      status: "passed",
      clients: 5,
      documents: 2,
      edits: 60,
      editsDuringRun,
      simulatedNativeTasks: 1,
      totalMs: performance.now() - start,
      apiMs: distribution(apiMs),
      updateToAllPeersAndHttpMs: distribution(syncMs),
      rssBytes: {
        start: rssStart,
        sampledPeak: rssPeak,
        end: rssEnd,
      },
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      executable: process.execPath,
      caveat:
        "本Mac Vitest进程的小样本测量，包含测试框架；不证明云2GB、生产并发、跨机网络或真实模型容量。",
      temporaryDataRemovedAfterTest: true,
    });
  });
});
