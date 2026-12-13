/** Refresh an unavailable ZCode installation without inheriting task evidence.
 * This is deliberately separate from the equal-runtime acceptance alias.
 */
import { createHash } from 'node:crypto';
import { arch, platform, release } from 'node:os';
import { join } from 'node:path';
import type { AgentConnection } from '../packages/contracts/src/index.js';
import { runtimeIdentitySchema, type RuntimeIdentity } from '../packages/contracts/src/plugins.js';
import { agentPolicyDependencies } from '../apps/worker/src/agent-policy-dependencies.js';
import { checkedZCodeBinary, ZCODE_CLI_HASH } from '../apps/worker/src/zcode-binary.js';
import { createZCodeAssetVerifier } from '../apps/worker/src/zcode-host-assets.js';
import { compatibleNativeDigest } from '../apps/worker/src/native-proof-compatibility.js';
import { deploymentSchema, fingerprintDeployment } from '../apps/worker/src/zcode-deployment.js';
import { zcodeMigratedLauncher, zcodeProfileReference } from './distribution/zcode-host-migration.js';
import { rebuildZCodeTransport } from './distribution/zcode-transport-rebuild.js';
import { validateNativeV2PolicyDelta, type MigrationOptions } from './migrate-native-policy-v2.js';

const assets = createZCodeAssetVerifier();
const sha = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
const transition = 'c38-agent-diagnostics-20261014' as const;

export function unavailableZCodeContinuityValue(before: AgentConnection, current: RuntimeIdentity, reviewHash: string) {
  const previous = runtimeIdentitySchema.parse(before.runtimeIdentity), fresh = runtimeIdentitySchema.parse(current);
  if (before.agent !== 'zcode' || before.state !== 'enabled' || before.health !== 'unavailable' ||
      before.releaseState !== 'verification_only' || before.realTaskVerified !== false || before.runtimeRef ||
      (before as any).runtimeAcceptanceId || before.deviceLocalConnectionId || before.deviceId !== 'local-mac' ||
      !/^[a-f0-9]{64}$/.test(reviewHash) || previous.platform !== 'darwin' || previous.arch !== 'arm64' ||
      ['deviceId', 'platform', 'arch', 'upstreamVersion'].some(key => previous[key as keyof RuntimeIdentity] !== fresh[key as keyof RuntimeIdentity]) ||
      previous.policyHash === fresh.policyHash)
    throw Error('只能刷新本机尚不可执行的 ZCode 诊断；不能继承任务或替换账号、厂商程序');
  const { deviceGrant: _grant, recheckReason: _reason, capabilityReport: _report,
    verificationFingerprint: oldFingerprint, ...saved } = before;
  return { ...saved, runtimeIdentity: fresh, realTaskVerified: false, health: 'unavailable' as const,
    releaseState: 'verification_only' as const,
    nativeContinuity: { kind: 'unavailable-zcode-diagnostic-refresh', transition, reviewHash,
      previousIdentity: previous, currentIdentity: fresh, previousVerificationFingerprint: oldFingerprint,
      osRelease: release(), historicalTaskVerified: false, currentTaskVerified: false, realModelCalls: 0 } };
}

export function validateZCodeDiagnosticAssets(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>,
  previousInventoryHash: string, currentInventoryHash: string, verifiedBundleHash: string) {
  if (!/^[a-f0-9]{64}$/.test(previousInventoryHash) || previousInventoryHash !== currentInventoryHash ||
      !/^[a-f0-9]{64}$/.test(verifiedBundleHash) || !before.has('relay-host-client.mjs') ||
      after.get('relay-host-client.mjs') !== verifiedBundleHash)
    throw Error('ZCode 诊断组件或完整厂商依赖与核对结果不一致');
  for (const [path, hash] of before) if (path !== 'relay-host-client.mjs' && after.get(path) !== hash)
    throw Error('ZCode 厂商文件已变化；不能通过诊断刷新继承');
  const additions = [...after.keys()].filter(path => !before.has(path));
  if (additions.some(path => path !== 'dependency-files.json') ||
      additions.length && after.get('dependency-files.json') !== currentInventoryHash)
    throw Error('ZCode 诊断登记新增了未知运行文件');
}

