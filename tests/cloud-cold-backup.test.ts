import {afterEach, describe, expect, it, vi} from 'vitest';
import fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runColdBackup} from '../scripts/cloud-cold-backup.js';
import type {ColdBackupAdapters, ColdServiceObservation} from '../scripts/cloud-cold-backup.js';

const roots: string[] = [];
afterEach(async () => {vi.restoreAllMocks(); for (const root of roots.splice(0)) await fs.rm(root, {recursive: true, force: true});});
const cfg = '1'.repeat(64), program = '2'.repeat(64), data = '3'.repeat(64);
async function missing(p: string) {await expect(fs.lstat(p)).rejects.toMatchObject({code: 'ENOENT'});}
async function fixture(initial: 'active' | 'inactive' | 'unknown' = 'active') {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), 'tz-cold-')); roots.push(root); await fs.chmod(root, 0o700);
  const options = {dataRoot: join(root, '运行数据 中文'), backupTarget: join(root, '全新备份 中文'), verificationTarget: join(root, '独立验证'), receiptPath: join(root, '回执.json'), configurationIdentity: cfg};
  await fs.mkdir(options.dataRoot, {mode: 0o700}); const source = join(options.dataRoot, 'synthetic.txt'); await fs.writeFile(source, '合成数据', {mode: 0o600});
  const lock = join(options.dataRoot, '.tongzhou-cold-backup.lock'), events: string[] = [];
  let observation: ColdServiceObservation = {configurationIdentity: cfg, state: initial, pid: initial === 'active' ? 140 : 0, instanceId: initial === 'active' ? 'old-invocation' : null, stoppedInstanceId: null, cleanStop: false, processesStopped: initial !== 'active', listenerClosed: initial !== 'active', ready: initial === 'active', sourceSafe: true, sourceIdentity: program, coldDataIdentity: initial === 'active' ? null : data};
  const stopped = () => {observation = {...observation, state: 'inactive', pid: 0, instanceId: null, stoppedInstanceId: 'old-invocation', cleanStop: true, processesStopped: true, listenerClosed: true, ready: false, coldDataIdentity: data};};
  const writeArtifact = async (p: string) => {await fs.mkdir(p, {mode: 0o700}); await fs.writeFile(join(p, '合成.json'), '{"synthetic":true}', {flag: 'wx', mode: 0o644});};
  const adapters: ColdBackupAdapters = {
    inspect: async () => {events.push('inspect:' + observation.state); return {...observation};},
    beforeStop: async original => {events.push('work:' + original.state); return {configurationIdentity: original.configurationIdentity, pid: original.pid, instanceId: original.instanceId, workState: 'idle'};},
    stop: async () => {events.push('stop'); const cp = JSON.parse(await fs.readFile(lock, 'utf8')); expect(cp.stage).toBe('stop-intent'); expect((await fs.lstat(lock)).mode & 0o777).toBe(0o600); stopped();},
    start: async () => {events.push('start'); observation = {...observation, state: 'active', pid: 141, instanceId: 'new-invocation', stoppedInstanceId: null, processesStopped: false, listenerClosed: false, ready: true, coldDataIdentity: null};},
    backup: async (from, target) => {events.push('backup'); expect(from).toBe(options.dataRoot); expect(target).toBe(options.backupTarget); expect(observation.state).toBe('inactive'); await writeArtifact(target);},
    restore: async (from, target) => {events.push('verify'); expect(from).toBe(options.backupTarget); expect(target).toBe(options.verificationTarget); expect(observation.state).toBe('inactive'); await writeArtifact(target);},
  };
  return {root, options, adapters, source, lock, events, stopped, writeArtifact, get state() {return observation;}, set state(value: ColdServiceObservation) {observation = value;}};
}

