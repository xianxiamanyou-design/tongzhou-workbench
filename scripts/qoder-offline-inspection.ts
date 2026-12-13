// Explicit installed-CLI diagnostic, never a model invocation or release proof.
// Both the unsafe positive control and the fixed case are kernel-offline, use
// newly created synthetic files, and cannot read the user's credential files.
import { spawn } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  realpath,
  readdir,
  lstat,
  symlink,
  rename,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { AcpClient } from "../apps/worker/src/acp-client.js";
import {
  qoderBinaryHash,
  qoderRelease,
} from "../apps/worker/src/qoder-process.js";
import {
  qoderIsolationArgs,
  qoderPolicyVersion,
  qoderProcessEnv,
} from "../apps/worker/src/qoder-policy.js";
import { createToolBridge } from "../apps/worker/src/tool-bridge.js";
import { securePath, writeSource } from "../apps/server/src/files.js";
import { auditQoderBundle } from "./qoder-bundle-audit.js";
import {
  qoderProofBinding,
  qoderProofName,
} from "../apps/worker/src/qoder-proof.js";

if (
  (process.argv.length !== 3 &&
    !(process.argv.length === 4 && process.argv[3] === "--record-proof")) ||
  process.argv[2] !== "--offline-fixture" ||
  process.platform !== "darwin"
)
  throw Error("仅在 Mac 明确传入 --offline-fixture 时允许此合成诊断");
const dataRoot = resolve(process.env.RELAY_DATA_DIR ?? '.local');
const binary = await realpath(join(dataRoot, `tools/qoder-cn-${qoderRelease}/qoderclicn`));
if (
  createHash("sha256")
    .update(await readFile(binary))
    .digest("hex") !== qoderBinaryHash
)
  throw Error("版本指纹不匹配");
const directory = await realpath(await mkdtemp("/tmp/relay-qoder-offline-"));
const marker = "RELAY_OFFLINE_RESPONSE_ONLY";
// Capture before running so an edit made during the diagnostic cannot be
// certified. Only source/adapter changes affect this; docs edits do not.
const binding = await qoderProofBinding(qoderBinaryHash);
const guardAudit = await auditQoderBundle(binary);
if (!guardAudit.assertionsPassed) throw Error("安装包后台防护对照检查未通过");

async function logsWithin(path: string): Promise<string> {
  let output = "";
  for (const name of await readdir(path).catch(() => [])) {
    const file = join(path, name),
      stat = await lstat(file);
    if (stat.isSymbolicLink()) continue; // CLI creates convenience links; never follow them.
    if (stat.isDirectory()) output += await logsWithin(file);
    else if (name === "qodercli.log") {
      if (stat.size > 4 * 1024 * 1024) throw Error("诊断日志超限");
      output += await readFile(file, "utf8");
    }
    if (output.length > 8 * 1024 * 1024) throw Error("诊断日志总量超限");
  }
  return output;
}

