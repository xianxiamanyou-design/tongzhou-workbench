import { afterEach, expect, it as test, vi } from 'vitest';
import { mkdtemp, realpath, mkdir, readFile, writeFile, rm, lstat, symlink, chmod, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createZCodePublisher, parseZCodePublisherSourceReference } from '../apps/worker/src/zcode-publisher.js';
import { parseZCodePublisherSourceArguments } from '../scripts/zcode-publisher-source.js';

const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
// POSIX permission/mount-controller fixtures are not NTFS validation. Windows
// uses its own native checks; this module's production entry rejects it.
const it = test.skipIf(process.platform === 'win32');
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tongzhou-zcode-source-'))); roots.push(root);
  const data = join(root, '私有 数据'), image = join(root, 'CN 固定镜像.dmg'); await mkdir(data, { mode: 0o700 });
  const content = { image: 'synthetic fixed CN image; never mounted', seal: 'synthetic signed resource envelope',
    cli: 'synthetic public CLI; never executed', provider: 'synthetic public provider' };
  await writeFile(image, content.image, { mode: 0o600 });
  const pins = { imageHash: digest(content.image), imageBytes: Buffer.byteLength(content.image),
    sealHash: digest(content.seal), sealBytes: Buffer.byteLength(content.seal), cliHash: digest(content.cli), cliBytes: Buffer.byteLength(content.cli),
    providerHash: digest(content.provider), providerBytes: Buffer.byteLength(content.provider) };
  let mount = '', mounted = false, attachLost = false, detachFailed = false, badDevice = false, wrongImage = false, writable = false;
  let failInventoryAfterDetach = false, afterDetach = false;
  let externalMount = false;
  const entities = () => [{ 'dev-entry': '/dev/disk123' }, { 'dev-entry': badDevice ? '/dev/disk999s2' : '/dev/disk123s2', 'mount-point': mount }];
  const inventory = () => ({ images: externalMount ? [{ 'image-path': image, writeable: false,
    'system-entities': [{ 'dev-entry': '/dev/disk456' }, { 'dev-entry': '/dev/disk456s2', 'mount-point': '/Volumes/User-original' }] }]
    : mounted ? [{ 'image-path': wrongImage ? image + '-other' : image, writeable: writable, 'system-entities': entities() }] : [] });
  const command = vi.fn(async (file: string, args: string[], options: { input?: Buffer }) => {
    if (file === '/usr/bin/plutil') return { stdout: options.input! }; // Synthetic JSON stands in for system plist conversion.
    if (file !== '/usr/bin/hdiutil') throw Error('Unexpected command; fixtures never execute programs');
    if (args[0] === 'attach') {
      mount = args[args.indexOf('-mountpoint') + 1]; mounted = true; afterDetach = false;
      const app = join(mount, 'ZCode.app/Contents');
      for (const [relative, body] of [['/_CodeSignature/CodeResources', content.seal], ['/Resources/glm/zcode.cjs', content.cli],
        ['/Resources/config/provider/zcode-builtin.json', content.provider]]) {
        const path = app + relative; await mkdir(join(path, '..'), { recursive: true, mode: 0o700 });
        await writeFile(path, body, { mode: 0o600 });
      }
      if (attachLost) throw Error('Synthetic lost attach response; not an actual mount');
      return { stdout: Buffer.from(JSON.stringify({ 'system-entities': entities() })) };
    }
    if (args[0] === 'info') {
      if (failInventoryAfterDetach && afterDetach) throw Error('Synthetic inventory unavailable');
      return { stdout: Buffer.from(JSON.stringify(inventory())) };
    }
    if (args[0] === 'detach') {
      if (detachFailed) throw Error('Synthetic busy detach');
      expect(args).toEqual(['detach', '/dev/disk123']);
      mounted = false; afterDetach = true; await rm(join(mount, 'ZCode.app'), { recursive: true });
      return { stdout: Buffer.from('synthetic detached') };
    }
    throw Error('Unexpected system operation');
  });
  const publisher = vi.fn(async () => ({ publisher: 'z-ai', teamIdentifier: '8A5X4JJ39T', appIdentifier: 'dev.zcode.app',
    signatureReceipt: digest('synthetic signature only; never a production receipt') }));
  const service = createZCodePublisher({ system: command, publisher, pins, platform: 'darwin', arch: 'arm64' });
  const source = join(data, 'proofs/zcode-publisher-source.json'), state = join(data, 'proofs/zcode-publisher-check/status.json');
  const lock = join(data, 'proofs/zcode-publisher-check/.lock');
  return { root, data, image, content, pins, service, source, state, lock, command, publisher,
    mount: () => mount, mounted: () => mounted,
    loseAttach: (value = true) => { attachLost = value; }, failDetach: (value = true) => { detachFailed = value; },
    mismatchDevice: () => { badDevice = true; }, mismatchImage: () => { wrongImage = true; }, writeable: () => { writable = true; },
    failInventoryAfterDetach: (value = true) => { failInventoryAfterDetach = value; },
    externalMount: (value = true) => { externalMount = value; },
    attachCount: () => command.mock.calls.filter(call => call[0] === '/usr/bin/hdiutil' && call[1][0] === 'attach').length,
    detachCount: () => command.mock.calls.filter(call => call[0] === '/usr/bin/hdiutil' && call[1][0] === 'detach').length };
}

