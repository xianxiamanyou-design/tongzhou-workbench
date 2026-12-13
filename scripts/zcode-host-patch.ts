/** Offline maintenance: export only the reviewed Host source delta, then replay it in a fresh directory.
 * Does not include account files, install dependencies, start services or invoke models.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { readFile, writeFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
const revision = '29628c9acdb81b703bbd4080c207a0e7ce5e276e';
const files = ['packages/server/src/entry-http.ts', 'packages/services/src/node.ts', 'packages/shared/src/zcode-protocol/index.ts',
  ...['zcodeAgentService.ts', 'zcodeAgentProcessManager.ts', 'zcodeTaskIndexSyncer.ts'].map(p => `packages/services/src/zcode-agent/${p}`)];
const [sourceArg, modifiedArg, destinationArg] = process.argv.slice(2);
if (!sourceArg || !modifiedArg || !destinationArg) throw Error('Usage: zcode-host-patch <official-git-source> <modified-host> <new-output-directory>');
const source = resolve(sourceArg), modified = resolve(modifiedArg), destination = resolve(destinationArg);
const actual = execFileSync('git', ['-C', source, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
if (actual !== revision) throw Error('Official source revision mismatch');
const temporary = await mkdtemp(join(tmpdir(), 'relay-zcode-patch-'));
const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
try {
  const entries = [];
  for (const file of files) {
    const original = execFileSync('git', ['-C', source, 'show', `${revision}:${file}`], { maxBuffer: 4 * 1024 * 1024 });
    const changed = await readFile(join(modified, file));
    for (const [folder, data] of [['old', original], ['new', changed], ['replay', original]] as const) {
      const path = join(temporary, folder, file); await mkdir(dirname(path), { recursive: true }); await writeFile(path, data);
    }
    entries.push({ path: file, before: sha(original), after: sha(changed) });
  }
  const diff = spawnSync('git', ['diff', '--no-index', '--no-ext-diff', '--', 'old', 'new'], { cwd: temporary, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
  if (diff.status !== 1) throw Error('Expected a nonempty reviewed source delta');
  const patch = diff.stdout.replaceAll('a/old/', 'a/').replaceAll('b/new/', 'b/');
  const patchFile = join(temporary, 'host.patch'); await writeFile(patchFile, patch);
  execFileSync('git', ['apply', '--check', patchFile], { cwd: join(temporary, 'replay') });
  execFileSync('git', ['apply', patchFile], { cwd: join(temporary, 'replay') });
  for (const entry of entries) if (sha(await readFile(join(temporary, 'replay', entry.path))) !== entry.after)
    throw Error('Replayed source mismatch');
  const notices = ['LICENSE', 'NOTICE.md', 'THIRD-PARTY-NOTICES.md'].map(name => ({ name,
    data: execFileSync('git', ['-C', source, 'show', `${revision}:${name}`], { maxBuffer: 32 * 1024 * 1024 }) }));
  // mkdir without recursive is intentional: never overwrite a prior patch/checkpoint.
  await mkdir(destination);
  await writeFile(join(destination, 'host.patch'), patch);
  for (const { name, data } of notices) await writeFile(join(destination, name), data);
  await writeFile(join(destination, 'manifest.json'), JSON.stringify({ revision, patchHash: sha(patch), files: entries,
    replayVerified: true, realTaskVerified: false, note: 'Experimental Host changes; platform worker modules and locked upstream build dependencies required.' }, null, 2));
  console.log(JSON.stringify({ files: entries.length, patchHash: sha(patch), replayVerified: true }));
} finally { await rm(temporary, { recursive: true, force: true }); }
