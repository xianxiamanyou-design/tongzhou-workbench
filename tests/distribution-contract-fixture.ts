/** Controlled native-boundary adapter for Linux contract regression only.
 * The fixture represents a supported Mac release; its real file/receipt/tree
 * verifier is never mocked. Linux is not added as a desktop release target.
 * Mac and Windows use the original strict production entry points below.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { lstat, mkdir, readFile, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createDistributionControl, activeTuple, connect, prepare, start, status } from '../scripts/distribution/control.mjs';
import { createDistributionLifecycle, activateDistribution, rollbackDistribution } from '../scripts/distribution/lifecycle.js';
import { releaseTargets, sha256, verifyPreparedRelease, type ReleaseTarget } from '../scripts/distribution/manifest.mjs';
import { runtimeExecutableHashes, runtimePins } from '../scripts/distribution/runtime-pins.mjs';
import type { DataReport } from '../scripts/distribution/preflight.js';

export const nativeDistributionSupported = releaseTargets.includes(`${process.platform}-${process.arch}` as ReleaseTarget);
export const contractReleaseTarget: ReleaseTarget = nativeDistributionSupported ? `${process.platform}-${process.arch}` as ReleaseTarget : 'darwin-arm64';
const linuxFixtureInterpreterSha256 = 'b2959781cc5a74c357ffa02367efa8a0330cbb1c9cb347732fdfaaaca381cbcd';

async function fixtureInterpreter(runtime: string) {
  assert.equal(process.platform, 'linux'); assert.equal(process.arch, 'x64');
  assert.equal(process.versions.node, '24.16.0'); assert.equal(runtime, process.execPath);
  assert.equal(await realpath(runtime), runtime);
  const info = await lstat(runtime);
  assert(info.isFile() && !info.isSymbolicLink() && info.nlink === 1 && info.uid === process.getuid!() && !(info.mode & 0o022));
  assert.equal(sha256(await readFile(runtime)), linuxFixtureInterpreterSha256);
}

async function fixtureRuntimeBoundary(runtime: string, target: ReleaseTarget) {
  await fixtureInterpreter(runtime); assert.equal(target, contractReleaseTarget);
  // This is the supported release's synthetic boundary declaration, not an
  // assertion that a Mac executable was run on Linux or that Linux is supported.
  const pin = runtimePins[contractReleaseTarget];
  return {version: pin.version, target, sha256: runtimeExecutableHashes[target], archiveHash: pin.sha256};
}

async function fixtureNpmBoundary(runtime: string, target: ReleaseTarget) {
  await fixtureInterpreter(runtime); assert.equal(target, contractReleaseTarget);
  const npm = resolve(dirname(runtime), '../lib/node_modules/npm/bin/npm-cli.js');
  const info = await lstat(npm); assert(info.isFile() && !info.isSymbolicLink() && info.nlink === 1);
  // Existing prepare tests inject an offline run adapter; this path is recorded
  // in its arguments and is never executed or downloaded by this adapter.
  return npm;
}

async function fixturePreflight(source: string, data: string, runtime: string): Promise<DataReport> {
  await fixtureInterpreter(runtime); await verifyPreparedRelease(dirname(source));
  const loader = join(source, 'node_modules/tsx/dist/loader.mjs'), entry = join(source, 'scripts/distribution/preflight.ts');
  for (const file of [loader, entry]) {
    const info = await lstat(file); assert(info.isFile() && !info.isSymbolicLink() && info.nlink === 1);
  }
  const temporary = join(data, 'tmp'); await mkdir(temporary, {mode: 0o700});
  return await new Promise((accept, reject) => {
    const child = spawn(runtime, ['--import', pathToFileURL(loader).href, entry, '--data', data], {
      cwd: source, shell: false, stdio: ['ignore', 'pipe', 'pipe'],
      env: {PATH: dirname(runtime), TMPDIR: temporary, TMP: temporary, TEMP: temporary, NODE_NO_WARNINGS: '1'},
    });
    let output = '', bytes = 0, expired = false;
    const timer = setTimeout(() => {expired = true; child.kill('SIGKILL');}, 30_000);
    child.stdout.on('data', chunk => {bytes += chunk.length; if (bytes <= 32768) output += chunk.toString(); else {expired = true; child.kill('SIGKILL');}});
    child.stderr.on('data', () => {});
    child.once('error', () => {clearTimeout(timer); reject(Error('候选版本预检未通过，原版本和数据保持可用；保留失败副本供检查'));});
    child.once('close', code => {
      clearTimeout(timer);
      if (code !== 0 || expired) return reject(Error('候选版本预检未通过，原版本和数据保持可用；保留失败副本供检查'));
      try {accept(JSON.parse(output.trim()));} catch {reject(Error('候选版本预检未通过，原版本和数据保持可用；保留失败副本供检查'));}
    });
  });
}

export const contractLifecycle = nativeDistributionSupported ? {activateDistribution, rollbackDistribution} : createDistributionLifecycle({
  target: () => contractReleaseTarget,
  verifyRuntime: fixtureRuntimeBoundary,
  preflight: fixturePreflight,
});
export const contractControl = nativeDistributionSupported ? {activeTuple, connect, prepare, start, status} : createDistributionControl({
  target: () => contractReleaseTarget, verifyRuntime: fixtureRuntimeBoundary, verifyNpm: fixtureNpmBoundary,
});
