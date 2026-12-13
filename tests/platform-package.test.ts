import { afterEach, expect, it } from 'vitest';
import { chmod, copyFile, cp, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import sharp from 'sharp';
import { buildPlatformPackage, sourceDirectories, type PackageOptions } from '../scripts/distribution/package.js';
import { parseReleaseManifest, releaseSourceHash, sha256, preparedDependencyBinding, relocatePreparedDependencyLinks, verifyPinnedRuntime, verifyPinnedNpm, verifyPackage, verifyPreparedRelease, releaseTargets, type ReleaseTarget } from '../scripts/distribution/manifest.mjs';
import { runtimePins, runtimeExecutableHashes } from '../scripts/distribution/runtime-pins.mjs';
import { platformZip } from '../scripts/distribution/archive.js';

const temporary: string[] = [];
afterEach(async () => { for (const path of temporary.splice(0)) await rm(path, {recursive: true, force: true}); });
const at = '2026-10-01T01:02:03.000Z';
const macProcessHelper='scripts/distribution/mac/process-quiescence-helper.bin';
const macProcessHelperSha256='0dad65a80c400875df08c14aa27b4fc4899521315d7b75b0bdf5d495a765efbe';
const macRescueHelper='scripts/distribution/mac/zcode-rescue-registration.bin';
const macRescueHelperSha256='6a2533f5ae7ac5cf0bc09789e192c66ff31b57c107d8b89b50b827cef1a5b209';
function options(target: PackageOptions['target'] = 'win32-x64'): PackageOptions {
  const entrypoint = target === 'win32-x64' ? '开始使用-Windows.cmd' : '同舟准备与启动.app/Contents/MacOS/TongzhouSetup';
  // This deliberately source-only fixture verifies the retained legacy format.
  // New releases are covered by distribution-web-artifact.test.ts instead.
  return {target, version:'0.3.0-preview.44', createdAt: at, entrypoint, entryFiles: [{path: entrypoint, bytes: Buffer.from('SYNTHETIC_ENTRY_ONLY'), mode: target === 'win32-x64' ? 0o644 : 0o755}]};
}
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'tongzhou-platform-package-')); temporary.push(root);
  const source = join(root, 'source'), output = join(root, 'output');
  for (const directory of sourceDirectories) await mkdir(join(source, directory), {recursive: true});
  for (const file of ['package.json', 'package-lock.json', 'tsconfig.json', 'apps/web/index.html', 'apps/web/vite.config.ts', 'apps/server/src/main.ts', 'scripts/distribution/manifest.mjs']) {
    await writeFile(join(source, file), file.endsWith('.ts') || file.endsWith('.mjs') ? 'export const synthetic = true;\n' : '{}\n');
  }
  return {root, source, output};
}

it.each(releaseTargets)('exports a real WebP with its hash and rejects changed image bytes: %s', async target => {
  const {source, output} = await fixture(), path = 'apps/web/public/backgrounds/synthetic.webp';
  const bytes = await sharp({create: {width: 2, height: 2, channels: 3, background: {r: 20, g: 80, b: 140}}}).webp({lossless: true}).toBuffer();
  expect(await sharp(bytes).metadata()).toMatchObject({format: 'webp', width: 2, height: 2});
  await mkdir(dirname(join(source, path)), {recursive: true}); await writeFile(join(source, path), bytes);
  const bundle = await buildPlatformPackage(source, output, options(target)), exported = join(bundle.directory, 'source', path);
  expect(bundle.manifest.files.find(file => file.path === `source/${path}`)).toEqual({path: `source/${path}`, size: bytes.length, sha256: sha256(bytes), mode: 0o644});
  expect(await readFile(exported)).toEqual(bytes); await verifyPackage(bundle.directory);
  const zipCheck = spawnSync(process.platform === 'win32' ? 'python.exe' : 'python3', ['-I', '-B', '-X', 'utf8', '-c',
    'import sys,zipfile,hashlib\nwith zipfile.ZipFile(sys.argv[1]) as z:\n assert z.testzip() is None\n root=z.namelist()[0].split("/")[0]+"/"\n assert hashlib.sha256(z.read(root+sys.argv[2])).hexdigest()==sys.argv[3]',
    bundle.zipPath, `source/${path}`, sha256(bytes)], {encoding: 'utf8'});
  expect(zipCheck.status, zipCheck.stderr).toBe(0);
  const changed = Buffer.from(bytes); changed[changed.length - 1] = changed[changed.length - 1]! ^ 1;
  await writeFile(exported, changed); await expect(verifyPackage(bundle.directory)).rejects.toThrow('哈希');
});

