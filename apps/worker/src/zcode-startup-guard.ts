import { nativeFileGuard, type NativeFilePermissionAuthority } from './native-file-guard.js';
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createZCodeIsolatedConfig } from "./zcode-policy.js";

/** Internal preparation gate. No browser-supplied paths; no personal file contents read.
 * The CLI cwd stays empty: project files will be served only by the controlled tool bridge.
 * Recheck immediately before spawn; this is not an OS sandbox or runtime attestation.
 */
export function createZCodeStartupBoundary(authority?: NativeFilePermissionAuthority) {
 const guard = nativeFileGuard(authority);
 return async function assertZCodeStartupBoundary(workspace: string, configFile: string, controlledMcp = false): Promise<void> {
  guard.assertHost();
  const cwd = resolve(workspace);
  const config = resolve(configFile);
  if (await realpath(cwd) !== cwd || !(await lstat(cwd)).isDirectory())
    throw new Error("ZCode 启动目录必须是规范化的独立目录");
  if ((await readdir(cwd)).length) throw new Error("ZCode 启动目录必须为空；工程文件只能经受控工具访问");
  for (let directory = cwd;; directory = dirname(directory)) {
    for (const name of ["zcode.json", ".zcode/config.json", "AGENTS.md"]) {
      try {
        await lstat(join(directory, name));
      } catch (error: any) {
        if (error.code === "ENOENT") continue;
        throw new Error("无法核对 ZCode 配置继承边界");
      }
      throw new Error("ZCode 启动目录或父目录存在自动加载配置；已拒绝启动");
    }
    if (dirname(directory) === directory) break;
  }
  const stat = await lstat(config);
  if (!stat.isFile() || stat.isSymbolicLink() || await realpath(config) !== config || stat.size > 16384)
    throw new Error("ZCode 独立配置文件不符合启动策略");
  await guard.permissions(config, true);
  let value: unknown;
  try { value = JSON.parse(await readFile(config, "utf8")); }
  catch { throw new Error("ZCode 独立配置无效"); }
  if (!isDeepStrictEqual(value, createZCodeIsolatedConfig(controlledMcp)))
    throw new Error("ZCode 独立配置已变化；禁止继承或合并额外权限");
};
}
export const assertZCodeStartupBoundary = createZCodeStartupBoundary();
