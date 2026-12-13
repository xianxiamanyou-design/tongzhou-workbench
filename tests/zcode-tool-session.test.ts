import { expect, it } from "vitest";
import { createZCodeToolSession, assertZCodeSessionRestrictions } from "../apps/worker/src/zcode-tool-session.js";
import { createZCodeSessionRestrictions } from "../apps/worker/src/zcode-policy.js";
import { callToolBridge } from "../apps/worker/src/tool-bridge.js";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Run the exact pre-client boundary shipped in the Host patch, with the real
 * platform guard and its real session producer. No Host/client is constructed.
 * The separate fixed-upstream replay verifies all six complete patched files.
 */
function patchedHostBoundary(version: "v3" | "v4") {
  const patch = readFileSync(new URL(`../scripts/zcode-host-patch-${version}/host.patch`, import.meta.url), "utf8");
  const service = patch.split("diff --git a/packages/services/src/zcode-agent/zcodeAgentService.ts ")[1]?.split("\ndiff --git ")[0];
  expect(service).toBeDefined();
  const added = service!.match(/     async createSession\(params: ZCodeAgentCreateSessionParams\) \{\n((?:\+[^\n]*\n)+)       const startedAt = Date\.now\(\);\n       const client = await getClient\(params\);/);
  expect(added).not.toBeNull();
  if (version === "v4") expect(service).toContain('+import { pathToFileURL } from "node:url";');
  const source = added![1].split("\n").map(line => line.startsWith("+") ? line.slice(1) : line).join("\n");
  const evaluate = new Function("params", "process", "assertZCodeSessionRestrictions", "join", "pathToFileURL", source);
  const platformRoot = fileURLToPath(new URL("../", import.meta.url));
  return (params: unknown) => evaluate(params, { env: { RELAY_ZCODE_ISOLATED_RUNTIME: "1", RELAY_ZCODE_PLATFORM_ROOT: platformRoot } }, assertZCodeSessionRestrictions, join, pathToFileURL);
}

it("the actual v4 Host boundary accepts the producer's loader URL after v3 rejects it", async () => {
  const session = await createZCodeToolSession(async () => ({}));
  try {
    const loader = session.params.mcpServers[0].args[1];
    expect(loader.startsWith("file:")).toBe(true);
    expect(() => patchedHostBoundary("v3")(session.params)).toThrow("ZCode 会话配置超出受控策略");
    expect(() => patchedHostBoundary("v4")(session.params)).not.toThrow();
  } finally { await session.close(); }
});

it("the actual v4 Host boundary rejects a plain loader path", async () => {
  const session = await createZCodeToolSession(async () => ({}));
  try {
    const params = structuredClone(session.params);
    params.mcpServers[0].args[1] = fileURLToPath(params.mcpServers[0].args[1]);
    expect(() => patchedHostBoundary("v4")(params)).toThrow("ZCode 会话配置超出受控策略");
  } finally { await session.close(); }
});

it("the actual v4 Host boundary still rejects extra executable arguments", async () => {
  const session = await createZCodeToolSession(async () => ({}));
  try {
    const params = structuredClone(session.params);
    params.mcpServers[0].args.push("--eval", "unexpected");
    expect(() => patchedHostBoundary("v4")(params)).toThrow("ZCode 会话配置超出受控策略");
  } finally { await session.close(); }
});

it("rejects widening the session's command, env, tool, or background behavior", async () => {
  const session = await createZCodeToolSession(async () => ({}));
  try {
    expect(() => assertZCodeSessionRestrictions(createZCodeSessionRestrictions())).not.toThrow();
    expect(() => assertZCodeSessionRestrictions(session.params)).not.toThrow();
    const mutations = [
      (p: any) => { p.toolAllowlist.push("Bash"); },
      (p: any) => { p.mcpServers[0].command = "/bin/sh"; },
      (p: any) => { p.mcpServers[0].args.push("--eval", "bad"); },
      (p: any) => { p.mcpServers[0].env.push({ name: "NODE_OPTIONS", value: "bad" }); },
      (p: any) => { p.mcpServers[0].env.pop(); },
      (p: any) => { p.mcpServers[0].env[2].value = "/untrusted/tsconfig.json"; },
      (p: any) => { p.mcpServers[0].env[2].value = "tsconfig.json"; },
      (p: any) => { p.mcpServers[0].env[2].name = "NODE_OPTIONS"; },
      (p: any) => { p.mcpServers[0].env[2].extra = true; },
      (p: any) => { p.mcpServers[0].env.push(p.mcpServers[0].env[2]); },
      (p: any) => { p.mcpServers.push(p.mcpServers[0]); },
      (p: any) => { p.dynamicWorkflowEnabled = true; },
      (p: any) => { delete p.titleGenerationEnabled; },
      (p: any) => { p.mcpServers[0].url = "https://example.invalid"; },
      (p: any) => { p.mode = "bypassPermissions"; },
      (p: any) => { p.runtimeProviderHeaders = { Authorization: "synthetic" }; },
      (p: any) => { p.workspaceIdentity = "foreign"; },
      (p: any) => { p.clientMode = "desktop-continuous"; },
      (p: any) => { p.importedHistory = []; },
      (p: any) => { p.initialPrompt = "unexpected"; },
    ];
    for (const mutate of mutations) {
      const params = structuredClone(session.params); mutate(params);
      expect(() => assertZCodeSessionRestrictions(params)).toThrow();
    }
  } finally { await session.close(); }
});

it("exposes only the fixed bridge, preserving handler denial and revocation", async () => {
  let calls = 0;
  const session = await createZCodeToolSession(async args => {
    calls++;
    if ((args as any).action !== "read") throw Error("denied");
    return { content: "synthetic" };
  });
  try {
    expect(session.params.toolAllowlist).toEqual(["mcp__relay__workbench_tool"]);
    expect(session.params.dynamicWorkflowEnabled).toBe(false);
    const env = Object.fromEntries(session.params.mcpServers[0].env.map(x => [x.name, x.value]));
    const call = (args: unknown) => callToolBridge(env.RELAY_BRIDGE_SOCKET, env.RELAY_BRIDGE_TOKEN, args);
    await expect(call({ action: "read" })).resolves.toEqual({ content: "synthetic" });
    await expect(call({ action: "write" })).rejects.toThrow();
    await expect(callToolBridge(env.RELAY_BRIDGE_SOCKET, "forged", {})).rejects.toThrow();
    expect(calls).toBe(2);
    session.revoke();
    await expect(call({ action: "read" })).rejects.toThrow();
    expect(calls).toBe(2);
  } finally { await session.close(); }
});

it("runs the actual MCP stdio child with one tool and preserves revocation", async () => {
  let calls = 0;
  const session = await createZCodeToolSession(async args => {
    calls++;
    if ((args as any).path !== "document.md") throw Error("outside scope");
    return { content: "合成资料" };
  });
  const descriptor = session.params.mcpServers[0];
  const child = spawn(descriptor.command, descriptor.args, {
    // Absolute Node/loader paths require no search PATH. Keep only OS bootstrap
    // variables on Windows; neither Agent credentials nor preload flags pass.
    env: { ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP } : { PATH: '/usr/bin:/bin' }),
      ...Object.fromEntries(descriptor.env.map(x => [x.name, x.value])) },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const exited = once(child, "close");
  const lines = createInterface({ input: child.stdout });
  let id = 0;
  const request = (method: string, params = {}): Promise<any> => new Promise((resolve, reject) => {
    const current = ++id;
    const timer = setTimeout(() => { lines.off("line", receive); reject(Error("MCP timeout")); }, 3000);
    const receive = (line: string) => {
      const message = JSON.parse(line);
      if (message.id !== current) return;
      clearTimeout(timer); lines.off("line", receive); resolve(message);
    };
    lines.on("line", receive);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: current, method, params }) + "\n");
  });
  try {
    expect((await request("initialize")).result.capabilities).toEqual({ tools: {} });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    expect((await request("tools/list")).result.tools.map((x: any) => x.name)).toEqual(["workbench_tool"]);
    const call = (path: string) => request("tools/call", { name: "workbench_tool", arguments: { path } });
    expect((await call("document.md")).result.content[0].text).toContain("合成资料");
    expect((await call("../private")).result.isError).toBe(true);
    expect((await request("tools/call", { name: "shell" })).error.code).toBe(-32601);
    session.revoke();
    expect((await call("document.md")).result.isError).toBe(true);
    expect(calls).toBe(2);
  } finally {
    child.stdin.end(); child.kill("SIGTERM"); await exited; lines.close(); await session.close();
  }
});
