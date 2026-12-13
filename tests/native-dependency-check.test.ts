import { afterEach, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const checkPath = fileURLToPath(new URL('../scripts/distribution/native-dependency-check.mjs', import.meta.url));
const projectSource = resolve(dirname(checkPath), '../..');
const projectRequire = createRequire(pathToFileURL(checkPath));
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function file(path: string, body: string) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, body, { mode: 0o600 });
}
async function fixture() {
  // Unix fixtures must not inherit a deep project TMPDIR or an ancestor AGENTS.md.
  // Windows uses its actual canonical temporary folder, without guessing a drive.
  const parent = await realpath(process.platform === 'darwin' ? '/private/tmp' : process.platform === 'win32' ? tmpdir() : '/tmp');
  const root = await realpath(await mkdtemp(join(parent, 'tz-native-deps-')));
  roots.push(root); await chmod(root, 0o700);
  const source = join(root, 'candidate', 'source'), modules = join(source, 'node_modules');
  const check = join(source, 'scripts', 'distribution', 'native-dependency-check.mjs');
  await mkdir(modules, { recursive: true, mode: 0o700 });
  await file(join(source, 'package.json'), '{"type":"module"}\n');
  await mkdir(dirname(check), { recursive: true, mode: 0o700 });
  await copyFile(checkPath, check);
  return { root, source, modules, check };
}
const markerCode = (path: string) => `require('node:fs').writeFileSync(${JSON.stringify(path)}, 'SYNTHETIC_PACKAGE_EXECUTED');`;

async function syntheticPackage(modules: string, name: 'sharp' | '@fastify/multipart', onLoad = '', onBuffer = '') {
  const directory = join(modules, name);
  const version = name === 'sharp' ? '0.35.5' : '10.1.2';
  await file(join(directory, 'package.json'), JSON.stringify({ name, version, type: 'commonjs',
    exports: name === 'sharp' ? { '.': './index.cjs' } : { '.': './index.cjs', './package.json': './package.json' } }));
  // These explicit synthetic outputs exercise origin checks, never native proof.
  const body = name === 'sharp' ? `${onLoad}
let externalLoaded = false;
function syntheticSharp() {
  let webp = false;
  const image = {
    timeout() { return image; },
    raw() { webp = false; return image; },
    webp() { webp = true; return image; },
    async toBuffer(options) {
      if (!externalLoaded) { externalLoaded = true; ${onBuffer} }
      const data = webp ? Buffer.from('RIFF0000WEBP_SYNTHETIC') : Buffer.from([32,96,160,32,96,160,32,96,160,32,96,160]);
      return options && options.resolveWithObject ? { data, info: { width: 2, height: 2, channels: 3 } } : data;
    }
  };
  return image;
}
syntheticSharp.versions = { sharp: '0.35.5' };
module.exports = syntheticSharp;
` : `${onLoad}\nmodule.exports = function syntheticMultipart() {};\n`;
  await file(join(directory, 'index.cjs'), body);
}

async function runCheck(check: string, source: string, temporary: string, deadlineMs = 15_000) {
  const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: temporary, TEMP: temporary, TMP: temporary,
    NODE_COMPILE_CACHE: join(temporary, 'node-compile-cache') };
  for (const key of ['NODE_OPTIONS', 'NODE_PATH', 'NODE_V8_COVERAGE', 'NODE_USE_ENV_PROXY']) delete env[key];
  return await new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>((accept, reject) => {
    const child = spawn(process.execPath, [check], { cwd: source, shell: false, windowsHide: true,
      env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', expired = false;
    const timer = setTimeout(() => { expired = true; child.kill('SIGKILL'); }, deadlineMs);
    child.stdout.on('data', data => { stdout += String(data); });
    child.stderr.on('data', data => { stderr += String(data); });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (expired) reject(Error('Synthetic dependency-check child exceeded its deadline'));
      else accept({ code, signal, stdout, stderr });
    });
  });
}
function rejectedOrigin(result: Awaited<ReturnType<typeof runCheck>>) {
  expect(result.signal).toBeNull(); expect(result.code, result.stderr).toBe(1);
  expect(result.stdout).toBe(''); expect(result.stderr).toContain('候选依赖来源越界');
}

