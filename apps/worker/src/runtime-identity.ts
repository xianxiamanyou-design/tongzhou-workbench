import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readFile, realpath } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentConnection, AgentId } from "../../../packages/contracts/src/index.js";
import { runtimeIdentitySchema, type RuntimeIdentity, type RuntimeRelease } from "../../../packages/contracts/src/plugins.js";
import { bundledPlugins } from "./plugins.js";
import { codexPath } from "./codex-path.js";
import { hermesLocation } from "./connectors.js";
import { inspectQoderCN } from "./qoder-inspection.js";
import { qoderBinaryHash, qoderRelease } from "./qoder-process.js";
import { resolveZCodeTransportDeployment } from "./zcode-deployment.js";
import { checkedZCodeBinary, ZCODE_CLI_HASH } from "./zcode-binary.js";
import { agentPolicyDependencies } from "./agent-policy-dependencies.js";
import { verifyMacPublisher } from "./mac-publisher.js";
import { verifyZCodePublisherSource } from "./zcode-publisher.js";
import { inspectDeepSeekNativeInstallation } from './deepseek-native-installation.js';

const exec = promisify(execFile), sourceRoot = fileURLToPath(new URL("../../../", import.meta.url));
const digest = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
// v2 deliberately differs from legacy directory-wide proofs. Old successful
// identities remain history; only new checks can establish this contract.
// Keep the original optional-root call signature for maintenance and tests.
export async function runtimePolicyHash(root = sourceRoot, agent: AgentId = "codex") {
  return (await agentPolicyDependencies(root, agent)).policyHash;
}
async function regularHash(path: string, max = 256 * 1024 * 1024, gitBlob = false) {
  const before = await lstat(path);
  if (!before.isFile() || before.isSymbolicLink() || before.size > max || (before.mode & 0o022))
    throw Error("运行时程序文件类型、大小或写权限不受支持");
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const actual = await fd.stat();
    if (actual.ino !== before.ino || actual.dev !== before.dev) throw Error("运行时程序在读取期间改变");
    const hash = createHash(gitBlob ? "sha1" : "sha256");
    if (gitBlob) hash.update(`blob ${actual.size}\0`);
    for await (const chunk of fd.createReadStream({ autoClose: false })) hash.update(chunk);
    const after = await fd.stat();
    if (after.size !== actual.size || after.mtimeMs !== actual.mtimeMs) throw Error("运行时程序在读取期间改变");
    return hash.digest("hex");
  } finally { await fd.close(); }
}
export interface InstalledRuntime {
  identity: RuntimeIdentity;
  source: RuntimeRelease["source"];
  detail: string;
}
export interface RuntimeIdentityOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  expected?: RuntimeIdentity;
  verifyPublisher?: boolean;
}
const gitArgs = (root: string, args: string[]) => ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-C", root, ...args];
const gitEnv = () => ({ ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0" });
const hermesFileLimit = 20000, hermesHashConcurrency = 12, hermesMetadataLimit = 16 * 1024 * 1024;
const isHermesExecutable = (path: string) => path.endsWith(".py") || ["pyproject.toml", "uv.lock", "requirements.txt"].includes(path);
export function hermesExecutableFiles(tracked: string[]) {
  const files = tracked.filter(isHermesExecutable);
  if (!files.length || files.length > hermesFileLimit || new Set(files).size !== files.length ||
    files.some(path => path.includes("\0") || path.split("/").some(p => !p || p === "." || p === "..")))
    throw Error("Hermes 可执行源码清单无效");
  return files.sort();
}
// Drain the small set of in-flight reads on failure. No queued file may open after
// a failed read, and the result order remains independent of completion order.
export async function hashHermesExecutableFiles(files: string[], readHash: (path: string) => Promise<string>) {
  const result: [string, string][] = new Array(files.length);
  let next = 0, failed = false, failure: unknown;
  await Promise.all(Array.from({ length: Math.min(hermesHashConcurrency, files.length) }, async () => {
    while (!failed && next < files.length) {
      const index = next++, path = files[index];
      try { result[index] = [path, await readHash(path)]; }
      catch (error) { if (!failed) { failed = true; failure = error; } }
    }
  }));
  if (failed) throw failure;
  return result;
}
export function hermesOfficialSourceMap(tree: any, treeSha: string, files: string[]) {
  if (tree.sha !== treeSha || tree.truncated || !Array.isArray(tree.tree)) throw Error("Hermes 官方源码树不完整");
  const official = tree.tree.filter((entry: any) => entry.type === "blob" && typeof entry.path === "string" && isHermesExecutable(entry.path));
  if (official.length !== files.length || new Set(official.map((entry: any) => entry.path)).size !== files.length ||
    official.some((entry: any) => !/^[a-f0-9]{40}$/.test(entry.sha)))
    throw Error("Hermes 安装可执行源码清单与官方版本不一致");
  const expected = new Map<string, string>(official.map((entry: any) => [entry.path, entry.sha]));
  if (files.some(path => !expected.has(path))) throw Error("Hermes 安装可执行源码清单与官方版本不一致");
  return expected;
}
export async function officialHermesMetadata(path: string) {
  const reply = await fetch(`https://api.github.com/repos/NousResearch/hermes-agent/${path}`,
    { redirect: "error", signal: AbortSignal.timeout(15000), credentials: "omit", headers: { Accept: "application/vnd.github+json" } });
  if (!reply.ok || (reply.headers.get("content-length") && Number(reply.headers.get("content-length")) > hermesMetadataLimit))
    throw Error("Hermes 官方版本来源暂不能验证；未安装或调用模型");
  const reader = reply.body?.getReader(); if (!reader) throw Error("Hermes 官方版本来源无响应");
  let size = 0; const chunks: Uint8Array[] = [];
  try { while (true) { const next = await reader.read(); if (next.done) break; size += next.value.byteLength;
    if (size > hermesMetadataLimit) throw Error("Hermes 官方版本来源超过读取上限"); chunks.push(next.value); } }
  finally { await reader.cancel().catch(() => {}); }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/** Only code/installation metadata is read. No login, key, chat or model request. */
export async function inspectInstalledRuntime(connection: AgentConnection, dataRoot: string,
  options: RuntimeIdentityOptions = {}): Promise<InstalledRuntime> {
  const manifest = bundledPlugins.byAgent(connection.agent).manifest;
  const source: RuntimeRelease["source"] = { url: manifest.source.officialUrl, publisherId: manifest.source.publisherId };
  if (connection.deviceLocalConnectionId) {
    const inspection = connection.deviceInspection, native = inspection?.windowsCodex?.identity;
    if (!native || connection.agent !== "codex") throw Error("此远程设备尚无准确系统与程序身份；请在所属设备重新检查");
    return { source, detail: "已认证设备最近一次检查快照；执行端仍须现场复核，不声称实时跟踪",
      identity: runtimeIdentitySchema.parse({ deviceId: connection.deviceId, platform: native.platform, arch: native.arch,
        upstreamVersion: native.cliVersion, binaryHash: native.cliSha256, runtimeFingerprint: native.runtimeFingerprint,
        policyHash: native.policyFingerprint }) };
  }
  const platform = options.platform ?? process.platform, arch = options.arch ?? process.arch;
  if (!manifest.supportedSystems.includes(platform as any) || !["x64", "arm64"].includes(arch))
    throw Error("当前插件尚未支持此运行系统或架构");
  if (platform !== process.platform || arch !== process.arch) throw Error("不能用本机检查冒充其他系统或架构的身份");
  const policyHash = await runtimePolicyHash(sourceRoot, connection.agent);
  let binaryHash: string, upstreamVersion: string, provenance: unknown;
  if (connection.agent === "model-api") {
    if (!connection.api) throw Error("模型 API 连接尚未配置");
    // Public routing only. The credential reference and credential bytes are excluded.
    upstreamVersion = "controlled-loop-v1";
    binaryHash = digest(JSON.stringify({ protocol: connection.api.protocol, baseUrl: connection.api.baseUrl,
      provider: connection.api.provider, maxRounds: connection.api.maxRounds, maxOutputTokens: connection.api.maxOutputTokens,
      code: digest(await readFile(join(sourceRoot, "apps/worker/src/model-api.ts"))) }));
    // This checkout has no publisher-signed platform build receipt. A source hash grants no provenance.
  } else if (connection.agent === 'deepseek-harness') {
    const installed=await inspectDeepSeekNativeInstallation();
    binaryHash=digest(JSON.stringify({archive:installed.archiveHash,executable:installed.executableHash}));
    upstreamVersion=installed.version;
    provenance={...installed.publisher,binaryHash,upstreamVersion,installation:installed.fingerprint};
  } else if (connection.agent === "qoder-cn") {
    const report = await inspectQoderCN(join(dataRoot, "tools", `qoder-cn-${qoderRelease}`));
    if (!report.installed || report.binaryFingerprint !== qoderBinaryHash) throw Error("Qoder CN 不是经过审阅的官方固定发行文件");
    binaryHash = report.binaryFingerprint; upstreamVersion = qoderRelease;
    if (options.verifyPublisher && platform === 'darwin') {
      const binary = join(dataRoot, 'tools', `qoder-cn-${qoderRelease}`, 'qoderclicn');
      // Fixed CN artifact only: do not infer the international product, another
      // version or a substituted executable from a matching product name.
      const signed = await verifyMacPublisher(binary, {publisherId: 'qoder-cn',
        teamIdentifier: '9DFNGU9AK5', appIdentifier: 'qoderclicn', binaryHash: qoderBinaryHash});
      if (await regularHash(binary) !== binaryHash) throw Error('Qoder CN 在发行者签名检查期间改变');
      provenance = {...signed, binaryHash, upstreamVersion};
    }
  } else if (connection.agent === "zcode") {
    const deployment = await resolveZCodeTransportDeployment(sourceRoot, dataRoot);
    await checkedZCodeBinary(deployment.directory);
    binaryHash = digest(JSON.stringify({ upstream: ZCODE_CLI_HASH, deployment: deployment.fingerprint }));
    upstreamVersion = "0.16.9";
    if (options.verifyPublisher) {
      provenance = { ...await verifyZCodePublisherSource(dataRoot), deployment: deployment.fingerprint };
      // A source check never permits replacing the independent Host while the
      // image is being verified. No account/profile is inspected or copied.
      await checkedZCodeBinary(deployment.directory);
      if ((await resolveZCodeTransportDeployment(sourceRoot, dataRoot)).fingerprint !== deployment.fingerprint)
        throw Error('ZCode 独立部署在官方来源检查期间改变；未启动');
    }
  } else if (connection.agent === "codex") {
    if (platform !== "darwin") throw Error("主机 Codex 入口仍只支持 Mac；Windows 使用已认证设备的文稿入口");
    const path = codexPath(), resolved = await realpath(path);
    const app = ["/Applications/ChatGPT.app", "/Applications/Codex.app"].find(app =>
      [join(app, "Contents/Resources/codex"), join(app, "Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex")].includes(path));
    if (!app || resolved !== path) throw Error("Codex 不是受支持的官方应用内固定 CLI");
    binaryHash = await regularHash(path);
    if (options.expected && binaryHash !== options.expected.binaryHash) upstreamVersion = "unverified-replaced-runtime";
    else if (options.expected && !options.verifyPublisher) upstreamVersion = options.expected.upstreamVersion;
    else {
      await exec("/usr/bin/codesign", ["--verify", "--deep", "--strict", app], { timeout: 30000, maxBuffer: 8192 });
      const signature = await exec("/usr/bin/codesign", ["-dv", "--verbose=4", app], { timeout: 15000, maxBuffer: 16384 });
      const metadata = signature.stderr;
      if (!/^TeamIdentifier=2DC432GLL2$/m.test(metadata) || !/^Identifier=com\.openai\.(?:codex|chat)$/m.test(metadata))
        throw Error("Codex 应用的官方发行者签名身份未通过");
      const reply = await exec(path, ["--version"], { timeout: 15000, maxBuffer: 4096 });
      if (!/^codex-cli \d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(reply.stdout.trim())) throw Error("Codex CLI 版本响应不受支持");
      upstreamVersion = reply.stdout.trim();
      if (await regularHash(path) !== binaryHash) throw Error("Codex CLI 在版本检查期间改变");
      provenance = { publisher: "openai", teamIdentifier: "2DC432GLL2", appIdentifier: /^Identifier=(.+)$/m.exec(metadata)?.[1],
        signatureReceipt: digest(metadata), binaryHash };
    }
  } else {
    const { root, python } = await hermesLocation();
    if (await realpath(root) !== await realpath(join(homedir(), ".hermes/hermes-agent")))
      throw Error("Hermes 不在已支持的官方固定源码安装目录");
    const origin = (await exec("/usr/bin/git", gitArgs(root, ["remote", "get-url", "origin"]),
      { timeout: 15000, maxBuffer: 4096, env: gitEnv() })).stdout.trim();
    if (!["https://github.com/NousResearch/hermes-agent", "https://github.com/NousResearch/hermes-agent.git"].includes(origin))
      throw Error("Hermes 源码安装的官方上游身份不匹配");
    const commit = (await exec("/usr/bin/git", gitArgs(root, ["rev-parse", "HEAD"]),
      { timeout: 15000, maxBuffer: 4096, env: gitEnv() })).stdout.trim();
    if (!/^[a-f0-9]{40}$/.test(commit)) throw Error("Hermes 上游版本无法确定");
    const list = hermesExecutableFiles((await exec("/usr/bin/git", gitArgs(root, ["ls-files", "-z"]),
      { timeout: 15000, maxBuffer: 4 * 1024 * 1024, env: gitEnv() })).stdout.split("\0"));
    const files = await hashHermesExecutableFiles(list, path => regularHash(join(root, path), 4 * 1024 * 1024));
    const pythonTarget = await realpath(python);
    binaryHash = digest(JSON.stringify({ files, python: await regularHash(pythonTarget) }));
    upstreamVersion = `git:${commit}`;
    if (options.verifyPublisher) {
      const metadata = await officialHermesMetadata(`commits/${commit}`), treeSha = metadata.commit?.tree?.sha;
      if (metadata.sha !== commit || !/^[a-f0-9]{40}$/.test(treeSha ?? "")) throw Error("Hermes 安装版本不是官方仓库的准确提交");
      const tree = await officialHermesMetadata(`git/trees/${treeSha}?recursive=1`);
      const expected = hermesOfficialSourceMap(tree, treeSha, list);
      const actual = await hashHermesExecutableFiles(list, path => regularHash(join(root, path), 4 * 1024 * 1024, true));
      if (actual.some(([path, sha]) => expected.get(path) !== sha)) throw Error("Hermes 安装源码与官方准确版本内容不一致");
      provenance = { publisher: "nous-research", origin, commit, tree: treeSha, binaryHash, receipt: digest(JSON.stringify(actual)) };
    }
  }
  if (options.verifyPublisher && provenance) source.verification = { method: ['qoder-cn', 'zcode'].includes(connection.agent) ? 'publisher-signature' : "official-release-channel",
    receiptHash: digest(JSON.stringify(provenance)), verifiedAt: new Date().toISOString() };
  const identity = runtimeIdentitySchema.parse({ deviceId: connection.deviceId ?? "local-mac", platform, arch,
    upstreamVersion, binaryHash, policyHash,
    runtimeFingerprint: digest(JSON.stringify({ agent: connection.agent, platform, arch, upstreamVersion, binaryHash, policyHash })) });
  return { identity, source, detail: source.verification ? "准确安装文件与固定官方来源已核对；任务能力另行验收"
    : "只读程序和策略身份；来源、实时设备状态与真实任务能力不由哈希推断" };
}
