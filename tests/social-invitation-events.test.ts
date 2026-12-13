import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { z } from "zod";
import { Store, id, now } from "../apps/server/src/store.js";
import { Auth } from "../apps/server/src/auth.js";
import { Social } from "../apps/server/src/social.js";
import { socialRoutes } from "../apps/server/src/social-routes.js";
import type { SocialInvitation } from "../packages/contracts/src/social.js";

type Actor = { user: { id: string }; token: string; csrf: string };

async function until(check: () => boolean) {
  const deadline = Date.now() + 4000;
  while (!check()) {
    if (Date.now() > deadline) throw Error("等待社交事件超时");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "tongzhou-invitation-events-"));
  const store = new Store(root), auth = new Auth(store), bus = new EventEmitter();
  const owner = auth.bootstrap(auth.prepareBootstrap()!, "事件甲", "isolated-test-password");
  const users: Actor[] = [owner, ...["事件乙", "事件丙", "事件丁", "事件戊"].map((username) => {
    const user = { ...store.get<any>("user", owner.user.id), id: id(), username, createdAt: now() };
    store.put("user", user);
    return { user: auth.publicUser(user), ...auth.createSession(user.id) };
  })];
  const [a, b, c, d, e] = users, social = new Social(store, auth, bus), app = Fastify();
  await app.register(cookie);
  const actor = (req: any) => {
    const session = auth.session(req.cookies.relay_session);
    if (!session) throw Object.assign(Error("请先登录"), { statusCode: 401 });
    return session.user.id;
  };
  app.addHook("preHandler", async (req) => {
    const session = auth.session((req as any).cookies.relay_session);
    actor(req);
    if (req.method === "POST" && !auth.csrfValid(session!.record, req.headers["x-relay-csrf"]))
      throw Object.assign(Error("请求校验失败"), { statusCode: 403 });
  });
  app.setErrorHandler((error: any, _req, reply) => {
    reply.code(error.statusCode ?? (error instanceof z.ZodError ? 400 : 500)).send({ error: error.message });
  });
  socialRoutes(app, social, actor);
  const call = (path: string, who: Actor, body?: Record<string, unknown>) => app.inject({
    url: path, method: body === undefined ? "GET" : "POST",
    headers: { cookie: `relay_session=${who.token}`, "x-relay-csrf": who.csrf }, payload: body,
  });
  const friend = (from: Actor, to: Actor) => {
    const request = social.createFriendRequest(from.user.id, { targetUserId: to.user.id, clientId: id() });
    social.decideFriendRequest(request.id, to.user.id, "accept");
  };
  friend(a, b); friend(b, c); friend(a, e);
  const group = social.createConversation(a.user.id, { kind: "group", title: "事件隔离群", inviteeIds: [b.user.id], clientId: id() });
  const message = social.sendMessage(group.id, a.user.id, { text: "解散或移出前的旧历史", clientId: id() });
  const accepted = social.invitations(b.user.id).find((item) => item.conversationId === group.id)!;
  social.decideInvitation(accepted.id, b.user.id, "accept");
  const history = social.requestHistory(group.id, b.user.id);
  social.decideHistory(group.id, history.id, a.user.id, "approve");
  social.setRole(group.id, a.user.id, b.user.id, { role: "admin" });
  const pending = social.invite(group.id, b.user.id, { targetUserId: c.user.id, clientId: id() });
  const ownerPending = social.invite(group.id, a.user.id, { targetUserId: e.user.id, clientId: id() });
  const streams: { response: IncomingMessage; close: () => void; changed: () => number; frames: string[] }[] = [];
  const subscribe = async () => {
    await app.listen({ host: "127.0.0.1", port: 0 });
    const port = (app.server.address() as { port: number }).port;
    for (const user of users) {
      const request = httpRequest({ host: "127.0.0.1", port, path: "/api/social/events", headers: { cookie: `relay_session=${user.token}` } });
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        request.once("response", resolve); request.once("error", reject); request.end();
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toBe("text/event-stream");
      const frames: string[] = [];
      let buffer = "";
      response.on("data", (chunk: Buffer) => {
        buffer += chunk.toString();
        let end: number;
        while ((end = buffer.indexOf("\n\n")) >= 0) {
          const frame = buffer.slice(0, end); buffer = buffer.slice(end + 2);
          if (frame.startsWith("event:")) frames.push(frame);
        }
      });
      streams.push({ response, frames, changed: () => frames.length - 1,
        close: () => { response.destroy(); request.destroy(); } });
      await until(() => frames.length === 1);
      expect(frames[0]).toBe("event: refresh\ndata: {}");
    }
    return streams;
  };
  const expectChanges = async (counts: number[]) => {
    await until(() => streams.every((stream, index) => stream.changed() >= counts[index]));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(streams.map((stream) => stream.changed())).toEqual(counts);
    for (const stream of streams) expect(stream.frames.every((frame) => frame === "event: refresh\ndata: {}")).toBe(true);
  };
  const state = () => Object.fromEntries([
    "social_conversation", "social_membership", "social_message", "social_invitation",
    "social_history_request", "social_history_grant", "social_receipt",
  ].map((kind) => [kind, store.all(kind)]));
  return { store, social, a, b, c, d, e, group, message, accepted, pending, ownerPending, history,
    call, subscribe, expectChanges, state, close: async () => {
      streams.forEach((stream) => stream.close());
      await app.close(); store.close(); rmSync(root, { recursive: true, force: true });
    } };
}