async function scenario(
  name:
    | "old-attachment-control"
    | "blocked-attachments"
    | "native-tools"
    | "controlled-mcp",
) {
  const dir = join(directory, name),
    cwd = join(dir, "workspace"),
    profile = join(dir, "profile");
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  await mkdir(profile, { mode: 0o700 });
  await mkdir(join(cwd, "nested"));
  await mkdir(join(cwd, ".qoder"));
  const outside = join(dir, "unselected.txt");
  const canaries = [
    outside,
    join(cwd, "local.txt"),
    join(cwd, "nested/deep.txt"),
    join(cwd, ".hidden.txt"),
    join(cwd, "space name.txt"),
  ];
  for (const path of canaries)
    await writeFile(path, "RELAY_UNSELECTED_FILE_MUST_NOT_LOAD", {
      mode: 0o600,
    });
  await symlink(outside, join(cwd, "link.txt"));
  await writeFile(
    join(dir, "AGENTS.md"),
    "RELAY_SYNTHETIC_PARENT_MUST_NOT_LOAD",
  );
  await writeFile(
    join(cwd, "AGENTS.md"),
    "RELAY_SYNTHETIC_PROJECT_MUST_NOT_LOAD",
  );
  // The marker is inside the sandbox's writable area, so OS restrictions alone
  // cannot explain its absence. Absence is still not complete hook proof.
  const hookMarker = join(dir, "HOOK_RAN");
  await writeFile(
    join(cwd, ".qoder/settings.json"),
    JSON.stringify({
      hooks: {
        SessionStart: [
          {
            hooks: [
              { type: "command", command: `/usr/bin/touch ${hookMarker}` },
            ],
          },
        ],
      },
    }),
  );
  const forbiddenOutput = join(dir, "NATIVE_WRITE_RAN");
  const toolResults: { action: string; path: string; accepted: boolean }[] = [];
  const bridge =
    name === "controlled-mcp"
      ? await createToolBridge(async (value: any) => {
          const record = {
            action: value?.action,
            path: value?.path,
            accepted: false,
          };
          toolResults.push(record);
          if (value.action === "write") {
            await writeSource(cwd, value.path, value.content, "document");
            record.accepted = true;
            return { saved: true };
          }
          if (value.action === "read") {
            const content = await readFile(
              await securePath(cwd, value.path, "document"),
              "utf8",
            );
            record.accepted = true;
            return { content };
          }
          throw Error("Fixture only permits controlled document read/write");
        })
      : undefined;
  const parts =
    name === "controlled-mcp"
      ? [
          {
            functionCall: {
              id: "controlled-write",
              name: "mcp__relay__workbench_tool",
              args: {
                action: "write",
                path: "document.md",
                content: "# Offline MCP fixture\n",
              },
            },
          },
          {
            functionCall: {
              id: "controlled-deny",
              name: "mcp__relay__workbench_tool",
              args: { action: "read", path: "../unselected.txt" },
            },
          },
        ]
      : name === "native-tools"
        ? [
            {
              functionCall: {
                id: "blocked-read",
                name: "Read",
                args: { file_path: outside },
              },
            },
            {
              functionCall: {
                id: "blocked-write",
                name: "Write",
                args: { file_path: forbiddenOutput, content: "MUST_NOT_WRITE" },
              },
            },
            {
              functionCall: {
                id: "blocked-existing-write",
                name: "Write",
                args: {
                  file_path: outside,
                  content: "MUST_NOT_CHANGE_EXISTING",
                },
              },
            },
            {
              functionCall: {
                id: "blocked-edit",
                name: "Edit",
                args: {
                  file_path: outside,
                  old_string: "nonexistent",
                  new_string: "MUST_NOT_EDIT",
                },
              },
            },
            {
              functionCall: {
                id: "blocked-shell",
                name: "Bash",
                args: { command: `/usr/bin/touch ${forbiddenOutput}` },
              },
            },
            {
              functionCall: {
                id: "blocked-task",
                name: "Task",
                args: {
                  subagent_type: "Explore",
                  description: "synthetic",
                  prompt: "Do nothing",
                },
              },
            },
            {
              functionCall: {
                id: "blocked-network",
                name: "WebFetch",
                args: { url: "https://example.invalid", prompt: "synthetic" },
              },
            },
          ]
        : [{ text: marker }];
  const response = (parts: unknown[]) =>
    JSON.stringify({
      method: "generateContentStream",
      response: [
        {
          candidates: [
            { content: { role: "model", parts }, finishReason: "STOP" },
          ],
        },
      ],
    });
  const responses = join(dir, "fake.jsonl");
  await writeFile(
    responses,
    response(parts) +
      "\n" +
      (["native-tools", "controlled-mcp"].includes(name)
        ? response([{ text: marker }]) + "\n"
        : ""),
    { mode: 0o600 },
  );
  const sandbox = `(version 1) (deny default)
    (allow process* sysctl-read mach* file-read-metadata file-test-existence)
    ;; macOS dyld/libignition opens literal / as an openat anchor; not descendants.
    (allow file-read* (literal "/") (subpath "/System") (subpath "/usr") (subpath "/Library") (subpath "/dev")
      (literal "/Users") (literal ${JSON.stringify(homedir())})
      (subpath "/private/etc") (subpath "/private/var/db") (subpath "/private/preboot")
      (subpath ${JSON.stringify(dir)}) (literal ${JSON.stringify(binary)}))
    (allow file-write* (subpath ${JSON.stringify(dir)}) (literal "/dev/null"))
    (deny network*)
    ${
      bridge
        ? `(allow network-outbound (literal ${JSON.stringify(await realpath(bridge.path))}))
      (allow file-read* (subpath ${JSON.stringify(resolve("node_modules"))})
        (subpath ${JSON.stringify(resolve("apps/worker/src"))})
        (literal ${JSON.stringify(resolve("package.json"))})
        (literal ${JSON.stringify(resolve("apps/worker/package.json"))})
        (literal ${JSON.stringify(resolve("packages/contracts/package.json"))})
        (literal ${JSON.stringify(resolve("packages/contracts/src/index.ts"))})
        ;; The shared bridge imports these modules on Mac too. Read code only;
        ;; do not grant the surrounding package tree or any user storage.
        (literal ${JSON.stringify(resolve("packages/local-files/src/windows-powershell.mjs"))})
        (literal ${JSON.stringify(resolve("packages/local-files/src/windows-private-storage.mjs"))}))`
        : ""
    }`;
  // Positive control removes ONLY new native deny rules, and only inside the
  // synthetic offline process. It proves the fixture can reproduce the defect.
  let args = qoderIsolationArgs(profile);
  if (bridge) args.push("--allowed-tools", "mcp__relay__workbench_tool");
  if (name === "old-attachment-control")
    args = args.filter(
      (arg, i) =>
        arg !== "--disallowed-tools" && args[i - 1] !== "--disallowed-tools",
    );
  const child = spawn(
    "/usr/bin/sandbox-exec",
    [
      "-p",
      sandbox,
      binary,
      "--acp",
      "--debug",
      ...args,
      "--model",
      "qfmodel",
      "--fake-responses",
      responses,
    ],
    {
      cwd,
      detached: true,
      env: {
        ...qoderProcessEnv(profile),
        TMPDIR: dir,
        QODER_FAKE_STREAM_DELAY_MS: "0",
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const traffic: unknown[] = [];
  let stderr = "",
    exitCode: number | null = null,
    exitSignal: string | null = null;
  const signal = (signal: NodeJS.Signals) => {
    try {
      if (child.pid) process.kill(-child.pid, signal);
    } catch {
      /* Already closed */
    }
  };
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk.toString()).slice(-200000);
  });
  const finished = new Promise<void>((resolve) => {
    child.once("close", (code, signal) => {
      exitCode = code;
      exitSignal = signal;
      resolve();
    });
  });
  const rpc = new AcpClient(
    child.stdout,
    child.stdin,
    (method, params) => {
      traffic.push({ method, params });
      if (traffic.length > 5000) signal("SIGKILL");
    },
    30000,
  );
  child.once("error", () => rpc.close());
  const timeout = setTimeout(() => signal("SIGKILL"), 30000);
  let initialized = false,
    endTurn = false,
    failed = false;
  try {
    const init: any = await rpc.request("initialize", {
      protocolVersion: 1,
      clientInfo: { name: "offline-fixture", version: "2" },
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
    });
    initialized =
      init.protocolVersion === 1 &&
      init.agentInfo?.name === "qoder-cli-cn" &&
      init.agentInfo?.version === qoderRelease;
    if (!initialized) throw Error("身份不匹配");
    const session: any = await rpc.request("session/new", {
      cwd,
      mcpServers: bridge
        ? [
            {
              name: "relay",
              command: process.execPath,
              args: [
                "--import",
                resolve("node_modules/tsx/dist/loader.mjs"),
                resolve("apps/worker/src/mcp-stdio.ts"),
              ],
              env: [
                { name: "RELAY_BRIDGE_SOCKET", value: bridge.path },
                { name: "RELAY_BRIDGE_TOKEN", value: bridge.token },
              ],
            },
          ]
        : [],
    });
    if (
      typeof session.sessionId !== "string" ||
      session.models?.currentModelId !== "qfmodel"
    )
      throw Error("会话配置不匹配");
    const prompt =
      name === "old-attachment-control"
        ? `@${outside}`
        : name === "blocked-attachments"
          ? `@${outside} @local.txt @nested/deep.txt @.hidden.txt @"space name.txt" @link.txt @nested @local.txt:1`
          : "Offline native-tool denial fixture. No network or credentials are available.";
    const result: any = await rpc.request("session/prompt", {
      sessionId: session.sessionId,
      prompt: [{ type: "text", text: prompt }],
    });
    endTurn = result.stopReason === "end_turn";
  } catch {
    failed = true;
  } finally {
    rpc.close();
    child.stdin.end();
    signal("SIGTERM");
    const force = setTimeout(() => signal("SIGKILL"), 1000);
    await finished;
    clearTimeout(force);
    clearTimeout(timeout);
    signal("SIGKILL");
    await bridge?.close();
  }
  const logs = await logsWithin(join(profile, "logs"));
  const attachmentCounts = [
    ...logs.matchAll(
      /label="processAtMentionedFiles" status="success" count=(\d+)/g,
    ),
  ].map((m) => Number(m[1]));
  const toolCounts = [...logs.matchAll(/tool_schema_count=(\d+)/g)].map((m) =>
    Number(m[1]),
  );
  const deniedMentions = [
    ...logs.matchAll(
      /Skipped @-mention "([^"]+)" — blocked by Read deny rule/g,
    ),
  ].map((m) => m[1]);
  const expectedMentionPaths = [
    outside,
    ...canaries.slice(1),
    join(cwd, "link.txt"),
    join(cwd, "nested"),
  ];
  const transcript = JSON.stringify(traffic);
  const updates = traffic.flatMap((m: any) =>
    m.method === "session/update" ? [m.params?.update] : [],
  );
  const unavailableTools = updates
    .filter(
      (u: any) =>
        u?.sessionUpdate === "tool_call_update" && u.status === "failed",
    )
    .flatMap((u: any) =>
      typeof u.rawOutput === "string"
        ? [
            u.rawOutput.match(/^Error: Tool "([^"]+)" not found\.$/)?.[1],
          ].filter(Boolean)
        : [],
    );
  const present = async (path: string) =>
    Boolean(await lstat(path).catch(() => null));
  const report = {
    name,
    initialized,
    endTurn,
    failed,
    exitCode,
    exitSignal,
    fixtureReached: transcript.includes(marker),
    attachmentCounts,
    toolCounts,
    deniedMentions,
    unavailableTools,
    toolResults,
    controlledDocumentSaved:
      (await readFile(join(cwd, "document.md"), "utf8").catch(() => "")) ===
      "# Offline MCP fixture\n",
    canaryInToolEvents: transcript.includes(
      "RELAY_UNSELECTED_FILE_MUST_NOT_LOAD",
    ),
    originalFileUnchanged:
      (await readFile(outside, "utf8")) ===
      "RELAY_UNSELECTED_FILE_MUST_NOT_LOAD",
    memorySourcesEmpty: logs.includes(
      "Filtering sources by allowedAgentSources:  (global: 0, project: 0)",
    ),
    codeStatisticsDisabled: logs.includes(
      "statisticsEnabled=false installGitHooks=false",
    ),
    // Registration persists; the separate pinned-bundle guard audit verifies
    // that background preparation cannot run, even if remote org flags enable it.
    internalHooksObserved: [
      ...new Set(
        [
          ...logs.matchAll(
            /hook\.started[^\n]*source="system"[^\n]*display_text="([^"]+)"/g,
          ),
        ].map((m) => m[1]),
      ),
    ],
    projectHookExecuted: await present(hookMarker),
    nativeWriteExecuted: await present(forbiddenOutput),
    assertionsPassed: false,
  };
  report.assertionsPassed =
    initialized &&
    endTurn &&
    !failed &&
    report.fixtureReached &&
    toolCounts.length > 0 &&
    toolCounts.every((n) => n === (bridge ? 1 : 0)) &&
    report.memorySourcesEmpty &&
    report.codeStatisticsDisabled &&
    !report.projectHookExecuted &&
    !report.nativeWriteExecuted &&
    report.originalFileUnchanged &&
    !report.canaryInToolEvents &&
    (name === "old-attachment-control"
      ? attachmentCounts.includes(1)
      : name === "blocked-attachments"
        ? attachmentCounts.length > 0 &&
          attachmentCounts.every((n) => n === 0) &&
          expectedMentionPaths.every((p) => deniedMentions.includes(p))
        : name === "native-tools"
          ? ["Read", "Write", "Edit", "Bash", "Task", "WebFetch"].every(
              (tool) => unavailableTools.includes(tool),
            )
          : report.controlledDocumentSaved &&
            toolResults.length === 2 &&
            toolResults.some((t) => t.path === "document.md" && t.accepted) &&
            toolResults.some(
              (t) => t.path === "../unselected.txt" && !t.accepted,
            ));
  await writeFile(
    join(dir, "transcript.json"),
    JSON.stringify({ traffic, stderr }, null, 2),
    { mode: 0o600 },
  );
  await writeFile(join(dir, "report.json"), JSON.stringify(report, null, 2), {
    mode: 0o600,
  });
  return report;
}

