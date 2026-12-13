import { z } from "zod";
export const SOCIAL_FILE_LIMITS = Object.freeze({
  image: 10 * 1024 * 1024, file: 20 * 1024 * 1024,
  messageFiles: 5, messageBytes: 50 * 1024 * 1024,
  user: 500 * 1024 * 1024, server: 5 * 1024 * 1024 * 1024,
  pixels: 20_000_000, preview: 2 * 1024 * 1024,
  ttl: 24 * 60 * 60 * 1000, concurrent: 2,
});
export const socialAttachmentRecordSchema = z.object({
  id: z.guid(), conversationId: z.string().min(1).max(150),
  uploaderId: z.string().min(1).max(150), membershipId: z.string().min(1).max(150),
  messageId: z.string().min(1).max(150).optional(),
  state: z.enum(["ready", "bound", "cancelled"]),
  name: z.string().min(1).max(180), mime: z.string().min(1).max(150),
  kind: z.enum(["image", "file"]),
  size: z.number().int().positive().max(SOCIAL_FILE_LIMITS.file),
  hash: z.string().regex(/^[a-f0-9]{64}$/),
  previewSize: z.number().int().positive().max(SOCIAL_FILE_LIMITS.preview).optional(),
  previewHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  createdAt: z.string().datetime(), expiresAt: z.string().datetime(),
}).strict().superRefine((a, ctx) => {
  if ((a.state === "bound") !== Boolean(a.messageId) ||
      (a.kind === "image") !== Boolean(a.previewSize && a.previewHash) ||
      (a.kind === "file" && (a.previewSize !== undefined || a.previewHash !== undefined)) ||
      (a.kind === "image" && a.size > SOCIAL_FILE_LIMITS.image))
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "附件状态或预览记录不完整" });
});
export type SocialAttachmentRecord = z.infer<typeof socialAttachmentRecordSchema>;