it('continues rejecting image formats outside the source allowlist', async () => {
  const {source, output} = await fixture();
  await writeFile(join(source, 'apps/web/public/synthetic.avif'), Buffer.from('UNSUPPORTED_IMAGE'));
  await expect(buildPlatformPackage(source, output, options())).rejects.toThrow('未支持的文件类型');
  await expect(readdir(output)).rejects.toMatchObject({code: 'ENOENT'});
});

it('exports only the exact Windows preservation source script, not arbitrary PowerShell files',async()=>{
  const {source,output}=await fixture(),directory=join(source,'scripts/distribution/windows');await mkdir(directory,{recursive:true});
  const other=join(directory,'unreviewed.ps1');await writeFile(other,'throw "unreviewed"\n');
  await expect(buildPlatformPackage(source,output,options())).rejects.toThrow('未支持的文件类型');await rm(other);
  const path='scripts/distribution/windows/file-preservation.ps1',bytes=await readFile(new URL(`../${path}`,import.meta.url));await writeFile(join(source,path),bytes);
  const bundle=await buildPlatformPackage(source,output,options());expect(await readFile(join(bundle.directory,'source',path))).toEqual(bytes);await verifyPackage(bundle.directory);
});

it('admits only the fixed product helper path and bytes before allocating a release',async()=>{
  const {source,output}=await fixture(),helper=await readFile(new URL(`../${macProcessHelper}`,import.meta.url));
  const unknown=join(source,'scripts/distribution/private-helper.bin');await writeFile(unknown,helper);
  await expect(buildPlatformPackage(source,output,options())).rejects.toThrow('未支持的文件类型');
  await expect(readdir(output)).rejects.toMatchObject({code:'ENOENT'});await rm(unknown);
  await mkdir(dirname(join(source,macProcessHelper)),{recursive:true});
  const changed=Buffer.from(helper);changed[changed.length-1]=changed[changed.length-1]!^1;
  await writeFile(join(source,macProcessHelper),changed);
  await expect(buildPlatformPackage(source,output,options())).rejects.toThrow('产品程序摘要');
  await expect(readdir(output)).rejects.toMatchObject({code:'ENOENT'});
});
it('rejects a changed rescue writer at its exact allowed path before allocating a release',async()=>{
  const {source,output}=await fixture(),bytes=Buffer.from(await readFile(new URL(`../${macRescueHelper}`,import.meta.url)));
  bytes[bytes.length-1]=bytes[bytes.length-1]!^1;
  await mkdir(dirname(join(source,macRescueHelper)),{recursive:true});await writeFile(join(source,macRescueHelper),bytes);
  await expect(buildPlatformPackage(source,output,options())).rejects.toThrow('产品程序摘要');
  await expect(readdir(output)).rejects.toMatchObject({code:'ENOENT'});
});

