/** Read-only, one-transition audit. This file is not an execution gate and
 * never reads or writes accounts, approvals, run records or Agent credentials.
 * The original policy algorithm and its full dependency boundary are retained.
 */
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { agentPolicyDependencies, AGENT_POLICY_CONTRACT } from '../apps/worker/src/agent-policy-dependencies.js';

type Policy = Awaited<ReturnType<typeof agentPolicyDependencies>>;
type Agent = 'codex' | 'hermes' | 'qoder-cn' | 'zcode';
type Target = 'host-codex' | 'host-hermes' | 'host-qoder-cn' | 'host-zcode' | 'mac-codex' | 'mac-hermes' | 'windows-codex';
export type C62PolicySet = Record<Target, Policy>;
export const C62_NATIVE_TRANSITION = 'c61.1-to-c62-dsh-configuration-20261023' as const;
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const fail = (detail: string): never => { throw Object.assign(Error(detail), { diagnosticCode: 'TZ_C62_COMPATIBILITY_UNVERIFIED' }); };

// Each pair binds the complete original policy serialization, not just the
// two changed files. Device policies retain their extra authority roots.
const pins: Record<Target, { agent: Agent; before: string; after: string }> = {
  'host-codex': { agent: 'codex', before: '1efd8e339fa2d08224ff9287ba217ae9e26aca56f3bc2de80ae74d9241d94995', after: 'c20b7249770a459a02ff997e4ebda915f9f0cb330b73c8b8e650c8d433ec4d4b' },
  'host-hermes': { agent: 'hermes', before: 'ff4715f37b5580c894d1a7c757c76cde65d7f21d71c82093aae1c5ae7707d18d', after: '5e75ab21c0c74363f8b70670b07e4fdc84161bf038a40f38367a4189c77835e8' },
  'host-qoder-cn': { agent: 'qoder-cn', before: '42cd9ac2baa2b6bdb4c31a6582936099ef2439afdbe34bbfecd23f4fe78536e3', after: '9f81af3ff28c5201925158b5d648aeed541cba2b48b650b7e87645358ca95af0' },
  'host-zcode': { agent: 'zcode', before: 'b6fa553f956b7d3fbfe453792525379cb9a8acd80f01c41da3dac56664cdbf41', after: 'd787c5448e4b58530e647624e7b9e890c7773f93d2a1b71dad4ec0973c69e587' },
  'mac-codex': { agent: 'codex', before: '62db2951cf7f25e8bcc6161b5c8387d6843e5a09293106491a05fcd222194215', after: '6db44f2b6c9537801886ea1e3b9fefaac2eb0cc3ccb5a7d822e06cc78b2f0403' },
  'mac-hermes': { agent: 'hermes', before: 'c070264d98c503bf174a5c49cf6cd1b850d3c572aed434b3e4de68d02705bb3d', after: '1b48c7ef5c3c7702c87d3f033fb203ca0f814da1bd3330a82a86c597399d2b65' },
  'windows-codex': { agent: 'codex', before: '62db2951cf7f25e8bcc6161b5c8387d6843e5a09293106491a05fcd222194215', after: '6db44f2b6c9537801886ea1e3b9fefaac2eb0cc3ccb5a7d822e06cc78b2f0403' },
};
const projections: Record<string, readonly [string, string]> = {
  'apps/server/src/agent-guide.ts': ['e020d1860438e56c39ba5d57ca0f52636c84d18e9d926033a0347b3b6056fe58', '46df41853108eda866301ba1362dd41ad702160f75d4082648d526910b01625f'],
  'packages/contracts/src/agent-gateway.ts': ['b7b4ac6367f6e57c76a750f7665ca18ea89f2776e5ff1f88b994d1c4e5932717', 'f23ce5936d882b83b2b0fa10d171187e4ee2d45963b70d2cada2d53bbac20e78'],
};
const builder = 'apps/worker/src/agent-policy-dependencies.ts';
const macDriver = 'apps/worker/src/mac-device-driver.ts';
const windowsDriver = 'apps/worker/src/windows-codex.ts';
// The distributed configuration program is not a native execution dependency.
// Bind its bytes separately; its own tests still do not become native evidence.
const artifactPins: Record<string, readonly [string | null, string]> = {
  [builder]: ['ee579e558b1b4456cfb86e07e27a91beceb43c62a2d8717139e370b2a997e886', 'ee579e558b1b4456cfb86e07e27a91beceb43c62a2d8717139e370b2a997e886'],
  [macDriver]: ['b393d0e6fee0b0fbb93e846b4bfe9a1f14ce7762116b41877e520b0527717fb9', 'b393d0e6fee0b0fbb93e846b4bfe9a1f14ce7762116b41877e520b0527717fb9'],
  [windowsDriver]: ['ae75a1f290959dfd47f16b01dcf51418babfbf10a9d0dad71ab6df033126b3ad', 'ae75a1f290959dfd47f16b01dcf51418babfbf10a9d0dad71ab6df033126b3ad'],
  'apps/server/src/agent-client-program.json': ['e529531ec2d4238d39eb796de84e5132a3103c6b97a31c46951ba83f2b8110e9', 'c952798fa53dd33bb5e72fa1b086f0087070f4ef2071c75c4a566fd2d22491c4'],
  'apps/server/src/agent-client.mjs': ['9fc976fd47522f9d1d30759364b2632b3428f1dc9e326b1a5b8ed46b915801c5', '14e8f15b04cf144265ba93c1d05bfd07ee4ef6120f88540e34dd5094932f653a'],
  'apps/server/src/agent-config-adapters.mjs': ['76b8f4b4413f011e423c685a07b5ecf8c7f073fed3c266c5e7e5988b33c3fc7d', '41a132e53b33e56ad78ccffc9fe3eb6902c0856daa8171d587eb10d31a0f7fb8'],
  'apps/server/src/deepseek-config-runtime.mjs': [null, 'd5dec10ff2c16e16b354989096ee29e4f0df599f6ce8bbf9a5f89b86cdf3714e'],
};
const targets = Object.keys(pins) as Target[];
const canonical = (p: Policy) => hash(JSON.stringify({ contract: p.contract, agent: p.agent, files: p.files,
  dependencies: p.dependencies, bundled: p.bundled, compilerOptions: p.compilerOptions }));
