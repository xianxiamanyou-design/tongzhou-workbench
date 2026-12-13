import { createHash } from 'node:crypto';
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync, fsyncSync, type Stats } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Auth } from './auth.js';
import { assertDevicePrivateDirectory, assertDevicePrivateFile } from '../../worker/src/device-private-storage.js';

const format = 'tongzhou-owner-bootstrap-v1';
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const fail = () => Error('云端初始化凭证状态不安全或不完整；请保持关闭并由部署管理员核查，不会自动覆盖');
const sameFile = (left: Stats, right: Stats) => left.dev === right.dev && left.ino === right.ino && left.uid === right.uid && left.gid === right.gid && left.mode === right.mode && left.nlink === right.nlink && left.size === right.size;

/** Friends services keep the first-owner credential outside the web root,
 * backup payload and stdout/journal. Local launchers retain their old flow. */
export function preparePrivateBootstrap(auth: Auth, root: string, testToken?: string): { tokenFilePath?: string; consume(): void } {
  if (!auth.bootstrapNeeded()) return { consume() {} };
  const uid = process.getuid?.();
  const inputRoot = resolve(root), rootBefore = lstatSync(inputRoot);
  if (!rootBefore.isDirectory() || rootBefore.isSymbolicLink()) throw fail();
  if (process.platform === 'win32') assertDevicePrivateDirectory(inputRoot);
  else if (rootBefore.uid !== uid || (rootBefore.mode & 0o7777) !== 0o700) throw fail();
  // macOS /var is a system symlink; canonicalize ancestors without allowing
  // the service root itself to be a link or to change during this operation.
  const canonicalRoot = realpathSync(inputRoot);
  const assertRoot = () => {
    const current = lstatSync(inputRoot);
    if (current.dev !== rootBefore.dev || current.ino !== rootBefore.ino || current.uid !== rootBefore.uid || current.gid !== rootBefore.gid || current.mode !== rootBefore.mode || current.isSymbolicLink() || realpathSync(inputRoot) !== canonicalRoot) throw fail();
    if (process.platform === 'win32') assertDevicePrivateDirectory(inputRoot);
  };
  const path = join(canonicalRoot, 'bootstrap-token');
  const expected = auth.store.all<{ id: string; tokenHash: string }>('bootstrap').find(value => value.id === 'owner');
  let file: Stats | undefined;
  try { file = lstatSync(path); } catch (error: any) { if (error.code !== 'ENOENT') throw fail(); }
  if (Boolean(file) !== Boolean(expected)) throw fail();
  if (!file) {
    const token = auth.prepareBootstrap(testToken);
    if (!token || !/^[A-Za-z0-9_-]{32,100}$/.test(token)) throw fail();
    assertRoot();
    let fd: number | undefined;
    try {
      fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
      writeFileSync(fd, JSON.stringify({ format, token }) + '\n');
      fsyncSync(fd);
    } catch { throw fail(); }
    finally { if (fd !== undefined) closeSync(fd); }
  }
  const readBound = () => {
    assertRoot();
    const before = lstatSync(path);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size < 1 || before.size > 512) throw fail();
    if (process.platform === 'win32') assertDevicePrivateFile(path, before, 512);
    else if (before.uid !== uid || (before.mode & 0o7777) !== 0o600) throw fail();
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      if (!sameFile(before, fstatSync(fd))) throw fail();
      const bytes = readFileSync(fd);
      if (bytes.length !== before.size || !sameFile(before, fstatSync(fd)) || !sameFile(before, lstatSync(path))) throw fail();
      let value: unknown;
      try { value = JSON.parse(bytes.toString('utf8')); } catch { throw fail(); }
      if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 2 ||
          (value as any).format !== format || typeof (value as any).token !== 'string' || !/^[A-Za-z0-9_-]{32,100}$/.test((value as any).token)) throw fail();
      assertRoot();
      return { stat: before, hash: digest(bytes), tokenHash: digest((value as any).token) };
    } finally { closeSync(fd); }
  };
  let bound: ReturnType<typeof readBound>;
  try {
    bound = readBound();
    const current = auth.store.all<{ id: string; tokenHash: string }>('bootstrap').find(value => value.id === 'owner');
    if (!current || current.tokenHash !== bound.tokenHash) throw fail();
  } catch { throw fail(); }
  let consumed = false;
  return {
    tokenFilePath: path,
    consume() {
      if (consumed) return;
      if (auth.bootstrapNeeded() || auth.store.all<{ id: string }>('bootstrap').some(value => value.id === 'owner')) throw fail();
      try {
        const current = readBound();
        if (!sameFile(bound.stat, current.stat) || current.hash !== bound.hash) throw fail();
        unlinkSync(path);
        consumed = true;
      } catch { throw fail(); }
    },
  };
}