it('separates platform entry points, fixes source identity and never ships runtime accounts or proof', async () => {
  const fixtureData = await fixture();
  // The real resolver now imports the lease verifier even for read-only CLI
  // use. Export that actual closure so the independent package import is valid.
  for(const path of ['scripts/resolve-stable-service.mjs','scripts/resolve-stable-service.d.mts',
    'scripts/stable-service-lease.mjs','scripts/stable-service-lease.d.mts'])
    await writeFile(join(fixtureData.source,path),await readFile(new URL(`../${path}`,import.meta.url)));
  const helper=await readFile(new URL(`../${macProcessHelper}`,import.meta.url));
  expect(sha256(helper)).toBe(macProcessHelperSha256);
  await mkdir(dirname(join(fixtureData.source,macProcessHelper)),{recursive:true});await writeFile(join(fixtureData.source,macProcessHelper),helper,{mode:0o755});
  const rescueHelper=await readFile(new URL(`../${macRescueHelper}`,import.meta.url));expect(sha256(rescueHelper)).toBe(macRescueHelperSha256);
  await writeFile(join(fixtureData.source,macRescueHelper),rescueHelper,{mode:0o755});
  for (const file of ['.local/data/workbench.sqlite', '.local/proofs/real.json', '.local/process-quiescence-helper.bin', '.git/config', '.env', 'node_modules/credential', 'apps/worker/src/.env', 'apps/web/src/dist/cache.js']) {
    await mkdir(dirname(join(fixtureData.source, file)), {recursive: true}); await writeFile(join(fixtureData.source, file), 'PRIVATE_SYNTHETIC');
  }
  const windows = await buildPlatformPackage(fixtureData.source, fixtureData.output, options());
  const mac = await buildPlatformPackage(fixtureData.source, fixtureData.output, options('darwin-arm64'));
  const intel = await buildPlatformPackage(fixtureData.source, fixtureData.output, options('darwin-x64'));
  expect(windows.manifest.sourceHash).toBe(mac.manifest.sourceHash); expect(intel.manifest.sourceHash).toBe(mac.manifest.sourceHash);
  for(const bundle of [windows,mac,intel]){
    expect(bundle.manifest.files.filter(file=>file.path.endsWith('.bin'))).toEqual([
      {path:`source/${macProcessHelper}`,size:helper.length,sha256:macProcessHelperSha256,mode:0o755},
      {path:`source/${macRescueHelper}`,size:rescueHelper.length,sha256:macRescueHelperSha256,mode:0o755}]);
    const exported=join(bundle.directory,'source',macProcessHelper);expect(await readFile(exported)).toEqual(helper);
    const exportedRescue=join(bundle.directory,'source',macRescueHelper);expect(await readFile(exportedRescue)).toEqual(rescueHelper);
    if(process.platform!=='win32')expect((await lstat(exported)).mode&0o777).toBe(0o755);
    if(process.platform!=='win32')expect((await lstat(exportedRescue)).mode&0o777).toBe(0o755);
  }
  expect(windows.manifest.releaseId).not.toBe(mac.manifest.releaseId);
  expect(windows.manifest.node).toEqual(runtimePins['win32-x64']); expect(mac.manifest.node).toEqual(runtimePins['darwin-arm64']);
  expect(JSON.stringify(windows.manifest)).not.toMatch(/workbench\.sqlite|proofs|credential|\.env|cache\.js/);
  expect(await readdir(windows.directory)).not.toContain('同舟准备与启动.app');
  expect(await readdir(mac.directory)).not.toContain('开始使用-Windows.cmd');
  expect(await verifyPackage(windows.directory)).toMatchObject({signatureVerified: false, manifest: {target: 'win32-x64'}});
  const packagedSource = join(mac.directory, 'source');
  const launchCheck = spawnSync(process.execPath, ['scripts/resolve-stable-service.mjs', 'resolve', '--root', packagedSource],
    {cwd: packagedSource, encoding: 'utf8'});
  if (process.platform === 'win32') {
    // This shipped Mac stable-source CLI remains closed on Windows. Packaging
    // either target does not transfer a Mac startup authority to another OS.
    expect(launchCheck.status).toBe(1);
    expect(launchCheck.stderr).toContain('本机稳定源码启动链尚未支持 Windows');
    expect(launchCheck.stdout).toBe('');
  } else {
    expect(launchCheck.status, launchCheck.stderr).toBe(0);
    expect(JSON.parse(launchCheck.stdout)).toMatchObject({stable: false, sourceDirectory: await realpath(packagedSource)});
  }
  // Python is an independent standard ZIP reader; it never executes package files.
  const check = spawnSync(process.platform === 'win32' ? 'python.exe' : 'python3', ['-I', '-B', '-X', 'utf8', '-c', 'import sys,zipfile,json,hashlib\nwith zipfile.ZipFile(sys.argv[1]) as z:\n assert z.testzip() is None\n assert all(i.flag_bits & 0x800 for i in z.infolist())\n root=z.namelist()[0].split("/")[0]+"/"\n m=json.loads(z.read(root+"release-manifest.json"))\n assert all(hashlib.sha256(z.read(root+f["path"])).hexdigest()==f["sha256"] for f in m["files"])\n assert all((z.getinfo(root+f["path"]).external_attr>>16)&511==f["mode"] for f in m["files"])\n print(m["target"])', mac.zipPath], {encoding: 'utf8'});
  expect(check.status, check.stderr).toBe(0); expect(check.stdout.trim()).toBe('darwin-arm64');
});

