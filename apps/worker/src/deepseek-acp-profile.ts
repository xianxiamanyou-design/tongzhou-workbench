import { createHash } from "node:crypto";
import { isAbsolute, normalize, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { TOOL_SCHEMA } from "../../../packages/contracts/src/index.js";

/** Candidate only. A matching package is not a model, task, or Windows acceptance. */
export const DEEPSEEK_CONTROLLED_ACP_VERSION = "0.2.1-rc.2" as const;
export const DEEPSEEK_CONTROLLED_ACP_ASAR_HASH = "b9ec4c2bbc20c9dbc3e39fa4c961434a943434ab0a803052b26753dd15f3b066";
export const DEEPSEEK_CONTROLLED_TOOL = "mcp__tongzhou__workbench_tool" as const;
export const DEEPSEEK_CONTROLLED_TRANSPORT_SERVICE = "tongzhouControlledTransport" as const;

/** The launcher must observe the actual MCP transport, not just the tool catalog.
 * A cached constant true, process existence, or the tool-bridge listener alone is
 * not an implementation of this contract. The official 0.2.1 MCP plugin retains
 * its tool definitions after disconnect when reconnect.enabled is false.
 */
export interface DeepSeekControlledTransport {
  isConnected(): boolean;
  onDisconnect(listener: () => void): () => void;
}

export interface DeepSeekControlledAcpProfileOptions {
  persistenceRoot: string;
  workingDirectory: string;
  guardPluginPath: string;
  transportPluginPath: string;
  providerPluginPath: string;
  provider: string;
  model: string;
  mcpCommand: string;
  mcpArgs: readonly string[];
  mcpEnv: {
    RELAY_BRIDGE_SOCKET: string;
    RELAY_BRIDGE_TOKEN: string;
    TSX_TSCONFIG_PATH: string;
  };
}

function absolutePath(value: unknown): asserts value is string {
  if (typeof value !== "string" || !isAbsolute(value) || normalize(value) !== value ||
      value.length > 4096 || /[\u0000-\u001f\u007f]/.test(value))
    throw Error("DSH候选需要规范的本机绝对路径");
}
function canonical(value: unknown): string {
  const normalizeValue = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(normalizeValue);
    if (item && typeof item === "object") return Object.fromEntries(Object.entries(item)
      .sort(([a], [b]) => a.localeCompare(b)).map(([key, v]) => [key, normalizeValue(v)]));
    if (item === null || typeof item === "string" || typeof item === "boolean" ||
        typeof item === "number" && Number.isFinite(item)) return item;
    throw Error("DSH候选配置不是有限JSON");
  };
  return JSON.stringify(normalizeValue(value));
}

/** Pure construction: it neither creates directories nor installs or launches DSH.
 * All paths/argv are launcher-owned inputs, never values accepted from a webpage.
 * The effective profile must also be checked by the launcher before boot.
 * The transport observer is deliberately not fabricated by this profile.
 */