export async function inspectUnavailableZCodeRefresh(options: Omit<MigrationOptions, 'product'>, before: AgentConnection) {
  // Validate the state before reading an account reference or compiling anything.
  const previousIdentity = runtimeIdentitySchema.parse(before.runtimeIdentity);
  unavailableZCodeContinuityValue(before, { ...previousIdentity, policyHash: '0'.repeat(64) }, '0'.repeat(64));
  if (platform() !== 'darwin' || arch() !== 'arm64') throw Error('ZCode 诊断刷新仅限原 Mac');
  const previousPolicy = await agentPolicyDependencies(options.previousSource, 'zcode');
  const currentPolicy = await agentPolicyDependencies(options.currentSource, 'zcode');
  if (previousIdentity.policyHash !== previousPolicy.policyHash ||
      validateNativeV2PolicyDelta(previousPolicy, currentPolicy) !== transition)
    throw Error('ZCode 诊断刷新不属于准确审阅的源码变化');
  const oldBytes = await assets.readAsset(join(options.previousData, 'zcode-host-deployment.json'), 100 * 1024, true);
  const newBytes = await assets.readAsset(join(options.currentData, 'zcode-host-deployment.json'), 100 * 1024, true);
  const oldManifest = deploymentSchema.parse(JSON.parse(oldBytes.toString('utf8')));
  const newManifest = deploymentSchema.parse(JSON.parse(newBytes.toString('utf8')));
  const old = await fingerprintDeployment(options.previousSource, oldManifest);
  const fresh = await fingerprintDeployment(options.currentSource, newManifest);
  if (oldManifest.version !== 2 || newManifest.version !== 2 || !old.matches || !fresh.matches)
    throw Error('ZCode 旧部署或新诊断登记未通过准确核对');
  const oldAccepted = await compatibleNativeDigest(options.previousData, 'zcode', old.fingerprint);
  if (before.verificationFingerprint !== oldAccepted ||
      previousIdentity.binaryHash !== sha(JSON.stringify({ upstream: ZCODE_CLI_HASH, deployment: oldAccepted })) ||
      await compatibleNativeDigest(options.currentData, 'zcode', fresh.fingerprint) !== fresh.fingerprint)
    throw Error('ZCode 原身份与旧登记不一致，或新诊断组件错误继承了旧任务证据');
  const oldHost = join(options.previousSource, '.local', oldManifest.hostDirectory);
  const newHost = join(options.currentSource, '.local', newManifest.hostDirectory);
  await checkedZCodeBinary(oldHost); await checkedZCodeBinary(newHost);
  const oldInventory = await assets.verifyZCodeDependencyInventory(oldHost);
  const newInventory = await assets.verifyZCodeDependencyInventory(newHost);
  const profile = zcodeProfileReference((await assets.readAsset(join(oldHost, 'start-host.mjs'), 32768)).toString('utf8'));
  const launcher = await assets.readAsset(join(newHost, 'start-host.mjs'), 32768);
  if (launcher.toString('utf8') !== zcodeMigratedLauncher(options.currentSource, profile))
    throw Error('ZCode 新启动器没有保留准确的旧隔离账号引用');
  const built = await rebuildZCodeTransport({ platformRoot: options.currentSource, hostRoot: newHost,
    publicSdkRoot: join(profile, '..'), verifyOnly: true });
  const hostFiles = (manifest: typeof oldManifest) => new Map(manifest.files
    .filter(f => f.path.startsWith(`.local/${manifest.hostDirectory}/`) && !f.path.endsWith('/start-host.mjs'))
    .map(f => [f.path.slice(`.local/${manifest.hostDirectory}/`.length), f.hash]));
  validateZCodeDiagnosticAssets(hostFiles(oldManifest), hostFiles(newManifest), oldInventory.inventoryHash,
    newInventory.inventoryHash, built.bundleHash);
  return { format: 1, kind: 'unavailable-zcode-diagnostic-refresh', transition,
    connectionId: before.id, platform: platform(), arch: arch(), osRelease: release(),
    previousPolicyHash: previousPolicy.policyHash, currentPolicyHash: currentPolicy.policyHash,
    previousManifestHash: sha(oldBytes), currentManifestHash: sha(newBytes),
    previousDeploymentFingerprint: old.fingerprint, currentDeploymentFingerprint: fresh.fingerprint,
    vendorCliHash: ZCODE_CLI_HASH, inventoryHash: newInventory.inventoryHash,
    launcherHash: sha(launcher), accountReferenceHash: sha(profile), publicInputHash: built.inputPinHash,
    compilerVersion: built.compilerVersion, bundleHash: built.bundleHash,
    previousIdentity, currentTaskVerified: false, modelCalled: false, credentialRead: false };
}
export type ZCodeDiagnosticReview = Awaited<ReturnType<typeof inspectUnavailableZCodeRefresh>> & {
  checkedAt: string; reason: string; reviewedCompatible: true;
};
export function validateZCodeDiagnosticReview(review: ZCodeDiagnosticReview,
  observed: Awaited<ReturnType<typeof inspectUnavailableZCodeRefresh>>) {
  if (!review || typeof review.reason !== 'string' || review.reason.trim().length < 8 || review.reviewedCompatible !== true)
    throw Error('ZCode 诊断刷新需要独立说明及准确审阅');
  const { checkedAt, reason: _reason, reviewedCompatible: _approved, ...binding } = review;
  if (JSON.stringify(binding) !== JSON.stringify(observed) || !Number.isFinite(Date.parse(checkedAt)) ||
      Math.abs(Date.now() - Date.parse(checkedAt)) > 30 * 60_000)
    throw Error('ZCode 诊断审阅已变化或过期；未继承旧任务许可');
}
