import type { AgentConnection, AgentId } from "../../../packages/contracts/src/index.js";
import {
  CAPABILITY_IDS, PLUGIN_CONTRACT_VERSION, pluginManifestSchema,
  type CapabilityId, type PluginManifest,
} from "../../../packages/contracts/src/plugins.js";
import { agentDrivers, type AgentDriver } from "./drivers.js";
import { apiModels, ModelApiRuntime } from "./model-api.js";
import { z } from "zod";
import { createDeepSeekDriver } from './deepseek-driver.js';

export interface PluginContext {
  root?: string;
  connection?: AgentConnection;
  platform?: NodeJS.Platform;
  /** Core-owned, permission-bound services. Plugins receive record IDs, never paths/commands. */
  workServices?: Partial<Record<CapabilityId, (request: { runId: string; versionId?: string }) => Promise<unknown>>>;
}
export interface PluginServices {
  driver?: AgentDriver;
  work?: Partial<Record<CapabilityId, (request: { runId: string; versionId?: string }) => Promise<unknown>>>;
}
export interface BundledPlugin {
  manifest: PluginManifest;
  initialize?: (context: PluginContext) => PluginServices | Promise<PluginServices>;
}
function freeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const v of Object.values(value)) freeze(v);
    Object.freeze(value);
  }
  return value;
}

/** Accepts programmatically linked modules, never a URL, package, path or command. */
export function createPluginRegistry(modules: readonly BundledPlugin[]) {
  const byId = new Map<string, BundledPlugin>();
  const byAgent = new Map<AgentId, BundledPlugin>();
  for (const module of modules) {
    if (module.manifest.contractVersion !== PLUGIN_CONTRACT_VERSION)
      throw Error(`插件契约版本不兼容：${module.manifest.id}`);
    const parsed = pluginManifestSchema.safeParse(module.manifest);
    if (!parsed.success) throw Error(`插件声明无效，未知能力或格式不受支持：${parsed.error.message}`);
    const manifest = freeze(parsed.data);
    if (byId.has(manifest.id)) throw Error(`重复的插件身份：${manifest.id}`);
    if (manifest.agent && byAgent.has(manifest.agent)) throw Error(`重复的 Agent 插件：${manifest.agent}`);
    const initialize = module.initialize;
    const entry: BundledPlugin = Object.freeze({ manifest, initialize });
    byId.set(manifest.id, entry);
    if (manifest.agent) byAgent.set(manifest.agent, entry);
  }
  const get = (id: string) => {
    const module = byId.get(id);
    if (!module) throw Error("此插件未随平台发行，不能加载外部代码");
    return module;
  };
  return {
    get,
    list: () => [...byId.values()].map(v => v.manifest),
    byAgent(agent: AgentId) {
      const module = byAgent.get(agent);
      if (!module) throw Error("此 Agent 尚无已发行插件");
      return module;
    },
    async initialize(id: string, context: PluginContext = {}): Promise<PluginServices> {
      const module = get(id), manifest = module.manifest;
      if (manifest.status === "pending-adaptation" || !module.initialize)
        throw Error(`${manifest.name} 待适配，尚无安全执行入口`);
      if (!manifest.supportedSystems.includes((context.platform ?? process.platform) as any))
        throw Error(`${manifest.name} 插件不支持此系统`);
      if (manifest.agent && context.connection && context.connection.agent !== manifest.agent)
        throw Error("插件与连接的 Agent 身份不一致");
      try {
        const services = await module.initialize(context);
        if (manifest.kind === "agent" && (!services.driver || services.driver.id !== manifest.agent))
          throw Error("初始化未返回匹配的 Agent 适配器");
        return services;
      } catch (error) {
        throw Error(`${manifest.name} 插件初始化失败：${error instanceof Error ? error.message : "未知错误"}`);
      }
    },
  };
}
export type PluginRegistry = ReturnType<typeof createPluginRegistry>;

