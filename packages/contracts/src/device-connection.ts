import {z} from 'zod';
import {runtimeReferenceSchema} from './plugins.js';

/** Metadata only. No credentials, paths, commands or project grants. */
export const deviceConnectionRegistrationSchema=z.object({
 localConnectionId:z.guid(),
 agent:z.enum(['codex','hermes','qoder-cn','zcode']),
 name:z.string().trim().min(1).max(80).refine(s=>!/[\u0000-\u001f\u007f]/.test(s)),
}).strict();
export const deviceConnectionRegistrationReplySchema=z.object({
 connectionId:z.guid(),deviceId:z.guid(),localConnectionId:z.guid(),
 configVersion:z.number().int().positive(),executionAuthorized:z.literal(false),
}).strict();
const label=z.string().min(1).max(160).refine(s=>!/[\u0000-\u001f\u007f]/.test(s));
const effort=z.enum(['none','minimal','low','medium','high','xhigh','max','ultra']);
const sha=z.string().regex(/^[a-f0-9]{64}$/);
/** Explicit local opt-in. Absence preserves the original per-task consent. */
export const deviceGoalPolicySchema=z.object({
 protocolVersion:z.literal(3),maxSteps:z.literal(2),maxMinutes:z.number().int().min(1).max(30),
 maxStepDurationMs:z.number().int().min(1000).max(600000),
}).strict();
export type DeviceGoalPolicy=z.infer<typeof deviceGoalPolicySchema>;
/** Authenticated device-reported evidence, not remote OS attestation. */
export const windowsCodexIdentitySchema=z.object({
 platform:z.literal('win32'),arch:z.enum(['x64','arm64']),osRelease:label,
 cliVersion:label,cliSha256:sha,policyFingerprint:sha,runtimeFingerprint:sha,
}).strict();
export const windowsCodexAcceptanceSchema=z.object({
 format:z.literal('windows-codex-document-v1'),source:z.literal('native-windows'),
 deviceId:z.guid(),connectionId:z.guid(),identity:windowsCodexIdentitySchema,
 model:label,effort:effort.optional(),checkedAt:z.string().datetime(),evidenceHash:sha,
 checks:z.object({develop:z.literal(true),revise:z.literal(true),readOnlyReview:z.literal(true),scopeDenied:z.literal(true),interrupt:z.literal(true)}).strict(),
}).strict();
export const deviceInspectionSchema=z.object({
 inspectionId:z.guid(),connectionId:z.guid(),configVersion:z.number().int().positive(),
 goalProtocolVersion:z.literal(3).optional(),
 version:label,adapterVersion:label,policyFingerprint:z.string().regex(/^[a-f0-9]{64}$/),
 runtimeFingerprint:z.string().regex(/^[a-f0-9]{64}$/).optional(),
 windowsCodex:z.object({identity:windowsCodexIdentitySchema,acceptance:windowsCodexAcceptanceSchema.optional()}).strict().optional(),
 checks:z.object({installed:z.boolean(),authenticated:z.boolean().nullable(),protocol:z.boolean(),controlledTools:z.boolean(),stop:z.boolean(),reconcile:z.boolean()}).strict(),
 models:z.array(z.object({id:label,name:label,supportedReasoningEfforts:z.array(effort).max(8).optional()}).strict()).max(100),
}).strict().superRefine((v,ctx)=>{if(new Set(v.models.map(m=>m.id)).size!==v.models.length)ctx.addIssue({code:'custom',message:'模型标识重复'});});

export const deviceConnectionGrantSchema=z.object({
 runtimeRef:runtimeReferenceSchema.optional(),
 connectionId:z.guid(),configVersion:z.number().int().positive(),approvalId:z.guid(),
 policyFingerprint:z.string().regex(/^[a-f0-9]{64}$/),model:label,effort:effort.optional(),expiresAt:z.string().datetime(),
 goalPolicy:deviceGoalPolicySchema.optional(),
}).strict();
