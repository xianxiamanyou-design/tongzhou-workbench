import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readdir, readFile, readlink, realpath, rename, unlink } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import {assertStableServiceLaunchLease,withStableServiceMaintenanceLease} from './stable-service-lease.mjs';

const format = 'tongzhou-stable-service';
const metadataName = '.local/stable-service.json';
const handoffName = '.local/stable-service-handoff.json';
const required = ['package.json', 'package-lock.json', 'apps/server/src/main.ts', 'apps/web/dist/index.html'];
const sourcePattern = /^\.local\/(?:checkpoints\/[A-Za-z0-9][A-Za-z0-9._-]{0,100}\/previous-source\/product creation|stable-services\/[A-Za-z0-9][A-Za-z0-9._-]{0,100}\/source)$/;
const dataPattern = /^\.local\/daily-data\/[A-Za-z0-9][A-Za-z0-9._-]{0,100}\/data$/;
const maximumFiles = 10_000;
const maximumBytes = 512 * 1024 * 1024;
export class StableServicePublicationUncertainError extends Error {
  constructor(){
    super('稳定服务检查失败：选择已写入，但持久完成未证实；请只读核对当前选择和作业记录，不要重新发布或回退。');
    this.name='StableServicePublicationUncertainError';
    Object.defineProperties(this,{code:{value:'ERR_STABLE_SERVICE_PUBLICATION_UNCERTAIN',enumerable:true},committed:{value:true,enumerable:true}});
  }
}
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const fail = message => { throw Error(`稳定服务检查失败：${message}。未改用当前源码。`); };
/** Trusted in-process contract seam only. The shipped CLI always uses the
 * default real host, ownership and POSIX authority; no option/env enables it. */
