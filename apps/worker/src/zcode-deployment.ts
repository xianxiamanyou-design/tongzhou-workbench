import { nativeFileGuard, unsupportedMacNativeFiles, type NativeFilePermissionAuthority } from './native-file-guard.js';
import { lstat, open, realpath } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { compatibleNativeDigest } from './native-proof-compatibility.js';
import type { ZCodeDeploymentStatus } from '../../../packages/contracts/src/zcode-deployment.js';
import { AGENT_POLICY_CONTRACT, agentPolicyDependencies, agentPolicySource } from './agent-policy-dependencies.js';
import { createZCodeAssetVerifier } from './zcode-host-assets.js';

const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
export const deploymentSchema = z.object({
  version: z.union([z.literal(1), z.literal(2)]),
  policyContract: z.literal(AGENT_POLICY_CONTRACT).optional(),
  policyHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  hostDirectory: z.string().regex(/^zcode-host-[A-Za-z0-9-]+$/),
  files: z.array(z.object({
    path: z.string().max(300), hash: z.string().regex(/^[0-9a-f]{64}$/),
  }).strict()).min(1).max(200),
}).strict().superRefine((value, context) => {
  if (value.version === 2 && (!value.policyContract || !value.policyHash))
    context.addIssue({code:'custom',message:'v2 deployment needs an exact execution policy binding'});
});
export type ZCodeDeployment = z.infer<typeof deploymentSchema>;
export const zcodeExecutionSources = ['apps/server/src/engine.ts','apps/server/src/collab.ts','apps/server/src/connections.ts',
  'apps/server/src/files.ts','apps/server/src/qoder-acceptance.ts','apps/server/src/zcode-access.ts','apps/server/src/zcode-connections.ts',
  'apps/server/src/app.ts','apps/server/src/store.ts','apps/server/src/runtime-releases.ts','apps/server/src/runtime-integration.ts',
  'apps/server/src/artifact-editing.ts',
  'apps/server/src/runtime-acceptance.ts','apps/worker/src/runtime-identity.ts',
  'apps/worker/src/plugins.ts','apps/worker/src/native-file-guard.ts','apps/worker/src/windows-tool-pipe.ts','apps/worker/src/windows-powershell.ts','packages/contracts/src/plugins.ts'];

// Fixed classes of executable files only. No login profiles, tokens, URLs or commands.
export function deploymentFileAllowed(path: string, host: string) {
  if (path.split('/').some(p => !p || p === '.' || p === '..') || path.includes('\\')) return false;
  return path === `.local/${host}/start-host.mjs` ||
    path === `.local/${host}/dependency-files.json` ||
    zcodeExecutionSources.includes(path) ||
    // Legacy inventory is readable for historical diagnostics only. New
    // registration binds execution dependencies, not restore administration.
    path === 'scripts/backup.ts' ||
    path === `.local/${host}/relay-host-client.mjs` ||
    path === `.local/${host}/runtime/zcode.cjs` || path === `.local/${host}/runtime/zcode-builtin.json` ||
    path === 'scripts/zcode-host-transport-entry.ts' ||
    path === 'apps/worker/src/native-proof-compatibility.ts' ||
    path === 'packages/local-files/src/windows-powershell.mjs' ||
    path === 'packages/local-files/src/windows-private-storage.mjs' ||
    (path.startsWith(`.local/${host}/packages/server/dist/`) && /^[A-Za-z0-9_-]+\.js$/.test(path.split('/').at(-1)!) && path.split('/').length === 6) ||
    /^apps\/worker\/src\/(?:zcode-[a-z-]+|connectors|tool-bridge|mcp-stdio)\.ts$/.test(path) ||
    path === 'packages/contracts/src/index.ts';
}

