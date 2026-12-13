import {afterEach, describe, expect, it, vi} from 'vitest';
import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {createHash, randomUUID} from 'node:crypto';
import {join, resolve} from 'node:path';
import {Store} from '../apps/server/src/store.js';
import {backup, restore} from '../scripts/backup.js';
import {coldBackupInputIdentity} from '../scripts/cloud-systemd-backup.js';
import type {SystemdBackupProfile} from '../scripts/cloud-systemd-backup.js';
import type {ColdBackupAdapters, ColdServiceObservation} from '../scripts/cloud-cold-backup.js';
import {backupOperationsCli, parseBackupOperationsConfig, prepareBackupTimer, publishBackupEvidence, renderBackupTimer, runBackupOperations, storedBackupBytes, verifiedRetentionCandidates, withinMaintenanceWindow} from '../scripts/cloud-backup-operations.js';
import type {BackupOperationsBindings, BackupOperationsConfig} from '../scripts/cloud-backup-operations.js';

// Synthetic systemd observations only. SQLite, backup/restore, locks and local
// publication are real; this suite does not impersonate a Linux host.
const uid = process.getuid!(), roots: string[] = [], serviceIdentity = '1'.repeat(64), sourceIdentity = '2'.repeat(64), windowTime = new Date('2026-10-12T19:30:10Z');
const digest = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
afterEach(async () => {vi.restoreAllMocks(); for (const root of roots.splice(0)) await fs.rm(root, {recursive: true, force: true});});
async function fixture() {
  const parent = resolve('.local/aliyun-deployment-20261011/systemd-backup-20261012'), root = await fs.mkdtemp(join(parent, 'operations-synthetic-')); roots.push(root); await fs.chmod(root, 0o700);
  const dataRoot = join(root, 'data-root'), operationsRoot = join(root, 'operations'), backupsRoot = join(root, 'backups'); for (const path of [dataRoot, operationsRoot, backupsRoot]) await fs.mkdir(path, {mode: 0o700}); new Store(join(dataRoot, 'data')).close();
  const workingDirectory = '/opt/tongzhou/operations-synthetic-source', profile: SystemdBackupProfile = {format: 'tongzhou-systemd-backup-v1', unit: 'tongzhou-operations-synthetic.service', serviceUser: 'tongzhou', serviceUid: uid, workingDirectory, dataRoot, nodePath: '/opt/tongzhou/runtime/node-v24.16.0-linux-x64/bin/node', nodeSha256: sourceIdentity, publicSourceManifestPath: '/opt/tongzhou/operations-source.json', publicSourceManifestSha256: sourceIdentity, unitFiles: [{path: '/etc/systemd/system/tongzhou-operations-synthetic.service', sha256: sourceIdentity}], port: 4321, publicOrigin: 'https://localhost:2443', serviceMode: 'friends', trustedProxyIps: ['127.0.0.1'], expectedDatabaseSchemaVersion:23,startStopPrivilege: 'direct'};
  const profilePath = join(root, 'profile.json'), profileBytes = JSON.stringify(profile); await fs.writeFile(profilePath, profileBytes, {mode: 0o600});
  const config: BackupOperationsConfig = {format: 'tongzhou-backup-operations-v1', profilePath, profileSha256: digest(profileBytes), serviceConfigurationIdentity: serviceIdentity, dataRoot, operationsRoot, backupsRoot, purpose: 'synthetic-validation', maintenanceWindow: {approved: true, mode: 'inactive-only', timezone: 'Asia/Shanghai', start: '03:30', durationMinutes: 20}, budget: {maxStoredBytes: 512 * 1024 * 1024, maxJobBytes: 32 * 1024 * 1024, minimumFreeBytes: 16 * 1024 * 1024}, retainSuccessful: 7}, configPath = join(root, 'config.json');
  const calls = {stop: vi.fn(async () => undefined), start: vi.fn(async () => undefined), close: vi.fn(async () => undefined), backup: vi.fn(backup), restore: vi.fn(restore)};
  let state: ColdServiceObservation['state'] = 'inactive', safe = true, listenersClosed = true, clock = windowTime, inspections = 0;
  const inspect = async (): Promise<ColdServiceObservation> => {inspections++; return {configurationIdentity: serviceIdentity, state, pid: state === 'active' ? 100 : 0, instanceId: state === 'active' ? 'synthetic-instance' : null, stoppedInstanceId: null, cleanStop: false, processesStopped: state === 'inactive', listenerClosed: listenersClosed && state === 'inactive', ready: state === 'active', sourceSafe: safe, sourceIdentity, coldDataIdentity: state === 'inactive' && safe ? await coldBackupInputIdentity(dataRoot,23) : null};};
  const adapters: ColdBackupAdapters = {inspect, beforeStop: async s => ({configurationIdentity: s.configurationIdentity, pid: s.pid, instanceId: s.instanceId, workState: 'idle'}), stop: calls.stop, start: calls.start, backup: calls.backup, restore: calls.restore};
  const bindings: BackupOperationsBindings = {configOwnerUid: uid, entryPath: join(workingDirectory, 'scripts/cloud-backup-operations.ts'), now: () => clock, filesystem: async () => ({blockSize: 4096n, availableBytes: 1024n ** 4n}), adapter: async () => ({configurationIdentity: serviceIdentity, sourceIdentity, adapters, close: calls.close})};
  const writeConfig = async () => {await fs.writeFile(configPath, JSON.stringify(config), {mode: 0o600}); return digest(await fs.readFile(configPath));}; await writeConfig();
  return {root, dataRoot, operationsRoot, backupsRoot, profilePath, profile, config, configPath, bindings, adapters, calls, writeConfig, run: (signal?: AbortSignal) => runBackupOperations(configPath, {bindings, signal}), get state() {return state;}, set state(value: typeof state) {state = value;}, set safe(value: boolean) {safe = value;}, set listenersClosed(value: boolean) {listenersClosed = value;}, get clock() {return clock;}, set clock(value: Date) {clock = value;}, get inspections() {return inspections;}};
}
async function json(path: string) {return JSON.parse(await fs.readFile(path, 'utf8'));}
const deferred = () => {let resolve!: () => void; const promise = new Promise<void>(accept => {resolve = accept;}); return {promise, resolve};};
async function independentMaintenance(f: Awaited<ReturnType<typeof fixture>>) {
  const workingDirectory=join(f.root,'maintenance-source'),publicSourceManifestPath=join(f.root,'maintenance-source.json');await fs.mkdir(workingDirectory,{mode:0o700});
  const sources=[['apps/server/src/main.ts','// inert backend entry, never execute\n'],['apps/server/src/service-profile.ts','// inert backend profile\n'],['node_modules/tsx/package.json','{"name":"synthetic-loader"}\n'],['node_modules/tsx/dist/loader.mjs','// inert loader, never execute\n'],['scripts/cloud-backup-operations.ts','// inert declared maintenance entry, never execute\n'],['package.json','{"name":"synthetic-maintenance"}\n']];
  await fs.mkdir(join(workingDirectory,'packages'),{mode:0o700});const files=[];
  for(const [path,body]of sources){const p=join(workingDirectory,path);await fs.mkdir(join(p,'..'),{recursive:true,mode:0o700});await fs.writeFile(p,body,{mode:0o600});files.push({path,sha256:digest(body)});}
  await fs.writeFile(publicSourceManifestPath,JSON.stringify({format:'tongzhou-public-source-v1',files,links:[]}),{mode:0o600});
  f.config.maintenanceSource={format:'tongzhou-backup-maintenance-source-v1',workingDirectory,publicSourceManifestPath,publicSourceManifestSha256:digest(await fs.readFile(publicSourceManifestPath))};f.bindings.entryPath=join(workingDirectory,'scripts/cloud-backup-operations.ts');await f.writeConfig();return f.config.maintenanceSource;
}
const noCommands = (f: Awaited<ReturnType<typeof fixture>>) => {expect(f.calls.stop).not.toHaveBeenCalled(); expect(f.calls.start).not.toHaveBeenCalled();};

