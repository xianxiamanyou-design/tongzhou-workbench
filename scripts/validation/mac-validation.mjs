/** Reproducible local Mac test runner. Tests remain trusted repository code,
 * not a sandbox; this entry never grants Agent permissions or retries a run. */
import { createHash } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { constants, openSync, writeSync, closeSync, fsyncSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, realpath, rmdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyPinnedRuntime } from '../distribution/manifest.mjs';

const project = await realpath(fileURLToPath(new URL('../../', import.meta.url)));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const stamp = () => new Date().toISOString();
const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--help') {
  console.log('Mac checks: --check-environment|--check-suite|--full --report-name <new-name>. --check-suite also checks the full-suite local fixtures without running tests. No installation, daily restart or automatic retry. Reports: project/.local/mac-validation/<new-name>.');
} else {
  try { await main(); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}

async function ownedDirectory(path, privateMode = false) {
  const s = await lstat(path);
  if (!s.isDirectory() || s.isSymbolicLink() || s.uid !== process.getuid() ||
      s.mode & (privateMode ? 0o077 : 0o022) || await realpath(path) !== path)
    throw Error('E_MAC_VALIDATION_DIRECTORY');
}
async function safeAncestors(path) {
  for (let at = path;; at = dirname(at)) {
    const s = await lstat(at);
    if (!s.isDirectory() || s.isSymbolicLink() || s.mode & 0o022 || await realpath(at) !== at)
      throw Error('E_MAC_VALIDATION_UNSAFE_ANCESTOR');
    if (at === dirname(at)) break;
  }
}
async function newPrivateParent(path) {
  try { await mkdir(path, { mode: 0o700 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  await ownedDirectory(path, true);
}
async function sourceSnapshot(env) {
  const files = execFileSync('/usr/bin/git', ['ls-files', '-z', '--', '.'], { cwd: project, env }).toString().split('\0').filter(Boolean);
  if (!files.includes('scripts/validation/mac-validation.mjs')) throw Error('E_MAC_VALIDATION_SOURCE_NOT_TRACKED');
  const result = {};
  for (const path of files) {
    if (path.startsWith('/') || path.split('/').some(x => x === '..' || x === '.local')) throw Error('E_MAC_VALIDATION_SOURCE_PATH');
    const full = join(project, path), s = await lstat(full);
    if (!s.isFile() || s.isSymbolicLink() || await realpath(full) !== full) throw Error('E_MAC_VALIDATION_SOURCE_FILE');
    result[path] = hash(await readFile(full));
  }
  return result;
}
// Some retained native integration tests deliberately need the exact historical
// helper and private launcher runtime. Diagnose those inputs before a long run;
// never borrow them silently from another checkout or weaken product checks.
async function suitePreflight() {
  const checks = [];
  const check = async (name, action) => {
    try { await action(); checks.push({ name, passed: true }); }
    catch { checks.push({ name, passed: false }); }
  };
  await check('dependencies-local-to-checkout', async () => {
    await ownedDirectory(join(project, 'node_modules'));
    for (const name of ['sharp', '@fastify/multipart', 'vitest'])
      await ownedDirectory(join(project, 'node_modules', name));
  });
  await check('private-pinned-launcher-runtime', async () => {
    const path = join(project, '.local/launcher-runtime.json'), s = await lstat(path);
    if (!s.isFile() || s.isSymbolicLink() || s.uid !== process.getuid() || s.mode & 0o077 || s.nlink !== 1 || s.size > 4096)
      throw Error('runtime record');
    const value = JSON.parse(await readFile(path, 'utf8'));
    if (value.format !== 'tongzhou-project-node' || value.schemaVersion !== 1 || value.version !== '24.16.0' ||
        typeof value.relativeExecutable !== 'string' || !/^\.local\/[^\\\x00-\x1f\x7f]+\/bin\/node$/.test(value.relativeExecutable) ||
        value.relativeExecutable.split('/').some(p => !p || p === '.' || p === '..')) throw Error('runtime path');
    const runtime = join(project, value.relativeExecutable);
    if (await realpath(runtime) !== runtime) throw Error('runtime link');
    const pin = await verifyPinnedRuntime(runtime, 'darwin-' + process.arch);
    if (pin.sha256 !== value.sha256) throw Error('runtime digest');
  });
  await check('retained-c54-recovery-fixture', async () => {
    const path = join(project, '.local/validation-c55-20261016/native-recovery/c54-preserve-file.bin'), s = await lstat(path);
    if (!s.isFile() || s.isSymbolicLink() || s.uid !== process.getuid() || s.mode & 0o022 ||
        hash(await readFile(path)) !== 'e641a62787b3e8575ba4baccec4344023b4be2615e652f39ae1cf2d00c20a8de') throw Error('legacy fixture');
  });
  await check('cloud-fixture-parents', async () => {
    for (const path of ['systemd-backup-20261012', 'scheduled-gated-20261012'])
      await ownedDirectory(join(project, '.local/aliyun-deployment-20261011', path));
  });
  await check('checkout-socket-length', async () => {
    if (Buffer.byteLength(join(project, '.local/ws-12345678/s/c')) > 100) throw Error('socket path');
  });
  return { passed: checks.every(check => check.passed), checks };
}
async function main() {
  if (args.length !== 3 || !['--check-environment', '--check-suite', '--full'].includes(args[0]) || args[1] !== '--report-name' ||
      !/^[a-z][a-z0-9-]{0,63}$/.test(args[2])) throw Error('E_MAC_VALIDATION_ARGUMENTS');
  if (process.platform !== 'darwin') throw Error('E_MAC_VALIDATION_MAC_ONLY');
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || major === 22 && minor < 13) throw Error('E_MAC_VALIDATION_NODE_VERSION');
  if (await realpath(process.cwd()) !== project) throw Error('E_MAC_VALIDATION_PROJECT_CWD');
  const home = userInfo().homedir, node = await realpath(process.execPath);
  const env = { HOME: home, PATH: `${dirname(node)}:/usr/bin:/bin:/usr/sbin:/sbin`,
    LANG: 'en_US.UTF-8', TZ: 'Asia/Shanghai', CI: '1', NODE_DISABLE_COMPILE_CACHE: '1', TSX_DISABLE_CACHE: '1' };
  const local = join(project, '.local');
  try { await mkdir(local, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  await ownedDirectory(local);
  const parent = join(local, 'mac-validation'); await newPrivateParent(parent);
  const report = join(parent, args[2]);
  try { await mkdir(report, { mode: 0o700 }); }
  catch (error) { if (error.code === 'EEXIST') throw Error('E_MAC_VALIDATION_REPORT_EXISTS_NO_REPLAY'); throw error; }
  const save = async (name, value) => {
    const fd = openSync(join(report, name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try { writeSync(fd, JSON.stringify(value, null, 2) + '\n'); fsyncSync(fd); } finally { closeSync(fd); }
  };
  await save('intent.json', { at: stamp(), pid: process.pid, mode: args[0], automaticRetries: 0, modelsAllowed: 0 });
  const base = await realpath(execFileSync('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], { env }).toString().trim());
  await ownedDirectory(base, true); await safeAncestors(base);
  const temporary = await mkdtemp(join(base, 'tzcv-')); env.TMPDIR = temporary;
  await save('temporary-root.json', { path: temporary, uid: process.getuid(), retainedForInspection: args[0] === '--full' });
  await ownedDirectory(temporary, true); await safeAncestors(temporary);
  let outsideGit = false;
  try {
    execFileSync('/usr/bin/git', ['-C', temporary, 'rev-parse', '--show-toplevel'],
      { env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }, stdio: 'pipe' });
  } catch (error) { if (error.status !== 128) throw error; outsideGit = true; }
  if (!outsideGit) throw Error('E_MAC_VALIDATION_TEMP_IN_GIT');
  const socketParent = join(temporary, `tsx-${process.getuid()}`), socket = join(socketParent, '1234567.pipe');
  if (Buffer.byteLength(socket) > 94) throw Error('E_MAC_VALIDATION_IPC_PATH');
  await mkdir(socketParent, { mode: 0o700 });
  const server = createServer();
  await new Promise((yes, no) => { server.once('error', no); server.listen(socket, yes); });
  await new Promise((yes, no) => server.close(error => error ? no(error) : yes()));
  await rmdir(socketParent);
  await save('environment.json', { platform: process.platform, arch: process.arch, nodeVersion: process.version,
    nodePath: node, homeMatchesSystemUser: env.HOME === userInfo().homedir, temporaryOutsideGit: outsideGit,
    privateAncestorChainChecked: true, ipcProbeBytes: Buffer.byteLength(socket), ipcBindPassed: true,
    childEnvironmentKeys: Object.keys(env).sort() });
  if (args[0] === '--check-environment') {
    await rmdir(temporary);
    await save('result.json', { success: true, testsStarted: 0, modelsCalled: 0, removedOnlyEmptyTemporaryRoot: true });
    console.log(JSON.stringify({ state: 'environment-checked', reportDirectory: report, testsStarted: 0 })); return;
  }
  const suite = await suitePreflight(); await save('suite-preflight.json', suite);
  if (!suite.passed || args[0] === '--check-suite') {
    await rmdir(temporary);
    await save('result.json', { success: suite.passed, testsStarted: 0, modelsCalled: 0, removedOnlyEmptyTemporaryRoot: true });
    console.log(JSON.stringify({ state: suite.passed ? 'suite-environment-checked' : 'suite-environment-not-ready',
      reportDirectory: report, testsStarted: 0, failed: suite.checks.filter(x => !x.passed).map(x => x.name) }));
    process.exitCode = suite.passed ? 0 : 1; return;
  }
  const before = await sourceSnapshot(env);
  const head = execFileSync('/usr/bin/git', ['rev-parse', 'HEAD'], { cwd: project, env }).toString().trim();
  await save('source.json', { head, pins: before });
  const output = join(report, 'vitest.json'), log = openSync(join(report, 'output.log'), 'wx', 0o600);
  const command = ['--max-old-space-size=2048', 'node_modules/vitest/vitest.mjs', 'run', '--maxWorkers=1',
    '--no-file-parallelism', '--reporter=default', '--reporter=json', `--outputFile=${output}`];
  const child = spawn(node, command, { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let spawnError, logError, interrupted = false;
  child.once('error', error => { spawnError = error.code ?? 'E_TEST_SPAWN'; });
  const retain = bytes => {
    try { writeSync(log, bytes); }
    catch (error) { logError = error.code ?? 'E_TEST_LOG'; child.kill('SIGTERM'); }
  };
  child.stdout.on('data', retain); child.stderr.on('data', retain);
  const stop = signal => { if (!interrupted) { interrupted = true; child.kill(signal); } };
  const sigint = () => stop('SIGINT'), sigterm = () => stop('SIGTERM');
  process.once('SIGINT', sigint); process.once('SIGTERM', sigterm);
  const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  let sleep;
  let sleepClosed = Promise.resolve(null);
  if (child.pid) {
    sleep = spawn('/usr/bin/caffeinate', ['-i', '-w', String(child.pid)], { stdio: 'ignore' });
    sleepClosed = new Promise(resolve => { sleep.once('error', () => resolve(null)); sleep.once('close', code => resolve(code)); });
  }
  await save('process.json', { at: stamp(), supervisorPid: process.pid, pid: child.pid ?? null,
    sleepAssertionPid: sleep?.pid ?? null, command, automaticRetries: 0 });
  console.log(JSON.stringify({ state: 'tests-started', pid: child.pid, reportDirectory: report, automaticRetries: 0 }));
  const started = Date.now(), actual = await closed, sleepExit = await sleepClosed;
  process.removeListener('SIGINT', sigint); process.removeListener('SIGTERM', sigterm);
  try { fsyncSync(log); } catch (error) { logError ??= error.code ?? 'E_TEST_LOG'; } finally { closeSync(log); }
  await save('wait.json', { at: stamp(), ...actual, spawnError, interrupted, elapsedMs: Date.now() - started });
  let changed = [], sourceVerificationError;
  try {
    const after = await sourceSnapshot(env);
    changed = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(p => before[p] !== after[p]);
  } catch { sourceVerificationError = 'E_MAC_VALIDATION_FINAL_SOURCE'; }
  let tests;
  try { tests = JSON.parse(await readFile(output, 'utf8')); } catch { /* Missing report remains a failure. */ }
  const totals = tests && Object.fromEntries(['numTotalTests', 'numPassedTests', 'numFailedTests', 'numPendingTests', 'success'].map(k => [k, tests[k]]));
  const success = !spawnError && !logError && !interrupted && !sourceVerificationError && actual.code === 0 && !actual.signal && !changed.length && tests?.success === true;
  await save('result.json', { at: stamp(), ...actual, spawnError, logError, interrupted, sourceVerificationError, sleepAssertionExit: sleepExit,
    elapsedMs: Date.now() - started, sourceChanged: changed, completeFiles: tests?.testResults?.length ?? 0,
    totals, success, modelsAllowed: 0, automaticRetries: 0, temporaryRetained: temporary });
  console.log(JSON.stringify({ state: success ? 'tests-passed' : 'tests-not-passed', actualWaitResult: actual.code,
    reportDirectory: report, completeFiles: tests?.testResults?.length ?? 0, totals, sourceChanged: changed }));
  process.exitCode = success ? 0 : 1;
}
