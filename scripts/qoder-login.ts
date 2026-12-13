import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { qoderProcessConfig } from "../apps/worker/src/qoder-process.js";

// Explicit host-local maintenance command, never called by a web request.
const config = await qoderProcessConfig(resolve(process.env.RELAY_DATA_DIR ?? ".local"));
console.log("即将进入 Qoder CN 官方登录。请自行完成；不要把验证码或登录链接发给其他人。\n只使用协作台专用配置，不购买权益、不发送模型任务。");
const child = spawn(config.binary, [...config.args, "login"], {
  cwd: config.cwd, env: config.env, stdio: "inherit",
});
child.on("error", () => { console.error("无法启动官方登录，请检查安装。"); process.exitCode = 1; });
child.on("exit", (code) => { process.exitCode = code ?? 1; });
