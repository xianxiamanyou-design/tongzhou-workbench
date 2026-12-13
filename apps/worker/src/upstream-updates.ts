import { createHash, createPublicKey, verify } from "node:crypto";
import { z } from "zod";
import {
  publisherCatalogSchema, type CatalogScope, type CatalogVerification,
  type ObservedRelease, type UpstreamChangeKind, type UpstreamFeature,
  type UpstreamId, type UpstreamObservation,
} from "../../../packages/contracts/src/upstream-updates.js";

type OfficialSource = Readonly<{
  id: UpstreamId; name: string; officialUrl: string; metadataUrl: string;
  repository?: string; adaptation: "existing-adapter" | "candidate";
}>;
/** Fixed publisher metadata only. None of these URLs supplies commands or permissions. */
export const OFFICIAL_UPSTREAM_SOURCES: readonly OfficialSource[] = Object.freeze([
  { id: "codex", name: "Codex", officialUrl: "https://github.com/openai/codex", repository: "openai/codex", metadataUrl: "https://api.github.com/repos/openai/codex/releases/latest", adaptation: "existing-adapter" },
  { id: "hermes", name: "Hermes", officialUrl: "https://github.com/NousResearch/hermes-agent", repository: "NousResearch/hermes-agent", metadataUrl: "https://api.github.com/repos/NousResearch/hermes-agent/releases/latest", adaptation: "existing-adapter" },
  { id: "qoder-cn", name: "Qoder CN", officialUrl: "https://docs.qoder.cn/cli/installation", metadataUrl: "https://static.qoder.com.cn/qoder-cli-cn/channels/manifest.json", adaptation: "existing-adapter" },
  { id: "zcode", name: "ZCode", officialUrl: "https://github.com/zai-org/ZCode", repository: "zai-org/ZCode", metadataUrl: "https://api.github.com/repos/zai-org/ZCode/releases/latest", adaptation: "existing-adapter" },
  { id: "deepseek-harness", name: "DeepSeek Harness", officialUrl: "https://github.com/deepseek-ai/deepseek-harness", repository: "deepseek-ai/deepseek-harness", metadataUrl: "https://registry.npmjs.org/@deepseek-ai%2Fdsh/latest", adaptation: "candidate" },
].map(source => Object.freeze(source as OfficialSource)));
const digest = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const clean = (value: string, max: number) => value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").slice(0, max);
export type MetadataFetch = (url: string, init: RequestInit) => Promise<Response>;
export type DiscoveryOptions = { fetch?: MetadataFetch; now?: number; timeoutMs?: number; maxBytes?: number };
class MetadataFailure extends Error {
  constructor(readonly reason: string) { super(reason); }
}