describe('strict inactive-only local backup operations', () => {
  it('binds a separate complete maintenance tree while retaining the backend profile/source and old entry contract',async()=>{
    const f=await fixture(),profile=await fs.readFile(f.profilePath),m=await independentMaintenance(f),r=await f.run();
    expect(r).toMatchObject({status:'complete',sourceIdentity,serviceConfigurationIdentity:serviceIdentity,backupVerified:true,verificationVerified:true,lockRetained:false});expect(await fs.readFile(f.profilePath)).toEqual(profile);noCommands(f);
    const rendered=renderBackupTimer(f.config,f.profile,f.configPath);expect(rendered.service).toContain(join(m.workingDirectory,'scripts/cloud-backup-operations.ts'));expect(rendered.service).toContain(`WorkingDirectory=${f.profile.workingDirectory}`);expect(rendered.service).toContain(join(f.profile.workingDirectory,'node_modules/tsx/dist/loader.mjs'));
    f.bindings.entryPath=join(f.profile.workingDirectory,'scripts/cloud-backup-operations.ts');expect(await f.run()).toMatchObject({status:'failed',error:'E_OPERATIONS_SOURCE',jobId:null});
  });
  it.each(['hash','unlisted','writable','hardlink','root-link','entry'] as const)('rejects independent maintenance %s changes before any copy or service action',async defect=>{
    const f=await fixture(),m=await independentMaintenance(f),entry=join(m.workingDirectory,'scripts/cloud-backup-operations.ts');
    if(defect==='hash')await fs.appendFile(entry,'// changed\n');if(defect==='unlisted')await fs.writeFile(join(m.workingDirectory,'scripts/unlisted.mjs'),'// not in reviewed source\n',{mode:0o600});if(defect==='writable')await fs.chmod(entry,0o666);if(defect==='hardlink')await fs.link(entry,join(f.root,'linked-entry'));if(defect==='root-link'){await fs.rename(m.workingDirectory,join(f.root,'moved-maintenance'));await fs.symlink(join(f.root,'moved-maintenance'),m.workingDirectory);}if(defect==='entry')f.bindings.entryPath=join(m.workingDirectory,'scripts/arbitrary.ts');
    expect(await f.run()).toMatchObject({status:'failed',jobId:null,backupVerified:false});expect(f.calls.backup).not.toHaveBeenCalled();expect(f.calls.restore).not.toHaveBeenCalled();noCommands(f);
  });
  it('rechecks the maintenance tree after copying and never records a changed program as verified',async()=>{
    const f=await fixture(),m=await independentMaintenance(f);f.calls.backup.mockImplementation(async(root,target)=>{const copied=await backup(root,target);await fs.appendFile(join(m.workingDirectory,'scripts/cloud-backup-operations.ts'),'// replaced during operation\n');return copied;});
    const r=await f.run();expect(r).toMatchObject({status:'failed',backupVerified:false,verificationVerified:false,alertSaved:true});expect(f.calls.restore).not.toHaveBeenCalled();noCommands(f);expect(await fs.stat(join(f.dataRoot,'data/workbench.sqlite'))).toBeTruthy();
  });
  it('prepares an uninstalled timer for a verified maintenance tree and refuses output inside that tree',async()=>{
    const f=await fixture(),m=await independentMaintenance(f),output=join(f.root,'prepared-independent');const r=await prepareBackupTimer(f.configPath,output,f.bindings);expect(r).toMatchObject({sourceIdentity,installed:false,enabled:false});
    await expect(prepareBackupTimer(f.configPath,join(m.workingDirectory,'would-mutate-source'),f.bindings)).rejects.toThrow('E_OPERATIONS_OVERLAP');expect(await fs.readdir(m.workingDirectory)).not.toContain('would-mutate-source');noCommands(f);
  });
  it('requires a bounded approved window and independent roots, defaulting to 03:30 and seven verified successes', async () => {
    const f = await fixture(), raw = {...f.config, retainSuccessful: undefined, maintenanceWindow: {...f.config.maintenanceWindow, start: undefined}}; delete (raw as any).retainSuccessful; delete (raw.maintenanceWindow as any).start;
    expect(parseBackupOperationsConfig(raw)).toMatchObject({retainSuccessful: 7, maintenanceWindow: {start: '03:30'}});
    expect(() => parseBackupOperationsConfig({...f.config, format: 'tongzhou-backup-operations-v2'})).toThrow('E_OPERATIONS_CONFIG');
    for (const change of [{command: '/bin/sh'}, {profileSha256: {}}, {backupsRoot: f.dataRoot}, {profilePath: join(f.backupsRoot, 'profile.json')}, {maintenanceWindow: {...f.config.maintenanceWindow, approved: false}}, {maintenanceWindow: {...f.config.maintenanceWindow, mode: 'active'}}, {maintenanceWindow: {...f.config.maintenanceWindow, durationMinutes: 31}}, {budget: {...f.config.budget, maxJobBytes: Infinity}}]) expect(() => parseBackupOperationsConfig({...f.config, ...change})).toThrow(/^E_/);
    expect(withinMaintenanceWindow(f.config, new Date('2026-10-12T19:29:59Z'))).toBe(false); expect(withinMaintenanceWindow(f.config, windowTime)).toBe(true); expect(withinMaintenanceWindow(f.config, new Date('2026-10-12T19:50:00Z'))).toBe(false);
    const midnight = parseBackupOperationsConfig({...f.config, maintenanceWindow: {...f.config.maintenanceWindow, start: '23:55', durationMinutes: 10}}); expect(withinMaintenanceWindow(midnight, new Date('2026-10-12T16:03:00Z'))).toBe(true);
  });
  it('creates new private jobs using real backup and independent restore, with bound receipts and zero service commands', async () => {
    const f = await fixture(), original = await coldBackupInputIdentity(f.dataRoot,23), first = await f.run(), second = await f.run();
    expect(first).toMatchObject({status: 'complete', statusSaved: true, alertSaved: false, backupVerified: true, verificationVerified: true, lockRetained: false, deletionEnabled: false, error: null}); expect(second.status).toBe('complete'); expect(second.jobId).not.toBe(first.jobId);
    const root = join(f.backupsRoot, `job-${first.jobId}`), marker = await json(join(root, 'job.json')), status = await json(join(root, 'status.json')), core = await json(join(root, 'core-receipt.json'));
    expect(marker).toMatchObject({format: 'tongzhou-backup-job-v1', configurationIdentity: digest(await fs.readFile(f.configPath)), profileSha256: f.config.profileSha256, serviceConfigurationIdentity: serviceIdentity, sourceIdentity}); expect(status.coreReceiptSha256).toBe(digest(await fs.readFile(join(root, 'core-receipt.json')))); expect(core).toMatchObject({initialState: 'inactive', stopCalled: false, startCalled: false, backupCompleted: true, verificationCompleted: true, serviceRecovery: 'not-required'});
    expect((await fs.stat(root)).mode & 0o777).toBe(0o700); expect((await fs.stat(join(root, 'status.json'))).mode & 0o777).toBe(0o600); expect(await coldBackupInputIdentity(f.dataRoot,23)).toBe(original); expect(f.calls.backup).toHaveBeenCalledTimes(2); expect(f.calls.restore).toHaveBeenCalledTimes(2); noCommands(f);
  });
  it.each(['active', 'unknown', 'busy-source', 'listener'] as const)('refuses %s before any job or copy and leaves a local alert', async condition => {
    const f = await fixture(); if (condition === 'busy-source') f.safe = false; else if (condition === 'listener') f.listenersClosed = false; else f.state = condition;
    const r = await f.run(); expect(r).toMatchObject({status: 'failed', error: 'E_AUTOMATION_REQUIRES_INACTIVE', jobId: null, alertSaved: true}); expect(await fs.readdir(f.backupsRoot)).toEqual([]); expect(f.calls.backup).not.toHaveBeenCalled(); noCommands(f);
    const alerts = await fs.readdir(join(f.operationsRoot, 'alerts')); expect((await json(join(f.operationsRoot, 'alerts', alerts[0]))).error).toBe(r.error);
  });
  it('refuses an app becoming active after the first observation without issuing stop or start', async () => {
    const f = await fixture(), original = f.adapters.inspect; f.adapters.inspect = async () => {if (f.inspections >= 1) f.state = 'active'; return original();};
    const r = await f.run(); expect(r.status).toBe('failed'); expect(r.coreError).toBeTruthy(); expect(r.statusSaved).toBe(true); expect(r.alertSaved).toBe(true); expect(f.calls.backup).not.toHaveBeenCalled(); noCommands(f);
  });
  it('rejects outside the actual window and validates configuration before observing the service', async () => {
    const f = await fixture(); f.clock = new Date('2026-10-12T20:00:00Z'); const adapter = vi.spyOn(f.bindings, 'adapter'); expect(await f.run()).toMatchObject({error: 'E_OUTSIDE_MAINTENANCE_WINDOW', jobId: null}); expect(adapter).not.toHaveBeenCalled();
    f.clock = windowTime; await fs.writeFile(f.profilePath, '{}'); expect(await f.run()).toMatchObject({error: 'E_PROFILE_CHANGED', jobId: null}); expect(adapter).not.toHaveBeenCalled(); noCommands(f);
  });
  it('checks available disk space and counts unknown retained directories toward the budget before creating a job', async () => {
    const f = await fixture(); f.bindings.filesystem = async () => ({blockSize: 4096n, availableBytes: 1n}); expect(await f.run()).toMatchObject({error: 'E_DISK_SPACE', jobId: null, alertSaved: true}); expect(f.calls.backup).not.toHaveBeenCalled();
    f.bindings.filesystem = async () => ({blockSize: 4096n, availableBytes: 1024n ** 4n}); f.config.budget.maxStoredBytes = f.config.budget.maxJobBytes; await f.writeConfig(); const unknown = join(f.backupsRoot, 'keep-unknown'); await fs.mkdir(unknown, {mode: 0o700}); await fs.writeFile(join(unknown, 'retained.bin'), 'retained synthetic evidence', {mode: 0o600});
    // Use an independent operations root for a separately approved fixed config.
    f.config.operationsRoot = join(f.root, 'capacity-operations'); await fs.mkdir(f.config.operationsRoot, {mode: 0o700}); await f.writeConfig(); expect(await f.run()).toMatchObject({error: 'E_STORAGE_BUDGET_EXHAUSTED', jobId: null, alertSaved: true}); expect(await fs.readFile(join(unknown, 'retained.bin'), 'utf8')).toBe('retained synthetic evidence'); noCommands(f);
  });
  it('reserves copy, restore and SQLite journal growth for the selected scope before starting a backup', async () => {
    const f = await fixture(), input = join(f.dataRoot, 'imports', randomUUID()); await fs.mkdir(input, {recursive: true, mode: 0o700}); await fs.writeFile(join(input, 'README.md'), Buffer.alloc(1024 * 1024, 0x61), {mode: 0o600}); f.config.budget.maxJobBytes = 18 * 1024 * 1024; await f.writeConfig();
    expect(await f.run()).toMatchObject({error: 'E_JOB_BUDGET', jobId: null, alertSaved: true}); expect(f.calls.backup).not.toHaveBeenCalled(); noCommands(f);
  });
  it('serializes concurrent runs, preserves the held lock and does not retry', async () => {
    const f = await fixture(), entered = deferred(), release = deferred(); f.calls.backup.mockImplementation(async (source, target) => {entered.resolve(); await release.promise; return backup(source, target);});
    const first = f.run(); await entered.promise; const held = await fs.readFile(join(f.operationsRoot, '.run.lock')), second = await f.run(); expect(second).toMatchObject({error: 'E_OPERATIONS_LOCK_HELD', jobId: null, lockRetained: true, alertSaved: true}); expect(await fs.readFile(join(f.operationsRoot, '.run.lock'))).toEqual(held); expect(f.calls.backup).toHaveBeenCalledTimes(1); release.resolve(); expect((await first).status).toBe('complete'); noCommands(f);
  });
  it('keeps a same-inode damaged operations lock and records failure after the real copies finish', async () => {
    const f = await fixture(); f.calls.restore.mockImplementation(async (source, target) => {const result = await restore(source, target); await fs.writeFile(join(f.operationsRoot, '.run.lock'), 'tampered synthetic lock'); return result;}); const r = await f.run();
    expect(r).toMatchObject({status: 'failed', error: 'E_OPERATIONS_LOCK_CHANGED', lockRetained: true, backupVerified: true, verificationVerified: true, alertSaved: true}); expect(await fs.readFile(join(f.operationsRoot, '.run.lock'), 'utf8')).toBe('tampered synthetic lock'); expect((await json(join(f.backupsRoot, `job-${r.jobId}`, 'status.json'))).status).toBe('failed'); noCommands(f);
  });
  it('refuses fixed configuration mutation without rewriting the marker or source', async () => {
    const f = await fixture(), first = await f.run(), marker = await fs.readFile(join(f.operationsRoot, 'identity.json')); expect(first.status).toBe('complete'); f.config.budget.maxStoredBytes++; await f.writeConfig();
    expect(await f.run()).toMatchObject({error: 'E_OPERATIONS_IDENTITY_CHANGED', jobId: null, alertSaved: true}); expect(await fs.readFile(join(f.operationsRoot, 'identity.json'))).toEqual(marker); expect(f.calls.backup).toHaveBeenCalledTimes(1); noCommands(f);
  });
  it('keeps partial backup and safe failure receipts on an operation error without automatic retries', async () => {
    const f = await fixture(); f.calls.backup.mockImplementation(async (_source, target) => {await fs.mkdir(target, {mode: 0o700}); await fs.writeFile(join(target, 'partial.txt'), 'synthetic partial copy', {mode: 0o600}); throw Object.assign(new Error('private secret raw failure'), {code: 'ENOSPC'});}); const r = await f.run();
    expect(r).toMatchObject({status: 'failed', error: 'E_BACKUP_FAILED', statusSaved: true, alertSaved: true}); expect(JSON.stringify(r)).not.toContain('secret'); expect(await fs.readFile(join(f.backupsRoot, `job-${r.jobId}`, 'backup/partial.txt'), 'utf8')).toBe('synthetic partial copy'); expect(f.calls.backup).toHaveBeenCalledTimes(1); expect(f.calls.restore).not.toHaveBeenCalled(); noCommands(f);
  });
  it('waits for a cancelled in-flight copy to settle, then preserves it without starting restore', async () => {
    const f = await fixture(), entered = deferred(), release = deferred(), controller = new AbortController(); f.calls.backup.mockImplementation(async (source, target) => {entered.resolve(); await release.promise; return backup(source, target);}); let settled = false; const task = f.run(controller.signal).then(r => {settled = true; return r;}); await entered.promise; controller.abort(); await Promise.resolve(); expect(settled).toBe(false); release.resolve(); const r = await task;
    expect(r).toMatchObject({status: 'failed', error: 'E_CANCELLED', alertSaved: true, lockRetained: false}); expect(f.calls.restore).not.toHaveBeenCalled(); expect(await fs.stat(join(f.backupsRoot, `job-${r.jobId}`, 'backup/manifest.json'))).toBeTruthy(); noCommands(f);
  });
  it('does not launch the next stage when a settled copy crosses the real maintenance window', async () => {
    const f = await fixture(); f.calls.backup.mockImplementation(async (source, target) => {const result = await backup(source, target); f.clock = new Date('2026-10-12T19:50:00Z'); return result;}); const r = await f.run();
    expect(r).toMatchObject({status: 'failed', error: 'E_OUTSIDE_MAINTENANCE_WINDOW', statusSaved: true, alertSaved: true}); const core = await json(join(f.backupsRoot, `job-${r.jobId}`, 'core-receipt.json')); expect(core.serviceRecovery).toBe('not-required'); expect(core.serviceRecoveryError).toBe(null); expect(f.calls.restore).not.toHaveBeenCalled(); noCommands(f);
  });
  it('cancellation after verification but before terminal commitment cannot claim complete', async () => {
    const f = await fixture(), controller = new AbortController(); f.calls.close.mockImplementation(async () => {controller.abort();}); const r = await f.run(controller.signal);
    expect(r).toMatchObject({status: 'failed', error: 'E_CANCELLED', backupVerified: true, verificationVerified: true, statusSaved: true, alertSaved: true}); expect((await json(join(f.backupsRoot, `job-${r.jobId}`, 'status.json'))).status).toBe('failed'); noCommands(f);
  });
  it('rejects profile links by metadata before opening their contents', async () => {
    const f = await fixture(), external = join(f.root, 'external-profile.json'); await fs.rename(f.profilePath, external); await fs.symlink(external, f.profilePath); const open = vi.spyOn(fs, 'open'); expect(await f.run()).toMatchObject({error: 'E_PROFILE_FILE', jobId: null, alertSaved: true}); expect(open.mock.calls.some(([path]) => path === f.profilePath || path === external)).toBe(false); noCommands(f);
  });
});

