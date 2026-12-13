import {expect} from 'vitest';
import type {TestResult} from '../packages/contracts/src/index.js';

export const hasPlatformCodeSandbox = process.platform === 'darwin';
export const unsupportedCodeSandbox = '首版测试隔离仅实现 macOS，未执行代码';

/** Assert the real host contract; never relabel an unsupported result as passing. */
export function expectPlatformCodeTest(result: TestResult, macStatus: 'passed' | 'failed' = 'passed', codeHash?: string) {
  expect(result.source).toBe('platform');
  expect(result.codeHash).toMatch(/^[a-f0-9]{64}$/);
  if (codeHash !== undefined) expect(result.codeHash).toBe(codeHash);
  if (hasPlatformCodeSandbox) {
    expect(result.status).toBe(macStatus);
    expect(result.afterCodeHash).toMatch(/^[a-f0-9]{64}$/);
    if (macStatus === 'passed') expect(result.exitCode).toBe(0);
    else {
      expect(typeof result.exitCode).toBe('number');
      expect(result.exitCode).not.toBe(0);
    }
  } else {
    expect(result.status).toBe('not_run');
    expect(result.exitCode).toBeNull();
    expect(result.output).toContain(unsupportedCodeSandbox);
  }
}
