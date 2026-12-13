import { afterEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm, chmod, symlink, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const pin = vi.hoisted(() => ({ value: '' }));
vi.mock('../scripts/distribution/runtime-pins.mjs', () => ({ runtimeExecutableHashes: {
  [`darwin-${process.arch}`]: pin.value,
} }));
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'relay-launcher-node-'))); roots.push(root);
  await mkdir(join(root, '.local/runtime/bin'), { recursive: true, mode: 0o700 });
  const node = join(root, '.local/runtime/bin/node'); await writeFile(node, 'synthetic pinned Node', { mode: 0o700 });
  pin.value = createHash('sha256').update('synthetic pinned Node').digest('hex');
  vi.resetModules();
  const { resolveLauncherRuntime } = await import('../scripts/launcher-runtime.mjs');
  const config = { format: 'tongzhou-project-node', schemaVersion: 1, version: '24.16.0',
    relativeExecutable: '.local/runtime/bin/node', sha256: pin.value };
  const file = join(root, '.local/launcher-runtime.json');
  const save = (value = config) => writeFile(file, JSON.stringify(value), { mode: 0o600 });
  return { root, node, config, file, save, resolveLauncherRuntime };
}
it('preserves the legacy choice when no owned pin exists; configured selection uses only the project runtime', async () => {
  if (process.platform !== 'darwin') return;
  const f = await fixture();
  expect(await f.resolveLauncherRuntime(f.root)).toEqual({ configured: false });
  await f.save(); expect(await f.resolveLauncherRuntime(f.root)).toEqual({ configured: true, nodePath: f.node, version: '24.16.0' });
});
it('rejects unknown versions, paths, substituted hashes and extra settings instead of silently falling back', async () => {
  if (process.platform !== 'darwin') return;
  const f = await fixture();
  for (const patch of [{ version: '24.19.0' }, { sha256: '0'.repeat(64) }, { relativeExecutable: '/usr/bin/node' },
    { relativeExecutable: '.local/../outside/bin/node' }, { relativeExecutable: '.local/runtime/bin/node\n' }, { extra: true }]) {
    await f.save({ ...f.config, ...patch }); await expect(f.resolveLauncherRuntime(f.root)).rejects.toThrow();
  }
});
it('rejects overwritten bytes and unsafe config, executable or parent permissions', async () => {
  if (process.platform !== 'darwin') return;
  const f = await fixture(); await f.save();
  for (const [path, bad, good] of [[f.file, 0o644, 0o600], [f.node, 0o777, 0o700], [join(f.root, '.local/runtime'), 0o777, 0o700]] as const) {
    await chmod(path, bad); await expect(f.resolveLauncherRuntime(f.root)).rejects.toThrow(); await chmod(path, good);
  }
  await writeFile(f.node, 'replaced runtime'); await expect(f.resolveLauncherRuntime(f.root)).rejects.toThrow('摘要');
});
it('does not follow a config or executable symlink into another installation', async () => {
  if (process.platform !== 'darwin') return;
  const f = await fixture(); await f.save();
  await rm(f.node); await symlink(f.file, f.node); await expect(f.resolveLauncherRuntime(f.root)).rejects.toThrow();
  await rm(f.file); await symlink(f.node, f.file); await expect(f.resolveLauncherRuntime(f.root)).rejects.toThrow();
});
