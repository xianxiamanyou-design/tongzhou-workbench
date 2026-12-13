import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

export class ZCodeProtocolError extends Error {
  constructor(public readonly code?: number) {
    super("ZCode 协议返回错误；未自动重试");
  }
}

/** ZCode's NDJSON envelope deliberately has no ACP initialize/jsonrpc field. */
export class ZCodeClient {
  private next = 0;
  private closed = false;
  private buffer = "";
  private decoder = new StringDecoder("utf8");
  private pending = new Map<number, {
    resolve(value: unknown): void; reject(error: Error): void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  constructor(
    private input: Readable,
    private output: Writable,
    private event: (method: string, params: unknown) => void = () => {},
    private timeout = 30000,
    private limit = 1024 * 1024,
  ) {
    input.on("data", this.onData);
    input.on("end", this.onClose);
    input.on("close", this.onClose);
    input.on("error", this.onClose);
    output.on("error", this.onClose);
    output.on("close", this.onClose);
  }
  request(method: string, params: unknown, timeout = this.timeout): Promise<unknown> {
    if (this.closed) return Promise.reject(Error("ZCode 通信已关闭；执行状态需核实"));
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.close(), timeout);
      this.pending.set(id, { resolve, reject, timer });
      try { this.send({ id, method, params }); } catch { this.close(); }
    });
  }
  private send(message: unknown) {
    if (this.closed) throw Error("ZCode 通信已关闭");
    const line = JSON.stringify(message) + "\n";
    if (Buffer.byteLength(line) > this.limit) throw Error("ZCode 消息超过限制");
    this.output.write(line, error => { if (error) this.close(); });
  }
  private onData = (chunk: Buffer | string) => {
    this.buffer += typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    let index: number;
    while (!this.closed && (index = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, index); this.buffer = this.buffer.slice(index + 1);
      if (Buffer.byteLength(line) > this.limit) return this.close();
      if (!line.trim()) continue;
      try { this.receive(JSON.parse(line)); } catch { this.close(); }
    }
    if (Buffer.byteLength(this.buffer) > this.limit) this.close();
  };
  private receive(message: any) {
    if (!message || typeof message !== "object" || Array.isArray(message)) throw Error("Invalid message");
    if (typeof message.method === "string") {
      if ("result" in message || "error" in message) throw Error("Ambiguous envelope");
      if (message.id === undefined) { this.event(message.method, message.params); return; }
      if (typeof message.id !== "string" && typeof message.id !== "number") throw Error("Invalid ID");
      // This is an explicit, synchronous settings response, never an approval.
      // Unknown reverse methods (including account material and tool permissions)
      // are denied; no personal secrets or global settings are supplied here.
      if (message.method === "session/requestRuntimePreferences") {
        this.send({ id: message.id, result: {
          memoryEnabled: false, nativeSearchEnhancementsEnabled: false,
          askUserQuestionAutoResolutionEnabled: false,
        } });
      } else this.send({ id: message.id, error: { code: -32601, message: "Client method not enabled" } });
      return;
    }
    if (typeof message.id !== "number" || (("result" in message) === ("error" in message)))
      throw Error("Invalid response");
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id); clearTimeout(pending.timer);
    if ("error" in message) pending.reject(new ZCodeProtocolError(
      typeof message.error?.code === "number" ? message.error.code : undefined,
    ));
    else pending.resolve(message.result);
  }
  private onClose = () => this.close();
  close() {
    if (this.closed) return;
    this.closed = true; this.buffer = "";
    this.input.off("data", this.onData);
    this.input.off("end", this.onClose);
    this.input.off("close", this.onClose);
    // Retain error listeners to absorb late pipe errors during process cleanup.
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(Error("ZCode 通信已关闭；执行状态需核实"));
    }
    this.pending.clear();
  }
}
