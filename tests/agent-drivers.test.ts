import { createMockHostEngine } from './mock-host-engine.js';
import { expect, it } from "vitest";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDriverRegistry, agentDrivers } from "../apps/worker/src/drivers.js";
import { inspectZCode, probeZCodeProtocol } from "../apps/worker/src/zcode-inspection.js";
import { Store, id } from "../apps/server/src/store.js";
import { Engine, startSchema } from "../apps/server/src/engine.js";
import { MockRuntime } from "../apps/worker/src/mock.js";
import { Auth } from "../apps/server/src/auth.js";
import { createApp } from "../apps/server/src/app.js";

it("第三种模拟适配器可注册，但不自动获得真实连接或任务权限", () => {
  const third = {
    ...agentDrivers.get("codex"), id: "mock-third",
    quotaGroup: "separate-budget", runtime: () => new MockRuntime(),
  };
  const registry = createDriverRegistry([...agentDrivers.list(), third]);
  expect(registry.get("mock-third").quotaGroup).toBe("separate-budget");
  expect(() => createDriverRegistry([third, third])).toThrow("重复");
  expect(() => registry.get("unregistered")).toThrow("尚无安全执行适配器");
});

it("ZCode 只读协议检查不发送任务正文，不能把握手误判为可执行", async () => {
  const dir = await mkdtemp(join(tmpdir(), "relay-zcode-check-"));
  const binary = join(dir, "fake-zcode.cjs"), log = join(dir, "calls.jsonl");
  await writeFile(binary, `const fs=require('fs');
if(process.argv.includes('--version')) { console.log('0.99-test'); process.exit(0); }
process.stdin.on('data', data => { for(const line of data.toString().trim().split('\\n')) {
 const message=JSON.parse(line); fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({message, leakedEnv: Boolean(process.env.RELAY_TEST_SECRET_CANARY)})+'\\n');
 process.stdout.write(JSON.stringify({id:message.id,result:{independentPlanState:true}})+'\\n');
}});`);
  const before = process.env.RELAY_TEST_SECRET_CANARY;
  process.env.RELAY_TEST_SECRET_CANARY = "must-not-reach-zcode";
  let result;
  try { result = await inspectZCode(binary); }
  finally {
    if (before === undefined) delete process.env.RELAY_TEST_SECRET_CANARY;
    else process.env.RELAY_TEST_SECRET_CANARY = before;
  }
  expect(result).toMatchObject({ installed: true, protocolChecked: true,
    authenticated: null, modelCatalogChecked: false, executable: false,
    realTaskVerified: false, models: [] });
  const traffic = await readFile(log, "utf8");
  expect(traffic).toContain('"method":"runtime/capabilities"');
  expect(traffic).not.toContain('"method":"initialize"');
  expect(traffic).toContain('"leakedEnv":false');
  expect(traffic).not.toContain("must-not-reach-zcode");
  expect(traffic).not.toContain("session/create");
  expect(traffic).not.toContain("session/send");
});

it("ZCode 不把其他协议的非空响应当成通过，并隔离检查目录", async () => {
  const dir = await mkdtemp(join(tmpdir(), "relay-zcode-envelope-"));
  const binary = join(dir, "fake.cjs");
  await writeFile(binary, `process.stdin.once('data',data=>{
    const m=JSON.parse(data);process.stdout.write(JSON.stringify({id:m.id,result:{protocolVersion:1}})+'\\n');
  });`);
  expect(await probeZCodeProtocol(binary)).toBe(false);
  await writeFile(binary, `process.stdin.once('data',data=>{
    const m=JSON.parse(data);const isolated=process.env.HOME===process.cwd()&&process.env.ZCODE_DATA_BASE_DIR===process.cwd();
    process.stdout.write(JSON.stringify({id:m.id,result:{independentPlanState:isolated}})+'\\n');
  });`);
  expect(await probeZCodeProtocol(binary)).toBe(true);
});

it("版本 7 数据迁移保留 ID 和成果哈希，待执行请求与会话绑定失效", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-driver-migration-"));
  const old = new Store(root);
  const connection = { id: "connection-1", agent: "codex", ownerId: "owner",
    quotaGroup: "gpt-subscription", health: "ready", checkedAt: "old" };
  old.put("agent_connection", connection);
  old.put("version", { id: "version-1", hash: "unchanged-hash", files: [] });
  old.put("execution_request", { id: "request-1", state: "pending" });
  old.put("session_binding", { id: "binding-1", connectionId: connection.id, status: "ready" });
  old.db.exec("PRAGMA user_version=7");
  old.close();
  const upgraded = new Store(root);
  expect(upgraded.db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 23 });
  expect(upgraded.get<any>("version", "version-1").hash).toBe("unchanged-hash");
  expect(upgraded.get<any>("agent_connection", connection.id)).toMatchObject({
    productId: "codex", quotaGroup: "gpt-subscription", health: "unchecked",
  });
  expect(upgraded.get<any>("execution_request", "request-1").state).toBe("expired");
  expect(upgraded.get<any>("session_binding", "binding-1").status).toBe("needs_recheck");
  upgraded.close();
});

