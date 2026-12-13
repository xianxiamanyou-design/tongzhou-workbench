// Local maintainer tool. Inspection does not approve a change. Applying an
// independently reviewed, exactly bound delta only links historical identities;
// the original proof, suite, runs and their model outputs are never rewritten.
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { arch, platform, release } from 'node:os';
import { fileURLToPath } from 'node:url';
import { agentPolicyDependencies, agentPolicySource, AGENT_POLICY_CONTRACT } from '../apps/worker/src/agent-policy-dependencies.js';
import ts from 'typescript';
import { nativeFileGuard } from '../apps/worker/src/native-file-guard.js';
import { compatibleNativeDigest } from '../apps/worker/src/native-proof-compatibility.js';
import { qoderAdapterVersion, qoderPolicyVersion } from '../apps/worker/src/qoder-policy.js';
import { qoderBinaryHash, qoderRelease } from '../apps/worker/src/qoder-process.js';
import { qoderSecuritySources, qoderProofName, validateQoderProof, type QoderProofBinding } from '../apps/worker/src/qoder-proof.js';
import { deploymentSchema, fingerprintDeployment, zcodeExecutionSources } from '../apps/worker/src/zcode-deployment.js';
import { checkedZCodeBinary, ZCODE_CLI_HASH, ZCODE_PROVIDER_HASH } from '../apps/worker/src/zcode-binary.js';
import { verifyZCodeDependencyInventory } from '../apps/worker/src/zcode-host-assets.js';

type Product = 'qoder-cn' | 'zcode';
type AuditedTransition = 'mcp-nonpost-405' | 'c38-onboarding-bootstrap-20261014' | 'c38-agent-diagnostics-20261014';
const guard = nativeFileGuard();
const sha = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
const criticalSources = [
  'apps/server/src/engine.ts', 'apps/server/src/collab.ts', 'apps/server/src/connections.ts',
  'apps/server/src/files.ts', 'apps/server/src/work-access.ts', 'apps/server/src/qoder-access.ts',
  'apps/server/src/qoder-acceptance.ts', 'apps/worker/src/tool-bridge.ts', 'apps/worker/src/native-file-guard.ts',
  'apps/worker/src/windows-tool-pipe.ts', 'apps/worker/src/windows-powershell.ts', 'apps/worker/src/mcp-stdio.ts',
  'apps/worker/src/acp-client.ts', 'apps/worker/src/qoder-runtime.ts', 'apps/worker/src/qoder-process.ts',
  'apps/worker/src/qoder-policy.ts', 'apps/worker/src/qoder-inspection.ts', 'apps/worker/src/zcode-policy.ts',
  'apps/worker/src/zcode-host-guard.ts', 'apps/worker/src/zcode-tool-session.ts',
  'apps/worker/src/zcode-prepared-session.ts', 'apps/worker/src/zcode-startup-guard.ts',
];
const validPath = (path: string) => /^(?:apps|packages|scripts)\/[A-Za-z0-9_./-]+$/.test(path)
  && path.split('/').every(part => part && part !== '.' && part !== '..')
  || path === 'package-lock.json' || path === 'tsconfig.json';

async function boundedRead(path: string, maximum: number, privateFile = false) {
  const before = await lstat(path);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > maximum || await realpath(path) !== resolve(path))
    throw Error('迁移核对文件的类型、大小或链接不符合要求');
  await guard.permissions(path, privateFile);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = await file.stat();
    if (opened.dev !== before.dev || opened.ino !== before.ino) throw Error('迁移核对文件读取前已替换');
    const bytes = await file.readFile(), after = await file.stat();
    if (bytes.length > maximum || after.size !== before.size || after.mtimeMs !== before.mtimeMs)
      throw Error('迁移核对文件在读取期间变化');
    return bytes;
  } finally { await file.close(); }
}
async function sourceHash(root: string, path: string): Promise<string | null> {
  if (!validPath(path)) throw Error('迁移源码清单包含非法路径');
  const file = resolve(root, path);
  if (await realpath(file).catch((error: any) => { if (error.code === 'ENOENT') return undefined; throw error; }) === undefined) return null;
  if (await realpath(file) !== file) throw Error('迁移源码不能通过链接读取');
  return sha(await boundedRead(file, 4 * 1024 * 1024));
}
async function directory(path: string, privateDirectory = false) {
  if (!isAbsolute(path)) throw Error('迁移目录必须为明确的绝对路径');
  const root = resolve(path), stat = await lstat(root);
  if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(root) !== root) throw Error('迁移目录必须是原目录，不能是链接');
  await guard.permissions(root, privateDirectory);
  return root;
}
export interface MigrationOptions {
  product: Product; previousSource: string; currentSource: string; previousData: string; currentData: string;
}
export interface MigrationReview {
  format: 1; kind: 'audited-native-policy-v2-migration'; product: Product;
  platform: string; arch: string; osRelease: string; policyContract: string; policyHash: string;
  previousDigest: string; currentDigest: string;
  auditedTransition?: AuditedTransition;
  v2Continuity?: { previousPolicyHash: string; predecessor?: {
    recordHash: string; reviewHash: string; currentDigest: string; previousDigest: string } };
  sources: { path: string; before: string | null; after: string | null; critical: boolean;
    reviewedCompatible?: boolean; reason?: string }[];
  hostStartup?: { previousPath: string; currentPath: string; before: string; after: string;
    reviewedCompatible?: boolean; reason?: string };
  checkedAt?: string;
}
function requireProofDirectory(root: string) { return directory(join(root, 'proofs'), true); }
type Policy = Awaited<ReturnType<typeof agentPolicyDependencies>>;
/** This maintenance scope permits precisely the reviewed transport-only fix.
 * OAuth, POST tools, native permission code and dependency changes remain new
 * acceptance work. It does not generally declare MCP changes harmless. */