const keysEqual = (value: unknown, keys: string[]) => !!value && typeof value === 'object' && !Array.isArray(value)
  && JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...keys].sort());
function policyFingerprint(target: Target, policyHash: string) {
  if (target.startsWith('mac-')) return hash(JSON.stringify({ version: 'mac-native-device-document-v1', policyHash }));
  if (target === 'windows-codex') return hash(JSON.stringify({ version: 'windows-codex-document-v2', contract: AGENT_POLICY_CONTRACT, policyHash }));
  return policyHash;
}

/** Pure metadata validation, useful for offline audit/tests. It grants nothing;
 * only inspectC62NativeCompatibility observes actual source files. */
export function validateC62NativeCompatibility(before: C62PolicySet, after: C62PolicySet) {
  if (!keysEqual(before, targets) || !keysEqual(after, targets)) fail('需要完整、无重复替代的七组策略');
  const rows = targets.map(target => {
    const a = before[target], b = after[target], pin = pins[target];
    for (const [value, expected] of [[a, pin.before], [b, pin.after]] as const) {
      if (!keysEqual(value, ['contract', 'agent', 'files', 'dependencies', 'bundled', 'compilerOptions', 'policyHash']) ||
          value.contract !== AGENT_POLICY_CONTRACT || value.agent !== pin.agent || value.policyHash !== expected || canonical(value) !== expected)
        fail(`不是已核对的准确策略：${target}`);
    }
    if (['dependencies', 'bundled', 'compilerOptions'].some(key => JSON.stringify(a[key as keyof Policy]) !== JSON.stringify(b[key as keyof Policy])))
      fail('依赖或编译边界发生额外变化');
    const old = new Map(a.files), current = new Map(b.files);
    if (old.size !== a.files.length || current.size !== b.files.length || old.size !== current.size || [...old.keys()].some(path => !current.has(path)))
      fail('策略文件清单变化或重复');
    const changed = [...old.keys()].filter(path => old.get(path) !== current.get(path));
    if (changed.length !== 2 || changed.some(path => !Object.hasOwn(projections, path) ||
        old.get(path) !== projections[path][0] || current.get(path) !== projections[path][1]))
      fail('只允许本次两份准确执行投影变化');
    return { target, beforePolicyHash: a.policyHash, afterPolicyHash: b.policyHash,
      beforeFingerprint: policyFingerprint(target, a.policyHash), afterFingerprint: policyFingerprint(target, b.policyHash),
      unchangedFiles: old.size - 2, changedFiles: changed, dependenciesUnchanged: true };
  });
  return { format: 1 as const, transition: C62_NATIVE_TRANSITION, status: 'source-compatible-not-applied' as const,
    basis: 'validated-policy-metadata' as const, policies: rows,
    historicalEvidenceScope: [
      '本次准确源码对的原生执行、工具、项目权限和设备许可代码及依赖未改变，可进入独立的历史证据复用审查。',
      '旧运行、版本、模型、二进制和设备证据保留原身份；实际安装和原证明有效性仍须另外核对。',
    ],
    restrictions: {
      approvalGranted: false, permissionsMigrated: false, runtimeConsumerImplemented: false,
      historicalRecordsRewritten: false, realTaskRevalidated: false, windowsMachineVerified: false, modelCalls: 0,
      expiredOrRevokedApprovalsRemainInvalid: true, unsettledRunsRemainBlocked: true,
      newModelOrDeviceNotCovered: true, oldPreviewsNeedReconfirmation: true,
    },
  };
}

