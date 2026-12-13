import { createStableServiceResolver,type StableServicePublication } from '../scripts/resolve-stable-service.mjs';
import {acquireStableServiceLease,assertStableServiceMaintenanceLease} from '../scripts/stable-service-lease.mjs';
import { setFixtureMode, fixtureSymlink, fixtureNativePermissions } from './private-storage-fixture.js';
import { afterEach, expect, it, vi } from 'vitest';
import { chmod, copyFile, link, mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';

// Real NTFS audits spawn fixed PowerShell per path; allow this bounded fixture work.
if (process.platform === 'win32') vi.setConfig({testTimeout:120_000});
const roots: string[] = [];
const resolver = resolve('scripts/resolve-stable-service.mjs');
const sourceRelative = '.local/checkpoints/stable-test/previous-source/product creation';
const sourceRef = '2d03b009a4f40c7a4fd5d7d969abf1462a8e4e9d';
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { force: true, recursive: true }); });
async function file(path: string, value: string, mode = 0o600) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, value, { mode }); setFixtureMode(path, mode);
}
async function fixture() {
  const root = await mkdtemp(join(await realpath(tmpdir()), '同舟 stable ')); roots.push(root);
  setFixtureMode(root, 0o700);
  const source = join(root, sourceRelative);
  await file(join(source, 'package.json'), '{"type":"module"}');
  await file(join(source, 'package-lock.json'), '{"lockfileVersion":3}');
  await file(join(source, 'apps/server/src/main.ts'), 'export const version = "stable";');
  await file(join(source, 'apps/web/dist/index.html'), '<main>stable view</main>');
  await file(join(source, 'node_modules/tsx/package.json'), '{"type":"module"}');
  await file(join(source, 'node_modules/tsx/dist/loader.mjs'), 'export {};');
  return { root, source, metadata: join(root, '.local/stable-service.json') };
}
const contract = createStableServiceResolver(fixtureNativePermissions);
async function run(args: string[], entry = resolver, command = process.execPath, actualDefault = false) {
  if (process.platform === 'win32' && !actualDefault && entry === resolver && command === process.execPath) {
    const [action, ...flags] = args, options = new Map<string, string>();
    const allowed = action === 'switch' ? ['--root','--source','--source-ref','--data','--expected-metadata-hash']
      : action === 'create' ? ['--root','--source','--source-ref'] : action==='preview'?['--root']:['--root','--field'];
    // Invalid CLI arguments still go through the actual shipped parser below.
    const valid = ['resolve','preview','create','switch'].includes(action) && flags.length % 2 === 0 && flags.every((value,index)=>index % 2 !== 0 || allowed.includes(value));
    for (let i=0; i<flags.length; i+=2) options.set(flags[i],flags[i+1]);
    if (valid && options.has('--root') && (action !== 'create' || options.has('--source') && options.has('--source-ref'))) {
      try {
        const result = action === 'switch'
          ? await contract.switchStableService(options.get('--root')!, options.get('--source')!, options.get('--source-ref')!, options.get('--data')!, options.get('--expected-metadata-hash')!)
          : action === 'create'
          ? await contract.createStableService(options.get('--root')!, options.get('--source')!, options.get('--source-ref')!)
          : action==='preview'?await contract.previewStableService(options.get('--root')!)
          : await contract.resolveStableService(options.get('--root')!);
        return {code:0,out:JSON.stringify(result),error:''};
      } catch { return {code:1,out:'',error:'稳定服务检查失败；未改用当前源码'}; }
    }
  }
  return new Promise<{ code: number | null; out: string; error: string }>((accept, reject) => {
    const child = spawn(command, [entry, ...args], { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', error = '';
    child.stdout.on('data', bytes => out += String(bytes)); child.stderr.on('data', bytes => error += String(bytes));
    child.once('error', reject); child.once('close', code => accept({ code, out, error }));
  });
}
async function select(root: string) {
  const result = await run(['create', '--root', root, '--source', sourceRelative, '--source-ref', sourceRef]);
  expect(result.error).toBe(''); expect(result.code).toBe(0); return JSON.parse(result.out);
}
async function denied(root: string) {
  const result = await run(['resolve', '--root', root]);
  expect(result.code).toBe(1); expect(result.out).toBe(''); expect(result.error).toContain('未改用当前源码');
}

const newSourceRelative = '.local/stable-services/candidate/source';
const newDataRelative = '.local/daily-data/candidate/data';
const metadataHash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
async function updateFixture() {
  const old = await fixture(); await select(old.root);
  const source = join(old.root, newSourceRelative), data = join(old.root, newDataRelative);
  for (const path of ['package.json', 'package-lock.json', 'apps/server/src/main.ts', 'apps/web/dist/index.html',
    'node_modules/tsx/package.json', 'node_modules/tsx/dist/loader.mjs']) await file(join(source, path), await readFile(join(old.source, path), 'utf8'));
  await file(join(old.root, '.local/data/workbench.sqlite'), 'original database');
  await file(join(data, 'data/workbench.sqlite'), 'independently migrated database');
  const bytes = await readFile(old.metadata);
  return { ...old, candidate: source, data, oldBytes: bytes, expectedHash: metadataHash(bytes) };
}
async function switchToCandidate(f: Awaited<ReturnType<typeof updateFixture>>, expected = f.expectedHash) {
  return contract.switchStableService(f.root, newSourceRelative, 'a'.repeat(40), newDataRelative, expected);
}

it('atomically selects protocol-gated schema3 data and keeps the exact schema1 record', async () => {
  const f = await updateFixture();
  const oldDatabase = await readFile(join(f.root, '.local/data/workbench.sqlite'));
  const selected = await switchToCandidate(f);
  expect(selected).toMatchObject({ stable: true, sourceDirectory: f.candidate, dataDirectory: f.data, sourceRef: 'a'.repeat(40) });
  expect(await readFile(selected.previousMetadataPath!)).toEqual(f.oldBytes);
  expect(await readFile(join(f.root, '.local/data/workbench.sqlite'))).toEqual(oldDatabase);
  expect(JSON.parse(await readFile(f.metadata, 'utf8'))).toMatchObject({ schemaVersion: 3, dataDirectory: newDataRelative,minLaunchProtocol:'lease-v1' });
  await expect(contract.resolveStableService(f.root)).rejects.toThrow('lease-v1');
  expect(await contract.previewStableService(f.root)).toMatchObject({state:'preview',launchAuthorized:false,sourceDirectory:f.candidate,dataDirectory:f.data,minLaunchProtocol:'lease-v1'});
  await expect(readFile(join(f.root, '.local/stable-service-upgrade.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(switchToCandidate(f)).rejects.toThrow('原稳定选择已变化');
});

it.each(['old active', 'candidate active', 'unknown pid', 'upgrade locked', 'stale selector', 'candidate source changed', 'candidate dependency changed'] as const)
('failed switch preserves the original selection and both databases: %s', async reason => {
  const f = await updateFixture();
  const oldData = join(f.root, '.local');
  if (reason === 'old active') await file(join(oldData, 'server.lock'), JSON.stringify({ pid: process.pid }));
  if (reason === 'candidate active') await file(join(f.data, 'server.lock'), JSON.stringify({ pid: process.pid }));
  if (reason === 'unknown pid') await file(join(f.data, 'server.lock'), JSON.stringify({ pid: 'invalid' }));
  if (reason === 'upgrade locked') await file(join(oldData, 'stable-service-upgrade.lock'), 'existing maintenance owner');
  // A broken/missing candidate fails before publication. Existing selected
  // source/dependency changes are checked independently below.
  if (reason === 'candidate source changed') await rm(join(f.candidate, 'apps/web/dist/index.html'));
  if (reason === 'candidate dependency changed') fixtureSymlink(join(f.root, 'outside'), join(f.candidate, 'node_modules/tsx/dist/changed.mjs'));
  const before = await Promise.all([readFile(f.metadata), readFile(join(oldData, 'data/workbench.sqlite')), readFile(join(f.data, 'data/workbench.sqlite'))]);
  await expect(switchToCandidate(f, reason === 'stale selector' ? 'f'.repeat(64) : f.expectedHash)).rejects.toThrow();
  expect(await Promise.all([readFile(f.metadata), readFile(join(oldData, 'data/workbench.sqlite')), readFile(join(f.data, 'data/workbench.sqlite'))])).toEqual(before);
  if (reason !== 'upgrade locked') await expect(readFile(join(oldData, 'stable-service-upgrade.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('does not remove stopped service receipts and rejects a concurrent updater before it can replace the selector', async () => {
  const f = await updateFixture();
  for (const data of [join(f.root, '.local'), f.data]) await file(join(data, 'server.lock'), JSON.stringify({ pid: 2147483647 }));
  const results = await Promise.allSettled([switchToCandidate(f), switchToCandidate(f)]);
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
  expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
  for (const data of [join(f.root, '.local'), f.data]) expect(JSON.parse(await readFile(join(data, 'server.lock'), 'utf8'))).toEqual({ pid: 2147483647 });
});

it('checks the original metadata again at publication and never overwrites a change made during candidate verification', async () => {
  const f = await updateFixture(); let replaced = false;
  const externalBytes = Buffer.concat([f.oldBytes, Buffer.from('\n')]);
  const guarded = createStableServiceResolver(async (path, privatePath) => {
    await fixtureNativePermissions(path, privatePath);
    if (!replaced && path === join(f.candidate, 'apps/server/src/main.ts')) {
      replaced = true; await writeFile(f.metadata, externalBytes);
    }
  });
  await expect(guarded.switchStableService(f.root, newSourceRelative, 'a'.repeat(40), newDataRelative, f.expectedHash)).rejects.toThrow('原稳定选择在切换期间变化');
  expect(await readFile(f.metadata)).toEqual(externalBytes);
  await expect(readFile(join(f.root, '.local/stable-service-upgrade.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it.skipIf(process.platform==='win32')('held publication repeats the final CAS without releasing its caller lease after an external selector change',async()=>{
  const f=await updateFixture(),lease=await acquireStableServiceLease(f.root,{purpose:'adopt'}),receipt=await readFile(join(f.root,'.local/stable-service-upgrade.lock'));
  let changed=false;const external=Buffer.concat([f.oldBytes,Buffer.from('\n')]);
  const guarded=createStableServiceResolver(async(path,privatePath)=>{
    await fixtureNativePermissions(path,privatePath);
    if(!changed&&path===join(f.candidate,'apps/server/src/main.ts')){changed=true;await writeFile(f.metadata,external);}
  });
  await expect(guarded.publishStableServiceUnderLease(f.root,{operationId:lease.lease.operationId,sourceDirectory:newSourceRelative,sourceRef:'a'.repeat(40),dataDirectory:newDataRelative,expectedMetadataHash:f.expectedHash},lease)).rejects.toThrow('原稳定选择在切换期间变化');
  expect(changed).toBe(true);expect(await readFile(f.metadata)).toEqual(external);expect(await readFile(join(f.root,'.local/stable-service-upgrade.lock'))).toEqual(receipt);
  await assertStableServiceMaintenanceLease(f.root,lease,lease.lease.operationId);await lease.release();
});

it.skipIf(process.platform==='win32')('held publication binds both prechecked source and execution dependency hashes without persisting caller permits',async()=>{
  const f=await updateFixture(),lease=await acquireStableServiceLease(f.root,{purpose:'adopt'}),checked=await contract.inspectStableServiceSource(f.root,newSourceRelative);
  const request:StableServicePublication={operationId:lease.lease.operationId,sourceDirectory:newSourceRelative,sourceRef:'a'.repeat(40),dataDirectory:newDataRelative,
    expectedMetadataHash:f.expectedHash,expectedSourceHash:checked.sourceHash,expectedDependencyHash:metadataHash(JSON.stringify(checked.dependencies))};
  const selected=await contract.publishStableServiceUnderLease(f.root,request,lease),record=JSON.parse(await readFile(f.metadata,'utf8'));
  expect(record).toMatchObject({schemaVersion:3,sourceHash:request.expectedSourceHash,dependencies:checked.dependencies});
  expect(Object.keys(record)).not.toContain('expectedSourceHash');expect(Object.keys(record)).not.toContain('expectedDependencyHash');
  expect(await readFile(selected.previousMetadataPath!)).toEqual(f.oldBytes);
  await assertStableServiceMaintenanceLease(f.root,lease,lease.lease.operationId);await lease.release();
});

it.skipIf(process.platform==='win32').each(['only source','only dependency','bad source','bad dependency'] as const)('held publication refuses %s as an incomplete or malformed expected graph',async reason=>{
  const f=await updateFixture(),lease=await acquireStableServiceLease(f.root,{purpose:'adopt'}),checked=await contract.inspectStableServiceSource(f.root,newSourceRelative),lock=join(f.root,'.local/stable-service-upgrade.lock'),receipt=await readFile(lock);
  const request:StableServicePublication={operationId:lease.lease.operationId,sourceDirectory:newSourceRelative,sourceRef:'a'.repeat(40),dataDirectory:newDataRelative,
    expectedMetadataHash:f.expectedHash,expectedSourceHash:checked.sourceHash,expectedDependencyHash:metadataHash(JSON.stringify(checked.dependencies))};
  if(reason==='only source')delete request.expectedDependencyHash;
  if(reason==='only dependency')delete request.expectedSourceHash;
  if(reason==='bad source')request.expectedSourceHash='A'.repeat(64);
  if(reason==='bad dependency')request.expectedDependencyHash='f'.repeat(63);
  await expect(contract.publishStableServiceUnderLease(f.root,request,lease)).rejects.toThrow();
  expect(await readFile(f.metadata)).toEqual(f.oldBytes);expect(await readFile(lock)).toEqual(receipt);
  await assertStableServiceMaintenanceLease(f.root,lease,lease.lease.operationId);await lease.release();
});

it.skipIf(process.platform==='win32').each([
  ['source','before publication'],['dependency','before publication'],
  ['source','initial capture'],['dependency','initial capture'],
  ['source','final capture'],['dependency','final capture'],
] as const)('held publication rejects a %s change at %s after caller precheck and keeps its old selector and actual lease',async(kind,phase)=>{
  const f=await updateFixture(),lease=await acquireStableServiceLease(f.root,{purpose:'adopt'}),checked=await contract.inspectStableServiceSource(f.root,newSourceRelative),lock=join(f.root,'.local/stable-service-upgrade.lock'),receipt=await readFile(lock);
  const request:StableServicePublication={operationId:lease.lease.operationId,sourceDirectory:newSourceRelative,sourceRef:'a'.repeat(40),dataDirectory:newDataRelative,
    expectedMetadataHash:f.expectedHash,expectedSourceHash:checked.sourceHash,expectedDependencyHash:metadataHash(JSON.stringify(checked.dependencies))};
  const path=join(f.candidate,kind==='source'?'apps/server/src/main.ts':'node_modules/tsx/dist/loader.mjs'),before=await Promise.all([readFile(join(f.root,'.local/data/workbench.sqlite')),readFile(join(f.data,'data/workbench.sqlite'))]);
  // Equal-sized replacement passes the existing inode/size read guard, so
  // this proves the prechecked/final graph hash checks rather than that guard.
  const replacement=Buffer.alloc((await readFile(path)).length,0x78),alter=()=>writeFile(path,replacement);let seen=0,changed=false;
  if(phase==='before publication'){await alter();changed=true;}
  const guarded=createStableServiceResolver(async(current,privatePath)=>{
    await fixtureNativePermissions(current,privatePath);
    if(current===path&&++seen===(phase==='initial capture'?1:2)&&phase!=='before publication'){await alter();changed=true;}
  });
  await expect(guarded.publishStableServiceUnderLease(f.root,request,lease)).rejects.toThrow(phase==='final capture'?'候选源码或执行依赖在发布前变化':'维护发布源码或依赖与预检摘要不一致');
  expect(changed).toBe(true);expect(await readFile(f.metadata)).toEqual(f.oldBytes);expect(await readFile(lock)).toEqual(receipt);
  expect(await Promise.all([readFile(join(f.root,'.local/data/workbench.sqlite')),readFile(join(f.data,'data/workbench.sqlite'))])).toEqual(before);
  await assertStableServiceMaintenanceLease(f.root,lease,lease.lease.operationId);await lease.release();
});

it('no CLI command or additional lease/skip parameter enables held publication',async()=>{
  const f=await updateFixture();
  for(const args of [['publish-under-lease','--root',f.root],['switch','--root',f.root,'--lease',f.expectedHash],['switch','--root',f.root,'--skip-idle','true']])expect((await run(args)).code).toBe(1);
  expect(await readFile(f.metadata)).toEqual(f.oldBytes);
});

it.each(['absolute', 'escape', 'original root', 'data link', 'database link', 'database hardlink', 'public database', 'public data directory', 'original source changed'] as const)
('refuses unsafe new data or changed original source during maintenance: %s', async reason => {
  const f = await updateFixture(); let target = newDataRelative;
  if (reason === 'absolute') target = f.data;
  if (reason === 'escape') target = '.local/daily-data/../../outside/data';
  if (reason === 'original root') target = '.local';
  if (reason === 'data link') {
    await rm(f.data, { recursive: true }); fixtureSymlink(join(f.root, '.local'), f.data);
  }
  const database = join(f.data, 'data/workbench.sqlite');
  if (reason === 'database link') { await rm(database); fixtureSymlink(join(f.root, '.local/data/workbench.sqlite'), database); }
  if (reason === 'database hardlink') { await rm(database); await link(join(f.root, '.local/data/workbench.sqlite'), database); }
  if (reason === 'public database') setFixtureMode(database, 0o644);
  if (reason === 'public data directory') setFixtureMode(f.data, 0o755);
  if (reason === 'original source changed') await writeFile(join(f.source, 'apps/server/src/main.ts'), 'export const changed = true;');
  await expect(contract.switchStableService(f.root, newSourceRelative, 'a'.repeat(40), target, f.expectedHash)).rejects.toThrow();
  expect(await readFile(f.metadata)).toEqual(f.oldBytes);
});

it('schema3 preview is explicitly read-only while default resolve and arbitrary protocol CLI arguments refuse it', async () => {
  const f = await updateFixture();
  const switched = await run(['switch', '--root', f.root, '--source', newSourceRelative, '--source-ref', 'a'.repeat(40),
    '--data', newDataRelative, '--expected-metadata-hash', f.expectedHash]);
  expect(switched.code).toBe(0); expect(JSON.parse(switched.out)).toMatchObject({ dataDirectory: f.data });
  await denied(f.root);
  const before=await readFile(f.metadata),database=await readFile(join(f.data,'data/workbench.sqlite'));
  const preview=await run(['preview','--root',f.root]);expect(preview.code).toBe(0);
  expect(JSON.parse(preview.out)).toMatchObject({state:'preview',launchAuthorized:false,minLaunchProtocol:'lease-v1',sourceDirectory:f.candidate,dataDirectory:f.data});
  for(const args of [['resolve','--root',f.root,'--protocol','lease-v1'],['resolve','--root',f.root,'--lease',f.expectedHash],['preview','--root',f.root,'--field','dataDirectory']])expect((await run(args)).code).toBe(1);
  expect(await readFile(f.metadata)).toEqual(before);expect(await readFile(join(f.data,'data/workbench.sqlite'))).toEqual(database);
  await rm(join(f.data, 'data/workbench.sqlite')); await denied(f.root);
  expect((await run(['preview','--root',f.root])).code).toBe(1);
  expect((await run(['switch', '--root', f.root, '--command', 'anything'])).code).toBe(1);
});

it('legacy schema2 stays readable and exact v2/v3 history survives two explicit updates',async()=>{
  const f=await updateFixture(),oldDataRelative='.local/daily-data/legacy/data';await file(join(f.root,oldDataRelative,'data/workbench.sqlite'),'synthetic legacy v2 database');
  const legacy={...JSON.parse(f.oldBytes.toString()),schemaVersion:2,dataDirectory:oldDataRelative},bytes=Buffer.from(JSON.stringify(legacy)+'\n');await writeFile(f.metadata,bytes);
  expect(await contract.resolveStableService(f.root)).toMatchObject({sourceDirectory:f.source,dataDirectory:join(f.root,oldDataRelative)});
  const first=await switchToCandidate(f,metadataHash(bytes));expect(await readFile(first.previousMetadataPath!)).toEqual(bytes);
  const firstBytes=await readFile(f.metadata),nextDataRelative='.local/daily-data/next/data';await file(join(f.root,nextDataRelative,'data/workbench.sqlite'),'synthetic next v3 database');
  const second=await contract.switchStableService(f.root,newSourceRelative,'b'.repeat(40),nextDataRelative,metadataHash(firstBytes));
  expect(await readFile(second.previousMetadataPath!)).toEqual(firstBytes);
  expect(await contract.inspectStableServicePredecessor(f.root,metadataHash(await readFile(f.metadata)))).toMatchObject({sourceDirectory:f.candidate,dataDirectory:join(f.root,nextDataRelative)});
  await denied(f.root);
});

it.each(['missing protocol','wrong protocol','legacy extra protocol','array protocol','unknown field'] as const)('schema3 rejects %s in preview and maintenance without touching data',async reason=>{
  const f=await updateFixture();await switchToCandidate(f);const record=JSON.parse(await readFile(f.metadata,'utf8')),database=await readFile(join(f.data,'data/workbench.sqlite'));
  if(reason==='missing protocol')delete record.minLaunchProtocol;
  if(reason==='wrong protocol')record.minLaunchProtocol='legacy';
  if(reason==='legacy extra protocol')record.schemaVersion=2;
  if(reason==='array protocol')record.minLaunchProtocol=['lease-v1'];
  if(reason==='unknown field')record.startBypass=true;
  await writeFile(f.metadata,JSON.stringify(record));
  await expect(contract.previewStableService(f.root)).rejects.toThrow('元数据格式不兼容');
  await expect(contract.inspectStableServicePredecessor(f.root)).rejects.toThrow('元数据格式不兼容');
  expect(await readFile(join(f.data,'data/workbench.sqlite'))).toEqual(database);
});

it('absence keeps the original checkout; selected stable files and isolated dependencies survive candidate edits', async () => {
  const { root, source, metadata } = await fixture();
  const absent = await run(['resolve', '--root', root]);
  expect(JSON.parse(absent.out)).toMatchObject({ stable: false, sourceDirectory: root, dataDirectory: join(root, '.local') });
  const selected = await select(root);
  expect(selected).toMatchObject({ stable: true, sourceDirectory: source, dataDirectory: join(root, '.local'), sourceRef });
  const record = JSON.parse(await readFile(metadata, 'utf8'));
  expect(record.dependencies.mode).toBe('isolated');
  expect(record.files.some((entry: { path: string }) => entry.path.startsWith('node_modules/'))).toBe(false);
  await file(join(root, 'apps/server/src/main.ts'), 'throw Error("candidate cannot start");');
  await file(join(root, 'node_modules/tsx/dist/loader.mjs'), 'throw Error("candidate dependency cannot start");');
  const result = await run(['resolve', '--root', root]);
  expect(result.code).toBe(0); expect(JSON.parse(result.out)).toEqual(selected);
});

it.each(['change', 'add', 'remove'] as const)('fails closed when a selected stable file changes: %s', async action => {
  const { root, source } = await fixture(); await select(root);
  const filePath = join(source, 'apps/server/src/main.ts');
  if (action === 'change') await writeFile(filePath, 'export const version = "changed";');
  else if (action === 'remove') await rm(filePath);
  else await file(join(source, 'apps/server/src/extra.ts'), 'export {};');
  await denied(root);
});

it('rejects a malformed, public, symlinked or hard-linked metadata file instead of falling back', async () => {
  const { root, metadata } = await fixture(); await select(root);
  const record = await readFile(metadata, 'utf8');
  setFixtureMode(metadata, 0o644); await denied(root); setFixtureMode(metadata, 0o600);
  await writeFile(metadata, '{"format":"unsupported"}'); await denied(root); await writeFile(metadata, record);
  const other = join(root, '.local/metadata-copy.json'); await file(other, record);
  await rm(metadata); fixtureSymlink(other, metadata); await denied(root);
  await rm(metadata); await link(other, metadata); await denied(root);
});

it('rejects unsafe source paths, source links, writable source and private data mixed into source', async () => {
  const { root, source } = await fixture();
  for (const path of ['/arbitrary/source', '.local/checkpoints/../../outside', '.local/data']) {
    const result = await run(['create', '--root', root, '--source', path, '--source-ref', sourceRef]); expect(result.code).toBe(1);
  }
  fixtureSymlink(join(source, 'package.json'), join(source, 'linked.json'));
  expect((await run(['create', '--root', root, '--source', sourceRelative, '--source-ref', sourceRef])).code).toBe(1);
  await rm(join(source, 'linked.json'));
  setFixtureMode(join(source, 'package.json'), 0o664);
  expect((await run(['create', '--root', root, '--source', sourceRelative, '--source-ref', sourceRef])).code).toBe(1);
  setFixtureMode(join(source, 'package.json'), 0o600);
  await file(join(source, '.local/data/private.json'), 'synthetic private data');
  expect((await run(['create', '--root', root, '--source', sourceRelative, '--source-ref', sourceRef])).code).toBe(1);
  await rm(join(source, '.local'), { recursive: true });
  setFixtureMode(join(root, '.local'), 0o777);
  expect((await run(['create', '--root', root, '--source', sourceRelative, '--source-ref', sourceRef])).code).toBe(1);
});

it('checks the isolated loader and lock hash and refuses replacement or arbitrary metadata commands', async () => {
  const { root, source, metadata } = await fixture(); await select(root);
  await writeFile(join(source, 'node_modules/tsx/dist/loader.mjs'), 'export const changed = true;'); await denied(root);
  await writeFile(join(source, 'node_modules/tsx/dist/loader.mjs'), 'export {};');
  const original = await readFile(metadata, 'utf8');
  const record = JSON.parse(original); record.command = 'arbitrary command'; await writeFile(metadata, JSON.stringify(record)); await denied(root);
  await writeFile(metadata, original);
  expect((await run(['create', '--root', root, '--source', sourceRelative, '--source-ref', sourceRef])).code).toBe(1);
  expect(await readFile(metadata, 'utf8')).toBe(original);
  expect((await run(['resolve', '--root', root, '--command', 'anything'])).code).toBe(1);
});

it('refuses shared dependency trees even when linked to the original checkout', async () => {
  const { root, source } = await fixture();
  await rm(join(source, 'node_modules'), { recursive: true });
  await file(join(root, 'node_modules/tsx/package.json'), '{"type":"module"}');
  await file(join(root, 'node_modules/tsx/dist/loader.mjs'), 'export {};');
  for (const path of [join(root, 'node_modules'), join(root, 'outside-node_modules')]) {
    fixtureSymlink(path, join(source, 'node_modules'));
    expect((await run(['create', '--root', root, '--source', sourceRelative, '--source-ref', sourceRef])).code).toBe(1);
    await rm(join(source, 'node_modules'));
  }
});

it.each(['tsx chunk', 'other module', 'executable mode', 'new module'] as const)('binds the whole isolated dependency tree: %s', async kind => {
  const { root, source } = await fixture();
  await file(join(source, 'node_modules/tsx/dist/chunk.mjs'), 'export {};');
  await file(join(source, 'node_modules/other-module/index.mjs'), 'export {};');
  await file(join(source, 'node_modules/native/bin'), 'synthetic executable', 0o700);
  await select(root);
  if (kind === 'tsx chunk') await writeFile(join(source, 'node_modules/tsx/dist/chunk.mjs'), 'export const changed = true;');
  else if (kind === 'other module') await writeFile(join(source, 'node_modules/other-module/index.mjs'), 'export const changed = true;');
  else if (kind === 'executable mode') setFixtureMode(join(source, 'node_modules/native/bin'), process.platform === 'win32' ? 0o666 : 0o600);
  else await file(join(source, 'node_modules/new-module/index.mjs'), 'export {};');
  await denied(root);
});

it('accepts fixed stable npm workspace and internal bin links, binding their exact targets', async () => {
  const { root, source, metadata } = await fixture();
  await file(join(source, 'apps/server/package.json'), '{"name":"@relay/server","synthetic":true}');
  await file(join(source, 'node_modules/tsx/dist/cli.mjs'), 'export {};');
  await mkdir(join(source, 'node_modules/.bin'), { recursive: true, mode: 0o700 });
  await mkdir(join(source, 'node_modules/@relay'), { recursive: true, mode: 0o700 });
  fixtureSymlink('../tsx/dist/cli.mjs', join(source, 'node_modules/.bin/tsx'));
  fixtureSymlink('../../apps/server', join(source, 'node_modules/@relay/server'));
  if (process.platform === 'win32') {
    // Node's real Windows symlinks store backslashes. The Mac stable-source
    // contract requires fixed POSIX targets; the authority seam does not
    // change that protocol or authorize the shipped Windows CLI.
    expect(await readlink(join(source, 'node_modules/.bin/tsx'))).toBe('..\\tsx\\dist\\cli.mjs');
    expect(await readlink(join(source, 'node_modules/@relay/server'))).toBe('..\\..\\apps\\server');
    await expect(contract.createStableService(root, sourceRelative, sourceRef)).rejects.toThrow('稳定依赖不是受控相对链接');
    const actual = await run(['create', '--root', root, '--source', sourceRelative, '--source-ref', sourceRef], resolver, process.execPath, true);
    expect(actual.code).toBe(1); expect(actual.error).toContain('尚未支持 Windows');
    await expect(readFile(metadata)).rejects.toMatchObject({code:'ENOENT'});
    return;
  }
  await select(root);
  const record = JSON.parse(await readFile(metadata, 'utf8'));
  expect(record.dependencies).toMatchObject({ mode: 'isolated', fileCount: 5, treeHash: expect.stringMatching(/^[a-f0-9]{64}$/) });
  await rm(join(source, 'node_modules/.bin/tsx'));
  fixtureSymlink('../tsx/dist/loader.mjs', join(source, 'node_modules/.bin/tsx')); await denied(root);
});

it.each(['absolute', 'escape', 'hardlink', 'writable', 'cycle'] as const)('rejects unsafe isolated dependency: %s', async kind => {
  const { root, source } = await fixture();
  const dependencies = join(source, 'node_modules');
  if (kind === 'hardlink') await link(join(dependencies, 'tsx/dist/loader.mjs'), join(dependencies, 'shared.mjs'));
  else if (kind === 'writable') setFixtureMode(join(dependencies, 'tsx/dist/loader.mjs'), 0o664);
  else {
    const target = kind === 'absolute' ? join(dependencies, 'tsx/dist/loader.mjs') : kind === 'escape' ? '../package.json' : 'linked';
    fixtureSymlink(target, join(dependencies, 'linked'));
  }
  expect((await run(['create', '--root', root, '--source', sourceRelative, '--source-ref', sourceRef])).code).toBe(1);
});

it('ignores only exact private Host runtime receipts; public Host changes and unsafe receipt permissions stop startup', async () => {
  const { root, source, metadata } = await fixture();
  const host = join(source, '.local/zcode-host-stable-2d03-recovery');
  await file(join(host, 'start-host.mjs'), 'export const publicHost = true;');
  for (const path of ['host-process.json', 'host-workspace.json', 'host-startup.json', 'host-startup.lock', 'host-access-token', 'host.log']) await file(join(host, path), 'synthetic runtime receipt');
  await select(root);
  const record = JSON.parse(await readFile(metadata, 'utf8'));
  expect(record.files.filter((entry: { path: string }) => entry.path.includes('zcode-host')).map((entry: { path: string }) => entry.path))
    .toEqual(['.local/zcode-host-stable-2d03-recovery/start-host.mjs']);
  await writeFile(join(host, 'host-process.json'), 'synthetic new PID');
  await writeFile(join(host, 'host-startup.json'), 'synthetic closed launch');
  expect((await run(['resolve', '--root', root])).code).toBe(0);
  setFixtureMode(join(host, 'host-access-token'), 0o644); await denied(root); setFixtureMode(join(host, 'host-access-token'), 0o600);
  await writeFile(join(host, 'start-host.mjs'), 'export const publicHost = false;'); await denied(root);
});

it.each(['writable', 'hardlink', 'oversize', 'unexpected-name'] as const)('does not hide unsafe Host startup state from source checks: %s', async kind => {
  const { root, source } = await fixture();
  const host = join(source, '.local/zcode-host-stable-2d03-recovery');
  await file(join(host, 'start-host.mjs'), 'export const publicHost = true;');
  await file(join(host, 'host-startup.json'), 'synthetic ready');
  await select(root);
  if (kind === 'writable') setFixtureMode(join(host, 'host-startup.json'), 0o644);
  else if (kind === 'hardlink') await link(join(host, 'host-startup.json'), join(host, 'linked-startup.json'));
  else if (kind === 'oversize') await writeFile(join(host, 'host-startup.json'), 'x'.repeat(4097));
  else await file(join(host, 'host-startup-extra.json'), 'not a runtime receipt');
  await denied(root);
});

it('records the exact Host pnpm relative link and target bytes, including the public deployment manifest', async () => {
  const { root, source, metadata } = await fixture();
  const host = join(source, '.local/zcode-host-stable-2d03-recovery');
  await file(join(source, '.local/zcode-host-deployment.json'), '{"version":1,"synthetic":true}');
  await file(join(host, 'node_modules/axios/package.json'), '{"name":"axios","synthetic":true}');
  await file(join(host, 'node_modules/axios/index.js'), 'export const synthetic = true;');
  const imports = join(host, 'packages/server/node_modules'); await mkdir(imports, { recursive: true, mode: 0o700 });
  fixtureSymlink('../../../node_modules/axios', join(imports, 'axios'));
  if (process.platform === 'win32') {
    expect(await readlink(join(imports, 'axios'))).toBe('..\\..\\..\\node_modules\\axios');
    await expect(contract.createStableService(root, sourceRelative, sourceRef)).rejects.toThrow('Host 依赖链接不是受控相对链接');
    const actual = await run(['create', '--root', root, '--source', sourceRelative, '--source-ref', sourceRef], resolver, process.execPath, true);
    expect(actual.code).toBe(1); expect(actual.error).toContain('尚未支持 Windows');
    await expect(readFile(metadata)).rejects.toMatchObject({code:'ENOENT'});
    return;
  }
  await select(root);
  const record = JSON.parse(await readFile(metadata, 'utf8'));
  expect(record.files).toContainEqual(expect.objectContaining({ path: '.local/zcode-host-deployment.json' }));
  expect(record.files).toContainEqual(expect.objectContaining({ path: '.local/zcode-host-stable-2d03-recovery/packages/server/node_modules/axios',
    kind: 'symlink', target: '../../../node_modules/axios', resolvedPath: '.local/zcode-host-stable-2d03-recovery/node_modules/axios',
    targetHash: expect.stringMatching(/^[a-f0-9]{64}$/) }));
  await writeFile(join(host, 'node_modules/axios/index.js'), 'export const synthetic = false;'); await denied(root);
});

it.each(['absolute', 'escape', 'token', 'runtime', 'cycle'] as const)('rejects unsafe Host dependency link: %s', async kind => {
  const { root, source } = await fixture();
  const host = join(source, '.local/zcode-host-stable-2d03-recovery');
  await file(join(host, 'node_modules/axios/index.js'), 'export {};');
  await file(join(host, 'host-access-token'), 'synthetic loopback receipt');
  await file(join(host, 'runtime/public.js'), 'export {};');
  const imports = join(host, 'packages/server/node_modules'); await mkdir(imports, { recursive: true, mode: 0o700 });
  const targets = { absolute: join(host, 'node_modules/axios'), escape: '../../../../../package.json',
    token: '../../../host-access-token', runtime: '../../../runtime/public.js', cycle: 'axios' };
  fixtureSymlink(targets[kind], join(imports, 'axios'));
  expect((await run(['create', '--root', root, '--source', sourceRelative, '--source-ref', sourceRef])).code).toBe(1);
});

it('the .command previews Chinese/space paths but starts only the shared supervisor, without cached data writes', async () => {
  if (process.platform === 'win32') {
    const {root,metadata}=await fixture();
    const result=await run(['create','--root',root,'--source',sourceRelative,'--source-ref',sourceRef],resolver,process.execPath,true);
    expect(result.code).toBe(1);expect(result.error).toContain('尚未支持 Windows');
    await expect(readFile(metadata)).rejects.toMatchObject({code:'ENOENT'});
    return;
  }
  if (process.platform !== 'darwin') {
    const shell=await readFile('启动协作台.command','utf8');
    expect(shell).toContain('service_source=');
    expect(shell).toContain('node "$supervisor" start --root "$project_dir"');
    return;
  }
  const f=await updateFixture();await switchToCandidate(f);const {root,candidate:source}=f;
  const shell = await readFile('启动协作台.command', 'utf8');
  expect(shell.indexOf('service_source=')).toBeLessThan(shell.indexOf('curl --fail --silent --max-time 2'));
  expect(shell).toContain('node "$supervisor" start --root "$project_dir"');
  expect(shell).not.toContain('cd -- "$service_source"');
  expect(shell).not.toContain('RELAY_DATA_DIR="$service_data"');
  expect(shell).not.toContain('mkdir -p -- "$service_data"');
  expect(shell).not.toContain('diagnostic_log="$service_data/');
  expect(shell).not.toContain('node --import tsx apps/server/src/main.ts');
  await file(join(root, 'scripts/resolve-stable-service.mjs'), await readFile(resolver, 'utf8'));
  await file(join(root, 'scripts/stable-service-lease.mjs'), await readFile('scripts/stable-service-lease.mjs', 'utf8'));
  const command = join(root, '启动协作台.command'); await copyFile('启动协作台.command', command);
  const result = await run(['--check'], command, '/bin/zsh');
  expect(result.code).toBe(0); expect(result.out).toContain(`启动源码：${source}`); expect(result.out).toContain(`资料目录：${f.data}`);
});

it('both classic entrypoints delegate fresh source/data selection to the same supervisor', async () => {
  const swift = await readFile('scripts/launcher/Launcher.swift', 'utf8');
  const start = swift.split('private func startServer(')[1].split('private func beginStartup()')[0];
  expect(start).toContain('process.arguments = stableServiceLaunchArguments(projectURL)');
  expect(start).toContain('process.currentDirectoryURL = projectURL');
  expect(start).not.toContain('selection.sourceURL');
  expect(start).not.toContain('selection.dataURL');
  expect(start).not.toContain('apps/server/src/main.ts');
  expect(swift).toContain('files.fileExists(atPath: supervisor.path)');
  expect(swift).toContain('"preview", "--root", projectURL.path');
  expect(swift).toContain('value["launchAuthorized"]');
  const shell = await readFile('启动协作台.command', 'utf8');
  expect(shell).toContain('[[ ! -f "$resolver" || ! -f "$supervisor" ]]');
  expect(shell).toContain('supervisor="$project_dir/scripts/stable-service-lease.mjs"');
});

it.skipIf(process.platform !== 'darwin')('the actual Swift resolver capture drains both pipes, caps output and times out only its own child', async () => {
  const { root } = await fixture();
  const swift = (await readFile('scripts/launcher/Launcher.swift', 'utf8')).split('final class Launcher:')[0];
  const harness = join(root, 'ResolverSmoke.swift'), binary = join(root, 'ResolverSmoke');
  await file(harness, swift + `
let node = CommandLine.arguments[1]
let root = URL(fileURLWithPath: "/tmp/中文 路径/同舟")
guard stableServiceLaunchArguments(root) == ["/tmp/中文 路径/同舟/scripts/stable-service-lease.mjs", "start", "--root", "/tmp/中文 路径/同舟"] else {
    fatalError("startup arguments must preserve the project root and exclude cached source/data")
}
func child(_ code: String) -> Process {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: node)
    process.arguments = ["-e", code]
    return process
}
let output = child("const f=require('fs');f.writeSync(1,Buffer.alloc(45000,65));f.writeSync(2,Buffer.alloc(45000,66));")
let (body, detail) = try capturedResolver(output, deadline: 3)
guard body.count == 45000 && detail.count == 45000 else { fatalError("dual-pipe drain incomplete") }
let backgroundDone = DispatchSemaphore(value: 0)
var backgroundSucceeded = false
DispatchQueue.global().async {
    do {
        let background = child("process.stdout.write('background')")
        let (body, _) = try capturedResolver(background, deadline: 1)
        backgroundSucceeded = String(decoding: body, as: UTF8.self) == "background"
    } catch { print("background capture failed: \\(error.localizedDescription)") }
    backgroundDone.signal()
}
guard backgroundDone.wait(timeout: .now() + 4) == .success && backgroundSucceeded else { fatalError("background Process completion was not delivered") }
let excessive = child("require('fs').writeSync(1,Buffer.alloc(90000,65));")
var bounded = false
do { _ = try capturedResolver(excessive, deadline: 3) } catch { bounded = error.localizedDescription.contains("限额") }
guard bounded && !excessive.isRunning else { fatalError("output limit did not stop owned child") }
let sibling = child("setInterval(()=>{},1000)")
sibling.standardInput = FileHandle.nullDevice
sibling.standardOutput = FileHandle.nullDevice
sibling.standardError = FileHandle.nullDevice
try sibling.run()
defer { if sibling.isRunning { sibling.terminate(); sibling.waitUntilExit() } }
let sleeping = child("setInterval(()=>{},1000)")
var expired = false
do { _ = try capturedResolver(sleeping, deadline: 0.2) } catch { expired = error.localizedDescription.contains("超过") }
guard expired && !sleeping.isRunning && sibling.isRunning else { fatalError("timeout touched another child") }
let cancelled = child("setInterval(()=>{},1000)")
private let cancellation = ResolverCancellation()
DispatchQueue.global().asyncAfter(deadline: .now() + 0.2) { cancellation.cancel() }
_ = try capturedResolver(cancelled, deadline: 3, cancellation: cancellation)
guard !cancelled.isRunning && sibling.isRunning else { fatalError("cancellation touched another child") }
print("resolver capture smoke passed")
`);
  const compiled = await new Promise<{ code: number | null; out: string }>((accept, reject) => {
    const args = ['-sdk', '/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk', '-target', `${process.arch === 'arm64' ? 'arm64' : 'x86_64'}-apple-macosx13.5`, '-swift-version', '5', '-framework', 'AppKit', '-o', binary, harness];
    const compiler = spawn('swiftc', args, { stdio: ['ignore', 'pipe', 'pipe'], shell: false });
    let out = ''; compiler.stdout.on('data', value => out += String(value)); compiler.stderr.on('data', value => out += String(value));
    compiler.once('error', reject); compiler.once('close', code => accept({ code, out }));
  });
  expect(compiled).toEqual({ code: 0, out: '' });
  const checked = await run([], process.execPath, binary);
  expect(checked.code).toBe(0); expect(checked.error).toBe(''); expect(checked.out).toBe('resolver capture smoke passed\n');
},120_000);

it.skipIf(process.platform !== 'darwin')('NSApplication run loop delivers 20 background resolver completions without starting the workbench', async () => {
  const { root } = await fixture();
  const swift = (await readFile('scripts/launcher/Launcher.swift', 'utf8')).split('final class Launcher:')[0];
  const harness = join(root, 'ResolverGUISmoke.swift'), binary = join(root, 'ResolverGUISmoke');
  await file(harness, swift + `
final class ResolverGUISmoke: NSObject, NSApplicationDelegate {
    func applicationDidFinishLaunching(_ notification: Notification) {
        DispatchQueue.global(qos: .userInitiated).async {
            for index in 0..<20 {
                let child = Process()
                child.executableURL = URL(fileURLWithPath: CommandLine.arguments[1])
                child.arguments = ["-e", "setTimeout(()=>process.stdout.write('GUI-OK'),10)"]
                do {
                    let (bytes, _) = try capturedResolver(child, deadline: 2)
                    guard String(decoding: bytes, as: UTF8.self) == "GUI-OK" else { print("unexpected capture at \\(index)"); exit(1) }
                } catch { print("GUI background failed at \\(index): \\(error.localizedDescription)"); exit(1) }
            }
            print("GUI background Process smoke passed 20/20")
            DispatchQueue.main.async { NSApplication.shared.terminate(nil) }
        }
    }
}
let app = NSApplication.shared
let delegate = ResolverGUISmoke()
app.delegate = delegate
app.setActivationPolicy(.prohibited)
app.run()
`);
  const compiled = await new Promise<{ code: number | null; out: string }>((accept, reject) => {
    const args = ['-sdk', '/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk', '-target', `${process.arch === 'arm64' ? 'arm64' : 'x86_64'}-apple-macosx13.5`, '-swift-version', '5', '-framework', 'AppKit', '-o', binary, harness];
    const compiler = spawn('swiftc', args, { stdio: ['ignore', 'pipe', 'pipe'], shell: false });
    let out = ''; compiler.stdout.on('data', value => out += String(value)); compiler.stderr.on('data', value => out += String(value));
    compiler.once('error', reject); compiler.once('close', code => accept({ code, out }));
  });
  expect(compiled).toEqual({ code: 0, out: '' });
  const checked = await run([], process.execPath, binary);
  expect(checked.code).toBe(0); expect(checked.error).toBe(''); expect(checked.out).toBe('GUI background Process smoke passed 20/20\n');
},120_000);
