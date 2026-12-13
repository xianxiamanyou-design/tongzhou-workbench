import { afterEach, expect, it, vi } from 'vitest';
import { chmod, mkdtemp, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
// Synthetic byte fixtures test copying and authorization boundaries. The fixed
// production CLI hash is checked separately by the real migration entry point.
vi.mock('../apps/worker/src/zcode-binary.js',()=>({checkedZCodeBinary:vi.fn(async()=>'/synthetic/pinned-cli')}));
import { inspectZCodePreparedTargetContinuity, migrateZCodeHost } from '../scripts/distribution/zcode-host-migration.js';
import * as hostStop from '../scripts/distribution/zcode-host-stop.js';
import * as deployments from '../apps/worker/src/zcode-deployment.js';
import { agentPolicyDependencies } from '../apps/worker/src/agent-policy-dependencies.js';
import { deploymentSchema, deploymentFileAllowed, fingerprintDeployment, zcodeExecutionSources } from '../apps/worker/src/zcode-deployment.js';
const sha=(s:string|Buffer)=>createHash('sha256').update(s).digest('hex');
const roots:string[]=[];
afterEach(async()=>{vi.restoreAllMocks();for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
async function fixture() {
  const base=await realpath(await mkdtemp(join(tmpdir(),'relay-zcode-migrate-')));roots.push(base);
  const sourceRoot=join(base,'old source'),targetRoot=join(base,'新版 源码'),sourceDataRoot=join(base,'old data'),targetDataRoot=join(base,'新 资料');
  const actual=fileURLToPath(new URL('../',import.meta.url)),policy=await agentPolicyDependencies(actual,'zcode');
  const inputs=new Set([...policy.files.map(([path])=>path),'package-lock.json','tsconfig.json',
    ...zcodeExecutionSources,'apps/worker/src/native-proof-compatibility.ts','apps/worker/src/zcode-host-assets.ts',
    ...['zcode-managed-runtime','zcode-runtime','zcode-prepared-session','zcode-host-guard','zcode-policy','zcode-tool-session','zcode-runtime-home','zcode-startup-guard','tool-bridge','mcp-stdio','connectors']
      .map(n=>`apps/worker/src/${n}.ts`),'packages/contracts/src/index.ts']);
  for(const root of [sourceRoot,targetRoot,sourceDataRoot,targetDataRoot])await mkdir(root,{mode:0o700});
  await mkdir(join(sourceDataRoot,'data'),{mode:0o700});
  const database=new DatabaseSync(join(sourceDataRoot,'data/workbench.sqlite'));
  database.exec('CREATE TABLE objects(kind TEXT,id TEXT,body TEXT)');database.close();
  await (await import('node:fs/promises')).chmod(join(sourceDataRoot,'data/workbench.sqlite'),0o600);
  for(const root of [sourceRoot,targetRoot])for(const path of inputs) {
    await mkdir(dirname(join(root,path)),{recursive:true,mode:0o700});await writeFile(join(root,path),await readFile(join(actual,path)),{mode:0o600});
  }
  const hostDirectory='zcode-host-test',oldHost=join(sourceRoot,'.local',hostDirectory),accountRoot=join(base,'account');
  await mkdir(join(accountRoot,'isolated-profile'),{recursive:true,mode:0o700});
  await mkdir(oldHost,{recursive:true,mode:0o700});
  const assetFiles=['start-host.mjs','relay-host-client.mjs','runtime/zcode.cjs','runtime/zcode-builtin.json','packages/server/dist/entry-http.js'];
  for(const path of assetFiles) {
    await mkdir(dirname(join(oldHost,path)),{recursive:true,mode:0o700});
    await writeFile(join(oldHost,path),path==='start-host.mjs'?`const accountHostRoot=${JSON.stringify(accountRoot)};`:'synthetic runtime asset',{mode:0o600});
  }
  for(const path of ['LICENSE','NOTICE.md','THIRD-PARTY-NOTICES.md'])await writeFile(join(oldHost,path),'synthetic notice',{mode:0o600});
  await mkdir(join(oldHost,'node_modules/ws'),{recursive:true,mode:0o700});await writeFile(join(oldHost,'node_modules/ws/index.js'),'synthetic dependency',{mode:0o600});
  await writeFile(join(oldHost,'dependency-files.json'),JSON.stringify({format:1,files:[{path:'node_modules/ws/index.js',hash:sha('synthetic dependency')}]}),{mode:0o600});
  for(const path of ['host-access-token','host-workspace.json','host.log'])await writeFile(join(oldHost,path),'MUST NOT COPY',{mode:0o600});
  const manifest=deploymentSchema.parse({version:1,hostDirectory,files:[...assetFiles.map(path=>`.local/${hostDirectory}/${path}`),
    ...inputs].filter(path=>deploymentFileAllowed(path,hostDirectory)).map(path=>({path,hash:'0'.repeat(64)}))});
  manifest.files=(await fingerprintDeployment(sourceRoot,manifest)).entries;
  await writeFile(join(sourceDataRoot,'zcode-host-deployment.json'),JSON.stringify(manifest),{mode:0o600});
  return {base,sourceRoot,targetRoot,sourceDataRoot,targetDataRoot,oldHost,accountRoot,manifest,hostDirectory:'zcode-host-new'};
}
async function changeBoundary(root:string) {
  const path=join(root,'apps/worker/src/zcode-host-guard.ts');
  await writeFile(path,(await readFile(path,'utf8'))+'\nexport const changedGuard = true;\n');
}
/** Tiny public byte fixtures, not a real upstream Host or execution acceptance. */
async function preparedHost(f:Awaited<ReturnType<typeof fixture>>,root=f.targetRoot,accountRoot=f.accountRoot) {
  const hostDirectory='zcode-host-stable-1234-recovery',host=join(root,'.local',hostDirectory);
  await mkdir(host,{recursive:true,mode:0o700});
  const publicFiles=['start-host.mjs','relay-host-client.mjs','runtime/zcode.cjs','runtime/zcode-builtin.json',
    'packages/server/dist/entry-http.js','dependency-files.json','node_modules/ws/index.js','LICENSE','NOTICE.md','THIRD-PARTY-NOTICES.md'];
  for(const path of publicFiles){
    await mkdir(dirname(join(host,path)),{recursive:true,mode:0o700});
    await writeFile(join(host,path),path==='start-host.mjs'?`const accountHostRoot=${JSON.stringify(accountRoot)};`:await readFile(join(f.oldHost,path)),{mode:0o600});
  }
  const policy=await agentPolicyDependencies(root,'zcode');
  const manifest=deploymentSchema.parse({version:2,policyContract:policy.contract,policyHash:policy.policyHash,hostDirectory,
    files:[...f.manifest.files.map(file=>file.path.replace(`.local/${f.manifest.hostDirectory}/`,`.local/${hostDirectory}/`)),`.local/${hostDirectory}/dependency-files.json`]
      .map(path=>({path,hash:'0'.repeat(64)}))});
  manifest.files=(await fingerprintDeployment(root,manifest)).entries;
  const path=join(root,'.local','zcode-host-deployment.json');
  await writeFile(path,JSON.stringify(manifest),{mode:0o600});
  return {manifest,path,host,bytes:await readFile(path),fingerprint:(await fingerprintDeployment(root,manifest)).fingerprint};
}
async function publicSnapshot(root:string){
  const entries=await readdir(root,{recursive:true,withFileTypes:true});
  return Promise.all(entries.filter(entry=>entry.isFile()).map(async entry=>{
    const path=join(entry.parentPath,entry.name);return [path.slice(root.length+1),sha(await readFile(path))];
  }));
}
function saveOtherUnknown(dataRoot:string,agent:string,mode='valid') {
  const connection={id:'synthetic-connection',agent,ownerId:'synthetic-owner',deviceGrant:{approvalId:'existing-synthetic-grant'}};
  const run={id:'synthetic-run',state:'unknown',agent,connectionId:connection.id,simulated:true};
  const db=new DatabaseSync(join(dataRoot,'data/workbench.sqlite'));
  try {
    const put=db.prepare('INSERT INTO objects(kind,id,body) VALUES(?,?,?)');
    put.run('agent_connection',connection.id,JSON.stringify({...connection,...(mode==='mismatched-product'?{agent:'zcode'}:mode==='wrong-connection-id'?{id:'another-id'}:{})}));
    put.run('run',run.id,JSON.stringify({...run,...(mode==='missing-product'?{agent:undefined}:mode==='missing-connection'?{connectionId:'missing'}:mode==='running'?{state:'running'}:{})}));
    if(mode==='pending')put.run('execution_request','synthetic-request',JSON.stringify({id:'synthetic-request',state:'pending',agent,connectionId:connection.id}));
  }finally{db.close();}
  return {connection,run};
}
it.skipIf(process.platform!=='darwin')('migrates only fixed assets and publishes a new independent deployment, retaining old bytes',async()=>{
  const f=await fixture(),before=await readFile(join(f.sourceDataRoot,'zcode-host-deployment.json'));
  const result=await migrateZCodeHost(f);
  expect(result).toMatchObject({status:'migrated',profileCopied:false,executable:false,hostDirectory:'zcode-host-new'});
  if(result.status!=='migrated')throw Error('expected a migrated Host fixture');
  expect(result.assetCount).toBeGreaterThan(5);
  expect(await readFile(join(f.sourceDataRoot,'zcode-host-deployment.json'))).toEqual(before);
  const host=join(f.targetRoot,'.local',f.hostDirectory);
  for(const path of ['host-access-token','host-process.json','host-workspace.json','host.log','isolated-profile'])await expect(readFile(join(host,path))).rejects.toMatchObject({code:'ENOENT'});
  const newManifest=deploymentSchema.parse(JSON.parse(await readFile(result.deploymentFile,'utf8')));
  expect(newManifest.version).toBe(2);expect((await fingerprintDeployment(f.targetRoot,newManifest)).matches).toBe(true);
  const launcher=await readFile(join(host,'start-host.mjs'),'utf8');expect(launcher).toContain(JSON.stringify(f.targetRoot));
  await expect(migrateZCodeHost(f)).rejects.toMatchObject({code:'EEXIST'});
});
it.skipIf(process.platform!=='darwin')('rejects stale registered runtime bytes before creating a target Host',async()=>{
  const f=await fixture();await writeFile(join(f.oldHost,'relay-host-client.mjs'),'changed');
  await expect(migrateZCodeHost(f)).rejects.toThrow('旧部署已变化');
  await expect(readFile(join(f.targetDataRoot,'zcode-host-deployment.json'))).rejects.toMatchObject({code:'ENOENT'});
});
it.skipIf(process.platform!=='darwin')('returns a typed boundary preflight after exact source checks without target writes, profile reads or Host shutdown',async()=>{
  const f=await fixture();await changeBoundary(f.targetRoot);
  const before=await readdir(f.targetRoot,{recursive:true}),manifest=await readFile(join(f.sourceDataRoot,'zcode-host-deployment.json'));
  await writeFile(join(f.accountRoot,'isolated-profile','synthetic-login'),'MUST NOT READ OR COPY',{mode:0o000});
  const stop=vi.spyOn(hostStop,'stopRegisteredZCodeHost');
  const kill=vi.spyOn(process,'kill');
  const result=await migrateZCodeHost(f);
  expect(result).toMatchObject({status:'requires-rebuild',phase:'preflight',code:'builtin-boundary-rebuild-required',
    changedBoundaries:['apps/worker/src/zcode-host-guard.ts'],sourceDeploymentFingerprint:(await fingerprintDeployment(f.sourceRoot,f.manifest)).fingerprint,
    profileCopied:false,executable:false,targetWritten:false,previousHostStopped:false,
    previousHost:{state:'not-running',signalSent:false,credentialRead:false,modelCalled:false}});
  expect(stop).not.toHaveBeenCalled();expect(kill).not.toHaveBeenCalled();
  expect(await readdir(f.targetRoot,{recursive:true})).toEqual(before);
  expect(await readdir(f.targetDataRoot)).toEqual([]);
  expect(await readFile(join(f.sourceDataRoot,'zcode-host-deployment.json'))).toEqual(manifest);
  expect(await readFile(join(f.oldHost,'start-host.mjs'),'utf8')).toContain(JSON.stringify(f.accountRoot));
});
it.skipIf(process.platform!=='darwin').each(['codex','hermes','qoder-cn'])('the real read-only boundary path leaves an exactly identified %s unknown run unchanged without granting or retrying work',async agent=>{
  const f=await fixture();await changeBoundary(f.targetRoot);
  const saved=saveOtherUnknown(f.sourceDataRoot,agent),database=join(f.sourceDataRoot,'data/workbench.sqlite'),before=await readFile(database);
  const stop=vi.spyOn(hostStop,'stopRegisteredZCodeHost'),kill=vi.spyOn(process,'kill');
  const result=await migrateZCodeHost(f);
  expect(result).toMatchObject({status:'requires-rebuild',targetWritten:false,previousHostStopped:false,executable:false,
    previousHost:{state:'not-running',signalSent:false,credentialRead:false,modelCalled:false}});
  expect(stop).not.toHaveBeenCalled();expect(kill).not.toHaveBeenCalled();
  expect(await readFile(database)).toEqual(before);
  const db=new DatabaseSync(database,{readOnly:true});
  try {
    const rows=db.prepare('SELECT kind,body FROM objects ORDER BY kind').all() as {kind:string;body:string}[];
    expect(rows.map(row=>({kind:row.kind,value:JSON.parse(row.body)}))).toEqual([
      {kind:'agent_connection',value:saved.connection},{kind:'run',value:saved.run},
    ]);
  }finally{db.close();}
  await expect(readdir(join(f.targetRoot,'.local'))).rejects.toMatchObject({code:'ENOENT'});
  expect(await readdir(f.targetDataRoot)).toEqual([]);
});
it.skipIf(process.platform!=='darwin').each(['zcode','model-api','missing-product','missing-connection','mismatched-product','wrong-connection-id','running','pending','server-lock'] as const)('the real read-only boundary path still refuses %s activity or ambiguous identity',async mode=>{
  const f=await fixture();await changeBoundary(f.targetRoot);
  saveOtherUnknown(f.sourceDataRoot,['zcode','model-api'].includes(mode)?mode:'codex',mode);
  if(mode==='server-lock')await writeFile(join(f.sourceDataRoot,'server.lock'),'{"pid":999999}',{mode:0o600});
  const database=join(f.sourceDataRoot,'data/workbench.sqlite'),before=await readFile(database);
  const stop=vi.spyOn(hostStop,'stopRegisteredZCodeHost'),kill=vi.spyOn(process,'kill');
  await expect(migrateZCodeHost(f)).rejects.toThrow(mode==='server-lock'?'正常停止旧工作台':'阻止旧 Host 维护');
  expect(stop).not.toHaveBeenCalled();expect(kill).not.toHaveBeenCalled();
  expect(await readFile(database)).toEqual(before);
  await expect(readdir(join(f.targetRoot,'.local'))).rejects.toMatchObject({code:'ENOENT'});
  expect(await readdir(f.targetDataRoot)).toEqual([]);
});
it.skipIf(process.platform!=='darwin').each(['codex','hermes','qoder-cn'])('actual Host migration remains globally strict when a %s unknown run exists',async agent=>{
  const f=await fixture();saveOtherUnknown(f.sourceDataRoot,agent);
  const database=join(f.sourceDataRoot,'data/workbench.sqlite'),before=await readFile(database);
  const stop=vi.spyOn(hostStop,'stopRegisteredZCodeHost'),kill=vi.spyOn(process,'kill');
  await expect(migrateZCodeHost(f)).rejects.toThrow('阻止旧 Host 维护');
  expect(stop).not.toHaveBeenCalled();expect(kill).not.toHaveBeenCalled();
  expect(await readFile(database)).toEqual(before);
  await expect(hostStop.stopRegisteredZCodeHost({sourceRoot:f.sourceRoot,dataRoot:f.sourceDataRoot})).rejects.toThrow('阻止旧 Host 维护');
  expect(kill).not.toHaveBeenCalled();
  await expect(readdir(join(f.targetRoot,'.local'))).rejects.toMatchObject({code:'ENOENT'});
  expect(await readdir(f.targetDataRoot)).toEqual([]);
});
it.skipIf(process.platform!=='darwin').each(['stale-asset','dependency-inventory','private-profile','process-metadata'] as const)('a boundary incompatibility never downgrades a %s safety error',async mode=>{
  const f=await fixture();await changeBoundary(f.targetRoot);
  if(mode==='stale-asset')await writeFile(join(f.oldHost,'relay-host-client.mjs'),'changed');
  else if(mode==='dependency-inventory')await writeFile(join(f.oldHost,'node_modules/ws/index.js'),'changed');
  else if(mode==='private-profile')await chmod(join(f.accountRoot,'isolated-profile'),0o755);
  else await writeFile(join(f.oldHost,'host-process.json'),'{"pid":0,"port":4329}',{mode:0o600});
  const stop=vi.spyOn(hostStop,'stopRegisteredZCodeHost'),kill=vi.spyOn(process,'kill');
  await expect(migrateZCodeHost(f)).rejects.toThrow();
  expect(stop).not.toHaveBeenCalled();expect(kill).not.toHaveBeenCalled();
  await expect(readdir(join(f.targetRoot,'.local'))).rejects.toMatchObject({code:'ENOENT'});
  expect(await readdir(f.targetDataRoot)).toEqual([]);
});
it.skipIf(process.platform!=='darwin')('an unknown Host process fails the boundary preflight instead of skipping process ownership checks',async()=>{
  const f=await fixture();await changeBoundary(f.targetRoot);
  const inspected=vi.spyOn(hostStop,'inspectRegisteredZCodeHost').mockRejectedValue(Error('4329 存在未登记进程；未停止'));
  const stop=vi.spyOn(hostStop,'stopRegisteredZCodeHost');
  await expect(migrateZCodeHost(f)).rejects.toThrow('存在未登记进程');
  expect(inspected).toHaveBeenCalledOnce();expect(stop).not.toHaveBeenCalled();
  await expect(readdir(join(f.targetRoot,'.local'))).rejects.toMatchObject({code:'ENOENT'});
  expect(await readdir(f.targetDataRoot)).toEqual([]);
});
it.skipIf(process.platform!=='darwin').each(['partial-host','registered-target'] as const)('a boundary incompatibility never promotes an existing %s as a clean preflight',async mode=>{
  const f=await fixture();await changeBoundary(f.targetRoot);
  const path=mode==='partial-host'?join(f.targetRoot,'.local',f.hostDirectory,'relay-host-client.mjs'):join(f.targetDataRoot,'zcode-host-deployment.json');
  await mkdir(dirname(path),{recursive:true,mode:0o700});await writeFile(path,'prior unpublished bytes',{mode:0o600});
  const before=await readFile(path),stop=vi.spyOn(hostStop,'stopRegisteredZCodeHost');
  await expect(migrateZCodeHost({...f,resume:true})).rejects.toThrow('不能作为未写入预检继续');
  expect(stop).not.toHaveBeenCalled();expect(await readFile(path)).toEqual(before);
});
it.skipIf(process.platform!=='darwin')('refuses ambiguous saved Host process metadata instead of stopping an arbitrary process',async()=>{
  const f=await fixture();await writeFile(join(f.oldHost,'host-process.json'),'MUST NOT COPY',{mode:0o600});
  const before=await readFile(join(f.sourceDataRoot,'zcode-host-deployment.json'));
  await expect(migrateZCodeHost(f)).rejects.toThrow('进程登记无效');
  expect(await readFile(join(f.sourceDataRoot,'zcode-host-deployment.json'))).toEqual(before);
  await expect(readFile(join(f.targetDataRoot,'zcode-host-deployment.json'))).rejects.toMatchObject({code:'ENOENT'});
});
it.skipIf(process.platform!=='darwin')('explicitly resumes a known unpublished candidate while preserving copied bytes and rejecting a completed one',async()=>{
  const f=await fixture();await writeFile(join(f.oldHost,'host-process.json'),'invalid metadata',{mode:0o600});
  await expect(migrateZCodeHost(f)).rejects.toThrow('进程登记无效');
  const copied=join(f.targetRoot,'.local',f.hostDirectory,'relay-host-client.mjs'),before=await readFile(copied);
  // Resolve only this synthetic metadata obstruction; no real processes exist.
  await rm(join(f.oldHost,'host-process.json'));
  const result=await migrateZCodeHost({...f,resume:true});
  if(result.status!=='migrated')throw Error('expected a migrated Host fixture');
  expect(result.previousHostStop).toMatchObject({state:'not-running',signalSent:false});
  expect(await readFile(copied)).toEqual(before);
  await expect(migrateZCodeHost({...f,resume:true})).rejects.toThrow('先查看原结果');
});
it.skipIf(process.platform!=='darwin').each(['host-startup.json','host-startup.lock'])('refuses resuming an unpublished target with an existing %s startup fence',async name=>{
 const f=await fixture();await writeFile(join(f.oldHost,'host-process.json'),'invalid metadata',{mode:0o600});
 await expect(migrateZCodeHost(f)).rejects.toThrow('进程登记无效');
 const path=join(f.targetRoot,'.local',f.hostDirectory,name);await writeFile(path,'PRESERVE STARTUP FENCE',{mode:0o600});await rm(join(f.oldHost,'host-process.json'));
 await expect(migrateZCodeHost({...f,resume:true})).rejects.toThrow('先查看原结果');expect(await readFile(path,'utf8')).toBe('PRESERVE STARTUP FENCE');
});
it.skipIf(process.platform!=='darwin')('inspects a sealed target without changing either tree or crossing the maintenance-stop gate',async()=>{
  const f=await fixture(),target=await preparedHost(f);
  // A classic transaction owns this directory fence; metadata inspection must
  // not parse it as an idle/stop authorization or open the business database.
  await mkdir(join(f.sourceDataRoot,'server.lock'),{mode:0o700});
  await writeFile(join(f.accountRoot,'isolated-profile','synthetic-login'),'MUST NOT READ',{mode:0o000});
  const before=await Promise.all([publicSnapshot(f.sourceRoot),publicSnapshot(f.targetRoot),publicSnapshot(f.sourceDataRoot),publicSnapshot(f.targetDataRoot)]);
  const idle=vi.spyOn(hostStop,'assertZCodeHostMaintenanceIdle'),inspect=vi.spyOn(hostStop,'inspectRegisteredZCodeHost'),stop=vi.spyOn(hostStop,'stopRegisteredZCodeHost'),kill=vi.spyOn(process,'kill');
  const result=await inspectZCodePreparedTargetContinuity(f);
  expect(result).toMatchObject({status:'prepared-target',sourcePrepared:false,targetPrepared:true,hostDirectory:target.manifest.hostDirectory,
    targetDeploymentFingerprint:target.fingerprint,sourceDeploymentFingerprint:(await fingerprintDeployment(f.sourceRoot,f.manifest)).fingerprint,
    accountReference:'matched',targetWritten:false,profileCopied:false,previousHostStopped:false,executable:false,requiresCheck:true});
  expect(idle).not.toHaveBeenCalled();expect(inspect).not.toHaveBeenCalled();expect(stop).not.toHaveBeenCalled();expect(kill).not.toHaveBeenCalled();
  expect(await Promise.all([publicSnapshot(f.sourceRoot),publicSnapshot(f.targetRoot),publicSnapshot(f.sourceDataRoot),publicSnapshot(f.targetDataRoot)])).toEqual(before);
  // Older callers cannot accidentally append a replacement Host to a sealed source.
  expect(await migrateZCodeHost(f)).toEqual(result);
  expect(await publicSnapshot(f.targetRoot)).toEqual(before[1]);
});
it.skipIf(process.platform!=='darwin')('keeps a truly absent old Host distinct from verified account continuity',async()=>{
  const f=await fixture(),target=await preparedHost(f);await rm(join(f.sourceDataRoot,'zcode-host-deployment.json'));
  const result=await inspectZCodePreparedTargetContinuity(f);
  expect(result).toMatchObject({status:'prepared-target',accountReference:'source-unavailable',targetDeploymentFingerprint:target.fingerprint,requiresCheck:true,executable:false});
  expect(result.sourcePrepared).toBeUndefined();expect(result.sourceDeploymentFingerprint).toBeUndefined();
  expect(await readdir(f.targetDataRoot)).toEqual([]);
});
it.skipIf(process.platform!=='darwin')('requires a sealed prepared target and never falls back to writing when its manifest is absent or damaged',async()=>{
  const f=await fixture();await expect(inspectZCodePreparedTargetContinuity(f)).rejects.toThrow('缺少已封存');
  const target=await preparedHost(f);await writeFile(target.path,'{bad json');
  const before=await publicSnapshot(f.targetRoot);
  await expect(migrateZCodeHost(f)).rejects.toThrow();expect(await publicSnapshot(f.targetRoot)).toEqual(before);expect(await readdir(f.targetDataRoot)).toEqual([]);
});
it.skipIf(process.platform!=='darwin').each(['malformed','different'] as const)('never ignores an existing %s target primary registration',async mode=>{
  const f=await fixture(),target=await preparedHost(f);
  await writeFile(join(f.targetDataRoot,'zcode-host-deployment.json'),mode==='malformed'?'{invalid':JSON.stringify(f.manifest),{mode:0o600});
  const before=await publicSnapshot(f.targetDataRoot);
  await expect(inspectZCodePreparedTargetContinuity(f)).rejects.toThrow();
  expect(await publicSnapshot(f.targetDataRoot)).toEqual(before);expect(await readFile(target.path)).toEqual(target.bytes);
});
it.skipIf(process.platform!=='darwin')('accepts an identical existing target primary without overwriting it or transferring acceptance',async()=>{
  const f=await fixture(),target=await preparedHost(f),path=join(f.targetDataRoot,'zcode-host-deployment.json');
  await writeFile(path,target.bytes,{mode:0o600});
  expect(await inspectZCodePreparedTargetContinuity(f)).toMatchObject({status:'prepared-target',accountReference:'matched',executable:false});
  expect(await readFile(path)).toEqual(target.bytes);
});
it.skipIf(process.platform!=='darwin')('rejects a sealed Host pointing to a different private account directory',async()=>{
  const f=await fixture(),other=join(f.base,'another-account');await mkdir(join(other,'isolated-profile'),{recursive:true,mode:0o700});
  await preparedHost(f,f.targetRoot,other);
  const stop=vi.spyOn(hostStop,'stopRegisteredZCodeHost');
  await expect(inspectZCodePreparedTargetContinuity(f)).rejects.toThrow('隔离账号引用与原部署不一致');expect(stop).not.toHaveBeenCalled();expect(await readdir(f.targetDataRoot)).toEqual([]);
});
it.skipIf(process.platform!=='darwin')('uses the exact source-only prepared registration without legacy aliases',async()=>{
  const f=await fixture();await preparedHost(f);const source=await preparedHost(f,f.sourceRoot);
  await rm(join(f.sourceDataRoot,'zcode-host-deployment.json'));
  expect(await inspectZCodePreparedTargetContinuity(f)).toMatchObject({sourcePrepared:true,sourceDeploymentFingerprint:source.fingerprint,accountReference:'matched'});
  await writeFile(join(f.sourceDataRoot,'zcode-host-deployment.json'),'{malformed',{mode:0o600});
  await expect(inspectZCodePreparedTargetContinuity(f)).rejects.toThrow();
});
it.skipIf(process.platform!=='darwin')('honors a valid source primary over a different source-only prepared manifest',async()=>{
  const f=await fixture();await preparedHost(f);await preparedHost(f,f.sourceRoot);
  expect(await inspectZCodePreparedTargetContinuity(f)).toMatchObject({sourcePrepared:false,sourceDeploymentFingerprint:(await fingerprintDeployment(f.sourceRoot,f.manifest)).fingerprint});
});
it.skipIf(process.platform!=='darwin')('legacy target migration discovers an exact prepared source without creating a source data registration',async()=>{
  const f=await fixture(),source=await preparedHost(f,f.sourceRoot);await rm(join(f.sourceDataRoot,'zcode-host-deployment.json'));
  const result=await migrateZCodeHost(f);
  expect(result).toMatchObject({status:'migrated',sourcePrepared:true,sourceDeploymentFingerprint:source.fingerprint,profileCopied:false,executable:false});
  await expect(readFile(join(f.sourceDataRoot,'zcode-host-deployment.json'))).rejects.toMatchObject({code:'ENOENT'});
  expect(await readFile(source.path)).toEqual(source.bytes);
});
it.skipIf(process.platform!=='darwin').each(['new-primary','replaced-source','changed-target','replaced-profile'] as const)('rejects %s during guarded read-only discovery',async mode=>{
  const f=await fixture(),target=await preparedHost(f),source=await preparedHost(f,f.sourceRoot);
  await rm(join(f.sourceDataRoot,'zcode-host-deployment.json'));
  const original=deployments.readZCodeDeploymentRegistration;let sourceReads=0;
  vi.spyOn(deployments,'readZCodeDeploymentRegistration').mockImplementation(async(root,data)=>{
    const result=await original(root,data);
    if(root===f.sourceRoot&&++sourceReads===1){
      if(mode==='new-primary')await writeFile(join(data,'zcode-host-deployment.json'),source.bytes,{mode:0o600});
      else if(mode==='replaced-source'){await rename(source.path,source.path+'.original');await writeFile(source.path,source.bytes,{mode:0o600});}
      else if(mode==='changed-target')await writeFile(join(target.host,'relay-host-client.mjs'),'changed public bytes');
      else {const path=join(f.accountRoot,'isolated-profile');await rename(path,path+'.original');await mkdir(path,{mode:0o700});}
    }
    return result;
  });
  await expect(inspectZCodePreparedTargetContinuity(f)).rejects.toThrow();expect(await readdir(f.targetDataRoot)).toEqual([]);
});
it.skipIf(process.platform!=='darwin')('rejects a disappearing primary instead of treating the available source manifest as continuity',async()=>{
  const f=await fixture();await preparedHost(f);await preparedHost(f,f.sourceRoot);
  const original=deployments.readZCodeDeploymentRegistration;
  vi.spyOn(deployments,'readZCodeDeploymentRegistration').mockImplementation(async(root,data)=>{
    if(root===f.sourceRoot)await rm(join(data,'zcode-host-deployment.json'));
    return original(root,data);
  });
  await expect(inspectZCodePreparedTargetContinuity(f)).rejects.toThrow('登记来源在读取期间发生变化');expect(await readdir(f.targetDataRoot)).toEqual([]);
});
