import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, lstat, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { AcpClient, AcpRemoteError } from "./acp-client.js";
import { inspectQoderCN } from "./qoder-inspection.js";
import { readQoderProof } from "./qoder-proof.js";
import {
  qoderIsolationArgs,
  qoderProcessEnv,
  qoderAdapterVersion,
  qoderPolicyVersion,
  qoderSessionCatalog,
  isEmptyQoderInventory,
  type InventoryKind,
} from "./qoder-policy.js";

const exec = promisify(execFile);

// Explicitly approved release, downloaded from the CN release manifest and
// checked against its archive SHA-256. Never execute an arbitrary PATH match.
export const qoderRelease = "1.1.63";
export const qoderBinaryHash =
  "d3da59dd3f0c665fe53bc33ea7249fe23c598edc5ff3077f0a9cc39eaf4b5a0e";
export async function qoderProcessConfig(root: string) {
  const base = await realpath(resolve(root));
  const directory = join(base, "tools", `qoder-cn-${qoderRelease}`);
  const report = await inspectQoderCN(directory);
  if (!report.installed || report.binaryFingerprint !== qoderBinaryHash)
    throw Error(
      "未找到已核验版本的 Qoder CN；请先安装或重新核实版本，禁止自动换入口",
    );
  for (const relative of [
    "agent-profiles",
    "agent-profiles/qoder-cn",
    "tmp",
    "tmp/qoder-probe",
  ]) {
    const path = join(base, relative);
    await mkdir(path, { mode: 0o700 }).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
    const stat = await lstat(path);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      (relative !== "tmp" && stat.mode & 0o077)
    )
      throw Error(
        "Qoder 专用配置／检查目录必须为本人私有目录，且不能是符号链接",
      );
  }
  const profile = join(base, "agent-profiles/qoder-cn");
  return {
    binary: join(directory, "qoderclicn"),
    cwd: join(base, "tmp/qoder-probe"),
    args: qoderIsolationArgs(profile),
    env: qoderProcessEnv(profile),
    report,
  };
}

