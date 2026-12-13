import { z } from "zod";
import type {
  AgentConnection,
  AgentProductStatus,
  Run,
  ExecutionRequest,
  Task,
} from "../../../packages/contracts/src/index.js";
import type { Engine } from "./engine.js";
import type { Collab } from "./collab.js";
import { now } from "./store.js";
import { snapshotInstructionSources } from "../../worker/src/connectors.js";
import { agentDrivers } from "../../worker/src/drivers.js";
import { join } from "node:path";
import { mkdir } from "node:fs/promises";
import { checkQoderCN } from "../../worker/src/qoder-process.js";
import { qoderFingerprint, qoderSafetyReady } from "./qoder-access.js";
import { ApiConnections } from "./api-connections.js";
import { checkZCodeConnection } from './zcode-connections.js';
import { ZCodeProviderNotReadyError } from '../../worker/src/zcode-host-errors.js';
import { createDeepSeekDriver } from '../../worker/src/deepseek-driver.js';
const active = new Set([
  "queued",
  "running",
  "waiting_approval",
  "stopping",
  "unknown",
]);
export class Connections {
  checking = false;
  constructor(
    public engine: Engine,
    public collab: Collab,
  ) {}
  get(id: string, actor: string) {
    const c = this.engine.store.get<AgentConnection>("agent_connection", id);
    if (c.ownerId !== actor)
      throw Object.assign(Error("无权管理此连接"), { statusCode: 403 });
    return c;
  }
  list(actor: string, projectId?: string) {
    if (projectId) this.collab.project(projectId, actor);
    return this.engine.store
      .all<AgentConnection>("agent_connection")
      .filter(c => !(c as AgentConnection & {runtimeAcceptanceId?:string}).runtimeAcceptanceId)
      .filter(c => this.engine.serviceMode !== "friends" || (!!c.deviceLocalConnectionId && !!c.deviceId && c.deviceId !== "local-mac"))
      .filter(c => !projectId || this.engine.hostPlatform !== 'win32' || c.agent === 'model-api' ||
        (!!c.deviceLocalConnectionId && !!c.deviceId && c.deviceId !== 'local-mac'))
      .filter((c) =>
        projectId
          ? c.state === "enabled" &&
            (c.deviceLocalConnectionId?!!c.deviceGrant&&c.deviceGrant.configVersion===c.configVersion&&Date.parse(c.deviceGrant.expiresAt)>Date.now():!['qoder-cn','zcode','deepseek-harness'].includes(c.agent) || c.releaseState === "ready") &&
            this.collab.connectionAuthorized(c, projectId, actor) &&
            this.collab.isMember(projectId, c.ownerId)
          : c.ownerId === actor,
      )
      .map((c) => {
        const goalPolicy=c.deviceInspection?.goalProtocolVersion===3?c.deviceGrant?.goalPolicy:undefined;
        const scope=c.deviceLocalConnectionId&&c.deviceGrant?{kind:'document' as const,model:c.deviceGrant.model,effort:c.deviceGrant.effort,expiresAt:c.deviceGrant.expiresAt,
          ...(goalPolicy?{goalPolicy:{protocolVersion:3 as const,maxSteps:2 as const,maxMinutes:goalPolicy.maxMinutes,maxStepDurationMs:goalPolicy.maxStepDurationMs}}:{})}:undefined;
        // Project selectors must not offer models/efforts outside local permission.
        const models=projectId&&scope?c.models?.filter(m=>m.id===scope.model).map(m=>({...m,supportedReasoningEfforts:scope.effort?[scope.effort]:[],defaultReasoningEffort:scope.effort})):c.models;
        const health=!this.engine.simulated&&!c.deviceLocalConnectionId&&c.agent!=='model-api'&&!c.runtimeIdentity?'unchecked' as const:c.health;
        return (
        c.ownerId === actor
          ? {...c,health,models,deviceExecutionScope:scope}
          : {
              id: c.id,
              agent: c.agent,
              ownerId: c.ownerId,
              name: c.name,
              deviceId: c.deviceId,
              state: c.state,
              health,
              defaultModel: c.defaultModel,
              models,
              deviceExecutionScope:scope,
              checkedAt: c.checkedAt,
              modelSource: c.modelSource,
            }
        );
      });
  }
  async update(id: string, actor: string, raw: unknown) {
    const data = z
      .object({
        name: z.string().trim().min(1).max(80).optional(),
        defaultModel: z.string().max(150).optional(),
        projectIds: z.array(z.string()).max(100).optional(),
        state: z.enum(["enabled", "disabled", "archived"]).optional(),
        sharedSubscriptionWith: z.string().trim().min(1).max(160).nullable().optional(),
      })
      .strict()
      .parse(raw);
    const c = this.get(id, actor);
    if((c as AgentConnection & {runtimeAcceptanceId?:string}).runtimeAcceptanceId)throw Error('候选验收入口不能修改为普通连接');
    const friendsAccessible = (item: AgentConnection) => this.engine.serviceMode !== "friends" ||
      (!!item.deviceLocalConnectionId && !!item.deviceId && item.deviceId !== "local-mac");
    if (!friendsAccessible(c)) throw Object.assign(Error("内测服务仅管理已配对设备连接"), { statusCode: 403 });
    const { sharedSubscriptionWith, ...settings } = data;
    let sharedSubscriptionGroupId = c.sharedSubscriptionGroupId;
    let subscriptionAnchor: AgentConnection | undefined;
    if (sharedSubscriptionWith !== undefined) {
      if (!["codex", "hermes"].includes(c.agent)) throw Error("共享 GPT 订阅只适用于 Codex 或 Hermes；不合并其他产品额度");
      if (sharedSubscriptionWith === null) sharedSubscriptionGroupId = undefined;
      else {
        subscriptionAnchor = this.get(sharedSubscriptionWith, actor);
        if (!friendsAccessible(subscriptionAnchor)) throw Object.assign(Error("请选择已配对设备的本人连接"), { statusCode: 403 });
        if (!["codex", "hermes"].includes(subscriptionAnchor.agent) || subscriptionAnchor.state === "archived" || (subscriptionAnchor as any).removal)
          throw Error("请选择本人未删除的 Codex 或 Hermes 连接");
        sharedSubscriptionGroupId = subscriptionAnchor.sharedSubscriptionGroupId ?? subscriptionAnchor.id;
      }
    }
    if(c.deviceLocalConnectionId&&data.state==='enabled'&&c.state!=='enabled')
      throw Error('请在所属设备重新检查并运行 device -- authorize；网页不会恢复本地许可');
    if(c.deviceLocalConnectionId&&c.state==='enabled'&&data.defaultModel&&data.defaultModel!==c.deviceGrant?.model)
      throw Error('更换模型需在所属设备重新检查和授权；当前文稿许可固定模型');
    if (!c.deviceLocalConnectionId&&['qoder-cn','zcode','deepseek-harness'].includes(c.agent) && c.releaseState !== "ready" && data.projectIds?.length)
      throw Error("请先完成完整验收并启用日常使用，再授权共享项目");
    if (this.checking) throw Error("正在检查接入，请稍后修改");
    if (c.state === "archived") throw Error("连接已归档，历史只读");
    if (data.defaultModel && !c.models?.some((m) => m.id === data.defaultModel))
      throw Error("请从此连接已检查的模型中选择");
    data.projectIds?.forEach((p) => this.collab.project(p, actor));
    const runs = this.engine.store
      .all<Run>("run")
      .filter((r) => r.connectionId === id && active.has(r.state));
    if (data.state === "archived" && (c.state !== "disabled" || runs.length))
      throw Error("请先停用，并核实所有执行已结束");
    const removed = (c.projectIds ?? []).filter(
      (p) => data.projectIds && !data.projectIds.includes(p),
    );
    const lifecycle = data.state && data.state !== c.state;
    const changed = {
      ...c,
      ...settings,
      sharedSubscriptionGroupId,
      ...(c.agent === 'deepseek-harness' ? {deepseekRevision:(c.deepseekRevision ?? 0) + 1} : {}),
      ...(lifecycle ? { configVersion: (c.configVersion ?? 1) + 1 } : {}),
      ...(lifecycle&&c.deviceLocalConnectionId?{deviceGrant:undefined,health:'unchecked' as const}:{}),
      ...(data.state === "enabled" && c.state !== "enabled"
        ? { health: "unchecked" as const, checkedAt: undefined }
        : {}),
    };
    this.engine.store.transaction(() => {
      if (subscriptionAnchor && !subscriptionAnchor.sharedSubscriptionGroupId && subscriptionAnchor.id !== c.id)
        this.engine.store.put("agent_connection", { ...subscriptionAnchor, sharedSubscriptionGroupId });
      this.engine.store.put("agent_connection", changed);
    });
    if (lifecycle || removed.length) this.engine.bus.emit("authorization-changed");
    if (lifecycle || removed.length)
      for (const binding of this.engine.store.all<any>("session_binding"))
        if (
          binding.connectionId === id &&
          (lifecycle || removed.includes(binding.projectId))
        )
          this.engine.store.put("session_binding", {
            ...binding,
            status: "needs_recheck",
            failureReason: "连接状态或项目授权已改变",
            updatedAt: now(),
          });
    for (const r of this.engine.store.all<ExecutionRequest>(
      "execution_request",
    ))
      if (
        r.connectionId === id &&
        r.state === "pending" &&
        (lifecycle || removed.includes(r.projectId))
      )
        this.engine.store.put("execution_request", {
          ...r,
          state: "cancelled",
          closeReason: "连接停用或项目授权已改变",
        });
    for (const r of runs) {
      const t = this.engine.store.get<Task>("task", r.taskId);
      if (lifecycle || removed.includes(t.projectId)) {
        this.engine.store.put("run", { ...r, publicationRevoked: true });
        if (this.engine.active?.runId === r.id) await this.engine.stop(r.id);
      }
    }
    for (const projectId of new Set([
      ...(c.projectIds ?? []),
      ...(changed.projectIds ?? []),
    ]))
      this.engine.bus.emit("project-event", { projectId });
    return changed;
  }
  async check(id: string, actor: string) {
    const c = this.get(id, actor);
    if((c as AgentConnection & {runtimeAcceptanceId?:string}).runtimeAcceptanceId)throw Error('候选入口只能使用独立候选检查，不能覆盖正式记录');
    this.engine.assertNativeHostConnection(c);
    if(c.deviceId!=="local-mac")throw Error("请在连接所属设备运行 device -- check；不会使用服务器主机登录");
    if (c.state !== "enabled") throw Error("请先启用连接");
    if (
      this.checking ||
      this.engine.store.all<Run>("run").some((r) => active.has(r.state))
    )
      throw Error("有执行或检查进行中，请稍后检查");
    this.checking = true;
    const assertUnchanged = () => {
      if(JSON.stringify(this.get(c.id,actor))!==JSON.stringify(c))
        throw Error('检查期间连接已变化；保留新设置，请重新检查');
    };
    try {
      if(c.agent === 'deepseek-harness') {
        if(this.engine.simulated) throw Error('模拟服务不能生成真实DSH检查证明');
        const cwd=join(this.engine.root,'tmp'); await mkdir(cwd,{recursive:true,mode:0o700});
        const driver=createDeepSeekDriver(this.engine.root,c);
        const info=await driver.inspect(cwd), prepared=await driver.prepare(cwd,c.defaultModel), catalog=await driver.models(cwd);
        assertUnchanged();
        // A repeated empty-session check neither grants acceptance nor erases
        // existing exact managed acceptance. RuntimeIntegration revalidates its
        // release identity/records before every preview and execution.
        const accepted=!!c.runtimeRef && !!c.runtimeIdentity && c.releaseState==='ready' && c.realTaskVerified===true &&
          c.verificationFingerprint===prepared.verificationFingerprint;
        return this.engine.store.put('agent_connection',{...c,info,...catalog,health:'ready',checkedAt:now(),
          productId:c.agent,executionKind:'native-agent',verificationFingerprint:prepared.verificationFingerprint,
          realTaskVerified:accepted,releaseState:accepted?'ready':'verification_only',
          capabilityReport:{installation:'supported',authentication:'unknown',modelCatalog:'unknown',controlledTools:'supported',
            start:'unknown',events:'unknown',stop:'unknown',reconcile:'unsupported',...(accepted?c.capabilityReport:{})}} satisfies AgentConnection);
      }
      if (c.agent === "model-api") return await new ApiConnections(this).check(c);
      if (c.agent === 'zcode') {await checkZCodeConnection(this,{connectionId:id,actor});return this.get(c.id,actor);}
      if (c.agent === "qoder-cn") {
        if (this.engine.simulated) throw Error("模拟检查不能产生真实 Qoder 权限证据");
        const report = await checkQoderCN(this.engine.root, c.defaultModel);
        assertUnchanged();
        this.applyQoderCheck(report, {connectionId: id, actor});
        return this.get(c.id, actor);
      }
      if (this.engine.simulated) {
        return this.engine.store.put("agent_connection", {
          ...c,
          health: "ready",
          checkedAt: now(),
          realTaskVerified: false,
          defaultModel: c.defaultModel || "simulated-a",
          models: [
            { id: "simulated-a", name: "模拟模型 A", supportedReasoningEfforts: ["low", "medium", "high"], defaultReasoningEffort: "medium" },
            { id: "simulated-b", name: "模拟模型 B", supportedReasoningEfforts: ["none", "low", "medium"], defaultReasoningEffort: "medium" },
          ],
          modelSource: "模拟连接器，不代表真实接入",
        });
      }
      const cwd = join(this.engine.root, "tmp");
      await mkdir(cwd, { recursive: true });
      const driver = agentDrivers.get(c.agent);
      if (c.quotaGroup !== driver.quotaGroup)
        throw Error("连接额度组与产品适配器不一致");
      const info = await driver.inspect(cwd);
      if (!info.protocol) throw Error(info.detail);
      const session = await driver.prepare(cwd);
      if (!session.controlledTools) throw Error("受控工具验证失败");
      const catalog = await driver.models(cwd);
      if (!catalog.models.length) throw Error("未获得模型列表，不能选择模型");
      if (c.defaultModel && !catalog.models.some((m) => m.id === c.defaultModel))
        throw Error("原选模型不在当前目录中；保留原选择，请核实后明确更改，不自动换用其他模型");
      const defaultModel = c.defaultModel || session.model;
      if (!defaultModel || !catalog.models.some((m) => m.id === defaultModel))
        throw Error("当前模型不在此入口的模型列表中");
      const selectedSession = await driver.prepare(cwd, defaultModel);
      const inheritedInstructions = [
        ...new Set([
          ...("loadedInstructions" in session
            ? session.loadedInstructions ?? []
            : []),
          ...("loadedInstructions" in selectedSession
            ? selectedSession.loadedInstructions ?? []
            : []),
        ]),
      ].sort();
      info.inheritedInstructions = inheritedInstructions;
      info.inheritedInstructionSnapshots = await snapshotInstructionSources(
        inheritedInstructions,
      );
      assertUnchanged();
      info.model = defaultModel;
      const configChanged =
        c.info &&
        (c.info.version !== info.version ||
          c.info.provider !== info.provider ||
          JSON.stringify(c.info.inheritedInstructionSnapshots ?? []) !==
            JSON.stringify(info.inheritedInstructionSnapshots ?? []));
      const configVersion = (c.configVersion ?? 1) + (configChanged ? 1 : 0);
      if (configChanged)
        for (const r of this.engine.store.all<ExecutionRequest>(
          "execution_request",
        )) {
          if (r.connectionId === c.id && r.state === "pending")
            this.engine.store.put("execution_request", {
              ...r,
              state: "expired",
              closeReason: "运行时版本、供应商或继承说明文件改变，请重新预览",
            });
        }
      if (configChanged)
        for (const binding of this.engine.store.all<any>("session_binding"))
          if (binding.connectionId === c.id)
            this.engine.store.put("session_binding", {
              ...binding,
              status: "needs_recheck",
              failureReason: "运行时版本或继承说明文件已改变",
              updatedAt: now(),
            });
      this.engine.store.put("agent", info);
      const realTaskVerified = this.engine.store.all<Run>("run").some((run) =>
        run.connectionId === c.id && !run.simulated && run.state === "succeeded");
      return this.engine.store.put("agent_connection", {
        ...c,
        info,
        productId: c.agent,
        executionKind: "native-agent",
        realTaskVerified,
        capabilityReport: {
          installation: "supported",
          authentication: "supported",
          modelCatalog: "supported",
          controlledTools: "supported",
          start: realTaskVerified ? "supported" : "unknown",
          events: realTaskVerified ? "supported" : "unknown",
          stop: info.capabilities.cancel ? "supported" : "unknown",
          reconcile: info.capabilities.reconcile ? "supported" : "unsupported",
        },
        configVersion,
        health: "ready",
        checkedAt: now(),
        defaultModel,
        ...catalog,
      });
    } catch (e: any) {
      // A check can outlive a rename, permission/model edit, disable or removal.
      // Failure diagnostics may replace only the snapshot actually checked.
      // In particular, never restore the old scope from the captured `c`.
      let current:AgentConnection;
      try {current=this.get(c.id,actor);} catch {throw Error('检查期间连接已移除或所属账号变化；未覆盖新设置');}
      if(JSON.stringify(current)!==JSON.stringify(c)) throw Error('检查期间连接已变化；保留新设置，请重新检查');
      const providerUnavailable=c.agent==='zcode'&&e instanceof ZCodeProviderNotReadyError;
      const failureDetail=providerUnavailable?new ZCodeProviderNotReadyError().message:undefined;
      this.engine.store.put("agent_connection", {
        ...c,
        realTaskVerified:false,
        ...(providerUnavailable?{realTaskVerified:false,info:{
          id:c.agent,name:c.info?.name??'ZCode',version:c.info?.version??'未核对',provider:c.info?.provider??'未核对',
          model:c.defaultModel??'未选择模型',quotaGroup:c.quotaGroup,available:false,protocol:false,
          detail:failureDetail!,checkedAt:now(),capabilities:{tools:false,cancel:false,reconcile:false},
        }}:{}),
        health: "unavailable",
        checkedAt: now(),
        capabilityReport: {
          installation: "unknown", authentication: "unknown",
          modelCatalog: "unknown", controlledTools: "unknown",
          start: "unknown", events: "unknown", stop: "unknown",
          reconcile: "unknown",
        },
      });
      throw Error(`接入检查失败：${failureDetail??e.message}`);
    } finally {
      this.checking = false;
      this.engine.bus.emit("authorization-changed");
    }
  }
  applyQoderCheck(report: AgentProductStatus, target?: {connectionId: string; actor: string}) {
    this.engine.assertNativeHost();
    if (report.id !== "qoder-cn") throw Error("检查报告不属于 Qoder CN");
    let prior: AgentConnection | undefined;
    if (target) {
      prior = this.get(target.connectionId, target.actor);
      if (prior.agent !== "qoder-cn" || prior.ownerId !== "local-owner" || prior.deviceId !== "local-mac" ||
          prior.deviceLocalConnectionId || (prior as AgentConnection & {runtimeAcceptanceId?: string}).runtimeAcceptanceId ||
          prior.state !== "enabled" || (prior as any).removal)
        throw Error("原 Qoder 本机连接不匹配；未改用其他连接");
    } else {
      // The product-level setup route has no connection id. It may provision
      // its first entry or refresh a unique local entry, never guess among ids.
      const matches = this.engine.store.all<AgentConnection>("agent_connection").filter(c =>
        c.agent === "qoder-cn" && c.ownerId === "local-owner" && c.deviceId === "local-mac" &&
        !c.deviceLocalConnectionId && !(c as AgentConnection & {runtimeAcceptanceId?: string}).runtimeAcceptanceId && !(c as any).removal);
      if (matches.length > 1) throw Error("有多个 Qoder 本机连接，请从准确的原连接执行检查");
      prior = matches.at(0);
      if (!prior && this.engine.store.all<AgentConnection>("agent_connection").some(c => c.id === "agent-connection-qoder-cn"))
        throw Error("Qoder 默认连接标识已被其他身份占用；未覆盖或新建连接");
    }
    this.engine.store.put("product_inspection", report);
    if (!prior && report.authenticated !== true) return;
    const fingerprint = qoderFingerprint(report), safe = qoderSafetyReady(report, this.engine.simulated);
    const changed = Boolean(prior && (prior.verificationFingerprint !== fingerprint || !safe));
    const info = { id: "qoder-cn" as const, name: "Qoder CN", version: report.version ?? "未知", provider: "Qoder CN 账号（余量未知）",
      model: report.sessionModel ?? "未知", available: report.installed, protocol: report.protocolChecked, detail: report.detail,
      quotaGroup: "qoder-cn-account", checkedAt: report.checkedAt,
      capabilities: { tools: safe, cancel: false, reconcile: false } };
    const c: AgentConnection = { id: prior?.id ?? "agent-connection-qoder-cn", agent: "qoder-cn", ownerId: "local-owner", createdAt: now(),
      name: "我的 Mac Qoder CN", deviceId: "local-mac", projectIds: [], state: "enabled", ...prior,
      productId: "qoder-cn", executionKind: "native-agent", quotaGroup: "qoder-cn-account", info,
      health: safe ? "ready" : "unavailable", checkedAt: report.checkedAt,
      releaseState: safe && !changed ? prior?.releaseState ?? "verification_only" : "verification_only",
      realTaskVerified: safe && !changed ? prior?.realTaskVerified ?? false : false,
      configVersion: (prior?.configVersion ?? 1) + (changed ? 1 : 0), verificationFingerprint: fingerprint,
      defaultModel: prior?.defaultModel ?? (report.modelOptions?.some(m => m.id === "qfmodel") ? "qfmodel" : report.sessionModel),
      models: report.modelOptions ?? [], modelSource: "Qoder CN ACP 独立空会话；强度只属于已检查的当前模型",
      capabilityReport: { installation: report.installed ? "supported" : "unknown", authentication: report.authenticated === true ? "supported" : "unknown",
        modelCatalog: report.modelCatalogChecked ? "supported" : "unknown", controlledTools: safe ? "supported" : "unknown",
        start: "unknown", events: "unknown", stop: "unknown", reconcile: "unsupported" },
    };
    this.engine.store.put("agent_connection", c);
    this.engine.store.put("product_inspection", { ...report, executable: c.releaseState === "ready" && safe, realTaskVerified: c.realTaskVerified ?? false });
    if (changed) for (const request of this.engine.store.all<ExecutionRequest>("execution_request"))
      if (request.connectionId === c.id && request.state === "pending") this.engine.store.put("execution_request", {
        ...request, state: "expired", closeReason: "Qoder 版本／工具策略或权限证据改变，请重新检查与预览",
      });
    return c;
  }
}
