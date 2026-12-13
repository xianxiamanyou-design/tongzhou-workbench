import {z} from 'zod';

const sequence=z.number().int().positive().max(256);
const label=z.string().min(1).max(200).refine(s=>!/[\u0000-\u001f\u007f]/.test(s));
export const deviceUsageSchema=z.object({
 source:z.string().min(1).max(120),scope:z.enum(['run','session']),
 totalTokens:z.number().int().nonnegative().optional(),inputTokens:z.number().int().nonnegative().optional(),
 outputTokens:z.number().int().nonnegative().optional(),contextWindow:z.number().int().positive().nullable().optional(),
 lastInputTokens:z.number().int().nonnegative().optional(),
}).strict();
/** Allowlisted evidence only. Device events never set authorization or run state. */
export const deviceCommandSchema=z.discriminatedUnion('kind',[
 z.object({kind:z.literal('tool'),sequence,args:z.object({action:z.enum(['list','read','write']),path:z.string().max(160).optional(),content:z.string().max(262144).optional()}).strict()}).strict(),
 z.object({kind:z.literal('text'),sequence,text:z.string().max(65536)}).strict(),
 z.object({kind:z.literal('session'),sequence,sessionId:label,turnId:label.optional(),model:label.optional()}).strict(),
 z.object({kind:z.literal('effective_model'),sequence,model:label}).strict(),
 z.object({kind:z.literal('effective_effort'),sequence,effort:z.enum(['none','minimal','low','medium','high','xhigh','max','ultra'])}).strict(),
 z.object({kind:z.literal('usage'),sequence,evidence:deviceUsageSchema}).strict(),
 z.object({kind:z.literal('finish'),sequence,output:z.string().max(200000),stopped:z.boolean()}).strict(),
]);