/** Only initialize + empty session + close. Never session/prompt or authenticate. */
export async function checkQoderCN(root: string, model?: string) {
  const report = await inspectQoderCN(
    join(resolve(root), "tools", `qoder-cn-${qoderRelease}`),
  );
  if (!report.installed) return inspectQoderCN();
  report.adapterVersion = qoderAdapterVersion;
  report.toolPolicyVersion = qoderPolicyVersion;
  report.isolation = {
    requested: [
      "原生工具关闭",
      "原生 @文件附件拒绝",
      "个人与内置 Skill 关闭",
      "个人／项目 Hooks 关闭",
      "自动记忆关闭",
      "代码统计与 Git Hooks 安装关闭",
      "内部代码库后台任务强制关闭",
      "自动工作流强制关闭",
      "MCP 仅允许指定服务",
      "客户端文件与终端接口关闭",
    ],
    runtime: "unknown",
    detail:
      "离线工具用例不等于完整隔离；CLI 内部后台回调和登录后生效的配置仍需核验，当前保持关闭。",
  };
  let config;
  try {
    config = await qoderProcessConfig(root);
  } catch {
    report.detail = "安装文件版本或专用目录安全检查未通过；未启动 CLI。";
    report.nextStep =
      "核实官方版本校验值及专用目录权限，不要复制个人认证文件。";
    return report;
  }
  if (model && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/.test(model))
    throw Error("模型标识不合法");
  const child = spawn(
    config.binary,
    ["--acp", ...config.args, ...(model ? ["--model", model] : [])],
    {
      cwd: config.cwd,
      env: config.env,
      stdio: ["pipe", "pipe", "ignore"],
    },
  );
  const closed = new Promise<void>((resolve) => {
    child.once("close", () => resolve());
    child.once("error", () => resolve());
  });
  const rpc = new AcpClient(child.stdout, child.stdin, () => {}, 30000);
  child.once("error", () => rpc.close());
  try {
    const init = (await rpc.request("initialize", {
      protocolVersion: 1,
      clientInfo: { name: "relay-workbench", version: "0.1.0" },
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
    })) as any;
    if (
      init?.protocolVersion !== 1 ||
      init?.agentInfo?.name !== "qoder-cli-cn" ||
      init?.agentInfo?.version !== qoderRelease
    )
      throw Error("协议身份不匹配");
    report.protocolChecked = true;
    report.version = qoderRelease;
    const session = (await rpc.request("session/new", {
      cwd: config.cwd,
      mcpServers: [],
    })) as any;
    if (typeof session?.sessionId !== "string") throw Error("空会话无标识");
    report.authenticated = true;
    const catalog = qoderSessionCatalog(session);
    if (model && catalog.current !== model)
      throw Error("请求模型与会话模型不一致");
    report.sessionModel = catalog.current;
    report.modelOptions = catalog.models.map((m) => ({
      ...m,
      ...(m.id === catalog.current && catalog.efforts
        ? {
            supportedReasoningEfforts: catalog.efforts,
            defaultReasoningEffort: catalog.defaultEffort,
          }
        : {}),
    }));
    report.models = catalog.models.map((m) => m.name);
    report.modelCatalogChecked = true;
    report.detail =
      "协议和独立空会话通过；不等于账号权益、模型目录、受控工具或真实任务已通过。";
    report.nextStep = "继续核实账号模型目录、工具与插件隔离；尚不开放任务。";
    if (init.agentCapabilities?.sessionCapabilities?.close) {
      try {
        await rpc.request("session/close", { sessionId: session.sessionId });
        report.cleanupConfirmed = true;
      } catch {
        report.cleanupConfirmed = false;
      }
    }
  } catch (error) {
    if (
      report.authenticated !== true &&
      report.protocolChecked &&
      error instanceof AcpRemoteError &&
      error.authenticationRequired
    ) {
      report.authenticated = false;
      report.detail =
        "真实 ACP 握手通过；平台专用配置尚未登录，空会话返回需要认证。未发送任务正文。";
      report.nextStep =
        "在项目终端运行 npm run qoder:login，自行完成官方登录，再回来检查。不会自动购买或兑换权益。";
    } else {
      report.detail =
        "协议或空会话检查失败／超时；没有发送任务正文，也未自动重试。";
      report.nextStep = "检查本机网络与 CLI 状态；任务执行仍未开放。";
    }
  } finally {
    rpc.close();
    child.stdin.end();
    child.kill("SIGTERM");
    const force = setTimeout(() => child.kill("SIGKILL"), 1500);
    await closed;
    clearTimeout(force);
  }
  if (report.authenticated === true) {
    const inspect = async (args: string[]) =>
      (
        await exec(config.binary, [...config.args, ...args], {
          cwd: config.cwd,
          env: config.env,
          timeout: 30000,
          killSignal: "SIGKILL",
          maxBuffer: 256 * 1024,
        })
      ).stdout;
    await Promise.all([
      ...(["skills", "plugins", "agents", "mcp"] as InventoryKind[]).map(
        async (kind) => {
          let state: "empty" | "not_empty" | "unknown" = "unknown";
          try {
            state = isEmptyQoderInventory(kind, await inspect([kind, "list"]))
              ? "empty"
              : "not_empty";
          } catch {
            /* Timeout/failure stays unknown, never automatically retried. */
          }
          report.extensionChecks ??= {};
          report.extensionChecks[kind] = state;
        },
      ),
    ]);
    if (report.modelCatalogChecked) {
      report.detail =
        "登录及独立空会话通过；扩展清单与模型目录已单独检查。清单检查不等于受控工具或真实任务已验收。";
      report.nextStep =
        "继续核验内部后台回调及登录后执行边界，通过后再逐项确认四步真实验收。空清单或离线用例通过都不等于已发布；无需因此重复登录。";
      const evidence = await readQoderProof(root, qoderBinaryHash);
      // Agent inventory includes discovered built-ins even when disabled. It is
      // not effective-tool evidence. Unknown personal sources still fail closed.
      const inventories = report.extensionChecks;
      if (
        evidence &&
        report.cleanupConfirmed &&
        inventories?.skills === "empty" &&
        inventories.plugins === "empty" &&
        inventories.mcp === "empty"
      ) {
        report.isolation = {
          ...report.isolation!,
          runtime: "verified",
          evidence,
          detail:
            "固定安装包后台开关对照与实际 CLI 离线受控工具检查通过，当前登录、空会话和扩展配置已核实；仅开放逐次确认验收，不代表真实任务或操作系统级沙箱通过。",
        };
        report.nextStep =
          "权限检查通过。逐项预览并确认四步真实验收；全部完成并核验导出前，不开放日常任务。";
      } else if (!evidence) {
        report.isolation!.detail =
          "缺少匹配当前 CLI、系统与平台源码的离线权限证据；重新运行专用检查后再检查连接。不会自动启动模型。";
      }
    }
  }
  return report;
}
