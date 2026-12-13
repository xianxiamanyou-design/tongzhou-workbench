import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, writeFile, chmod, symlink, rm, realpath, readFile, rename, mkdir, rmdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMacPublisherVerifier, macPublisherRequirement } from '../apps/worker/src/mac-publisher.js';

const pin = {publisherId: 'qoder-cn', teamIdentifier: '9DFNGU9AK5', appIdentifier: 'qoderclicn'};
const metadata = 'Identifier=qoderclicn\nTeamIdentifier=9DFNGU9AK5\nAuthority=synthetic fixture only\n';
const roots: string[] = [];
const fixtureBase = fileURLToPath(new URL(`../.local/test-work/mac-publisher-${process.pid}/`, import.meta.url));
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, {recursive: true, force: true}); });
afterAll(async () => { await rmdir(fixtureBase).catch(error => {if (!['ENOENT','ENOTEMPTY'].includes(error.code)) throw error;}); });
async function target() {
  // Other suites legitimately create temp directories concurrently. Give this
  // pathname-stability test its own project-owned tree, outside the shared T dir.
  await mkdir(fixtureBase, {recursive: true, mode: 0o700});
  const root = await realpath(await mkdtemp(join(fixtureBase, 'case-'))); roots.push(root);
  const file = join(root, '程序 空格'); await writeFile(file, 'synthetic never executed', {mode: 0o600}); return file;
}
it('固定签名要求含Apple信任链、Developer ID、准确发行者与程序标识，不能变成任意表达式', () => {
  expect(macPublisherRequirement(pin)).toBe('=anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "9DFNGU9AK5" and identifier "qoderclicn"');
  for (const patch of [{teamIdentifier: '9DFNGU9AK5" or true'}, {appIdentifier: 'x" or true'}, {publisherId: '../other'}, {teamIdentifier: ''}])
    expect(() => macPublisherRequirement({...pin, ...patch})).toThrow('固定身份');
});
it.skipIf(process.platform !== 'darwin')('以准确参数检查后才返回小型签名摘要；不启动程序或泄露本机路径', async () => {
  const path = await target(), command = vi.fn(async (_file: string, _args: string[]) => ({stderr: metadata}));
  const result = await createMacPublisherVerifier(command)(path, pin);
  expect(command.mock.calls.map(call => call[0])).toEqual(['/usr/bin/codesign', '/usr/bin/codesign']);
  expect(command.mock.calls[0][1]).toEqual(['--verify', '--strict', '--test-requirement', macPublisherRequirement(pin), path]);
  expect(result).toMatchObject({publisher: pin.publisherId, teamIdentifier: pin.teamIdentifier, appIdentifier: pin.appIdentifier});
  expect(result.signatureReceipt).toMatch(/^[a-f0-9]{64}$/);
  expect(JSON.stringify(result)).not.toContain(path);
});
it.skipIf(process.platform !== 'darwin')('签名失败立即停止，不把显示出的发行者文字当作信任证明', async () => {
  const command = vi.fn(async () => {throw Error('synthetic untrusted signature');});
  await expect(createMacPublisherVerifier(command)(await target(), pin)).rejects.toThrow('untrusted signature');
  expect(command).toHaveBeenCalledTimes(1);
});
it.skipIf(process.platform !== 'darwin')('错误或重复发行者／程序字段均拒绝', async () => {
  const path = await target();
  for (const text of [metadata.replace(pin.teamIdentifier, 'AAAAAAAAAA'), metadata.replace('Identifier=qoderclicn', 'Identifier=other'),
    metadata+'TeamIdentifier=9DFNGU9AK5\n', metadata+'Identifier=qoderclicn\n', '']) {
    const command = vi.fn(async () => ({stderr: text}));
    await expect(createMacPublisherVerifier(command)(path, pin)).rejects.toThrow('固定目标');
  }
});
it.skipIf(process.platform !== 'darwin')('符号链接及可由其他用户写入的目标在调用系统命令前拒绝', async () => {
  const path = await target(), command = vi.fn(async (_file: string, _args: string[]) => ({stderr: metadata}));
  const link = path+'-link'; await symlink(path, link);
  await expect(createMacPublisherVerifier(command)(link, pin)).rejects.toThrow('准确Mac程序路径');
  await chmod(path, 0o666);
  await expect(createMacPublisherVerifier(command)(path, pin)).rejects.toThrow('不安全');
  expect(command).not.toHaveBeenCalled();
});
it.skipIf(process.platform !== 'darwin')('检查期间目标改变不能发出来源回执', async () => {
  const path = await target(); let calls = 0;
  const command = vi.fn(async () => {if (++calls === 2) await writeFile(path, 'changed synthetic bytes'); return {stderr: metadata};});
  await expect(createMacPublisherVerifier(command)(path, pin)).rejects.toThrow('检查期间改变');
});
it.skipIf(process.platform !== 'darwin')('固定hash在同一文件身份窗口内校验；错误内容在验签前拒绝', async () => {
  const path = await target(), command = vi.fn(async () => ({stderr: metadata}));
  await expect(createMacPublisherVerifier(command)(path, {...pin, binaryHash: '0'.repeat(64)})).rejects.toThrow('固定文件不一致');
  expect(command).not.toHaveBeenCalled();
  const binaryHash = createHash('sha256').update(await readFile(path)).digest('hex');
  expect(await createMacPublisherVerifier(command)(path, {...pin, binaryHash})).toMatchObject({publisher: pin.publisherId});
});
it.skipIf(process.platform !== 'darwin')('固定文件换成同名临时文件再换回仍拒绝，不替另一文件背书', async () => {
  const path = await target(), binaryHash = createHash('sha256').update(await readFile(path)).digest('hex');
  const other = path+'-other', original = path+'-original'; await writeFile(other, 'different signed fixture', {mode: 0o600});
  let calls = 0;
  const command = vi.fn(async () => {
    if (++calls === 1) {await rename(path, original); await rename(other, path);}
    else {await rename(path, other); await rename(original, path);}
    return {stderr: metadata};
  });
  await expect(createMacPublisherVerifier(command)(path, {...pin, binaryHash})).rejects.toThrow('检查期间改变');
});
it.skipIf(process.platform !== 'darwin')('整个父目录换入另一程序再恢复也拒绝，原文件本身不必变化', async () => {
  const path = await target(), binaryHash = createHash('sha256').update(await readFile(path)).digest('hex');
  const root = dirname(path), saved = root+'-saved'; let calls = 0;
  const command = vi.fn(async () => {
    if (++calls === 1) {
      await rename(root, saved); await mkdir(root, {mode: 0o700}); await writeFile(path, 'other signed fixture', {mode: 0o600});
    } else {await rm(root, {recursive: true}); await rename(saved, root);}
    return {stderr: metadata};
  });
  await expect(createMacPublisherVerifier(command)(path, {...pin, binaryHash})).rejects.toThrow('路径在发行者签名检查期间改变');
  expect(createHash('sha256').update(await readFile(path)).digest('hex')).toBe(binaryHash);
});
