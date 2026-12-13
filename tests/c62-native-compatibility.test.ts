import { afterEach, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { inspectC62NativeCompatibility, validateC62NativeCompatibility, C62_NATIVE_TRANSITION,
  type C62PolicySet } from '../scripts/inspect-c62-native-compatibility.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/c62-native-compatibility.json', import.meta.url), 'utf8'));
const currentProjections: Record<string, string> = {
  'apps/server/src/agent-guide.ts': '46df41853108eda866301ba1362dd41ad702160f75d4082648d526910b01625f',
  'packages/contracts/src/agent-gateway.ts': 'f23ce5936d882b83b2b0fa10d171187e4ee2d45963b70d2cada2d53bbac20e78',
};
function policies() {
  const before = {} as C62PolicySet, after = {} as C62PolicySet;
  for (const [target, row] of Object.entries<any>(fixture.targets)) {
    const key = target as keyof C62PolicySet;
    before[key] = structuredClone({ ...fixture.common, agent: row.agent, files: fixture.files[row.files],
      dependencies: fixture.dependencies[row.dependencies], bundled: fixture.bundled[row.bundled], policyHash: row.beforePolicyHash });
    after[key] = structuredClone({ ...before[key], policyHash: row.afterPolicyHash,
      files: before[key].files.map(([path, digest]) => [path, currentProjections[path] ?? digest]) });
  }
  return { before, after };
}
const reject = (change: (pair: ReturnType<typeof policies>) => void) => {
  const pair = policies(); change(pair);
  expect(() => validateC62NativeCompatibility(pair.before, pair.after)).toThrow();
};
function rehash(policy: C62PolicySet[keyof C62PolicySet]) {
  policy.policyHash = createHash('sha256').update(JSON.stringify({ contract: policy.contract, agent: policy.agent,
    files: policy.files, dependencies: policy.dependencies, bundled: policy.bundled, compilerOptions: policy.compilerOptions })).digest('hex');
}

it('recognizes all seven complete frozen inventories without granting or rewriting any permission', () => {
  const pair = policies(), original = structuredClone(pair);
  const report = validateC62NativeCompatibility(pair.before, pair.after);
  expect(report.transition).toBe(C62_NATIVE_TRANSITION);
  expect(report.status).toBe('source-compatible-not-applied');
  expect(report.basis).toBe('validated-policy-metadata');
  expect(report.policies).toHaveLength(7);
  expect(report.policies.find(row => row.target === 'mac-codex')?.afterFingerprint).toBe('1e2df7adbd9addb90d2b68fe19694fa770906bd6e7ccc29ffddb791727d98bd7');
  expect(report.policies.find(row => row.target === 'windows-codex')?.afterFingerprint).toBe('c8fef190d451b76e514dcb36febac9d846f3c3fc8070e59c19ed3874055e9db1');
  expect(report.restrictions).toMatchObject({ approvalGranted: false, permissionsMigrated: false,
    runtimeConsumerImplemented: false, historicalRecordsRewritten: false, realTaskRevalidated: false,
    windowsMachineVerified: false, modelCalls: 0, expiredOrRevokedApprovalsRemainInvalid: true,
    unsettledRunsRemainBlocked: true, newModelOrDeviceNotCovered: true, oldPreviewsNeedReconfirmation: true });
  expect(pair).toEqual(original);
});

it('does not accept incomplete target inventories, additional targets, or swapping host and device boundaries', () => {
  reject(({ after }) => { delete (after as any)['windows-codex']; });
  reject(({ after }) => { (after as any)['linux-codex'] = after['host-codex']; });
  reject(({ after }) => { after['mac-codex'] = after['host-codex']; });
  reject(({ before }) => { before['host-codex'] = before['host-hermes']; });
});

it('rejects a forged policy hash, self-consistent unapproved hashes, and the reverse transition', () => {
  reject(({ after }) => { after['host-codex'].policyHash = '9'.repeat(64); });
  reject(({ after }) => { after['host-codex'].files[0][1] = '9'.repeat(64); rehash(after['host-codex']); });
  const { before, after } = policies();
  expect(() => validateC62NativeCompatibility(after, before)).toThrow();
});

it('rejects any extra source edit even when both sides are forged to hide it in the delta', () => {
  for (const key of Object.keys(policies().before) as (keyof C62PolicySet)[]) {
    reject(({ after }) => { after[key].files.find(([path]) => path === 'apps/server/src/work-access.ts')![1] = '7'.repeat(64); });
    reject(({ before, after }) => {
      for (const set of [before, after]) {
        set[key].files.find(([path]) => path === 'apps/server/src/work-access.ts')![1] = '7'.repeat(64);
        rehash(set[key]);
      }
    });
  }
});

