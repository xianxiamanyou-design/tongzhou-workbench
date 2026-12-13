import { mkdtemp, realpath, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { UncertainRunError, type Runtime, type RuntimeContext } from './connectors.js';
import { ZCodeRuntime, type ZCodeRunHost } from './zcode-runtime.js';

/** Server-owned transport provider; never populated from request bodies or project files. */
export type ZCodeHostFactory = () => Promise<{ api: ZCodeRunHost; close(): void | Promise<void> }>;

/** Production lifecycle wrapper. Registration remains gated on deployment verification. */
export class ZCodeManagedRuntime implements Runtime {
  private started = false;
  private cancelled = false;
  private inner?: ZCodeRuntime;
  private transport?: Awaited<ReturnType<ZCodeHostFactory>>;
  private transportClosing?:Promise<void>;
  constructor(private connect: ZCodeHostFactory, private providerId: string) {}
  private closeTransport() {
    // A close before connect finishes must not memoize an empty shutdown and
    // accidentally skip the transport that arrives after cancellation.
    if(!this.transport)return Promise.resolve();
    return this.transportClosing??=Promise.resolve().then(()=>this.transport!.close()).then(()=>{});
  }

  async start(ctx: RuntimeContext) {
    if (this.started) throw Error('ZCode 不允许重复启动');
    this.started = true;
    if (this.cancelled) return { output: '', stopped: true };
    if (ctx.resume || ctx.browserTool || ctx.role === 'plan')
      throw Error('ZCode 尚未验证续接、浏览器或计划模式；未连接 Host');
    if (!ctx.model) throw Error('缺少明确模型；未连接 Host');
    // Agent control plane must never discover project configuration or instructions.
    const workspace = await realpath(await mkdtemp(join(tmpdir(), 'relay-zcode-managed-')));
    let uncertain = false;
    try {
      this.transport = await this.connect();
      if (this.cancelled) return { output: '', stopped: true };
      this.inner = new ZCodeRuntime(this.transport.api, workspace, this.providerId);
      const guarded: RuntimeContext = { ...ctx, tool: async args => {
        if (this.cancelled) throw Error('停止后拒绝工具调用');
        // Existing engine handler owns membership, connection and file-scope authorization.
        return ctx.tool(args);
      }};
      const result = await this.inner.start(guarded);
      if (this.cancelled && !result.stopped)
        throw new UncertainRunError('ZCode 停止后到达结果；不自动发布');
      return result;
    } catch (error) {
      uncertain = error instanceof UncertainRunError;
      throw error;
    } finally {
      try{await this.closeTransport();}
      catch(cause){uncertain=true;throw new UncertainRunError('ZCode 传输退出状态待核实；未发布本次结果或自动重试',{cause});}
      finally{
        // No recursive deletion: preserve unknown executions, unconfirmed
        // transport shutdown, and unexpected runtime output.
        if (!uncertain) await rmdir(workspace).catch(() => {});
      }
    }
  }
  async cancel() {
    this.cancelled = true;
    await this.inner?.cancel();
  }
  close() { void this.cancel().catch(() => {}).then(()=>this.closeTransport()).catch(()=>{}); }
}
