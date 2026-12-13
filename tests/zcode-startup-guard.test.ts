import { setFixtureMode, fixtureSymlink, fixtureNativePermissions } from './private-storage-fixture.js';
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, realpath, rm, writeFile, symlink, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertZCodeStartupBoundary as defaultStartupBoundary, createZCodeStartupBoundary } from "../apps/worker/src/zcode-startup-guard.js";
import { createZCodeIsolatedConfig } from "../apps/worker/src/zcode-policy.js";
const assertZCodeStartupBoundary=process.platform==='win32'?createZCodeStartupBoundary(fixtureNativePermissions):defaultStartupBoundary;
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "relay-zcode-guard-"))); roots.push(root);
  setFixtureMode(root,0o700);
  const cwd = join(root, "empty"); await mkdir(cwd);
  const config = join(root, "policy.json");
  await writeFile(config, JSON.stringify(createZCodeIsolatedConfig()), { mode: 0o600 });
  return { root, cwd, config };
}
describe("ZCode startup inheritance guard", () => {
  it("accepts empty canonical cwd and exact private policy", async () => {
    const f = await fixture(); await expect(assertZCodeStartupBoundary(f.cwd, f.config)).resolves.toBeUndefined();
  });
  it.each(["zcode.json", "AGENTS.md", ".zcode/config.json"])("rejects ancestor %s without reading it", async name => {
    const f = await fixture(); await mkdir(join(f.root, ".zcode"));
    await writeFile(join(f.root, name), "synthetic content");
    await expect(assertZCodeStartupBoundary(f.cwd, f.config)).rejects.toThrow("自动加载配置");
  });
  it("rejects workspace files and symlink workspaces", async () => {
    const f = await fixture(); await writeFile(join(f.cwd, "index.html"), "sample");
    await expect(assertZCodeStartupBoundary(f.cwd, f.config)).rejects.toThrow("必须为空");
    fixtureSymlink(f.cwd, join(f.root, "alias"));
    await expect(assertZCodeStartupBoundary(join(f.root, "alias"), f.config)).rejects.toThrow("规范化");
  });
  it("rejects widened policy, public permissions and symlink config", async () => {
    const f = await fixture(); const value = createZCodeIsolatedConfig(); value.hooks.enabled = true;
    await writeFile(f.config, JSON.stringify(value));
    await expect(assertZCodeStartupBoundary(f.cwd, f.config)).rejects.toThrow("已变化");
    setFixtureMode(f.config, 0o644);
    await expect(assertZCodeStartupBoundary(f.cwd, f.config)).rejects.toThrow(/本人|权限/);
    fixtureSymlink(f.config, join(f.root, "alias.json"));
    await expect(assertZCodeStartupBoundary(f.cwd, join(f.root, "alias.json"))).rejects.toThrow("不符合");
  });
});

it('default Windows startup guard rejects before preparing or reading a native configuration',async()=>{
 if(process.platform==='win32') await expect(defaultStartupBoundary('C:\\missing','C:\\missing.json')).rejects.toThrow('尚未支持 Windows');
 else await expect(defaultStartupBoundary('/missing','/missing.json')).rejects.toThrow();
});
