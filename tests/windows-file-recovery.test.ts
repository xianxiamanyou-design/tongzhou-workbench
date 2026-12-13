/** Actual NTFS recovery, under an ordinary Windows account. Other systems skip
 * these operations; neither source text nor a Mac pass proves this boundary. */
import { describe, it, expect, onTestFinished } from 'vitest';
import { readFileSync, mkdtempSync, realpathSync, mkdirSync, writeFileSync, lstatSync, readdirSync, existsSync, rmSync, openSync, closeSync, chmodSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { windowsPowerShell51Context } from '../apps/worker/src/windows-powershell.js';

const script = resolve('scripts/distribution/windows/file-preservation.ps1');
const faultScript = resolve('tests/fixtures/windows-preservation-fault.ps1');
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
it('keeps the synthetic crash fixture bound to the current source and unique real checkpoints', () => {
  const source = readFileSync(resolve('scripts/distribution/windows/file-preservation.cs'));
  const fault = readFileSync(faultScript, 'utf8'), text = source.toString('utf8');
  expect(fault.match(/\$sourceSha256 = '([a-f0-9]{64})'/)?.[1]).toBe(sha(source));
  expect(Number(fault.match(/\$sourceBytes = (\d+)/)?.[1])).toBe(source.length);
  const sites = [...fault.matchAll(/\$site = '([^']+)'/g)].map(match => match[1]!);
  expect(sites).toHaveLength(8);
  for (const site of sites) expect(text.split(site)).toHaveLength(2);
});
type Meta = { dev: string; ino: string; sha256: string; aclSha256: string; ownerSid: string; groupSid: string };
type Reply = { state?: string; code?: string; source?: Meta | null; dispatchValidated: false; duplicate?: boolean; receipt?: { state: string }; originalOperationId?: string; recoveryOperationId?: string };
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tongzhou-c61-windows-recovery-')));
  const parent = join(root, '合成 恢复 中文'), basename = '原稿.txt'; mkdirSync(parent);
  for (let at = root;; at = dirname(at)) { if (existsSync(join(at, '.git'))) throw Error('Recovery must use synthetic non-Git files'); if (dirname(at) === at) break; }
  const path = join(parent, basename); writeFileSync(path, 'A synthetic original');
  const st = lstatSync(parent, { bigint: true });
  const base = { schemaVersion: 1, parentPath: parent, expectedParent: { dev: st.dev.toString(), ino: st.ino.toString() }, basename };
  onTestFinished(context => { if (context.task.result?.state === 'pass') rmSync(root, { recursive: true }); });
  function child(input: unknown, checkpoint?: string) {
    const { binary, env } = windowsPowerShell51Context();
    const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', checkpoint ? faultScript : script, ...(checkpoint ? ['-Checkpoint', checkpoint] : [])];
    const result = spawnSync(binary, args, { env, input: JSON.stringify(input), encoding: 'utf8', maxBuffer: 1024 * 1024, windowsHide: true });
    // An observation timeout must not terminate or replay an unknown file write.
    expect(result.error).toBeUndefined(); expect(result.signal).toBeNull(); return result;
  }
  function call(input: unknown) { const result = child(input); const answer = JSON.parse(result.stdout.replace(/^\uFEFF/, '')) as Reply; expect(answer.dispatchValidated).toBe(false); return { answer, exitCode: result.status }; }
  const snapshot = () => call({ ...base, action: 'snapshot' }).answer.source ?? null;
  const request = (source: Meta | null, content: string | null = 'B synthetic proposal', operationId = randomUUID()) => ({ ...base, action: 'preserve', operationId, expectedSha256: source?.sha256 ?? null, expectedAclSha256: source?.aclSha256 ?? null, desiredAclPolicy: source ? 'preserve-source' : 'private-current-user', draft: content === null ? null : { base64: Buffer.from(content).toString('base64'), sha256: sha(content), bytes: Buffer.byteLength(content) } });
  const recovery = (input: ReturnType<typeof request>, recoveryOperationId = randomUUID()) => ({ ...base, action: 'recover', operationId: input.operationId, recoveryOperationId, expectedBeforeSha256: input.expectedSha256, expectedBeforeAclSha256: input.expectedAclSha256, expectedAfterSha256: input.draft?.sha256 ?? null });
  const bucket = (id: string) => join(parent, '.tongzhou-preserve-' + id);
  const text = () => readFileSync(join(parent, base.basename), 'utf8');
  return { root, parent, base, path, child, call, snapshot, request, recovery, bucket, text };
}

