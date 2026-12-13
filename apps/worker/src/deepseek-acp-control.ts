import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import type { Readable, Writable } from "node:stream";
import { z } from "zod";
import { AcpClient } from "./acp-client.js";

export const DEEPSEEK_CANDIDATE_VERSION = "0.2.0-rc.2" as const;
export const DEEPSEEK_PLATFORM_TOOL_ALLOWLIST = Object.freeze([
  "file.read", "file.list", "file.write", "test.run", "browser.verify",
] as const);
/** Control-surface exploration only. No default base/sdk bundle, adapter, shell or tools. */
export function deepSeekControlProfile(persistenceRoot: string) {
  if (!isAbsolute(persistenceRoot) || /[\u0000-\u001f\u007f]/.test(persistenceRoot))
    throw Error("DSH候选持久目录必须是明确的绝对路径");
  return {
    manifest: { name: "tongzhou-dsh-control", private: true, dsh: { profile: { bundles: [] } } },
    entries: [
      { id: "llm", name: "@deepseek-ai/dsh-llm" },
      { id: "session", name: "@deepseek-ai/dsh-session" },
      { id: "agent", name: "@deepseek-ai/dsh-agent" },
      { id: "session-persistence-jsonl", name: "@deepseek-ai/dsh-session-persistence-jsonl", config: { root: persistenceRoot, compression: "none" } },
      { id: "acp-app-startup", name: "@deepseek-ai/dsh-acp-app" },
      { id: "acp", name: "@deepseek-ai/dsh-acp", inject: ["acpAppStartup"], config: {} },
    ],
  };
}
/** The effective dump must be exactly the reviewed control tree; disabled unknown rows also fail. */
export function assertDeepSeekControlEntries(raw: unknown, persistenceRoot: string): string {
  const expected = deepSeekControlProfile(persistenceRoot).entries;
  if (!Array.isArray(raw) || raw.length !== expected.length) throw Error("DSH候选配置不是固定控制面组合");
  for (let i = 0; i < expected.length; i++) {
    const entry = raw[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw Error("DSH候选插件条目格式无效");
    // YAML key ordering is irrelevant, but every field/config value is checked.
    const canonical = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(canonical);
      if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
      return value;
    };
    if (JSON.stringify(canonical(entry)) !== JSON.stringify(canonical(expected[i])))
      throw Error("DSH候选含未审查的插件、配置或权限");
  }
  return createHash("sha256").update(JSON.stringify(expected)).digest("hex");
}
export type DeepSeekControlObservation = {
  candidate: true; protocolVersion: 1; declaredAgentVersion: string; controlProfileHash: string;
  modelAuthentication: "unknown"; modelCalls: 0; runtimeValidated: false; toolsEnabled: false;
};
/** Only initialize and an empty isolated session listing are exposed; no prompt/authenticate/resume API. */
export class DeepSeekAcpControl {
  private readonly client: AcpClient;
  private started = false;
  private initialized = false;
  constructor(input: Readable, private readonly output: Writable, private readonly controlProfileHash: string, timeoutMs = 5000) {
    if (!/^[a-f0-9]{64}$/.test(controlProfileHash) || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 15000)
      throw Error("DSH候选控制面身份或通信时限无效");
    // The shared transport rejects all reverse fs/terminal/permission methods.
    // This alone would not restrict DSH's own tools; the exact tool-free tree is required separately.
    this.client = new AcpClient(input, output, () => {}, timeoutMs, 256 * 1024);
  }
  async initialize(): Promise<DeepSeekControlObservation> {
    if (this.started) throw Error("DSH候选握手已执行，不自动重复");
    this.started = true;
    const response = z.object({ protocolVersion: z.literal(1),
      agentInfo: z.object({ name: z.literal("deepseek-harness-acp"), version: z.string().min(1).max(80) }) }).passthrough().parse(
      await this.client.request("initialize", { protocolVersion: 1,
        clientInfo: { name: "tongzhou-candidate-control", version: "1" },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }));
    this.initialized = true;
    return { candidate: true, protocolVersion: 1, declaredAgentVersion: response.agentInfo.version,
      controlProfileHash: this.controlProfileHash, modelAuthentication: "unknown", modelCalls: 0,
      runtimeValidated: false, toolsEnabled: false };
  }
  async inspectEmptySessionList(): Promise<{ sessionCount: 0; modelCalls: 0 }> {
    if (!this.initialized) throw Error("DSH候选尚未握手");
    const response = z.object({ sessions: z.array(z.unknown()).max(0), nextCursor: z.string().nullable().optional() }).passthrough().parse(
      await this.client.request("session/list", {}));
    if (response.nextCursor) throw Error("DSH候选持久目录不是空的独立环境");
    return { sessionCount: 0, modelCalls: 0 };
  }
  close(): void { this.client.close(); this.output.end(); }
}
