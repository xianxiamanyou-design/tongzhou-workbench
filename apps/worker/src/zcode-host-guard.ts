const allowed = new Set([
  "initialize", "createSession", "listSessions", "readSession", "readSessionMessages", "readSessionEvents",
  "getWorkspaceRuntimeIdentity", "onDynamicSessionEvent", "setModel", "setThoughtLevel", "sendPrompt",
  "closeSession", "disposeWorkspace", "disposeAll", "disposeAllAndWait",
  "onAgentRuntimeLifecycle", "onAgentRuntimeRestarted", "hasActiveCuaOperationTurn",
  "listMcpServerStatuses",
]);
const sendFields = new Set(["workspacePath", "sessionId", "content", "inputId", "queryId", "messageId", "sessionTraceId"]);

/** Experimental Host facade: no desktop extensions, resume, raw V4 commands or native loops.
 * The returned facade is not a substitute for project authorization in the platform executor.
 */
export function restrictZCodeHostService<T extends object>(service: T): T {
  const created = new Map<string, string>();
  const sent = new Set<string>();
  const sessionMcp = new Map<string, unknown[]>();
  const stoppedWorkspaces = new Map<string, Promise<unknown>>();
  let unresolvedStops = 0;
  return new Proxy(service, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      if (!allowed.has(String(property))) return () => { throw Error("ZCode 独立入口未开放此能力"); };
      return (...args: any[]) => {
        const params = args[0];
        if (property === "listMcpServerStatuses") {
          if (!params || Object.keys(params).some(key => !["workspacePath", "sessionId"].includes(key)) ||
              created.get(params.sessionId) !== params.workspacePath || stoppedWorkspaces.has(params.workspacePath) || unresolvedStops > 0)
            throw Error("ZCode 工具检查只能使用本次会话固定配置");
          args[0] = { ...params, mcpServers: structuredClone(sessionMcp.get(params.sessionId) ?? []), mode: "connect" };
        }
        if (property === "disposeWorkspace") {
          if (!params || Object.keys(params).some(key => key !== "workspacePath"))
            throw Error("ZCode 停止仅接受本次工作区");
          const prior = stoppedWorkspaces.get(params.workspacePath);
          if (prior) return prior;
          if (![...created.values()].includes(params.workspacePath)) throw Error("ZCode 停止工作区未授权");
          unresolvedStops++;
          const stopping = Promise.resolve().then(() => value.apply(target, args)).then(result => {
            unresolvedStops--;
            return result;
          });
          stoppedWorkspaces.set(params.workspacePath, stopping);
          return stopping;
        }
        if (["initialize", "createSession", "listSessions", "onDynamicSessionEvent", "sendPrompt", "setModel", "setThoughtLevel", "closeSession", "readSession", "readSessionMessages", "readSessionEvents"].includes(String(property)) &&
            (stoppedWorkspaces.has(params?.workspacePath) || unresolvedStops > 0))
          throw Error("ZCode 工作区已停止或终止状态待核实；禁止重启");
        if (["readSession", "readSessionMessages", "readSessionEvents", "closeSession", "sendPrompt", "setModel", "setThoughtLevel"].includes(String(property))) {
          if (!params || created.get(params.sessionId) !== params.workspacePath)
            throw Error("ZCode 会话不属于本次独立入口");
          if (["workspaceIdentity", "remoteSessionId", "clientMode"].some(key => key in params))
            throw Error("ZCode 禁止覆盖会话路由");
        }
        if (["setModel", "setThoughtLevel"].includes(String(property)) && params.persistAsWorkspaceLastUsed === true)
          throw Error("ZCode 禁止修改工作区默认模型");
        if (["sendPrompt", "setModel", "setThoughtLevel"].includes(String(property))) {
          if (!params || created.get(params.sessionId) !== params.workspacePath || sent.has(params.sessionId))
            throw Error("ZCode 会话未授权或已经发送；禁止恢复和重复调用");
        }
        if (property === "sendPrompt") {
          if (Object.keys(params).some(key => !sendFields.has(key)) || typeof params.content !== "string" || !params.content.trim())
            throw Error("ZCode 发送请求包含未授权扩展字段");
          sent.add(params.sessionId);
        }
        if (property === "createSession") {
          const mcp = structuredClone(params.mcpServers ?? []);
          return Promise.resolve(value.apply(target, args)).then((snapshot: any) => {
            if (!snapshot?.session?.sessionId) throw Error("ZCode 会话标识缺失");
            created.set(snapshot.session.sessionId, params.workspacePath);
            sessionMcp.set(snapshot.session.sessionId, mcp);
            return snapshot;
          });
        }
        if (property === "readSession") args[0] = { ...params, runtimePolicy: "existing-only" };
        if (property === "closeSession") return Promise.resolve(value.apply(target, args)).then(closed => {
          if (closed === true) { created.delete(params.sessionId); sent.delete(params.sessionId); sessionMcp.delete(params.sessionId); }
          return closed;
        });
        return value.apply(target, args);
      };
    },
  });
}
