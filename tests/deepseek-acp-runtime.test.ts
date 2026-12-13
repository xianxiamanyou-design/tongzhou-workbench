import { expect, it, vi } from "vitest";
import { PassThrough, Writable } from "node:stream";
import { DeepSeekAcpRuntime, type DeepSeekControlledHost } from "../apps/worker/src/deepseek-acp-runtime.js";
import { UncertainRunError, type RuntimeContext } from "../apps/worker/src/connectors.js";
import { callToolBridge } from "../apps/worker/src/tool-bridge.js";

const binding = { fingerprint: "a".repeat(64), provider: "synthetic-provider", model: "synthetic-model" };
function context(): RuntimeContext {
  return { cwd: "/private/合成 文稿", model: binding.model, verificationFingerprint: binding.fingerprint,
    input: "合成测试，不调用真实模型", role: "develop", taskKind: "document",
    session: vi.fn(), tool: vi.fn(async () => ({ saved: true })), event: vi.fn() };
}
function fixture(mode = "success", failureCode?: string) {
  const input = new PassThrough(), messages: any[] = [];
  let options: any, prompt: any;
  const state: any = { ready: true, reason: "ready", toolCount: 1, candidate: true,
    taskVerified: false, modelAuthentication: "unknown", observedTurn: null };
  const identity = { ...binding, version: "0.2.1-rc.2", cwd: "/private/合成 文稿" };
  const send = (o: any) => input.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\n");
  const end = (terminal: string | null, calls = 0, errors = 0) => Object.assign(state, {
    ready: false, reason: "turn-ended", toolCount: 0,
    observedTurn: { number: 0, terminal, toolCalls: calls, toolErrors: errors },
  });
  const handle = async (m: any) => {
    messages.push(m);
    if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: 1,
      agentInfo: { name: "deepseek-harness-acp", version: mode === "wrong-wire" ? "0.2.1-rc.2" : "0.0.1" } } });
    if (m.method === "session/new") { state.sessionId = "exact-session"; send({ id: m.id, result: { sessionId: state.sessionId } }); }
    if (m.method === "session/prompt") {
      prompt = m;
      if (mode.startsWith("wait-")) return;
      if (mode === "disconnect") { input.end(); return; }
      if (mode === "tools") {
        await callToolBridge(options.bridge.path, options.bridge.token, { action: "write", path: "document.md", content: "合成正文" });
        end("completed", 1);
      } else end(mode === "missing-end" ? null : ["blocked", "error", "aborted"].includes(mode) ? mode : "completed");
      if (mode === "tool-count-mismatch") state.observedTurn.toolCalls = 1;
      if (mode === "tool-errors") state.observedTurn.toolErrors = 1;
      if (failureCode) state.observedTurn.failureCode = failureCode;
      if (mode === "wrong-session") state.sessionId = "other-session";
      if (mode === "changed-model") identity.model = "other";
      if (mode === "changed-guard") state.reason = "tool-catalog-changed";
      send({ method: "session/update", params: { sessionId: "other-session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "foreign secret" } } } });
      send({ method: "session/update", params: { sessionId: "exact-session", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "private thought" } } } });
      send({ method: "session/update", params: { sessionId: "exact-session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "合成公开结果" } } } });
      if (mode === "error") send({ id: m.id, error: { code: -32603, message: "vendor secret must not leak" } });
      else send({ id: m.id, result: { stopReason: "end_turn" } });
    }
    if (m.method === "session/cancel" && mode === "wait-ack") {
      end("aborted"); send({ id: prompt.id, result: { stopReason: "cancelled" } });
    }
  };
  const output = new Writable({ write(b, _enc, done) {
    const m = JSON.parse(b.toString()); done(); void handle(m).catch(e => input.destroy(e));
  } });
  const host: DeepSeekControlledHost = { input, output,
    inspect: vi.fn(async () => structuredClone({ identity, state })),
    close: vi.fn(async () => { input.end(); output.end(); }),
  };
  const connect = vi.fn(async (v: any) => { options = v; return host; });
  const runtime = new DeepSeekAcpRuntime(connect, binding, { control: 1000, prompt: 1000, cancel: 40 });
  return { runtime, host, connect, identity, state, messages, get options() { return options; },
    promptCount: () => messages.filter(m => m.method === "session/prompt").length };
}

it("adapts the existing Runtime contract, uses the authorized tool callback, and preserves exact session and output boundaries", async () => {
  const f = fixture("tools"), ctx = context();
  expect(await f.runtime.start(ctx)).toEqual({ output: "合成公开结果", stopped: false });
  expect(ctx.session).toHaveBeenCalledExactlyOnceWith("exact-session");
  expect(ctx.tool).toHaveBeenCalledExactlyOnceWith({ action: "write", path: "document.md", content: "合成正文" });
  expect(ctx.event).toHaveBeenCalledWith("effective_model", binding.model);
  expect(JSON.stringify(vi.mocked(ctx.event).mock.calls)).not.toMatch(/private thought|foreign secret/);
  expect(f.promptCount()).toBe(1); expect(f.host.close).toHaveBeenCalledOnce();
  expect(f.messages.find(m => m.method === "session/new").params.mcpServers).toEqual([]);
  await expect(callToolBridge(f.options.bridge.path, f.options.bridge.token, { action: "read" })).rejects.toThrow();
  await expect(f.runtime.start(ctx)).rejects.toThrow("重复"); expect(f.connect).toHaveBeenCalledOnce();
});
it.each([{ taskKind: "code" }, { taskKind: "discussion" }, { role: "plan" }, { role: "answer" },
  { resume: { sessionId: "old" } }, { effort: "high" }, { browserTool: vi.fn() },
  { inheritedInstructionSnapshots: [{ path: "/old", hash: "a".repeat(64) }] },
  { model: "other" }, { verificationFingerprint: "b".repeat(64) }])("unsupported context %j never launches", async change => {
  const f = fixture(); await expect(f.runtime.start({ ...context(), ...change } as RuntimeContext)).rejects.toThrow();
  expect(f.connect).not.toHaveBeenCalled();
});
it.each(["fingerprint", "provider", "model", "cwd", "version"] as const)("changed %s prevents session or prompt", async key => {
  const f = fixture(); f.identity[key] = "changed";
  await expect(f.runtime.start(context())).rejects.toThrow(); expect(f.messages).toHaveLength(0);
  expect(f.host.close).toHaveBeenCalledOnce();
});
it("does not confuse the ACP declared constant with the verified product version", async () => {
  const f = fixture("wrong-wire"); await expect(f.runtime.start(context())).rejects.toThrow(); expect(f.promptCount()).toBe(0);
});
it.each(["accept", "reject", "cancel"])("durable session ACK: %s gates the only prompt", async outcome => {
  const f = fixture(), ctx = context(); let release!: () => void, reject!: (e: Error) => void;
  const gate = new Promise<void>((yes, no) => { release = yes; reject = no; });
  ctx.session = vi.fn(async () => gate);
  const pending = f.runtime.start(ctx).catch(e => e);
  await vi.waitFor(() => expect(ctx.session).toHaveBeenCalledOnce()); expect(f.promptCount()).toBe(0);
  if (outcome === "reject") reject(Error("synthetic persistence refused"));
  else { if (outcome === "cancel") await f.runtime.cancel(); release(); }
  const result = await pending;
  expect(f.promptCount()).toBe(outcome === "accept" ? 1 : 0);
  if (outcome === "reject") expect(result.message).toBe("synthetic persistence refused");
  else expect(result.stopped).toBe(outcome === "cancel");
  expect(f.host.close).toHaveBeenCalledOnce();
});
it.each(["missing-end", "wrong-session", "tool-count-mismatch", "tool-errors", "changed-model", "changed-guard", "aborted", "disconnect"])(
  "%s cannot turn end_turn or process exit into success", async mode => {
    const f = fixture(mode); await expect(f.runtime.start(context())).rejects.toBeInstanceOf(UncertainRunError);
    expect(f.promptCount()).toBe(1); expect(f.connect).toHaveBeenCalledOnce();
  });
it.each(["error", "blocked"])("actual %s terminal is failure, not a successful or retried task", async mode => {
  const f = fixture(mode), result = await f.runtime.start(context()).catch(e => e);
  expect(result).toBeInstanceOf(Error); expect(result).not.toBeInstanceOf(UncertainRunError);
  expect(result.message).not.toContain("vendor secret"); expect(f.promptCount()).toBe(1);
});
it.each([
  ['ACCOUNT_SIGN_IN_REQUIRED','需要账号授权'],['ACCOUNT_TOKEN_INVALID','重新授权同一个账号'],
  ['AUTH','认证未通过'],['ACCOUNT_QUOTA','额度不足'],['QUOTA','额度不足'],
  ['UNKNOWN_MODEL','无法使用所选模型'],['MODEL_UNSUPPORTED','不支持所选模型'],
  ['CLIENT_UPGRADE_REQUIRED','需要更新客户端'],['TIMEOUT','超时'],['TRANSPORT','通信失败'],
])('explains confirmed %s without vendor text or retry',async(code,detail)=>{
  const f=fixture('error',code),result=await f.runtime.start(context()).catch(e=>e);
  expect(result).not.toBeInstanceOf(UncertainRunError);expect(result.message).toContain(detail);
  expect(result.message).toContain('未自动重试');expect(result.message).not.toContain('vendor secret');
  expect(f.promptCount()).toBe(1);expect(f.host.close).toHaveBeenCalledOnce();
});
it.each(['missing-end','wrong-session','unconfirmed-exit'])('account diagnostics cannot erase %s uncertainty',async mode=>{
  const f=fixture(mode==='unconfirmed-exit'?'error':mode,'ACCOUNT_TOKEN_INVALID');
  if(mode==='unconfirmed-exit')vi.mocked(f.host.close).mockRejectedValue(Error('not confirmed'));
  await expect(f.runtime.start(context())).rejects.toBeInstanceOf(UncertainRunError);
  expect(f.promptCount()).toBe(1);
});
it('rejects unknown diagnostics on the private observation channel',async()=>{
  const f=fixture('error','PRIVATE_VENDOR_VALUE');const result=await f.runtime.start(context()).catch(e=>e);
  expect(result).toBeInstanceOf(UncertainRunError);expect(result.message).not.toContain('PRIVATE_VENDOR_VALUE');
});
it.each(["wait-ack", "wait-silent"])("%s requires a corroborated cancellation", async mode => {
  const f = fixture(mode), pending = f.runtime.start(context()).catch(e => e);
  await vi.waitFor(() => expect(f.promptCount()).toBe(1)); await f.runtime.cancel(); await f.runtime.cancel();
  const result = await pending;
  if (mode === "wait-ack") expect(result.stopped).toBe(true);
  else expect(result).toBeInstanceOf(UncertainRunError);
  expect(f.messages.filter(m => m.method === "session/cancel")).toHaveLength(1);
  expect(f.host.close).toHaveBeenCalledOnce();
});
it("pre-cancel never connects, and late connections are closed without starting", async () => {
  const f = fixture(); await f.runtime.cancel(); expect(await f.runtime.start(context())).toEqual({ output: "", stopped: true });
  expect(f.connect).not.toHaveBeenCalled();
  const g = fixture(); let release!: (v: DeepSeekControlledHost) => void;
  const gate = new Promise<DeepSeekControlledHost>(yes => release = yes);
  g.connect.mockImplementation(() => gate); const pending = g.runtime.start(context());
  await vi.waitFor(() => expect(g.connect).toHaveBeenCalledOnce()); g.runtime.close(); release(g.host);
  expect((await pending).stopped).toBe(true); expect(g.messages).toHaveLength(0); expect(g.host.close).toHaveBeenCalledOnce();
});
it("waits for actual host cleanup before publishing a completed result", async () => {
  const f = fixture(); let release!: () => void;
  vi.mocked(f.host.close).mockImplementation(() => new Promise(yes => release = yes));
  let settled = false; const pending = f.runtime.start(context()).then(r => { settled = true; return r; });
  await vi.waitFor(() => expect(f.host.close).toHaveBeenCalledOnce()); expect(settled).toBe(false);
  release(); expect((await pending).stopped).toBe(false);
});
it("unconfirmed host exit preserves uncertainty even with a completed turn", async () => {
  const f = fixture(); vi.mocked(f.host.close).mockRejectedValue(Error("synthetic unconfirmed close"));
  await expect(f.runtime.start(context())).rejects.toBeInstanceOf(UncertainRunError);
  expect(f.promptCount()).toBe(1);
});
