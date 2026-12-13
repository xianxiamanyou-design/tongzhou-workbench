import { resolve } from "node:path";
import { access, writeFile } from "node:fs/promises";
import { Engine } from "../apps/server/src/engine.js";
const root = resolve(process.env.RELAY_DATA_DIR ?? ".local");
try {
  await access(resolve(root, "server.lock"));
  throw Error("服务运行中；请在界面检查接入，或先停止服务再运行 probe");
} catch (e: any) {
  if (e.code !== "ENOENT") throw e;
}
const engine = new Engine(root);
try {
  const infos = await engine.probe();
  await writeFile(resolve(root, "probe.json"), JSON.stringify(infos, null, 2));
  for (const info of infos)
    console.log(
      `${info.name} | ${info.version} | ${info.protocol ? "握手与会话通过" : "未通过"} | ${info.model} | ${info.detail}`,
    );
} finally {
  engine.store.close();
}
