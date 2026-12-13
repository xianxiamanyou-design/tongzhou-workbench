import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { migrateC62ConnectionMetadata, type C62MetadataMigrationDependencies } from '../scripts/migrate-c62-connection-metadata.js';
import type { AgentConnection } from '../packages/contracts/src/index.js';
import type { RuntimeIdentity } from '../packages/contracts/src/plugins.js';
const agents = ['codex', 'hermes', 'qoder-cn', 'zcode'] as const;
const hash = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), '同舟 C62 维护-'))); roots.push(root); fs.chmodSync(root, 0o700);
  const options = { previousSource: join(root, '旧源码'), currentSource: join(root, '候选源码'), previousData: join(root, '原 快照'), currentData: join(root, '候选 快照'), apply: true };
  Object.values(options).filter(v => typeof v === 'string').forEach(v => fs.mkdirSync(v as string, { mode: 0o700 }));
  const previous = (agent: string): RuntimeIdentity => ({ deviceId: 'local-mac', platform: 'darwin', arch: 'arm64', upstreamVersion: 'official-1',
    binaryHash: hash('binary-' + agent), policyHash: hash('old-' + agent), runtimeFingerprint: hash('old-fp-' + agent) });
  const current = (agent: string): RuntimeIdentity => ({ ...previous(agent), policyHash: hash('new-' + agent), runtimeFingerprint: hash('new-fp-' + agent) });
  const connections = agents.map(agent => ({ id: agent + '-original', ownerId: 'owner', agent, state: 'enabled', deviceId: 'local-mac',
    createdAt: '2026-10-01T00:00:00.000Z', defaultModel: agent === 'zcode' ? '' : 'original-model', models: [], projectIds: ['shared-project'],
    quotaGroup: 'original-subscription', sharedSubscriptionGroupId: 'original-group', health: agent === 'zcode' ? 'unavailable' : 'ready',
    releaseState: 'ready', runtimeIdentity: previous(agent), realTaskVerified: true, configVersion: 2,
    deviceGrant: { old: true }, capabilityReport: { old: true }, recheckReason: { old: true } })) as unknown as AgentConnection[];
  const review = { kind: 'audited-c62-native-source-review' as const, format: 1 as const, transition: 'c61.1-to-c62-dsh-continuity-20261023' as const,
    reviewedCompatible: true as const, realModelCalls: 0 as const, permissionsGranted: false as const,
    policies: agents.map(agent => ({ agent, beforePolicyHash: previous(agent).policyHash, afterPolicyHash: current(agent).policyHash })) };
  const originalFile = join(options.previousData, 'data/workbench.sqlite'), candidateFile = join(options.currentData, 'data/workbench.sqlite');
  for (const directory of [options.previousData, options.currentData]) fs.mkdirSync(join(directory, 'data'), { mode: 0o700 });
  const db = new DatabaseSync(originalFile);
  db.exec('CREATE TABLE objects(kind TEXT NOT NULL,id TEXT PRIMARY KEY,body TEXT NOT NULL); CREATE TABLE events(seq INTEGER PRIMARY KEY,run_id TEXT,kind TEXT,text TEXT,at TEXT); CREATE TABLE conversation_entries(id TEXT,content TEXT); PRAGMA user_version=22;');
  for (const c of connections) db.prepare('INSERT INTO objects VALUES(?,?,?)').run('agent_connection', c.id, JSON.stringify(c));
  db.prepare('INSERT INTO objects VALUES(?,?,?)').run('run', 'old-run', '{ "id":"old-run", "state":"succeeded", "simulated":false, "versionHash":"exact-history" }');
  db.prepare('INSERT INTO objects VALUES(?,?,?)').run('project', 'shared-project', '{"id":"shared-project","name":"原资料"}');
  db.prepare('INSERT INTO events VALUES(?,?,?,?,?)').run(4, 'old-run', 'completed', '原始事件正文', '2026-10-01');
  db.prepare('INSERT INTO conversation_entries VALUES(?,?)').run('entry', '原始聊天'); db.close();
  fs.chmodSync(originalFile, 0o600); fs.copyFileSync(originalFile, candidateFile); fs.chmodSync(candidateFile, 0o600);
  const dependencies: C62MetadataMigrationDependencies = { inspectSources: async () => structuredClone(review),
    inspectRuntime: async c => current(c.agent), machineBinding: async () => 'a'.repeat(64), dailyRoots: async () => [] };
  const rows = (file = candidateFile) => { const database = new DatabaseSync(file, { readOnly: true }); try {
    return database.prepare('SELECT kind,id,body FROM objects ORDER BY id').all() as { kind: string; id: string; body: string }[];
  } finally { database.close(); } };
  const edit = (file: string, callback: (database: DatabaseSync) => void) => { const database = new DatabaseSync(file); try { callback(database); } finally { database.close(); } };
  const both = (kind: string, id: string, body: unknown) => { for (const file of [originalFile, candidateFile]) edit(file, db => db.prepare('INSERT INTO objects VALUES(?,?,?)').run(kind, id, JSON.stringify(body))); };
  return { root, options, dependencies, review, originalFile, candidateFile, connections, previous, current, rows, edit, both,
    run: () => migrateC62ConnectionMetadata(options, dependencies) };
}

