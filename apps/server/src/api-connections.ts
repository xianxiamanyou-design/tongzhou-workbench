import { createHash } from "node:crypto";
import { z } from "zod";
import type {
  AgentConnection,
  ExecutionRequest,
  Run,
} from "../../../packages/contracts/src/index.js";
import type {
  ApiCheckResult,
  ManagedApiConnection,
} from "../../../packages/contracts/src/api-management.js";
import {
  normalizeApiUrl,
  requestApi,
  type ApiTransport,
} from "../../worker/src/api-http.js";
import { inspectApiCatalog } from "../../worker/src/api-catalog.js";
import { readApiSecret, saveApiSecret } from "../../worker/src/api-secrets.js";
import type { Connections } from "./connections.js";
import { id, now } from "./store.js";

const modelId = z
  .string()
  .trim()
  .min(1)
  .max(150)
  .regex(/^[\w./:@+-]+$/);
const schema = z
  .object({
    name: z.string().trim().min(1).max(80),
    provider: z.enum(["deepseek", "compatible"]),
    protocol: z.enum(["openai-chat", "openai-responses", "anthropic-messages"]),
    baseUrl: z.string().trim().max(500),
    apiKey: z
      .string()
      .trim()
      .min(1)
      .max(8192)
      .regex(/^[^\s\x00-\x1f\x7f]+$/)
      .optional(),
    manualModels: z.array(modelId).max(100).default([]),
    selectedModelIds: z.array(modelId).min(1).max(5000).optional(),
    defaultModel: modelId.optional(),
    maxRounds: z.number().int().min(1).max(20).default(12),
    maxOutputTokens: z.number().int().min(256).max(16384).default(8192),
    acknowledgeDestination: z.literal(true),
    expectedRevision: z.number().int().min(0).optional(),
    clientRequestId: z.guid().optional(),
    checkReceipt: z.guid().optional(),
    projectIds: z.array(z.string().min(1)).max(100).optional(),
  })
  .strict();
type Input = z.infer<typeof schema>;
const active = new Set([
  "queued",
  "running",
  "waiting_approval",
  "stopping",
  "unknown",
]);
const fingerprint = (d: Input, key: string) =>
  createHash("sha256")
    .update(JSON.stringify([d.provider, d.protocol, d.baseUrl, key]))
    .digest("hex");
const stale = () =>
  Object.assign(Error("连接已经在其他页面更新，请关闭编辑后重新打开"), {
    statusCode: 409,
  });

