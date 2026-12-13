import {afterEach, describe, expect, it, vi} from 'vitest';
import fs from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {spawn} from 'node:child_process';
import type {ChildProcess} from 'node:child_process';
import {createHash, randomBytes, randomUUID} from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Store} from '../apps/server/src/store.js';
import {backup, restore} from '../scripts/backup.js';
import {admissionControl, startAdmissionProxy} from '../scripts/cloud-admission-proxy.js';
import type {AdmissionProxyConfig, AdmissionStatus} from '../scripts/cloud-admission-proxy.js';
import {prepareGatedOwner, openPreparedAdmission} from '../scripts/cloud-gated-backup.js';
import type {GatedBackupBindings, GatedBackupConfig} from '../scripts/cloud-gated-backup.js';
import {coldBackupInputIdentity, inspectColdWorkState} from '../scripts/cloud-systemd-backup.js';
import type {SystemdBackupProfile} from '../scripts/cloud-systemd-backup.js';
import type {ColdBackupAdapters, ColdServiceObservation} from '../scripts/cloud-cold-backup.js';
import {parseActiveGatedBackupOperationsConfig, parseBackupOperationsConfig, prepareBackupTimer, renderActiveGatedBackupTimer, runBackupOperations, verifiedRetentionCandidates} from '../scripts/cloud-backup-operations.js';
import type {ActiveGatedBackupOperationsConfig, BackupOperationsBindings} from '../scripts/cloud-backup-operations.js';