describe.runIf(process.platform === 'win32')('actual fixed Windows recovery; synthetic files, no Agent or model', () => {
  it('restores original content and ACL in a new transaction, retains both actual files, and duplicates only read the same result', () => {
    const f = fixture(), before = f.snapshot()!, input = f.request(before); expect(f.call(input).answer.state).toBe('applied');
    const recovery = f.recovery(input), result = f.call(recovery);
    expect(result.exitCode).toBe(0); expect(result.answer).toMatchObject({ state: 'recovered', originalOperationId: input.operationId, recoveryOperationId: recovery.recoveryOperationId, duplicate: false });
    expect(f.text()).toBe('A synthetic original'); expect(f.snapshot()).toMatchObject({ aclSha256: before.aclSha256, ownerSid: before.ownerSid, groupSid: before.groupSid });
    expect(readFileSync(join(f.bucket(input.operationId), 'captured'), 'utf8')).toBe('A synthetic original');
    expect(readFileSync(join(f.bucket(recovery.recoveryOperationId), 'captured'), 'utf8')).toBe('B synthetic proposal');
    expect(readFileSync(join(f.bucket(input.operationId), 'recovery.context.json'))).toEqual(readFileSync(join(f.bucket(recovery.recoveryOperationId), 'recovery.origin.json')));
    const files = readdirSync(f.parent), again = f.call(recovery); expect(again.answer).toMatchObject({ state: 'recovered', duplicate: true }); expect(readdirSync(f.parent)).toEqual(files);
    expect(JSON.stringify(again.answer)).not.toContain('synthetic original'); expect(JSON.stringify(again.answer)).not.toContain('synthetic proposal');
  });
  it('restores a deleted original by copying the retained file without consuming it', () => {
    const f = fixture(), before = f.snapshot()!, input = f.request(before, null); expect(f.call(input).answer.state).toBe('applied'); expect(f.snapshot()).toBeNull();
    expect(f.call(f.recovery(input)).answer.state).toBe('recovered'); expect(f.text()).toBe('A synthetic original'); expect(f.snapshot()!.aclSha256).toBe(before.aclSha256);
    expect(readFileSync(join(f.bucket(input.operationId), 'captured'), 'utf8')).toBe('A synthetic original');
  });
  it('recovers creation back to absence while retaining the generated file in the recovery journal', () => {
    const f = fixture(); f.base.basename = '新建 空格.txt'; const input = f.request(null); expect(f.call(input).answer.state).toBe('applied');
    const recovery = f.recovery(input); expect(f.call(recovery).answer.state).toBe('recovered'); expect(f.snapshot()).toBeNull();
    expect(readFileSync(join(f.bucket(recovery.recoveryOperationId), 'captured'), 'utf8')).toBe('B synthetic proposal'); expect(readFileSync(f.path, 'utf8')).toBe('A synthetic original');
  });
  it('permanently reserves a source that never reached its journal, blocking a late legacy CREATE', () => {
    const f = fixture(), before = f.snapshot()!, input = f.request(before), recovery = f.recovery(input);
    expect(f.call(recovery).answer.state).toBe('recovered'); expect(f.text()).toBe('A synthetic original');
    const late = f.call(input); expect(late.exitCode).toBe(1); expect(late.answer.state).toBe('rejected'); expect(f.text()).toBe('A synthetic original');
    expect(f.call(recovery).answer).toMatchObject({ state: 'recovered', duplicate: true });
  });
  it('refuses externally changed targets and retained originals without creating a child transaction', () => {
    for (const target of ['current', 'captured']) {
      const f = fixture(), input = f.request(f.snapshot()!); expect(f.call(input).answer.state).toBe('applied');
      const changed = target === 'current' ? f.path : join(f.bucket(input.operationId), 'captured'); writeFileSync(changed, 'C external save');
      const recovery = f.recovery(input), result = f.call(recovery); expect(result.exitCode).toBe(1); expect(result.answer.state).toBe('rejected');
      expect(readFileSync(changed, 'utf8')).toBe('C external save'); expect(existsSync(f.bucket(recovery.recoveryOperationId))).toBe(false);
    }
  });
  it('refuses a live target writer before binding a new recovery transaction', () => {
    const f = fixture(), input = f.request(f.snapshot()!); expect(f.call(input).answer.state).toBe('applied');
    const recovery = f.recovery(input), writer = openSync(f.path, 'r+');
    try {
      const result = f.call(recovery); expect(result.exitCode).toBe(1); expect(result.answer.state).toBe('rejected');
      expect(existsSync(f.bucket(recovery.recoveryOperationId))).toBe(false); expect(existsSync(join(f.bucket(input.operationId), 'recovery.context.json'))).toBe(false);
      expect(f.text()).toBe('B synthetic proposal');
    } finally { closeSync(writer); }
  });
  it('rejects wrong goals, extra fields and contradictory phase records without echoing private content', () => {
    const f = fixture(), input = f.request(f.snapshot()!); expect(f.call(input).answer.state).toBe('applied');
    const recovery = f.recovery(input); expect(f.call({ ...recovery, expectedAfterSha256: '0'.repeat(64) }).answer.code).toBe('recovery-source-goal-mismatch');
    expect(f.call({ ...recovery, command: 'never-run', sddl: 'never-accept' }).answer.code).toBe('unknown-or-missing-field');
    const path = join(f.bucket(input.operationId), 'prepared.json'), record = JSON.parse(readFileSync(path, 'utf8'));
    record.state = 'applied'; writeFileSync(path, JSON.stringify(record)); expect(f.call(recovery).answer.code).toBe('recovery-graph-phase-invalid'); expect(f.text()).toBe('B synthetic proposal');
    record.content = 'SYNTHETIC_PRIVATE_RECOVERY_BODY'; writeFileSync(path, JSON.stringify(record));
    const malformed = f.call(recovery); expect(malformed.exitCode).toBe(1); expect(JSON.stringify(malformed.answer)).not.toContain(record.content); expect(existsSync(f.bucket(recovery.recoveryOperationId))).toBe(false);
  });
  it('does not substitute a new recovery identity or reuse an independently reserved child directory', () => {
    const f = fixture(), input = f.request(f.snapshot()!); expect(f.call(input).answer.state).toBe('applied'); const recovery = f.recovery(input);
    mkdirSync(f.bucket(recovery.recoveryOperationId)); const refused = f.call(recovery); expect(refused.exitCode).toBe(1); expect(f.text()).toBe('B synthetic proposal');
    expect(existsSync(join(f.bucket(input.operationId), 'recovery.context.json'))).toBe(false);
    const valid = f.recovery(input); expect(f.call(valid).answer.state).toBe('recovered'); const different = f.call(f.recovery(input)); expect(different.exitCode).toBe(1); expect(different.answer.state).toBe('unknown'); expect(f.text()).toBe('A synthetic original');
  });
  it('does not report a duplicate recovery as complete after the owner saves a new file', () => {
    const f = fixture(), input = f.request(f.snapshot()!); expect(f.call(input).answer.state).toBe('applied'); const recovery = f.recovery(input);
    expect(f.call(recovery).answer.state).toBe('recovered'); writeFileSync(f.path, 'C later save'); const later = f.call(recovery);
    expect(later.exitCode).toBe(1); expect(later.answer.code).toBe('recovery-result-changed'); expect(f.text()).toBe('C later save');
  });
  it('rejects a changed child binding without replaying a completed recovery', () => {
    const f = fixture(), input = f.request(f.snapshot()!); expect(f.call(input).answer.state).toBe('applied'); const recovery = f.recovery(input);
    expect(f.call(recovery).answer.state).toBe('recovered'); const origin = join(f.bucket(recovery.recoveryOperationId), 'recovery.origin.json');
    const record = JSON.parse(readFileSync(origin, 'utf8')); record.expectedAfterSha256 = '0'.repeat(64); writeFileSync(origin, JSON.stringify(record));
    const again = f.call(recovery); expect(again.exitCode).toBe(1); expect(again.answer.code).toBe('recovery-origin-mismatch'); expect(f.text()).toBe('A synthetic original');
  });
  it('rejects changed captured attributes even when the source exited before its capture checkpoint', () => {
    const f = fixture(), input = f.request(f.snapshot()!), stopped = f.child(input, 'capture-gap'); expect(stopped.status, stopped.stderr).toBe(77);
    const captured = join(f.bucket(input.operationId), 'captured'); chmodSync(captured, 0o444);
    try {
      const recovery = f.recovery(input), result = f.call(recovery); expect(result.exitCode).toBe(1); expect(result.answer.code).toBe('recovery-original-attributes-unsupported');
      expect(existsSync(f.path)).toBe(false); expect(readFileSync(captured, 'utf8')).toBe('A synthetic original'); expect(existsSync(f.bucket(recovery.recoveryOperationId))).toBe(false);
    } finally { chmodSync(captured, 0o666); }
  });
  it.each(['prepare', 'capture', 'publish'])('recovers an actual source process exit at %s using a fresh transaction', checkpoint => {
    const f = fixture(), before = f.snapshot()!, input = f.request(before), stopped = f.child(input, checkpoint);
    expect(stopped.status, stopped.stderr).toBe(77); expect(stopped.stdout).toBe('');
    expect(f.call(f.recovery(input)).answer.state).toBe('recovered'); expect(f.text()).toBe('A synthetic original'); expect(f.snapshot()!.aclSha256).toBe(before.aclSha256);
  });
  it.each(['recover-claim', 'recover-prepare', 'recover-capture'])('does not replay or reverse a recovery process that exits at %s', checkpoint => {
    const f = fixture(), input = f.request(f.snapshot()!); expect(f.call(input).answer.state).toBe('applied'); const recovery = f.recovery(input), stopped = f.child(recovery, checkpoint);
    expect(stopped.status, stopped.stderr).toBe(77); const before = existsSync(f.path) ? f.text() : null, files = readdirSync(f.parent);
    const again = f.call(recovery); expect(again.exitCode).toBe(1); expect(again.answer.state).toBe('unknown');
    expect(existsSync(f.path) ? f.text() : null).toBe(before); expect(readdirSync(f.parent)).toEqual(files); expect(readFileSync(join(f.bucket(input.operationId), 'captured'), 'utf8')).toBe('A synthetic original');
  });
  it('reads the completed bound recovery after its process exits without an acknowledgement', () => {
    const f = fixture(), input = f.request(f.snapshot()!); expect(f.call(input).answer.state).toBe('applied'); const recovery = f.recovery(input), stopped = f.child(recovery, 'recover-complete');
    expect(stopped.status, stopped.stderr).toBe(77); expect(f.text()).toBe('A synthetic original');
    expect(f.call(recovery).answer).toMatchObject({ state: 'recovered', duplicate: true });
  });
});
