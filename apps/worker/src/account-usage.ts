import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { bins, readSubscriptionUsage } from "./connectors.js";
import { qoderProcessConfig } from "./qoder-process.js";
import { requestApi } from "./api-http.js";
import { readApiSecret } from "./api-secrets.js";
import { readZCodeUsage } from "./zcode-usage.js";
import type {
  AgentConnection,
  UsageSnapshot,
} from "../../../packages/contracts/src/index.js";
const exec = promisify(execFile);
type Reading = Pick<
  UsageSnapshot,
  "source" | "status" | "buckets" | "plan" | "expiresAt" | "detail"
>;
/** New products must opt in to a real reader; never inherit another account. */
export function unsupportedAccountUsage(c: AgentConnection): Reading | undefined {
  if (["codex", "hermes", "qoder-cn", "model-api", "zcode"].includes(c.agent)) return;
  return {
    source: c.agent === "zcode" ? "ZCode 额度查询尚未接入" : "该入口额度查询尚未接入",
    status: "unknown",
    buckets: [],
    detail: "订阅与剩余额度未知，请在对应 Agent 官方应用的账户页面查看；不使用其他 Agent 的额度，也不将未知视为零。",
  };
}
const number = (x: unknown): number | undefined =>
  typeof x === "number" && Number.isFinite(x) ? x : undefined;
const date = (x: unknown) =>
  typeof x === "string" && Number.isFinite(Date.parse(x))
    ? new Date(x).toISOString()
    : undefined;
