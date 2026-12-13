import { afterEach, expect, it, vi } from 'vitest';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import childProcesses from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import { Store } from '../apps/server/src/store.js';
import { Engine } from '../apps/server/src/engine.js';
import { activateDistribution as nativeActivateDistribution, distributionStatus, lifecycleErrorFrame, type LifecycleOptions } from '../scripts/distribution/lifecycle.js';
import * as backupOperations from '../scripts/backup.js';
import { inspectDistributionData, preflightDistributionData } from '../scripts/distribution/preflight.js';
import { releaseSourceHash, sha256, preparedDependencyBinding, type ReleaseManifest, type ReleaseFile, type ReleaseTarget } from '../scripts/distribution/manifest.mjs';
import { runtimePins, runtimeExecutableHashes } from '../scripts/distribution/runtime-pins.mjs';
import * as privateStorage from '../apps/worker/src/device-private-storage.js';
import {contractLifecycle, contractReleaseTarget, nativeDistributionSupported} from './distribution-contract-fixture.js';
import type { SocialAttachmentRecord } from '../packages/contracts/src/social-files.js';
const {activateDistribution, rollbackDistribution} = contractLifecycle;

const roots: string[] = [];
// This case prepares/restores three independent states with real NTFS audits.
const repeatedAclTestTimeout=process.platform==='win32'?90_000:20_000;
afterEach(async () => { vi.restoreAllMocks(); syncBuiltinESMExports(); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function fixture() {
  // macOS /var is a symlink. The installer intentionally requires physical paths.
  const root = await mkdtemp(join(realpathSync(tmpdir()), 'tongzhou-lifecycle-'));
  roots.push(root); await chmod(root, 0o700);
  return root;
}
async function file(path: string, body: string | Buffer, mode = 0o600) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, body, { mode }); await chmod(path, mode);
}
async function prepared(root: string, id: string, options: { target?: ReleaseTarget; preflight?: string } = {}) {
  const directory = join(root, 'releases', id), target = options.target ?? contractReleaseTarget;
  const preflight = options.preflight ?? `import { preflightDistributionData } from ${JSON.stringify(pathToFileURL(resolve('scripts/distribution/preflight.ts')).href)};\nconsole.log(JSON.stringify(await preflightDistributionData(process.argv[3])));\n`;
  const entries = [
    { path: 'source/package.json', body: '{"type":"module"}', mode: 0o644 },
    { path: 'source/tsconfig.json', body: '{"compilerOptions":{"target":"ES2022","module":"ESNext"}}', mode: 0o644 },
    { path: 'source/apps/web/package.json', body: '{"type":"module"}', mode: 0o644 },
    { path: 'source/scripts/distribution/preflight.ts', body: preflight, mode: 0o644 },
    { path: '打开同舟.command', body: '#!/bin/sh\n# synthetic lifecycle fixture\n', mode: 0o755 },
  ];
  const files: ReleaseFile[] = [];
  for (const entry of entries) {
    const bytes = Buffer.from(entry.body); await file(join(directory, entry.path), bytes, entry.mode);
    files.push({ path: entry.path, size: bytes.length, sha256: sha256(bytes), mode: entry.mode });
  }
  const manifest = { format: 'tongzhou-platform-release', schemaVersion: 1, releaseId: id, version: '0.2.0-preview.1', target,
    node: runtimePins[target],
    sourceHash: releaseSourceHash(files), createdAt: new Date().toISOString(), entrypoint: '打开同舟.command', files };
  await file(join(directory, 'release-manifest.json'), JSON.stringify(manifest), 0o644);
  // This synthetic dependency adapter invokes the project's existing tsx; it
  // does not install dependencies, change PATH or launch the application.
  await file(join(directory, 'source/node_modules/tsx/dist/cli.mjs'), `import ${JSON.stringify(pathToFileURL(resolve('node_modules/tsx/dist/cli.mjs')).href)};\n`, 0o644);
  await file(join(directory, 'source/node_modules/tsx/dist/loader.mjs'), `export * from ${JSON.stringify(pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href)};\n`, 0o644);
  const index = Buffer.from('<main>synthetic prepared release</main>');
  await file(join(directory, 'source/apps/web/dist/index.html'), index, 0o644);
  await file(join(directory, 'prepared.json'), JSON.stringify({ format: 'tongzhou-prepared-release', schemaVersion: 2,
    releaseId: id, sourceHash: manifest.sourceHash, target, nodeVersion: '24.16.0', dependencies: await preparedDependencyBinding(directory,manifest as ReleaseManifest), runtime: {version:manifest.node.version,target,sha256:runtimeExecutableHashes[target],archiveHash:manifest.node.sha256},
    builtFiles: [{ path: 'source/apps/web/dist/index.html', size: index.length, sha256: sha256(index) }] }), 0o644);
  return directory;
}

