// Verified against the pinned CN 1.1.63 schema. These settings are passed only
// to child processes; never persist them to the user's global settings.
import { createHash } from "node:crypto";
import type { AgentProductStatus } from "../../../packages/contracts/src/index.js";
export const qoderPolicyVersion = "qoder-controlled-v5";
export const qoderAdapterVersion = "qoder-acp-v2";

export function qoderVerificationFingerprint(report: AgentProductStatus) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        report.binaryFingerprint,
        report.adapterVersion,
        report.toolPolicyVersion,
        report.isolation?.evidence?.digest,
      ]),
    )
    .digest("hex");
}

export function requireQoderRuntimeEvidence(
  report: AgentProductStatus,
  expected?: string,
) {
  if (report.isolation?.runtime !== "verified" || !report.isolation.evidence)
    throw Error("Qoder 运行时隔离尚未核实，未发送正文");
  if (!expected || qoderVerificationFingerprint(report) !== expected)
    throw Error(
      "Qoder 权限证据与已确认请求不一致，请重新检查并预览；未发送正文",
    );
}

/** Pinned 1.1.63 bundle: these override remote feature gates, including updates.
 * Kept child-only. Never inherit user environment or rewrite global settings.
 * The installed-bundle audit exercises both guards against enabled remote flags.
 */
export function qoderProcessEnv(profile: string) {
  return {
    PATH: "/usr/bin:/bin",
    QODERCN_CONFIG_DIR: profile,
    NO_COLOR: "1",
    // Pinned CN CLI: use system DNS instead of cached HTTPDNS IPs, which
    // bypass this Mac's domain-based network routing. TLS stays verified.
    QODERCN_HTTPDNS: "0",
    QODERCN_FEATURE_CODEBASE_BACKFLOW: "0",
    QODER_FEATURE_WORKFLOWS_DISABLE: "1",
  };
}
// Bare Read only blocks tool invocation, not automatic @file attachments.
// In 1.1.63 Read(//**) normalizes to an empty ignore pattern. Keep both a
// basename rule and a non-empty absolute-path glob; exercised by the offline CLI test.
export const qoderDeniedTools = [
  "Read",
  "Read(**)",
  "Read(//**/*)",
  "Edit",
  "Write",
  "Bash",
  "WebFetch",
  "WebSearch",
  "Task",
];
export const qoderIsolationSettings = {
  general: { enableAutoUpdate: false, retryFetchErrors: false },
  // Tool discovery alone does not cover input @file attachments. The pinned
  // CLI's attachment reader separately consults native Read deny rules.
  privacy: { usageStatisticsEnabled: false },
  aiCodeStatistics: { enabled: false, installGitCommitHook: false },
  security: { disableYoloMode: true },
  skills: {
    enabled: false,
    loadFromAgentsDirectory: false,
    disableShellExecution: true,
  },
  disableAllHooks: true,
  autoMemoryEnabled: false,
  autoMemoryUserScopeEnabled: false,
  agentsMdExcludes: ["**/*"],
  context: { loadMemoryFromIncludeDirectories: false },
  agents: {
    overrides: Object.fromEntries(
      [
        "Explore",
        "general-purpose",
        "Plan",
        "qoder-guide",
        "statusline-setup",
      ].map((name) => [name, { enabled: false }]),
    ),
  },
};

/** Shared by production and the explicit offline installed-CLI diagnostic. */
export function qoderIsolationArgs(profile: string): string[] {
  return [
    "--config-dir",
    profile,
    "--setting-sources",
    "",
    "--settings",
    JSON.stringify(qoderIsolationSettings),
    "--disable-builtin-skills",
    "--tools",
    "",
    // The pinned CLI accumulates each flag; a comma-joined string is one rule.
    ...qoderDeniedTools.flatMap((rule) => ["--disallowed-tools", rule]),
    "--strict-mcp-config",
    "--mcp-config",
    JSON.stringify({ mcpServers: {} }),
    "--permission-mode",
    "default",
    "--max-model-request-retries",
    "0",
  ];
}

/** Machine ids, not the CLI's human-readable --list-models table. */
export function qoderSessionCatalog(session: any) {
  const list = session?.models?.availableModels;
  const current = session?.models?.currentModelId;
  if (
    !Array.isArray(list) ||
    !list.length ||
    list.length > 200 ||
    typeof current !== "string"
  )
    throw Error("ACP 模型目录缺失");
  const models = list.map((m: any) => {
    if (
      typeof m.modelId !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/.test(m.modelId) ||
      typeof m.name !== "string" ||
      !m.name.trim() ||
      m.name.length > 150
    )
      throw Error("ACP 模型目录格式错误");
    return { id: m.modelId as string, name: m.name as string };
  });
  if (
    new Set(models.map((m) => m.id)).size !== models.length ||
    !models.some((m) => m.id === current)
  )
    throw Error("ACP 当前模型无法核对");
  const option = session?.configOptions?.find(
    (o: any) => o.id === "reasoning_effort" && o.type === "select",
  );
  const efforts = option?.options?.map((o: any) => o.value);
  const allowed = [
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
    "ultra",
  ];
  const known =
    Array.isArray(efforts) &&
    efforts.length > 0 &&
    efforts.every((e) => allowed.includes(e));
  return {
    models,
    current,
    ...(known
      ? {
          efforts:
            efforts as import("../../../packages/contracts/src/index.js").ReasoningEffort[],
          defaultEffort: efforts.includes(option.currentValue)
            ? (option.currentValue as import("../../../packages/contracts/src/index.js").ReasoningEffort)
            : undefined,
        }
      : {}),
  };
}

export function parseQoderModels(output: string): string[] {
  const lines = output
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (
    lines.shift() !== "MODEL" ||
    !lines.length ||
    lines.length > 200 ||
    lines.some((line) => !/^[A-Za-z0-9][A-Za-z0-9._:/ -]{0,99}$/.test(line))
  )
    throw Error("模型目录格式无法核实");
  return [...new Set(lines)];
}

export type InventoryKind = "skills" | "plugins" | "agents" | "mcp";
export function isEmptyQoderInventory(
  kind: InventoryKind,
  output: string,
): boolean {
  const text = output.trim();
  // Unknown format is not evidence of isolation; do not use a substring test.
  return (
    {
      skills: ["No skills discovered."],
      plugins: [
        "No plugins installed. Use `qodercli plugins install` to install a plugin.",
      ],
      agents: ["No agents discovered."],
      mcp: ["No MCP servers configured."],
    } satisfies Record<InventoryKind, string[]>
  )[kind].includes(text);
}
