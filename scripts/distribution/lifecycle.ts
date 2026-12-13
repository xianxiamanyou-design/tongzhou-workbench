/** Offline release activation. Download/install/start/stop belong to control.mjs. */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { DatabaseSync } from 'node:sqlite';
import { assertStableServiceAdoptionReady, beginStableServiceAdoption, inspectStableServiceAdoptionOperation,
  planStableServiceAdoption, recoverStableServiceAdoptionIntent, stableServiceAdoptionBlockedReason, type AdoptionSession, type StableServiceAdoptionIntent } from './stable-service-adoption.mjs';
export {planStableServiceAdoption, inspectStableServiceAdoptionOperation} from './stable-service-adoption.mjs';
import { ensureDevicePrivateDirectory, assertDevicePrivateDirectory, assertDevicePrivateFile } from '../../apps/worker/src/device-private-storage.js';
import { verifyPreparedRelease, verifyPinnedRuntime, releaseRegularFile, sha256 } from './manifest.mjs';
import type { DataReport } from './preflight.js';
import type { UpgradeContinuity } from './upgrade-continuity.js';

const releaseId = z.string().regex(/^[a-z0-9][a-z0-9.-]{0,99}$/);
const pointerSchema = z.object({ schemaVersion: z.literal(1), activationId: z.guid(), releaseId, dataId: z.guid() }).strict();
const reportSchema = z.object({ schemaVersion: z.number().int().nonnegative(), users: z.number().int().nonnegative(), projects: z.number().int().nonnegative(), tasks: z.number().int().nonnegative(), versions: z.number().int().nonnegative(), runs: z.number().int().nonnegative() }).strict();
const activationSchema = z.object({
  ...pointerSchema.shape,
  version: z.string().min(1).max(100), target: z.enum(['darwin-arm64', 'darwin-x64', 'win32-x64']), sourceHash: z.string().regex(/^[0-9a-f]{64}$/),
  createdAt: z.string().datetime(), action: z.enum(['install', 'upgrade', 'rollback']), previousActivationId: z.guid().optional(),
  restoredFromActivationId: z.guid().optional(), backupId: z.guid().optional(), previousBackupId: z.guid().optional(), report: reportSchema,
  preparedHash: z.string().regex(/^[0-9a-f]{64}$/).optional(), runtimeHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
}).strict();
// Keep the boot launcher's immutable activation JSON contract unchanged. This
// optional private sidecar belongs to an exact activation, never a public flag.
const machineBindingSchema=z.string().regex(/^[0-9a-f]{64}$/).optional();
const continuityReceiptSchema=z.object({activationId:z.guid(),releaseId,sourceHash:z.string().regex(/^[0-9a-f]{64}$/),machineBindingHash:machineBindingSchema,continuity:z.object({mode:z.enum(['same-machine','recheck']),preservedConnections:z.number().int().nonnegative(),needsRecheck:z.array(z.string()),detail:z.string()}).strict()}).strict();
type Pointer = z.infer<typeof pointerSchema>;
type ActivationRecord = z.infer<typeof activationSchema> & {machineBindingHash?:string;continuity?:UpgradeContinuity};
export type ActivationView = ActivationRecord & { sourceDirectory: string; dataDirectory: string };
export interface LifecycleStatus { schemaVersion: 1; current: ActivationView | null; history: ActivationView[]; }
interface PreparedRelease { manifest: { releaseId: string; version: string; target: string; sourceHash: string }; sourceDirectory: string; receiptHash?: string; receipt?: {runtime:{sha256:string}}; }
export interface LifecycleOptions {
  /** Internal test seam; control always uses the fixed child process below. */
  preflight?: (sourceDirectory: string, dataDirectory: string) => Promise<DataReport>;
  /** Internal synthetic-package seam, never exposed by the CLI. */
  verifyRelease?: (directory: string) => Promise<PreparedRelease>;
  /** Exact process interpreter; default is the private Node selected by control. */
  nodePath?: string;
}

