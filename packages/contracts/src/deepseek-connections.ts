import { z } from 'zod';
import type { AgentConnection } from './index.js';

/** This explicit option is separate from desktop account reuse. No program path,
 * endpoint, credential reference, project grant or acceptance flag is writable. */
const fields = {
  name: z.string().trim().min(1).max(80),
  model: z.string().trim().min(1).max(128).regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/),
  thinking: z.enum(['enabled', 'disabled']),
  reasoningEffort: z.enum(['off', 'low', 'high', 'max']),
  maxOutputTokens: z.number().int().min(1).max(8192),
  streamIdleTimeoutMs: z.number().int().min(1000).max(300000),
  clientRequestId: z.guid(),
  expectedConfigVersion: z.number().int().min(0).optional(),
  expectedRevision: z.number().int().min(0).optional(),
};
const thinkingValid = (d:{thinking:string;reasoningEffort:string}) => d.thinking !== 'disabled' || d.reasoningEffort === 'off';
export const deepSeekConnectionInput = z.object({...fields,provider:z.literal('deepseek-official'),
  apiKey:z.string().min(1).max(8192).regex(/^[^\s\x00-\x1f\x7f]+$/).optional(),acknowledgeApiBilling:z.literal(true),
}).strict().refine(thinkingValid, {
  message: '关闭思考时须选择 off',
});
export type DeepSeekConnectionInput = z.infer<typeof deepSeekConnectionInput>;
export const deepSeekAccountConnectionInput=z.object({...fields,provider:z.literal('deepseek-account'),
  authorizationId:z.guid().optional(),acknowledgeAccountAuthorization:z.literal(true),
}).strict().refine(thinkingValid,{message:'关闭思考时须选择 off'});
export type DeepSeekAccountConnectionInput=z.infer<typeof deepSeekAccountConnectionInput>;
export const deepSeekAccountAuthorizationInput=z.object({clientRequestId:z.guid(),target:z.guid().optional(),
  expectedConfigVersion:z.number().int().min(0).optional(),expectedRevision:z.number().int().min(0).optional(),
  acknowledgeAccountAuthorization:z.literal(true),
}).strict();
export type DeepSeekAccountAuthorizationView={id:string;state:'starting'|'waiting-browser'|'authorized'|'saved'|'cancelled'|'expired'|'failed'|'unknown';
  expiresAt:string;accountId?:string;authorizeUrl?:string;connectionId?:string;detail:string};
export type DeepSeekConnectionReceipt = {
  id: string; ownerId: string; connectionId: string; target?: string;
  inputDigest: string; createdAt: string;
};
export function deepSeekConfigurationAvailable(environment?: {nativeHostAvailable: boolean; platform: string; arch: string}) {
  return !!environment?.nativeHostAvailable && environment.platform === 'darwin' && environment.arch === 'arm64';
}
export function deepSeekNativeAccepted(c: AgentConnection) {
  return c.releaseState === 'ready' && c.realTaskVerified === true && !!c.runtimeRef && !!c.runtimeIdentity;
}
