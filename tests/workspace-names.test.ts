import { describe, expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../apps/server/src/engine.js";
import { Auth } from "../apps/server/src/auth.js";
import { Store } from "../apps/server/src/store.js";
import { createApp } from "../apps/server/src/app.js";
import { MockRuntime } from "../apps/worker/src/mock.js";

describe("每个账号的入口名称", () => {
  it("旧账号使用默认名；修改仅影响自己，校验输入并在重启后保留", async () => {
    const root = await mkdtemp(join(tmpdir(), "relay-workspace-names-"));
    const engine = new Engine(root, () => new MockRuntime(), true);
    const auth = new Auth(engine.store);
    const owner = auth.bootstrap(auth.prepareBootstrap()!, "负责人", "test-password-123");
    auth.registerInvited("队友", "test-password-456");
    const member = auth.login("队友", "test-password-456");
    const app = await createApp(engine);
    const request = (actor: typeof owner, method: "GET" | "POST", payload?: unknown, csrf = actor.csrf) => {
      const headers = { host: "127.0.0.1:4317", cookie: `relay_session=${actor.token}`, "x-relay-csrf": csrf, "content-type": "application/json" };
      return method === "GET"
        ? app.inject({ url: "/api/session", method, headers })
        : app.inject({ url: "/api/account/workspace-names", method, headers, payload: JSON.stringify(payload) });
    };
    try {
      const defaults = { personal: "独思间", shared: "星织处" };
      expect((await request(owner, "GET")).json().user.workspaceNames).toEqual(defaults);
      expect((await request(member, "GET")).json().user.workspaceNames).toEqual(defaults);
      expect((await app.inject({ url: "/api/account/workspace-names", method: "POST", headers: { host: "127.0.0.1:4317" }, payload: defaults })).statusCode).toBe(401);
      expect((await request(owner, "POST", defaults, "wrong")).statusCode).toBe(403);
      const renamed = { personal: "我的书房", shared: "同行小筑" };
      expect((await request(owner, "POST", renamed)).json().user.workspaceNames).toEqual(renamed);
      expect((await request(member, "GET")).json().user.workspaceNames).toEqual(defaults);
      expect((await request(member, "POST", { personal: "  一人间  ", shared: "  共创室  " })).json().user.workspaceNames).toEqual({ personal: "一人间", shared: "共创室" });
      expect((await request(owner, "GET")).json().user.workspaceNames).toEqual(renamed);
      for (const bad of [{ personal: "", shared: "星织处" }, { personal: "a\nb", shared: "星织处" }, { personal: "a".repeat(21), shared: "星织处" }, { personal: 7, shared: "星织处" }]) {
        expect((await request(owner, "POST", bad)).statusCode).toBe(400);
      }
      expect((await request(owner, "GET")).json().user.workspaceNames).toEqual(renamed);
    } finally {
      await app.close();
      await engine.shutdown();
    }
    const reopened = new Store(join(root, "data"));
    try {
      const again = new Auth(reopened);
      expect(again.selfUser(again.findUserByUsername("负责人")!).workspaceNames).toEqual({ personal: "我的书房", shared: "同行小筑" });
      expect(again.selfUser(again.findUserByUsername("队友")!).workspaceNames).toEqual({ personal: "一人间", shared: "共创室" });
    } finally {
      reopened.close();
    }
  });
});
