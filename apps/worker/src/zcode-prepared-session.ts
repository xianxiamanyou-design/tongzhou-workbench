import { randomUUID } from "node:crypto";
import { createZCodeSessionRestrictions } from "./zcode-policy.js";
import { createZCodeToolSession } from "./zcode-tool-session.js";
import { UncertainRunError } from "./connectors.js";

/** Narrow Host boundary. Implemented by the independently authenticated Host, not browser input. */
export interface ZCodeHostSessionApi {
  createSession(params: any): Promise<any>;
  setModel(params: any): Promise<any>;
  setThoughtLevel(params: any): Promise<any>;
  readSession(params: any): Promise<any>;
  sendPrompt(params: any): Promise<any>;
  disposeWorkspace(params: { workspacePath: string }): Promise<void>;
}

/** Preparation and single-send lifecycle only; ACK is deliberately not task completion. */
export async function prepareZCodeSession(host: ZCodeHostSessionApi, options: {
  workspacePath: string; providerId: string; modelId: string; effort?: string;
  tool?: (args: any) => Promise<any>;
}) {
  const target = { workspacePath: options.workspacePath };
  const bridge = options.tool ? await createZCodeToolSession(options.tool) : undefined;
  let sessionId: string | undefined;
  let sent = false;
  let stopping: Promise<void> | undefined;
  const stop = () => {
    bridge?.revoke();
    return stopping ??= (async () => {
      try { if (sessionId) await host.disposeWorkspace(target); }
      finally { await bridge?.close(); }
    })();
  };
  try {
    const initial = await host.createSession({ ...target, ...createZCodeSessionRestrictions(), ...bridge?.params });
    sessionId = initial?.session?.sessionId;
    if (typeof sessionId !== "string" || !sessionId) throw Error("ZCode 缺少会话标识");
    const selected = initial.settings?.model?.available?.find((m: any) =>
      m.ref?.providerId === options.providerId && m.ref?.modelId === options.modelId);
    if (!selected) throw Error("ZCode 所选模型不在实际目录中；未发送正文");
    if (options.effort && !selected.reasoning?.levels?.some((l: any) => l.value === options.effort))
      throw Error("ZCode 未报告支持此思考强度；未发送正文");
    const reasoningLevel = options.effort ?? selected.reasoning?.defaultLevel;
    await host.setModel({ ...target, sessionId, model: { providerId: options.providerId, modelId: options.modelId,
      ...(reasoningLevel ? { options: { reasoningLevel } } : {}) }, persistAsWorkspaceLastUsed: false });
    if (options.effort) await host.setThoughtLevel({ ...target, sessionId, thoughtLevel: options.effort, persistAsWorkspaceLastUsed: false });
    const snapshot = await host.readSession({ ...target, sessionId, runtimePolicy: "existing-only" });
    const actual = snapshot.settings?.model?.current;
    if (actual?.providerId !== options.providerId || actual?.modelId !== options.modelId ||
        (options.effort && actual.options?.reasoningLevel !== options.effort))
      throw Error("ZCode 会话模型或强度未生效；未发送正文");
    return {
      sessionId, sessionModel: actual, stop,
      async send(content: string) {
        if (sent || stopping) throw Error("ZCode 禁止重复发送或停止后发送");
        if (!content.trim() || Buffer.byteLength(content) > 256 * 1024) throw Error("ZCode 正文为空或超过限制");
        sent = true;
        const inputId = randomUUID();
        const ack = await host.sendPrompt({ ...target, sessionId, inputId, content });
        if (ack?.accepted !== true || ack.sessionId !== sessionId) throw Error("ZCode 未确认接收；状态需核实，不自动重试");
        return { accepted: true as const, inputId }; // Never claims generation has finished.
      },
    };
  } catch (error) {
    try { await stop(); } catch { throw new UncertainRunError("ZCode 准备失败且清理未确认；状态待核实"); }
    if (!sessionId) throw new UncertainRunError("ZCode 建会话未取得标识；状态待核实，不自动重试");
    throw error;
  }
}
