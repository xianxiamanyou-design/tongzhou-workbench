import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
export class RpcDisconnectedError extends Error {}
export class RpcTimeoutError extends Error {}
export class Rpc {
  child: ChildProcessWithoutNullStreams;
  private next = 1;
  private pending = new Map<
    number,
    {
      resolve: (v: any) => void;
      reject: (e: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();
  onNotify: (method: string, params: any) => void = () => {};
  onRequest: (method: string, params: any) => Promise<any> = async () => {
    throw Error("工具未获支持");
  };
  onExit: () => void = () => {};
  constructor(
    command: string,
    args: string[],
    cwd: string,
    env: NodeJS.ProcessEnv = { ...process.env },
  ) {
    this.child = spawn(command, args, { cwd, env, stdio: "pipe" });
    createInterface({ input: this.child.stdout }).on("line", (line) => {
      try {
        const msg = JSON.parse(line);
        if (msg.method) {
          if (msg.id !== undefined)
            void this.onRequest(msg.method, msg.params).then(
              (result) => this.send({ id: msg.id, result }),
              (e) =>
                this.send({
                  id: msg.id,
                  error: {
                    code: -32000,
                    message: String(e.message).slice(0, 500),
                  },
                }),
            );
          else this.onNotify(msg.method, msg.params);
        } else {
          const p = this.pending.get(msg.id);
          if (p) {
            clearTimeout(p.timer);
            this.pending.delete(msg.id);
            msg.error
              ? p.reject(Error(msg.error.message))
              : p.resolve(msg.result);
          }
        }
      } catch {
        /* diagnostic output is not a protocol event */
      }
    });
    let diagnostic = "";
    this.child.stderr.on("data", (data) => {
      for (const line of data.toString().split("\n"))
        if (/^(Error:|error:|error parsing|Caused by:)/i.test(line))
          diagnostic = line
            .replace(
              /(token|secret|api[_-]?key)\s*[:=]\s*[^\s,]+/gi,
              "$1=[已脱敏]",
            )
            .slice(0, 500);
    });
    this.child.on("error", (e) =>
      this.rejectAll(new RpcDisconnectedError(e.message)),
    );
    this.child.on("exit", () => {
      this.rejectAll(
        new RpcDisconnectedError(
          "执行器已退出" + (diagnostic ? "：" + diagnostic : ""),
        ),
      );
      this.onExit();
    });
  }
  private rejectAll(e: Error) {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(e);
    }
    this.pending.clear();
  }
  private send(value: any) {
    if (this.child.stdin.writable)
      this.child.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n",
      );
  }
  request(method: string, params: any, timeout = 20000): Promise<any> {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RpcTimeoutError(`协议请求超时：${method}`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ id, method, params });
    });
  }
  notify(method: string, params: any) {
    this.send({ method, params });
  }
  close() {
    this.child.stdin.end();
    const timer = setTimeout(() => this.child.kill("SIGTERM"), 1000);
    timer.unref();
  }
}