describe('durable evidence, verified retention and uninstalled timer preparation', () => {
  it('never replaces an existing canonical file or reads unknown stored file bodies', async () => {
    const f = await fixture(), path = join(f.operationsRoot, 'existing.json'); await fs.writeFile(path, 'unknown retained value', {mode: 0o600}); await expect(publishBackupEvidence(path, {status: 'complete'})).rejects.toThrow('E_TARGET_EXISTS'); expect(await fs.readFile(path, 'utf8')).toBe('unknown retained value');
    const unknown = join(f.backupsRoot, 'unknown.bin'); await fs.writeFile(unknown, 'synthetic opaque evidence', {mode: 0o600}); const open = vi.spyOn(fs, 'open'), read = vi.spyOn(fs, 'readFile'); expect(await storedBackupBytes(f.backupsRoot)).toBeGreaterThan(0n); expect(open).not.toHaveBeenCalled(); expect(read).not.toHaveBeenCalled(); await fs.symlink(unknown, join(f.backupsRoot, 'link')); await expect(storedBackupBytes(f.backupsRoot)).rejects.toThrow('E_STORAGE_LINK');
  });
  it('withdraws complete after only the final directory sync fails, retaining explicit failed evidence', async () => {
    const f = await fixture(), path = join(f.operationsRoot, 'status.json'), originalOpen = fs.open.bind(fs); let directorySyncs = 0;
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {const h = await originalOpen(...args); if (args[0] === f.operationsRoot && typeof args[1] === 'number' && Boolean(args[1] & constants.O_DIRECTORY)) {const sync = h.sync.bind(h); h.sync = async () => {if (++directorySyncs === 2) throw new Error('synthetic final fsync failure'); await sync();};} return h;});
    await expect(publishBackupEvidence(path, {status: 'complete', statusSaved: true})).rejects.toThrow('E_EVIDENCE_PUBLICATION'); expect(directorySyncs).toBe(2); expect(await json(path)).toMatchObject({format: 'tongzhou-backup-evidence-uncommitted-v1', status: 'failed'}); expect((await fs.stat(path)).nlink).toBe(1); expect(await fs.readdir(f.backupsRoot)).toEqual([]);
  });
  it('withdraws a terminal publication cancelled before its durable final commitment', async () => {
    const f = await fixture(), controller = new AbortController(), path = join(f.operationsRoot, 'status.json'), unlink = fs.unlink.bind(fs); vi.spyOn(fs, 'unlink').mockImplementation(async file => {await unlink(file); if (String(file).includes('.publication-')) controller.abort();});
    await expect(publishBackupEvidence(path, {status: 'complete'}, uid, controller.signal)).rejects.toThrow('E_CANCELLED'); expect((await json(path)).status).toBe('failed');
  });
  it('keeps an uncertain terminal publication locked and excludes it from later retention or automatic runs', async () => {
    const f = await fixture(), originalOpen = fs.open.bind(fs); let armed = false, finalSyncs = 0; f.calls.close.mockImplementation(async () => {armed = true;});
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {const h = await originalOpen(...args), path = String(args[0]); if (armed && path.startsWith(f.backupsRoot + '/job-') && !path.slice(f.backupsRoot.length + 1).includes('/')) {const sync = h.sync.bind(h); h.sync = async () => {if (++finalSyncs === 2) throw Error('synthetic failed terminal sync'); await sync();};} if (armed && path.includes('/.publication-')) {const truncate = h.truncate.bind(h); h.truncate = async (...values) => {throw Error('synthetic failed revocation'); return truncate(...values);};} return h;});
    const r = await f.run(); expect(r).toMatchObject({status: 'failed', error: 'E_EVIDENCE_UNCOMMITTED', statusSaved: false, alertSaved: true, lockRetained: true}); expect((await json(join(f.backupsRoot, `job-${r.jobId}`, 'status.json'))).status).toBe('complete'); expect(await verifiedRetentionCandidates({...f.config, retainSuccessful: 1}, {configurationIdentity: digest(await fs.readFile(f.configPath)), sourceIdentity}, uid, uid)).toEqual([]); expect(await f.run()).toMatchObject({error: 'E_OPERATIONS_LOCK_HELD', jobId: null, lockRetained: true}); noCommands(f);
  });
  it('excludes a published complete status when final lock-directory sync failed and a durable failure alert exists', async () => {
    const f = await fixture(); f.config.retainSuccessful = 1; await f.writeConfig(); const first = await f.run(); f.clock = new Date(windowTime.getTime() + 1000); await f.run(); const originalOpen = fs.open.bind(fs); let armed = false, failed = false; f.calls.close.mockImplementation(async () => {armed = true;});
    vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {const h = await originalOpen(...args); if (armed && args[0] === f.operationsRoot && typeof args[1] === 'number' && Boolean(args[1] & constants.O_DIRECTORY)) {const sync = h.sync.bind(h); h.sync = async () => {if (!failed) {failed = true; throw Error('synthetic failed lock cleanup sync');} await sync();};} return h;});
    f.clock = new Date(windowTime.getTime() + 2000); const r = await f.run(); expect(r).toMatchObject({status: 'failed', error: 'E_OPERATIONS_LOCK_CLEANUP', statusSaved: false, alertSaved: true, lockRetained: false}); expect((await json(join(f.backupsRoot, `job-${r.jobId}`, 'status.json'))).status).toBe('complete'); expect(await verifiedRetentionCandidates(f.config, {configurationIdentity: digest(await fs.readFile(f.configPath)), sourceIdentity}, uid, uid)).toEqual([first.jobId]); noCommands(f);
  });
  it('retains seven verified successes, reports older candidates and keeps every backup plus unknown directories', async () => {
    const f = await fixture(), ids: string[] = []; for (let i = 0; i < 8; i++) {f.clock = new Date(windowTime.getTime() + i * 1000); const r = await f.run(); expect(r.status).toBe('complete'); ids.push(r.jobId!);}
    const unknown = join(f.backupsRoot, 'historical-unknown'); await fs.mkdir(unknown, {mode: 0o700}); await fs.writeFile(join(unknown, 'keep.txt'), 'keep', {mode: 0o600}); const candidates = await verifiedRetentionCandidates(f.config, {configurationIdentity: digest(await fs.readFile(f.configPath)), sourceIdentity}, uid, uid); expect(candidates).toEqual([ids[0]]); expect((await fs.readdir(f.backupsRoot)).length).toBe(9);
    await fs.appendFile(join(f.backupsRoot, `job-${ids[0]}`, 'backup/data/workbench.sqlite'), 'changed synthetic bytes'); expect(await verifiedRetentionCandidates(f.config, {configurationIdentity: digest(await fs.readFile(f.configPath)), sourceIdentity}, uid, uid)).toEqual([]); expect(await fs.readFile(join(unknown, 'keep.txt'), 'utf8')).toBe('keep'); noCommands(f);
  }, 20000);
  it('does not accept self-reported success, modified core receipts or verification symlinks as retention evidence', async () => {
    const f = await fixture(); f.config.retainSuccessful = 1; await f.writeConfig(); const first = await f.run(), second = await f.run(), identity = {configurationIdentity: digest(await fs.readFile(f.configPath)), sourceIdentity}; expect(first.status).toBe('complete'); expect(second.status).toBe('complete');
    const root = join(f.backupsRoot, `job-${first.jobId}`), corePath = join(root, 'core-receipt.json'), original = await fs.readFile(corePath); await fs.appendFile(corePath, '\n'); expect(await verifiedRetentionCandidates(f.config, identity, uid, uid)).toEqual([]); await fs.writeFile(corePath, original);
    const verification = join(root, 'verification'), outside = join(f.root, 'outside-verification'); await fs.rename(verification, outside); await fs.symlink(outside, verification); const open = vi.spyOn(fs, 'open'); expect(await verifiedRetentionCandidates(f.config, identity, uid, uid)).toEqual([]); expect(open.mock.calls.some(([path]) => String(path).startsWith(outside))).toBe(false);
    const forged = join(f.backupsRoot, `job-${randomUUID()}`); await fs.mkdir(forged, {mode: 0o700}); await fs.writeFile(join(forged, 'status.json'), JSON.stringify({status: 'complete'}), {mode: 0o600}); expect(await verifiedRetentionCandidates(f.config, identity, uid, uid)).toEqual([]); expect(await fs.stat(forged)).toBeTruthy();
  });
  it('rejects a linked backup parent before hashing any externally routed manifest file', async () => {
    const f = await fixture(); f.config.retainSuccessful = 1; await f.writeConfig(); const first = await f.run(); f.clock = new Date(windowTime.getTime() + 1000); await f.run(); const backupRoot = join(f.backupsRoot, `job-${first.jobId}`, 'backup'), external = join(f.root, 'external-backup-data'); await fs.rename(join(backupRoot, 'data'), external); await fs.symlink(external, join(backupRoot, 'data'));
    const open = vi.spyOn(fs, 'open'); expect(await verifiedRetentionCandidates(f.config, {configurationIdentity: digest(await fs.readFile(f.configPath)), sourceIdentity}, uid, uid)).toEqual([]); expect(open.mock.calls.some(([path]) => String(path).startsWith(external) || String(path).startsWith(join(backupRoot, 'data/')))).toBe(false);
  });
  it('treats an alert publication failure as failure and exposes no raw error', async () => {
    const f = await fixture(); f.state = 'active'; const originalOpen = fs.open.bind(fs); vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {if (String(args[0]).includes('/alerts/.publication-')) throw Error('private raw alert failure'); return originalOpen(...args);}); const r = await f.run(); expect(r).toMatchObject({status: 'failed', error: 'E_AUTOMATION_REQUIRES_INACTIVE', alertSaved: false}); expect(JSON.stringify(r)).not.toContain('private'); noCommands(f);
  });
  it('generates fixed v239 calendar and oneshot files without enabling, installing or issuing any service command', async () => {
    const f = await fixture(), output = join(f.root, 'prepared-timer'), result = await prepareBackupTimer(f.configPath, output, f.bindings); expect(result).toMatchObject({installed: false, enabled: false, profileSha256: f.config.profileSha256, sourceIdentity}); const service = await fs.readFile(join(output, `${result.unit}.service`), 'utf8'), timer = await fs.readFile(join(output, `${result.unit}.timer`), 'utf8');
    expect(timer).toContain('OnCalendar=*-*-* 03:30:00 Asia/Shanghai\nPersistent=false'); expect(timer).toContain('AccuracySec=1s\nRandomizedDelaySec=0'); expect(service).toContain('Type=oneshot'); expect(service).toContain(`\nWorkingDirectory=${f.profile.workingDirectory}\n`); expect(service).toContain('TimeoutStartSec=infinity\nTimeoutStopSec=infinity'); expect(service).toContain('Restart=no\nRemainAfterExit=no'); expect(service).not.toContain('[Install]'); expect(service).toContain(`"run" "--config" "${f.configPath}"`); expect(service).not.toContain('/bin/sh'); expect(result.serviceSha256).toBe(digest(service)); expect(result.timerSha256).toBe(digest(timer)); expect((await json(join(output, 'preparation.json'))).configurationIdentity).toBe(digest(await fs.readFile(f.configPath))); noCommands(f);
    await expect(prepareBackupTimer(f.configPath, output, f.bindings)).rejects.toThrow('E_TARGET_EXISTS'); const revised = {...f.config, maintenanceWindow: {...f.config.maintenanceWindow, start: '17:42'}}; expect(renderBackupTimer(revised, f.profile, f.configPath).timer).toContain('17:42:00 Asia/Shanghai');
  });
  it('timer WorkingDirectory preserves raw Chinese and interior spaces, rejects trimmed edges, and keeps argv quoting strict', async () => {
    const f = await fixture(), workingDirectory = '/opt/tongzhou/合成来源 内部 空格', rendered = renderBackupTimer(f.config, {...f.profile, workingDirectory}, f.configPath);
    expect(rendered.service).toContain(`\nWorkingDirectory=${workingDirectory}\n`); expect(rendered.service).toContain(`"${workingDirectory}/node_modules/tsx/dist/loader.mjs" "${workingDirectory}/scripts/cloud-backup-operations.ts"`); expect(rendered.service).toContain(`\nReadWritePaths="${f.dataRoot}" "${f.operationsRoot}" "${f.backupsRoot}"\n`);
    expect(() => renderBackupTimer(f.config, {...f.profile, workingDirectory: workingDirectory + ' '}, f.configPath)).toThrow('E_TIMER_WORKING_DIRECTORY');
    for (const path of [' ' + workingDirectory, workingDirectory + '\n', workingDirectory + '\t']) expect(() => renderBackupTimer(f.config, {...f.profile, workingDirectory: path}, f.configPath)).toThrow(/^E_PROFILE_/);
    for (const path of [workingDirectory + '%n', workingDirectory + '$HOME']) expect(() => renderBackupTimer(f.config, {...f.profile, workingDirectory: path}, f.configPath)).toThrow('E_TIMER_ARGUMENT'); noCommands(f);
  });
  it('CLI rejects arbitrary commands, duplicate flags and non-absolute paths with fixed safe codes', async () => {
    for (const argv of [[], ['run', '--config', '../private'], ['run', '--config', '/private', '--command', '/bin/sh'], ['prepare-timer', '--config', '/private', '--config', '/other']]) {const output: unknown[] = []; expect(await backupOperationsCli(argv, value => output.push(value))).toBe(1); expect(output).toHaveLength(1); expect(output[0]).toMatchObject({format: 'tongzhou-backup-operations-error-v1', installed: false}); expect(JSON.stringify(output)).not.toContain('private'); expect(JSON.stringify(output)).not.toContain('/bin/sh');}
  });
});