it('登记只保存位置，重复同位置保留原值；未验签且不创建通过记录', async () => {
  const f = await fixture();
  expect(await f.service.register(f.data, f.image)).toMatchObject({ state: 'registered', imageHash: f.pins.imageHash });
  const original = await readFile(f.source); await f.service.register(f.data, f.image);
  expect(await readFile(f.source)).toEqual(original);
  expect(JSON.parse(original.toString())).toEqual({ format: 1, imagePath: f.image });
  expect(f.command).not.toHaveBeenCalled(); expect(f.publisher).not.toHaveBeenCalled();
  expect(await f.service.status(f.data)).toMatchObject({ state: 'not-checked', cleanupRequired: false });
  expect((await lstat(f.source)).mode & 0o077).toBe(0);
  await rm(join(f.data, 'proofs/zcode-publisher-check'), { recursive: true });
  expect(await f.service.status(f.data)).toMatchObject({ state: 'not-checked', cleanupRequired: false });
  await expect(lstat(join(f.data, 'proofs/zcode-publisher-check'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('实际核验两次均重新检查来源，只有确认卸载之后才给出摘要，命令和发行者固定', async () => {
  const f = await fixture(); await f.service.register(f.data, f.image);
  for (let i = 0; i < 2; i++) {
    const result = await f.service.verify(f.data);
    expect(result).toMatchObject({ publisher: 'z-ai', imageHash: f.pins.imageHash, cliHash: f.pins.cliHash, providerHash: f.pins.providerHash });
    expect(f.mounted()).toBe(false); expect(JSON.stringify(result)).not.toContain(f.image);
    expect(await f.service.status(f.data)).toMatchObject({ state: 'complete', cleanupRequired: false });
    await expect(lstat(f.lock)).rejects.toMatchObject({ code: 'ENOENT' });
  }
  expect(f.attachCount()).toBe(2); expect(f.detachCount()).toBe(2); expect(f.publisher).toHaveBeenCalledTimes(2);
  expect(f.publisher.mock.calls[0]).toEqual([expect.stringContaining('ZCode.app'),
    { publisherId: 'z-ai', teamIdentifier: '8A5X4JJ39T', appIdentifier: 'dev.zcode.app' }, true]);
  const attach = f.command.mock.calls.find(call => call[1][0] === 'attach')!;
  expect(attach[1]).toEqual(['attach', '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', expect.any(String), '-plist', f.image]);
  for (const call of f.command.mock.calls) {
    expect(['/usr/bin/hdiutil', '/usr/bin/plutil']).toContain(call[0]);
    expect(call[2]).toMatchObject({ timeout: expect.any(Number), maxBuffer: 262144,
      env: { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', LC_ALL: 'C' } });
    expect(call[1]).not.toContain('-force');
  }
});

it('没有登记或伪造JSON自报通过都不能取得证明，错误CN内容在attach之前拒绝', async () => {
  const f = await fixture();
  await expect(f.service.verify(f.data)).rejects.toMatchObject({ code: 'source-missing' });
  await writeFile(f.source, JSON.stringify({ format: 1, imagePath: f.image, verified: true }), { mode: 0o600 });
  await expect(f.service.verify(f.data)).rejects.toMatchObject({ code: 'record-unverified' });
  await writeFile(f.source, JSON.stringify({ format: 1, imagePath: f.image }), { mode: 0o600 });
  await writeFile(f.image, 'X'.repeat(f.pins.imageBytes));
  await expect(f.service.verify(f.data)).rejects.toMatchObject({ code: 'artifact-mismatch' });
  expect(f.attachCount()).toBe(0); expect(f.publisher).not.toHaveBeenCalled();
  expect(await f.service.status(f.data)).toMatchObject({ state: 'failed', cleanupRequired: false });
});

it('公开GitHub/global包和其他版本不能替代固定CN镜像；登记冲突保留原值', async () => {
  const f = await fixture(); await f.service.register(f.data, f.image); const original = await readFile(f.source);
  const other = join(f.root, 'global.dmg'); await writeFile(other, 'G'.repeat(f.pins.imageBytes), { mode: 0o600 });
  await expect(f.service.register(f.data, other)).rejects.toMatchObject({ code: 'artifact-mismatch' });
  await writeFile(other, f.content.image);
  await expect(f.service.register(f.data, other)).rejects.toMatchObject({ code: 'source-conflict' });
  expect(await readFile(f.source)).toEqual(original); expect(f.command).not.toHaveBeenCalled();
});

it('拒绝链接和危险权限；不修改现有权限，非Mac arm64不读来源或调用系统工具', async () => {
  const f = await fixture(), link = join(f.root, 'link.dmg'); await symlink(f.image, link);
  await expect(f.service.register(f.data, link)).rejects.toMatchObject({ code: 'artifact-invalid' });
  await chmod(f.image, 0o666);
  await expect(f.service.register(f.data, f.image)).rejects.toMatchObject({ code: 'artifact-invalid' });
  expect((await lstat(f.image)).mode & 0o777).toBe(0o666);
  for (const [platform, arch] of [['win32', 'x64'], ['darwin', 'x64']] as const) {
    const service = createZCodePublisher({ platform, arch, system: f.command });
    await expect(service.verify('/does-not-exist')).rejects.toMatchObject({ code: 'unsupported-platform' });
  }
  expect(f.command).not.toHaveBeenCalled();
});

it('签名失败仍正常卸载且保留失败状态，没有来源回执或自动重试', async () => {
  const f = await fixture(); await f.service.register(f.data, f.image);
  f.publisher.mockRejectedValueOnce(Error('Synthetic wrong Team/ad-hoc/untrusted publisher'));
  await expect(f.service.verify(f.data)).rejects.toMatchObject({ code: 'verification-failed' });
  expect(f.attachCount()).toBe(1); expect(f.detachCount()).toBe(1); expect(f.mounted()).toBe(false);
  expect(await f.service.status(f.data)).toMatchObject({ state: 'failed', cleanupRequired: false });
});

it('验签期间封存资源、CLI或provider改变均拒绝并准确卸载', async () => {
  for (const relative of ['_CodeSignature/CodeResources', 'Resources/glm/zcode.cjs', 'Resources/config/provider/zcode-builtin.json']) {
    const f = await fixture(); await f.service.register(f.data, f.image);
    f.publisher.mockImplementationOnce(async () => {
      await writeFile(join(f.mount(), 'ZCode.app/Contents', relative), 'changed fixture');
      return { publisher: 'z-ai', teamIdentifier: '8A5X4JJ39T', appIdentifier: 'dev.zcode.app', signatureReceipt: digest('synthetic') };
    });
    await expect(f.service.verify(f.data)).rejects.toMatchObject({ code: 'artifact-changed' });
    expect(f.detachCount()).toBe(1); expect(f.mounted()).toBe(false);
  }
});

it('验签期间镜像改变或整条父目录换走再恢复均不能签发旧来源回执', async () => {
  for (const change of ['image', 'parent']) {
    const f = await fixture(); await f.service.register(f.data, f.image);
    f.publisher.mockImplementationOnce(async () => {
      if (change === 'image') await writeFile(f.image, 'X'.repeat(f.pins.imageBytes));
      else {
        await rename(f.root, f.root + '-saved'); await mkdir(f.root, { mode: 0o700 });
        await rm(f.root, { recursive: true }); await rename(f.root + '-saved', f.root);
      }
      return { publisher: 'z-ai', teamIdentifier: '8A5X4JJ39T', appIdentifier: 'dev.zcode.app', signatureReceipt: digest('synthetic') };
    });
    await expect(f.service.verify(f.data)).rejects.toMatchObject({ code: 'artifact-changed' });
    expect(f.detachCount()).toBe(1); expect(f.mounted()).toBe(false);
  }
});

it('同一来源并发检查拒绝第二次attach，登记不覆盖正在使用的来源', async () => {
  const f = await fixture(); await f.service.register(f.data, f.image);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  f.publisher.mockImplementationOnce(async () => { entered(); await gate;
    return { publisher: 'z-ai', teamIdentifier: '8A5X4JJ39T', appIdentifier: 'dev.zcode.app', signatureReceipt: digest('synthetic') }; });
  const first = f.service.verify(f.data); await started;
  await expect(f.service.verify(f.data)).rejects.toMatchObject({ code: 'cleanup-required' });
  await expect(f.service.register(f.data, f.image)).rejects.toMatchObject({ code: 'check-busy' });
  await expect(f.service.cleanup(f.data)).rejects.toMatchObject({ code: 'cleanup-blocked' });
  release(); await first; expect(f.attachCount()).toBe(1);
});

it('attach响应丢失持久保留待核实，关闭重开不重放；显式准确清理后才允许后续检查', async () => {
  const f = await fixture(); await f.service.register(f.data, f.image); f.loseAttach();
  await expect(f.service.verify(f.data)).rejects.toMatchObject({ code: 'cleanup-required' });
  expect(f.detachCount()).toBe(0); expect(f.mounted()).toBe(true);
  const reopened = createZCodePublisher({ system: f.command, publisher: f.publisher, pins: f.pins, platform: 'darwin', arch: 'arm64' });
  await expect(reopened.verify(f.data)).rejects.toMatchObject({ code: 'cleanup-required' });
  expect(f.attachCount()).toBe(1);
  expect(await reopened.cleanup(f.data)).toEqual({ state: 'cleaned', receiptIssued: false });
  expect(f.detachCount()).toBe(1); expect(f.mounted()).toBe(false);
  expect(await reopened.cleanup(f.data)).toEqual({ state: 'already-clean', receiptIssued: false });
  expect(f.detachCount()).toBe(1);
  f.loseAttach(false); await reopened.verify(f.data); expect(f.attachCount()).toBe(2);
});

it('detach失败或确认清单丢失不签发证明、不强制卸载，原锁保留直到明确清理', async () => {
  for (const failure of ['detach', 'inventory']) {
    const f = await fixture(); await f.service.register(f.data, f.image);
    if (failure === 'detach') f.failDetach(); else f.failInventoryAfterDetach();
    await expect(f.service.verify(f.data)).rejects.toMatchObject({ code: 'cleanup-required' });
    expect(f.detachCount()).toBe(1); await expect(lstat(f.lock)).resolves.toBeDefined();
    await expect(f.service.verify(f.data)).rejects.toMatchObject({ code: 'cleanup-required' });
    expect(f.attachCount()).toBe(1); expect(f.detachCount()).toBe(1);
    f.failDetach(false); f.failInventoryAfterDetach(false);
    await expect(f.service.cleanup(f.data)).resolves.toEqual({ state: 'cleaned', receiptIssued: false });
    expect(f.mounted()).toBe(false);
  }
});

it('根设备、准确挂载点、镜像路径或只读状态不匹配时不碰其他磁盘', async () => {
  for (const failure of ['device', 'image', 'writable']) {
    const f = await fixture(); await f.service.register(f.data, f.image);
    if (failure === 'device') f.mismatchDevice(); else if (failure === 'image') f.mismatchImage(); else f.writeable();
    await expect(f.service.verify(f.data)).rejects.toMatchObject({ code: 'cleanup-required' });
    await expect(f.service.cleanup(f.data)).rejects.toMatchObject({ code: 'cleanup-required' });
    expect(f.detachCount()).toBe(0); expect(f.publisher).not.toHaveBeenCalled();
  }
});

it('准确镜像原已在其他位置挂载时零attach、不卸载原磁盘；未知清理也不接管它', async () => {
  const first = await fixture(); await first.service.register(first.data, first.image); first.externalMount();
  await expect(first.service.verify(first.data)).rejects.toMatchObject({ code: 'source-already-mounted' });
  expect(first.attachCount()).toBe(0); expect(first.detachCount()).toBe(0);
  const lost = await fixture(); await lost.service.register(lost.data, lost.image); lost.loseAttach();
  await expect(lost.service.verify(lost.data)).rejects.toMatchObject({ code: 'cleanup-required' });
  lost.externalMount();
  await expect(lost.service.cleanup(lost.data)).rejects.toMatchObject({ code: 'cleanup-required' });
  expect(lost.detachCount()).toBe(0); await expect(lstat(lost.lock)).resolves.toBeDefined();
});

it('损坏持久记录或已有锁不被猜测清理，也不重新attach', async () => {
  const f = await fixture(); await f.service.register(f.data, f.image); f.loseAttach();
  await expect(f.service.verify(f.data)).rejects.toMatchObject({ code: 'cleanup-required' });
  await writeFile(f.state, '{broken');
  await expect(f.service.verify(f.data)).rejects.toMatchObject({ code: 'record-unverified' });
  await expect(f.service.cleanup(f.data)).rejects.toMatchObject({ code: 'record-unverified' });
  expect(f.attachCount()).toBe(1); expect(f.detachCount()).toBe(0);
});

it('本机命令仅明确登记／状态／清理，不接受任意命令或网页式参数', () => {
  expect(parseZCodePublisherSourceArguments(['register', '--data-root', '/private/data', '--image', '/private/CN 图.dmg']))
    .toEqual({ action: 'register', dataRoot: '/private/data', image: '/private/CN 图.dmg' });
  expect(parseZCodePublisherSourceArguments(['cleanup', '--data-root', '/private/data']).action).toBe('cleanup');
  for (const args of [[], ['register', '--data-root', 'relative', '--image', '/a'], ['status', '--data-root', '/a', '--image', '/b'],
    ['execute', '--data-root', '/a'], ['register', '--data-root', '/a', '--image', '/b', '--command', 'anything']])
    expect(() => parseZCodePublisherSourceArguments(args)).toThrow();
});

it('供同机更新复用的纯位置解析严格限定格式、规范绝对路径、UTF8和大小，不声明通过', () => {
  expect(parseZCodePublisherSourceReference(Buffer.from('{"format":1,"imagePath":"/private/CN 图.dmg"}')))
    .toEqual({ format: 1, imagePath: '/private/CN 图.dmg' });
  for (const imagePath of ['relative', '/a/../b', '/a//b', '/a\nfile', '/a\u0000file'])
    expect(() => parseZCodePublisherSourceReference(Buffer.from(JSON.stringify({ format: 1, imagePath })))).toThrow();
  for (const bytes of [Buffer.from('{"format":1,"imagePath":"/a","passed":true}'), Buffer.from('{broken'),
    Buffer.alloc(16385), Buffer.from([0xff])]) expect(() => parseZCodePublisherSourceReference(bytes)).toThrow();
});
