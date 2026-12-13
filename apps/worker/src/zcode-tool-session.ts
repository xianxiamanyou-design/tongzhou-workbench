import { fileURLToPath } from "node:url";
import { createToolBridge, isToolBridgePath } from "./tool-bridge.js";
import { createZCodeSessionRestrictions } from "./zcode-policy.js";
import { isDeepStrictEqual } from "node:util";

function bridgeArgs() {
  return ["--import", new URL("../../../node_modules/tsx/dist/loader.mjs", import.meta.url).href,
    fileURLToPath(new URL("./mcp-stdio.ts", import.meta.url))];
}
const bridgeTsconfig = fileURLToPath(new URL("../../../tsconfig.json", import.meta.url));

/** Shape/command boundary only; the live socket independently authenticates its token. */
export function assertZCodeSessionRestrictions(params: any, expectedArgs = bridgeArgs()) {
  const deny = () => { throw new Error("ZCode 会话配置超出受控策略"); };
  const fields = new Set([...Object.keys(createZCodeSessionRestrictions()), "workspacePath"]);
  if (!params || typeof params !== "object" || Array.isArray(params) ||
      Object.keys(params).some(key => !fields.has(key))) deny();
  if (!params || params.persistence !== "deferred" || params.titleGenerationEnabled !== false ||
      params.offPeakToolEnabled !== false || params.dynamicWorkflowEnabled !== false ||
      !isDeepStrictEqual(params.toolDenylist, []) || params.importedHistory || params.parentSessionId) deny();
  if (isDeepStrictEqual(params.mcpServers, []) && isDeepStrictEqual(params.toolAllowlist, [])) return;
  if (!isDeepStrictEqual(params.toolAllowlist, ["mcp__relay__workbench_tool"]) ||
      !Array.isArray(params.mcpServers) || params.mcpServers.length !== 1) deny();
  const server = params.mcpServers[0];
  if (!server || !isDeepStrictEqual(Object.keys(server).sort(), ["args", "command", "env", "name"]) ||
      server.name !== "relay" || server.command !== process.execPath || !isDeepStrictEqual(server.args, expectedArgs)) deny();
  if (!Array.isArray(server.env) || server.env.length !== 3) deny();
  const [socket, token, tsconfig] = server.env;
  if (!isDeepStrictEqual(Object.keys(socket).sort(), ["name", "value"]) ||
      !isDeepStrictEqual(Object.keys(token).sort(), ["name", "value"]) ||
      socket.name !== "RELAY_BRIDGE_SOCKET" || token.name !== "RELAY_BRIDGE_TOKEN" ||
      typeof socket.value !== "string" || !isToolBridgePath(socket.value) ||
      typeof token.value !== "string" || !/^[a-f0-9]{64}$/.test(token.value) ||
      !isDeepStrictEqual(tsconfig, { name: "TSX_TSCONFIG_PATH", value: bridgeTsconfig })) deny();
}

/** Internal-only descriptor: callers cannot supply executable, env, or tool names.
 * Tool callback must be the existing per-run authorization/file handler.
 */
export async function createZCodeToolSession(tool: (args: unknown) => Promise<unknown>) {
  const bridge = await createToolBridge(tool);
  return {
    params: {
      ...createZCodeSessionRestrictions(),
      toolAllowlist: ["mcp__relay__workbench_tool"],
      mcpServers: [{
        name: "relay", command: process.execPath,
        args: bridgeArgs(),
        env: [{ name: "RELAY_BRIDGE_SOCKET", value: bridge.path }, { name: "RELAY_BRIDGE_TOKEN", value: bridge.token },
          { name: "TSX_TSCONFIG_PATH", value: bridgeTsconfig }],
      }],
    },
    revoke: () => bridge.revoke(),
    close: () => bridge.close(),
  };
}
