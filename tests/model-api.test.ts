import { assertFixturePrivate } from './private-storage-fixture.js';
import { describe, it, expect } from "vitest";
import { mkdtemp, readFile, readdir, symlink, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ModelApiRuntime, apiModels } from "../apps/worker/src/model-api.js";
import {
  saveApiSecret,
  readApiSecret,
} from "../apps/worker/src/api-secrets.js";
import {
  normalizeApiUrl,
  publicAddress,
  requestApi,
  ApiHttpError,
  type ApiTransport,
} from "../apps/worker/src/api-http.js";
import type {
  ApiProtocol,
  ModelApiConfig,
} from "../packages/contracts/src/index.js";
import type { RuntimeContext } from "../apps/worker/src/connectors.js";
import { Engine } from "../apps/server/src/engine.js";
import { Auth } from "../apps/server/src/auth.js";
import { Collab } from "../apps/server/src/collab.js";
import { Connections } from "../apps/server/src/connections.js";
import { ApiConnections } from "../apps/server/src/api-connections.js";
import { id, Store } from "../apps/server/src/store.js";
import { backup, restore } from "../scripts/backup.js";
import { example, fileHash } from "../apps/server/src/files.js";
import { Comparisons } from "../apps/server/src/comparisons.js";
import { MockRuntime } from "../apps/worker/src/mock.js";
import { mockHostPlatform } from './mock-host-engine.js';
import { expectPlatformCodeTest } from './platform-code-test.js';
const testKey = "synthetic-api-key-not-a-real-secret";
// Windows performs real PowerShell/NTFS ACL checks for each synthetic secret
// access. Allow bounded completion instead of the default one-second poll;
// neither platform authorization nor production request limits change here.
const apiTerminalTimeout = process.platform === 'win32' ? 30000 : 15000;
const apiFlowTimeout = process.platform === 'win32' ? 60000 : 20000;
async function config(protocol: ApiProtocol = "openai-chat") {
  const root = await mkdtemp(join(tmpdir(), "relay-api-test-"));
  const credentialRef = await saveApiSecret(root, testKey);
  return {
    root,
    config: {
      provider: "compatible",
      protocol,
      baseUrl: "https://api.example.com/v1",
      credentialRef,
      maxRounds: 3,
      maxOutputTokens: 1024,
      manualModels: [],
    } as ModelApiConfig,
  };
}
function context(patch: Partial<RuntimeContext> = {}) {
  const events: { kind: string; text: string }[] = [],
    tools: any[] = [],
    models: any[] = [];
  const ctx: RuntimeContext = {
    cwd: "unused",
    model: "fixture-model",
    role: "develop",
    taskKind: "document",
    input: "仅写 document.md",
    event: (kind, text) => {
      events.push({ kind, text });
    },
    session: (...v) => {
      models.push(v);
    },
    tool: async (args) => {
      tools.push(args);
      return { saved: true };
    },
    ...patch,
  };
  return { ctx, events, tools, models };
}
function reply(protocol: ApiProtocol, call?: any) {
  const args = { action: "write", path: "document.md", content: "# 合成文稿" };
  if (protocol === "openai-chat")
    return {
      model: "reported-model",
      usage: { prompt_tokens: 5, completion_tokens: 3 },
      choices: [
        {
          finish_reason: call ? "tool_calls" : "stop",
          message: {
            role: "assistant",
            content: call ? "先写入" : "已完成",
            reasoning_content: "fixture reasoning only",
            ...(call
              ? {
                  tool_calls: [
                    {
                      id: call.id ?? "call1",
                      type: "function",
                      function: {
                        name: call.name ?? "workbench_tool",
                        arguments: JSON.stringify(call.args ?? args),
                      },
                    },
                  ],
                }
              : {}),
          },
        },
      ],
    };
  if (protocol === "openai-responses")
    return {
      status: "completed",
      model: "reported-model",
      usage: { input_tokens: 5, output_tokens: 3 },
      output: call
        ? [
            {
              type: "reasoning",
              id: "reasoning-fixture",
              summary: [],
              encrypted_content: "opaque-fixture",
            },
            {
              type: "function_call",
              call_id: call.id ?? "call1",
              name: "workbench_tool",
              arguments: JSON.stringify(call.args ?? args),
            },
          ]
        : [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "已完成" }],
            },
          ],
    };
  return {
    model: "reported-model",
    usage: { input_tokens: 5, output_tokens: 3 },
    stop_reason: call ? "tool_use" : "end_turn",
    content: call
      ? [
          {
            type: "tool_use",
            id: call.id ?? "call1",
            name: "workbench_tool",
            input: call.args ?? args,
          },
        ]
      : [{ type: "text", text: "已完成" }],
  };
}
describe("模型 API 受控执行", () => {
  for (const protocol of [
    "openai-chat",
    "openai-responses",
    "anthropic-messages",
  ] as const) {
    it(`${protocol} 真实协议形状的合成工具往返、模型与用量证据`, async () => {
      const f = await config(protocol),
        t = context(),
        bodies: any[] = [],
        urls: string[] = [];
      const transport: ApiTransport = async (url, key, _protocol, body) => {
        expect(key).toBe(testKey);
        bodies.push(body);
        urls.push(url);
        return reply(protocol, bodies.length === 1 ? {} : undefined);
      };
      const rt = new ModelApiRuntime(f.config, f.root, transport);
      expect(await rt.start(t.ctx)).toMatchObject({ stopped: false });
      expect(t.tools).toEqual([
        { action: "write", path: "document.md", content: "# 合成文稿" },
      ]);
      expect(bodies).toHaveLength(2);
      expect(urls.every((u) => u.startsWith(f.config.baseUrl))).toBe(true);
      expect(t.models.at(-1)[2]).toBe("reported-model");
      expect(
        JSON.parse(
          t.events.filter((e) => e.kind === "usage_evidence").at(-1)!.text,
        ).totalTokens,
      ).toBe(16);
      expect(JSON.stringify(t.events)).not.toContain("fixture reasoning");
      expect(JSON.stringify(bodies)).not.toContain(testKey);
      if (protocol === "openai-chat")
        expect(bodies[1].messages[2].reasoning_content).toBe(
          "fixture reasoning only",
        );
      if (protocol === "openai-responses") {
        expect(bodies[1].store).toBe(false);
        expect(bodies[1].input).toContainEqual({
          type: "reasoning",
          id: "reasoning-fixture",
          summary: [],
          encrypted_content: "opaque-fixture",
        });
        expect(JSON.stringify(t.events)).not.toContain("opaque-fixture");
      }
    });
  }
  it("问答不提供工具，计划和审阅拒绝写入", async () => {
    for (const mode of ["answer", "plan", "review"] as const) {
      const f = await config(),
        t = context({
          role: mode,
          taskKind: mode === "answer" ? "discussion" : "code",
        });
      let sent: any;
      const rt = new ModelApiRuntime(
        f.config,
        f.root,
        async (_u, _k, _p, b) => {
          sent = b;
          return reply("openai-chat", {});
        },
      );
      await expect(rt.start(t.ctx)).rejects.toThrow(/不允许|禁止/);
      expect(t.tools).toHaveLength(0);
      if (mode === "answer") expect(sent.tools).toBeUndefined();
    }
  });
  it("拒绝未知工具、重复调用及无效结束，不自动重试", async () => {
    const f = await config();
    for (const result of [
      reply("openai-chat", { name: "shell" }),
      {
        choices: [
          {
            finish_reason: "length",
            message: { role: "assistant", content: "partial" },
          },
        ],
      },
    ]) {
      let calls = 0;
      const t = context();
      await expect(
        new ModelApiRuntime(f.config, f.root, async () => {
          calls++;
          return result;
        }).start(t.ctx),
      ).rejects.toThrow();
      expect(calls).toBe(1);
      expect(t.tools).toHaveLength(0);
    }
    const t = context();
    await expect(
      new ModelApiRuntime(f.config, f.root, async () =>
        reply("openai-chat", {}),
      ).start(t.ctx),
    ).rejects.toThrow(/重复/);
    expect(t.tools).toHaveLength(1);
  });
  it("达到轮数、实际模型变化或参数未知时不追加调用", async () => {
    const f = await config(),
      t = context();
    let calls = 0;
    await expect(
      new ModelApiRuntime({ ...f.config, maxRounds: 1 }, f.root, async () => {
        calls++;
        return reply("openai-chat", {});
      }).start(t.ctx),
    ).rejects.toThrow(/轮数上限/);
    expect(calls).toBe(1);
    calls = 0;
    await expect(
      new ModelApiRuntime(f.config, f.root, async () => ({
        ...reply("openai-chat", calls++ ? undefined : {}),
        model: String(calls),
      })).start(context().ctx),
    ).rejects.toThrow(/改变实际/);
    await expect(
      new ModelApiRuntime(f.config, f.root, async () => {
        throw Error("不应调用");
      }).start(context({ effort: "high" }).ctx),
    ).rejects.toThrow(/思考强度/);
  });
  it("连接中断或取消保留待核实，HTTP 错误不被当作成功", async () => {
    const f = await config();
    await expect(
      new ModelApiRuntime(f.config, f.root, async () => {
        throw Error("socket failed secret");
      }).start(context().ctx),
    ).rejects.toMatchObject({
      name: "Error",
      message: expect.stringContaining("需核实"),
    });
    let entered!: () => void;
    const ready = new Promise<void>((r) => (entered = r));
    const rt = new ModelApiRuntime(
      f.config,
      f.root,
      async (_u, _k, _p, _b, signal) => {
        entered();
        return new Promise((_, reject) =>
          signal!.addEventListener("abort", () => reject(Error("abort"))),
        );
      },
    );
    const result = rt.start(context().ctx);
    const check = expect(result).rejects.toThrow(/需核实/);
    await ready;
    await expect(rt.cancel()).rejects.toThrow(/无法核实/);
    await check;
    await expect(
      new ModelApiRuntime(f.config, f.root, async () => {
        throw new ApiHttpError(401);
      }).start(context().ctx),
    ).rejects.toThrow(/认证/);
  });
  it("发送前被地址策略拒绝时明确未发送，不误报外部状态待核实", async () => {
    const f = await config(),
      t = context();
    const rt = new ModelApiRuntime(
      { ...f.config, baseUrl: "https://127.0.0.1" },
      f.root,
    );
    await expect(rt.start(t.ctx)).rejects.toThrow(/未发送.*公开 HTTPS/);
    expect(t.tools).toHaveLength(0);
  });
  it("模型回传的 Key 不进入输出，模型目录保持来源且不推断思考档位", async () => {
    const f = await config(),
      t = context();
    const r = reply("openai-chat");
    r.choices![0].message.content = testKey;
    await expect(
      new ModelApiRuntime(f.config, f.root, async () => r).start(t.ctx),
    ).rejects.toThrow(/凭据内容/);
    expect(JSON.stringify(t.events)).not.toContain(testKey);
    expect(
      await apiModels(f.config, f.root, async () => ({
        data: [{ id: "vendor/model" }, { id: "bad\nvalue" }],
      })),
    ).toEqual([{ id: "vendor/model", name: "vendor/model" }]);
  });
});
describe("地址与密钥保护", () => {
  it("公开 HTTPS 校验拒绝内网、混淆 IP、非标准端口、凭据和完整调用路径", async () => {
    for (const u of [
      "http://api.example.com",
      "https://user:pass@api.example.com",
      "https://127.1",
      "https://2130706433",
      "https://[::ffff:127.0.0.1]",
      "https://10.0.0.2",
      "https://metadata.internal",
      "https://api.example.com:3000",
      "https://api.example.com/v1?key=secret",
      "https://api.example.com/v1/chat/completions",
    ])
      expect(() => normalizeApiUrl(u)).toThrow();
    for (const a of [
      "100.100.100.200",
      "169.254.169.254",
      "::1",
      "::ffff:8.8.8.8",
      "fe80::1",
      "2002:7f00:1::",
      "2001:db8::1",
    ])
      expect(publicAddress(a)).toBe(false);
    expect(publicAddress("8.8.8.8")).toBe(true);
    expect(publicAddress("2606:4700:4700::1111")).toBe(true);
    expect(normalizeApiUrl("https://api.example.com/v1/")).toBe(
      "https://api.example.com/v1",
    );
    await expect(
      requestApi("https://127.0.0.1/models", testKey, "openai-chat"),
    ).rejects.toThrow();
  });
  it("加密文件不含明文、权限受限、阻止链接与伪造引用", async () => {
    const f = await config(),
      files = await readdir(join(f.root, "api-secrets"));
    expect(await readApiSecret(f.root, f.config.credentialRef)).toBe(testKey);
    for (const file of files) {
      expect(
        (await readFile(join(f.root, "api-secrets", file))).includes(
          Buffer.from(testKey),
        ),
      ).toBe(false);
      expect(() => assertFixturePrivate(join(f.root, "api-secrets", file))).not.toThrow();
    }
    await expect(
      readApiSecret(f.root, "../data/workbench.sqlite"),
    ).rejects.toThrow();
    const other = await mkdtemp(join(tmpdir(), "relay-api-link-"));
    await symlink(join(f.root, "api-secrets"), join(other, "api-secrets"));
    await expect(saveApiSecret(other, testKey)).rejects.toThrow(/权限/);
  });
});
describe("API 连接复用任务、成果和权限", () => {
  it("API 在 Todo 副本通过受控工具改代码与实际测试，撤权后工具被拒绝", async () => {
    const root = await mkdtemp(join(tmpdir(), "relay-api-code-")),
      baseline = fileHash(example);
    const source = example.find((f) => f.path === "src/todo.mjs")!;
    const replacement =
      'export function listTodos(todos, status = "all") { if (!["all", "completed", "pending"].includes(status)) throw new Error("Invalid status"); return todos.filter(t => status === "all" || t.completed === (status === "completed")); }';
    let calls = 0,
      revoke: (() => void) | undefined;
    const transport: ApiTransport = async () => {
      const n = calls++;
      if (n === 0)
        return reply("openai-chat", {
          id: "read",
          args: { action: "read", path: source.path },
        });
      if (n === 1) {
        revoke?.();
        return reply("openai-chat", {
          id: "write",
          args: {
            action: "write",
            path: source.path,
            content: source.content.replace(
              "export function listTodos(todos) { return [...todos]; }",
              replacement,
            ),
          },
        });
      }
      if (n === 2)
        return reply("openai-chat", { id: "test", args: { action: "test" } });
      return reply("openai-chat");
    };
    const engine = new Engine(
      root,
      (_a, c) => new ModelApiRuntime(c!.api!, root, transport),
      false,
    );
    try {
    const auth = new Auth(engine.store),
      owner = auth.bootstrap(
        auth.prepareBootstrap()!,
        "代码用户",
        "test-password",
      ).user.id;
    const collab = new Collab(engine, auth),
      connections = new Connections(engine, collab),
      manager = new ApiConnections(connections, transport);
    const p = collab.createProject(owner, {
      name: "API 代码",
      visibility: "shared",
    });
    let c = await manager.save(owner, {
      name: "测试 API",
      provider: "compatible",
      protocol: "openai-chat",
      baseUrl: "https://api.example.com/v1",
      apiKey: testKey,
      manualModels: ["fixture-model"],
      maxRounds: 6,
      acknowledgeDestination: true,
    });
    c = await manager.check(c);
    await connections.update(c.id, owner, { projectIds: [p.id] });
    const make = () =>
      engine.createTask(
        {
          title: "状态筛选",
          goal: "增加筛选",
          criteria: "保留行为",
          kind: "code",
          developer: "model-api",
          reviewer: "model-api",
          developerConnectionId: c.id,
          reviewerConnectionId: c.id,
        },
        p.id,
        owner,
      );
    const task = make(),
      r = collab.createRequest(task.id, owner, {
        requestId: id(),
        role: "develop",
        connectionId: c.id,
        model: "fixture-model",
        allowTests: true,
        useSkill: false,
      });
    collab.confirmRequest(r.id, owner);
    await expect.poll(() => engine.active, { timeout: apiTerminalTimeout }).toBeUndefined();
    const d = engine.detail(task.id);
    expect(d.runs[0].state).toBe("succeeded");
    expectPlatformCodeTest(d.versions[0].test, 'passed', d.versions[0].hash);
    expect(d.versions[0].diff).toContain("completed");
    expect(fileHash(example)).toBe(baseline);
    calls = 0;
    revoke = () => {
      const latest = engine.store.get<any>("agent_connection", c.id);
      engine.store.put("agent_connection", { ...latest, state: "disabled" });
    };
    const task2 = make(),
      r2 = collab.createRequest(task2.id, owner, {
        requestId: id(),
        role: "develop",
        connectionId: c.id,
        model: "fixture-model",
        allowTests: true,
        useSkill: false,
      });
    collab.confirmRequest(r2.id, owner);
    await expect.poll(() => engine.active, { timeout: apiTerminalTimeout }).toBeUndefined();
    expect(engine.detail(task2.id).runs[0].state).not.toBe("succeeded");
    expect(engine.detail(task2.id).versions).toHaveLength(0);
    expect(calls).toBe(2);
    } finally { await engine.shutdown(); }
  }, apiFlowTimeout);
  it("不同所有者的 API 顺序完成 A/B、第三副本整合，再交给原生模拟入口只读审阅与导出", async () => {
    const root = await mkdtemp(join(tmpdir(), "relay-api-comparison-"));
    const sent: { url: string; body: any }[] = [];
    const starts: { cwd: string; input: string; initial: string }[] = [];
    const transport: ApiTransport = async (url, key, protocol, body: any) => {
      const branch = url.includes("a.example.com") ? "A" : "B";
      expect(key).toBe(`${testKey}-${branch}`);
      expect(body.model).toBe(`fixture-${branch}`);
      expect(protocol).toBe("openai-chat");
      sent.push({ url, body });
      const first = !body.messages.some((m: any) => m.role === "assistant");
      const integrating = JSON.stringify(body).includes("整合要求");
      if (first && !integrating) {
        expect(JSON.stringify(body)).not.toContain("A独有成果");
        expect(JSON.stringify(body)).not.toContain("B独有成果");
      }
      return reply(
        "openai-chat",
        first
          ? {
              args: {
                action: "write",
                path: "document.md",
                content: integrating
                  ? "# 整合成果\nA与B共同优点"
                  : `# ${branch}独有成果`,
              },
            }
          : undefined,
      );
    };
    const engine = new Engine(
      root,
      (agent, c) => {
        const rt =
          agent === "model-api"
            ? new ModelApiRuntime(c!.api!, root, transport)
            : new MockRuntime();
        const start = rt.start.bind(rt);
        rt.start = async (ctx) => {
          starts.push({
            cwd: ctx.cwd,
            input: ctx.input,
            initial: await readFile(join(ctx.cwd, "document.md"), "utf8"),
          });
          if (ctx.role === "review") {
            expect(
              (await ctx.tool({ action: "read", path: "document.md" })).content,
            ).toContain("A与B共同优点");
            await expect(
              ctx.tool({
                action: "write",
                path: "document.md",
                content: "禁止写入",
              }),
            ).rejects.toThrow();
          }
          return start(ctx);
        };
        return rt;
      },
      false,
      "local",
      // Both the API transport and the native reviewer above are injected
      // synthetic providers; this is a Mock coordinator, not Windows admission.
      mockHostPlatform,
    );
    // All providers above are synthetic. Do not launch a native quota/CLI query.
    engine.beforeExecution = async () => {};
    try {
      const auth = new Auth(engine.store);
      const owner = auth.bootstrap(
        auth.prepareBootstrap()!,
        "API负责人",
        "test-password",
      ).user.id;
      const collab = new Collab(engine, auth),
        connections = new Connections(engine, collab);
      const manager = new ApiConnections(connections, transport),
        comparisons = new Comparisons(engine, collab);
      const project = collab.createProject(owner, {
        name: "多 API 合成协作",
        visibility: "shared",
      });
      const member = collab.acceptInvite(
        collab.createInvite(project.id, owner).token,
        undefined,
        "API队友",
        "test-password",
      ).user.id;
      const connect = async (branch: string, actor: string) => {
        let c = await manager.save(actor, {
          name: `${branch}服务`,
          provider: "compatible",
          protocol: "openai-chat",
          baseUrl: `https://${branch.toLowerCase()}.example.com/v1`,
          apiKey: `${testKey}-${branch}`,
          manualModels: [`fixture-${branch}`],
          acknowledgeDestination: true,
        });
        c = await manager.check(c);
        await connections.update(c.id, actor, { projectIds: [project.id] });
        return { connectionId: c.id, model: `fixture-${branch}` };
      };
      const a = await connect("A", owner),
        b = await connect("B", member);
      const comparison = await comparisons.create(project.id, owner, {
        requestId: id(),
        title: "两份独立文稿",
        goal: "写协作说明",
        criteria: "非空且来源清楚",
        kind: "document",
        a,
        b,
        useSkill: false,
      });
      const [taskA, taskB] = comparison.branchIds;
      const request = (task: string, extra: any = {}) =>
        collab.createRequest(task, owner, {
          requestId: id(),
          role: "develop",
          useSkill: false,
          ...extra,
        });
      const ra = request(taskA),
        rb = request(taskB);
      expect(ra.input).toContain(comparison.inputHash);
      expect(rb.input).toContain(comparison.inputHash);
      expect(ra.ownerId).toBe(owner);
      expect(rb.ownerId).toBe(member);
      expect(ra.quotaGroup).not.toBe(rb.quotaGroup);
      expect(sent).toHaveLength(0);
      expect(() => collab.confirmRequest(rb.id, owner)).toThrow();
      const runA = collab.confirmRequest(ra.id, owner);
      expect(() => collab.confirmRequest(rb.id, member)).toThrow();
      await expect.poll(() => engine.active, { timeout: apiTerminalTimeout }).toBeUndefined();
      const runB = collab.confirmRequest(rb.id, member);
      await expect.poll(() => engine.active, { timeout: apiTerminalTimeout }).toBeUndefined();
      expect(collab.confirmRequest(rb.id, member).id).toBe(runB.id);
      const av = engine.detail(taskA).versions[0],
        bv = engine.detail(taskB).versions[0];
      expect(av.files[0].content).toBe("# A独有成果");
      expect(bv.files[0].content).toBe("# B独有成果");
      expect(runA.connectionId).toBe(a.connectionId);
      expect(runB.connectionId).toBe(b.connectionId);
      expect(starts.slice(0, 2).map((s) => s.initial)).toEqual(["", ""]);
      const integration = await comparisons.integrate(comparison.id, owner, {
        requestId: id(),
        baselineVersionId: av.id,
        referenceVersionIds: [bv.id],
        instructions: "保留两份优点",
        connection: a,
      });
      expect(sent).toHaveLength(4); // Creating an integration never sends a request.
      const ri = request(integration.id);
      expect(ri.input).toContain(bv.id);
      expect(ri.input).toContain(bv.hash);
      collab.confirmRequest(ri.id, owner);
      await expect.poll(() => engine.active, { timeout: apiTerminalTimeout }).toBeUndefined();
      const iv = engine.detail(integration.id).versions[0];
      expect(iv.files[0].content).toContain("A与B共同优点");
      expect(starts[2].initial).toBe(av.files[0].content);
      expect(new Set(starts.map((s) => s.cwd)).size).toBe(3);
      const native = engine.store.get<any>(
        "agent_connection",
        "agent-connection-codex",
      );
      engine.store.put("agent_connection", {
        ...native,
        health: "ready",
        projectIds: [project.id],
        models: [{ id: "simulated-native", name: "测试原生模型" }],
        defaultModel: "simulated-native",
        info: { ...engine.agentInfo("codex"), protocol: true, available: true },
      });
      const review = request(integration.id, {
        role: "review",
        versionId: iv.id,
        connectionId: native.id,
        model: "simulated-native",
      });
      collab.confirmRequest(review.id, owner);
      await expect.poll(() => engine.active, { timeout: apiTerminalTimeout }).toBeUndefined();
      expect(starts[3].input).toContain(iv.id);
      expect(starts[3].input).toContain(iv.hash);
      expect(engine.detail(integration.id).reviews[0].versionId).toBe(iv.id);
      for (const v of [av, bv, iv])
        expect(
          await readFile(join(root, "artifacts", v.id, "document.md"), "utf8"),
        ).toBe(v.files[0].content);
      comparisons.adopt(comparison.id, owner, {
        versionId: iv.id,
        expectedRevision: 0,
      });
      const exported = await engine.export(integration.id);
      const summary = await readFile(
        join(exported.path, "delivery/summary.md"),
        "utf8",
      );
      expect(summary).toContain("https://a.example.com/v1");
      expect(summary).not.toContain(testKey);
      expect(integration.sourceVersionIds).toEqual([av.id, bv.id]);
      expect(
        engine.store.all<any>("run").every((r) => r.state === "succeeded"),
      ).toBe(true);
      expect(engine.store.all("run")).toHaveLength(4);
      expect(sent).toHaveLength(6);
      expect(
        JSON.stringify(engine.store.all("execution_request")),
      ).not.toContain(testKey);
    } finally {
      await engine.shutdown();
    }
  }, apiFlowTimeout);
  it("两连接准确绑定；文稿开发、审阅、导出和无 Key 恢复；旧配置不能执行", async () => {
    const root = await mkdtemp(join(tmpdir(), "relay-api-flow-"));
    let calls = 0;
    const transport: ApiTransport = async (_u, _k, _p, body: any) => {
      calls++;
      const n = body.messages.filter((m: any) => m.role === "assistant").length;
      return reply(
        "openai-chat",
        body.tools &&
          body.tools[0].function.parameters.properties.action.enum.includes(
            "write",
          ) &&
          n === 0
          ? {}
          : undefined,
      );
    };
    const engine = new Engine(
      root,
      (_a, c) => new ModelApiRuntime(c!.api!, root, transport),
      false,
    );
    let engineStopped = false;
    try {
    const auth = new Auth(engine.store),
      owner = auth.bootstrap(
        auth.prepareBootstrap()!,
        "API用户",
        "test-password",
      ).user.id;
    const collab = new Collab(engine, auth),
      connections = new Connections(engine, collab),
      manager = new ApiConnections(connections, transport);
    const project = collab.createProject(owner, {
      name: "合成 API 工程",
      visibility: "shared",
    });
    const member = collab.acceptInvite(
      collab.createInvite(project.id, owner).token,
      undefined,
      "成员",
      "test-password",
    ).user.id;
    const input = {
      name: "测试 API",
      provider: "compatible",
      protocol: "openai-chat",
      baseUrl: "https://api.example.com/v1",
      apiKey: testKey,
      manualModels: ["fixture-model"],
      acknowledgeDestination: true,
    };
    let c = await manager.save(owner, input);
    expect(c.projectIds).toEqual([]);
    c = await manager.check(c);
    expect(c.api?.catalogSource).toBe("manual");
    expect(calls).toBe(0);
    await connections.update(c.id, owner, { projectIds: [project.id] });
    const second = await manager.save(owner, { ...input, name: "另一 API" });
    expect(second.id).not.toBe(c.id);
    await expect(manager.save(member, input, c.id)).rejects.toThrow(/无权/);
    expect(connections.list(member, project.id)[0]).not.toHaveProperty("api");
    const task = engine.createTask(
      {
        title: "API 协作",
        goal: "写项目说明",
        criteria: "非空文稿",
        kind: "document",
        developer: "model-api",
        reviewer: "model-api",
        developerConnectionId: c.id,
        reviewerConnectionId: c.id,
      },
      project.id,
      owner,
    );
    const request = collab.createRequest(task.id, member, {
      requestId: id(),
      role: "develop",
      connectionId: c.id,
      model: "fixture-model",
      useSkill: false,
    });
    expect(request.apiDestination?.baseUrl).toBe(input.baseUrl);
    expect(calls).toBe(0);
    expect(() => collab.confirmRequest(request.id, member)).toThrow();
    const run = collab.confirmRequest(request.id, owner);
    await expect.poll(() => engine.active, { timeout: apiTerminalTimeout }).toBeUndefined();
    expect(engine.store.get<any>("run", run.id).state).toBe("succeeded");
    expect(collab.confirmRequest(request.id, owner).id).toBe(run.id);
    expect(calls).toBe(2);
    const v = engine.detail(task.id).versions[0];
    expect(v.files[0].content).toBe("# 合成文稿");
    const review = collab.createRequest(task.id, owner, {
      requestId: id(),
      role: "review",
      connectionId: c.id,
      model: "fixture-model",
      versionId: v.id,
      useSkill: false,
    });
    collab.confirmRequest(review.id, owner);
    await expect.poll(() => engine.active, { timeout: apiTerminalTimeout }).toBeUndefined();
    expect(engine.detail(task.id).reviews[0].versionId).toBe(v.id);
    engine.adopt(task.id, v.id, owner, null);
    const exported = await engine.export(task.id);
    const summary = await readFile(
      join(exported.path, "delivery/summary.md"),
      "utf8",
    );
    expect(summary).toContain(input.baseUrl);
    expect(summary).not.toContain(testKey);
    const pending = collab.createRequest(task.id, owner, {
      requestId: id(),
      role: "revise",
      connectionId: c.id,
      model: "fixture-model",
      versionId: v.id,
      useSkill: false,
    });
    await manager.save(owner, { ...input, name: "已更新", expectedRevision: (c as any).apiManagement.revision }, c.id);
    expect(() => collab.confirmRequest(pending.id, owner)).toThrow();
    expect(
      JSON.stringify(engine.store.all<any>("agent_connection")),
    ).not.toContain(testKey);
    await engine.shutdown();
    engineStopped = true;
    await backup(root, join(root, "backup"));
    await restore(join(root, "backup"), join(root, "restored"));
    await expect(
      readApiSecret(join(root, "restored"), c.api!.credentialRef),
    ).rejects.toThrow(/重填|重新填写/);
    const restored = new Store(join(root, "restored/data"));
    expect(restored.get<any>("agent_connection", c.id).health).toBe(
      "unchecked",
    );
    restored.close();
    } finally { if (!engineStopped) await engine.shutdown(); }
  }, apiFlowTimeout);
});