export function createZCodeDeploymentVerifier(authority?: NativeFilePermissionAuthority) {
 const guard = nativeFileGuard(authority);
 const assets = createZCodeAssetVerifier(authority);
const sameFile = (a:Stats,b:Stats) => a.ino===b.ino && a.dev===b.dev && a.size===b.size &&
  a.uid===b.uid && a.mode===b.mode && a.nlink===b.nlink && a.mtimeMs===b.mtimeMs && a.ctimeMs===b.ctimeMs;
async function boundedFile(path: string, max: number, privateFile = false, observed?:Stats) {
  const st = observed ?? await lstat(path);
  if (!st.isFile() || st.isSymbolicLink() || st.size > max ||
      st.nlink !== 1) throw Error('Invalid local file');
  await guard.permissions(path, privateFile);
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const actual = await fd.stat();
    if (!sameFile(actual,st)) throw Error('File replaced');
    const data = await fd.readFile();
    if (data.length > max || !sameFile(await fd.stat(),actual) || !sameFile(await lstat(path),actual))
      throw Error('File changed while reading');
    return data;
  } finally { await fd.close(); }
}

/** An explicitly built Host may ship with this exact private source. Only an
 * absent data registration permits discovery; a damaged or overridden data
 * registration must fail. Program discovery never transfers an old acceptance.
 */
async function readZCodeDeploymentRegistration(projectRoot:string,dataRoot:string){
  guard.assertHost();
  const primary=join(dataRoot,'zcode-host-deployment.json');
  let path=primary,prepared=false,observed:Stats;
  // Only this first absence observation selects the source registration. An
  // existing primary that disappears or becomes unsafe during its read fails.
  try{observed=await lstat(path);}
  catch(error:any){
    if(error.code!=='ENOENT')throw error;
    const source=await realpath(projectRoot);path=join(source,'.local/zcode-host-deployment.json');
    if(await realpath(path)!==path)throw Error('Prepared Host manifest path is not canonical');
    observed=await lstat(path);prepared=true;
  }
  const bytes=await boundedFile(path,100*1024,true,observed);
  if(prepared) {
    if(await realpath(path)!==path)throw Error('Prepared Host manifest path changed');
    let absent=false;
    try{await lstat(primary);}catch(error:any){if(error.code!=='ENOENT')throw error;absent=true;}
    if(!absent)throw Error('Data Host registration appeared during source discovery');
  }
  const manifest=deploymentSchema.parse(JSON.parse(bytes.toString('utf8')));
  if(prepared&&(manifest.version!==2||!/^zcode-host-stable-[a-f0-9]{4,40}-recovery$/.test(manifest.hostDirectory)))
    throw Error('Prepared Host needs an exact stable v2 source deployment');
  return {manifest,prepared,path,bytes};
}

async function fingerprintDeployment(projectRoot: string, manifest: ZCodeDeployment) {
  guard.assertHost();
  const root = await realpath(projectRoot);
  const seen = new Set<string>();
  const entries: {path:string;hash:string}[] = [];
  for (const f of manifest.files) {
    if (!deploymentFileAllowed(f.path, manifest.hostDirectory) || seen.has(f.path)) throw Error('Invalid manifest path');
    seen.add(f.path);
    const path = resolve(root, f.path);
    if (await realpath(path) !== path) throw Error('Symlink not allowed');
    const bytes = await boundedFile(path, 16 * 1024 * 1024);
    entries.push({path:f.path,hash:digest(manifest.version === 2 && !f.path.startsWith('.local/')
      ? agentPolicySource(f.path, bytes.toString('utf8')).text : bytes)});
  }
  const required = [`.local/${manifest.hostDirectory}/start-host.mjs`, `.local/${manifest.hostDirectory}/packages/server/dist/entry-http.js`,
    'apps/worker/src/zcode-managed-runtime.ts', 'apps/worker/src/zcode-runtime.ts', 'apps/worker/src/zcode-prepared-session.ts',
    'apps/worker/src/zcode-host-guard.ts', 'apps/worker/src/zcode-policy.ts', 'apps/worker/src/zcode-tool-session.ts',
    'apps/worker/src/zcode-runtime-home.ts', 'apps/worker/src/zcode-startup-guard.ts', 'apps/worker/src/tool-bridge.ts',
    'apps/worker/src/mcp-stdio.ts', 'apps/worker/src/connectors.ts', 'apps/worker/src/native-file-guard.ts',
    'apps/worker/src/windows-tool-pipe.ts', 'apps/worker/src/windows-powershell.ts', 'packages/contracts/src/index.ts'];
  if(manifest.version===2) required.push(`.local/${manifest.hostDirectory}/relay-host-client.mjs`,'scripts/zcode-host-transport-entry.ts');
  if (required.some(p => !seen.has(p))) throw Error('Incomplete manifest');
  if (manifest.version === 2 && seen.has(`.local/${manifest.hostDirectory}/dependency-files.json`))
    await assets.verifyZCodeDependencyInventory(join(root,'.local',manifest.hostDirectory));
  entries.sort((a,b)=>a.path.localeCompare(b.path));
  const policy = manifest.version === 2 ? await agentPolicyDependencies(root, 'zcode') : undefined;
  return { entries, fingerprint:digest(JSON.stringify(policy ? {contract:policy.contract,policyHash:policy.policyHash,entries} : entries)),
    matches:entries.every(f=>manifest.files.find(x=>x.path===f.path)?.hash===f.hash) && (!policy || manifest.policyHash===policy.policyHash) };
}

