import { createMockHostEngine } from './mock-host-engine.js';
import { expect, it, vi } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { Engine } from "../apps/server/src/engine.js";
import { Auth } from "../apps/server/src/auth.js";
import { Collab } from "../apps/server/src/collab.js";
import { Connections } from "../apps/server/src/connections.js";
import { Usage } from "../apps/server/src/usage.js";
import { MockRuntime } from "../apps/worker/src/mock.js";
import type { AgentConnection } from "../packages/contracts/src/index.js";

it("本人显式跨设备订阅归组只聚合平台消耗，不复制快照或授权", async () => {
  const engine = createMockHostEngine(await mkdtemp(join(tmpdir(), "relay-subscription-")), () => new MockRuntime());
  const auth = new Auth(engine.store), owner = auth.bootstrap(auth.prepareBootstrap()!, "订阅测试", "sample-password");
  const connections = new Connections(engine, new Collab(engine, auth)), local = connections.get("agent-connection-codex", owner.user.id);
  const remote: AgentConnection = { ...local, id: randomUUID(), name: "Windows Codex", deviceId: randomUUID(), deviceLocalConnectionId: randomUUID(), state: "disabled", health: "unchecked", projectIds: [], quotaGroup: "device:windows:gpt-subscription" };
  engine.store.put("agent_connection", remote);
  const reader = vi.fn(async () => { throw Error("禁止查询服务器凭据"); });
  const usage = new Usage(connections.collab, reader);
  try {
    const events = vi.fn(); engine.bus.on("authorization-changed", events);
    const changed = await connections.update(remote.id, owner.user.id, { sharedSubscriptionWith: local.id });
    expect(changed.sharedSubscriptionGroupId).toBe(local.id);
    expect(changed).toMatchObject({ state: "disabled", health: "unchecked", configVersion: remote.configVersion, projectIds: [], quotaGroup: remote.quotaGroup });
    expect(changed.deviceGrant).toBeUndefined(); expect(events).not.toHaveBeenCalled();
    engine.store.put("run", { id: randomUUID(), connectionId: local.id, simulated: false, createdAt: "2026-09-30T00:00:00Z", endedAt: "2026-09-30T00:00:03Z" });
    engine.store.put("run", { id: randomUUID(), connectionId: remote.id, simulated: true, createdAt: "2026-09-30T00:00:00Z" });
    const view = usage.view(remote.id, owner.user.id);
    expect(view.sharedWith).toEqual([local.name, remote.name]); expect(view.sharedUsage).toEqual({ calls: 1, simulatedCalls: 1, durationMs: 3000 });
    expect(view.local.calls).toBe(0); expect(view.sharedSubscriptionDeclared).toBe(true);
    expect(await usage.refresh(remote.id, owner.user.id)).toMatchObject({ status: "unknown", buckets: [] });
    expect(reader).not.toHaveBeenCalled();
    await connections.update(remote.id, owner.user.id, { sharedSubscriptionWith: null });
    expect(usage.view(remote.id, owner.user.id).sharedWith).toEqual([remote.name]);
  } finally { usage.close(); await engine.shutdown(); }
});

it("订阅归组不能认领他人连接，也不能合并其他产品", async () => {
  const engine = createMockHostEngine(await mkdtemp(join(tmpdir(), "relay-subscription-access-")), () => new MockRuntime());
  const auth = new Auth(engine.store), owner = auth.bootstrap(auth.prepareBootstrap()!, "订阅权限", "sample-password");
  const connections = new Connections(engine, new Collab(engine, auth)), local = connections.get("agent-connection-codex", owner.user.id);
  const stranger = { ...local, id: randomUUID(), ownerId: "another-owner" }, qoder = { ...local, id: randomUUID(), agent: "qoder-cn" };
  engine.store.put("agent_connection", stranger); engine.store.put("agent_connection", qoder);
  try {
    await expect(connections.update(local.id, owner.user.id, { sharedSubscriptionWith: stranger.id })).rejects.toThrow("无权管理");
    await expect(connections.update(local.id, owner.user.id, { sharedSubscriptionWith: qoder.id })).rejects.toThrow("Codex 或 Hermes");
    expect(connections.get(local.id, owner.user.id).sharedSubscriptionGroupId).toBeUndefined();
  } finally { await engine.shutdown(); }
});

it("friends模式不能用共享订阅读取或归组遗留主机连接", async () => {
  const engine = new Engine(await mkdtemp(join(tmpdir(), "relay-friends-subscription-")), () => new MockRuntime(), true, "friends");
  const auth = new Auth(engine.store), owner = auth.bootstrap(auth.prepareBootstrap()!, "内测订阅", "sample-password");
  const connections = new Connections(engine, new Collab(engine, auth));
  const host: AgentConnection = { id: randomUUID(), agent: "codex", ownerId: owner.user.id, name: "主机私人名称", deviceId: "local-mac", state: "disabled", health: "unchecked", quotaGroup: "gpt-subscription", createdAt: new Date().toISOString(), sharedSubscriptionGroupId: "legacy-group" };
  const remote: AgentConnection = { ...host, id: randomUUID(), name: "设备 Codex", deviceId: randomUUID(), deviceLocalConnectionId: randomUUID() };
  engine.store.put("agent_connection", host); engine.store.put("agent_connection", remote);
  engine.store.put("run", { id: randomUUID(), connectionId: host.id, simulated: false, createdAt: "2026-09-30T00:00:00Z", endedAt: "2026-09-30T00:00:03Z" });
  const reader = vi.fn(), usage = new Usage(connections.collab, reader);
  try {
    await expect(connections.update(remote.id, owner.user.id, { sharedSubscriptionWith: host.id })).rejects.toThrow("已配对设备");
    await expect(connections.update(host.id, owner.user.id, { name: "不可改" })).rejects.toThrow("已配对设备");
    expect(usage.view(remote.id, owner.user.id).sharedWith).toEqual([remote.name]);
    expect(usage.view(remote.id, owner.user.id).sharedUsage.calls).toBe(0);
    expect(() => usage.view(host.id, owner.user.id)).toThrow("已配对设备");
    await expect(usage.refresh(host.id, owner.user.id)).rejects.toThrow("已配对设备");
    await usage.refresh(remote.id, owner.user.id); expect(reader).not.toHaveBeenCalled();
  } finally { usage.close(); await engine.shutdown(); }
});