it('rejects omitted, extra or duplicated dependency files and altered exact guide or enum projections', () => {
  reject(({ after }) => { after['host-codex'].files.pop(); });
  reject(({ after }) => { after['host-codex'].files.push(['apps/server/src/extra-authority.ts', '7'.repeat(64)]); });
  reject(({ after }) => { after['host-codex'].files.push(after['host-codex'].files[0]); });
  for (const file of Object.keys(currentProjections))
    reject(({ after }) => { after['host-codex'].files.find(([path]) => path === file)![1] = '8'.repeat(64); });
});

it('rejects dependency, bundled authority, compiler and policy-contract changes', () => {
  reject(({ after }) => { after['host-codex'].dependencies = []; });
  reject(({ after }) => { (after['host-codex'].dependencies[0][1] as any).version = '99.0.0'; });
  reject(({ after }) => { after['host-zcode'].bundled = []; });
  reject(({ after }) => { after['host-codex'].compilerOptions = {}; });
  reject(({ after }) => { (after['host-codex'] as any).contract = 'agent-execution-policy-v3'; });
  reject(({ after }) => { (after['host-codex'] as any).approved = true; });
});

const generated: string[] = [];
afterEach(async () => { for (const path of generated.splice(0)) await rm(path, { recursive: true, force: true }); });
async function temporaryRoots() {
  const base = resolve('.local/agent-evolution-c62-20261023/compatibility/tests');
  await mkdir(base, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(base, 'source 中文 ')); generated.push(root);
  const before = join(root, 'before'), after = join(root, 'after');
  await mkdir(before); await mkdir(after);
  return { root, before, after };
}

it('does not follow alias source roots or inspect a source directory as both versions', async () => {
  const { root, before, after } = await temporaryRoots();
  await expect(inspectC62NativeCompatibility('relative', after)).rejects.toThrow('绝对路径');
  await expect(inspectC62NativeCompatibility(before, before)).rejects.toThrow('独立目录');
  const alias = join(root, 'alias'); await symlink(before, alias, 'dir');
  await expect(inspectC62NativeCompatibility(alias, after)).rejects.toThrow('链接');
});

it.each(['absent', 'substituted'] as const)('rejects %s source proof without executing it or accepting a changed verifier', async kind => {
  const { before, after } = await temporaryRoots();
  const sourcePath = join(before, 'apps/worker/src/agent-policy-dependencies.ts');
  const untrustedSource = 'throw Error("must never execute");';
  if (kind === 'substituted') {
    await mkdir(join(before, 'apps/worker/src'), { recursive: true });
    await writeFile(sourcePath, untrustedSource);
  }
  // This audit belongs to an immutable historical source pair. Later execution
  // changes must reject the imported verifier itself before inspecting roots;
  // do not refresh its pins merely to preserve the former error wording.
  const importedBuilderHash = createHash('sha256').update(readFileSync(new URL(
    '../apps/worker/src/agent-policy-dependencies.ts', import.meta.url))).digest('hex');
  const frozenBuilderHash = 'ee579e558b1b4456cfb86e07e27a91beceb43c62a2d8717139e370b2a997e886';
  await expect(inspectC62NativeCompatibility(before, after)).rejects.toMatchObject({
    diagnosticCode: 'TZ_C62_COMPATIBILITY_UNVERIFIED',
    message: importedBuilderHash === frozenBuilderHash
      ? '准确源码或配置发行物不匹配：apps/worker/src/agent-policy-dependencies.ts'
      : '当前核验工具的策略算法不属于本次已核对版本',
  });
  if (kind === 'substituted') expect(readFileSync(sourcePath, 'utf8')).toBe(untrustedSource);
});

it('has no apply command and exits unsuccessful without taking data or permission paths', () => {
  let output = '';
  try {
    execFileSync(process.execPath, ['--import', 'tsx', resolve('scripts/inspect-c62-native-compatibility.ts'), 'apply', '/no-previous', '/no-current'],
      { encoding: 'utf8', stdio: 'pipe', timeout: 10000 });
    throw Error('unexpected CLI success');
  } catch (error) {
    const result = error as { status?: number; stderr?: string };
    expect(result.status).toBe(1); output = String(result.stderr);
  }
  expect(JSON.parse(output)).toMatchObject({ status: 'unverified', permissionsMigrated: false, modelCalls: 0 });
  expect(output).toContain('没有 apply');
});
