import { it, expect } from "vitest";
import { PassThrough } from "node:stream";
import { AcpClient, AcpRemoteError } from "../apps/worker/src/acp-client.js";

function fixture(timeout = 1000, limit = 4096) {
  const input = new PassThrough(), output = new PassThrough();
  const sent: any[] = [], events: unknown[] = [];
  output.on("data", (b) => sent.push(JSON.parse(b.toString())));
  const client = new AcpClient(input, output, (method, params) => events.push({ method, params }), timeout, limit);
  return { input, output, sent, events, client,
    receive: (message: unknown) => input.write(JSON.stringify(message) + "\n") };
}
it("ACP fragmented UTF-8 and out-of-order responses preserve request identity", async () => {
  const f = fixture();
  try {
    const one = f.client.request("initialize", {}), two = f.client.request("probe", {});
    const bytes = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 2, result: "中文" }) + "\n");
    for (const byte of bytes) f.input.write(Buffer.from([byte]));
    f.receive({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } });
    expect(await one).toEqual({ protocolVersion: 1 });
    expect(await two).toBe("中文");
    f.receive({ jsonrpc: "2.0", method: "session/update", params: { text: "hello" } });
    expect(f.events).toHaveLength(1);
    expect(f.sent.map((m) => m.method)).toEqual(["initialize", "probe"]);
  } finally { f.client.close(); }
});
it("reverse permissions, file and terminal calls are denied rather than approved", () => {
  const f = fixture();
  try {
    for (const method of ["session/request_permission", "fs/write_text_file", "terminal/create"])
      f.receive({ jsonrpc: "2.0", id: method, method, params: { secret: "must-not-echo" } });
    expect(f.sent).toHaveLength(3);
    expect(f.sent.every((m) => m.error.code === -32601)).toBe(true);
    expect(JSON.stringify(f.sent)).not.toContain("must-not-echo");
  } finally { f.client.close(); }
});
it.each(["invalid", "oversized", "closed", "error"])("ACP %s rejects in-flight calls without retry", async (mode) => {
  const f = fixture();
  const call = f.client.request("initialize", {});
  const rejection = expect(call).rejects.toThrow("需核实");
  if (mode === "invalid") f.input.write("not-json\n");
  if (mode === "oversized") f.input.write("x".repeat(4097));
  if (mode === "closed") f.input.emit("close");
  if (mode === "error") f.output.emit("error", Error("private-path/secret"));
  await rejection;
  expect(f.sent).toHaveLength(1);
  await expect(f.client.request("retry", {})).rejects.toThrow("已关闭");
});
it("timeouts close transport; sending cancel alone is not proof of stopped execution", async () => {
  const f = fixture(20);
  f.client.notify("session/cancel", { sessionId: "test" });
  await expect(f.client.request("probe", {})).rejects.toThrow("需核实");
  expect(f.sent).toHaveLength(2);
});
it("vendor errors are sanitized and do not automatically retry", async () => {
  const f = fixture();
  try {
    const call = f.client.request("initialize", {});
    f.receive({ jsonrpc: "2.0", id: 1, error: { code: -1, message: "credential-secret" } });
    await expect(call).rejects.toThrow("未自动重试");
    expect(f.sent).toHaveLength(1);
  } finally { f.client.close(); }
});

it.each([
  ["Authentication required.", true], ["service failed", false], ["quota exhausted", false],
])("-32000 is not automatically a login failure: %s", async (message, expected) => {
  const f = fixture();
  try {
    const call = f.client.request("session/new", {}).catch(e => e);
    f.receive({ jsonrpc: "2.0", id: 1, error: { code: -32000, message } });
    const error = await call as AcpRemoteError;
    expect(error).toBeInstanceOf(AcpRemoteError);
    expect(error.authenticationRequired).toBe(expected);
    expect(error.message).not.toContain(message);
  } finally { f.client.close(); }
});

it("a duplicate response cannot finish a different request; task timeout is independent", async () => {
  const f = fixture(10);
  try {
    const call = f.client.request("prompt", {}, 1000);
    f.receive({ jsonrpc: "2.0", id: 90, result: {} });
    await new Promise(r => setTimeout(r, 30));
    f.receive({ jsonrpc: "2.0", id: 1, result: "done" });
    expect(await call).toBe("done");
  } finally { f.client.close(); }
});
