import { z } from "zod";
import type { ExecutionRequest, Run } from "../../../packages/contracts/src/index.js";
import type { ManagedConnection, RemovedConnectionSummary } from "../../../packages/contracts/src/connection-management.js";
import type { ManagedApiConnection } from "../../../packages/contracts/src/api-management.js";
import type { Connections } from "./connections.js";
import { id, now } from "./store.js";

const active = new Set(["queued", "running", "waiting_approval", "stopping", "unknown"]);
const conflict = (message: string) => Object.assign(Error(message), { statusCode: 409 });

/** Archive through the existing revocation path; never delete historical data,
 * native credentials or secret files as a side effect of tidying the list. */
export class ConnectionRemoval {
  constructor(private connections: Connections) {}
  private get store() { return this.connections.engine.store; }
  private idle(key: string) {
    if (this.connections.checking) throw conflict("正在检查连接，请检查结束后再操作");
    if (this.store.all<Run>("run").some(r => r.connectionId === key && active.has(r.state)))
      throw conflict("此连接仍有在途或状态待核实的运行；请先停止并核实结束，再删除或恢复");
  }
  list(actor: string): RemovedConnectionSummary[] {
    return this.connections.list(actor).filter(c => (c as ManagedConnection).removal).map(c => ({
      id: c.id, agent: c.agent, name: c.name, defaultModel: c.defaultModel,
      removal: (c as ManagedConnection).removal!,
    }));
  }
  async remove(key: string, actor: string, raw: unknown) {
    const data = z.object({ expectedConfigVersion: z.number().int().min(0), confirm: z.literal(true) }).strict().parse(raw);
    let c = this.connections.get(key, actor) as ManagedConnection & ManagedApiConnection;
    if (c.removal) return { removed: true }; // retry of the same deletion is inert
    if ((c.configVersion ?? 0) !== data.expectedConfigVersion)
      throw conflict("连接配置已改变，请刷新后重新确认删除");
    this.idle(key);
    if (c.state !== "archived") {
      if (c.state !== "disabled") await this.connections.update(key, actor, { state: "disabled" });
      await this.connections.update(key, actor, { state: "archived" });
    }
    this.idle(key);
    c = this.connections.get(key, actor) as ManagedConnection & ManagedApiConnection;
    if (c.state !== "archived") throw conflict("连接状态已变化，请刷新后重试");
    this.store.transaction(() => {
      this.store.put("agent_connection", {
        ...c, projectIds: [], removal: { id: id(), at: now(), by: actor },
        configVersion: (c.configVersion ?? 0) + 1,
        ...(c.apiManagement ? { apiManagement: { ...c.apiManagement, revision: c.apiManagement.revision + 1 } } : {}),
      });
      for (const r of this.store.all<ExecutionRequest>("execution_request"))
        if (r.connectionId === key && r.state === "pending") this.store.put("execution_request", {
          ...r, state: "cancelled", closeReason: "连接已删除；恢复也不会重新启动旧请求",
        });
      for (const b of this.store.all<any>("session_binding"))
        if (b.connectionId === key) this.store.put("session_binding", {
          ...b, status: "needs_recheck", failureReason: "连接已删除", updatedAt: now(),
        });
    });
    this.connections.engine.bus.emit("authorization-changed");
    for (const projectId of c.projectIds ?? []) this.connections.engine.bus.emit("project-event", { projectId });
    return { removed: true };
  }
  restore(key: string, actor: string, raw: unknown) {
    const data = z.object({ removalId: z.guid() }).strict().parse(raw);
    const c = this.connections.get(key, actor) as ManagedConnection & ManagedApiConnection;
    if (!c.removal || c.removal.id !== data.removalId)
      throw conflict("删除记录已经改变，请刷新列表后再恢复");
    this.idle(key);
    this.store.put("agent_connection", {
      ...c, removal: undefined, state: "disabled", projectIds: [], health: "unchecked", checkedAt: undefined,
      configVersion: (c.configVersion ?? 0) + 1,
      ...(c.apiManagement ? { apiManagement: { ...c.apiManagement, revision: c.apiManagement.revision + 1 } } : {}),
    });
    this.connections.engine.bus.emit("authorization-changed");
    return { restored: true };
  }
}
