import { setFixtureMode, fixtureSymlink, fixtureNativePermissions } from './private-storage-fixture.js';
import { it, expect, vi } from 'vitest';
// Several complete file inventories use actual PowerShell ACL audits on Windows.
if(process.platform==='win32') vi.setConfig({testTimeout:120_000});
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile, chmod, symlink, unlink, link } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { deploymentSchema, deploymentFileAllowed, fingerprintDeployment as defaultFingerprint, inspectZCodeDeployment as defaultInspect, createZCodeDeploymentVerifier, zcodeExecutionSources, type ZCodeDeployment } from '../apps/worker/src/zcode-deployment.js';
import { agentPolicyDependencies, AGENT_POLICY_CONTRACT } from '../apps/worker/src/agent-policy-dependencies.js';

const {fingerprintDeployment,inspectZCodeDeployment}=process.platform==='win32' ? createZCodeDeploymentVerifier(fixtureNativePermissions) : {fingerprintDeployment:defaultFingerprint,inspectZCodeDeployment:defaultInspect};
const {resolveZCodeTransportDeployment,readZCodeDeploymentRegistration}=createZCodeDeploymentVerifier(process.platform==='win32'?fixtureNativePermissions:undefined);
async function fixture(hostDirectory='zcode-host-test') {
  const root=await mkdtemp(join(tmpdir(),'relay-zcode-deployment-')), data=join(root,'.local');
  setFixtureMode(root,0o700);
  const paths=[`.local/${hostDirectory}/start-host.mjs`,`.local/${hostDirectory}/packages/server/dist/entry-http.js`,
    ...['zcode-managed-runtime','zcode-runtime','zcode-prepared-session','zcode-host-guard','zcode-policy','zcode-tool-session','zcode-runtime-home','zcode-startup-guard','tool-bridge','mcp-stdio','connectors'].map(n=>`apps/worker/src/${n}.ts`),...['native-file-guard','windows-tool-pipe','windows-powershell'].map(n=>`apps/worker/src/${n}.ts`),'packages/contracts/src/index.ts'];
  for(const path of paths){await mkdir(dirname(join(root,path)),{recursive:true});await writeFile(join(root,path),'synthetic',{mode:0o600});}
  const manifest:ZCodeDeployment={version:1,hostDirectory,files:paths.map(path=>({path,hash:'0'.repeat(64)}))};
  manifest.files=(await fingerprintDeployment(root,manifest)).entries;
  const file=join(data,'zcode-host-deployment.json');
  const save=()=>writeFile(file,JSON.stringify(manifest),{mode:0o600});await save();
  return {root,data,manifest,file,save};
}

