import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth } from "../apps/server/src/auth.js";
import { AccountInvitations } from "../apps/server/src/account-invitations.js";
import { createApp } from "../apps/server/src/app.js";
import { createMockHostEngine } from "./mock-host-engine.js";
import {
  DEFAULT_SOCIAL_LIMITS,
  readSocialLimits,
} from "../apps/server/src/social-limits.js";
async function fixture(maxAccounts = 20) {
  const root = mkdtempSync(join(tmpdir(), "tongzhou-account-invitations-")),
    engine = createMockHostEngine(root),
    auth = new Auth(engine.store, Date.now, 10000, maxAccounts),
    owner = auth.bootstrap(
      auth.prepareBootstrap()!,
      "内测负责人",
      "isolated-test-password",
    ),
    limits = { ...DEFAULT_SOCIAL_LIMITS, maxAccounts },
    invitations = new AccountInvitations(auth, limits),
    app = await createApp(
      engine,
      4317,
      undefined,
      undefined,
      undefined,
      limits,
    );
  const call = (
    path: string,
    payload?: any,
    actor?: any,
    csrf = true,
    origin = "http://127.0.0.1:4317",
  ) =>
    app.inject({
      url: path,
      method: payload === undefined ? "GET" : "POST",
      headers: {
        host: "127.0.0.1:4317",
        origin,
        ...(actor
          ? {
              cookie: `relay_session=${actor.token}`,
              ...(csrf ? { "x-relay-csrf": actor.csrf } : {}),
            }
          : {}),
      },
      payload,
    });
  return {
    root,
    engine,
    auth,
    owner,
    limits,
    invitations,
    app,
    call,
    close: async () => {
      await app.close();
      await engine.shutdown();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
describe("邀请建号和内测容量", () => {
  it("默认20账号/10项目/20群，配置仅由服务管理且拒绝无效值", () => {
    expect(readSocialLimits({})).toEqual({
      maxAccounts: 20,
      maxProjectMembers: 10,
      maxGroupMembers: 20,
    });
    expect(
      readSocialLimits({
        RELAY_MAX_ACCOUNTS: "40",
        RELAY_MAX_PROJECT_MEMBERS: "12",
        RELAY_MAX_GROUP_MEMBERS: "50",
      }),
    ).toEqual({ maxAccounts: 40, maxProjectMembers: 12, maxGroupMembers: 50 });
    for (const value of ["0", "1", "-2", "1.2", "bad", "1001"])
      expect(() => readSocialLimits({ RELAY_MAX_ACCOUNTS: value })).toThrow();
  });
  it("邀请只使用一次，错误输入不耗掉资格；清单不返回token/hash", async () => {
    const f = await fixture();
    try {
      const invite = f.invitations.create(f.owner.user.id, { label: "朋友甲" });
      expect(invite.linkPath).toBe(`/#join/${invite.token}`);
      const preview = f.invitations.preview(invite.token);
      expect(preview.disclosure).toContain("不会自动");
      expect(() =>
        f.invitations.accept({
          token: invite.token,
          username: "!",
          password: "bad",
        }),
      ).toThrow();
      expect(f.auth.users()).toHaveLength(1);
      expect(f.invitations.preview(invite.token).capacityAvailable).toBe(true);
      const accepted = f.invitations.accept({
        token: invite.token,
        username: "朋友甲",
        password: "isolated-test-password",
      });
      expect(accepted.user).not.toHaveProperty("passwordHash");
      expect(f.auth.session(accepted.token)?.user.id).toBe(accepted.user.id);
      expect(() =>
        f.invitations.accept({
          token: invite.token,
          username: "朋友乙",
          password: "isolated-test-password",
        }),
      ).toThrow();
      expect(f.auth.users()).toHaveLength(2);
      const listing = JSON.stringify(f.invitations.list(f.owner.user.id));
      expect(listing).not.toContain(invite.token);
      expect(listing).not.toContain("tokenHash");
      expect(f.engine.store.all("membership")).toHaveLength(0);
      expect(f.engine.store.all("friendship")).toHaveLength(0);
      expect(f.engine.store.all("run")).toHaveLength(0);
    } finally {
      await f.close();
    }
  });
  it("达到容量时接受失败不消耗另一个邀请；撤销和过期均失效", async () => {
    const f = await fixture(2);
    try {
      const a = f.invitations.create(f.owner.user.id, {}),
        b = f.invitations.create(f.owner.user.id, {});
      f.invitations.accept({
        token: a.token,
        username: "容量甲",
        password: "isolated-test-password",
      });
      expect(() =>
        f.invitations.accept({
          token: b.token,
          username: "容量乙",
          password: "isolated-test-password",
        }),
      ).toThrow("已满");
      expect(f.engine.store.get<any>("account_invitation", b.id).state).toBe(
        "pending",
      );
      expect(f.auth.users()).toHaveLength(2);
      f.invitations.revoke(f.owner.user.id, b.id);
      expect(() => f.invitations.preview(b.token)).toThrow();
      const used = f.engine.store.get<any>("account_invitation", a.id);
      expect(used.state).toBe("used");
    } finally {
      await f.close();
    }
    const g = await fixture();
    try {
      const invite = g.invitations.create(g.owner.user.id, {});
      g.engine.store.put("account_invitation", {
        ...g.engine.store.get<any>("account_invitation", invite.id),
        expiresAt: new Date(0).toISOString(),
      });
      expect(() => g.invitations.preview(invite.token)).toThrow();
    } finally {
      await g.close();
    }
  });
  it("只有平台负责人可发建号邀请；修改有CSRF且对外来源受限", async () => {
    const f = await fixture();
    try {
      expect((await f.call("/api/account-invitations", {})).statusCode).toBe(
        401,
      );
      expect(
        (await f.call("/api/account-invitations", {}, f.owner, false))
          .statusCode,
      ).toBe(403);
      expect(
        (
          await f.call(
            "/api/account-invitations",
            {},
            f.owner,
            true,
            "https://evil.example",
          )
        ).statusCode,
      ).toBe(403);
      const invited = f.auth.registerInvited(
          "普通成员",
          "isolated-test-password",
        ),
        member = {
          user: f.auth.publicUser(invited),
          ...f.auth.createSession(invited.id),
        };
      expect(
        (await f.call("/api/account-invitations", {}, member)).statusCode,
      ).toBe(404);
      expect(f.engine.store.all("account_invitation")).toHaveLength(0);
      const result = await f.call(
        "/api/account-invitations",
        { label: "无邀请码链接" },
        f.owner,
      );
      expect(result.statusCode).toBe(200);
      expect(result.json().linkPath).toContain("#join/");
    } finally {
      await f.close();
    }
  });
  it("公开接收不覆盖现有登录；无Cookie的新用户获独立HttpOnly会话", async () => {
    const f = await fixture();
    try {
      const invitation = f.invitations.create(f.owner.user.id, {}),
        payload = {
          token: invitation.token,
          username: "新朋友",
          password: "isolated-test-password",
        };
      const blocked = await f.call(
        "/api/account-invitations/accept",
        payload,
        f.owner,
      );
      expect(blocked.statusCode).toBe(409);
      expect(blocked.headers["set-cookie"]).toBeUndefined();
      expect(f.auth.users()).toHaveLength(1);
      expect(f.invitations.preview(invitation.token).capacityAvailable).toBe(
        true,
      );
      const accepted = await f.call("/api/account-invitations/accept", payload);
      expect(accepted.statusCode).toBe(200);
      expect(accepted.json().user.username).toBe("新朋友");
      expect(accepted.json()).not.toHaveProperty("token");
      expect(String(accepted.headers["set-cookie"])).toContain("HttpOnly");
      expect(String(accepted.headers["set-cookie"])).toContain(
        "SameSite=Strict",
      );
      expect(f.auth.session(f.owner.token)?.user.id).toBe(f.owner.user.id);
      expect(
        (
          await f.call("/api/account-invitations/accept", {
            ...payload,
            username: "不能重复",
          })
        ).statusCode,
      ).toBe(404);
    } finally {
      await f.close();
    }
  });
});