it('keeps old releases byte-identical and creates a separate source version instead of overwriting', async () => {
  const {source, output} = await fixture(), first = await buildPlatformPackage(source, output, options()), firstZip = await readFile(first.zipPath);
  await expect(buildPlatformPackage(source, output, options())).rejects.toMatchObject({code: 'EEXIST'});
  expect(await readFile(first.zipPath)).toEqual(firstZip);
  await writeFile(join(source, 'apps/server/src/main.ts'), 'export const synthetic = 2;');
  const second = await buildPlatformPackage(source, output, options());
  expect(second.manifest.sourceHash).not.toBe(first.manifest.sourceHash); expect(second.directory).not.toBe(first.directory);
  expect(await readFile(first.zipPath)).toEqual(firstZip); await verifyPackage(first.directory); await verifyPackage(second.directory);
});

it('rejects secrets, source links and hard links before allocating a release', async () => {
  const {root, source, output} = await fixture(), path = join(source, 'apps/server/src/main.ts');
  await writeFile(path, '-----BEGIN PRIVATE KEY-----');
  await expect(buildPlatformPackage(source, output, options())).rejects.toThrow('凭据'); await expect(readdir(output)).rejects.toMatchObject({code: 'ENOENT'});
  await rm(path); await symlink('/etc/hosts', path);
  await expect(buildPlatformPackage(source, output, options())).rejects.toThrow('符号链接');
  await rm(path); const outside = join(root, 'outside.ts'); await writeFile(outside, 'safe synthetic'); await link(outside, path);
  await expect(buildPlatformPackage(source, output, options())).rejects.toThrow('链接');
  await rm(path); await writeFile(path, 'safe synthetic'); await rm(join(source, 'scripts/distribution'), {recursive: true});
  await mkdir(join(root, 'linked-directory')); await symlink(join(root, 'linked-directory'), join(source, 'scripts/distribution'));
  await expect(buildPlatformPackage(source, output, options())).rejects.toThrow('符号链接');
});

it('rejects extra files, empty directories, edits and replacement links in a downloaded package', async () => {
  const {root, source, output} = await fixture(), bundle = await buildPlatformPackage(source, output, options());
  const extra = join(bundle.directory, 'surprise.txt'); await writeFile(extra, 'unexpected'); await expect(verifyPackage(bundle.directory)).rejects.toThrow('清单外文件'); await rm(extra);
  await mkdir(extra); await expect(verifyPackage(bundle.directory)).rejects.toThrow('清单外目录'); await rm(extra, {recursive: true});
  const path = join(bundle.directory, 'source/apps/server/src/main.ts'), original = await readFile(path);
  await writeFile(path, 'changed'); await expect(verifyPackage(bundle.directory)).rejects.toThrow('哈希');
  await rm(path); const outside = join(root, 'outside.ts'); await writeFile(outside, original); await symlink(outside, path);
  await expect(verifyPackage(bundle.directory)).rejects.toThrow('符号链接');
});