function seed(directory: string) {
  const store = new Store(join(directory, 'data'));
  const user = 'synthetic-owner', project = randomUUID(), task = randomUUID(), version = randomUUID(), content = '旧版本的准确成果\n';
  store.put('user', { id: user, passwordHash: 'synthetic-not-a-secret' });
  store.put('project', { id: project, ownerId: user });
  store.put('task', { id: task, projectId: project, ownerId: user, kind: 'document' });
  store.put('version', { id: version, taskId: task, files: [{ path: 'document.md', hash: sha256(Buffer.from(content)) }] });
  store.put('run', { id: randomUUID(), taskId: task, state: 'succeeded', result: '历史成功记录' });
  store.put('run', { id: randomUUID(), taskId: task, state: 'running' });
  store.put('session', { id: randomUUID(), userId: user });
  store.put('execution_request', { id: randomUUID(), taskId: task, state: 'pending' });
  store.put('approval', { id: randomUUID(), state: 'pending' });
  store.put('agent_connection', { id: 'agent-old', ownerId: user, agent: 'qoder-cn', health: 'ready', releaseState: 'ready',
    verificationFingerprint: 'old-fingerprint', deviceGrant: { approvalId: 'synthetic' } });
  const pairing = randomUUID(), device = randomUUID();
  store.put('device_pairing', { id: pairing, ownerId: user, deviceId: device, tokenHash: 'synthetic', closed: false });
  store.put('execution_device', { id: device, ownerId: user, pairingId: pairing, state: 'active', tokenHash: 'synthetic' });
  store.close();
  return { version, content };
}
async function finishSeed(directory: string) {
  const seeded = seed(directory);
  await file(join(directory, 'artifacts', seeded.version, 'document.md'), seeded.content);
  return seeded;
}

async function socialSeed(directory: string) {
  const store = new Store(join(directory, 'data')), owner = 'synthetic-owner', friend = 'synthetic-friend',
    group = randomUUID(), membership = randomUUID(), friendMembership = randomUUID(), message = randomUUID(), sent = randomUUID(), unsent = randomUUID(), interrupted = randomUUID(),
    createdAt = new Date().toISOString(), expiresAt = new Date(Date.now() + 86_400_000).toISOString(), body = Buffer.from('升级前的社交附件。');
  const base: SocialAttachmentRecord = { id: sent, uploaderId: owner, conversationId: group, membershipId: membership, state: 'bound', messageId: message,
    kind: 'file', name: '中文附件.txt', mime: 'text/plain', hash: sha256(body), size: body.length, createdAt, expiresAt };
  try {
    store.put('user', { id: friend, username: '合成朋友' });
    store.put('friendship', { id: randomUUID(), userIds: [owner, friend], createdAt });
    store.put('social_conversation', { id: group, kind: 'group', ownerId: owner, title: '升级群聊', lastSeq: 1, createdAt });
    store.put('social_membership', { id: membership, conversationId: group, userId: owner, role: 'owner', joinedSeq: 0, joinedAt: createdAt });
    store.put('social_membership', { id: friendMembership, conversationId: group, userId: friend, role: 'member', joinedSeq: 0, joinedAt: createdAt });
    store.put('social_history_grant', { id: randomUUID(), conversationId: group, membershipId: friendMembership, userId: friend, grantedById: owner, createdAt });
    store.put('social_message', { id: message, conversationId: group, membershipId: membership, authorId: owner, seq: 1, text: '准确社交历史', attachmentIds: [sent], createdAt });
    store.put('social_attachment', base);
    const { messageId: _messageId, ...draft } = base;
    store.put('social_attachment', { ...draft, id: unsent, state: 'ready' });
    store.put('social_attachment_upload', { id: interrupted, conversationId: group, membershipId: membership, uploaderId: owner, bytes: 7, createdAt, expiresAt });
    store.put('social_work_preview', { id: randomUUID(), ownerId: owner, createdAt });
    store.put('social_work_result', { id: randomUUID(), ownerId: owner, createdAt });
    const invited = 'synthetic-invited', project = store.all<any>('project')[0];
    store.put('user', { id: invited, username: '合成待确认朋友' });
    store.put('friend_request', { id: randomUUID(), fromUserId: owner, toUserId: invited, state: 'pending', createdAt });
    store.put('social_invitation', { id: randomUUID(), conversationId: group, fromUserId: owner, toUserId: invited, state: 'pending', createdAt });
    store.put('social_history_request', { id: randomUUID(), conversationId: group, membershipId: friendMembership, userId: friend, state: 'pending', createdAt });
    store.put('project_user_invitation', { id: randomUUID(), projectId: project.id, fromUserId: owner, toUserId: invited, state: 'pending', createdAt });
    store.put('account_invitation', { id: randomUUID(), ownerId: owner, tokenHash: 'a'.repeat(64), state: 'pending', createdAt });
  } finally { store.close(); }
  await file(join(directory, 'social-attachments', sent, 'original'), body);
  await file(join(directory, 'social-attachments', unsent, 'original'), body);
  await file(join(directory, 'social-attachments', interrupted, 'original'), 'partial');
  return { group, membership, message, sent, unsent, interrupted, body, base, friendMembership };
}

