import { afterEach, expect, it as test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const it = test.skipIf(process.platform !== 'darwin');
const owned: string[] = [];
afterEach(async () => { for (const path of owned.splice(0)) await rm(path, { recursive: true }); });
const run = (args: string[], env = process.env) => spawnSync(process.execPath, ['scripts/validation/mac-validation.mjs', ...args],
  { cwd: process.cwd(), env, encoding: 'utf8', timeout: 15000 });

it('checks a short private non-Git temporary root and real HOME despite inherited unsafe choices, without running tests', async () => {
  const previousHome = process.env.HOME;
  const name = `test-${randomUUID()}`, report = resolve('.local/mac-validation', name); owned.push(report);
  const result = run(['--check-environment', '--report-name', name], { ...process.env, HOME: '/nonexistent-test-home', TMPDIR: process.cwd() });
  expect(result.status, result.stderr).toBe(0);
  const environment = JSON.parse(await readFile(join(report, 'environment.json'), 'utf8'));
  expect(environment).toMatchObject({ platform: 'darwin', homeMatchesSystemUser: true, temporaryOutsideGit: true,
    privateAncestorChainChecked: true, ipcBindPassed: true });
  expect(environment.ipcProbeBytes).toBeLessThanOrEqual(94);
  const temp = JSON.parse(await readFile(join(report, 'temporary-root.json'), 'utf8')).path;
  expect(temp).not.toContain(process.cwd()); await expect(lstat(temp)).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await lstat(report)).mode & 0o077).toBe(0);
  expect((await lstat(join(report, 'environment.json'))).mode & 0o077).toBe(0);
  expect(JSON.parse(await readFile(join(report, 'result.json'), 'utf8'))).toMatchObject({ success: true, testsStarted: 0 });
  expect(process.env.HOME).toBe(previousHome);
});

it('refuses a used report name before any second operation, retaining the first receipt byte-for-byte', async () => {
  const name = `test-${randomUUID()}`, report = resolve('.local/mac-validation', name); owned.push(report);
  expect(run(['--check-environment', '--report-name', name]).status).toBe(0);
  const first = await readFile(join(report, 'result.json'));
  const duplicate = run(['--full', '--report-name', name]);
  expect(duplicate.status).toBe(1); expect(duplicate.stderr).toContain('E_MAC_VALIDATION_REPORT_EXISTS_NO_REPLAY');
  expect(await readFile(join(report, 'result.json'))).toEqual(first);
  await expect(lstat(join(report, 'process.json'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('rejects a report path or omitted mode instead of writing outside its private report area', () => {
  for (const args of [['--full', '--report-name', '../escape'], ['--report-name', 'missing-mode']]) {
    const result = run(args); expect(result.status).toBe(1); expect(result.stderr).toContain('E_MAC_VALIDATION_ARGUMENTS');
  }
});

it('reports full-suite prerequisites without launching tests or silently borrowing another checkout', async () => {
  const name = `test-${randomUUID()}`, report = resolve('.local/mac-validation', name); owned.push(report);
  const result = run(['--check-suite', '--report-name', name]);
  const receipt = JSON.parse(await readFile(join(report, 'suite-preflight.json'), 'utf8'));
  expect(receipt.checks.map((check: {name: string}) => check.name)).toEqual([
    'dependencies-local-to-checkout', 'private-pinned-launcher-runtime',
    'retained-c54-recovery-fixture', 'cloud-fixture-parents', 'checkout-socket-length',
  ]);
  expect(receipt.checks.every((check: {passed: unknown}) => typeof check.passed === 'boolean')).toBe(true);
  expect(receipt.passed).toBe(receipt.checks.every((check: {passed: boolean}) => check.passed));
  expect(result.status, result.stderr).toBe(receipt.passed ? 0 : 1);
  expect(JSON.parse(await readFile(join(report, 'result.json'), 'utf8')))
    .toMatchObject({success: receipt.passed, testsStarted: 0, modelsCalled: 0});
  await expect(lstat(join(report, 'process.json'))).rejects.toMatchObject({code: 'ENOENT'});
  const temp = JSON.parse(await readFile(join(report, 'temporary-root.json'), 'utf8')).path;
  await expect(lstat(temp)).rejects.toMatchObject({code: 'ENOENT'});
});
