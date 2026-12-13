/** A project-owned Node pin for the classic Mac launcher. No PATH or global change. */
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join, resolve, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runtimeExecutableHashes } from './distribution/runtime-pins.mjs';

export async function resolveLauncherRuntime(projectRoot) {
  if (process.platform !== 'darwin') throw Error('此日常启动器环境选择仅支持 Mac');
  const root = resolve(projectRoot), file = join(root, '.local/launcher-runtime.json');
  let stat;
  try { stat = await lstat(file); } catch (error) { if (error.code === 'ENOENT') return { configured: false }; throw error; }
  const uid = process.getuid();
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 4096 || stat.uid !== uid || stat.mode & 0o077 ||
      await realpath(file) !== file) throw Error('同舟运行环境配置不是准确的私有普通文件');
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  let bytes;
  try {
    const opened = await handle.stat();
    if (opened.ino !== stat.ino || opened.dev !== stat.dev) throw Error('同舟运行环境配置已改变');
    bytes = await handle.readFile();
  } finally { await handle.close(); }
  const config = JSON.parse(bytes.toString('utf8'));
  const expected = runtimeExecutableHashes[`darwin-${process.arch}`];
  if (!expected || Object.keys(config).sort().join(',') !== 'format,relativeExecutable,schemaVersion,sha256,version' ||
      config.format !== 'tongzhou-project-node' || config.schemaVersion !== 1 || config.version !== '24.16.0' || config.sha256 !== expected ||
      typeof config.relativeExecutable !== 'string' || !config.relativeExecutable.startsWith('.local/') ||
      !config.relativeExecutable.endsWith('/bin/node') || config.relativeExecutable.length > 1024 ||
      /[\\\x00-\x1f\x7f]/.test(config.relativeExecutable) || config.relativeExecutable.split('/').some(p => !p || p === '.' || p === '..'))
    throw Error('同舟运行环境配置不属于固定官方版本');
  const nodePath = resolve(root, config.relativeExecutable);
  if (!relative(root, nodePath).startsWith(`.local${sep}`)) throw Error('同舟运行环境路径越界');
  for (let path = nodePath;; path = dirname(path)) {
    const info = await lstat(path);
    if (info.isSymbolicLink() || info.uid !== uid || info.mode & 0o022 || await realpath(path) !== path ||
        !(path === nodePath ? info.isFile() && info.nlink === 1 && info.size <= 300 * 1024 * 1024 && info.mode & 0o100 : info.isDirectory()))
      throw Error('同舟运行环境的文件或路径不安全');
    if (path === root) break;
  }
  const fd = await open(nodePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await fd.stat(), hash = createHash('sha256');
    for await (const chunk of fd.createReadStream({ autoClose: false })) hash.update(chunk);
    const after = await fd.stat(), atPath = await lstat(nodePath);
    if (before.ino !== atPath.ino || before.dev !== atPath.dev || before.size !== after.size || before.mtimeMs !== after.mtimeMs ||
        hash.digest('hex') !== expected) throw Error('同舟运行环境程序摘要未通过核对');
  } finally { await fd.close(); }
  const afterConfig = await lstat(file);
  if (afterConfig.ino !== stat.ino || afterConfig.dev !== stat.dev || afterConfig.size !== stat.size || afterConfig.mtimeMs !== stat.mtimeMs)
    throw Error('同舟运行环境配置在核对期间改变');
  return { configured: true, nodePath, version: config.version };
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [root, field] = process.argv.slice(2);
  if (!root || field && field !== '--path' || process.argv.length > 4) throw Error('指定同舟项目目录和可选 --path');
  const result = await resolveLauncherRuntime(root);
  console.log(field ? result.nodePath ?? '' : JSON.stringify(result));
}
