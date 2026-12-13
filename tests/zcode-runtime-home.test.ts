import { assertFixturePrivate, setFixtureMode, fixtureNativePermissions } from './private-storage-fixture.js';
import { expect, it } from "vitest";
import { mkdtemp, realpath, rm, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareZCodeRuntimeHome as defaultRuntimeHome, createZCodeRuntimeHomePreparation } from "../apps/worker/src/zcode-runtime-home.js";
import { createZCodeIsolatedConfig } from "../apps/worker/src/zcode-policy.js";

const prepareZCodeRuntimeHome=process.platform==='win32'?createZCodeRuntimeHomePreparation(fixtureNativePermissions,async path=>setFixtureMode(path,0o700)):defaultRuntimeHome;
it("creates independent private homes without inherited credentials or runtime hooks", async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "relay-zcode-empty-")));
  const a = await prepareZCodeRuntimeHome(cwd);
  const b = await prepareZCodeRuntimeHome(cwd);
  try {
    expect(a.env.HOME).not.toBe(b.env.HOME);
    expect(a.env).not.toHaveProperty("ZCODE_SERVER_AUTH_TOKEN");
    expect(a.env).not.toHaveProperty("NODE_OPTIONS");
    expect(a.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE).toBe(join(a.env.HOME, "provider_config.json"));
    await expect(stat(a.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE)).rejects.toMatchObject({ code: "ENOENT" });
    const file = join(a.env.HOME, ".zcode/cli/config.json");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(createZCodeIsolatedConfig());
    expect(()=>assertFixturePrivate(file)).not.toThrow();
  } finally { await a.dispose(); await b.dispose(); await rm(cwd, { recursive: true, force: true }); }
  await expect(stat(a.env.HOME)).rejects.toMatchObject({ code: "ENOENT" });
});

it('default Windows runtime home preparation fails before writing or launching Mac configuration',async()=>{
 if(process.platform==='win32') await expect(defaultRuntimeHome('C:\\missing')).rejects.toThrow('尚未支持 Windows');
 else await expect(defaultRuntimeHome('/missing')).rejects.toThrow();
});