export function createStableServiceResolver(assertPathPermissions) {
if (assertPathPermissions !== undefined && typeof assertPathPermissions !== 'function') fail('内部文件权限检查必须是明确的函数');
const owner = process.getuid?.();
const permissions = async (path, privatePath = false) => {
  if (assertPathPermissions) return assertPathPermissions(path, privatePath);
  const info = await lstat(path);
  if (info.mode & (privatePath ? 0o077 : 0o022) || (owner !== undefined && info.uid !== owner)) fail('文件权限不安全');
};
const keysAre = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const safePath = path => typeof path === 'string' && path.length <= 1024 && !isAbsolute(path)
  && !/[\\\x00-\x1f\x7f]/.test(path) && path.split('/').every(part => part && part !== '.' && part !== '..');
const hostDependency = path => /^\.local\/(zcode-host-stable-[a-f0-9]{4,40}-recovery)\/(?:packages\/server\/)?node_modules\/.+/.exec(path);
const safeLink = target => typeof target === 'string' && target.length > 0 && target.length <= 1024
  && !isAbsolute(target) && !/[\\\x00-\x1f\x7f]/.test(target);

async function ordinary(path, directory = false) {
  const info = await lstat(path);
  if (info.isSymbolicLink() || !(directory ? info.isDirectory() : info.isFile())) fail('发现符号链接或非常规文件');
  if (owner !== undefined && info.uid !== owner) fail('文件不属于当前用户');
  return info;
}

async function rootPath(projectRoot) {
  if (!assertPathPermissions && process.platform === 'win32') fail('本机稳定源码启动链尚未支持 Windows；请使用对应系统准备包');
  const root = resolve(projectRoot);
  await ordinary(root, true);
  // System aliases such as /var are normalized; the project itself cannot be a symlink.
  return realpath(root);
}

async function metadataDirectory(root) {
  const path = join(root, '.local');
  const info = await ordinary(path, true);
  await permissions(path);
  return path;
}
async function syncDirectory(path,privatePath=false) {
  // Native classic maintenance is POSIX only. Windows uses this resolver only
  // through its explicit synthetic authority seam, not a native deployment.
  if(process.platform==='win32')return;
  const before=await ordinary(path,true);await permissions(path,privatePath);
  const handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try {
    const opened=await handle.stat();if(!opened.isDirectory()||opened.ino!==before.ino||opened.dev!==before.dev)fail('持久目录在同步前变化');
    await handle.sync();
    const current=await ordinary(path,true);if(current.ino!==opened.ino||current.dev!==opened.dev)fail('持久目录在同步期间变化');
  }finally{await handle.close();}
}

async function sourcePath(root, sourceDirectory) {
  if (!sourcePattern.test(sourceDirectory)) fail('稳定源码位置不在固定本机副本目录');
  let path = root;
  for (const part of sourceDirectory.split('/')) {
    path = join(path, part);
    const info = await ordinary(path, true);
    await permissions(path);
  }
  return path;
}

async function inventory(root, source) {
  const files = [];
  const links = [];
  let bytes = 0;
  const walk = async (directory, prefix = '') => {
    for (const entry of (await readdir(directory)).sort()) {
      const path = prefix ? `${prefix}/${entry}` : entry;
      if (!safePath(path)) fail('源码包含不受支持的文件名');
      const absolute = join(directory, entry);
      const info = await lstat(absolute);
      if (path === 'node_modules') {
        await ordinary(absolute, true);
        continue;
      }
      if (path.startsWith('.local/') && path !== '.local/zcode-host-deployment.json'
        && !/^\.local\/zcode-host-stable-[a-f0-9]{4,40}-recovery(?:\/|$)/.test(path)) fail('源码副本中混入私有数据目录');
      if (/^\.local\/zcode-host-stable-[a-f0-9]{4,40}-recovery\/(?:host-process\.json|host-workspace\.json|host-startup\.json|host-startup\.lock|host-access-token|host\.log)$/.test(path)) {
        // Exact local Host receipts change during operation. The lifecycle
        // reader validates startup state separately; it is not executable
        // source or an execution grant. Never read or package the token.
        if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1
          || info.size > (entry === 'host.log' ? 16 * 1024 * 1024 : 4096)
          || (owner !== undefined && info.uid !== owner)) fail('Host 运行记录不是本人私有普通文件');
        await permissions(absolute, true);
        continue;
      }
      if (info.isSymbolicLink()) {
        // pnpm package imports may use relative links, confined to the same inventoried public Host dependencies.
        const host = hostDependency(path);
        if (!host || (owner !== undefined && info.uid !== owner)) fail('源码包含符号链接');
        const target = await readlink(absolute);
        if (!safeLink(target)) fail('Host 依赖链接不是受控相对链接');
        const targetPath = resolve(dirname(absolute), target);
        const dependencyRoot = join(source, '.local', host[1], 'node_modules');
        if (!targetPath.startsWith(`${dependencyRoot}${sep}`) || await realpath(targetPath) !== targetPath) fail('Host 依赖链接出界或再次指向链接');
        const targetInfo = await lstat(targetPath);
        if ((!targetInfo.isDirectory() && !targetInfo.isFile())
          || (owner !== undefined && targetInfo.uid !== owner)) fail('Host 依赖链接目标无效');
        await permissions(targetPath);
        links.push({ path, kind: 'symlink', target, resolvedPath: relative(source, targetPath).split(sep).join('/') });
        continue;
      }
      if (owner !== undefined && info.uid !== owner) fail('源码文件不属于当前用户');
      await permissions(absolute);
      if (info.isDirectory()) await walk(absolute, path);
      else if (info.isFile()) {
        if (info.nlink !== 1) fail('源码包含硬链接');
        if (files.length + 1 > maximumFiles || (bytes += info.size) > maximumBytes) fail('源码清单超出限额');
        const handle = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW);
        let body;
        try {
          const current = await handle.stat();
          if (!current.isFile() || current.dev !== info.dev || current.ino !== info.ino || current.size !== info.size) fail('源码在检查中变化');
          body = await handle.readFile();
          if (body.length !== info.size) fail('源码在检查中变化');
        } finally { await handle.close(); }
        files.push({ path, size: body.length, sha256: sha256(body) });
      } else fail('源码包含非常规文件');
    }
  };
  await walk(source);
  files.sort((a, b) => a.path.localeCompare(b.path, 'en'));
  const publicFiles = [...files];
  for (const link of links) {
    const targets = publicFiles.filter(file => file.path === link.resolvedPath || file.path.startsWith(`${link.resolvedPath}/`));
    if (targets.length === 0 || files.length + links.length > maximumFiles) fail('Host 依赖链接目标没有完整公开文件清单');
    files.push({ ...link, targetHash: sha256(JSON.stringify(targets)) });
  }
  files.sort((a, b) => a.path.localeCompare(b.path, 'en'));
  if (!required.every(path => files.some(file => file.path === path))) fail('稳定源码或页面构建缺失');
  return files;
}

