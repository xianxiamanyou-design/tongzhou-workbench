export interface BrowserRunnerEvidence {
  type: "action" | "blocked" | "error";
  action?: string;
  result: string;
  passed?: boolean;
}
/** Keep asynchronous page events between commands, without an unbounded log buffer. */
export class BrowserEvidenceBuffer {
  private items: BrowserRunnerEvidence[] = [];
  private dropped = 0;
  add(item: BrowserRunnerEvidence) {
    if (this.items.length < 99) this.items.push(item);
    else this.dropped++;
  }
  drain(): BrowserRunnerEvidence[] {
    const result = this.items;
    this.items = [];
    if (this.dropped)
      result.push({
        type: "blocked",
        result: `页面事件超过本次响应限额，${this.dropped} 条未保留；证据覆盖不完整`,
      });
    this.dropped = 0;
    return result;
  }
}