describe.runIf(process.platform === 'darwin' && process.arch === 'arm64')('C62 closed candidate metadata migration', () => {
  it('atomically advances four identities, preserving originals, models, scope, subscription and every other row', async () => {
    const f = fixture(), original = fs.readFileSync(f.originalFile), oldRows = f.rows();
    const result = await f.run(); expect(result).toMatchObject({ applied: true, committed: true, alreadyApplied: false, realModelCalls: 0, nativeExecutionGranted: false });
    expect(fs.readFileSync(f.originalFile)).toEqual(original);
    const changed = f.rows(); expect(changed.filter(r => r.kind !== 'agent_connection')).toEqual(oldRows.filter(r => r.kind !== 'agent_connection'));
    for (const c of f.connections) {
      const after = JSON.parse(changed.find(r => r.id === c.id)!.body);
      for (const key of ['id', 'ownerId', 'defaultModel', 'models', 'projectIds', 'quotaGroup', 'sharedSubscriptionGroupId', 'health', 'releaseState', 'configVersion'])
        expect(after[key]).toEqual((c as any)[key]);
      expect(after.runtimeIdentity).toEqual(f.current(c.agent)); expect(after.realTaskVerified).toBe(false);
      expect(after.nativeContinuity).toMatchObject({ kind: 'audited-source-continuity-v2', historicalTaskVerified: false, currentTaskVerified: false, realModelCalls: 0 });
      for (const key of ['deviceGrant', 'capabilityReport', 'recheckReason']) expect(after).not.toHaveProperty(key);
    }
    const db = new DatabaseSync(f.candidateFile, { readOnly: true });
    expect(db.prepare('SELECT text FROM events').get()).toEqual({ text: '原始事件正文' });
    expect(db.prepare('SELECT content FROM conversation_entries').get()).toEqual({ content: '原始聊天' }); db.close();
    expect(fs.existsSync(join(f.options.previousData, 'server.lock'))).toBe(false);
    expect(fs.existsSync(join(f.options.currentData, 'server.lock'))).toBe(false);
  });
  it('inspect does not persist proofs or change either snapshot', async () => {
    const f = fixture(); f.options.apply = false; const a = hash(fs.readFileSync(f.originalFile)), b = hash(fs.readFileSync(f.candidateFile));
    expect(await f.run()).toMatchObject({ applied: false, committed: false });
    expect(hash(fs.readFileSync(f.originalFile))).toBe(a); expect(hash(fs.readFileSync(f.candidateFile))).toBe(b);
    expect(fs.existsSync(join(f.options.currentData, 'proofs'))).toBe(false);
  });
  it('repeated apply validates original receipts and performs no database or proof rewrite', async () => {
    const f = fixture(); await f.run(); const before = fs.readFileSync(f.candidateFile), directory = join(f.options.currentData, 'proofs/connection-continuity');
    const names = fs.readdirSync(directory); expect(names).toHaveLength(4);
    expect(await f.run()).toMatchObject({ committed: false, alreadyApplied: true });
    expect(fs.readFileSync(f.candidateFile)).toEqual(before); expect(fs.readdirSync(directory)).toEqual(names);
  });
  it.each(['missing', 'duplicate', 'managed', 'changed-scope'])('refuses incompatible candidate connections: %s', async kind => {
    const f = fixture(); f.edit(f.candidateFile, db => {
      if (kind === 'missing') db.prepare("DELETE FROM objects WHERE id='codex-original'").run();
      else {
        const c = structuredClone(f.connections[0]) as any;
        if (kind === 'duplicate') { c.id = 'second-codex'; db.prepare('INSERT INTO objects VALUES(?,?,?)').run('agent_connection', c.id, JSON.stringify(c)); }
        else { if (kind === 'managed') c.runtimeRef = {}; else c.projectIds = ['unselected']; db.prepare('UPDATE objects SET body=? WHERE id=?').run(JSON.stringify(c), c.id); }
      }
    });
    const before = fs.readFileSync(f.candidateFile); await expect(f.run()).rejects.toThrow(); expect(fs.readFileSync(f.candidateFile)).toEqual(before);
  });
  it.each(['binaryHash', 'upstreamVersion', 'deviceId', 'platform', 'arch', 'policyHash'])('refuses runtime replacement or unreviewed policy: %s', async key => {
    const f = fixture(), before = f.rows(); f.dependencies.inspectRuntime = async c => ({ ...f.current(c.agent), [key]: key.endsWith('Hash') ? 'f'.repeat(64) : 'other' } as RuntimeIdentity);
    await expect(f.run()).rejects.toThrow(); expect(f.rows()).toEqual(before);
  });
  it.each([
    ['run', { state: 'unknown' }], ['run', { state: 'running' }], ['run', {}], ['execution_request', { state: 'pending' }],
    ['runtime_selection', {}], ['work_goal', { state: 'running' }], ['work_goal', { state: 'ready' }],
    ['goal_grant', { expiresAt: '2000-01-01' }],
  ])('refuses unresolved execution authority %s %j', async (kind, body) => {
    const f = fixture(); f.both(kind as string, 'blocking', body); const before = fs.readFileSync(f.candidateFile);
    await expect(f.run()).rejects.toThrow('阻止维护'); expect(fs.readFileSync(f.candidateFile)).toEqual(before);
  });
  it('accepts stopped history and a paused goal only after its grant was revoked', async () => {
    const f = fixture(); f.both('run', 'stopped', { state: 'stopped' }); f.both('work_goal', 'paused', { state: 'paused' });
    f.both('goal_grant', 'revoked', { revokedAt: '2026-10-22T00:00:00.000Z' }); expect((await f.run()).committed).toBe(true);
  });
  it.each(['daily', 'same-root', 'hardlink', 'existing-lock', 'wal', 'public-root', 'symlink', 'trigger'])('refuses unsafe snapshot boundary: %s', async kind => {
    const f = fixture();
    if (kind === 'daily') f.dependencies.dailyRoots = async () => [f.options.currentData];
    if (kind === 'same-root') f.options.currentData = f.options.previousData;
    if (kind === 'hardlink') { fs.unlinkSync(f.candidateFile); fs.linkSync(f.originalFile, f.candidateFile); }
    if (kind === 'existing-lock') fs.writeFileSync(join(f.options.currentData, 'server.lock'), JSON.stringify({ pid: process.pid }), { mode: 0o600 });
    if (kind === 'wal') fs.writeFileSync(f.candidateFile + '-wal', '', { mode: 0o600 });
    if (kind === 'public-root') fs.chmodSync(f.options.currentData, 0o755);
    if (kind === 'symlink') { fs.renameSync(f.candidateFile, f.candidateFile + '.original'); fs.symlinkSync(f.candidateFile + '.original', f.candidateFile); }
    if (kind === 'trigger') for (const file of [f.originalFile, f.candidateFile]) f.edit(file, db => db.exec("CREATE TRIGGER mutate AFTER UPDATE ON objects BEGIN UPDATE events SET text='changed'; END"));
    await expect(f.run()).rejects.toThrow();
  });
  it('detects concurrent target edits before any migration update and preserves the external change', async () => {
    const f = fixture(); f.dependencies.beforeCommit = async () => f.edit(f.candidateFile, db => db.prepare('UPDATE objects SET body=? WHERE id=?').run('{"id":"shared-project","name":"本人新增"}', 'shared-project'));
    await expect(f.run()).rejects.toThrow('快照变化');
    for (const row of f.rows().filter(r => r.kind === 'agent_connection')) expect(JSON.parse(row.body).runtimeIdentity).toEqual(f.previous(JSON.parse(row.body).agent));
    expect(f.rows().find(r => r.id === 'shared-project')!.body).toContain('本人新增');
  });
  it.each(['source', 'target'])('refuses a byte-identical replacement of the opened %s database', async side => {
    const f = fixture(), old = f.rows(), file = side === 'source' ? f.originalFile : f.candidateFile;
    const original = fs.readFileSync(file);
    f.dependencies.beforeCommit = async () => { fs.renameSync(file, file + '.held'); fs.writeFileSync(file, original, { mode: 0o600 }); };
    await expect(f.run()).rejects.toThrow('快照变化或被替换');
    expect(f.rows()).toEqual(old); expect(fs.readFileSync(file)).toEqual(original);
    expect(fs.readFileSync(file + '.held')).toEqual(original);
  });
  it.each(['source', 'target'])('refuses a byte-identical replacement of the %s data directory', async side => {
    const f = fixture(), old = f.rows(), root = side === 'source' ? f.options.previousData : f.options.currentData;
    const original = fs.readFileSync(join(root, 'data/workbench.sqlite'));
    f.dependencies.beforeCommit = async () => {
      fs.renameSync(join(root, 'data'), join(root, 'data-held')); fs.mkdirSync(join(root, 'data'), { mode: 0o700 });
      fs.writeFileSync(join(root, 'data/workbench.sqlite'), original, { mode: 0o600 });
    };
    await expect(f.run()).rejects.toThrow('快照变化或被替换'); expect(f.rows()).toEqual(old);
    expect(fs.readFileSync(join(root, 'data-held/workbench.sqlite'))).toEqual(original);
  });
  it.each(['source', 'target'])('checks actual %s database integrity before preparing receipts', async side => {
    const f = fixture(), file = side === 'source' ? f.originalFile : f.candidateFile;
    // A malformed freelist count is checked on both SQLite read-only and writable handles.
    const damaged = fs.readFileSync(file); damaged.writeUInt32BE(1, 36); fs.writeFileSync(file, damaged);
    const original = fs.readFileSync(file); await expect(f.run()).rejects.toThrow('完整性检查未通过');
    expect(fs.readFileSync(file)).toEqual(original); expect(fs.existsSync(join(f.options.currentData, 'proofs'))).toBe(false);
  });
  it('rechecks the exact installed identities after preparations and refuses an update', async () => {
    const f = fixture(), old = f.rows(); let changed = false;
    f.dependencies.inspectRuntime = async c => ({ ...f.current(c.agent), ...(changed && c.agent === 'zcode' ? { binaryHash: 'f'.repeat(64) } : {}) });
    f.dependencies.beforeCommit = async () => { changed = true; };
    await expect(f.run()).rejects.toThrow('程序或运行策略变化'); expect(f.rows()).toEqual(old);
  });
  it('rechecks source review after preparations and refuses changed source evidence', async () => {
    const f = fixture(), old = f.rows(); let changed = false;
    f.dependencies.inspectSources = async () => ({ ...structuredClone(f.review), ...(changed ? { inventoryHash: 'f'.repeat(64) } : {}) });
    f.dependencies.beforeCommit = async () => { changed = true; };
    await expect(f.run()).rejects.toThrow('源码审阅结果变化'); expect(f.rows()).toEqual(old);
  });
  it.each(['connection-continuity', 'maintenance-reviews'])('rereads %s before committing any connection', async group => {
    const f = fixture(), old = f.rows();
    f.dependencies.beforeCommit = async () => {
      const directory = join(f.options.currentData, 'proofs', group), file = join(directory, fs.readdirSync(directory)[0]);
      fs.appendFileSync(file, ' ');
    };
    await expect(f.run()).rejects.toThrow('摘要不一致'); expect(f.rows()).toEqual(old);
  });
  it('revalidates proof files even when repeating an already applied migration', async () => {
    const f = fixture(); await f.run(); const old = fs.readFileSync(f.candidateFile);
    f.dependencies.beforeCommit = async () => {
      const directory = join(f.options.currentData, 'proofs/connection-continuity'); fs.appendFileSync(join(directory, fs.readdirSync(directory)[0]), ' ');
    };
    await expect(f.run()).rejects.toThrow('摘要不一致'); expect(fs.readFileSync(f.candidateFile)).toEqual(old);
  });
  it('rolls back the first update if a later connection update fails; immutable proofs remain for diagnosis', async () => {
    const f = fixture(), before = f.rows(), original = DatabaseSync.prototype.prepare; let writes = 0;
    vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function(this: DatabaseSync, sql: string) {
      const statement = original.call(this, sql);
      if (!sql.startsWith('UPDATE objects SET body=')) return statement;
      return { run: (...args: any[]) => { if (++writes === 2) throw Error('synthetic transaction failure'); return (statement.run as any)(...args); } } as any;
    });
    await expect(f.run()).rejects.toThrow('synthetic transaction failure'); expect(writes).toBe(2); expect(f.rows()).toEqual(before);
    expect(fs.readdirSync(join(f.options.currentData, 'proofs/connection-continuity'))).toHaveLength(4);
    vi.restoreAllMocks(); expect((await f.run()).committed).toBe(true);
  });
  it('rejects a tampered applied receipt instead of rewriting or accepting it', async () => {
    const f = fixture(); await f.run(); const before = fs.readFileSync(f.candidateFile), dir = join(f.options.currentData, 'proofs/connection-continuity');
    fs.appendFileSync(join(dir, fs.readdirSync(dir)[0]), ' '); await expect(f.run()).rejects.toThrow('摘要不一致');
    expect(fs.readFileSync(f.candidateFile)).toEqual(before);
  });
});
