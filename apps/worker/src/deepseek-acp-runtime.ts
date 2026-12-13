import type { Readable, Writable } from "node:stream";
import { z } from "zod";
import { AcpClient } from "./acp-client.js";
import { UncertainRunError, type Runtime, type RuntimeContext } from "./connectors.js";
import { createToolBridge } from "./tool-bridge.js";
import { DEEPSEEK_CONTROLLED_ACP_VERSION, DEEPSEEK_SAFE_FAILURE_CODES, deepSeekPublicAcpText } from "./deepseek-acp-profile.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
class DeepSeekTerminalFailure extends Error {}
const failureDetails: Record<typeof DEEPSEEK_SAFE_FAILURE_CODES[number], string> = {
  ACCOUNT_SIGN_IN_REQUIRED: 'DSH需要账号授权；请在原连接授权本人账号，未切换账号或模型',
  ACCOUNT_TOKEN_INVALID: 'DSH账号授权已失效；请在原连接重新授权同一个账号，原连接和成果保留',
  AUTH: 'DSH认证未通过；请核对原连接的账号或官方API凭据，未切换账号来源',
  ACCOUNT_QUOTA: 'DSH报告当前账号额度不足；请到官方账号页核对，不会换账号或订阅',
  QUOTA: 'DSH报告当前调用额度不足；请到官方账号页核对，不会换账号或订阅',
  UNKNOWN_MODEL: 'DSH当前无法使用所选模型；请核对准确模型和账号权限，原模型保留',
  MODEL_UNSUPPORTED: 'DSH当前客户端不支持所选模型；请核对兼容版本，未自动换模型或安装',
  CLIENT_UPGRADE_REQUIRED: 'DSH报告所选模型需要更新客户端；请先检查兼容版本，未自动安装',
  TIMEOUT: 'DSH等待模型服务响应超时；请核对原任务和网络，调用用量仍以官方记录为准',
  TRANSPORT: 'DSH与模型服务通信失败；请核对原任务和网络，调用用量仍以官方记录为准',
};
const bindingSchema = z.object({ fingerprint: digest, provider: z.string().min(1).max(128), model: z.string().min(1).max(128) }).strict();
export type DeepSeekRuntimeBinding = z.infer<typeof bindingSchema>;
const observationSchema = z.object({
  identity: bindingSchema.extend({ version: z.literal(DEEPSEEK_CONTROLLED_ACP_VERSION), cwd: z.string().min(1) }).strict(),
  state: z.object({
    ready: z.boolean(), reason: z.string().min(1).max(100), toolCount: z.number().int().min(0).max(1),
    candidate: z.literal(true), taskVerified: z.literal(false), modelAuthentication: z.literal("unknown"),
    sessionId: z.string().min(1).max(512).optional(),
    observedTurn: z.object({ number: z.number().int().nonnegative(),
      terminal: z.enum(["completed", "aborted", "blocked", "error", "unknown"]).nullable(),
      toolCalls: z.number().int().nonnegative(), toolErrors: z.number().int().nonnegative(),
      failureCode: z.enum(DEEPSEEK_SAFE_FAILURE_CODES).optional(),
    }).strict().nullable(),
  }).strict(),
}).strict();

/** Launcher-owned control channel, not a vendor ACP notification or a webpage.
 * inspect must read the actual guard and verified installation/route identity.
 * close resolves only after the owned host and MCP transport have been reaped.
 * A boolean cached at launch or the ACP stopReason is not either implementation.
 */
export interface DeepSeekControlledHost {
  input: Readable;
  output: Writable;
  inspect(): Promise<unknown>;
  close(): Promise<void>;
}
export type DeepSeekControlledHostFactory = (options: {
  cwd: string; binding: Readonly<DeepSeekRuntimeBinding>;
  bridge: Readonly<{ path: string; token: string }>;
}) => Promise<DeepSeekControlledHost>;

/** Candidate worker adapter. The existing engine supplies its authorized tool
 * callback, persists session identity and owns versions/adoption. No vendor login,
 * credential discovery, reconnect, retry, arbitrary process path, or public
 * driver registration is introduced here. Installation/permission acceptance is
 * required separately before a production factory can be registered.
 */