async function inspectZCodeDeployment(projectRoot: string, dataRoot: string): Promise<ZCodeDeploymentStatus> {
  const base = {checkedAt:new Date().toISOString(), executable:false as const};
  try {
    guard.assertHost();
    const {manifest,prepared}=await readZCodeDeploymentRegistration(projectRoot,dataRoot);
    const result = await fingerprintDeployment(projectRoot, manifest);
    return {...base,state:result.matches?'verified':'changed',fingerprint:result.matches&&!prepared ? await compatibleNativeDigest(dataRoot,'zcode',result.fingerprint) : result.fingerprint,fileCount:result.entries.length,
      detail:result.matches?(manifest.version===1?'旧版 Host 文件登记一致，仅保留作历史核对；当前执行策略需要重新检查。':'本机 Host 部署文件与登记校验值一致；这不是登录、运行状态或正式任务验收。'):'部署源码或构建已改变，旧登记不能用于执行。',
      nextStep:result.matches?'核对当前执行策略、部署及任务能力，旧验收保留为历史；尚不开放日常任务。':'重新构建并核验部署，保留旧验收为历史；不得自动恢复执行。'};
  } catch(e:any) {
    return {...base,state:e.code==='ENOENT'?'missing':'invalid',detail:e.message===unsupportedMacNativeFiles?unsupportedMacNativeFiles:e.code==='ENOENT'?'尚未登记完整独立 Host 部署，或登记文件缺失。':'部署登记无效、文件权限不安全或存在非法路径。',nextStep:'由本机维护流程检查部署文件；网页不能指定命令、地址或认证路径。'};
  }
}

/** Resolve only a registered, unchanged transport. Diagnostics alone never grant access. */
async function resolveZCodeTransportDeployment(projectRoot: string, dataRoot: string) {
  guard.assertHost();
  const {manifest,prepared}=await readZCodeDeploymentRegistration(projectRoot,dataRoot);
  if(manifest.version!==2) throw Error('ZCode 旧版部署只保留为历史核对，请检查当前执行策略；未连接');
  const required = [...zcodeExecutionSources,`.local/${manifest.hostDirectory}/relay-host-client.mjs`,`.local/${manifest.hostDirectory}/runtime/zcode.cjs`,`.local/${manifest.hostDirectory}/runtime/zcode-builtin.json`,'scripts/zcode-host-transport-entry.ts','apps/worker/src/zcode-transport.ts','apps/worker/src/zcode-binary.ts'];
  if(required.some(path=>!manifest.files.some(f=>f.path===path))) throw Error('ZCode 正式通信部署未登记');
  const result=await fingerprintDeployment(projectRoot,manifest);
  if(!result.matches) throw Error('ZCode 部署已变化，请重新检查；未连接');
  return {directory:join(await realpath(projectRoot),'.local',manifest.hostDirectory),fingerprint:prepared?result.fingerprint:await compatibleNativeDigest(dataRoot,'zcode',result.fingerprint)};
}
 return { fingerprintDeployment, inspectZCodeDeployment, resolveZCodeTransportDeployment, readZCodeDeploymentRegistration };
}
export const { fingerprintDeployment, inspectZCodeDeployment, resolveZCodeTransportDeployment, readZCodeDeploymentRegistration } = createZCodeDeploymentVerifier();
