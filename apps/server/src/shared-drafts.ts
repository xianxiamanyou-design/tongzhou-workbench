import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage, Server as HttpServer } from "node:http";
import type { Duplex } from "node:stream";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { Hocuspocus, type Connection } from "@hocuspocus/server";
import { WebSocketServer, type WebSocket } from "ws";
import * as Y from "yjs";
import { z } from "zod";
import { Auth } from "./auth.js";
import { Collab } from "./collab.js";
import { Store } from "./store.js";
import { canWriteWork, workAccess } from "./work-access.js";
import { assertProjectActive } from "./project-state.js";
import {
  validateServiceRequest,
  type ServiceProfile,
} from "./service-profile.js";
import type {
  Membership,
  Task,
} from "../../../packages/contracts/src/index.js";
import {
  SHARED_DRAFT_LIMIT,
  SHARED_DRAFT_WS_PATH,
  type SharedDraftExpected,
  type SharedDraftSaved,
  type SharedDraftSnapshot,
  type SharedDraftState,
  type SharedDraftTicket,
} from "../../../packages/contracts/src/shared-drafts.js";

const CHECKPOINT = "shared_draft_checkpoint",
  UPDATE = "shared_draft_update",
  SNAPSHOT = "shared_draft_snapshot";
const MAX_STATE = 2 * 1024 * 1024,
  MAX_MESSAGE = 1024 * 1024;
const fail = (message: string, statusCode = 409) =>
  Object.assign(Error(message), {
    statusCode,
    code: statusCode === 413 ? 1009 : 4403,
    reason: message,
  });
const sha = (content: string) =>
  createHash("sha256").update(content).digest("hex");
const b64 = (value: Uint8Array) => Buffer.from(value).toString("base64");
const colors = ["#157f74", "#8b5db5", "#b56424", "#3273b9", "#b34f6e"];
interface Checkpoint {
  id: string;
  taskId: string;
  projectId: string;
  epoch: string;
  revision: number;
  state: string;
  stateVector: string;
  hash: string;
  parentVersionId?: string;
  updatedAt: string;
}
interface DraftUpdate {
  id: string;
  taskId: string;
  projectId: string;
  epoch: string;
  revision: number;
  update: string;
  createdById: string;
  createdAt: string;
}
interface Ticket {
  taskId: string;
  userId: string;
  sessionId: string;
  stamp: string;
  expires: number;
  canWrite: boolean;
}
interface Context extends Ticket {
  token: string;
  user: SharedDraftTicket["user"];
  transport?: WebSocket;
}
export interface SharedDraftSeed {
  content: string;
  parentVersionId?: string;
  hash?: string;
}
export interface SharedDraftOptions {
  store: Store;
  auth: Auth;
  collab: Collab;
  profile: ServiceProfile;
  /** Read one fixed document version. Never pass a moving AI output buffer. */
  seedDocument: (taskId: string) => SharedDraftSeed;
  maxDocuments?: number;
  maxClients?: number;
}
const expectedSchema = z
  .object({
    revision: z.number().int().nonnegative(),
    stateVector: z.string().min(1).max(100_000),
  })
  .strict();

/** One process owns the existing SQLite store. Updates commit synchronously in
 * beforeSync, before Hocuspocus applies, broadcasts, or acknowledges them. */
