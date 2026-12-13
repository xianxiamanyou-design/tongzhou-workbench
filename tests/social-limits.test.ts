import { expect, it } from 'vitest';
import { readSocialLimits } from '../apps/server/src/social-limits.js';
it('默认内测人数与服务配置严格解析，不接受小数或超限', () => {
  expect(readSocialLimits({})).toEqual({maxAccounts:20,maxProjectMembers:10,maxGroupMembers:20});
  expect(readSocialLimits({RELAY_MAX_ACCOUNTS:'30',RELAY_MAX_PROJECT_MEMBERS:'8',RELAY_MAX_GROUP_MEMBERS:'12'})).toEqual({maxAccounts:30,maxProjectMembers:8,maxGroupMembers:12});
  for (const value of ['', '1', '2.5', '-1', 'Infinity', '1001']) expect(() => readSocialLimits({RELAY_MAX_ACCOUNTS:value})).toThrow();
});
