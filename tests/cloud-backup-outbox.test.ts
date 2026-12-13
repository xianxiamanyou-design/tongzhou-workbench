import {afterEach, describe, expect, it, vi} from 'vitest';
import fs from 'node:fs/promises';
import {writeFileSync, renameSync, mkdirSync,createReadStream} from 'node:fs';
import {createHash, generateKeyPairSync, randomUUID,sign} from 'node:crypto';
import childProcess, {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {syncBuiltinESMExports} from 'node:module';
import {dirname, join, resolve} from 'node:path';
import {Store} from '../apps/server/src/store.js';
import {backup, restore} from '../scripts/backup.js';
import {coldBackupInputIdentity, parseSystemdBackupProfile} from '../scripts/cloud-systemd-backup.js';
import Fastify from 'fastify';
import {loadBackupReceiptService,registerBackupReceiptRoutes} from '../apps/server/src/backup-receipts.js';
import {runBackupOperations} from '../scripts/cloud-backup-operations.js';
import type {BackupOperationsBindings} from '../scripts/cloud-backup-operations.js';
import type {ColdServiceObservation} from '../scripts/cloud-cold-backup.js';

// Native standalone tools run unchanged. All service/PID1 observations below
// are explicitly synthetic; real SQLite/backup/restore/Python/crypto/files run.
const {prepareEncryptedOutbox: prepare, encryptedOutboxCli} = await import(new URL('../scripts/cloud-backup-outbox.mjs', import.meta.url).href);
const {decryptRecipientBackupEnvelope: decrypt} = await import(new URL('../scripts/cloud-backup-envelope.mjs', import.meta.url).href);
const lifecycle=await import(new URL('../scripts/cloud-backup-lifecycle.mjs',import.meta.url).href);
const policies=await import(new URL('../scripts/cloud-backup-policy.mjs',import.meta.url).href);
const pipeline=await import(new URL('../scripts/cloud-backup-pipeline.mjs',import.meta.url).href);
const deliveries=await import(new URL('../scripts/cloud-backup-delivery.mjs',import.meta.url).href);
const confirmations=await import(new URL('../scripts/cloud-backup-confirmation.mjs',import.meta.url).href);
const uid = process.getuid!(), roots: string[] = [], helper = resolve('scripts/cloud-backup-archive.py');
const pair = generateKeyPairSync('rsa', {modulusLength: 3072});
const publicKey = Buffer.from(pair.publicKey.export({format: 'pem', type: 'spki'}));
const privateKey = Buffer.from(pair.privateKey.export({format: 'pem', type: 'pkcs8'}));
const hash = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const write = async (p: string, value: unknown) => fs.writeFile(p, JSON.stringify(value), {mode: 0o600});
const read = async (p: string) => JSON.parse(await fs.readFile(p, 'utf8'));
let actualNodeHash:Promise<string>|undefined;
const nodePin=()=>actualNodeHash??=(async()=>{const h=createHash('sha256');for await(const b of createReadStream(process.execPath))h.update(b);return h.digest('hex');})();
afterEach(async () => {vi.restoreAllMocks(); syncBuiltinESMExports(); for (const p of roots.splice(0)) await fs.rm(p, {recursive: true, force: true});});
async function fixture(long = false, independentMaintenance = false,databaseSchemaVersion:21|22|23=23,nativeNode=false) {
  const root = await fs.mkdtemp(resolve('.local/outbox-synthetic-')); roots.push(root); await fs.chmod(root, 0o700);
  const dataRoot = join(root, 'data'), operationsRoot = join(root, 'operations'), backupsRoot = join(root, 'backups'), outboxRoot = join(root, 'outbox'), workingDirectory = join(root, 'source');
  for (const p of [dataRoot, operationsRoot, backupsRoot, outboxRoot, workingDirectory]) await fs.mkdir(p, {mode: 0o700});
  if(databaseSchemaVersion===23)new Store(join(dataRoot,'data')).close();
  else{
    // Construct an empty historical v21/v22 database directly. Never downgrade a
    // Store-created v23 database or relabel its collaboration records.
    await fs.mkdir(join(dataRoot,'data'),{mode:0o700});const db=new DatabaseSync(join(dataRoot,'data/workbench.sqlite'));try{db.exec(`CREATE TABLE objects(kind TEXT NOT NULL,id TEXT PRIMARY KEY,body TEXT NOT NULL); CREATE TABLE events(seq INTEGER PRIMARY KEY AUTOINCREMENT,run_id TEXT NOT NULL,kind TEXT NOT NULL,text TEXT NOT NULL,at TEXT NOT NULL); CREATE TABLE conversation_entries(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,project_id TEXT NOT NULL,kind TEXT NOT NULL,object_id TEXT NOT NULL,created_at TEXT NOT NULL,UNIQUE(project_id,kind,object_id)); CREATE UNIQUE INDEX request_ids ON objects(json_extract(body,'$.requestId')) WHERE kind='run'; CREATE INDEX conversation_project_seq ON conversation_entries(project_id,seq); PRAGMA user_version=${databaseSchemaVersion};`);}finally{db.close();}await fs.chmod(join(dataRoot,'data/workbench.sqlite'),0o600);
  }
  const importedPath = 'imports/' + randomUUID() + '/' + (long ? Array(7).fill('a'.repeat(50)).join('/') + '/中文文件' + 'b'.repeat(35) + '.txt' : '文稿 空格.txt');
  await fs.mkdir(dirname(join(dataRoot, importedPath)), {recursive: true, mode: 0o700}); await fs.writeFile(join(dataRoot, importedPath), '非空合成文稿\n中文与空格保持。', {mode: 0o600});
  const p = parseSystemdBackupProfile({format: 'tongzhou-systemd-backup-v1', unit: 'tongzhou-outbox-synthetic.service', serviceUser: 'tongzhou', serviceUid: uid, workingDirectory, dataRoot, nodePath:nativeNode?process.execPath:'/opt/tongzhou/runtime/node/bin/node', nodeSha256:nativeNode?await nodePin():'1'.repeat(64), publicSourceManifestPath: '/opt/tongzhou/source.json', publicSourceManifestSha256: '2'.repeat(64), unitFiles: [{path: '/etc/systemd/system/tongzhou-outbox-synthetic.service', sha256: '3'.repeat(64)}], port: 4321, publicOrigin: 'https://localhost:2443', serviceMode: 'friends', trustedProxyIps: ['127.0.0.1'], ...(databaseSchemaVersion!==21?{expectedDatabaseSchemaVersion:databaseSchemaVersion}:{}),startStopPrivilege: 'direct'});
  const cid = hash(JSON.stringify({...p, unitFiles: [...p.unitFiles].sort((a, b) => a.path.localeCompare(b.path)), trustedProxyIps: [...p.trustedProxyIps].sort()})), sid = hash(JSON.stringify([p.nodePath, p.nodeSha256, p.workingDirectory, p.publicSourceManifestSha256]));
  const profilePath = join(root, 'profile.json'); await write(profilePath, p);
  const ops: any = {format: 'tongzhou-backup-operations-v1', profilePath, profileSha256: hash(await fs.readFile(profilePath)), serviceConfigurationIdentity: cid, dataRoot, operationsRoot, backupsRoot, purpose: 'synthetic-validation', maintenanceWindow: {approved: true, mode: 'inactive-only', timezone: 'Asia/Shanghai', start: '03:30', durationMinutes: 20}, budget: {maxStoredBytes: 512 * 1024 ** 2, maxJobBytes: 32 * 1024 ** 2, minimumFreeBytes: 16 * 1024 ** 2}, retainSuccessful: 7};
  let maintenanceDirectory: string | undefined;
  if (independentMaintenance) {
    maintenanceDirectory = join(root, 'maintenance'); const files = [];
    await fs.mkdir(join(maintenanceDirectory, 'packages'), {recursive: true, mode: 0o700});
    for (const path of ['apps/server/src/main.ts', 'apps/server/src/service-profile.ts', 'node_modules/tsx/package.json', 'node_modules/tsx/dist/loader.mjs', 'scripts/cloud-backup-operations.ts', 'package.json']) {const file=join(maintenanceDirectory,path); await fs.mkdir(dirname(file),{recursive:true,mode:0o700}); await fs.writeFile(file,'// synthetic inventory, never execute\n',{mode:0o600}); files.push({path,sha256:hash(await fs.readFile(file))});}
    const publicSourceManifestPath=join(root,'maintenance-source.json'); await write(publicSourceManifestPath,{format:'tongzhou-public-source-v1',files,links:[]});
    ops.maintenanceSource={format:'tongzhou-backup-maintenance-source-v1',workingDirectory:maintenanceDirectory,publicSourceManifestPath,publicSourceManifestSha256:hash(await fs.readFile(publicSourceManifestPath))};
  }
  const opsPath = join(root, 'operations.json'); await write(opsPath, ops);
  const stop = vi.fn(async () => {throw Error('synthetic service must never stop');}), start = vi.fn(async () => {throw Error('synthetic service must never start');});
  const inspect = async (): Promise<ColdServiceObservation> => ({configurationIdentity: cid, state: 'inactive', pid: 0, instanceId: null, stoppedInstanceId: null, cleanStop: false, processesStopped: true, listenerClosed: true, ready: false, sourceSafe: true, sourceIdentity: sid, coldDataIdentity: await coldBackupInputIdentity(dataRoot,databaseSchemaVersion)});
  const bindings: BackupOperationsBindings = {configOwnerUid: uid, entryPath: join(workingDirectory, 'scripts/cloud-backup-operations.ts'), now: () => new Date('2026-10-12T19:30:10Z'), filesystem: async () => ({blockSize: 4096n, availableBytes: 1024n ** 4n}), adapter: async () => ({configurationIdentity: cid, sourceIdentity: sid, adapters: {inspect, beforeStop: async s => ({configurationIdentity: s.configurationIdentity, pid: s.pid, instanceId: s.instanceId, workState: 'idle'}), stop, start, backup, restore}, close: async () => {}})};
  if (maintenanceDirectory) bindings.entryPath=join(maintenanceDirectory,'scripts/cloud-backup-operations.ts');
  const job = await runBackupOperations(opsPath, {bindings}); expect(job.status).toBe('complete'); expect(stop).not.toHaveBeenCalled(); expect(start).not.toHaveBeenCalled();
  const recipientPath = join(root, 'recipient.pub.pem'); await fs.writeFile(recipientPath, publicKey, {mode: 0o600});
  const conf: any = {format: 'tongzhou-encrypted-backup-outbox-v1', operationsConfigPath: opsPath, operationsConfigSha256: hash(await fs.readFile(opsPath)), expectedSourceIdentity: sid, expectedServiceConfigurationIdentity: cid, recipientPublicKeyPath: recipientPath, recipientPublicKeySha256: hash(publicKey), recipientSpkiSha256: hash(pair.publicKey.export({format: 'der', type: 'spki'})), outboxRoot, maxJobBytes: 32 * 1024 ** 2, maxStoredBytes: 128 * 1024 ** 2, minFreeBytes: 1024 ** 2, archiveHelperSha256: hash(await fs.readFile(helper))};
  const configPath = join(root, 'outbox.json'); await write(configPath, conf); const jobRoot = join(backupsRoot, `job-${job.jobId}`);
  return {root, dataRoot, operationsRoot, backupsRoot, outboxRoot, workingDirectory, maintenanceDirectory, configPath, opsPath, ops, conf, sid, cid, recipientPath, jobRoot,job, jobId: job.jobId, importedPath, newJob:()=>runBackupOperations(opsPath,{bindings}),run: (signal?: AbortSignal) => prepare(configPath, {jobId: job.jobId, configOwnerUid: uid, signal}), saveConfig: () => write(configPath, conf)};
}
async function noItems(f: Awaited<ReturnType<typeof fixture>>) {expect(await fs.readdir(f.outboxRoot)).toEqual([]);}
async function makeSyntheticV2(f: Awaited<ReturnType<typeof fixture>>) {
  // Only synthetic historical v2 receipts; no Linux/PID1/gate claim.
  const managementRoot = join(f.root, 'management'); await fs.mkdir(managementRoot, {mode: 0o700}); await fs.mkdir(join(f.workingDirectory, 'scripts'), {mode: 0o700});
  const coordinatorPath = join(f.workingDirectory, 'scripts/cloud-gated-backup.ts'); await fs.writeFile(coordinatorPath, '// INERT synthetic historical source: never execute\n', {mode: 0o600});
  const gatedPath = join(f.root, 'gated.json'), gated = {format: 'tongzhou-gated-backup-v1', profilePath: f.ops.profilePath, profileSha256: f.ops.profileSha256, serviceConfigurationIdentity: f.cid, serviceSourceIdentity: f.sid, admissionConfigPath: join(f.root, 'admission.json'), admissionConfigSha256: '4'.repeat(64), routeProfilePath: join(f.root, 'route.json'), routeProfileSha256: '5'.repeat(64), dataRoot: f.dataRoot, managementRoot, drainTimeoutMs: 1000}; await write(gatedPath, gated);
  Object.assign(f.ops, {format: 'tongzhou-backup-operations-v2', maintenanceWindow: {...f.ops.maintenanceWindow, mode: 'active-gated'}, coordinatorPath, coordinatorSha256: hash(await fs.readFile(coordinatorPath)), gatedConfigPath: gatedPath, gatedConfigSha256: hash(await fs.readFile(gatedPath))}); await write(f.opsPath, f.ops); f.conf.operationsConfigSha256 = hash(await fs.readFile(f.opsPath)); await f.saveConfig();
  const core = await read(join(f.jobRoot, 'core-receipt.json')); Object.assign(core, {initialState: 'active', stopCalled: true, startCalled: true, serviceRecovery: 'restored'}); await write(join(f.jobRoot, 'core-receipt.json'), core);
  const gatedJobId = randomUUID(), resultPath = join(managementRoot, `result-${gatedJobId}.json`), result = {format: 'tongzhou-gated-backup-result-v1', action: 'run', jobId: gatedJobId, status: 'complete', configurationIdentity: f.ops.gatedConfigSha256, gateInstanceId: randomUUID(), attemptId: randomUUID(), originalInstanceId: 'synthetic-old-instance', finalInstanceId: 'synthetic-new-instance', gateRecovery: 'reopened', gateState: null, emergencyAttemptId: null, emergencyError: null, error: null, gateError: null, core, receiptSaved: true, lockRetained: false}; await write(resultPath, result); await write(join(managementRoot, `owner-${result.gateInstanceId}.json`), {synthetic: true, ownerToken: 'synthetic-secret-not-read'});
  await write(join(managementRoot, 'identity.json'), {format: 'tongzhou-gated-management-v1', configurationIdentity: f.ops.gatedConfigSha256, serviceConfigurationIdentity: f.cid, serviceSourceIdentity: f.sid, admissionConfigurationIdentity: gated.admissionConfigSha256, routeProfileIdentity: gated.routeProfileSha256, dataRootHash: hash(f.dataRoot)});
  for (const [path, format] of [[join(f.operationsRoot, 'identity.json'), 'tongzhou-backup-operations-identity-v2'], [join(f.jobRoot, 'job.json'), 'tongzhou-backup-job-v2']]) {const r = await read(path); Object.assign(r, {format, configurationIdentity: f.conf.operationsConfigSha256, coordinatorSha256: f.ops.coordinatorSha256, gatedConfigSha256: f.ops.gatedConfigSha256}); await write(path, r);}
  for (const name of ['started.json', 'status.json']) {const path = join(f.jobRoot, name), r = await read(path); Object.assign(r, {format: 'tongzhou-backup-operation-v2', configurationIdentity: f.conf.operationsConfigSha256, gatedJobId: name === 'started.json' ? null : gatedJobId, gatedReceiptSha256: name === 'started.json' ? null : hash(await fs.readFile(resultPath)), gateRecovery: name === 'started.json' ? null : 'reopened'}); if (name === 'status.json') r.coreReceiptSha256 = hash(await fs.readFile(join(f.jobRoot, 'core-receipt.json'))); await write(path, r);}
  return {managementRoot, resultPath};
}
describe.skipIf(process.platform === 'win32')('trusted encrypted outbox preparation (local POSIX; synthetic service observations)', () => {
  it('keeps omitted-schema historical21 usable through real backup, restore and encryption',async()=>{
    const f=await fixture(false,false,21),p=await read(f.ops.profilePath);
    expect(Object.hasOwn(p,'expectedDatabaseSchemaVersion')).toBe(false);
    for(const name of ['backup','verification']){const db=new DatabaseSync(join(f.jobRoot,name,'data/workbench.sqlite'),{readOnly:true});try{expect(db.prepare('PRAGMA user_version').get()).toMatchObject({user_version:21});}finally{db.close();}}
    expect(await f.run()).toMatchObject({status:'ready',binding:{sourceIdentity:f.sid,serviceConfigurationIdentity:f.cid}});
    expect(await coldBackupInputIdentity(f.dataRoot)).toMatch(/^[a-f0-9]{64}$/);
  });
  it('preserves explicit historical22 through independent backup and encryption',async()=>{const f=await fixture(false,false,22);expect(await f.run()).toMatchObject({status:'ready'});expect(await coldBackupInputIdentity(f.dataRoot,22)).toMatch(/^[a-f0-9]{64}$/);});
  it.each([21,22,24])('refuses verification database schema%s under an explicit23 profile before archiving',async schema=>{
    const f=await fixture(),db=new DatabaseSync(join(f.jobRoot,'verification/data/workbench.sqlite'));try{db.exec(`PRAGMA user_version=${schema}`);}finally{db.close();}
    const spy=vi.spyOn(childProcess,'spawn');syncBuiltinESMExports();await expect(f.run()).rejects.toThrow('E_VERIFICATION_DATABASE');expect(spy).not.toHaveBeenCalled();await noItems(f);
  });
  it('rejects a source backup tagged21 under a pinned23 job even when its synthetic manifest hashes agree',async()=>{
    const f=await fixture(),path=join(f.jobRoot,'backup/data/workbench.sqlite'),db=new DatabaseSync(path);try{db.exec('PRAGMA user_version=21');}finally{db.close();}
    const manifestPath=join(f.jobRoot,'backup/manifest.json'),manifest=await read(manifestPath);manifest.files.find((file:any)=>file.path==='data/workbench.sqlite').hash=hash(await fs.readFile(path));await write(manifestPath,manifest);const statusPath=join(f.jobRoot,'status.json'),status=await read(statusPath);status.backupManifestSha256=hash(await fs.readFile(manifestPath));await write(statusPath,status);
    const spy=vi.spyOn(childProcess,'spawn');syncBuiltinESMExports();await expect(f.run()).rejects.toThrow('E_VERIFICATION_DATABASE');expect(spy).not.toHaveBeenCalled();await noItems(f);
  });
  it('encrypts an independently pinned maintenance backup without changing the original backend identity', async () => {
    const f=await fixture(false,true), before=await fs.readFile(f.ops.profilePath), r=await f.run();
    expect(r).toMatchObject({status:'ready',binding:{sourceIdentity:f.sid,serviceConfigurationIdentity:f.cid}});
    await decrypt({source:join(f.outboxRoot,`item-${r.itemId}`,'backup.tzenc'),output:join(f.root,'recipient.tar'),privateKey,expectedBinding:r.binding,expectedEnvelopeSha256:r.envelopeSha256});
    expect(hash(await fs.readFile(join(f.root,'recipient.tar')))).toBe(r.plaintextSha256); expect(await fs.readFile(f.ops.profilePath)).toEqual(before); expect((await f.run()).reused).toBe(true);
  });
  it('rejects a replaced maintenance dependency before starting either archive child', async () => {
    const f=await fixture(false,true), spy=vi.spyOn(childProcess,'spawn');syncBuiltinESMExports(); await fs.appendFile(join(f.maintenanceDirectory!,'node_modules/tsx/dist/loader.mjs'),'// replaced\n');
    await expect(f.run()).rejects.toThrow(/^E_SOURCE_/);expect(spy).not.toHaveBeenCalled();await noItems(f);
  });
  it('refuses to reuse a ready envelope after the declared maintenance source changes', async () => {
    const f=await fixture(false,true);await f.run();await fs.writeFile(join(f.maintenanceDirectory!,'scripts/unlisted.mjs'),'// unreviewed\n',{mode:0o600});
    await expect(f.run()).rejects.toThrow('E_SOURCE_MANIFEST_COVERAGE');
  });
  it('streams two deterministic UTF-8 PAX passes, recipient decrypts, independently restores, and reuses exactly', async () => {
    const f = await fixture(true), sourceHash = await coldBackupInputIdentity(f.dataRoot,23), r = await f.run(), item = join(f.outboxRoot, `item-${r.itemId}`), encrypted = join(item, 'backup.tzenc'), archive = join(f.root, 'decrypted.tar');
    expect(r).toMatchObject({status: 'ready', reused: false, delivery: 'not-configured', archiveChildExits: [{exitCode: 0, signal: null, spawnError: false}, {exitCode: 0, signal: null, spawnError: false}]}); expect((await fs.readdir(item)).sort()).toEqual(['backup.tzenc', 'intent.json', 'ready.json']);
    await decrypt({source: encrypted, output: archive, privateKey, expectedBinding: r.binding, expectedEnvelopeSha256: r.envelopeSha256});
    const unpacked = join(f.root, 'unpacked'); await fs.mkdir(unpacked, {mode: 0o700});
    const inspected = spawnSync('/usr/bin/python3', ['-I', '-c', 'import json,sys,tarfile\nwith tarfile.open(sys.argv[1],encoding="utf-8") as t:\n m=t.getmembers()\n assert all(x.isfile() and x.uid==0 and x.gid==0 and x.mode==384 and x.mtime==0 and not x.uname and not x.gname for x in m)\n assert all(not x.name.startswith("/") and ".." not in x.name.split("/") for x in m)\n t.extractall(sys.argv[2])\n print(json.dumps({"names":[x.name for x in m],"pax":[x.pax_headers for x in m]}))', archive, unpacked], {encoding: 'utf8', env: {PATH: '/usr/bin:/bin'}}); expect(inspected.status).toBe(0); const facts = JSON.parse(inspected.stdout);
    const manifest = await read(join(f.jobRoot, 'backup/manifest.json')); expect(facts.names).toEqual(['manifest.json', ...manifest.files.map((x: any) => x.path).sort()]); expect(facts.names).toContain(f.importedPath); expect(f.importedPath.split('/').slice(2).join('/').length).toBe(400); expect(facts.pax.some((p: any) => p.path === f.importedPath)).toBe(true);
    // Python extraction is a test-only plaintext recipient operation. Harden
    // its directories to the existing backup tool's private input contract.
    const secure = async (p: string) => {const s = await fs.lstat(p); await fs.chmod(p, s.isDirectory() ? 0o700 : 0o600); if (s.isDirectory()) for (const n of await fs.readdir(p)) await secure(join(p, n));}; await secure(unpacked);
    const restored = join(f.root, 'recipient-restored'); await restore(unpacked, restored); expect(await fs.readFile(join(restored, f.importedPath), 'utf8')).toBe('非空合成文稿\n中文与空格保持。'); expect(await coldBackupInputIdentity(f.dataRoot,23)).toBe(sourceHash);
    const original = await fs.readFile(encrypted), again = await f.run(); expect(again.reused).toBe(true); expect(again.envelopeSha256).toBe(r.envelopeSha256); expect(await fs.readFile(encrypted)).toEqual(original); for (const n of await fs.readdir(item)) {const s = await fs.stat(join(item, n)); expect(s.mode & 0o777).toBe(0o600); expect(s.nlink).toBe(1);}
  }, 20000);
  it('accepts strictly pinned synthetic v2 historical receipt without executing coordinator code', async () => {const f = await fixture(); await makeSyntheticV2(f); expect(await f.run()).toMatchObject({status: 'ready', delivery: 'not-configured'});});
  it.each(['tuple', 'core-hash', 'core-field', 'started', 'status', 'verification', 'manifest', 'scope'] as const)('rejects altered %s before producing an item', async condition => {
    const f = await fixture();
    if (condition === 'tuple') {f.conf.expectedSourceIdentity = '0'.repeat(64); await f.saveConfig();}
    if (condition === 'core-hash') await fs.appendFile(join(f.jobRoot, 'core-receipt.json'), '\n');
    if (condition === 'core-field') {const p = join(f.jobRoot, 'core-receipt.json'), c = await read(p); c.backupCompleted = false; await write(p, c); const s = await read(join(f.jobRoot, 'status.json')); s.coreReceiptSha256 = hash(await fs.readFile(p)); await write(join(f.jobRoot, 'status.json'), s);}
    if (condition === 'started' || condition === 'status') {const p = join(f.jobRoot, condition + '.json'), r = await read(p); r.sourceIdentity = '0'.repeat(64); await write(p, r);}
    if (condition === 'verification') await fs.appendFile(join(f.jobRoot, 'verification', f.importedPath), 'changed');
    if (condition === 'manifest') await fs.appendFile(join(f.jobRoot, 'backup/manifest.json'), '\n');
    if (condition === 'scope') await fs.writeFile(join(f.jobRoot, 'backup', 'secret.key'), 'do not archive', {mode: 0o600});
    await expect(f.run()).rejects.toBeTruthy(); await noItems(f);
  });
  it.each(['lock', 'alert', 'gated-lock', 'gated-core', 'gated-unknown'] as const)('refuses %s persistent uncertainty', async condition => {
    const f = await fixture(); if (condition === 'lock') await fs.writeFile(join(f.operationsRoot, '.run.lock'), '{}', {mode: 0o600});
    if (condition === 'alert') {const alerts = join(f.operationsRoot, 'alerts'); await fs.mkdir(alerts, {mode: 0o700}); await write(join(alerts, `alert-${randomUUID()}.json`), {format: 'tongzhou-backup-alert-v1', at: new Date().toISOString(), jobId: f.jobId, configurationIdentity: f.conf.operationsConfigSha256, error: 'E_SYNTHETIC_FAILURE', coreError: null, statusSaved: false, lockRetained: false});}
    if (condition.startsWith('gated-')) {const g = await makeSyntheticV2(f); if (condition === 'gated-lock') await fs.writeFile(join(g.managementRoot, '.gated-backup.lock'), '{}', {mode: 0o600}); if (condition === 'gated-unknown') await fs.writeFile(join(g.managementRoot, 'unknown.json'), '{}', {mode: 0o600}); if (condition === 'gated-core') {const r = await read(g.resultPath); r.core.jobId = randomUUID(); await write(g.resultPath, r); const s = await read(join(f.jobRoot, 'status.json')); s.gatedReceiptSha256 = hash(await fs.readFile(g.resultPath)); await write(join(f.jobRoot, 'status.json'), s);}}
    await expect(f.run()).rejects.toBeTruthy(); await noItems(f);
  });
  it.each(['link', 'hardlink', 'permissions', 'overlap', 'private-key', 'unknown-option', 'helper-hash'] as const)('refuses %s input boundaries without changing backup', async condition => {
    const f = await fixture(), old = await fs.readFile(join(f.jobRoot, 'backup/manifest.json'));
    if (condition === 'link') {const p = join(f.jobRoot, 'backup', f.importedPath); await fs.rename(p, p + '.old'); await fs.symlink(p + '.old', p);}
    if (condition === 'hardlink') await fs.link(join(f.jobRoot, 'backup', f.importedPath), join(f.root, 'extra-link'));
    if (condition === 'permissions') await fs.chmod(f.outboxRoot, 0o750);
    if (condition === 'overlap') {f.conf.outboxRoot = f.backupsRoot; await f.saveConfig();}
    if (condition === 'private-key') {await fs.writeFile(f.recipientPath, privateKey); f.conf.recipientPublicKeySha256 = hash(privateKey); await f.saveConfig();}
    if (condition === 'unknown-option') {f.conf.command = '/bin/sh'; await f.saveConfig();}
    if (condition === 'helper-hash') {f.conf.archiveHelperSha256 = '0'.repeat(64); await f.saveConfig();}
    await expect(f.run()).rejects.toBeTruthy(); expect(await fs.readFile(join(f.jobRoot, 'backup/manifest.json'))).toEqual(old);
  });
  it('counts unknown stored objects and rejects insufficient reserve or disk without reading their bodies', async () => {
    const f = await fixture(), unknown = join(f.outboxRoot, 'unknown-retained.bin'); await fs.writeFile(unknown, Buffer.alloc(8192), {mode: 0o600}); f.conf.maxStoredBytes = f.conf.maxJobBytes; await f.saveConfig(); const open = vi.spyOn(fs, 'open'); await expect(f.run()).rejects.toMatchObject({code: 'E_STORAGE_BUDGET'}); expect(open.mock.calls.some(([p]) => p === unknown)).toBe(false); expect(await fs.readdir(f.outboxRoot)).toEqual(['unknown-retained.bin']);
    f.conf.maxStoredBytes *= 2; f.conf.minFreeBytes = 8_000_000_000_000_000; await f.saveConfig(); await expect(f.run()).rejects.toMatchObject({code: 'E_DISK_SPACE'}); expect(await fs.readdir(f.outboxRoot)).toEqual(['unknown-retained.bin']);
  });
  it('settles the actual Python child on cancellation, retains intent, and refuses automatic re-encryption', async () => {
    const f = await fixture(), controller = new AbortController(), spawn = childProcess.spawn; let child: ReturnType<typeof spawn> | undefined, kills = 0;
    vi.spyOn(childProcess, 'spawn').mockImplementation(((...args: Parameters<typeof spawn>) => {child = spawn(...args); const kill = child.kill.bind(child); child.kill = signal => {kills++; return kill(signal);}; child.stdout!.once('data', () => controller.abort()); return child;}) as typeof spawn); syncBuiltinESMExports();
    await expect(f.run(controller.signal)).rejects.toMatchObject({code: 'E_CANCELLED'}); expect(child).toBeDefined(); expect(child!.exitCode !== null || child!.signalCode !== null).toBe(true); expect(kills).toBeLessThanOrEqual(1); const names = await fs.readdir(f.outboxRoot); expect(names).toHaveLength(1); expect(await fs.readdir(join(f.outboxRoot, names[0]))).toEqual(['intent.json']); await expect(f.run()).rejects.toMatchObject({code: 'E_OUTBOX_INCOMPLETE'});
  });
  it('rechecks receipt and file identities after an actual archive child and preserves changed source', async () => {
    const f = await fixture(), spawn = childProcess.spawn; let child: ReturnType<typeof spawn> | undefined;
    vi.spyOn(childProcess, 'spawn').mockImplementation(((...args: Parameters<typeof spawn>) => {child = spawn(...args); child.stdout!.once('data', () => writeFileSync(join(f.jobRoot, 'backup', f.importedPath), 'changed during actual stream')); return child;}) as typeof spawn); syncBuiltinESMExports();
    await expect(f.run()).rejects.toBeTruthy(); expect(child!.exitCode !== null || child!.signalCode !== null).toBe(true); const names = await fs.readdir(f.outboxRoot); expect(names).toHaveLength(1); expect(await fs.readdir(join(f.outboxRoot, names[0]))).toEqual(['intent.json']); expect(await fs.readFile(join(f.jobRoot, 'backup', f.importedPath), 'utf8')).toBe('changed during actual stream');
  });
  it.each(['ciphertext', 'ready', 'unknown', 'missing-ready'] as const)('preserves damaged/unfinished existing %s and refuses reuse', async condition => {
    const f = await fixture(), r = await f.run(), item = join(f.outboxRoot, `item-${r.itemId}`), output = join(item, 'backup.tzenc');
    if (condition === 'ciphertext') {const b = await fs.readFile(output); b[b.length - 1] ^= 1; await fs.writeFile(output, b);}
    if (condition === 'ready') {const p = join(item, 'ready.json'), s = await read(p); s.binding.jobId = randomUUID(); await write(p, s);}
    if (condition === 'unknown') await fs.writeFile(join(item, 'unknown'), 'retain', {mode: 0o600}); if (condition === 'missing-ready') await fs.unlink(join(item, 'ready.json'));
    const original = await fs.readFile(output); await expect(f.run()).rejects.toBeTruthy(); expect(await fs.readFile(output)).toEqual(original);
  });
  it('pins item directory through ciphertext completion and refuses a foreign replacement before ready', async () => {
    const f = await fixture(), statfs = fs.statfs.bind(fs); let calls = 0, displaced = '', replacement = '';
    vi.spyOn(fs, 'statfs').mockImplementation((async (...args: Parameters<typeof fs.statfs>) => {const result = await statfs(...args); if (++calls === 3) {const n = (await fs.readdir(f.outboxRoot))[0]; replacement = join(f.outboxRoot, n); displaced = join(f.root, 'preserved-original-item'); renameSync(replacement, displaced); mkdirSync(replacement, {mode: 0o700}); writeFileSync(join(replacement, 'foreign.txt'), 'foreign preserved', {mode: 0o600});} return result;}) as typeof fs.statfs);
    await expect(f.run()).rejects.toMatchObject({code: 'E_ITEM_CHANGED'}); expect(await fs.readdir(replacement)).toEqual(['foreign.txt']); expect((await fs.readdir(displaced)).sort()).toEqual(['backup.tzenc', 'intent.json']); expect(await fs.readFile(join(replacement, 'foreign.txt'), 'utf8')).toBe('foreign preserved');
  });
  it('withdraws ready when its FD actually closes before reporting an error and refuses later reuse', async () => {
    const f = await fixture(), open = fs.open.bind(fs); let failed = false;
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {const h = await open(...args); if (String(args[0]).includes('/.publication-')) {const close = h.close.bind(h); h.close = async () => {const b = await h.readFile(); await close(); if (!failed && b.toString('utf8').includes('tongzhou-encrypted-backup-outbox-ready-v1')) {failed = true; throw Object.assign(new Error('synthetic close after actual close'), {code: 'EIO'});}};} return h;});
    await expect(f.run()).rejects.toMatchObject({code: 'E_PUBLICATION'}); expect(failed).toBe(true); const item = join(f.outboxRoot, (await fs.readdir(f.outboxRoot))[0]); expect(await read(join(item, 'ready.json'))).toMatchObject({status: 'failed', format: 'tongzhou-backup-evidence-uncommitted-v1'}); const original = await fs.readFile(join(item, 'backup.tzenc')); await expect(f.run()).rejects.toBeTruthy(); expect(await fs.readFile(join(item, 'backup.tzenc'))).toEqual(original);
  });
  it('public CLI never accepts the test owner seam, arbitrary executables, extra options or a missing job ID', async () => {
    for (const args of [['prepare', '--config', '/root/outbox.json'], ['prepare', '--config', '/root/outbox.json', '--config-owner-uid', String(uid)], ['prepare', '--config', '/root/outbox.json', '--job-id', randomUUID(), '--python', '/bin/sh']]) {const emit = vi.fn(); expect(await encryptedOutboxCli(args, emit)).toBe(1); expect(emit.mock.calls[0][0]).toMatchObject({status: 'failed', error: 'E_CLI', delivery: 'not-configured'});}
  });
});

