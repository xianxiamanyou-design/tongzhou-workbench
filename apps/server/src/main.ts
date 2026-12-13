import { resolve, join } from "node:path";
import { mkdir, open, readFile, unlink } from "node:fs/promises";
import { Engine } from "./engine.js";
import { createApp } from "./app.js";
import { MockRuntime } from "../../worker/src/mock.js";
import {configureLocalRuntime} from '../../worker/src/local-runtime-defaults.js';
import {refreshZCodeCatalog} from '../../worker/src/zcode-usage.js';
import {refreshNativeProtection} from './native-protection.js';
import {assertServiceDataDirectory, readServiceProfile} from './service-profile.js';
import {readSocialLimits} from './social-limits.js';
import {loadBackupReceiptService} from './backup-receipts.js';
const port = Number(process.env.PORT ?? 4317);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error("PORT 须为有效端口");
const profile = readServiceProfile(process.env, port);
const socialLimits = readSocialLimits();
assertServiceDataDirectory(profile);
if (profile.mode === "local") configureLocalRuntime();
const root = resolve(process.env.RELAY_DATA_DIR ?? ".local");
if (process.env.RELAY_TEST_MODE === "1" && root === resolve(".local"))
  throw Error("模拟模式必须指定独立 RELAY_DATA_DIR，不能使用真实数据目录");
await mkdir(root, { recursive: true, mode: 0o700 });
const lock = join(root, "server.lock");
try {
  const previous = JSON.parse(await readFile(lock, "utf8"));
  try {
    process.kill(previous.pid, 0);
    throw Error("同一数据目录已有服务运行");
  } catch (e: any) {
    if (e.code !== "ESRCH") throw e;
  }
  await unlink(lock);
} catch (e: any) {
  if (e.code !== "ENOENT") throw e;
}
const handle = await open(lock, "wx", 0o600);
await handle.writeFile(JSON.stringify({ pid: process.pid }));
await handle.close();
const simulated = process.env.RELAY_TEST_MODE === "1";
let engine: Engine;
let app: Awaited<ReturnType<typeof createApp>>;
try {
  engine = new Engine(
    root,
    simulated ? () => new MockRuntime() : undefined,
    simulated,
    profile.mode,
  );
  const protectionChanges = profile.mode === "local" ? await refreshNativeProtection(engine) : [];
  if (protectionChanges.length) console.log(`${protectionChanges.join('、')} 当前执行保护待检查；登录和历史保留，未调用模型。`);
  const backups=process.env.TONGZHOU_BACKUP_RECEIPTS_CONFIG?await loadBackupReceiptService(process.env.TONGZHOU_BACKUP_RECEIPTS_CONFIG):undefined;
  app = await createApp(engine, port, simulated ? process.env.RELAY_TEST_BOOTSTRAP_TOKEN : undefined, simulated ? process.env.RELAY_WEB_ROOT : undefined, profile, socialLimits,{backups});
} catch (error) {
  await unlink(lock);
  throw error;
}
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  await app.close();
  await engine.shutdown();
  await unlink(lock);
  process.exit(0);
}
process.on("SIGINT", () => void close());
process.on("SIGTERM", () => void close());
// The native setup window owns this pipe. EOF also shuts down normally, so
// closing the window never requires Windows' forceful process termination.
if (process.env.RELAY_LAUNCH_CONTROL === "stdio-v1") {
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    input += chunk;
    if (input.length > 1024) { void close(); return; }
    const lines = input.split("\n");
    input = lines.pop() ?? "";
    if (lines.some(line => line.trim() === "stop")) void close();
  });
  process.stdin.on("end", () => void close());
}
try {
  await app.listen({ host: "127.0.0.1", port });
  if (process.env.RELAY_LAUNCH_CONTROL === "stdio-v1" &&
      /^[0-9a-f-]{36}$/.test(process.env.RELAY_LAUNCH_NONCE ?? "")) {
    console.log(JSON.stringify({ managedReady: process.env.RELAY_LAUNCH_NONCE,
      sessionCookieName: profile.sessionCookieName ?? 'relay_session' }));
  }
  if(profile.mode === "local" && !simulated && engine.store.all<any>('agent_connection').some(c=>c.agent==='zcode'&&c.ownerId==='local-owner'&&c.state==='enabled'&&!c.removal&&c.releaseState==='ready') &&
    !engine.store.all<any>('run').some(r=>['queued','running','waiting_approval','stopping','unknown'].includes(r.state))) {
    void refreshZCodeCatalog(root).then(()=>console.log('ZCode 独立 Host 模型目录已恢复；未调用模型。'),()=>console.log('ZCode 启动检查未完成，请在“我的 AI → 连接自助与换机”重查；未调用模型。'));
  }
  console.log(
    `协作台：${profile.publicOrigin ?? `http://127.0.0.1:${port}`}${profile.mode === "friends" ? " 【内测准备模式；须经本机 HTTPS 代理，不使用主机 AI】" : ""}${simulated ? " 【模拟测试模式，无模型调用】" : ""}`,
  );
} catch (e) {
  await engine.shutdown();
  await unlink(lock);
  throw e;
}