it('rejects same-version ancestor packages before either package entry executes when the candidate is missing them', async () => {
  const f = await fixture(), ancestorModules = join(f.root, 'node_modules');
  const sharpMarker = join(f.root, 'sharp-entry.txt'), multipartMarker = join(f.root, 'multipart-entry.txt');
  await syntheticPackage(ancestorModules, 'sharp', markerCode(sharpMarker));
  await syntheticPackage(ancestorModules, '@fastify/multipart', markerCode(multipartMarker));
  rejectedOrigin(await runCheck(f.check, f.source, f.root));
  expect(existsSync(sharpMarker)).toBe(false); expect(existsSync(multipartMarker)).toBe(false);
});

it.each(['sharp', '@fastify/multipart'] as const)('rejects a candidate %s package link outside its node_modules before executing package code', async name => {
  const f = await fixture(), outsideModules = join(f.root, 'outside', 'node_modules');
  const markers = { sharp: join(f.root, 'sharp-entry.txt'), '@fastify/multipart': join(f.root, 'multipart-entry.txt') };
  for (const dependency of ['sharp', '@fastify/multipart'] as const) {
    await syntheticPackage(dependency === name ? outsideModules : f.modules, dependency, markerCode(markers[dependency]));
  }
  const link = join(f.modules, name); await mkdir(dirname(link), { recursive: true, mode: 0o700 });
  // Directory junctions exercise real Windows path resolution without symlink privileges.
  await symlink(join(outsideModules, name), link, process.platform === 'win32' ? 'junction' : 'dir');
  rejectedOrigin(await runCheck(f.check, f.source, f.root));
  for (const marker of Object.values(markers)) expect(existsSync(marker)).toBe(false);
});

it.each(['load', 'decode'] as const)('rejects a local package loading ancestor CJS code during %s instead of reporting native success', async stage => {
  const f = await fixture(), marker = join(f.root, 'ancestor-executed.txt');
  const ancestor = join(f.root, 'node_modules', 'tz-synthetic-ancestor');
  await file(join(ancestor, 'package.json'), '{"name":"tz-synthetic-ancestor","main":"index.cjs"}\n');
  await file(join(ancestor, 'index.cjs'), `${markerCode(marker)}\nmodule.exports = {};\n`);
  const load = "require('tz-synthetic-ancestor');";
  await syntheticPackage(f.modules, 'sharp', stage === 'load' ? load : '', stage === 'decode' ? load : '');
  await syntheticPackage(f.modules, '@fastify/multipart');
  rejectedOrigin(await runCheck(f.check, f.source, f.root));
  expect(existsSync(marker)).toBe(true);
});

it('does not report native success for entirely local synthetic JavaScript packages with no loaded native module', async () => {
  const f = await fixture();
  await syntheticPackage(f.modules, 'sharp'); await syntheticPackage(f.modules, '@fastify/multipart');
  const result = await runCheck(f.check, f.source, f.root);
  expect(result.signal).toBeNull(); expect(result.code, result.stderr).toBe(1);
  expect(result.stdout).toBe(''); expect(result.stderr).toContain('附件原生依赖未实际加载');
});

async function installedNativeBinary() {
  const report = process.platform === 'linux' ? process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } : undefined;
  const platform = process.platform === 'linux' && !report?.header?.glibcVersionRuntime ? 'linuxmusl' : process.platform;
  // Resolve/read only: the Vitest parent never loads sharp or the native binary.
  const entry = projectRequire.resolve(`@img/sharp-${platform}-${process.arch}/sharp.node`);
  if (entry.endsWith('.node')) return await realpath(entry);
  const lib = join(dirname(entry), 'lib'), binaries = (await readdir(lib)).filter(name => name.endsWith('.node'));
  expect(binaries, 'The installed sharp platform package must provide one native binary').toHaveLength(1);
  return await realpath(join(lib, binaries[0]!));
}
it('rejects a local shim that actually loads a native binary from the project outside the candidate', async () => {
  const f = await fixture(), native = await installedNativeBinary(), marker = join(f.root, 'external-native-loaded.txt');
  await syntheticPackage(f.modules, 'sharp', `require(${JSON.stringify(native)});\n${markerCode(marker)}`);
  await syntheticPackage(f.modules, '@fastify/multipart');
  rejectedOrigin(await runCheck(f.check, f.source, f.root));
  expect(existsSync(marker)).toBe(true);
});

it('checks the current real local dependencies and preserves the exact successful native receipt', async () => {
  const f = await fixture(), result = await runCheck(checkPath, projectSource, f.root, 30_000);
  expect(result.signal).toBeNull(); expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toBe('{"state":"checked","check":"png-webp-native","sharpVersion":"0.35.5","multipartVersion":"10.1.2"}\n');
  expect(result.stderr).not.toMatch(/\berror\b/i);
}, 45_000);
