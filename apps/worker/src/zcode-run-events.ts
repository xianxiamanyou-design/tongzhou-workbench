import { createHash } from "node:crypto";

export type ZCodeOutcome = { output: string; stopped: boolean; turnId: string };
/** Consumes ordered history from the Host. Model text is never treated as a status signal. */
export class ZCodeRunEvents {
  private seen = new Map<string, string>();
  private turnId?: string;
  private lastSeq = -1;
  private outcome?: ZCodeOutcome;
  constructor(private sessionId: string, private inputId: string) {}
  get cursor() { return this.lastSeq; }
  accept(event: any): ZCodeOutcome | undefined {
    if (!event || event.sessionId !== this.sessionId) throw Error("ZCode 事件会话不匹配");
    if (typeof event.eventId !== "string" || !event.eventId || !Number.isSafeInteger(event.seq) || event.seq < 0)
      throw Error("ZCode 事件标识无效");
    const encoded = JSON.stringify(event);
    if (Buffer.byteLength(encoded) > 1024 * 1024) throw Error("ZCode 事件超过限制");
    const hash = createHash('sha256').update(encoded).digest('hex');
    if (this.seen.has(event.eventId)) {
      if (this.seen.get(event.eventId) !== hash) throw Error("ZCode 重复事件内容变化");
      return this.outcome;
    }
    if (event.seq <= this.lastSeq || this.seen.size >= 10000) throw Error("ZCode 事件乱序或数量超限");
    if (this.outcome) throw Error("ZCode 已结束后出现新事件；需核实");
    this.lastSeq = event.seq;
    this.seen.set(event.eventId, hash);
    const p = event.payload;
    if (event.type === 'turn.started') {
      if (this.turnId || p?.inputId !== this.inputId || typeof event.turnId !== 'string' || !event.turnId ||
          p.backgroundSource || (p.executionKind && p.executionKind !== 'agent'))
        throw Error("ZCode 运行起点未匹配本次输入");
      this.turnId = event.turnId;
    }
    if (['turn.completed', 'turn.failed'].includes(event.type)) {
      if (!this.turnId || event.turnId !== this.turnId || (p?.inputId !== undefined && p.inputId !== this.inputId))
        throw Error("ZCode 终态没有匹配本次运行");
      if (event.type === 'turn.failed') throw Error("ZCode 报告执行失败");
      if (!['success', 'cancelled'].includes(p?.resultType)) throw Error("ZCode 因限制或执行错误结束");
      if (typeof p.response !== 'string' || p.response.length > 200000) throw Error("ZCode 结果缺失或超过限制");
      this.outcome = { output: p.response, stopped: p.resultType === 'cancelled', turnId: this.turnId };
    }
    if (['permission.requested', 'userInput.requested'].includes(event.type))
      throw Error("ZCode 请求额外授权或澄清；当前适配未开放，不自动批准");
    return this.outcome;
  }
}
