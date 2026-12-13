import { setTimeout as delay } from 'node:timers/promises';
import { UncertainRunError, type Runtime, type RuntimeContext } from './connectors.js';
import { prepareZCodeSession, type ZCodeHostSessionApi } from './zcode-prepared-session.js';
import { ZCodeRunEvents } from './zcode-run-events.js';

export interface ZCodeRunHost extends ZCodeHostSessionApi {
  readSessionEvents(params: any): Promise<any[]>;
}
/** Not registered for daily use until real task gates pass. Host transport is server-owned. */
export class ZCodeRuntime implements Runtime {
  private prepared?: Awaited<ReturnType<typeof prepareZCodeSession>>;
  private cancelled = false;
  private started = false;
  constructor(private host: ZCodeRunHost, private emptyWorkspace: string,
    private providerId: string, private pollMs = 250, private timeoutMs = 600000) {}
  async start(ctx: RuntimeContext) {
    if (this.started || ctx.resume || !ctx.model) throw Error('ZCode 不允许重复启动、续接或缺少模型');
    this.started = true;
    if (this.cancelled) return { output: '', stopped: true };
    let sent = false;
    let terminal = false;
    try {
      this.prepared = await prepareZCodeSession(this.host, { workspacePath: this.emptyWorkspace,
        providerId: this.providerId, modelId: ctx.model, effort: ctx.effort,
        ...(ctx.taskKind === 'discussion' ? {} : { tool: ctx.tool }) });
      if (this.cancelled) return { output: '', stopped: true };
      await ctx.session(this.prepared.sessionId);
      if (this.cancelled) return { output: '', stopped: true };
      ctx.event('effective_model',this.prepared.sessionModel.modelId);
      if(this.prepared.sessionModel.options?.reasoningLevel) ctx.event('effective_effort',this.prepared.sessionModel.options.reasoningLevel);
      const deadline = Date.now() + this.timeoutMs;
      // Mark before awaiting ACK: transport loss must never authorize a duplicate send.
      sent = true;
      const ack = await this.prepared.send(ctx.input);
      const events = new ZCodeRunEvents(this.prepared.sessionId, ack.inputId);
      while (!this.cancelled && Date.now() < deadline) {
        const batch = await this.host.readSessionEvents({ workspacePath: this.emptyWorkspace,
          sessionId: this.prepared.sessionId, afterSeq: Math.max(0, events.cursor), limit: 100 });
        if (this.cancelled) throw new UncertainRunError('ZCode 停止后到达结果；不自动发布');
        if (!Array.isArray(batch) || batch.length > 100) throw Error('ZCode 事件批次无效');
        for (const event of batch) {
          const outcome = events.accept(event);
          if (outcome) {
            terminal = true;
            await ctx.session(this.prepared.sessionId, outcome.turnId);
            ctx.event('text', outcome.output);
            return { output: outcome.output, stopped: outcome.stopped };
          }
        }
        await delay(this.pollMs);
      }
      throw new UncertainRunError('ZCode 已请求停止或超时；未取得远端终态');
    } catch (error) {
      if (sent && !terminal) throw new UncertainRunError('ZCode 未取得可信终态；不自动重试');
      throw error;
    } finally {
      try { await this.prepared?.stop(); }
      catch { throw new UncertainRunError('ZCode 本地进程清理未确认'); }
    }
  }
  async cancel() { this.cancelled = true; await this.prepared?.stop(); }
  close() { void this.cancel().catch(() => {}); }
}