it('checks registered bytes without granting executable capability or revealing paths',async()=>{
  const f=await fixture(),r=await inspectZCodeDeployment(f.root,f.data);
  expect(r).toMatchObject({state:'verified',executable:false,fileCount:f.manifest.files.length});
  expect(JSON.stringify(r)).not.toContain(f.root);
  expect(r.detail).toContain('旧版');
  const verifier=createZCodeDeploymentVerifier(process.platform==='win32'?fixtureNativePermissions:undefined);
  await expect(verifier.resolveZCodeTransportDeployment(f.root,f.data)).rejects.toThrow('旧版部署');
  await writeFile(join(f.root,f.manifest.files[0].path),'changed');
  expect((await inspectZCodeDeployment(f.root,f.data)).state).toBe('changed');
});
it('new deployments require both the v2 contract and an exact policy hash',()=>{
  expect(deploymentSchema.safeParse({version:2,hostDirectory:'zcode-host-test',files:[{path:'apps/worker/src/zcode-runtime.ts',hash:'a'.repeat(64)}]}).success).toBe(false);
  expect(deploymentSchema.safeParse({version:2,policyContract:'agent-execution-policy-v2',policyHash:'b'.repeat(64),hostDirectory:'zcode-host-test',files:[{path:'apps/worker/src/zcode-runtime.ts',hash:'a'.repeat(64)}]}).success).toBe(true);
});
async function registrationFixture() {
  const root=await realpath(await mkdtemp(join(tmpdir(),'relay-zcode-registration-'))),data=join(root,'independent data');
  await mkdir(join(root,'.local'),{mode:0o700});await mkdir(data,{mode:0o700});
  for(const path of [root,join(root,'.local'),data])setFixtureMode(path,0o700);
  const manifest={version:2,policyContract:AGENT_POLICY_CONTRACT,policyHash:'a'.repeat(64),hostDirectory:'zcode-host-stable-1234abcd-recovery',
    files:[{path:'apps/worker/src/zcode-runtime.ts',hash:'b'.repeat(64)}]};
  const source=join(root,'.local/zcode-host-deployment.json'),primary=join(data,'zcode-host-deployment.json'),bytes=Buffer.from(JSON.stringify(manifest));
  await writeFile(source,bytes,{mode:0o600});setFixtureMode(source,0o600);
  return {root,data,manifest,source,primary,bytes};
}
it('shares exact read-only source v2 discovery and returns original bytes without installing a data registration',async()=>{
  const f=await registrationFixture();
  try {
    expect(await readZCodeDeploymentRegistration(f.root,f.data)).toEqual({manifest:f.manifest,prepared:true,path:f.source,bytes:f.bytes});
    expect(await readdir(f.data)).toEqual([]);expect(await readFile(f.source)).toEqual(f.bytes);
  }finally{await rm(f.root,{recursive:true,force:true});}
});
it('the primary registration always wins, including legacy v1, over an invalid source registration',async()=>{
  const f=await registrationFixture();
  try {
    const manifest={version:1,hostDirectory:'zcode-host-legacy',files:f.manifest.files},bytes=Buffer.from(JSON.stringify(manifest));
    await writeFile(f.primary,bytes,{mode:0o600});setFixtureMode(f.primary,0o600);await writeFile(f.source,'invalid source');
    expect(await readZCodeDeploymentRegistration(f.root,f.data)).toEqual({manifest,prepared:false,path:f.primary,bytes});
  }finally{await rm(f.root,{recursive:true,force:true});}
});
it.each(['legacy','nonstable'] as const)('source discovery refuses a %s source registration',async mode=>{
  const f=await registrationFixture();
  try {
    await writeFile(f.source,JSON.stringify(mode==='legacy'?{version:1,hostDirectory:f.manifest.hostDirectory,files:f.manifest.files}:{...f.manifest,hostDirectory:'zcode-host-test'}));
    await expect(readZCodeDeploymentRegistration(f.root,f.data)).rejects.toThrow('exact stable v2');expect(await readdir(f.data)).toEqual([]);
  }finally{await rm(f.root,{recursive:true,force:true});}
});
it.each(['invalid','directory','symlink','hardlink','permissions'] as const)('an existing %s primary cannot fall back to a valid source registration',async mode=>{
  const f=await registrationFixture();
  try {
    if(mode==='directory')await mkdir(f.primary,{mode:0o700});
    else if(mode==='symlink')fixtureSymlink(f.source,f.primary);
    else if(mode==='hardlink')await link(f.source,f.primary);
    else {await writeFile(f.primary,mode==='invalid'?'invalid primary':f.bytes,{mode:0o600});setFixtureMode(f.primary,mode==='permissions'?0o644:0o600);}
    await expect(readZCodeDeploymentRegistration(f.root,f.data)).rejects.toThrow();expect(await readFile(f.source)).toEqual(f.bytes);
  }finally{await rm(f.root,{recursive:true,force:true});}
});
it('a primary disappearing after initial discovery is an error, never source discovery',async()=>{
  const f=await registrationFixture();
  try {
    await writeFile(f.primary,f.bytes,{mode:0o600});setFixtureMode(f.primary,0o600);const checked:string[]=[];
    const verifier=createZCodeDeploymentVerifier(async path=>{checked.push(path);if(path===f.primary)await unlink(path);});
    await expect(verifier.readZCodeDeploymentRegistration(f.root,f.data)).rejects.toMatchObject({code:'ENOENT'});
    expect(checked).toEqual([f.primary]);expect(await readFile(f.source)).toEqual(f.bytes);
  }finally{await rm(f.root,{recursive:true,force:true});}
});
it('a primary appearing while the source is read rejects discovery instead of bypassing the primary',async()=>{
  const f=await registrationFixture();
  try {
    const verifier=createZCodeDeploymentVerifier(async path=>{if(path===f.source)await writeFile(f.primary,'new invalid primary',{mode:0o600});});
    await expect(verifier.readZCodeDeploymentRegistration(f.root,f.data)).rejects.toThrow('appeared');
    expect(await readFile(f.primary,'utf8')).toBe('new invalid primary');expect(await readFile(f.source)).toEqual(f.bytes);
  }finally{await rm(f.root,{recursive:true,force:true});}
});
it('v2 binds the actual authorization closure while unrelated social/UI edits preserve the deployment',async()=>{
 // Repeated inventory, permission and policy checks share this integration
 // case. Give every POSIX host the same 60s observation budget; the full
 // C44 run exceeded the former Mac-only 20s limit under concurrent GUI/page
 // validation. Assertions and all production deadlines remain unchanged.
  const f=await fixture('zcode-host-stable-1234abcd-recovery'),actual=fileURLToPath(new URL('../',import.meta.url));
  try {
    const baseline=await agentPolicyDependencies(actual,'zcode');
    expect(baseline.bundled.map(entry=>entry.specifier)).toEqual(['@relay/zcode-official-client','ws']);
    const transportSources=[...zcodeExecutionSources,'apps/worker/src/zcode-transport.ts','apps/worker/src/zcode-binary.ts'];
    for (const path of new Set([...baseline.files.map(([path])=>path),...transportSources,'package-lock.json','tsconfig.json'])) {
      await mkdir(dirname(join(f.root,path)),{recursive:true,mode:0o700});
      await writeFile(join(f.root,path),await readFile(join(actual,path)),{mode:0o600});
    }
    f.manifest.version=2;f.manifest.policyContract=AGENT_POLICY_CONTRACT;
    const host=join(f.root,'.local',f.manifest.hostDirectory),bundle=`.local/${f.manifest.hostDirectory}/relay-host-client.mjs`;
    await mkdir(join(host,'runtime'),{recursive:true,mode:0o700});
    for(const name of ['zcode.cjs','zcode-builtin.json'])await writeFile(join(host,'runtime',name),'synthetic unexecuted runtime asset',{mode:0o600});
    await writeFile(join(f.root,bundle),'export const syntheticOfficialClientBundle = true;',{mode:0o600});
    f.manifest.files=[...new Set([...f.manifest.files.map(file=>file.path),...transportSources,bundle,'scripts/zcode-host-transport-entry.ts',
      ...['zcode.cjs','zcode-builtin.json'].map(name=>`.local/${f.manifest.hostDirectory}/runtime/${name}`)])].map(path=>({path,hash:'0'.repeat(64)}));
    f.manifest.policyHash=(await agentPolicyDependencies(f.root,'zcode')).policyHash;
    const registered=await fingerprintDeployment(f.root,f.manifest);
    f.manifest.files=registered.entries;await f.save();
    expect((await fingerprintDeployment(f.root,f.manifest)).matches).toBe(true);
    expect(await inspectZCodeDeployment(f.root,f.data)).toMatchObject({state:'verified',executable:false});
    // Reuse this actual v2 closure for the prepared-source branch. All Host
    // assets remain synthetic and unexecuted; neither fingerprint nor readiness is mocked.
    const preparedData=join(f.root,'unpublished data'),preparedFile=join(preparedData,'zcode-host-deployment.json');
    await mkdir(preparedData,{mode:0o700});setFixtureMode(preparedData,0o700);
    const manifestBytes=await readFile(f.file),directory=join(await realpath(f.root),'.local',f.manifest.hostDirectory);
    expect(await inspectZCodeDeployment(f.root,preparedData)).toMatchObject({state:'verified',executable:false,fingerprint:registered.fingerprint});
    expect(await resolveZCodeTransportDeployment(f.root,preparedData)).toEqual({directory,fingerprint:registered.fingerprint});
    await expect(readFile(preparedFile)).rejects.toMatchObject({code:'ENOENT'});
    await writeFile(preparedFile,'synthetic invalid JSON',{mode:0o600});setFixtureMode(preparedFile,0o600);
    expect((await inspectZCodeDeployment(f.root,preparedData)).state).toBe('invalid');
    await expect(resolveZCodeTransportDeployment(f.root,preparedData)).rejects.toThrow();
    expect(await readFile(preparedFile,'utf8')).toBe('synthetic invalid JSON');await unlink(preparedFile);
    if(process.platform!=='win32') {
      const proofs=join(preparedData,'proofs'),previous='a'.repeat(64);await mkdir(proofs,{mode:0o700});
      expect(registered.fingerprint).not.toBe(previous);
      await writeFile(join(proofs,'zcode-local-maintenance.json'),JSON.stringify({kind:'audited-compatible-local-update',product:'zcode',
        currentDigest:registered.fingerprint,previousDigest:previous,nativeRuntimeSourcesUnchanged:true,realModelCalls:0,
        reviewedAuthorityChanges:'restrictive-or-device-isolated',reviewArchiveHash:'b'.repeat(64),
        reviewedFiles:['synthetic fixture review'],checkedAt:new Date().toISOString()}),{mode:0o600});
      expect((await inspectZCodeDeployment(f.root,preparedData)).fingerprint).toBe(registered.fingerprint);
      expect((await resolveZCodeTransportDeployment(f.root,preparedData)).fingerprint).toBe(registered.fingerprint);
      await writeFile(preparedFile,manifestBytes,{mode:0o600});
      expect((await inspectZCodeDeployment(f.root,preparedData)).fingerprint).toBe(previous);
      expect((await resolveZCodeTransportDeployment(f.root,preparedData)).fingerprint).toBe(previous);
      await unlink(preparedFile);
    }
    // Existing data registration still wins over a damaged source registration.
    await writeFile(preparedFile,manifestBytes,{mode:0o600});setFixtureMode(preparedFile,0o600);
    await writeFile(f.file,'synthetic invalid source JSON');
    expect((await inspectZCodeDeployment(f.root,preparedData)).state).toBe('verified');
    expect((await resolveZCodeTransportDeployment(f.root,preparedData)).directory).toBe(directory);
    await f.save();await unlink(preparedFile);
    await mkdir(join(f.root,'apps/web/src'),{recursive:true});
    await writeFile(join(f.root,'apps/web/src/background.ts'),'export const theme="synthetic-new-theme";',{mode:0o600});
    await writeFile(join(f.root,'apps/server/src/social.ts'),'export const chatFeature=true;',{mode:0o600});
    expect((await fingerprintDeployment(f.root,f.manifest)).fingerprint).toBe(registered.fingerprint);
    await writeFile(join(f.root,bundle),'export const changedSyntheticOfficialClientBundle = true;');
    expect((await fingerprintDeployment(f.root,f.manifest)).matches).toBe(false);
    expect((await inspectZCodeDeployment(f.root,preparedData)).state).toBe('changed');
    await expect(resolveZCodeTransportDeployment(f.root,preparedData)).rejects.toThrow('部署已变化');
    await writeFile(join(f.root,bundle),'export const syntheticOfficialClientBundle = true;');
    const hostEntry=join(host,'packages/server/dist/entry-http.js'),hostEntryBytes=await readFile(hostEntry);
    await unlink(hostEntry);expect((await inspectZCodeDeployment(f.root,preparedData)).state).toBe('missing');
    await expect(resolveZCodeTransportDeployment(f.root,preparedData)).rejects.toMatchObject({code:'ENOENT'});
    await writeFile(hostEntry,hostEntryBytes,{mode:0o600});setFixtureMode(hostEntry,0o600);
    const build=join(f.root,'scripts/build-zcode-transport.ts'),recipe=await readFile(build,'utf8');
    await writeFile(build,recipe+'\nexport const syntheticChangedBuildRecipe = true;\n');
    expect((await fingerprintDeployment(f.root,f.manifest)).matches).toBe(false);
    await writeFile(build,recipe);
    const entry=join(f.root,'scripts/zcode-host-transport-entry.ts'),entrySource=await readFile(entry,'utf8');
    await writeFile(entry,entrySource+'\nimport unexpected from "@relay/unreviewed-client"; export const unknownClient = unexpected;\n');
    await expect(agentPolicyDependencies(f.root,'zcode')).rejects.toThrow('执行依赖缺少准确锁定版本');
    await writeFile(entry,entrySource);
    const authority=join(f.root,'apps/server/src/work-access.ts');
    await writeFile(authority,(await readFile(authority,'utf8'))+'\nexport const syntheticChangedAuthority = true;\n');
    expect((await fingerprintDeployment(f.root,f.manifest)).matches).toBe(false);
  } finally {await rm(f.root,{recursive:true,force:true});}
}, process.platform==='win32' ? 120_000 : 60_000);
it('rejects permissive manifests and duplicate entries',async()=>{
  const f=await fixture();setFixtureMode(f.file,0o644);
  expect((await inspectZCodeDeployment(f.root,f.data)).state).toBe('invalid');
  setFixtureMode(f.file,0o600);f.manifest.files.push(f.manifest.files[0]);await f.save();
  expect((await inspectZCodeDeployment(f.root,f.data)).state).toBe('invalid');
});
it('rejects traversal, credentials, arbitrary commands and symlink parents',async()=>{
  for(const path of ['../secret','.local/zcode-host-test/host-access-token','.local/zcode-host-test/isolated-profile/auth.json','/bin/sh','apps/worker/src/../secret.ts']) expect(deploymentFileAllowed(path,'zcode-host-test')).toBe(false);
  const f=await fixture();
  const target=join(f.root,'.local/zcode-host-test/start-host.mjs');
  await unlink(target);fixtureSymlink(join(f.root,'packages/contracts/src/index.ts'),target);
  expect((await inspectZCodeDeployment(f.root,f.data)).state).toBe('invalid');
});
it('accepts the two shared Windows imports needed by the current Host without admitting other local modules',()=>{
  for(const path of ['packages/local-files/src/windows-powershell.mjs','packages/local-files/src/windows-private-storage.mjs'])
    expect(deploymentFileAllowed(path,'zcode-host-test')).toBe(true);
  for(const path of ['packages/local-files/src/windows-preservation.mjs','packages/local-files/src/auth.json',
    'packages/local-files/src/../windows-powershell.mjs','packages/local-files/src/windows-powershell.mjs/extra'])
    expect(deploymentFileAllowed(path,'zcode-host-test')).toBe(false);
});
it('requires mandatory files, rejects historical source fallback and reports genuinely absent registration',async()=>{
  const f=await fixture();f.manifest.files.pop();await f.save();
  expect((await inspectZCodeDeployment(f.root,f.data)).state).toBe('invalid');
  expect((await inspectZCodeDeployment(f.root,join(f.root,'missing'))).state).toBe('invalid');
  const emptySource=join(f.root,'empty-source');await mkdir(emptySource,{mode:0o700});setFixtureMode(emptySource,0o700);
  expect((await inspectZCodeDeployment(emptySource,join(f.root,'missing'))).state).toBe('missing');
});

it('the default Windows deployment path cannot inherit a Mac native proof',async()=>{
 if(process.platform!=='win32') { expect((await defaultInspect('missing','missing')).state).toBe('missing'); return; }
 const f=await fixture(); await expect(defaultFingerprint(f.root,f.manifest)).rejects.toThrow('尚未支持 Windows');
 const status=await defaultInspect(f.root,f.data);expect(status.state).toBe('invalid');expect(status.executable).toBe(false);expect(status.detail).toContain('尚未支持 Windows');
});