async function readMetadata(source: OfficialSource, options: DiscoveryOptions): Promise<{ raw: unknown; bytes: Buffer }> {
  const timeoutMs = options.timeoutMs ?? 8000, maxBytes = options.maxBytes ?? 1024 * 1024;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 15000 || !Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > 1024 * 1024)
    throw new MetadataFailure("读取限制无效");
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new MetadataFailure("官方元信息读取超时")); }, timeoutMs);
  });
  try {
    return await Promise.race([deadline, (async () => {
      const fetchMetadata = options.fetch ?? ((url: string, init: RequestInit) => globalThis.fetch(url, init));
      const response = await fetchMetadata(source.metadataUrl, {
        method: "GET", redirect: "manual", credentials: "omit", signal: controller.signal,
        headers: { accept: "application/json", "user-agent": "Tongzhou-Upstream-Metadata/1" },
      });
      if (response.redirected || (response.url && response.url !== source.metadataUrl) || (response.status >= 300 && response.status < 400))
        throw new MetadataFailure("拒绝官方入口重定向");
      if (response.status !== 200) throw new MetadataFailure(`官方入口暂不可用（HTTP ${response.status}）`);
      const contentType = response.headers.get("content-type")?.toLowerCase().split(";")[0].trim();
      // The fixed Qoder CN JSON manifest is served as octet-stream by its official CDN.
      // No runtime archive is read here; UTF-8 JSON parsing and the manifest schema still apply.
      if (contentType !== "application/json" && !(source.id === "qoder-cn" && contentType === "application/octet-stream"))
        throw new MetadataFailure("官方入口未返回 JSON 元信息");
      const announced = Number(response.headers.get("content-length"));
      if (announced > maxBytes) throw new MetadataFailure("官方元信息超出大小限制");
      if (controller.signal.aborted) throw new MetadataFailure("官方元信息读取超时");
      const reader = response.body?.getReader();
      if (!reader) throw new MetadataFailure("官方元信息为空");
      const cancel = () => { void reader.cancel().catch(() => {}); };
      controller.signal.addEventListener("abort", cancel, { once: true });
      const chunks: Uint8Array[] = []; let length = 0;
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          length += chunk.value.byteLength;
          if (length > maxBytes) throw new MetadataFailure("官方元信息超出大小限制");
          chunks.push(chunk.value);
        }
      } finally { controller.signal.removeEventListener("abort", cancel); void reader.cancel().catch(() => {}); reader.releaseLock(); }
      const bytes = Buffer.concat(chunks.map(chunk => Buffer.from(chunk)), length);
      try { return { raw: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)), bytes }; }
      catch { throw new MetadataFailure("官方元信息格式无效"); }
    })()]);
  } finally { clearTimeout(timer!); controller.abort(); }
}
function officialReleaseUrl(value: string, source: OfficialSource): boolean {
  try {
    const url = new URL(value);
    return !!source.repository && url.protocol === "https:" && url.hostname === "github.com"
      && !url.username && !url.password && !url.search && !url.hash && !url.port
      && url.pathname.startsWith(`/${source.repository}/releases/tag/`)
      && url.pathname.length > `/${source.repository}/releases/tag/`.length
      && !/%2f|%5c|%2e/i.test(url.pathname);
  } catch { return false; }
}
export function isOfficialObservationLink(id: UpstreamId, value: string): boolean {
  const source = OFFICIAL_UPSTREAM_SOURCES.find(source => source.id === id);
  if (id === "deepseek-harness") return /^https:\/\/www\.npmjs\.com\/package\/@deepseek-ai\/dsh\/v\/\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?$/.test(value);
  return !!source && (source.id === "qoder-cn" ? value === source.officialUrl : officialReleaseUrl(value, source));
}
function parseRelease(raw: unknown, source: OfficialSource): ObservedRelease {
  let release: Omit<ObservedRelease, "digest">;
  if (source.id === "qoder-cn") {
    const value = z.object({ latest: z.string().min(1).max(120), published_at: z.string().datetime() }).parse(raw);
    release = { version: clean(value.latest, 120), title: `Qoder CN ${clean(value.latest, 120)}`,
      publishedAt: value.published_at, url: source.officialUrl,
      notes: "官方发行清单已更新。清单未提供变更说明，能力与协议变化仍待人工核对。" };
  } else if (source.id === "deepseek-harness") {
    const value = z.object({ name: z.literal("@deepseek-ai/dsh"),
      version: z.string().max(120).regex(/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?$/),
      repository: z.object({ type: z.literal("git"), url: z.literal("git+https://github.com/deepseek-ai/deepseek-harness.git") }),
    }).parse(raw);
    release = { version: value.version, title: `DeepSeek Harness ${value.version}`, publishedAt: null,
      url: `https://www.npmjs.com/package/@deepseek-ai/dsh/v/${value.version}`,
      notes: "官方 npm 发行元信息。当前仅为待适配候选；没有随清单取得变更说明，功能与兼容性须单独核对。" };
  } else {
    const value = z.object({ tag_name: z.string().min(1).max(120), name: z.string().nullable().optional(),
      published_at: z.string().datetime().nullable(), body: z.string().nullable(),
      html_url: z.string().max(1000), draft: z.literal(false), prerelease: z.boolean() }).parse(raw);
    if (!officialReleaseUrl(value.html_url, source)) throw new MetadataFailure("发行链接不属于固定官方仓库");
    release = { version: clean(value.tag_name, 120), title: clean(value.name ?? value.tag_name, 240),
      publishedAt: value.published_at, url: value.html_url, notes: clean(value.body ?? "", 12000) };
  }
  if (!release.version.trim()) throw new MetadataFailure("发行版本为空");
  return { ...release, digest: digest(JSON.stringify(release)) };
}
export function emptyObservations(): UpstreamObservation[] {
  return OFFICIAL_UPSTREAM_SOURCES.map(source => ({ id: source.id, name: source.name,
    officialUrl: source.officialUrl, adaptation: source.adaptation, status: "unchecked",
    checkedAt: null, release: null, stale: false, reason: "尚未读取官方发行元信息", runtimeValidated: false }));
}
/** External notes remain plain data. Rules suggest review categories; they never execute content. */
export function classifyUpstreamChange(notes: string): UpstreamChangeKind[] {
  const kinds: UpstreamChangeKind[] = [];
  if (/security|vulnerab|CVE-\d|sandbox|permission|authenticat|credential|安全|漏洞|权限|认证/i.test(notes)) kinds.push("security");
  if (/protocol|breaking|deprecat|ACP\b|app.server|MCP\b|协议|不兼容|弃用/i.test(notes)) kinds.push("protocol");
  if (/feature|capabilit|support|introduc|\badd(?:ed|s)?\b|新增|支持|能力|模型/i.test(notes)) kinds.push("capability");
  if (/\bfix(?:ed|es)?\b|bug|regression|修复|错误|回归/i.test(notes)) kinds.push("bugfix");
  return kinds.length ? kinds : ["unknown"];
}
const guidance: Record<UpstreamChangeKind, { title: string; userValue: string; impact: string; validation: string }> = {
  security: { title: "安全与权限变化", userValue: "减少接入与任务执行的安全风险。", impact: "需核对工具、身份与权限边界；旧检查与旧验收不能直接继承。", validation: "审查官方差异；在隔离环境复验认证、受控工具、拒绝项、停止与权限撤回。" },
  protocol: { title: "协议兼容性变化", userValue: "维持连接、事件与交接的可靠性。", impact: "可能影响适配器、事件解析、模型目录或任务生命周期。", validation: "固定新版本与哈希，先无正文握手；兼容性测试通过后单独完成真实任务验收。" },
  capability: { title: "新能力候选", userValue: "评估能否让用户更容易完成具体交付。", impact: "上游声明的能力尚未证明可被本平台安全调用。", validation: "明确用户场景、系统与权限；实现受控适配后验证成果、退出码、停止和证据。" },
  bugfix: { title: "修复与稳定性变化", userValue: "减少已有流程的故障。", impact: "需定位本平台是否受影响，避免只因版本变更就替换可用环境。", validation: "复现对应问题并比较新旧版本；跑受影响回归，保留回退点。" },
  unknown: { title: "待核对发行变化", userValue: "保留官方更新线索，供所有者判断是否值得适配。", impact: "发行说明不足，不能确定功能、成本或兼容性。", validation: "先人工阅读官方变更与许可证；补足范围后再制定验收。" },
};
export function featuresFor(observation: UpstreamObservation, now: number): UpstreamFeature[] {
  const release = observation.release;
  if (observation.status !== "available" || !release) return [];
  // A manifest without notes is intentionally unknown, even if its explanatory text contains “能力”.
  const kinds = observation.id === "qoder-cn" || observation.id === "deepseek-harness" ? ["unknown" as const] : classifyUpstreamChange(release.notes);
  return kinds.map(kind => ({ id: digest(`${observation.id}\n${release.version}\n${release.digest}\n${kind}`),
    source: { upstreamId: observation.id, version: release.version, url: release.url, digest: release.digest },
    kind, excerpt: release.notes.slice(0, 1600), ...guidance[kind],
    title: `${observation.name} · ${guidance[kind].title}`, state: "discovered", cost: "unknown", discoveredAt: new Date(now).toISOString(),
    assessedAt: null, runtimeValidated: false }));
}
export async function discoverUpstreamUpdates(options: DiscoveryOptions = {}): Promise<UpstreamObservation[]> {
  const checkedAt = new Date(options.now ?? Date.now()).toISOString();
  return Promise.all(OFFICIAL_UPSTREAM_SOURCES.map(async source => {
    const base = { id: source.id, name: source.name, officialUrl: source.officialUrl, adaptation: source.adaptation,
      checkedAt, stale: false, runtimeValidated: false as const };
    try {
      return { ...base, status: "available" as const, release: parseRelease((await readMetadata(source, options)).raw, source),
        reason: "已取得官方发行元信息；尚未验收本平台接入" };
    } catch (error) {
      return { ...base, status: "unavailable" as const, release: null,
        reason: error instanceof MetadataFailure ? error.reason : "官方元信息无法可靠读取或解析" };
    }
  }));
}

