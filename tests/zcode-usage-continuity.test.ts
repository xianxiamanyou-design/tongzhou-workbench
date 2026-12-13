import { afterEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { constants, existsSync, realpathSync } from 'node:fs';
import { appendFile, chmod, link, lstat, mkdir, mkdtemp, open, readFile, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { preserveZCodeUsageClient } from '../scripts/distribution/zcode-usage-continuity.js';

// Faults affect only this test's owned filesystem fixture, never a CLI flag/env.
vi.mock('node:fs/promises', async importOriginal => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return { ...original, open: vi.fn(original.open) };
});
const actualFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
// This helper is called only after the Darwin Host migration. POSIX filesystem
// fixtures also run on Linux; Windows has no getuid/O_NOFOLLOW contract here.
const posixIt = it.skipIf(process.platform === 'win32');
const roots: string[] = [], sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const compiledName = 'zcode-usage-client.mjs', manifestName = 'zcode-usage-client.json';
async function file(path: string, bytes: Buffer | string, mode = 0o600) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, bytes, { mode }); await chmod(path, mode);
}
async function fixture() {
  const root = await mkdtemp(join(realpathSync(tmpdir()), 'tongzhou-usage-continuity-')); roots.push(root);
  const options = { sourceRoot: join(root, '旧程序 中文 空格'), targetRoot: join(root, '新程序 中文 空格'),
    sourceDataRoot: join(root, '旧资料 中文 空格'), targetDataRoot: join(root, '新资料 中文 空格') };
  for (const path of Object.values(options)) await mkdir(path, { mode: 0o700 });
  const entry = Buffer.from('// synthetic public usage entry; no imports or execution\n');
  const canary = join(root, 'client-must-never-run');
  const compiled = Buffer.from(`import fs from 'node:fs';fs.writeFileSync(${JSON.stringify(canary)},'executed');throw Error('must not execute');\n`);
  const manifest = Buffer.from(JSON.stringify({ hash: sha(compiled), sourceHash: sha(entry) }));
  for (const source of [options.sourceRoot, options.targetRoot]) await file(join(source, 'scripts/zcode-usage-entry.ts'), entry, 0o644);
  await file(join(options.sourceDataRoot, compiledName), compiled);
  await file(join(options.sourceDataRoot, manifestName), manifest);
  return { root, options, entry, compiled, manifest, canary };
}
afterEach(async () => {
  vi.restoreAllMocks(); vi.mocked(open).mockReset().mockImplementation(actualFs.open);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

posixIt('copies the exact prepared pair through Chinese/space paths, writes 0600 and publishes the manifest last without executing', async () => {
  const f = await fixture(), order: string[] = [];
  vi.mocked(open).mockImplementation(async (...args: Parameters<typeof actualFs.open>) => {
    if (typeof args[1] === 'number' && (args[1] & constants.O_CREAT)) order.push(String(args[0]));
    return actualFs.open(...args);
  });
  expect(await preserveZCodeUsageClient(f.options)).toEqual({ hash: sha(f.compiled), sourceHash: sha(f.entry), bytes: f.compiled.length + f.manifest.length, reused: false });
  expect(order).toEqual([join(f.options.targetDataRoot, compiledName), join(f.options.targetDataRoot, manifestName)]);
  for (const [name, expected] of [[compiledName, f.compiled], [manifestName, f.manifest]] as const) {
    const path = join(f.options.targetDataRoot, name);
    expect(await readFile(path)).toEqual(expected); expect((await lstat(path)).mode & 0o777).toBe(0o600);
  }
  expect(existsSync(f.canary)).toBe(false);
});

posixIt('reuses only a complete exact valid pair without changing either inode or original inputs', async () => {
  const f = await fixture(); await preserveZCodeUsageClient(f.options);
  const paths = [join(f.options.targetDataRoot, compiledName), join(f.options.targetDataRoot, manifestName)];
  const before = await Promise.all(paths.map(path => lstat(path, { bigint: true })));
  expect((await preserveZCodeUsageClient(f.options)).reused).toBe(true);
  expect(await Promise.all(paths.map(path => lstat(path, { bigint: true })))).toEqual(before);
  expect(await readFile(join(f.options.sourceDataRoot, compiledName))).toEqual(f.compiled);
  expect(existsSync(f.canary)).toBe(false);
});

posixIt.each(['compiled-missing', 'manifest-missing', 'both-missing', 'stale-entry', 'changed-target-entry', 'bad-hash', 'extra-field', 'duplicate-key', 'empty', 'oversized', 'hardlink', 'writable-file', 'public-data', 'source-link', 'entry-parent-link', 'root-link'] as const)('refuses %s before copying or searching an unrelated .local/profile', async mode => {
  const f = await fixture(), compiled = join(f.options.sourceDataRoot, compiledName), manifest = join(f.options.sourceDataRoot, manifestName);
  await file(join(f.options.sourceRoot, '.local', compiledName), f.compiled);
  await file(join(f.options.sourceRoot, '.local', manifestName), f.manifest);
  if (mode === 'compiled-missing' || mode === 'both-missing') await rm(compiled);
  if (mode === 'manifest-missing' || mode === 'both-missing') await rm(manifest);
  if (mode === 'stale-entry') await file(manifest, JSON.stringify({ hash: sha(f.compiled), sourceHash: sha('old source') }));
  if (mode === 'changed-target-entry') await file(join(f.options.targetRoot, 'scripts/zcode-usage-entry.ts'), 'changed source');
  if (mode === 'bad-hash') await file(manifest, JSON.stringify({ hash: sha('wrong'), sourceHash: sha(f.entry) }));
  if (mode === 'extra-field') await file(manifest, JSON.stringify({ hash: sha(f.compiled), sourceHash: sha(f.entry), accepted: true }));
  if (mode === 'duplicate-key') await file(manifest, `{"hash":"${sha(f.compiled)}","hash":"${sha(f.compiled)}","sourceHash":"${sha(f.entry)}"}`);
  if (mode === 'empty') await file(compiled, '');
  if (mode === 'oversized') await file(compiled, Buffer.alloc(4 * 1024 * 1024 + 1));
  if (mode === 'hardlink') await link(compiled, join(f.root, 'outside-hardlink'));
  if (mode === 'writable-file') await chmod(compiled, 0o622);
  if (mode === 'public-data') await chmod(f.options.sourceDataRoot, 0o755);
  if (mode === 'source-link') { await rename(compiled, join(f.root, 'linked-content')); await symlink(join(f.root, 'linked-content'), compiled); }
  if (mode === 'entry-parent-link') { const scripts = join(f.options.sourceRoot, 'scripts'); await rename(scripts, join(f.root, 'scripts-reference')); await symlink(join(f.root, 'scripts-reference'), scripts); }
  if (mode === 'root-link') { const alias = join(f.root, 'old-data-alias'); await symlink(f.options.sourceDataRoot, alias); f.options.sourceDataRoot = alias; }
  await expect(preserveZCodeUsageClient(f.options)).rejects.toThrow();
  expect(existsSync(join(f.options.targetDataRoot, compiledName))).toBe(false);
  expect(existsSync(join(f.options.targetDataRoot, manifestName))).toBe(false);
  expect(existsSync(f.canary)).toBe(false);
});

posixIt.each(['one-file', 'different-compiled', 'different-manifest', 'target-link', 'target-hardlink'] as const)('preserves every pre-existing target on %s conflict', async mode => {
  const f = await fixture(), target = join(f.options.targetDataRoot, compiledName), manifest = join(f.options.targetDataRoot, manifestName);
  await file(target, mode === 'different-compiled' ? 'existing unrelated bytes' : f.compiled);
  if (mode !== 'one-file') await file(manifest, mode === 'different-manifest' ? JSON.stringify({ hash: sha('other'), sourceHash: sha(f.entry) }) : f.manifest);
  if (mode === 'target-link') { await rename(target, join(f.root, 'unrelated-target')); await symlink(join(f.root, 'unrelated-target'), target); }
  if (mode === 'target-hardlink') await link(target, join(f.root, 'unrelated-target'));
  const before = await readFile(target), beforeStat = await lstat(target, { bigint: true });
  await expect(preserveZCodeUsageClient(f.options)).rejects.toThrow();
  expect(await readFile(target)).toEqual(before); expect(await lstat(target, { bigint: true })).toEqual(beforeStat);
});

posixIt('rejects a source replacement during open using the original inode instead of its new matching bytes', async () => {
  const f = await fixture(), source = join(f.options.sourceDataRoot, compiledName);
  vi.mocked(open).mockImplementation(async (...args: Parameters<typeof actualFs.open>) => {
    if (String(args[0]) === source) { await rename(source, source + '.old'); await file(source, f.compiled); }
    return actualFs.open(...args);
  });
  await expect(preserveZCodeUsageClient(f.options)).rejects.toThrow('打开时已变化');
  expect(existsSync(join(f.options.targetDataRoot, compiledName))).toBe(false);
});

posixIt.each(['grows', 'truncates'] as const)('rejects a source that %s during a bounded read without allocating its new size', async mode => {
  const f = await fixture(), source = join(f.options.sourceDataRoot, compiledName), bufferSizes: number[] = [];
  let changed = false;
  vi.mocked(open).mockImplementation(async (...args: Parameters<typeof actualFs.open>) => {
    const handle = await actualFs.open(...args);
    if (String(args[0]) === source) {
      const original = handle.read.bind(handle);
      vi.spyOn(handle, 'read').mockImplementation((async (...readArgs: any[]) => {
        bufferSizes.push(readArgs[0].length);
        if (!changed && mode === 'truncates') { changed = true; await truncate(source, f.compiled.length - 5); }
        const result = await Reflect.apply(original, undefined, readArgs);
        if (!changed && mode === 'grows') { changed = true; await appendFile(source, Buffer.alloc(128)); }
        return result;
      }) as typeof handle.read);
    }
    return handle;
  });
  await expect(preserveZCodeUsageClient(f.options)).rejects.toThrow(mode === 'grows' ? '读取时增长' : '读取时截短');
  expect(changed).toBe(true); expect(Math.max(...bufferSizes)).toBe(f.compiled.length);
  expect(existsSync(join(f.options.targetDataRoot, compiledName))).toBe(false);
  expect(existsSync(join(f.options.targetDataRoot, manifestName))).toBe(false);
});

posixIt.each([compiledName, manifestName])('cleans only its created inodes after a genuine partial write of %s fails', async name => {
  const f = await fixture();
  vi.mocked(open).mockImplementation(async (...args: Parameters<typeof actualFs.open>) => {
    const handle = await actualFs.open(...args);
    if (String(args[0]) === join(f.options.targetDataRoot, name) && typeof args[1] === 'number' && (args[1] & constants.O_CREAT)) {
      const original = handle.writeFile.bind(handle);
      vi.spyOn(handle, 'writeFile').mockImplementation(async data => { await original(Buffer.from(data as Buffer).subarray(0, 7)); throw Error('synthetic partial write'); });
    }
    return handle;
  });
  await expect(preserveZCodeUsageClient(f.options)).rejects.toThrow('partial write');
  expect(existsSync(join(f.options.targetDataRoot, compiledName))).toBe(false);
  expect(existsSync(join(f.options.targetDataRoot, manifestName))).toBe(false);
  expect(await readFile(join(f.options.sourceDataRoot, compiledName))).toEqual(f.compiled);
});

posixIt('does not delete a foreign replacement inode when a partial write fails', async () => {
  const f = await fixture(), target = join(f.options.targetDataRoot, compiledName);
  vi.mocked(open).mockImplementation(async (...args: Parameters<typeof actualFs.open>) => {
    const handle = await actualFs.open(...args);
    if (String(args[0]) === target && typeof args[1] === 'number' && (args[1] & constants.O_CREAT)) {
      const original = handle.writeFile.bind(handle);
      vi.spyOn(handle, 'writeFile').mockImplementation(async data => {
        await original(Buffer.from(data as Buffer).subarray(0, 7));
        await rename(target, target + '.own-partial'); await file(target, 'foreign replacement');
        throw Error('synthetic partial replacement');
      });
    }
    return handle;
  });
  await expect(preserveZCodeUsageClient(f.options)).rejects.toThrow('partial replacement');
  expect(await readFile(target, 'utf8')).toBe('foreign replacement');
  expect(existsSync(join(f.options.targetDataRoot, manifestName))).toBe(false);
});