it('rejects unsafe paths, duplicate portable names, arbitrary runtime sources and a changed source digest', async () => {
  const {source, output} = await fixture(), bundle = await buildPlatformPackage(source, output, options()), manifest = bundle.manifest;
  for (const path of ['../escape', '/absolute', 'C:/escape', 'source/CON.txt', 'source/a\\b', 'source/trailing.']) {
    expect(() => parseReleaseManifest({...manifest, files: [{...manifest.files[0]!, path}, ...manifest.files.slice(1)]})).toThrow();
  }
  expect(() => parseReleaseManifest({...manifest, files: [...manifest.files, {...manifest.files[0]!, path: manifest.files[0]!.path.toUpperCase()}]})).toThrow('重复');
  expect(() => parseReleaseManifest({...manifest, sourceHash: '0'.repeat(64)})).toThrow('摘要');
  expect(parseReleaseManifest({...manifest, files: manifest.files.map(file => ({mode: file.mode, sha256: file.sha256, size: file.size, path: file.path}))}).sourceHash).toBe(manifest.sourceHash);
  expect(() => parseReleaseManifest({...manifest, node: {...manifest.node, url: 'https://elsewhere.invalid/runtime.zip'}})).toThrow('固定官方');
  expect(() => parseReleaseManifest({...manifest, node: {...manifest.node, sha256: '0'.repeat(64)}})).toThrow('固定官方');
  expect(() => platformZip([{path: '../escape', bytes: Buffer.from('x'), mode: 0o644}], at)).toThrow('路径');
  expect(() => platformZip([{path: 'Same', bytes: Buffer.alloc(0), mode: 0o644}, {path: 'same', bytes: Buffer.alloc(0), mode: 0o644}], at)).toThrow('路径');
});

async function prepared(directory: string, manifest: Awaited<ReturnType<typeof buildPlatformPackage>>['manifest']) {
  const path = 'source/apps/web/dist/index.html', bytes = Buffer.from('<html>synthetic build</html>');
  await mkdir(join(directory, dirname(path)), {recursive: true}); await writeFile(join(directory, path), bytes);
  await mkdir(join(directory, 'source/node_modules/tsx/dist'), {recursive: true});
  await writeFile(join(directory, 'source/node_modules/tsx/dist/cli.mjs'), '// synthetic interpreter stub; never executed\n');
  await writeFile(join(directory, 'source/node_modules/tsx/dist/loader.mjs'), '// synthetic loader stub; never executed\n');
  const receipt = {format: 'tongzhou-prepared-release', schemaVersion: 2, releaseId: manifest.releaseId, sourceHash: manifest.sourceHash,
    target: manifest.target, nodeVersion: manifest.node.version, dependencies: await preparedDependencyBinding(directory,manifest), runtime: {version:manifest.node.version,target:manifest.target,sha256:runtimeExecutableHashes[manifest.target],archiveHash:manifest.node.sha256}, builtFiles: [{path, size: bytes.length, sha256: sha256(bytes)}]};
  await writeFile(join(directory, 'prepared.json'), JSON.stringify(receipt)); return {path, bytes, receipt};
}
it('verifies prepared UI against its receipt while keeping strict downloaded verification unchanged', async () => {
  const {source, output} = await fixture(), bundle = await buildPlatformPackage(source, output, options()), p = await prepared(bundle.directory, bundle.manifest);
  expect(await verifyPreparedRelease(bundle.directory)).toMatchObject({manifest: {releaseId: bundle.manifest.releaseId}});
  await expect(verifyPackage(bundle.directory)).rejects.toThrow('清单外');
  await writeFile(join(bundle.directory, p.path), 'tampered'); await expect(verifyPreparedRelease(bundle.directory)).rejects.toThrow('哈希');
  await writeFile(join(bundle.directory, p.path), p.bytes);
  await writeFile(join(bundle.directory, 'source/apps/web/dist/extra.js'), 'unexpected'); await expect(verifyPreparedRelease(bundle.directory)).rejects.toThrow('清单外');
  await rm(join(bundle.directory, 'source/apps/web/dist/extra.js'));
  await writeFile(join(bundle.directory, 'prepared.json'), JSON.stringify({...p.receipt, releaseId: 'other-version'}));
  await expect(verifyPreparedRelease(bundle.directory)).rejects.toThrow('回执');
});

it('rejects prepared dependency root links and missing builds instead of treating them as prepared', async () => {
  const {root, source, output} = await fixture(), bundle = await buildPlatformPackage(source, output, options());
  await expect(verifyPreparedRelease(bundle.directory)).rejects.toMatchObject({code: 'ENOENT'});
  await prepared(bundle.directory, bundle.manifest);
  await rm(join(bundle.directory, 'source/node_modules'), {recursive: true}); await mkdir(join(root, 'outside-modules'));
  await symlink(join(root, 'outside-modules'), join(bundle.directory, 'source/node_modules'));
  await expect(verifyPreparedRelease(bundle.directory)).rejects.toThrow('符号链接');
});

