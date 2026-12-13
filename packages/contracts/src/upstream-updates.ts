import { z } from "zod";

export const upstreamIds = ["codex", "hermes", "qoder-cn", "zcode", "deepseek-harness"] as const;
export type UpstreamId = typeof upstreamIds[number];
export const changeKinds = ["security", "protocol", "capability", "bugfix", "unknown"] as const;
export type UpstreamChangeKind = typeof changeKinds[number];
export const featureStates = ["discovered", "evaluating", "planned", "deferred", "rejected"] as const;
export type FeatureState = typeof featureStates[number];
const text = (max: number, min = 0) => z.string().min(min).max(max).refine(v => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v));
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const time = z.string().datetime();
const https = z.string().max(1000).url().refine(v => {
  const u = new URL(v);
  return u.protocol === "https:" && !u.username && !u.password && !u.search && !u.hash;
});
export const observedReleaseSchema = z.object({
  version: text(120, 1), title: text(240), publishedAt: time.nullable(),
  url: https, notes: text(12000), digest: sha,
}).strict();
export type ObservedRelease = z.infer<typeof observedReleaseSchema>;
export const upstreamObservationSchema = z.object({
  id: z.enum(upstreamIds), name: text(120), officialUrl: https,
  adaptation: z.enum(["existing-adapter", "candidate"]),
  status: z.enum(["unchecked", "available", "unavailable"]),
  checkedAt: time.nullable(), release: observedReleaseSchema.nullable(),
  stale: z.boolean(), reason: text(240), runtimeValidated: z.literal(false),
}).strict();
export type UpstreamObservation = z.infer<typeof upstreamObservationSchema>;
export const featureAssessmentSchema = z.object({
  state: z.enum(featureStates), userValue: text(1000, 1), impact: text(1000, 1),
  cost: z.enum(["unknown", "small", "medium", "large"]), validation: text(2000, 1),
}).strict();
export type FeatureAssessment = z.infer<typeof featureAssessmentSchema>;
export const upstreamFeatureSchema = featureAssessmentSchema.extend({
  id: sha, source: z.object({ upstreamId: z.enum(upstreamIds), version: text(120, 1),
    url: https, digest: sha }).strict(),
  kind: z.enum(changeKinds), title: text(240), excerpt: text(1600),
  discoveredAt: time, assessedAt: time.nullable(), runtimeValidated: z.literal(false),
}).strict();
export type UpstreamFeature = z.infer<typeof upstreamFeatureSchema>;

export const currentVersionSchema = z.object({
  version: text(120).nullable(), sourceDigest: sha.nullable(),
  provenance: z.enum(["active-release", "development-source", "unknown"]),
  platform: z.enum(["darwin", "win32", "linux", "other"]), arch: text(40),
}).strict();
export type CurrentVersion = z.infer<typeof currentVersionSchema>;
export const catalogReleaseSchema = z.object({
  version: text(120, 1), platform: z.enum(["darwin", "win32", "linux"]),
  arch: z.enum(["arm64", "x64"]), sourceCommit: z.string().regex(/^[a-f0-9]{40}$/),
  downloadUrl: https, sha256: sha, size: z.number().int().positive().max(2 * 1024 ** 3),
}).strict();
export type CatalogRelease = z.infer<typeof catalogReleaseSchema>;
export const publisherCatalogSchema = z.object({
  format: z.literal(1), product: z.literal("tongzhou-workbench"),
  channel: z.enum(["stable", "preview"]), issuedAt: time, expiresAt: time,
  releases: z.array(catalogReleaseSchema).min(1).max(30),
}).strict();
export type PublisherCatalog = z.infer<typeof publisherCatalogSchema>;
export type CatalogScope = {
  product: "tongzhou-workbench"; channel: "stable" | "preview";
  platform: "darwin" | "win32" | "linux"; arch: "arm64" | "x64";
};
export type CatalogVerification = {
  status: "unknown" | "invalid" | "expired" | "verified";
  reason: string; metadataVerified: boolean; runtimeValidated: false;
  receiptHash: string | null; catalog: PublisherCatalog | null;
};
export const upstreamCacheSchema = z.object({
  format: z.literal(1), checkedAt: time.nullable(),
  observations: z.array(upstreamObservationSchema).max(upstreamIds.length),
  features: z.array(upstreamFeatureSchema).max(250),
}).strict();
export type UpstreamCache = z.infer<typeof upstreamCacheSchema>;
export type UpstreamUpdatesView = UpstreamCache & {
  current: CurrentVersion; canManage: boolean; refreshAfter: string | null;
  stale: boolean; catalog: CatalogVerification;
  policy: { automaticInstallation: false; modelCalls: false; backgroundPolling: false };
};
