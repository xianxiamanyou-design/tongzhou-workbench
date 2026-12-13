import { StringDecoder } from "node:string_decoder";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { TOOL_SCHEMA } from "../../../packages/contracts/src/index.js";
import { callToolBridge } from "./tool-bridge.js";

/** Narrow MCP surface: no resources, prompts, shell, dynamic servers or file roots. */
export async function mcpRequest(
  message: any,
  tool: (args: unknown) => Promise<unknown>,
) {
  if (
    !message ||
    message.jsonrpc !== "2.0" ||
    typeof message.method !== "string" ||
    (typeof message.id !== "number" && typeof message.id !== "string")
  )
    throw Error("Invalid MCP request");
  const reply = (result: unknown) => ({
    jsonrpc: "2.0",
    id: message.id,
    result,
  });
  switch (message.method) {
    case "initialize":
      return reply({
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "relay-controlled", version: "1.0.0" },
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({
        tools: [
          {
            name: "workbench_tool",
            description:
              "Only explicitly authorized project files and restricted tests. No shell.",
            inputSchema: TOOL_SCHEMA,
          },
        ],
      });
    case "tools/call": {
      if (message.params?.name !== "workbench_tool") break;
      try {
        return reply({
          content: [
            {
              type: "text",
              text: JSON.stringify(await tool(message.params.arguments)),
            },
          ],
        });
      } catch {
        return reply({
          isError: true,
          content: [
            { type: "text", text: "受控工具拒绝或执行失败，请查看平台记录。" },
          ],
        });
      }
    }
  }
  return {
    jsonrpc: "2.0",
    id: message.id,
    error: { code: -32601, message: "Method or tool not enabled" },
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const path = process.env.RELAY_BRIDGE_SOCKET,
    token = process.env.RELAY_BRIDGE_TOKEN;
  if (!path || !token) process.exit(1);
  let buffer = "",
    pending = false,
    initialized = false;
  const decoder = new StringDecoder("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += decoder.write(chunk);
    if (Buffer.byteLength(buffer) > 1024 * 1024) process.exit(1);
    while (buffer.includes("\n")) {
      const index = buffer.indexOf("\n"),
        line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      let message: any;
      try {
        message = JSON.parse(line);
      } catch {
        process.exit(1);
      }
      if (message?.jsonrpc !== "2.0") process.exit(1);
      if (
        message.method === "notifications/initialized" &&
        message.id === undefined
      ) {
        initialized = true;
        continue;
      }
      if (message.id === undefined) continue;
      if (pending || (!initialized && message.method !== "initialize")) {
        process.stdout.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -32600, message: "MCP not ready" },
          }) + "\n",
        );
        continue;
      }
      pending = true;
      void mcpRequest(message, (args) => callToolBridge(path, token, args))
        .then((reply) => {
          process.stdout.write(JSON.stringify(reply) + "\n");
        })
        .catch(() => process.exit(1))
        .finally(() => {
          pending = false;
        });
    }
  });
  process.stdin.on("end", () => process.exit(0));
  process.stdout.on("error", () => process.exit(1));
}
