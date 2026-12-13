import { describe, expect, it } from "vitest";
import { PassThrough } from "node:stream";
import {
  assertDeepSeekControlEntries, deepSeekControlProfile, DeepSeekAcpControl,
  DEEPSEEK_PLATFORM_TOOL_ALLOWLIST,
} from "../apps/worker/src/deepseek-acp-control.js";

const root = "/synthetic/tongzhou-dsh-control/sessions";
function fixture(reply: (message: any, input: PassThrough) => void) {
  const input = new PassThrough(), output = new PassThrough(), messages: any[] = [];
  let buffer = "";
  output.on("data", value => {
    buffer += value.toString(); let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const message = JSON.parse(buffer.slice(0, newline)); buffer = buffer.slice(newline + 1);
      messages.push(message); reply(message, input);
    }
  });
  const profileHash = assertDeepSeekControlEntries(deepSeekControlProfile(root).entries, root);
  return { input, output, messages, client: new DeepSeekAcpControl(input, output, profileHash, 100) };
}
const respond = (input: PassThrough, id: number, result: unknown) => input.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
describe("DeepSeek Harness候选控制面：未接入生产Agent", () => {
  it("独立profile不继承base、默认tools、模型adapter、秘密与遥测插件", () => {
    const profile = deepSeekControlProfile(root);
    expect(profile.manifest.dsh.profile.bundles).toEqual([]);
    expect(profile.entries.map(entry => entry.name)).toEqual(["@deepseek-ai/dsh-llm", "@deepseek-ai/dsh-session", "@deepseek-ai/dsh-agent",
      "@deepseek-ai/dsh-session-persistence-jsonl", "@deepseek-ai/dsh-acp-app", "@deepseek-ai/dsh-acp"]);
    expect(DEEPSEEK_PLATFORM_TOOL_ALLOWLIST).toEqual(["file.read", "file.list", "file.write", "test.run", "browser.verify"]);
    expect(() => deepSeekControlProfile("relative")).toThrow();
  });
  it("effective dump必须逐字段匹配固定组合；未知或disabled插件也拒绝", () => {
    const entries = deepSeekControlProfile(root).entries;
    for (const changed of [[...entries, { name: "@deepseek-ai/dsh-tool-bash", disabled: true }],
      entries.map((entry, i) => i === 0 ? { ...entry, config: { apiKeyEnv: "SECRET" } } : entry),
      entries.map((entry, i) => i === 3 ? { ...entry, config: { root: "/private-history", compression: "none" } } : entry),
      entries.map((entry, i) => i === 5 ? { ...entry, config: { provider: "deepseek-official", model: "model" } } : entry)])
      expect(() => assertDeepSeekControlEntries(changed, root)).toThrow();
  });
  it("握手明确不支持反向文件/terminal；协议自报版本不是安装版或认证通过", async () => {
    const f = fixture((message, input) => { if (message.method === "initialize") respond(input, message.id, { protocolVersion: 1, agentInfo: { name: "deepseek-harness-acp", version: "0.0.1" } }); });
    try {
      const result = await f.client.initialize();
      expect(result).toMatchObject({ declaredAgentVersion: "0.0.1", modelAuthentication: "unknown", modelCalls: 0, runtimeValidated: false, toolsEnabled: false });
      expect(f.messages[0].params.clientCapabilities).toEqual({ fs: { readTextFile: false, writeTextFile: false }, terminal: false });
      await expect(f.client.initialize()).rejects.toThrow("不自动重复");
      expect(f.messages).toHaveLength(1);
    } finally { f.client.close(); }
  });
  it("反向permission/fs/terminal要求统一拒绝，不回显外部参数", async () => {
    const f = fixture((message, input) => { if (message.method === "initialize") {
      for (const method of ["session/request_permission", "fs/read_text_file", "terminal/create"]) input.write(JSON.stringify({ jsonrpc: "2.0", id: method, method, params: { secret: "fixture-never-echo", path: "/private" } }) + "\n");
      respond(input, message.id, { protocolVersion: 1, agentInfo: { name: "deepseek-harness-acp", version: "0.0.1" } });
    } });
    try {
      await f.client.initialize();
      const denied = f.messages.filter(message => message.error);
      expect(denied).toHaveLength(3); expect(denied.every(message => message.error.code === -32601)).toBe(true);
      expect(JSON.stringify(denied)).not.toContain("fixture-never-echo");
    } finally { f.client.close(); }
  });
  it("只读空会话列表，不创建/恢复会话或提示词；关闭传输EOF", async () => {
    const f = fixture((message, input) => respond(input, message.id, message.method === "initialize"
      ? { protocolVersion: 1, agentInfo: { name: "deepseek-harness-acp", version: "0.0.1" } } : { sessions: [] }));
    await f.client.initialize(); expect(await f.client.inspectEmptySessionList()).toEqual({ sessionCount: 0, modelCalls: 0 });
    f.client.close(); expect(f.output.writableEnded).toBe(true);
    expect(f.messages.map(message => message.method)).toEqual(["initialize", "session/list"]);
  });
  it("历史会话、未知协议或静默超时不能当候选握手成功", async () => {
    for (const response of [{ protocolVersion: 2, agentInfo: { name: "deepseek-harness-acp", version: "x" } },
      { protocolVersion: 1, agentInfo: { name: "community-desktop", version: "x" } }]) {
      const f = fixture((message, input) => respond(input, message.id, response));
      try { await expect(f.client.initialize()).rejects.toThrow(); await expect(f.client.inspectEmptySessionList()).rejects.toThrow("尚未握手"); } finally { f.client.close(); }
    }
    const f = fixture(() => {});
    try { await expect(f.client.initialize()).rejects.toThrow("未自动重试"); expect(f.messages).toHaveLength(1); }
    finally { f.client.close(); }
    const history = fixture((message, input) => respond(input, message.id, message.method === "initialize"
      ? { protocolVersion: 1, agentInfo: { name: "deepseek-harness-acp", version: "0.0.1" } } : { sessions: [{ id: "old" }] }));
    try { await history.client.initialize(); await expect(history.client.inspectEmptySessionList()).rejects.toThrow(); }
    finally { history.client.close(); }
  });
});
