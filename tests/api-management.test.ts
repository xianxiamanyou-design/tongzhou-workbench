import { it, expect, afterEach, vi } from "vitest";
import { mkdtemp, readdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Engine } from "../apps/server/src/engine.js";
import { Auth } from "../apps/server/src/auth.js";
import { Collab } from "../apps/server/src/collab.js";
import { Connections } from "../apps/server/src/connections.js";
import { ApiConnections } from "../apps/server/src/api-connections.js";
import { readApiSecret } from "../apps/worker/src/api-secrets.js";
import {
  inspectApiCatalog,
  parseApiModels,
} from "../apps/worker/src/api-catalog.js";
import {
  ApiHttpError,
  type ApiTransport,
} from "../apps/worker/src/api-http.js";
import { createApp } from "../apps/server/src/app.js";
import { id } from "../apps/server/src/store.js";
const secret = "fixture-secret-never-real";
const input = {
  name: "合成连接",
  provider: "compatible",
  protocol: "openai-chat",
  baseUrl: "https://api.example.com/v1",
  apiKey: secret,
  acknowledgeDestination: true,
};
const engines: Engine[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const e of engines.splice(0)) await e.shutdown();
});
async function fixture(
  transport: ApiTransport = async () => ({
    data: [{ id: "model-a", name: "模型甲" }, { id: "model-b" }],
  }),
) {
  const root = await mkdtemp(join(tmpdir(), "relay-api-management-"));
  const engine = new Engine(root, undefined, false);
  engines.push(engine);
  const auth = new Auth(engine.store);
  const owner = auth.bootstrap(
    auth.prepareBootstrap()!,
    "测试人",
    "password-fixture",
  ).user.id;
  const collab = new Collab(engine, auth),
    connections = new Connections(engine, collab),
    manager = new ApiConnections(connections, transport);
  return { root, engine, auth, owner, collab, connections, manager };
}
it("保存前检查只发送目录 GET，不存密钥／连接／任务；检查结果绑定真实配置", async () => {
  const sent: any[] = [];
  const f = await fixture(async (...args) => {
    sent.push(args);
    return { data: [{ id: "model-a" }, { id: "model-b" }] };
  });
  const before = f.engine.store.all("agent_connection").length;
  const r = await f.manager.preview(f.owner, input);
  expect(r.status).toBe("passed");
  expect(r.authentication).toBe("accepted");
  expect(sent[0]).toEqual([`${input.baseUrl}/models`, secret, "openai-chat"]);
  expect(f.engine.store.all("agent_connection")).toHaveLength(before);
  expect(f.engine.store.all("run")).toHaveLength(0);
  expect(await readdir(f.root)).not.toContain("api-secrets");
  await expect(
    f.manager.save(f.owner, {
      ...input,
      apiKey: "different-key",
      checkReceipt: r.receipt,
    }),
  ).rejects.toThrow(/不一致/);
  expect(await readdir(f.root)).not.toContain("api-secrets");
  const requestId = id();
  const payload = {
    ...input,
    clientRequestId: requestId,
    checkReceipt: r.receipt,
    selectedModelIds: ["model-b"],
    defaultModel: "model-b",
  };
  const c = await f.manager.save(f.owner, payload);
  expect(c.health).toBe("ready");
  expect(c.models?.map((m) => m.id)).toEqual(["model-b"]);
  expect(c.defaultModel).toBe("model-b");
  expect(c.apiManagement?.catalog).toHaveLength(2);
  expect((await f.manager.save(f.owner, payload)).id).toBe(c.id);
  expect(f.engine.store.all("agent_connection")).toHaveLength(before + 1);
  expect(sent).toHaveLength(1);
  expect(JSON.stringify(c)).not.toContain(secret);
});
it("编辑保持 ID／密钥／授权；改名不失效调用配置，旧页面不能覆盖", async () => {
  const f = await fixture();
  let c = await f.manager.save(f.owner, input);
  c = await f.manager.check(c);
  const project = f.collab.createProject(f.owner, {
    name: "项目",
    visibility: "shared",
  });
  await f.connections.update(c.id, f.owner, { projectIds: [project.id] });
  const beforeCount = f.engine.store.all("agent_connection").length;
  const edited = {
    ...input,
    apiKey: undefined,
    name: "已更名",
    expectedRevision: c.apiManagement!.revision,
  };
  const next = await f.manager.save(f.owner, edited, c.id);
  expect(next.id).toBe(c.id);
  expect(next.projectIds).toEqual([project.id]);
  expect(next.configVersion).toBe(c.configVersion);
  expect(next.health).toBe("ready");
  expect(next.api!.credentialRef).toBe(c.api!.credentialRef);
  expect(await readApiSecret(f.root, next.api!.credentialRef)).toBe(secret);
  expect(f.engine.store.all("agent_connection")).toHaveLength(beforeCount);
  await expect(f.manager.save(f.owner, edited, c.id)).rejects.toThrow(
    /其他页面/,
  );
  await expect(
    f.manager.save(
      f.owner,
      {
        ...edited,
        expectedRevision: next.apiManagement!.revision,
        baseUrl: "https://other.example.com/v1",
      },
      c.id,
    ),
  ).rejects.toThrow(/重新填写/);
});
it("更换 Key、默认模型与选择列表属于各自连接，修改不会串到另一连接", async () => {
  const f = await fixture();
  let a = await f.manager.save(f.owner, input);
  a = await f.manager.check(a);
  let b = await f.manager.save(f.owner, { ...input, name: "另一连接" });
  b = await f.manager.check(b);
  const payload = {
    ...input,
    apiKey: undefined,
    selectedModelIds: ["model-b"],
    defaultModel: "model-b",
    expectedRevision: a.apiManagement!.revision,
  };
  const changed = await f.manager.save(f.owner, payload, a.id);
  expect(changed.configVersion).toBe(a.configVersion! + 1);
  expect(changed.models?.map((m) => m.id)).toEqual(["model-b"]);
  expect(f.connections.get(b.id, f.owner).models).toHaveLength(2);
  const latest = await f.manager.check(changed);
  expect(latest.models?.map((m) => m.id)).toEqual(["model-b"]);
  const changedKey = await f.manager.save(
    f.owner,
    {
      ...input,
      apiKey: "replacement-fixture",
      expectedRevision: latest.apiManagement!.revision,
    },
    a.id,
  );
  expect(changedKey.health).toBe("unchecked");
  expect(changedKey.models).toHaveLength(0);
});
it("编辑弹窗的项目授权由服务器核验；撤权后旧请求失效，外部私有项目不能被授权", async () => {
  const f = await fixture();
  let c = await f.manager.save(f.owner, input);
  c = await f.manager.check(c);
  const p = f.collab.createProject(f.owner, { name: "共享项目" });
  c = await f.manager.save(f.owner, { ...input, apiKey: undefined, projectIds: [p.id], expectedRevision: c.apiManagement!.revision }, c.id);
  expect(c.projectIds).toEqual([p.id]);
  const r = f.engine.store.put("execution_request", { id: id(), connectionId: c.id, projectId: p.id, state: "pending" });
  c = await f.manager.save(f.owner, { ...input, apiKey: undefined, projectIds: [], expectedRevision: c.apiManagement!.revision }, c.id);
  expect(c.projectIds).toEqual([]);
  expect(f.engine.store.get<any>("execution_request", r.id).state).toBe("expired");
  const member = f.auth.registerInvited("队友", "test-password");
  const privateProject = f.collab.createProject(member.id, { name: "队友私有", visibility: "private" });
  await expect(f.manager.save(f.owner, { ...input, apiKey: undefined, projectIds: [privateProject.id], expectedRevision: c.apiManagement!.revision }, c.id)).rejects.toThrow();
  expect(f.connections.get(c.id, f.owner).projectIds).toEqual([]);
  expect(f.engine.store.all("run")).toHaveLength(0);
});
it("401 与没有目录接口分开，不回显错误正文或把手工 ID 当认证成功", async () => {
  for (const [status, category] of [
    [401, "authentication"],
    [403, "permission"],
    [402, "balance"],
    [429, "rate_limit"],
    [404, "endpoint"],
  ] as const) {
    const r = await inspectApiCatalog(
      input.baseUrl,
      input.protocol,
      secret,
      async () => {
        throw new ApiHttpError(status);
      },
    );
    expect(r.category).toBe(category);
    expect(r.status).toBe(status === 404 ? "limited" : "failed");
    expect(r.authentication).not.toBe("accepted");
  }
  const r = await inspectApiCatalog(
    input.baseUrl,
    input.protocol,
    secret,
    async () => {
      throw Error(`oops ${secret}`);
    },
  );
  expect(JSON.stringify(r)).not.toContain(secret);
  const f = await fixture(async () => {
    throw new ApiHttpError(401);
  });
  const c = await f.manager.save(f.owner, input),
    checked = await f.manager.check(c);
  expect(checked.health).toBe("unavailable");
  expect(checked.apiManagement?.lastCheck?.category).toBe("authentication");
});
it("越权检查与修改、归档、伪造检查回执及旧回执都被拒绝", async () => {
  const f = await fixture(),
    c = await f.manager.save(f.owner, input);
  const p = f.collab.createProject(f.owner, {
    name: "共享",
    visibility: "shared",
  });
  const member = f.collab.acceptInvite(
    f.collab.createInvite(p.id, f.owner).token,
    undefined,
    "成员",
    "test-password",
  ).user.id;
  const edit = {
    ...input,
    apiKey: undefined,
    expectedRevision: c.apiManagement!.revision,
  };
  await expect(f.manager.preview(member, edit, c.id)).rejects.toThrow(/无权/);
  await expect(f.manager.save(member, edit, c.id)).rejects.toThrow(/无权/);
  const r = await f.manager.preview(f.owner, edit, c.id);
  await expect(
    f.manager.save(member, { ...input, checkReceipt: r.receipt }),
  ).rejects.toThrow(/过期|不一致/);
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 700000);
  await expect(
    f.manager.save(f.owner, { ...edit, checkReceipt: r.receipt }, c.id),
  ).rejects.toThrow(/过期/);
  await f.connections.update(c.id, f.owner, { state: "disabled" });
  await f.connections.update(c.id, f.owner, { state: "archived" });
  await expect(f.manager.preview(f.owner, edit, c.id)).rejects.toThrow(/归档/);
});
it("默认模型下架不静默换模型；刷新失败保留旧目录但不可用", async () => {
  let data: any = { data: [{ id: "model-a" }, { id: "model-b" }] };
  const f = await fixture(async () => {
    if (data instanceof Error) throw data;
    return data;
  });
  let c = await f.manager.save(f.owner, input);
  c = await f.manager.check(c);
  expect(c.defaultModel).toBe("model-a");
  data = { data: [{ id: "model-b" }] };
  c = await f.manager.check(c);
  expect(c.defaultModel).toBeUndefined();
  c = await f.manager.check(c);
  expect(c.defaultModel).toBeUndefined();
  data = new ApiHttpError(503);
  c = await f.manager.check(c);
  expect(c.health).toBe("unavailable");
  expect(c.models?.map((m) => m.id)).toEqual(["model-b"]);
});
it("服务商展示名称与机器 ID 分离，目录不静默截断且不宣称推理档位已适配", () => {
  expect(
    parseApiModels(
      {
        data: [
          { id: "a", name: "名称", effort: { supported_levels: ["high"] } },
          { id: "a" },
        ],
      },
      secret,
    ),
  ).toHaveLength(1);
  expect(
    parseApiModels(
      { data: [{ id: "a", display_name: "展示名称" }] },
      secret,
    )[0],
  ).toEqual({ id: "a", name: "展示名称" });
  expect(() =>
    parseApiModels(
      { data: Array.from({ length: 5001 }, (_, i) => ({ id: `m${i}` })) },
      secret,
    ),
  ).toThrow(/不自动截断/);
});
it("检查期间重复操作被限流，接口保持登录／CSRF 限制", async () => {
  let release!: () => void;
  const f = await fixture(async () => {
    await new Promise<void>((r) => (release = r));
    return { data: [{ id: "a" }] };
  });
  const pending = f.manager.preview(f.owner, input);
  await expect(f.manager.preview(f.owner, input)).rejects.toThrow(/频繁/);
  release();
  await pending;
  const app = await createApp(f.engine);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/model-api/check",
        headers: { host: "127.0.0.1:4317" },
        payload: input,
      })
    ).statusCode,
  ).toBe(401);
  const login = f.auth.login("测试人", "password-fixture");
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/model-api/check",
        headers: {
          host: "127.0.0.1:4317",
          cookie: `relay_session=${login.token}`,
        },
        payload: input,
      })
    ).statusCode,
  ).toBe(403);
  await app.close();
});