export class ApiConnections {
  private checking = new Set<string>();
  private saving = new Set<string>();
  private lastProbe = new Map<string, number>();
  private receipts = new Map<
    string,
    {
      actor: string;
      connectionId?: string;
      signature: string;
      until: number;
      result: ApiCheckResult;
    }
  >();
  constructor(
    public connections: Connections,
    public transport: ApiTransport = requestApi,
  ) {}
  private input(raw: unknown) {
    const data = schema.parse(raw);
    data.baseUrl = normalizeApiUrl(data.baseUrl);
    data.manualModels = [...new Set(data.manualModels)];
    if (data.selectedModelIds)
      data.selectedModelIds = [...new Set(data.selectedModelIds)];
    if (
      data.provider === "deepseek" &&
      (!/^https:\/\/api\.deepseek\.com(?:\/v1)?$/.test(data.baseUrl) ||
        data.protocol !== "openai-chat")
    )
      throw Error("DeepSeek 官方预设只能使用官方地址与 Chat Completions 协议");
    return data;
  }
  private current(key: string | undefined, actor: string, data: Input) {
    const c = key
      ? (this.connections.get(key, actor) as ManagedApiConnection)
      : undefined;
    if (c && c.agent !== "model-api") throw Error("此连接不是模型 API");
    if (c?.state === "archived") throw Error("归档连接不能修改或测试");
    if (c && data.expectedRevision !== (c.apiManagement?.revision ?? 0))
      throw stale();
    if (
      !data.apiKey &&
      (!c?.api ||
        c.api.baseUrl !== data.baseUrl ||
        c.api.protocol !== data.protocol ||
        c.api.provider !== data.provider)
    )
      throw Error("新连接或接收方／协议改变时，必须重新填写 API Key");
    return c;
  }
  /** GET /models only: no credential file, connection, task or model generation. */
  async preview(
    actor: string,
    raw: unknown,
    key?: string,
  ): Promise<ApiCheckResult> {
    const data = this.input(raw),
      c = this.current(key, actor, data);
    if (this.connections.engine.simulated)
      return {
        status: "failed",
        category: "simulation",
        checkedAt: now(),
        models: [],
        authentication: "unknown",
        message: "模拟工作台不能检查真实 API；未发送网络请求。",
      };
    if (
      this.checking.has(actor) ||
      Date.now() - (this.lastProbe.get(actor) ?? 0) < 3000
    )
      throw Error("连接检查进行中或过于频繁，请稍后再试");
    this.checking.add(actor);
    this.lastProbe.set(actor, Date.now());
    try {
      const secret =
        data.apiKey ??
        (await readApiSecret(
          this.connections.engine.root,
          c!.api!.credentialRef,
        ));
      const result = await inspectApiCatalog(
        data.baseUrl,
        data.protocol,
        secret,
        this.transport,
      );
      for (const [k, v] of this.receipts)
        if (v.until < Date.now()) this.receipts.delete(k);
      if (this.receipts.size >= 100)
        this.receipts.delete(this.receipts.keys().next().value!);
      const receipt = id();
      this.receipts.set(receipt, {
        actor,
        connectionId: key,
        signature: fingerprint(data, secret),
        until: Date.now() + 600000,
        result,
      });
      return { ...result, receipt };
    } finally {
      this.checking.delete(actor);
    }
  }
  async save(actor: string, raw: unknown, key?: string) {
    const data = this.input(raw),
      engine = this.connections.engine;
    let c = this.current(key, actor, data);
    data.projectIds?.forEach(projectId => this.connections.collab.project(projectId, actor));
    if (this.saving.has(actor)) throw Error("正在保存连接，请勿重复提交");
    if (!key && data.clientRequestId) {
      const existing = engine.store
        .all<ManagedApiConnection>("agent_connection")
        .find(
          (x) =>
            x.ownerId === actor &&
            x.apiManagement?.creationRequestId === data.clientRequestId,
        );
      if (existing) return existing;
    }
    if (
      this.connections.checking ||
      engine.store
        .all<Run>("run")
        .some((r) => r.connectionId === key && active.has(r.state))
    )
      throw Error("此连接有检查、在途或状态待核实任务，暂不能修改");
    this.saving.add(actor);
    try {
      const targetChanged =
        !c?.api ||
        c.api.baseUrl !== data.baseUrl ||
        c.api.protocol !== data.protocol ||
        c.api.provider !== data.provider ||
        Boolean(data.apiKey);
      const old = c?.api;
      const grantsChanged = data.projectIds !== undefined &&
        JSON.stringify([...new Set(data.projectIds)].sort()) !== JSON.stringify([...(c?.projectIds ?? [])].sort());
      const changed =
        grantsChanged ||
        targetChanged ||
        old?.maxRounds !== data.maxRounds ||
        old?.maxOutputTokens !== data.maxOutputTokens ||
        JSON.stringify(old?.manualModels ?? []) !==
          JSON.stringify(data.manualModels) ||
        JSON.stringify(c?.apiManagement?.selectedModelIds) !==
          JSON.stringify(data.selectedModelIds);
      const secret =
        data.apiKey ??
        (await readApiSecret(engine.root, c!.api!.credentialRef));
      const proof = data.checkReceipt
        ? this.receipts.get(data.checkReceipt)
        : undefined;
      if (
        data.checkReceipt &&
        (!proof ||
          proof.actor !== actor ||
          proof.connectionId !== key ||
          proof.until < Date.now() ||
          proof.signature !== fingerprint(data, secret))
      )
        throw Error("检查结果已过期或与当前地址／密钥不一致，请重新检查");
      const report =
        proof?.result ??
        (!targetChanged ? c?.apiManagement?.lastCheck : undefined);
      const catalog =
        report?.status === "passed"
          ? report.models
          : !targetChanged
            ? (c?.apiManagement?.catalog ?? c?.models ?? [])
            : [];
      const options = data.manualModels.length
        ? data.manualModels.map((id) => ({ id, name: id }))
        : catalog;
      if (
        data.selectedModelIds?.some((id) => !options.some((m) => m.id === id))
      )
        throw Error("选中的模型不在当前目录中，请重新选择");
      const models = data.selectedModelIds
        ? options.filter((m) => data.selectedModelIds!.includes(m.id))
        : options;
      const wanted = data.defaultModel ?? c?.defaultModel;
      if (data.defaultModel && !models.some((m) => m.id === data.defaultModel))
        throw Error("默认模型必须在选用模型中");
      const credentialRef = data.apiKey
        ? await saveApiSecret(engine.root, secret)
        : c!.api!.credentialRef;
      // Re-read after filesystem I/O; preserve concurrent grant/default changes.
      const latest = key
        ? (this.connections.get(key, actor) as ManagedApiConnection)
        : undefined;
      if (
        latest &&
        (latest.configVersion !== c!.configVersion ||
          latest.state !== c!.state ||
          (data.projectIds !== undefined && JSON.stringify(latest.projectIds ?? []) !== JSON.stringify(c!.projectIds ?? [])) ||
          (latest.apiManagement?.revision ?? 0) !== data.expectedRevision)
      )
        throw stale();
      if (
        engine.store
          .all<Run>("run")
          .some((r) => r.connectionId === key && active.has(r.state))
      )
        throw Error("执行已开始，未更新连接；请结束后重试");
      c = latest;
      data.projectIds?.forEach(projectId => this.connections.collab.project(projectId, actor));
      const keyId = c?.id ?? id();
      const record: ManagedApiConnection = {
        ...c,
        id: keyId,
        agent: "model-api",
        productId: "model-api",
        executionKind: "model-api",
        ownerId: actor,
        deviceId: "local-mac",
        name: data.name,
        quotaGroup: `model-api:${keyId}`,
        createdAt: c?.createdAt ?? now(),
        state: c?.state ?? "enabled",
        projectIds: data.projectIds === undefined ? c?.projectIds ?? [] : [...new Set(data.projectIds)],
        health:
          report?.status === "passed" && models.length
            ? "ready"
            : report?.status === "failed"
              ? "unavailable"
              : !changed && c
                ? c.health
                : "unchecked",
        configVersion: (c?.configVersion ?? 0) + (changed ? 1 : 0),
        models,
        checkedAt: report?.checkedAt,
        defaultModel: models.some((m) => m.id === wanted)
          ? wanted
          : !c
            ? models[0]?.id
            : undefined,
        realTaskVerified: changed ? false : c?.realTaskVerified,
        info: changed ? undefined : c?.info,
        capabilityReport: changed ? undefined : c?.capabilityReport,
        api: {
          provider: data.provider,
          protocol: data.protocol,
          baseUrl: data.baseUrl,
          credentialRef,
          maxRounds: data.maxRounds,
          maxOutputTokens: data.maxOutputTokens,
          manualModels: data.manualModels,
          catalogSource: data.manualModels.length ? "manual" : "remote",
        },
        apiManagement: {
          revision: (c?.apiManagement?.revision ?? 0) + 1,
          catalog,
          selectedModelIds: data.selectedModelIds,
          lastCheck: report,
          creationRequestId:
            c?.apiManagement?.creationRequestId ?? data.clientRequestId,
        },
        modelSource: data.manualModels.length
          ? "所有者填写的模型 ID；不代表逐个实测"
          : report?.status === "passed"
            ? "服务商 GET /models（未调用生成接口）"
            : "尚未取得有效目录，请检查连接",
      };
      engine.store.put("agent_connection", record);
      if (changed) {
        engine.store.db
          .prepare("DELETE FROM objects WHERE kind='usage_snapshot' AND id=?")
          .run(record.quotaGroup);
        for (const r of engine.store.all<ExecutionRequest>("execution_request"))
          if (r.connectionId === record.id && r.state === "pending")
            engine.store.put("execution_request", {
              ...r,
              state: "expired",
              closeReason:
                "API 配置或项目授权已更新，请重新预览",
            });
        engine.bus.emit("authorization-changed");
      }
      if (grantsChanged) for (const projectId of new Set([...(c?.projectIds ?? []), ...(record.projectIds ?? [])]))
        engine.bus.emit("project-event", { projectId });
      return record;
    } finally {
      this.saving.delete(actor);
    }
  }
  async check(connection: AgentConnection) {
    const c = connection as ManagedApiConnection,
      config = c.api!,
      engine = this.connections.engine;
    if (!config) throw Error("缺少 API 配置");
    if (engine.simulated)
      throw Error("模拟工作台不能检查真实 API；请在正式环境单独检查");
    let secret: string | undefined;
    try {
      secret = await readApiSecret(engine.root, config.credentialRef);
    } catch {
      /* Recoverable missing credential; keep the reason on the connection card. */
    }
    // Manual catalog remains usable, but does not claim credential verification.
    const report: ApiCheckResult = !secret
      ? {
          status: "failed",
          category: "authentication",
          checkedAt: now(),
          models: [],
          authentication: "unknown",
          message:
            "本机密钥缺失或无法读取（恢复备份不会带密钥）；请编辑连接重新填写 API Key。",
        }
      : config.manualModels.length &&
          c.apiManagement?.lastCheck?.status === "failed"
        ? c.apiManagement.lastCheck
        : config.manualModels.length
          ? {
              status: "limited",
              category: "catalog",
              checkedAt: now(),
              models: [],
              authentication: "unknown",
              message:
                "使用手动目录；尚未核验密钥。可在编辑连接中执行保存前检查。",
            }
          : await inspectApiCatalog(
              config.baseUrl,
              config.protocol,
              secret,
              this.transport,
            );
    const latest = this.connections.get(
      c.id,
      c.ownerId,
    ) as ManagedApiConnection;
    if (latest.configVersion !== c.configVersion || latest.state !== c.state)
      throw stale();
    const catalog =
      report.status === "passed"
        ? report.models
        : (c.apiManagement?.catalog ?? c.models ?? []);
    const options = config.manualModels.length
      ? config.manualModels.map((id) => ({ id, name: id }))
      : catalog;
    const models = c.apiManagement?.selectedModelIds
      ? options.filter((m) => c.apiManagement!.selectedModelIds!.includes(m.id))
      : options;
    const ready = report.status !== "failed" && models.length > 0;
    const record: ManagedApiConnection = {
      ...latest,
      models,
      health: ready ? "ready" : "unavailable",
      checkedAt: report.checkedAt,
      defaultModel:
        c.defaultModel && models.some((m) => m.id === c.defaultModel)
          ? c.defaultModel
          : !c.defaultModel && !c.models?.length
            ? models[0]?.id
            : undefined,
      api: {
        ...config,
        catalogSource: config.manualModels.length ? "manual" : "remote",
      },
      apiManagement: {
        ...c.apiManagement,
        revision: (c.apiManagement?.revision ?? 0) + 1,
        catalog,
        lastCheck: report,
      },
      modelSource: config.manualModels.length
        ? "所有者填写的模型 ID（认证／模型权限未验证）"
        : "服务商 GET /models（不代表真实生成或工具能力）",
      capabilityReport: {
        installation: "supported",
        authentication:
          report.authentication === "accepted" ? "supported" : "unknown",
        modelCatalog: report.status === "passed" ? "supported" : "unknown",
        controlledTools: "supported",
        start: "unknown",
        events: "unknown",
        stop: "unknown",
        reconcile: "unsupported",
      },
      info: {
        id: "model-api",
        name: "模型 API",
        version: "受控协议 v1",
        provider: new URL(config.baseUrl).hostname,
        model: c.defaultModel ?? "未知",
        available: ready,
        protocol: ready,
        detail: report.message,
        quotaGroup: c.quotaGroup,
        checkedAt: report.checkedAt,
        capabilities: { tools: true, cancel: false, reconcile: false },
      },
    };
    return engine.store.put("agent_connection", record);
  }
}
