import { z } from 'zod';

export const delegationInputSchema = z.object({
  memberId: z.string().min(1).max(100), connectionId: z.string().min(1).max(100),
  taskId: z.guid().optional(), model: z.string().min(1).max(200),
  effort: z.enum(['none','minimal','low','medium','high','xhigh','max','ultra']).optional(),
  roles: z.array(z.enum(['develop','revise','review'])).min(1).max(3).default(['develop','revise','review']),
  minutes: z.number().int().min(1).max(1440).default(60),
  maxCalls: z.number().int().min(1).max(100).default(3),
  perCallMs: z.number().int().min(1000).max(600000).default(600000),
  totalMs: z.number().int().min(1000).max(86400000).default(1200000),
  canAdopt: z.boolean().default(true),
}).strict();
export interface ExecutionControl {
  id: string; projectId: string; ownerId: string; controllerId: string;
  revision: number; updatedAt: string;
}
export interface DelegationReservation {
  requestId: string; runId?: string; reservedAt: string; maxDurationMs: number;
  settledAt?: string; chargedMs?: number;
}
export interface ExecutionDelegation {
  id: string; projectId: string; ownerId: string; memberId: string; membershipId: string;
  connectionId: string; deviceId: string; taskId?: string; model: string; effort?: string;
  configVersion: number; runtimeFingerprint: string; controlRevision: number; roles: ('develop'|'revise'|'review')[];
  createdAt: string; expiresAt: string; revokedAt?: string;
  maxCalls: number; perCallMs: number; totalMs: number; canAdopt: boolean;
  reservations: DelegationReservation[];
}