const lifecycleStageMessages = {
  parameters: '版本维护参数检查未完成；已有版本及数据均已保留',
  'root-check': '安装私有目录检查未完成；已有版本及数据均已保留',
  'maintenance-lock': '版本维护锁处理未完成；请只读查看安装状态，勿重复操作',
  'current-check': '当前版本检查未完成；请只读查看安装状态，勿重复操作',
  status: '版本状态检查未完成；已有版本及数据均已保留',
  'history-check': '版本历史检查未完成；已有版本及数据均已保留',
  'release-check': '候选版本校验未完成；已有版本及数据均已保留',
  'offline-check': '数据库停服状态检查未完成；已有版本及数据均已保留',
  backup: '数据备份未完成；已有版本及数据均已保留',
  restore: '数据副本恢复未完成；已有版本及数据均已保留',
  continuity: '本机连接延续检查未完成；未切换版本，原连接及数据均已保留',
  'data-create': '候选数据目录准备未完成；已有版本及数据均已保留',
  preflight: '候选版本预检未完成；已有版本及数据均已保留',
  'data-check': '候选数据完整性检查未完成；已有版本及数据均已保留',
  'release-recheck': '候选版本复核未完成；已有版本及数据均已保留',
  'commit-record': '版本记录保存未完成；请只读查看安装状态，勿重复操作',
  'commit-pointer': '当前版本选择未完成；请只读查看安装状态，勿重复操作',
  adoption: '日常接续未完成；请查看准确作业状态，原数据及副本均已保留，勿重复导入',
} as const;
export type LifecycleStage = keyof typeof lifecycleStageMessages;
// Exact messages only. A Chinese prefix does not make an exception safe:
// paths, JSON excerpts and secrets may follow it.
const safeLifecycleMessages = new Set([
  stableServiceAdoptionBlockedReason,
  '版本维护参数无效', '安装和数据路径不能经过链接', '安装目录须为绝对路径',
  '安装状态文件已经变化', '版本记录身份不一致', '当前版本指针与历史记录不一致',
  '版本历史关联无效', '另一个安装或回退正在进行，请等待完成', '维护锁已变化，请重新查看状态',
  '请先停止同舟服务，再更新或回退', '数据库尚未干净关闭，请正常启动再停止服务',
  '候选版本启动文件类型无效', '运行环境必须是固定的绝对路径',
  '候选版本预检未通过，原版本和数据保持可用；保留失败副本供检查',
  '安装包与当前电脑系统或架构不一致', '运行环境必须来自固定官方下载及校验值',
  '候选版本目录与清单不一致', '候选版本完整执行绑定缺失',
  '候选版本预检报告与数据库不一致', '候选版本未完整保留账号或历史记录；未切换原版本',
  '候选版本预检期间源码或完整执行依赖发生变化；未切换原版本',
  '已有版本时不能重新导入旧目录', '已安装版本完整执行绑定发生变化，禁止覆盖旧版；请准备新版本',
  '版本已在保留历史中，请通过版本恢复选择原数据点', '尚无已安装版本可供回退', '当前已经是此版本',
  '版本未出现在已启用历史中，不能回退', '版本源码或完整执行绑定与历史记录不一致，禁止以其他源码回退',
  'Windows设备目录或文件必须只允许本人、SYSTEM和管理员访问', 'Windows设备存储需要本地NTFS普通路径',
  'Windows私有存储检查未通过；未放宽权限，请使用本机NTFS目录和Windows PowerShell',
  'Windows私有存储检查返回格式不兼容', '设备目录不能经过符号链接', '设备目录必须仅当前系统用户可访问',
  '设备私有文件类型、链接或大小不安全', '设备私有文件权限不安全，必须仅当前系统用户可访问',
  '请先停止服务，再备份或恢复', '数据库未干净关闭；请正常启动并停止服务后再备份',
  '备份不接受符号链接', '目标必须是不存在的新目录，禁止覆盖', '存在超出备份范围的文件',
  '不支持的备份格式', '非法备份路径', '备份包含符号链接', '备份校验失败', '备份缺少数据库',
  '数据文件必须是普通文件', '数据库完整性检查失败', '成果与数据库引用不一致',
  '升级配置仍在使用，请先正常关闭对应 Agent', '升级配置超过复制上限', '升级配置在复制时改变',
  '升级配置不接受链接', '升级配置路径不在本机私有目录内', '升级运行时与固定版本不一致',
  '升级运行时文件不安全', '升级运行时目录不安全', '升级数据库文件无效', '本机身份在升级期间改变',
]);
const lifecycleFailureStages = new WeakMap<Error, LifecycleStage>();
function errorMessage(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  try { return typeof error.message === 'string' ? error.message : undefined; }
  catch { return undefined; }
}
class LifecycleStageError extends Error {
  constructor(stage: LifecycleStage, cause: unknown) {
    // Retain the original exception only in memory, never in an output frame.
    super(errorMessage(cause) ?? '版本维护未完成', { cause });
    lifecycleFailureStages.set(this, stage);
  }
}
async function atLifecycleStage<T>(stage: LifecycleStage, action: () => Promise<T>): Promise<T> {
  try { return await action(); }
  catch (error) { throw error instanceof LifecycleStageError ? error : new LifecycleStageError(stage, error); }
}
export function lifecycleErrorFrame(error: unknown) {
  // Public Error properties cannot forge the phase, even after an API caller
  // adds a stage/path property to a caught failure.
  const stage = error instanceof Error ? lifecycleFailureStages.get(error) ?? 'parameters' : 'parameters';
  const message = errorMessage(error);
  const safe = message !== undefined && safeLifecycleMessages.has(message);
  return {
    state: 'error' as const,
    message: safe ? message : `${lifecycleStageMessages[stage]}（诊断：TZ_LIFECYCLE_UNEXPECTED_FAILURE；阶段：${stage}；退出码：1）`,
    diagnosticCode: safe ? 'TZ_LIFECYCLE_SAFE_FAILURE' as const : 'TZ_LIFECYCLE_UNEXPECTED_FAILURE' as const,
    stage,
    exitCode: 1 as const,
  };
}

