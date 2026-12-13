import { isIP } from "node:net";
import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { existsSync, realpathSync } from "node:fs";
import type { FastifyRequest } from "fastify";

export interface ServiceProfile {
  mode: "local" | "friends";
  hosts: ReadonlySet<string>;
  origins: ReadonlySet<string>;
  trustedProxyIps: ReadonlySet<string>;
  publicOrigin?: string;
  sessionCookieName?: string;
}
const canonicalIp = (ip: string) => ip.startsWith("::ffff:") && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip;
const loopbackIp = (ip: string) => ip === "127.0.0.1" || ip === "::1";
const forbidden = (message: string) => Object.assign(Error(message), { statusCode: 403 });

export function localServiceProfile(port = 4317): ServiceProfile {
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  return { mode: "local", hosts, origins: new Set([...hosts].map(host => `http://${host}`)), trustedProxyIps: new Set() };
}

/** One HTTPS edge on this host. No wildcard origins, implicit proxy trust or
 * client-supplied forwarding chains are accepted by the preparation profile. */
export function readServiceProfile(env: NodeJS.ProcessEnv = process.env, port = 4317): ServiceProfile {
  const mode = env.RELAY_SERVICE_MODE ?? "local";
  const cookieScope = env.RELAY_LOCAL_COOKIE_SCOPE;
  if (mode === "local") {
    const profile = localServiceProfile(port);
    if (cookieScope === undefined) return profile;
    // Cookies share a host across ports. A separately launched trial must have
    // its own fixed name, without accepting arbitrary cookie names or scopes.
    if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === 4317 || cookieScope !== `port-${port}`)
      throw Error("独立试用登录范围须与本机非日常端口一致");
    return { ...profile, sessionCookieName: `relay_session_${port}` };
  }
  if (mode !== "friends") throw Error("RELAY_SERVICE_MODE 只支持 local 或 friends");
  if (cookieScope !== undefined) throw Error("friends 模式不接受本机试用登录范围");
  let origin: URL;
  try { origin = new URL(env.RELAY_PUBLIC_ORIGIN ?? ""); } catch { throw Error("friends 模式须配置完整 HTTPS RELAY_PUBLIC_ORIGIN"); }
  if (origin.protocol !== "https:" || origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash || origin.origin !== env.RELAY_PUBLIC_ORIGIN)
    throw Error("RELAY_PUBLIC_ORIGIN 须为单一 HTTPS 来源，不含路径、凭据、查询或尾斜杠");
  const ips = (env.RELAY_TRUSTED_PROXY_IPS ?? "").split(",").map(ip => ip.trim());
  if (!ips.length || ips.length > 8 || ips.some(ip => !isIP(ip) || !loopbackIp(canonicalIp(ip))))
    throw Error("friends 模式须明确配置本机代理 IP（127.0.0.1 或 ::1），不接受通配地址");
  return { mode, publicOrigin: origin.origin, hosts: new Set([origin.host]), origins: new Set([origin.origin]), trustedProxyIps: new Set(ips.map(canonicalIp)) };
}

export function assertServiceDataDirectory(profile: ServiceProfile, env: NodeJS.ProcessEnv = process.env) {
  if (profile.mode !== "friends") return;
  const canonicalDirectory = (input: string) => {
    let base = resolve(input); const tail: string[] = [];
    while (!existsSync(base)) { tail.unshift(basename(base)); base = dirname(base); }
    return resolve(realpathSync(base), ...tail);
  };
  const official = canonicalDirectory(".local");
  const candidate = env.RELAY_DATA_DIR?.trim() ? canonicalDirectory(env.RELAY_DATA_DIR) : official;
  const path = relative(official, candidate);
  if (!path || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path)))
    throw Error("friends 模式须指定独立 RELAY_DATA_DIR，不能使用本机正式 .local 数据目录");
}

/** Deliberately uses raw socket/header values, rather than Fastify's proxy
 * getters. The TLS edge must overwrite these headers with single values. */
export function validateServiceRequest(profile: ServiceProfile, req: FastifyRequest): string {
  if (!profile.hosts.has(req.headers.host ?? "")) throw forbidden(profile.mode === "local" ? "仅接受本机地址" : "请求地址不被允许");
  if (req.headers.origin && !profile.origins.has(req.headers.origin)) throw forbidden("请求来源不被允许");
  if (req.headers["sec-fetch-site"] === "cross-site") throw forbidden("拒绝跨站访问");
  if (profile.mode === "local") return req.ip;
  const peer = canonicalIp(req.raw.socket.remoteAddress ?? "");
  if (!profile.trustedProxyIps.has(peer)) throw forbidden("仅接受配置的本机 HTTPS 代理");
  if (req.headers["x-forwarded-proto"] !== "https") throw forbidden("必须通过 HTTPS 访问");
  if (req.headers["x-forwarded-host"] && req.headers["x-forwarded-host"] !== req.headers.host) throw forbidden("转发地址不一致");
  // Reject ambiguous standards/chains rather than combining their precedence.
  if (req.headers.forwarded) throw forbidden("不接受多级代理转发");
  const client = req.headers["x-forwarded-for"];
  if (typeof client !== "string" || !isIP(client)) throw forbidden("HTTPS 代理须提供单一客户端 IP");
  if (req.routeOptions.url?.startsWith("/api/") && !req.routeOptions.config.agentMachine && !["GET", "HEAD", "OPTIONS"].includes(req.method) && !profile.origins.has(req.headers.origin ?? ""))
    throw forbidden("网页操作须来自配置的 HTTPS 来源");
  return canonicalIp(client);
}

/** Fixed windows and a hard size cap keep unauthenticated traffic bounded.
 * Hitting the cap refuses new keys; it never evicts a still-active limit. */
export class BoundedRateLimiter {
  private buckets = new Map<string, { until: number; count: number }>();
  constructor(private clock = Date.now, private maxKeys = 10000) {}
  take(key: string, limit: number, milliseconds: number) {
    const now = this.clock();
    for (const [key, value] of this.buckets) if (value.until <= now) this.buckets.delete(key);
    let bucket = this.buckets.get(key);
    if (!bucket) {
      if (this.buckets.size >= this.maxKeys) return false;
      bucket = { until: now + milliseconds, count: 0 };
      this.buckets.set(key, bucket);
    }
    return ++bucket.count <= limit;
  }
  get size() { return this.buckets.size; }
}
export const loginAccountKey = (username: string) => createHash("sha256").update(username.trim().normalize("NFC").toLowerCase()).digest("hex");

export function friendsHostRoute(route: string) {
  return route === "/api/agents/check" || route === "/api/agent-products" ||
    route.startsWith("/api/agent-products/") || route.startsWith("/api/qoder-acceptance") ||
    route.startsWith("/api/zcode-acceptance") || route.startsWith("/api/model-api/") || route.startsWith('/api/deepseek/') ||
    route.startsWith("/api/imports/") || route.endsWith("/import/verify") ||
    route.endsWith("/session-experiments") || route.endsWith("/test") ||
    (route.startsWith("/api/goals/") && route !== "/api/goals/:id/control") ||
    route === "/api/tasks/:id/goals";
}
