import { afterEach, expect, it, vi } from 'vitest';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile, symlink } from 'node:fs/promises';
import fsPromises from 'node:fs/promises';
import { lstatSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import childProcesses from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import { ConnectControlError, adoptionStatus, recoverAdoption, prepare as nativePrepare, start as nativeStart, status as nativeStatus, connect as nativeConnect, type ControlFrame } from '../scripts/distribution/control.mjs';
import { contractControl, contractLifecycle, contractReleaseTarget, nativeDistributionSupported } from './distribution-contract-fixture.js';
const {prepare, start, status, activeTuple, connect} = contractControl;
const {activateDistribution} = contractLifecycle;
import { releaseSourceHash, sha256, preparedDependencyBinding, type ReleaseManifest, type ReleaseFile, type ReleaseTarget } from '../scripts/distribution/manifest.mjs';
import {createWebArtifact,webArtifactBytes} from '../scripts/distribution/web-artifact.mjs';
import { runtimePins, runtimeExecutableHashes } from '../scripts/distribution/runtime-pins.mjs';
import { nativeDeviceConnectFrameSchema } from '../packages/contracts/src/connection-onboarding.js';
import { deviceConnectFinishAttemptFilename } from '../apps/worker/src/device-onboarding.js';

const roots: string[] = [];
// Repeated real NTFS audits invoke system PowerShell; bound only the synthetic
// integration test, leaving production startup/preflight limits unchanged.
const repeatedAclTestTimeout=process.platform==='win32'?90_000:20_000;
// These two multi-operation Linux contract fixtures repeatedly hash the real
// fixed Node (>100 MiB). Allow their measured total workload; keep each original
// startup/stop/preflight deadline and all permission/identity assertions intact.
const longWorkflowTestTimeout=process.platform==='linux'?60_000:repeatedAclTestTimeout;
afterEach(async () => { vi.unstubAllEnvs(); vi.restoreAllMocks(); syncBuiltinESMExports(); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function fixture() {
  const parent = resolve('.local/social-validation-20261010/native-trial-profile/control-fixtures');
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(realpathSync(parent), 'tongzhou-control-')); roots.push(root); await chmod(root, 0o700); return root;
}
async function file(path: string, body: string | Buffer, mode = 0o600) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 }); await writeFile(path, body, { mode }); await chmod(path, mode);
}
async function prepared(root: string, id = 'synthetic', nativeBody?: string,
  options: {localSessionContract?: string | false; mainBody?: string} = {}) {
  const directory = join(root, 'releases', id), target = contractReleaseTarget;
  const lifecycle = `import { distributionStatus } from ${JSON.stringify(pathToFileURL(resolve('scripts/distribution/lifecycle.ts')).href)};
import {contractLifecycle} from ${JSON.stringify(pathToFileURL(resolve('tests/distribution-contract-fixture.ts')).href)};
const {activateDistribution,rollbackDistribution}=contractLifecycle;
const [command,...args]=process.argv.slice(2), fields=new Map();for(let n=0;n<args.length;n+=2)fields.set(args[n],args[n+1]);
const root=fields.get('--root');
console.log(JSON.stringify(command==='status'?await distributionStatus(root):command==='activate'?await activateDistribution(root,fields.get('--release'),fields.get('--legacy-data')):await rollbackDistribution(root,fields.get('--activation'))));\n`;
  const entries = [
    { path: 'source/package.json', body: '{"type":"module"}', mode: 0o644 },
    { path: 'source/tsconfig.json', body: '{"compilerOptions":{"target":"ES2022","module":"ESNext"}}', mode: 0o644 },
    { path: 'source/apps/web/package.json', body: '{"type":"module"}', mode: 0o644 },
    { path: 'source/apps/web/vite.config.ts', body: 'export default {synthetic:true};\n', mode: 0o644 },
    { path: 'source/apps/server/src/main.ts', body: options.mainBody ?? `import ${JSON.stringify(pathToFileURL(resolve('apps/server/src/main.ts')).href)};\n`, mode: 0o644 },
    { path: 'source/apps/worker/src/device-private-storage.ts', body: `export * from ${JSON.stringify(pathToFileURL(resolve('apps/worker/src/device-private-storage.ts')).href)};\n`, mode: 0o644 },
    { path: 'source/scripts/distribution/lifecycle.ts', body: lifecycle, mode: 0o644 },
    { path: 'source/scripts/distribution/preflight.ts', body: `import { preflightDistributionData } from ${JSON.stringify(pathToFileURL(resolve('scripts/distribution/preflight.ts')).href)};\nconsole.log(JSON.stringify(await preflightDistributionData(process.argv[3])));\n`, mode: 0o644 },
    { path: 'source/scripts/device-connect-native.ts', body: nativeBody ?? `import {runNativeDeviceConnect} from ${JSON.stringify(pathToFileURL(resolve('scripts/device-connect-native.ts')).href)};
const [command,...args]=process.argv.slice(2),fields=new Map();for(let at=0;at<args.length;at+=2)fields.set(args[at],args[at+1]);
const installation=JSON.parse(process.env.RELAY_PREPARED_CONNECT_INSTALLATION);
const result=await runNativeDeviceConnect(command,process.env.RELAY_DEVICE_DATA_DIR,fields.get('--ticket'),{legacyDirectories:JSON.parse(process.env.RELAY_DEVICE_LEGACY_DIRS),installation,
expectedContext:fields.has('--expected-context')?JSON.parse(fields.get('--expected-context')):undefined,
platform:installation.target.split('-')[0],arch:installation.target.split('-')[1]});
console.log(JSON.stringify(result));process.exitCode=result.exitCode;\n`, mode: 0o644 },
    { path: '打开同舟.command', body: '#!/bin/sh\n# synthetic control test\n', mode: 0o755 },
  ];
  if(options.localSessionContract!==false)entries.push({path:'source/scripts/distribution/local-session-contract.json',
    body:options.localSessionContract ?? await readFile(resolve('scripts/distribution/local-session-contract.json'),'utf8'),mode:0o644});
  const files: ReleaseFile[] = [];
  for (const entry of entries) {
    const bytes = Buffer.from(entry.body); await file(join(directory, entry.path), bytes, entry.mode);
    files.push({ path: entry.path, size: bytes.length, sha256: sha256(bytes), mode: entry.mode });
  }
  const manifest = { format: 'tongzhou-platform-release', schemaVersion: 1, releaseId: id, version: '0.2.0-preview.1', target,
    node: runtimePins[target], sourceHash: releaseSourceHash(files), createdAt: new Date().toISOString(), entrypoint: '打开同舟.command', files };
  await file(join(directory, 'release-manifest.json'), JSON.stringify(manifest), 0o644);
  await dependencies(directory);
  const index = Buffer.from('<main>synthetic control test only</main>');
  await file(join(directory, 'source/apps/web/dist/index.html'), index, 0o644);
  await file(join(directory, 'prepared.json'), JSON.stringify({ format: 'tongzhou-prepared-release', schemaVersion: 2, releaseId: id,
    sourceHash: manifest.sourceHash, target, nodeVersion: '24.16.0', dependencies: await preparedDependencyBinding(directory,manifest as ReleaseManifest), runtime: {version:manifest.node.version,target,sha256:runtimeExecutableHashes[target],archiveHash:manifest.node.sha256}, builtFiles: [{ path: 'source/apps/web/dist/index.html', size: index.length, sha256: sha256(index) }] }), 0o644);
  return (await activateDistribution(root, id)).current;
}
async function dependencies(directory: string) {
  await file(join(directory, 'source/node_modules/tsx/dist/cli.mjs'), `import ${JSON.stringify(pathToFileURL(resolve('node_modules/tsx/dist/cli.mjs')).href)};\n`, 0o644);
  await file(join(directory, 'source/node_modules/tsx/dist/loader.mjs'), `export * from ${JSON.stringify(pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href)};\n`, 0o644);
}
async function attachmentPackage(root: string, includeCheck = true) {
  const current = await prepared(root, 'attachments'), bundle = dirname(current.sourceDirectory);
  for (const path of ['source/node_modules', 'source/apps/web/dist', 'prepared.json']) await rm(join(bundle, path), { recursive: true, force: true });
  const manifestPath = join(bundle, 'release-manifest.json'), manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as ReleaseManifest;
  const packageBody = Buffer.from(JSON.stringify({ type: 'module', dependencies: { sharp: '0.35.5', '@fastify/multipart': '10.1.2' } }));
  await file(join(bundle, 'source/package.json'), packageBody, 0o644);
  Object.assign(manifest.files.find(entry => entry.path === 'source/package.json')!, { size: packageBody.length, sha256: sha256(packageBody) });
  if (includeCheck) {
    const path = 'source/scripts/distribution/native-dependency-check.mjs', bytes = await readFile(resolve('scripts/distribution/native-dependency-check.mjs'));
    await file(join(bundle, path), bytes, 0o644); manifest.files.push({ path, size: bytes.length, sha256: sha256(bytes), mode: 0o644 });
  }
  manifest.files.sort((a, b) => a.path.localeCompare(b.path)); manifest.sourceHash = releaseSourceHash(manifest.files);
  await file(manifestPath, JSON.stringify(manifest), 0o644); return bundle;
}
async function prebuiltPackage(root:string) {
  const current=await prepared(root,'prebuilt'),bundle=dirname(current.sourceDirectory);
  for(const path of ['source/node_modules','source/apps/web/dist','prepared.json'])await rm(join(bundle,path),{recursive:true,force:true});
  const manifestPath=join(bundle,'release-manifest.json'),manifest=JSON.parse(await readFile(manifestPath,'utf8')) as ReleaseManifest;
  const path='source/scripts/distribution/web-artifact-contract.json',contract=Buffer.from('{"format":"tongzhou-web-artifact-contract","schemaVersion":1,"required":true}\n');
  await file(join(bundle,path),contract,0o644);manifest.files.push({path,size:contract.length,sha256:sha256(contract),mode:0o644});
  manifest.sourceHash=releaseSourceHash(manifest.files);
  const web=[{path:'index.html',bytes:Buffer.from('<main>PUBLISHER FIXED WEB</main>')},{path:'assets/entry.js',bytes:Buffer.from('globalThis.SYNTHETIC_PUBLISHER_WEB=true;')}];
  const descriptor=webArtifactBytes(createWebArtifact(manifest.sourceHash,web.map(entry=>({path:entry.path,size:entry.bytes.length,sha256:sha256(entry.bytes)}))));
  for(const entry of [{path:'prebuilt-web.json',bytes:descriptor},...web.map(entry=>({...entry,path:`prebuilt-web/${entry.path}`}))]) {
    await file(join(bundle,entry.path),entry.bytes,0o644);manifest.files.push({path:entry.path,size:entry.bytes.length,sha256:sha256(entry.bytes),mode:0o644});
  }
  manifest.releaseId=`prebuilt-w${sha256(descriptor).slice(0,12)}`;manifest.files.sort((a,b)=>a.path.localeCompare(b.path));
  await file(manifestPath,JSON.stringify(manifest),0o644);return {bundle,manifest};
}
async function syntheticDependenciesOnly(_runtime:string,args:string[],cwd:string,env:NodeJS.ProcessEnv,_limit?:number) {
  expect(env.TSX_TSCONFIG_PATH).toBe(join(cwd,'tsconfig.json'));
  if(!args.includes('ci'))throw Error('SYNTHETIC_LOCAL_BUILD_MUST_NOT_RUN');
  await dependencies(dirname(cwd));return 'synthetic dependency preparation only';
}
async function port() {
  const server = createTcpServer(); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const number = (server.address() as { port: number }).port; await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); return number;
}
const deadline = <T>(promise: Promise<T>, ms = process.platform==='win32'?45_000:12_000): Promise<T> => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(Error('synthetic supervisor test timeout')), ms);
  promise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
});
async function managed(root: string, chosenPort: number) {
  const input = new PassThrough(), frames: ControlFrame[] = [];
  let resolveReady!: (frame: ControlFrame) => void;
  const ready = new Promise<ControlFrame>(resolve => { resolveReady = resolve; });
  const done = start(root, process.execPath, {
    port: chosenPort, input, onFrame: frame => { frames.push(frame); if (frame.state === 'ready') resolveReady(frame); },
    serverEnvironment: { RELAY_TEST_MODE: '1', RELAY_TEST_BOOTSTRAP_TOKEN: 'synthetic-control-bootstrap-token-for-tests', RELAY_WEB_ROOT: join(root, 'releases/synthetic/source/apps/web/dist') },
  });
  // Attach a handler immediately; failures before ready must not be unhandled.
  const started = deadline(Promise.race([ready, done.then(() => { throw Error('server stopped before synthetic ready'); })]));
  return { input, frames, done, started };
}

