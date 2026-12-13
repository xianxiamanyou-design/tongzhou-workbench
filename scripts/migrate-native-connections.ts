/** Local, exact-version maintenance for the four unmanaged C38 Mac entries.
 * It advances current installation metadata after an independently reviewed
 * compatible source transition. Historical runs and their identities stay
 * immutable; no model, task acceptance, account or execution grant is created.
 */
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { arch, platform, release } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import type { AgentConnection } from '../packages/contracts/src/index.js';
import { runtimeIdentitySchema, type RuntimeIdentity } from '../packages/contracts/src/plugins.js';
import { nativeFileGuard } from '../apps/worker/src/native-file-guard.js';
import { agentPolicyDependencies } from '../apps/worker/src/agent-policy-dependencies.js';
import { inspectInstalledRuntime } from '../apps/worker/src/runtime-identity.js';
import { compatibleNativeDigest } from '../apps/worker/src/native-proof-compatibility.js';
import { inspectNativePolicyMigration, validateMigrationReview, validateNativeV2PolicyDelta,
  type MigrationOptions, type MigrationReview } from './migrate-native-policy-v2.js';
import { inspectUnavailableZCodeRefresh, unavailableZCodeContinuityValue, validateZCodeDiagnosticReview,
  type ZCodeDiagnosticReview } from './migrate-zcode-diagnostics.js';
import { ZCODE_CLI_HASH } from '../apps/worker/src/zcode-binary.js';