async function dependencies(source, sourceFiles) {
  const directory = join(source, 'node_modules');
  const info = await ordinary(directory, true);
  await permissions(directory);
  const files = [], links = [];
  let totalBytes = 0;
  const workspace = new Map([['@relay/web', 'apps/web'], ['@relay/contracts', 'packages/contracts'],
    ['@relay/server', 'apps/server'], ['@relay/worker', 'apps/worker']]);
  const walk = async (current, prefix = '') => {
    for (const entry of (await readdir(current)).sort()) {
      const path = prefix ? `${prefix}/${entry}` : entry;
      if (!safePath(path)) fail('稳定依赖文件名无效');
      const absolute = join(current, entry), info = await lstat(absolute);
      if (owner !== undefined && info.uid !== owner) fail('稳定依赖不属于当前用户');
      if (info.isSymbolicLink()) {
        const target = await readlink(absolute);
        if (!safeLink(target)) fail('稳定依赖不是受控相对链接');
        const targetPath = resolve(dirname(absolute), target), fixedWorkspace = workspace.get(path);
        if (await realpath(targetPath) !== targetPath) fail('稳定依赖链接存在链或循环');
        if (fixedWorkspace) {
          if (targetPath !== join(source, fixedWorkspace)) fail('稳定工作区依赖链接出界');
          links.push({ path, target, workspace: fixedWorkspace });
        } else {
          if (!targetPath.startsWith(`${directory}${sep}`)) fail('稳定依赖链接出界');
          links.push({ path, target, resolvedPath: relative(directory, targetPath).split(sep).join('/') });
        }
        continue;
      }
      await permissions(absolute);
      if (info.isDirectory()) await walk(absolute, path);
      else if (info.isFile()) {
        if (info.nlink !== 1 || files.length + links.length >= 100_000 || (totalBytes += info.size) > 2 * 1024 * 1024 * 1024) fail('稳定依赖不是受控普通文件或超过限额');
        const handle = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const current = await handle.stat();
          if (!current.isFile() || current.ino !== info.ino || current.dev !== info.dev || current.size !== info.size) fail('稳定依赖在检查中变化');
          const body = await handle.readFile();
          if (body.length !== info.size) fail('稳定依赖在检查中变化');
          files.push({ path, size: body.length, sha256: sha256(body), mode: info.mode & 0o777 });
        } finally { await handle.close(); }
      } else fail('稳定依赖包含非常规文件');
    }
  };
  await walk(directory);
  if (files.length + links.length > 100_000) fail('稳定依赖清单超过限额');
  files.sort((a, b) => a.path.localeCompare(b.path, 'en'));
  const publicFiles = [...files];
  for (const link of links) {
    const target = link.workspace ?? link.resolvedPath;
    const targets = (link.workspace ? sourceFiles : publicFiles).filter(file => file.path === target || file.path.startsWith(`${target}/`));
    if (targets.length === 0) fail('稳定依赖链接目标没有完整文件清单');
    files.push({ ...link, kind: 'symlink', targetHash: sha256(JSON.stringify(targets)) });
  }
  files.sort((a, b) => a.path.localeCompare(b.path, 'en'));
  const hashes = [];
  for (const path of ['package-lock.json', 'node_modules/tsx/package.json', 'node_modules/tsx/dist/loader.mjs']) {
    if (path.startsWith('node_modules')) {
      await ordinary(join(source, 'node_modules/tsx'), true);
      if (path.includes('/dist/')) await ordinary(join(source, 'node_modules/tsx/dist'), true);
    }
    await ordinary(join(source, path));
    hashes.push(sha256(await readFile(join(source, path))));
  }
  return { mode: 'isolated', lockHash: hashes[0], packageHash: hashes[1], loaderHash: hashes[2],
    treeHash: sha256(JSON.stringify(files)), fileCount: files.length, totalBytes };
}

