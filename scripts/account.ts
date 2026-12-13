import { access } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { Auth } from "../apps/server/src/auth.js";
import { Store, now } from "../apps/server/src/store.js";
import type { User } from "../packages/contracts/src/index.js";

const root = resolve(process.env.RELAY_DATA_DIR ?? ".local");
try { await access(join(root, "server.lock")); throw Error("请先停止服务再维护账号"); }
catch (e: any) { if (e.code !== "ENOENT") throw e; }
const [operation, username] = process.argv.slice(2);
if (!["reset-password", "disable"].includes(operation) || !username) throw Error("用法：npm run account -- reset-password|disable <用户名>");
const store = new Store(join(root, "data"));
try {
  const auth = new Auth(store);
  const user = auth.findUserByUsername(username);
  if (!user) throw Error("账号不存在");
  if (operation === "reset-password") {
    const password = randomBytes(24).toString("base64url");
    auth.resetPassword(user.id, password);
    console.log(`已重置 ${username} 的密码并注销其所有会话。一次性显示的新密码：${password}`);
  } else {
    store.put<User>("user", { ...user, disabledAt: now() });
    auth.revokeUser(user.id);
    console.log(`已停用 ${username} 并注销其所有会话。`);
  }
} finally { store.close(); }