it('升级与回退保留确认社交关系和准确附件，清理未发送草稿，升级后新工作仍留在新数据副本', async () => {
  const root = await fixture(); await prepared(root, 'old-social'); await prepared(root, 'new-social');
  const old = (await activateDistribution(root, 'old-social')).current; await finishSeed(old.dataDirectory);
  const seeded = await socialSeed(old.dataDirectory), originalDatabase = await readFile(join(old.dataDirectory, 'data/workbench.sqlite'));
  const newer = (await activateDistribution(root, 'new-social')).current;
  expect(await readFile(join(old.dataDirectory, 'data/workbench.sqlite'))).toEqual(originalDatabase);
  expect(await readFile(join(newer.dataDirectory, 'social-attachments', seeded.sent, 'original'))).toEqual(seeded.body);
  expect(existsSync(join(newer.dataDirectory, 'social-attachments', seeded.unsent))).toBe(false);
  expect(existsSync(join(newer.dataDirectory, 'social-attachments', seeded.interrupted))).toBe(false);
  const newStore = new Store(join(newer.dataDirectory, 'data')), newAttachmentId = randomUUID(), newMessageId = randomUUID(), newBytes = Buffer.from('升级后的新成果保留。');
  try {
    expect(newStore.all('friendship')).toHaveLength(1); expect(newStore.all('social_membership')).toHaveLength(2);
    expect(newStore.all<any>('social_history_grant')).toMatchObject([{ membershipId: seeded.friendMembership }]);
    for (const kind of ['social_work_preview', 'social_work_result', 'social_attachment_upload']) expect(newStore.all(kind)).toHaveLength(0);
    for (const kind of ['friend_request', 'social_invitation', 'social_history_request', 'project_user_invitation']) expect(newStore.all(kind)).toMatchObject([{ state: 'cancelled' }]);
    expect(newStore.all('account_invitation')).toMatchObject([{ state: 'revoked', tokenHash: '' }]);
    expect(newStore.all('social_attachment')).toHaveLength(1);
    const currentConversation = newStore.get<any>('social_conversation', seeded.group);
    newStore.put('social_conversation', { ...currentConversation, lastSeq: 2 });
    newStore.put('social_message', { id: newMessageId, conversationId: seeded.group, membershipId: seeded.membership, authorId: 'synthetic-owner', seq: 2, text: '新消息', attachmentIds: [newAttachmentId] });
    newStore.put('social_attachment', { ...seeded.base, id: newAttachmentId, messageId: newMessageId, hash: sha256(newBytes), size: newBytes.length });
  } finally { newStore.close(); }
  await file(join(newer.dataDirectory, 'social-attachments', newAttachmentId, 'original'), newBytes);
  const newerDatabase = await readFile(join(newer.dataDirectory, 'data/workbench.sqlite'));
  const rolledBack = (await rollbackDistribution(root, old.activationId)).current;
  expect(rolledBack.dataDirectory).not.toBe(old.dataDirectory); expect(rolledBack.dataDirectory).not.toBe(newer.dataDirectory);
  expect(await readFile(join(rolledBack.dataDirectory, 'social-attachments', seeded.sent, 'original'))).toEqual(seeded.body);
  expect(existsSync(join(rolledBack.dataDirectory, 'social-attachments', seeded.unsent))).toBe(false);
  expect(existsSync(join(rolledBack.dataDirectory, 'social-attachments', newAttachmentId))).toBe(false);
  expect(await readFile(join(newer.dataDirectory, 'social-attachments', newAttachmentId, 'original'))).toEqual(newBytes);
  expect(await readFile(join(newer.dataDirectory, 'data/workbench.sqlite'))).toEqual(newerDatabase);
  expect(await readFile(join(root, 'backups', rolledBack.previousBackupId!, 'social-attachments', newAttachmentId, 'original'))).toEqual(newBytes);
  const rollbackStore = new Store(join(rolledBack.dataDirectory, 'data'));
  try {
    expect(rollbackStore.all('friendship')).toHaveLength(1); expect(rollbackStore.all('social_history_grant')).toMatchObject([{ membershipId: seeded.friendMembership }]);
    for (const kind of ['friend_request', 'social_invitation', 'social_history_request', 'project_user_invitation']) expect(rollbackStore.all(kind)).toMatchObject([{ state: 'cancelled' }]);
    expect(rollbackStore.all('account_invitation')).toMatchObject([{ state: 'revoked', tokenHash: '' }]); expect(rollbackStore.all('run')).toHaveLength(2);
  } finally { rollbackStore.close(); }
  expect((await distributionStatus(root)).history).toHaveLength(3);
}, repeatedAclTestTimeout);

it('installs in a new version/data directory with a real candidate-only child preflight and idempotent pointer', async () => {
  const root = await fixture(); await prepared(root, 'first');
  const first = await activateDistribution(root, 'first');
  expect(first.current.sourceDirectory).toBe(join(root, 'releases/first/source'));
  expect(first.current.dataDirectory).toBe(join(root, 'data', first.current.activationId));
  expect(first.current.report).toEqual({ schemaVersion: 23, users: 0, projects: 0, tasks: 0, versions: 0, runs: 0 });
  const before = await readFile(join(root, 'current.json'));
  expect((await activateDistribution(root, 'first')).current.activationId).toBe(first.current.activationId);
  expect(await readFile(join(root, 'current.json'))).toEqual(before);
  expect((await distributionStatus(root)).history).toHaveLength(1);
});