it.skipIf(process.platform!=='darwin')('recovery rejects a self-consistent prepared program that differs from the original intent before spawning installed code',async()=>{
  const root=await fixture(),current=await prepared(root),operationId=randomUUID(),at=new Date().toISOString();
  const pointer=await readFile(join(root,'current.json'));
  // Synthetic persisted journal: source identity checks belong to the lifecycle;
  // this dispatcher must reject the mismatching candidate before loading it.
  const intent={format:'tongzhou-stable-service-adoption',schemaVersion:1,operationId,phase:'failed',projectRoot:join(root,'old-project'),targetRoot:root,
    selectorHash:'a'.repeat(64),sourceHash:'b'.repeat(64),sourceRef:'c'.repeat(40),dependencyHash:'d'.repeat(64),
    sourceDirectory:join(root,'old-project/source'),dataDirectory:join(root,'old-project/data'),sourceMachineBindingHash:'e'.repeat(64),targetMachineBindingHash:'f'.repeat(64),
    ownerUid:process.getuid!(),expectedTargetActivationId:current.activationId,expectedTargetPointerHash:sha256(pointer),
    releaseId:current.releaseId,candidateSourceHash:'0'.repeat(64),candidatePreparedHash:current.preparedHash,candidateRuntimeHash:current.runtimeHash,
    activationId:randomUUID(),sourceBackupId:null,targetBackupId:null,failedPhase:'source-guarded',createdAt:at,updatedAt:at};
  await file(join(root,'adoptions',operationId,'intent.json'),JSON.stringify(intent));
  await file(join(root,'stable-service-adoption.json'),JSON.stringify({format:'tongzhou-stable-service-adoption-pointer',schemaVersion:1,operationId}));
  const operation=await adoptionStatus(root,process.execPath);expect(operation.state).toBe('failed');
  if(operation.state==='none')throw Error('Synthetic journal missing');
  const spawned=vi.spyOn(childProcesses,'spawn');syncBuiltinESMExports();
  await expect(recoverAdoption(root,process.execPath,{operationId,expectedIntentHash:operation.intentHash,decision:'finish'})).rejects.toThrow('接续候选程序已变化');
  expect(spawned).not.toHaveBeenCalled();expect(await readFile(join(root,'current.json'))).toEqual(pointer);
});

