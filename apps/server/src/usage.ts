import type {
  AgentConnection,
  UsageSnapshot,
  Run,
} from "../../../packages/contracts/src/index.js";
import type { Collab } from "./collab.js";
import { readAccountUsage, unsupportedAccountUsage } from "../../worker/src/account-usage.js";
import { now } from "./store.js";
const remoteUsage=(c:AgentConnection)=>c.deviceId!=="local-mac" ? {
 source:"执行设备额度尚未接通",status:"unknown" as const,buckets:[],
 detail:"此连接不属于协作服务所在设备，不能查询或沿用本机账号额度。请在所属设备核对；不会改用本机登录。",
} : undefined;
const usageKey=(c:AgentConnection)=>c.deviceId==='local-mac'?`${c.ownerId}:${c.quotaGroup}`:JSON.stringify(['device',c.ownerId,c.deviceId??null,c.quotaGroup]);
export class Usage {
  private closed = false;
  private pending = new Map<string, Promise<UsageSnapshot>>();
  constructor(
    public collab: Collab,
    public reader = readAccountUsage,
  ) {
    collab.engine.beforeExecution = async (run) => {
      const c = collab.store.get<AgentConnection>(
        "agent_connection",
        run.connectionId!,
      );
      const u = await this.refresh(c.id, c.ownerId);
      if (
        c.quotaGroup === "gpt-subscription" &&
        (u.stale || u.status === "unknown")
      )
        throw Error("尚不能核实共享 GPT 额度；未启动模型，请手动刷新后再试");
      if (!u.stale && u.status === "exhausted")
        throw Error("已知账号额度耗尽；未启动模型，不切换入口或付费");
    };
    collab.engine.bus.on("run-settled", (runId: string) => {
      if (this.closed) return;
      const r = collab.store.get<Run>("run", runId);
      if (r.connectionId) {
        const c = collab.store.get<AgentConnection>(
          "agent_connection",
          r.connectionId,
        );
        void this.refresh(c.id, c.ownerId).catch(() => {});
      }
    });
  }
  private connection(key: string, actor: string) {
    const c = this.collab.store.get<AgentConnection>("agent_connection", key);
    if (this.collab.engine.serviceMode === "friends" && (!c.deviceLocalConnectionId || !c.deviceId || c.deviceId === "local-mac"))
      throw Object.assign(Error("内测服务仅显示已配对设备额度信息"), { statusCode: 403 });
    if (c.ownerId !== actor)
      throw Object.assign(Error("额度详情仅连接所有者可见"), {
        statusCode: 403,
      });
    return c;
  }
  private windowsNative(c: AgentConnection) {
    return this.collab.engine.hostPlatform === 'win32' && c.agent !== 'model-api' &&
      !(c.deviceLocalConnectionId && c.deviceId && c.deviceId !== 'local-mac');
  }
  private key(c: AgentConnection) {
    // Keep historical Mac snapshots intact, but never attach them to a host
    // now running Windows or collapse its unverified native entries together.
    return this.windowsNative(c) ? JSON.stringify(['unsupported-windows-host', c.ownerId, c.id]) : usageKey(c);
  }
  private unavailableUsage(c: AgentConnection) {
    return this.windowsNative(c) ? {
      source: 'Windows 原生设备额度尚未接通', status: 'unknown' as const, buckets: [],
      detail: '请通过“添加连接”的设备路径完成 Windows 检查与真机验收。旧 Mac 官方额度快照不能用于此主机，不会查询 Mac 登录。',
    } : remoteUsage(c);
  }
  private cached(c: AgentConnection, key: string) {
    const old = this.collab.store.all<UsageSnapshot>("usage_snapshot").find(s => s.id === key);
    const unsupported = this.unavailableUsage(c) ?? unsupportedAccountUsage(c) ?? (c.agent === "zcode" && old && !old.source.startsWith("ZCode Host usageStats/") ? {
      source: "ZCode Host 额度尚待刷新", status: "unknown" as const, buckets: [], detail: "等待独立 Host 返回官方额度，不沿用其他 Agent 的数据。"
    } : undefined);
    // Discard legacy misrouted balances before display, cache reuse or failure fallback.
    if (old && unsupported) {
      const clean: UsageSnapshot = {
        id: key, ownerId: c.ownerId, connectionId: c.id, quotaGroup: c.quotaGroup,
        checkedAt: old.checkedAt, attemptedAt: old.attemptedAt,
        simulated: false, stale: false, ...unsupported,
      };
      this.collab.store.put("usage_snapshot", clean);
      return clean;
    }
    return old;
  }
  view(key: string, actor: string) {
    const c = this.connection(key, actor),
      k = this.key(c);
    const stored = this.cached(c, k);
    const runs = this.collab.store
      .all<Run>("run")
      .filter((r) => r.connectionId === key);
    const measured = runs.filter(
      (r) =>
        !r.simulated &&
        r.usageEvidence?.scope === "run" &&
        r.usageEvidence.totalTokens !== undefined,
    );
    const sharedConnections = this.collab.store.all<AgentConnection>("agent_connection").filter(a => a.ownerId === actor &&
      (this.collab.engine.serviceMode !== "friends" || (!!a.deviceLocalConnectionId && !!a.deviceId && a.deviceId !== "local-mac")) &&
      (c.sharedSubscriptionGroupId ? a.sharedSubscriptionGroupId === c.sharedSubscriptionGroupId :
        !a.sharedSubscriptionGroupId && (this.windowsNative(c) ? a.id === c.id : a.deviceId === c.deviceId && a.quotaGroup === c.quotaGroup)));
    const sharedIds = new Set(sharedConnections.map(a => a.id));
    const groupRuns = this.collab.store.all<Run>("run").filter(r => r.connectionId && sharedIds.has(r.connectionId));
    return {
      snapshot: stored
        ? {
            ...stored,
            stale:
              stored.stale ||
              Date.now() - Date.parse(stored.checkedAt) > 120000,
          }
        : null,
      sharedWith: sharedConnections.map(a => a.name ?? a.agent),
      sharedSubscriptionDeclared: !!c.sharedSubscriptionGroupId,
      sharedUsage: {
        calls: groupRuns.filter(r => !r.simulated).length,
        simulatedCalls: groupRuns.filter(r => r.simulated).length,
        durationMs: groupRuns.filter(r => !r.simulated && r.endedAt).reduce((n, r) => n + Math.max(0, Date.parse(r.endedAt!) - Date.parse(r.createdAt)), 0),
      },
      local: {
        calls: runs.filter((r) => !r.simulated).length,
        simulatedCalls: runs.filter((r) => r.simulated).length,
        durationMs: runs
          .filter((r) => !r.simulated && r.endedAt)
          .reduce(
            (n, r) =>
              n + Math.max(0, Date.parse(r.endedAt!) - Date.parse(r.createdAt)),
            0,
          ),
        tokens: measured.length
          ? measured.reduce((n, r) => n + r.usageEvidence!.totalTokens!, 0)
          : null,
        measuredRuns: measured.length,
        credits: null,
      },
      inspectSource: this.unavailableUsage(c)?.source ?? unsupportedAccountUsage(c)?.source ?? (
        c.agent === "hermes"
          ? "Hermes usage / openai-codex"
          : c.agent === "model-api"
            ? c.api?.provider === "deepseek"
              ? "DeepSeek 官方余额接口"
              : "兼容 API 无统一余额查询"
            : c.agent === "codex"
              ? "Codex App Server"
              : c.agent === "zcode" ? "ZCode Host usageStats/getEntitlementSnapshot" : "Qoder CN get_usage_info"),
    };
  }
  async refresh(key: string, actor: string) {
    if (this.closed) throw Error("额度查询已随服务关闭");
    const c = this.connection(key, actor),
      k = this.key(c);
    const old = this.cached(c, k);
    // Rate limit and collapse queries by account, not by product icon.
    if (old && Date.now() - Date.parse(old.attemptedAt) < 30000) return old;
    if (this.pending.has(k)) return this.pending.get(k)!;
    const promise = (async () => {
      let snapshot: UsageSnapshot;
      const base = {
        id: k,
        ownerId: actor,
        connectionId: key,
        quotaGroup: c.quotaGroup,
        checkedAt: now(),
        attemptedAt: now(),
        simulated: this.collab.engine.simulated,
      };
      try {
        const result = this.unavailableUsage(c) ?? unsupportedAccountUsage(c) ?? (this.collab.engine.simulated
          ? {
              source: "模拟额度（不代表真实账户）",
              status: "available" as const,
              buckets: [
                { label: "模拟窗口", remaining: 50, total: 100, unit: "%" },
              ],
              detail: "仅用于流程验证",
              plan: "模拟",
            }
          : await this.reader(c, this.collab.engine.root));
        snapshot = { ...base, ...result, stale: false };
      } catch (error: any) {
        snapshot = {
          ...base,
          ...old,
          attemptedAt: base.attemptedAt,
          stale: true,
          source: old?.source ?? "未取得官方查询结果",
          status: old?.status ?? "unknown",
          buckets: old?.buckets ?? [],
          detail: /超时|timeout|timed out/i.test(String(error?.message))
            ? "官方额度查询超时；保留旧值，不视为零，也不等同于登录失效。30 秒后可手动刷新"
            : "最近查询未取得可靠结果；保留旧值，不视为零。可手动刷新，或到官方账户页面核实",
        };
      }
      if (!this.closed) {
        const current = this.connection(key, actor);
        if (
          current.configVersion !== c.configVersion ||
          current.quotaGroup !== c.quotaGroup || current.deviceId!==c.deviceId
        )
          throw Error("查询期间连接配置已改变；旧账户结果已丢弃，请重新刷新");
        this.collab.store.put("usage_snapshot", snapshot);
      }
      return snapshot;
    })();
    this.pending.set(k, promise);
    try {
      return await promise;
    } finally {
      this.pending.delete(k);
    }
  }
  close() {
    this.closed = true;
  }
}
