import { createHash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '..');
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const manifestPath = join(root, 'scripts/distribution/zcode-host-inputs.json');

it('binds the reviewed platform manifest to the production root pin and the installed locked Zod release', async () => {
  const bytes = await readFile(manifestPath);
  const source = await readFile(join(root, 'scripts/distribution/zcode-host-rebuild.ts'), 'utf8');
  const pins = [...source.matchAll(/const inputManifestSha256='([a-f0-9]{64})';/g)];
  expect(pins).toHaveLength(1); expect(digest(bytes)).toBe(pins[0][1]);
  const lock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8'));
  const installed = JSON.parse(await readFile(join(root, 'node_modules/zod/package.json'), 'utf8'));
  expect(installed.version).toBe('4.6.7');
  expect(lock.packages['node_modules/zod'].version).toBe(installed.version);
  const manifest = JSON.parse(bytes.toString('utf8'));
  expect(manifest.platformDependencies.find((item: { path: string }) => item.path === 'node_modules/zod/package.json')?.sha256)
    .toBe(digest(await readFile(join(root, 'node_modules/zod/package.json'))));
});

it('enumerates every current Zod public executable and package metadata file without omissions, stale paths or links', async () => {
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const paths: string[] = [];
  const visit = async (relative: string) => {
    const path = join(root, relative), stat = await lstat(path);
    expect(stat.isSymbolicLink(), relative).toBe(false);
    if (stat.isDirectory()) {
      for (const entry of await readdir(path)) await visit(`${relative}/${entry}`);
    } else {
      expect(stat.isFile(), relative).toBe(true);
      if (/\.(?:cjs|mjs|js|json)$/.test(relative) || relative === 'node_modules/zod/LICENSE') {
        expect(stat.nlink, relative).toBe(1); paths.push(relative);
      }
    }
  };
  await visit('node_modules/zod');
  const actual = await Promise.all(paths.sort((a, b) => a.localeCompare(b)).map(async path => {
    const bytes = await readFile(join(root, path));
    return { path, bytes: bytes.length, sha256: digest(bytes) };
  }));
  expect(manifest.platformDependencies).toEqual(actual);
});
