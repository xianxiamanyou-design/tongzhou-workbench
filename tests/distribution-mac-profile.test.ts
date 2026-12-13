import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';

// Compile the actual standalone production helpers. The AppKit import does not
// initialize NSApplication; this fixture never opens a window or starts a server.
describe.runIf(process.platform === 'darwin')('Mac independent installation profile (native helpers, no GUI)', () => {
  let root: string, executable: string;
  let activeChildren = 0, nativeFailed = false, sequence = 0;
  const sha = (body: Buffer) => createHash('sha256').update(body).digest('hex');
  const mode = (path: string) => lstatSync(path).mode & 0o777;
  const directory = (name: string, permissions = 0o755) => {
    const path = join(root, name); mkdirSync(path, { recursive: true, mode: permissions }); chmodSync(path, permissions); return path;
  };
  async function native(command: string, args: string[], env = process.env): Promise<string> {
    const label = String(++sequence).padStart(2, '0');
    const child = spawn(command, args, { env, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    activeChildren++;
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    let launchError: Error | undefined;
    child.once('error', error => { launchError = error; });
    // A timeout must not kill an unobserved native process. The test runner's
    // timeout reports a pending operation; cleanup retains its fixture instead.
    const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(done => {
      child.once('close', (code, signal) => done({ code, signal }));
    });
    activeChildren--;
    const out = Buffer.concat(stdout), err = Buffer.concat(stderr);
    writeFileSync(join(root, `${label}-stdout.log`), out, { mode: 0o600 });
    writeFileSync(join(root, `${label}-stderr.log`), err, { mode: 0o600 });
    writeFileSync(join(root, `${label}-terminal.json`), JSON.stringify({
      pid: child.pid ?? null, executable: command, args, ...result, closeObserved: true,
      stdoutBytes: out.length, stdoutSha256: sha(out), stderrBytes: err.length, stderrSha256: sha(err),
      launchError: launchError?.message ?? null,
    }, null, 2), { mode: 0o600 });
    if (launchError || result.code !== 0 || result.signal !== null) nativeFailed = true;
    expect(launchError, err.toString()).toBeUndefined();
    expect(result.signal, err.toString()).toBeNull();
    expect(result.code, err.toString()).toBe(0);
    return out.toString('utf8');
  }
  async function choose(parent: string, daily = join(root, 'daily'), packageRoot = join(root, 'package')) {
    return JSON.parse(await native(executable, ['root', parent, daily, packageRoot])) as { accepted: boolean; path?: string; error?: string };
  }
  beforeAll(async () => {
    const ordinaryLocal = resolve('.local');
    const local = resolve(process.env.TONGZHOU_NATIVE_PROFILE_TEST_PARENT ?? ordinaryLocal);
    expect(local === ordinaryLocal || local.startsWith(ordinaryLocal + '/'), 'Native test evidence must remain inside this checkout .local').toBe(true);
    mkdirSync(local, { recursive: true, mode: 0o700 });
    root = realpathSync.native(mkdtempSync(join(local, 'mac-install-profile-'))); chmodSync(root, 0o700);
    const source = readFileSync(resolve('scripts/distribution/mac/TongzhouSetup.swift'), 'utf8');
    // Keep all file/runtime/download helper declarations so the POSIX metadata
    // substitutions below the original profile helpers are also type-checked.
    // Stop before the Setup delegate and the application's top-level entry.
    const boundary = source.indexOf('final class Setup: NSObject');
    expect(boundary).toBeGreaterThan(0);
    const compatible = '/Library/Developer/CommandLineTools/SDKs/MacOSX15.4.sdk';
    const available = '/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk';
    const systemSdk = '/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk';
    const selectedSdk = [compatible, available, systemSdk].find(path => existsSync(path));
    expect(selectedSdk, 'An installed macOS SDK is required').toBeDefined();
    // Resolve the system SDK alias once and record the exact selected version;
    // a failed compile never silently tries a different SDK configuration.
    const sdk = realpathSync.native(selectedSdk!);
    const swift = join(root, 'actual-profile.swift'); executable = join(root, 'actual-profile');
    writeFileSync(swift, `${source.slice(0, boundary)}
let values = CommandLine.arguments
if values[1] == "root" {
    var result: [String:Any]
    do {
        let chosen = try independentInstallationRoot(in:URL(fileURLWithPath:values[2],isDirectory:true),daily:URL(fileURLWithPath:values[3],isDirectory:true),package:URL(fileURLWithPath:values[4],isDirectory:true))
        result = ["accepted":true,"path":chosen.path]
    } catch SetupError.message(let notice) { result = ["accepted":false,"error":notice] }
      catch { result = ["accepted":false,"error":"UNEXPECTED_NATIVE_ERROR"] }
    print(String(data:try JSONSerialization.data(withJSONObject:result,options:[.sortedKeys]),encoding:.utf8)!)
} else {
    let result = values.dropFirst(3).map { workbenchAddress($0,port:Int(values[2])!) != nil }
    print(String(data:try JSONSerialization.data(withJSONObject:result),encoding:.utf8)!)
}
`, { mode: 0o600 });
    const cache = directory('swift-cache', 0o700);
    writeFileSync(join(root, 'compiler-input.json'), JSON.stringify({ selectedSdk, sdk, sourceSha256: sha(Buffer.from(source)), helperSha256: sha(readFileSync(swift)), appInitialized: false }), { mode: 0o600 });
    await native('/usr/bin/swiftc', ['-sdk', sdk, '-module-cache-path', cache, '-swift-version', '5', '-o', executable, swift], { ...process.env, CLANG_MODULE_CACHE_PATH: cache });
  }, 90000);
  afterAll(() => {
    if (!root) return;
    if (activeChildren === 0 && !nativeFailed) {
      // Preserve the small exact compiler/process receipts; discard only this
      // run's rebuildable module cache, executable and filesystem fixtures.
      for (const name of readdirSync(root)) {
        if (name === 'compiler-input.json' || /^\d+-(stdout\.log|stderr\.log|terminal\.json)$/.test(name)) continue;
        rmSync(join(root, name), { recursive: true, force: true });
      }
      console.info(`Native helper compiler/process receipts: ${root}`);
    } else console.error(`Native helper evidence retained: ${root}; activeChildren=${activeChildren}`);
  });

  it('creates only a private child in a normal owner folder and reuses its existing contents unchanged', async () => {
    const parent = directory('正常 中文与空格'), sentinel = join(parent, '原有资料.txt');
    writeFileSync(sentinel, 'SYNTHETIC_EXISTING_PARENT_DATA\n', { mode: 0o644 });
    const before = sha(readFileSync(sentinel));
    const result = await choose(parent), child = join(parent, '同舟独立试用');
    expect(result).toEqual({ accepted: true, path: child });
    expect(mode(parent)).toBe(0o755); expect(mode(child)).toBe(0o700);
    expect(readdirSync(parent).sort()).toEqual(['原有资料.txt', '同舟独立试用'].sort());
    const old = join(child, '已确认资料.txt'); writeFileSync(old, 'SYNTHETIC_TRIAL_DATA', { mode: 0o600 });
    const oldSha = sha(readFileSync(old));
    expect(await choose(parent)).toEqual(result);
    expect(sha(readFileSync(old))).toBe(oldSha); expect(sha(readFileSync(sentinel))).toBe(before);
    expect(existsSync(join(root, 'daily'))).toBe(false); expect(existsSync(join(root, 'package'))).toBe(false);
  });
  it('rejects a public existing trial child without fixing its permissions or touching its data', async () => {
    const parent = directory('existing-public'), child = join(parent, '同舟独立试用');
    mkdirSync(child, { mode: 0o755 }); chmodSync(child, 0o755);
    const old = join(child, '已确认资料.txt'); writeFileSync(old, 'SYNTHETIC_DO_NOT_REPAIR'); const before = sha(readFileSync(old));
    expect((await choose(parent)).accepted).toBe(false);
    expect(mode(child)).toBe(0o755); expect(sha(readFileSync(old))).toBe(before); expect(readdirSync(child)).toEqual(['已确认资料.txt']);
  });
  it('rejects writable parents before creating a trial directory', async () => {
    for (const permissions of [0o775, 0o757]) {
      const parent = directory(`writable-${permissions.toString(8)}`, permissions);
      expect((await choose(parent)).accepted).toBe(false);
      expect(mode(parent)).toBe(permissions); expect(readdirSync(parent)).toEqual([]);
    }
  });
  it('rejects linked parents, linked ancestors and a linked child while preserving every target', async () => {
    const target = directory('link-target'); writeFileSync(join(target, '原资料.txt'), 'SYNTHETIC_TARGET');
    const targetSha = sha(readFileSync(join(target, '原资料.txt')));
    const alias = join(root, 'parent-link'); symlinkSync(target, alias);
    expect((await choose(alias)).accepted).toBe(false); expect(lstatSync(alias).isSymbolicLink()).toBe(true);
    mkdirSync(join(target, 'nested'), { mode: 0o755 });
    expect((await choose(join(alias, 'nested'))).accepted).toBe(false); expect(readdirSync(join(target, 'nested'))).toEqual([]);
    const parent = directory('linked-child'), child = join(parent, '同舟独立试用'); symlinkSync(target, child);
    expect((await choose(parent)).accepted).toBe(false); expect(lstatSync(child).isSymbolicLink()).toBe(true);
    expect(sha(readFileSync(join(target, '原资料.txt')))).toBe(targetSha);
    expect(readdirSync(target).sort()).toEqual(['原资料.txt', 'nested'].sort());
  });
  it('refuses both directions of daily/package overlap, including case variants, before any creation', async () => {
    for (const protectedKind of ['daily', 'package'] as const) {
      for (const relationship of ['equal', 'ancestor', 'descendant', 'case'] as const) {
        const parent = directory(`${protectedKind}-${relationship}`), child = join(parent, '同舟独立试用');
        const protectedRoot = relationship === 'ancestor' ? parent : relationship === 'descendant' ? join(child, '资料') : relationship === 'case' ? child.toUpperCase() : child;
        const result = protectedKind === 'daily' ? await choose(parent, protectedRoot) : await choose(parent, undefined, protectedRoot);
        expect(result.accepted, `${protectedKind}/${relationship}`).toBe(false); expect(readdirSync(parent)).toEqual([]);
      }
    }
  });
  it('allows a similarly named sibling without treating string prefixes as an overlap', async () => {
    const parent = directory('sibling-prefix'), child = join(parent, '同舟独立试用');
    expect(await choose(parent, child + '-日常', child + '-准备包')).toEqual({ accepted: true, path: child });
  });
  it('accepts only the selected ready port and rejects remote, credentialed or modified addresses', async () => {
    const addresses = ['http://127.0.0.1:4382', 'http://127.0.0.1:4382/', 'http://127.0.0.1:4317',
      'https://127.0.0.1:4382', 'http://localhost:4382', 'http://127.0.0.2:4382', 'http://example.invalid:4382',
      'http://name@127.0.0.1:4382', 'http://name:password@127.0.0.1:4382', 'http://127.0.0.1:4382/?next=4317',
      'http://127.0.0.1:4382/#token', 'http://127.0.0.1:4382/admin', 'http://127.0.0.1:4382//'];
    expect(JSON.parse(await native(executable, ['address', '4382', ...addresses]))).toEqual(addresses.map((_, index) => index < 2));
    expect(JSON.parse(await native(executable, ['address', '4317', 'http://127.0.0.1:4317', 'http://127.0.0.1:4382']))).toEqual([true, false]);
  });
});
