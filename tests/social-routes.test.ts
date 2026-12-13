import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { request as httpRequest } from "node:http";
import { z } from "zod";
import { Store, id, now } from "../apps/server/src/store.js";
import { Auth } from "../apps/server/src/auth.js";
import { Social } from "../apps/server/src/social.js";
import { socialRoutes } from "../apps/server/src/social-routes.js";
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "tongzhou-social-routes-")),
    store = new Store(root),
    auth = new Auth(store),
    bus = new EventEmitter();
  const a = auth.bootstrap(
    auth.prepareBootstrap()!,
    "路由甲",
    "isolated-test-password",
  );
  const others = ["路由乙", "路由丙"].map((username) => {
    const user = {
      ...store.get<any>("user", a.user.id),
      id: id(),
      username,
      createdAt: now(),
    };
    store.put("user", user);
    return { user: auth.publicUser(user), ...auth.createSession(user.id) };
  });
  const [b, c] = others,
    social = new Social(store, auth, bus),
    app = Fastify();
  await app.register(cookie);
  app.setErrorHandler((e: any, req, reply) => {
    reply
      .code((e as any).statusCode ?? (e instanceof z.ZodError ? 400 : 500))
      .send({ error: e.message });
  });
  const actor = (req: any) => {
    const sess = auth.session(req.cookies.relay_session);
    if (!sess) throw Object.assign(Error("请先登录"), { statusCode: 401 });
    return sess.user.id;
  };
  app.addHook("preHandler", async (req) => {
    const sess = auth.session((req as any).cookies.relay_session);
    actor(req);
    if (
      !["GET", "HEAD", "OPTIONS"].includes(req.method) &&
      !auth.csrfValid(sess!.record, req.headers["x-relay-csrf"])
    )
      throw Object.assign(Error("请求校验失败"), { statusCode: 403 });
  });
  socialRoutes(app, social, actor);
  const call = (url: string, who: any = a, payload?: any, csrf = true) =>
    app.inject({
      url,
      method: payload === undefined ? "GET" : "POST",
      headers: {
        cookie: `relay_session=${who.token}`,
        ...(csrf ? { "x-relay-csrf": who.csrf } : {}),
      },
      payload,
    });
  const friend = async (from: any, to: any) => {
    const r = await call("/api/social/friend-requests", from, {
      targetUserId: to.user.id,
      clientId: id(),
    });
    expect(r.statusCode).toBe(200);
    const accepted = await call(
      `/api/social/friend-requests/${r.json().id}/accept`,
      to,
      {},
    );
    expect(accepted.statusCode).toBe(200);
  };
  return {
    root,
    store,
    auth,
    bus,
    social,
    app,
    a,
    b,
    c,
    call,
    friend,
    close: async () => {
      await app.close();
      store.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
async function until(fn: () => boolean) {
  const deadline = Date.now() + 4000;
  while (!fn()) {
    if (Date.now() > deadline) throw Error("等待超时");
    await new Promise((r) => setTimeout(r, 10));
  }
}
describe("社交HTTP与个人事件鉴权", () => {
  it("登录与CSRF统一；精确名片无认证字段或平台目录", async () => {
    const f = await fixture();
    try {
      expect((await f.app.inject("/api/social/profile")).statusCode).toBe(401);
      const profile = (await f.call("/api/social/profile", f.b)).json();
      const found = await f.call(`/api/social/profiles/${profile.tongzhouId}`);
      expect(found.json()).toMatchObject({
        userId: f.b.user.id,
        nickname: "路由乙",
      });
      expect(JSON.stringify(found.json())).not.toContain("passwordHash");
      expect((await f.call("/api/social/profiles/")).statusCode).toBe(400);
      expect(
        (
          await f.call(
            "/api/social/friend-requests",
            f.a,
            { targetUserId: f.b.user.id, clientId: id() },
            false,
          )
        ).statusCode,
      ).toBe(403);
      expect(f.store.all("friend_request")).toHaveLength(0);
    } finally {
      await f.close();
    }
  });
  it("三账号通过路由互加好友；私聊正文、引用和成员仅双方可见", async () => {
    const f = await fixture();
    try {
      await f.friend(f.a, f.b);
      const created = await f.call("/api/social/conversations", f.a, {
        kind: "direct",
        userId: f.b.user.id,
        clientId: id(),
      });
      expect(created.statusCode).toBe(200);
      const cid = created.json().id,
        m = await f.call(`/api/social/conversations/${cid}/messages`, f.a, {
          clientId: id(),
          text: "隐私消息",
        });
      expect(m.statusCode).toBe(200);
      expect(
        (await f.call(`/api/social/conversations/${cid}/messages`, f.b)).json()
          .items[0].text,
      ).toBe("隐私消息");
      for (const suffix of ["", "/messages", "/members"])
        expect(
          (await f.call(`/api/social/conversations/${cid}${suffix}`, f.c))
            .statusCode,
        ).toBe(404);
      expect((await f.call("/api/social/conversations", f.c)).json()).toEqual(
        [],
      );
      expect(
        (
          await f.call(`/api/social/conversations/${cid}/messages`, f.c, {
            clientId: id(),
            text: "越权发消息",
          })
        ).statusCode,
      ).toBe(404);
    } finally {
      await f.close();
    }
  });
  it("昵称修改只影响本人的社交名片，并经过CSRF和输入校验", async () => {
    const f = await fixture();
    try {
      const profile = (await f.call("/api/social/profile", f.b)).json(),
        originalUser = f.store.get("user", f.b.user.id),
        ownerProfile = (await f.call("/api/social/profile")).json();
      expect(
        (
          await f.call(
            "/api/social/profile",
            f.b,
            { nickname: "新的昵称" },
            false,
          )
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await f.call("/api/social/profile", f.b, {
            nickname: "假的修改",
            userId: f.a.user.id,
          })
        ).statusCode,
      ).toBe(400);
      expect(
        (await f.call("/api/social/profile", f.b, { nickname: " " }))
          .statusCode,
      ).toBe(400);
      const saved = await f.call("/api/social/profile", f.b, {
        nickname: "  新的昵称 ✨  ",
      });
      expect(saved.statusCode).toBe(200);
      expect(saved.json()).toEqual({ ...profile, nickname: "新的昵称 ✨" });
      expect(
        (await f.call(`/api/social/profiles/${profile.tongzhouId}`)).json(),
      ).toEqual(saved.json());
      expect((await f.call("/api/social/profile")).json()).toEqual(
        ownerProfile,
      );
      expect(f.store.get("user", f.b.user.id)).toEqual(originalUser);
    } finally {
      await f.close();
    }
  });
  it("群邀请站内接受、历史批准/撤销、退出再入均经过原身份鉴权", async () => {
    const f = await fixture();
    try {
      await f.friend(f.a, f.b);
      await f.friend(f.a, f.c);
      const group = (
        await f.call("/api/social/conversations", f.a, {
          kind: "group",
          title: "路由群",
          inviteeIds: [f.b.user.id],
          clientId: id(),
        })
      ).json();
      const first = (await f.call("/api/social/invitations", f.b)).json()[0];
      expect(
        (await f.call(`/api/social/invitations/${first.id}/accept`, f.b, {}))
          .statusCode,
      ).toBe(200);
      await f.call(`/api/social/conversations/${group.id}/messages`, f.a, {
        text: "早期材料",
        clientId: id(),
      });
      const invite = (
        await f.call(`/api/social/conversations/${group.id}/invitations`, f.a, {
          targetUserId: f.c.user.id,
          clientId: id(),
        })
      ).json();
      expect(
        (await f.call(`/api/social/invitations/${invite.id}/accept`, f.c, {}))
          .statusCode,
      ).toBe(200);
      expect(
        (
          await f.call(`/api/social/conversations/${group.id}/messages`, f.c)
        ).json().items,
      ).toEqual([]);
      const req = (
        await f.call(
          `/api/social/conversations/${group.id}/history-requests`,
          f.c,
          {},
        )
      ).json();
      expect(
        (
          await f.call(
            `/api/social/conversations/${group.id}/history-requests/${req.id}/approve`,
            f.b,
            {},
          )
        ).statusCode,
      ).toBe(404);
      expect(
        (
          await f.call(
            `/api/social/conversations/${group.id}/history-requests/${req.id}/approve`,
            f.a,
            {},
          )
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await f.call(`/api/social/conversations/${group.id}/messages`, f.c)
        ).json().items,
      ).toHaveLength(1);
      await f.call(
        `/api/social/conversations/${group.id}/members/${f.c.user.id}/history/revoke`,
        f.a,
        {},
      );
      expect(
        (
          await f.call(
            `/api/social/conversations/${group.id}/messages?q=早期`,
            f.c,
          )
        ).json().items,
      ).toEqual([]);
      await f.call(`/api/social/conversations/${group.id}/leave`, f.c, {});
      expect(
        (await f.call(`/api/social/conversations/${group.id}`, f.c)).statusCode,
      ).toBe(404);
    } finally {
      await f.close();
    }
  });
  it("个人事件只有refresh元数据，撤销会话后关闭并清理订阅", async () => {
    const f = await fixture();
    const handles: any[] = [];
    try {
      await f.app.listen({ host: "127.0.0.1", port: 0 });
      const port = (f.app.server.address() as any).port;
      const response = await new Promise<any>((resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port,
            path: "/api/social/events",
            headers: { cookie: `relay_session=${f.b.token}` },
          },
          resolve,
        );
        req.on("error", reject);
        req.end();
        handles.push(req);
      });
      const chunks: string[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk.toString()));
      let ended = false;
      response.on("end", () => {
        ended = true;
      });
      await until(() => chunks.length > 0);
      const before = chunks.length;
      f.social.notify([f.a.user.id]);
      await new Promise((r) => setTimeout(r, 30));
      expect(chunks).toHaveLength(before);
      f.social.notify([f.b.user.id]);
      await until(() => chunks.length > before);
      expect(chunks.join("")).not.toContain("路由");
      expect(chunks.join("")).toContain("data: {}");
      const count = chunks.length;
      f.auth.revoke(f.b.token);
      f.social.notify([f.b.user.id]);
      await until(() => ended);
      expect(chunks).toHaveLength(count);
      await until(() => f.bus.listenerCount("social-event") === 0);
      expect((await f.call("/api/social/friends", f.b)).statusCode).toBe(401);
    } finally {
      handles.forEach((h) => h.destroy());
      await f.close();
    }
  });
});
