import { nativeFileGuard, type NativeFilePermissionAuthority } from './native-file-guard.js';
import { lstat, open, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
export const ZCODE_CLI_HASH = "b1df2ef3e5bd76c4af3ecb296bc003a10d3f13191a26610bd0ba940feadad529";
export const ZCODE_PROVIDER_HASH = "8bd8070d529732900d6bc067a4aa27fef5e06c50b00a32321aa4c3ae6e6b9d20";
/** Immutable platform runtime, not the auto-updating desktop application. */
export function createZCodeBinaryCheck(authority?: NativeFilePermissionAuthority) {
 const guard = nativeFileGuard(authority);
 return async function checkedZCodeBinary(directory: string) {
  guard.assertHost();
  const root = await realpath(directory);
  for (const [name, expected] of [["zcode.cjs", ZCODE_CLI_HASH], ["zcode-builtin.json", ZCODE_PROVIDER_HASH]]) {
    const path = join(root, "runtime", name), st = await lstat(path);
    if (!st.isFile() || st.isSymbolicLink() || await realpath(path) !== path || st.size > 20 * 1024 * 1024 ||
        st.nlink !== 1) throw Error("ZCode 固定运行文件不安全；未启动");
    await guard.permissions(path, false);
    const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const actual = await fd.stat();
      if (actual.ino !== st.ino || actual.dev !== st.dev || createHash("sha256").update(await fd.readFile()).digest("hex") !== expected)
        throw Error("ZCode 固定运行文件已变化；未启动");
    } finally {await fd.close();}
  }
  return join(root, "runtime/zcode.cjs");
};
}
export const checkedZCodeBinary = createZCodeBinaryCheck();
