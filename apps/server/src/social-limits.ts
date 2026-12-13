/** Limits are server-owned and shared by registration, invitations and groups. */
export interface SocialLimits { maxAccounts: number; maxProjectMembers: number; maxGroupMembers: number }
export const DEFAULT_SOCIAL_LIMITS: Readonly<SocialLimits> = Object.freeze({ maxAccounts: 20, maxProjectMembers: 10, maxGroupMembers: 20 });
export function readSocialLimits(env: NodeJS.ProcessEnv = process.env): SocialLimits {
  const read = (key: string, fallback: number, max: number) => {
    const raw = env[key]; if (raw === undefined) return fallback;
    if (!/^[0-9]+$/.test(raw)) throw Error(`${key} 须为整数`);
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 2 || value > max) throw Error(`${key} 须为 2–${max}`);
    return value;
  };
  return { maxAccounts: read('RELAY_MAX_ACCOUNTS', 20, 1000), maxProjectMembers: read('RELAY_MAX_PROJECT_MEMBERS', 10, 100), maxGroupMembers: read('RELAY_MAX_GROUP_MEMBERS', 20, 200) };
}