export type TrustedPublisherKey = {
  keyId: string; publicKey: string; product: "tongzhou-workbench";
  channels: readonly ("stable" | "preview")[]; platforms: readonly ("darwin" | "win32" | "linux")[];
  architectures: readonly ("arm64" | "x64")[]; notBefore: string; notAfter: string; revoked?: boolean;
};
const envelopeSchema = z.object({ format: z.literal(1), algorithm: z.literal("Ed25519"),
  keyId: z.string().regex(/^[a-zA-Z0-9._-]{1,80}$/), payload: z.string().max(128 * 1024),
  signature: z.string().max(100) }).strict();
const canonicalBase64 = (value: string, max: number): Buffer | null => {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) return null;
  const decoded = Buffer.from(value, "base64");
  return decoded.length <= max && decoded.toString("base64") === value ? decoded : null;
};
function downloadInScope(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === "https:" && u.hostname === "github.com" && !u.port && !u.username && !u.password && !u.search && !u.hash
      && /^\/xianxiamanyou-design\/tongzhou-workbench\/releases\/download\/[^/]+\/[^/]+$/.test(u.pathname)
      && !/%2f|%5c|%2e/i.test(u.pathname) && !u.pathname.includes("\\");
  } catch { return false; }
}
export type PublisherCatalogPin = { url: string; sha256: string };
/** Administrator-maintained pin only; a hash pins transport bytes but does not replace Ed25519 trust. */
export async function readPinnedPublisherCatalog(pin: PublisherCatalogPin, options: DiscoveryOptions = {}): Promise<{ raw: unknown | null; reason: string }> {
  if (!pin || !/^[a-f0-9]{64}$/.test(pin.sha256) || !downloadInScope(pin.url)
    || !/^https:\/\/github\.com\/xianxiamanyou-design\/tongzhou-workbench\/releases\/download\/[A-Za-z0-9._-]+\/tongzhou-update-catalog\.json$/.test(pin.url))
    return { raw: null, reason: "未配置有效的本项目发行目录固定地址与哈希" };
  try {
    const value = await readMetadata({ id: "codex", name: "Tongzhou publisher catalog", officialUrl: pin.url,
      metadataUrl: pin.url, adaptation: "candidate" }, { ...options, maxBytes: 256 * 1024 });
    if (digest(value.bytes) !== pin.sha256) return { raw: null, reason: "发行目录与管理员固定哈希不一致" };
    return { raw: value.raw, reason: "已读取固定发行目录；仍需可信公钥验签" };
  } catch (error) {
    return { raw: null, reason: error instanceof MetadataFailure ? error.reason : "固定发行目录暂无法可靠读取" };
  }
}
/** Verifies issuer metadata only. This cannot authorize installation, execution or reuse of runtime evidence. */
export function verifyPublisherCatalog(raw: unknown, keys: readonly TrustedPublisherKey[], scope: CatalogScope, now = Date.now()): CatalogVerification {
  const result = (status: CatalogVerification["status"], reason: string): CatalogVerification => ({
    status, reason, metadataVerified: false, runtimeValidated: false, receiptHash: null, catalog: null,
  });
  if (!keys.length) return result("unknown", "未配置可信发行公钥；已有文件哈希不能代替发行者签名");
  if (raw === undefined || raw === null) return result("unknown", "尚无可核验的发行者签名目录");
  const parsed = envelopeSchema.safeParse(raw);
  if (!parsed.success) return result("invalid", "签名目录格式无效");
  const envelope = parsed.data;
  const matching = keys.filter(key => key.keyId === envelope.keyId);
  if (matching.length !== 1) return result("unknown", "发行公钥未受信任或配置重复");
  const key = matching[0], payload = canonicalBase64(envelope.payload, 96 * 1024), signature = canonicalBase64(envelope.signature, 64);
  if (key.revoked) return result("invalid", "发行公钥已撤销");
  const keyFrom = Date.parse(key.notBefore), keyUntil = Date.parse(key.notAfter);
  if (!Number.isFinite(now) || !Number.isFinite(keyFrom) || !Number.isFinite(keyUntil) || keyUntil <= keyFrom || now < keyFrom || now >= keyUntil)
    return result("expired", "发行公钥不在有效时间内");
  if (!payload || !signature || signature.length !== 64) return result("invalid", "签名编码或长度无效");
  try {
    const publicKey = createPublicKey(key.publicKey);
    if (publicKey.asymmetricKeyType !== "ed25519" || !verify(null, payload, publicKey, signature))
      return result("invalid", "发行者签名核验失败");
  } catch { return result("invalid", "发行公钥或签名无法核验"); }
  let value: unknown;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload)); }
  catch { return result("invalid", "签名正文不是有效 UTF-8 JSON"); }
  const checked = publisherCatalogSchema.safeParse(value);
  if (!checked.success) return result("invalid", "签名目录正文格式无效");
  const catalog = checked.data, issued = Date.parse(catalog.issuedAt), expires = Date.parse(catalog.expiresAt);
  if (expires <= issued || expires - issued > 7 * 86400000 || issued > now + 300000 || issued < keyFrom || expires > keyUntil)
    return result("invalid", "签名目录的时间范围无效");
  if (expires <= now) return result("expired", "签名目录已过期");
  if (scope.product !== catalog.product || key.product !== catalog.product || !key.channels.includes(catalog.channel)
    || scope.channel !== catalog.channel || !key.platforms.includes(scope.platform) || !key.architectures.includes(scope.arch))
    return result("invalid", "签名目录不属于当前产品、渠道或系统范围");
  const identities = new Set<string>();
  for (const release of catalog.releases) {
    const id = `${release.version}:${release.platform}:${release.arch}`;
    if (identities.has(id) || !downloadInScope(release.downloadUrl) || !key.platforms.includes(release.platform) || !key.architectures.includes(release.arch))
      return result("invalid", "发行条目重复或超出受信任来源与系统范围");
    identities.add(id);
  }
  if (!catalog.releases.some(release => release.platform === scope.platform && release.arch === scope.arch))
    return result("invalid", "签名目录没有当前系统的发行条目");
  return { status: "verified", reason: "发行者签名与元信息范围已核验；安装包与实际运行尚须独立验收",
    metadataVerified: true, runtimeValidated: false, receiptHash: digest(payload), catalog };
}