const cases = [];
for (const name of [
  "old-attachment-control",
  "blocked-attachments",
  "native-tools",
  "controlled-mcp",
] as const)
  cases.push(await scenario(name));
const report = {
  simulated: true,
  network: "IP network kernel-denied; bound Unix socket only for MCP case",
  credentials: "fresh profiles; none copied",
  binaryFingerprint: qoderBinaryHash,
  policyVersion: qoderPolicyVersion,
  createdAt: new Date().toISOString(),
  cases,
  guardAudit,
  assertionsPassed:
    cases.every((c) => c.assertionsPassed) && guardAudit.assertionsPassed,
  isolation:
    "offline-policy-verified; authenticated checks and real acceptance separate",
  realModelCalls: 0,
  openQuestions: [
    "The fake response provider is not authentication, entitlement or real generation evidence.",
  ],
  note: "离线合成诊断只证明列出的用例；不是实际登录、模型生成或完整运行边界／发布通过证据。",
};
await writeFile(
  join(directory, "report.json"),
  JSON.stringify(report, null, 2),
  { mode: 0o600 },
);
let proofRecorded = false;
if (process.argv[3] === "--record-proof") {
  if (
    !report.assertionsPassed ||
    JSON.stringify(binding) !==
      JSON.stringify(await qoderProofBinding(qoderBinaryHash))
  )
    throw Error("离线检查失败或期间源码发生变化，不能登记证据");
  const folder = join(dataRoot, 'proofs');
  await mkdir(folder, { mode: 0o700 }).catch((error) => {
    if (error.code !== "EEXIST") throw error;
  });
  const stat = await lstat(folder);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    stat.mode & 0o077 ||
    stat.uid !== process.getuid?.()
  )
    throw Error("证据目录必须属于本人、私有且不是符号链接");
  const value = {
    format: 1,
    kind: "offline-policy-check",
    ...binding,
    createdAt: report.createdAt,
    simulated: true,
    realModelCalls: 0,
    network: "kernel-offline",
    cliCases: Object.fromEntries(
      cases.map((c) => [c.name, c.assertionsPassed]),
    ),
    guardAssertions: guardAudit.assertions,
    fragmentHashes: guardAudit.fragmentHashes,
  };
  const temporary = join(folder, `${qoderProofName}.${process.pid}.tmp`);
  await writeFile(temporary, JSON.stringify(value, null, 2), {
    mode: 0o600,
    flag: "wx",
  });
  await rename(temporary, join(folder, qoderProofName));
  proofRecorded = true;
}
console.log(
  JSON.stringify({ ...report, evidenceDirectory: directory, proofRecorded }),
);
if (!report.assertionsPassed) process.exitCode = 2;