type FileStamp = { dev: number; ino: number; mode: number; nlink: number; size: number; mtimeMs: number; ctimeMs: number };
const sameStamp = (a: FileStamp, b: FileStamp) => ['dev', 'ino', 'mode', 'nlink', 'size', 'mtimeMs', 'ctimeMs'].every(key => a[key as keyof FileStamp] === b[key as keyof FileStamp]);
async function boundedSource(path: string) {
  const before = await lstat(path);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > 4 * 1024 * 1024 ||
      process.platform !== 'win32' && before.mode & 0o022 || await realpath(path) !== path) fail('源码文件类型、路径、大小或权限无法核实');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!sameStamp(before, await file.stat())) fail('源码文件在打开时变化');
    const bytes = Buffer.alloc(before.size); let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) fail('源码文件读取不完整'); offset += bytesRead;
    }
    const tail = await file.read(Buffer.alloc(1), 0, 1, offset);
    if (tail.bytesRead || !sameStamp(before, await file.stat()) || !sameStamp(before, await lstat(path)) || await realpath(path) !== path)
      fail('源码文件在读取期间变化');
    return bytes;
  } finally { await file.close(); }
}
async function sourceRoot(path: string) {
  if (typeof path !== 'string' || !isAbsolute(path) || resolve(path) !== path || /[\x00-\x1f\x7f]/.test(path)) fail('需要明确的规范源码绝对路径');
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(path) !== path) fail('源码根目录不能是链接或别名');
  return { path, stat };
}
async function inspectArtifacts(root: string, side: 0 | 1) {
  const result: Record<string, string | null> = {};
  for (const [path, pair] of Object.entries(artifactPins)) {
    let observed: string | null;
    try { observed = hash(await boundedSource(join(root, path))); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; observed = null; }
    if (observed !== pair[side]) fail(`准确源码或配置发行物不匹配：${path}`);
    result[path] = observed;
  }
  return result;
}
async function authorityRoots(root: string, target: Target) {
  if (target.startsWith('host-')) return [];
  const path = target.startsWith('mac-') ? macDriver : windowsDriver;
  const symbol = target.startsWith('mac-') ? 'macDevicePolicySources' : 'windowsCodexPolicySources';
  const bytes = await boundedSource(join(root, path));
  if (hash(bytes) !== artifactPins[path][1]) fail('设备策略入口不属于本次已核对源码');
  const file = ts.createSourceFile(path, bytes.toString('utf8'), ts.ScriptTarget.Latest, true);
  const declaration = file.statements.flatMap(statement => ts.isVariableStatement(statement) ? [...statement.declarationList.declarations] : [])
    .find(d => ts.isIdentifier(d.name) && d.name.text === symbol);
  let value = declaration?.initializer;
  if (value && ts.isAsExpression(value)) value = value.expression;
  if (!value || !ts.isArrayLiteralExpression(value) || !value.elements.every(ts.isStringLiteral)) fail('设备策略根目录声明无法静态核对');
  return (value as ts.ArrayLiteralExpression).elements.map(element => (element as ts.StringLiteral).text);
}
async function capturePolicies(root: string) {
  const policies = {} as C62PolicySet;
  for (const target of targets) policies[target] = await agentPolicyDependencies(root, pins[target].agent, await authorityRoots(root, target));
  return policies;
}