it('an upgrade without prior machine binding keeps accounts/history/artifact bytes and revokes old device/execution grants', async () => {
  const root = await fixture(); await prepared(root, 'old'); await prepared(root, 'new');
  const old = (await activateDistribution(root, 'old')).current;
  // Legacy installations have no trustworthy same-machine continuity receipt.
  await rm(join(root,'activations',`${old.activationId}.continuity.json`));
  const artifact = await finishSeed(old.dataDirectory), oldDatabase = await readFile(join(old.dataDirectory, 'data/workbench.sqlite'));
  const upgraded = (await activateDistribution(root, 'new')).current;
  expect(upgraded.dataDirectory).not.toBe(old.dataDirectory);
  expect(upgraded.backupId).toBeTruthy();
  expect(upgraded.report).toMatchObject({ users: 1, projects: 1, tasks: 1, versions: 1, runs: 2 });
  expect(await readFile(join(old.dataDirectory, 'data/workbench.sqlite'))).toEqual(oldDatabase);
  expect(await readFile(join(upgraded.dataDirectory, 'artifacts', artifact.version, 'document.md'), 'utf8')).toBe(artifact.content);
  const recovered = new Store(join(upgraded.dataDirectory, 'data'));
  try {
    expect(recovered.all('session')).toEqual([]);
    expect(recovered.all<any>('execution_device')).toMatchObject([{ state: 'revoked', tokenHash: '' }]);
    expect(recovered.all<any>('device_pairing')).toMatchObject([{ closed: true, tokenHash: '' }]);
    expect(recovered.all<any>('execution_request')).toMatchObject([{ state: 'expired' }]);
    expect(recovered.all<any>('approval')).toMatchObject([{ state: 'expired' }]);
    expect(recovered.all<any>('agent_connection')).toMatchObject([{ id: 'agent-old', health: 'unchecked', releaseState: 'verification_only' }]);
    expect(recovered.all<any>('agent_connection')[0].deviceGrant).toBeUndefined();
    expect(recovered.all<any>('agent_connection')[0].verificationFingerprint).toBeUndefined();
    expect(recovered.all<any>('run').map(run => run.state)).toEqual(expect.arrayContaining(['succeeded', 'unknown']));
  } finally { recovered.close(); }
  let calls=0;
  const reopened=new Engine(upgraded.dataDirectory,()=>{calls++;throw Error('must not call an Agent');},true,'local','win32');
  try {
    const before=reopened.store.all<any>('run');
    expect(before.map(run=>run.state)).toEqual(expect.arrayContaining(['succeeded','unknown']));
    expect(()=>reopened.start(reopened.store.all<any>('task')[0].id,{requestId:randomUUID(),role:'develop'})).toThrow('状态待核实');
    expect(reopened.store.all<any>('run')).toEqual(before);expect(calls).toBe(0);
  } finally {reopened.store.close();}
  expect(await readdir(join(root, 'releases'))).toEqual(['new', 'old']);
  expect(await readdir(join(root, 'backups', upgraded.backupId!))).toContain('manifest.json');
});

it('imports legacy data once through the existing backup/restore policy without changing its old database', async () => {
  const root = await fixture(), legacy = join(root, 'legacy');
  await finishSeed(legacy); await prepared(root, 'first');
  const oldDatabase = await readFile(join(legacy, 'data/workbench.sqlite'));
  const installed = await activateDistribution(root, 'first', legacy);
  expect(installed.current.report.users).toBe(1);
  expect(await readFile(join(legacy, 'data/workbench.sqlite'))).toEqual(oldDatabase);
  await expect(activateDistribution(root, 'first', legacy)).rejects.toThrow('已有版本');
});

it('a failed migration retains the old pointer/database/source and the failed candidate/backups', async () => {
  const root = await fixture(); await prepared(root, 'old'); await prepared(root, 'broken', { preflight: 'throw Error("synthetic preflight failure");\n' });
  const old = (await activateDistribution(root, 'old')).current;
  await finishSeed(old.dataDirectory);
  const before = await readFile(join(root, 'current.json')), database = await readFile(join(old.dataDirectory, 'data/workbench.sqlite'));
  const failure = await activateDistribution(root, 'broken').catch(error => error);
  expect(failure).toBeInstanceOf(Error); expect(failure.message).toContain('候选版本预检未通过');
  expectSafeDiagnostic(failure, 'preflight', true);
  expect(await readFile(join(root, 'current.json'))).toEqual(before);
  expect(await readFile(join(old.dataDirectory, 'data/workbench.sqlite'))).toEqual(database);
  expect(await readdir(join(root, 'data'))).toHaveLength(2);
  expect(await readdir(join(root, 'backups'))).toHaveLength(1);
  expect((await distributionStatus(root)).history).toHaveLength(1);
});

it('rollback restores the retained old snapshot into another directory and never opens the upgraded schema with the old program', async () => {
  const root = await fixture(); await prepared(root, 'old'); await prepared(root, 'new');
  const old = (await activateDistribution(root, 'old')).current;
  await finishSeed(old.dataDirectory);
  const simulateNewMigration: LifecycleOptions = { preflight: async (_source, data) => {
    await preflightDistributionData(data);
    const db = new DatabaseSync(join(data, 'data/workbench.sqlite'));
    db.exec("PRAGMA user_version=19; INSERT INTO objects(kind,id,body) VALUES('user','new-only','{\"id\":\"new-only\"}')"); db.close();
    return (await inspectDistributionData(data)).report;
  } };
  const newer = (await activateDistribution(root, 'new', undefined, simulateNewMigration)).current;
  expect(newer.report).toMatchObject({ schemaVersion: 19, users: 2 });
  const newerBytes = await readFile(join(newer.dataDirectory, 'data/workbench.sqlite'));
  const rolledBack = (await rollbackDistribution(root, old.activationId)).current;
  expect(rolledBack.report).toMatchObject({ schemaVersion: 23, users: 1 });
  expect(rolledBack.releaseId).toBe('old');
  expect(rolledBack.dataDirectory).not.toBe(old.dataDirectory);
  expect(rolledBack.dataDirectory).not.toBe(newer.dataDirectory);
  expect(rolledBack.restoredFromActivationId).toBe(old.activationId);
  expect(rolledBack.previousBackupId).toBeTruthy();
  expect(await readFile(join(newer.dataDirectory, 'data/workbench.sqlite'))).toEqual(newerBytes);
  expect((await distributionStatus(root)).history).toHaveLength(3);
  await expect(activateDistribution(root, 'new', undefined, simulateNewMigration)).rejects.toThrow('版本恢复选择原数据点');
},repeatedAclTestTimeout);