export function deepSeekControlledAcpProfile(options: DeepSeekControlledAcpProfileOptions) {
  if (!options || typeof options !== "object" || Array.isArray(options)) throw Error("DSH候选参数无效");
  if (Object.keys(options).sort().join() !== ["persistenceRoot", "workingDirectory", "guardPluginPath", "transportPluginPath", "providerPluginPath", "provider", "model", "mcpCommand", "mcpArgs", "mcpEnv"].sort().join())
    throw Error("DSH候选不接受额外配置");
  for (const path of [options.persistenceRoot, options.workingDirectory, options.guardPluginPath, options.transportPluginPath, options.providerPluginPath, options.mcpCommand]) absolutePath(path);
  // Persistence must not live inside the task's readable working copy, or vice versa.
  const nested = (a: string, b: string) => { const r = relative(a, b); return r === "" || (!r.startsWith("../") && r !== ".." && !isAbsolute(r)); };
  if (nested(options.persistenceRoot, options.workingDirectory) || nested(options.workingDirectory, options.persistenceRoot))
    throw Error("DSH候选会话与工作副本必须分开");
  if (![options.guardPluginPath, options.transportPluginPath, options.providerPluginPath].every(p => p.endsWith(".mjs"))) throw Error("DSH候选约束插件必须是固定MJS文件");
  if (![options.provider, options.model].every(v => typeof v === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(v))) throw Error("DSH候选必须固定准确模型路由");
  if (!Array.isArray(options.mcpArgs) || options.mcpArgs.length !== 3 || options.mcpArgs[0] !== "--import")
    throw Error("DSH候选只允许固定Node受控工具入口");
  // This is the same explicit tsx loader + mcp-stdio entry used by the platform.
  const loader = options.mcpArgs[1];
  if (typeof loader !== "string" || /[\u0000-\u001f\u007f]/.test(loader) ||
      !(isAbsolute(loader) || loader.startsWith("file:///")) || loader.length > 4096)
    throw Error("DSH候选工具加载器路径无效");
  absolutePath(options.mcpArgs[2]);
  if (!options.mcpArgs[2].endsWith("/apps/worker/src/mcp-stdio.ts")) throw Error("DSH候选工具入口不是固定平台模块");
  const env = options.mcpEnv;
  if (!env || typeof env !== "object" || Array.isArray(env) || Object.keys(env).sort().join() !==
      ["RELAY_BRIDGE_SOCKET", "RELAY_BRIDGE_TOKEN", "TSX_TSCONFIG_PATH"].sort().join() ||
      typeof env.RELAY_BRIDGE_TOKEN !== "string" || !/^[a-f0-9]{64}$/.test(env.RELAY_BRIDGE_TOKEN))
    throw Error("DSH候选工具环境仅允许本次桥接身份");
  absolutePath(env.RELAY_BRIDGE_SOCKET); absolutePath(env.TSX_TSCONFIG_PATH);
  return {
    manifest: { name: "tongzhou-dsh-controlled-acp", private: true, dsh: { profile: { bundles: [] as string[] } } },
    entries: [
      { id: "llm", name: "@deepseek-ai/dsh-llm" },
      { id: "session", name: "@deepseek-ai/dsh-session" },
      { id: "agent", name: "@deepseek-ai/dsh-agent" },
      { id: "session-persistence-jsonl", name: "@deepseek-ai/dsh-session-persistence-jsonl", config: { root: options.persistenceRoot, compression: "none" } },
      { id: "system-prompt", name: "@deepseek-ai/dsh-system-prompt", config: { includeHarnessIdentity: false, includeRuntimeContext: false } },
      { id: "tools", name: "@deepseek-ai/dsh-tools", config: { mode: "native", maxParallelSubCalls: 1 } },
      { id: "session-projection", name: "@deepseek-ai/dsh-session-projection" },
      { id: "tongzhou-controlled-guard", name: pathToFileURL(options.guardPluginPath).href, config: { workingDirectory: options.workingDirectory, provider: options.provider, model: options.model } },
      { id: "tongzhou-controlled-transport", name: pathToFileURL(options.transportPluginPath).href, config: {
        command: options.mcpCommand, args: [...options.mcpArgs], env: { ...env }, cwd: options.workingDirectory,
      } },
      { id: "tongzhou-selected-provider", name: pathToFileURL(options.providerPluginPath).href },
      { id: "agent-loop", name: "@deepseek-ai/dsh-agent-loop", inject: ["tongzhouControlledAcp"], config: { agents: [], maxParallelToolCalls: 1 } },
      { id: "acp", name: "@deepseek-ai/dsh-acp", inject: ["tongzhouControlledAcp", "tongzhouControlledModel"], config: { provider: options.provider, model: options.model } },
    ],
  };
}

/** The dump may reorder object keys, but no row/field, default provider, or disabled
 * extra plugin is accepted. This check does not validate filesystem identities. */
export function assertDeepSeekControlledAcpEntries(raw: unknown, options: DeepSeekControlledAcpProfileOptions): string {
  const expected = deepSeekControlledAcpProfile(options).entries;
  if (canonical(raw) !== canonical(expected)) throw Error("DSH候选实际配置与固定受控组合不一致");
  return createHash("sha256").update(canonical(expected)).digest("hex");
}

/** Public text only: thought updates, metadata, raw tool arguments and foreign
 * session updates have no display path here. Event/state handling stays outside. */
export function deepSeekPublicAcpText(params: unknown, sessionId: string): string | undefined {
  if (!sessionId || !params || typeof params !== "object") return;
  const p = params as { sessionId?: unknown; update?: { sessionUpdate?: unknown; content?: { type?: unknown; text?: unknown } } };
  if (p.sessionId !== sessionId || p.update?.sessionUpdate !== "agent_message_chunk" ||
      p.update.content?.type !== "text" || typeof p.update.content.text !== "string" || p.update.content.text.length > 65_536) return;
  return p.update.content.text;
}