it.each(['downloaded', 'prepared'] as const)('accepts only bounded root Finder metadata without changing execution bindings: %s', async state => {
  const {root, source, output} = await fixture(), bundle = await buildPlatformPackage(source, output, options('darwin-arm64'));
  if (state === 'prepared') await prepared(bundle.directory, bundle.manifest);
  const verify = state === 'prepared' ? verifyPreparedRelease : verifyPackage;
  const before = await verify(bundle.directory);
  const metadata = join(bundle.directory, '.DS_Store'); await writeFile(metadata, Buffer.alloc(1024 * 1024));
  expect(await verify(bundle.directory)).toEqual(before);
  expect(bundle.manifest.files.some(file => file.path === '.DS_Store')).toBe(false);
  await writeFile(metadata, 'SYNTHETIC_FINDER_METADATA');
  expect(await verify(bundle.directory)).toEqual(before);
  await writeFile(metadata, Buffer.alloc(1024 * 1024 + 1)); await expect(verify(bundle.directory)).rejects.toThrow('超大文件');
  await rm(metadata); const outside = join(root, 'finder-metadata'); await writeFile(outside, 'synthetic'); await link(outside, metadata);
  await expect(verify(bundle.directory)).rejects.toThrow('链接');
  await rm(metadata); await symlink(outside, metadata); await expect(verify(bundle.directory)).rejects.toThrow('符号链接');
  await rm(metadata); await mkdir(metadata); await expect(verify(bundle.directory)).rejects.toThrow('清单外目录'); await rm(metadata, {recursive: true});
  await writeFile(join(bundle.directory, '.hidden'), 'not Finder metadata'); await expect(verify(bundle.directory)).rejects.toThrow('清单外文件'); await rm(join(bundle.directory, '.hidden'));
  await writeFile(join(bundle.directory, 'source/.DS_Store'), 'nested metadata'); await expect(verify(bundle.directory)).rejects.toThrow('清单外文件');
});

it('keeps executable metadata and rejects an output directory inside source', async () => {
  const {source, output} = await fixture(), bundle = await buildPlatformPackage(source, output, options('darwin-arm64'));
  await chmod(join(bundle.directory, bundle.manifest.entrypoint), 0o644);
  if (process.platform !== 'win32') await expect(verifyPackage(bundle.directory)).rejects.toThrow('执行权限');
  await expect(buildPlatformPackage(source, join(source, 'scripts/distribution/output'), options())).rejects.toThrow('源码白名单');
  expect(releaseSourceHash(bundle.manifest.files)).toBe(bundle.manifest.sourceHash);
});

it.each(['edit','addition','deletion','mode'] as const)('binds the complete execution tree, including non-entry files: %s',async attack=>{
  const {source,output}=await fixture(),bundle=await buildPlatformPackage(source,output,options());
  const extra=join(bundle.directory,'source/node_modules/other/package.json');await mkdir(dirname(extra),{recursive:true});await writeFile(extra,'{"synthetic":1}',{mode:0o644});
  await prepared(bundle.directory,bundle.manifest);await verifyPreparedRelease(bundle.directory);
  if(attack==='edit')await writeFile(extra,'{"synthetic":2}');
  else if(attack==='addition')await writeFile(join(dirname(extra),'surprise.mjs'),'// replacement');
  else if(attack==='deletion')await rm(extra);
  else {if(process.platform==='win32')return;await chmod(extra,0o444);}
  await expect(verifyPreparedRelease(bundle.directory)).rejects.toThrow('完整执行依赖');
});

