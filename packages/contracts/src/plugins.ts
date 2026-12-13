import { z } from "zod";

/** Bundled, reviewed modules only. A manifest is not a sandbox or permission. */
export const PLUGIN_CONTRACT_VERSION = "1" as const;
export const CAPABILITY_IDS = [
  "runtime.identity", "protocol.handshake", "model.catalog", "files.controlled",
  "task.answer", "task.document", "task.code", "task.review", "session.resume",
  "run.stop", "run.reconcile", "tests.node", "browser.static", "artifact.export",
  "work.plan", "work.goal", "skill.text", "browser.images",
] as const;
export type CapabilityId = typeof CAPABILITY_IDS[number];
export const capabilityStatusSchema = z.enum(["supported", "unsupported", "unknown"]);
export type CapabilityStatus = z.infer<typeof capabilityStatusSchema>;
export const pluginPlatformSchema = z.enum(["darwin", "win32", "linux"]);
export type PluginPlatform = z.infer<typeof pluginPlatformSchema>;
const label = z.string().trim().min(1).max(200).refine(v => !/[\u0000-\u001f\u007f]/.test(v));
const pluginId = z.string().regex(/^[a-z][a-z0-9.-]{1,79}$/);
const version = z.string().regex(/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?$/);
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const https = z.string().max(1000).url().refine(v => {
  const u = new URL(v); return u.protocol === "https:" && !u.username && !u.password;
}, "来源必须为无凭据 HTTPS 地址");
const license = z.object({ spdx: label, sourceUrl: https }).strict();
const capability = z.object({
  id: z.enum(CAPABILITY_IDS), provider: z.enum(["native", "platform"]),
  declared: capabilityStatusSchema, required: z.boolean().default(false),
  systems: z.array(pluginPlatformSchema).min(1).max(3).optional(),
}).strict();

export const pluginManifestSchema = z.object({
  id: pluginId, name: label, version, contractVersion: z.literal(PLUGIN_CONTRACT_VERSION),
  kind: z.enum(["agent", "work-capability", "ui-extension"]),
  agent: z.enum(["codex", "hermes", "qoder-cn", "zcode", "model-api", "deepseek-harness"]).optional(),
  distribution: z.literal("platform-bundled"),
  status: z.enum(["available", "pending-adaptation"]),
  source: z.object({ publisherId: pluginId, officialUrl: https,
    releaseHosts: z.array(z.string().regex(/^[a-z0-9.-]+$/)).min(1).max(10),
  }).strict(),
  license,
  supportedSystems: z.array(pluginPlatformSchema).min(1).max(3),
  protocol: z.object({ id: label, version: label }).strict(),
  capabilities: z.array(capability).max(CAPABILITY_IDS.length),
  uiSlots: z.array(z.enum(["connection-details", "work-modes", "evidence-panel"])).max(3),
}).strict().superRefine((v, ctx) => {
  for (const [values, name] of [[v.supportedSystems, "系统"], [v.uiSlots, "界面位置"],
    [v.capabilities.map(c => c.id), "能力"]] as const)
    if (new Set(values).size !== values.length)
      ctx.addIssue({ code: "custom", message: `插件${name}声明重复` });
  if (v.status === "pending-adaptation" && v.capabilities.some(c => c.declared === "supported"))
    ctx.addIssue({ code: "custom", message: "待适配插件不能声明已支持能力" });
  if (v.capabilities.some(c => c.systems?.some(system => !v.supportedSystems.includes(system))))
    ctx.addIssue({ code: "custom", message: "能力系统范围超出插件支持范围" });
});
export type PluginManifest = z.infer<typeof pluginManifestSchema>;