async function plainParents(path: string) {
  for (let at = path;; at = dirname(at)) {
    const stat = await lstat(at);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('安装和数据路径不能经过链接');
    if (dirname(at) === at) break;
  }
}
function absoluteRoot(raw: string) {
  if (!isAbsolute(raw) || raw.includes('\0')) throw Error('安装目录须为绝对路径');
  return resolve(raw);
}
async function rootDirectory(raw: string) {
  return await atLifecycleStage('root-check', async () => {
    const root = absoluteRoot(raw);
    await privateDirectory(root);
    await plainParents(root);
    for (const name of ['releases', 'data', 'backups', 'activations']) {
      await privateDirectory(join(root, name));
    }
    return root;
  });
}
async function privateDirectory(path: string) {
  try {
    await lstat(path);
    // Existing child directories may inherit an already private NTFS ACL.
    // Audit its actual principals; never widen or rewrite existing permissions.
    assertDevicePrivateDirectory(path);
    return resolve(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return ensureDevicePrivateDirectory(path);
  }
}
async function jsonFile(path: string, optional = false): Promise<unknown> {
  let stat;
  try { stat = await lstat(path); } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  assertDevicePrivateFile(path, stat, 1024 * 1024);
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const actual = await file.stat();
    if (actual.ino !== stat.ino || actual.dev !== stat.dev || actual.size !== stat.size) throw Error('安装状态文件已经变化');
    return JSON.parse(await file.readFile('utf8'));
  } finally { await file.close(); }
}
async function writeNew(path: string, value: unknown) {
  const file = await open(path, 'wx', 0o600);
  try { await file.writeFile(JSON.stringify(value, null, 2) + '\n'); await file.sync(); }
  finally { await file.close(); }
}
async function pointer(root: string): Promise<Pointer | null> {
  const raw = await jsonFile(join(root, 'current.json'), true);
  return raw === null ? null : pointerSchema.parse(raw);
}
async function activation(root: string, id: string): Promise<ActivationRecord> {
  z.guid().parse(id);
  const record = activationSchema.parse(await jsonFile(join(root, 'activations', id + '.json')));
  if (record.activationId !== id || record.dataId !== id) throw Error('版本记录身份不一致');
  const raw=await jsonFile(join(root,'activations',id+'.continuity.json'),true);
  if(raw===null)return record;
  const receipt=continuityReceiptSchema.parse(raw);
  if(receipt.activationId!==record.activationId||receipt.releaseId!==record.releaseId||receipt.sourceHash!==record.sourceHash)throw Error('版本记录身份不一致');
  return {...record,machineBindingHash:receipt.machineBindingHash,continuity:receipt.continuity};
}
function view(root: string, record: ActivationRecord): ActivationView {
  return { ...record, sourceDirectory: join(root, 'releases', record.releaseId, 'source'), dataDirectory: join(root, 'data', record.dataId) };
}
async function currentRecord(root: string, current: Pointer | null) {
  if (!current) return null;
  const record = await activation(root, current.activationId);
  if (record.releaseId !== current.releaseId || record.dataId !== current.dataId) throw Error('当前版本指针与历史记录不一致');
  const dataDirectory=view(root,record).dataDirectory;
  await plainParents(dataDirectory);assertDevicePrivateDirectory(dataDirectory);
  return record;
}

export async function distributionStatus(rawRoot: string): Promise<LifecycleStatus> {
  return await atLifecycleStage('status', async () => {
    const root = absoluteRoot(rawRoot);
    // Read-only status does not create a home or change account data.
    try { await lstat(root); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { schemaVersion: 1, current: null, history: [] };
      throw error;
    }
    await plainParents(root);
    assertDevicePrivateDirectory(root);
    const selected = await pointer(root);
    if (!selected) return {schemaVersion:1,current:null,history:[]};
    for (const name of ['releases','data','activations']) { await plainParents(join(root,name)); assertDevicePrivateDirectory(join(root,name)); }
    const current = await currentRecord(root, selected);
    const records: ActivationRecord[] = [];
    const seen = new Set<string>();
    // The pointer commits an activation and its ancestry. A crash between writing
    // a prepared record and renaming current.json leaves an uncommitted record,
    // which is retained on disk but never presented as an installed past version.
    let at = current;
    while (at) {
      if (seen.has(at.activationId) || seen.size >= 10_000) throw Error('版本历史关联无效');
      seen.add(at.activationId); records.push(at);
      at = at.previousActivationId ? await activation(root, at.previousActivationId) : null;
    }
    return { schemaVersion: 1, current: current ? view(root, current) : null, history: records.map(record => view(root, record)) };
  });
}

