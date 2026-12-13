/** Offline metadata maintenance on two closed, independent candidate snapshots.
 * Never opens the selected daily database, launches a model, upgrades a native
 * proof or changes a historical run. Files are immutable; DB changes are atomic. */
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join, resolve, isAbsolute, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { release } from 'node:os';
import type { AgentConnection } from '../packages/contracts/src/index.js';
import { runtimeIdentitySchema, type RuntimeIdentity } from '../packages/contracts/src/plugins.js';
import { inspectInstalledRuntime } from '../apps/worker/src/runtime-identity.js';
import { connectionContinuityBinding, nativeContinuityMachineBinding, validateNativeConnectionContinuityReceipt,
  validateNativeContinuityReviewArchive, type NativeConnectionContinuityReceipt } from '../apps/worker/src/native-connection-continuity.js';

const sourceRoot = resolve(fileURLToPath(new URL('../', import.meta.url)));
const transition = 'c61.1-to-c62-dsh-continuity-20261023' as const;
const agents = ['codex', 'hermes', 'qoder-cn', 'zcode'] as const;
const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const sha = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
function fail(message: string): never { throw Error(message); }
type Row = { kind: string; id: string; body: string };
type SourceReview = { kind: 'audited-c62-native-source-review'; format: 1; transition: typeof transition;
  reviewedCompatible: true; realModelCalls: 0; permissionsGranted: false;
  policies: { agent: string; beforePolicyHash: string; afterPolicyHash: string }[]; [key: string]: unknown };
export interface C62MetadataMigrationOptions { previousSource: string; currentSource: string; previousData: string; currentData: string; apply?: boolean }
/** Internal test seams only. The CLI accepts no executable callbacks or env override. */
export interface C62MetadataMigrationDependencies {
  inspectSources?(previousSource: string, currentSource: string): Promise<SourceReview>;
  inspectRuntime?(connection: AgentConnection, data: string): Promise<RuntimeIdentity>;
  machineBinding?(data: string): Promise<string>;
  dailyRoots?(): Promise<string[]>;
  beforeCommit?(): Promise<void>;
}
const same = (a: fs.BigIntStats, b: fs.BigIntStats) =>
  (['dev', 'ino', 'birthtimeNs', 'size', 'mtimeNs', 'ctimeNs', 'mode', 'uid', 'gid', 'nlink'] as const).every(key => a[key] === b[key]);
const sameDirectory = (a: fs.BigIntStats, b: fs.BigIntStats) => b.isDirectory() && !b.isSymbolicLink() &&
  (['dev', 'ino', 'birthtimeNs', 'mode', 'uid', 'gid'] as const).every(key => a[key] === b[key]);
const sameFileIdentity = (a: fs.BigIntStats, b: fs.BigIntStats) => b.isFile() && !b.isSymbolicLink() &&
  (['dev', 'ino', 'birthtimeNs', 'mode', 'uid', 'gid', 'nlink'] as const).every(key => a[key] === b[key]);