function parseRecord(body) {
  let value;
  try { value = JSON.parse(body); } catch { fail('元数据不是有效 JSON'); }
  const keys = ['format', 'schemaVersion', 'sourceDirectory', 'sourceRef', 'sourceHash', 'files', 'dependencies'];
  if ([2,3].includes(value?.schemaVersion)) keys.push('dataDirectory');
  if (value?.schemaVersion === 3) keys.push('minLaunchProtocol');
  if (!keysAre(value, keys)
    || value.format !== format || ![1, 2, 3].includes(value.schemaVersion) || typeof value.sourceDirectory !== 'string' || !sourcePattern.test(value.sourceDirectory)
    || value.schemaVersion >= 2 && (typeof value.dataDirectory !== 'string' || !dataPattern.test(value.dataDirectory))
    || value.schemaVersion === 3 && value.minLaunchProtocol !== 'lease-v1'
    || typeof value.sourceRef !== 'string' || !/^[a-f0-9]{40}$/.test(value.sourceRef)
    || typeof value.sourceHash !== 'string' || !/^[a-f0-9]{64}$/.test(value.sourceHash)
    || !Array.isArray(value.files) || value.files.length === 0 || value.files.length > maximumFiles) fail('元数据格式不兼容');
  if (!keysAre(value.dependencies, ['mode', 'lockHash', 'packageHash', 'loaderHash', 'treeHash', 'fileCount', 'totalBytes'])
    || value.dependencies.mode !== 'isolated' || !Number.isSafeInteger(value.dependencies.fileCount)
    || value.dependencies.fileCount < 1 || value.dependencies.fileCount > 100_000 || !Number.isSafeInteger(value.dependencies.totalBytes)
    || value.dependencies.totalBytes < 0 || value.dependencies.totalBytes > 2 * 1024 * 1024 * 1024
    || !['lockHash', 'packageHash', 'loaderHash', 'treeHash'].every(key => typeof value.dependencies[key] === 'string' && /^[a-f0-9]{64}$/.test(value.dependencies[key]))) fail('依赖记录无效');
  let size = 0;
  const paths = new Set();
  for (const file of value.files) {
    if (!file || typeof file !== 'object' || Array.isArray(file) || !safePath(file.path)
      || file.path.split('/')[0] === 'node_modules' || paths.has(file.path)) fail('源码清单格式无效');
    if (file.kind === 'symlink') {
      const host = hostDependency(file.path);
      if (!keysAre(file, ['path', 'kind', 'target', 'resolvedPath', 'targetHash']) || !host || !safeLink(file.target)
        || !safePath(file.resolvedPath) || !file.resolvedPath.startsWith(`.local/${host[1]}/node_modules/`)
        || typeof file.targetHash !== 'string' || !/^[a-f0-9]{64}$/.test(file.targetHash)) fail('Host 依赖链接清单无效');
    } else if (!keysAre(file, ['path', 'size', 'sha256']) || !Number.isSafeInteger(file.size) || file.size < 0
      || (size += file.size) > maximumBytes || typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256)) fail('源码清单格式无效');
    paths.add(file.path);
  }
  const ordered = [...value.files].sort((a, b) => a.path.localeCompare(b.path, 'en'));
  if (JSON.stringify(ordered) !== JSON.stringify(value.files) || sha256(JSON.stringify(value.files)) !== value.sourceHash) fail('源码清单摘要不一致');
  return value;
}