it('refuses updates while the current service is locked or the SQLite WAL is dirty', async () => {
  const root = await fixture(); await prepared(root, 'old'); await prepared(root, 'new');
  const old = (await activateDistribution(root, 'old')).current, before = await readFile(join(root, 'current.json'));
  await file(join(old.dataDirectory, 'server.lock'), JSON.stringify({ pid: process.pid }));
  await expect(activateDistribution(root, 'new')).rejects.toThrow('请先停止');
  await rm(join(old.dataDirectory, 'server.lock'));
  await file(join(old.dataDirectory, 'data/workbench.sqlite-wal'), 'dirty');
  await expect(activateDistribution(root, 'new')).rejects.toThrow('干净关闭');
  expect(await readFile(join(root, 'current.json'))).toEqual(before);
  expect(await readdir(join(root, 'backups'))).toEqual([]);
});

it('blocks concurrent lifecycle operations and preserves the previous pointer until preflight has completed', async () => {
  const root = await fixture(); await prepared(root, 'old'); await prepared(root, 'new');
  await activateDistribution(root, 'old'); const before = await readFile(join(root, 'current.json'));
  let ready!: () => void, finish!: () => void;
  const pending = new Promise<void>(resolve => { ready = resolve; }), gate = new Promise<void>(resolve => { finish = resolve; });
  const action = activateDistribution(root, 'new', undefined, { preflight: async (_source, data) => { ready(); await gate; return await preflightDistributionData(data); } });
  await pending;
  expect(await readFile(join(root, 'current.json'))).toEqual(before);
  await expect(activateDistribution(root, 'new')).rejects.toThrow('另一个安装');
  finish(); await action;
});

it('rejects wrong-platform packages, altered built assets, links and arbitrary history/path input', async () => {
  const root = await fixture(); await prepared(root, 'wrong', { target: process.platform === 'win32' ? 'darwin-arm64' : 'win32-x64' });
  await expect(activateDistribution(root, 'wrong')).rejects.toThrow('系统或架构');
  await prepared(root, 'tampered');
  await file(join(root, 'releases/tampered/source/apps/web/dist/index.html'), 'changed', 0o644);
  await expect(activateDistribution(root, 'tampered')).rejects.toThrow('哈希');
  await prepared(root, 'linked');
  await rm(join(root, 'releases/linked/source/package.json'));
  await symlink(join(root, 'releases/tampered/source/package.json'), join(root, 'releases/linked/source/package.json'));
  await expect(activateDistribution(root, 'linked')).rejects.toThrow('链接');
  await expect(activateDistribution(root, '../escape')).rejects.toThrow();
  expect((await distributionStatus(root)).current).toBeNull();
  expect(await readdir(join(root, 'data'))).toEqual([]);
});

it('the default lifecycle rejects a real host mismatch before child preflight or database/pointer creation', async () => {
  const root = await fixture();
  const target: ReleaseTarget = nativeDistributionSupported ? (process.platform === 'win32' ? 'darwin-arm64' : 'win32-x64') : contractReleaseTarget;
  await prepared(root, 'unsupported-on-this-host', {target});
  const children = vi.spyOn(childProcesses, 'spawn'); syncBuiltinESMExports();
  await expect(nativeActivateDistribution(root, 'unsupported-on-this-host')).rejects.toThrow('系统或架构');
  expect(children).not.toHaveBeenCalled();
  expect(await readdir(join(root, 'data'))).toEqual([]);
  await expect(readFile(join(root, 'current.json'))).rejects.toMatchObject({code:'ENOENT'});
  children.mockRestore(); syncBuiltinESMExports();
});

it('read-only status creates no directory and refuses a pointer outside its exact activation record', async () => {
  const root = await fixture(), missing = join(root, 'not-created');
  expect(await distributionStatus(missing)).toEqual({ schemaVersion: 1, current: null, history: [] });
  expect(await readdir(root)).toEqual([]);
  await prepared(root, 'old'); const old = (await activateDistribution(root, 'old')).current;
  await file(join(root, 'current.json'), JSON.stringify({ schemaVersion: 1, activationId: old.activationId, releaseId: 'other', dataId: old.dataId }));
  await expect(distributionStatus(root)).rejects.toThrow('指针');
});

it('migration to an unsupported future schema fails before switching and does not alter the original legacy database', async () => {
  const root = await fixture(), legacy = join(root, 'legacy');
  await finishSeed(legacy); await prepared(root, 'first');
  const db = new DatabaseSync(join(legacy, 'data/workbench.sqlite')); db.exec('PRAGMA user_version=99'); db.close();
  const bytes = await readFile(join(legacy, 'data/workbench.sqlite'));
  await expect(activateDistribution(root, 'first', legacy)).rejects.toThrow('候选版本预检未通过');
  expect(await readFile(join(legacy, 'data/workbench.sqlite'))).toEqual(bytes);
  expect((await distributionStatus(root)).current).toBeNull();
});

it('refuses tampered old release code and recovers only a verified dead lifecycle PID lock', async () => {
  const root = await fixture(); await prepared(root, 'old'); await prepared(root, 'new');
  const old = (await activateDistribution(root, 'old')).current;
  await file(join(root, 'lifecycle.lock'), JSON.stringify({ schemaVersion: 1, pid: 2147483647, operationId: randomUUID() }));
  await activateDistribution(root, 'new');
  const before = await readFile(join(root, 'current.json'));
  await file(join(root, 'releases/old/source/package.json'), '{"type":"module","changed":true}', 0o644);
  await expect(rollbackDistribution(root, old.activationId)).rejects.toThrow('哈希');
  expect(await readFile(join(root, 'current.json'))).toEqual(before);
}, repeatedAclTestTimeout);

