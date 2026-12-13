/** Exact second C62 source review, including the receipt consumer. This is
 * maintenance metadata, not a plugin grant or evidence of a real model run. */
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_POLICY_CONTRACT } from '../apps/worker/src/agent-policy-dependencies.js';
import { captureC62NativeSourceInventory, type C62PolicySet } from './inspect-c62-native-compatibility.js';

export const C62_CONNECTION_TRANSITION = 'c61.1-to-c62-dsh-continuity-20261023' as const;
const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const reject = (): never => { throw Error('不是本次已审阅的准确源码对；未迁移连接、许可或历史验收'); };
const pins = {
  'host-codex': ['1efd8e339fa2d08224ff9287ba217ae9e26aca56f3bc2de80ae74d9241d94995', '28f9d2d00eb26369bbf902be3d53239f3d0c144e007b57a7907c305ad06b64c5'],
  'host-hermes': ['ff4715f37b5580c894d1a7c757c76cde65d7f21d71c82093aae1c5ae7707d18d', 'eda52348b328a721e3be8d848e6cddd4f0574eb7a2c30009bd90af525666b84f'],
  'host-qoder-cn': ['42cd9ac2baa2b6bdb4c31a6582936099ef2439afdbe34bbfecd23f4fe78536e3', '5719960511e34109f0d9c77cc19d11f420640986333b203e015b91dbfebf4cd9'],
  'host-zcode': ['b6fa553f956b7d3fbfe453792525379cb9a8acd80f01c41da3dac56664cdbf41', '73c00a5103d0c84a738e503873188c6e46d31ee8fae7a407c1379042eac5f2e8'],
  'mac-codex': ['62db2951cf7f25e8bcc6161b5c8387d6843e5a09293106491a05fcd222194215', 'bff09d1a9bc71146048aedd2bcaa699e8eab7a96f69874f03dd655b04380461d'],
  'mac-hermes': ['c070264d98c503bf174a5c49cf6cd1b850d3c572aed434b3e4de68d02705bb3d', 'f2a93bf412e7199a7a2340278a312fd85c51785bde6dc60841c9aab372e95f40'],
  'windows-codex': ['62db2951cf7f25e8bcc6161b5c8387d6843e5a09293106491a05fcd222194215', 'bff09d1a9bc71146048aedd2bcaa699e8eab7a96f69874f03dd655b04380461d'],
} as const;
const changed = {
  'apps/server/src/agent-guide.ts': ['e020d1860438e56c39ba5d57ca0f52636c84d18e9d926033a0347b3b6056fe58', '46df41853108eda866301ba1362dd41ad702160f75d4082648d526910b01625f'],
  'packages/contracts/src/agent-gateway.ts': ['b7b4ac6367f6e57c76a750f7665ca18ea89f2776e5ff1f88b994d1c4e5932717', 'f23ce5936d882b83b2b0fa10d171187e4ee2d45963b70d2cada2d53bbac20e78'],
  'apps/server/src/runtime-integration.ts': ['5b08ce3f90a6a20f936e4ff009a737e03dc2588c26582ec499a8b5b51332c649', '4e23fac8cf164c8e5fbfd9d64a404d397fb795056cbd15147bd0d95dcf831824'],
  'apps/worker/src/native-connection-continuity.ts': [null, '52942bfb22368c0b2028c58a6aa6afe6fcb94e817b6c7fb57a2e59ebc4d30d20'],
} as const;
const targets = Object.keys(pins) as (keyof C62PolicySet)[];
const sameKeys = (value: object, keys: string[]) => JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...keys].sort());
const canonical = (p: C62PolicySet[keyof C62PolicySet]) => sha({ contract: p.contract, agent: p.agent,
  files: p.files, dependencies: p.dependencies, bundled: p.bundled, compilerOptions: p.compilerOptions });

export function validateC62ConnectionSources(before: C62PolicySet, after: C62PolicySet) {
  if (!before || !after || !sameKeys(before, targets) || !sameKeys(after, targets)) return reject();
  for (const key of targets) {
    const a = before[key], b = after[key];
    for (const [value, expected] of [[a, pins[key][0]], [b, pins[key][1]]] as const) {
      if (!value || !sameKeys(value, ['contract', 'agent', 'files', 'dependencies', 'bundled', 'compilerOptions', 'policyHash']) ||
          value.contract !== AGENT_POLICY_CONTRACT || value.policyHash !== expected || canonical(value) !== expected) return reject();
    }
    if (a.agent !== b.agent || ['dependencies', 'bundled', 'compilerOptions'].some(k =>
      JSON.stringify(a[k as keyof typeof a]) !== JSON.stringify(b[k as keyof typeof b]))) return reject();
    const old = new Map(a.files), next = new Map(b.files);
    if (old.size !== a.files.length || next.size !== b.files.length || next.size !== old.size + 1) return reject();
    const delta = [...new Set([...old.keys(), ...next.keys()])].filter(path => old.get(path) !== next.get(path));
    if (delta.length !== Object.keys(changed).length || delta.some(path => {
      const expected = changed[path as keyof typeof changed];
      return !expected || (old.get(path) ?? null) !== expected[0] || next.get(path) !== expected[1];
    })) return reject();
  }
  return { format: 1 as const, kind: 'audited-c62-native-source-review' as const,
    transition: C62_CONNECTION_TRANSITION, reviewedCompatible: true as const,
    realModelCalls: 0 as const, permissionsGranted: false as const,
    policies: (['codex', 'hermes', 'qoder-cn', 'zcode'] as const).map(agent => ({ agent,
      beforePolicyHash: before[`host-${agent}`].policyHash, afterPolicyHash: after[`host-${agent}`].policyHash })),
    reviewedChanges: Object.entries(changed).map(([path, [previous, current]]) => ({ path, previous, current })),
    scope: 'installation-metadata-only' as const,
    restrictions: { nativeProofMigration: false, modelAcceptance: false, deviceGrantMigration: false,
      windowsAcceptance: false, historicalRecordsRewritten: false, sourceMetadataOnly: true },
    inventoryHash: sha({ before, after }),
  };
}

/** Read-only and twice observed. No incoming arbitrary review or hash can widen
 * this exact release pair, and runtime code never imports this maintenance tool. */
export async function inspectC62ConnectionSources(previousSource: string, currentSource: string) {
  const before = await captureC62NativeSourceInventory(previousSource, 0);
  const after = await captureC62NativeSourceInventory(currentSource, 1);
  if (before.path === after.path || before.directory.dev === after.directory.dev && before.directory.ino === after.directory.ino) return reject();
  const reviewed = validateC62ConnectionSources(before.policies, after.policies);
  const finalBefore = await captureC62NativeSourceInventory(previousSource, 0);
  const finalAfter = await captureC62NativeSourceInventory(currentSource, 1);
  if (JSON.stringify(before) !== JSON.stringify(finalBefore) || JSON.stringify(after) !== JSON.stringify(finalAfter)) return reject();
  validateC62ConnectionSources(finalBefore.policies, finalAfter.policies);
  return { ...reviewed, sourceRoots: { before: before.path, after: after.path },
    artifacts: { before: before.artifacts, after: after.artifacts }, basis: 'exact-source-files' as const };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [action, previous, current] = process.argv.slice(2);
  if (action !== 'inspect' || process.argv.length !== 5) throw Error('用法：inspect 旧源码绝对路径 候选源码绝对路径');
  console.log(JSON.stringify(await inspectC62ConnectionSources(previous, current), null, 2));
}
