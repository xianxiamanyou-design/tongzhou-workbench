import {
  spawn,
  execFile,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { BrowserFrames, decodeResources } from "./browser-wire.js";
import { browserAction, type BrowserResource } from "./browser-session.js";

const execute = promisify(execFile);
export const CONTAINER_CLI = "/usr/local/bin/container";
export const CONTAINER_BROWSER_POLICY = "apple-vm-static-browser-v1";
export function browserContainerArgs(name: string, image: string) {
  if (!/^relay-browser-[a-f0-9-]{36}$/.test(name))
    throw Error("Invalid browser instance name");
  if (!/^[a-z0-9./:_-]+@sha256:[a-f0-9]{64}$/.test(image))
    throw Error("Browser image must be digest-pinned");
  return [
    "run",
    "--rm",
    "-i",
    "--name",
    name,
    "--label",
    "relay.role=browser-verification",
    "--network",
    "none",
    "--no-dns",
    "--read-only",
    "--tmpfs",
    "/tmp:size=536870912",
    "--cpus",
    "2",
    "--memory",
    "2G",
    "--shm-size",
    "256M",
    "--cap-drop",
    "ALL",
    "--user",
    "pwuser",
    image,
  ];
}
const reply = z
  .object({
    protocol: z.literal(1),
    runId: z.guid(),
    sequence: z.number().int().positive(),
    result: z.unknown().optional(),
    error: z.string().max(2000).optional(),
    evidence: z
      .array(
        z
          .object({
            type: z.enum(["action", "blocked", "error"]),
            action: z.string().max(40).optional(),
            result: z.string().max(24000),
            passed: z.boolean().optional(),
          })
          .strict(),
      )
      .max(100),
  })
  .strict();

/** Private host controller. Constructed only after environment evidence is checked. */
export class ContainerBrowserSession {
  readonly name = `relay-browser-${randomUUID()}`;
  private runId = randomUUID();
  private child?: ChildProcessWithoutNullStreams;
  private sequence = 0;
  private frames = new BrowserFrames(7 * 1024 * 1024);
  private pending?: {
    sequence: number;
    resolve: (v: any) => void;
    reject: (e: Error) => void;
    timer: NodeJS.Timeout;
    input?: z.infer<typeof browserAction>;
  };
  private closed = false;
  private queue: Promise<unknown> = Promise.resolve();
  private deadline?: NodeJS.Timeout;
  constructor(
    private image: string,
    private resources: BrowserResource[],
    private check: () => void,
    private record: (
      action: string,
      result: string,
      passed?: boolean,
      input?: z.infer<typeof browserAction>,
    ) => void,
    private blocked: (reason: string) => void,
    private pageError: (reason: string) => void,
    private maxActions = 60,
    private routeMode: "files" | "spa" = "files",
  ) {}
  async open(entry: string) {
    if (this.child || this.closed) throw Error("Browser already used");
    const payload = {
      entry,
      resources: this.resources.map((r) => ({
        path: r.path,
        hash: r.hash,
        base64: r.bytes.toString("base64"),
      })),
      maxActions: this.maxActions,
      routeMode: this.routeMode,
    };
    decodeResources(payload);
    this.check();
    this.child = spawn(
      CONTAINER_CLI,
      browserContainerArgs(this.name, this.image),
      {
        stdio: ["pipe", "pipe", "pipe"],
        env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: process.env.HOME },
      },
    );
    this.child.stdin.on("error", (e) => this.fail(e));
    this.child.on("error", (e) => this.fail(e));
    this.child.on("exit", () => this.fail(Error("Browser process exited")));
    // CLI diagnostic text is never interpreted as protocol data.
    let diagnosticBytes = 0;
    this.child.stderr.on("data", (b: Buffer) => {
      diagnosticBytes += b.length;
      if (diagnosticBytes > 1024 * 1024)
        this.fail(Error("Browser diagnostics exceeded limit"));
    });
    this.child.stdout.on("data", (b: Buffer) => {
      try {
        for (const raw of this.frames.push(b)) {
          const value = reply.parse(raw),
            pending = this.pending;
          if (
            !pending ||
            value.runId !== this.runId ||
            value.sequence !== pending.sequence
          )
            throw Error("Unexpected browser response");
          this.check();
          for (const ev of value.evidence) {
            if (ev.type === "action") {
              if (!pending.input || ev.action !== pending.input.action)
                throw Error("Browser action evidence does not match request");
              this.record(ev.action, ev.result, ev.passed, pending.input);
            } else if (ev.type === "blocked") this.blocked(ev.result);
            else this.pageError(ev.result);
          }
          clearTimeout(pending.timer);
          this.pending = undefined;
          if (value.error) pending.reject(Error(value.error));
          else pending.resolve(value.result);
        }
      } catch (e: any) {
        this.fail(e);
      }
    });
    this.deadline = setTimeout(() => {
      this.fail(Error("Browser total deadline exceeded"));
    }, 600000);
    await this.request("open", payload, 60000);
  }
  private fail(error: Error) {
    if (this.pending) {
      clearTimeout(this.pending.timer);
      this.pending.reject(error);
      this.pending = undefined;
    }
    if (!this.closed) void this.close().catch(() => {});
  }
  private request(
    method: string,
    payload: unknown,
    timeout = 20000,
  ): Promise<any> {
    if (this.closed || !this.child)
      return Promise.reject(Error("Browser closed"));
    this.check();
    if (this.pending)
      return Promise.reject(Error("Browser command already pending"));
    const sequence = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => this.fail(Error("Browser command timeout")),
        timeout,
      );
      this.pending = {
        sequence,
        resolve,
        reject,
        timer,
        input: method === "action" ? browserAction.parse(payload) : undefined,
      };
      this.child!.stdin.write(
        JSON.stringify({
          protocol: 1,
          runId: this.runId,
          sequence,
          method,
          payload,
        }) + "\n",
      );
    });
  }
  action(raw: unknown): Promise<any> {
    const action = browserAction.parse(raw);
    const next = this.queue.then(async () => {
      const result = await this.request("action", action);
      this.check();
      if (result?.imageBase64 !== undefined) {
        if (
          action.action !== "screenshot" ||
          typeof result.imageBase64 !== "string"
        )
          throw Error("Unexpected screenshot");
        const image = Buffer.from(result.imageBase64, "base64");
        if (
          image.length > 4 * 1024 * 1024 ||
          image.toString("base64") !== result.imageBase64 ||
          !image
            .subarray(0, 8)
            .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
        )
          throw Error("Invalid screenshot");
        return { image };
      }
      return result;
    });
    this.queue = next.catch(() => {});
    return next;
  }
  private closing?: Promise<void>;
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    if (this.deadline) clearTimeout(this.deadline);
    if (this.pending) {
      clearTimeout(this.pending.timer);
      this.pending.reject(Error("Browser revoked"));
      this.pending = undefined;
    }
    this.closing = (async () => {
      if (!this.child) return;
      this.child.stdin.end();
      if (this.child.exitCode === null && this.child.signalCode === null) {
        await new Promise<void>((resolve) => {
          const exited = () => {
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            this.child!.removeListener("exit", exited);
            resolve();
          }, 5000);
          this.child!.once("exit", exited);
          this.child!.kill("SIGTERM");
        });
      }
      // A stuck launcher must not prevent stopping its isolated instance.
      await execute(CONTAINER_CLI, ["stop", "--time", "3", this.name], {
        timeout: 15000,
        maxBuffer: 1024 * 1024,
      }).catch(() => {});
      const { stdout } = await execute(
        CONTAINER_CLI,
        ["list", "--format", "json"],
        { timeout: 10000, maxBuffer: 1024 * 1024 },
      );
      const running = z
        .array(z.object({ id: z.string().min(1) }).passthrough())
        .parse(JSON.parse(stdout));
      // The exact instance ID must be absent from the running inventory.
      if (running.some((row) => row.id === this.name))
        throw Error("Browser termination unverified");
      if (this.child.exitCode === null && this.child.signalCode === null)
        throw Error("Browser launcher exit unverified");
    })();
    return this.closing;
  }
}