const lockSchema = z.object({ schemaVersion: z.literal(1), pid: z.number().int().positive(), operationId: z.guid() }).strict();
async function locked<T>(root: string, action: () => Promise<T>): Promise<T> {
  return await atLifecycleStage('maintenance-lock', async () => {
    const path = join(root, 'lifecycle.lock'), operationId = randomUUID();
    let file;
    try { file = await open(path, 'wx', 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const old = lockSchema.parse(await jsonFile(path));
      try { process.kill(old.pid, 0); throw Error('另一个安装或回退正在进行，请等待完成'); }
      catch (probe) {
        if ((probe as NodeJS.ErrnoException).code !== 'ESRCH') throw probe;
      }
      // Only our own expired maintenance lock can be recovered. Service locks and
      // candidate/data directories are never removed or automatically retried.
      const still = lockSchema.parse(await jsonFile(path));
      if (still.operationId !== old.operationId) throw Error('维护锁已变化，请重新查看状态');
      await unlink(path);
      file = await open(path, 'wx', 0o600);
    }
    try {
      await file.writeFile(JSON.stringify({ schemaVersion: 1, pid: process.pid, operationId })); await file.sync();
      return await action();
    } finally {
      await file.close();
      const still = lockSchema.parse(await jsonFile(path));
      if (still.operationId === operationId) await unlink(path);
    }
  });
}
async function offline(directory: string) {
  await plainParents(directory);
  try { await lstat(join(directory, 'server.lock')); throw Error('请先停止同舟服务，再更新或回退'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  try {
    const stat = await lstat(join(directory, 'data', 'workbench.sqlite-wal'));
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 0) throw Error('数据库尚未干净关闭，请正常启动再停止服务');
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}
async function regular(path: string) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw Error('候选版本启动文件类型无效');
  await plainParents(dirname(path));
}

async function childPreflight(sourceDirectory: string, dataDirectory: string, nodePath: string): Promise<DataReport> {
  if (!isAbsolute(nodePath)) throw Error('运行环境必须是固定的绝对路径');
  const cli = join(sourceDirectory, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const loader = join(sourceDirectory, 'node_modules', 'tsx', 'dist', 'loader.mjs');
  const script = join(sourceDirectory, 'scripts', 'distribution', 'preflight.ts');
  await regular(nodePath); await regular(cli); await regular(loader); await regular(script);
  await verifyPreparedRelease(dirname(sourceDirectory),nodePath);
  const temporary = await privateDirectory(join(dataDirectory, 'tmp'));
  return await new Promise((accept, reject) => {
    const child = spawn(nodePath, ['--import', pathToFileURL(loader).href, script, '--data', dataDirectory], {
      cwd: sourceDirectory, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      // Ignore developer/test/native Agent variables when running a candidate.
      env: { PATH: dirname(nodePath), TMPDIR: temporary, TEMP: temporary, TMP: temporary, TSX_TSCONFIG_PATH: join(sourceDirectory, 'tsconfig.json'),
        ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot, USERPROFILE: process.env.USERPROFILE, LOCALAPPDATA: process.env.LOCALAPPDATA } : {}), NODE_NO_WARNINGS: '1' },
    });
    let output = '', bytes = 0, expired = false;
    const fail = () => reject(Error('候选版本预检未通过，原版本和数据保持可用；保留失败副本供检查'));
    const timeout = setTimeout(() => { expired = true; child.kill('SIGKILL'); }, 30_000);
    child.stdout.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > 32_768) { expired = true; child.kill(); } else output += chunk.toString();
    });
    child.stderr.on('data', () => {});
    child.on('error', () => { clearTimeout(timeout); fail(); });
    child.on('close', code => {
      clearTimeout(timeout);
      if (code !== 0 || expired) return fail();
      try { accept(reportSchema.parse(JSON.parse(output.trim()))); } catch { fail(); }
    });
  });
}
async function prepared(root: string, id: string, options: LifecycleOptions, bindings: Required<LifecycleBindings>) {
  releaseId.parse(id);
  const result = await (options.verifyRelease ?? (async directory => {
    // Immutable source/build/dependency/receipt verification is never injected.
    const verified = await verifyPreparedRelease(directory);
    if (verified.manifest.target !== bindings.target()) throw Error('安装包与当前电脑系统或架构不一致');
    await bindings.verifyRuntime(options.nodePath ?? process.execPath, verified.manifest.target);
    return verified;
  }))(join(root, 'releases', id));
  if (result.manifest.releaseId !== id || resolve(result.sourceDirectory) !== join(root, 'releases', id, 'source')) throw Error('候选版本目录与清单不一致');
  const actualTarget = bindings.target();
  if (result.manifest.target !== actualTarget) throw Error('安装包与当前电脑系统或架构不一致');
  if (!options.verifyRelease && (!result.receiptHash || !result.receipt?.runtime.sha256)) throw Error('候选版本完整执行绑定缺失');
  return result;
}
async function commit(root: string, record: ActivationRecord) {
  const temporary = join(root, `current-${record.activationId}.tmp`);
  await atLifecycleStage('commit-record',async()=>{
    const {machineBindingHash,continuity,...activation}=record;
    if(continuity)await writeNew(join(root,'activations',record.activationId+'.continuity.json'),continuityReceiptSchema.parse({activationId:record.activationId,releaseId:record.releaseId,sourceHash:record.sourceHash,machineBindingHash,continuity}));
    await writeNew(join(root,'activations',record.activationId+'.json'),activation);
  });
  await atLifecycleStage('commit-pointer', async () => {
    await writeNew(temporary, pointerSchema.parse({ schemaVersion: 1, activationId: record.activationId, releaseId: record.releaseId, dataId: record.dataId }));
    // The only mutable installed-version state is this atomic pointer. No old
    // program/data files are rewritten, including when preflight failed.
    await rename(temporary, join(root, 'current.json'));
    if(process.platform!=='win32')for(const directory of [join(root,'activations'),root]) {
      const handle=await open(directory,constants.O_RDONLY);try{await handle.sync();}finally{await handle.close();}
    }
  });
}

export interface LifecycleBindings {
  /** Internal controlled-fixture policy; never selectable by CLI or environment. */
  target?: () => string;
  verifyRuntime?: typeof verifyPinnedRuntime;
  preflight?: (source: string, data: string, runtime: string) => Promise<DataReport>;
  /** Internal fixture seam; never selectable by the CLI or an environment flag. */
  machineBinding?: (root: string) => Promise<string | undefined>;
  /** Internal synthetic-core seam only. Native adoption stays closed until a
   * shared lease spans classic resolve through actual server startup. */
  assertLegacyLaunchHandoff?: (projectRoot:string)=>Promise<void>;
}
const nativeBindings: Required<LifecycleBindings> = {
  target: () => `${process.platform}-${process.arch}`,
  verifyRuntime: verifyPinnedRuntime,
  preflight: childPreflight,
  machineBinding: async root => (await import('./upgrade-continuity.js')).installationMachineBinding(root),
  assertLegacyLaunchHandoff:async()=>{throw Error(stableServiceAdoptionBlockedReason);},
};

async function backupIntegrity(path:string,expectedManifestHash?:string) {
  const manifestHash=expectedManifestHash??sha256(await releaseRegularFile(join(path,'manifest.json'),32*1024*1024));
  return (await import('../backup.js')).inspectBackupIntegrity(path,manifestHash);
}
async function verifyAdoptionBackups(record:StableServiceAdoptionIntent) {
  if(!record.sourceBackupId||!record.sourceBackupManifestHash||
    (record.expectedTargetActivationId===null?(record.targetBackupId!==null||record.targetBackupManifestHash!==null):(!record.targetBackupId||!record.targetBackupManifestHash)))throw Error('版本记录身份不一致');
  await backupIntegrity(join(record.targetRoot,'backups',record.sourceBackupId),record.sourceBackupManifestHash);
  if(record.targetBackupId)await backupIntegrity(join(record.targetRoot,'backups',record.targetBackupId),record.targetBackupManifestHash!);
}