it('keeps newly added version history private and never exposes a record that was not pointer-committed', async () => {
  const root = await fixture(); await prepared(root, 'old'); await prepared(root, 'new');
  await activateDistribution(root, 'old');
  const status = await distributionStatus(root), current = status.current!, ghostId = randomUUID();
  const { sourceDirectory: _source, dataDirectory: _data, ...ghost } = current;
  await file(join(root, 'activations', ghostId + '.json'), JSON.stringify({ ...ghost, activationId: ghostId, dataId: ghostId, releaseId: 'new', previousActivationId: current.activationId }));
  expect((await distributionStatus(root)).history.map(record => record.activationId)).toEqual([current.activationId]);
  await expect(rollbackDistribution(root, ghostId)).rejects.toThrow('已启用历史');
});

it('audits existing private directories instead of requiring an inherited NTFS child ACL to be recreated', async () => {
  const root = await fixture(); await prepared(root, 'first');
  const originalEnsure = privateStorage.ensureDevicePrivateDirectory;
  const audit = vi.spyOn(privateStorage, 'assertDevicePrivateDirectory');
  vi.spyOn(privateStorage, 'ensureDevicePrivateDirectory').mockImplementation(path => {
    // Model the NTFS distinction: creation is protected, while an existing
    // inherited ACL must use the audit path. This is a policy seam, not Windows.
    if (existsSync(path)) throw Error('synthetic existing directory requires audit');
    return originalEnsure(path);
  });
  await activateDistribution(root, 'first');
  expect(audit).toHaveBeenCalledWith(root);
  expect(audit).toHaveBeenCalledWith(join(root, 'releases'));
});

it('supports absolute installation paths with Chinese names and spaces without shell interpolation', async () => {
  const outer = await fixture(), root = join(outer, '同舟 我的版本'); await prepared(root, 'first');
  const installed = (await activateDistribution(root, 'first')).current;
  expect(installed.sourceDirectory).toContain('同舟 我的版本');
  expect((await distributionStatus(root)).current?.activationId).toBe(installed.activationId);
});

function expectSafeDiagnostic(error: unknown, stage: string, known = false) {
  const frame = lifecycleErrorFrame(error), encoded = JSON.stringify(frame);
  expect(Object.keys(frame).sort()).toEqual(['diagnosticCode', 'exitCode', 'message', 'stage', 'state']);
  expect(frame).toMatchObject({ state: 'error', stage, exitCode: 1,
    diagnosticCode: known ? 'TZ_LIFECYCLE_SAFE_FAILURE' : 'TZ_LIFECYCLE_UNEXPECTED_FAILURE' });
  expect(frame.message).toMatch(/^[\u4e00-\u9fff]/);
  expect(frame.message.length).toBeLessThan(500);
  expect(encoded).not.toMatch(/synthetic-secret|private-install-path|\bEACCES\b|\bENOTDIR\b|password|token|stack|cause/i);
  if (!known) {
    // Existing control/GUI forwarding preserves message, not the extra fields.
    // Its visible text still identifies the exact safe stage and fixed code.
    expect(frame.message).toContain('TZ_LIFECYCLE_UNEXPECTED_FAILURE');
    expect(frame.message).toContain(`阶段：${stage}`);
    expect(frame.message).toContain('退出码：1');
  }
  return frame;
}

it('safe lifecycle frames reject secret-bearing Chinese prefixes, OS errors, JSON excerpts and arbitrary object fields', () => {
  const inaccessibleMessage = Object.defineProperty(Error('synthetic-secret'), 'message', {get() {throw Error('synthetic-secret');}});
  for (const error of [
    Error('安装失败 synthetic-secret /private-install-path token=synthetic-secret'),
    Error('候选版本预检未通过，原版本和数据保持可用；保留失败副本供检查 synthetic-secret'),
    Object.assign(Error('EACCES /private-install-path synthetic-secret'), { code: 'EACCES', token: 'synthetic-secret' }),
    new SyntaxError('Unexpected token synthetic-secret in {"password":"synthetic-secret"}'),
    { message: '当前已经是此版本', stage: 'restore', token: 'synthetic-secret' },
    'synthetic-secret', null, inaccessibleMessage,
  ]) expectSafeDiagnostic(error, 'parameters');
  expect(lifecycleErrorFrame(Error('当前已经是此版本'))).toEqual({ state: 'error', message: '当前已经是此版本',
    diagnosticCode: 'TZ_LIFECYCLE_SAFE_FAILURE', stage: 'parameters', exitCode: 1 });
});

