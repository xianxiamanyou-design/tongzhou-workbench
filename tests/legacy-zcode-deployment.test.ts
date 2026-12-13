import { afterEach, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { createLegacyZCodeDeploymentVerifier, c41ZCodePolicySourceHash } from '../scripts/distribution/legacy-zcode-deployment.js';
import { createZCodeDeploymentVerifier, deploymentFileAllowed, deploymentSchema, zcodeExecutionSources } from '../apps/worker/src/zcode-deployment.js';
import { agentPolicyDependencies } from '../apps/worker/src/agent-policy-dependencies.js';
import { fixtureNativePermissions, fixtureSymlink, setFixtureMode } from './private-storage-fixture.js';

if(process.platform==='win32')vi.setConfig({testTimeout:180_000});
const roots:string[]=[],run=promisify(execFile),hash=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');
const checker='apps/worker/src/agent-policy-dependencies.ts',actual=fileURLToPath(new URL('../',import.meta.url));
const strict=createZCodeDeploymentVerifier(fixtureNativePermissions),maintenance=createLegacyZCodeDeploymentVerifier(fixtureNativePermissions);
afterEach(async()=>{for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});

async function fixture() {
  const root=await realpath(await mkdtemp(join(tmpdir(),'tongzhou-legacy-zcode-')));roots.push(root);setFixtureMode(root,0o700);
  const put=async(path:string,bytes:string|Buffer)=>{await mkdir(dirname(join(root,path)),{recursive:true,mode:0o700});await writeFile(join(root,path),bytes,{mode:0o600});};
  // Recreate the pinned LF fixture bytes after a possible Git CRLF checkout.
  // The production checker hashes raw source bytes without normalization.
  const source=(await readFile(new URL('./fixtures/agent-policy-dependencies-c41.ts.txt',import.meta.url),'utf8')).replace(/\r\n/g,'\n');
  expect(hash(source)).toBe(c41ZCodePolicySourceHash);
  const sourcePaths=[...zcodeExecutionSources,'apps/server/src/work-access.ts',checker,
    ...['zcode-driver','zcode-deployment','zcode-managed-runtime','zcode-runtime','zcode-prepared-session','zcode-host-guard','zcode-policy',
      'zcode-tool-session','zcode-runtime-home','zcode-startup-guard','tool-bridge','mcp-stdio','connectors','zcode-transport','zcode-binary'].map(name=>`apps/worker/src/${name}.ts`),
    'scripts/zcode-host-transport-entry.ts','scripts/build-zcode-transport.ts','packages/contracts/src/index.ts'];
  for(const path of new Set(sourcePaths))await put(path,path===checker?source:'export const syntheticOnly = true;\n');
  await put('scripts/zcode-host-transport-entry.ts','import upstream from "@relay/zcode-official-client"; import ws from "ws"; export const syntheticBundle = [upstream,ws];');
  const configuration={compilerOptions:{module:'ESNext',target:'ES2022',strict:true},include:['apps/**/*.ts']};
  const lock={lockfileVersion:3,packages:{'node_modules/tsx':{version:'4.20.0',dependencies:{'fixture-child':'1.0.0'}},
    'node_modules/typescript':{version:'5.9.0'},'node_modules/fixture-child':{version:'1.0.0',integrity:'synthetic-child'}}};
  await put('tsconfig.json',JSON.stringify(configuration));await put('package-lock.json',JSON.stringify(lock));
  const hostDirectory='zcode-host-test',prefix=`.local/${hostDirectory}`;
  const hostPaths=['start-host.mjs','relay-host-client.mjs','runtime/zcode.cjs','runtime/zcode-builtin.json','packages/server/dist/entry-http.js'];
  for(const path of hostPaths)await put(`${prefix}/${path}`,'synthetic public Host asset');
  await put(`${prefix}/node_modules/ws/index.js`,'synthetic dependency');
  await put(`${prefix}/dependency-files.json`,JSON.stringify({format:1,files:[{path:'node_modules/ws/index.js',hash:hash('synthetic dependency')}]}));
  // This independent interpreter is test-only. Production never imports old
  // code; the fixture contains the exact pinned public C41 implementation.
  await symlink(join(actual,'node_modules'),join(root,'node_modules'),process.platform==='win32'?'junction':'dir');
  await put('independent-c41-policy.mjs',ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText);
  const independentPolicy=async()=>{
    const output=await run(process.execPath,['--input-type=module','--eval',
      'const {agentPolicyDependencies}=await import(process.argv[1]); console.log(JSON.stringify(await agentPolicyDependencies(process.argv[2],"zcode")));',
      pathToFileURL(join(root,'independent-c41-policy.mjs')).href,root],{env:{PATH:dirname(process.execPath),NODE_NO_WARNINGS:'1'},maxBuffer:256*1024});
    return JSON.parse(output.stdout);
  };
  const oldPolicy=await independentPolicy();
  const manifest=deploymentSchema.parse({version:2,policyContract:oldPolicy.contract,policyHash:oldPolicy.policyHash,hostDirectory,
    files:[...new Set([...sourcePaths,...hostPaths.map(path=>`${prefix}/${path}`),`${prefix}/dependency-files.json`])]
      .filter(path=>deploymentFileAllowed(path,hostDirectory)).map(path=>({path,hash:'0'.repeat(64)}))});
  manifest.files=(await strict.fingerprintDeployment(root,manifest)).entries;
  const data=join(root,'data-root');await mkdir(data,{mode:0o700});
  const save=()=>writeFile(join(data,'zcode-host-deployment.json'),JSON.stringify(manifest),{mode:0o600});await save();
  return {root,data,put,save,configuration,lock,manifest,oldPolicy,independentPolicy};
}

it('reproduces the independent pinned C41 policy and deployment fingerprint for maintenance, while runtime and target checks still reject it',async()=>{
  const f=await fixture(),currentPolicy=await agentPolicyDependencies(f.root,'zcode');
  expect(currentPolicy.policyHash).not.toBe(f.oldPolicy.policyHash);
  expect(f.oldPolicy.files.map(([path]:[string,string])=>path)).not.toContain('tsconfig.json');
  expect(currentPolicy.bundled).toEqual(f.oldPolicy.bundled);expect(currentPolicy.dependencies).toEqual(f.oldPolicy.dependencies);
  const current=await strict.fingerprintDeployment(f.root,f.manifest),result=await maintenance.fingerprintMaintenanceZCodeSource(f.root,f.manifest);
  expect(current.matches).toBe(false);
  expect(result).toEqual({entries:current.entries,matches:true,mode:'c41-historical',executable:false,
    fingerprint:hash(JSON.stringify({contract:f.oldPolicy.contract,policyHash:f.oldPolicy.policyHash,entries:current.entries}))});
  expect(result.fingerprint).not.toBe(current.fingerprint);
  expect(await strict.inspectZCodeDeployment(f.root,f.data)).toMatchObject({state:'changed',executable:false});
  await expect(strict.resolveZCodeTransportDeployment(f.root,f.data)).rejects.toThrow('部署已变化');
});
it('keeps a current-policy deployment on the current path without issuing execution capability',async()=>{
  const f=await fixture();f.manifest.policyHash=(await agentPolicyDependencies(f.root,'zcode')).policyHash;
  expect(await maintenance.fingerprintMaintenanceZCodeSource(f.root,f.manifest)).toMatchObject({matches:true,mode:'current',executable:false});
});
it('rejects even a comment-only change to the pinned historical checker',async()=>{
  const f=await fixture();await f.put(checker,(await readFile(join(f.root,checker),'utf8'))+'\n// unreviewed bytes\n');
  await expect(maintenance.fingerprintMaintenanceZCodeSource(f.root,f.manifest)).rejects.toThrow('未命中');
});
it.each(['host-asset','dependency-inventory','locked-dependency','compiler-option','compiler-key-order','wrong-policy','unsafe-config','explicit-config-import'] as const)('does not reinterpret %s as a compatible historical proof',async mode=>{
  const f=await fixture();
  if(mode==='host-asset')await f.put(`.local/${f.manifest.hostDirectory}/relay-host-client.mjs`,'changed');
  else if(mode==='dependency-inventory')await f.put(`.local/${f.manifest.hostDirectory}/node_modules/ws/index.js`,'changed');
  else if(mode==='locked-dependency'){f.lock.packages['node_modules/fixture-child'].integrity='changed';await f.put('package-lock.json',JSON.stringify(f.lock));}
  else if(mode==='compiler-option')await f.put('tsconfig.json',JSON.stringify({...f.configuration,compilerOptions:{...f.configuration.compilerOptions,strict:false}}));
  else if(mode==='compiler-key-order')await f.put('tsconfig.json',JSON.stringify({...f.configuration,compilerOptions:{strict:true,target:'ES2022',module:'ESNext'}}));
  else if(mode==='wrong-policy')f.manifest.policyHash='a'.repeat(64);
  else if(mode==='unsafe-config')await f.put('tsconfig.json',JSON.stringify({...f.configuration,extends:'../outside.json'}));
  else {
    await f.put('apps/worker/src/zcode-driver.ts','import configuration from "../../../tsconfig.json"; export const syntheticConfiguration=configuration;');
    f.manifest.policyHash=(await f.independentPolicy()).policyHash;
    f.manifest.files=(await strict.fingerprintDeployment(f.root,f.manifest)).entries;
  }
  if(mode==='host-asset')expect((await maintenance.fingerprintMaintenanceZCodeSource(f.root,f.manifest)).matches).toBe(false);
  else await expect(maintenance.fingerprintMaintenanceZCodeSource(f.root,f.manifest)).rejects.toThrow();
});
it.each(['checker-link','checker-hardlink','configuration-permissions'] as const)('keeps %s failures outside the historical fallback',async mode=>{
  const f=await fixture(),path=join(f.root,checker);
  if(mode==='checker-link') {await f.put('checker-copy.ts',await readFile(path));await rm(path);fixtureSymlink(join(f.root,'checker-copy.ts'),path);}
  else if(mode==='checker-hardlink')await link(path,join(f.root,'checker-copy.ts'));
  else setFixtureMode(join(f.root,'tsconfig.json'),0o666);
  await expect(maintenance.fingerprintMaintenanceZCodeSource(f.root,f.manifest)).rejects.toThrow();
});
it.each(['checker-comments','compiler-key-order'] as const)('rejects a %s change after the historical raw snapshots were read',async mode=>{
  const f=await fixture();let appReads=0,changed=false;
  const guarded=createLegacyZCodeDeploymentVerifier(async(path,privatePath)=>{
    await fixtureNativePermissions(path,privatePath);
    if(path===join(f.root,'apps/server/src/app.ts')&&++appReads===2) {
      changed=true;
      if(mode==='checker-comments')await f.put(checker,(await readFile(join(f.root,checker),'utf8'))+'\n// changed during inspection\n');
      else await f.put('tsconfig.json',JSON.stringify({...f.configuration,compilerOptions:{strict:true,target:'ES2022',module:'ESNext'}}));
    }
  });
  await expect(guarded.fingerprintMaintenanceZCodeSource(f.root,f.manifest)).rejects.toThrow('历史核对期间发生变化');
  expect(changed).toBe(true);
});
it('the default Windows runtime and maintenance exports retain the unsupported-host refusal',async()=>{
  if(process.platform!=='win32')return;
  const f=await fixture(),{fingerprintMaintenanceZCodeSource}=await import('../scripts/distribution/legacy-zcode-deployment.js');
  await expect(fingerprintMaintenanceZCodeSource(f.root,f.manifest)).rejects.toThrow('尚未支持 Windows');
});
