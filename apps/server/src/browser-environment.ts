import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { Store, now } from "./store.js";
import {
  browserContainerArgs,
  CONTAINER_CLI,
  CONTAINER_BROWSER_POLICY,
} from "../../worker/src/browser-container.js";

// Built from the trusted recipe and tested without model calls. Never accepted from HTTP input.
export const BROWSER_IMAGE =
  "relay-browser@sha256:7b51c6e9dbcb216d3cf626a62e53be527d5da374c8274c717d6dfba26fbf5e8e";
const execute = promisify(execFile);
const options = {
  timeout: 15000,
  maxBuffer: 1024 * 1024,
  env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: process.env.HOME },
};
const sourceFiles = [
  "browser-environment.ts",
  "browser-verification.ts",
  "browser-replay.ts",
  "engine.ts",
  "collab.ts",
  "project-work-routes.ts",
  "project-work.ts",
  "files.ts",
  "imported-projects.ts",
  "../../worker/src/browser-container.ts",
  "../../worker/src/browser-session.ts",
  "../../worker/src/browser-wire.ts",
  "../../worker/src/browser-container-runner.ts",
  "../../worker/src/browser-evidence.ts",
  "../../worker/src/connectors.ts",
  "../../worker/src/browser-image-guidance.ts",
];
export function browserFingerprint() {
  const hash = createHash("sha256");
  for (const file of sourceFiles)
    hash
      .update(file + "\0")
      .update(readFileSync(fileURLToPath(new URL(file, import.meta.url))));
  const stat = statSync(CONTAINER_CLI);
  return hash
    .update(
      JSON.stringify([
        stat.dev,
        stat.ino,
        stat.size,
        stat.mtimeMs,
        BROWSER_IMAGE,
      ]),
    )
    .digest("hex");
}
export interface BrowserEnvironmentRecord {
  id: "browser-environment";
  state: "unchecked" | "checking" | "verified" | "blocked";
  image: string;
  policy: string;
  fingerprint?: string;
  cliVersion?: string;
  checkedAt?: string;
  reason: string;
  probe?: unknown;
}
export class BrowserEnvironment {
  checking = false;
  constructor(private store: Store) {}
  status(): BrowserEnvironmentRecord {
    const previous = this.store.all<BrowserEnvironmentRecord>(
      "browser_environment",
    )[0];
    const base = previous ?? {
      id: "browser-environment",
      state: "unchecked",
      image: BROWSER_IMAGE,
      policy: CONTAINER_BROWSER_POLICY,
      reason: "需由主机所有者检查隔离环境（不调用 AI）",
    };
    if (this.checking)
      return {
        ...base,
        state: "checking",
        reason: "正在检查隔离环境，不调用 AI",
      };
    try {
      if (
        base.state === "verified" &&
        base.fingerprint === browserFingerprint() &&
        base.image === BROWSER_IMAGE
      )
        return base;
      return {
        ...base,
        state: base.state === "blocked" ? "blocked" : "unchecked",
        reason:
          base.state === "blocked"
            ? base.reason
            : "隔离环境或程序已变化，请重新检查",
      };
    } catch {
      return {
        ...base,
        state: "blocked",
        reason: "未找到可验证的 Apple container 安装，请查看本机安装说明",
      };
    }
  }
  async assertReady() {
    const state = this.status();
    if (state.state !== "verified") throw Error(state.reason);
    const current = JSON.parse(
      (
        await execute(
          CONTAINER_CLI,
          ["image", "inspect", BROWSER_IMAGE],
          options,
        )
      ).stdout,
    );
    if (
      current[0]?.configuration?.descriptor?.digest !==
      BROWSER_IMAGE.split("@")[1]
    )
      throw Error("隔离镜像与已检查摘要不同，请重新检查");
    return state;
  }
  async reconcileInstances() {
    const names = new Set(
      this.store
        .all<any>("browser_verification")
        .map((b) => b.instanceId)
        .filter(
          (id): id is string =>
            typeof id === "string" && /^relay-browser-[a-f0-9-]{36}$/.test(id),
        ),
    );
    if (!names.size) return true;
    this.checking = true;
    try {
      const rows = z
        .array(
          z.object({
            id: z.string(),
            configuration: z.object({ labels: z.record(z.string(), z.string()) }),
          }),
        )
        .parse(
          JSON.parse(
            (
              await execute(
                CONTAINER_CLI,
                ["list", "--all", "--format", "json"],
                options,
              )
            ).stdout,
          ),
        );
      for (const row of rows.filter((row) => names.has(row.id))) {
        if (row.configuration.labels["relay.role"] !== "browser-verification")
          throw Error("实例标记不符，禁止清理");
        await execute(
          CONTAINER_CLI,
          ["stop", "--time", "3", row.id],
          options,
        ).catch(() => {});
        await execute(CONTAINER_CLI, ["rm", row.id], options).catch(() => {});
      }
      const remaining = z
        .array(z.object({ id: z.string() }))
        .parse(
          JSON.parse(
            (
              await execute(
                CONTAINER_CLI,
                ["list", "--all", "--format", "json"],
                options,
              )
            ).stdout,
          ),
        );
      if (remaining.some((row) => names.has(row.id)))
        throw Error("遗留实例停止尚未核实");
      return true;
    } catch {
      this.store.put("browser_environment", {
        id: "browser-environment",
        state: "blocked",
        image: BROWSER_IMAGE,
        policy: CONTAINER_BROWSER_POLICY,
        reason: "遗留网页实例无法核实，真实验收保持关闭；不会重新执行任务",
      });
      return false;
    } finally {
      this.checking = false;
    }
  }
  async check() {
    if (this.checking)
      throw Object.assign(Error("隔离环境检查正在进行"), { statusCode: 409 });
    this.checking = true;
    const name = `relay-browser-${randomUUID()}`;
    const record: BrowserEnvironmentRecord = {
      id: "browser-environment",
      state: "checking",
      image: BROWSER_IMAGE,
      policy: CONTAINER_BROWSER_POLICY,
      reason: "正在检查",
    };
    let stage = "核对遗留实例";
    try {
      if (!(await this.reconcileInstances())) throw Error("遗留实例无法核实");
      this.checking = true;
      stage = "核对本机 container 安装和程序指纹";
      record.fingerprint = browserFingerprint();
      record.cliVersion = (
        await execute(CONTAINER_CLI, ["--version"], options)
      ).stdout.trim();
      stage = "核对固定镜像是否已安装且摘要一致";
      const image = JSON.parse(
        (
          await execute(
            CONTAINER_CLI,
            ["image", "inspect", BROWSER_IMAGE],
            options,
          )
        ).stdout,
      );
      if (
        image[0]?.configuration?.descriptor?.digest !==
        BROWSER_IMAGE.split("@")[1]
      )
        throw Error("隔离镜像缺失或摘要不符");
      const args = browserContainerArgs(name, BROWSER_IMAGE);
      args.splice(args.length - 1, 0, "--entrypoint", "node");
      args.push("/app/probe.mjs");
      stage = "运行断网、非 root、只读文件系统和 Chromium 沙箱探针";
      const result = await execute(CONTAINER_CLI, args, {
        ...options,
        timeout: 90000,
      });
      const probe = z
        .object({
          uid: z.number().int().positive(),
          effectiveCapabilities: z.literal("0000000000000000"),
          sandbox: z.string().max(10000),
          pngBytes: z.number().positive(),
          kernel: z.string().max(1000),
          connections: z
            .array(z.object({ host: z.string(), reached: z.literal(false) }))
            .min(5),
          interfaces: z.record(z.string(), z.unknown()),
          mounts: z.string().max(100000),
        })
        .parse(JSON.parse(result.stdout.trim()));
      if (
        !/PID namespaces\s+Yes/.test(probe.sandbox) ||
        !/Network namespaces\s+Yes/.test(probe.sandbox) ||
        !/Seccomp-BPF sandbox\s+Yes/.test(probe.sandbox)
      )
        throw Error("未取得 Chromium 沙箱证据");
      stage = "确认检查实例已结束且程序未变化";
      const inventory = z
        .array(z.object({ id: z.string() }))
        .parse(
          JSON.parse(
            (
              await execute(
                CONTAINER_CLI,
                ["list", "--all", "--format", "json"],
                options,
              )
            ).stdout,
          ),
        );
      if (inventory.some((r) => r.id === name))
        throw Error("检查实例结束尚未核实");
      if (record.fingerprint !== browserFingerprint())
        throw Error("检查期间程序发生变化");
      record.state = "verified";
      record.reason = "隔离环境实测通过；不代表 AI 识图或网页内容已通过验收";
      record.probe = probe;
    } catch {
      record.state = "blocked";
      record.reason = `隔离环境检查未通过：${stage}。请核对对应的本机安装或容器服务；未开放网页执行，不会自动重试。`;
      // Exact generated temporary instance only; never touch unrelated containers.
      await execute(
        CONTAINER_CLI,
        ["stop", "--time", "3", name],
        options,
      ).catch(() => {});
    } finally {
      record.checkedAt = now();
      this.store.put("browser_environment", record);
      this.checking = false;
    }
    return this.status();
  }
}
