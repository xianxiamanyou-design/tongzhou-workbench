/** Offline, same-machine continuity of an already prepared public usage client.
 * The caller has verified the old Host identity. No Host, RPC or client runs here.
 */
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, realpath, unlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, join, resolve } from 'node:path';

const compiledName = 'zcode-usage-client.mjs', manifestName = 'zcode-usage-client.json';
const maxCompiled = 4 * 1024 * 1024, maxManifest = 4096, maxEntry = 100 * 1024;
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const fail = (detail: string): never => { throw Error(`ZCode 额度客户端迁移停止：${detail}；旧入口保持，请先核对公开客户端准备状态`); };
type Binding = { path: string; bytes: Buffer; stat: BigIntStats };
export interface ZCodeUsageContinuityOptions {
  sourceRoot: string; sourceDataRoot: string; targetRoot: string; targetDataRoot: string;
}
export interface ZCodeUsageContinuity {
  hash: string; sourceHash: string; bytes: number; reused: boolean;
}
function same(a: BigIntStats, b: BigIntStats) {
  return a.ino === b.ino && a.dev === b.dev && a.size === b.size && a.mode === b.mode &&
    a.uid === b.uid && a.nlink === b.nlink && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}
function owner() {
  const uid = process.getuid?.();
  if (uid === undefined) return fail('当前系统用户不可核实');
  return BigInt(uid);
}
async function directory(path: string, privateData: boolean) {
  const stat = await lstat(path, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== owner() ||
      (stat.mode & BigInt(privateData ? 0o077 : 0o022))) fail('目录类型、所有者或权限不符合要求');
  return stat;
}
async function exactRoot(path: string, privateData: boolean) {
  if (!isAbsolute(path) || resolve(path) !== path || await realpath(path) !== path) fail('必须使用没有链接的准确绝对目录');
  await directory(path, privateData);
}
async function parents(root: string, path: string, privateData: boolean) {
  for (let at = dirname(path); ; at = dirname(at)) {
    await directory(at, privateData);
    if (at === root) return;
    if (at === dirname(at)) fail('文件不在固定目录内');
  }
}
function regular(stat: BigIntStats, limit: number) {
  if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== owner() || stat.nlink !== 1n ||
      (stat.mode & 0o022n) || stat.size <= 0n || stat.size > BigInt(limit)) fail('文件类型、权限、链接或大小不符合要求');
}
async function readStable(root: string, relative: string, limit: number, privateData: boolean): Promise<Binding> {
  const path = join(root, relative);
  await exactRoot(root, privateData); await parents(root, path, privateData);
  const before = await lstat(path, { bigint: true }); regular(before, limit);
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = await handle.stat({ bigint: true }); regular(opened, limit);
    if (!same(before, opened)) fail('文件在打开时已变化');
    // Allocate only the already checked size. Growth cannot turn readFile()
    // into an unbounded allocation, and a short read never copies half a file.
    const bytes = Buffer.alloc(Number(opened.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead <= 0 || bytesRead > bytes.length - offset) fail('文件在读取时截短');
      offset += bytesRead;
    }
    const { bytesRead: extra } = await handle.read(Buffer.alloc(1), 0, 1, bytes.length);
    if (extra !== 0) fail('文件在读取时增长');
    const after = await handle.stat({ bigint: true });
    const current = await lstat(path, { bigint: true });
    if (!same(opened, after) || !same(after, current) || BigInt(bytes.length) !== after.size) fail('文件在读取时已变化');
    await exactRoot(root, privateData); await parents(root, path, privateData);
    return { path, bytes, stat: after };
  } finally { await handle.close(); }
}
async function present(path: string) {
  try { await lstat(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}
function manifest(bytes: Buffer) {
  const text = bytes.toString('utf8');
  let value: unknown;
  try { value = JSON.parse(text); } catch { fail('清单不是有效 JSON'); }
  const hashField = '"hash"\\s*:\\s*"[a-f0-9]{64}"', sourceField = '"sourceHash"\\s*:\\s*"[a-f0-9]{64}"';
  // Only these two literal keys and hashes; duplicate/escaped/extra keys refuse.
  if (!new RegExp(`^\\s*\\{\\s*(?:${hashField}\\s*,\\s*${sourceField}|${sourceField}\\s*,\\s*${hashField})\\s*\\}\\s*$`).test(text) ||
      !value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 2) fail('清单必须只含 hash 和 sourceHash');
  return value as { hash: string; sourceHash: string };
}
async function unchanged(bindings: Binding[]) {
  for (const input of bindings) if (!same(input.stat, await lstat(input.path, { bigint: true }))) fail('已核验输入在迁移时变化');
}

/** Copies exactly two sourceData files. Missing or partial clients are pending,
 * never searched for in a source .local, HOME, another Host or user profile.
 */
export async function preserveZCodeUsageClient(options: ZCodeUsageContinuityOptions): Promise<ZCodeUsageContinuity> {
  const { sourceRoot, sourceDataRoot, targetRoot, targetDataRoot } = options;
  await Promise.all([exactRoot(sourceRoot, false), exactRoot(targetRoot, false),
    exactRoot(sourceDataRoot, true), exactRoot(targetDataRoot, true)]);
  const entry = 'scripts/zcode-usage-entry.ts';
  const oldEntry = await readStable(sourceRoot, entry, maxEntry, false);
  const newEntry = await readStable(targetRoot, entry, maxEntry, false);
  if (!oldEntry.bytes.equals(newEntry.bytes)) fail('新旧公开入口源码不同，不能延续旧编译客户端');
  if (!await present(join(sourceDataRoot, compiledName)) || !await present(join(sourceDataRoot, manifestName))) fail('旧公开额度客户端缺失或不完整');
  const compiled = await readStable(sourceDataRoot, compiledName, maxCompiled, true);
  const sourceManifest = await readStable(sourceDataRoot, manifestName, maxManifest, true);
  const record = manifest(sourceManifest.bytes), sourceHash = digest(oldEntry.bytes);
  if (record.sourceHash !== sourceHash || record.hash !== digest(compiled.bytes)) fail('旧客户端源码或编译摘要已过期或不匹配');
  const inputs = [oldEntry, newEntry, compiled, sourceManifest];
  const targetPresence = await Promise.all([present(join(targetDataRoot, compiledName)), present(join(targetDataRoot, manifestName))]);
  if (targetPresence.some(Boolean)) {
    if (!targetPresence.every(Boolean)) fail('候选客户端不完整，不覆盖已有文件');
    const existing = await readStable(targetDataRoot, compiledName, maxCompiled, true);
    const existingManifest = await readStable(targetDataRoot, manifestName, maxManifest, true);
    const targetRecord = manifest(existingManifest.bytes);
    if (!existing.bytes.equals(compiled.bytes) || !existingManifest.bytes.equals(sourceManifest.bytes) ||
        targetRecord.hash !== record.hash || targetRecord.sourceHash !== sourceHash) fail('候选客户端冲突，不覆盖已有文件');
    await unchanged([...inputs, existing, existingManifest]);
    return { ...record, bytes: compiled.bytes.length + sourceManifest.bytes.length, reused: true };
  }
  const created: { path: string; ino: bigint; dev: bigint }[] = [];
  async function writeNew(name: string, bytes: Buffer) {
    await exactRoot(targetDataRoot, true);
    const path = join(targetDataRoot, name);
    const output = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      const opened = await output.stat({ bigint: true });
      created.push({ path, ino: opened.ino, dev: opened.dev });
      if (!opened.isFile() || opened.uid !== owner() || opened.nlink !== 1n || (opened.mode & 0o777n) !== 0o600n) fail('新文件私有创建失败');
      await output.writeFile(bytes); await output.sync();
      const after = await output.stat({ bigint: true }), current = await lstat(path, { bigint: true });
      if (after.ino !== opened.ino || after.dev !== opened.dev || !same(after, current) || after.size !== BigInt(bytes.length)) fail('候选文件在写入时变化');
    } finally { await output.close(); }
  }
  try {
    await unchanged(inputs);
    await writeNew(compiledName, compiled.bytes);
    await unchanged(inputs); // The manifest is the last publication step.
    await writeNew(manifestName, sourceManifest.bytes);
    const copied = await readStable(targetDataRoot, compiledName, maxCompiled, true);
    const copiedManifest = await readStable(targetDataRoot, manifestName, maxManifest, true);
    if (!copied.bytes.equals(compiled.bytes) || !copiedManifest.bytes.equals(sourceManifest.bytes)) fail('候选副本字节不一致');
    await unchanged([...inputs, copied, copiedManifest]);
    return { ...record, bytes: compiled.bytes.length + sourceManifest.bytes.length, reused: false };
  } catch (error) {
    for (const file of created.reverse()) {
      try {
        // Never follow a replaced parent or delete a pre-existing/replaced inode.
        await exactRoot(targetDataRoot, true);
        const current = await lstat(file.path, { bigint: true });
        if (current.isFile() && !current.isSymbolicLink() && current.ino === file.ino && current.dev === file.dev) await unlink(file.path);
      } catch { /* A foreign replacement remains for explicit diagnosis. */ }
    }
    throw error;
  }
}
