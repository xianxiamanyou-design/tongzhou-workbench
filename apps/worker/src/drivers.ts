import type {
  AgentId,
  AgentInfo,
  ModelOption,
  ReasoningEffort,
} from "../../../packages/contracts/src/index.js";
import {
  CodexRuntime,
  HermesRuntime,
  checkSession,
  detect,
  listModels,
  type Runtime,
} from "./connectors.js";
import { dirname } from "node:path";
import { checkQoderCN } from "./qoder-process.js";
import { QoderRuntime } from "./qoder-runtime.js";
import { checkZCodeHost,zcodeRuntime } from './zcode-driver.js';
import {qoderVerificationFingerprint} from './qoder-policy.js';
import { DEEPSEEK_QUOTA_GROUP } from './deepseek-driver.js';

// Product adapters own protocol and quota semantics. Tasks, chat and artifacts
// depend on this contract, not on product-specific process details.
export interface AgentDriver {
  id: AgentId;
  provisionLegacyConnection?: boolean;
  quotaGroup: string;
  inspect(cwd: string): Promise<AgentInfo>;
  prepare(
    cwd: string,
    model?: string,
    effort?: ReasoningEffort,
  ): Promise<{
    model?: string;
    controlledTools: boolean;
    loadedInstructions?: string[];
    verificationFingerprint?: string;
  }>;
  models(cwd: string): Promise<{ models: ModelOption[]; modelSource: string }>;
  runtime(root?: string,verificationFingerprint?:string): Runtime;
}

export function createDriverRegistry<
  T extends Omit<AgentDriver, "id"> & { id: string },
>(drivers: T[]) {
  const byId = new Map(drivers.map((driver) => [driver.id, driver]));
  if (byId.size !== drivers.length) throw Error("重复的 Agent 产品适配器");
  return {
    get(id: string): T {
      const driver = byId.get(id);
      if (!driver) throw Error("此 Agent 尚无安全执行适配器");
      return driver;
    },
    list: () => [...byId.values()],
  };
}

export const agentDrivers = createDriverRegistry<AgentDriver>([
  {
    id: 'deepseek-harness', quotaGroup: DEEPSEEK_QUOTA_GROUP,
    inspect: async () => { throw Error('DSH需要明确的连接及模型配置'); },
    models: async () => { throw Error('DSH需要明确的连接及模型配置'); },
    prepare: async () => { throw Error('DSH需要明确的连接及模型配置'); },
    runtime: () => { throw Error('DSH不能从产品名称推断账号，请使用准确连接'); },
  },
  {
    id:'zcode',quotaGroup:'zcode-start-plan',
    inspect:async cwd=>(await checkZCodeHost(dirname(cwd))).info,
    models:async cwd=>{const r=await checkZCodeHost(dirname(cwd));return {models:r.models,modelSource:r.modelSource};},
    prepare:async(cwd,model,effort)=>{
      const r=await checkZCodeHost(dirname(cwd));
      const chosen=r.models.find(m=>m.id===(model??r.info.model));
      if(!chosen || (effort&&!chosen.supportedReasoningEfforts?.includes(effort))) throw Error('ZCode 模型或思考强度未验证');
      return {model:chosen.id,controlledTools:true,loadedInstructions:[],verificationFingerprint:r.fingerprint};
    },
    runtime:(root,fingerprint)=>{if(!root) throw Error('缺少数据目录');return zcodeRuntime(root,fingerprint);},
  },
  {
    id: "qoder-cn",
    quotaGroup: "qoder-cn-account",
    inspect: async (cwd) => {
      const r = await checkQoderCN(dirname(cwd));
      return {
        id: "qoder-cn",
        name: "Qoder CN",
        version: r.version ?? "未知",
        model: r.sessionModel ?? "未知",
        provider: "Qoder CN 账号",
        available: r.installed,
        protocol: r.protocolChecked,
        detail: r.detail,
        quotaGroup: "qoder-cn-account",
        checkedAt: r.checkedAt,
        capabilities: {
          cancel: false,
          reconcile: false,
          tools: r.isolation?.runtime === "verified",
        },
      };
    },
    prepare: async (cwd, model, effort) => {
      const r = await checkQoderCN(dirname(cwd), model);
      if (
        effort &&
        !r.modelOptions
          ?.find((m) => m.id === model)
          ?.supportedReasoningEfforts?.includes(effort)
      )
        throw Error("Qoder 未确认支持此思考强度");
      return {
        model: r.sessionModel,
        controlledTools: r.isolation?.runtime === "verified",
        loadedInstructions: [],
        verificationFingerprint:qoderVerificationFingerprint(r),
      };
    },
    models: async (cwd) => {
      const r = await checkQoderCN(dirname(cwd));
      return {
        models: r.modelOptions ?? [],
        modelSource: "Qoder CN ACP 独立空会话；强度仅属于检查时的当前模型",
      };
    },
    runtime: (root) => {
      if (!root) throw Error("缺少平台数据根目录");
      return new QoderRuntime(root);
    },
  },
  {
    id: "codex" as const,
    quotaGroup: "gpt-subscription",
    provisionLegacyConnection: true,
    inspect: (cwd) => detect("codex", cwd),
    prepare: (cwd, model, effort) => checkSession("codex", cwd, model, effort),
    models: (cwd) => listModels("codex", cwd),
    runtime: () => new CodexRuntime(),
  },
  {
    id: "hermes" as const,
    quotaGroup: "gpt-subscription",
    provisionLegacyConnection: true,
    inspect: (cwd) => detect("hermes", cwd),
    prepare: (cwd, model, effort) => checkSession("hermes", cwd, model, effort),
    models: (cwd) => listModels("hermes", cwd),
    runtime: () => new HermesRuntime(),
  },
]);
