import { expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../apps/server/src/store.js";
it("v15 preserves historical IDs, inputs and hashes while invalidating only affected pending authority", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-browser-migration-"));
  const old = new Store(root);
  const version = { id: "version-old", hash: "fixed-hash", taskId: "task-old" };
  const run = {
    id: "run-old",
    input: "historical input",
    output: "historical output",
    state: "succeeded",
  };
  old.put("version", version);
  old.put("run", run);
  old.put("browser_verification", {
    id: "report",
    state: "prepared",
    requestId: "browser-request",
  });
  old.put("browser_environment", {
    id: "browser-environment",
    state: "verified",
  });
  old.put("agent_connection", {
    id: "qoder",
    agent: "qoder-cn",
    ownerId: "local-owner",
    configVersion: 5,
    health: "checked",
  });
  for (const [id, connectionId] of [
    ["browser-request", "codex"],
    ["qoder-request", "qoder"],
    ["ordinary-request", "codex"],
  ])
    old.put("execution_request", {
      id,
      connectionId,
      state: "pending",
      input: "unchanged",
    });
  old.db.exec("PRAGMA user_version=14");
  old.close();
  const migrated = new Store(root);
  try {
    expect(migrated.db.prepare("PRAGMA user_version").get()).toEqual({
      user_version: 23,
    });
    expect(migrated.get("version", version.id)).toEqual(version);
    expect(migrated.get("run", run.id)).toEqual(run);
    expect(migrated.all("browser_environment")).toHaveLength(0);
    expect(migrated.get("execution_request", "browser-request")).toMatchObject({
      state: "expired",
      input: "unchanged",
    });
    expect(migrated.get("execution_request", "qoder-request")).toMatchObject({
      state: "expired",
      input: "unchanged",
    });
    expect(migrated.get("execution_request", "ordinary-request")).toMatchObject(
      { state: "pending", input: "unchanged" },
    );
    expect(migrated.get("agent_connection", "qoder")).toMatchObject({
      ownerId: "local-owner",
      health: "unchecked",
      configVersion: 6,
    });
  } finally {
    migrated.close();
  }
});