it('real lifecycle CLI emits one safe error frame and exit 1 without leaking an OS path or invalid argument', async () => {
  type Group = 'FIXTURE' | 'ROOT_PROCESS' | 'ROOT_FRAME_COUNT' | 'ROOT_JSON' | 'ROOT_SHAPE' | 'ROOT_MESSAGE' |
    'ROOT_NO_LEAK' | 'INVALID_PROCESS' | 'INVALID_FRAME' | 'INVALID_NO_LEAK' | 'FILES_UNCHANGED';
  let actualFrame: unknown;
  const rememberFrame = (stdout: string) => {
    // Parse only for closed diagnostics; assertions below still validate the
    // original bytes. No child output or exception text is forwarded.
    try { actualFrame = JSON.parse(stdout); } catch { actualFrame = undefined; }
  };
  const check = async <T>(group: Group, action: () => T | Promise<T>): Promise<T> => {
    try { return await action(); }
    catch {
      const frame = actualFrame && typeof actualFrame === 'object' && !Array.isArray(actualFrame) ? actualFrame as Record<string, unknown> : undefined;
      const code = frame?.diagnosticCode === 'TZ_LIFECYCLE_SAFE_FAILURE' ? 'SAFE' :
        frame?.diagnosticCode === 'TZ_LIFECYCLE_UNEXPECTED_FAILURE' ? 'UNEXPECTED' : 'OTHER';
      const stage = frame?.stage === 'root-check' ? 'ROOT_CHECK' : frame?.stage === 'parameters' ? 'PARAMETERS' : 'OTHER';
      const diagnostic = Error([
        'TZ_LIFECYCLE_CLI', `TZ_LIFECYCLE_CLI_GROUP_${group}`, `TZ_LIFECYCLE_CLI_CODE_${code}`,
        `TZ_LIFECYCLE_CLI_STAGE_${stage}`, `TZ_LIFECYCLE_CLI_EXIT_${frame?.exitCode === 1 ? 'ONE' : 'OTHER'}`,
        `TZ_LIFECYCLE_CLI_WINDOWS_MESSAGE_${frame?.message === 'Windows私有存储检查未通过；未放宽权限，请使用本机NTFS目录和Windows PowerShell' ? 'TRUE' : 'FALSE'}`,
      ].join(' '));
      // Discard the original error and stack, including assertion values and
      // fixture paths. The CI reporter publishes only these allowlisted tags.
      diagnostic.stack = diagnostic.message;
      throw diagnostic;
    }
  };
  const root = await check('FIXTURE', fixture), blocked = join(root, 'private-install-path-synthetic-secret');
  await check('FIXTURE', () => file(blocked, 'synthetic file blocking a directory'));
  const loader = pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href;
  const run = (args: string[]) => childProcesses.spawnSync(process.execPath,
    ['--import', loader, resolve('scripts/distribution/lifecycle.ts'), ...args],
    { encoding: 'utf8', timeout: process.platform === 'win32' ? 60_000 : 15_000, maxBuffer: 64 * 1024,
      env: { PATH: dirname(process.execPath), NODE_NO_WARNINGS: '1',
        ...(process.platform === 'win32' ? {SystemRoot: process.env.SystemRoot, USERPROFILE: process.env.USERPROFILE, LOCALAPPDATA: process.env.LOCALAPPDATA} : {}) } });
  actualFrame = undefined;
  const unexpected = await check('ROOT_PROCESS', () => run(['activate', '--root', join(blocked, 'child'), '--release', 'synthetic-secret']));
  rememberFrame(unexpected.stdout);
  await check('ROOT_PROCESS', () => { expect(unexpected.error).toBeUndefined(); expect(unexpected.status).toBe(1); expect(unexpected.stderr).toBe(''); });
  await check('ROOT_FRAME_COUNT', () => expect(unexpected.stdout.trim().split('\n')).toHaveLength(1));
  const frame = await check('ROOT_JSON', () => JSON.parse(unexpected.stdout));
  // The same blocked parent is rejected by the Windows private-storage
  // boundary with its fixed safe message. POSIX returns an unexpected OS
  // path error. Both must preserve the exact root-check boundary and privacy.
  await check('ROOT_SHAPE', () => expect(frame).toMatchObject({state:'error',stage:'root-check',
    diagnosticCode:process.platform === 'win32' ? 'TZ_LIFECYCLE_SAFE_FAILURE' : 'TZ_LIFECYCLE_UNEXPECTED_FAILURE',exitCode:1}));
  await check('ROOT_MESSAGE', () => {
    if (process.platform === 'win32') {
      expect(frame.message).toBe('Windows私有存储检查未通过；未放宽权限，请使用本机NTFS目录和Windows PowerShell');
    } else {
      expect(frame.message).toContain('安装私有目录检查未完成');
      expect(frame.message).toContain('阶段：root-check');
    }
  });
  await check('ROOT_NO_LEAK', () => expect(unexpected.stdout).not.toMatch(/synthetic-secret|private-install-path|ENOTDIR|EACCES|cause|stack/i));
  actualFrame = undefined;
  const invalid = await check('INVALID_PROCESS', () => run(['activate', '--password', 'synthetic-secret']));
  rememberFrame(invalid.stdout);
  await check('INVALID_PROCESS', () => { expect(invalid.error).toBeUndefined(); expect(invalid.status).toBe(1); expect(invalid.stderr).toBe(''); });
  await check('INVALID_FRAME', () => expect(JSON.parse(invalid.stdout)).toEqual({state:'error',message:'版本维护参数无效',
    diagnosticCode:'TZ_LIFECYCLE_SAFE_FAILURE',stage:'parameters',exitCode:1}));
  await check('INVALID_NO_LEAK', () => expect(invalid.stdout).not.toContain('synthetic-secret'));
  await check('FILES_UNCHANGED', async () => expect(await readdir(root)).toEqual(['private-install-path-synthetic-secret']));
});

