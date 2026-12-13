import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { access, mkdtemp, realpath, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentProductStatus } from "../../../packages/contracts/src/index.js";
import { ZCodeClient } from "./zcode-client.js";

const exec = promisify(execFile);
const cli = "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs";
const probeEnv = () => ({
  HOME: homedir(), PATH: process.env.PATH ?? "/usr/bin:/bin",
  TMPDIR: process.env.TMPDIR ?? "/tmp", LANG: process.env.LANG ?? "C.UTF-8",
  NO_COLOR: "1",
});

// No task body, session/create, auth token, or provider configuration is sent.
// ZCode Protocol is not ACP or Codex App Server: it has no initialize method.
// Keep inspection storage/config separate from the user's desktop profile.
export async function probeZCodeProtocol(binary = cli, publicProviderFile?: string): Promise<boolean> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "relay-zcode-inspection-")));
  try { return await new Promise<boolean>((resolve) => {
    const child = spawn(process.execPath, [binary, "app-server", "--stdio"], {
      cwd: root,
      stdio: ["pipe", "pipe", "ignore"],
      env: { ...probeEnv(), HOME: root, ZCODE_DATA_BASE_DIR: root,
        OTEL_SDK_DISABLED: "true",
        ...(publicProviderFile ? {
          ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: publicProviderFile,
          ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: join(root, "provider.json"),
        } : {}),
      },
    });
    let finished = false;
    let accepted = false;
    const rpc = new ZCodeClient(child.stdout, child.stdin, undefined, 5000, 256 * 1024);
    const finish = (ok: boolean) => {
      if (finished) return;
      finished = true;
      accepted = ok;
      rpc.close();
      child.kill("SIGTERM");
    };
    const force = setTimeout(() => { accepted = false; child.kill("SIGKILL"); }, 6500);
    child.on("error", () => finish(false));
    child.on("close", () => { rpc.close(); clearTimeout(force); resolve(accepted); });
    child.stdin.on("error", () => finish(false));
    void rpc.request("runtime/capabilities", {}).then(
      (result: any) => finish(result?.independentPlanState === true),
      () => finish(false),
    );
  }); } finally { await rm(root, { recursive: true, force: true }); }
}

export async function inspectZCode(binary = cli): Promise<AgentProductStatus> {
  const result: AgentProductStatus = {
    id: "zcode", name: "ZCode", installed: false, protocolChecked: false,
    authenticated: null, modelCatalogChecked: false, models: [],
    executable: false, realTaskVerified: false, checkedAt: new Date().toISOString(),
    detail: "尚未检查", nextStep: "先安装 ZCode 桌面版。",
  };
  try {
    await access(binary);
    const { stdout } = await exec(process.execPath, [binary, "--version"], { timeout: 5000, env: probeEnv() });
    result.installed = true;
    result.version = stdout.trim().slice(0, 100);
  } catch {
    result.detail = "未找到可用的 ZCode 内置 CLI";
    return result;
  }
  result.protocolChecked = await probeZCodeProtocol(binary);
  const configPath = join(homedir(), ".zcode", "v2", "provider_config.json");
  try {
    // Presence only: the application never reads or copies provider secrets.
    await access(configPath);
    result.detail = "CLI 配置文件存在，但内容及认证未核实；模型目录和受控工具仍未知";
  } catch {
    result.detail = "未找到独立 CLI 模型配置；桌面登录不能直接视为 CLI 已就绪";
  }
  if (!result.protocolChecked) {
    try {
      await access(join(dirname(binary), "provider", "zcode-builtin.json"));
      result.detail = `本机 CLI ${result.version ?? ""} 可启动，但协议握手未通过；${result.detail}`;
    } catch {
      result.detail = `本机 CLI ${result.version ?? ""} 可显示版本，但独立协议进程缺少预期位置的内置供应商文件；未创建会话或调用模型。${result.detail}`;
    }
  }
  result.nextStep = "先验证独立 CLI 的认证与模型目录，再证明所有文件、Shell、联网、插件和授权均受平台限制；未通过前不开放任务。";
  return result;
}