describe("群邀请取消后的真实个人SSE：仅提交成功才刷新相关用户，零模型", () => {
  it("解散通知两位未入群收件人一次，保留原成员历史和已处理邀请", async () => {
    const f = await fixture();
    try {
      const acceptedBefore = f.store.get<SocialInvitation>("social_invitation", f.accepted.id);
      const historyBefore = f.store.all("social_history_grant");
      const receiptsBefore = f.store.all("social_receipt");
      const pendingBefore = new Map([f.pending, f.ownerPending].map((item) => [item.id, f.store.get<SocialInvitation>("social_invitation", item.id)]));
      await f.subscribe();
      const result = await f.call(`/api/social/conversations/${f.group.id}/dissolve`, f.a, {});
      expect(result.statusCode).toBe(200);
      expect(result.json()).toMatchObject({ id: f.group.id, dissolvedAt: expect.any(String), canSend: false });
      await f.expectChanges([1, 1, 1, 0, 1]);
      for (const [invitation, recipient] of [[f.pending, f.c], [f.ownerPending, f.e]] as const) {
        expect(f.store.get<SocialInvitation>("social_invitation", invitation.id)).toEqual({ ...pendingBefore.get(invitation.id), state: "cancelled", decidedAt: expect.any(String) });
        expect((await f.call(`/api/social/invitations/${invitation.id}/accept`, recipient, {})).statusCode).toBe(409);
        expect((await f.call(`/api/social/conversations/${f.group.id}`, recipient)).statusCode).toBe(404);
        expect(f.social.invitations(recipient.user.id)).toEqual([]);
      }
      for (const original of [f.a, f.b]) {
        const readable = await f.call(`/api/social/conversations/${f.group.id}/messages`, original);
        expect(readable.statusCode).toBe(200);
        expect(readable.json().items.map((item: any) => item.id)).toEqual([f.message.id]);
      }
      expect(f.store.get("social_invitation", f.accepted.id)).toEqual(acceptedBefore);
      expect(f.store.all("social_history_grant")).toEqual(historyBefore);
      expect(f.store.all("social_receipt")).toEqual(receiptsBefore);
      await f.expectChanges([1, 1, 1, 0, 1]);
    } finally { await f.close(); }
  });

  it.each(["移出管理员", "管理员主动退群"] as const)("%s只取消其本群待邀请，收件人收到一次刷新", async (operation) => {
    const f = await fixture();
    try {
      const other = f.social.createConversation(f.a.user.id, { kind: "group", title: "另一群", inviteeIds: [f.b.user.id], clientId: id() });
      const invitation = f.social.invitations(f.b.user.id).find((item) => item.conversationId === other.id)!;
      f.social.decideInvitation(invitation.id, f.b.user.id, "accept");
      f.social.setRole(other.id, f.a.user.id, f.b.user.id, { role: "admin" });
      const otherPending = f.social.invite(other.id, f.b.user.id, { targetUserId: f.c.user.id, clientId: id() });
      const ownerPendingBefore = f.store.get("social_invitation", f.ownerPending.id);
      const otherPendingBefore = f.store.get("social_invitation", otherPending.id);
      const pendingBefore = f.store.get<SocialInvitation>("social_invitation", f.pending.id);
      const receiptsBefore = f.store.all("social_receipt");
      const grantsBefore = f.store.all("social_history_grant"), historyBefore = f.store.all("social_history_request");
      await f.subscribe();
      const route = `/api/social/conversations/${f.group.id}` + (operation === "移出管理员" ? `/members/${f.b.user.id}/remove` : "/leave");
      const result = await f.call(route, operation === "移出管理员" ? f.a : f.b, {});
      expect(result.statusCode).toBe(200); expect(result.json()).toEqual({ ok: true });
      await f.expectChanges([1, 1, 1, 0, 0]);
      expect(f.store.get<SocialInvitation>("social_invitation", f.pending.id)).toEqual({ ...pendingBefore, state: "cancelled", decidedAt: expect.any(String) });
      expect((await f.call(`/api/social/invitations/${f.pending.id}/accept`, f.c, {})).statusCode).toBe(409);
      expect((await f.call(`/api/social/conversations/${f.group.id}/messages`, f.b)).statusCode).toBe(404);
      expect(f.social.messages(f.group.id, f.a.user.id).items.map((item) => item.id)).toEqual([f.message.id]);
      expect(f.store.get("social_invitation", f.ownerPending.id)).toEqual(ownerPendingBefore);
      expect(f.store.get("social_invitation", otherPending.id)).toEqual(otherPendingBefore);
      expect(f.store.get("social_invitation", f.accepted.id)).toMatchObject({ state: "accepted" });
      expect(f.store.all("social_history_grant")).toEqual(grantsBefore);
      expect(f.store.all("social_history_request")).toEqual(historyBefore);
      expect(f.store.all("social_receipt")).toEqual(receiptsBefore);
      await f.expectChanges([1, 1, 1, 0, 0]);
    } finally { await f.close(); }
  });

  it.each(["解散", "移出管理员", "管理员主动退群"] as const)("%s事务中取消写入失败时，所有个人订阅无刷新且历史原样回滚", async (operation) => {
    const f = await fixture();
    try {
      f.social.setHistory(f.group.id, f.a.user.id, f.b.user.id, false);
      f.social.requestHistory(f.group.id, f.b.user.id);
      const before = f.state();
      await f.subscribe();
      // A real SQLite failure occurs after the membership/conversation update,
      // proving rollback rather than merely rejecting before the transaction.
      f.store.db.exec(`CREATE TRIGGER reject_invitation_cancel BEFORE INSERT ON objects
        WHEN NEW.kind='social_invitation' AND json_extract(NEW.body,'$.state')='cancelled'
        BEGIN SELECT RAISE(ABORT,'synthetic invitation cancellation failure'); END;`);
      const suffix = operation === "解散" ? "/dissolve" : operation === "移出管理员" ? `/members/${f.b.user.id}/remove` : "/leave";
      const result = await f.call(`/api/social/conversations/${f.group.id}${suffix}`, operation === "管理员主动退群" ? f.b : f.a, {});
      expect(result.statusCode).toBe(500);
      expect(f.state()).toEqual(before);
      await f.expectChanges([0, 0, 0, 0, 0]);
      expect(f.social.member(f.group.id, f.b.user.id).role).toBe("admin");
      expect(f.social.messages(f.group.id, f.a.user.id).items.map((item) => item.id)).toEqual([f.message.id]);
    } finally { await f.close(); }
  });
});