async function prepareActivation(root: string, candidate: PreparedRelease, action: ActivationRecord['action'], prior: ActivationRecord | null,
  sourceData: string | undefined, sourceActivation: ActivationRecord | undefined, options: LifecycleOptions, bindings: Required<LifecycleBindings>, previousBackupId?: string, adoption?:AdoptionSession): Promise<ActivationView> {
  const id = adoption?.record.activationId??randomUUID(), dataDirectory = join(root, 'data', id);
  let backupId: string | undefined;
  let originals: string[] = [];
  const machineBindingHash = await atLifecycleStage('continuity', async() => machineBindingSchema.parse(await bindings.machineBinding(root)));
  let continuity:UpgradeContinuity={mode:'recheck',preservedConnections:0,needsRecheck:[],detail:action==='rollback'?'恢复历史数据点会撤销连接许可；请在当前电脑重新检查。':'首次导入或无法核对原安装身份；账号与历史保留，连接需要重新检查。'};
  if (sourceData) {
    await atLifecycleStage('offline-check', () => offline(sourceData));
    originals = await atLifecycleStage('data-check', async () => {
      const { inspectDistributionData } = await import('./preflight.js');
      const { ephemeralOAuthKinds } = await import('./upgrade-continuity.js');
      return (await inspectDistributionData(sourceData)).records.filter(key=>!ephemeralOAuthKinds.includes(JSON.parse(key)[0]));
    });
    backupId = randomUUID();
    const saved = join(root, 'backups', backupId);
    await atLifecycleStage('backup', async () => (await import('../backup.js')).backup(sourceData, saved));
    if(adoption) {
      const proof=await atLifecycleStage('backup',()=>backupIntegrity(saved));
      await adoption.checkpoint('source-backed-up',{sourceBackupId:backupId,sourceBackupManifestHash:proof.manifestSha256});
    }
    await atLifecycleStage('restore', async () => (await import('../backup.js')).restore(saved, dataDirectory));
    if(adoption) {
      await adoption.checkpoint('restored');await adoption.revalidate();
      await atLifecycleStage('continuity',async()=>{
        // Keep the portable restore's revoked device/gateway authority. Login
        // material and exact native identities may be copied; permission cannot.
        const db=new DatabaseSync(join(dataDirectory,'data/workbench.sqlite'));
        let revoked:{kind:string;id:string;body:string}[];
        try {revoked=db.prepare("SELECT kind,id,body FROM objects WHERE kind IN ('agent_gateway_connection','agent_gateway_enrollment','execution_device','device_pairing')").all() as typeof revoked;}
        finally{db.close();}
        continuity=await (await import('./upgrade-continuity.js')).preserveSameMachineConnections(sourceData,dataDirectory,
          {sourceRoot:adoption.record.sourceDirectory,targetRoot:candidate.sourceDirectory});
        const copy=new DatabaseSync(join(dataDirectory,'data/workbench.sqlite')),agents=new Set(continuity.needsRecheck);
        try {
          copy.exec('BEGIN IMMEDIATE');
          const update=copy.prepare('UPDATE objects SET body=? WHERE kind=? AND id=?');
          for(const row of revoked)update.run(row.body,row.kind,row.id);
          // Restored OAuth tokens are deleted again; original tokens remain only
          // in the immutable source/backup. New authority requires current login.
          copy.prepare(`DELETE FROM objects WHERE kind IN (${(await import('./upgrade-continuity.js')).ephemeralOAuthKinds.map(()=>'?').join(',')})`).run(...(await import('./upgrade-continuity.js')).ephemeralOAuthKinds);
          for(const row of copy.prepare("SELECT kind,id,body FROM objects WHERE kind IN ('agent_connection','runtime_selection')").all() as {kind:string;id:string;body:string}[]) {
            const value=JSON.parse(row.body);
            if(row.kind==='runtime_selection')value.state='needs-recheck';
            else {
              value.health='unchecked';value.realTaskVerified=false;delete value.checkedAt;delete value.deviceGrant;
              if(['qoder-cn','zcode'].includes(value.agent))value.releaseState='verification_only';
              if(typeof value.agent==='string')agents.add(value.agent);
            }
            update.run(JSON.stringify(value),row.kind,row.id);
          }
          copy.exec('COMMIT');continuity={...continuity,needsRecheck:[...agents],detail:'本人在本机明确接续；准确连接和模型关联已保留，旧许可已撤销，请在当前版本重新检查。'};
        }catch(error){copy.exec('ROLLBACK');throw error;}finally{copy.close();}
      });
      await adoption.checkpoint('continuity-checked');
    } else if(action==='upgrade' && prior && machineBindingHash && prior.machineBindingHash===machineBindingHash) {
      await atLifecycleStage('continuity',async()=>{
        // A copied installation, changed old program, or pre-binding legacy
        // installation cannot confer continuity merely through its directory.
        let bound=false;
        try {
          const previous=await prepared(root,prior.releaseId,options,bindings);
          bound=previous.manifest.sourceHash===prior.sourceHash&&previous.manifest.version===prior.version&&previous.manifest.target===prior.target&&previous.receiptHash===prior.preparedHash&&previous.receipt?.runtime.sha256===prior.runtimeHash;
        }catch{ /* Unknown prior identity retains the conservative restored state. */ }
        if(bound)continuity=await (await import('./upgrade-continuity.js')).preserveSameMachineConnections(sourceData,dataDirectory,
          {sourceRoot:view(root,prior).sourceDirectory,targetRoot:candidate.sourceDirectory});
      });
    }
  } else { await atLifecycleStage('data-create', () => mkdir(dataDirectory, { mode: 0o700 })); }
  const report = await atLifecycleStage('preflight', async () => reportSchema.parse(await (options.preflight ?? ((source, data) => bindings.preflight(source, data, options.nodePath ?? process.execPath)))(candidate.sourceDirectory, dataDirectory)));
  await atLifecycleStage('data-check', async () => {
    const { inspectDistributionData } = await import('./preflight.js');
    const inspected = await inspectDistributionData(dataDirectory);
    if (JSON.stringify(inspected.report) !== JSON.stringify(report)) throw Error('候选版本预检报告与数据库不一致');
    const retained = new Set(inspected.records);
    if (originals.some(key => !retained.has(key))) throw Error('候选版本未完整保留账号或历史记录；未切换原版本');
    return inspected;
  });
  await atLifecycleStage('release-recheck', async () => {
    const unchanged = await prepared(root, candidate.manifest.releaseId, options, bindings);
    if (unchanged.manifest.sourceHash !== candidate.manifest.sourceHash || unchanged.manifest.version !== candidate.manifest.version || unchanged.receiptHash !== candidate.receiptHash) throw Error('候选版本预检期间源码或完整执行依赖发生变化；未切换原版本');
  });
  // Check the prior service again immediately before pointer replacement. The
  // managed launcher also shares lifecycle.lock and cannot race this operation.
  if (prior) await atLifecycleStage('offline-check', () => offline(view(root, prior).dataDirectory));
  if(adoption&&prior)await atLifecycleStage('current-check',async()=>{
    if(JSON.stringify(await currentRecord(root,await pointer(root)))!==JSON.stringify(prior))throw Error('安装状态文件已经变化');
  });
  if (sourceData) await atLifecycleStage('offline-check', () => offline(sourceData));
  if(continuity.mode==='same-machine')await atLifecycleStage('continuity',async()=>{
    if(await bindings.machineBinding(root)!==machineBindingHash)throw Error('本机身份在升级期间改变');
  });
  if(adoption){await adoption.revalidate();await adoption.checkpoint('verified');}
  const record:ActivationRecord = await atLifecycleStage('commit-record', async () => ({...activationSchema.parse({
    schemaVersion: 1, activationId: id, releaseId: candidate.manifest.releaseId, dataId: id,
    version: candidate.manifest.version, target: candidate.manifest.target, sourceHash: candidate.manifest.sourceHash,
    createdAt: new Date().toISOString(), action, previousActivationId: prior?.activationId,
    restoredFromActivationId: sourceActivation?.activationId, backupId, report,
    previousBackupId,
    preparedHash:candidate.receiptHash, runtimeHash:candidate.receipt?.runtime.sha256,
  }),machineBindingHash,continuity}));
  if(adoption)await writeNew(join(root,'activations',id+'.owner-adoption.json'),{
    format:'owner-adopted-stable-service',schemaVersion:1,operationId:adoption.record.operationId,activationId:id,releaseId:record.releaseId,sourceHash:record.sourceHash,
    projectRoot:adoption.record.projectRoot,selectorHash:adoption.record.selectorHash,legacySourceHash:adoption.record.sourceHash,
    sourceMachineBindingHash:adoption.record.sourceMachineBindingHash,targetMachineBindingHash:adoption.record.targetMachineBindingHash,
    sourceBackupId:backupId,targetBackupId:previousBackupId??null,
    sourceBackupManifestHash:adoption.record.sourceBackupManifestHash,targetBackupManifestHash:adoption.record.targetBackupManifestHash,
  });
  if(adoption)await atLifecycleStage('backup',()=>verifyAdoptionBackups(adoption.record));
  await commit(root, record);
  return view(root, record);
}

