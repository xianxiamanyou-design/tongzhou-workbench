import https from "node:https";
import { lookup } from "node:dns/promises";
import { isIP, BlockList } from "node:net";
import { fakeAddress, resolvePublicApi } from "./api-dns.js";
const blocked = new BlockList();
for (const [ip, n] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  blocked.addSubnet(ip, n, "ipv4");
export function publicAddress(ip: string) {
  const family = isIP(ip);
  if (family === 4) return !blocked.check(ip, "ipv4");
  // Only ordinary global unicast IPv6; excludes mapped, link-local, ULA and transition ranges.
  if (family === 6) {
    const normalized = new URL(`http://[${ip}]/`).hostname;
    return (
      /^\[[23]/i.test(normalized) &&
      !/^\[(?:2001:(?:[01]?[0-9a-f]{0,2}:|db8:)|2002:|3fff:)/i.test(normalized)
    );
  }
  return false;
}
export function normalizeApiUrl(raw: string) {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw Error("请输入完整 HTTPS API 基础地址");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.port && url.port !== "443") ||
    (isIP(host)
      ? !publicAddress(host)
      : !host.includes(".") ||
        /(?:^|\.)(?:localhost|local|internal|test|invalid)$/.test(host)) ||
    /%|\\/.test(url.pathname)
  )
    throw Error(
      "只允许公开 HTTPS 地址（443）；不接受内网、凭据、查询参数或重定向",
    );
  url.pathname = url.pathname.replace(/\/+$/, "");
  if (/\/(?:chat\/completions|responses|messages|models)$/.test(url.pathname))
    throw Error("请填写基础地址，例如 https://服务商/v1，而不是完整调用路径");
  return url.toString().replace(/\/$/, "");
}
/** Verified local failure before an HTTPS request is created; no remote execution began. */
export class ApiNotSentError extends Error {
  readonly code = "API_NOT_SENT";
  constructor(detail: string) {
    super(`API 请求未发送：${detail}`);
  }
}
export class ApiHttpError extends Error {
  constructor(public status: number) {
    super(
      status === 401
        ? "API 认证失败（401），请核对或更换 API Key"
        : status === 403
          ? "API 访问被拒绝（403），请核对账号、地区及模型权限"
          : status === 402
            ? "API 余额不足（402）；请在服务商处查看，不会自动充值"
            : status === 429
              ? "API 达到速率或额度限制；本次不自动重试"
              : status >= 300 && status < 400
                ? "API 返回重定向，已阻止发送密钥到其他地址"
                : `API 返回 HTTP ${status}；未自动重试或切换模型`,
    );
  }
}
export type ApiTransport = (
  url: string,
  key: string,
  protocol: string,
  body?: unknown,
  signal?: AbortSignal,
  timeout?: number,
) => Promise<any>;
export const requestApi: ApiTransport = async (
  raw,
  key,
  protocol,
  body,
  signal,
  timeout = 30000,
) => {
  let url: URL;
  try {
    url = new URL(raw);
    normalizeApiUrl(url.origin); // Endpoint path is server-built, never supplied by a tool.
  } catch {
    throw new ApiNotSentError("地址不符合公开 HTTPS 策略");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  let addresses;
  let dnsTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    addresses = isIP(host)
      ? [{ address: host, family: isIP(host) }]
      : await Promise.race([
          lookup(host, { all: true }),
          new Promise<never>((_, reject) => {
            dnsTimer = setTimeout(
              () => reject(Error("DNS timeout")),
              Math.min(timeout, 10000),
            );
          }),
        ]);
  } catch {
    throw new ApiNotSentError("地址解析失败；请检查域名与网络");
  } finally {
    if (dnsTimer) clearTimeout(dnsTimer);
  }
  // A proxy fake-IP is not a public destination. Resolve the hostname over
  // fixed HTTPS DNS, then apply the very same SSRF checks and pinning below.
  // Mixed private answers, literal IPs and other non-public ranges never fall back.
  if (
    !isIP(host) &&
    addresses.length &&
    addresses.every((a) => fakeAddress(a.address))
  ) {
    try {
      addresses = await resolvePublicApi(host);
    } catch {
      throw new ApiNotSentError(
        "检测到代理虚拟地址，公开解析未成功；请将此域名设为真实 DNS 解析后重试",
      );
    }
  }
  if (!addresses.length || addresses.some((a) => !publicAddress(a.address)))
    throw new ApiNotSentError(
      "域名没有可用公开地址或解析到了非公开地址，已拒绝访问",
    );
  if (signal?.aborted) throw new ApiNotSentError("准备期间已取消");
  const address = addresses.find((a) => a.family === 4) ?? addresses[0];
  let data: string | undefined;
  try {
    data = body === undefined ? undefined : JSON.stringify(body);
  } catch {
    throw new ApiNotSentError("请求内容无法编码");
  }
  if (data && Buffer.byteLength(data) > 2 * 1024 * 1024)
    throw new ApiNotSentError("上下文超过本机保护上限；请减少资料，不自动截断");
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error, value?: any) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      error ? reject(error) : resolve(value);
    };
    const req = https.request(
      url,
      {
        method: data ? "POST" : "GET",
        signal,
        agent: false,
        lookup: ((_hostname: any, options: any, cb: any) =>
          options?.all
            ? cb(null, [address])
            : cb(null, address.address, address.family)) as any,
        headers: {
          Accept: "application/json",
          "Accept-Encoding": "identity",
          ...(protocol === "anthropic-messages"
            ? { "x-api-key": key, "anthropic-version": "2023-06-01" }
            : { Authorization: `Bearer ${key}` }),
          ...(data
            ? {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(data),
              }
            : {}),
        },
      },
      (res) => {
        if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          finish(new ApiHttpError(res.statusCode ?? 0));
          return;
        }
        let size = 0;
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => {
          size += chunk.length;
          if (size > 4 * 1024 * 1024) {
            finish(Error("API 响应超过上限"));
            req.destroy();
          } else chunks.push(chunk);
        });
        res.on("error", () =>
          finish(Error("API 响应中断；不能确认外部是否完成")),
        );
        res.on("end", () => {
          try {
            finish(
              undefined,
              JSON.parse(Buffer.concat(chunks).toString("utf8")),
            );
          } catch {
            finish(Error("API 未返回有效 JSON；请核对协议"));
          }
        });
      },
    );
    const timer = setTimeout(() => {
      finish(Error("API 查询超时；未自动重试"));
      req.destroy();
    }, timeout);
    req.on("error", () =>
      finish(
        Error(
          signal?.aborted
            ? "API 请求已中止；外部计费状态未知"
            : "API 连接失败；请检查地址、证书和网络",
        ),
      ),
    );
    req.end(data);
  });
};
