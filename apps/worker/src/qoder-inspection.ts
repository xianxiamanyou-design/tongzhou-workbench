import { access, open, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import { createHash } from "node:crypto";
import { delimiter, isAbsolute, join } from "node:path";
import type { AgentProductStatus } from "../../../packages/contracts/src/index.js";

// Installation inventory only: executing an unverified CLI can inherit login,
// hooks or automatic updates. Protocol probing remains gated on isolation review.
export async function inspectQoderCN(searchPath = process.env.PATH ?? ""): Promise<AgentProductStatus> {
  const report: AgentProductStatus = {
    id: "qoder-cn", name: "Qoder CN", installed: false,
    protocolChecked: false, authenticated: null, modelCatalogChecked: false,
    models: [], executable: false, realTaskVerified: false,
    checkedAt: new Date().toISOString(),
    detail: "当前命令搜索路径未找到 Qoder CN CLI；桌面应用不等于 CLI 已安装。",
    nextStep: "先确认 CLI 权益并安装官方 CN CLI；安装、登录和真实调用均需分别确认。不自动购买或兑换学生优惠。",
  };
  for (const dir of [...new Set(searchPath.split(delimiter).filter(isAbsolute))]) {
    // Windows executable inventory cannot use POSIX X_OK (Node treats it as
    // existence). Observe only the native .exe layout and PE magic there.
    for (const name of (process.platform === 'win32' ? ["qodercn.exe", "qoderclicn.exe"] : ["qodercn", "qoderclicn"])) {
      let handle;
      try {
        const path = await realpath(join(dir, name));
        await access(path, constants.X_OK);
        handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
        const before = await handle.stat();
        if (!before.isFile() || before.size > 512 * 1024 * 1024) continue;
        if (process.platform === 'win32') {
          const magic = Buffer.alloc(2);
          if ((await handle.read(magic, 0, 2, 0)).bytesRead !== 2 || magic.toString('ascii') !== 'MZ') continue;
        }
        const hash = createHash("sha256");
        for await (const chunk of handle.createReadStream({ autoClose: false, start: 0 })) hash.update(chunk);
        const after = await handle.stat();
        if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) continue;
        report.installed = true;
        report.binaryFingerprint = hash.digest("hex");
        report.detail = `找到 ${name} 可执行文件并记录 SHA-256；尚未启动程序，产品身份、版本、认证、模型和权限均未核实。`;
        report.nextStep = "先验证官方来源及平台专用配置隔离，再检查 ACP；当前不可执行任务。不要把个人登录文件复制到平台。";
        return report;
      } catch { /* Paths and raw filesystem errors must not reach the browser. */ }
      finally { await handle?.close(); }
    }
  }
  return report;
}