async function dataPath(root, dataDirectory) {
  if (!dataPattern.test(dataDirectory)) fail('新资料位置不在固定独立日常数据目录');
  let path = root;
  for (const part of dataDirectory.split('/')) {
    path = join(path, part);
    await ordinary(path, true);
    await permissions(path, part !== '.local');
  }
  await databaseFile(path);
  return path;
}
async function databaseFile(data) {
  const directory = join(data, 'data');
  await ordinary(directory, true); await permissions(directory, true);
  const path = join(directory, 'workbench.sqlite'), info = await ordinary(path);
  if (info.nlink !== 1) fail('资料库不能是硬链接');
  await permissions(path, true);
}
async function readSelection(root) {
  const path = join(root, metadataName), info = await ordinary(path);
  if (info.nlink !== 1 || info.size > 2 * 1024 * 1024) fail('元数据必须是本人私有的普通文件');
  await permissions(path, true);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await file.stat();
    if (before.ino !== info.ino || before.dev !== info.dev || before.size !== info.size) fail('元数据在检查中变化');
    const bytes = await file.readFile(), after = await file.stat();
    if (bytes.length !== info.size || before.mtimeMs !== after.mtimeMs || before.size !== after.size) fail('元数据在检查中变化');
    return { bytes, record: parseRecord(bytes.toString('utf8')), hash: sha256(bytes), ino: info.ino, dev: info.dev };
  } finally { await file.close(); }
}
async function assertHandoff(root, operationId) {
  const path=join(root,handoffName);let info;
  try {info=await ordinary(path);}catch(error){if(error.code==='ENOENT')return;throw error;}
  await metadataDirectory(root);
  await permissions(path,true);
  if(info.nlink!==1||info.size>4096)fail('日常接续记录不安全，须在新版启动器核对');
  const handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try {
    const bytes=await handle.readFile(),after=await handle.stat(),atPath=await lstat(path);
    if(info.ino!==after.ino||info.dev!==after.dev||info.size!==after.size||info.mtimeMs!==after.mtimeMs||info.ctimeMs!==after.ctimeMs||
      after.ino!==atPath.ino||after.dev!==atPath.dev)fail('日常接续记录在读取期间改变');
    let record;try{record=JSON.parse(bytes.toString('utf8'));}catch{fail('日常接续记录无效，须在新版启动器核对');}
    if(!keysAre(record,['format','schemaVersion','operationId','targetRoot','selectorHash'])||record.format!=='tongzhou-stable-service-handoff'||record.schemaVersion!==1||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(record.operationId)||typeof record.targetRoot!=='string'||!isAbsolute(record.targetRoot)||resolve(record.targetRoot)!==record.targetRoot||/[\x00-\x1f\x7f]/.test(record.targetRoot)||
      !/^[a-f0-9]{64}$/.test(record.selectorHash))fail('日常接续记录无效，须在新版启动器核对');
    if(operationId!==record.operationId)fail('此日常入口已进入托管接续，请在新版启动器查看接续状态；未启动旧版');
  }finally{await handle.close();}
}
async function assertIdle(data) {
  const path = join(data, 'server.lock');
  let info;
  try { info = await ordinary(path); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (info.nlink !== 1 || info.size > 4096) fail('服务运行记录无效，须人工核对');
  await permissions(path, true);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  let value;
  try {
    const actual = await file.stat();
    if (actual.dev !== info.dev || actual.ino !== info.ino) fail('服务运行记录在检查中变化');
    value = JSON.parse(await file.readFile('utf8'));
  } finally { await file.close(); }
  if (!keysAre(value, ['pid']) || !Number.isSafeInteger(value.pid) || value.pid < 1 || value.pid > 2147483647)
    fail('服务运行记录无效，须人工核对');
  try { process.kill(value.pid, 0); }
  catch (error) { if (error.code === 'ESRCH') return; fail('服务进程状态无法核实，未切换'); }
  fail('原服务或候选服务仍在运行，请先正常停止');
}

/** Read-only local maintenance inspection; never changes a selection or launches a process. */
async function inspectStableServiceSource(projectRoot, sourceDirectory) {
  const root = await rootPath(projectRoot);
  await metadataDirectory(root);
  const source = await sourcePath(root, sourceDirectory);
  const files = await inventory(root, source);
  return { files, sourceHash: sha256(JSON.stringify(files)), dependencies: await dependencies(source, files) };
}

/** Read-only: absence preserves the original checkout; a broken selection never silently falls back. */
async function resolveStableService(projectRoot) {
  return resolveSelection(projectRoot,false);
}
/** Read-only metadata for a new launcher UI. Its result grants no startup and
 * cannot substitute for a branded lease passed to resolveLeasedStableService. */
async function previewStableService(projectRoot) {
  return {...await resolveSelection(projectRoot,true),state:'preview',launchAuthorized:false};
}
// Private graph reader: default resolution cannot enable protocol-gated data.
// Preview/maintenance may inspect it; actual launch separately checks a brand.
async function resolveSelection(projectRoot,allowProtocolMetadata) {
  const root = await rootPath(projectRoot);
  await assertHandoff(root);
  const metadata = join(root, metadataName);
  let info;
  try { info = await lstat(metadata); } catch (error) {
    if (error.code === 'ENOENT') {
      // Do not treat a symlinked or inaccessible .local as absence.
      try { await metadataDirectory(root); } catch (localError) { if (localError.code !== 'ENOENT') throw localError; }
      return { stable: false, projectDirectory: root, sourceDirectory: root, dataDirectory: join(root, '.local') };
    }
    throw error;
  }
  await metadataDirectory(root);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1
    || (owner !== undefined && info.uid !== owner) || info.size > 2 * 1024 * 1024) fail('元数据必须是本人私有的普通文件');
  await permissions(metadata, true);
  const { record } = await readSelection(root);
  if(record.schemaVersion===3&&!allowProtocolMetadata)fail('此日常选择需要租约启动协议 lease-v1，请使用新版启动器');
  const source = await sourcePath(root, record.sourceDirectory);
  const files = await inventory(root, source);
  if (JSON.stringify(files) !== JSON.stringify(record.files)) fail('稳定源码有缺失、新增或内容变化');
  if (JSON.stringify(await dependencies(source, files)) !== JSON.stringify(record.dependencies)) fail('稳定副本完整依赖树发生变化');
  const data = record.schemaVersion >= 2 ? await dataPath(root, record.dataDirectory) : join(root, '.local');
  return { stable: true, projectDirectory: root, sourceDirectory: source, dataDirectory: data,
    sourceRef: record.sourceRef, sourceHash: record.sourceHash,...(record.schemaVersion===3?{minLaunchProtocol:record.minLaunchProtocol}:{}) };
}
/** A launch must hold the same lease before resolving and keep it through
 * actual service exit. A prior preview/cached selection grants no startup. */
async function resolveLeasedStableService(projectRoot,lease) {
  const root=await rootPath(projectRoot);
  await assertStableServiceLaunchLease(root,lease);await assertHandoff(root);
  const selected=await resolveSelection(root,true);
  await assertStableServiceLaunchLease(root,lease);await assertHandoff(root);return selected;
}

