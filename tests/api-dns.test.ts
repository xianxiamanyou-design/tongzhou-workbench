import { it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";
const state = vi.hoisted(() => ({
  status: 200,
  body: '{"Status":0,"Answer":[{"type":1,"data":"8.8.8.8"}]}',
  options: null as any,
  url: "",
  calls: 0,
}));
vi.mock("node:https", () => ({
  default: {
    get: vi.fn((url, options, callback) => {
      state.calls++;
      state.url = url;
      state.options = options;
      const req = new EventEmitter() as any;
      req.destroy = (e: Error) => {
        req.emit("error", e);
        req.emit("close");
      };
      queueMicrotask(() => {
        const res = new EventEmitter() as any;
        res.statusCode = state.status;
        res.resume = () => {};
        callback(res);
        res.emit("data", Buffer.from(state.body));
        res.emit("end");
        req.emit("close");
      });
      return req;
    }),
  },
}));
import { fakeAddress, resolvePublicApi } from "../apps/worker/src/api-dns.js";
beforeEach(() => {
  state.status = 200;
  state.body = '{"Status":0,"Answer":[{"type":1,"data":"8.8.8.8"}]}';
  state.calls = 0;
});
it("固定解析服务只发送域名，认证头／密钥／任务正文均不存在", async () => {
  expect(await resolvePublicApi("api.example.com")).toEqual([
    { address: "8.8.8.8", family: 4 },
  ]);
  expect(state.url).toBe(
    "https://dns.alidns.com/resolve?name=api.example.com&type=A",
  );
  expect(state.options.headers).toEqual({ Accept: "application/json" });
  expect(state.options.rejectUnauthorized).not.toBe(false);
  expect(state.options.agent).toBe(false);
  expect(fakeAddress("198.18.0.1")).toBe(true);
  expect(fakeAddress("198.19.1.1")).toBe(true);
  expect(fakeAddress("198.18.bad.host")).toBe(false);
  expect(fakeAddress("127.0.0.1")).toBe(false);
});
it("解析服务不跟随重定向，不接受畸形／超限／失败响应", async () => {
  state.status = 302;
  await expect(resolvePublicApi("api.example.com")).rejects.toThrow(/不可用/);
  expect(state.calls).toBe(1);
  state.status = 200;
  for (const body of [
    '{"Status":2}',
    '{"Status":0,"Answer":[{"type":1,"data":"localhost"}]}',
    "broken",
    "x".repeat(40000),
  ]) {
    state.body = body;
    await expect(resolvePublicApi("api.example.com")).rejects.toThrow();
  }
});
