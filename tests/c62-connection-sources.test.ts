import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { validateC62ConnectionSources } from '../scripts/inspect-c62-connection-sources.js';
import { validateNativeContinuityReviewArchive } from '../apps/worker/src/native-connection-continuity.js';
import type { C62PolicySet } from '../scripts/inspect-c62-native-compatibility.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/c62-native-compatibility.json', import.meta.url), 'utf8'));
const projections: Record<string, string> = {
  'apps/server/src/agent-guide.ts': '46df41853108eda866301ba1362dd41ad702160f75d4082648d526910b01625f',
  'packages/contracts/src/agent-gateway.ts': 'f23ce5936d882b83b2b0fa10d171187e4ee2d45963b70d2cada2d53bbac20e78',
  'apps/server/src/runtime-integration.ts': '4e23fac8cf164c8e5fbfd9d64a404d397fb795056cbd15147bd0d95dcf831824',
};
const newFile: [string, string] = ['apps/worker/src/native-connection-continuity.ts', '52942bfb22368c0b2028c58a6aa6afe6fcb94e817b6c7fb57a2e59ebc4d30d20'];
function rehash(p: C62PolicySet[keyof C62PolicySet]) {
  p.policyHash = createHash('sha256').update(JSON.stringify({ contract: p.contract, agent: p.agent, files: p.files,
    dependencies: p.dependencies, bundled: p.bundled, compilerOptions: p.compilerOptions })).digest('hex');
}
function policies() {
  const before = {} as C62PolicySet, after = {} as C62PolicySet;
  for (const [target, row] of Object.entries<any>(fixture.targets)) {
    const key = target as keyof C62PolicySet;
    before[key] = structuredClone({ ...fixture.common, agent: row.agent, files: fixture.files[row.files],
      dependencies: fixture.dependencies[row.dependencies], bundled: fixture.bundled[row.bundled], policyHash: row.beforePolicyHash });
    after[key] = structuredClone(before[key]);
    after[key].files = [...after[key].files.map(([path, sha]): [string, string] => [path, projections[path] ?? sha]), newFile]
      .sort(([a], [b]) => a.localeCompare(b));
    rehash(after[key]);
  }
  return { before, after };
}
it('freezes seven policy boundaries and produces only four host metadata references', () => {
  const pair = policies(), original = structuredClone(pair);
  const archive = validateC62ConnectionSources(pair.before, pair.after);
  expect(archive).toMatchObject({ reviewedCompatible: true, permissionsGranted: false, realModelCalls: 0,
    scope: 'installation-metadata-only', restrictions: { nativeProofMigration: false, modelAcceptance: false, deviceGrantMigration: false } });
  expect(archive.policies).toHaveLength(4); expect(archive.reviewedChanges).toHaveLength(4);
  for (const row of archive.policies) expect(() => validateNativeContinuityReviewArchive(archive,
    { transition: archive.transition, agent: row.agent, previousIdentity: { policyHash: row.beforePolicyHash },
      currentIdentity: { policyHash: row.afterPolicyHash } } as any)).not.toThrow();
  expect(pair).toEqual(original);
});
it.each(['missing-target', 'extra-target', 'swapped-target', 'consumer-change', 'tool-change', 'extra-source',
  'both-sides-forged', 'dependencies', 'compiler', 'reverse', 'old-stage'])('rejects source changes outside the reviewed consumer transition: %s', kind => {
  const p = policies();
  if (kind === 'missing-target') delete (p.after as any)['windows-codex'];
  if (kind === 'extra-target') (p.after as any)['host-unknown'] = p.after['host-codex'];
  if (kind === 'swapped-target') p.after['mac-codex'] = p.after['host-codex'];
  if (kind === 'consumer-change' || kind === 'tool-change') {
    p.after['host-codex'].files.find(([path]) => path === (kind === 'consumer-change'
      ? newFile[0] : 'apps/server/src/work-access.ts'))![1] = 'f'.repeat(64); rehash(p.after['host-codex']);
  }
  if (kind === 'extra-source') { p.after['host-codex'].files.push(['extra.ts', 'f'.repeat(64)]); rehash(p.after['host-codex']); }
  if (kind === 'both-sides-forged') for (const x of [p.before, p.after]) {
    x['host-codex'].files[0][1] = 'f'.repeat(64); rehash(x['host-codex']);
  }
  if (kind === 'dependencies') { p.after['host-codex'].dependencies = []; rehash(p.after['host-codex']); }
  if (kind === 'compiler') { p.after['host-codex'].compilerOptions = {}; rehash(p.after['host-codex']); }
  if (kind === 'old-stage') { p.after['host-codex'].files = p.after['host-codex'].files.filter(([path]) => path !== newFile[0]); rehash(p.after['host-codex']); }
  expect(() => kind === 'reverse' ? validateC62ConnectionSources(p.after, p.before) : validateC62ConnectionSources(p.before, p.after)).toThrow();
});
