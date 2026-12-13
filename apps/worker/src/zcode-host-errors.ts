/** Only the pinned Host's pre-session provider rejection is transferable.
 * Never forward its message, account details, paths, credentials or stack.
 */
export const zcodeProviderRejection = 'provider-not-ready' as const;
export class ZCodeProviderNotReadyError extends Error {
  constructor() {
    super('ZCode 账号当前没有可用模型，请在 ZCode 检查登录、订阅或模型配置；原连接已保留');
    this.name = 'ZCodeProviderNotReadyError';
  }
}
export function isZCodeProviderRejection(method: string, error: unknown): boolean {
  if (method !== 'createSession' || !(error instanceof Error)) return false;
  const value = error as Error & {code?: unknown; data?: unknown};
  const data = value.data;
  return value.code === 'ZCODE_AGENT_PROVIDER_NOT_READY' && !!data &&
    typeof data === 'object' && !Array.isArray(data) &&
    (data as {reason?: unknown}).reason === 'provider_not_ready';
}
