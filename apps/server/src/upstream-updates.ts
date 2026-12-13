import { constants, closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { open, rename, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import {
  currentVersionSchema, featureAssessmentSchema, upstreamCacheSchema,
  type CatalogScope, type CurrentVersion, type UpstreamCache, type UpstreamUpdatesView,
} from "../../../packages/contracts/src/upstream-updates.js";
import {
  discoverUpstreamUpdates, emptyObservations, featuresFor, isOfficialObservationLink,
  OFFICIAL_UPSTREAM_SOURCES, readPinnedPublisherCatalog, verifyPublisherCatalog,
  type MetadataFetch, type PublisherCatalogPin, type TrustedPublisherKey,
} from "../../worker/src/upstream-updates.js";

const DAY = 86400000, MANUAL_COOLDOWN = 30000, MAX_CACHE_BYTES = 5 * 1024 * 1024;
type Options = {
  currentVersion: (actor: string) => CurrentVersion;
  isOwner: (actor: string) => boolean;
  cacheFile?: string; fetch?: MetadataFetch; clock?: () => number;
  trustedKeys?: readonly TrustedPublisherKey[];
  readSignedCatalog?: () => unknown;
  catalogPin?: PublisherCatalogPin;
  catalogScope?: CatalogScope;
};
const blank = (): UpstreamCache => ({ format: 1, checkedAt: null, observations: emptyObservations(), features: [] });
const fail = (message: string, statusCode: number): never => { throw Object.assign(Error(message), { statusCode }); };
/** Version/discovery information only. No Agent, installer, runtime permission or model dependency. */
export class UpstreamUpdates {
  private cache: UpstreamCache = blank();
  private pending: Promise<void> | undefined;
  private lastManualAt: number | undefined;
  private catalogRaw: unknown;
  private catalogReadFailure: string | undefined;
  private readonly now: () => number;
  constructor(private readonly options: Options) {
    this.now = options.clock ?? Date.now;
    if (options.cacheFile) this.loadCache(options.cacheFile);
  }
  private loadCache(path: string): void {
    let fd: number | undefined;
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_CACHE_BYTES) return;
      const parsed = upstreamCacheSchema.safeParse(JSON.parse(readFileSync(fd, "utf8")));
      if (!parsed.success) return;
      const cache = parsed.data;
      if (cache.observations.length !== OFFICIAL_UPSTREAM_SOURCES.length
        || new Set(cache.observations.map(item => item.id)).size !== OFFICIAL_UPSTREAM_SOURCES.length
        || cache.observations.some(item => {
          const official = OFFICIAL_UPSTREAM_SOURCES.find(source => source.id === item.id);
          return !official || item.name !== official.name || item.officialUrl !== official.officialUrl
            || item.adaptation !== official.adaptation || (item.release && !isOfficialObservationLink(item.id, item.release.url));
        }) || cache.features.some(feature => !isOfficialObservationLink(feature.source.upstreamId, feature.source.url))) return;
      if (cache.checkedAt && Date.parse(cache.checkedAt) > this.now() + 300000) return;
      this.cache = cache;
    } catch { /* Invalid or absent cache remains visibly unchecked. */ }
    finally { if (fd !== undefined) closeSync(fd); }
  }
  private assertOwner(actor: string): void {
    if (!actor || !this.options.isOwner(actor)) fail("只有平台所有者可以刷新发行信息或记录功能评估", 403);
  }
  private assertActor(actor: string): void {
    if (!actor) fail("请先登录查看版本信息", 401);
  }
  private async saveCache(cache: UpstreamCache): Promise<void> {
    if (!this.options.cacheFile) return;
    const temporary = `${this.options.cacheFile}.${randomUUID()}.tmp`;
    try {
      const file = await open(temporary, "wx", 0o600);
      try { await file.writeFile(JSON.stringify(cache)); await file.sync(); } finally { await file.close(); }
      await rename(temporary, this.options.cacheFile);
    } finally { await unlink(temporary).catch(() => {}); }
  }
  view(actor: string): UpstreamUpdatesView {
    this.assertActor(actor);
    const now = this.now(), current = currentVersionSchema.parse(this.options.currentVersion(actor));
    const scope = this.options.catalogScope ?? {
      product: "tongzhou-workbench", channel: "preview",
      platform: current.platform === "other" ? "darwin" : current.platform,
      arch: current.arch === "arm64" ? "arm64" : "x64",
    };
    // Do not infer a verified publisher scope from an unsupported host identity.
    let signedRaw: unknown, readFailure = this.catalogReadFailure;
    try { signedRaw = this.options.readSignedCatalog ? this.options.readSignedCatalog() : this.catalogRaw; }
    catch { readFailure = "本地发行签名目录暂无法读取"; }
    const catalog = current.platform === "other" || !["arm64", "x64"].includes(current.arch)
      ? { status: "unknown" as const, reason: "当前系统范围未知，不能核验对应发行条目", metadataVerified: false, runtimeValidated: false as const, receiptHash: null, catalog: null }
      : verifyPublisherCatalog(signedRaw, this.options.trustedKeys ?? [], scope, now);
    if (catalog.status === "unknown" && readFailure) catalog.reason = readFailure;
    return { ...structuredClone(this.cache), current, canManage: this.options.isOwner(actor),
      refreshAfter: this.lastManualAt === undefined ? null : new Date(this.lastManualAt + MANUAL_COOLDOWN).toISOString(),
      stale: !this.cache.checkedAt || now - Date.parse(this.cache.checkedAt) >= DAY,
      catalog, policy: { automaticInstallation: false, modelCalls: false, backgroundPolling: false } };
  }
  async refresh(actor: string, input: { force?: boolean } = {}): Promise<UpstreamUpdatesView> {
    this.assertOwner(actor);
    if (!input || typeof input !== "object" || Array.isArray(input)
      || Object.keys(input).some(key => key !== "force") || (input.force !== undefined && typeof input.force !== "boolean"))
      fail("刷新参数无效", 400);
    if (this.pending) { await this.pending; this.assertOwner(actor); return this.view(actor); }
    const now = this.now();
    if (!input.force && this.cache.checkedAt && now - Date.parse(this.cache.checkedAt) < DAY) return this.view(actor);
    if (this.lastManualAt !== undefined && now - this.lastManualAt < MANUAL_COOLDOWN) fail("请稍后再刷新官方发行信息", 429);
    this.lastManualAt = now;
    this.pending = (async () => {
      const [observed, pinned] = await Promise.all([
        discoverUpstreamUpdates({ fetch: this.options.fetch, now }),
        this.options.catalogPin && !this.options.readSignedCatalog
          ? readPinnedPublisherCatalog(this.options.catalogPin, { fetch: this.options.fetch, now }) : undefined,
      ]);
      // Owner revocation during a request prevents the state mutation as well.
      this.assertOwner(actor);
      const observations = observed.map(item => {
        const previous = this.cache.observations.find(old => old.id === item.id);
        return item.status === "unavailable" && previous?.release
          ? { ...item, release: previous.release, stale: true } : item;
      });
      const existing = new Map(this.cache.features.map(feature => [feature.id, feature]));
      const fresh = observations.flatMap(item => featuresFor(item, now));
      const features = [...fresh.map(feature => existing.get(feature.id) ?? feature),
        ...this.cache.features.filter(feature => !fresh.some(next => next.id === feature.id))].slice(0, 250);
      const cache = upstreamCacheSchema.parse({ format: 1, checkedAt: new Date(now).toISOString(), observations, features });
      await this.saveCache(cache);
      this.cache = cache;
      if (pinned) { this.catalogRaw = pinned.raw ?? undefined; this.catalogReadFailure = pinned.raw === null ? pinned.reason : undefined; }
    })();
    try { await this.pending; } finally { this.pending = undefined; }
    this.assertOwner(actor);
    return this.view(actor);
  }
  async assess(actor: string, featureId: string, raw: unknown): Promise<UpstreamUpdatesView> {
    this.assertOwner(actor);
    if (!/^[a-f0-9]{64}$/.test(featureId)) fail("功能编号无效", 400);
    const checked = featureAssessmentSchema.safeParse(raw);
    if (!checked.success) fail("功能评估格式无效", 400);
    while (this.pending) { await this.pending; this.assertOwner(actor); }
    if (!this.cache.features.some(feature => feature.id === featureId)) fail("找不到对应发行功能", 404);
    const cache = { ...this.cache, features: this.cache.features.map(feature => feature.id === featureId
      ? { ...feature, ...checked.data, assessedAt: new Date(this.now()).toISOString(), runtimeValidated: false as const } : feature) };
    this.pending = (async () => { await this.saveCache(cache); this.cache = cache; })();
    try { await this.pending; } finally { this.pending = undefined; }
    return this.view(actor);
  }
}
