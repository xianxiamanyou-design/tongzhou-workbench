import { afterEach, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { deepSeekControlledHostFromChild, deepSeekControlledHostSource } from "../apps/worker/src/deepseek-acp-host.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
function fixture(mode = "normal") {
  const child = spawn(process.execPath, ["-e", `
    process.stdin.resume();
    process.on('message',m=>{
      if(m.kind!=='inspect'||${JSON.stringify(mode)}==='timeout')return;
      process.send({kind:${JSON.stringify(mode === "failed" ? "inspection-failed" : "inspection")},id:m.id,state:{ready:true,sessionId:'synthetic'}});
    });
    process.stdin.once('end',()=>{
      if(${JSON.stringify(mode)}!=='missing-close')process.send({kind:'closed',clean:${mode !== "unclean"},...(${JSON.stringify(mode)}==='live-tool'?{transportPid:${process.pid}}:{})},()=>process.disconnect());
      else process.disconnect();
      process.exitCode=${mode === "exit-failed" ? 1 : 0};
    });
  `], { env: { PATH: "/usr/bin:/bin" }, stdio: ["pipe", "pipe", "ignore", "ipc"] });
  const identity = { fingerprint: "a".repeat(64), provider: "synthetic", model: "synthetic", version: "0.2.1-rc.2", cwd: "/synthetic" };
  const verify = vi.fn(async () => ({ ...identity }));
  const host = deepSeekControlledHostFromChild(child, verify, 1000);
  cleanup.push(async () => { await host.close().catch(() => {}); });
  return { child, host, identity, verify };
}
it("uses the actual IPC reply and rechecks installation identity around observation", async () => {
  const f = fixture(); expect(await f.host.inspect()).toEqual({ identity: f.identity, state: { ready: true, sessionId: "synthetic" } });
  expect(f.verify).toHaveBeenCalledTimes(2);
  await f.host.close(); await f.host.close(); expect(f.child.exitCode).toBe(0);
  await expect(f.host.inspect()).rejects.toThrow("不再可用");
});
it("does not accept a runtime replacement during observation", async () => {
  const f = fixture(); f.verify.mockResolvedValueOnce(f.identity).mockResolvedValueOnce({ ...f.identity, fingerprint: "b".repeat(64) });
  await expect(f.host.inspect()).rejects.toThrow("发生变化");
});
it.each(["missing-close", "unclean", "exit-failed", "live-tool"])("%s cannot confirm host shutdown", async mode => {
  const f = fixture(mode); await f.host.inspect(); await expect(f.host.close()).rejects.toThrow();
});
it.each(["timeout", "failed"])("%s observation refuses readiness and does not start a prompt", async mode => {
  const f = fixture(mode); await expect(f.host.inspect()).rejects.toThrow();
  await f.host.close(); expect(f.child.exitCode).toBe(0);
});
it("constructs only fixed official host imports and rejects non-absolute sources", () => {
  expect(() => deepSeekControlledHostSource("../other")).toThrow();
  const source = deepSeekControlledHostSource("/private/中文 空格/modules");
  expect(source).toContain("dsh/lib/profile-boot.js"); expect(source).toContain("kind:'inspection'");
  expect(source).not.toContain("session/prompt"); expect(source).not.toContain("authenticate");
});
it("keeps provider console diagnostics off ACP stdout through boot and shutdown", async () => {
  const base = join(process.cwd(), '.local', 'agent-evolution-c62-20261023', 'compatibility', 'tests');
  await mkdir(base, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(base, '宿主日志 中文 '));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  for (const name of ['dsh', 'dsh-launch-environment']) await mkdir(join(root, name, 'lib'), { recursive: true });
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
  await writeFile(join(root, 'dsh-launch-environment/lib/index.js'), 'export const createLaunchEnvironmentSnapshot=x=>x;');
  await writeFile(join(root, 'dsh/lib/profile-boot.js'), `export async function runProfile(){
    process.stdin.resume(); // The official ACP transport consumes stdin.
    console.info('synthetic catalog diagnostic');
    process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:1,result:{fixture:true}})+'\\n');
    const guard={snapshot:()=>({ready:true}),revoke(){console.debug('synthetic revoke diagnostic');}};
    const transport={snapshot:()=>({}),close:async()=>{},isConnected:()=>false};
    return {ctx:{get:name=>name==='tongzhouControlledAcp'?guard:transport},
      shutdown:{shutdown:async()=>{console.log('synthetic shutdown diagnostic');}}};
  }`);
  const path = join(root, 'host.mjs'); await writeFile(path, deepSeekControlledHostSource(root));
  const child = spawn(process.execPath, [path, 'tongzhou-controlled-0123456789abcdef'], {
    env: { PATH: '/usr/bin:/bin' }, stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
  });
  let stdout = '', stderr = '';
  child.stdout!.on('data', b => { stdout += b.toString(); }); child.stderr!.on('data', b => { stderr += b.toString(); });
  const host = deepSeekControlledHostFromChild(child, async () => ({fingerprint:'a'.repeat(64),provider:'synthetic',model:'synthetic',version:'0.2.1-rc.2',cwd:root}));
  cleanup.push(async () => { await host.close().catch(() => {}); });
  await host.inspect(); await host.close();
  expect(child.exitCode).toBe(0);
  expect(stdout.trim().split('\n').map(line => JSON.parse(line))).toEqual([{jsonrpc:'2.0',id:1,result:{fixture:true}}]);
  expect(stderr).toContain('synthetic catalog diagnostic'); expect(stderr).toContain('synthetic revoke diagnostic');
  expect(stderr).toContain('synthetic shutdown diagnostic');
});