export const runtimeIdentitySchema = z.object({
  deviceId: label, platform: pluginPlatformSchema, arch: z.enum(["x64", "arm64"]),
  upstreamVersion: label, binaryHash: sha, runtimeFingerprint: sha, policyHash: sha,
}).strict();
export type RuntimeIdentity = z.infer<typeof runtimeIdentitySchema>;
export const runtimeReferenceSchema = z.object({
  releaseId: z.guid(), pluginId, pluginVersion: version, upstreamVersion: label,
  digest: sha, runtimeFingerprint: sha, policyHash: sha,
}).strict();
export type RuntimeReference = z.infer<typeof runtimeReferenceSchema>;
export const runtimeSourceSchema = z.object({
  url: https, publisherId: pluginId,
  verification: z.object({
    method: z.enum(["official-release-channel", "publisher-signature"]),
    receiptHash: sha, verifiedAt: z.string().datetime(),
  }).strict().optional(),
}).strict();
export const runtimeChangeSchema = z.enum(["text", "protocol", "execution", "permissions"]);
export type RuntimeChange = z.infer<typeof runtimeChangeSchema>;
export const runtimeReleaseSchema = z.object({
  id: z.guid(), ownerId: label, connectionId: label,
  pluginId, pluginVersion: version, contractVersion: z.literal(PLUGIN_CONTRACT_VERSION),
  upstreamVersion: label, digest: sha, identity: runtimeIdentitySchema,
  source: runtimeSourceSchema, license, changeKind: runtimeChangeSchema,
  validationRequirement: z.enum(["inspection", "compatibility", "acceptance"]),
  createdAt: z.string().datetime(),
}).strict().superRefine((v, ctx) => {
  if (v.upstreamVersion !== v.identity.upstreamVersion)
    ctx.addIssue({ code: "custom", message: "发行版本与运行时身份不一致" });
});
export type RuntimeRelease = z.infer<typeof runtimeReleaseSchema>;

export const runtimeEvidenceSchema = z.object({
  id: z.guid(), releaseId: z.guid(), connectionId: label,
  kind: z.enum(["inspection", "compatibility", "acceptance"]),
  identity: runtimeIdentitySchema, model: label.nullable(),
  state: z.enum(["passed", "failed", "blocked"]), simulated: z.boolean(),
  checks: z.array(z.object({ id: z.enum(CAPABILITY_IDS), provider: z.enum(["native", "platform"]),
    status: capabilityStatusSchema, detail: z.string().max(1000),
  }).strict()).max(CAPABILITY_IDS.length),
  records: z.array(z.object({ kind: z.enum(["inspection", "test", "run"]),
    id: label, hash: sha.optional(), exitCode: z.number().int().optional(),
  }).strict()).max(100),
  detail: z.string().max(2000), checkedAt: z.string().datetime(),
}).strict().superRefine((v, ctx) => {
  if (new Set(v.checks.map(c => c.id)).size !== v.checks.length)
    ctx.addIssue({ code: "custom", message: "验收能力重复" });
  const taskChecks = v.checks.some(c => c.id.startsWith("task.") || c.id === "session.resume");
  if (taskChecks && !v.model) ctx.addIssue({ code: "custom", message: "任务能力验收必须绑定明确模型" });
});
export type RuntimeEvidence = z.infer<typeof runtimeEvidenceSchema>;

export interface RuntimeSelection {
  id: string;
  ownerId: string;
  connectionId: string;
  stable: RuntimeReference;
  history: RuntimeReference[];
  generation: number;
  selectedAt: string;
  /** Restoring a backup keeps history but never revives runtime approval. */
  state: "active" | "needs-recheck";
}
export interface CapabilityRecord {
  id: CapabilityId;
  provider: "native" | "platform";
  declared: CapabilityStatus;
  status: CapabilityStatus;
  detail: string;
  platform?: PluginPlatform;
  deviceId?: string;
  model?: string;
  runtimeRef?: RuntimeReference;
  evidenceId?: string;
  checkedAt?: string;
}

/** Web management input: no paths, commands, hashes or caller-supplied success. */
export const runtimePrepareSchema = z.object({
  upstreamVersion: label, expectedConfigVersion: z.number().int().positive().optional(),
}).strict();
export const runtimeBindSchema = z.object({
  model: label, capabilities: z.array(z.enum(CAPABILITY_IDS)).max(CAPABILITY_IDS.length),
}).strict();