const sources = {
  codex: { publisherId: "openai", officialUrl: "https://github.com/openai/codex", releaseHosts: ["github.com", "api.github.com", "openai.com"] },
  hermes: { publisherId: "nous-research", officialUrl: "https://github.com/NousResearch/hermes-agent", releaseHosts: ["github.com", "api.github.com", "hermes-agent.nousresearch.com"] },
  "qoder-cn": { publisherId: "qoder-cn", officialUrl: "https://docs.qoder.cn/cli/installation", releaseHosts: ["docs.qoder.cn", "static.qoder.com.cn"] },
  zcode: { publisherId: "z-ai", officialUrl: "https://github.com/zai-org/ZCode", releaseHosts: ["github.com", "api.github.com"] },
  "model-api": { publisherId: "tongzhou", officialUrl: "https://github.com/xianxiamanyou-design/tongzhou-workbench", releaseHosts: ["github.com", "api.github.com"] },
  "deepseek-harness": { publisherId: "deepseek", officialUrl: "https://github.com/deepseek-ai/deepseek-harness", releaseHosts: ["github.com", "api.github.com"] },
};
type BundledPluginId = keyof typeof sources | "work-tests" | "work-browser" | "work-export";
function manifest(id: BundledPluginId, agent?: AgentId): PluginManifest {
  const dsh = id === "deepseek-harness", api = id === "model-api";
  const workIds: Partial<Record<BundledPluginId, CapabilityId[]>> = {
    "work-tests": ["tests.node"], "work-browser": ["browser.static", "browser.images"], "work-export": ["artifact.export"],
  };
  const work = workIds[id], source = id in sources ? sources[id as keyof typeof sources] : sources["model-api"];
  const platformCaps = new Set<CapabilityId>(["files.controlled", "tests.node", "browser.static", "artifact.export",
    "work.plan", "work.goal", "skill.text", "browser.images"]);
  const unsupported = new Set<CapabilityId>(dsh ? ["task.answer", "task.code", "session.resume", "tests.node", "browser.static", "browser.images", "work.plan", "work.goal", "skill.text"]
    : api ? ["session.resume", "browser.static", "browser.images"]
    : ["qoder-cn", "zcode"].includes(id) ? ["browser.static", "browser.images", "session.resume", "work.plan", "work.goal"]
      : id === "hermes" ? ["browser.static", "browser.images"] : []);
  const systems = work ? id === "work-browser" ? ["darwin"] : ["darwin", "win32", "linux"]
    : api ? ["darwin", "win32", "linux"] : id === "codex" ? ["darwin", "win32"] : ["darwin"];
  return pluginManifestSchema.parse({
    id, name: { codex: "Codex", hermes: "Hermes", "qoder-cn": "Qoder CN", zcode: "ZCode",
      "model-api": "模型 API", "deepseek-harness": "DeepSeek Harness",
      "work-tests": "受控 Node 测试", "work-browser": "静态网页验收", "work-export": "固定成果导出" }[id],
    version: "1.0.0", contractVersion: PLUGIN_CONTRACT_VERSION, kind: work ? "work-capability" : "agent", agent,
    distribution: "platform-bundled", status: "available",
    source,
    // No upstream source is vendored here. A missing license review is explicit.
    license: { spdx: "NOASSERTION", sourceUrl: source.officialUrl },
    supportedSystems: systems,
    protocol: { id: work ? "core-controlled-service" : api ? "model-api-controlled-loop" : id === "codex" || id === "zcode" ? "app-server" : "acp",
      version: dsh ? "ACP 1 / 固定0.2.1-rc.2候选" : "按运行时版本核验" },
    capabilities: (work ?? CAPABILITY_IDS).map(capabilityId => ({
      id: capabilityId, provider: platformCaps.has(capabilityId) ? "platform" : "native",
      declared: unsupported.has(capabilityId) ? "unsupported"
        : capabilityId === "run.reconcile" || dsh && capabilityId === "model.catalog" || (capabilityId === "run.stop" && ["qoder-cn", "zcode"].includes(id)) ? "unknown" : "supported",
      required: !work && ["runtime.identity", "protocol.handshake", "files.controlled", ...dsh ? [] : ["model.catalog"]].includes(capabilityId),
      ...(id === "codex" && ["task.answer", "task.code", "session.resume", "work.plan", "work.goal", "browser.static", "browser.images", "tests.node"].includes(capabilityId)
        ? { systems: ["darwin"] } : {}),
    })),
    uiSlots: ["connection-details", "work-modes", "evidence-panel"],
  });
}

function workModule(id: "work-tests" | "work-browser" | "work-export"): BundledPlugin {
  const declaration = manifest(id);
  return { manifest: declaration, initialize(context) {
    const work: NonNullable<PluginServices["work"]> = {};
    for (const capability of declaration.capabilities) {
      const service = context.workServices?.[capability.id];
      if (!service) throw Error(`核心受控服务尚未绑定：${capability.id}`);
      work[capability.id] = request => service(z.object({ runId: z.guid(), versionId: z.guid().optional() }).strict().parse(request));
    }
    return { work };
  } };
}

function modelApiServices(context: PluginContext): PluginServices {
  const connection = context.connection;
  if (!context.root || connection?.agent !== "model-api" || !connection.api)
    throw Error("模型 API 插件需要现有受控连接和私有数据目录");
  const root = context.root, api = structuredClone(connection.api);
  const quotaGroup = `model-api:${connection.id}`;
  const driver: AgentDriver = {
    id: "model-api", quotaGroup,
    inspect: async () => {
      const models = await apiModels(api, root);
      return { id: "model-api", name: connection.name ?? "模型 API", version: "controlled-loop-v1",
        model: connection.defaultModel ?? models[0]?.id ?? "未知", provider: api.provider,
        available: models.length > 0, protocol: connection.info?.protocol === true,
        detail: "仅检查模型目录；真实生成与工具验收沿用既有 API 检查链", quotaGroup,
        checkedAt: new Date().toISOString(), capabilities: { tools: true, cancel: true, reconcile: false } };
    },
    models: async () => ({ models: await apiModels(api, root), modelSource: "现有模型 API 目录检查" }),
    prepare: async (_cwd, model, effort) => {
      if (effort) throw Error("模型 API 尚未验证思考强度参数");
      const chosen = model ?? connection.defaultModel;
      if (connection.health !== "ready" || !chosen || !connection.models?.some(m => m.id === chosen))
        throw Error("请从此 API 连接已检查的模型中选择");
      return { model: chosen, controlledTools: true, loadedInstructions: [] };
    },
    runtime: () => new ModelApiRuntime(api, root),
  };
  return { driver };
}

/** Existing drivers are delegated unchanged; core owns tasks, grants and history. */
export const bundledPlugins = createPluginRegistry([
  ...agentDrivers.list().filter(driver => driver.id !== 'deepseek-harness').map(driver => ({ manifest: manifest(driver.id as Exclude<keyof typeof sources, "deepseek-harness">, driver.id),
    initialize: () => ({ driver }) })),
  { manifest: manifest("model-api", "model-api"), initialize: modelApiServices },
  { manifest: manifest("deepseek-harness", "deepseek-harness"), initialize: context => {
    if (!context.root || !context.connection) throw Error('DSH需要明确的本机连接');
    return {driver: createDeepSeekDriver(context.root, context.connection)};
  } },
  workModule("work-tests"), workModule("work-browser"), workModule("work-export"),
]);
