import type { AgentConnection } from "./index.js";

// A reversible list deletion. The archived connection remains addressable by
// historical runs, but cannot receive new requests or keep project grants.
export type ManagedConnection = AgentConnection & {
  removal?: { id: string; at: string; by: string };
};
export type RemovedConnectionSummary = Pick<AgentConnection, "id" | "agent" | "name" | "defaultModel"> & {
  removal: NonNullable<ManagedConnection["removal"]>;
};

export function connectionStatus(c: AgentConnection): { tone: "ready" | "unavailable" | "unchecked"; label: string } {
  if (c.state === "archived") return { tone: "unavailable", label: "已归档，不可使用" };
  if (c.state === "disabled") return { tone: "unavailable", label: "已停用，不可使用" };
  if (c.health === "unavailable") return { tone: "unavailable", label: "检查未通过，暂不可使用" };
  if (c.state !== "enabled" || c.health !== "ready") return { tone: "unchecked", label: "尚待检查，当前可用性未确认" };
  if(c.deviceExecutionScope&&!c.deviceLocalConnectionId){
    return Date.parse(c.deviceExecutionScope.expiresAt)>Date.now()?{tone:'ready',label:c.deviceExecutionScope.goalPolicy?'已获文稿及同设备两步接力许可；仍需在线、准确授权及真实验收':'仅独立文稿及只读审阅；不支持默认聊天、Plan 或 Goal'}:{tone:'unavailable',label:'设备文稿许可已过期'};
  }
  if(c.deviceLocalConnectionId){
    if(!c.deviceGrant||c.deviceGrant.configVersion!==c.configVersion||Date.parse(c.deviceGrant.expiresAt)<=Date.now())return {tone:'unavailable',label:'设备本地许可已失效，请在所属设备重新授权'};
    return {tone:'ready',label:c.deviceExecutionScope?.goalPolicy?'已获文稿及同设备两步接力许可；仍需在线、准确授权及真实验收':'已获设备本地文稿试用许可；仍需在线及逐次确认，真实能力另行验收'};
  }
  if (c.agent === "qoder-cn" && c.releaseState !== "ready") return { tone: "unavailable", label: "仅限验收，尚未开放日常使用" };
  if (c.agent === 'deepseek-harness' && (c.releaseState !== 'ready' || !c.realTaskVerified || !c.runtimeRef || !c.runtimeIdentity))
    return {tone:'unchecked',label:'DSH 仅限候选验收，账号和任务尚未确认'};
  if (!c.defaultModel || !c.models?.some(m => m.id === c.defaultModel)) return { tone: "unavailable", label: "未选择有效的默认模型" };
  return { tone: "ready", label: "连接已检查，可提交请求；不保证当前额度或所有模型能力均已验收" };
}