// Real gate HTTP/Unix, backend child lifetime, SQLite, backup and restore.
// OS service/edge observations and the clock are explicit synthetic seams.
const uid = process.getuid!(), cid = '1'.repeat(64), sid = '2'.repeat(64), clockStart = new Date('2026-10-12T19:30:10Z');
const digest = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
const fileHash = async (p: string) => {const h = createHash('sha256'); for await (const b of createReadStream(p)) h.update(b); return h.digest('hex');};
const nodeHash = fileHash(process.execPath), roots: {cleanup(): Promise<void>}[] = [];
const deferred = () => {let resolve!: () => void; const promise = new Promise<void>(r => {resolve = r;}); return {promise, resolve};};
async function freePort() {const s = net.createServer(); await new Promise<void>(r => s.listen(0, '127.0.0.1', r)); const port = (s.address() as net.AddressInfo).port; await new Promise<void>(r => s.close(() => r())); return port;}
const json = async (p: string) => JSON.parse(await fs.readFile(p, 'utf8'));
function get(port: number, path = '/', headers: http.OutgoingHttpHeaders = {}) {return new Promise<number>((accept, reject) => {const req = http.get({host: '127.0.0.1', port, path, headers, agent: false}, res => {res.resume(); res.once('end', () => accept(res.statusCode!)); res.on('error', reject);}); req.on('error', reject);});}
async function fixture(open = true, independentMaintenance = false) {
  const root = resolve(`.local/s-${randomBytes(4).toString('hex')}`); await fs.mkdir(root, {mode: 0o700}); const dataRoot = join(root, 'd'), operationsRoot = join(root, 'o'), backupsRoot = join(root, 'b'), managementRoot = join(root, 'm'), stateRoot = join(root, 's'); for (const p of [dataRoot, operationsRoot, backupsRoot, managementRoot, stateRoot]) await fs.mkdir(p, {mode: 0o700});
  const store = new Store(join(dataRoot, 'data')); store.put('document', {id: randomUUID(), title: 'synthetic scheduled gated backup', content: 'nonempty synthetic document'}); store.close();
  const port = await freePort(), gatePort = await freePort(), backendFile = join(root, 'backend.mjs'); await fs.writeFile(backendFile, `import http from 'node:http';const held=new Set();const s=http.createServer((q,r)=>{if(q.url==='/release'){for(const h of held)h.end();r.end();return;}if(q.url==='/sse'){held.add(r);r.on('close',()=>held.delete(r));r.writeHead(200,{'content-type':'text/event-stream'});r.write('data: synthetic\\n\\n');return;}q.resume();q.on('end',()=>{r.writeHead(200,{'connection':'close'});r.end('synthetic');});});s.listen(${port},'127.0.0.1',()=>process.stdout.write('ready'));process.on('SIGTERM',()=>s.close(()=>process.exit(0)));`, {mode: 0o600});
  let child: ChildProcess | undefined, invocation = randomUUID(), stopped: string | null = null, clock = clockStart, free = 1024n ** 4n;
  const launch = async () => {invocation = randomUUID(); child = spawn(process.execPath, [backendFile], {stdio: ['ignore', 'pipe', 'ignore']}); await new Promise<void>((r, reject) => {const t = setTimeout(() => reject(Error('synthetic backend timeout')), 3000); child!.stdout!.once('data', () => {clearTimeout(t); r();}); child!.once('error', e => {clearTimeout(t); reject(e);});});};
  const stopChild = async () => {if (!child) return; const p = child; await new Promise<void>((r, reject) => {p.once('exit', (code, signal) => code === 0 && signal === null ? r() : reject(Error('synthetic backend dirty exit'))); p.kill('SIGTERM');}); child = undefined;}; await launch();
  const sourcePath = fileURLToPath(new URL('../scripts/cloud-admission-proxy.ts', import.meta.url)); let coordinatorPath = fileURLToPath(new URL('../scripts/cloud-gated-backup.ts', import.meta.url));
  const workingDirectory = independentMaintenance ? join(root, 'backend-source') : '/opt/tongzhou/scheduled-synthetic-source';
  if (independentMaintenance) {const original=coordinatorPath;coordinatorPath=join(workingDirectory,'scripts/cloud-gated-backup.ts');await fs.mkdir(join(workingDirectory,'scripts'),{recursive:true,mode:0o700});await fs.writeFile(coordinatorPath,`// Synthetic backend wrapper, exact real coordinator underneath.\nexport * from ${JSON.stringify(original)};\n`,{mode:0o600});}
  const admission: AdmissionProxyConfig = {format: 'tongzhou-admission-proxy-v1', serviceUid: uid, nodePath: process.execPath, nodeSha256: await nodeHash, sourcePath, sourceSha256: await fileHash(sourcePath), stateRoot, controlSocket: join(stateRoot, 'c'), dataRoot, listenPort: gatePort, upstreamPort: port, publicOrigin: 'https://localhost:2444', edgeIp: '127.0.0.1'}, admissionFile = join(root, 'a.json'); await fs.writeFile(admissionFile, JSON.stringify(admission), {mode: 0o600}); const proxy = await startAdmissionProxy(admissionFile, {testOwnerUid: uid});
  const profile: SystemdBackupProfile = {format: 'tongzhou-systemd-backup-v1', unit: 'tongzhou-scheduled-synthetic.service', serviceUser: 'tongzhou', serviceUid: uid, workingDirectory, dataRoot, nodePath: process.execPath, nodeSha256: await nodeHash, publicSourceManifestPath: '/opt/tongzhou/synthetic-source.json', publicSourceManifestSha256: sid, unitFiles: [{path: '/etc/systemd/system/tongzhou-scheduled-synthetic.service', sha256: sid}], port, publicOrigin: admission.publicOrigin, serviceMode: 'friends', trustedProxyIps: ['127.0.0.1'], expectedDatabaseSchemaVersion:23,startStopPrivilege: 'sudo-n'}, profilePath = join(root, 'p.json'), routePath = join(root, 'r.json'); await fs.writeFile(profilePath, JSON.stringify(profile), {mode: 0o600}); await fs.writeFile(routePath, '{"synthetic":true}', {mode: 0o600});
  const inspect = async (): Promise<ColdServiceObservation> => ({configurationIdentity: cid, sourceIdentity: sid, state: child ? 'active' : 'inactive', pid: child?.pid ?? 0, instanceId: child ? invocation : null, stoppedInstanceId: child ? null : stopped, cleanStop: !child && stopped !== null, processesStopped: !child, listenerClosed: !child, ready: child ? await get(port) === 200 : false, sourceSafe: true, coldDataIdentity: child ? null : await coldBackupInputIdentity(dataRoot,23)});
  const calls = {stop: vi.fn(async (s: ColdServiceObservation) => {stopped = s.instanceId; await stopChild();}), start: vi.fn(launch), backup: vi.fn(backup), restore: vi.fn(restore)};
  const adapters: ColdBackupAdapters = {inspect, beforeStop: async s => ({configurationIdentity: cid, pid: s.pid, instanceId: s.instanceId, workState: await inspectColdWorkState(dataRoot,23)}), stop: calls.stop, start: calls.start, backup: calls.backup, restore: calls.restore};
  const managed = () => ({configurationIdentity: cid, sourceIdentity: sid, adapters, close: async () => undefined, probeReference: async () => undefined});
  const gatedBindings: GatedBackupBindings = {configOwnerUid: uid, entryPath: join(workingDirectory, 'scripts/cloud-gated-backup.ts'), adapter: async () => managed(), gateRuntime: async (_c, _p, s) => digest('synthetic gate actual socket ' + s.instanceId), route: async () => ({format: 'tongzhou-nginx-admission-observation-v1', profileIdentity: await fileHash(routePath), configurationIdentity: sid, sourceIdentity: sid, activationReceiptSha256: sid, edgeInstanceId: 'synthetic-edge', publicOrigin: admission.publicOrigin, listenPort: 2444, gatePort, upstreamPort: port, ready: true})};
  const gated: GatedBackupConfig = {format: 'tongzhou-gated-backup-v1', profilePath, profileSha256: await fileHash(profilePath), serviceConfigurationIdentity: cid, serviceSourceIdentity: sid, admissionConfigPath: admissionFile, admissionConfigSha256: await fileHash(admissionFile), routeProfilePath: routePath, routeProfileSha256: await fileHash(routePath), dataRoot, managementRoot, drainTimeoutMs: 160}, gatedConfigPath = join(root, 'g.json'); await fs.writeFile(gatedConfigPath, JSON.stringify(gated), {mode: 0o600});
  if (open) {expect((await prepareGatedOwner(gatedConfigPath, {bindings: gatedBindings})).status).toBe('complete'); expect((await openPreparedAdmission(gatedConfigPath, {bindings: gatedBindings})).status).toBe('complete');}
  const config: ActiveGatedBackupOperationsConfig = {format: 'tongzhou-backup-operations-v2', profilePath, profileSha256: gated.profileSha256, serviceConfigurationIdentity: cid, dataRoot, operationsRoot, backupsRoot, purpose: 'synthetic-validation', maintenanceWindow: {approved: true, mode: 'active-gated', timezone: 'Asia/Shanghai', start: '03:30', durationMinutes: 20}, budget: {maxStoredBytes: 256 * 1024 * 1024, maxJobBytes: 32 * 1024 * 1024, minimumFreeBytes: 16 * 1024 * 1024}, retainSuccessful: 1, coordinatorPath, coordinatorSha256: await fileHash(coordinatorPath), gatedConfigPath, gatedConfigSha256: await fileHash(gatedConfigPath)}, configPath = join(root, 'ops.json'); const save = () => fs.writeFile(configPath, JSON.stringify(config), {mode: 0o600}); await save();
  const bindings: BackupOperationsBindings = {configOwnerUid: uid, entryPath: join(workingDirectory, 'scripts/cloud-backup-operations.ts'), coordinatorEntryPath: coordinatorPath, gatedBindings, adapter: async () => managed(), now: () => clock, filesystem: async () => ({blockSize: 4096n, availableBytes: free})};
  if (independentMaintenance) {
    const directory=join(root,'maintenance'), files=[];await fs.mkdir(join(directory,'packages'),{recursive:true,mode:0o700});
    for (const path of ['apps/server/src/main.ts','apps/server/src/service-profile.ts','node_modules/tsx/package.json','node_modules/tsx/dist/loader.mjs','scripts/cloud-backup-operations.ts','package.json']) {const file=join(directory,path);await fs.mkdir(join(file,'..'),{recursive:true,mode:0o700});await fs.writeFile(file,'// synthetic inventory, never execute\n',{mode:0o600});files.push({path,sha256:await fileHash(file)});}
    const publicSourceManifestPath=join(root,'maintenance-source.json');await fs.writeFile(publicSourceManifestPath,JSON.stringify({format:'tongzhou-public-source-v1',files,links:[]}),{mode:0o600});
    config.maintenanceSource={format:'tongzhou-backup-maintenance-source-v1',workingDirectory:directory,publicSourceManifestPath,publicSourceManifestSha256:await fileHash(publicSourceManifestPath)};bindings.entryPath=join(directory,'scripts/cloud-backup-operations.ts');await save();
  }
  const status = async () => await admissionControl(admission.controlSocket, {action: 'status'}) as AdmissionStatus, headers = {host: 'localhost:2444', 'x-forwarded-for': '203.0.113.5', 'x-forwarded-proto': 'https'};
  const f = {root, profile, dataRoot, operationsRoot, backupsRoot, managementRoot, config, configPath, gated, gatedConfigPath, bindings, calls, adapters, save, status, stopChild, run: (signal?: AbortSignal) => runBackupOperations(configPath, {bindings, signal}), request: () => get(gatePort, '/', headers), get pid() {return child?.pid;}, set clock(v: Date) {clock = v;}, set free(v: bigint) {free = v;}, async stream() {return await new Promise<http.ClientRequest>((r, reject) => {const q = http.get({host: '127.0.0.1', port: gatePort, path: '/sse', headers, agent: false}, s => {s.once('data', () => r(q)); s.on('error', () => undefined);}); q.on('error', reject);});}, async cleanup() {if (child) await get(port, '/release').catch(() => undefined); await proxy.close().catch(() => undefined); await stopChild(); await fs.rm(root, {recursive: true, force: true});}}; roots.push(f); return f;
}
afterEach(async () => {vi.restoreAllMocks(); for (const f of roots.splice(0)) await f.cleanup();});