const root = resolve(fileURLToPath(new URL('../', import.meta.url))), guard = nativeFileGuard();
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const agents = ['codex', 'hermes', 'qoder-cn', 'zcode'] as const;
const onboardingTransition = 'c38-onboarding-bootstrap-20261014';
type Row = { id: string; body: string };
export function connectionContinuityValue(before: AgentConnection, current: RuntimeIdentity, reviewHash: string,
  transition: 'c38-onboarding-bootstrap-20261014' | 'c38-agent-diagnostics-20261014' = onboardingTransition) {
  const previous = runtimeIdentitySchema.parse(before.runtimeIdentity);
  if (![onboardingTransition, 'c38-agent-diagnostics-20261014'].includes(transition) ||
    !agents.includes(before.agent as typeof agents[number]) || before.deviceLocalConnectionId ||
    before.runtimeRef || (before as any).runtimeAcceptanceId || before.deviceId !== 'local-mac' ||
    before.state !== 'enabled' || !/^[a-f0-9]{64}$/.test(reviewHash) ||
    ['deviceId', 'platform', 'arch', 'upstreamVersion', 'binaryHash'].some(key =>
      previous[key as keyof RuntimeIdentity] !== current[key as keyof RuntimeIdentity]) ||
    previous.policyHash === current.policyHash || previous.platform !== 'darwin' || previous.arch !== 'arm64')
    throw Error('只允许已核对的同机未管理连接；程序、账号范围或运行时选择变化需要独立检查');
  const { deviceGrant: _grant, recheckReason: _reason, capabilityReport: _report, ...saved } = before;
  return { ...saved, runtimeIdentity: runtimeIdentitySchema.parse(current), realTaskVerified: false,
    nativeContinuity: { kind: 'audited-source-continuity', transition, reviewHash,
      previousIdentity: previous, currentIdentity: current, osRelease: release(),
      historicalTaskVerified: before.realTaskVerified === true,
      currentTaskVerified: false, realModelCalls: 0 } };
}
async function privateBytes(path: string, maximum: number) {
  const before = await lstat(path);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > maximum ||
    await realpath(path) !== resolve(path)) throw Error('迁移记录必须是有界私有普通文件');
  await guard.permissions(path, true);
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const actual = await fd.stat();
    if (before.ino !== actual.ino || before.dev !== actual.dev) throw Error('迁移记录已被替换');
    const bytes = await fd.readFile(), after = await fd.stat();
    if (after.size !== actual.size || after.mtimeMs !== actual.mtimeMs || bytes.length > maximum)
      throw Error('迁移记录读取期间变化');
    return bytes;
  } finally { await fd.close(); }
}
export function assertNativeContinuityIdle(db: DatabaseSync) {
  const blocked = db.prepare(`SELECT count(*) AS n FROM objects WHERE
    (kind='run' AND coalesce(json_extract(body,'$.state'),'__unknown') NOT IN ('succeeded','failed','stopped')) OR
    (kind='execution_request' AND json_extract(body,'$.state')='pending') OR kind='runtime_selection'`).get() as {n:number};
  if (blocked.n)
    throw Error('在途、待核实运行、旧预览或受管理运行时阻止本次连接元数据迁移');
}
async function databaseFile(path: string) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 64 * 1024 * 1024 ||
    await realpath(path) !== resolve(path)) throw Error('迁移数据库必须是有界私有普通文件');
  await guard.permissions(path, true);
  return stat;
}
export async function migrateNativeConnections(options: Omit<MigrationOptions, 'product'>, apply = false) {
  guard.assertHost();
  if (platform() !== 'darwin' || arch() !== 'arm64' || resolve(options.currentSource) !== root ||
    resolve(options.previousData) === resolve(options.currentData)) throw Error('先在此源码的独立 Mac 数据副本核对，不覆盖日常');
  for (const directory of [options.previousData, options.currentData]) {
    const st = await lstat(directory);
    if (!st.isDirectory() || st.isSymbolicLink() || await realpath(directory) !== directory) throw Error('数据目录不能是链接');
    await guard.permissions(directory, true);
  }
  const transition = validateNativeV2PolicyDelta(await agentPolicyDependencies(options.previousSource, 'codex'),
    await agentPolicyDependencies(options.currentSource, 'codex'));
  if (transition !== onboardingTransition && transition !== 'c38-agent-diagnostics-20261014')
    throw Error('本次连接元数据迁移不支持此执行策略变化');
  const reviews: { product: string; hash: string }[] = [];
  let diagnostic: Awaited<ReturnType<typeof inspectUnavailableZCodeRefresh>> | undefined;
  for (const [product, name] of [['qoder-cn', 'qoder'], ['zcode', 'zcode']] as const) {
    if (product === 'zcode' && transition === 'c38-agent-diagnostics-20261014') {
      const file = join(options.previousData, 'data/workbench.sqlite'); await databaseFile(file);
      const db = new DatabaseSync(file, { readOnly: true });
      let old: AgentConnection;
      try {
        assertNativeContinuityIdle(db);
        const rows = db.prepare("SELECT body FROM objects WHERE kind='agent_connection' AND json_extract(body,'$.agent')='zcode' AND json_extract(body,'$.state')='enabled'").all() as Row[];
        if (rows.length !== 1) throw Error('ZCode 诊断刷新需要唯一的原连接');
        old = JSON.parse(rows[0].body);
      } finally { db.close(); }
      diagnostic = await inspectUnavailableZCodeRefresh(options, old);
      const bytes = await privateBytes(join(options.currentData, 'proofs/zcode-diagnostic-review-approved.json'), 512 * 1024);
      validateZCodeDiagnosticReview(JSON.parse(bytes.toString('utf8')) as ZCodeDiagnosticReview, diagnostic);
      reviews.push({ product, hash: sha(bytes) });
      continue;
    }
    const observed = await inspectNativePolicyMigration({ ...options, product });
    const bytes = await privateBytes(join(options.currentData, 'proofs', `${name}-review-approved.json`), 512 * 1024);
    const review = JSON.parse(bytes.toString('utf8')) as MigrationReview;
    validateMigrationReview(review, observed);
    if (review.auditedTransition !== transition ||
      await compatibleNativeDigest(options.currentData, product, observed.currentDigest) !== observed.previousDigest)
      throw Error('必须先完成准确兼容审阅及原生证据迁移');
    reviews.push({ product, hash: sha(bytes) });
  }
  const reviewHash = sha(JSON.stringify(reviews));
  const sourceFile = join(options.previousData, 'data/workbench.sqlite'), targetFile = join(options.currentData, 'data/workbench.sqlite');
  const [sourceStat, targetStat] = await Promise.all([databaseFile(sourceFile), databaseFile(targetFile)]);
  if (sourceStat.ino === targetStat.ino && sourceStat.dev === targetStat.dev)
    throw Error('原库与候选库不能是同一文件');
  const source = new DatabaseSync(sourceFile, { readOnly: true }), target = new DatabaseSync(targetFile, { readOnly: !apply });
  try {
    for (const [file, prior] of [[sourceFile, sourceStat], [targetFile, targetStat]] as const) {
      const now = await databaseFile(file);
      if (now.ino !== prior.ino || now.dev !== prior.dev) throw Error('迁移数据库在打开前改变');
    }
    assertNativeContinuityIdle(source); assertNativeContinuityIdle(target);
    const changes: { id: string; original: string; sourceBody: string; updated: string; alreadyApplied: boolean }[] = [];
    for (const agent of agents) {
      const rows = source.prepare("SELECT id,body FROM objects WHERE kind='agent_connection' AND json_extract(body,'$.agent')=? AND json_extract(body,'$.state')='enabled'").all(agent) as Row[];
      if (rows.length !== 1) throw Error('此次维护需要四个唯一的原本机连接；未创建或删除连接');
      const old = JSON.parse(rows[0].body) as AgentConnection;
      const before = await agentPolicyDependencies(options.previousSource, agent), after = await agentPolicyDependencies(options.currentSource, agent);
      if (validateNativeV2PolicyDelta(before, after) !== transition || old.runtimeIdentity?.policyHash !== before.policyHash)
        throw Error('原连接没有绑定已审阅的准确前代策略');
      const current = await inspectInstalledRuntime(old, options.currentData, { expected: old.runtimeIdentity, verifyPublisher: false });
      if (current.identity.policyHash !== after.policyHash) throw Error('实际安装身份不属于此源码策略');
      if (agent === 'zcode' && diagnostic && (diagnostic.connectionId !== old.id ||
          JSON.stringify(diagnostic.previousIdentity) !== JSON.stringify(old.runtimeIdentity) ||
          current.identity.binaryHash !== sha(JSON.stringify({ upstream: ZCODE_CLI_HASH, deployment: diagnostic.currentDeploymentFingerprint }))))
        throw Error('ZCode 诊断身份与已核对的原连接或新部署不一致');
      const value = agent === 'zcode' && diagnostic
        ? unavailableZCodeContinuityValue(old, current.identity, reviewHash)
        : connectionContinuityValue(old, current.identity, reviewHash, transition);
      const updated = JSON.stringify(value);
      const row = target.prepare("SELECT body FROM objects WHERE kind='agent_connection' AND id=?").get(old.id) as Row | undefined;
      const { deviceGrant: _grant, ...original } = old;
      if (!row || row.body !== updated && JSON.stringify(JSON.parse(row.body)) !== JSON.stringify(original))
        throw Error('候选连接与原记录或已应用记录不一致，保留原件；未覆盖');
      changes.push({ id: old.id, original: row.body, sourceBody: rows[0].body, updated, alreadyApplied: row.body === updated });
    }
    if (apply) {
      target.exec('BEGIN IMMEDIATE');
      try {
        assertNativeContinuityIdle(source); assertNativeContinuityIdle(target);
        for (const row of changes) {
          if ((target.prepare("SELECT body FROM objects WHERE kind='agent_connection' AND id=?").get(row.id) as Row)?.body !== row.original)
            throw Error('候选连接在核对期间变化；未覆盖');
          if ((source.prepare("SELECT body FROM objects WHERE kind='agent_connection' AND id=?").get(row.id) as Row)?.body !== row.sourceBody)
            throw Error('原连接在核对期间变化；未覆盖');
          if (!row.alreadyApplied) target.prepare("UPDATE objects SET body=? WHERE kind='agent_connection' AND id=?").run(row.updated, row.id);
        }
        target.exec('COMMIT');
      } catch (error) { target.exec('ROLLBACK'); throw error; }
    }
    return { applied: apply, connections: changes.map(({ id, alreadyApplied }) => ({ id, alreadyApplied })), reviewHash,
      historicalRunsWritten: false, currentTaskVerified: false, realModelCalls: 0 };
  } finally { source.close(); target.close(); }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [action, previousSource, currentSource, previousData, currentData] = process.argv.slice(2);
  if (!['inspect', 'apply'].includes(action) || process.argv.length !== 7) throw Error('用法：inspect|apply 旧源码 当前源码 旧数据 独立候选数据');
  console.log(JSON.stringify(await migrateNativeConnections({ previousSource, currentSource, previousData, currentData }, action === 'apply')));
}