/** Bind only native policy/child boundaries; transaction and byte checks are shared. */
export function createDistributionLifecycle(overrides: LifecycleBindings = {}) {
  const bindings: Required<LifecycleBindings> = {...nativeBindings, ...overrides};
  async function activateDistribution(rawRoot: string, id: string, legacyData?: string, options: LifecycleOptions = {}): Promise<{ state: 'activated'; current: ActivationView }> {
  const root = await rootDirectory(rawRoot);
  return await locked(root, async () => {
    await atLifecycleStage('adoption',()=>assertStableServiceAdoptionReady(root));
    const prior = await atLifecycleStage('current-check', async () => {
      const current = await currentRecord(root, await pointer(root));
      if (legacyData && current) throw Error('已有版本时不能重新导入旧目录');
      return current;
    });
    const candidate = await atLifecycleStage('release-check', async () => {
      const candidate = await prepared(root, id, options, bindings);
      if (prior?.releaseId === id && (candidate.manifest.sourceHash !== prior.sourceHash || candidate.manifest.version !== prior.version || candidate.manifest.target !== prior.target || candidate.receiptHash !== prior.preparedHash || candidate.receipt?.runtime.sha256 !== prior.runtimeHash)) throw Error('已安装版本完整执行绑定发生变化，禁止覆盖旧版；请准备新版本');
      return candidate;
    });
    if (prior?.releaseId === id) {
      return { state: 'activated' as const, current: view(root, prior) };
    }
    await atLifecycleStage('history-check', async () => {
      if (prior && (await distributionStatus(root)).history.some(record => record.releaseId === id)) throw Error('版本已在保留历史中，请通过版本恢复选择原数据点');
    });
    const sourceData = await atLifecycleStage('current-check', async () => prior ? view(root, prior).dataDirectory : legacyData ? absoluteRoot(legacyData) : undefined);
    const current = await prepareActivation(root, candidate, prior ? 'upgrade' : 'install', prior, sourceData, prior ?? undefined, options, bindings);
    return { state: 'activated' as const, current };
  });
}

async function rollbackDistribution(rawRoot: string, targetActivation: string, options: LifecycleOptions = {}): Promise<{ state: 'activated'; current: ActivationView }> {
  const root = await rootDirectory(rawRoot);
  return await locked(root, async () => {
    await atLifecycleStage('adoption',()=>assertStableServiceAdoptionReady(root));
    const prior = await atLifecycleStage('current-check', async () => {
      const current = await currentRecord(root, await pointer(root));
      if (!current) throw Error('尚无已安装版本可供回退');
      if (current.activationId === targetActivation) throw Error('当前已经是此版本');
      return current;
    });
    await atLifecycleStage('offline-check', () => offline(view(root, prior).dataDirectory));
    const target = await atLifecycleStage('history-check', async () => {
      const history = await distributionStatus(root);
      if (!history.history.some(record => record.activationId === targetActivation)) throw Error('版本未出现在已启用历史中，不能回退');
      return await activation(root, targetActivation);
    });
    const candidate = await atLifecycleStage('release-check', async () => {
      const candidate = await prepared(root, target.releaseId, options, bindings);
      if (candidate.manifest.sourceHash !== target.sourceHash || candidate.manifest.version !== target.version || candidate.manifest.target !== target.target || candidate.receiptHash !== target.preparedHash || candidate.receipt?.runtime.sha256 !== target.runtimeHash) throw Error('版本源码或完整执行绑定与历史记录不一致，禁止以其他源码回退');
      return candidate;
    });
    // Take a new backup of the old activation's preserved data, not the upgraded
    // database. Work done after the upgrade remains in the newer data directory.
    const previousBackupId = randomUUID();
    await atLifecycleStage('backup', async () => (await import('../backup.js')).backup(view(root, prior).dataDirectory, join(root, 'backups', previousBackupId)));
    const current = await prepareActivation(root, candidate, 'rollback', prior, view(root, target).dataDirectory, target, options, bindings, previousBackupId);
    return { state: 'activated' as const, current };
  });
}

  async function adoptStableService(rawRoot:string,id:string,request:{projectRoot:string;expectedSelectorHash:string;expectedTargetActivationId:string|null},options:LifecycleOptions={}) {
    // No root, guard, binding, copy or legacy program is touched while the
    // observed classic cached-selection startup race remains unresolved.
    await atLifecycleStage('adoption',()=>bindings.assertLegacyLaunchHandoff(request.projectRoot));
    const root=await rootDirectory(rawRoot);
    return locked(root,()=>atLifecycleStage('adoption',async()=>{
      await assertStableServiceAdoptionReady(root);
      const prior=await currentRecord(root,await pointer(root));
      if((prior?.activationId??null)!==request.expectedTargetActivationId)throw Error('安装状态文件已经变化');
      const candidate=await prepared(root,id,options,bindings);
      if(prior&&(await distributionStatus(root)).history.some(record=>record.releaseId===id))throw Error('版本已在保留历史中，请通过版本恢复选择原数据点');
      const preview=await planStableServiceAdoption(root,request.projectRoot);
      if(preview.selectorHash!==request.expectedSelectorHash||preview.expectedTargetActivationId!==request.expectedTargetActivationId)throw Error('安装状态文件已经变化');
      await offline(preview.dataDirectory);if(prior)await offline(view(root,prior).dataDirectory);
      const active=await beginStableServiceAdoption({...request,targetRoot:root,candidate:{releaseId:id,sourceHash:candidate.manifest.sourceHash,preparedHash:candidate.receiptHash,runtimeHash:candidate.receipt?.runtime.sha256}},bindings.machineBinding);
      try {
        await active.revalidate();await offline(active.record.dataDirectory);
        let targetBackupId:string|undefined,targetBackupManifestHash:string|undefined;
        if(prior) {
          await offline(view(root,prior).dataDirectory);targetBackupId=randomUUID();
          await (await import('../backup.js')).backup(view(root,prior).dataDirectory,join(root,'backups',targetBackupId));
          targetBackupManifestHash=(await backupIntegrity(join(root,'backups',targetBackupId))).manifestSha256;
        }
        await active.checkpoint('target-backed-up',targetBackupId?{targetBackupId,targetBackupManifestHash}:{});
        const current=await prepareActivation(root,candidate,prior?'upgrade':'install',prior,active.record.dataDirectory,undefined,options,bindings,targetBackupId,active);
        await active.checkpoint('target-committed');await active.complete();
        return {state:'adopted' as const,operationId:active.record.operationId,current};
      }catch(error) {
        try{await active.failed();}catch(statusError){throw new AggregateError([error,statusError],'日常接续未完成');}
        throw error;
      }finally{await active.close();}
    }));
  }
  async function recoverStableServiceAdoption(rawRoot:string,operationId:string,expectedIntentHash:string,decision:'cancel'|'finish',options:LifecycleOptions={}) {
    const root=await rootDirectory(rawRoot);
    return locked(root,()=>atLifecycleStage('adoption',async()=>{
      const prior=await currentRecord(root,await pointer(root));if(prior)await offline(view(root,prior).dataDirectory);
      return recoverStableServiceAdoptionIntent(root,operationId,expectedIntentHash,decision,bindings.machineBinding,async(record:StableServiceAdoptionIntent)=>{
        const selected=await currentRecord(root,await pointer(root));
        if(!selected||selected.activationId!==record.activationId||selected.releaseId!==record.releaseId||selected.sourceHash!==record.candidateSourceHash||
          (selected.preparedHash??null)!==record.candidatePreparedHash||(selected.runtimeHash??null)!==record.candidateRuntimeHash)throw Error('版本记录身份不一致');
        const checked=await prepared(root,record.releaseId,options,bindings);
        if(checked.manifest.sourceHash!==record.candidateSourceHash||(checked.receiptHash??null)!==record.candidatePreparedHash||(checked.receipt?.runtime.sha256??null)!==record.candidateRuntimeHash)throw Error('版本记录身份不一致');
        const origin=await jsonFile(join(root,'activations',record.activationId+'.owner-adoption.json')) as Record<string,unknown>;
        if(origin.format!=='owner-adopted-stable-service'||origin.operationId!==record.operationId||origin.activationId!==record.activationId||origin.releaseId!==record.releaseId||origin.sourceHash!==record.candidateSourceHash||
          origin.sourceBackupId!==record.sourceBackupId||origin.targetBackupId!==record.targetBackupId||origin.selectorHash!==record.selectorHash||origin.sourceMachineBindingHash!==record.sourceMachineBindingHash||origin.targetMachineBindingHash!==record.targetMachineBindingHash)throw Error('版本记录身份不一致');
        if(!record.sourceBackupId||!record.sourceBackupManifestHash||origin.sourceBackupManifestHash!==record.sourceBackupManifestHash||origin.targetBackupManifestHash!==record.targetBackupManifestHash||
          (record.expectedTargetActivationId!==null&&(!record.targetBackupId||!record.targetBackupManifestHash)))throw Error('版本记录身份不一致');
        await verifyAdoptionBackups(record);
        await offline(view(root,selected).dataDirectory);
        const data=await (await import('./preflight.js')).inspectDistributionData(view(root,selected).dataDirectory);
        if(JSON.stringify(data.report)!==JSON.stringify(selected.report))throw Error('候选版本预检报告与数据库不一致');
      },offline);
    }));
  }
  return {activateDistribution, rollbackDistribution,adoptStableService,recoverStableServiceAdoption,planStableServiceAdoption,inspectStableServiceAdoptionOperation};
}
const nativeLifecycle = createDistributionLifecycle();
export const {activateDistribution, rollbackDistribution,adoptStableService,recoverStableServiceAdoption} = nativeLifecycle;

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [command, ...args] = process.argv.slice(2), fields = new Map<string, string>();
    if (!['status', 'activate', 'rollback','adoption-plan','adoption-status','adoption-recover','adopt-stable-service'].includes(command ?? '') || args.length % 2) throw Error('版本维护参数无效');
    for (let at = 0; at < args.length; at += 2) {
      const name = args[at]!, value = args[at + 1]!;
      if (!['--root', '--release', '--legacy-data', '--activation','--legacy-project','--expected-legacy-selector','--expected-current','--operation','--expected-intent','--decision'].includes(name) || fields.has(name)) throw Error('版本维护参数无效');
      fields.set(name, value);
    }
    const root = fields.get('--root');
    const required:Record<string,string[]>={status:['--root'],activate:['--root','--release'],rollback:['--root','--activation'],
      'adoption-plan':['--root','--legacy-project'],'adoption-status':['--root'],
      'adopt-stable-service':['--root','--release','--legacy-project','--expected-legacy-selector','--expected-current'],
      'adoption-recover':['--root','--operation','--expected-intent','--decision']};
    const names=required[command!];
    if(!names||names.some(name=>!fields.has(name))||[...fields.keys()].some(name=>!names.includes(name)&&!(command==='activate'&&name==='--legacy-data')))throw Error('版本维护参数无效');
    if (!root || (command === 'status' && fields.size !== 1) ||
      (command === 'activate' && (!fields.has('--release') || fields.has('--activation'))) ||
      (command === 'rollback' && (fields.size !== 2 || !fields.has('--activation')))) throw Error('版本维护参数无效');
    const expected=fields.get('--expected-current');
    if(command==='adopt-stable-service'&&(!/^[a-f0-9]{64}$/.test(fields.get('--expected-legacy-selector')!)||expected!=='none'&&!z.guid().safeParse(expected).success))throw Error('版本维护参数无效');
    if(command==='adoption-recover'&&!['cancel','finish'].includes(fields.get('--decision')!))throw Error('版本维护参数无效');
    const result = command === 'status' ? await distributionStatus(root) : command === 'activate' ?
      await activateDistribution(root, fields.get('--release')!, fields.get('--legacy-data')) : command==='rollback'?await rollbackDistribution(root, fields.get('--activation')!):
      command==='adoption-plan'?await planStableServiceAdoption(root,fields.get('--legacy-project')!):
      command==='adoption-status'?await inspectStableServiceAdoptionOperation(root):
      command==='adoption-recover'?await recoverStableServiceAdoption(root,fields.get('--operation')!,fields.get('--expected-intent')!,fields.get('--decision')! as 'cancel'|'finish'):
      await adoptStableService(root,fields.get('--release')!,{projectRoot:fields.get('--legacy-project')!,expectedSelectorHash:fields.get('--expected-legacy-selector')!,expectedTargetActivationId:expected==='none'?null:expected!});
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) {
    process.stdout.write(JSON.stringify(lifecycleErrorFrame(error)) + '\n');
    process.exitCode = 1;
  }
}
