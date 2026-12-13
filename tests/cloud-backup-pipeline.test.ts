import {afterEach, describe, expect, it, vi} from 'vitest';
import fs from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {createHash, randomUUID,generateKeyPairSync} from 'node:crypto';
import {join, resolve} from 'node:path';
import childProcess from 'node:child_process';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {DatabaseSync} from 'node:sqlite';

const {runBackupPipeline: run, backupPipelineCli: cli, inspectBackupPipeline: inspect, backupPipelineCheckExitCode: checkExit} = await import(new URL('../scripts/cloud-backup-pipeline.mjs', import.meta.url).href);
const roots: string[] = [];
const sha = (b: any) => createHash('sha256').update(b).digest('hex');
const json = (x: any) => JSON.stringify(x) + '\n';
const read = async (p: string) => JSON.parse(await fs.readFile(p, 'utf8'));
const exists = async (p: string) => fs.lstat(p).then(() => true, () => false);
let nodeHash: Promise<string> | undefined;
const actualNodeHash = () => nodeHash ??= (async () => {const h = createHash('sha256'); for await (const b of createReadStream(process.execPath)) h.update(b); return h.digest('hex');})();
const report = (value: any, overrides = {}) => ({closed: true, pid: 2468, exitCode: 0, signal: null, spawnError: false, outputError: null, stdoutBytes: Buffer.byteLength(json(value)), stderrBytes: 0, stderrSha256: sha(''), outputSha256: sha(json(value)), value, ...overrides});
async function fixture() {
  const base = resolve('.local/test-cloud-backup-pipeline'); await fs.mkdir(base, {recursive: true, mode: 0o700});
  const root = await fs.mkdtemp(join(base, 'synthetic-')); roots.push(root);
  for (const d of ['state', 'source', 'source/scripts', 'source/node_modules', 'source/node_modules/tsx', 'source/node_modules/tsx/dist', 'data', 'data/data', 'ops', 'backups', 'outbox', 'delivery', 'config']) await fs.mkdir(join(root, d), {mode: 0o700});
  const dbPath = join(root, 'data/data/workbench.sqlite'), db = new DatabaseSync(dbPath);
  try {db.exec('CREATE TABLE objects(id TEXT,kind TEXT,body TEXT); PRAGMA user_version=22;');} finally {db.close();}
  await fs.chmod(dbPath, 0o600);
  const write = async (p: string, value: any) => {const b = typeof value === 'string' ? value : json(value); await fs.writeFile(p, b, {mode: 0o600}); return sha(b);};
  const source = join(root, 'source'), node = {path: process.execPath, sha256: await actualNodeHash()}, sid = sha(JSON.stringify([node.path, node.sha256, source, 'a'.repeat(64)])), cid = 'c'.repeat(64), recipient = 'd'.repeat(64);
  const profilePath = join(root, 'config/profile.json'), profileSha256 = await write(profilePath, {expectedDatabaseSchemaVersion:22,serviceUid: process.getuid!(), nodePath: node.path, nodeSha256: node.sha256, workingDirectory: source, dataRoot: join(root, 'data'), publicSourceManifestSha256: 'a'.repeat(64)});
  const operations = {entryPath: join(source, 'scripts/cloud-backup-operations.ts'), entrySha256: '', configPath: join(root, 'config/operations.json'), configSha256: '', loaderPath: join(source, 'node_modules/tsx/dist/loader.mjs'), loaderSha256: ''};
  operations.entrySha256 = await write(operations.entryPath, '// synthetic backup entry\n'); operations.loaderSha256 = await write(operations.loaderPath, '// synthetic loader\n');
  operations.configSha256 = await write(operations.configPath, {format: 'tongzhou-backup-operations-v2', profilePath, profileSha256, serviceConfigurationIdentity: cid, dataRoot: join(root, 'data'), operationsRoot: join(root, 'ops'), backupsRoot: join(root, 'backups'), budget: {maxJobBytes: 32 * 1024 ** 2, maxStoredBytes: 64 * 1024 ** 2, minimumFreeBytes: 1024 ** 2}, retainSuccessful: 7});
  const outbox = {entryPath: join(source, 'scripts/cloud-backup-outbox.mjs'), entrySha256: '', configPath: join(root, 'config/outbox.json'), configSha256: ''}; outbox.entrySha256 = await write(outbox.entryPath, '// synthetic outbox entry\n');
  outbox.configSha256 = await write(outbox.configPath, {format: 'tongzhou-encrypted-backup-outbox-v1', operationsConfigPath: operations.configPath, operationsConfigSha256: operations.configSha256, expectedSourceIdentity: sid, expectedServiceConfigurationIdentity: cid, recipientSpkiSha256: recipient, outboxRoot: join(root, 'outbox'), maxJobBytes: 1024 ** 2, maxStoredBytes: 8 * 1024 ** 2, minFreeBytes: 1024 ** 2});
  const deliveryRaw = {format: 'tongzhou-encrypted-backup-delivery-v1', sourceOutboxRoot: join(root, 'outbox'), deliveryRoot: join(root, 'delivery'), publisherUid: process.getuid!(), deliveryGid: process.getgid!(), expectedOutboxConfigSha256: outbox.configSha256, expectedOperationsConfigSha256: operations.configSha256, expectedSourceIdentity: sid, expectedServiceConfigurationIdentity: cid, recipientSpkiSha256: recipient, maxItemBytes: 1024 ** 2, maxStoredBytes: 8 * 1024 ** 2, minFreeBytes: 1024 ** 2};
  const delivery = {entryPath: join(source, 'scripts/cloud-backup-delivery.mjs'), entrySha256: '', configPath: join(root, 'config/delivery.json'), configSha256: '', configurationIdentity: sha(JSON.stringify(deliveryRaw))}; delivery.entrySha256 = await write(delivery.entryPath, '// synthetic delivery entry\n'); delivery.configSha256 = await write(delivery.configPath, deliveryRaw);
  const dependency = join(source, 'scripts/cloud-backup-envelope.mjs'), dependencyHash = await write(dependency, '// synthetic dependency\n');
  const config = {format: 'tongzhou-backup-pipeline-v1', stateRoot: join(root, 'state'), publisherUid: process.getuid!(), sourceIdentity: sid, serviceConfigurationIdentity: cid, recipientSpkiSha256: recipient, deadlineMs: 60000, pipelineSha256: sha(await fs.readFile(resolve('scripts/cloud-backup-pipeline.mjs'))), node, operations, outbox, delivery, dependencies: [{path: dependency, sha256: dependencyHash}]};
  const jobId: string = randomUUID(), binding = {jobId, operationsConfigSha256: operations.configSha256, sourceIdentity: sid, serviceConfigurationIdentity: cid, backupManifestSha256: 'b'.repeat(64), outboxConfigSha256: outbox.configSha256};
  const backup = {format: 'tongzhou-backup-operation-v2', status: 'complete', jobId, configurationIdentity: operations.configSha256, sourceIdentity: sid, serviceConfigurationIdentity: cid, statusSaved: true, backupVerified: true, verificationVerified: true, lockRetained: false, error: null, coreError: null, gateRecovery: 'reopened'};
  const ready = {format: 'tongzhou-encrypted-backup-outbox-ready-v1', status: 'ready', itemId: sha(JSON.stringify({...binding, recipientSpkiSha256: recipient})), binding, recipientSpkiSha256: recipient, envelopeBytes: 1234, envelopeSha256: 'e'.repeat(64), plaintextBytes: 1000, plaintextSha256: 'f'.repeat(64), archiveChildExits: [{exitCode: 0, signal: null, spawnError: false}, {exitCode: 0, signal: null, spawnError: false}]};
  const published = {...ready, format: 'tongzhou-encrypted-backup-delivery-item-v1', deliveryConfigurationSha256: delivery.configurationIdentity, gcmAuthenticated: false, delivery: 'awaiting-retrieval', configurationAuthority: 'root-owned-fixed-file'};
  const runner = vi.fn(async (_c: any, _ctx: any, stage: string, _argument?: string) => report(stage === 'backup' ? backup : stage === 'outbox' ? ready : published));
  return {root, config, runner, options: {bindings: {synthetic: true, runStage: runner}}, backup, ready, published, dependency, profilePath, lock: join(root, 'state/.pipeline.lock'), attempt: (id: string) => join(root, 'state/attempt-' + id)};
}
afterEach(async () => {vi.restoreAllMocks(); for (const root of roots.splice(0)) await fs.rm(root, {recursive: true, force: true});});