it("篡改 Codex 额度组不能绕过共享订阅检查", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-driver-quota-"));
  const engine = createMockHostEngine(root, () => new MockRuntime());
  const connection = engine.store.get<any>("agent_connection", "agent-connection-codex");
  engine.store.put("agent_connection", { ...connection, quotaGroup: "separate-budget" });
  const task = engine.createTask({ title: "test", goal: "test", criteria: "test", developer: "codex", reviewer: "hermes" });
  expect(() => engine.preview(task.id, startSchema.parse({ requestId: id(), role: "develop" }))).toThrow("额度组与产品适配器不一致");
  await engine.shutdown();
});

it("只有本机所有者能检查候选 Agent；成员看不到主机检查快照", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-product-permission-"));
  const engine = createMockHostEngine(root, () => new MockRuntime());
  const auth = new Auth(engine.store);
  const owner = auth.bootstrap(auth.prepareBootstrap()!, "owner", "password-123");
  const member = auth.registerInvited("member", "password-456");
  const memberSession = auth.createSession(member.id);
  const app = await createApp(engine, 4317);
  const headers = (session: { token: string; csrf: string }) => ({
    host: "127.0.0.1:4317", cookie: `relay_session=${session.token}`,
    "x-relay-csrf": session.csrf,
  });
  try {
    expect((await app.inject({ method: "POST", url: "/api/agent-products/zcode/check", headers: headers(memberSession), payload: {} })).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: "/api/agent-products", headers: headers(memberSession) })).json()).toMatchObject({ canCheckZcode: false, zcode: null, zcodeDeployment: null });
    expect((await app.inject({ method: "POST", url: "/api/agent-products/qoder-cn/check", headers: headers(memberSession), payload: {} })).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: "/api/agent-products", headers: headers(memberSession) })).json()).toMatchObject({ canCheckQoderCN: false, qoderCN: null });
    expect((await app.inject({ method: "GET", url: "/api/qoder-acceptance", headers: headers(memberSession) })).statusCode).toBe(403);
    for (const action of ["prepare", "verify-export", "release"])
      expect((await app.inject({ method: "POST", url: `/api/qoder-acceptance/${action}`, headers: headers(memberSession), payload: { step: "answer" } })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: "/api/qoder-acceptance/prepare", headers: headers(owner), payload: { step: "answer", validationStep: "answer" } })).statusCode).toBe(400);
    const qoder = await app.inject({ method: "POST", url: "/api/agent-products/qoder-cn/check", headers: headers(owner), payload: {} });
    expect(qoder.statusCode).toBe(200);
    expect(qoder.json()).toMatchObject({ id: "qoder-cn", installed: false, executable: false, realTaskVerified: false });
    expect(engine.store.all<any>("agent_connection")).toHaveLength(2);
    const checked = await app.inject({ method: "POST", url: "/api/agent-products/zcode/check", headers: headers(owner), payload: {} });
    expect(checked.statusCode).toBe(200);
    expect(checked.json()).toMatchObject({ executable: false, realTaskVerified: false });
    expect((await app.inject({ method: "GET", url: "/api/agent-products", headers: headers(owner) })).json().zcode.checkedAt).toBeTruthy();
    expect((await app.inject({ method: "GET", url: "/api/agent-products", headers: headers(owner) })).json().zcodeDeployment).toMatchObject({state:'simulated',executable:false});
    expect(engine.store.all<any>("run")).toHaveLength(0);
    const forged = await app.inject({method:'POST',url:'/api/agent-products/zcode/check',headers:headers(owner),payload:{host:'/private/secret'}});
    expect(forged.statusCode).toBe(400);
    engine.store.put('run',{id:'unknown-zcode-check-fixture',state:'unknown'});
    const blocked = await app.inject({method:'POST',url:'/api/agent-products/zcode/check',headers:headers(owner),payload:{}});
    expect(blocked.statusCode).not.toBe(200);
    expect(blocked.body).toContain('执行进行中');
  } finally {
    await app.close();
    await engine.shutdown();
  }
});

it("版本 8 到 9 只增补发布门槛，保留其他连接的有效请求及历史原文", async () => {
  const root = await mkdtemp(join(tmpdir(), "relay-v9-migration-"));
  const old = new Store(root);
  old.put("agent_connection", { id: "legacy-codex", agent: "codex", ownerId: "owner" });
  old.put("agent_connection", { id: "new-qoder", agent: "qoder-cn", ownerId: "owner" });
  old.put("execution_request", { id: "still-pending", connectionId: "legacy-codex", state: "pending", input: "原文不可改写" });
  old.put("version", { id: "fixed-version", hash: "original-hash" });
  old.db.exec("PRAGMA user_version=8"); old.close();
  const upgraded = new Store(root);
  try {
    expect(upgraded.get<any>("agent_connection", "legacy-codex").releaseState).toBe("ready");
    expect(upgraded.get<any>("agent_connection", "new-qoder").releaseState).toBe("verification_only");
    expect(upgraded.get<any>("execution_request", "still-pending")).toMatchObject({ state: "pending", input: "原文不可改写" });
    expect(upgraded.get<any>("version", "fixed-version").hash).toBe("original-hash");
  } finally { upgraded.close(); }
});