it('accepts internal npm bin links, but rejects external, absolute nonworkspace, chained links and hard links',async()=>{
  const {root,source,output}=await fixture(),bundle=await buildPlatformPackage(source,output,options());await prepared(bundle.directory,bundle.manifest);
  const modules=join(await realpath(bundle.directory),'source/node_modules'),bin=join(modules,'.bin');await mkdir(bin);await symlink('../tsx/dist/cli.mjs',join(bin,'tsx'));
  const good=await preparedDependencyBinding(bundle.directory,bundle.manifest);expect(good.fileCount).toBeGreaterThan(4);
  const outside=join(root,'outside-dependency.mjs');await writeFile(outside,'// outside');
  await symlink(outside,join(modules,'external'));await expect(preparedDependencyBinding(bundle.directory,bundle.manifest)).rejects.toThrow('绝对链接');await rm(join(modules,'external'));
  await symlink(join(modules,'tsx/dist/cli.mjs'),join(modules,'absolute-internal'));await expect(preparedDependencyBinding(bundle.directory,bundle.manifest)).rejects.toThrow('绝对链接');await rm(join(modules,'absolute-internal'));
  await symlink('.bin/tsx',join(modules,'chain'));await expect(preparedDependencyBinding(bundle.directory,bundle.manifest)).rejects.toThrow('链');await rm(join(modules,'chain'));
  await link(outside,join(modules,'hard'));await expect(preparedDependencyBinding(bundle.directory,bundle.manifest)).rejects.toThrow('硬链接');await rm(join(modules,'hard'));
  expect(await preparedDependencyBinding(bundle.directory,bundle.manifest)).toEqual(good);
});

it('rebases only registered absolute npm workspace links after preparation moves to its final version directory',async()=>{
  const {source,output}=await fixture(),bundle=await buildPlatformPackage(source,output,options());await prepared(bundle.directory,bundle.manifest);
  const original=await realpath(bundle.directory),modules=join(original,'source/node_modules');await mkdir(join(modules,'@relay'));
  await symlink(join(original,'source/apps/web'),join(modules,'@relay/web'),process.platform==='win32'?'junction':undefined);
  const before=await preparedDependencyBinding(original,bundle.manifest),destination=join(dirname(original),'new-final-location');await rename(original,destination);
  await expect(preparedDependencyBinding(destination,bundle.manifest)).rejects.toThrow();
  await relocatePreparedDependencyLinks(destination,original);
  expect(await preparedDependencyBinding(destination,bundle.manifest)).toEqual(before);
  await rm(join(destination,'source/node_modules/@relay/web'));await symlink(join(destination,'source/apps/server'),join(destination,'source/node_modules/@relay/web'),process.platform==='win32'?'junction':undefined);
  await expect(preparedDependencyBinding(destination,bundle.manifest)).rejects.toThrow('工作区链接出界');
});

it('refuses schema-1 preparation instead of silently transferring old readiness to unbound dependencies',async()=>{
  const {source,output}=await fixture(),bundle=await buildPlatformPackage(source,output,options()),p=await prepared(bundle.directory,bundle.manifest);
  const {dependencies: _dependencies,runtime: _runtime,...old}=p.receipt;await writeFile(join(bundle.directory,'prepared.json'),JSON.stringify({...old,schemaVersion:1}));
  await expect(verifyPreparedRelease(bundle.directory)).rejects.toThrow('旧准备回执');
});

it('checks fixed official Node bytes without executing a replacement program',async()=>{
  const {root}=await fixture(),physical=await realpath(root),runtime=join(physical,process.platform==='win32'?'node.exe':'node'),target=`${process.platform}-${process.arch}` as ReleaseTarget;
  await copyFile(process.execPath,runtime);await chmod(runtime,0o700);
  if (!releaseTargets.includes(target)) {
    // Bind the complete executable bytes without a general-purpose deep
    // comparison of two large binary buffers in the test worker.
    const before = await readFile(runtime).then(bytes => ({size: bytes.length, sha256: sha256(bytes)}));
    await expect(verifyPinnedRuntime(runtime,target)).rejects.toThrow('固定运行环境');
    await expect(verifyPinnedRuntime(runtime,'darwin-arm64')).rejects.toThrow('固定运行环境');
    const after = await readFile(runtime).then(bytes => ({size: bytes.length, sha256: sha256(bytes)}));
    expect(after).toEqual(before);
    expect(releaseTargets).toEqual(['darwin-arm64','darwin-x64','win32-x64']);
    return;
  }
  expect(await verifyPinnedRuntime(runtime,target)).toMatchObject({sha256:runtimeExecutableHashes[target],version:'24.16.0'});
  const bytes=await readFile(runtime);bytes[bytes.length-1]^=1;await writeFile(runtime,bytes);await chmod(runtime,0o700);
  await expect(verifyPinnedRuntime(runtime,target)).rejects.toThrow('可执行文件已变化');
  await rm(runtime);await symlink(process.execPath,runtime);await expect(verifyPinnedRuntime(runtime,target)).rejects.toThrow('链接');await rm(runtime);
  await copyFile(process.execPath,runtime);await chmod(runtime,0o700);await link(runtime,join(physical,'hard-node'));await expect(verifyPinnedRuntime(runtime,target)).rejects.toThrow('链接');
  await expect(verifyPinnedRuntime(runtime,target==='win32-x64'?'darwin-arm64':'win32-x64')).rejects.toThrow('固定运行环境');
});

