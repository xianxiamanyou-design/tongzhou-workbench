import { it, expect } from "vitest";
import { PassThrough } from "node:stream";
import { ZCodeClient, ZCodeProtocolError } from "../apps/worker/src/zcode-client.js";

function fixture(timeout = 1000) {
  const input = new PassThrough(), output = new PassThrough();
  const sent: any[] = [], events: unknown[] = [];
  output.on("data", b => sent.push(JSON.parse(b.toString())));
  const client = new ZCodeClient(input, output, (method, params) => events.push({ method, params }), timeout, 4096);
  return { input, output, sent, events, client, receive: (m: unknown) => input.write(JSON.stringify(m) + "\n") };
}
it("ZCode NDJSON keeps fragmented Unicode and out-of-order request identities", async () => {
  const f = fixture();
  try {
    const a = f.client.request("runtime/capabilities", {}), b = f.client.request("session/create", {});
    for (const byte of Buffer.from(JSON.stringify({ id: 2, result: "中文" }) + "\n")) f.input.write(Buffer.from([byte]));
    f.receive({ id: 1, result: { independentPlanState: true } });
    expect(await a).toEqual({ independentPlanState: true }); expect(await b).toBe("中文");
    f.receive({ method: "startup/storageState", params: { phase: "ready" } });
    expect(f.events).toHaveLength(1); expect(f.sent[0]).not.toHaveProperty("jsonrpc");
  } finally { f.client.close(); }
});
it("runtime preferences disable implicit work; reverse authorization and secrets are never supplied", () => {
  const f = fixture();
  try {
    f.receive({ id: "prefs", method: "session/requestRuntimePreferences", params: {} });
    expect(f.sent[0].result).toEqual({ memoryEnabled: false, nativeSearchEnhancementsEnabled: false, askUserQuestionAutoResolutionEnabled: false });
    for (const method of ["interaction/requestPermission", "interaction/requestProviderRuntimeHeaders", "fs/write"])
      f.receive({ id: method, method, params: { private: "must-not-echo" } });
    expect(f.sent.slice(1).every(m => m.error.code === -32601)).toBe(true);
    expect(JSON.stringify(f.sent)).not.toContain("must-not-echo");
  } finally { f.client.close(); }
});
it.each(["malformed", "oversized", "closed", "error", "ambiguous"])("%s fails in flight without retry", async mode => {
  const f = fixture(); const call = f.client.request("session/send", {});
  const rejected = expect(call).rejects.toThrow("需核实");
  if (mode === "malformed") f.input.write("not-json\n");
  if (mode === "oversized") f.input.write("x".repeat(4097));
  if (mode === "closed") f.input.emit("close");
  if (mode === "error") f.output.emit("error", Error("private-path"));
  if (mode === "ambiguous") f.receive({ id: 1, result: {}, error: {} });
  await rejected; expect(f.sent).toHaveLength(1);
  await expect(f.client.request("retry", {})).rejects.toThrow("已关闭");
});
it("vendor errors retain code, not private details or invented login classification", async () => {
  const f = fixture();
  try {
    const call = f.client.request("session/create", {}).catch(e => e);
    f.receive({ id: 1, error: { code: -32000, message: "secret-value" } });
    const error = await call; expect(error).toBeInstanceOf(ZCodeProtocolError);
    if (!(error instanceof ZCodeProtocolError)) throw Error("Expected protocol error");
    expect(error.code).toBe(-32000); expect(error.message).not.toContain("secret-value");
  } finally { f.client.close(); }
});
it("duplicate responses cannot finish another request and timeout is not stopped evidence", async () => {
  const f = fixture(20);
  const call = f.client.request("session/stop", {});
  f.receive({ id: 99, result: { stopped: true } });
  await expect(call).rejects.toThrow("需核实"); expect(f.sent).toHaveLength(1);
});