// Fixed codes from the reviewed official LlmError contract. Never forward its
// message, cause, request, headers, or arbitrary vendor metadata to the caller.
export const DEEPSEEK_SAFE_FAILURE_CODES = [
  'ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_TOKEN_INVALID', 'AUTH',
  'ACCOUNT_QUOTA', 'QUOTA', 'UNKNOWN_MODEL', 'MODEL_UNSUPPORTED',
  'CLIENT_UPGRADE_REQUIRED', 'TIMEOUT', 'TRANSPORT',
] as const;

/** Self-contained ESM for the official loader; no vendor import, app launch or TS
 * dependency. API provenance: installed 0.2.1-rc.2 dsh-tools guard/schemas/get/
 * wireSchemas, tools/change; dsh-agent list/agent-created; agent/request waterfall.
 * This is a composition boundary, not a sandbox against arbitrary hostile JS.
 */
export function deepSeekControlledGuardPluginSource(): string {
  return `// Tongzhou controlled ACP candidate; no model adapter or credentials.\n` +
    `const EXPECTED_SCHEMA = ${JSON.stringify(TOOL_SCHEMA)};\n` +
    `const SAFE_FAILURE_CODES = ${JSON.stringify(DEEPSEEK_SAFE_FAILURE_CODES)};\n` + String.raw`
export const name = "tongzhou-controlled-acp-guard";
export const inject = ["tools", "agents", "tongzhouControlledTransport"];
const TOOL = "mcp__tongzhou__workbench_tool";
const DENIED = "同舟受控工具已停止或未就绪，请核对原任务；不会自动重试。";
const stable = value => JSON.stringify(value, function(key, v) {
  return v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v;
});
export async function apply(ctx, config) {
  if (!config || Object.keys(config).sort().join() !== "model,provider,workingDirectory" ||
      [config.workingDirectory, config.provider, config.model].some(v => typeof v !== "string" || !v))
    throw Error("同舟受控目录配置无效");
  const tools = ctx.get("tools"), agents = ctx.get("agents"), transport = ctx.get("tongzhouControlledTransport");
  if (!tools || !agents || typeof agents.list !== "function" ||
      ["guard", "schemas", "get", "wireSchemas"].some(k => typeof tools[k] !== "function") ||
      !transport || typeof transport.isConnected !== "function" || typeof transport.onDisconnect !== "function")
    throw Error("缺少可核实的受控工具或传输观察，拒绝就绪");
  let ready = false, revoked = false, reason = "not-ready", definition, schema, execute, projectContent, output;
  let admittedAgent;
  let observedTurn, lastSequence = -1;
  const disposers = [];
  const revoke = code => { if (!revoked) reason = code; revoked = true; ready = false; };
  const connected = () => { try { return transport.isConnected() === true; } catch { return false; } };
  const catalog = scope => {
    const all = tools.schemas(scope), wire = tools.wireSchemas(scope);
    if (!Array.isArray(all) || all.length !== 1 || all[0]?.name !== TOOL ||
        stable(all[0].parameters) !== stable(EXPECTED_SCHEMA) ||
        !wire || !Array.isArray(wire.knownNames) || wire.knownNames.length !== 1 || wire.knownNames[0] !== TOOL ||
        stable(wire.schemas) !== stable(all)) return false;
    const actual = tools.get(TOOL, scope);
    if (!actual || typeof actual.execute !== "function") return false;
    if (definition && (actual !== definition || actual.execute !== execute || actual.projectContent !== projectContent ||
        actual.output !== output || stable(all) !== schema)) return false;
    return true;
  };
  const check = () => {
    if (revoked || !ready) return false;
    if (!connected()) { revoke("transport-disconnected"); return false; }
    try {
      if (!catalog()) { revoke("tool-catalog-changed"); return false; }
      const live = agents.list();
      if (!Array.isArray(live) || live.length > 1 || live.some(a => a !== admittedAgent || !catalog(a))) {
        revoke("agent-scope-changed"); return false;
      }
    } catch { revoke("tool-inspection-failed"); return false; }
    return true;
  };
  const assertReady = () => { if (!check()) throw Error(DENIED); };
  const dispose = () => {
    revoke("disposed");
    for (const fn of disposers.splice(0).reverse()) { try { fn(); } catch {} }
  };
  try {
    const offDisconnect = transport.onDisconnect(() => revoke("transport-disconnected"));
    if (typeof offDisconnect !== "function") throw Error("传输观察没有生命周期回收接口");
    disposers.push(offDisconnect);
    disposers.push(tools.guard(exec => {
      if (!check() || exec.name !== TOOL || !admittedAgent || exec.agent !== admittedAgent || exec.parent !== undefined)
        return DENIED;
    }));
    disposers.push(ctx.on("tools/change", () => { if (ready) revoke("tool-catalog-changed"); }));
    disposers.push(ctx.on("agent/created", ({agent, source}) => {
      if (!ready || revoked || !connected() || admittedAgent || source !== "startup" ||
          agent?.session?.header?.cwd !== config.workingDirectory || agent?.session?.header?.parentSession !== undefined)
        { revoke("agent-not-fresh"); throw Error(DENIED); }
      admittedAgent = agent;
      assertReady();
    }));
    disposers.push(ctx.on("agent/disposed", () => revoke("agent-disposed")));
    // ACP end_turn also represents blocked/aborted turns in this DSH version.
    // Keep exact official lifecycle evidence separately; never infer adoption,
    // successful tests or a saved platform version from that wire string.
    disposers.push(ctx.on("session/event", (session, event) => {
      if (!admittedAgent || session !== admittedAgent.session) return;
      if (!Number.isSafeInteger(event?.seq) || event.seq <= lastSequence) {
        revoke("session-event-order-invalid"); return;
      }
      lastSequence = event.seq;
      if (event.type === "turn/start") {
        if (observedTurn || !Number.isSafeInteger(event.data?.turn)) { revoke("turn-reused"); return; }
        observedTurn = { number:event.data.turn, terminal:null, toolCalls:0, toolErrors:0 };
      } else if (observedTurn && event.data?.turn === observedTurn.number) {
        if (event.type === "tool/call") observedTurn.toolCalls++;
        if (event.type === "tool/result" && event.data?.message?.isError === true) observedTurn.toolErrors++;
        if (event.type === "turn/end") {
          const kind = event.data?.reason?.kind;
          observedTurn.terminal = ["completed", "aborted", "blocked", "error"].includes(kind) ? kind : "unknown";
          const code = event.data?.reason?.error?.code;
          if (kind === "error" && SAFE_FAILURE_CODES.includes(code)) observedTurn.failureCode = code;
          revoke("turn-ended");
        }
      }
    }));
    disposers.push(ctx.on("agent/request", async (_request, next) => {
      assertReady();
      if (!admittedAgent) throw Error(DENIED);
      const proposal = await next();
      assertReady();
      if (proposal?.provider !== config.provider || proposal?.model !== config.model) {
        revoke("model-route-changed"); throw Error(DENIED);
      }
      return proposal;
    }));
    disposers.push(ctx.on("tools/post-execute", async (_exec, result, next) => {
      if (result?.isError === true) revoke("tool-failed");
      return next();
    }));
    ctx.effect(() => dispose, "tongzhou.controlled-acp.guard");
    const deadline = Date.now() + 5000;
    while (!revoked) {
      if (connected() && catalog()) break;
      if (tools.schemas().length > 1 || Date.now() >= deadline) throw Error("受控工具与传输未同时就绪");
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    if (revoked || !connected() || !catalog() || agents.list().length !== 0) throw Error("受控组合无法安全就绪");
    definition = tools.get(TOOL); execute = definition.execute; projectContent = definition.projectContent; output = definition.output;
    schema = stable(tools.schemas()); ready = true; reason = "ready";
    assertReady();
    const service = Object.freeze({
      assertReady,
      revoke: () => revoke("owner-revoked"),
      snapshot: () => { check(); return Object.freeze({ ready: ready && !revoked, reason, toolCount: ready && !revoked ? 1 : 0,
        candidate: true, modelAuthentication: "unknown", taskVerified: false,
        sessionId: admittedAgent?.session?.header?.id,
        observedTurn: observedTurn ? Object.freeze({...observedTurn}) : null }); },
    });
    ctx.provide("tongzhouControlledAcp", service);
  } catch (error) { dispose(); throw error; }
}
`;
}
