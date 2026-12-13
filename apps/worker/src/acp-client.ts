import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

export class AcpRemoteError extends Error {
  constructor(
    public code: number | undefined,
    public authenticationRequired = false,
  ) {
    super("ACP 返回错误；未自动重试");
  }
}

/** Bounded newline JSON-RPC transport. No product commands or implicit approvals. */
export class AcpClient {
  private nextId = 0;
  private buffer = "";
  private decoder = new StringDecoder("utf8");
  private closed = false;
  private pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private onData = (chunk: Buffer | string) => {
    this.buffer +=
      typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    while (!this.closed) {
      const newline = this.buffer.indexOf("\n");
      if (newline < 0) break;
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (Buffer.byteLength(line) > this.limit) return this.close();
      if (!line.trim()) continue;
      try {
        this.receive(JSON.parse(line));
      } catch {
        this.close();
      }
    }
    if (Buffer.byteLength(this.buffer) > this.limit) this.close();
  };
  private onEnd = () => this.close();
  constructor(
    private input: Readable,
    private output: Writable,
    private notification: (method: string, params: unknown) => void = () => {},
    private timeoutMs = 5000,
    private limit = 1024 * 1024,
  ) {
    input.on("data", this.onData);
    input.on("end", this.onEnd);
    input.on("close", this.onEnd);
    input.on("error", this.onEnd);
    output.on("error", this.onEnd);
    output.on("close", this.onEnd);
  }
  private send(message: unknown) {
    if (this.closed) throw Error("ACP 通信已关闭；执行状态需核实");
    const line = JSON.stringify(message) + "\n";
    if (Buffer.byteLength(line) > this.limit) throw Error("ACP 消息超过限制");
    this.output.write(line, (error) => {
      if (error) this.close();
    });
  }
  request(
    method: string,
    params: unknown,
    timeoutMs = this.timeoutMs,
  ): Promise<unknown> {
    if (this.closed)
      return Promise.reject(Error("ACP 通信已关闭；执行状态需核实"));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.close(), timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.send({ jsonrpc: "2.0", id, method, params });
      } catch {
        this.close();
      }
    });
  }
  notify(method: string, params: unknown) {
    this.send({ jsonrpc: "2.0", method, params });
  }
  private receive(message: any) {
    if (!message || Array.isArray(message) || message.jsonrpc !== "2.0")
      throw Error("Invalid RPC envelope");
    if (typeof message.method === "string") {
      if (message.id !== undefined) {
        if (typeof message.id !== "string" && typeof message.id !== "number")
          throw Error("Invalid request ID");
        // This initial transport has no reverse-tool implementation. Fail closed,
        // including permission/fs/terminal requests; never echo untrusted details.
        this.send({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32601, message: "Client method not enabled" },
        });
      } else this.notification(message.method, message.params);
      return;
    }
    if (
      typeof message.id !== "number" ||
      "result" in message === "error" in message
    )
      throw Error("Invalid response");
    const pending = this.pending.get(message.id);
    if (!pending) return; // Late/duplicate responses never resolve another call.
    clearTimeout(pending.timer);
    this.pending.delete(message.id);
    if ("error" in message)
      pending.reject(
        new AcpRemoteError(
          typeof message.error?.code === "number"
            ? message.error.code
            : undefined,
          // Never retain vendor text (it can include login links or secrets).
          message.error?.code === -32000 &&
            (message.error?.data?.code === "AUTH_REQUIRED" ||
              /^Authentication required\.?$/i.test(
                message.error?.message ?? "",
              )),
        ),
      );
    else pending.resolve(message.result);
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.buffer = "";
    this.input.off("data", this.onData);
    this.input.off("end", this.onEnd);
    this.input.off("close", this.onEnd);
    // Retain error listeners until streams are disposed by their process owner.
    this.output.off("close", this.onEnd);
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(Error("ACP 通信中断或超时；执行状态需核实，未自动重试"));
    }
    this.pending.clear();
  }
}