export class DeepSeekAcpRuntime implements Runtime {
  private readonly binding: Readonly<DeepSeekRuntimeBinding>;
  private started = false;
  private cancelled = false;
  private promptSent = false;
  private sessionId?: string;
  private rpc?: AcpClient;
  private host?: DeepSeekControlledHost;
  private closing?: Promise<void>;
  private bridge?: Awaited<ReturnType<typeof createToolBridge>>;
  private cancelTimer?: ReturnType<typeof setTimeout>;
  constructor(private readonly connect: DeepSeekControlledHostFactory, binding: DeepSeekRuntimeBinding,
    private readonly timeouts = { control: 5000, prompt: 600000, cancel: 5000 }) {
    this.binding = Object.freeze(bindingSchema.parse(binding));
    if (Object.values(timeouts).some(n => !Number.isSafeInteger(n) || n < 1 || n > 600000))
      throw Error("DSH通信时限无效");
  }
  private async observe(cwd: string) {
    const current = observationSchema.parse(await this.host!.inspect());
    const actual = current.identity;
    if (actual.fingerprint !== this.binding.fingerprint || actual.provider !== this.binding.provider ||
        actual.model !== this.binding.model || actual.cwd !== cwd)
      throw Error("DSH程序、模型或工作副本发生变化，需重新检查");
    return current.state;
  }
  private shutdown() {
    // Cancel/close can precede a pending connection. Do not memoize an empty close.
    if (!this.host) return Promise.resolve();
    return this.closing ??= Promise.resolve().then(() => {
      this.rpc?.close(); this.host!.output.end();
      return this.host!.close();
    });
  }
  async start(ctx: RuntimeContext): Promise<{ output: string; stopped: boolean }> {
    if (this.started) throw Error("DSH本次运行已启动，不自动重复");
    this.started = true;
    if (this.cancelled) return { output: "", stopped: true };
    if (ctx.taskKind !== "document" || !["develop", "revise", "review"].includes(ctx.role) ||
        ctx.resume || ctx.browserTool || ctx.effort || ctx.inheritedInstructionSnapshots?.length)
      throw Error("DSH当前仅接受已授权文稿开发、修订和只读审阅，其他能力尚未验证");
    if (ctx.model !== this.binding.model || ctx.verificationFingerprint !== this.binding.fingerprint)
      throw Error("DSH准确模型或验收身份不匹配，未连接或发送正文");
    let output = "", dispatches = 0, pendingTools = 0, outputInvalid = false;
    try {
      this.bridge = await createToolBridge(async args => {
        if (this.cancelled || !this.promptSent) throw Error("DSH当前未获准调用任务工具");
        dispatches++; pendingTools++;
        try { return await ctx.tool(args); } finally { pendingTools--; }
      });
      if (this.cancelled) return { output, stopped: true };
      this.host = await this.connect({ cwd: ctx.cwd, binding: this.binding,
        bridge: Object.freeze({ path: this.bridge.path, token: this.bridge.token }) });
      if (this.cancelled) return { output, stopped: true };
      const ready = await this.observe(ctx.cwd);
      if (!ready.ready || ready.reason !== "ready" || ready.toolCount !== 1 || ready.sessionId || ready.observedTurn)
        throw Error("DSH受控工具或独立会话未就绪，未发送正文");
      this.rpc = new AcpClient(this.host.input, this.host.output, (method, params) => {
        if (method !== "session/update" || !this.sessionId || this.cancelled) return;
        const text = deepSeekPublicAcpText(params, this.sessionId);
        if (text === undefined) return;
        if (output.length + text.length > 200000) {
          outputInvalid = true; this.bridge?.revoke(); this.rpc?.close(); return;
        }
        output += text; ctx.event("text", text);
      }, this.timeouts.control);
      z.object({ protocolVersion: z.literal(1), agentInfo: z.object({
        name: z.literal("deepseek-harness-acp"), version: z.literal("0.0.1"),
      }).passthrough() }).passthrough().parse(await this.rpc.request("initialize", {
        protocolVersion: 1, clientInfo: { name: "tongzhou-controlled-candidate", version: "1" },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      }));
      // 0.0.1 is the reviewed wire implementation's constant, not the installed
      // product version or authentication evidence; observe checks those separately.
      if (this.cancelled) return { output, stopped: true };
      const session = z.object({ sessionId: z.string().min(1).max(512) }).passthrough().parse(
        await this.rpc.request("session/new", { cwd: ctx.cwd, mcpServers: [] }));
      this.sessionId = session.sessionId;
      await ctx.session(session.sessionId); // Durable platform ACK before first prompt.
      if (this.cancelled) return { output, stopped: true };
      const before = await this.observe(ctx.cwd);
      if (!before.ready || before.reason !== "ready" || before.toolCount !== 1 ||
          before.sessionId !== this.sessionId || before.observedTurn)
        throw Error("DSH会话或受控工具已变化，未发送正文");
      ctx.event("effective_model", this.binding.model); // Configured route, not a generation claim.
      if (this.cancelled) return { output, stopped: true };
      this.promptSent = true;
      let result: unknown, promptError: unknown;
      try { result = await this.rpc.request("session/prompt", {
        sessionId: this.sessionId, prompt: [{ type: "text", text: ctx.input }],
      }, this.timeouts.prompt); } catch (error) { promptError = error; }
      const final = await this.observe(ctx.cwd);
      if (outputInvalid || final.sessionId !== this.sessionId || !final.observedTurn?.terminal ||
          final.observedTurn.terminal === "unknown")
        throw new UncertainRunError("DSH正文已发送，但缺少准确终态；请核对原任务，不自动重试");
      const terminal = final.observedTurn;
      const stopReason = (result as { stopReason?: unknown } | undefined)?.stopReason;
      if (terminal.terminal === "aborted" && !promptError && stopReason === "cancelled") {
        ctx.event("stop_evidence", "DSH准确会话记录已中断；未将进程退出视为远端计费停止");
        return { output, stopped: true };
      }
      if (["error", "blocked"].includes(terminal.terminal!)) {
        const detail = terminal.terminal === 'error' && terminal.failureCode ? failureDetails[terminal.failureCode] : undefined;
        throw new DeepSeekTerminalFailure(detail ? `${detail}。本次任务失败，未自动重试。`
          : "DSH本次执行失败或被受控工具阻止；未自动重试，请查看原任务记录");
      }
      if (promptError || stopReason !== "end_turn" || this.cancelled || final.ready || final.reason !== "turn-ended" ||
          terminal.terminal !== "completed" || terminal.toolErrors !== 0 || pendingTools !== 0 || terminal.toolCalls !== dispatches)
        throw new UncertainRunError("DSH结束回执与平台工具记录不一致，不能登记成功；请核对原任务");
      return { output, stopped: false };
    } catch (error) {
      // Protocol errors or a lost side channel after prompt dispatch have no
      // usable terminal evidence. Do not infer remote stop from process exit.
      if (this.promptSent && !(error instanceof UncertainRunError) && !(error instanceof DeepSeekTerminalFailure))
        throw new UncertainRunError("DSH任务状态待核实；不会自动重试或发布成果");
      throw error;
    } finally {
      clearTimeout(this.cancelTimer);
      this.bridge?.revoke();
      try { await this.shutdown(); }
      catch { throw new UncertainRunError("DSH专属宿主退出未确认；不会发布成果或自动重试"); }
      finally { await this.bridge?.close(); }
    }
  }
  async cancel() {
    if (this.cancelled) return;
    this.cancelled = true; this.bridge?.revoke();
    if (this.promptSent && this.sessionId && this.rpc) {
      try { this.rpc.notify("session/cancel", { sessionId: this.sessionId }); } catch { this.rpc.close(); }
      this.cancelTimer = setTimeout(() => this.rpc?.close(), this.timeouts.cancel);
    }
  }
  close() { void this.cancel().then(() => this.shutdown()).catch(() => {}); }
}