/** Maintenance-only predecessor. No old module or process is executed. A
 * matching operation may recheck its own guarded source; the CLI exposes no
 * bypass argument. Portable data directories never satisfy this contract. */
async function inspectStableServicePredecessor(projectRoot, expectedMetadataHash, operationId) {
  const root=await rootPath(projectRoot);await metadataDirectory(root);await assertHandoff(root,operationId);
  if(expectedMetadataHash!==undefined&&!/^[a-f0-9]{64}$/.test(expectedMetadataHash))fail('原稳定选择摘要无效');
  const old=await readSelection(root);
  if(![2,3].includes(old.record.schemaVersion))fail('接续需要已固定独立源码与资料的第二版或第三版稳定选择');
  if(expectedMetadataHash!==undefined&&old.hash!==expectedMetadataHash)fail('原稳定选择已变化，请重新核对');
  const source=await sourcePath(root,old.record.sourceDirectory),files=await inventory(root,source);
  if(JSON.stringify(files)!==JSON.stringify(old.record.files))fail('稳定源码有缺失、新增或内容变化');
  const dependency=await dependencies(source,files);
  if(JSON.stringify(dependency)!==JSON.stringify(old.record.dependencies))fail('稳定副本完整依赖树发生变化');
  const data=await dataPath(root,old.record.dataDirectory),latest=await readSelection(root);
  if(latest.hash!==old.hash||latest.ino!==old.ino||latest.dev!==old.dev)fail('原稳定选择在核验期间变化');
  return {projectRoot:root,sourceDirectory:source,dataDirectory:data,selectorHash:old.hash,
    sourceHash:old.record.sourceHash,sourceRef:old.record.sourceRef,dependencyHash:sha256(JSON.stringify(dependency))};
}

/** Explicit local update after independent migration and verification. No data
 * copy, schema migration, process launch, or forceful stop happens here. The
 * exclusive lock serializes this maintenance API; metadata SHA is the CAS. */
async function switchStableService(projectRoot, sourceDirectory, sourceRef, dataDirectory, expectedMetadataHash) {
  const root = await rootPath(projectRoot); await metadataDirectory(root);
  await assertHandoff(root);
  checkSwitchFields(sourceDirectory,sourceRef,dataDirectory,expectedMetadataHash);
  const lease = await (await import('./stable-service-lease.mjs')).acquireStableServiceLease(root,{purpose:'switch'},assertPathPermissions);
  let committed=false,uncertain=false;
  try {
    const result=await publishStableServiceUnderLease(root,{operationId:lease.lease.operationId,sourceDirectory,sourceRef,dataDirectory,expectedMetadataHash},lease);
    committed=true;return result;
  }catch(error) {
    if(error instanceof StableServicePublicationUncertainError)uncertain=true;
    throw error;
  }finally {
    // Unknown durable completion must retain the lease and original typed
    // outcome for explicit inspection; no automatic cleanup/republication.
    if(!uncertain)try{await lease.release();}catch(error){if(!committed&&error.code!=='ENOENT')throw error;}
  }
}
function checkSwitchFields(sourceDirectory,sourceRef,dataDirectory,expectedMetadataHash) {
  if(typeof sourceRef!=='string'||typeof expectedMetadataHash!=='string'||!/^[a-f0-9]{40}$/.test(sourceRef)||!/^[a-f0-9]{64}$/.test(expectedMetadataHash))fail('切换须指定准确提交与原选择摘要');
  if(typeof sourceDirectory!=='string'||typeof dataDirectory!=='string'||!sourcePattern.test(sourceDirectory)||!dataPattern.test(dataDirectory))fail('切换位置不在固定源码及独立数据目录');
}
/** Internal maintenance publication only. Caller retains the same real lease
 * on success or failure. No CLI/env option enables this API or relaxes a fence,
 * service-idle check, source handoff, source graph, or selector CAS. */
