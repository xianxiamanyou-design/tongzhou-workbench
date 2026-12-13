/** Dependency-free release verification, available before npm is prepared. */
import { constants } from 'node:fs';
import { lstat, open, readdir, readlink, realpath, symlink, unlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { runtimePins, runtimeExecutableHashes, runtimeNpmTreeHashes } from './runtime-pins.mjs';

export const releaseTargets = ['darwin-arm64', 'darwin-x64', 'win32-x64'];
export const releaseLimits = { files: 3000, fileBytes: 4 * 1024 * 1024, totalBytes: 100 * 1024 * 1024 };
const fail = message => { throw Error(message); };
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const strictKeys = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

export function releasePath(path) {
  if (typeof path !== 'string' || !path || path.length > 500 || /[\\\x00-\x1f\x7f:<>"|?*]/.test(path) || /[\p{Cc}\p{Cf}]/u.test(path) || path.startsWith('/') ||
      path.split('/').some(part => !part || part === '.' || part === '..' || part.startsWith('.') || /[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    fail('发行文件路径无效');
  }
  return path;
}

export const canonicalFiles = files => [...files].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
export const releaseSourceHash = files => sha256(Buffer.from(JSON.stringify(canonicalFiles(files.filter(file => file.path.startsWith('source/')))
  .map(file => ({path: file.path, size: file.size, sha256: file.sha256, mode: file.mode})))));

export function parseReleaseManifest(raw) {
  const keys = ['format', 'schemaVersion', 'releaseId', 'version', 'target', 'node', 'sourceHash', 'createdAt', 'entrypoint', 'files'];
  if (!strictKeys(raw, keys) || raw.format !== 'tongzhou-platform-release' || raw.schemaVersion !== 1 ||
      typeof raw.releaseId !== 'string' || !/^[a-z0-9][a-z0-9.-]{0,99}$/.test(raw.releaseId) ||
      typeof raw.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/.test(raw.version) ||
      !releaseTargets.includes(raw.target) || !hex(raw.sourceHash) || typeof raw.createdAt !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(raw.createdAt) || !Number.isFinite(Date.parse(raw.createdAt)) ||
      !Array.isArray(raw.files) || !raw.files.length || raw.files.length > releaseLimits.files) fail('发行清单格式无效');
  const node = raw.node;
  if (!strictKeys(node, ['version', 'archive', 'url', 'sha256']) || !/^24\.\d+\.\d+$/.test(node.version) || !hex(node.sha256)) fail('固定运行环境清单无效');
  const pin = runtimePins[raw.target];
  if (node.version !== pin.version || node.archive !== pin.archive || node.url !== pin.url || node.sha256 !== pin.sha256) fail('运行环境必须来自固定官方下载及校验值');
  releasePath(raw.entrypoint);
  const names = new Set(); let total = 0;
  for (const file of raw.files) {
    if (!strictKeys(file, ['path', 'size', 'sha256', 'mode']) || !Number.isSafeInteger(file.size) || file.size < 0 || file.size > releaseLimits.fileBytes ||
        !hex(file.sha256) || ![0o644, 0o755].includes(file.mode)) fail('发行文件清单无效');
    releasePath(file.path);
    const key = file.path.normalize('NFC').toLowerCase();
    if (key === 'release-manifest.json' || key === 'prepared.json' || names.has(key)) fail('发行清单路径重复');
    if (key === 'source/node_modules' || key.startsWith('source/node_modules/') || key === 'source/apps/web/dist' || key.startsWith('source/apps/web/dist/')) fail('发行源码不能包含依赖或构建产物');
    names.add(key); total += file.size;
  }
  if (total > releaseLimits.totalBytes || !raw.files.some(file => file.path === raw.entrypoint) ||
      !raw.files.some(file => file.path === 'source/package.json') || releaseSourceHash(raw.files) !== raw.sourceHash) fail('发行源码摘要或入口无效');
  return raw;
}

export async function releaseRegularFile(path, limit = releaseLimits.fileBytes) {
  const before = await lstat(path);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > limit) fail('发行文件不能是链接、特殊文件或超大文件');
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const actual = await handle.stat();
    if (!actual.isFile() || actual.ino !== before.ino || actual.dev !== before.dev || actual.size !== before.size || actual.nlink !== 1) fail('发行期间文件已替换');
    const bytes = await handle.readFile();
    if (bytes.length !== before.size) fail('发行期间文件已变化');
    return bytes;
  } finally { await handle.close(); }
}

async function verify(directory, prepared, runtime) {
  directory = resolve(directory);
  const root = await lstat(directory);
  if (!root.isDirectory() || root.isSymbolicLink()) fail('发行根目录不能是链接');
  const manifest = parseReleaseManifest(JSON.parse((await releaseRegularFile(join(directory, 'release-manifest.json'))).toString('utf8')));
  const expected = new Map(manifest.files.map(file => [file.path, file]));
  const directories = new Set();
  for (const file of manifest.files) {
    const parts = file.path.split('/'); parts.pop();
    for (let length = 1; length <= parts.length; length++) directories.add(parts.slice(0, length).join('/'));
  }
  const generated = new Set(prepared ? ['source/node_modules', 'source/apps/web/dist'] : []);
  const found = new Set();
  async function walk(relative) {
    const path = join(directory, relative), stat = await lstat(path);
    if (stat.isSymbolicLink()) fail('发行目录不能含符号链接');
    if (generated.has(relative)) {
      if (!stat.isDirectory()) fail('构建产物目录无效');
      return;
    }
    if (stat.isDirectory()) {
      if (relative && !directories.has(relative)) fail('发行目录包含清单外目录');
      for (const name of (await readdir(path)).sort()) await walk(relative ? `${relative}/${name}` : name);
    } else {
      // Finder also adds root metadata when an installed release is browsed.
      // This bounded ordinary file is never copied or included in execution bindings.
      if (relative === '.DS_Store') { await releaseRegularFile(path, 1024 * 1024); return; }
      if (relative === 'release-manifest.json' || prepared && relative === 'prepared.json') return;
      const file = expected.get(relative);
      if (!file) fail('发行目录包含清单外文件');
      const bytes = await releaseRegularFile(path);
      if (bytes.length !== file.size || sha256(bytes) !== file.sha256) fail('发行文件哈希校验失败');
      // Windows ZIP extraction cannot preserve POSIX execute bits. Check these
      // only on Mac/Linux; executable entry points must remain double-clickable.
      if (process.platform !== 'win32' && file.mode === 0o755 && (stat.mode & 0o111) !== 0o111) fail('发行启动文件缺少执行权限');
      found.add(relative);
    }
  }
  await walk('');
  if (found.size !== expected.size) fail('发行文件缺失');
  const {verifyWebArtifact}=await import('./web-artifact.mjs');
  const webArtifact=await verifyWebArtifact(directory,manifest);
  const preparedFiles = prepared ? await verifyPreparedFiles(directory, manifest, runtime, webArtifact) : undefined;
  return { manifest, sourceDirectory: join(directory, 'source'), signatureVerified: false, ...(preparedFiles ?? {}) };
}

async function verifyPreparedFiles(directory, manifest, runtime, webArtifact) {
  const receiptBytes = await releaseRegularFile(join(directory, 'prepared.json'));
  const receipt = JSON.parse(receiptBytes.toString('utf8'));
  if (receipt?.format === 'tongzhou-prepared-release' && receipt.schemaVersion === 1) fail('旧准备回执缺少完整执行保护；请保留旧版本并准备新版安装包');
  if (!strictKeys(receipt, ['format', 'schemaVersion', 'releaseId', 'sourceHash', 'target', 'nodeVersion', 'builtFiles', 'dependencies', 'runtime']) ||
      receipt.format !== 'tongzhou-prepared-release' || receipt.schemaVersion !== 2 || receipt.releaseId !== manifest.releaseId ||
      receipt.sourceHash !== manifest.sourceHash || receipt.target !== manifest.target || receipt.nodeVersion !== manifest.node.version ||
      !Array.isArray(receipt.builtFiles) || !receipt.builtFiles.length || receipt.builtFiles.length > releaseLimits.files) fail('构建回执无效或不属于此发行版本');
  if(webArtifact){
    const fixed=new Map(webArtifact.files.map(file=>[`source/apps/web/dist/${file.path}`,file]));
    if(receipt.builtFiles.length!==fixed.size || receipt.builtFiles.some(file=>{
      const expected=fixed.get(file?.path);
      return !expected || file.size!==expected.size || file.sha256!==expected.sha256;
    }))fail('已准备网页与发行端固定产物不一致；未启动或切换');
  }
  if (!strictKeys(receipt.dependencies, ['schemaVersion', 'sha256', 'fileCount', 'totalBytes']) || receipt.dependencies.schemaVersion !== 1 ||
      !hex(receipt.dependencies.sha256) || !Number.isSafeInteger(receipt.dependencies.fileCount) || !Number.isSafeInteger(receipt.dependencies.totalBytes) ||
      JSON.stringify(receipt.dependencies) !== JSON.stringify(await preparedDependencyBinding(directory, manifest))) fail('完整执行依赖已变化；未启动或切换，请保留现场并准备新版本');
  const expectedRuntime = {version: manifest.node.version, target: manifest.target, sha256: runtimeExecutableHashes[manifest.target], archiveHash: manifest.node.sha256};
  if (!strictKeys(receipt.runtime, Object.keys(expectedRuntime)) || Object.keys(expectedRuntime).some(key => receipt.runtime[key] !== expectedRuntime[key])) fail('固定 Node 身份与准备回执不一致');
  if (runtime) {
    if(manifest.target!==`${process.platform}-${process.arch}`)fail('安装包与当前电脑系统或架构不一致');
    await verifyPinnedRuntime(runtime, manifest.target);
  }
  // npm's internal .bin/workspace links are inventoried above. The actual
  // interpreter entry must never resolve through a substituted package link.
  let runtimeDirectory = join(directory, 'source');
  for (const name of ['node_modules', 'tsx', 'dist']) {
    runtimeDirectory = join(runtimeDirectory, name);
    const stat = await lstat(runtimeDirectory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) fail('已准备的运行入口不能经过链接');
  }
  for (const name of ['cli.mjs', 'loader.mjs']) await releaseRegularFile(join(runtimeDirectory, name));
  const files = new Map(), names = new Set(); let total = 0;
  for (const file of receipt.builtFiles) {
    if (!strictKeys(file, ['path', 'size', 'sha256']) || !file.path.startsWith('source/apps/web/dist/') ||
        !Number.isSafeInteger(file.size) || file.size < 0 || file.size > releaseLimits.fileBytes || !hex(file.sha256)) fail('构建文件清单无效');
    releasePath(file.path);
    const key = file.path.normalize('NFC').toLowerCase();
    if (names.has(key)) fail('构建清单路径重复');
    names.add(key); files.set(file.path, file); total += file.size;
  }
  if (!files.has('source/apps/web/dist/index.html') || total > releaseLimits.totalBytes) fail('构建文件清单不完整');
  const found = new Set(), directories = new Set(['source/apps/web/dist']);
  for (const file of receipt.builtFiles) {
    const parts = file.path.split('/'); parts.pop();
    for (let length = 4; length <= parts.length; length++) directories.add(parts.slice(0, length).join('/'));
  }
  async function walk(relative) {
    const path = join(directory, relative), stat = await lstat(path);
    if (stat.isSymbolicLink()) fail('构建文件不能是链接');
    if (stat.isDirectory()) {
      if (!directories.has(relative)) fail('构建目录包含清单外目录');
      for (const name of (await readdir(path)).sort()) await walk(`${relative}/${name}`);
    } else {
      const file = files.get(relative);
      if (!file) fail('构建目录包含清单外文件');
      const bytes = await releaseRegularFile(path);
      if (bytes.length !== file.size || sha256(bytes) !== file.sha256) fail('构建文件哈希校验失败');
      found.add(relative);
    }
  }
  await walk('source/apps/web/dist');
  if (found.size !== files.size) fail('构建文件缺失');
  return {receipt, receiptHash:sha256(receiptBytes)};
}

/** Full npm tree binding; only internal relative links and exact workspace roots are allowed. */
export async function preparedDependencyBinding(directory, manifest) {
  const base=await lstat(directory);if(!base.isDirectory()||base.isSymbolicLink())fail('完整执行依赖根目录不能是符号链接');
  const source = join(await realpath(directory), 'source'), modules = join(source, 'node_modules');
  const root = await lstat(modules);
  if (!root.isDirectory() || root.isSymbolicLink() || await realpath(modules) !== modules ||
    process.getuid&&root.uid!==process.getuid() || process.platform!=='win32'&&(root.mode&0o022)) fail('完整执行依赖目录无效或包含符号链接');
  const entries = [], names = new Set(); let totalBytes = 0;
  const workspaces = new Map([['@relay/web','apps/web'], ['@relay/server','apps/server'], ['@relay/worker','apps/worker'], ['@relay/contracts','packages/contracts']]);
  const safe = path => typeof path === 'string' && path.length <= 1024 && !isAbsolute(path) && !/[\\\x00-\x1f\x7f]/.test(path)
    && path.split('/').every(part => part && part !== '.' && part !== '..');
  async function walk(at, prefix = '') {
    for (const name of (await readdir(at)).sort()) {
      const path = prefix ? `${prefix}/${name}` : name;
      if (!safe(path) || entries.length >= 100_000) fail('完整执行依赖名称或数量无效');
      const key = path.normalize('NFC').toLowerCase(); if (names.has(key)) fail('完整执行依赖路径重复'); names.add(key);
      const absolute = join(at,name), info = await lstat(absolute);
      if (process.getuid && info.uid !== process.getuid()) fail('完整执行依赖不属于当前用户');
      if (!info.isSymbolicLink() && process.platform !== 'win32' && (info.mode & 0o022)) fail('完整执行依赖允许其他用户写入');
      const mode = process.platform === 'win32' ? 0 : info.mode & 0o777;
      if (info.isSymbolicLink()) {
        const target = await readlink(absolute);
        if (!target || target.length > 1024 || /[\x00-\x1f\x7f]/.test(target)) fail('完整执行依赖链接无效');
        const resolved = resolve(dirname(absolute), target), workspace = workspaces.get(path);
        if(isAbsolute(target)&&!workspace)fail('完整执行依赖绝对链接不是已登记工作区');
        if (await realpath(resolved) !== resolved) fail('完整执行依赖链接存在链、循环或替换');
        const targetInfo = await lstat(resolved);
        if ((!targetInfo.isDirectory() && !targetInfo.isFile()) || process.platform !== 'win32' && (targetInfo.mode & 0o022)) fail('完整执行依赖链接目标无效');
        if (workspace) {
          if (resolved !== join(source,workspace) || !targetInfo.isDirectory()) fail('完整执行依赖工作区链接出界');
          const files = canonicalFiles(manifest.files.filter(file => file.path.startsWith(`source/${workspace}/`)));
          if (!files.length) fail('完整执行依赖工作区未登记');
          entries.push({path,kind:'link',target:relative(dirname(absolute),resolved).split(sep).join('/'),workspace,sha256:sha256(Buffer.from(JSON.stringify(files)))});
        } else {
          if (!resolved.startsWith(`${modules}${sep}`)) fail('完整执行依赖链接出界');
          entries.push({path,kind:'link',target:relative(dirname(absolute),resolved).split(sep).join('/'),resolvedPath:relative(modules,resolved).split(sep).join('/')});
        }
      } else if (info.isDirectory()) { entries.push({path,kind:'directory',mode}); await walk(absolute,path); }
      else if (info.isFile()) {
        if (info.nlink !== 1 || (totalBytes += info.size) > 2 * 1024 * 1024 * 1024) fail('完整执行依赖包含硬链接或超过限额');
        const bytes = await releaseRegularFile(absolute,256 * 1024 * 1024);
        entries.push({path,kind:'file',size:bytes.length,sha256:sha256(bytes),mode});
      } else fail('完整执行依赖包含特殊文件');
    }
  }
  await walk(modules);
  for (const path of ['tsx/dist/cli.mjs','tsx/dist/loader.mjs']) if (!entries.some(entry => entry.path === path && entry.kind === 'file')) fail('完整执行依赖缺少准确启动入口');
  entries.sort((a,b) => Buffer.compare(Buffer.from(a.path),Buffer.from(b.path)));
  return {schemaVersion:1,sha256:sha256(Buffer.from(JSON.stringify(entries))),fileCount:entries.length,totalBytes};
}

/** npm uses absolute workspace junctions on Windows. Rebase only previously verified internal targets after the atomic directory move. */
export async function relocatePreparedDependencyLinks(directory, previousDirectory) {
  const source=resolve(directory,'source'),previous=resolve(previousDirectory,'source'),modules=join(source,'node_modules');
  const workspaces=new Map([['@relay/web','apps/web'],['@relay/server','apps/server'],['@relay/worker','apps/worker'],['@relay/contracts','packages/contracts']]);
  async function walk(at,prefix='') {
    for(const name of await readdir(at)) {
      const path=prefix?`${prefix}/${name}`:name,absolute=join(at,name),info=await lstat(absolute);
      if(info.isDirectory()&&!info.isSymbolicLink())await walk(absolute,path);
      else if(info.isSymbolicLink()) {
        const old=await readlink(absolute);if(!isAbsolute(old))continue;
        const target=resolve(old),workspace=workspaces.get(path);
        let moved;
        if(workspace&&target===join(previous,workspace))moved=join(source,workspace);
        else fail('准备依赖链接在切换目录期间变化；旧版本保持可用');
        if(await realpath(moved)!==moved)fail('准备依赖链接的新目标无效');
        await unlink(absolute);await symlink(moved,absolute,process.platform==='win32'?'junction':undefined);
      }
    }
  }
  await walk(modules);
}

/** Read bytes only: never execute an arbitrary interpreter to ask its identity. */
export async function verifyPinnedRuntime(runtime, target) {
  if (!releaseTargets.includes(target) || target !== `${process.platform}-${process.arch}` || !isAbsolute(runtime)) fail('请使用准备窗口提供的固定运行环境');
  const normalized = resolve(runtime);
  if (await realpath(normalized) !== normalized) fail('固定运行环境不能经过链接');
  for (let at = dirname(normalized);; at = dirname(at)) {
    const info = await lstat(at); if (!info.isDirectory() || info.isSymbolicLink()) fail('固定运行环境不能经过链接');
    if (dirname(at) === at) break;
  }
  const info = await lstat(normalized);
  if (process.getuid && info.uid !== process.getuid() || process.platform !== 'win32' && ((info.mode & 0o022) || !(info.mode & 0o111))) fail('固定运行环境权限无效');
  if (sha256(await releaseRegularFile(normalized,256 * 1024 * 1024)) !== runtimeExecutableHashes[target]) fail('固定 Node 可执行文件已变化；未执行程序或切换版本');
  return {version:runtimePins[target].version,target,sha256:runtimeExecutableHashes[target],archiveHash:runtimePins[target].sha256};
}

/** Before preparing dependencies, authenticate npm itself; a valid Node alone cannot authenticate a replaced npm script. */
export async function verifyPinnedNpm(runtime,target) {
  await verifyPinnedRuntime(runtime,target);
  const root=target==='win32-x64'?join(dirname(runtime),'node_modules/npm'):resolve(dirname(runtime),'../lib/node_modules/npm');
  for(let at=root;;at=dirname(at)){
    const info=await lstat(at);if(!info.isDirectory()||info.isSymbolicLink())fail('固定 npm 目录不能经过链接');
    if(dirname(at)===at)break;
  }
  const entries=[],names=new Set();let total=0;
  async function walk(at,prefix='') {
    const parent=await lstat(at);
    if(process.getuid&&parent.uid!==process.getuid()||process.platform!=='win32'&&(parent.mode&0o022))fail('固定 npm 目录权限无效');
    for(const name of(await readdir(at)).sort()) {
      const path=prefix?`${prefix}/${name}`:name,key=path.normalize('NFC').toLowerCase();
      if(path.length>1024||/[\\\p{Cc}\p{Cf}]/u.test(path)||names.has(key)||entries.length>=10_000)fail('固定 npm 文件目录无效');names.add(key);
      const absolute=join(at,name),info=await lstat(absolute);
      if(info.isSymbolicLink()||process.getuid&&info.uid!==process.getuid()||process.platform!=='win32'&&(info.mode&0o022))fail('固定 npm 文件不能是链接或允许他人写入');
      if(info.isDirectory()){entries.push({path,kind:'directory'});await walk(absolute,path);}
      else if(info.isFile()) {
        if((total+=info.size)>100*1024*1024)fail('固定 npm 文件超过限额');
        const bytes=await releaseRegularFile(absolute,16*1024*1024);entries.push({path,kind:'file',size:bytes.length,sha256:sha256(bytes)});
      }else fail('固定 npm 文件类型无效');
    }
  }
  await walk(root);entries.sort((a,b)=>Buffer.compare(Buffer.from(a.path),Buffer.from(b.path)));
  if(sha256(Buffer.from(JSON.stringify(entries)))!==runtimeNpmTreeHashes[target])fail('固定 npm 完整文件已变化；未安装依赖或执行构建');
  return join(root,'bin/npm-cli.js');
}

/** Immutable downloaded package. Unknown files/directories are always errors. */
export const verifyReleaseBundle = directory => verify(directory, false);
export const verifyPackage = verifyReleaseBundle;
/** A prepared release may additionally contain only its dependencies and UI build. */
export const verifyPreparedRelease = (directory, runtime) => verify(directory, true, runtime);