/** Shared read-only inventory primitive. Callers must separately validate the
 * exact source pair; capturing an inventory is never compatibility approval. */
export async function captureC62NativeSourceInventory(path: string, side: 0 | 1) {
  const root = await sourceRoot(path);
  if (hash(await boundedSource(fileURLToPath(new URL('../apps/worker/src/agent-policy-dependencies.ts', import.meta.url)))) !== artifactPins[builder][1])
    fail('核验工具的策略算法已经变化');
  const artifacts = await inspectArtifacts(root.path, side);
  const policies = await capturePolicies(root.path);
  const final = await sourceRoot(root.path);
  if (root.stat.ino !== final.stat.ino || root.stat.dev !== final.stat.dev) fail('源码目录在读取期间变化');
  return { path: root.path, directory: { dev: root.stat.dev, ino: root.stat.ino }, artifacts, policies };
}

export async function inspectC62NativeCompatibility(previousSource: string, currentSource: string) {
  const previous = await sourceRoot(previousSource), current = await sourceRoot(currentSource);
  if (previous.path === current.path || previous.stat.dev === current.stat.dev && previous.stat.ino === current.stat.ino)
    fail('旧版和候选源码必须是独立目录');
  // Verify the actual imported implementation as well as both inspected roots.
  if (hash(await boundedSource(fileURLToPath(new URL('../apps/worker/src/agent-policy-dependencies.ts', import.meta.url)))) !== artifactPins[builder][1])
    fail('当前核验工具的策略算法不属于本次已核对版本');
  const artifacts = { before: await inspectArtifacts(previous.path, 0), after: await inspectArtifacts(current.path, 1) };
  const before = await capturePolicies(previous.path), after = await capturePolicies(current.path);
  const result = validateC62NativeCompatibility(before, after);
  // A second complete pass detects mutation of any covered source, lock or
  // compiler boundary during inspection. This is still observation, not a lock.
  const finalBefore = await capturePolicies(previous.path), finalAfter = await capturePolicies(current.path);
  validateC62NativeCompatibility(finalBefore, finalAfter);
  if (JSON.stringify(before) !== JSON.stringify(finalBefore) || JSON.stringify(after) !== JSON.stringify(finalAfter) ||
      JSON.stringify(artifacts.before) !== JSON.stringify(await inspectArtifacts(previous.path, 0)) ||
      JSON.stringify(artifacts.after) !== JSON.stringify(await inspectArtifacts(current.path, 1))) fail('源码在核验期间变化');
  for (const root of [previous, current]) {
    const now = await sourceRoot(root.path);
    if (now.stat.dev !== root.stat.dev || now.stat.ino !== root.stat.ino) fail('源码目录在核验期间被替换');
  }
  return { ...result, basis: 'read-only-source-files' as const, checkedAt: new Date().toISOString(),
    roots: { previous: previous.path, current: current.path }, artifacts,
    inventoryHash: hash(JSON.stringify({ before, after, artifacts })),
    recheckBeforeAnyFutureUse: true, databaseOrApprovalsRead: false, filesWritten: false,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [action, previousSource, currentSource] = process.argv.slice(2);
  try {
    if (action !== 'inspect' || process.argv.length !== 5) fail('用法：inspect 旧版源码绝对路径 候选源码绝对路径；此工具没有 apply 动作');
    console.log(JSON.stringify(await inspectC62NativeCompatibility(previousSource, currentSource), null, 2));
  } catch (error) {
    console.error(JSON.stringify({ status: 'unverified', diagnosticCode: 'TZ_C62_COMPATIBILITY_UNVERIFIED',
      message: error instanceof Error ? error.message : '无法核实准确兼容范围', permissionsMigrated: false, modelCalls: 0 }));
    process.exitCode = 1;
  }
}
