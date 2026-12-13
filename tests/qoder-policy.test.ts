import { expect, it } from "vitest";
import {
  isEmptyQoderInventory,
  parseQoderModels,
  qoderIsolationSettings,
  qoderIsolationArgs,
  qoderDeniedTools,
  qoderPolicyVersion,
  qoderProcessEnv,
  requireQoderRuntimeEvidence,
  qoderVerificationFingerprint,
} from "../apps/worker/src/qoder-policy.js";
import type { AgentProductStatus } from "../packages/contracts/src/index.js";

it("does not send a confirmed task under different policy evidence even if the new proof is valid", () => {
  const report = {
    binaryFingerprint: "pinned",
    adapterVersion: "adapter",
    toolPolicyVersion: qoderPolicyVersion,
    isolation: {
      runtime: "verified",
      evidence: { kind: "local-offline-policy", digest: "a".repeat(64) },
    },
  } as AgentProductStatus;
  const fingerprint = qoderVerificationFingerprint(report);
  expect(() => requireQoderRuntimeEvidence(report, fingerprint)).not.toThrow();
  expect(() => requireQoderRuntimeEvidence(report)).toThrow("不一致");
  expect(() =>
    requireQoderRuntimeEvidence(
      { ...report, isolation: { ...report.isolation!, runtime: "unknown" } },
      fingerprint,
    ),
  ).toThrow("未核实");
  expect(() =>
    requireQoderRuntimeEvidence(
      {
        ...report,
        isolation: {
          ...report.isolation!,
          evidence: { ...report.isolation!.evidence!, digest: "b".repeat(64) },
        },
      },
      fingerprint,
    ),
  ).toThrow("未发送正文");
});

it("forces vendor background codebase and automatic workflows off without inheriting the host environment", () => {
  const before = { ...process.env };
  const env = qoderProcessEnv("/synthetic/profile");
  expect(env).toEqual({
    PATH: "/usr/bin:/bin",
    QODERCN_CONFIG_DIR: "/synthetic/profile",
    NO_COLOR: "1",
    QODERCN_HTTPDNS: "0",
    QODERCN_FEATURE_CODEBASE_BACKFLOW: "0",
    QODER_FEATURE_WORKFLOWS_DISABLE: "1",
  });
  expect(env).not.toHaveProperty("HOME");
  expect(env).not.toHaveProperty("QODER_FAKE_STREAM_DELAY_MS");
  expect(process.env).toEqual(before);
});

it("blocks automatic file mentions as well as native tools, with separate CLI deny arguments", () => {
  const args = qoderIsolationArgs("/synthetic/profile with spaces");
  expect(args[args.indexOf("--config-dir") + 1]).toBe(
    "/synthetic/profile with spaces",
  );
  const rules = args.flatMap((arg, index) =>
    arg === "--disallowed-tools" ? [args[index + 1]] : [],
  );
  expect(rules).toEqual(qoderDeniedTools);
  expect(rules).toEqual(
    expect.arrayContaining([
      "Read",
      "Read(**)",
      "Read(//**/*)",
      "Write",
      "Bash",
      "Task",
    ]),
  );
  // 1.1.63's attachment matcher discards the /** suffix: Read(//**) is not enough.
  expect(rules).not.toContain("Read(//**)");
  expect(args[args.indexOf("--tools") + 1]).toBe("");
  expect(args[args.indexOf("--setting-sources") + 1]).toBe("");
  expect(args[args.indexOf("--permission-mode") + 1]).toBe("default");
  expect(args.join(" ")).not.toMatch(/fake-responses|yolo|bypassPermissions/);
  expect(qoderPolicyVersion).not.toBe("qoder-controlled-v2");
});

it("explicitly disables native statistics and Git hook installation without editing global settings", () => {
  const args = qoderIsolationArgs("/synthetic/profile");
  const settings = JSON.parse(args[args.indexOf("--settings") + 1]);
  expect(settings).toEqual(qoderIsolationSettings);
  expect(settings.privacy).toEqual({ usageStatisticsEnabled: false });
  expect(settings.aiCodeStatistics).toEqual({
    enabled: false,
    installGitCommitHook: false,
  });
});

it("disables the independent personal-skill source, hooks and skill shell execution", () => {
  expect(qoderIsolationSettings.skills).toEqual({
    enabled: false,
    loadFromAgentsDirectory: false,
    disableShellExecution: true,
  });
  expect(qoderIsolationSettings.disableAllHooks).toBe(true);
  expect(qoderIsolationSettings.general).toEqual({
    enableAutoUpdate: false,
    retryFetchErrors: false,
  });
  expect(
    Object.values(qoderIsolationSettings.agents.overrides).every(
      (value) => !value.enabled,
    ),
  ).toBe(true);
});

it("parses a real model table without inventing reasoning levels or Auto's underlying model", () => {
  expect(parseQoderModels("MODEL\nAuto\nQwen3.8-Max\nKimi-K3\nAuto\n")).toEqual(
    ["Auto", "Qwen3.8-Max", "Kimi-K3"],
  );
});

it.each([
  "",
  "MODEL",
  "Please log in\nAuto",
  "MODEL\n<script>alert(1)</script>",
  `MODEL\n${"x".repeat(101)}`,
  `MODEL\n${Array(201).fill("Auto").join("\n")}`,
])("rejects incomplete or unrecognized model output", (output) => {
  expect(() => parseQoderModels(output)).toThrow("格式无法核实");
});

it("requires exact empty inventories and keeps discovered built-in agents blocked", () => {
  expect(isEmptyQoderInventory("skills", "No skills discovered.\n")).toBe(true);
  expect(
    isEmptyQoderInventory(
      "plugins",
      "No plugins installed. Use `qodercli plugins install` to install a plugin.\n",
    ),
  ).toBe(true);
  expect(isEmptyQoderInventory("mcp", "No MCP servers configured.")).toBe(true);
  expect(isEmptyQoderInventory("agents", "No agents discovered.")).toBe(true);
  expect(
    isEmptyQoderInventory(
      "agents",
      "5 active agents\n\nBuilt-in:\n  Explore · Inherit",
    ),
  ).toBe(false);
  expect(
    isEmptyQoderInventory(
      "skills",
      "No skills discovered.\nPrivate skill Enabled",
    ),
  ).toBe(false);
  expect(isEmptyQoderInventory("mcp", "")).toBe(false);
});