describe.skipIf(process.platform === 'win32')('cold backup recovery core (trusted adapters, synthetic data)', () => {
  it('stops the exact initial service once, verifies in a separate root, and starts a new ready invocation once', async () => {
    const f = await fixture(); const result = await runColdBackup(f.options, f.adapters);
    expect(result).toMatchObject({status: 'complete', stopCalled: true, startCalled: true, backupCompleted: true, verificationCompleted: true, serviceRecovery: 'restored', operationError: null, serviceRecoveryError: null, cleanupError: null, receiptSaved: true, linuxAdapterVerified: false});
    expect(f.events.filter(x => ['stop', 'backup', 'verify', 'start'].includes(x))).toEqual(['stop', 'backup', 'verify', 'start']);
    expect(result.stages).toContain('terminal-observed'); await missing(f.lock); expect(await fs.readFile(f.source, 'utf8')).toBe('合成数据');
    for (const p of [f.options.receiptPath, join(f.options.backupTarget, '合成.json'), join(f.options.verificationTarget, '合成.json')]) expect((await fs.lstat(p)).mode & 0o777).toBe(0o600);
    const saved = JSON.parse(await fs.readFile(f.options.receiptPath, 'utf8')); expect(saved.status).toBe('complete'); expect(saved.receiptSaved).toBe(true); expect(JSON.stringify(saved)).not.toContain(f.root);
  });
  it('initially inactive still requires idle work and remains inactive on success', async () => {
    const f = await fixture('inactive'); const result = await runColdBackup(f.options, f.adapters);
    expect(result.status).toBe('complete'); expect(result.initialState).toBe('inactive'); expect(f.events).toContain('work:inactive'); expect(result.stopCalled).toBe(false); expect(result.startCalled).toBe(false); expect(f.state.state).toBe('inactive');
  });
  it.each(['active', 'inactive'] as const)('busy/unknown work never stops or starts an initially %s service', async initial => {
    for (const workState of ['busy', 'unknown'] as const) {
      const f = await fixture(initial); f.adapters.beforeStop = async s => ({configurationIdentity: cfg, pid: s.pid, instanceId: s.instanceId, workState});
      const result = await runColdBackup(f.options, f.adapters); expect(result.operationError).toBe('E_WORK_NOT_IDLE'); expect(result.stopCalled).toBe(false); expect(result.startCalled).toBe(false); expect(f.events).not.toContain('backup');
    }
  });
  it('unknown initial state never invokes a work check, backup, stop or start', async () => {
    const f = await fixture('unknown'); const result = await runColdBackup(f.options, f.adapters); expect(result.operationError).toBe('E_INITIAL_UNSAFE'); expect(f.events).toEqual(['inspect:unknown']); await missing(f.lock);
  });
  it.each(['backup', 'restore'] as const)('%s failure restores the original running service but preserves the failed job outcome and partial artifact', async kind => {
    const f = await fixture(); f.adapters[kind] = async (_from, target) => {f.events.push(kind === 'backup' ? 'backup' : 'verify'); await f.writeArtifact(target); throw Error('private exception body must never escape');};
    const result = await runColdBackup(f.options, f.adapters); expect(result.status).toBe('failed'); expect(result.operationError).toBe(kind === 'backup' ? 'E_BACKUP_FAILED' : 'E_VERIFICATION_FAILED'); expect(result.serviceRecovery).toBe('restored'); expect(result.startCalled).toBe(true); expect(result.serviceRecoveryError).toBeNull();
    expect(f.events.filter(x => x === 'start')).toHaveLength(1); expect(await fs.readFile(f.source, 'utf8')).toBe('合成数据'); expect(JSON.stringify(result)).not.toContain('private exception'); expect((await fs.lstat(kind === 'backup' ? f.options.backupTarget : f.options.verificationTarget)).isDirectory()).toBe(true);
  });
  it('backup failure and service restart failure are both retained with no retry', async () => {
    const f = await fixture(); f.adapters.backup = async () => {throw Error('secret backup failure');}; f.adapters.start = async () => {f.events.push('start'); throw Error('secret restart failure');};
    const result = await runColdBackup(f.options, f.adapters); expect(result).toMatchObject({status: 'failed', operationError: 'E_BACKUP_FAILED', serviceRecoveryError: 'E_START_FAILED', serviceRecovery: 'failed'}); expect(f.events.filter(x => x === 'start')).toHaveLength(1); expect(JSON.stringify(result)).not.toContain('secret');
  });
  it.each(['not-ready', 'old-pid', 'old-instance'] as const)('a successful start response with %s observation is not success', async kind => {
    const f = await fixture(); const start = f.adapters.start; f.adapters.start = async s => {await start(s); f.state = {...f.state, ...(kind === 'not-ready' ? {ready: false} : kind === 'old-pid' ? {pid: 140} : {instanceId: 'old-invocation'})};};
    const result = await runColdBackup(f.options, f.adapters); expect(result.status).toBe('failed'); expect(result.backupCompleted).toBe(true); expect(result.verificationCompleted).toBe(true); expect(result.serviceRecoveryError).toBe('E_RESTART_NOT_READY'); expect(f.events.filter(x => x === 'start')).toHaveLength(1);
  });
  it('stop throws after an observed exact clean stop: restores once but does not run backup', async () => {
    const f = await fixture(); f.adapters.stop = async () => {f.events.push('stop'); f.stopped(); throw Error('stop transport failed');};
    const result = await runColdBackup(f.options, f.adapters); expect(result.operationError).toBe('E_STOP_FAILED'); expect(result.serviceRecovery).toBe('restored'); expect(f.events.filter(x => ['stop', 'backup', 'start'].includes(x))).toEqual(['stop', 'start']);
  });
  it('stop throws while the same original invocation remains running: never restarts it', async () => {
    const f = await fixture(); f.adapters.stop = async () => {f.events.push('stop'); throw Error('stop failed');};
    const result = await runColdBackup(f.options, f.adapters); expect(result.operationError).toBe('E_STOP_FAILED'); expect(result.serviceRecovery).toBe('original-still-running'); expect(result.startCalled).toBe(false); expect(f.events).not.toContain('backup');
  });
  it('stop throws while the original pid/instance is active but no longer ready: reports unsafe recovery without retry', async () => {
    const f = await fixture(); f.adapters.stop = async () => {f.events.push('stop'); f.state = {...f.state, ready: false}; throw Error('stop result unknown');};
    const result = await runColdBackup(f.options, f.adapters); expect(result).toMatchObject({status: 'failed', operationError: 'E_STOP_FAILED', startCalled: false, serviceRecovery: 'blocked', serviceRecoveryError: 'E_NOT_COLD'}); expect(f.events).not.toContain('backup');
  });
  it.each(['dirty', 'foreign-stopped', 'foreign-active', 'live-process', 'open-listener'] as const)('%s stop observation cannot authorize backup or restart', async kind => {
    const f = await fixture(); f.adapters.stop = async () => {f.events.push('stop'); f.stopped(); f.state = {...f.state, ...(kind === 'dirty' ? {cleanStop: false} : kind === 'foreign-stopped' ? {stoppedInstanceId: 'foreign'} : kind === 'foreign-active' ? {state: 'active', pid: 999, instanceId: 'foreign', processesStopped: false, listenerClosed: false, ready: true} : kind === 'live-process' ? {processesStopped: false} : {listenerClosed: false})};};
    const result = await runColdBackup(f.options, f.adapters); expect(result.status).toBe('failed'); expect(result.startCalled).toBe(false); expect(result.serviceRecovery).toBe('blocked'); expect(f.events).not.toContain('backup');
  });
  it.each(['configuration', 'program', 'cold-data', 'unsafe-source'] as const)('%s changing during backup prevents verification and restart', async change => {
    const f = await fixture(); const backup = f.adapters.backup!; f.adapters.backup = async (from, to) => {await backup(from, to); f.state = {...f.state, ...(change === 'configuration' ? {configurationIdentity: '4'.repeat(64)} : change === 'program' ? {sourceIdentity: '4'.repeat(64)} : change === 'cold-data' ? {coldDataIdentity: '4'.repeat(64)} : {sourceSafe: false})};};
    const result = await runColdBackup(f.options, f.adapters); expect(result.status).toBe('failed'); expect(result.startCalled).toBe(false); expect(result.serviceRecovery).toBe('blocked'); expect(f.events).not.toContain('verify');
  });
  it('cancellation during a running copy waits for it to settle before recovering, then stops at the stage boundary', async () => {
    const f = await fixture(), controller = new AbortController(); let copyStarted!: () => void, finishCopy!: () => void;
    const started = new Promise<void>(r => {copyStarted = r;}), copying = new Promise<void>(r => {finishCopy = r;});
    f.adapters.backup = async (_from, target) => {f.events.push('backup-start'); copyStarted(); await copying; await f.writeArtifact(target); f.events.push('backup-end');};
    const pending = runColdBackup({...f.options, signal: controller.signal}, f.adapters); await started; controller.abort(); expect(f.events).not.toContain('start'); finishCopy(); const result = await pending;
    expect(result.operationError).toBe('E_CANCELLED'); expect(result.backupCompleted).toBe(true); expect(result.verificationCompleted).toBe(false); expect(result.serviceRecovery).toBe('restored'); expect(f.events.filter(x => ['backup-start', 'backup-end', 'start'].includes(x))).toEqual(['backup-start', 'backup-end', 'start']);
  });
  it('pre-cancellation and cancellation during stop do not produce a false success or retry', async () => {
    const f = await fixture(), controller = new AbortController(); controller.abort(); const r = await runColdBackup({...f.options, signal: controller.signal}, f.adapters); expect(r.operationError).toBe('E_CANCELLED'); expect(f.events).toEqual([]);
    const g = await fixture(), later = new AbortController(); const stop = g.adapters.stop; g.adapters.stop = async s => {await stop(s); later.abort();}; const s = await runColdBackup({...g.options, signal: later.signal}, g.adapters); expect(s.operationError).toBe('E_CANCELLED'); expect(s.serviceRecovery).toBe('restored'); expect(g.events).not.toContain('backup');
  });
  it('a retained crash/held lock is never stolen, rewritten or removed', async () => {
    const f = await fixture(); await fs.writeFile(f.lock, 'retained crash checkpoint', {flag: 'wx', mode: 0o600}); const before = await fs.lstat(f.lock);
    const result = await runColdBackup(f.options, f.adapters); expect(result.operationError).toBe('E_LOCK_HELD'); expect(result.lockRetained).toBe(true); expect(await fs.readFile(f.lock, 'utf8')).toBe('retained crash checkpoint'); expect((await fs.lstat(f.lock)).ino).toBe(before.ino); expect(f.events).toEqual([]);
  });
  it('concurrent jobs for one data root do not overlap even with distinct new output paths', async () => {
    const f = await fixture(); let begun!: () => void, release!: () => void; const begunP = new Promise<void>(r => {begun = r;}), hold = new Promise<void>(r => {release = r;}); const backup = f.adapters.backup!;
    f.adapters.backup = async (from, to) => {begun(); await hold; return backup(from, to);}; const first = runColdBackup(f.options, f.adapters); await begunP;
    const second = await runColdBackup({...f.options, backupTarget: join(f.root, 'second-backup'), verificationTarget: join(f.root, 'second-verify'), receiptPath: join(f.root, 'second-receipt')}, f.adapters);
    expect(second.operationError).toBe('E_LOCK_HELD'); expect(second.stopCalled).toBe(false); expect((await fs.lstat(f.lock)).isFile()).toBe(true); release(); expect((await first).status).toBe('complete'); expect(f.events.filter(x => x === 'stop')).toHaveLength(1);
  });
  it.each(['before-stop', 'after-stop'] as const)('checkpoint storage failure %s preserves failure and does not suppress otherwise safe recovery', async when => {
    const f = await fixture(), open = fs.open.bind(fs); vi.spyOn(fs, 'open').mockImplementation(async (...a: any[]) => {
      const h = await (open as any)(...a); if (a[0] === f.lock) {const write = h.write.bind(h); h.write = async (...args: any[]) => {const text = args[0].toString(); if (text.includes(when === 'before-stop' ? 'stop-intent' : 'backup-intent')) throw Object.assign(Error('secret path'), {code: 'ENOSPC'}); return write(...args);};} return h;
    });
    const result = await runColdBackup(f.options, f.adapters); expect(result.status).toBe('failed'); expect(result.operationError).toBe('E_CHECKPOINT_FAILED'); expect(result.stopCalled).toBe(when === 'after-stop'); expect(result.startCalled).toBe(when === 'after-stop'); expect(result.lockRetained).toBe(true); expect(result.receiptSaved).toBe(true); expect(JSON.stringify(result)).not.toContain('secret path');
  });
  it('foreign lock replacement is preserved and blocks recovery rather than deleting it', async () => {
    const f = await fixture(); f.adapters.backup = async () => {await fs.unlink(f.lock); await fs.writeFile(f.lock, 'foreign lock', {flag: 'wx', mode: 0o600}); throw Error('copy failed');};
    const result = await runColdBackup(f.options, f.adapters); expect(result.status).toBe('failed'); expect(result.startCalled).toBe(false); expect(result.lockRetained).toBe(true); expect(await fs.readFile(f.lock, 'utf8')).toBe('foreign lock');
  });
  it.each(['write', 'sync', 'replace'] as const)('receipt %s failure never leaves a falsely complete own receipt or deletes a foreign file', async kind => {
    const f = await fixture(), open = fs.open.bind(fs); let foreign: string | undefined;
    vi.spyOn(fs, 'open').mockImplementation(async (...a: any[]) => {
      const h = await (open as any)(...a); if (String(a[0]).includes('.tongzhou-cold-receipt-')) {
        if (kind === 'replace') {foreign = String(a[0]); await fs.unlink(foreign); await fs.writeFile(foreign, 'foreign receipt temporary', {flag: 'wx', mode: 0o600});}
        else if (kind === 'write') {const write = h.write.bind(h); let first = true; h.write = async (...args: any[]) => {if (first) {first = false; return write(args[0], args[1], 5, args[3]);} throw Object.assign(Error('private path'), {code: 'ENOSPC'});};}
        else h.sync = async () => {throw Error('sync failed');};
      } return h;
    });
    const result = await runColdBackup(f.options, f.adapters); expect(result.status).toBe('failed'); expect(result.receiptError).toBe('E_RECEIPT_FAILED'); expect(result.receiptSaved).toBe(false); expect(result.serviceRecovery).toBe('restored'); await missing(f.options.receiptPath); await missing(f.lock);
    if (foreign) expect(await fs.readFile(foreign, 'utf8')).toBe('foreign receipt temporary'); else expect((await fs.readdir(f.root)).filter(x => x.startsWith('.tongzhou-cold-receipt-'))).toEqual([]);
  });
  it('receipt temporary removal plus canonical withdrawal failure preserves only an explicitly uncommitted failed receipt', async () => {
    const f = await fixture(), unlink = fs.unlink.bind(fs); vi.spyOn(fs, 'unlink').mockImplementation(async p => {
      if (String(p).includes('.tongzhou-cold-receipt-') || p === f.options.receiptPath) throw Object.assign(Error('synthetic cleanup failure'), {code: 'EIO'});
      return unlink(p);
    });
    const result = await runColdBackup(f.options, f.adapters); expect(result).toMatchObject({status: 'failed', serviceRecovery: 'restored', receiptSaved: false, receiptError: 'E_RECEIPT_FAILED'});
    const saved = JSON.parse(await fs.readFile(f.options.receiptPath, 'utf8')); expect(saved).toMatchObject({status: 'failed', receiptSaved: false, receiptError: 'E_RECEIPT_UNCOMMITTED'});
    expect(await fs.readFile(f.source, 'utf8')).toBe('合成数据'); await missing(f.lock);
  });
  it('canonical receipt replacement while removing its temporary link is retained and cannot report saved completion', async () => {
    const f = await fixture(), unlink = fs.unlink.bind(fs); let replaced = false;
    vi.spyOn(fs, 'unlink').mockImplementation(async p => {
      await unlink(p);
      if (!replaced && String(p).includes('.tongzhou-cold-receipt-')) {replaced = true; await unlink(f.options.receiptPath); await fs.writeFile(f.options.receiptPath, 'foreign canonical receipt', {flag: 'wx', mode: 0o600});}
    });
    const result = await runColdBackup(f.options, f.adapters); expect(result).toMatchObject({status: 'failed', receiptSaved: false, receiptError: 'E_RECEIPT_FAILED', serviceRecovery: 'restored'});
    expect(replaced).toBe(true); expect(await fs.readFile(f.options.receiptPath, 'utf8')).toBe('foreign canonical receipt'); await missing(f.lock);
  });
  it('existing or overlapping targets and symlink/public data roots never invoke adapters or touch those artifacts', async () => {
    const f = await fixture(); await fs.writeFile(f.options.backupTarget, 'existing sentinel', {mode: 0o600}); let r = await runColdBackup(f.options, f.adapters); expect(r.operationError).toBe('E_TARGET_EXISTS'); expect(await fs.readFile(f.options.backupTarget, 'utf8')).toBe('existing sentinel'); expect(f.events).toEqual([]);
    const g = await fixture(); r = await runColdBackup({...g.options, verificationTarget: join(g.options.dataRoot, 'nested')}, g.adapters); expect(r.operationError).toBe('E_PATH_OVERLAP'); expect(g.events).toEqual([]); await missing(g.options.receiptPath);
    const h = await fixture(); const alias = join(h.root, 'alias'); await fs.symlink(h.options.dataRoot, alias); r = await runColdBackup({...h.options, dataRoot: alias}, h.adapters); expect(r.status).toBe('failed'); expect(h.events).toEqual([]);
    await fs.chmod(h.options.dataRoot, 0o755); r = await runColdBackup(h.options, h.adapters); expect(r.operationError).toBe('E_PRIVATE_DIRECTORY'); expect(h.events).toEqual([]);
  });
});