it('starts the actual Mock main on a validated optional loopback port and normal stop checkpoints data and removes server.lock', async () => {
  const root = await fixture(), current = await prepared(root), chosenPort = await port();
  expect(chosenPort).toBeGreaterThanOrEqual(1024); expect(chosenPort).toBeLessThanOrEqual(65535);
  const supervisor = await managed(root, chosenPort);
  try {
    const ready = await supervisor.started;
    expect(ready.url).toBe(`http://127.0.0.1:${chosenPort}`);
    expect(ready.bootstrapToken).toBe('synthetic-control-bootstrap-token-for-tests');
    expect((await readFile(join(current.dataDirectory, 'server.lock'), 'utf8'))).toContain('pid');
    const response = await fetch(`${ready.url}/api/bootstrap-status`);
    expect(response.status).toBe(200); expect(await response.json()).toEqual({ needed: true });
    const initialized=await fetch(`${ready.url}/api/bootstrap`,{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({token:ready.bootstrapToken,username:'synthetic-trial-owner',password:'synthetic-trial-test-password-123'})});
    expect(initialized.status).toBe(200);
    expect(initialized.headers.get('set-cookie')).toMatch(new RegExp(`^relay_session_${chosenPort}=`));
    expect(supervisor.frames.filter(frame => frame.state !== 'ready').every(frame => !frame.bootstrapToken)).toBe(true);
    supervisor.input.write('stop\n'); await deadline(supervisor.done);
    await expect(readFile(join(current.dataDirectory, 'server.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(join(root, 'lifecycle.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(supervisor.frames.map(frame => frame.state)).toEqual(expect.arrayContaining(['ready', 'stopping', 'stopped']));
    const db = new DatabaseSync(join(current.dataDirectory, 'data/workbench.sqlite'), { readOnly: true });
    try { expect(db.prepare("SELECT count(*) AS total FROM objects WHERE kind='run'").get()).toEqual({ total: 0 }); } finally { db.close(); }
  } finally { supervisor.input.end('stop\n'); await deadline(supervisor.done); }
});

it('an independent trial never imports daily data or takes the daily port, and keeps its marker private',async()=>{
  const root=await fixture(),current=await prepared(root),marker=join(root,'independent-trial.json');
  const downloaded=await fixture(),offered=await prepared(downloaded),bundle=dirname(offered.sourceDirectory);
  for(const path of ['source/node_modules','source/apps/web/dist','prepared.json'])await rm(join(bundle,path),{recursive:true,force:true});
  await file(marker,JSON.stringify({format:'tongzhou-independent-trial',schemaVersion:1,port:4382}));
  const pointer=await readFile(join(root,'current.json'),'utf8'),hash=sha256(await readFile(join(current.dataDirectory,'data/workbench.sqlite')));
  await expect(prepare(bundle,root,process.execPath,join(root,'never-imported-daily-data'),{onFrame:()=>{}})).rejects.toThrow('不导入日常账号');
  await expect(start(root,process.execPath,{port:4317,input:new PassThrough(),onFrame:()=>{}})).rejects.toThrow('不占用日常4317');
  expect(await readFile(join(root,'current.json'),'utf8')).toBe(pointer);expect(sha256(await readFile(join(current.dataDirectory,'data/workbench.sqlite')))).toBe(hash);
  await expect(readFile(join(root,'lifecycle.lock'))).rejects.toMatchObject({code:'ENOENT'});
  await expect(readFile(join(root,'preparation.lock'))).rejects.toMatchObject({code:'ENOENT'});
  await file(marker,JSON.stringify({format:'tongzhou-independent-trial',schemaVersion:1,port:4382,copyAccounts:true}));
  await expect(start(root,process.execPath,{port:4382,input:new PassThrough(),onFrame:()=>{}})).rejects.toThrow('独立试用记录无效');
});

it('independent native status gets only its own device storage and cannot discover daily legacy identities',async()=>{
  const root=await fixture();
  await prepared(root,'synthetic',`import {mkdirSync,writeFileSync} from 'node:fs';import {join} from 'node:path';
mkdirSync(process.env.RELAY_DEVICE_DATA_DIR,{recursive:true,mode:0o700});
writeFileSync(join(process.env.RELAY_DEVICE_DATA_DIR,'synthetic-isolation.json'),JSON.stringify({storage:process.env.RELAY_DEVICE_DATA_DIR,isolated:process.env.RELAY_PREPARED_CONNECT_ISOLATED,legacy:JSON.parse(process.env.RELAY_DEVICE_LEGACY_DIRS)}),{mode:0o600});
console.log(JSON.stringify({state:'connect',stage:'not_joined',message:'尚未接入',exitCode:0}));\n`);
  await file(join(root,'independent-trial.json'),JSON.stringify({format:'tongzhou-independent-trial',schemaVersion:1,port:4382}));
  expect(await connect(root,process.execPath,'connect-status',{onFrame:()=>{}})).toMatchObject({stage:'not_joined'});
  expect(JSON.parse(await readFile(join(root,'executor/synthetic-isolation.json'),'utf8'))).toEqual({storage:join(root,'executor'),isolated:'1',legacy:[]});
  await expect(readFile(join(root,'executor/executor-device/device-identity.json'))).rejects.toMatchObject({code:'ENOENT'});
});

it('a marked trial starts its actual Mock service on4382 with empty accounts and a separate cookie while another synthetic daily installation stays unchanged',async()=>{
  const daily=await fixture(),dailyCurrent=await prepared(daily),root=await fixture(),current=await prepared(root);
  const db=new DatabaseSync(join(dailyCurrent.dataDirectory,'data/workbench.sqlite'));
  db.prepare('INSERT INTO objects(kind,id,body) VALUES(?,?,?)').run('user','synthetic-daily-owner',JSON.stringify({id:'synthetic-daily-owner',username:'daily-private-account',passwordHash:'NOT AN ACTUAL PASSWORD'}));db.close();
  const dailyPointer=await readFile(join(daily,'current.json'),'utf8'),dailyHash=sha256(await readFile(join(dailyCurrent.dataDirectory,'data/workbench.sqlite')));
  await file(join(root,'independent-trial.json'),JSON.stringify({format:'tongzhou-independent-trial',schemaVersion:1,port:4382}));
  const supervisor=await managed(root,4382);
  try {
    const ready=await supervisor.started;expect(ready.url).toBe('http://127.0.0.1:4382');
    const response=await fetch(`${ready.url}/api/bootstrap-status`,{headers:{cookie:'relay_session=SYNTHETIC_DAILY_COOKIE'}});expect(await response.json()).toEqual({needed:true});
    const projects=await fetch(`${ready.url}/api/projects`,{headers:{cookie:'relay_session=SYNTHETIC_DAILY_COOKIE'}});expect(projects.status).toBe(401);
    const initialized=await fetch(`${ready.url}/api/bootstrap`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({token:ready.bootstrapToken,username:'independent-trial-only',password:'synthetic-trial-password-123'})});
    expect(initialized.status).toBe(200);expect(initialized.headers.get('set-cookie')).toMatch(/^relay_session_4382=/);
    supervisor.input.end('stop\n');await deadline(supervisor.done);
    expect(await readFile(join(daily,'current.json'),'utf8')).toBe(dailyPointer);expect(sha256(await readFile(join(dailyCurrent.dataDirectory,'data/workbench.sqlite')))).toBe(dailyHash);
    const checked=new DatabaseSync(join(current.dataDirectory,'data/workbench.sqlite'),{readOnly:true});try{expect(checked.prepare("SELECT count(*) as total FROM objects WHERE kind='user'").get()).toEqual({total:1});expect(checked.prepare("SELECT body FROM objects WHERE kind='user' AND id='synthetic-daily-owner'").get()).toBeUndefined();}finally{checked.close();}
  } finally {if(!supervisor.input.writableEnded)supervisor.input.end('stop\n');await deadline(supervisor.done);}
});

async function activationSnapshot(root: string, current: {activationId: string; dataDirectory: string}) {
  return {
    pointer: await readFile(join(root,'current.json'),'utf8'),
    activation: await readFile(join(root,'activations',`${current.activationId}.json`),'utf8'),
    databaseHash: sha256(await readFile(join(current.dataDirectory,'data/workbench.sqlite'))),
    rootEntries: (await readdir(root)).sort(),
    dataEntries: (await readdir(current.dataDirectory)).sort(),
  };
}

it.each([
  ['legacy missing declaration',false],
  ['unsupported schema',JSON.stringify({format:'tongzhou-local-session-contract',schemaVersion:2})],
  ['wrong format',JSON.stringify({format:'another-session-contract',schemaVersion:1})],
  ['extra capability claim',JSON.stringify({format:'tongzhou-local-session-contract',schemaVersion:1,compatible:true})],
  ['malformed JSON','{'],
] as const)('local session contract: rejects %s before any installed child and preserves the activation and data', async (_name, declaration) => {
  const root=await fixture(), current=await prepared(root,'synthetic',undefined,{localSessionContract:declaration});
  const before=await activationSnapshot(root,current), input=new PassThrough(), frames:ControlFrame[]=[];
  const children=vi.spyOn(childProcesses,'spawn');syncBuiltinESMExports();
  try {
    await expect(start(root,process.execPath,{port:4382,input,onFrame:frame=>frames.push(frame)})).rejects.toThrow('不支持独立试用的登录隔离');
    expect(children).not.toHaveBeenCalled();expect(frames).toEqual([]);
    expect(await activationSnapshot(root,current)).toEqual(before);
    expect(input.listenerCount('data')).toBe(0);expect(input.listenerCount('end')).toBe(0);
  } finally {input.destroy();}
});

it('local session contract: an undeclared legacy version remains eligible for the original 4317 port without touching the real listener', async () => {
  const root=await fixture(), current=await prepared(root,'synthetic',undefined,{localSessionContract:false});
  const before=await activationSnapshot(root,current), input=new PassThrough(), listen=vi.fn();
  const probe=new EventEmitter() as EventEmitter & {listen:typeof listen};
  probe.listen=listen.mockImplementation(()=>{queueMicrotask(()=>probe.emit('error',Error('synthetic occupied port')));return probe;});
  vi.spyOn(net,'createServer').mockImplementation(()=>probe as unknown as ReturnType<typeof createTcpServer>);
  const children=vi.spyOn(childProcesses,'spawn');syncBuiltinESMExports();
  try {
    await expect(start(root,process.execPath,{input,onFrame:()=>{}})).rejects.toThrow('网页端口已被使用');
    expect(listen).toHaveBeenCalledWith(4317,'127.0.0.1',expect.any(Function));
    expect(children).not.toHaveBeenCalled();expect(await activationSnapshot(root,current)).toEqual(before);
  } finally {input.destroy();}
});

it.each(['missing','wrong'] as const)('local session contract: a %s actual ready cookie confirmation normally stops the child without exposing a URL', async name => {
  const root=await fixture(), witness=join(root,'normal-stop.json');
  const mainBody=`import {writeFileSync} from 'node:fs';
const ready={managedReady:process.env.RELAY_LAUNCH_NONCE${name==='wrong'?",sessionCookieName:'relay_session'":''}};
console.log('首次初始化凭证（只在本机终端显示）：synthetic-never-exposed');
console.log(JSON.stringify({managedReady:'00000000-0000-0000-0000-000000000000',sessionCookieName:'relay_session_'+process.env.PORT}));
console.log(JSON.stringify(ready));
let input='';process.stdin.setEncoding('utf8');process.stdin.on('data',chunk=>{input+=chunk;});
process.stdin.on('end',()=>{writeFileSync(${JSON.stringify(witness)},JSON.stringify({input,normalExit:true}),{mode:0o600});process.exitCode=0;});\n`;
  const current=await prepared(root,'synthetic',undefined,{mainBody});
  const before=await activationSnapshot(root,current), input=new PassThrough(), frames:ControlFrame[]=[];
  const initialSignals={term:process.listenerCount('SIGTERM'),int:process.listenerCount('SIGINT')};
  const actualSpawn=spawn;
  let close: {code:number|null;signal:NodeJS.Signals|null}|undefined;
  const children=vi.spyOn(childProcesses,'spawn').mockImplementation((...args:Parameters<typeof spawn>)=>{
    const child=actualSpawn(...args);child.once('close',(code,signal)=>{close={code,signal};});return child;
  });syncBuiltinESMExports();
  try {
    await expect(deadline(start(root,process.execPath,{port:await port(),input,onFrame:frame=>frames.push(frame)}))).rejects.toThrow('未提供独立登录隔离确认，已正常停止');
    expect(children).toHaveBeenCalledTimes(1);expect(close).toEqual({code:0,signal:null});
    expect(JSON.parse(await readFile(witness,'utf8'))).toEqual({input:'stop\n',normalExit:true});
    expect(frames.map(frame=>frame.state)).toEqual(['stopping']);
    expect(frames.every(frame=>!frame.url&&!frame.bootstrapToken)).toBe(true);
    await rm(witness);expect(await activationSnapshot(root,current)).toEqual(before);
    expect(input.listenerCount('data')).toBe(0);expect(input.listenerCount('end')).toBe(0);
    expect(process.listenerCount('SIGTERM')).toBe(initialSignals.term);expect(process.listenerCount('SIGINT')).toBe(initialSignals.int);
  }finally{input.end('stop\n');}
});

it.each([
  ['below minimum', 1023], ['zero', 0], ['negative zero', -0], ['negative', -4317],
  ['above maximum', 65536], ['fraction', 4317.5], ['NaN', NaN], ['infinity', Infinity],
  ['numeric string', '4318'], ['null', null], ['boolean', true], ['boxed number', new Number(4318)],
] as const)('rejects an invalid API port (%s) before any runtime or installation access', async (_label, value) => {
  const root = await fixture(), input = new PassThrough(), frames: ControlFrame[] = [];
  const reads = [vi.spyOn(fsPromises, 'lstat'), vi.spyOn(fsPromises, 'readFile'), vi.spyOn(fsPromises, 'readdir')];
  const writes = [vi.spyOn(fsPromises, 'mkdir'), vi.spyOn(fsPromises, 'open')];
  const children = vi.spyOn(childProcesses, 'spawn'), synchronousChildren = vi.spyOn(childProcesses, 'spawnSync');
  syncBuiltinESMExports();
  try {
    await expect(nativeStart(join(root, 'never-created'), join(root, 'never-read-runtime'), {
      port: value as unknown as number, input, onFrame: frame => frames.push(frame),
    })).rejects.toThrow('启动端口无效');
    for (const access of [...reads, ...writes, children, synchronousChildren]) expect(access).not.toHaveBeenCalled();
    expect(frames).toEqual([]);
  } finally { input.end(); vi.restoreAllMocks(); syncBuiltinESMExports(); }
  expect(await readdir(root)).toEqual([]);
});

async function controlCLI(command: string, root: string, runtime: string, extra: string[] = []) {
  return await new Promise<{ code: number | null; stdout: string; stderr: string }>((accept, reject) => {
    const child = spawn(process.execPath, [resolve('scripts/distribution/control.mjs'), command, '--root', root, '--runtime', runtime, ...extra],
      { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => stdout += chunk); child.stderr.on('data', chunk => stderr += chunk);
    child.once('error', reject); child.once('close', code => accept({ code, stdout, stderr }));
  });
}

it.each(['0', '1023', '65536', '04317', '+4317', '-4317', '4317.0', '4.317e3', ' 4317', '4317 ', '', '4317\n', '0x10dd', 'NaN', 'Infinity'])
('rejects malformed CLI port %j before checking the supplied runtime or creating installation state', async value => {
  const root = await fixture(), runtime = join(root, 'private-runtime-must-not-be-read');
  await file(runtime, 'SYNTHETIC_UNTOUCHED_RUNTIME');
  const output = await controlCLI('start', join(root, 'never-created'), runtime, ['--port', value]);
  expect(output.code).toBe(1); expect(output.stderr).toBe('');
  expect(JSON.parse(output.stdout)).toEqual({ state: 'error', message: '启动端口无效，请使用1024至65535的整数' });
  expect(output.stdout).not.toContain(root); expect(output.stdout).not.toContain('SYNTHETIC');
  expect(await readdir(root)).toEqual(['private-runtime-must-not-be-read']);
  expect(await readFile(runtime, 'utf8')).toBe('SYNTHETIC_UNTOUCHED_RUNTIME');
});

it.each([
  ['duplicate', ['--port', '4318', '--port', '4319']], ['missing value', ['--port']],
] as const)('rejects a %s CLI port option before runtime validation', async (_label, extra) => {
  const root = await fixture(), output = await controlCLI('start', root, join(root, 'never-read-runtime'), [...extra]);
  expect(output.code).toBe(1); expect(output.stderr).toBe('');
  expect(JSON.parse(output.stdout)).toEqual({ state: 'error', message: '准备程序参数无效' });
  expect(await readdir(root)).toEqual([]);
});

it.each(['prepare', 'status', 'history', 'rollback', 'connect-join', 'connect-status', 'connect-finish'])
('rejects --port for %s before runtime validation', async command => {
  const root = await fixture();
  const extra = command === 'prepare' ? ['--package', join(root, 'never-read-package')]
    : command === 'rollback' ? ['--activation', randomUUID()]
      : command === 'connect-join' ? ['--ticket', join(root, 'never-read-ticket')] : [];
  const output = await controlCLI(command, root, join(root, 'never-read-runtime'), [...extra, '--port', '4318']);
  expect(output.code).toBe(1); expect(output.stderr).toBe('');
  const frame = JSON.parse(output.stdout);
  if (command.startsWith('connect-')) expect(frame).toMatchObject({ state: 'error', stage: 'preflight', diagnosticCode: 'TZ_CONNECT_ARGUMENTS', childStarted: false });
  else expect(frame).toEqual({ state: 'error', message: '准备程序参数无效' });
  expect(output.stdout).not.toContain(root); expect(await readdir(root)).toEqual([]);
});

it.each([undefined, '1024', '4317', '4382', '65535'])
('accepts default or decimal CLI port %s while retaining the fixed private runtime requirement', async value => {
  const root = await fixture(), runtime = join(root, 'different-runtime');
  await file(runtime, 'SYNTHETIC_NEVER_EXECUTED_RUNTIME');
  const output = await controlCLI('start', join(root, 'never-created'), runtime, value === undefined ? [] : ['--port', value]);
  expect(output.code).toBe(1); expect(output.stderr).toBe('');
  expect(JSON.parse(output.stdout)).toEqual({ state: 'error', message: '请使用准备窗口提供的固定运行环境' });
  expect(await readdir(root)).toEqual(['different-runtime']);
});

it('closing the supervisor pipe normally stops the real Mock child and permits restart with the same data', async () => {
  const root = await fixture(), current = await prepared(root), chosenPort = await port();
  const first = await managed(root, chosenPort);
  try { await first.started; first.input.end(); await deadline(first.done); }
  finally { first.input.end('stop\n'); await deadline(first.done); }
  await expect(readFile(join(current.dataDirectory, 'server.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
  const second = await managed(root, chosenPort);
  try { await second.started; expect((await status(root, process.execPath)).current?.activationId).toBe(current.activationId); }
  finally { second.input.end('stop\n'); await deadline(second.done); }
},longWorkflowTestTimeout);

it('an explicit start recovers a private dead-PID service lock through main and does not automatically execute any AI run', async () => {
  const root=await fixture(),current=await prepared(root),chosenPort=await port();
  await file(join(current.dataDirectory,'server.lock'),JSON.stringify({pid:2147483647}));
  const supervisor=await managed(root,chosenPort);
  try {
    await supervisor.started;
    const live=JSON.parse(await readFile(join(current.dataDirectory,'server.lock'),'utf8'));
    expect(live.pid).not.toBe(2147483647);
    supervisor.input.end('stop\n'); await deadline(supervisor.done);
    await expect(readFile(join(current.dataDirectory,'server.lock'))).rejects.toMatchObject({code:'ENOENT'});
    const db=new DatabaseSync(join(current.dataDirectory,'data/workbench.sqlite'),{readOnly:true});
    try{expect(db.prepare("SELECT count(*) AS total FROM objects WHERE kind='run'").get()).toEqual({total:0});}finally{db.close();}
  }finally{supervisor.input.end('stop\n');await deadline(supervisor.done);}
});

it('a live or malformed service lock remains untouched and refuses GUI startup',async()=>{
  const root=await fixture(),current=await prepared(root),chosenPort=await port();
  for(const record of [{pid:process.pid},{pid:2147483647,extra:true},{pid:-1}]){
    const body=JSON.stringify(record);await file(join(current.dataDirectory,'server.lock'),body);
    const input=new PassThrough(),frames:ControlFrame[]=[];
    try{
      await expect(start(root,process.execPath,{port:chosenPort,input,onFrame:frame=>frames.push(frame)})).rejects.toThrow();
      expect(frames.some(frame=>frame.state==='ready')).toBe(false);
      expect(await readFile(join(current.dataDirectory,'server.lock'),'utf8')).toBe(body);
    }finally{input.end();}
  }
},repeatedAclTestTimeout);

it('does not mistake another HTTP 200 server for its owned service and never sends a bootstrap secret to it', async () => {
  const root = await fixture(), current = await prepared(root), input = new PassThrough(), frames: ControlFrame[] = [];
  let requests = 0;
  const other = createServer((_request, response) => { requests++; response.writeHead(200); response.end('other service'); });
  await new Promise<void>(resolve => other.listen(0, '127.0.0.1', resolve));
  try {
    await expect(start(root, process.execPath, { port: (other.address() as { port: number }).port, input, onFrame: frame => frames.push(frame) })).rejects.toThrow('端口已被使用');
    expect(requests).toBe(0); expect(frames.some(frame => frame.state === 'ready' || !!frame.bootstrapToken)).toBe(false);
    await expect(readFile(join(current.dataDirectory, 'server.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { input.end(); await new Promise<void>((resolve, reject) => other.close(error => error ? reject(error) : resolve())); }
});

it('the supervisor shares the lifecycle lock and blocks a concurrent startup before reading or changing data', async () => {
  const root = await fixture(), current = await prepared(root), before = await readFile(join(current.dataDirectory, 'data/workbench.sqlite'));
  await file(join(root, 'lifecycle.lock'), JSON.stringify({ schemaVersion: 1, pid: process.pid, operationId: randomUUID() }));
  const frames: ControlFrame[] = [], input = new PassThrough();
  try {
    await expect(start(root, process.execPath, { port: await port(), input, onFrame: frame => frames.push(frame) })).rejects.toThrow('另一个安装');
    expect(frames).toEqual([]); expect(await readFile(join(current.dataDirectory, 'data/workbench.sqlite'))).toEqual(before);
  } finally { input.end(); }
});

it('the public control CLI refuses the host Node when it is different from the fixed private release runtime', async () => {
  const root = await fixture(), declaredRuntime = join(root, 'different-runtime');
  await file(declaredRuntime, 'SYNTHETIC_NEVER_EXECUTED_RUNTIME');
  const output = await new Promise<{ code: number | null; stdout: string; stderr: string }>((accept, reject) => {
    const child = spawn(process.execPath, [resolve('scripts/distribution/control.mjs'), 'status', '--root', root, '--runtime', declaredRuntime], { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = ''; child.stdout.on('data', chunk => stdout += chunk.toString()); child.stderr.on('data', chunk => stderr += chunk.toString()); child.on('error', reject); child.on('close', code => accept({ code, stdout, stderr }));
  });
  expect(output.code).toBe(1); expect(JSON.parse(output.stdout)).toMatchObject({ state: 'error', message: expect.stringContaining('固定运行环境') });
  expect(output.stderr).toBe('');
});

it.each(['connect-join','connect-status','connect-finish'] as const)('the actual public %s CLI returns a fixed preflight diagnostic before starting any onboarding child',async command=>{
  const root=await fixture(),declaredRuntime=join(root,'SYNTHETIC_PRIVATE_RUNTIME_PATH');
  await file(declaredRuntime,'SYNTHETIC_PRIVATE_FILE_CONTENT');
  const before=await readdir(root);
  const output=await new Promise<{code:number|null;stdout:string;stderr:string}>((accept,reject)=>{
    const child=spawn(process.execPath,[resolve('scripts/distribution/control.mjs'),command,'--root',root,'--runtime',declaredRuntime,
      ...(command==='connect-join'?['--ticket',join(root,'SYNTHETIC_PRIVATE_TICKET_PATH')]:[])],{shell:false,stdio:['ignore','pipe','pipe']});
    let stdout='',stderr='';child.stdout.on('data',chunk=>stdout+=chunk);child.stderr.on('data',chunk=>stderr+=chunk);child.once('error',reject);child.once('close',code=>accept({code,stdout,stderr}));
  });
  const frame=JSON.parse(output.stdout);
  expect(frame).toEqual({state:'error',stage:'preflight',diagnosticCode:'TZ_CONNECT_LOCAL',childStarted:false,exitCode:1,message:expect.stringContaining('固定运行环境')});
  expect(Object.keys(frame).sort()).toEqual(['childStarted','diagnosticCode','exitCode','message','stage','state']);
  expect(output.code).toBe(1);expect(output.stderr).toBe('');
  expect(output.stdout).not.toContain(root);expect(output.stdout).not.toContain('SYNTHETIC_PRIVATE');
  expect(await readdir(root)).toEqual(before);
});

it('malformed onboarding CLI arguments return the argument diagnostic without reading the supplied private path',async()=>{
  const root=await fixture(),privatePath=join(root,'SYNTHETIC_PRIVATE_DO_NOT_READ');
  await file(privatePath,'SYNTHETIC_PRIVATE_FILE_CONTENT');
  const output=await new Promise<{code:number|null;stdout:string;stderr:string}>((accept,reject)=>{
    const child=spawn(process.execPath,[resolve('scripts/distribution/control.mjs'),'connect-status','--root',root,'--runtime',process.execPath,'--ticket',privatePath],
      {shell:false,stdio:['ignore','pipe','pipe']});
    let stdout='',stderr='';child.stdout.on('data',chunk=>stdout+=chunk);child.stderr.on('data',chunk=>stderr+=chunk);child.once('error',reject);child.once('close',code=>accept({code,stdout,stderr}));
  });
  expect(JSON.parse(output.stdout)).toMatchObject({state:'error',stage:'preflight',diagnosticCode:'TZ_CONNECT_ARGUMENTS',childStarted:false,exitCode:1});
  expect(output.code).toBe(1);expect(output.stderr).toBe('');expect(output.stdout).not.toContain('SYNTHETIC_PRIVATE');expect(output.stdout).not.toContain(root);
  expect(await readdir(root)).toEqual(['SYNTHETIC_PRIVATE_DO_NOT_READ']);
  expect(await readFile(privatePath,'utf8')).toBe('SYNTHETIC_PRIVATE_FILE_CONTENT');
});

it('the default public API retains real host policy and rejects unsupported hosts before any child or installation data', async () => {
  const root = await fixture(), installed = join(root, 'never-created'), children = vi.spyOn(childProcesses, 'spawn'), syncChildren=vi.spyOn(childProcesses,'spawnSync');
  syncBuiltinESMExports();
  if (nativeDistributionSupported) {
    expect(await nativeStatus(root, process.execPath)).toEqual({schemaVersion:1,current:null,history:[]});
  } else {
    await expect(nativeStatus(installed, process.execPath)).rejects.toThrow('固定运行环境');
    await expect(nativePrepare(join(root, 'no-package-read'), installed, process.execPath)).rejects.toThrow('固定运行环境');
    await expect(nativeStart(installed, process.execPath, {input:new PassThrough(),onFrame:()=>{}})).rejects.toThrow('固定运行环境');
    await expect(nativeConnect(installed, process.execPath, 'connect-status', {onFrame:()=>{}})).rejects.toThrow('固定运行环境');
    expect(await readdir(root)).toEqual([]);
  }
  expect(children).not.toHaveBeenCalled(); expect(syncChildren).not.toHaveBeenCalled();
  children.mockRestore(); syncChildren.mockRestore(); syncBuiltinESMExports();
});

it('prepare isolates npm user/global configuration and builds a fresh release without downloads in the synthetic adapter', async () => {
  const downloaded = await fixture(), current = await prepared(downloaded), bundle = dirname(current.sourceDirectory), installed = await fixture();
  for (const path of ['source/node_modules', 'source/apps/web/dist', 'prepared.json']) await rm(join(bundle, path), { recursive: true, force: true });
  vi.stubEnv('npm_config_userconfig', '/synthetic-user-secret-config');
  vi.stubEnv('npm_config_globalconfig', '/synthetic-global-secret-config');
  vi.stubEnv('npm_config_registry', 'http://synthetic-untrusted-registry.invalid');
  vi.stubEnv('NODE_OPTIONS', '--import /synthetic-untrusted-loader');
  vi.stubEnv('TSX_TSCONFIG_PATH','/synthetic-untrusted-tsconfig.json');
  // Windows environment keys are case-insensitive; aliases represent one user
  // selection, while POSIX can preserve different uppercase/lowercase values.
  const proxyChoices={HTTP_PROXY:'http://synthetic-upper-http.invalid:8080',HTTPS_PROXY:'http://synthetic-upper-https.invalid:8080',NO_PROXY:'localhost,127.0.0.1',
    http_proxy:process.platform==='win32'?'http://synthetic-upper-http.invalid:8080':'http://synthetic-lower-http.invalid:8080',
    https_proxy:process.platform==='win32'?'http://synthetic-upper-https.invalid:8080':'http://synthetic-lower-https.invalid:8080',
    no_proxy:process.platform==='win32'?'localhost,127.0.0.1':'localhost,127.0.0.1,synthetic-local.invalid'};
  for(const [key,value]of Object.entries(proxyChoices))vi.stubEnv(key,value);
  const expectedProxyChoices=Object.fromEntries(Object.keys(proxyChoices).map(key=>[key,process.env[key]]));
  vi.stubEnv('ALL_PROXY','socks5://synthetic-not-allowed.invalid:1080');
  vi.stubEnv('NODE_USE_ENV_PROXY','1');
  vi.stubEnv('NODE_EXTRA_CA_CERTS','/synthetic-untrusted-ca.pem');
  vi.stubEnv('NODE_TLS_REJECT_UNAUTHORIZED','0');
  const frames: ControlFrame[] = [], commands: string[][] = [];
  const result = await prepare(bundle, installed, process.execPath, undefined, {
    onFrame: frame => frames.push(frame), run: async (_runtime, args, cwd, env) => {
      commands.push(args);
      expect(env.npm_config_registry).toBe('https://registry.npmjs.org');
      expect(env.npm_config_ignore_scripts).toBe('true');
      expect(env.NODE_OPTIONS).toBeUndefined();
      expect(env.TSX_TSCONFIG_PATH).toBe(join(cwd,'tsconfig.json'));
      for(const [key,value]of Object.entries(expectedProxyChoices))expect(env[key]).toBe(value);
      for(const key of ['ALL_PROXY','NODE_USE_ENV_PROXY','NODE_EXTRA_CA_CERTS','NODE_TLS_REJECT_UNAUTHORIZED'])expect(env[key]).toBeUndefined();
      expect(env.npm_config_userconfig).not.toBe(process.env.npm_config_userconfig);
      expect(env.npm_config_globalconfig).not.toBe(process.env.npm_config_globalconfig);
      expect(await readFile(env.npm_config_userconfig!, 'utf8')).toBe('');
      expect(await readFile(env.npm_config_globalconfig!, 'utf8')).toBe('');
      expect(env.npm_config_cache).toBe(join(installed, 'npm-cache'));
      if (args.includes('ci')) await dependencies(dirname(cwd));
      else if (args.includes('build')) {
        expect(await readdir(join(cwd,'node_modules/.vite-temp'))).toEqual([]);
        const temporary=join(cwd,'node_modules/.vite-temp/synthetic-config.mjs');await file(temporary,'// verified Vite config temporary',0o644);await rm(temporary);
        await file(join(cwd, 'apps/web/dist/index.html'), '<main>synthetic build adapter</main>', 0o644);
      }
      else throw Error('unexpected synthetic npm operation');
      return 'synthetic completed';
    },
  });
  expect(result.state).toBe('finished');
  expect(commands.map(args => args.slice(3, 5))).toEqual([['ci', '--ignore-scripts'], ['run', 'build']]);
  for (const args of commands) {
    expect(args[1]).toBe('--prefix');
    expect(args[2]).toMatch(/candidate-[a-f0-9-]+[\\/]source$/);
  }
  expect(result.current.sourceDirectory).toBe(join(installed, 'releases/synthetic/source'));
  expect(await readFile(join(result.current.sourceDirectory, 'apps/web/dist/index.html'), 'utf8')).toContain('synthetic build adapter');
  expect(frames.every(frame => !frame.bootstrapToken)).toBe(true);
  await expect(readFile(join(installed, 'preparation.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('prepares publisher web bytes without any local build and pins tsx configuration through activation and reopening',async()=>{
  const downloaded=await fixture(),{bundle,manifest}=await prebuiltPackage(downloaded),installed=await fixture(),frames:ControlFrame[]=[],calls:string[][]=[];
  vi.stubEnv('TSX_TSCONFIG_PATH','/synthetic-untrusted-tsconfig.json');
  const result=await prepare(bundle,installed,process.execPath,undefined,{onFrame:frame=>frames.push(frame),run:async(...args)=>{calls.push(args[1]);return syntheticDependenciesOnly(...args);}});
  expect(result.state).toBe('finished');expect(calls).toHaveLength(1);expect(calls[0]).toContain('ci');expect(calls[0]).not.toContain('build');
  expect(result.current.releaseId).toBe(manifest.releaseId);
  expect(await readFile(join(result.current.sourceDirectory,'apps/web/dist/index.html'),'utf8')).toBe('<main>PUBLISHER FIXED WEB</main>');
  expect(await readFile(join(result.current.sourceDirectory,'apps/web/dist/assets/entry.js'),'utf8')).toContain('SYNTHETIC_PUBLISHER_WEB');
  expect((await status(installed,process.execPath)).current?.releaseId).toBe(manifest.releaseId);
  expect(frames.some(frame=>frame.message?.includes('无需在本机编译'))).toBe(true);
  await expect(readFile(join(installed,'preparation.lock'))).rejects.toMatchObject({code:'ENOENT'});
},longWorkflowTestTimeout);

it.each(['missing descriptor','missing artifact','missing contract','all markers removed'] as const)('rejects %s before dependency preparation or installation allocation without falling back to a local build',async name=>{
  const downloaded=await fixture(),{bundle,manifest}=await prebuiltPackage(downloaded),installedParent=await fixture(),installed=join(installedParent,'never-allocated'),run=vi.fn();
  const removed=name==='all markers removed'?['prebuilt-web.json','prebuilt-web','source/scripts/distribution/web-artifact-contract.json']:
    [name==='missing descriptor'?'prebuilt-web.json':name==='missing artifact'?'prebuilt-web/index.html':'source/scripts/distribution/web-artifact-contract.json'];
  for(const path of removed)await rm(join(bundle,path),{recursive:true});
  manifest.files=manifest.files.filter(entry=>!removed.some(path=>entry.path===path||entry.path.startsWith(`${path}/`)));
  // A coherently rewritten manifest cannot turn new artifact-bearing code into
  // an old release. There is still no valid legacy contract to fall back to.
  manifest.sourceHash=releaseSourceHash(manifest.files);await file(join(bundle,'release-manifest.json'),JSON.stringify(manifest),0o644);
  await expect(prepare(bundle,installed,process.execPath,undefined,{run,onFrame:()=>{}})).rejects.toThrow();
  expect(run).not.toHaveBeenCalled();await expect(readFile(join(installed,'preparation.lock'))).rejects.toMatchObject({code:'ENOENT'});
  expect(await readdir(installedParent)).toEqual([]);
});

it('artifact mutation during dependency preparation preserves the old selector and database and never executes a local build',async()=>{
  const installed=await fixture(),old=await prepared(installed,'old'),before=await activationSnapshot(installed,old),downloaded=await fixture(),{bundle}=await prebuiltPackage(downloaded),calls:string[][]=[];
  await expect(prepare(bundle,installed,process.execPath,undefined,{onFrame:()=>{},run:async(...args)=>{
    calls.push(args[1]);await syntheticDependenciesOnly(...args);await file(join(dirname(args[2]),'prebuilt-web/index.html'),'SYNTHETIC_CHANGED_AFTER_COPY',0o644);return 'changed';
  }})).rejects.toThrow();
  expect(calls).toHaveLength(1);expect(calls[0]).not.toContain('build');
  const after=await activationSnapshot(installed,old);expect(after.pointer).toBe(before.pointer);expect(after.activation).toBe(before.activation);expect(after.databaseHash).toBe(before.databaseHash);
  expect((await readdir(join(installed,'releases'))).sort()).toEqual(['old']);
  await expect(readFile(join(installed,'preparation.lock'))).rejects.toMatchObject({code:'ENOENT'});
},longWorkflowTestTimeout);

it('an interrupted artifact copy retains its diagnostic candidate and cannot switch the old installation or data',async()=>{
  const installed=await fixture(),old=await prepared(installed,'old'),before=await activationSnapshot(installed,old),downloaded=await fixture(),{bundle}=await prebuiltPackage(downloaded);
  const original=fsPromises.open,calls:string[][]=[];
  vi.spyOn(fsPromises,'open').mockImplementation((...args:Parameters<typeof fsPromises.open>)=>{
    if(String(args[0]).replaceAll('\\','/').endsWith('/source/apps/web/dist/assets/entry.js')&&args[1]==='wx')throw Object.assign(Error('synthetic copy interruption'),{code:'EIO'});
    return original(...args);
  });syncBuiltinESMExports();
  await expect(prepare(bundle,installed,process.execPath,undefined,{onFrame:()=>{},run:async(...args)=>{calls.push(args[1]);return syntheticDependenciesOnly(...args);}})).rejects.toThrow('synthetic copy interruption');
  expect(calls).toHaveLength(1);expect(calls[0]).not.toContain('build');
  const after=await activationSnapshot(installed,old);expect(after.pointer).toBe(before.pointer);expect(after.activation).toBe(before.activation);expect(after.databaseHash).toBe(before.databaseHash);
  expect((await readdir(installed)).filter(name=>name.startsWith('candidate-'))).toHaveLength(1);expect(await readdir(join(installed,'releases'))).toEqual(['old']);
  await expect(readFile(join(installed,'preparation.lock'))).rejects.toMatchObject({code:'ENOENT'});
},longWorkflowTestTimeout);

it('resealing the prepared receipt and activation cannot replace publisher-bound web bytes',async()=>{
  const downloaded=await fixture(),{bundle}=await prebuiltPackage(downloaded),installed=await fixture();
  const {current}=await prepare(bundle,installed,process.execPath,undefined,{onFrame:()=>{},run:syntheticDependenciesOnly});
  const directory=dirname(current.sourceDirectory),changed=Buffer.from('<main>SYNTHETIC_RESEALED_WEB</main>'),receiptPath=join(directory,'prepared.json'),recordPath=join(installed,'activations',`${current.activationId}.json`);
  await file(join(current.sourceDirectory,'apps/web/dist/index.html'),changed,0o644);
  const receipt=JSON.parse(await readFile(receiptPath,'utf8'));Object.assign(receipt.builtFiles.find((entry:{path:string})=>entry.path==='source/apps/web/dist/index.html'),{size:changed.length,sha256:sha256(changed)});
  const receiptBytes=Buffer.from(JSON.stringify(receipt));await file(receiptPath,receiptBytes);
  const record=JSON.parse(await readFile(recordPath,'utf8'));record.preparedHash=sha256(receiptBytes);await file(recordPath,JSON.stringify(record));
  await expect(status(installed,process.execPath)).rejects.toThrow('发行端固定产物');
  expect(await readFile(join(installed,'current.json'),'utf8')).toContain(current.activationId);
},longWorkflowTestTimeout);

it.each(['sourceHash','version','target','preparedHash','runtimeHash','unknown-field'] as const)('refuses an activation tuple drift before installed code can run: %s',async field=>{
  const root=await fixture(),current=await prepared(root),recordPath=join(root,'activations',current.activationId+'.json');
  const raw=JSON.parse(await readFile(recordPath,'utf8'));
  raw[field]=field==='sourceHash'||field==='preparedHash'||field==='runtimeHash'?'0'.repeat(64):'SYNTHETIC_DRIFT';
  await file(recordPath,JSON.stringify(raw));
  await expect(status(root,process.execPath)).rejects.toThrow('当前版本');
  expect(await readFile(join(root,'current.json'),'utf8')).toContain(current.activationId);
});

it('refuses a substituted active data directory without following or opening its database',async()=>{
  const root=await fixture(),current=await prepared(root),other=await fixture();
  await rm(current.dataDirectory,{recursive:true});await symlink(other,current.dataDirectory);
  await expect(activeTuple(root,process.execPath)).rejects.toThrow('链接');
});

it('does not accept resealed dependency drift against the original activation receipt hash',async()=>{
  const root=await fixture(),current=await prepared(root),release=dirname(current.sourceDirectory);
  await file(join(current.sourceDirectory,'node_modules/tsx/dist/new-chunk.mjs'),'SYNTHETIC_DRIFT',0o644);
  const receiptPath=join(release,'prepared.json'),receipt=JSON.parse(await readFile(receiptPath,'utf8')),manifest=JSON.parse(await readFile(join(release,'release-manifest.json'),'utf8'));
  receipt.dependencies=await preparedDependencyBinding(release,manifest);await file(receiptPath,JSON.stringify(receipt));
  await expect(status(root,process.execPath)).rejects.toThrow('激活记录');
});

it('dispatches only the fixed native status entry and keeps identity storage out of immutable source',async()=>{
  const root=await fixture(),current=await prepared(root),frames:ControlFrame[]=[];
  expect(await connect(root,process.execPath,'connect-status',{onFrame:frame=>frames.push(frame)})).toMatchObject({state:'connect',stage:'not_joined',exitCode:0});
  expect(frames).toHaveLength(1);
  await expect(readFile(join(current.sourceDirectory,'.local/executor-device/device-identity.json'))).rejects.toMatchObject({code:'ENOENT'});
  await expect(readFile(join(root,'executor/executor-device/device-identity.json'))).rejects.toMatchObject({code:'ENOENT'});
  await expect(connect(root,process.execPath,'connect-finish',{ticket:'/synthetic/not-allowed',onFrame:()=>{}})).rejects.toThrow('参数');
});

it('rejects raw secret-bearing child output instead of forwarding it to the native window',async()=>{
  const root=await fixture();await prepared(root,'synthetic',`console.log(JSON.stringify({state:'connect',stage:'registered',message:'测试完成',exitCode:0,token:'SYNTHETIC_NOT_A_REAL_SECRET'}));\n`);
  const frames:ControlFrame[]=[];
  const failure=await connect(root,process.execPath,'connect-status',{onFrame:frame=>frames.push(frame)}).catch(error=>error);
  expect(failure).toBeInstanceOf(ConnectControlError);
  expect(failure.frame).toMatchObject({state:'error',stage:'unverified',diagnosticCode:'TZ_CONNECT_STATUS',childStarted:true,exitCode:1});
  expect(failure.message).toContain('未通过核对');expect(JSON.stringify(failure.frame)).not.toContain('SYNTHETIC_NOT_A_REAL_SECRET');expect(JSON.stringify(failure.frame)).not.toContain(root);
  expect(frames).toEqual([]);
});

it('keeps a failed native spawn in preflight and does not leak the operating-system error or mark an attempted spawn as started',async()=>{
  const root=await fixture();await prepared(root);
  const original=childProcesses.spawn,attempts:string[][]=[];
  vi.spyOn(childProcesses,'spawn').mockImplementation((...args:Parameters<typeof spawn>)=>{
    const argv=args[1] as string[];
    if(argv.includes(join(root,'releases/synthetic/source/scripts/device-connect-native.ts'))){attempts.push(argv);throw Error('SYNTHETIC_PRIVATE_OS_ERROR '+root);}
    return original(...args);
  });
  syncBuiltinESMExports();
  const failure=await connect(root,process.execPath,'connect-status',{onFrame:()=>{}}).catch(error=>error);
  expect(failure).toBeInstanceOf(ConnectControlError);
  expect(failure.frame).toMatchObject({stage:'preflight',diagnosticCode:'TZ_CONNECT_LOCAL',childStarted:false,exitCode:1});
  expect(JSON.stringify(failure.frame)).not.toContain('SYNTHETIC_PRIVATE');expect(failure.message).not.toContain(root);expect(attempts).toHaveLength(1);
  await expect(readFile(join(root,'executor/executor-device/device-identity.json'))).rejects.toMatchObject({code:'ENOENT'});
},repeatedAclTestTimeout);

it.each([null,undefined])('handles an asynchronous native spawn error with %s stdio before any spawn event without exposing private diagnostics',async stdio=>{
  const root=await fixture();await prepared(root);
  const original=childProcesses.spawn,attempts:string[][]=[],frames:ControlFrame[]=[];
  let observedListeners={error:0,spawn:0,close:0},lateErrorListeners=0,finished!:()=>void;
  const emitted=new Promise<void>(accept=>{finished=accept;});
  vi.spyOn(childProcesses,'spawn').mockImplementation((...args:Parameters<typeof spawn>)=>{
    const argv=args[1] as string[];
    if(!argv.includes(join(root,'releases/synthetic/source/scripts/device-connect-native.ts')))return original(...args);
    attempts.push(argv);
    const child=Object.assign(new EventEmitter(),{stdout:stdio,stderr:stdio});
    setImmediate(()=>{
      observedListeners={error:child.listenerCount('error'),spawn:child.listenerCount('spawn'),close:child.listenerCount('close')};
      // Preserve the missing-listener regression without emitting an unhandled
      // EventEmitter error (whose raw private payload could escape the fixture).
      if(observedListeners.error>0){
        child.emit('error',Error('SYNTHETIC_PRIVATE_ASYNC_OS_PATH '+root));
        lateErrorListeners=child.listenerCount('error');
        if(lateErrorListeners>0)child.emit('error',Error('SYNTHETIC_PRIVATE_LATE_OS_PATH '+root));
      }
      child.emit('close',-2);finished();
    });
    return child as unknown as ReturnType<typeof spawn>;
  });
  syncBuiltinESMExports();
  const failure=await connect(root,process.execPath,'connect-status',{onFrame:frame=>frames.push(frame)}).catch(error=>error);
  await emitted;
  expect(observedListeners.error).toBeGreaterThan(0);expect(lateErrorListeners).toBeGreaterThan(0);expect(observedListeners.spawn).toBeGreaterThan(0);expect(observedListeners.close).toBeGreaterThan(0);
  expect(failure).toBeInstanceOf(ConnectControlError);
  expect(failure.frame).toMatchObject({state:'error',stage:'preflight',diagnosticCode:'TZ_CONNECT_LOCAL',childStarted:false,exitCode:1});
  expect(JSON.stringify(failure.frame)).not.toContain('SYNTHETIC_PRIVATE');expect(failure.message).not.toContain(root);expect(frames).toEqual([]);expect(attempts).toHaveLength(1);
  await expect(readFile(join(root,'executor/executor-device/device-identity.json'))).rejects.toMatchObject({code:'ENOENT'});
},repeatedAclTestTimeout);

it('keeps missing native output pipes unverified when the actual spawn event was observed',async()=>{
  const root=await fixture();await prepared(root);
  const original=childProcesses.spawn,attempts:string[][]=[],frames:ControlFrame[]=[];
  let finished!:()=>void;
  const emitted=new Promise<void>(accept=>{finished=accept;});
  vi.spyOn(childProcesses,'spawn').mockImplementation((...args:Parameters<typeof spawn>)=>{
    const argv=args[1] as string[];
    if(!argv.includes(join(root,'releases/synthetic/source/scripts/device-connect-native.ts')))return original(...args);
    attempts.push(argv);
    const child=Object.assign(new EventEmitter(),{stdout:null,stderr:undefined});
    setImmediate(()=>{child.emit('spawn');child.emit('close',0);finished();});
    return child as unknown as ReturnType<typeof spawn>;
  });
  syncBuiltinESMExports();
  const failure=await connect(root,process.execPath,'connect-finish',{onFrame:frame=>frames.push(frame)}).catch(error=>error);
  await emitted;
  expect(failure).toBeInstanceOf(ConnectControlError);
  expect(failure.frame).toMatchObject({stage:'unverified',diagnosticCode:'TZ_CONNECT_REGISTRATION_PENDING',childStarted:true,exitCode:1});
  expect(frames).toEqual([]);expect(attempts).toHaveLength(1);
  expect(failure.message).not.toContain(root);
  await expect(readFile(join(root,'lifecycle.lock'))).rejects.toMatchObject({code:'ENOENT'});
},repeatedAclTestTimeout);

it('safely classifies a real operating-system ENOENT at the verified native spawn boundary',async()=>{
  const root=await fixture();await prepared(root);
  const original=childProcesses.spawn,attempts:string[][]=[],frames:ControlFrame[]=[];
  let osErrorCode:string|undefined,spawnObserved=false,childClosed!:()=>void;
  const closed=new Promise<void>(accept=>{childClosed=accept;});
  vi.spyOn(childProcesses,'spawn').mockImplementation((...args:Parameters<typeof spawn>)=>{
    const argv=args[1] as string[];
    if(!argv.includes(join(root,'releases/synthetic/source/scripts/device-connect-native.ts')))return original(...args);
    attempts.push(argv);
    // Runtime verification still uses the pinned executable. Inject failure
    // only at the process boundary; never replace a real installation binary.
    const child=original(join(root,'SYNTHETIC_PRIVATE_MISSING_EXECUTABLE'),argv,args[2]);
    child.once('error',error=>{osErrorCode=(error as NodeJS.ErrnoException).code;});
    child.once('spawn',()=>{spawnObserved=true;});child.once('close',()=>childClosed());
    return child;
  });
  syncBuiltinESMExports();
  const failure=await connect(root,process.execPath,'connect-status',{onFrame:frame=>frames.push(frame)}).catch(error=>error);
  await closed;
  expect(osErrorCode).toBe('ENOENT');expect(spawnObserved).toBe(false);expect(attempts).toHaveLength(1);
  expect(failure).toBeInstanceOf(ConnectControlError);
  expect(failure.frame).toMatchObject({state:'error',stage:'preflight',diagnosticCode:'TZ_CONNECT_LOCAL',childStarted:false,exitCode:1});
  expect(JSON.stringify(failure.frame)).not.toContain('SYNTHETIC_PRIVATE');expect(failure.message).not.toContain(root);expect(frames).toEqual([]);
  await expect(readFile(join(root,'executor/executor-device/device-identity.json'))).rejects.toMatchObject({code:'ENOENT'});
},repeatedAclTestTimeout);

it('a malformed finish reply remains unverified after the actual child sends one registration POST and retains its local witness',async()=>{
  const root=await fixture();let requests=0;
  const server=createServer((request,response)=>{requests++;request.resume();response.writeHead(200,{'content-type':'application/json'});response.end('{}');});
  await new Promise<void>(accept=>server.listen(0,'127.0.0.1',accept));
  const origin=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
  const body=`import {mkdirSync,writeFileSync} from 'node:fs';import {join} from 'node:path';
const storage=process.env.RELAY_DEVICE_DATA_DIR;mkdirSync(storage,{recursive:true,mode:0o700});
writeFileSync(join(storage,'synthetic-registration-witness.json'),'SYNTHETIC_UNKNOWN_POST',{mode:0o600});
await fetch(${JSON.stringify(origin+'/synthetic-registration')},{method:'POST',body:'synthetic-only'});
console.log(JSON.stringify({state:'connect',stage:'registered',message:'SYNTHETIC_PRIVATE_REPLY',exitCode:0,token:'SYNTHETIC_PRIVATE_TOKEN'}));\n`;
  try{
    await prepared(root,'synthetic',body);
    const failure=await connect(root,process.execPath,'connect-finish',{onFrame:()=>{}}).catch(error=>error);
    expect(failure).toBeInstanceOf(ConnectControlError);
    expect(failure.frame).toMatchObject({state:'error',stage:'unverified',diagnosticCode:'TZ_CONNECT_REGISTRATION_PENDING',childStarted:true,exitCode:1});
    expect(JSON.stringify(failure.frame)).not.toContain('SYNTHETIC_PRIVATE');expect(failure.message).not.toContain(root);
    expect(requests).toBe(1);expect(await readFile(join(root,'executor/synthetic-registration-witness.json'),'utf8')).toBe('SYNTHETIC_UNKNOWN_POST');
    await expect(readFile(join(root,'lifecycle.lock'))).rejects.toMatchObject({code:'ENOENT'});
  }finally{await new Promise<void>((accept,reject)=>server.close(error=>error?reject(error):accept()));}
},repeatedAclTestTimeout);

it('a successful-looking reply cannot become success when the installation changes after the onboarding child actually started',async()=>{
  const root=await fixture(),current=await prepared(root,'synthetic',`import {writeFileSync} from 'node:fs';import {dirname,join} from 'node:path';
const root=dirname(process.env.RELAY_DEVICE_DATA_DIR);writeFileSync(join(root,'current.json'),'{}',{mode:0o600});
console.log(JSON.stringify({state:'connect',stage:'registered',message:'SYNTHETIC_SUCCESS_NOT_APPROVED',exitCode:0}));\n`);
  const frames:ControlFrame[]=[];
  const failure=await connect(root,process.execPath,'connect-finish',{onFrame:frame=>frames.push(frame)}).catch(error=>error);
  expect(failure).toBeInstanceOf(ConnectControlError);
  expect(failure.frame).toMatchObject({stage:'unverified',diagnosticCode:'TZ_CONNECT_REGISTRATION_PENDING',childStarted:true,exitCode:1});
  expect(frames).toEqual([]);expect(failure.message).not.toContain('SYNTHETIC_SUCCESS_NOT_APPROVED');
  expect(await readFile(join(root,'current.json'),'utf8')).toBe('{}');
  await expect(readFile(join(root,'lifecycle.lock'))).rejects.toMatchObject({code:'ENOENT'});
  await expect(readFile(join(current.dataDirectory,'server.lock'))).rejects.toMatchObject({code:'ENOENT'});
},repeatedAclTestTimeout);

it('blocks duplicate mutating onboarding under the shared lock but allows explicit read-only status',async()=>{
  const root=await fixture();await prepared(root);await file(join(root,'lifecycle.lock'),JSON.stringify({schemaVersion:1,pid:process.pid,operationId:randomUUID()}));
  await expect(connect(root,process.execPath,'connect-join',{ticket:'/synthetic/no-read',onFrame:()=>{}})).rejects.toThrow('另一个安装');
  await expect(connect(root,process.execPath,'connect-status',{onFrame:()=>{}})).resolves.toMatchObject({stage:'not_joined'});
});

it('prepares a new package over schema-1 history without executing the old dependency-unbound release or changing its data',async()=>{
  const installed=await fixture(),old=await prepared(installed,'old'),oldSource=old.sourceDirectory;
  const oldReceiptPath=join(dirname(oldSource),'prepared.json'),oldRecordPath=join(installed,'activations',old.activationId+'.json');
  const oldReceipt=JSON.parse(await readFile(oldReceiptPath,'utf8'));delete oldReceipt.dependencies;delete oldReceipt.runtime;oldReceipt.schemaVersion=1;await file(oldReceiptPath,JSON.stringify(oldReceipt));
  const oldRecord=JSON.parse(await readFile(oldRecordPath,'utf8'));delete oldRecord.preparedHash;delete oldRecord.runtimeHash;await file(oldRecordPath,JSON.stringify(oldRecord));
  const db=new DatabaseSync(join(old.dataDirectory,'data/workbench.sqlite'));db.exec(`INSERT INTO objects(kind,id,body) VALUES('user','legacy-user','{"id":"legacy-user","passwordHash":"synthetic"}')`);db.close();
  const originalData=await readFile(join(old.dataDirectory,'data/workbench.sqlite')),originalReceipt=await readFile(oldReceiptPath),originalSource=await readFile(join(oldSource,'scripts/distribution/lifecycle.ts'));
  await expect(status(installed,process.execPath)).rejects.toThrow('旧启用记录');
  const downloaded=await fixture(),fresh=await prepared(downloaded,'new'),bundle=dirname(fresh.sourceDirectory);
  for(const path of ['source/node_modules','source/apps/web/dist','prepared.json'])await rm(join(bundle,path),{recursive:true,force:true});
  const upgraded=await prepare(bundle,installed,process.execPath,undefined,{onFrame:()=>{},run:async(_runtime,args,cwd)=>{
    if(args.includes('ci'))await dependencies(dirname(cwd));else if(args.includes('build'))await file(join(cwd,'apps/web/dist/index.html'),'<main>new synthetic build</main>',0o644);return 'synthetic';
  }});
  expect(upgraded.current.releaseId).toBe('new');expect(upgraded.current.dataDirectory).not.toBe(old.dataDirectory);expect(upgraded.current.report.users).toBe(1);
  expect(await readFile(join(old.dataDirectory,'data/workbench.sqlite'))).toEqual(originalData);expect(await readFile(oldReceiptPath)).toEqual(originalReceipt);expect(await readFile(join(oldSource,'scripts/distribution/lifecycle.ts'))).toEqual(originalSource);
  expect((await status(installed,process.execPath)).history.map(item=>item.releaseId)).toEqual(['new','old']);
},repeatedAclTestTimeout);

it('runs the fixed complete PNG to WebP native check with the actual installed dependencies', async () => {
  const result = await new Promise<string>((accept, reject) => {
    const child = spawn(process.execPath, [resolve('scripts/distribution/native-dependency-check.mjs')], {
      cwd: resolve('.'), env: { PATH: dirname(process.execPath) }, stdio: ['ignore', 'pipe', 'pipe'], shell: false,
    });
    let output = ''; child.stdout.on('data', chunk => { output += chunk; }); child.stderr.resume();
    child.on('error', reject); child.on('close', code => code === 0 ? accept(output) : reject(Error('native check failed')));
  });
  expect(JSON.parse(result)).toEqual({ state: 'checked', check: 'png-webp-native', sharpVersion: '0.35.5', multipartVersion: '10.1.2' });
});

it('does not reuse an older prepared directory when a same-name package has different fixed source', async () => {
  const installed = await fixture(), old = await prepared(installed), before = await readFile(join(installed, 'current.json'));
  const database = await readFile(join(old.dataDirectory, 'data/workbench.sqlite'));
  const downloaded = await fixture(), changed = await prepared(downloaded, 'synthetic', '// a different manifest-bound native entry\n');
  for (const path of ['source/node_modules', 'source/apps/web/dist', 'prepared.json']) await rm(join(dirname(changed.sourceDirectory), path), { recursive: true, force: true });
  const execute = vi.fn(async () => 'must not execute');
  await expect(prepare(dirname(changed.sourceDirectory), installed, process.execPath, undefined, { onFrame: () => {}, run: execute })).rejects.toThrow('本次安装包内容不同');
  expect(execute).not.toHaveBeenCalled(); expect(await readFile(join(installed, 'current.json'))).toEqual(before);
  expect(await readFile(join(old.dataDirectory, 'data/workbench.sqlite'))).toEqual(database);
});

it.each([false, true])('requires a manifest-bound check and actual native execution before building attachment packages: script=%s', async includeCheck => {
  const downloaded = await fixture(), bundle = await attachmentPackage(downloaded, includeCheck), installed = await fixture();
  vi.stubEnv('NODE_OPTIONS', '--require=/synthetic/untrusted-hook.js'); vi.stubEnv('NODE_PATH', '/synthetic/global-packages');
  vi.stubEnv('SHARP_FORCE_GLOBAL_LIBVIPS', '1'); vi.stubEnv('npm_config_omit', 'optional');
  let builds = 0, checks = 0;
  await expect(prepare(bundle, installed, process.execPath, undefined, { onFrame: () => {}, run: async (runtime, args, cwd, env) => {
    expect(env.NODE_OPTIONS).toBeUndefined(); expect(env.NODE_PATH).toBeUndefined(); expect(env.SHARP_FORCE_GLOBAL_LIBVIPS).toBeUndefined(); expect(env.npm_config_omit).toBeUndefined();
    if (args.includes('ci')) { expect(args).toContain('--include=optional'); expect(args).toContain('--ignore-scripts'); await dependencies(dirname(cwd)); return 'synthetic dependency fixture without sharp'; }
    if (args[0]?.endsWith('native-dependency-check.mjs')) {
      checks++; expect(runtime).toBe(process.execPath);
      // Execute the real manifest-bound script in the candidate. This deliberately
      // incomplete fixture must fail rather than report native capability.
      return await new Promise<string>((accept, reject) => {
        const child = spawn(runtime, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], shell: false });
        let output = ''; child.stdout.on('data', chunk => { output += chunk; }); child.stderr.resume();
        child.on('error', reject); child.on('close', code => code === 0 ? accept(output) : reject(Error('candidate lacks native dependencies')));
      });
    }
    if (args.includes('build')) builds++;
    return 'synthetic';
  } })).rejects.toThrow(includeCheck ? '图片原生依赖检查未通过' : '安装包清单');
  expect(builds).toBe(0); expect(checks).toBe(includeCheck ? 1 : 0); expect((await status(installed, process.execPath)).current).toBeNull();
});

it('does not exempt retained Vite temporary content or unrelated build-time dependency changes',async()=>{
  const downloaded=await fixture(),current=await prepared(downloaded),bundle=dirname(current.sourceDirectory),installed=await fixture();
  for(const path of ['source/node_modules','source/apps/web/dist','prepared.json'])await rm(join(bundle,path),{recursive:true,force:true});
  await expect(prepare(bundle,installed,process.execPath,undefined,{onFrame:()=>{},run:async(_runtime,args,cwd)=>{
    if(args.includes('ci'))await dependencies(dirname(cwd));
    else if(args.includes('build')){await file(join(cwd,'node_modules/.vite-temp/retained-config.mjs'),'// must not become trusted',0o644);await file(join(cwd,'apps/web/dist/index.html'),'<main>synthetic</main>',0o644);}
    return 'synthetic';
  }})).rejects.toThrow('构建期间完整执行依赖发生变化');
  expect((await status(installed,process.execPath)).current).toBeNull();
  const retained=(await readdir(installed)).filter(name=>name.startsWith('candidate-'));expect(retained).toHaveLength(1);
  expect(await readFile(join(installed,retained[0],'source/node_modules/.vite-temp/retained-config.mjs'),'utf8')).toContain('must not become trusted');
});

it('preserves the fixed confirmation-cache failure code without forwarding secret fields or inventing a code',async()=>{
  const root=await fixture();await prepared(root,'synthetic',`console.log(JSON.stringify({state:'connect',stage:'unverified',message:'本机设备码回执未通过核对',diagnosticCode:'TZ_CONNECT_CONFIRMATION_CACHE',exitCode:1}));process.exitCode=1;\n`);
  const result=await connect(root,process.execPath,'connect-status',{onFrame:()=>{}});
  expect(result).toMatchObject({stage:'unverified',exitCode:1,diagnosticCode:'TZ_CONNECT_CONFIRMATION_CACHE'});expect(result).not.toHaveProperty('confirmationCode');
});

it('refuses fixed Vite config changed during dependency preparation before build and preserves the prior data and pointer',async()=>{
  const installed=await fixture(),old=await prepared(installed,'old'),before=await readFile(join(installed,'current.json')),database=await readFile(join(old.dataDirectory,'data/workbench.sqlite'));
  const downloaded=await fixture(),fresh=await prepared(downloaded,'new'),bundle=dirname(fresh.sourceDirectory);
  for(const path of ['source/node_modules','source/apps/web/dist','prepared.json'])await rm(join(bundle,path),{recursive:true,force:true});
  let builds=0;
  await expect(prepare(bundle,installed,process.execPath,undefined,{onFrame:()=>{},run:async(_runtime,args,cwd)=>{
    if(args.includes('ci')){await dependencies(dirname(cwd));await file(join(cwd,'apps/web/vite.config.ts'),'throw Error("must never execute changed config");',0o644);}
    else if(args.includes('build'))builds++;
    return 'synthetic';
  }})).rejects.toThrow('未执行构建');
  expect(builds).toBe(0);expect(await readFile(join(installed,'current.json'))).toEqual(before);expect(await readFile(join(old.dataDirectory,'data/workbench.sqlite'))).toEqual(database);
  expect((await status(installed,process.execPath)).current?.activationId).toBe(old.activationId);
});

it('returns only the exact verified installation binding and rejects expected activation drift before starting the registration child',async()=>{
 const root=await fixture(),current=await prepared(root);
 const first=await connect(root,process.execPath,'connect-status',{onFrame:()=>{}});
 const installation={releaseId:current.releaseId,version:current.version,target:current.target,sourceHash:current.sourceHash,activationId:current.activationId};
 expect(first).toMatchObject({stage:'not_joined',installation,canAutoFinish:false});
 expect(JSON.stringify(first)).not.toContain(root);
 const expectedContext={serviceOrigin:'https://synthetic.invalid',agent:'codex' as const,installation:{...installation,activationId:randomUUID()}};
 await expect(connect(root,process.execPath,'connect-finish',{expectedContext,onFrame:()=>{}})).rejects.toThrow('安装版本已变化');
 await expect(readFile(join(root,'executor/executor-device/device-identity.json'))).rejects.toMatchObject({code:'ENOENT'});
 await expect(readFile(join(root,'lifecycle.lock'))).rejects.toMatchObject({code:'ENOENT'});
},repeatedAclTestTimeout);

it('safe controller frames reject nested secret/path fields and an invented automatic finish flag',async()=>{
 for(const expression of [
  `installation:{releaseId:'synthetic',version:'0.2.0-preview.1',target:'${contractReleaseTarget}',sourceHash:'b'.repeat(64),activationId:'00000000-0000-4000-8000-000000000000',path:'/untrusted/executable'}`,
  `registrationIntent:{serviceOrigin:'https://synthetic.invalid',agent:'codex',deviceToken:'a'.repeat(64)}`,
  `canAutoFinish:true`,
 ]){
  const root=await fixture();await prepared(root,'synthetic',`console.log(JSON.stringify({state:'connect',stage:'confirmed',message:'合成测试',exitCode:0,${expression}}));\n`);
  await expect(connect(root,process.execPath,'connect-status',{onFrame:()=>{}})).rejects.toThrow(/未通过核对|绑定|自动登记/);
 }
},repeatedAclTestTimeout);

function automaticFinishDiagnostic(root:string,raw:unknown,registrations:number,metadataReads:number){
 const parsed=nativeDeviceConnectFrameSchema.safeParse(raw);
 const stage=parsed.success?parsed.data.stage.toUpperCase():'INVALID_FRAME';
 const code=parsed.success?(parsed.data.diagnosticCode?.replace('TZ_CONNECT_','')??'NONE'):'INVALID_FRAME';
 let local='UNSAFE';
 try{
  const directory=join(root,'executor','executor-device');
  const ordinary=(name:string)=>{
   try{const info=lstatSync(join(directory,name));if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1||info.size>4096)throw Error();return info.size===0?'EMPTY':'NONEMPTY';}
   catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return 'ABSENT';throw error;}
  };
  const marker=ordinary(deviceConnectFinishAttemptFilename),draft=ordinary('connection-codex.json'),receipt=ordinary('connection-codex.json.receipt');
  local=marker==='ABSENT'?'NO_MARKER':draft==='ABSENT'?'MARKER_ONLY':draft==='EMPTY'?'EMPTY_DRAFT':
   receipt==='EMPTY'?'EMPTY_RECEIPT':receipt==='NONEMPTY'?(metadataReads===0?'RECEIPT_BEFORE_METADATA':'RECEIPT_AFTER_METADATA'):
   registrations===0?'DRAFT_BEFORE_POST':'POST_WITHOUT_RECEIPT';
 }catch{/* Fixed metadata-only diagnosis; never read or echo a private body. */}
 const countTag=(count:number)=>count===0?'NONE':count===1?'ONE':'MULTIPLE';
 return ['TZ_AUTO_DISPATCHER_FINISH',`TZ_AUTO_FINISH_STAGE_${stage}`,`TZ_AUTO_FINISH_CODE_${code}`,
  `TZ_AUTO_FINISH_LOCAL_${local}`,`TZ_AUTO_FINISH_POST_${countTag(registrations)}`,`TZ_AUTO_FINISH_METADATA_${countTag(metadataReads)}`].join(' ');
}

it('the verified prepared dispatcher binds a single claim and automatically finishes only after actual webpage approval, with no repeated registration',async()=>{
 const root=await fixture(),current=await prepared(root),deviceId=randomUUID(),connectionId=randomUUID();
 let approved=false,claims=0,registrations=0,metadataReads=0;
 const paths:string[]=[],server=createServer(async(request,response)=>{
  const path=request.url!;paths.push(path);
  let chunks='';for await(const data of request)chunks+=data;const body=chunks?JSON.parse(chunks):undefined;
  let result:unknown;
  if(path==='/executor/v1/claim'){claims++;result={deviceId,confirmationCode:'A1B2C3D4',state:'awaiting_approval'};}
  else if(path.endsWith('/onboarding-status'))result={deviceId,state:approved?'active':'awaiting_approval',canConfirm:!approved,expiresAt:new Date(Date.now()+60_000).toISOString()};
  else if(path===`/executor/v1/devices/${deviceId}`){
   if(!approved){response.writeHead(401);response.end();return;}
   result={deviceId,ownerId:'synthetic-owner',lastSequence:0,expiresAt:new Date(Date.now()+86_400_000).toISOString(),executionAuthorized:false};
  }else if(path.endsWith('/connections')){registrations++;result={deviceId,connectionId,localConnectionId:body.localConnectionId,configVersion:1,executionAuthorized:false};}
  else if(path.endsWith('/connections/'+connectionId)){metadataReads++;result={connectionId,configVersion:1,agent:'codex',state:'disabled',inspection:null};}
  else{response.writeHead(404);response.end();return;}
  response.writeHead(200,{'content-type':'application/json'});response.end(JSON.stringify(result));
 });
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 const origin=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
 const installation={releaseId:current.releaseId,version:current.version,target:current.target,sourceHash:current.sourceHash,activationId:current.activationId};
 const expectedContext={serviceOrigin:origin,agent:'codex' as const,installation},ticket=join(root,'本人 接入票.json');
 await file(ticket,JSON.stringify({version:1,serviceOrigin:origin,agent:'codex',name:'本人 Codex',pairingId:randomUUID(),pairingToken:'a'.repeat(64),expiresAt:new Date(Date.now()+300_000).toISOString()}));
 try{
  expect(await connect(root,process.execPath,'connect-join',{ticket,expectedContext,onFrame:()=>{}}),'TZ_AUTO_DISPATCHER_JOIN').toMatchObject({stage:'awaiting_confirmation',registrationIntent:expectedContext,canAutoFinish:false});
  expect(await connect(root,process.execPath,'connect-finish',{expectedContext,onFrame:()=>{}}),'TZ_AUTO_DISPATCHER_UNAPPROVED').toMatchObject({diagnosticCode:'TZ_CONNECT_FINISH',exitCode:1});
  expect(registrations,'TZ_AUTO_DISPATCHER_UNAPPROVED').toBe(0);approved=true;
  expect(await connect(root,process.execPath,'connect-status',{onFrame:()=>{}}),'TZ_AUTO_DISPATCHER_APPROVED_STATUS').toMatchObject({stage:'confirmed',canAutoFinish:true,installation,registrationIntent:expectedContext});
  const firstFinish=await connect(root,process.execPath,'connect-finish',{expectedContext,onFrame:()=>{}});
  expect(firstFinish,automaticFinishDiagnostic(root,firstFinish,registrations,metadataReads)).toMatchObject({stage:'registered',canAutoFinish:false});
  expect(await connect(root,process.execPath,'connect-status',{onFrame:()=>{}}),'TZ_AUTO_DISPATCHER_RECEIPT').toMatchObject({stage:'registered',canAutoFinish:false});
  expect(await connect(root,process.execPath,'connect-finish',{expectedContext,onFrame:()=>{}}),'TZ_AUTO_DISPATCHER_REPEAT').toMatchObject({stage:'registered'});
  expect(claims,'TZ_AUTO_DISPATCHER_NO_EXTRA_REQUEST').toBe(1);expect(registrations,'TZ_AUTO_DISPATCHER_NO_EXTRA_REQUEST').toBe(1);expect(paths.every(path=>!/(?:task|grant|inspection|heartbeat)/.test(path)),'TZ_AUTO_DISPATCHER_NO_EXTRA_REQUEST').toBe(true);
  const db=new DatabaseSync(join(current.dataDirectory,'data/workbench.sqlite'),{readOnly:true});
  try{expect(db.prepare("SELECT count(*) AS total FROM objects WHERE kind='run'").get(),'TZ_AUTO_DISPATCHER_NO_EXECUTION').toEqual({total:0});}finally{db.close();}
 }finally{await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}
},process.platform==='win32'?180_000:longWorkflowTestTimeout);