// Real private config, file identity, persistence and recovery records. Stage
// services are explicit synthetic boundaries; no systemd, real backup or AI.
describe.skipIf(process.platform === 'win32')('fixed backup publication chain, synthetic stages', () => {
  it.each([21,23])('refuses a schema%s source under the pinned schema22 profile before any backup child',async schema=>{
    const f=await fixture(),db=new DatabaseSync(join(f.root,'data/data/workbench.sqlite'));try{db.exec(`PRAGMA user_version=${schema}`);}finally{db.close();}
    await expect(inspect(f.config,{bindings:{synthetic:true}})).rejects.toMatchObject({code:'E_PIPELINE_CAPACITY_SCHEMA'});
    expect(await run(f.config,f.options)).toMatchObject({status:'failed',error:'E_PIPELINE_CAPACITY_SCHEMA',backupJobId:null,childStages:[],lockRetained:false});expect(f.runner).not.toHaveBeenCalled();
  });
  it('candidate retention preflight refuses before backup/admission/child when cloud one-plus-one budget is missing',async()=>{
    const f=await fixture(),ops=await read(f.config.operations.configPath),outbox=await read(f.config.outbox.configPath),delivery=await read(f.config.delivery.configPath),recovery=join(f.root,'candidate-recovery'),registry=join(f.root,'candidate-registry');
    await fs.mkdir(recovery,{mode:0o700});await fs.mkdir(registry,{mode:0o700});await fs.chmod(delivery.deliveryRoot,0o2750);const pair=generateKeyPairSync('ed25519');
    const candidatePolicy={format:'tongzhou-backup-candidate-policy-v1',role:'cloud',copyRoot:delivery.deliveryRoot,registryRoot:registry,capacityRoots:{original:ops.dataRoot,'working-backup':ops.backupsRoot,recovery,outbox:outbox.outboxRoot,delivery:delivery.deliveryRoot},maxSourceBytes:1024**2,maxCipherBytes:2*1024**2,maxStoredBytes:1024**2,minimumFreeBytes:1024**2,recipientSpkiSha256:f.config.recipientSpkiSha256,signerPublicKey:String(pair.publicKey.export({format:'pem',type:'spki'})),signerSpkiSha256:sha(pair.publicKey.export({format:'der',type:'spki'})),deletionEnabled:false};
    const c={...f.config,candidatePolicy},checked=await inspect(c,{bindings:{synthetic:true}});expect(checked.capacity.candidatePolicy).toMatchObject({ready:false,requiredRecoverable:1,reservedSlots:2});expect(checked.capacity.reasons).toContain('E_POLICY_RETENTION_BUDGET');expect(checkExit(checked)).toBe(1);const result=await run(c,f.options);expect(result).toMatchObject({status:'failed',error:'E_POLICY_RETENTION_BUDGET',backupJobId:null,childStages:[],lockRetained:false});expect(f.runner).not.toHaveBeenCalled();
  });
  it('installation check starts no child and writes no state or lock', async () => {
    const f = await fixture(); expect(await inspect(f.config, {bindings: {synthetic: true}})).toMatchObject({status: 'checked', childStarted: false, backupStarted: false, lockPresent: false, delivery: 'configured-not-run', capacity: {ready: true, childStarted: false, retention: {requestedSuccessful: 7, deletionEnabled: false, minimumCountGuaranteed: false}}});
    expect(f.runner).not.toHaveBeenCalled(); expect(await fs.readdir(f.config.stateRoot)).toEqual([]);
  });
  it('runs the three exact stages once and settles only after durable publication', async () => {
    const f = await fixture(), r = await run(f.config, f.options);
    expect(r).toMatchObject({status: 'complete', backupJobId: f.backup.jobId, itemId: f.ready.itemId, publicationPending: false, unknown: false, recordSaved: true, settledSaved: true, lockRetained: false, gcmAuthenticated: false, remoteAcknowledged: false, evidenceAuthority: 'synthetic-stage-boundaries'});
    expect(f.runner.mock.calls.map(x => [x[2], x[3]])).toEqual([['backup', undefined], ['outbox', f.backup.jobId], ['delivery', f.ready.itemId]]);
    expect((await read(join(f.attempt(r.attemptId), 'result.json'))).lockRetained).toBe(true); expect((await read(join(f.attempt(r.attemptId), 'settled.json'))).lockReleased).toBe(true); expect(await exists(f.lock)).toBe(false);
  });
  it('waits for backup closure before encrypting and prevents another attempt while held', async () => {
    const f = await fixture(); let finish!: (r: any) => void; f.runner.mockImplementationOnce(() => new Promise(r => {finish = r;}));
    const work = run(f.config, f.options); await vi.waitFor(() => expect(f.runner).toHaveBeenCalledTimes(1)); expect(await exists(f.lock)).toBe(true);
    await expect(run(f.config, f.options)).rejects.toMatchObject({code: 'E_PIPELINE_BUSY'}); expect(f.runner).toHaveBeenCalledTimes(1);
    finish(report(f.backup)); expect((await work).status).toBe('complete');
  });
  it('known backup failure never encrypts; a later explicit scheduled attempt is a new operation', async () => {
    const f = await fixture(); f.runner.mockResolvedValueOnce(report({format: f.backup.format, status: 'failed', error: 'E_STORAGE_BUDGET', jobId: f.backup.jobId, lockRetained: false, gateRecovery: 'not-required'}, {exitCode: 1}));
    const r = await run(f.config, f.options); expect(r).toMatchObject({status: 'failed', error: 'E_STORAGE_BUDGET', backupJobId: f.backup.jobId, publicationPending: false, unknown: false, lockRetained: false}); expect(f.runner).toHaveBeenCalledTimes(1);
    expect((await run(f.config, f.options)).status).toBe('complete');
  });
  it('retains a completed backup after an outbox failure and explicitly resumes only publication', async () => {
    const f = await fixture(); f.runner.mockImplementationOnce(async () => report(f.backup)).mockImplementationOnce(async () => report({format: 'tongzhou-encrypted-backup-outbox-error-v1', status: 'failed', error: 'E_STORAGE_FULL', delivery: 'not-configured'}, {exitCode: 1}));
    const r = await run(f.config, f.options); expect(r).toMatchObject({publicationPending: true, backupJobId: f.backup.jobId, unknown: false, lockRetained: false});
    await expect(run(f.config, f.options)).rejects.toMatchObject({code: 'E_PIPELINE_PUBLICATION_PENDING'});
    const fixed = await run(f.config, {...f.options, resumeAttemptId: r.attemptId}); expect(fixed).toMatchObject({status: 'complete', resumedFrom: r.attemptId, backupJobId: f.backup.jobId});
    expect(f.runner.mock.calls.map(x => x[2])).toEqual(['backup', 'outbox', 'outbox', 'delivery']);
    expect(await exists(join(f.attempt(r.attemptId), 'resolved.json'))).toBe(true); expect((await run(f.config, f.options)).status).toBe('complete');
  });
  it('multiple known publication failures remain recoverable by the same original attempt', async () => {
    const f = await fixture(), failure = report({format: 'tongzhou-encrypted-backup-delivery-error-v1', status: 'failed', error: 'E_STORAGE_FULL', delivery: 'not-exported'}, {exitCode: 1});
    f.runner.mockImplementation(async (_c, _ctx, stage) => stage === 'delivery' ? failure : report(stage === 'backup' ? f.backup : f.ready));
    const r = await run(f.config, f.options); expect(r.publicationPending).toBe(true);
    expect((await run(f.config, {...f.options, resumeAttemptId: r.attemptId})).publicationPending).toBe(true);
    f.runner.mockImplementation(async (_c, _ctx, stage) => report(stage === 'backup' ? f.backup : stage === 'outbox' ? f.ready : f.published));
    expect((await run(f.config, {...f.options, resumeAttemptId: r.attemptId})).status).toBe('complete'); expect(f.runner.mock.calls.filter(x => x[2] === 'backup')).toHaveLength(1);
    await expect(run(f.config, {...f.options, resumeAttemptId: r.attemptId})).rejects.toMatchObject({code: 'E_PIPELINE_ALREADY_RESOLVED'});
  });
  it.each(['signal', 'malformed', 'unclosed', 'late-exit'])('keeps an unknown %s child locked without another operation', async kind => {
    const f = await fixture(); f.runner.mockResolvedValueOnce(report(f.backup, kind === 'signal' ? {exitCode: null, signal: 'SIGKILL'} : kind === 'malformed' ? {value: null, outputError: 'E_PIPELINE_OUTPUT'} : kind === 'unclosed' ? {closed: false} : {exitCode: 1}));
    const r = await run(f.config, f.options); expect(r).toMatchObject({status: 'failed', unknown: true, lockRetained: true}); expect(f.runner).toHaveBeenCalledTimes(1); await expect(run(f.config, f.options)).rejects.toMatchObject({code: 'E_PIPELINE_BUSY'});
  });
  it('fails closed on an explicitly retained operations lock', async () => {
    const f = await fixture(); f.runner.mockResolvedValueOnce(report({format: f.backup.format, status: 'failed', error: 'E_OPERATIONS_LOCK_HELD', lockRetained: true}, {exitCode: 1}));
    expect(await run(f.config, f.options)).toMatchObject({unknown: true, lockRetained: true});
  });
  it('does not claim a committed-but-uncertain delivery error was published', async () => {
    const f = await fixture(); f.runner.mockImplementation(async (_c, _ctx, stage) => report(stage === 'backup' ? f.backup : stage === 'outbox' ? f.ready : {format: 'tongzhou-encrypted-backup-delivery-error-v1', status: 'exported', error: 'E_LOCK_RELEASE_UNCERTAIN', itemId: f.ready.itemId, delivery: 'awaiting-retrieval'}, stage === 'delivery' ? {exitCode: 1} : {}));
    expect(await run(f.config, f.options)).toMatchObject({status: 'failed', unknown: true, publicationPending: true, lockRetained: true, delivery: 'not-published'});
  });
  it.each(['job', 'binding', 'cipher', 'recipient', 'delivery-identity'])('rejects the wrong %s without extending success evidence', async field => {
    const f = await fixture();
    if (field === 'job') f.backup.jobId = 'not-a-job';
    if (field === 'binding') f.ready.binding.sourceIdentity = '1'.repeat(64);
    if (field === 'cipher') f.published.envelopeSha256 = '1'.repeat(64);
    if (field === 'recipient') f.ready.recipientSpkiSha256 = '1'.repeat(64);
    if (field === 'delivery-identity') f.published.deliveryConfigurationSha256 = '1'.repeat(64);
    const r = await run(f.config, f.options); expect(r.status).toBe('failed'); expect(r.unknown).toBe(true); expect(await exists(f.lock)).toBe(true);
  });
  it('stops if a pinned dependency changes while the backup is closing', async () => {
    const f = await fixture(); f.runner.mockImplementationOnce(async () => {await fs.appendFile(f.dependency, '// changed'); return report(f.backup);});
    expect(await run(f.config, f.options)).toMatchObject({status: 'failed', unknown: true, lockRetained: true}); expect(f.runner).toHaveBeenCalledTimes(1);
  });
  it('refuses a changed identity, overlapping state, unknown file, link and unknown lock before spawning', async () => {
    const f = await fixture();
    await expect(run({...f.config, stateRoot: join(f.root, 'data')}, f.options)).rejects.toMatchObject({code: 'E_PIPELINE_OVERLAP'});
    await fs.writeFile(join(f.root, 'state/unmarked'), 'unknown', {mode: 0o600}); await expect(run(f.config, f.options)).rejects.toMatchObject({code: 'E_PIPELINE_CATALOG'}); await fs.unlink(join(f.root, 'state/unmarked'));
    await fs.writeFile(f.lock, 'unknown', {mode: 0o600}); await expect(run(f.config, f.options)).rejects.toMatchObject({code: 'E_PIPELINE_BUSY'}); await fs.unlink(f.lock);
    await run(f.config, f.options); await expect(run({...f.config, deadlineMs: 70000}, f.options)).rejects.toMatchObject({code: 'E_PIPELINE_IDENTITY_CHANGED'});
    const identity = join(f.root, 'state/identity.json'); await fs.rename(identity, identity + '.original'); await fs.symlink(identity + '.original', identity); await expect(run(f.config, f.options)).rejects.toMatchObject({code: 'E_PIPELINE_CATALOG'});
  });
  it('missing or corrupt settlement cannot be bypassed by manually removing a lock', async () => {
    const f = await fixture(), r = await run(f.config, f.options); await fs.unlink(join(f.attempt(r.attemptId), 'settled.json'));
    await expect(run(f.config, f.options)).rejects.toMatchObject({code: 'E_PIPELINE_UNFINISHED'}); expect(f.runner).toHaveBeenCalledTimes(3);
  });
  it('a crash while publishing the settled marker leaves a durable unfinished attempt', async () => {
    const f = await fixture(), open = fs.open.bind(fs); vi.spyOn(fs, 'open').mockImplementation(async (p: any, ...args: any[]) => {if (String(p).endsWith('/settled.json')) {throw Object.assign(new Error('synthetic disk full'), {code: 'ENOSPC'});} return (open as any)(p, ...args);});
    const r = await run(f.config, f.options); expect(r).toMatchObject({status: 'failed', error: 'E_STORAGE_FULL', unknown: true, settledSaved: false}); vi.restoreAllMocks();
    await expect(run(f.config, f.options)).rejects.toMatchObject({code: 'E_PIPELINE_UNFINISHED'});
  });
  it('an aborted request stops between stages without regenerating the completed backup', async () => {
    const f = await fixture(), cancel = new AbortController(); f.runner.mockImplementationOnce(async () => {cancel.abort(); return report(f.backup);});
    expect(await run(f.config, {...f.options, signal: cancel.signal})).toMatchObject({status: 'failed', error: 'E_CANCELLED', publicationPending: true, backupJobId: f.backup.jobId}); expect(f.runner).toHaveBeenCalledTimes(1);
  });
  it('records an actual simulated child close, ignoring its earlier complete stdout', async () => {
    const f = await fixture(); let first: any; const spawned: any[] = [];
    vi.spyOn(childProcess, 'spawn').mockImplementation((_cmd: any, argv: any) => {
      const p: any = new EventEmitter(); p.pid = 4567; p.stdout = new PassThrough(); p.stderr = new PassThrough(); p.kill = vi.fn(() => true); spawned.push({p, argv});
      const value = argv.includes('run') ? f.backup : argv.includes('prepare') ? f.ready : f.published;
      setTimeout(() => {p.stdout.write(json(value)); if (!first) first = p; else {p.stdout.end(); p.stderr.end(); p.emit('close', 0, null);}}, 0); return p;
    });
    const work = run(f.config, {bindings: {synthetic: true}}); await vi.waitFor(() => expect(first).toBeDefined()); expect(spawned).toHaveLength(1); expect(await exists(f.lock)).toBe(true);
    first.stdout.end(); first.stderr.end(); first.emit('close', 0, null); expect((await work).status).toBe('complete');
    expect(spawned.map(x => x.argv[0])).toEqual(['--import', f.config.outbox.entryPath, f.config.delivery.entryPath]);
  });
  it('CLI refuses unsupported options and never provides a synthetic-authority bypass', async () => {
    const output: any[] = []; expect(await cli(['run', '--config', '/tmp/synthetic', '--test-owner', '501'], (x: any) => output.push(x))).toBe(1);
    expect(output[0]).toMatchObject({error: 'E_PIPELINE_CLI'});
  });
  it('an unexpectedly rejected stage never clears uncertainty without a close record', async () => {
    const f = await fixture(); f.runner.mockRejectedValueOnce(new Error('synthetic observer lost'));
    const r = await run(f.config, f.options); expect(r).toMatchObject({status: 'failed', unknown: true, lockRetained: true}); expect(await exists(join(f.attempt(r.attemptId), 'backup.closed.json'))).toBe(false);
  });
  it('a missing archive-child report stops as unknown instead of throwing through settlement', async () => {
    const f = await fixture(); f.ready.archiveChildExits = [null, null] as any;
    expect(await run(f.config, f.options)).toMatchObject({status: 'failed', error: 'E_PIPELINE_READY_RESULT', unknown: true, lockRetained: true});
  });
  it('an issuer file replaced during the child invalidates the exact running configuration', async () => {
    const f = await fixture(), path = join(f.root, 'config/pipeline.json'); await fs.writeFile(path, json(f.config), {mode: 0o600}); const before = sha(await fs.readFile(path));
    f.runner.mockImplementationOnce(async () => {await fs.appendFile(path, ' '); return report(f.backup);});
    expect(await run(f.config, {...f.options, configurationFile: {path, sha256: before}})).toMatchObject({status: 'failed', unknown: true, lockRetained: true}); expect(f.runner).toHaveBeenCalledTimes(1);
  });
  it('replaced lock bytes are preserved and cannot make a complete result authoritative', async () => {
    const f = await fixture(); f.runner.mockImplementation(async (_c, _ctx, stage) => {if (stage === 'delivery') await fs.appendFile(f.lock, 'replaced'); return report(stage === 'backup' ? f.backup : stage === 'outbox' ? f.ready : f.published);});
    const r = await run(f.config, f.options); expect(r).toMatchObject({status: 'failed', unknown: true, lockRetained: true}); expect(await exists(join(f.attempt(r.attemptId), 'settled.json'))).toBe(false);
  });
});