function directory(path: string, privatePath = true) {
  if (!isAbsolute(path) || resolve(path) !== path || /[\u0000-\u001f]/.test(path)) fail('维护目录须为准确绝对路径');
  for (let at = path;; at = dirname(at)) {
    const st = fs.lstatSync(at, { bigint: true });
    if (!st.isDirectory() || st.isSymbolicLink()) fail('维护目录不能经过链接');
    if (at === path && (st.uid !== BigInt(process.getuid!()) || (st.mode & (privatePath ? 0o077n : 0o022n)))) fail('维护目录权限不安全');
    if (dirname(at) === at) break;
  }
  return fs.lstatSync(path, { bigint: true });
}
function bytes(file: string, maximum: number, privatePath = true) {
  const parent = directory(dirname(file), privatePath);
  const st = fs.lstatSync(file, { bigint: true });
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1n || st.uid !== BigInt(process.getuid!()) ||
    (st.mode & (privatePath ? 0o077n : 0o022n)) || st.size < 1n || st.size > BigInt(maximum)) fail('维护文件必须是有界、仅本人控制的普通文件');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    if (!same(st, fs.fstatSync(fd, { bigint: true }))) fail('维护文件已变化');
    const data = Buffer.alloc(Number(st.size)); let at = 0;
    while (at < data.length) { const n = fs.readSync(fd, data, at, data.length - at, at); if (!n) fail('维护文件读取不完整'); at += n; }
    if (fs.readSync(fd, Buffer.alloc(1), 0, 1, at) || !same(st, fs.fstatSync(fd, { bigint: true })) || !same(st, fs.lstatSync(file, { bigint: true })) ||
      !sameDirectory(parent, directory(dirname(file), privatePath))) fail('维护文件读取期间改变');
    return { data, stat: st };
  } finally { fs.closeSync(fd); }
}
function parse(data: Buffer) { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)); }
function exists(file: string) { try { fs.lstatSync(file); return true; } catch (e: any) { if (e.code === 'ENOENT') return false; throw e; } }
const nested = (a: string, b: string) => { const r = relative(a, b); return r === '' || !isAbsolute(r) && r !== '..' && !r.startsWith('../'); };
async function selectedDailyRoots() {
  const selector = join(sourceRoot, '.local/stable-service.json'); if (!exists(selector)) return [];
  const value = parse(bytes(selector, 4 * 1024 * 1024).data);
  if (typeof value.dataDirectory !== 'string' || value.format !== 'tongzhou-stable-service') fail('日常目录选择记录无法核实');
  return [resolve(sourceRoot, value.dataDirectory)];
}
function closedSnapshot(root: string) {
  directory(root); const dataDirectory = directory(join(root, 'data'));
  const file = join(root, 'data/workbench.sqlite');
  for (const suffix of ['-wal', '-shm', '-journal']) if (exists(file + suffix)) fail('请先准备关闭的独立数据库快照；维护不会处理 WAL 或重放日志');
  const original = bytes(file, 64 * 1024 * 1024);
  if (original.data.subarray(0, 16).toString() !== 'SQLite format 3\0' || original.data[18] !== 1 || original.data[19] !== 1)
    fail('本工具只接受关闭的独立 SQLite 快照；请先通过备份恢复准备副本，不修改原库的日志模式');
  if (!sameDirectory(dataDirectory, directory(join(root, 'data')))) fail('快照数据目录身份变化');
  return { file, digest: hash(original.data), stat: original.stat, dataDirectory };
}
function checkDatabase(db: DatabaseSync) {
  const result = db.prepare('PRAGMA quick_check').all();
  if (result.length !== 1 || Object.values(result[0]).length !== 1 || Object.values(result[0])[0] !== 'ok') fail('数据库完整性检查未通过');
}
function assertSnapshot(before: ReturnType<typeof closedSnapshot>, current: ReturnType<typeof closedSnapshot>) {
  if (before.digest !== current.digest || !same(before.stat, current.stat) || !sameDirectory(before.dataDirectory, current.dataDirectory))
    fail('维护准备期间快照变化或被替换，数据库未更新');
}
function assertOpenFile(before: ReturnType<typeof closedSnapshot>) {
  if (!sameFileIdentity(before.stat, fs.lstatSync(before.file, { bigint: true })) ||
    !sameDirectory(before.dataDirectory, directory(dirname(before.file)))) fail('已打开的数据库路径或目录被替换');
}
function idle(db: DatabaseSync) {
  for (const row of db.prepare('SELECT kind,id,body FROM objects').all() as Row[]) {
    if (!['run', 'execution_request', 'runtime_selection', 'work_goal', 'goal_grant'].includes(row.kind)) continue;
    const value = JSON.parse(row.body);
    if (row.kind === 'run' && !['succeeded', 'failed', 'stopped'].includes(value.state) ||
      row.kind === 'execution_request' && !['rejected', 'cancelled', 'started', 'expired'].includes(value.state) ||
      row.kind === 'runtime_selection' || row.kind === 'work_goal' && !['draft', 'paused', 'exhausted'].includes(value.state) ||
      row.kind === 'goal_grant' && !value.revokedAt) fail('在途或待核实任务、旧预览、选定运行时、活动目标或未撤销目标许可阻止维护');
  }
}
function connections(db: DatabaseSync) {
  const rows = db.prepare("SELECT kind,id,body FROM objects WHERE kind='agent_connection' ORDER BY id").all() as Row[];
  return agents.map(agent => {
    const found = rows.filter(row => { const c = JSON.parse(row.body); return c.agent === agent && c.state === 'enabled' && c.deviceId === 'local-mac'; });
    if (found.length !== 1) fail('本次维护需要四个唯一、启用的原 Mac 连接；不新建、不删除连接');
    const c = JSON.parse(found[0].body) as AgentConnection;
    if (c.id !== found[0].id || c.runtimeRef || c.deviceLocalConnectionId || (c as any).runtimeAcceptanceId || (c as any).removal)
      fail('仅支持原本机未管理连接');
    return { ...found[0], connection: c };
  });
}
const serialize = (value: unknown) => JSON.stringify(value, (_key, v) => typeof v === 'bigint' ? { $integer: v.toString() } : v);
function snapshot(db: DatabaseSync, excluded: string[] = []) {
  const schema = db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name').all() as { type: string; name: string; sql: string | null }[];
  if (schema.some(s => s.type === 'trigger' || s.type === 'view' || /CREATE\s+VIRTUAL\s+TABLE/i.test(s.sql ?? ''))) fail('候选快照含未审阅的触发器、视图或虚拟表');
  const tables = schema.filter(s => s.type === 'table').map(s => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(s.name)) fail('快照表名不受支持');
    const statement = db.prepare(`SELECT * FROM "${s.name}"`); statement.setReadBigInts(true);
    const rows = statement.all().filter((r: any) => !(s.name === 'objects' && r.kind === 'agent_connection' && excluded.includes(r.id)));
    return [s.name, rows.map(serialize).sort()];
  });
  return hash(serialize({ schema, tables, version: db.prepare('PRAGMA user_version').get(), application: db.prepare('PRAGMA application_id').get() }));
}
function writeImmutable(root: string, group: string, data: Buffer) {
  if (data.length > (group === 'maintenance-reviews' ? 512 * 1024 : 32 * 1024)) fail('维护凭据超过大小限制');
  const proofs = join(root, 'proofs'), folder = join(proofs, group);
  for (const path of [proofs, folder]) { if (!exists(path)) fs.mkdirSync(path, { mode: 0o700 }); directory(path); }
  const digest = hash(data), file = join(folder, digest + '.json');
  if (exists(file)) { if (!bytes(file, data.length).data.equals(data)) fail('内容寻址文件冲突，未覆盖'); return digest; }
  const fd = fs.openSync(file, 'wx', 0o600);
  try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  if (!bytes(file, data.length).data.equals(data)) fail('新维护记录未完整保存');
  const parent = fs.openSync(folder, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
  return digest;
}
function existingReceipt(root: string, c: AgentConnection, current: RuntimeIdentity, machine: string, review: SourceReview) {
  const sum = c.nativeContinuity?.reviewHash; if (!sha(sum)) fail('原维护凭据编号无效');
  const raw = bytes(join(root, 'proofs/connection-continuity', sum + '.json'), 32 * 1024).data;
  if (hash(raw) !== sum) fail('原维护凭据摘要不一致');
  const receipt = validateNativeConnectionContinuityReceipt(parse(raw), c, current, machine, sum);
  if (!receipt || receipt.osRelease !== release()) fail('原维护凭据不适用于当前系统');
  const archiveRaw = bytes(join(root, 'proofs/maintenance-reviews', receipt.reviewArchiveHash + '.json'), 512 * 1024).data;
  if (hash(archiveRaw) !== receipt.reviewArchiveHash) fail('原源码审阅档案摘要不一致');
  validateNativeContinuityReviewArchive(parse(archiveRaw), receipt); validateNativeContinuityReviewArchive(review, receipt);
  return receipt;
}

export async function migrateC62ConnectionMetadata(options: C62MetadataMigrationOptions, dependencies: C62MetadataMigrationDependencies = {}) {
  if (process.platform !== 'darwin' || process.arch !== 'arm64' || !process.getuid) fail('当前维护仅支持已验证的 Mac arm64');
  for (const value of Object.values(options).filter(v => typeof v === 'string')) directory(value as string, ![options.previousSource, options.currentSource].includes(value as string));
  if (!dependencies.inspectSources && options.currentSource !== sourceRoot) fail('维护程序必须属于当前候选源码');
  if (nested(options.previousData, options.currentData) || nested(options.currentData, options.previousData)) fail('原快照和候选快照必须独立');
  const dailyRoots = await (dependencies.dailyRoots ?? selectedDailyRoots)();
  for (const daily of dailyRoots) if ([options.previousData, options.currentData].some(data => nested(daily, data) || nested(data, daily))) fail('不允许维护日常选择器指向的数据；请准备独立副本');
  const roots = [options.previousData, options.currentData].map(path => ({ path, pin: directory(path) }));
  const locks: { path: string; pin: fs.BigIntStats }[] = [];
  let source: DatabaseSync | undefined, target: DatabaseSync | undefined;
  const assertRoots = () => { for (const r of roots) if (!sameDirectory(r.pin, fs.lstatSync(r.path, { bigint: true }))) fail('维护数据目录身份变化'); };
  try {
    for (const r of roots) {
      const path = join(r.path, 'server.lock'), fd = fs.openSync(path, 'wx', 0o600);
      try { fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, purpose: 'c62-metadata-candidate' })); fs.fsyncSync(fd); locks.push({ path, pin: fs.fstatSync(fd, { bigint: true }) }); }
      finally { fs.closeSync(fd); }
    }
    const beforeSource = closedSnapshot(options.previousData), beforeTarget = closedSnapshot(options.currentData);
    if (beforeSource.stat.dev === beforeTarget.stat.dev && beforeSource.stat.ino === beforeTarget.stat.ino) fail('两个路径不能指向同一数据库');
    source = new DatabaseSync(beforeSource.file, { readOnly: true }); target = new DatabaseSync(beforeTarget.file, { readOnly: !options.apply });
    checkDatabase(source); checkDatabase(target); idle(source); idle(target);
    const originals = connections(source), targets = connections(target), ids = originals.map(r => r.id);
    const sourceFull = snapshot(source), targetFull = snapshot(target), unchanged = snapshot(source, ids);
    if (unchanged !== snapshot(target, ids)) fail('候选快照的其他资料与原快照不同，不能按本次维护计划覆盖');
    const inspectSources = dependencies.inspectSources ?? (async (a, b) => {
      const module = await import('./inspect-c62-connection-sources.js'); return await module.inspectC62ConnectionSources(a, b) as SourceReview;
    });
    const inspectRuntime = dependencies.inspectRuntime ?? (async (connection, data) =>
      (await inspectInstalledRuntime(connection, data, { expected: connection.runtimeIdentity, verifyPublisher: false })).identity);
    const review = await inspectSources(options.previousSource, options.currentSource);
    const archiveBytes = Buffer.from(JSON.stringify(review) + '\n'), archiveHash = hash(archiveBytes);
    const machine = await (dependencies.machineBinding ?? nativeContinuityMachineBinding)(options.currentData);
    const planned: { id: string; before: string; updated: string; receipt: NativeConnectionContinuityReceipt; alreadyApplied: boolean }[] = [];
    for (const original of originals) {
      const c = original.connection, found = targets.find(t => t.id === c.id);
      if (!found) fail('候选原连接缺失');
      const previous = runtimeIdentitySchema.parse(c.runtimeIdentity), row = review.policies?.find(p => p.agent === c.agent);
      const current = await inspectRuntime(c, options.currentData);
      if (!row || previous.policyHash !== row.beforePolicyHash || current.policyHash !== row.afterPolicyHash) fail('原连接或当前安装不属于准确审阅策略');
      const { deviceGrant: _grant, capabilityReport: _report, recheckReason: _reason, nativeContinuity: _old, ...base } = c;
      const wasApplied = (found.connection.nativeContinuity as any)?.kind === 'audited-source-continuity-v2';
      let receipt: NativeConnectionContinuityReceipt, updated: AgentConnection;
      if (wasApplied) {
        receipt = existingReceipt(options.currentData, found.connection, current, machine, review);
        updated = { ...base, runtimeIdentity: current, realTaskVerified: false, nativeContinuity: found.connection.nativeContinuity };
        if (serialize(updated) !== serialize(found.connection)) fail('已接续记录的范围或其他资料已改变，不能重放维护');
      } else {
        if (found.body !== original.body) fail('候选原连接与固定快照不一致');
        receipt = { kind: 'audited-native-connection-continuity-v1', format: 1, transition, connectionId: c.id, ownerId: c.ownerId,
          agent: c.agent as typeof agents[number], connectionBinding: connectionContinuityBinding(c), machineBinding: machine,
          osRelease: release(), previousIdentity: previous, currentIdentity: current, reviewArchiveHash: archiveHash,
          checkedAt: new Date().toISOString(), realModelCalls: 0, currentTaskVerified: false };
        const sum = hash(Buffer.from(JSON.stringify(receipt) + '\n'));
        updated = { ...base, runtimeIdentity: current, realTaskVerified: false, nativeContinuity: {
          kind: 'audited-source-continuity-v2', transition, reviewHash: sum, previousIdentity: previous, currentIdentity: current,
          osRelease: release(), historicalTaskVerified: false, currentTaskVerified: false, realModelCalls: 0 } };
        validateNativeConnectionContinuityReceipt(receipt, updated, current, machine, sum);
      }
      validateNativeContinuityReviewArchive(review, receipt);
      if (JSON.stringify(runtimeIdentitySchema.parse(receipt.previousIdentity)) !== JSON.stringify(previous)) fail('维护凭据的原安装身份不属于本次固定快照');
      planned.push({ id: c.id, before: found.body, updated: JSON.stringify(updated), receipt, alreadyApplied: wasApplied });
    }
    if (planned.some(p => p.alreadyApplied) && !planned.every(p => p.alreadyApplied)) fail('候选存在部分接续状态，保留原记录等待核实');
    assertRoots();
    if (options.apply && !planned.every(p => p.alreadyApplied)) {
      writeImmutable(options.currentData, 'maintenance-reviews', archiveBytes);
      for (const p of planned) writeImmutable(options.currentData, 'connection-continuity', Buffer.from(JSON.stringify(p.receipt) + '\n'));
    }
    await dependencies.beforeCommit?.(); assertRoots();
    for (const original of originals) {
      const current = runtimeIdentitySchema.parse(await inspectRuntime(original.connection, options.currentData));
      const prepared = planned.find(p => p.id === original.id)!.receipt.currentIdentity;
      if (JSON.stringify(current) !== JSON.stringify(runtimeIdentitySchema.parse(prepared))) fail('准备期间程序或运行策略变化，未提交维护');
    }
    if (serialize(await inspectSources(options.previousSource, options.currentSource)) !== serialize(review)) fail('准备期间源码审阅结果变化，未提交维护');
    if (options.apply || planned.every(p => p.alreadyApplied)) for (const p of planned) {
      const updated = JSON.parse(p.updated) as AgentConnection;
      const checked = existingReceipt(options.currentData, updated, p.receipt.currentIdentity, machine, review);
      if (serialize(checked) !== serialize(p.receipt)) fail('准备期间维护凭据变化，未提交维护');
    }
    assertRoots(); assertSnapshot(beforeSource, closedSnapshot(options.previousData)); assertSnapshot(beforeTarget, closedSnapshot(options.currentData));
    if (snapshot(source) !== sourceFull || snapshot(target) !== targetFull) fail('维护准备期间快照变化，数据库未更新');
    checkDatabase(source); checkDatabase(target); idle(source); idle(target);
    let committed = false;
    if (options.apply && !planned.every(p => p.alreadyApplied)) {
      target.exec('BEGIN IMMEDIATE');
      try {
        if (snapshot(target) !== targetFull || snapshot(source) !== sourceFull) fail('维护提交前资料发生变化');
        idle(target); idle(source);
        for (const p of planned) {
          const result = target.prepare("UPDATE objects SET body=? WHERE kind='agent_connection' AND id=? AND body=?").run(p.updated, p.id, p.before);
          if (result.changes !== 1) fail('原连接并发改变，已取消整个维护事务');
        }
        if (snapshot(target, ids) !== unchanged) fail('维护触及非目标资料，已取消事务');
        assertRoots(); assertOpenFile(beforeTarget); assertSnapshot(beforeSource, closedSnapshot(options.previousData));
        target.exec('COMMIT'); committed = true;
      } catch (error) { target.exec('ROLLBACK'); throw error; }
    }
    return { applied: !!options.apply, committed, alreadyApplied: planned.every(p => p.alreadyApplied),
      connections: planned.map(p => ({ id: p.id, alreadyApplied: p.alreadyApplied })), historicalRunsWritten: false,
      currentTaskVerified: false, realModelCalls: 0, nativeExecutionGranted: false, sourceUnchanged: true,
      reviewArchiveHash: planned.every(p => p.alreadyApplied) ? planned[0].receipt.reviewArchiveHash : archiveHash };
  } finally {
    target?.close(); source?.close();
    for (const lock of locks.reverse()) {
      const now = fs.lstatSync(lock.path, { bigint: true });
      if (!same(lock.pin, now)) fail('维护锁发生变化，已保留现场；勿重放未知操作');
      fs.unlinkSync(lock.path);
    }
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [action, previousSource, currentSource, previousData, currentData] = process.argv.slice(2);
  if (!['inspect', 'apply'].includes(action) || process.argv.length !== 7) fail('用法：inspect|apply 旧源码 当前源码 关闭的原快照 独立候选快照');
  console.log(JSON.stringify(await migrateC62ConnectionMetadata({ previousSource, currentSource, previousData, currentData, apply: action === 'apply' })));
}