export class SharedDrafts {
  readonly hocuspocus: Hocuspocus<Context>;
  private readonly wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_MESSAGE,
    perMessageDeflate: false,
  });
  private readonly tickets = new Map<string, Ticket>();
  private readonly contexts = new Map<Connection<Context>, Context>();
  private readonly sockets = new Set<WebSocket>();
  private readonly reservations = new Map<string, Set<string>>();
  private readonly socketTask = new Map<string, string>();
  private readonly transports = new Map<string, WebSocket>();
  private readonly timer: NodeJS.Timeout;
  private frozen = false;
  private attached?: HttpServer;
  private readonly upgrade = (
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ) => this.handleUpgrade(req, socket, head);

  constructor(readonly options: SharedDraftOptions) {
    this.hocuspocus = new Hocuspocus<Context>({
      quiet: true,
      timeout: 20_000,
      debounce: 0,
      maxDebounce: 0,
      flushDelay: false,
      maxUnauthenticatedQueueSize: MAX_MESSAGE,
      maxUnauthenticatedQueueMessages: 16,
      maxPendingDocuments: 1,
      onConnect: async ({ request, socketId, context }) => {
        this.assertRequest(request);
        if (context.transport) this.transports.set(socketId, context.transport);
      },
      onAuthenticate: async ({
        documentName,
        token,
        request,
        socketId,
        connectionConfig,
      }) => {
        this.assertAvailable();
        this.assertRequest(request);
        const ticket = this.tickets.get(sha(token));
        this.tickets.delete(sha(token));
        if (
          !ticket ||
          ticket.expires < Date.now() ||
          documentName !== this.documentName(ticket.taskId)
        )
          throw fail("协作许可已失效，请重新连接");
        const sessionToken = this.cookie(request.headers.get("cookie") ?? "");
        const current = this.options.auth.session(sessionToken);
        if (
          !current ||
          current.record.id !== ticket.sessionId ||
          current.user.id !== ticket.userId
        )
          throw fail("登录身份已改变，请重新连接");
        this.assertTicket(ticket);
        const prior = this.socketTask.get(socketId);
        if (prior) throw fail("每个连接只允许一份共享文稿");
        if (
          !this.reservations.has(ticket.taskId) &&
          this.reservations.size >= (options.maxDocuments ?? 2)
        )
          throw fail("当前最多同时编辑两份共享文稿", 429);
        const peers = this.reservations.get(ticket.taskId) ?? new Set<string>();
        peers.add(socketId);
        this.reservations.set(ticket.taskId, peers);
        this.socketTask.set(socketId, ticket.taskId);
        connectionConfig.readOnly = !ticket.canWrite;
        return {
          ...ticket,
          token: sessionToken,
          user: this.user(ticket.userId, current.user.username),
        };
      },
      onLoadDocument: async ({ documentName, context }) => {
        this.assertTicket(context);
        const checkpoint = this.ensure(context.taskId, context.userId);
        if (documentName !== this.documentName(context.taskId))
          throw fail("共享文稿标识不匹配");
        return Buffer.from(checkpoint.state, "base64");
      },
      connected: async ({ connection, context }) => {
        this.contexts.set(connection, context);
        this.sendSaved(connection, context.taskId);
      },
      beforeHandleMessage: async ({ context, update }) => {
        this.assertAvailable();
        this.assertTicket(context);
        if (update.byteLength > MAX_MESSAGE) throw fail("协作数据过大", 413);
      },
      beforeSync: async ({ context, type, payload }) => {
        this.assertAvailable();
        this.assertTicket(context);
        if (type !== 1 && type !== 2) return;
        this.persistUpdate(context, payload);
      },
      afterHandleMessage: async ({ document, context }) => {
        document.broadcastStateless(JSON.stringify(this.saved(context.taskId)));
      },
      beforeHandleAwareness: async ({ states, context }) => {
        if (!context) return;
        this.assertTicket(context);
        for (const [clientId, state] of states) {
          const cursor =
            state.cursor && typeof state.cursor === "object"
              ? state.cursor
              : undefined;
          // Server stamps identity; a browser cannot impersonate another member.
          states.set(clientId, {
            user: context.user,
            ...(cursor ? { cursor } : {}),
          });
        }
      },
      onDisconnect: async ({ socketId, context }) => {
        for (const connection of this.contexts.keys())
          if (connection.socketId === socketId)
            this.contexts.delete(connection);
        this.socketTask.delete(socketId);
        const peers = this.reservations.get(context?.taskId);
        peers?.delete(socketId);
        if (!peers?.size && context?.taskId)
          this.reservations.delete(context.taskId);
      },
    });
    this.timer = setInterval(() => this.revalidate(), 1000);
    this.timer.unref();
  }
  documentName(taskId: string) {
    return `shared-draft:${taskId}`;
  }
  private cookie(header: string) {
    const name = this.options.profile.sessionCookieName ?? "relay_session";
    return (
      header
        .split(";")
        .map((x) => x.trim())
        .find((x) => x.startsWith(`${name}=`))
        ?.slice(name.length + 1) ?? ""
    );
  }
  private user(id: string, name: string) {
    const color = colors[parseInt(sha(id).slice(0, 6), 16) % colors.length];
    return { id, name, color, colorLight: `${color}33` };
  }
  private assertAvailable() {
    if (this.frozen) throw fail("共享文稿正在维护，请稍后重新连接", 503);
  }
  private task(taskId: string, userId: string) {
    const task = this.options.collab.task(taskId, userId);
    assertProjectActive(this.options.store, task.projectId);
    if (task.kind !== "document")
      throw fail("仅 TXT 与 Markdown 文稿支持共同编辑", 400);
    return task;
  }
  private stamp(task: Task, userId: string) {
    const member = this.options.store
      .all<Membership>("membership")
      .find((m) => m.projectId === task.projectId && m.userId === userId);
    const project = this.options.collab.project(task.projectId, userId);
    return JSON.stringify([
      project.ownerId,
      project.visibility,
      member?.id,
      workAccess(this.options.store, task.projectId).revision,
      canWriteWork(this.options.store, task.projectId, userId),
    ]);
  }
  private assertTicket(ticket: Ticket) {
    const record = this.options.store
      .all<{ id: string; userId: string; expiresAt: string }>("session")
      .find((s) => s.id === ticket.sessionId);
    if (
      !record ||
      record.userId !== ticket.userId ||
      Date.parse(record.expiresAt) <= Date.now()
    )
      throw fail("登录已结束，本地草稿已保留");
    const task = this.task(ticket.taskId, ticket.userId);
    if (this.stamp(task, ticket.userId) !== ticket.stamp)
      throw fail("项目权限已改变，请重新检查后连接");
  }
  private assertRequest(request: Request) {
    if (
      new URL(request.url).pathname !== SHARED_DRAFT_WS_PATH ||
      new URL(request.url).search
    )
      throw fail("协作地址无效");
    if (!this.options.profile.origins.has(request.headers.get("origin") ?? ""))
      throw fail("协作来源不被允许");
  }
  private checkpoint(taskId: string) {
    return this.options.store.get<Checkpoint>(
      CHECKPOINT,
      `shared-draft:${taskId}`,
    );
  }
  private document(row: Checkpoint) {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Buffer.from(row.state, "base64"));
    doc.getText("content");
    return doc;
  }
  private ensure(taskId: string, actor: string): Checkpoint {
    const task = this.task(taskId, actor);
    try {
      return this.checkpoint(taskId);
    } catch (error: any) {
      if (error.statusCode !== 404) throw error;
    }
    this.assertAvailable();
    const seed = this.options.seedDocument(taskId);
    if (Buffer.byteLength(seed.content, "utf8") > SHARED_DRAFT_LIMIT)
      throw fail("原文稿超过共同编辑上限", 413);
    const doc = new Y.Doc();
    doc.getText("content").insert(0, seed.content);
    try {
      return this.options.store.put<Checkpoint>(CHECKPOINT, {
        id: `shared-draft:${taskId}`,
        taskId,
        projectId: task.projectId,
        epoch: randomUUID(),
        revision: 0,
        state: b64(Y.encodeStateAsUpdate(doc)),
        stateVector: b64(Y.encodeStateVector(doc)),
        hash: sha(seed.content),
        parentVersionId: seed.parentVersionId,
        updatedAt: new Date().toISOString(),
      });
    } finally {
      doc.destroy();
    }
  }
  state(taskId: string, actor: string): SharedDraftState {
    const row = this.ensure(taskId, actor),
      doc = this.document(row);
    try {
      return {
        taskId,
        epoch: row.epoch,
        content: doc.getText("content").toString(),
        hash: row.hash,
        revision: row.revision,
        stateVector: row.stateVector,
        parentVersionId: row.parentVersionId,
        updatedAt: row.updatedAt,
        canWrite: canWriteWork(this.options.store, row.projectId, actor),
      };
    } finally {
      doc.destroy();
    }
  }
  issueTicket(taskId: string, sessionToken: string): SharedDraftTicket {
    this.assertAvailable();
    const current = this.options.auth.session(sessionToken);
    if (!current) throw fail("请先登录", 401);
    const state = this.state(taskId, current.user.id),
      task = this.task(taskId, current.user.id);
    for (const [key, t] of this.tickets)
      if (t.expires <= Date.now()) this.tickets.delete(key);
    if (this.tickets.size >= 100) throw fail("连接请求过多，请稍后再试", 429);
    const token = randomBytes(32).toString("base64url"),
      expires = Date.now() + 30_000;
    this.tickets.set(sha(token), {
      taskId,
      userId: current.user.id,
      sessionId: current.record.id,
      stamp: this.stamp(task, current.user.id),
      expires,
      canWrite: state.canWrite,
    });
    return {
      token,
      expiresAt: new Date(expires).toISOString(),
      documentName: this.documentName(taskId),
      state,
      user: this.user(current.user.id, current.user.username),
    };
  }
  private persistUpdate(context: Context, update: Uint8Array) {
    if (update.byteLength > MAX_MESSAGE) throw fail("协作数据过大", 413);
    // Build from the latest durable state, including concurrent connections whose
    // accepted update may not have reached Hocuspocus' live document yet.
    this.options.store.transaction(() => {
      this.assertTicket(context);
      const previous = this.checkpoint(context.taskId),
        candidate = this.document(previous);
      try {
        try {
          Y.applyUpdate(candidate, update);
        } catch {
          throw fail("协作数据格式无效", 400);
        }
        if (
          candidate.share.size !== 1 ||
          !(candidate.share.get("content") instanceof Y.Text)
        )
          throw fail("共享文稿只接受文本", 400);
        if (candidate.store.pendingStructs || candidate.store.pendingDs)
          throw fail("离线变更缺少基线，请保留本地稿并重新连接");
        const content = candidate.getText("content").toString(),
          state = Y.encodeStateAsUpdate(candidate),
          vector = b64(Y.encodeStateVector(candidate));
        if (
          Buffer.byteLength(content, "utf8") > SHARED_DRAFT_LIMIT ||
          state.byteLength > MAX_STATE
        )
          throw fail("共享文稿超过大小限制，本地稿已保留", 413);
        if (Buffer.from(state).equals(Buffer.from(previous.state, "base64")))
          return;
        if (!context.canWrite)
          throw fail("当前只有阅读权限，本地稿已保留", 403);
        const at = new Date().toISOString(),
          revision = previous.revision + 1;
        this.options.store.put<DraftUpdate>(UPDATE, {
          id: `shared-draft-update:${context.taskId}:${revision}`,
          taskId: context.taskId,
          projectId: previous.projectId,
          epoch: previous.epoch,
          revision,
          update: b64(update),
          createdById: context.userId,
          createdAt: at,
        });
        this.options.store.put<Checkpoint>(CHECKPOINT, {
          ...previous,
          revision,
          state: b64(state),
          stateVector: vector,
          hash: sha(content),
          updatedAt: at,
        });
        // A complete Yjs checkpoint includes deletion history; retain only the
        // most recent 32 updates so repeated typing cannot grow backups forever.
        const expired = this.options.store.db
          .prepare(
            "SELECT id FROM objects WHERE kind='shared_draft_update' AND json_extract(body,'$.taskId')=? AND json_extract(body,'$.revision')<=?",
          )
          .all(context.taskId, revision - 32) as { id: string }[];
        for (const row of expired) this.options.store.delete(UPDATE, row.id);
      } finally {
        candidate.destroy();
      }
    });
  }
  snapshot(
    taskId: string,
    actor: string,
    expected: SharedDraftExpected,
  ): SharedDraftSnapshot {
    this.assertAvailable();
    const check = expectedSchema.parse(expected),
      task = this.task(taskId, actor);
    if (!canWriteWork(this.options.store, task.projectId, actor))
      throw fail("保存固定版本需要项目写入许可", 403);
    return this.options.store.transaction(() => {
      const state = this.state(taskId, actor);
      if (
        state.revision !== check.revision ||
        state.stateVector !== check.stateVector
      )
        throw fail("共享文稿已更新，请查看最新内容后再保存");
      return this.options.store.put<SharedDraftSnapshot>(SNAPSHOT, {
        id: randomUUID(),
        taskId,
        projectId: task.projectId,
        epoch: state.epoch,
        revision: state.revision,
        stateVector: state.stateVector,
        content: state.content,
        hash: state.hash,
        parentVersionId: state.parentVersionId,
        createdById: actor,
        createdAt: new Date().toISOString(),
      });
    });
  }
  private sendSaved(connection: Connection<Context>, taskId: string) {
    connection.sendStateless(JSON.stringify(this.saved(taskId)));
  }
  private saved(taskId: string): SharedDraftSaved {
    const row = this.checkpoint(taskId);
    return {
      type: "persisted",
      revision: row.revision,
      stateVector: row.stateVector,
      hash: row.hash,
      updatedAt: row.updatedAt,
    };
  }
  revalidate() {
    for (const [connection, context] of this.contexts) {
      try {
        this.assertAvailable();
        this.assertTicket(context);
      } catch {
        connection.webSocket.close(
          4403,
          "权限或登录已改变；本地草稿保留，请重新连接",
        );
        connection.close({
          code: 4403,
          reason: "权限或登录已改变；本地草稿保留，请重新连接",
        });
      }
    }
  }
  private releaseTransport(ws: WebSocket) {
    for (const [socketId, transport] of this.transports) {
      if (transport !== ws) continue;
      this.transports.delete(socketId);
      const taskId = this.socketTask.get(socketId);
      this.socketTask.delete(socketId);
      if (!taskId) continue;
      const peers = this.reservations.get(taskId);
      peers?.delete(socketId);
      if (!peers?.size) this.reservations.delete(taskId);
    }
  }
  /** Attach only to the existing Fastify server; creates no listener or port. */
  attach(server: HttpServer) {
    if (this.attached) throw Error("共享文稿已接线");
    this.attached = server;
    server.on("upgrade", this.upgrade);
  }
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    if (req.url?.split("?")[0] !== SHARED_DRAFT_WS_PATH) return false;
    try {
      this.assertAvailable();
      validateServiceRequest(this.options.profile, {
        headers: req.headers,
        raw: req,
        ip: req.socket.remoteAddress ?? "",
        method: "GET",
        routeOptions: { url: SHARED_DRAFT_WS_PATH, config: {} },
      } as FastifyRequest);
      const origin = req.headers.origin;
      if (
        !origin ||
        !this.options.profile.origins.has(origin) ||
        req.url !== SHARED_DRAFT_WS_PATH
      )
        throw fail("协作来源或地址无效");
      if (!this.options.auth.session(this.cookie(req.headers.cookie ?? "")))
        throw fail("请先登录", 401);
      if (this.sockets.size >= (this.options.maxClients ?? 5))
        throw fail("当前最多五个共同编辑连接", 429);
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.sockets.add(ws);
        ws.on("close", () => {
          this.sockets.delete(ws);
          this.releaseTransport(ws);
        });
        ws.on("error", () => {});
        const request = new Request(`${origin}${SHARED_DRAFT_WS_PATH}`, {
          headers: Object.entries(req.headers)
            .filter(([, v]) => v !== undefined)
            .map(
              ([k, v]) =>
                [k, Array.isArray(v) ? v.join(",") : v!] as [string, string],
            ),
        });
        // v4's runtime-neutral ClientConnection does not install ws listeners.
        const client = this.hocuspocus.handleConnection(ws, request, {
          transport: ws,
        } as Context);
        ws.on("message", (data) => {
          const bytes = Array.isArray(data)
            ? Buffer.concat(data)
            : data instanceof ArrayBuffer
              ? Buffer.from(data)
              : data;
          client.handleMessage(new Uint8Array(bytes));
        });
        ws.on("close", (code, reason) =>
          client.handleClose({ code, reason: reason.toString() }),
        );
        ws.on("pong", () => client.touch());
      });
    } catch (error: any) {
      const status =
        error.statusCode === 401 ? 401 : error.statusCode === 429 ? 429 : 403;
      socket.end(
        `HTTP/1.1 ${status} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
      );
    }
    return true;
  }
  /** Freezes admission before disconnecting. Every accepted update is already
   * committed; verify live state has no unpersisted write before backing up. */
  async freezeAndFlush() {
    this.frozen = true;
    this.tickets.clear();
    await Promise.all(
      [...this.contexts.keys()].map((connection) =>
        connection.waitForPendingMessages(),
      ),
    );
    for (const doc of this.hocuspocus.documents.values()) {
      const taskId = doc.name.slice("shared-draft:".length),
        row = this.checkpoint(taskId);
      if (sha(doc.getText("content").toString()) !== row.hash)
        throw Error("共享文稿仍在排空，备份不能开始");
    }
    await Promise.all(
      [...this.sockets].map(
        (ws) =>
          new Promise<void>((resolve) => {
            ws.once("close", () => resolve());
            ws.close(1012, "维护中，本地稿已保留");
            ws.terminate();
          }),
      ),
    );
    this.hocuspocus.closeConnections();
    this.hocuspocus.flushPendingStores();
    return {
      frozen: true as const,
      documents: this.options.store.all<Checkpoint>(CHECKPOINT).length,
      clients: this.sockets.size,
    };
  }
  resume() {
    this.frozen = false;
  }
  async close() {
    await this.freezeAndFlush();
    clearInterval(this.timer);
    this.attached?.off("upgrade", this.upgrade);
    for (const doc of this.hocuspocus.documents.values()) doc.destroy();
    this.wss.close();
  }
}

export function registerSharedDraftRoutes(
  app: FastifyInstance,
  drafts: SharedDrafts,
  access: {
    userId: (req: FastifyRequest) => string;
    sessionToken: (req: FastifyRequest) => string;
  },
) {
  app.get("/api/tasks/:id/shared-draft", async (req) =>
    drafts.state((req.params as { id: string }).id, access.userId(req)),
  );
  app.post("/api/tasks/:id/shared-draft/ticket", async (req) => {
    z.object({})
      .strict()
      .parse(req.body ?? {});
    return drafts.issueTicket(
      (req.params as { id: string }).id,
      access.sessionToken(req),
    );
  });
  app.post("/api/tasks/:id/shared-draft/snapshot", async (req) =>
    drafts.snapshot(
      (req.params as { id: string }).id,
      access.userId(req),
      expectedSchema.parse(req.body),
    ),
  );
}