it('reports the actual release/preflight failure boundary without committing a candidate or forwarding injected secrets', async () => {
  const root = await fixture(); await prepared(root, 'first');
  const verifyFailure = Object.assign(Error('安装 synthetic-secret private-install-path'), { code: 'EACCES' });
  const releaseError = await activateDistribution(root, 'first', undefined,
    {verifyRelease: async () => {throw verifyFailure;}}).catch(error => error);
  expect(releaseError.cause).toBe(verifyFailure);
  Object.assign(releaseError, {stage:'private-install-path-synthetic-secret', token:'synthetic-secret'});
  expectSafeDiagnostic(releaseError, 'release-check');
  expect(await readdir(join(root, 'data'))).toEqual([]);
  const preflightFailure = Error('候选 synthetic-secret {"password":"synthetic-secret"}');
  const preflight = vi.fn(async () => {throw preflightFailure;});
  const preflightError = await activateDistribution(root, 'first', undefined, {preflight}).catch(error => error);
  expect(preflight).toHaveBeenCalledTimes(1); expect(preflightError.cause).toBe(preflightFailure);
  expectSafeDiagnostic(preflightError, 'preflight');
  expect(await readdir(join(root, 'data'))).toHaveLength(1);
  expect((await distributionStatus(root)).current).toBeNull();
  await expect(readFile(join(root, 'current.json'))).rejects.toMatchObject({code:'ENOENT'});
  await expect(readFile(join(root, 'lifecycle.lock'))).rejects.toMatchObject({code:'ENOENT'});
});

it('activation distinguishes failed backup from failed restore and preserves the prior pointer/database in both cases', async () => {
  const root = await fixture(); await prepared(root, 'old'); await prepared(root, 'new');
  const old = (await activateDistribution(root, 'old')).current; await finishSeed(old.dataDirectory);
  const before = await readFile(join(root, 'current.json')), database = await readFile(join(old.dataDirectory, 'data/workbench.sqlite'));
  const backupFailure = Error('版本 synthetic-secret private-install-path');
  const save = vi.spyOn(backupOperations, 'backup').mockRejectedValueOnce(backupFailure);
  const recover = vi.spyOn(backupOperations, 'restore');
  const backupError = await activateDistribution(root, 'new').catch(error => error);
  expect(save).toHaveBeenCalledTimes(1); expect(recover).not.toHaveBeenCalled();
  expect(backupError.cause).toBe(backupFailure); expectSafeDiagnostic(backupError, 'backup');
  expect(await readFile(join(root, 'current.json'))).toEqual(before);
  expect(await readFile(join(old.dataDirectory, 'data/workbench.sqlite'))).toEqual(database);
  expect(await readdir(join(root, 'backups'))).toEqual([]);
  const restoreFailure = Error('数据 synthetic-secret {"token":"synthetic-secret"}');
  recover.mockRejectedValueOnce(restoreFailure);
  const restoreError = await activateDistribution(root, 'new').catch(error => error);
  expect(save).toHaveBeenCalledTimes(2); expect(recover).toHaveBeenCalledTimes(1);
  expect(restoreError.cause).toBe(restoreFailure); expectSafeDiagnostic(restoreError, 'restore');
  const retainedBackups = await readdir(join(root, 'backups'));
  expect(retainedBackups).toHaveLength(1);
  expect(JSON.parse(await readFile(join(root, 'backups', retainedBackups[0]!, 'manifest.json'), 'utf8')).files.length).toBeGreaterThan(0);
  expect(await readFile(join(root, 'current.json'))).toEqual(before);
  expect(await readFile(join(old.dataDirectory, 'data/workbench.sqlite'))).toEqual(database);
  expect((await distributionStatus(root)).history).toHaveLength(1);
}, repeatedAclTestTimeout);

it('a real backup policy rejection keeps its exact safe message and reports backup rather than the outer maintenance lock', async () => {
  const root = await fixture(); await prepared(root, 'old'); await prepared(root, 'new');
  const old = (await activateDistribution(root, 'old')).current;
  await file(join(old.dataDirectory, 'data/disallowed.tmp'), 'synthetic unsupported backup member');
  const before = await readFile(join(root, 'current.json'));
  const error = await activateDistribution(root, 'new').catch(error => error);
  const frame = expectSafeDiagnostic(error, 'backup', true);
  expect(frame.message).toBe('存在超出备份范围的文件');
  expect(await readFile(join(root, 'current.json'))).toEqual(before);
  expect((await distributionStatus(root)).history).toHaveLength(1);
});

it('rollback failures identify backup/restore boundaries while retaining the newer working database and both historical releases', async () => {
  const root = await fixture(); await prepared(root, 'old'); await prepared(root, 'new');
  const old = (await activateDistribution(root, 'old')).current; await finishSeed(old.dataDirectory);
  const newer = (await activateDistribution(root, 'new')).current;
  const before = await readFile(join(root, 'current.json')), database = await readFile(join(newer.dataDirectory, 'data/workbench.sqlite'));
  const save = vi.spyOn(backupOperations, 'backup').mockRejectedValueOnce(Error('维护 synthetic-secret private-install-path'));
  const recover = vi.spyOn(backupOperations, 'restore');
  const backupError = await rollbackDistribution(root, old.activationId).catch(error => error);
  expectSafeDiagnostic(backupError, 'backup'); expect(save).toHaveBeenCalledTimes(1); expect(recover).not.toHaveBeenCalled();
  recover.mockRejectedValueOnce(new SyntaxError('Unexpected token synthetic-secret {"password":"synthetic-secret"}'));
  const restoreError = await rollbackDistribution(root, old.activationId).catch(error => error);
  expectSafeDiagnostic(restoreError, 'restore'); expect(save).toHaveBeenCalledTimes(3); expect(recover).toHaveBeenCalledTimes(1);
  expect(await readFile(join(root, 'current.json'))).toEqual(before);
  expect(await readFile(join(newer.dataDirectory, 'data/workbench.sqlite'))).toEqual(database);
  expect((await distributionStatus(root)).history).toHaveLength(2);
  expect(await readdir(join(root, 'releases'))).toEqual(['new', 'old']);
}, repeatedAclTestTimeout);