it('refuses a replaced npm before public preparation can execute its script or download dependencies',async()=>{
  const {root,source,output}=await fixture(),physical=await realpath(root),target=`${process.platform}-${process.arch}` as ReleaseTarget;
  const runtime=process.platform==='win32'?join(physical,'runtime/node.exe'):join(physical,'runtime/bin/node');await mkdir(dirname(runtime),{recursive:true});await copyFile(process.execPath,runtime);await chmod(runtime,0o700);
  if (!releaseTargets.includes(target)) {
    const copiedNpm=resolve(dirname(runtime),'../lib/node_modules/npm'),marker=join(physical,'npm-script-must-not-run');
    await mkdir(join(copiedNpm,'bin'),{recursive:true});
    await writeFile(join(copiedNpm,'bin/npm-cli.js'),`require('node:fs').writeFileSync(${JSON.stringify(marker)},'executed');`);
    await expect(verifyPinnedNpm(runtime,target)).rejects.toThrow('固定运行环境');
    await expect(verifyPinnedNpm(runtime,'darwin-arm64')).rejects.toThrow('固定运行环境');
    const bundle=await buildPlatformPackage(source,output,options('darwin-arm64')),installed=join(physical,'installed');
    const result=spawnSync(runtime,[resolve('scripts/distribution/control.mjs'),'prepare','--package',await realpath(bundle.directory),'--root',installed,'--runtime',runtime],{encoding:'utf8'});
    expect(result.status).toBe(1);expect(result.stdout).toContain('固定运行环境');expect(result.stderr).toBe('');
    await expect(readFile(marker)).rejects.toMatchObject({code:'ENOENT'});
    await expect(readdir(installed)).rejects.toMatchObject({code:'ENOENT'});
    return;
  }
  const officialNpm=await verifyPinnedNpm(process.execPath,target),copiedNpm=process.platform==='win32'?join(dirname(runtime),'node_modules/npm'):resolve(dirname(runtime),'../lib/node_modules/npm');
  await cp(dirname(dirname(officialNpm)),copiedNpm,{recursive:true});expect(await verifyPinnedNpm(runtime,target)).toBe(join(copiedNpm,'bin/npm-cli.js'));
  const marker=join(physical,'npm-script-must-not-run');await writeFile(join(copiedNpm,'bin/npm-cli.js'),`require('node:fs').writeFileSync(${JSON.stringify(marker)},'executed');process.stdout.write('SYNTHETIC_NPM_SENTINEL');`);
  await expect(verifyPinnedNpm(runtime,target)).rejects.toThrow('固定 npm 完整文件已变化');
  const bundle=await buildPlatformPackage(source,output,options(target)),control=resolve('scripts/distribution/control.mjs');
  const result=spawnSync(runtime,[control,'prepare','--package',await realpath(bundle.directory),'--root',join(physical,'installed'),'--runtime',runtime],{encoding:'utf8'});
  expect(result.status).toBe(1);expect(result.stdout).toContain('固定 npm 完整文件已变化');expect(result.stdout).not.toContain('SYNTHETIC_NPM_SENTINEL');
  await expect(readFile(marker)).rejects.toMatchObject({code:'ENOENT'});
});