async function lifecycleFixture() {
  const f=await fixture(false,false,23,true),registry=join(f.root,'registry'),state=join(f.root,'pipeline'),deliveryRoot=join(f.root,'delivery');
  for(const p of [registry,state,deliveryRoot])await fs.mkdir(p,{mode:0o700});await fs.chmod(deliveryRoot,0o2750);
  const ed=generateKeyPairSync('ed25519'),signerPublicKey=String(ed.publicKey.export({format:'pem',type:'spki'})),signerSpkiSha256=hash(ed.publicKey.export({format:'der',type:'spki'}));
  const life={format:'tongzhou-cloud-backup-lifecycle-v1',registryRoot:registry,maxSourceBytes:4*1024**2,deletionEnabled:true,pipelineRoot:state,pipelineConfigPath:join(f.root,'pipeline.json')};f.conf.cloudLifecycle=life;await f.saveConfig();
  const policy={format:'tongzhou-backup-candidate-policy-v1',role:'cloud',copyRoot:deliveryRoot,registryRoot:registry,capacityRoots:{original:f.dataRoot,'working-backup':f.backupsRoot,recovery:f.backupsRoot,outbox:f.outboxRoot,delivery:deliveryRoot},maxSourceBytes:life.maxSourceBytes,maxCipherBytes:f.conf.maxJobBytes,maxStoredBytes:128*1024**2,minimumFreeBytes:2*1024**3,recipientSpkiSha256:f.conf.recipientSpkiSha256,signerPublicKey,signerSpkiSha256,deletionEnabled:true,cloudLifecycle:life};
  const scripts=join(f.workingDirectory,'scripts'),loader=join(f.workingDirectory,'node_modules/tsx/dist/loader.mjs');await fs.mkdir(scripts,{recursive:true,mode:0o700});await fs.mkdir(dirname(loader),{recursive:true,mode:0o700});
  for(const p of [loader,join(scripts,'cloud-backup-operations.ts'),join(scripts,'cloud-backup-outbox.mjs'),join(scripts,'cloud-backup-delivery.mjs')])await fs.writeFile(p,'// synthetic stage boundary, not executed\n',{mode:0o600});
  const fileRef=async(path:string)=>({path,sha256:hash(await fs.readFile(path))});
  const operations={entryPath:join(scripts,'cloud-backup-operations.ts'),entrySha256:hash(await fs.readFile(join(scripts,'cloud-backup-operations.ts'))),configPath:f.opsPath,configSha256:hash(await fs.readFile(f.opsPath)),loaderPath:loader,loaderSha256:hash(await fs.readFile(loader))};
  const outbox={entryPath:join(scripts,'cloud-backup-outbox.mjs'),entrySha256:hash(await fs.readFile(join(scripts,'cloud-backup-outbox.mjs'))),configPath:f.configPath,configSha256:hash(await fs.readFile(f.configPath))};
  const deliveryConfig={format:'tongzhou-encrypted-backup-delivery-v1',sourceOutboxRoot:f.outboxRoot,deliveryRoot,publisherUid:uid,deliveryGid:process.getgid!(),expectedOutboxConfigSha256:outbox.configSha256,expectedOperationsConfigSha256:operations.configSha256,expectedSourceIdentity:f.sid,expectedServiceConfigurationIdentity:f.cid,recipientSpkiSha256:f.conf.recipientSpkiSha256,maxItemBytes:f.conf.maxJobBytes,maxStoredBytes:128*1024**2,minFreeBytes:2*1024**3},deliveryPath=join(f.root,'delivery.json');await write(deliveryPath,deliveryConfig);
  const delivery={entryPath:join(scripts,'cloud-backup-delivery.mjs'),entrySha256:hash(await fs.readFile(join(scripts,'cloud-backup-delivery.mjs'))),configPath:deliveryPath,configSha256:hash(await fs.readFile(deliveryPath)),configurationIdentity:hash(JSON.stringify(deliveryConfig))};
  const config={format:'tongzhou-backup-pipeline-v1',stateRoot:state,publisherUid:uid,sourceIdentity:f.sid,serviceConfigurationIdentity:f.cid,recipientSpkiSha256:f.conf.recipientSpkiSha256,deadlineMs:60000,pipelineSha256:hash(await fs.readFile(resolve('scripts/cloud-backup-pipeline.mjs'))),node:{path:process.execPath,sha256:await nodePin()},operations,outbox,delivery,dependencies:[await fileRef(resolve('scripts/cloud-backup-lifecycle.mjs'))],candidatePolicy:policy};await write(life.pipelineConfigPath,config);
  const stageReport=(value:any,exitCode=0)=>({closed:true,pid:2468,exitCode,signal:null,spawnError:false,outputError:null,stdoutBytes:100,stderrBytes:0,stderrSha256:hash(''),outputSha256:hash(JSON.stringify(value)),value});let failDelivery=false,loseOutboxReply=false,loseDeliveryReply=false,backups=0,currentJob=f.job;
  const bindings={synthetic:true,runStage:async(_c:any,_ctx:any,stage:string,argument:string,_signal:AbortSignal,scope:any)=>{
    if(stage==='backup'){backups++;return stageReport(currentJob);}
    if(stage==='outbox'){const ready=await prepare(f.configPath,{jobId:argument,configOwnerUid:uid,pipelineAttempt:scope.pipelineAttempt}),r=stageReport(ready);if(loseOutboxReply){loseOutboxReply=false;return {...r,value:null,outputError:'E_PIPELINE_OUTPUT'};}return r;}
    if(failDelivery){failDelivery=false;return stageReport({format:'tongzhou-encrypted-backup-delivery-error-v1',status:'failed',error:'E_SYNTHETIC_DELIVERY',delivery:'not-exported'},1);}
    const r=stageReport({...await deliveries.exportEncryptedBackupDelivery(deliveryConfig,{itemId:argument}),configurationAuthority:'root-owned-fixed-file'});if(loseDeliveryReply){loseDeliveryReply=false;return {...r,value:null,outputError:'E_PIPELINE_OUTPUT'};}return r;
  }};
  return {...f,policy,life,config,registry,deliveryRoot,signerPublicKey,signerSpkiSha256,signPrivate:Buffer.from(ed.privateKey.export({format:'pem',type:'pkcs8'})),bindings,backups:()=>backups,nextJob:async()=>{currentJob=await f.newJob();expect(currentJob.status).toBe('complete');return currentJob;},failNextDelivery:()=>{failDelivery=true;},loseNextOutboxReply:()=>{loseOutboxReply=true;},loseNextDeliveryReply:()=>{loseDeliveryReply=true;},runPipeline:(resumeAttemptId?:string)=>pipeline.runBackupPipeline(config,{bindings,resumeAttemptId})};
}
describe.skipIf(process.platform==='win32')('opt-in cloud backup lifecycle, actual files/crypto and synthetic service boundary',()=>{
  it.each(['operations','outbox','delivery'] as const)('never reports ready below the fixed %s 4GiB minimum, or starts a child with only 3GiB free',async stage=>{
    const f=await lifecycleFixture(),GiB=1024**3,ops=await read(f.opsPath),out=await read(f.configPath),delivery=await read(f.config.delivery.configPath);
    if(stage==='operations')ops.budget.minimumFreeBytes=4*GiB;else if(stage==='outbox')out.minFreeBytes=4*GiB;else delivery.minFreeBytes=4*GiB;
    await write(f.opsPath,ops);f.config.operations.configSha256=hash(await fs.readFile(f.opsPath));out.operationsConfigSha256=f.config.operations.configSha256;await write(f.configPath,out);f.config.outbox.configSha256=hash(await fs.readFile(f.configPath));delivery.expectedOperationsConfigSha256=f.config.operations.configSha256;delivery.expectedOutboxConfigSha256=f.config.outbox.configSha256;await write(f.config.delivery.configPath,delivery);f.config.delivery.configSha256=hash(await fs.readFile(f.config.delivery.configPath));f.config.delivery.configurationIdentity=hash(JSON.stringify(delivery));await write(f.life.pipelineConfigPath,f.config);
    await expect(pipeline.inspectBackupPipeline(f.config,{bindings:f.bindings})).rejects.toMatchObject({code:'E_PIPELINE_LIFECYCLE_MINIMUM'});await expect(f.runPipeline()).rejects.toMatchObject({code:'E_PIPELINE_LIFECYCLE_MINIMUM'});expect(f.backups()).toBe(0);await expect(fs.lstat(join(f.life.pipelineRoot,'.pipeline.lock'))).rejects.toMatchObject({code:'ENOENT'});
    f.policy.minimumFreeBytes=4*GiB;await write(f.life.pipelineConfigPath,f.config);const statfs=fs.statfs.bind(fs);vi.spyOn(fs,'statfs').mockImplementation(async(path,options)=>({...await statfs(path,options as any),bsize:1n,bavail:3n*BigInt(GiB)} as any));
    const checked=await pipeline.inspectBackupPipeline(f.config,{bindings:f.bindings});expect(checked.capacity).toMatchObject({ready:false,phaseCapacity:{ready:false,minimumFreeBytes:String(4*GiB)}});expect(pipeline.backupPipelineCheckExitCode(checked)).toBe(1);expect(await f.runPipeline()).toMatchObject({status:'failed',error:'E_PIPELINE_CAPACITY_DISK',childStages:[],backupJobId:null});expect(f.backups()).toBe(0);
  });
  it('reserves only additional bytes on the actual same filesystem and re-observes every live phase without future cleanup credit',async()=>{
    const f=await lifecycleFixture(),GiB=1024**3,S=5*GiB,C=S+64*1024**2,policy={...f.policy,maxSourceBytes:S,maxCipherBytes:C,maxStoredBytes:3*C,cloudLifecycle:{...f.life,maxSourceBytes:S}};
    await write(f.life.pipelineConfigPath,{...f.config,candidatePolicy:policy});
    let available=20n*BigInt(GiB);const statfs=vi.spyOn(fs,'statfs').mockImplementation(async()=>({bsize:1n,bavail:available} as any));
    const pre=await lifecycle.inspectCloudLifecycleCapacity(policy);expect(pre).toMatchObject({ready:true,existingBytesAlreadyIncluded:true,futureCleanupCreditedAsCurrentFree:false,minimumFreeBytes:String(2*GiB)});expect(pre.additionalPeakBytes).toBe(String(S+2*C+16*1024**2+8*65536+16*262144+2*(2*65536+8*4096)));expect(statfs).toHaveBeenCalledTimes(6);
    available=1n;expect(await lifecycle.inspectCloudLifecycleCapacity(policy,{phase:'outbox'})).toMatchObject({ready:false,availableBytes:'1',additionalPeakBytes:String(C+8*65536+16*262144+2*65536+8*4096)});expect(statfs).toHaveBeenCalledTimes(12);
    available=10n*BigInt(GiB);expect(await lifecycle.inspectCloudLifecycleCapacity(policy,{phase:'delivery'})).toMatchObject({ready:true,availableBytes:String(available)});expect(statfs).toHaveBeenCalledTimes(18);
    await expect(lifecycle.inspectCloudLifecycleCapacity({...policy,cloudLifecycle:{...policy.cloudLifecycle,pipelineRoot:join(f.root,'unrelated')}})).rejects.toBeTruthy();
  });
  it('keeps the sole confirmed cipher and one pending item, rotating only after a second matching Mac signature',async()=>{
    const f=await lifecycleFixture();
    // These two signatures model the already-tested Mac verifier boundary;
    // the separate TLS test below performs the actual authenticated restore.
    const receiptFor=async(itemId:string)=>{const path=join(f.deliveryRoot,'item-'+itemId,'delivery.json'),d=await read(path),at=new Date().toISOString(),payload={format:confirmations.RECEIPT_PURPOSE,jobId:d.binding.jobId,itemId,cipherSha256:d.envelopeSha256,recipientSpkiSha256:d.recipientSpkiSha256,descriptorSha256:hash(await fs.readFile(path)),backupManifestSha256:d.binding.backupManifestSha256,plaintextSha256:d.plaintextSha256,receivedAt:at,verifiedAt:at,verifiedFiles:2,restoreExitCode:0,gcmAuthenticated:true,restored:true,signerSpkiSha256:f.signerSpkiSha256},bytes=Buffer.concat([Buffer.from(confirmations.RECEIPT_PURPOSE+'\n'),confirmations.encode(payload)]);return {receiptId:hash(bytes),payload,signature:sign(null,bytes,f.signPrivate).toString('base64')};};
    const a=await f.runPipeline(),ar=await receiptFor(a.itemId);await policies.confirmRegisteredBackupCopy(f.policy,{receipt:ar});expect(await policies.inspectBackupCandidatePolicy(f.policy)).toMatchObject({confirmed:1,pending:0});
    const next=await f.nextJob(),b=await f.runPipeline();expect(b.status).toBe('complete');expect(b.backupJobId).toBe(next.jobId);expect(await policies.inspectBackupCandidatePolicy(f.policy)).toMatchObject({ready:false,confirmed:1,pending:1});expect((await fs.stat(join(f.deliveryRoot,'item-'+a.itemId,'backup.tzenc'))).isFile()).toBe(true);expect((await f.runPipeline()).status).toBe('failed');expect(f.backups()).toBe(2);
    const br=await receiptFor(b.itemId);await expect(policies.confirmRegisteredBackupCopy(f.policy,{receipt:{...br,payload:{...br.payload,cipherSha256:'0'.repeat(64)}}})).rejects.toBeTruthy();expect((await fs.stat(join(f.deliveryRoot,'item-'+a.itemId,'backup.tzenc'))).isFile()).toBe(true);
    await policies.confirmRegisteredBackupCopy(f.policy,{receipt:br});expect(await policies.inspectBackupCandidatePolicy(f.policy)).toMatchObject({ready:true,confirmed:1,pending:0});await expect(fs.lstat(join(f.deliveryRoot,'item-'+a.itemId))).rejects.toMatchObject({code:'ENOENT'});expect((await fs.stat(join(f.deliveryRoot,'item-'+b.itemId,'backup.tzenc'))).isFile()).toBe(true);
  });
  it('rejects changed cleanup evidence and a replaced filesystem root before trusting a missing verification tree',async()=>{
    const f=await lifecycleFixture(),r=await f.runPipeline(),path=join(f.registry,'lifecycle-verification-receipt-'+r.itemId+'.json'),bytes=await fs.readFile(path),receipt=JSON.parse(bytes.toString());receipt.backup.files[0].sha256='0'.repeat(64);await write(path,receipt);
    await expect(prepare(f.configPath,{jobId:f.jobId,configOwnerUid:uid,pipelineAttempt:'attempt-'+r.attemptId})).rejects.toMatchObject({code:'E_LIFECYCLE_RECEIPT'});expect((await fs.stat(join(f.jobRoot,'backup/data/workbench.sqlite'))).isFile()).toBe(true);
    await fs.writeFile(path,bytes,{mode:0o600});await fs.rename(f.dataRoot,f.dataRoot+'-original');await fs.mkdir(f.dataRoot,{mode:0o700});
    await expect(prepare(f.configPath,{jobId:f.jobId,configOwnerUid:uid,pipelineAttempt:'attempt-'+r.attemptId})).rejects.toBeTruthy();expect((await fs.stat(join(f.dataRoot+'-original',f.importedPath))).isFile()).toBe(true);expect((await fs.stat(join(f.deliveryRoot,'item-'+r.itemId,'backup.tzenc'))).isFile()).toBe(true);
  });
  it('keeps an unknown child locked even when a completed ciphertext and cleanup proof exist',async()=>{
    const f=await lifecycleFixture();f.loseNextOutboxReply();const lost=await f.runPipeline(),path=join(f.life.pipelineRoot,'attempt-'+lost.attemptId,'outbox.closed.json'),closed=await read(path);closed.closed=false;await write(path,closed);
    await expect(f.runPipeline(lost.attemptId)).rejects.toMatchObject({code:'E_PIPELINE_CHILD_UNKNOWN'});expect(f.backups()).toBe(1);expect((await fs.stat(join(f.life.pipelineRoot,'.pipeline.lock'))).isFile()).toBe(true);expect((await fs.stat(join(f.jobRoot,'backup/data/workbench.sqlite'))).isFile()).toBe(true);
  });
  it.each(['outbox','delivery'] as const)('reconciles a lost %s reply only on explicit same-attempt resume with closed children and exact cleanup evidence',async stage=>{
    const f=await lifecycleFixture();if(stage==='outbox')f.loseNextOutboxReply();else f.loseNextDeliveryReply();const lost=await f.runPipeline();expect(lost).toMatchObject({status:'failed',unknown:true,publicationPending:true,lockRetained:true});if(stage==='outbox')expect(lost.itemId).toBe(null);else expect(lost.itemId).toMatch(/^[a-f0-9]{64}$/);expect(f.backups()).toBe(1);await expect(f.runPipeline()).rejects.toMatchObject({code:'E_PIPELINE_BUSY'});
    const resumed=await f.runPipeline(lost.attemptId);expect(resumed).toMatchObject({status:'complete',unknown:false,lockRetained:false,resumedFrom:lost.attemptId,backupJobId:f.jobId});expect(f.backups()).toBe(1);expect(await read(join(f.life.pipelineRoot,'attempt-'+lost.attemptId,'result.json'))).toMatchObject({unknown:true});
  });
  it('loads the actual opt-in service config, authenticates a real restore and confirms over TLS before releasing backup/outbox',async()=>{
    const f=await lifecycleFixture(),result=await f.runPipeline();expect(result.status).toBe('complete');const itemId=result.itemId,cloud=join(f.deliveryRoot,'item-'+itemId),descriptor=await read(join(cloud,'delivery.json'));
    for(const name of ['mac','mac-work','mac-receipts','keys','server-receipts','acks'])await fs.mkdir(join(f.root,name),{mode:0o700});const local=join(f.root,'mac','item-'+itemId);await fs.mkdir(local,{mode:0o700});
    await fs.copyFile(join(cloud,'backup.tzenc'),join(local,'backup.tzenc'));await fs.chmod(join(local,'backup.tzenc'),0o600);await fs.copyFile(join(cloud,'delivery.json'),join(local,'delivery.json'));await fs.chmod(join(local,'delivery.json'),0o600);
    await write(join(local,'receipt.pending.json'),{itemId,descriptorSha256:hash(await fs.readFile(join(local,'delivery.json'))),envelopeBytes:descriptor.envelopeBytes,envelopeSha256:descriptor.envelopeSha256,confirmation:'pending-local',remoteAcknowledged:false,gcmAuthenticated:false,durable:true});
    const decrypt=join(f.root,'keys/decrypt.pem'),sign=join(f.root,'keys/sign.pem');await fs.writeFile(decrypt,privateKey,{mode:0o600});await fs.writeFile(sign,f.signPrivate,{mode:0o600});
    const pin=async(path:string)=>{const h=createHash('sha256');for await(const b of createReadStream(path))h.update(b);return {path,sha256:h.digest('hex')};};
    const verification={format:'tongzhou-backup-local-verification-v1',expectedDatabaseSchemaVersion:23,receivedRoot:join(f.root,'mac'),workRoot:join(f.root,'mac-work'),receiptsRoot:join(f.root,'mac-receipts'),decryptionKeyFile:decrypt,signingKeyFile:sign,recipientSpkiSha256:f.conf.recipientSpkiSha256,signerSpkiSha256:f.signerSpkiSha256,maxBytes:32*1024**2,minimumFreeBytes:1024**2,python:await pin('/usr/bin/python3'),extractor:await pin(resolve('scripts/cloud-backup-restore-archive.py')),node:{path:process.execPath,sha256:await nodePin()},restore:await pin(resolve('scripts/backup.ts')),loader:await pin(resolve('node_modules/tsx/dist/loader.mjs'))};
    const receipt=await confirmations.authenticateAndRestoreBackup(verification,{itemId});expect(receipt.payload).toMatchObject({gcmAuthenticated:true,restored:true,restoreExitCode:0});expect((await fs.stat(join(f.jobRoot,'backup/data/workbench.sqlite'))).isFile()).toBe(true);expect((await fs.stat(join(f.outboxRoot,'item-'+itemId,'backup.tzenc'))).isFile()).toBe(true);
    const configPath=join(f.root,'receipt-service.json');await write(configPath,{format:'tongzhou-backup-receipt-service-v1',ownerId:'synthetic-owner',receiptsRoot:join(f.root,'server-receipts'),policy:f.policy});const service=await loadBackupReceiptService(configPath);
    const keyPath=join(f.root,'keys/tls.pem'),certPath=join(f.root,'keys/tls.crt'),cnf=join(f.root,'keys/tls.cnf');await fs.writeFile(cnf,'[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=127.0.0.1\n[ext]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\n',{mode:0o600});const tls=spawnSync('/usr/bin/openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-config',cnf,'-keyout',keyPath,'-out',certPath]);expect(tls.status).toBe(0);await fs.chmod(keyPath,0o600);await fs.chmod(certPath,0o600);
    const app=Fastify({https:{key:await fs.readFile(keyPath),cert:await fs.readFile(certPath)}}),hosts=new Set<string>(),routeErrors:string[]=[];let dropFirstReply=true;app.addHook('onError',async(_request,_reply,error)=>{routeErrors.push((error as any).code??error.message);});app.addHook('onSend',async(request,reply,payload)=>{if(dropFirstReply&&request.method==='POST'&&reply.statusCode===200){dropFirstReply=false;reply.hijack();reply.raw.destroy();}return payload;});await registerBackupReceiptRoutes(app,service,{hosts,origins:new Set(),authorize:service.authorizeSignedConfirm});await app.listen({host:'127.0.0.1',port:0});const port=(app.server.address() as any).port;hosts.add('127.0.0.1:'+port);
    const sender={format:'tongzhou-backup-signed-confirmation-https-v1',baseUrl:'https://127.0.0.1:'+port,acksRoot:join(f.root,'acks'),signerPublicKey:f.signerPublicKey,signerSpkiSha256:f.signerSpkiSha256,timeoutMs:5000,caFile:certPath,caSha256:hash(await fs.readFile(certPath))};
    try{await expect(confirmations.sendBackupReceipt(sender,{receipt})).rejects.toBeTruthy();expect(dropFirstReply).toBe(false);try{expect(await confirmations.sendBackupReceipt(sender,{receipt})).toMatchObject({remoteAcknowledged:true});expect(await confirmations.sendBackupReceipt(sender,{receipt})).toMatchObject({remoteAcknowledged:true,reused:true});}catch(error){expect(routeErrors).toEqual([]);throw error;}}finally{await app.close();}
    await expect(fs.lstat(join(f.jobRoot,'backup'))).rejects.toMatchObject({code:'ENOENT'});await expect(fs.lstat(join(f.outboxRoot,'item-'+itemId))).rejects.toMatchObject({code:'ENOENT'});expect((await fs.stat(join(cloud,'backup.tzenc'))).isFile()).toBe(true);expect((await fs.stat(join(local,'backup.tzenc'))).isFile()).toBe(true);expect(await policies.inspectBackupCandidatePolicy(f.policy)).toMatchObject({ready:true,confirmed:1,pending:0});
  });
  it('integrates backup/outbox/recovery cleanup/delivery and resumes publication without another backup',async()=>{
    const f=await lifecycleFixture(),source=await fs.readFile(join(f.dataRoot,f.importedPath));f.failNextDelivery();const first=await f.runPipeline();expect(first).toMatchObject({status:'failed',error:'E_SYNTHETIC_DELIVERY',publicationPending:true,unknown:false,lockRetained:false});
    await expect(fs.lstat(join(f.jobRoot,'verification'))).rejects.toMatchObject({code:'ENOENT'});expect((await fs.stat(join(f.jobRoot,'backup/data/workbench.sqlite'))).isFile()).toBe(true);expect(f.backups()).toBe(1);
    const restored=await f.runPipeline(first.attemptId);expect(restored).toMatchObject({status:'complete',backupJobId:f.jobId,resumedFrom:first.attemptId,lockRetained:false});expect(f.backups()).toBe(1);expect((await fs.stat(join(f.deliveryRoot,'item-'+restored.itemId,'backup.tzenc'))).isFile()).toBe(true);expect(await fs.readFile(join(f.dataRoot,f.importedPath))).toEqual(source);
    expect(await policies.inspectBackupCandidatePolicy(f.policy)).toMatchObject({ready:false,pending:1,confirmed:0});
  });
  it('does not accept a fabricated pipeline instance or any unknown recovery file',async()=>{
    const f=await lifecycleFixture();await fs.writeFile(join(f.jobRoot,'verification/foreign.txt'),'retain user-like data',{mode:0o600});const r=await f.runPipeline();expect(r.status).toBe('failed');expect((await fs.stat(join(f.jobRoot,'verification/foreign.txt'))).isFile()).toBe(true);expect((await fs.stat(join(f.jobRoot,'backup/data/workbench.sqlite'))).isFile()).toBe(true);expect((await fs.readdir(f.registry)).some(n=>n.includes('receipt'))).toBe(false);
    await expect(prepare(f.configPath,{jobId:f.jobId,configOwnerUid:uid,pipelineAttempt:'../../arbitrary'})).rejects.toBeTruthy();
  });
  it('retains an interrupted cleanup intent and refuses another deletion or backup',async()=>{
    const f=await lifecycleFixture(),unlink=fs.unlink.bind(fs);let interrupted=false;
    vi.spyOn(fs,'unlink').mockImplementation(async path=>{if(!interrupted&&String(path).startsWith(join(f.jobRoot,'verification'))){interrupted=true;throw Object.assign(Error('synthetic cleanup interruption'),{code:'EIO'});}return unlink(path);});
    const r=await f.runPipeline();expect(r.status).toBe('failed');expect(interrupted).toBe(true);vi.restoreAllMocks();expect((await fs.readdir(f.registry)).some(n=>n.startsWith('lifecycle-verification-intent-'))).toBe(true);expect((await fs.readdir(f.registry)).some(n=>n.startsWith('lifecycle-verification-receipt-'))).toBe(false);
    await expect(prepare(f.configPath,{jobId:f.jobId,configOwnerUid:uid,pipelineAttempt:'attempt-'+r.attemptId})).rejects.toMatchObject({code:'E_LIFECYCLE_UNCERTAIN'});expect(f.backups()).toBe(1);expect((await fs.stat(join(f.jobRoot,'backup/data/workbench.sqlite'))).isFile()).toBe(true);
  });
});