// Real POSIX metadata/SQLite, with synthetic stage services. Sparse files below
// exercise size accounting only; they do not prove large real backups or disks.
describe.skipIf(process.platform === 'win32')('independent operator-pinned maintenance inputs',()=>{
  async function independent(f:Awaited<ReturnType<typeof fixture>>){
    const directory=join(f.root,'maintenance'),manifestPath=join(f.root,'config/maintenance-source.json');await fs.mkdir(directory,{mode:0o700});await fs.mkdir(join(directory,'packages'),{mode:0o700});
    const files=[];for(const path of ['scripts/cloud-backup-operations.ts','apps/server/src/main.ts','apps/server/src/service-profile.ts','node_modules/tsx/package.json','node_modules/tsx/dist/loader.mjs','package.json']){const file=join(directory,path);await fs.mkdir(join(file,'..'),{recursive:true,mode:0o700});await fs.writeFile(file,'// synthetic declared file, never execute\n',{mode:0o600});files.push({path,sha256:sha(await fs.readFile(file))});}
    const entry=join(directory,'scripts/cloud-backup-operations.ts'),manifest={format:'tongzhou-public-source-v1',files,links:[]};await fs.writeFile(manifestPath,json(manifest),{mode:0o600});
    const ops=await read(f.config.operations.configPath);ops.maintenanceSource={format:'tongzhou-backup-maintenance-source-v1',workingDirectory:directory,publicSourceManifestPath:manifestPath,publicSourceManifestSha256:sha(json(manifest))};await fs.writeFile(f.config.operations.configPath,json(ops),{mode:0o600});f.config.operations.configSha256=sha(json(ops));f.config.operations.entryPath=entry;f.config.operations.entrySha256=sha(await fs.readFile(entry));
    const out=await read(f.config.outbox.configPath);out.operationsConfigSha256=f.config.operations.configSha256;await fs.writeFile(f.config.outbox.configPath,json(out),{mode:0o600});f.config.outbox.configSha256=sha(json(out));
    const del=await read(f.config.delivery.configPath);del.expectedOperationsConfigSha256=f.config.operations.configSha256;del.expectedOutboxConfigSha256=f.config.outbox.configSha256;await fs.writeFile(f.config.delivery.configPath,json(del),{mode:0o600});f.config.delivery.configSha256=sha(json(del));f.config.delivery.configurationIdentity=sha(JSON.stringify(del));return {directory,manifestPath,entry};
  }
  it('pins an explicit maintenance inventory and fixed entry without rewriting backend identity or starting a child',async()=>{
    const f=await fixture(),sid=f.config.sourceIdentity,profilePath=(await read(f.config.operations.configPath)).profilePath,original=await fs.readFile(profilePath);await independent(f);
    const r=await inspect(f.config,{bindings:{synthetic:true}});expect(r).toMatchObject({status:'checked',sourceIdentity:sid,backupStarted:false,childStarted:false});expect(await fs.readFile(profilePath)).toEqual(original);expect(f.runner).not.toHaveBeenCalled();
  });
  it.each(['manifest','entry','overlap','dependency','unlisted'] as const)('rejects independent maintenance %s before any backup stage',async defect=>{
    const f=await fixture(),m=await independent(f);if(defect==='manifest')await fs.appendFile(m.manifestPath,'\n');if(defect==='entry')f.config.operations.entryPath=join(f.root,'source/scripts/cloud-backup-operations.ts');if(defect==='dependency')await fs.appendFile(join(m.directory,'node_modules/tsx/dist/loader.mjs'),'// changed\n');if(defect==='unlisted')await fs.writeFile(join(m.directory,'scripts/unlisted.mjs'),'// not reviewed\n',{mode:0o600});if(defect==='overlap'){const ops=await read(f.config.operations.configPath);ops.maintenanceSource.workingDirectory=join(f.root,'data');await fs.writeFile(f.config.operations.configPath,json(ops),{mode:0o600});f.config.operations.configSha256=sha(json(ops));}
    await expect(inspect(f.config,{bindings:{synthetic:true}})).rejects.toThrow(/^E_(PIPELINE|SOURCE)_/);expect(f.runner).not.toHaveBeenCalled();expect(await fs.readdir(f.config.stateRoot)).toEqual([]);
  });
});
describe.skipIf(process.platform === 'win32')('capacity before any backup stage', () => {
  const GiB = 1024 ** 3;
  async function fullSizeBudgets(f: Awaited<ReturnType<typeof fixture>>) {
    const write = async (p: string, value: any) => {const bytes = json(value); await fs.writeFile(p, bytes, {mode: 0o600}); return sha(bytes);};
    const ops = await read(f.config.operations.configPath);
    ops.budget = {maxJobBytes: 16 * GiB, maxStoredBytes: 32 * GiB, minimumFreeBytes: GiB};
    f.config.operations.configSha256 = await write(f.config.operations.configPath, ops);
    const out = await read(f.config.outbox.configPath);
    Object.assign(out, {operationsConfigSha256: f.config.operations.configSha256, maxJobBytes: 5.5 * GiB, maxStoredBytes: 11 * GiB, minFreeBytes: GiB});
    f.config.outbox.configSha256 = await write(f.config.outbox.configPath, out);
    const delivery = await read(f.config.delivery.configPath);
    Object.assign(delivery, {expectedOperationsConfigSha256: f.config.operations.configSha256, expectedOutboxConfigSha256: f.config.outbox.configSha256, maxItemBytes: 5.5 * GiB, maxStoredBytes: 11 * GiB, minFreeBytes: GiB});
    f.config.delivery.configSha256 = await write(f.config.delivery.configPath, delivery);
    f.config.delivery.configurationIdentity = sha(JSON.stringify(delivery));
  }
  async function sparseSelectedData(f: Awaited<ReturnType<typeof fixture>>) {
    const directory = join(f.root, 'data/imports'); await fs.mkdir(directory, {mode: 0o700});
    const file = join(directory, '5GiB-中文 空格.bin'); await fs.writeFile(file, '', {mode: 0o600}); await fs.truncate(file, 5 * GiB);
    const before = await fs.stat(file); expect(before.blocks * 512).toBeLessThan(1024 ** 2);
    return {file, before};
  }
  it('reports budget ceilings without promising archive fit or seven retained snapshots', async () => {
    const f = await fixture(), r = await inspect(f.config, {bindings: {synthetic: true}});
    expect(r.capacity.sourceLimits).toEqual({maximumSelectedRoundedBytesFromBudgets: '1032192', limitingStages: ['outbox', 'delivery'], bound: 'any-composition-upper-bound; ordinary-input-still-reserves-three-copies', archiveFitGuaranteed: false});
    expect(r.capacity.retention).toMatchObject({additionalMaximumReservations: '1', requestedNewMaximumReservationsFit: false, deletionEnabled: false, minimumCountGuaranteed: false});
    expect(f.runner).not.toHaveBeenCalled(); expect(await fs.readdir(f.config.stateRoot)).toEqual([]);
  });
  it('refuses 5GiB selected data with undersized budgets before backup and preserves the sparse source', async () => {
    const f = await fixture(), {file, before} = await sparseSelectedData(f), r = await run(f.config, f.options);
    expect(r).toMatchObject({status: 'failed', error: 'E_PIPELINE_CAPACITY_BACKUP_JOB', unknown: false, childStages: [], backupJobId: null, settledSaved: true, lockRetained: false});
    expect(r.capacity.reasons).toEqual(['E_PIPELINE_CAPACITY_BACKUP_JOB', 'E_PIPELINE_CAPACITY_OUTBOX_JOB', 'E_PIPELINE_CAPACITY_DELIVERY_JOB']);
    expect(f.runner).not.toHaveBeenCalled(); expect(await fs.stat(file)).toMatchObject({ino: before.ino, size: before.size, mtimeMs: before.mtimeMs, blocks: before.blocks});
  });
  it('makes an inspected capacity refusal fail the CLI check result without stopping the app', async () => {
    const f = await fixture(); expect(checkExit(await inspect(f.config, {bindings: {synthetic: true}}))).toBe(0);
    await sparseSelectedData(f); const r = await inspect(f.config, {bindings: {synthetic: true}});
    expect(r).toMatchObject({status: 'checked', capacity: {ready: false}, childStarted: false, backupStarted: false});
    expect(checkExit(r)).toBe(1); expect(f.runner).not.toHaveBeenCalled(); expect(await fs.readdir(f.config.stateRoot)).toEqual([]);
  });
  it('does not return a successful CLI check with an existing unknown pipeline lock', async () => {
    const f = await fixture(); await fs.writeFile(f.lock, 'unknown preserve', {mode: 0o600}); const before = sha(await fs.readFile(f.lock));
    const r = await inspect(f.config, {bindings: {synthetic: true}});
    expect(r).toMatchObject({status: 'checked', lockPresent: true, capacity: {ready: true}, childStarted: false});
    expect(checkExit(r)).toBe(1); expect(sha(await fs.readFile(f.lock))).toBe(before); expect(f.runner).not.toHaveBeenCalled();
    expect(checkExit({...r, lockPresent: undefined})).toBe(1); expect(checkExit(null)).toBe(1);
  });
  it('checks full-size metadata and distinct per-stage budgets while exposing shared-disk retention limits', async () => {
    const f = await fixture(); await fullSizeBudgets(f); const {file, before} = await sparseSelectedData(f);
    const space = await fs.statfs(f.root, {bigint: true}); vi.spyOn(fs, 'statfs').mockImplementation(async () => ({...space, bsize: 4096n, bavail: BigInt(29 * GiB / 4096)}) as any);
    const r = await inspect(f.config, {bindings: {synthetic: true}});
    expect(r.capacity.ready).toBe(true); expect(BigInt(r.capacity.selectedRoundedBytes)).toBeGreaterThanOrEqual(BigInt(5 * GiB));
    expect(r.capacity.sourceLimits).toMatchObject({maximumSelectedRoundedBytesFromBudgets: '5905563648', limitingStages: ['outbox', 'delivery'], bound: 'any-composition-upper-bound; ordinary-input-still-reserves-three-copies', archiveFitGuaranteed: false});
    expect(r.capacity.retention).toMatchObject({additionalMaximumReservations: '1', requestedNewMaximumReservationsFit: false, minimumCountGuaranteed: false});
    expect(r.capacity.retention.reservationLimits.filter((s: any) => s.scope.startsWith('filesystem:'))).toHaveLength(1);
    expect(f.runner).not.toHaveBeenCalled(); expect(await fs.stat(file)).toMatchObject({ino: before.ino, size: before.size, mtimeMs: before.mtimeMs, blocks: before.blocks});
  });
  it('reports zero maximum reservations when retained storage fills a stage and deletes nothing', async () => {
    const f = await fixture(), retained = join(f.root, 'delivery/retained-unknown.bin'); await fs.writeFile(retained, 'keep', {mode: 0o600}); await fs.truncate(retained, 8 * 1024 ** 2);
    const before = await fs.stat(retained), r = await run(f.config, f.options);
    expect(r.capacity.retention).toMatchObject({additionalMaximumReservations: '0', requestedNewMaximumReservationsFit: false, deletionEnabled: false});
    expect(r.childStages).toEqual([]); expect(f.runner).not.toHaveBeenCalled();
    expect(await fs.stat(retained)).toMatchObject({ino: before.ino, size: before.size, blocks: before.blocks});
  });
  it('can inspect a closed WAL database without mistaking SQLite coordination files for data changes', async () => {
    const f = await fixture(), path = join(f.root, 'data/data/workbench.sqlite'), writer = new DatabaseSync(path);
    try {writer.exec('PRAGMA journal_mode=WAL;');} finally {writer.close();}
    const before = sha(await fs.readFile(path)); expect((await inspect(f.config, {bindings: {synthetic: true}})).capacity.ready).toBe(true); expect(sha(await fs.readFile(path))).toBe(before); expect(f.runner).not.toHaveBeenCalled();
  });
  it('still rejects a new ordinary data file added while capacity is being observed', async () => {
    const f = await fixture(), real = fs.statfs.bind(fs); let observed = 0;
    vi.spyOn(fs, 'statfs').mockImplementation(async (...args: any[]) => {
      if (++observed === 2) await fs.writeFile(join(f.root, 'data/data/unexpected.txt'), 'preserve', {mode: 0o600});
      return real(args[0], args[1]) as any;
    });
    const r = await run(f.config, f.options); expect(r.error).toBe('E_PIPELINE_CAPACITY_SOURCE_CHANGED'); expect(r.childStages).toEqual([]); expect(f.runner).not.toHaveBeenCalled();
  });
  it('accepts the configured delivery SGID directory and rejects special permissions elsewhere', async () => {
    const f = await fixture(); await fs.chmod(join(f.root, 'delivery'), 0o2750);
    expect((await inspect(f.config, {bindings: {synthetic: true}})).capacity.ready).toBe(true);
    await fs.mkdir(join(f.root, 'data/imports'), {mode: 0o700}); const bad = join(f.root, 'data/imports/special.bin'); await fs.writeFile(bad, 'x', {mode: 0o600}); await fs.chmod(bad, 0o4600);
    expect((await run(f.config, f.options)).error).toBe('E_PIPELINE_CAPACITY_FILE'); expect(f.runner).not.toHaveBeenCalled();
  });
  it('includes a real pending WAL before the app stop would enlarge the database', async () => {
    const f = await fixture(), dbPath = join(f.root, 'data/data/workbench.sqlite'), writer = new DatabaseSync(dbPath);
    try {
      writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE capacity_payload(data BLOB); INSERT INTO capacity_payload VALUES(zeroblob(9437184));');
      expect((await fs.stat(dbPath + '-wal')).size).toBeGreaterThan(9 * 1024 ** 2); expect((await fs.stat(dbPath)).size).toBeLessThan(1024 ** 2);
      const r = await run(f.config, f.options); expect(r.error).toBe('E_PIPELINE_CAPACITY_BACKUP_JOB'); expect(r.capacity.includesPendingWal).toBe(true); expect(f.runner).not.toHaveBeenCalled(); expect(r.settledSaved).toBe(true);
    } finally {writer.close();}
  });
  it('blocks an over-sized operation before any child or service operation', async () => {
    const f = await fixture(), p = join(f.root, 'data/artifacts'); await fs.mkdir(p, {mode: 0o700});
    const file = join(p, 'metadata-only.bin'); await fs.writeFile(file, '', {mode: 0o600}); await fs.truncate(file, 6 * 1024 ** 2);
    const before = await fs.stat(file); const r = await run(f.config, f.options);
    expect(r).toMatchObject({status: 'failed', error: 'E_PIPELINE_CAPACITY_BACKUP_JOB', unknown: false, backupJobId: null, publicationPending: false, lockRetained: false, settledSaved: true, childStages: [], capacity: {ready: false, childStarted: false}});
    expect(f.runner).not.toHaveBeenCalled(); expect(await fs.readdir(f.attempt(r.attemptId))).not.toContain('backup.started.json'); expect(await fs.stat(file)).toMatchObject({ino: before.ino, size: before.size, mtimeMs: before.mtimeMs});
  });
  it('blocks a source that cannot fit the encrypted stages even though backup budget fits', async () => {
    const f = await fixture(), p = join(f.root, 'data/imports'); await fs.mkdir(p, {mode: 0o700});
    const file = join(p, 'metadata-only.bin'); await fs.writeFile(file, '', {mode: 0o600}); await fs.truncate(file, 2 * 1024 ** 2);
    const checked = await inspect(f.config, {bindings: {synthetic: true}});
    expect(checked.capacity.reasons).toEqual(['E_PIPELINE_CAPACITY_OUTBOX_JOB', 'E_PIPELINE_CAPACITY_DELIVERY_JOB']);
    const r = await run(f.config, f.options); expect(r.error).toBe('E_PIPELINE_CAPACITY_OUTBOX_JOB'); expect(f.runner).not.toHaveBeenCalled(); expect(r.settledSaved).toBe(true);
  });
  it('adds reservations for stages that share a disk, rather than approving each alone', async () => {
    const f = await fixture(), real = await fs.statfs(f.root, {bigint: true});
    vi.spyOn(fs, 'statfs').mockImplementation(async () => ({...real, bsize: 4096n, bavail: 8480n}) as any);
    const checked = await inspect(f.config, {bindings: {synthetic: true}});
    expect(checked.capacity.reasons).toEqual(['E_PIPELINE_CAPACITY_DISK']); expect(checked.capacity.filesystems).toHaveLength(1);
    const r = await run(f.config, f.options); expect(r).toMatchObject({status: 'failed', error: 'E_PIPELINE_CAPACITY_DISK', unknown: false, childStages: []}); expect(f.runner).not.toHaveBeenCalled();
  });
  it('counts retained and unfinished storage and preserves it when the next copy cannot fit', async () => {
    const f = await fixture(), p = join(f.root, 'outbox/unfinished.bin'); await fs.writeFile(p, 'keep', {mode: 0o600}); await fs.truncate(p, 7 * 1024 ** 2); const before = await fs.stat(p);
    const r = await run(f.config, f.options); expect(r.error).toBe('E_PIPELINE_CAPACITY_OUTBOX_STORE'); expect(f.runner).not.toHaveBeenCalled(); expect(await fs.stat(p)).toMatchObject({ino: before.ino, size: before.size}); expect((await fs.readFile(p)).subarray(0, 4).toString()).toBe('keep');
  });
  it('includes bound originals and previews but excludes unbound uploads from the backup estimate', async () => {
    const f = await fixture(), db = new DatabaseSync(join(f.root, 'data/data/workbench.sqlite'));
    try {
      const insert = db.prepare('INSERT INTO objects(id,kind,body) VALUES(?,?,?)');
      for (const [state, size, previewSize] of [['bound', 2000000, 9000], ['unbound', 9000000, 9000000]] as const) {const id = randomUUID(); insert.run(id, 'social_attachment', JSON.stringify({id, state, size, previewSize}));if(state === 'bound'){const d=join(f.root,'data/social-attachments',id);await fs.mkdir(d,{recursive:true,mode:0o700});await fs.writeFile(join(d,'original'),Buffer.alloc(size),{mode:0o600});await fs.writeFile(join(d,'preview'),Buffer.alloc(previewSize),{mode:0o600});}}
    } finally {db.close();}
    const r = await inspect(f.config, {bindings: {synthetic: true}}); expect(r.capacity.boundAttachments).toBe(1); expect(BigInt(r.capacity.selectedRoundedBytes)).toBeGreaterThan(2009000n); expect(BigInt(r.capacity.selectedRoundedBytes)).toBeLessThan(2200000n); expect(r.capacity.ready).toBe(false); expect(f.runner).not.toHaveBeenCalled();
  });
  it('counts exactly two opaque attachment trees and keeps three ordinary/SQLite trees', async () => {
    const f=await fixture(),id=randomUUID(),d=join(f.root,'data/social-attachments',id);await fs.mkdir(d,{recursive:true,mode:0o700});await fs.writeFile(join(d,'original'),Buffer.alloc(2000000),{mode:0o600});await fs.writeFile(join(d,'preview'),Buffer.alloc(9000),{mode:0o600});
    const db=new DatabaseSync(join(f.root,'data/data/workbench.sqlite'));try{db.prepare('INSERT INTO objects(id,kind,body) VALUES(?,?,?)').run(id,'social_attachment',JSON.stringify({id,state:'bound',size:2000000,previewSize:9000}));}finally{db.close();}
    const r=await inspect(f.config,{bindings:{synthetic:true}}),m=r.capacity.reservationModel;
    expect(m).toMatchObject({ordinaryCopies:3,opaqueAttachmentCopies:2,fixedGrowthBytes:'16777216'});
    expect(BigInt(m.ordinaryRoundedBytes)).toBeGreaterThan(0n);expect(BigInt(m.attachmentRoundedBytes)).toBeGreaterThanOrEqual(2009000n);
    expect(BigInt(r.capacity.operationReservationBytes)).toBe(3n*BigInt(m.ordinaryRoundedBytes)+2n*BigInt(m.attachmentRoundedBytes)+16777216n);
    expect(f.runner).not.toHaveBeenCalled();expect(r.capacity.retention.deletionEnabled).toBe(false);
  });
  it('preflights 5GiB bound attachments on a realistic free disk without weakening ordinary data or cipher reservations', async () => {
    // Sparse files and a declared statfs seam prove only the weighted precheck,
    // not archive/encryption, Linux free space, or seven retained snapshots.
    const f=await fixture();await fullSizeBudgets(f);const ops=await read(f.config.operations.configPath);ops.budget.maxJobBytes=11*GiB;
    f.config.operations.configSha256=sha(json(ops));await fs.writeFile(f.config.operations.configPath,json(ops),{mode:0o600});
    const out=await read(f.config.outbox.configPath);Object.assign(out,{operationsConfigSha256:f.config.operations.configSha256,maxJobBytes:5.125*GiB});f.config.outbox.configSha256=sha(json(out));await fs.writeFile(f.config.outbox.configPath,json(out),{mode:0o600});
    const delivery=await read(f.config.delivery.configPath);Object.assign(delivery,{expectedOperationsConfigSha256:f.config.operations.configSha256,expectedOutboxConfigSha256:f.config.outbox.configSha256,maxItemBytes:5.125*GiB});f.config.delivery.configSha256=sha(json(delivery));f.config.delivery.configurationIdentity=sha(JSON.stringify(delivery));await fs.writeFile(f.config.delivery.configPath,json(delivery),{mode:0o600});
    const db=new DatabaseSync(join(f.root,'data/data/workbench.sqlite'));try{for(let i=0;i<256;i++){const id=randomUUID(),d=join(f.root,'data/social-attachments',id);await fs.mkdir(d,{recursive:true,mode:0o700});await fs.writeFile(join(d,'original'),'',{mode:0o600});await fs.truncate(join(d,'original'),20*1024**2);db.prepare('INSERT INTO objects(id,kind,body) VALUES(?,?,?)').run(id,'social_attachment',JSON.stringify({id,state:'bound',size:20*1024**2}));}}finally{db.close();}
    const real=await fs.statfs(f.root,{bigint:true});vi.spyOn(fs,'statfs').mockImplementation(async()=>({...real,bsize:4096n,bavail:BigInt(Math.floor(23*GiB/4096))}) as any);
    const r=await inspect(f.config,{bindings:{synthetic:true}});expect(r.capacity.ready).toBe(true);expect(r.capacity.boundAttachments).toBe(256);expect(BigInt(r.capacity.operationReservationBytes)).toBeGreaterThan(BigInt(10*GiB));expect(BigInt(r.capacity.operationReservationBytes)).toBeLessThan(BigInt(11*GiB));expect(BigInt(r.capacity.filesystems[0].reservedBytes)).toBeGreaterThan(BigInt(21*GiB));expect(r.capacity.retention.minimumCountGuaranteed).toBe(false);expect(f.runner).not.toHaveBeenCalled();
  });
  it.each(['missing','size','symlink','hardlink'] as const)('rejects an actual bound attachment %s defect before stages',async defect=>{
    const f=await fixture(),id=randomUUID(),d=join(f.root,'data/social-attachments',id),file=join(d,'original');await fs.mkdir(d,{recursive:true,mode:0o700});await fs.writeFile(file,'preserve',{mode:0o600});
    const db=new DatabaseSync(join(f.root,'data/data/workbench.sqlite'));try{db.prepare('INSERT INTO objects(id,kind,body) VALUES(?,?,?)').run(id,'social_attachment',JSON.stringify({id,state:'bound',size:8}));}finally{db.close();}
    if(defect==='missing')await fs.unlink(file);if(defect==='size')await fs.appendFile(file,'x');if(defect==='symlink'){await fs.rename(file,join(f.root,'outside-original'));await fs.symlink(join(f.root,'outside-original'),file);}if(defect==='hardlink')await fs.link(file,join(f.root,'linked-original'));
    if(defect==='missing')await expect(inspect(f.config,{bindings:{synthetic:true}})).rejects.toMatchObject({code:'ENOENT'});
    else await expect(inspect(f.config,{bindings:{synthetic:true}})).rejects.toThrow(defect==='size'?'E_PIPELINE_CAPACITY_SOURCE_SIZE':'E_PIPELINE_CAPACITY_FILE');
    expect(f.runner).not.toHaveBeenCalled();expect(await fs.readdir(f.config.stateRoot)).toEqual([]);
  });
  it('rejects a source symlink before any child and leaves the target untouched', async () => {
    const f = await fixture(), outside = join(f.root, 'outside.txt'); await fs.writeFile(outside, 'preserve', {mode: 0o600}); await fs.mkdir(join(f.root, 'data/exports'), {mode: 0o700}); await fs.symlink(outside, join(f.root, 'data/exports/symlink'));
    const r = await run(f.config, f.options); expect(r.error).toBe('E_PIPELINE_CAPACITY_FILE'); expect(r.childStages).toEqual([]); expect(f.runner).not.toHaveBeenCalled(); expect(await fs.readFile(outside, 'utf8')).toBe('preserve');
  });
});