export function validateMcpSubscriptionDelta(before: string, after: string) {
  const printer = ts.createPrinter();
  const parse = (text: string) => ts.createSourceFile('agent-mcp.js', agentPolicySource('apps/server/src/agent-mcp.ts', text).text,
    ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
  const old = parse(before), current = parse(after);
  const expected = parse("if (request.method !== 'POST') return {status:405,headers:{Allow:'POST','Content-Type':'application/json'},body:JSON.stringify({error:'当前 MCP 入口使用独立工具请求，不提供持续消息订阅或会话终止。'})};");
  const fn = current.statements.find(s => ts.isFunctionDeclaration(s) && s.name?.text === 'agentMcp') as ts.FunctionDeclaration | undefined;
  const first = fn?.body?.statements[0];
  if (!fn?.body || !first || printer.printNode(ts.EmitHint.Unspecified, first, current) !==
      printer.printNode(ts.EmitHint.Unspecified, expected.statements[0], expected))
    throw Error('本次兼容维护只接受准确的 MCP 非 POST 405 修复');
  const result = ts.transform(current, [context => node => ts.visitNode(node, function visit(n: ts.Node): ts.VisitResult<ts.Node> {
    if (n === fn) return context.factory.updateFunctionDeclaration(fn, fn.modifiers, fn.asteriskToken, fn.name,
      fn.typeParameters, fn.parameters, fn.type, context.factory.updateBlock(fn.body!, fn.body!.statements.slice(1)));
    return ts.visitEachChild(n, visit, context);
  }) as ts.SourceFile]);
  try {
    if (printer.printFile(old) !== printer.printFile(result.transformed[0]))
      throw Error('MCP 还有其他源码或权限变化，不能继承旧验收');
  } finally { result.dispose(); }
}
// Exact independently inspected C38 -> onboarding/private-bootstrap delta.
// These are executable-projection hashes, not a filename ignore list. The
// whole policies are pinned too: an unchanged but different permission module
// on both sides, added dependency, compiler or runtime cannot use this case.
const onboardingPolicies: Record<string, readonly [string, string]> = {
  codex: ['96d37906d69b05e3c5ad9350bf3a3e13d4232e6011da76b186c6df3f432ba164', '68720f504e8d201e5c9a8c7f21ec7fa39efc830a4f546f321be96ea5c9419359'],
  hermes: ['4084d895c3f263a32fed788724a4bc442fc1c9b6622cd40489054fa67a1c0b9a', '4bd6a7a69d7106eea703897ae04eb3dca2fa78061866c2c21b9b75760b27baf9'],
  'qoder-cn': ['8d4da2a71d691799e0ea1d254099e8f248d1974d11a881c8185e445cd7f7f2f0', 'd1772f71847cf3eaaacffd0acab2b8d8859b53b21c8efbda6860c2f7dc88c8be'],
  zcode: ['a5a4509a2cf9cf558a6e3663f54ecffef4bdb56c09024e0748247386d1d54d1f', 'e168e7cbcb77f75fabab478cfca77723678c8ab36acca36b6fb2b58599d6501a'],
};
const onboardingProjection: Record<string, readonly [string | null, string | null]> = {
  'apps/server/src/agent-client.mjs': ['75ac03e43b1a3a30aa905c95f02cb90f10800e70c0945640abc99d87c6fd91aa', null],
  'apps/server/src/agent-gateway-routes.ts': ['3e6f39db095345011fe36292ea8a8963088da78fbc433fd1e40823465ec9c4d4', 'f2c00d02f7c632e97387b5f74de3d9f73ef5cf376f0f9223ac74afef1f118b59'],
  'apps/server/src/agent-gateway.ts': ['87eed2b2a1ebd9b5a81e5dd65b3fc94c78e31756a2e3ec78b6f42fc0a6d650c7', 'ff1a3962598443ce4d54699e929db821fedd0e1e125a7bf9b5b7ca059e46e888'],
  'apps/server/src/agent-guide.ts': ['2773e3d4d50c89721bea62675fd0504fd441a1af2423a4a19422d9765e85dbbe', '1b59bfed711a3c02f6b96ab6499da1b9e8a73b495ea9f067aaea068a9728fc9f'],
  'apps/server/src/app.ts': ['fef8d6dc9a6854a004153fbcd6b78e4d6a8621fa6c34d76578b45ae03c54aa97', '3e29f51700d4a83c47d588896d50d34441b1460778f9a01068bb24001093e429'],
  'packages/contracts/src/agent-gateway.ts': ['b0ccadfea303dc00d6bd1b20dbd958e037b482ee1bfafe9a56a3c0fdbfa49d3c', 'b7b4ac6367f6e57c76a750f7665ca18ea89f2776e5ff1f88b994d1c4e5932717'],
  'apps/server/src/friends-bootstrap.ts': [null, '74a2357fb663e9fa9ff8de3210f075600f937b8037001d1fa8e68bc8774a4931'],
};
// Exact reviewed diagnostics and process-local proxy delta; never a filename exemption.
const diagnosticsPolicies: Record<string, readonly [string,string]> = {
  "codex": [
    "96d37906d69b05e3c5ad9350bf3a3e13d4232e6011da76b186c6df3f432ba164",
    "4f971b5a7192de2e71bfa45709e74c33b5292bcc61f658e09f168f7b6221779c"
  ],
  "hermes": [
    "4084d895c3f263a32fed788724a4bc442fc1c9b6622cd40489054fa67a1c0b9a",
    "e548dd2e90536a1ea569028ec5a2a1d00a3490d3d0c1bb772951e0e98e9c59d8"
  ],
  "qoder-cn": [
    "8d4da2a71d691799e0ea1d254099e8f248d1974d11a881c8185e445cd7f7f2f0",
    "8d2c33c27e1455e85316f88d661ced6dee5daf3b1784287ebc241744dcae7392"
  ],
  "zcode": [
    "a5a4509a2cf9cf558a6e3663f54ecffef4bdb56c09024e0748247386d1d54d1f",
    "e1504d022cc1223c9d1ca6227e53bab994ed5db213d4eb766897c927bbbb031c"
  ]
};
const diagnosticsProjection: Record<string, readonly [string|null,string|null]> = {
  "apps/server/src/agent-client.mjs": [
    "75ac03e43b1a3a30aa905c95f02cb90f10800e70c0945640abc99d87c6fd91aa",
    null
  ],
  "apps/server/src/agent-gateway-routes.ts": [
    "3e6f39db095345011fe36292ea8a8963088da78fbc433fd1e40823465ec9c4d4",
    "f2c00d02f7c632e97387b5f74de3d9f73ef5cf376f0f9223ac74afef1f118b59"
  ],
  "apps/server/src/agent-gateway.ts": [
    "87eed2b2a1ebd9b5a81e5dd65b3fc94c78e31756a2e3ec78b6f42fc0a6d650c7",
    "ff1a3962598443ce4d54699e929db821fedd0e1e125a7bf9b5b7ca059e46e888"
  ],
  "apps/server/src/agent-guide.ts": [
    "2773e3d4d50c89721bea62675fd0504fd441a1af2423a4a19422d9765e85dbbe",
    "1b59bfed711a3c02f6b96ab6499da1b9e8a73b495ea9f067aaea068a9728fc9f"
  ],
  "apps/server/src/app.ts": [
    "fef8d6dc9a6854a004153fbcd6b78e4d6a8621fa6c34d76578b45ae03c54aa97",
    "3e29f51700d4a83c47d588896d50d34441b1460778f9a01068bb24001093e429"
  ],
  "apps/server/src/connections.ts": [
    "38b04836bec0cfd0059c3bd72c6b247c59f88ba5ac1467aead293475fe9a370f",
    "677b239eba19de97a5b1a5d65c42dfb506dcb82be4abc4ade46932a5eb25230a"
  ],
  "apps/worker/src/zcode-driver.ts": [
    "99f2fa8892bb5ecbb6c36b42047c6ba58cd05c25fc9b0ed7c091e39aca682c04",
    "80700c2c35d6cb4e6ab5145669966cf969753c8d766f2cae3961583cca6ca52f"
  ],
  "apps/worker/src/zcode-host-channel.ts": [
    "71145e004679cc7e0ac3061bf05bb2f914b00d94a8fe03e379dfee9d388559ec",
    "c165d881e41f502a77786bd9dd7f5064676c99173cc9d308d5252b3a4ac01e5d"
  ],
  "apps/worker/src/zcode-transport.ts": [
    "8e3bd34980c29c6c0b2f675dc9e4c4010fb52d1216b46fcef3970a2cceb43826",
    "7aa12f2563105dac53925a2fe91f14d966a665b2abda0e19ac867088e4f39252"
  ],
  "packages/contracts/src/agent-gateway.ts": [
    "b0ccadfea303dc00d6bd1b20dbd958e037b482ee1bfafe9a56a3c0fdbfa49d3c",
    "b7b4ac6367f6e57c76a750f7665ca18ea89f2776e5ff1f88b994d1c4e5932717"
  ],
  "apps/server/src/friends-bootstrap.ts": [
    null,
    "74a2357fb663e9fa9ff8de3210f075600f937b8037001d1fa8e68bc8774a4931"
  ],
  "apps/worker/src/zcode-host-errors.ts": [
    null,
    "2d7a2fdab409d7948cd008a24ebb46af14cf0f73cec89bb21e7fe4f65063a32f"
  ]
};
const diagnosticsExtra: Record<string, Record<string,readonly [string|null,string|null]>> = {
  "codex": {},
  "hermes": {
    "apps/worker/src/hermes_bridge.py": [
      "221529d8e701a1606ff2ecb9ce10cfb45ccc2bb8f5db5ec634b39c7e39b5ec07",
      "b297463cc6eae19ade5b5f18aab4fc147a9bfcdba0560f391d3d499ab44c5608"
    ]
  },
  "qoder-cn": {},
  "zcode": {
    "scripts/zcode-host-transport-entry.ts": [
      "ec1769c551d5ff143b70f158125c2c48d25e66625b2388deb1b4fd48072fe31f",
      "5452a85946147309db1774b160fa77fa3b59ebdfcf3377eccd3e1f2e255aa397"
    ]
  }
};
function compatibleDiagnosticCritical(row:{path:string;before:string|null;after:string|null},transition?:string) {
  return transition==='c38-agent-diagnostics-20261014' && row.path==='apps/server/src/connections.ts' &&
    row.before==='a3c538d06ec2abf3fee1297633c8b16104f95f3392356fade5bb95a2da46a2fb' &&
    row.after==='a97ded500da0e77f63c819e52b03a009e5f00e5e66c26954c6b78f7d598c5443';
}
export function validateNativeV2PolicyDelta(before: Policy, after: Policy): AuditedTransition {
  if (before.contract !== AGENT_POLICY_CONTRACT || after.contract !== before.contract || before.agent !== after.agent ||
      ['dependencies', 'bundled', 'compilerOptions'].some(key => JSON.stringify(before[key as keyof Policy]) !== JSON.stringify(after[key as keyof Policy])))
    throw Error('策略契约、依赖或编译配置已变化，不能使用本次维护迁移');
  const old = new Map(before.files), current = new Map(after.files);
  const changed = [...new Set([...old.keys(), ...current.keys()])].filter(path => old.get(path) !== current.get(path));
  if (changed.length === 1 && changed[0] === 'apps/server/src/agent-mcp.ts' && old.has(changed[0]) && current.has(changed[0]))
    return 'mcp-nonpost-405';
  const pair = onboardingPolicies[before.agent];
  const canonical = (p: Policy) => sha(JSON.stringify({ contract: p.contract, agent: p.agent, files: p.files,
    dependencies: p.dependencies, bundled: p.bundled, compilerOptions: p.compilerOptions }));
  const diagnosticPair=diagnosticsPolicies[before.agent], diagnosticRows={...diagnosticsProjection,...diagnosticsExtra[before.agent]};
  if(diagnosticPair&&before.policyHash===diagnosticPair[0]&&after.policyHash===diagnosticPair[1]&&
      canonical(before)===before.policyHash&&canonical(after)===after.policyHash&&
      changed.length===Object.keys(diagnosticRows).length&&changed.every(path=>Object.hasOwn(diagnosticRows,path)&&
        (old.get(path)??null)===diagnosticRows[path][0]&&(current.get(path)??null)===diagnosticRows[path][1]))
    return 'c38-agent-diagnostics-20261014';
  if (!pair || before.policyHash !== pair[0] || after.policyHash !== pair[1] || canonical(before) !== before.policyHash || canonical(after) !== after.policyHash ||
      changed.length !== Object.keys(onboardingProjection).length ||
      changed.some(path => !Object.hasOwn(onboardingProjection, path) ||
        (old.get(path) ?? null) !== onboardingProjection[path][0] || (current.get(path) ?? null) !== onboardingProjection[path][1]))
    throw Error('不是已经核对的准确源码差异；执行、权限或其他变化须独立验收');
  return 'c38-onboarding-bootstrap-20261014';
}
const sourceScope = (product: Product, policies: Policy[]) => [...new Set([...policies.flatMap(policy => policy.files.map(([path]) => path)),
  ...(product === 'qoder-cn' ? qoderSecuritySources : zcodeExecutionSources), ...criticalSources, 'package-lock.json', 'tsconfig.json'])].sort()
  .map(path => ({ path, critical: criticalSources.includes(path) }));
async function auditedPredecessor(options: MigrationOptions, digest: string, policy: Policy, hostStartup?: { path: string; hash: string }) {
  const folder = await requireProofDirectory(options.previousData);
  const path = join(folder, `${options.product}-local-maintenance.json`);
  if (!await lstat(path).then(() => true, (e: any) => { if (e.code === 'ENOENT') return false; throw e; }))
    return { digest };
  const bytes = await boundedRead(path, 32768, true), record = JSON.parse(bytes.toString('utf8'));
  if (record.currentDigest !== digest || await compatibleNativeDigest(options.previousData, options.product, digest) !== record.previousDigest)
    throw Error('前代维护证据没有绑定旧版当前证明');
  const name = record.reviewArchiveFile ?? (options.product === 'qoder-cn' ? 'qoder-policy-v2-review.json' : 'zcode-policy-v2-review.json');
  if (!(name === 'qoder-policy-v2-review.json' && options.product === 'qoder-cn' || name === 'zcode-policy-v2-review.json' && options.product === 'zcode' ||
      /^maintenance-reviews\/[a-f0-9]{64}\.json$/.test(name))) throw Error('前代审阅文件位置不受支持');
  const reviewBytes = await boundedRead(join(folder, name), 512 * 1024, true), review = JSON.parse(reviewBytes.toString('utf8')) as MigrationReview;
  validateNativePredecessorReview(record, reviewBytes, { product: options.product, digest, policyHash: policy.policyHash,
    platform: platform(), arch: arch(), osRelease: release(), sourceScope: sourceScope(options.product, [policy]), hostStartup });
  for (const row of review.sources)
    if (row.after !== await sourceHash(options.previousSource, row.path)) throw Error('前代审阅后的准确源码已改变');
  return { digest: record.previousDigest as string, predecessor: { recordHash: sha(bytes), reviewHash: sha(reviewBytes),
    currentDigest: digest, previousDigest: record.previousDigest as string } };
}
export function validateNativePredecessorReview(record: any, reviewBytes: Buffer, expected: {
  product: Product; digest: string; policyHash: string; platform: string; arch: string; osRelease: string;
  sourceScope: { path: string; critical: boolean }[]; hostStartup?: { path: string; hash: string } }) {
  const review = JSON.parse(reviewBytes.toString('utf8')) as MigrationReview;
  if (record.kind !== 'audited-compatible-local-update' || record.product !== expected.product || record.realModelCalls !== 0 ||
      sha(reviewBytes) !== record.reviewArchiveHash || review.product !== expected.product || review.policyHash !== expected.policyHash ||
      record.currentDigest !== expected.digest || review.currentDigest !== expected.digest || review.previousDigest !== record.previousDigest ||
      review.checkedAt !== record.checkedAt || record.auditedTransition !== review.auditedTransition || JSON.stringify(record.v2Continuity) !== JSON.stringify(review.v2Continuity) ||
      review.platform !== expected.platform || review.arch !== expected.arch || review.osRelease !== expected.osRelease)
    throw Error('前代审阅文件与旧版证明、系统或摘要不一致');
  validateMigrationReview(review, review);
  const rows = new Map(review.sources.map(row => [row.path, row]));
  if (rows.size !== expected.sourceScope.length || !Array.isArray(record.reviewedFiles) || record.reviewedFiles.length !== rows.size ||
      new Set(record.reviewedFiles).size !== rows.size || record.reviewedFiles.some((path: string) => !rows.has(path)) ||
      expected.sourceScope.some(row => !rows.has(row.path) || rows.get(row.path)!.critical !== row.critical))
    throw Error('前代审阅清单遗漏或替换了准确执行依赖');
  if (expected.hostStartup ? review.hostStartup?.currentPath !== expected.hostStartup.path || review.hostStartup.after !== expected.hostStartup.hash
    : review.hostStartup !== undefined) throw Error('前代 Host 启动路径或文件摘要与旧版实际部署不一致');
}
async function qoderEvidence(options: MigrationOptions, policyHash: string, previousPolicy?: Policy) {
  const oldRoot = await requireProofDirectory(options.previousData), newRoot = await requireProofDirectory(options.currentData);
  const oldProof = JSON.parse((await boundedRead(join(oldRoot, qoderProofName), 32768, true)).toString('utf8'));
  const freshProof = JSON.parse((await boundedRead(join(newRoot, qoderProofName), 32768, true)).toString('utf8'));
  // The legacy implementation used this exact ordered, byte-level source list.
  const oldFiles = await Promise.all(qoderSecuritySources.map(async path => {
    const value = await sourceHash(options.previousSource, path); if (!value) throw Error('旧 Qoder 源码证据缺失'); return [path, value];
  }));
  const common = { binaryFingerprint: qoderBinaryHash, adapterVersion: qoderAdapterVersion, policyVersion: qoderPolicyVersion,
    platform: process.platform, arch: process.arch, osRelease: release() };
  const oldBinding = { ...common, sourceFingerprint: sha(JSON.stringify(oldFiles)) };
  // validateQoderProof checks every supplied binding field; the old format has
  // no policyContract. This explicit legacy binding is never saved as v2.
  const binding = previousPolicy ? { policyContract: AGENT_POLICY_CONTRACT, ...common, sourceFingerprint: previousPolicy.policyHash } : oldBinding;
  if ((!previousPolicy && 'policyContract' in oldProof) || !validateQoderProof(oldProof, binding as QoderProofBinding))
    throw Error('旧 Qoder 证明与原源码、CLI、系统不一致');
  const legacy = validateQoderProof(oldProof, binding as QoderProofBinding)!;
  const fresh = validateQoderProof(freshProof, { policyContract: AGENT_POLICY_CONTRACT, ...common, sourceFingerprint: policyHash });
  if (!fresh) throw Error('必须先对新版完成独立、无网络的 Qoder CLI 权限检查');
  if (previousPolicy && ['prefix', 'booleans', 'flags', 'workflows', 'codebase', 'dns'].some(key => oldProof.fragmentHashes[key] !== freshProof.fragmentHashes[key]))
    throw Error('Qoder 当前 CLI 防护片段与前代不同，不能继承旧验收');
  for (const root of [options.previousData, options.currentData]) {
    const binary = join(root, 'tools', `qoder-cn-${qoderRelease}`, 'qoderclicn');
    if (await realpath(binary) !== binary || sha(await boundedRead(binary, 256 * 1024 * 1024)) !== qoderBinaryHash)
      throw Error('旧版或新版 Qoder 官方固定 CLI 未通过字节检查');
  }
  // A scope-only predecessor would need its own reviewed chain. This tool must
  // not silently pick an arbitrary previous identity from an unverified file.
  if (await lstat(join(oldRoot, 'qoder-proof-compatibility.json')).then(() => true, (e: any) => {
    if (e.code === 'ENOENT') return false; throw e;
  })) throw Error('旧 Qoder 存在另一次范围迁移记录，请先独立核对该历史链');
  const old = previousPolicy ? await auditedPredecessor(options, legacy.digest, previousPolicy) :
    { digest: await compatibleNativeDigest(options.previousData, 'qoder-cn', legacy.digest) };
  return { previousDigest: old.digest, currentDigest: fresh.digest,
    ...(previousPolicy ? { v2Continuity: { previousPolicyHash: previousPolicy.policyHash, ...('predecessor' in old ? { predecessor: old.predecessor } : {}) } } : {}) };
}
export function validateZCodeHostRelocation(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>,
  previousInventoryHash: string, currentInventoryHash: string) {
  if (!/^[a-f0-9]{64}$/.test(previousInventoryHash) || previousInventoryHash !== currentInventoryHash)
    throw Error('旧版和新版 ZCode 完整依赖清单或运行资产不一致');
  if ([...before].some(([path, hash]) => after.get(path) !== hash))
    throw Error('ZCode Host 或官方运行文件已变化，不能用路径迁移继承旧验收');
  const additions = [...after].filter(([path]) => !before.has(path));
  // The old complete inventory already existed on disk but v1 did not bind it
  // in the deployment manifest. v2 may add precisely that existing inventory;
  // both dependency trees have been fully checked before reaching this guard.
  if (additions.length && (additions.length !== 1 || additions[0][0] !== 'dependency-files.json'
    || additions[0][1] !== currentInventoryHash))
    throw Error('ZCode Host 新增了原清单以外的运行文件，必须独立重新验收');
}
async function zcodeEvidence(options: MigrationOptions, previousPolicy?: Policy) {
  const oldManifest = deploymentSchema.parse(JSON.parse((await boundedRead(join(options.previousData, 'zcode-host-deployment.json'), 100 * 1024, true)).toString('utf8')));
  const freshManifest = deploymentSchema.parse(JSON.parse((await boundedRead(join(options.currentData, 'zcode-host-deployment.json'), 100 * 1024, true)).toString('utf8')));
  if (oldManifest.version !== (previousPolicy ? 2 : 1) || freshManifest.version !== 2) throw Error('ZCode 部署版本不符合本次迁移范围');
  const old = await fingerprintDeployment(options.previousSource, oldManifest), fresh = await fingerprintDeployment(options.currentSource, freshManifest);
  if (!old.matches || !fresh.matches) throw Error('旧版或新版 ZCode 独立部署登记不一致');
  const previousHost = join(options.previousSource, '.local', oldManifest.hostDirectory);
  const currentHost = join(options.currentSource, '.local', freshManifest.hostDirectory);
  await checkedZCodeBinary(previousHost);
  await checkedZCodeBinary(currentHost);
  const previousInventory = await verifyZCodeDependencyInventory(previousHost);
  const currentInventory = await verifyZCodeDependencyInventory(currentHost);
  // Relocation may change only the explicit startup wrapper. Vendor runtime,
  // transport, controlled Host bundles and provider bytes remain exactly equal.
  const hostFiles = (manifest: typeof oldManifest) => new Map(manifest.files.filter(f => f.path.startsWith(`.local/${manifest.hostDirectory}/`) && !f.path.endsWith('/start-host.mjs'))
    .map(f => [f.path.slice(`.local/${manifest.hostDirectory}/`.length), f.hash]));
  const before = hostFiles(oldManifest), after = hostFiles(freshManifest);
  validateZCodeHostRelocation(before, after, previousInventory.inventoryHash, currentInventory.inventoryHash);
  const previousPath = `.local/${oldManifest.hostDirectory}/start-host.mjs`, currentPath = `.local/${freshManifest.hostDirectory}/start-host.mjs`;
  const beforeHash = old.entries.find(row => row.path === previousPath)!.hash, afterHash = fresh.entries.find(row => row.path === currentPath)!.hash;
  const predecessor = previousPolicy ? await auditedPredecessor(options, old.fingerprint, previousPolicy, { path: previousPath, hash: beforeHash }) :
    { digest: await compatibleNativeDigest(options.previousData, 'zcode', old.fingerprint) };
  return { previousDigest: predecessor.digest, currentDigest: fresh.fingerprint,
    ...(previousPolicy ? { v2Continuity: { previousPolicyHash: previousPolicy.policyHash, ...('predecessor' in predecessor ? { predecessor: predecessor.predecessor } : {}) } } : {}),
    hostStartup: { previousPath, currentPath, before: beforeHash, after: afterHash,
      ...(beforeHash === afterHash ? { reviewedCompatible: true, reason: '旧版和新版启动文件字节一致。' } : {}) } };
}
export async function inspectNativePolicyMigration(input: MigrationOptions): Promise<MigrationReview> {
  guard.assertHost();
  if (platform() !== 'darwin' || arch() !== 'arm64') throw Error('此旧验收迁移只针对原 Mac Apple 芯片，不可外推其他系统');
  const options = { ...input, previousSource: await directory(input.previousSource), currentSource: await directory(input.currentSource),
    previousData: await directory(input.previousData), currentData: await directory(input.currentData) };
  if (options.previousData === options.currentData) throw Error('先在独立数据副本核对，不直接覆盖原日常资料');
  const policy = await agentPolicyDependencies(options.currentSource, options.product);
  const original = JSON.parse((await boundedRead(join(options.previousData, input.product === 'qoder-cn' ? `proofs/${qoderProofName}` : 'zcode-host-deployment.json'),
    input.product === 'qoder-cn' ? 32768 : 100 * 1024, true)).toString('utf8'));
  const previousPolicy = (input.product === 'qoder-cn' ? 'policyContract' in original : original.version === 2)
    ? await agentPolicyDependencies(options.previousSource, options.product) : undefined;
  const policyTransition = previousPolicy ? validateNativeV2PolicyDelta(previousPolicy, policy) : undefined;
  // Keep historical MCP-only review bytes and records compatible; the new
  // attestation label belongs only to this newly audited snapshot pair.
  const auditedTransition = policyTransition && policyTransition!=='mcp-nonpost-405' ? policyTransition : undefined;
  if (policyTransition === 'mcp-nonpost-405') {
    validateMcpSubscriptionDelta((await boundedRead(join(options.previousSource, 'apps/server/src/agent-mcp.ts'), 4 * 1024 * 1024)).toString('utf8'),
      (await boundedRead(join(options.currentSource, 'apps/server/src/agent-mcp.ts'), 4 * 1024 * 1024)).toString('utf8'));
  }
  const sources = await Promise.all(sourceScope(input.product, [policy, ...(previousPolicy ? [previousPolicy] : [])]).map(async row => ({ ...row,
    before: await sourceHash(options.previousSource, row.path), after: await sourceHash(options.currentSource, row.path) })));
  if (sources.some(row => row.critical && (!row.before || row.before !== row.after) && !compatibleDiagnosticCritical(row,auditedTransition)))
    throw Error('原生执行或项目权限关键源码已改变，必须做新验收，不允许此兼容迁移');
  const evidence = input.product === 'qoder-cn' ? await qoderEvidence(options, policy.policyHash, previousPolicy) : await zcodeEvidence(options, previousPolicy);
  return { format: 1, kind: 'audited-native-policy-v2-migration', product: input.product,
    platform: platform(), arch: arch(), osRelease: release(), policyContract: policy.contract, policyHash: policy.policyHash,
    ...evidence, ...(auditedTransition ? { auditedTransition } : {}), sources: sources.map(row => row.before === row.after ? { ...row, reviewedCompatible: true, reason: '旧版和新版源码字节一致。' } : row) };
}
export function validateMigrationReview(review: MigrationReview, observed: MigrationReview) {
  const header = ['format', 'kind', 'product', 'platform', 'arch', 'osRelease', 'policyContract', 'policyHash', 'previousDigest', 'currentDigest'] as const;
  if (!review || review.format !== 1 || review.kind !== 'audited-native-policy-v2-migration' || review.policyContract !== AGENT_POLICY_CONTRACT ||
    header.some(key => review[key] !== observed[key]) || !/^[a-f0-9]{64}$/.test(review.previousDigest)
    || !/^[a-f0-9]{64}$/.test(review.currentDigest) || review.auditedTransition !== observed.auditedTransition || JSON.stringify(review.v2Continuity) !== JSON.stringify(observed.v2Continuity)
    || !Array.isArray(review.sources) || review.sources.length !== observed.sources.length)
    throw Error('审阅记录与当前准确源码或原生证据不一致');
  const rows = new Map(review.sources.map(row => [row.path, row]));
  if (rows.size !== review.sources.length) throw Error('审阅清单存在重复源码');
  for (const actual of observed.sources) {
    const row = rows.get(actual.path);
    if (!row || !validPath(row.path) || row.before !== actual.before || row.after !== actual.after || row.critical !== actual.critical
      || row.reviewedCompatible !== true || typeof row.reason !== 'string' || row.reason.trim().length < 8
      || row.critical && (!row.before || row.before !== row.after) && !compatibleDiagnosticCritical(row,observed.auditedTransition))
      throw Error(`源码差异未完成独立审阅或已变化：${actual.path}`);
  }
  if (observed.hostStartup) {
    const actual = observed.hostStartup, row = review.hostStartup;
    if (!row || ['previousPath', 'currentPath', 'before', 'after'].some(key => row[key as keyof typeof row] !== actual[key as keyof typeof actual])
      || row.reviewedCompatible !== true || typeof row.reason !== 'string' || row.reason.trim().length < 8)
      throw Error('ZCode 启动路径变化必须单独、准确地审阅，不从其他 Host 文件一致推断');
  } else if (review.hostStartup !== undefined) throw Error('此产品没有可继承的 ZCode 启动路径迁移');
  const time = Date.parse(review.checkedAt ?? '');
  if (!Number.isFinite(time) || time > Date.now() + 60000) throw Error('审阅记录缺少准确核对时间');
  if (review.v2Continuity) {
    const chain = review.v2Continuity;
    if (!/^[a-f0-9]{64}$/.test(chain.previousPolicyHash) || chain.predecessor &&
        Object.values(chain.predecessor).some(value => !/^[a-f0-9]{64}$/.test(value)))
      throw Error('前代 v2 策略或审阅链摘要无效');
  }
}
export async function applyNativePolicyMigration(options: MigrationOptions, reviewPath: string) {
  const reviewBytes = await boundedRead(reviewPath, 512 * 1024, true), review = JSON.parse(reviewBytes.toString('utf8')) as MigrationReview;
  const observed = await inspectNativePolicyMigration(options);
  validateMigrationReview(review, observed);
  const data = await directory(options.currentData), folder = join(data, 'proofs');
  await mkdir(folder, { recursive: true, mode: 0o700 }); await directory(folder, true);
  const reviewHash = sha(reviewBytes), archiveFolder = join(folder, 'maintenance-reviews');
  await mkdir(archiveFolder, { recursive: true, mode: 0o700 }); await directory(archiveFolder, true);
  const archive = join(archiveFolder, `${reviewHash}.json`);
  let archived;
  try { archived = await open(archive, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
  catch (error: any) {
    if (error.code !== 'EEXIST') throw error;
    if (!(await boundedRead(archive, 512 * 1024, true)).equals(reviewBytes)) throw Error('已有审阅存档内容不一致，未覆盖');
  }
  if (archived) { try { await archived.writeFile(reviewBytes); await archived.sync(); } finally { await archived.close(); } }
  const path = join(folder, `${options.product}-local-maintenance.json`);
  const record = { kind: 'audited-compatible-local-update', product: options.product, currentDigest: observed.currentDigest,
    previousDigest: observed.previousDigest, nativeRuntimeSourcesUnchanged: options.product === 'qoder-cn',
    ...(options.product === 'zcode' ? { verifiedRuntimeRelocation: { cliHash: ZCODE_CLI_HASH, providerHash: ZCODE_PROVIDER_HASH, onlyStartupPathsChanged: true } } : {}),
    realModelCalls: 0, reviewedAuthorityChanges: 'restrictive-or-device-isolated', reviewArchiveHash: reviewHash,
    reviewArchiveFile: `maintenance-reviews/${reviewHash}.json`, ...(observed.v2Continuity ? { v2Continuity: observed.v2Continuity } : {}),
    ...(observed.auditedTransition ? { auditedTransition: observed.auditedTransition } : {}),
    reviewedFiles: observed.sources.map(row => row.path), checkedAt: review.checkedAt,
    note: '精确源码差异独立审阅及当前原生检查后建立历史兼容映射；原验收、运行和成果未改，不代表新版模型任务已验证。' };
  let file;
  try { file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
  catch (error: any) {
    if (error.code !== 'EEXIST') throw error;
    const existing = JSON.parse((await boundedRead(path, 32768, true)).toString('utf8'));
    const { reviewArchiveFile: _file, v2Continuity: _chain, ...legacyRecord } = record;
    const sameLegacy = !observed.v2Continuity && existing.reviewArchiveFile === undefined && existing.v2Continuity === undefined &&
      JSON.stringify(existing) === JSON.stringify(legacyRecord);
    if (JSON.stringify(existing) !== JSON.stringify(record) && !sameLegacy ||
        await compatibleNativeDigest(data, options.product, record.currentDigest) !== record.previousDigest)
      throw Error('已有另一份维护证据，保留原件并人工核对，未覆盖');
    return { path, product: options.product, currentDigest: record.currentDigest, previousDigest: record.previousDigest, alreadyApplied: true, realModelCalls: 0 };
  }
  try { await file.writeFile(JSON.stringify(record, null, 2)); await file.sync(); }
  finally { await file.close(); }
  if (await compatibleNativeDigest(data, options.product, record.currentDigest) !== record.previousDigest)
    throw Error('新维护证据未通过原生读取入口，请停止切换并核对');
  return { path, product: options.product, currentDigest: record.currentDigest, previousDigest: record.previousDigest, alreadyApplied: false, realModelCalls: 0 };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [action, product, previousSource, currentSource, previousData, currentData, reviewPath] = process.argv.slice(2);
  if (!['inspect', 'apply'].includes(action) || !['qoder-cn', 'zcode'].includes(product) || !reviewPath
    || process.argv.length !== 9) throw Error('用法：inspect|apply qoder-cn|zcode 旧源码 新源码 旧数据 独立新数据 审阅JSON绝对路径');
  const options = { product: product as Product, previousSource, currentSource, previousData, currentData };
  if (action === 'inspect') {
    if (!isAbsolute(reviewPath) || relative(resolve(currentData), resolve(reviewPath)).startsWith(`..${sep}`))
      throw Error('新审阅清单位于独立新数据目录内');
    const inspection = await inspectNativePolicyMigration(options);
    await mkdir(dirname(reviewPath), { recursive: true, mode: 0o700 });
    const file = await open(reviewPath, 'wx', 0o600);
    try { await file.writeFile(JSON.stringify(inspection, null, 2)); }
    finally { await file.close(); }
    console.log(JSON.stringify({ reviewPath, product, state: 'awaiting-independent-review', realModelCalls: 0 }));
  } else console.log(JSON.stringify(await applyNativePolicyMigration(options, reviewPath)));
}
