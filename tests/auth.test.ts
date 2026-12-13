import { describe, expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Auth } from "../apps/server/src/auth.js";
import { Store } from "../apps/server/src/store.js";

describe("账号输入", () => {
  it("支持两字中文用户名和六位密码，仍拒绝更短密码", async () => {
    const store = new Store(await mkdtemp(join(tmpdir(), "relay-auth-")));
    try {
      const auth = new Auth(store);
      const token = auth.prepareBootstrap()!;
      expect(() => auth.bootstrap(token, "张三", "a1b2c")).toThrow();
      expect(auth.bootstrapNeeded()).toBe(true);
      const owner = auth.bootstrap(token, " 张三 ", "a1b2c3");
      expect(owner.user.username).toBe("张三");
      expect(auth.login("张三", "a1b2c3").user.id).toBe(owner.user.id);
      expect(auth.login(" 张三 ", "a1b2c3").user.id).toBe(owner.user.id);
      expect(() => auth.registerInvited("张三", "a1b2c3")).toThrow("用户名已存在");
    } finally {
      store.close();
    }
  });

  it("邀请账号也支持中文，并保留旧英文账号的大小写无关登录", async () => {
    const store = new Store(await mkdtemp(join(tmpdir(), "relay-auth-")));
    try {
      const auth = new Auth(store);
      auth.bootstrap(auth.prepareBootstrap()!, "owner", "old-password-123");
      const teammate = auth.registerInvited("小红", "z9y8x7");
      expect(auth.login("小红", "z9y8x7").user.id).toBe(teammate.id);
      expect(auth.login("OWNER", "old-password-123").user.username).toBe("owner");
      expect(auth.findUserByUsername(" 小红 ")?.id).toBe(teammate.id);
      expect(() => auth.registerInvited("小/红", "z9y8x7")).toThrow();
      expect(() => auth.registerInvited("😀😀", "z9y8x7")).toThrow();
    } finally {
      store.close();
    }
  });
});