async function publishStableServiceUnderLease(projectRoot,request,lease) {
  const keys=['operationId','sourceDirectory','sourceRef','dataDirectory','expectedMetadataHash'];
  const graphKeys=['expectedSourceHash','expectedDependencyHash'];
  if(!keysAre(request,keys)&&!keysAre(request,[...keys,'priorSourcePermit'])&&
    !keysAre(request,[...keys,...graphKeys])&&!keysAre(request,[...keys,...graphKeys,'priorSourcePermit']))fail('维护发布参数无效');
  if(Object.hasOwn(request,'expectedSourceHash')&&!graphKeys.every(key=>typeof request[key]==='string'&&/^[a-f0-9]{64}$/.test(request[key])))fail('维护发布源码和依赖摘要须成对准确指定');
  request=Object.freeze({...request});
  // Enter synchronously before our first await, sharing release's exact gate.
  return withStableServiceMaintenanceLease(projectRoot,lease,request.operationId,async assertOwned=>{
    const root=await rootPath(projectRoot);await metadataDirectory(root);await assertHandoff(root);
    const {sourceDirectory,sourceRef,dataDirectory,expectedMetadataHash}=request;
    checkSwitchFields(sourceDirectory,sourceRef,dataDirectory,expectedMetadataHash);
    const priorIdle=async sourceDataRoot=>{
      if(request.priorSourcePermit===undefined)return assertIdle(sourceDataRoot);
      // A saved JSON/fence/boolean cannot authorize the old database. Only the
      // native module's own opaque brand can freshly reobserve this exact job.
      await (await import('./distribution/mac-process-quiescence.mjs')).assertMacSourceQuiescencePermit(request.priorSourcePermit,
        {projectRoot:root,sourceDataRoot,operationId:request.operationId,lease});
    };
    return publishSelection(root,sourceDirectory,sourceRef,dataDirectory,expectedMetadataHash,assertOwned,priorIdle,request);
  });
}
async function publishSelection(root,sourceDirectory,sourceRef,dataDirectory,expectedMetadataHash,assertOwned,priorIdle,expectations) {
  let temporary, committed = false;
  try {
    await assertOwned();await assertHandoff(root);
    const old = await readSelection(root);
    if (old.hash !== expectedMetadataHash) fail('原稳定选择已变化，请重新核对');
    const prior = await resolveSelection(root,true);
    const priorData = old.record.schemaVersion >= 2 ? join(root, old.record.dataDirectory) : join(root, '.local');
    if (prior.sourceDirectory !== join(root, old.record.sourceDirectory) || prior.dataDirectory !== priorData
      || prior.sourceRef !== old.record.sourceRef || prior.sourceHash !== old.record.sourceHash) fail('原稳定选择在核验期间变化');
    const data = await dataPath(root, dataDirectory);
    if (data === prior.dataDirectory) fail('新版必须使用独立迁移核验后的数据副本');
    await databaseFile(prior.dataDirectory);
    await priorIdle(prior.dataDirectory); await assertIdle(data);
    const source = await sourcePath(root, sourceDirectory), files = await inventory(root, source);
    const record = { format, schemaVersion: 3, sourceDirectory, sourceRef, sourceHash: sha256(JSON.stringify(files)), files,
      dependencies: await dependencies(source, files), dataDirectory,minLaunchProtocol:'lease-v1' };
    if(expectations.expectedSourceHash!==undefined&&(record.sourceHash!==expectations.expectedSourceHash||
      sha256(JSON.stringify(record.dependencies))!==expectations.expectedDependencyHash))fail('维护发布源码或依赖与预检摘要不一致');
    const history = join(root, '.local/stable-service-history');
    await mkdir(history, { recursive: true, mode: 0o700 }); await ordinary(history, true); await permissions(history, true);
    const archive = join(history, `selection-${old.hash}.json`);
    let archived;
    try { archived = await open(archive, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const info = await ordinary(archive); await permissions(archive, true);
      if (info.nlink !== 1 || info.size !== old.bytes.length || sha256(await readFile(archive)) !== old.hash) fail('原选择留存记录不一致');
    }
    if (archived) { try { await archived.writeFile(old.bytes); await archived.sync(); } finally { await archived.close(); } }
    else {
      // An earlier interrupted writer may have left valid cached bytes without
      // syncing them. Recheck and sync that exact archive before trusting it.
      const info=await ordinary(archive),prior=await open(archive,constants.O_RDONLY|constants.O_NOFOLLOW);
      try {
        const opened=await prior.stat();if(opened.ino!==info.ino||opened.dev!==info.dev||opened.nlink!==1||opened.size!==old.bytes.length||sha256(await prior.readFile())!==old.hash)fail('原选择留存记录不一致');
        await prior.sync();
      }finally{await prior.close();}
    }
    await syncDirectory(history,true);await syncDirectory(dirname(history));
    temporary = join(root, `.local/.stable-service-switch-${randomUUID()}.json`);
    const output = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { await output.writeFile(`${JSON.stringify(record, null, 2)}\n`); await output.sync(); } finally { await output.close(); }
    // Keep every check before the publication point. A failed verification
    // therefore cannot leave the selector pointing to an unverified candidate.
    await databaseFile(prior.dataDirectory); await dataPath(root, dataDirectory);
    await priorIdle(prior.dataDirectory); await assertIdle(data);
    const finalSource=await sourcePath(root,sourceDirectory),finalFiles=await inventory(root,finalSource);
    if(JSON.stringify(finalFiles)!==JSON.stringify(record.files)||
      JSON.stringify(await dependencies(finalSource,finalFiles))!==JSON.stringify(record.dependencies))fail('候选源码或执行依赖在发布前变化');
    const latest = await readSelection(root);
    if (latest.hash !== old.hash || latest.ino !== old.ino || latest.dev !== old.dev) fail('原稳定选择在切换期间变化');
    await assertOwned();await assertHandoff(root);
    await rename(temporary, join(root, metadataName)); committed = true;
    try{await syncDirectory(dirname(join(root,metadataName)));}
    catch{throw new StableServicePublicationUncertainError();}
    return { stable: true, projectDirectory: root, sourceDirectory: source, dataDirectory: data,
      sourceRef, sourceHash: record.sourceHash, previousMetadataPath: archive };
  } finally {
    // After atomic publication cleanup must not turn success into a failure
    // that would misleadingly claim the previous selection is still active.
    const cleanup = async task => { try { await task(); } catch (error) { if (!committed && error.code !== 'ENOENT') throw error; } };
    if (temporary) await cleanup(() => unlink(temporary));
  }
}

/** Explicit local maintenance only. Does not alter source, dependencies, data, or a running service. */
async function createStableService(projectRoot, sourceDirectory, sourceRef) {
  const root = await rootPath(projectRoot);
  if (!/^[a-f0-9]{40}$/.test(sourceRef)) fail('须指定准确的源码提交');
  try { await lstat(join(root, metadataName)); fail('已有稳定选择，须先人工保留原记录'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  await mkdir(join(root, '.local'), { recursive: true, mode: 0o700 });
  await metadataDirectory(root);
  const source = await sourcePath(root, sourceDirectory);
  const files = await inventory(root, source);
  const record = { format, schemaVersion: 1, sourceDirectory, sourceRef, sourceHash: sha256(JSON.stringify(files)), files,
    dependencies: await dependencies(source, files) };
  const temporary = join(root, `.local/.stable-service-${randomUUID()}.json`);
  const handle = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  try { await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`); await handle.sync(); } finally { await handle.close(); }
  try {
    // Exclusive atomic publication avoids partial records or replacing a concurrent selection.
    await link(temporary, join(root, metadataName));
  } finally { await unlink(temporary); }
  return resolveStableService(root);
}

return { inspectStableServiceSource, resolveStableService, previewStableService, resolveLeasedStableService, inspectStableServicePredecessor, createStableService, switchStableService, publishStableServiceUnderLease };
}
export const { inspectStableServiceSource, resolveStableService, previewStableService, resolveLeasedStableService, inspectStableServicePredecessor, createStableService, switchStableService, publishStableServiceUnderLease } = createStableServiceResolver();

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [command, ...args] = process.argv.slice(2);
    const options = new Map();
    if (!['resolve', 'preview', 'create', 'switch'].includes(command) || args.length % 2 !== 0) fail('只接受 resolve、preview、create 或明确的 switch 维护命令');
    const allowed = command === 'switch' ? ['--root', '--source', '--source-ref', '--data', '--expected-metadata-hash']
      : command === 'create' ? ['--root', '--source', '--source-ref'] : command==='preview'?['--root']:['--root', '--field'];
    for (let index = 0; index < args.length; index += 2) {
      if (!allowed.includes(args[index]) || options.has(args[index])) fail('命令参数无效');
      options.set(args[index], args[index + 1]);
    }
    if (!options.has('--root') || (['create','switch'].includes(command) && (!options.has('--source') || !options.has('--source-ref')))
      || command === 'switch' && (!options.has('--data') || !options.has('--expected-metadata-hash'))) fail('命令参数缺失');
    const result = command === 'switch'
      ? await switchStableService(options.get('--root'), options.get('--source'), options.get('--source-ref'), options.get('--data'), options.get('--expected-metadata-hash'))
      : command === 'create'
      ? await createStableService(options.get('--root'), options.get('--source'), options.get('--source-ref'))
      : command === 'preview'
      ? await previewStableService(options.get('--root'))
      : await resolveStableService(options.get('--root'));
    const field = options.get('--field');
    if (field && !['sourceDirectory', 'dataDirectory'].includes(field)) fail('不支持的输出字段');
    console.log(field ? result[field] : JSON.stringify(result));
  } catch (error) {
    console.error(error.message?.startsWith('稳定服务检查失败：') ? error.message : '稳定服务检查失败：无法读取本机稳定副本。未改用当前源码。');
    process.exitCode = 1;
  }
}
