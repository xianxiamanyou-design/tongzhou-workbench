import { nativeFileGuard, type NativeFilePermissionAuthority } from './native-file-guard.js';
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";

/** Local maintainer attestation, not a web-writable approval or model result.
 * A fresh guard/deployment digest is mandatory; later byte changes revoke it.
 * Historical generation keeps its original identity and is never rewritten.
 */
export function createNativeDigestCompatibility(authority?: NativeFilePermissionAuthority) {
 const guard = nativeFileGuard(authority);
 return async function compatibleNativeDigest(root: string, product: "qoder-cn" | "zcode", currentDigest: string) {
  let fd;
  try {
    guard.assertHost();
    const dir = join(root, "proofs"), stat = await lstat(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return currentDigest;
    await guard.permissions(dir, true);
    fd = await open(join(dir, `${product}-local-maintenance.json`), constants.O_RDONLY | constants.O_NOFOLLOW);
    const before = await fd.stat();
    if (!before.isFile() || before.size > 32768 || before.nlink !== 1) return currentDigest;
    await guard.permissions(join(dir, `${product}-local-maintenance.json`), true);
    const record = JSON.parse(await fd.readFile("utf8")), after = await fd.stat();
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs ||
        record.kind !== "audited-compatible-local-update" || record.product !== product ||
        record.currentDigest !== currentDigest || !/^[a-f0-9]{64}$/.test(record.previousDigest ?? "") ||
        !(record.nativeRuntimeSourcesUnchanged === true || (product === "zcode" && record.nativeRuntimeSourcesUnchanged === false &&
          record.verifiedRuntimeRelocation?.cliHash === "b1df2ef3e5bd76c4af3ecb296bc003a10d3f13191a26610bd0ba940feadad529" &&
          record.verifiedRuntimeRelocation?.providerHash === "8bd8070d529732900d6bc067a4aa27fef5e06c50b00a32321aa4c3ae6e6b9d20" &&
          record.verifiedRuntimeRelocation?.onlyStartupPathsChanged === true)) || record.realModelCalls !== 0 ||
        record.reviewedAuthorityChanges !== "restrictive-or-device-isolated" ||
        !/^[a-f0-9]{64}$/.test(record.reviewArchiveHash ?? "") ||
        !Array.isArray(record.reviewedFiles) || !record.reviewedFiles.length ||
        !Number.isFinite(Date.parse(record.checkedAt)) || Date.parse(record.checkedAt) > Date.now() + 60000)
      return currentDigest;
    return record.previousDigest as string;
  } catch { return currentDigest; }
  finally { await fd?.close(); }
};
}
export const compatibleNativeDigest = createNativeDigestCompatibility();
