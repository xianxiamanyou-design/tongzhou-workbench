import { constants } from "node:fs";
import { mkdir, lstat, open, unlink } from "node:fs/promises";
import { join } from "node:path";
import {
  randomBytes,
  randomUUID,
  createCipheriv,
  createDecipheriv,
} from "node:crypto";
import {ensureDevicePrivateDirectory, assertDevicePrivateFile} from './device-private-storage.js';

// Credentials never enter SQLite, backups, task prompts or browser responses.
// Same-host encryption protects accidental copies, not a compromised Mac account.
async function directory(root: string) {
  const path = join(root, "api-secrets");
  if (process.platform === 'win32') return ensureDevicePrivateDirectory(path);
  await mkdir(path, { mode: 0o700, recursive: true });
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.mode & 0o077)
    throw Error("密钥目录权限异常");
  return path;
}
async function readPrivate(path: string) {
  const f = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await f.stat();
    if (process.platform === 'win32') assertDevicePrivateFile(path, stat, 32768);
    if (!stat.isFile() || stat.size > 32768 || (process.platform !== 'win32' && stat.mode & 0o077))
      throw Error("密钥文件权限或大小异常");
    return await f.readFile();
  } finally {
    await f.close();
  }
}
async function exclusive(path: string, value: Buffer) {
  const f = await open(
    path,
    constants.O_CREAT |
      constants.O_EXCL |
      constants.O_WRONLY |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    if (process.platform === 'win32') assertDevicePrivateFile(path, await f.stat(), 32768);
    await f.writeFile(value);
    await f.sync();
  } finally {
    await f.close();
  }
}
async function master(root: string, create: boolean) {
  const path = join(await directory(root), "master.key");
  if (create) {
    try {
      await exclusive(path, randomBytes(32));
    } catch (e: any) {
      if (e.code !== "EEXIST") throw e;
    }
  }
  const key = await readPrivate(path);
  if (key.length !== 32) throw Error("本机密钥保护文件不完整");
  return key;
}
export async function saveApiSecret(root: string, secret: string) {
  if (!secret || secret.length > 8192 || /[\s\x00-\x1f\x7f]/.test(secret))
    throw Error("API Key 格式无效");
  const key = await master(root, true),
    ref = randomUUID(),
    iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(ref));
  const encrypted = Buffer.concat([
    cipher.update(secret, "utf8"),
    cipher.final(),
  ]);
  await exclusive(
    join(await directory(root), ref),
    Buffer.concat([iv, cipher.getAuthTag(), encrypted]),
  );
  return ref;
}
export async function readApiSecret(root: string, ref: string) {
  if (!/^[0-9a-f-]{36}$/.test(ref)) throw Error("此连接需要重新填写 API Key");
  try {
    const key = await master(root, false),
      bytes = await readPrivate(join(await directory(root), ref));
    const cipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
    cipher.setAAD(Buffer.from(ref));
    cipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([
      cipher.update(bytes.subarray(28)),
      cipher.final(),
    ]).toString("utf8");
  } catch {
    throw Error("此连接缺少可用的本机 API Key，请重新填写；恢复备份不带密钥");
  }
}

/** Roll back only a freshly created, uncommitted reference known to the caller.
 * Never use this for old/replaced credentials or a browser-supplied reference. */
export async function discardUncommittedApiSecret(root: string, ref: string) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(ref))
    throw Error('无法回收未提交的密钥记录');
  const path = join(await directory(root), ref), stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink() || (process.platform !== 'win32' && stat.mode & 0o077))
    throw Error('未提交密钥记录的身份已改变，保留现场待核实');
  await unlink(path);
}
