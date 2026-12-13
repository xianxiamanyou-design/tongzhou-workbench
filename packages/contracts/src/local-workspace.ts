import {z} from 'zod';

/** Wire-only metadata. Absolute directories are deliberately absent. */
export const localWorkspacePathSchema=z.string().min(1).max(400).refine(value=>
 !value.includes('\\')&&!value.includes(':')&&!value.startsWith('/')&&
 value.split('/').every(part=>!!part&&part!=='.'&&part!=='..'&&!part.startsWith('.')&&!/[\x00-\x1f\x7f]/.test(part)), '需要普通相对文件路径');
export const localWorkspaceFileSchema=z.object({path:localWorkspacePathSchema,writable:z.boolean()}).strict();
export const localWorkspaceManifestEntrySchema=localWorkspaceFileSchema.extend({hash:z.string().regex(/^[a-f0-9]{64}$/).nullable(),bytes:z.number().int().min(0).max(262144)}).strict();
export const localWorkspaceBindingSchema=z.object({
 protocolVersion:z.literal(1),bindingId:z.guid(),ownerId:z.string().min(1).max(100),deviceId:z.guid(),
 files:z.array(localWorkspaceFileSchema).min(1).max(30),
}).strict();
export const localWorkspaceCopySchema=localWorkspaceBindingSchema.extend({
 copyId:z.guid(),kind:z.enum(['git-worktree','copy']),baseManifestHash:z.string().regex(/^[a-f0-9]{64}$/),
 manifest:z.array(localWorkspaceManifestEntrySchema).min(1).max(30),
 state:z.enum(['creating','ready','proposed','applying','recovery_required','applied','conflicted','rolled_back']),
}).strict();
export const localWorkspaceChangeSchema=z.object({path:localWorkspacePathSchema,beforeHash:z.string().regex(/^[a-f0-9]{64}$/).nullable(),afterHash:z.string().regex(/^[a-f0-9]{64}$/).nullable(),content:z.string().max(262144).nullable()}).strict();
export const localWorkspaceProposalSchema=z.object({copyId:z.guid(),baseManifestHash:z.string().regex(/^[a-f0-9]{64}$/),proposalHash:z.string().regex(/^[a-f0-9]{64}$/),changes:z.array(localWorkspaceChangeSchema).max(30)}).strict();
export const localWorkspaceToolSchema=z.object({action:z.enum(['list','read','write','delete','test']),path:localWorkspacePathSchema.optional(),content:z.string().max(262144).optional()}).strict();
export type LocalWorkspaceBinding=z.infer<typeof localWorkspaceBindingSchema>;
export type LocalWorkspaceCopy=z.infer<typeof localWorkspaceCopySchema>;
export type LocalWorkspaceProposal=z.infer<typeof localWorkspaceProposalSchema>;
export type LocalWorkspaceManifestEntry=z.infer<typeof localWorkspaceManifestEntrySchema>;
export type LocalWorkspaceTool=z.infer<typeof localWorkspaceToolSchema>;

export const localWorkspaceAdoptionSchema=z.object({runId:z.guid(),taskId:z.guid(),versionId:z.guid(),versionHash:z.string().regex(/^[a-f0-9]{64}$/),documentHash:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
export type LocalWorkspaceAdoption=z.infer<typeof localWorkspaceAdoptionSchema>;

/** An adopted human document is a fixed version, never a fabricated AI run.
 * The device maps this relative file to its own private local binding. */
export const localWorkspaceRevisionSchema=z.object({
 protocolVersion:z.literal(1),kind:z.literal('manual-document'),
 ownerId:z.string().min(1).max(100),deviceId:z.guid(),bindingId:z.guid(),
 baseManifestHash:z.string().regex(/^[a-f0-9]{64}$/),taskId:z.guid(),initialVersionId:z.guid(),
 versionId:z.guid(),versionHash:z.string().regex(/^[a-f0-9]{64}$/),
 documentPath:localWorkspacePathSchema,documentHash:z.string().regex(/^[a-f0-9]{64}$/),content:z.string().max(200000),
}).strict();
export const localWorkspaceRevisionChoiceSchema=z.object({
 taskId:z.guid(),title:z.string().max(200),versionId:z.guid(),versionHash:z.string().regex(/^[a-f0-9]{64}$/),
 documentPath:localWorkspacePathSchema,
}).strict();
export type LocalWorkspaceRevision=z.infer<typeof localWorkspaceRevisionSchema>;
