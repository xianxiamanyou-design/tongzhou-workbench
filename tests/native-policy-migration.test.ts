import { expect, it } from 'vitest';
import { validateMigrationReview, validateZCodeHostRelocation, validateMcpSubscriptionDelta, validateNativeV2PolicyDelta,
  validateNativePredecessorReview, type MigrationReview } from '../scripts/migrate-native-policy-v2.js';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

function inspected(): MigrationReview {
  return { format: 1, kind: 'audited-native-policy-v2-migration', product: 'qoder-cn', platform: 'darwin', arch: 'arm64',
    osRelease: 'fixture-os', policyContract: 'agent-execution-policy-v2', policyHash: 'a'.repeat(64),
    previousDigest: 'b'.repeat(64), currentDigest: 'c'.repeat(64), sources: [
      { path: 'apps/worker/src/qoder-policy.ts', before: 'd'.repeat(64), after: 'd'.repeat(64), critical: true },
      { path: 'apps/worker/src/qoder-proof.ts', before: 'e'.repeat(64), after: 'f'.repeat(64), critical: false },
    ] };
}
function reviewed(observed = inspected()): MigrationReview {
  return { ...observed, checkedAt: new Date().toISOString(), sources: observed.sources.map(row => ({ ...row,
    reviewedCompatible: true, reason: row.critical ? '独立核对执行和工具源码字节相同。' : '逐项核对仅改变策略指纹契约，当前无网络证明已独立重验。' })) };
}
it('requires a separate explained review for the exact current delta; inspection alone never grants compatibility', () => {
  const current = inspected();
  expect(() => validateMigrationReview(current, current)).toThrow();
  expect(() => validateMigrationReview(reviewed(), current)).not.toThrow();
  for (const patch of [{ currentDigest: '9'.repeat(64) }, { previousDigest: '8'.repeat(64) },
    { policyHash: '7'.repeat(64) }, { platform: 'win32' }, { arch: 'x64' }, { osRelease: 'another-os' },
    { policyContract: 'agent-execution-policy-v1' }, { checkedAt: 'unknown' },
    { checkedAt: new Date(Date.now() + 120000).toISOString() }])
    expect(() => validateMigrationReview({ ...reviewed(), ...patch }, current)).toThrow();
});
it('rejects missing, duplicate, stale, unexplained and substituted source evidence', () => {
  const current = inspected(), good = reviewed();
  for (const sources of [good.sources.slice(1), [good.sources[0], good.sources[0]],
    [good.sources[0], { ...good.sources[1], reason: '通过' }],
    [good.sources[0], { ...good.sources[1], reviewedCompatible: false }],
    [good.sources[0], { ...good.sources[1], after: '1'.repeat(64) }],
    [good.sources[0], { ...good.sources[1], path: 'apps/worker/../../secret.json' }],
    [good.sources[0], { ...good.sources[1], critical: true }]])
    expect(() => validateMigrationReview({ ...good, sources }, current)).toThrow();
});
it('an attestation cannot call changed native permissions compatible even when every hash matches its review', () => {
  const current = inspected(); current.sources[0].after = '9'.repeat(64);
  expect(() => validateMigrationReview(reviewed(current), current)).toThrow();
  current.sources[0].before = null; current.sources[0].after = null;
  expect(() => validateMigrationReview(reviewed(current), current)).toThrow();
});
it('ZCode startup relocation needs its own reviewed bytes and cannot be substituted by a general Host claim', () => {
  const current = inspected(); current.product = 'zcode'; current.hostStartup = {
    previousPath: '.local/zcode-host-old/start-host.mjs', currentPath: '.local/zcode-host-new/start-host.mjs',
    before: '1'.repeat(64), after: '2'.repeat(64),
  };
  const review = reviewed(current);
  expect(() => validateMigrationReview(review, current)).toThrow();
  review.hostStartup = { ...current.hostStartup, reviewedCompatible: true, reason: '独立阅读确认启动文件仅引用新的准确部署目录。' };
  expect(() => validateMigrationReview(review, current)).not.toThrow();
  review.hostStartup.after = '3'.repeat(64);
  expect(() => validateMigrationReview(review, current)).toThrow();
  const qoder = inspected();
  expect(() => validateMigrationReview({ ...reviewed(qoder), hostStartup: review.hostStartup }, qoder)).toThrow();
});
it('only adds the already verified identical full dependency inventory to a legacy ZCode manifest', () => {
  const inventoryHash = 'a'.repeat(64);
  const previous = new Map([['packages/server/dist/index.js', 'b'.repeat(64)], ['runtime/provider.js', 'c'.repeat(64)]]);
  const current = new Map([...previous, ['dependency-files.json', inventoryHash]]);
  expect(() => validateZCodeHostRelocation(previous, current, inventoryHash, inventoryHash)).not.toThrow();
  expect(() => validateZCodeHostRelocation(current, current, inventoryHash, inventoryHash)).not.toThrow();
  for (const changed of [
    new Map([...current, ['runtime/new.js', 'd'.repeat(64)]]),
    new Map([...previous, ['other-inventory.json', inventoryHash]]),
    new Map([...previous, ['dependency-files.json', 'e'.repeat(64)]]),
    new Map([...current, ['runtime/provider.js', 'f'.repeat(64)]]),
    new Map([...current].filter(([path]) => path !== 'runtime/provider.js')),
  ]) expect(() => validateZCodeHostRelocation(previous, changed, inventoryHash, inventoryHash)).toThrow();
  expect(() => validateZCodeHostRelocation(previous, current, '9'.repeat(64), inventoryHash)).toThrow('完整依赖');
  expect(() => validateZCodeHostRelocation(previous, current, '', '')).toThrow('完整依赖');
  expect(() => validateZCodeHostRelocation(current, previous, inventoryHash, inventoryHash)).toThrow();
});
const transportDecline = "if (request.method !== 'POST') return {status:405,headers:{Allow:'POST','Content-Type':'application/json'},body:JSON.stringify({error:'当前 MCP 入口使用独立工具请求，不提供持续消息订阅或会话终止。'})};";
const oldTransport = `export async function agentMcp(gateway: any, principal: any, request: Request, body: unknown) {
  return gateway.projects(principal);
}`;
const newTransport = oldTransport.replace('return gateway', `${transportDecline}\n return gateway`);
it('permits exactly the first non-POST transport decline, without suppressing authorization or POST tool differences', () => {
  expect(() => validateMcpSubscriptionDelta(oldTransport, newTransport)).not.toThrow();
  for (const changed of [newTransport.replace("!== 'POST'", "=== 'POST'"), newTransport.replace('status:405', 'status:200'),
    newTransport.replace('gateway.projects(principal)', 'gateway.projects({})'),
    newTransport.replace('return gateway', 'gateway.deleteProject(principal); return gateway'),
    newTransport.replace(transportDecline, `gateway.projects(principal); ${transportDecline}`),
    newTransport.replace('export async function agentMcp', 'export async function another')])
    expect(() => validateMcpSubscriptionDelta(oldTransport, changed)).toThrow();
});
it('requires equal complete native closures apart from the reviewed transport module, including removed dependencies', () => {
  const before = { contract: 'agent-execution-policy-v2', agent: 'qoder-cn', policyHash: 'a'.repeat(64),
    files: [['apps/server/src/agent-mcp.ts', 'b'.repeat(64)], ['apps/server/src/work-access.ts', 'c'.repeat(64)]],
    dependencies: [], bundled: [], compilerOptions: {} } as Parameters<typeof validateNativeV2PolicyDelta>[0];
  const after: typeof before = { ...before, policyHash: 'd'.repeat(64), files: [['apps/server/src/agent-mcp.ts', 'e'.repeat(64)], before.files[1]] };
  expect(() => validateNativeV2PolicyDelta(before, after)).not.toThrow();
  for (const patch of [{ files: after.files.slice(0, 1) }, { files: [...after.files, ['apps/server/src/new-tool.ts', 'f'.repeat(64)]] },
    { files: [after.files[0], ['apps/server/src/work-access.ts', '9'.repeat(64)]] }, { agent: 'codex' },
    { contract: 'unknown' }, { dependencies: [['node_modules/new-tool', { version: '1' }]] }, { compilerOptions: { allowJs: true } }])
    expect(() => validateNativeV2PolicyDelta(before, { ...after, ...patch } as typeof before)).toThrow();
});
function onboardingPolicies() {
  const value = JSON.parse(readFileSync(new URL('./fixtures/native-onboarding-policy-c38.json', import.meta.url), 'utf8'));
  return { before: { ...value.common, ...value.before } as Parameters<typeof validateNativeV2PolicyDelta>[0],
    after: { ...value.common, ...value.after } as Parameters<typeof validateNativeV2PolicyDelta>[0] };
}
it('recognizes only the complete independently captured C38 onboarding/bootstrap policy pair', () => {
  const { before, after } = onboardingPolicies();
  expect(validateNativeV2PolicyDelta(before, after)).toBe('c38-onboarding-bootstrap-20261014');
  for (const patch of [{ policyHash: '9'.repeat(64) }, { dependencies: [] }, { compilerOptions: {} }, { agent: 'codex' },
    { files: after.files.map(([path, digest]) => [path, path === 'apps/server/src/app.ts' ? '9'.repeat(64) : digest]) },
    { files: [...after.files, ['apps/server/src/additional-authority.ts', '8'.repeat(64)]] },
    { files: after.files.filter(([path]) => path !== 'apps/server/src/friends-bootstrap.ts') }])
    expect(() => validateNativeV2PolicyDelta(before, { ...after, ...patch } as typeof after)).toThrow();
});
it('binds the diagnostics transition to every actual policy file, dependency and compiler, with no permission exemption',()=>{
  const captured=JSON.parse(readFileSync(new URL('./fixtures/native-diagnostics-policy-c38.json',import.meta.url),'utf8'));
  for(const agent of ['codex','hermes','qoder-cn','zcode']) {
    const {before,after}=captured[agent];
    expect(validateNativeV2PolicyDelta(before,after)).toBe('c38-agent-diagnostics-20261014');
    for(const patch of [{policyHash:'9'.repeat(64)},{dependencies:[]},{compilerOptions:{}},
      {files:after.files.filter(([path]:[string,string])=>path!=='apps/server/src/connections.ts')},
      {files:after.files.map(([path,value]:[string,string])=>[path,path==='apps/server/src/work-access.ts'?'8'.repeat(64):value])}])
      expect(()=>validateNativeV2PolicyDelta(before,{...after,...patch})).toThrow();
  }
});
it('rejects a forged baseline with altered permissions on both sides, even when it claims the approved hashes', () => {
  const { before, after } = onboardingPolicies();
  const change = (policy: typeof before) => ({ ...policy, files: policy.files.map(([path, digest]) =>
    [path, path === 'apps/server/src/work-access.ts' ? '8'.repeat(64) : digest] as [string, string]) });
  expect(() => validateNativeV2PolicyDelta(change(before), change(after))).toThrow();
});
it('binds the new transition label to the exact observed review while preserving unlabelled historical reviews', () => {
  const old = inspected(); expect(() => validateMigrationReview(reviewed(old), old)).not.toThrow();
  const observed = { ...old, auditedTransition: 'c38-onboarding-bootstrap-20261014' as const }, good = reviewed(observed);
  expect(() => validateMigrationReview(good, observed)).not.toThrow();
  expect(() => validateMigrationReview({ ...good, auditedTransition: undefined }, observed)).toThrow();
  expect(() => validateMigrationReview({ ...good, auditedTransition: 'mcp-nonpost-405' }, observed)).toThrow();
});
it('binds an existing maintenance alias to actual archived review bytes and the predecessor machine and policy', () => {
  const review = reviewed(), bytes = Buffer.from(JSON.stringify(review));
  const record = { kind: 'audited-compatible-local-update', product: 'qoder-cn', realModelCalls: 0,
    reviewArchiveHash: createHash('sha256').update(bytes).digest('hex'), checkedAt: review.checkedAt,
    currentDigest: review.currentDigest, previousDigest: review.previousDigest, reviewedFiles: review.sources.map(row => row.path) };
  const expected = { product: 'qoder-cn' as const, digest: review.currentDigest, policyHash: review.policyHash,
    platform: review.platform, arch: review.arch, osRelease: review.osRelease,
    sourceScope: review.sources.map(({ path, critical }) => ({ path, critical })) };
  expect(() => validateNativePredecessorReview(record, bytes, expected)).not.toThrow();
  expect(() => validateNativePredecessorReview(record, Buffer.from(JSON.stringify({ ...review, checkedAt: '2000-01-01' })), expected)).toThrow();
  for (const patch of [{ policyHash: '9'.repeat(64) }, { digest: '8'.repeat(64) }, { product: 'zcode' },
    { platform: 'win32' }, { arch: 'x64' }, { osRelease: 'another-machine' }])
    expect(() => validateNativePredecessorReview(record, bytes, { ...expected, ...patch } as typeof expected)).toThrow();
  expect(() => validateNativePredecessorReview({ ...record, previousDigest: '7'.repeat(64) }, bytes, expected)).toThrow();
  for (const sources of [[], review.sources.slice(1), review.sources.map(row => ({ ...row, critical: false }))]) {
    const altered = Buffer.from(JSON.stringify({ ...review, sources }));
    const changedRecord = { ...record, reviewArchiveHash: createHash('sha256').update(altered).digest('hex'), reviewedFiles: sources.map(row => row.path) };
    expect(() => validateNativePredecessorReview(changedRecord, altered, expected)).toThrow();
  }
  expect(() => validateNativePredecessorReview({ ...record, reviewedFiles: [] }, bytes, expected)).toThrow();
  expect(() => validateNativePredecessorReview({ ...record, v2Continuity: { previousPolicyHash: '6'.repeat(64) } }, bytes, expected)).toThrow();
  for (const patch of [{ format: 2 }, { kind: 'unreviewed' }, { policyContract: 'unknown' }]) {
    const altered = Buffer.from(JSON.stringify({ ...review, ...patch }));
    expect(() => validateNativePredecessorReview({ ...record, reviewArchiveHash: createHash('sha256').update(altered).digest('hex') }, altered, expected)).toThrow();
  }
});
it('will not substitute or omit the accurately inspected v2 predecessor chain', () => {
  const observed = inspected(); observed.v2Continuity = { previousPolicyHash: '1'.repeat(64), predecessor: {
    currentDigest: '2'.repeat(64), previousDigest: observed.previousDigest, recordHash: '3'.repeat(64), reviewHash: '4'.repeat(64) } };
  const good = reviewed(observed);
  expect(() => validateMigrationReview(good, observed)).not.toThrow();
  expect(() => validateMigrationReview({ ...good, v2Continuity: undefined }, observed)).toThrow();
  expect(() => validateMigrationReview({ ...good, v2Continuity: { ...good.v2Continuity!, previousPolicyHash: '5'.repeat(64) } }, observed)).toThrow();
  expect(() => validateMigrationReview({ ...good, v2Continuity: { ...good.v2Continuity!, predecessor: undefined } }, observed)).toThrow();
});