describe('explicit active-gated scheduled operations', () => {
  it('settles the actual CLI entry through a synthetic coordinator back-import instead of leaving a top-level await cycle', async () => {
    const root = await fs.mkdtemp(resolve('.local/aliyun-deployment-20261011/scheduled-gated-20261012/entry-cycle-')); await fs.chmod(root, 0o700); roots.push({cleanup: () => fs.rm(root, {recursive: true, force: true})});
    const source = await fs.readFile(fileURLToPath(new URL('../scripts/cloud-backup-operations.ts', import.meta.url)), 'utf8'), entryOffset = source.lastIndexOf('\nif (process.argv[1]'); expect(entryOffset).toBeGreaterThan(0); const entry = source.slice(entryOffset);
    // Only this graph is synthetic. The child executes the production entry
    // verbatim, and the old entry must reproduce Node's real exit-13 failure.
    const runGraph = async (name: string, bootstrap: string, outcome: 'complete' | 'reject' | 'unsettled' = 'complete') => {
      const dir = join(root, name); await fs.mkdir(dir, {mode: 0o700}); const main = join(dir, 'cloud-backup-operations.mjs');
      await fs.writeFile(main, `import {pathToFileURL} from 'node:url';import {resolve} from 'node:path';export function publishBackupEvidence(){return 'synthetic-publisher';}async function backupOperationsCli(){const coordinator=await import('./cloud-gated-backup.mjs');try{await coordinator.run();return 0;}finally{process.stdout.write('synthetic-finally-settled\\n');}}\n${bootstrap}`, {mode: 0o600});
      await fs.writeFile(join(dir, 'cloud-gated-backup.mjs'), `import {publishBackupEvidence} from './cloud-backup-operations.mjs';export async function run(){if(publishBackupEvidence()!=='synthetic-publisher')throw Error('synthetic binding');${outcome === 'unsettled' ? 'await new Promise(()=>{});' : 'await new Promise(resolve=>setTimeout(resolve,20));'}${outcome === 'reject' ? "throw Error('synthetic private failure');" : ''}}`, {mode: 0o600});
      const child = spawn(process.execPath, [main], {stdio: ['ignore', 'pipe', 'pipe']}); let stdout = '', stderr = '', timedOut = false; child.stdout.on('data', b => {stdout += b;}); child.stderr.on('data', b => {stderr += b;});
      return await new Promise<{exit: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; timedOut: boolean}>((accept, reject) => {const deadline = setTimeout(() => {timedOut = true; child.kill('SIGKILL');}, 3000); child.once('error', error => {clearTimeout(deadline); reject(error);}); child.once('close', (exit, signal) => {clearTimeout(deadline); accept({exit, signal, stdout, stderr, timedOut});});});
    };
    const old = await runGraph('old-tla', "if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exitCode = await backupOperationsCli(process.argv.slice(2));"); expect(old).toMatchObject({exit: 13, signal: null, stdout: '', timedOut: false});
    const current = await runGraph('current-entry', entry); expect(current).toMatchObject({exit: 0, signal: null, stdout: 'synthetic-finally-settled\n', stderr: '', timedOut: false});
    const failure = await runGraph('safe-failure', entry, 'reject'); expect(failure).toMatchObject({exit: 1, signal: null, stdout: 'synthetic-finally-settled\n', stderr: '', timedOut: false}); expect(failure.stderr).not.toContain('private');
    const unsettled = await runGraph('unsettled-no-handles', entry, 'unsettled'); expect(unsettled).toMatchObject({exit: 1, signal: null, stdout: '', stderr: '', timedOut: false});
  });
  it('keeps the original parser strictly v1 and accepts only fixed v2 pins/mode', async () => {
    const f = await fixture(); expect(() => parseBackupOperationsConfig(f.config)).toThrow(/^E_/); expect(parseActiveGatedBackupOperationsConfig(f.config)).toMatchObject({format: 'tongzhou-backup-operations-v2', maintenanceWindow: {mode: 'active-gated'}});
    for (const change of [{driver: '/bin/sh'}, {coordinatorPath: '/tmp/driver.ts'}, {coordinatorSha256: {}}, {gatedConfigPath: f.dataRoot}, {maintenanceWindow: {...f.config.maintenanceWindow, mode: 'inactive-only'}}]) expect(() => parseActiveGatedBackupOperationsConfig({...f.config, ...change})).toThrow(/^E_/);
  });
  it('runs the real fixed coordinator, backup and independent restore within one Ops job', async () => {
    const f = await fixture(), pid = f.pid, r = await f.run(); expect(r).toMatchObject({format: 'tongzhou-backup-operation-v2', status: 'complete', statusSaved: true, lockRetained: false, gateRecovery: 'reopened', backupVerified: true, verificationVerified: true}); expect(f.pid).not.toBe(pid); expect(await f.request()).toBe(200); expect(f.calls.stop).toHaveBeenCalledTimes(1); expect(f.calls.start).toHaveBeenCalledTimes(1);
    const job = join(f.backupsRoot, `job-${r.jobId}`), status = await json(join(job, 'status.json')), core = await json(join(job, 'core-receipt.json')), actual = join(f.managementRoot, `result-${r.gatedJobId}.json`); expect(status.gatedReceiptSha256).toBe(await fileHash(actual)); expect(core).toMatchObject({initialState: 'active', stopCalled: true, startCalled: true, serviceRecovery: 'restored'}); expect((await json(actual)).core).toEqual(core);
  });
  it('keeps the original coordinator and gate usable with independently pinned backup code', async () => {
    const f=await fixture(true,true), first=await f.run();f.clock=new Date(clockStart.getTime()+1000);const second=await f.run();
    expect(first).toMatchObject({status:'complete',sourceIdentity:sid,gateRecovery:'reopened'});expect(second).toMatchObject({status:'complete',sourceIdentity:sid,gateRecovery:'reopened'});
    expect(f.calls.stop).toHaveBeenCalledTimes(2);expect(f.calls.start).toHaveBeenCalledTimes(2);expect(await f.request()).toBe(200);
    expect(await verifiedRetentionCandidates(f.config,{configurationIdentity:digest(await fs.readFile(f.configPath)),sourceIdentity:sid},uid,uid)).toEqual([first.jobId]);
  });
  it('refuses a fresh closed gate without claiming an owner or opening it', async () => {
    const f = await fixture(false), r = await f.run(); expect(r.status).toBe('failed'); expect(r.lockRetained).toBe(true); expect(r.alertSaved).toBe(true); expect(f.calls.stop).not.toHaveBeenCalled(); expect(f.calls.start).not.toHaveBeenCalled(); expect((await f.status()).mode).toBe('closed'); expect((await fs.readdir(f.managementRoot)).some(n => n.startsWith('owner-'))).toBe(false);
  });
  it('rejects budget and real-window failures before any service or copy action', async () => {
    const f = await fixture(); f.free = 1n; expect(await f.run()).toMatchObject({status: 'failed', error: 'E_DISK_SPACE', jobId: null, alertSaved: true, lockRetained: false}); f.clock = new Date('2026-10-12T20:00:00Z'); expect(await f.run()).toMatchObject({error: 'E_OUTSIDE_MAINTENANCE_WINDOW', jobId: null}); expect(f.calls.stop).not.toHaveBeenCalled(); expect(f.calls.backup).not.toHaveBeenCalled(); expect(await f.request()).toBe(200);
  });
  it('counts committed data still in the WAL before stopping the active service', async () => {
    const f = await fixture(), originalPid = f.pid, writer = new DatabaseSync(join(f.dataRoot, 'data/workbench.sqlite'));
    try {
      writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
      const row = writer.prepare("SELECT id,body FROM objects WHERE kind='document' LIMIT 1").get() as {id: string; body: string};
      const document = {...JSON.parse(row.body), content: 'x'.repeat(4 * 1024 * 1024)};
      writer.prepare('UPDATE objects SET body=? WHERE id=?').run(JSON.stringify(document), row.id);
      const main = await fs.stat(join(f.dataRoot, 'data/workbench.sqlite')), wal = await fs.stat(join(f.dataRoot, 'data/workbench.sqlite-wal'));
      expect(main.size).toBeLessThan(1024 * 1024); expect(wal.size).toBeGreaterThan(4 * 1024 * 1024);
      f.config.budget.maxJobBytes = 24 * 1024 * 1024; await f.save();
      expect(await f.run()).toMatchObject({status: 'failed', error: 'E_JOB_BUDGET', jobId: null, alertSaved: true, lockRetained: false});
      expect(f.calls.stop).not.toHaveBeenCalled(); expect(f.calls.start).not.toHaveBeenCalled(); expect(f.calls.backup).not.toHaveBeenCalled(); expect(f.calls.restore).not.toHaveBeenCalled();
      expect(f.pid).toBe(originalPid); expect(await f.status()).toMatchObject({mode: 'open', activeRequests: 0}); expect(await f.request()).toBe(200);
      expect(JSON.parse((writer.prepare('SELECT body FROM objects WHERE id=?').get(row.id) as {body: string}).body).content).toHaveLength(4 * 1024 * 1024);
    } finally {writer.close();}
  });
  it('really backs up and verifies a 20MiB bound attachment within a 58MiB job, then restores the active gate',async()=>{
    const f=await fixture(),user=randomUUID(),conversation=randomUUID(),membership=randomUUID(),message=randomUUID(),attachment=randomUUID(),at=new Date().toISOString(),bytes=Buffer.alloc(20*1024**2,0x61);
    const s=new Store(join(f.dataRoot,'data'));try{
      s.put('user',{id:user,username:'容量合成用户',disabled:true});s.put('social_conversation',{id:conversation,kind:'group',ownerId:user,lastSeq:1});s.put('social_membership',{id:membership,conversationId:conversation,userId:user,role:'owner',joinedSeq:0});s.put('social_message',{id:message,conversationId:conversation,membershipId:membership,authorId:user,seq:1,text:'合成容量验证',attachmentIds:[attachment]});
      s.put('social_attachment',{id:attachment,conversationId:conversation,membershipId:membership,uploaderId:user,messageId:message,state:'bound',name:'容量.csv',mime:'text/csv',kind:'file',size:bytes.length,hash:digest(bytes),createdAt:at,expiresAt:at});
    }finally{s.close();}
    const file=`social-attachments/${attachment}/original`;await fs.mkdir(join(f.dataRoot,'social-attachments',attachment),{recursive:true,mode:0o700});await fs.writeFile(join(f.dataRoot,file),bytes,{mode:0o600});f.config.budget.maxJobBytes=58*1024**2;await f.save();const pid=f.pid;
    const result=await f.run();expect(result).toMatchObject({status:'complete',backupVerified:true,verificationVerified:true,gateRecovery:'reopened',lockRetained:false});expect(f.calls.stop).toHaveBeenCalledTimes(1);expect(f.calls.start).toHaveBeenCalledTimes(1);expect(f.calls.backup).toHaveBeenCalledTimes(1);expect(f.calls.restore).toHaveBeenCalledTimes(1);expect(f.pid).not.toBe(pid);expect(await f.request()).toBe(200);
    for(const tree of ['backup','verification']){const p=join(f.backupsRoot,`job-${result.jobId}`,tree,file);expect((await fs.stat(p)).size).toBe(bytes.length);expect(await fileHash(p)).toBe(digest(bytes));}
    expect(BigInt(result.storedBytes!)).toBeLessThan(BigInt(f.config.budget.maxJobBytes));expect(await fileHash(join(f.dataRoot,file))).toBe(digest(bytes));
  },30000);
  it('allows required service/admission recovery after the copy guard discovers an expired window', async () => {
    const f = await fixture(); const stop = f.adapters.stop; f.adapters.stop = async s => {await stop(s); f.clock = new Date('2026-10-12T20:00:00Z');}; const r = await f.run(); expect(r).toMatchObject({status: 'failed', error: 'E_OUTSIDE_MAINTENANCE_WINDOW', gateRecovery: 'reopened', alertSaved: true, lockRetained: false}); expect(f.calls.start).toHaveBeenCalledTimes(1); expect(f.calls.backup).not.toHaveBeenCalled(); expect(await f.request()).toBe(200);
  });
  it('reports a persistent failure alert after actual filesystem EACCES while backend and admission recover', async () => {
    const f = await fixture(), denied = join(f.root, 'synthetic-denied-input'); await fs.writeFile(denied, 'synthetic permission fault', {mode: 0o600}); await fs.chmod(denied, 0o000); f.adapters.backup = async () => {await fs.readFile(denied);}; const r = await f.run(); expect(r).toMatchObject({status: 'failed', error: 'E_BACKUP_FAILED', gateRecovery: 'reopened', coreError: 'E_BACKUP_FAILED', alertSaved: true, lockRetained: false}); expect(await f.request()).toBe(200); expect(f.calls.start).toHaveBeenCalledTimes(1); expect((await fs.readdir(join(f.operationsRoot, 'alerts'))).length).toBe(1); expect(JSON.stringify(r)).not.toContain(denied);
  });
  it('cancels a bounded real SSE drain without stop/copy and leaves a failed job and alert', async () => {
    const f = await fixture(), held = await f.stream(), r = await f.run(); expect(r).toMatchObject({status: 'failed', error: 'E_DRAIN_DEADLINE', gateRecovery: 'cancelled', alertSaved: true, lockRetained: false}); expect(await f.status()).toMatchObject({mode: 'open', activeRequests: 1}); expect(f.calls.stop).not.toHaveBeenCalled(); expect(f.calls.backup).not.toHaveBeenCalled(); held.destroy();
  });
  it('waits for an actual pending copy on cancellation and preserves the failed recovered evidence', async () => {
    const f = await fixture(), enter = deferred(), release = deferred(), cancel = new AbortController(); f.adapters.backup = async (root, target) => {enter.resolve(); await release.promise; return backup(root, target);}; let settled = false; const task = f.run(cancel.signal).then(r => {settled = true; return r;}); await enter.promise; cancel.abort(); await new Promise(r => setTimeout(r, 25)); expect(settled).toBe(false); expect(f.calls.start).not.toHaveBeenCalled(); release.resolve(); const r = await task; expect(r).toMatchObject({status: 'failed', error: 'E_CANCELLED', gateRecovery: 'reopened', alertSaved: true}); expect(await f.request()).toBe(200); expect(f.calls.start).toHaveBeenCalledTimes(1);
  });
  it('keeps an Ops blocker for unknown coordination and refuses the next job without repeating actions', async () => {
    const f = await fixture(), store = new Store(join(f.dataRoot, 'data')); store.put('goal_assignment', {id: randomUUID(), state: 'unknown', synthetic: true}); store.close(); const r = await f.run(); expect(r).toMatchObject({status: 'failed', error: 'E_WORK_UNKNOWN', lockRetained: true, gateRecovery: 'not-required', alertSaved: true}); expect(f.calls.stop).not.toHaveBeenCalled(); expect(f.calls.backup).not.toHaveBeenCalled(); expect((await f.run()).error).toBe('E_OPERATIONS_LOCK_HELD'); expect((await f.status()).mode).toBe('open');
  });
  it('retains an Ops blocker when the real backend exits between preflight and coordinator initial observation', async () => {
    const f = await fixture(), inspect = f.adapters.inspect; let calls = 0; f.adapters.inspect = async () => {if (++calls === 2) await f.stopChild(); return inspect();}; const r = await f.run(); expect(r).toMatchObject({status: 'failed', error: 'E_GATED_BACKEND_UNCONFIRMED', gateRecovery: 'not-required', lockRetained: true, alertSaved: true}); expect(f.calls.stop).not.toHaveBeenCalled(); expect(f.calls.start).not.toHaveBeenCalled(); expect(f.calls.backup).not.toHaveBeenCalled(); expect((await f.status()).mode).toBe('open'); expect((await f.run()).error).toBe('E_OPERATIONS_LOCK_HELD');
  });
  it('validates retained candidates against the exact management receipt and separates v1 formats', async () => {
    const f = await fixture(), first = await f.run(); f.clock = new Date(clockStart.getTime() + 60000); const second = await f.run(); expect(first.status).toBe('complete'); expect(second.status).toBe('complete'); const identity = {configurationIdentity: digest(await fs.readFile(f.configPath)), sourceIdentity: sid}; expect(await verifiedRetentionCandidates(f.config, identity, uid, uid)).toEqual([first.jobId]);
    const actual = join(f.managementRoot, `result-${first.gatedJobId}.json`), receipt = await json(actual); receipt.jobId = randomUUID(); await fs.writeFile(actual, JSON.stringify(receipt), {mode: 0o600}); const firstStatusPath = join(f.backupsRoot, `job-${first.jobId}`, 'status.json'), firstStatus = await json(firstStatusPath); firstStatus.gatedReceiptSha256 = await fileHash(actual); await fs.writeFile(firstStatusPath, JSON.stringify(firstStatus), {mode: 0o600}); expect(await verifiedRetentionCandidates(f.config, identity, uid, uid)).toEqual([]); expect(await fs.lstat(join(f.backupsRoot, `job-${first.jobId}`))).toBeTruthy();
    const newest = join(f.backupsRoot, `job-${second.jobId}`), marker = await json(join(newest, 'job.json')); marker.format = 'tongzhou-backup-job-v1'; await fs.writeFile(join(newest, 'job.json'), JSON.stringify(marker), {mode: 0o600}); expect(await verifiedRetentionCandidates(f.config, identity, uid, uid)).toEqual([]);
  });
  it('generates only an uninstalled v2 maintenance unit with exact elevation-compatible runtime and four private data roots', async () => {
    const f = await fixture(), files = renderActiveGatedBackupTimer(f.config, f.profile, f.configPath, f.gated); expect(files.unit).toBe('tongzhou-scheduled-synthetic-cold-backup-active-gated'); expect(files.service).toContain('NoNewPrivileges=no\n'); expect(files.service).toContain(`RuntimeDirectory=${files.unit}\nRuntimeDirectoryMode=0700`); expect(files.service).toContain(`NODE_COMPILE_CACHE=/run/${files.unit}/node`); expect(files.service).toContain(f.managementRoot); expect(files.service).not.toMatch(/CapabilityBoundingSet|PrivateUsers|PrivateNetwork|ProtectProc|prepare-owner|open-prepared/); expect(files.timer).toContain('Persistent=false'); expect(files.timer).toContain('03:30:00 Asia/Shanghai');
    const output = join(f.root, 'timer'); expect(await prepareBackupTimer(f.configPath, output, f.bindings)).toMatchObject({format: 'tongzhou-backup-timer-preparation-v2', installed: false, enabled: false}); expect(await fs.readFile(join(output, `${files.unit}.service`), 'utf8')).toBe(files.service); expect(f.calls.stop).not.toHaveBeenCalled();
  });
});
