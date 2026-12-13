import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../apps/server/src/engine.js";
import { id, now } from "../apps/server/src/store.js";
import type { AgentConnection, Run } from "../packages/contracts/src/index.js";
import type { Runtime } from "../apps/worker/src/connectors.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}

type Result = { output: string; stopped: boolean };
type Fixture = {
  root: string; engine: Engine; run: Run; runtime: Runtime;
  finish: () => void; settled: Promise<void>; closed: boolean;
};
const fixtures: Fixture[] = [];

async function fixture(options: { cancel?: () => Promise<void>; closeEnds?: boolean } = {}): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "relay-engine-stop-synthetic-"));
  const started = deferred<void>(), completed = deferred<Result>(), settled = deferred<void>();
  const finish = () => completed.resolve({ output: "合成结束证据，无模型调用", stopped: true });
  const runtime: Runtime = {
    start: vi.fn(async () => { started.resolve(); return completed.promise; }),
    cancel: vi.fn(options.cancel ?? (async () => {})),
    close: vi.fn(() => { if (options.closeEnds) finish(); }),
  };
  // Explicit synthetic API connection and runtime: no native Agent path,
  // network transport, model authentication or operating-system override.
  const engine = new Engine(root, () => runtime, true);
  const connection: AgentConnection = {
    id: "synthetic-stop-connection", agent: "model-api", name: "合成停止时序",
    ownerId: "local-owner", quotaGroup: "model-api:synthetic-stop-connection",
    deviceId: "local-mac", state: "enabled", health: "ready", configVersion: 1,
    projectIds: ["todo-example"], createdAt: now(),
  };
  engine.store.put("agent_connection", connection);
  const task = engine.createTask({ title: "合成停止时序", goal: "仅核对停止与退出",
    criteria: "无模型调用，停止证据保持准确", kind: "document",
    developer: "model-api", reviewer: "model-api",
    developerConnectionId: connection.id, reviewerConnectionId: connection.id });
  engine.bus.once("run-settled", () => settled.resolve());
  const run = engine.start(task.id, { requestId: id(), role: "develop" });
  const result = { root, engine, run, runtime, finish, settled: settled.promise, closed: false };
  fixtures.push(result);
  await started.promise;
  return result;
}

async function shutdown(f: Fixture) {
  await f.engine.shutdown();
  f.closed = true;
}

beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
afterEach(async () => {
  for (const f of fixtures.splice(0)) {
    if (!f.closed) { f.finish(); await shutdown(f); }
    await rm(f.root, { recursive: true, force: true });
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Engine 停止期限与数据库退出（纯合成执行器）", () => {
  it("没有结束证据时保留完整15秒期限，然后标记unknown", async () => {
    const f = await fixture();
    await f.engine.stop(f.run.id);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(f.engine.store.get<Run>("run", f.run.id).state).toBe("stopping");
    expect(f.runtime.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const unknown = f.engine.store.get<Run>("run", f.run.id);
    expect(unknown.state).toBe("unknown");
    expect(unknown.error).toBe("停止请求后未收到结束证据");
    expect(unknown.endedAt).toBeUndefined();
    expect(f.runtime.close).toHaveBeenCalledTimes(1);
    f.finish(); await f.settled;
    expect(f.engine.store.get<Run>("run", f.run.id).state).toBe("unknown");
  });

  it("收到结束证据后清除期限，推进时钟不再读取运行记录", async () => {
    const f = await fixture();
    await f.engine.stop(f.run.id);
    f.finish(); await f.settled;
    expect(f.engine.store.get<Run>("run", f.run.id).state).toBe("stopped");
    expect(vi.getTimerCount()).toBe(0);
    const reads = vi.spyOn(f.engine.store, "get");
    await vi.advanceTimersByTimeAsync(15_001);
    expect(reads).not.toHaveBeenCalled();
  });

  it("退出清除已有停止期限，关闭数据库后推进超过15秒不会访问它", async () => {
    const f = await fixture({ closeEnds: true });
    await f.engine.stop(f.run.id);
    await shutdown(f);
    const reads = vi.spyOn(f.engine.store, "get");
    const writes = vi.spyOn(f.engine.store, "put");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(vi.getTimerCount()).toBe(0);
    expect(reads).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
  });

  it("cancel晚于运行收尾返回时不再创建新的停止期限", async () => {
    let f!: Fixture;
    f = await fixture({ cancel: async () => { f.finish(); await f.settled; } });
    await f.engine.stop(f.run.id);
    expect(f.engine.store.get<Run>("run", f.run.id).state).toBe("stopped");
    expect(vi.getTimerCount()).toBe(0);
    await shutdown(f);
    const reads = vi.spyOn(f.engine.store, "get");
    await vi.advanceTimersByTimeAsync(15_001);
    expect(reads).not.toHaveBeenCalled();
  });

  it("并发及重复停止共用一次cancel和原期限，不延长unknown判定", async () => {
    const entered = deferred<void>(), cancelComplete = deferred<void>();
    const f = await fixture({ cancel: async () => { entered.resolve(); await cancelComplete.promise; } });
    const first = f.engine.stop(f.run.id);
    await entered.promise;
    const duplicate = f.engine.stop(f.run.id);
    try { expect(f.runtime.cancel).toHaveBeenCalledTimes(1); }
    finally { cancelComplete.resolve(); await Promise.all([first, duplicate]); }
    expect(vi.getTimerCount()).toBe(2); // execution ceiling plus one stop deadline
    await vi.advanceTimersByTimeAsync(7_000);
    await f.engine.stop(f.run.id);
    expect(f.runtime.cancel).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(2);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(f.engine.store.get<Run>("run", f.run.id).state).toBe("unknown");
    expect(f.runtime.close).toHaveBeenCalledTimes(1);
    f.finish(); await f.settled;
  });

  it("退出等待同一个在途cancel，不能在数据库关闭后补建期限", async () => {
    const entered = deferred<void>(), cancelComplete = deferred<void>();
    const f = await fixture({ closeEnds: true, cancel: async () => { entered.resolve(); await cancelComplete.promise; } });
    const stopping = f.engine.stop(f.run.id);
    await entered.promise;
    const closing = shutdown(f);
    try { expect(f.runtime.cancel).toHaveBeenCalledTimes(1); }
    finally { cancelComplete.resolve(); await Promise.all([stopping, closing]); }
    expect(vi.getTimerCount()).toBe(0);
    const reads = vi.spyOn(f.engine.store, "get");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reads).not.toHaveBeenCalled();
  });
});
