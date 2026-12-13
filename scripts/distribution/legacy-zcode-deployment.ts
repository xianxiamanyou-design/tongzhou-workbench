/** Offline predecessor inspection only. This does not issue compatibility,
 * acceptance or runtime access; target registration keeps the current checker.
 * Never import or execute a predecessor's policy implementation. */
import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { agentPolicyDependencies, agentPolicySource } from '../../apps/worker/src/agent-policy-dependencies.js';
import { createZCodeAssetVerifier } from '../../apps/worker/src/zcode-host-assets.js';
import { createZCodeDeploymentVerifier, deploymentSchema, type ZCodeDeployment } from '../../apps/worker/src/zcode-deployment.js';
import type { NativeFilePermissionAuthority } from '../../apps/worker/src/native-file-guard.js';

// Independently reviewed C41 public source. A comment/format-only change is not
// enough to select another historical algorithm: the raw bytes must match.
export const c41ZCodePolicySourceHash='35cc315b6ef9f0e12a4f3d8c6fdfac3b01c3f89ca9d3428eef71747fc79a1b7b';
const checker='apps/worker/src/agent-policy-dependencies.ts';
const hash=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');
const ordered=(value:any):any=>Array.isArray(value)?value.map(ordered):value&&typeof value==='object'
  ?Object.fromEntries(Object.keys(value).sort().map(key=>[key,ordered(value[key])])):value;
type CurrentFingerprint=Awaited<ReturnType<ReturnType<typeof createZCodeDeploymentVerifier>['fingerprintDeployment']>>;
export type MaintenanceZCodeFingerprint=CurrentFingerprint&{mode:'current'|'c41-historical';executable:false};

/** Trusted permission seam for controlled cross-platform fixtures only. The
 * production export has no CLI/environment/connection-configurable override. */
export function createLegacyZCodeDeploymentVerifier(authority?:NativeFilePermissionAuthority) {
  const currentVerifier=createZCodeDeploymentVerifier(authority),assets=createZCodeAssetVerifier(authority);
  async function fingerprintMaintenanceZCodeSource(projectRoot:string,manifest:ZCodeDeployment):Promise<MaintenanceZCodeFingerprint> {
    manifest=deploymentSchema.parse(manifest);
    // Throws remain errors. In particular unsafe tsconfig, dependency inventory,
    // paths and permissions cannot select the historical branch.
    const current=await currentVerifier.fingerprintDeployment(projectRoot,manifest);
    const currentResult={...current,mode:'current' as const,executable:false as const};
    if(current.matches||manifest.version!==2||current.entries.some(entry=>manifest.files.find(file=>file.path===entry.path)?.hash!==entry.hash))return currentResult;
    const root=await realpath(projectRoot);
    async function source(path:string) {
      const full=join(root,path);
      if(await realpath(full)!==full)throw Error('ZCode 历史策略源码路径不能是链接');
      return assets.readAsset(full,4*1024*1024);
    }
    const [checkerBytes,configurationBytes]=await Promise.all([source(checker),source('tsconfig.json')]);
    if(hash(checkerBytes)!==c41ZCodePolicySourceHash)throw Error('ZCode 历史策略计算器未命中已核对的 C41 源码');
    const policy=await agentPolicyDependencies(root,'zcode');
    if(hash(JSON.stringify({contract:policy.contract,policyHash:policy.policyHash,entries:current.entries}))!==current.fingerprint)
      throw Error('ZCode 策略在历史核对期间发生变化');
    const configuration=JSON.parse(configurationBytes.toString('utf8'));
    if(policy.files.find(([path])=>path==='tsconfig.json')?.[1]!==hash(JSON.stringify(ordered(configuration))))
      throw Error('ZCode 平台配置在历史核对期间发生变化');
    // Recheck the same graph without loading any source. An explicit JSON
    // import would have bound tsconfig in the old graph too; that different
    // layout is outside this narrowly reviewed reconstruction.
    for(const [path,digest] of policy.files) {
      if(path==='tsconfig.json')continue;
      const bytes=path===checker?checkerBytes:await source(path),projected=agentPolicySource(path,bytes.toString('utf8'));
      if(hash(projected.text)!==digest)throw Error('ZCode 策略源码在历史核对期间发生变化');
      if(projected.imports.some(specifier=>specifier.startsWith('.')&&resolve(root,dirname(path),specifier)===join(root,'tsconfig.json')))
        throw Error('ZCode 历史策略不支持显式配置导入');
    }
    // C41 used this exact graph/dependency/bundle order, omitted the injected
    // tsconfig file entry and kept compilerOptions in original JSON key order.
    const historicalPolicyHash=hash(JSON.stringify({contract:policy.contract,agent:policy.agent,
      files:policy.files.filter(([path])=>path!=='tsconfig.json'),dependencies:policy.dependencies,
      bundled:policy.bundled,compilerOptions:configuration.compilerOptions}));
    if(historicalPolicyHash!==manifest.policyHash)throw Error('ZCode C41 历史策略与原登记不一致');
    const latest=await currentVerifier.fingerprintDeployment(root,manifest);
    const [latestChecker,latestConfiguration]=await Promise.all([source(checker),source('tsconfig.json')]);
    if(latest.fingerprint!==current.fingerprint||hash(latestChecker)!==hash(checkerBytes)||hash(latestConfiguration)!==hash(configurationBytes))
      throw Error('ZCode 源码或配置在历史核对期间发生变化');
    return {entries:current.entries,matches:true,mode:'c41-historical',executable:false,
      fingerprint:hash(JSON.stringify({contract:policy.contract,policyHash:historicalPolicyHash,entries:current.entries}))};
  }
  return {fingerprintMaintenanceZCodeSource};
}
export const {fingerprintMaintenanceZCodeSource}=createLegacyZCodeDeploymentVerifier();