export function hermesUsage(raw: any): Reading {
  if (
    raw?.provider !== "openai-codex" ||
    raw.unavailable_reason ||
    !Array.isArray(raw.windows)
  )
    throw Error("Hermes 当前供应商或额度无法核对");
  const buckets = raw.windows
    .filter((w: any) => number(w.used_percent) !== undefined)
    .map((w: any) => ({
      label: String(w.label).slice(0, 100),
      remaining: Math.max(0, Math.min(100, 100 - w.used_percent)),
      total: 100,
      unit: "%",
      resetsAt: date(w.resets_at),
    }));
  if (!buckets.length) throw Error("Hermes 未返回可用的额度窗口");
  return {
    source: "Hermes usage / openai-codex",
    status: buckets.some((w: any) => w.remaining === 0)
      ? "exhausted"
      : "available",
    buckets,
    plan: typeof raw.plan === "string" ? raw.plan.slice(0, 100) : undefined,
    detail: "同一 GPT 订阅；与 Codex 窗口不能相加",
  };
}
export function qoderUsage(raw: any): Reading {
  const u = raw?.usage;
  if (!u || raw.usage_error) throw Error("Qoder 未返回账号额度");
  const buckets: UsageSnapshot["buckets"] = [];
  for (const [key, label] of [
    ["userQuota", "套餐额度"],
    ["addOnQuota", "附加额度"],
    ["orgResourcePackage", "组织资源包"],
  ]) {
    const b = u[key];
    if (!b) continue;
    buckets.push({
      label,
      remaining: number(b.remaining),
      total: number(b.total),
      unit: typeof b.unit === "string" ? b.unit.slice(0, 30) : "Credits",
    });
  }
  if (!buckets.length) throw Error("Qoder 额度字段缺失，不能以零代替");
  return {
    source: "Qoder CN 1.1.63 get_usage_info",
    status:
      u.isQuotaExceeded === true
        ? "exhausted"
        : u.isQuotaExceeded === false
          ? "available"
          : "unknown",
    plan: typeof u.userType === "string" ? u.userType.slice(0, 100) : undefined,
    expiresAt: date(u.expiresAt),
    buckets,
    detail: "Credits 与 Token 不可换算；套餐和附加额度分别列出",
  };
}
/** Only a native control frame; no user prompt, user message, session title or model request. */
export async function readQoderUsage(root: string) {
  const cfg = await qoderProcessConfig(root);
  const child = spawn(
    cfg.binary,
    [
      "--print",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      ...cfg.args,
    ],
    { cwd: cfg.cwd, env: cfg.env, stdio: ["pipe", "pipe", "ignore"] },
  );
  try {
    return await new Promise<Reading>((resolve, reject) => {
      let buffer = "",
        bytes = 0,
        done = false;
      const finish = (error?: Error, result?: Reading) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        error ? reject(error) : resolve(result!);
      };
      const timer = setTimeout(
        () => finish(Error("Qoder 额度查询超时")),
        30000,
      );
      child.once("error", () => finish(Error("Qoder 额度查询入口不可用")));
      child.once("exit", () => finish(Error("Qoder 查询未返回完整额度")));
      child.stdin.on("error", () => finish(Error("Qoder 查询连接关闭")));
      child.stdout.on("data", (chunk) => {
        bytes += chunk.length;
        if (bytes > 1024 * 1024) {
          finish(Error("查询响应超限"));
          return;
        }
        buffer += chunk.toString();
        let at;
        while ((at = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, at);
          buffer = buffer.slice(at + 1);
          let event;
          try {
            event = JSON.parse(line);
          } catch {
            continue;
          }
          if (
            event.type === "control_response" &&
            event.response?.request_id === "relay-usage-only"
          ) {
            if (event.response.subtype !== "success") {
              finish(Error("Qoder 官方额度查询失败；请核实登录或网络"));
              return;
            }
            try {
              finish(undefined, qoderUsage(event.response.response));
            } catch {
              finish(Error("Qoder 额度格式或状态未确认"));
            }
          }
        }
      });
      child.stdin.write(
        JSON.stringify({
          type: "control_request",
          request_id: "relay-usage-only",
          request: { subtype: "get_usage_info" },
        }) + "\n",
      );
    });
  } finally {
    child.stdin.end();
    child.kill("SIGTERM");
    const kill = setTimeout(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
    }, 1000);
    kill.unref();
    child.once("exit", () => clearTimeout(kill));
  }
}
export async function readAccountUsage(
  c: AgentConnection,
  root: string,
): Promise<Reading> {
  const unsupported = unsupportedAccountUsage(c);
  if (unsupported) return unsupported;
  if (c.agent === "zcode") return readZCodeUsage(root);
  if (c.agent === "model-api") {
    if (c.api?.provider !== "deepseek")
      return {
        source: "兼容 API 未提供标准余额接口",
        status: "unknown",
        buckets: [],
        detail: "余额未知，请到服务商账户页面查看；Token 不等于费用或订阅余额",
      };
    if (
      !["https://api.deepseek.com", "https://api.deepseek.com/v1"].includes(
        c.api.baseUrl,
      )
    )
      throw Error("DeepSeek 余额查询接收方不一致");
    const r = await requestApi(
      "https://api.deepseek.com/user/balance",
      await readApiSecret(root, c.api.credentialRef),
      c.api.protocol,
    );
    if (typeof r?.is_available !== "boolean" || !Array.isArray(r.balance_infos))
      throw Error("DeepSeek 余额字段缺失");
    const buckets = r.balance_infos
      .filter(
        (b: any) =>
          ["CNY", "USD"].includes(b.currency) &&
          typeof b.total_balance === "string" &&
          /^\d+(\.\d+)?$/.test(b.total_balance) &&
          Number.isFinite(Number(b.total_balance)),
      )
      .map((b: any) => ({
        label: "可用余额（含赠金与充值，不重复相加）",
        remaining: Number(b.total_balance),
        unit: b.currency,
      }));
    if (!buckets.length) throw Error("DeepSeek 未提供有效余额");
    return {
      source: "DeepSeek GET /user/balance",
      status: r.is_available ? "available" : "exhausted",
      buckets,
      detail: "API 余额，不是网页会员；仅为当前查询快照",
    };
  }
  if (c.agent === "qoder-cn") return readQoderUsage(root);
  if (c.agent === "hermes") {
    const { stdout } = await exec(
      bins().hermes,
      ["usage", "--provider", "openai-codex", "--json"],
      { timeout: 30000, maxBuffer: 1024 * 1024 },
    );
    return hermesUsage(JSON.parse(stdout));
  }
  const u = await readSubscriptionUsage(root);
  if (!u.windows.length) throw Error(u.detail);
  return {
    source: "Codex App Server account/rateLimits/read",
    plan: u.plan,
    status:
      u.ordinaryUsageAllowed === false
        ? "exhausted"
        : u.ordinaryUsageAllowed === true
          ? "available"
          : "unknown",
    detail: u.detail,
    buckets: u.windows.map((w) => ({
      label: w.label,
      remaining: w.remainingPercent,
      total: 100,
      unit: "%",
      resetsAt:
        typeof w.resetsAt === "number"
          ? new Date(w.resetsAt * 1000).toISOString()
          : undefined,
    })),
  };
}
