/** Verify an explicitly reviewed publisher; a file hash alone is not provenance.
 * Fixed executable pins are checked inside the same observation as codesign.
 * Application callers must separately bind their sealed public resources.
 * No application is launched, no trust settings or credentials are changed.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { lstat, realpath, open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';

const exec = promisify(execFile);
export interface MacPublisherPin { publisherId: string; teamIdentifier: string; appIdentifier: string; binaryHash?: string }
type Command = (file: string, args: string[], options: {timeout: number; maxBuffer: number; env: Record<string, string>}) => Promise<{stderr: string | Buffer}>;
const signatureEnvironment = {PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', LC_ALL: 'C'};
export function macPublisherRequirement(pin: MacPublisherPin) {
  if (!/^[a-z0-9-]+$/.test(pin.publisherId) || !/^[A-Z0-9]{10}$/.test(pin.teamIdentifier) ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(pin.appIdentifier) ||
      (pin.binaryHash !== undefined && !/^[a-f0-9]{64}$/.test(pin.binaryHash)))
    throw Error('官方发行者固定身份无效');
  // '=' selects literal requirements rather than a file containing requirements.
  // Developer ID Application excludes ad-hoc and local development certificates.
  return `=anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "${pin.teamIdentifier}" and identifier "${pin.appIdentifier}"`;
}
export function createMacPublisherVerifier(command: Command = (file, args, options) => exec(file, args, options)) {
  return async (path: string, pin: MacPublisherPin, deep = false) => {
    const requirement = macPublisherRequirement(pin);
    if (process.platform !== 'darwin' || !isAbsolute(path) || await realpath(path) !== path)
      throw Error('发行者签名检查需要本机准确Mac程序路径');
    // codesign accepts a pathname. Hold the whole parent identity chain too:
    // moving a directory away and restoring it must not substitute another
    // executable while leaving the opened file's own metadata unchanged.
    const parents: {path: string; stat: Awaited<ReturnType<typeof lstat>>}[] = [];
    for (let at = dirname(path);;) {
      const stat = await lstat(at);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('发行者签名路径目录不安全');
      parents.push({path: at, stat});
      if (dirname(at) === at) break; at = dirname(at);
    }
    const before = await lstat(path);
    if ((!before.isFile() && !before.isDirectory()) || before.isSymbolicLink() || (before.mode & 0o022) ||
        (pin.binaryHash && (!before.isFile() || before.nlink !== 1 || before.size > 256 * 1024 * 1024)))
      throw Error('发行者签名目标文件或权限不安全');
    const same = (stat: typeof before) => before.dev === stat.dev && before.ino === stat.ino && before.size === stat.size &&
      before.mtimeMs === stat.mtimeMs && before.ctimeMs === stat.ctimeMs && before.mode === stat.mode && before.nlink === stat.nlink;
    const file = pin.binaryHash ? await open(path, constants.O_RDONLY | constants.O_NOFOLLOW) : undefined;
    const pinned = async () => {
      if (!file) return;
      if (!same(await file.stat()) || !same(await lstat(path))) throw Error('程序在发行者签名检查期间改变');
      const hash = createHash('sha256'); let size = 0;
      for await (const bytes of file.createReadStream({autoClose: false, start: 0})) {
        size += bytes.length; if (size > 256 * 1024 * 1024) throw Error('签名目标超过固定文件上限'); hash.update(bytes);
      }
      if (hash.digest('hex') !== pin.binaryHash) throw Error('签名程序与官方固定文件不一致');
      if (!same(await file.stat()) || !same(await lstat(path))) throw Error('程序在发行者签名检查期间改变');
    };
    const checkParents = async () => {
      for (const parent of parents) {
        const current = await lstat(parent.path), before = parent.stat;
        if (!current.isDirectory() || current.isSymbolicLink() || before.dev !== current.dev || before.ino !== current.ino ||
            before.ctimeMs !== current.ctimeMs || before.mode !== current.mode || before.uid !== current.uid || before.gid !== current.gid)
          throw Error('程序路径在发行者签名检查期间改变，请重新检查');
      }
    };
    try {
    await pinned();
    await checkParents();
    await command('/usr/bin/codesign', ['--verify', '--strict', ...(deep ? ['--deep'] : []),
      '--test-requirement', requirement, path], {timeout: 30000, maxBuffer: 16384, env: signatureEnvironment});
    const output = await command('/usr/bin/codesign', ['-dv', '--verbose=4', path], {timeout: 15000, maxBuffer: 16384, env: signatureEnvironment});
    const metadata = output.stderr.toString(), field = (name: string) => [...metadata.matchAll(new RegExp(`^${name}=(.*)$`, 'gm'))];
    const team = field('TeamIdentifier'), identifier = field('Identifier');
    if (team.length !== 1 || identifier.length !== 1 || team[0][1] !== pin.teamIdentifier || identifier[0][1] !== pin.appIdentifier)
      throw Error('官方发行者签名身份与固定目标不一致');
    await pinned();
    await checkParents();
    if (await realpath(path) !== path || !same(await lstat(path)))
      throw Error('程序在发行者签名检查期间改变');
    return {publisher: pin.publisherId, teamIdentifier: pin.teamIdentifier, appIdentifier: pin.appIdentifier,
      signatureReceipt: createHash('sha256').update(metadata).digest('hex')};
    } finally { await file?.close(); }
  };
}
export const verifyMacPublisher = createMacPublisherVerifier();
