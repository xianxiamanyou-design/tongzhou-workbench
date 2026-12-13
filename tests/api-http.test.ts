import { it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";
const state = vi.hoisted(() => ({
  addresses: [{ address: "8.8.8.8", family: 4 }],
  status: 200,
  body: '{"ok":true}',
  requests: [] as any[],
  options: null as any,
  publicResults: [{ address: "8.8.4.4", family: 4 }],
}));
vi.mock("../apps/worker/src/api-dns.js", () => ({
  fakeAddress: (address: string) => /^198\.(18|19)\./.test(address),
  resolvePublicApi: vi.fn(async () => state.publicResults),
}));
vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async () => state.addresses),
}));
vi.mock("node:https", () => ({
  default: {
    request: vi.fn((url, options, callback) => {
      state.requests.push(url);
      state.options = options;
      const req = new EventEmitter() as any;
      req.destroy = () => {};
      req.end = () =>
        queueMicrotask(() => {
          const res = new EventEmitter() as any;
          res.statusCode = state.status;
          res.resume = () => {};
          callback(res);
          res.emit("data", Buffer.from(state.body));
          res.emit("end");
        });
      return req;
    }),
  },
}));
import { requestApi } from "../apps/worker/src/api-http.js";
beforeEach(() => {
  state.addresses = [{ address: "8.8.8.8", family: 4 }];
  state.status = 200;
  state.body = '{"ok":true}';
  state.requests = [];
  state.publicResults = [{ address: "8.8.4.4", family: 4 }];
});
it("代理 fake-IP 通过独立公开解析后仍全量检查和固定目的地址", async () => {
  state.addresses = [{ address: "198.18.0.136", family: 4 }];
  await expect(
    requestApi("https://api.example.com/models", "test-only", "openai-chat"),
  ).resolves.toEqual({ ok: true });
  const cb = vi.fn();
  state.options.lookup("api.example.com", { all: true }, cb);
  expect(cb).toHaveBeenCalledWith(null, state.publicResults);
  state.publicResults = [{ address: "127.0.0.1", family: 4 }];
  await expect(
    requestApi("https://api.example.com/models", "test-only", "openai-chat"),
  ).rejects.toThrow(/非公开/);
  expect(state.requests).toHaveLength(1);
});
it("DNS 全量校验阻止混合私网结果，认证头没有发出", async () => {
  state.addresses.push({ address: "127.0.0.1", family: 4 });
  await expect(
    requestApi("https://api.example.com/v1/models", "test-only", "openai-chat"),
  ).rejects.toThrow(/非公开/);
  expect(state.requests).toHaveLength(0);
});
it("没有可用 DNS 结果属于未发送请求，不是推理中断", async () => {
  state.addresses = [];
  await expect(
    requestApi(
      "https://api.example.com/v1/chat/completions",
      "test-only",
      "openai-chat",
      { model: "fake" },
    ),
  ).rejects.toMatchObject({ code: "API_NOT_SENT" });
  expect(state.requests).toHaveLength(0);
});
it("连接固定到验证过的 IP，不接受重定向也不转发密钥", async () => {
  state.status = 302;
  await expect(
    requestApi("https://api.example.com/v1/models", "test-only", "openai-chat"),
  ).rejects.toThrow(/重定向/);
  expect(state.requests).toHaveLength(1);
  const cb = vi.fn();
  state.options.lookup("api.example.com", { all: true }, cb);
  expect(cb).toHaveBeenCalledWith(null, [{ address: "8.8.8.8", family: 4 }]);
  expect(state.options.headers.Authorization).toBe("Bearer test-only");
});
it("协议认证头、响应大小和错误正文脱敏", async () => {
  expect(
    await requestApi(
      "https://api.example.com/v1/messages",
      "test-only",
      "anthropic-messages",
      { model: "fake" },
    ),
  ).toEqual({ ok: true });
  expect(state.options.headers["x-api-key"]).toBe("test-only");
  expect(state.options.headers.Authorization).toBeUndefined();
  state.status = 500;
  state.body = "echo test-only";
  await expect(
    requestApi("https://api.example.com/v1/models", "test-only", "openai-chat"),
  ).rejects.not.toThrow(/test-only/);
  state.status = 200;
  state.body = "x".repeat(4 * 1024 * 1024 + 1);
  await expect(
    requestApi("https://api.example.com/v1/models", "test-only", "openai-chat"),
  ).rejects.toThrow(/超过上限/);
});
