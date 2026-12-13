import { z } from "zod";

const digest = z.string().regex(/^[a-f0-9]{64}$/), key = z.string().min(1).max(160);
export const continuationInputSchema = z.object({
  requestId: z.guid(),
  versionId: z.guid().optional(),
  completed: z.string().max(6000).default(""),
  remaining: z.string().max(6000).default(""),
  nextStep: z.string().max(6000).default(""),
}).strict();
export const continuationBodySchema = z.object({
  id: z.guid(), schemaVersion: z.literal(1), sequence: z.number().int().positive(),
  projectId: key, taskId: z.guid(), authorId: key, requestId: z.guid(), inputHash: digest,
  source: z.enum(["user", "platform", "external-agent"]),
  goalId: z.guid().optional(), goalRunId: z.guid().optional(),
  createdAt: z.string().datetime(), scopeHash: digest,
  task: z.object({title:z.string(),goal:z.string(),criteria:z.string()}).strict(),
  version: z.object({id:z.guid(),hash:digest}).strict().optional(),
  contextVersionId: z.guid().optional(), handoffId: z.guid().optional(),
  sources: z.array(z.object({id:key,hash:digest}).strict()).max(100),
  runIds: z.array(z.guid()).max(200),
  jobIds: z.array(z.guid()).max(200),
  completed: z.string().max(6000), remaining: z.string().max(6000), nextStep: z.string().max(6000),
}).strict();
export const continuationSnapshotSchema = continuationBodySchema.extend({hash:digest}).strict();
export type ContinuationSnapshot = z.infer<typeof continuationSnapshotSchema>;
export interface ContinuationView {
  snapshot: ContinuationSnapshot;
  current: {
    scopeMatches: boolean;
    latestVersionMatches: boolean;
    unresolvedRuns: {id:string;state:string}[];
    unresolvedJobs: {id:string;state:string}[];
    /** Context readiness is informational; it does not grant execution. */
    canPrepareNextStep: boolean;
    reason: string;
  };
}
export interface ContinuationPage {items:ContinuationView[];nextAfter:number;more:boolean}
