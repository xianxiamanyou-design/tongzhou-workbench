import {z} from 'zod';

// Device metadata is self-reported, never an execution capability grant.
export const deviceClaimSchema=z.object({
 pairingToken:z.string().regex(/^[a-f0-9]{64}$/),
 deviceToken:z.string().regex(/^[a-f0-9]{64}$/),
 name:z.string().trim().min(1).max(60).refine(v=>!/[\p{Cc}\p{Cf}]/u.test(v)),
 platform:z.enum(['darwin','win32','linux']),
 arch:z.enum(['arm64','x64']),
 clientVersion:z.string().regex(/^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/).max(50),
 protocolVersion:z.literal(1),
}).strict();
export const deviceHeartbeatSchema=z.object({sequence:z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)}).strict();
export interface DeviceView {
 id:string; name:string; platform:string; arch:string; clientVersion:string;
 state:'awaiting_approval'|'active'|'revoked'; online:boolean;
 createdAt:string; lastSeenAt?:string; expiresAt:string;
 confirmationCode?:string;
 canApprove:boolean; approvalExpiresAt?:string;
 // No tasks can be dispatched just because pairing succeeds.
 executionAuthorized:false;
}
