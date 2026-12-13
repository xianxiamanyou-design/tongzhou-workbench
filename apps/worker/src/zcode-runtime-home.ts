import { nativeFileGuard, type NativeFilePermissionAuthority } from './native-file-guard.js';
import { mkdtemp, mkdir, realpath, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createZCodeIsolatedConfig } from "./zcode-policy.js";
import { createZCodeStartupBoundary } from "./zcode-startup-guard.js";

/** Per-process CLI home, separate from the account-owning Host profile.
 * Deliberately does not accept inherited env or load/copy account files.
 * Caller must dispose only after its process has actually exited.
 */
export function createZCodeRuntimeHomePreparation(authority?: NativeFilePermissionAuthority, preparePrivateDirectory?: (path: string) => Promise<void>) {
 const guard = nativeFileGuard(authority), assertZCodeStartupBoundary = createZCodeStartupBoundary(authority);
 return async function prepareZCodeRuntimeHome(workspace: string, controlledMcp = false) {
  guard.assertHost();
  const home = await realpath(await mkdtemp(join(tmpdir(), "relay-zcode-runtime-")));
  try {
    await preparePrivateDirectory?.(home);
    await guard.permissions(home, true);
    const config = join(home, ".zcode/cli/config.json");
    await mkdir(join(home, ".zcode/cli"), { recursive: true, mode: 0o700 });
    await writeFile(config, JSON.stringify(createZCodeIsolatedConfig(controlledMcp)), { mode: 0o600 });
    await assertZCodeStartupBoundary(workspace, config, controlledMcp);
    return {
      env: {
        HOME: home, ZCODE_HOME: join(home, ".zcode"), ZCODE_DATA_BASE_DIR: home,
        PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "zh_CN.UTF-8", OTEL_SDK_DISABLED: "true",
        ZCODE_RUNTIME_ENV: "production",
        ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: process.env.RELAY_ZCODE_PINNED_PROVIDER ?? "/Applications/ZCode.app/Contents/Resources/config/provider/zcode-builtin.json",
        ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: join(home, "provider_config.json"),
      },
      dispose: () => rm(home, { recursive: true, force: true }),
    };
  } catch (error) {
    await rm(home, { recursive: true, force: true });
    throw error;
  }
};
}
export const prepareZCodeRuntimeHome = createZCodeRuntimeHomePreparation();
