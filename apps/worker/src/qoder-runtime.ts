import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { AcpClient, AcpRemoteError } from "./acp-client.js";
import {
  checkQoderCN,
  qoderProcessConfig,
  qoderRelease,
} from "./qoder-process.js";
import {
  qoderSessionCatalog,
  requireQoderRuntimeEvidence,
} from "./qoder-policy.js";
import { createToolBridge } from "./tool-bridge.js";
import {
  UncertainRunError,
  type Runtime,
  type RuntimeContext,
} from "./connectors.js";

type Launch = { binary: string; args: string[]; env: NodeJS.ProcessEnv };
export class QoderRuntime implements Runtime {
  private rpc?: AcpClient;
  private child?: ReturnType<typeof spawn>;
  private bridge?: Awaited<ReturnType<typeof createToolBridge>>;
  private sessionId?: string;
  private cancelled = false;
  private promptSent = false;
  private force?: ReturnType<typeof setTimeout>;
  // The optional launch function is dependency injection for isolated tests, never web input.
  constructor(
    private root: string,
    private prepare?: (ctx: RuntimeContext) => Promise<Launch>,
  ) {}
  async start(ctx: RuntimeContext) {
    if (ctx.resume) throw Error("Qoder 暂不支持会话续接");
    if (!ctx.model) throw Error("Qoder 必须明确选择模型");
    let launch: Launch;
    if (this.prepare) launch = await this.prepare(ctx);
    else {
      const report = await checkQoderCN(this.root, ctx.model);
      requireQoderRuntimeEvidence(report, ctx.verificationFingerprint);
      launch = await qoderProcessConfig(this.root);
    }
    if (this.cancelled) return { output: "", stopped: true };
    const mcpServers: any[] = [];
    if (ctx.taskKind !== "discussion") {
      this.bridge = await createToolBridge(ctx.tool);
      mcpServers.push({
        name: "relay",
        command: process.execPath,
        args: [
          "--import",
          new URL(
            "../../../node_modules/tsx/dist/loader.mjs",
            import.meta.url,
          ).href,
          fileURLToPath(new URL("./mcp-stdio.ts", import.meta.url)),
        ],
        env: [
          { name: "RELAY_BRIDGE_SOCKET", value: this.bridge.path },
          { name: "RELAY_BRIDGE_TOKEN", value: this.bridge.token },
          // The task cwd is untrusted configuration input. Only the platform's
          // source-bound tsconfig may control its Node/tsx tool bridge.
          { name: "TSX_TSCONFIG_PATH", value: fileURLToPath(new URL("../../../tsconfig.json", import.meta.url)) },
        ],
      });
    }
    let output = "",
      closed = false;
    this.child = spawn(
      launch.binary,
      [
        ...launch.args,
        "--acp",
        "--model",
        ctx.model,
        ...(mcpServers.length
          ? ["--allowed-tools", "mcp__relay__workbench_tool"]
          : []),
      ],
      {
        cwd: ctx.cwd,
        env: launch.env,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "ignore"],
      },
    );
    const processClosed = new Promise<void>((resolve) =>
      this.child!.once("close", () => {
        closed = true;
        resolve();
      }),
    );
    this.rpc = new AcpClient(
      this.child.stdout!,
      this.child.stdin!,
      (method, p: any) => {
        if (method !== "session/update" || p?.sessionId !== this.sessionId)
          return;
        if (
          p.update?.sessionUpdate === "agent_message_chunk" &&
          p.update.content?.type === "text"
        ) {
          const text = p.update.content.text;
          if (
            typeof text !== "string" ||
            output.length + text.length > 200000
          ) {
            this.close();
            return;
          }
          output += text;
          ctx.event("text", text);
        }
        if (["tool_call", "tool_call_update"].includes(p.update?.sessionUpdate))
          ctx.event(
            "tool_activity",
            "Qoder 报告工具活动；文件证据以受控工具记录为准",
          );
      },
      30000,
    );
    this.child.once("error", () => this.rpc?.close());
    try {
      const init: any = await this.rpc.request("initialize", {
        protocolVersion: 1,
        clientInfo: { name: "relay-workbench", version: "0.2.0" },
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
      });
      if (
        init.protocolVersion !== 1 ||
        init.agentInfo?.name !== "qoder-cli-cn" ||
        init.agentInfo?.version !== qoderRelease
      )
        throw Error("Qoder 协议身份或版本不匹配");
      const session: any = await this.rpc.request("session/new", {
        cwd: ctx.cwd,
        mcpServers,
      });
      const catalog = qoderSessionCatalog(session);
      if (
        catalog.current !== ctx.model ||
        session.modes?.currentModeId !== "default"
      )
        throw Error("会话模型或权限模式不匹配，未发送正文");
      if (typeof session.sessionId !== "string") throw Error("缺少会话标识");
      this.sessionId = session.sessionId;
      if (ctx.effort) {
        if (!catalog.efforts?.includes(ctx.effort))
          throw Error("此模型未确认支持该思考强度");
        const changed: any = await this.rpc.request(
          "session/set_config_option",
          {
            sessionId: this.sessionId,
            configId: "reasoning_effort",
            value: ctx.effort,
          },
        );
        if (
          !changed.configOptions?.some(
            (o: any) =>
              o.id === "reasoning_effort" && o.currentValue === ctx.effort,
          )
        )
          throw Error("会话思考强度未确认，未发送正文");
      }
      await ctx.session(session.sessionId); // A configured route is NOT a reported generation model.
      ctx.event("effective_model", catalog.current);
      const observedEffort = ctx.effort ?? session.configOptions?.find((o: any) => o.id === "reasoning_effort")?.currentValue;
      if (typeof observedEffort === "string" && catalog.efforts?.includes(observedEffort as any))
        ctx.event("effective_effort", observedEffort);
      if (this.cancelled) return { output, stopped: true };
      this.promptSent = true;
      const result: any = await this.rpc.request(
        "session/prompt",
        {
          sessionId: this.sessionId,
          prompt: [{ type: "text", text: ctx.input }],
        },
        600000,
      );
      if (result.stopReason === "cancelled") {
        ctx.event("stop_evidence", "Agent 回报已取消");
        return { output, stopped: true };
      }
      if (result.stopReason !== "end_turn")
        throw Error("Qoder 未完整结束，不能登记成功");
      return { output, stopped: false };
    } catch (error) {
      if (this.promptSent && !(error instanceof AcpRemoteError))
        throw new UncertainRunError(
          "Qoder 正文已发送但结束状态待核实；不会自动重试",
        );
      throw error;
    } finally {
      clearTimeout(this.force);
      this.close();
      if (!closed) {
        this.force = setTimeout(() => this.signal("SIGKILL"), 1500);
        await processClosed;
      }
      clearTimeout(this.force);
      this.signal("SIGKILL"); // Also close any MCP descendants of this dedicated process group.
      ctx.event(
        "stop_evidence",
        "本次专属本地进程已退出；不据此推断远端请求已取消",
      );
      await this.bridge?.close();
    }
  }
  async cancel() {
    this.cancelled = true;
    this.bridge?.revoke();
    if (this.sessionId && this.rpc) {
      try {
        this.rpc.notify("session/cancel", { sessionId: this.sessionId });
      } catch {
        this.close();
      }
    }
    if (this.promptSent) this.force = setTimeout(() => this.close(), 5000);
  }
  private signal(signal: NodeJS.Signals) {
    try {
      if (this.child?.pid && process.platform !== "win32")
        process.kill(-this.child.pid, signal);
      else this.child?.kill(signal);
    } catch {
      /* The dedicated process group may already have exited. */
    }
  }
  close() {
    this.bridge?.revoke();
    this.rpc?.close();
    this.signal("SIGTERM");
  }
}
