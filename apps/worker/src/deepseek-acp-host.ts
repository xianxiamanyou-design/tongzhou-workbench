import type { ChildProcess } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { isAbsolute, normalize, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { DeepSeekControlledHost, DeepSeekRuntimeBinding } from "./deepseek-acp-runtime.js";

/** Launcher-owned, minimal official host. All configuration is in the separately
 * verified private profile. No task text, credentials or arbitrary code is
 * accepted on the private observation channel. ACP remains on stdin/stdout.
 */
export function deepSeekControlledHostSource(runtimeRoot: string): string {
  if (!isAbsolute(runtimeRoot) || normalize(runtimeRoot) !== runtimeRoot || runtimeRoot.length > 4096 ||
      /[\u0000-\u001f\u007f]/.test(runtimeRoot)) throw Error("DSH受控宿主需要固定模块目录");
  const url = (p: string) => JSON.stringify(pathToFileURL(join(runtimeRoot, p)).href);
  return `import {Console} from 'node:console';\n` +
    `import {runProfile} from ${url("dsh/lib/profile-boot.js")};\n` +
    `import {createLaunchEnvironmentSnapshot} from ${url("dsh-launch-environment/lib/index.js")};\n` + String.raw`
// The official account provider uses console.info for catalog diagnostics.
// Reserve stdout for ACP; the launcher drains stderr without exposing vendor
// diagnostic text to the webpage. This affects only this dedicated child.
globalThis.console = new Console({stdout:process.stderr,stderr:process.stderr});
const profile = process.argv[2];
if (!/^tongzhou-controlled-[a-f0-9]{16}$/.test(profile ?? '') || typeof process.send !== 'function')
  throw Error('受控宿主入口无效');
let host, closing, stopped = false;
const reply = value => { if (process.connected) process.send(value); };
const boot = runProfile({profile,patchFiles:[],args:[],environment:
  createLaunchEnvironmentSnapshot([{source:'process',values:{...process.env}}])}).then(value => {host=value;return value;});
const shutdown = () => closing ??= (async () => {
  stopped = true;
  let clean = false, transportPid;
  try {
    await boot;
    const guard = host.ctx.get('tongzhouControlledAcp');
    const transport = host.ctx.get('tongzhouControlledTransport');
    transportPid = transport?.snapshot()?.pid;
    guard?.revoke();
    await transport?.close();
    await host.shutdown.shutdown(0);
    clean = !!guard && !!transport && transport.isConnected() === false;
  } catch { process.exitCode=1; }
  if (!clean) process.exitCode=1;
  reply({kind:'closed',clean,transportPid});
  if (process.connected) process.disconnect();
})();
process.on('message', message => {
  if (!message || typeof message !== 'object' || Array.isArray(message) ||
      Object.keys(message).sort().join() !== 'id,kind' || message.kind !== 'inspect' ||
      !Number.isSafeInteger(message.id) || message.id < 1) return;
  void (async () => {
    try {
      await boot;
      const until=Date.now()+5000;
      while (!stopped && !host.ctx.get('tongzhouControlledAcp')) {
        if (Date.now()>until) throw Error('受控工具未就绪');
        await new Promise(resolve=>setTimeout(resolve,20));
      }
      if (stopped) throw Error('宿主已关闭');
      reply({kind:'inspection',id:message.id,state:host.ctx.get('tongzhouControlledAcp').snapshot()});
    } catch { reply({kind:'inspection-failed',id:message.id}); }
  })();
});
process.once('disconnect',()=>void shutdown());
process.once('SIGTERM',()=>void shutdown());
process.stdin.once('end',()=>void shutdown());
try { await boot; if(process.stdin.readableEnded) await shutdown(); }
catch { process.exitCode=1; await shutdown(); }
`;
}

type HostIdentity = DeepSeekRuntimeBinding & { version: string; cwd: string };
/** Wrap only a child created by the platform's reviewed launcher. verifyIdentity
 * rechecks the actual installation/profile, never trusts an ACP self-report.
 * This wrapper does not spawn programs, grant a task, or verify a provider login.
 */
export function deepSeekControlledHostFromChild(child: ChildProcess,
  verifyIdentity: () => Promise<HostIdentity>, timeoutMs = 5000): DeepSeekControlledHost {
  if (!child.stdout || !child.stdin || !child.pid || !child.connected || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 15000)
    throw Error("DSH受控宿主没有独立观察通道");
  let serial = 0, closing: Promise<void> | undefined, failed = false;
  let closedReceipt: { clean: boolean; transportPid?: number } | undefined;
  const pending = new Map<number, { yes: (value: unknown) => void; no: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  const fail = () => {
    failed = true;
    for (const { no, timer } of pending.values()) { clearTimeout(timer); no(Error("DSH受控观察通道已断开")); }
    pending.clear();
  };
  child.on("message", raw => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || JSON.stringify(raw).length > 16384) { fail(); return; }
    const m = raw as Record<string, unknown>;
    if (m.kind === "closed") {
      if (closedReceipt || typeof m.clean !== "boolean" || m.transportPid !== undefined &&
          (!Number.isSafeInteger(m.transportPid) || (m.transportPid as number) < 1)) { fail(); return; }
      closedReceipt = { clean: m.clean, transportPid: m.transportPid as number | undefined }; return;
    }
    if (!Number.isSafeInteger(m.id)) { fail(); return; }
    const request = pending.get(m.id as number); if (!request) return;
    pending.delete(m.id as number); clearTimeout(request.timer);
    if (m.kind === "inspection") request.yes(m.state);
    else request.no(Error("DSH实际受控状态读取失败"));
  });
  child.once("disconnect", fail);
  child.once("error", fail);
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    child.once("close", (code, signal) => { fail(); resolve({ code, signal }); });
  });
  const inspect = async () => {
    if (failed || closing || !child.connected) throw Error("DSH宿主不再可用");
    const identity = await verifyIdentity();
    if (failed || closing || !child.connected) throw Error("DSH宿主不再可用");
    const id = ++serial;
    const state = await new Promise<unknown>((yes, no) => {
      const timer = setTimeout(() => { fail(); }, timeoutMs);
      pending.set(id, { yes, no, timer });
      child.send({ kind: "inspect", id }, error => { if (error) fail(); });
    });
    // Inspect the actual installation again after IPC, including an updater that
    // replaced the program while we were waiting. Configured values alone fail.
    const after = await verifyIdentity();
    if (["fingerprint", "provider", "model", "version", "cwd"].some(key =>
      identity[key as keyof HostIdentity] !== after[key as keyof HostIdentity])) throw Error("DSH检查期间程序发生变化");
    return { identity: after, state };
  };
  return { input: child.stdout as Readable, output: child.stdin as Writable, inspect,
    close() {
      return closing ??= (async () => {
        child.stdin!.end();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const exit = await Promise.race([exited, new Promise<never>((_yes, no) => {
            timer = setTimeout(() => no(Error("DSH宿主退出仍待核实")), timeoutMs);
          })]);
          if (exit.code !== 0 || exit.signal || closedReceipt?.clean !== true)
            throw Error("DSH宿主没有完整正常退出证据");
          if (closedReceipt.transportPid) {
            try { process.kill(closedReceipt.transportPid, 0); }
            catch (e) { if ((e as NodeJS.ErrnoException).code === "ESRCH") return; throw e; }
            throw Error("DSH工具子进程仍存在，退出待核实");
          }
        } finally { clearTimeout(timer); fail(); }
      })();
    },
  };
}
