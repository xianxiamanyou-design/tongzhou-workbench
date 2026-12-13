import { expect, it, vi } from "vitest";
import { bundledPlugins, createPluginRegistry } from "../apps/worker/src/plugins.js";
import { agentDrivers } from "../apps/worker/src/drivers.js";
import { CAPABILITY_IDS, pluginManifestSchema } from "../packages/contracts/src/plugins.js";
import { randomUUID } from "node:crypto";

it("编译内目录包装原驱动、平台服务与连接专属 DeepSeek，不自行检查或启动 Agent", async () => {
  const inspect = vi.spyOn(agentDrivers.get("codex"), "inspect");
  try {
    const directory = bundledPlugins.list();
    expect(directory).toHaveLength(9);
    expect(directory.filter(p => p.kind === "work-capability").map(p => p.id))
      .toEqual(["work-tests", "work-browser", "work-export"]);
    expect(directory.find(p => p.id === "deepseek-harness")).toMatchObject({ status: "available", agent: "deepseek-harness", supportedSystems: ['darwin'] });
    expect((await bundledPlugins.initialize("codex", { platform: "darwin" })).driver).toBe(agentDrivers.get("codex"));
    expect(inspect).not.toHaveBeenCalled();
    await expect(bundledPlugins.initialize("deepseek-harness", { platform: "darwin" })).rejects.toThrow("明确的本机连接");
    await expect(bundledPlugins.initialize("deepseek-harness", { platform: "win32" })).rejects.toThrow("不支持此系统");
    const dsh = directory.find(p => p.id === 'deepseek-harness')!;
    expect(dsh.capabilities.find(c => c.id === 'model.catalog')).toMatchObject({declared:'unknown',required:false});
    for(const id of ['work.goal','skill.text','task.code','task.answer','session.resume'])
      expect(dsh.capabilities.find(c => c.id === id)?.declared).toBe('unsupported');
    expect(() => bundledPlugins.get("community-addon")).toThrow("不能加载外部代码");
  } finally { inspect.mockRestore(); }
});

it("重复身份、未知能力及不兼容契约在模块初始化前解释停止", async () => {
  const m = bundledPlugins.get("codex").manifest, initialize = vi.fn();
  expect(() => createPluginRegistry([{ manifest: m }, { manifest: m }])).toThrow("重复");
  expect(() => createPluginRegistry([{ manifest: { ...m, contractVersion: "2" } as any, initialize }])).toThrow("契约版本不兼容");
  expect(() => createPluginRegistry([{ manifest: { ...m, capabilities: [{ id: "shell.arbitrary", provider: "native", declared: "supported" }] } as any, initialize }]))
    .toThrow("未知能力");
  expect(initialize).not.toHaveBeenCalled();
  const registry = createPluginRegistry([{ manifest: m, initialize: () => { throw Error("fixture initialization failure"); } }]);
  await expect(registry.initialize("codex", { platform: "darwin" })).rejects.toThrow("插件初始化失败");
});

it("声明冻结，系统和能力范围不会把 Windows 代码或 Hermes 浏览器当作支持", async () => {
  const codex = bundledPlugins.get("codex").manifest;
  expect(Object.isFrozen(codex)).toBe(true);
  expect(Object.isFrozen(codex.capabilities)).toBe(true);
  expect(codex.capabilities.find(c => c.id === "task.code")?.systems).toEqual(["darwin"]);
  expect(bundledPlugins.get("hermes").manifest.capabilities.find(c => c.id === "browser.static")?.declared).toBe("unsupported");
  await expect(bundledPlugins.initialize("hermes", { platform: "win32" })).rejects.toThrow("不支持此系统");
  expect(pluginManifestSchema.safeParse({ ...codex, capabilities: [...codex.capabilities, codex.capabilities[0]] }).success).toBe(false);
  expect(CAPABILITY_IDS).toContain("work.goal");
});

it("工作插件只委托核心受控服务，缺服务就停止，不接收程序路径或命令", async () => {
  await expect(bundledPlugins.initialize("work-tests", { platform: "darwin" })).rejects.toThrow("核心受控服务尚未绑定");
  const test = vi.fn(async request => ({ runId: request.runId }));
  const { work } = await bundledPlugins.initialize("work-tests", { platform: "darwin", workServices: { "tests.node": test } });
  const runId = randomUUID();
  await expect(work!["tests.node"]!({ runId })).resolves.toEqual({ runId });
  expect(test).toHaveBeenCalledWith({ runId });
  expect(() => work!["tests.node"]!({ runId, command: "arbitrary" } as any)).toThrow();
});
