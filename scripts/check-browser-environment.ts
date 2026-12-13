/** Host-owner maintenance only. Normal users use the authenticated UI check. No model calls. */
import { access } from "node:fs/promises";
import { resolve, join } from "node:path";
import { Store } from "../apps/server/src/store.js";
import { BrowserEnvironment } from "../apps/server/src/browser-environment.js";
const root = resolve(process.env.RELAY_DATA_DIR ?? ".local");
try {
  await access(join(root, "server.lock"));
  throw Error("请先停服，或使用页面中的检查隔离环境按钮");
} catch (e: any) { if (e.code !== "ENOENT") throw e; }
const store = new Store(join(root, "data"));
try {
  if (store.all<any>("run").some((r) => ["queued", "running", "waiting_approval", "stopping", "unknown"].includes(r.state)))
    throw Error("有在途或待核实运行，请先核对，不执行检查");
  const state = await new BrowserEnvironment(store).check();
  console.log(JSON.stringify({ ...state, probe: undefined, modelCalls: 0 }));
  if (state.state !== "verified") process.exitCode = 1;
} finally { store.close(); }
