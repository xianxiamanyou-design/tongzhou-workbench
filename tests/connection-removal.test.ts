import { createMockHostEngine } from './mock-host-engine.js';
import { it, expect, afterEach, vi } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../apps/server/src/engine.js";
import { Auth } from "../apps/server/src/auth.js";
import { Collab } from "../apps/server/src/collab.js";
import { Connections } from "../apps/server/src/connections.js";
import { ConnectionRemoval } from "../apps/server/src/connection-removal.js";
import { ApiConnections } from "../apps/server/src/api-connections.js";
import { createApp } from "../apps/server/src/app.js";
import { id } from "../apps/server/src/store.js";
import { readApiSecret } from "../apps/worker/src/api-secrets.js";
import { backup, restore } from "../scripts/backup.js";
import { connectionStatus, type ManagedConnection } from "../packages/contracts/src/connection-management.js";
const engines = new Set<Engine>();
afterEach(async () => { for (const e of engines) await e.shutdown(); engines.clear(); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "relay-remove-"));
  const engine = createMockHostEngine(root, undefined); engines.add(engine);
  const auth = new Auth(engine.store);
  const owner = auth.bootstrap(auth.prepareBootstrap()!, "测试人", "password-fixture");
  const collab = new Collab(engine, auth), connections = new Connections(engine, collab);
  const remove = new ConnectionRemoval(connections), api = new ApiConnections(connections);
  const c = await api.save(owner.user.id, {
    name: "合成接口", provider: "compatible", protocol: "openai-chat", baseUrl: "https://api.example.com/v1",
    apiKey: "fixture-secret", manualModels: ["test-model"], acknowledgeDestination: true,
  });
  const payload = (value = connections.get(c.id, owner.user.id)) => ({ confirm: true, expectedConfigVersion: value.configVersion ?? 0 });
  return { root, engine, auth, owner, collab, connections, remove, api, c, payload };
}
it("删除取消待办／授权，保留历史及本机密钥；重复删除不重复操作，恢复不会复活旧请求", async () => {
  const f = await fixture(), store = f.engine.store;
  const p = f.collab.createProject(f.owner.user.id, { name: "授权项目" });
  await f.connections.update(f.c.id, f.owner.user.id, { projectIds: [p.id] });
  const r = store.put("execution_request", { id: id(), connectionId: f.c.id, projectId: p.id, state: "pending" });
  const past = store.put("run", { id: id(), connectionId: f.c.id, state: "succeeded", output: "历史内容不可丢失", simulated: true });
  const binding = store.put("session_binding", { id: id(), connectionId: f.c.id, projectId: p.id, status: "ready" });
  const event = vi.fn(); f.engine.bus.on("authorization-changed", event);
  const payload = f.payload();
  await f.remove.remove(f.c.id, f.owner.user.id, payload);
  const removed = store.get<ManagedConnection>("agent_connection", f.c.id);
  expect(removed).toMatchObject({ state: "archived", projectIds: [], removal: { by: f.owner.user.id } });
  expect(store.get("run", past.id)).toEqual(past);
  expect(store.get<any>("execution_request", r.id).state).toBe("cancelled");
  expect(store.get<any>("session_binding", binding.id).status).toBe("needs_recheck");
  expect(f.connections.list(f.owner.user.id, p.id).some(c => c.id === f.c.id)).toBe(false);
  expect(event).toHaveBeenCalled();
  expect(await readApiSecret(f.root, f.c.api!.credentialRef)).toBe("fixture-secret");
  await f.remove.remove(f.c.id, f.owner.user.id, payload);
  expect(store.get("agent_connection", f.c.id)).toEqual(removed);
  await expect(f.connections.update(f.c.id, f.owner.user.id, { state: "enabled" })).rejects.toThrow(/归档/);
  await expect(f.connections.check(f.c.id, f.owner.user.id)).rejects.toThrow(/启用/);
  f.remove.restore(f.c.id, f.owner.user.id, { removalId: removed.removal!.id });
  expect(store.get<any>("agent_connection", f.c.id)).toMatchObject({ state: "disabled", health: "unchecked", projectIds: [] });
  expect(f.remove.list(f.owner.user.id)).toEqual([]);
  expect(store.get<any>("execution_request", r.id).state).toBe("cancelled");
  await f.remove.remove(f.c.id, f.owner.user.id, f.payload());
  expect(() => f.remove.restore(f.c.id, f.owner.user.id, { removalId: removed.removal!.id })).toThrow(/改变/);
  expect(store.all("run")).toEqual([past]);
});
it("运行、停止中和状态未知禁止删除，检查和旧配置也不允许删除", async () => {
  const f = await fixture(), runId = id();
  for (const state of ["queued", "running", "waiting_approval", "stopping", "unknown"]) {
    f.engine.store.put("run", { id: runId, connectionId: f.c.id, state });
    await expect(f.remove.remove(f.c.id, f.owner.user.id, f.payload())).rejects.toThrow(/先停止/);
    expect(f.connections.get(f.c.id, f.owner.user.id).state).toBe("enabled");
  }
  f.engine.store.delete("run", runId);
  f.connections.checking = true;
  await expect(f.remove.remove(f.c.id, f.owner.user.id, f.payload())).rejects.toThrow(/检查/);
  f.connections.checking = false;
  await expect(f.remove.remove(f.c.id, f.owner.user.id, { ...f.payload(), expectedConfigVersion: 999 })).rejects.toThrow(/配置已改变/);
});
it("接口删除和恢复须有本人会话及 CSRF；成员即使知道 ID 也不可操作或查看已删除列表", async () => {
  const f = await fixture(), app = await createApp(f.engine);
  try {
    const url = `/api/connections/${f.c.id}/remove`;
    const host = { host: "127.0.0.1:4317" };
    const ownerHeaders = { ...host, cookie: `relay_session=${f.owner.token}`, "x-relay-csrf": f.owner.csrf };
    expect((await app.inject({ method: "POST", url, headers: host, payload: f.payload() })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url, headers: { ...host, cookie: ownerHeaders.cookie }, payload: f.payload() })).statusCode).toBe(403);
    const member = f.auth.registerInvited("成员", "test-password");
    const login = f.auth.login(member.username, "test-password");
    const headers = { ...host, cookie: `relay_session=${login.token}`, "x-relay-csrf": login.csrf };
    expect((await app.inject({ method: "POST", url, headers, payload: f.payload() })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url, headers: ownerHeaders, payload: f.payload() })).statusCode).toBe(200);
    const visible = (await app.inject({ method: "GET", url: "/api/connections", headers: ownerHeaders })).json();
    expect(visible.some((c: any) => c.id === f.c.id)).toBe(false);
    const removed = (await app.inject({ method: "GET", url: "/api/connections/removed", headers: ownerHeaders })).json();
    expect(removed).toHaveLength(1);
    expect(JSON.stringify(removed)).not.toMatch(/fixture-secret|credentialRef|baseUrl/);
    expect((await app.inject({ method: "GET", url: "/api/connections/removed", headers })).json()).toEqual([]);
    expect((await app.inject({ method: "POST", url: `/api/connections/${f.c.id}/restore`, headers, payload: { removalId: removed[0].removal.id } })).statusCode).toBe(403);
  } finally { await app.close(); }
});
it("删除原生入口后重启／备份恢复不会重新创建或启用它，删除元数据保留", async () => {
  const f = await fixture();
  const key = "agent-connection-codex";
  await f.remove.remove(key, f.owner.user.id, f.payload(f.connections.get(key, f.owner.user.id)));
  await f.remove.remove(f.c.id, f.owner.user.id, f.payload());
  const removed = f.remove.list(f.owner.user.id);
  await f.engine.shutdown(); engines.delete(f.engine);
  const backupPath = join(f.root, "backup"), restoredPath = join(f.root, "restore");
  await backup(f.root, backupPath); await restore(backupPath, restoredPath);
  const restored = createMockHostEngine(restoredPath, undefined); engines.add(restored);
  const manager = new ConnectionRemoval(new Connections(restored, new Collab(restored, new Auth(restored.store))));
  expect(manager.list(f.owner.user.id)).toEqual(removed);
  expect(restored.store.get<any>("agent_connection", key).state).toBe("archived");
  expect(restored.store.all<any>("agent_connection").filter(c => c.agent === "codex")).toHaveLength(1);
  expect(restored.store.all("run")).toHaveLength(0);
});
it("状态标记不把停用、归档、未检查或无默认模型显示为绿色可用", async () => {
  const f = await fixture(), c = { ...f.c, health: "ready" as const };
  expect(connectionStatus(c).tone).toBe("ready");
  for (const state of ["disabled", "archived"] as const) expect(connectionStatus({ ...c, state }).tone).toBe("unavailable");
  expect(connectionStatus({ ...c, health: "unchecked" }).tone).toBe("unchecked");
  expect(connectionStatus({ ...c, defaultModel: undefined }).tone).toBe("unavailable");
  expect(connectionStatus({ ...c, defaultModel: "removed-model" }).tone).toBe("unavailable");
  expect(connectionStatus({ ...c, agent: "qoder-cn", releaseState: "verification_only" }).tone).toBe("unavailable");
  const remote = { ...c, deviceLocalConnectionId: id(), configVersion: 2, deviceGrant: {
    connectionId: c.id, configVersion: 2, approvalId: id(), policyFingerprint: "a".repeat(64),
    model: c.defaultModel!, expiresAt: new Date(Date.now() + 3600000).toISOString(),
  } };
  expect(connectionStatus(remote).tone).toBe("ready");
  expect(connectionStatus({ ...remote, deviceGrant: undefined }).tone).toBe("unavailable");
  expect(connectionStatus({ ...remote, configVersion: 3 }).tone).toBe("unavailable");
  expect(connectionStatus({ ...remote, deviceGrant: { ...remote.deviceGrant, expiresAt: new Date(0).toISOString() } })).toMatchObject({ tone: "unavailable", label: expect.stringContaining("失效") });
  const member = { ...c, deviceExecutionScope: { kind: "document" as const, model: c.defaultModel!, expiresAt: new Date(0).toISOString() } };
  expect(connectionStatus(member)).toMatchObject({ tone: "unavailable", label: expect.stringContaining("过期") });
});
