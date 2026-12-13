import { z } from "zod";
export const pendingReminderCommand = z.object({
  itemId: z.string().min(1).max(200), fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type PendingReminder = {id: string; projectId: string; title: string; fingerprint: string; kind: "work" | "question" | "approval" | "paused" | "grant"};
export const pendingDismissalSchema = z.object({
  id: z.string(), ownerId: z.string(), projectId: z.string(), itemId: z.string(),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/), dismissedAt: z.string().datetime(),
}).strict();
export type PendingDismissal = z.infer<typeof pendingDismissalSchema>;
