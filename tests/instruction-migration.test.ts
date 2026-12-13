import { DatabaseSync } from "node:sqlite";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { Store } from "../apps/server/src/store.js";

it("版本 5 的 Codex 连接缺少说明文件快照时要求重新检查", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-instruction-migration-"));
  const db = new DatabaseSync(join(root, "workbench.sqlite"));
  db.exec(`
    CREATE TABLE objects(kind TEXT NOT NULL,id TEXT PRIMARY KEY,body TEXT NOT NULL);
    CREATE TABLE events(seq INTEGER PRIMARY KEY AUTOINCREMENT,run_id TEXT NOT NULL,kind TEXT NOT NULL,text TEXT NOT NULL,at TEXT NOT NULL);
    PRAGMA user_version=5;
  `);
  const insert = db.prepare("INSERT INTO objects(kind,id,body) VALUES(?,?,?)");
  insert.run(
    "agent_connection",
    "codex-connection",
    JSON.stringify({
      id: "codex-connection",
      agent: "codex",
      configVersion: 4,
      health: "ready",
      checkedAt: "2026-09-22T00:00:00.000Z",
      info: { protocol: true },
    }),
  );
  insert.run(
    "session_binding",
    "binding",
    JSON.stringify({
      id: "binding",
      connectionId: "codex-connection",
      status: "ready",
    }),
  );
  insert.run(
    "execution_request",
    "request",
    JSON.stringify({
      id: "request",
      connectionId: "codex-connection",
      state: "pending",
    }),
  );
  db.close();

  const store = new Store(root);
  expect(store.get<any>("agent_connection", "codex-connection")).toMatchObject({
    health: "unchecked",
    configVersion: 5,
  });
  expect(store.get<any>("session_binding", "binding")).toMatchObject({
    status: "needs_recheck",
  });
  expect(store.get<any>("execution_request", "request")).toMatchObject({
    state: "expired",
  });
  expect(
    (store.db.prepare("PRAGMA user_version").get() as { user_version: number })
      .user_version,
  ).toBe(23);
  store.close();
});
