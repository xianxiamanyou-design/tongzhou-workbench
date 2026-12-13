/** Local, repeatable provenance for the reviewed CN artifact. Registration is
 * only a location: every receipt requires a fresh signature/resource check and
 * confirmed normal detach. No Host, application, account or model is opened.
 */
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rmdir, unlink } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { z } from 'zod';
import { verifyMacPublisher } from './mac-publisher.js';
import { ZCODE_CLI_HASH, ZCODE_PROVIDER_HASH } from './zcode-binary.js';

const sha = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
const environment = { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', LC_ALL: 'C' };
const id = z.guid(), device = z.string().regex(/^\/dev\/disk[0-9]+$/);
const imagePathSchema = z.string().min(1).max(4096).refine(path => isAbsolute(path) && resolve(path) === path && !/[\x00-\x1f\x7f]/.test(path));
const registrationSchema = z.object({ format: z.literal(1), imagePath: imagePathSchema }).strict();
const stateSchema = z.object({ format: z.literal(1), id, ownerPid: z.number().int().positive(),
  imagePath: imagePathSchema, imageHash: z.string().regex(/^[a-f0-9]{64}$/),
  mountDev: z.number().int().nonnegative(), mountIno: z.number().int().nonnegative(),
  phase: z.enum(['prepared', 'attaching', 'mounted', 'detaching', 'complete', 'failed', 'cleanup-required']),
  device: device.optional(), code: z.string().regex(/^[a-z-]+$/).optional(),
}).strict();
type State = z.infer<typeof stateSchema>;
const lockSchema = z.object({ id, ownerPid: z.number().int().positive() }).strict();
const terminal = (state: State) => state.phase === 'complete' || state.phase === 'failed';
const busy = new Set<string>();
interface ArtifactPins { imageHash: string; imageBytes: number; sealHash: string; sealBytes: number;
  cliHash: string; cliBytes: number; providerHash: string; providerBytes: number }
const reviewed: ArtifactPins = { imageHash: '32ef4120c8823bd6f793a1491669c62ca66d04c7a706ebbc736071a75a1d6802', imageBytes: 255232319,
  sealHash: 'a9badac962c55a34bdfd19ce6393d88caf97d2489eef55de072195883cface5a', sealBytes: 241398,
  cliHash: ZCODE_CLI_HASH, cliBytes: 14820819, providerHash: ZCODE_PROVIDER_HASH, providerBytes: 182180 };
type SystemOptions = { input?: Buffer; timeout: number; maxBuffer: number; env: typeof environment };
type System = (file: string, args: string[], options: SystemOptions) => Promise<{ stdout: Buffer }>;
const system: System = (file, args, options) => new Promise((resolveReply, reject) => {
  const child = execFile(file, args, { timeout: options.timeout, maxBuffer: options.maxBuffer, env: options.env,
    encoding: 'buffer', killSignal: 'SIGKILL' }, (error, stdout) => error ? reject(error) : resolveReply({ stdout }));
  // Closed stdin also prevents a password/EULA prompt from becoming interactive.
  child.stdin?.on('error', () => {}); child.stdin?.end(options.input);
});
export class ZCodePublisherError extends Error {
  constructor(public code: string, message: string) { super(message); this.name = 'ZCodePublisherError'; }
}
function fail(code: string, message: string): never { throw new ZCodePublisherError(code, message); }
/** Location only, never an authorization/provenance receipt. Safe to reuse for
 * an explicitly verified same-machine reference copy; no filesystem access. */
export function parseZCodePublisherSourceReference(bytes: Buffer) {
  if (bytes.length > 16384) fail('record-unverified', 'ZCode 来源位置登记超出上限');
  try { return registrationSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))); }
  catch { return fail('record-unverified', 'ZCode 来源位置登记无效；不是通过凭证'); }
}
const same = (a: Awaited<ReturnType<typeof lstat>>, b: Awaited<ReturnType<typeof lstat>>) =>
  ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs', 'mode', 'nlink', 'uid', 'gid'].every(key => a[key as keyof typeof a] === b[key as keyof typeof b]);
async function privateDirectory(path: string, create = false) {
  if (create) try { await mkdir(path, { mode: 0o700 }); } catch (error: any) { if (error.code !== 'EEXIST') throw error; }
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(path) !== path || (stat.mode & 0o077) || stat.uid !== process.getuid?.())
    fail('private-storage-invalid', 'ZCode 来源登记需要本人私有目录；未修改现有权限');
}
async function readPrivate(path: string, optional = false): Promise<Buffer | undefined> {
  let before;
  try { before = await lstat(path); } catch (error: any) { if (optional && error.code === 'ENOENT') return; throw error; }
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > 16384 ||
      (before.mode & 0o077) || before.uid !== process.getuid?.() || await realpath(path) !== path)
    fail('private-storage-invalid', 'ZCode 来源登记或检查记录不安全；请在本机核对');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!same(before, await file.stat())) fail('private-storage-changed', 'ZCode 来源登记在读取期间改变');
    const bytes = await file.readFile();
    if (bytes.length > 16384 || !same(before, await file.stat()) || !same(before, await lstat(path)))
      fail('private-storage-changed', 'ZCode 来源登记在读取期间改变');
    return bytes;
  } finally { await file.close(); }
}
async function writePrivate(path: string, value: unknown, exclusive = false) {
  const flags = constants.O_WRONLY | constants.O_NOFOLLOW | (exclusive ? constants.O_CREAT | constants.O_EXCL : 0);
  const file = await open(path, flags, 0o600);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) || stat.uid !== process.getuid?.())
      fail('private-storage-invalid', 'ZCode 检查记录不安全');
    await file.truncate(0); await file.writeFile(JSON.stringify(value)); await file.sync();
  } finally { await file.close(); }
  const directory = await open(dirname(path), constants.O_RDONLY);
  try { await directory.sync(); } finally { await directory.close(); }
}
async function json<T>(path: string, schema: z.ZodType<T>, optional = false): Promise<T | undefined> {
  const bytes = await readPrivate(path, optional);
  if (!bytes) return;
  try { return schema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))); }
  catch { return fail('record-unverified', 'ZCode 来源检查记录无法核实；不会重新挂载或猜测清理'); }
}
async function pinnedFile(path: string, hash: string, size: number, owner = false) {
  const before = await lstat(path);
  if (!isAbsolute(path) || await realpath(path) !== path || !before.isFile() || before.isSymbolicLink() ||
      before.nlink !== 1 || before.size !== size || (before.mode & 0o022) || (owner && before.uid !== process.getuid?.()))
    fail('artifact-invalid', 'ZCode 官方固定文件类型、大小或路径不匹配；未启动');
  const parents: { path: string; stat: typeof before }[] = [];
  for (let at = dirname(path);;) {
    const stat = await lstat(at);
    if (!stat.isDirectory() || stat.isSymbolicLink()) fail('artifact-invalid', 'ZCode 官方文件父目录不安全');
    parents.push({ path: at, stat }); if (dirname(at) === at) break; at = dirname(at);
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  const check = async () => {
    if (!same(before, await file.stat()) || !same(before, await lstat(path))) fail('artifact-changed', 'ZCode 官方文件在检查期间改变');
    const digest = createHash('sha256'); let bytes = 0;
    for await (const chunk of file.createReadStream({ autoClose: false, start: 0 })) {
      bytes += chunk.length; if (bytes > size) fail('artifact-changed', 'ZCode 官方文件在检查期间改变'); digest.update(chunk);
    }
    if (bytes !== size || digest.digest('hex') !== hash) fail('artifact-mismatch', 'ZCode 文件不是固定官方 CN 发行内容；不会替换为桌面新版或其他下载');
    if (!same(before, await file.stat()) || !same(before, await lstat(path)) || await realpath(path) !== path)
      fail('artifact-changed', 'ZCode 官方文件在检查期间改变');
    for (const parent of parents) {
      const current = await lstat(parent.path), old = parent.stat;
      if (!current.isDirectory() || current.isSymbolicLink() || old.dev !== current.dev || old.ino !== current.ino ||
          old.ctimeMs !== current.ctimeMs || old.mode !== current.mode || old.uid !== current.uid || old.gid !== current.gid)
        fail('artifact-changed', 'ZCode 官方文件路径在检查期间改变');
    }
  };
  try { await check(); return { check, close: () => file.close() }; } catch (error) { await file.close(); throw error; }
}
const isAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error: any) { return error.code !== 'ESRCH'; } };

/** Trusted test seams only. CLI, environment and web requests cannot supply
 * commands, publisher implementations, platform overrides or artifact pins. */
export function createZCodePublisher(deps: { system?: System; publisher?: typeof verifyMacPublisher;
  pins?: ArtifactPins; platform?: NodeJS.Platform; arch?: string } = {}) {
  const run = deps.system ?? system, publisher = deps.publisher ?? verifyMacPublisher, pins = deps.pins ?? reviewed;
  const assertPlatform = () => {
    if ((deps.platform ?? process.platform) !== 'darwin' || (deps.arch ?? process.arch) !== 'arm64')
      fail('unsupported-platform', '此 ZCode 官方 CN 镜像来源检查仅支持 Mac arm64；未借用其他系统证明');
  };
  async function paths(dataRoot: string, create = false) {
    assertPlatform();
    if (!isAbsolute(dataRoot) || resolve(dataRoot) !== dataRoot) fail('private-storage-invalid', '请选择准确本机数据目录');
    await privateDirectory(dataRoot);
    const proofs = join(dataRoot, 'proofs'), root = join(proofs, 'zcode-publisher-check');
    const result = { root, source: join(proofs, 'zcode-publisher-source.json'), state: join(root, 'status.json'), lock: join(root, '.lock') };
    for (const path of [proofs, root]) try { await privateDirectory(path, create); }
    catch (error: any) { if (!create && error.code === 'ENOENT') return result; throw error; }
    return result;
  }
  const command = (file: string, args: string[], input?: Buffer) => run(file, args, {
    input, timeout: file === '/usr/bin/hdiutil' ? 30000 : 10000, maxBuffer: 256 * 1024, env: environment });
  async function plist(bytes: Buffer) {
    const reply = await command('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], bytes);
    try { return JSON.parse(reply.stdout.toString('utf8')); }
    catch { return fail('mount-unverified', '系统挂载结果无法核实；不重复执行'); }
  }
  const mountPath = (root: string, state: State) => join(root, `mount-${id.parse(state.id)}`);
  async function inventory() { return plist((await command('/usr/bin/hdiutil', ['info', '-plist'])).stdout); }
  function ownMount(info: any, state: State, mount: string): string | undefined {
    if (!Array.isArray(info?.images)) return fail('mount-unverified', '系统挂载清单无法核实；不会操作其他磁盘');
    const images = info.images.filter((image: any) => Array.isArray(image?.['system-entities']) &&
      image['system-entities'].some((entry: any) => entry?.['mount-point'] === mount));
    if (!images.length) {
      if (info.images.some((image: any) => image?.['image-path'] === state.imagePath))
        return fail('source-already-mounted', '准确镜像已挂在其他位置；不会复用或卸载原有挂载');
      return;
    }
    if (images.length !== 1 || images[0]['image-path'] !== state.imagePath || images[0].writeable !== false)
      return fail('mount-unverified', '当前挂载不属于准确只读 CN 镜像；不会操作其他磁盘');
    const devices = images[0]['system-entities'].map((entry: any) => entry?.['dev-entry']).filter((value: unknown) => device.safeParse(value).success);
    if (devices.length !== 1 || (state.device && devices[0] !== state.device))
      return fail('mount-unverified', '本次准确挂载设备无法核实；不会操作其他磁盘');
    const mounted = images[0]['system-entities'].filter((entry: any) => entry?.['mount-point'] === mount);
    if (mounted.length !== 1 || typeof mounted[0]['dev-entry'] !== 'string' ||
        !new RegExp(`^${devices[0]}(?:s[0-9]+)*$`).test(mounted[0]['dev-entry']))
      return fail('mount-unverified', '挂载点与本次根设备不属于同一镜像；不会操作其他磁盘');
    return devices[0] as string;
  }
  async function releaseLock(p: Awaited<ReturnType<typeof paths>>, state: State) {
    const lock = await json(p.lock, lockSchema);
    if (lock?.id !== state.id || lock.ownerPid !== state.ownerPid) fail('record-unverified', 'ZCode 检查锁身份不一致；保留现场');
    await unlink(p.lock);
  }
  async function detach(p: Awaited<ReturnType<typeof paths>>, state: State) {
    const mount = mountPath(p.root, state), actual = ownMount(await inventory(), state, mount);
    if (actual) {
      state.device = actual; state.phase = 'detaching'; await writePrivate(p.state, state);
      await command('/usr/bin/hdiutil', ['detach', actual]);
      if (ownMount(await inventory(), state, mount)) fail('detach-unverified', 'ZCode 镜像尚未确认卸载；请在本机核实清理');
    }
    let current;
    try { current = await lstat(mount); }
    catch (error: any) { if (!actual && error.code === 'ENOENT') return; throw error; }
    if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== state.mountDev || current.ino !== state.mountIno)
      fail('detach-unverified', '本次挂载点未恢复为原空目录；保留现场');
    await rmdir(mount); // Own, empty, confirmed-unmounted directory only; never recursive/force.
  }
  return {
    async register(dataRoot: string, imagePath: string) {
      parseZCodePublisherSourceReference(Buffer.from(JSON.stringify({ format: 1, imagePath })));
      const p = await paths(dataRoot, true);
      if (busy.has(p.root) || await readPrivate(p.lock, true)) fail('check-busy', 'ZCode 来源检查正在进行或待清理；请先查看本机状态');
      const state = await json(p.state, stateSchema, true);
      if (state && !terminal(state)) fail('cleanup-required', '上次来源检查尚未清理；不会更换登记或重新挂载');
      if (imagePath.startsWith(p.root + sep)) fail('artifact-invalid', '官方镜像不能位于临时检查目录');
      const image = await pinnedFile(imagePath, pins.imageHash, pins.imageBytes, true);
      try {
        const old = await json(p.source, registrationSchema, true);
        if (old && old.imagePath !== imagePath) fail('source-conflict', '已有其他来源位置登记；原登记保留，不自动覆盖');
        if (!old) await writePrivate(p.source, { format: 1, imagePath }, true);
        return { state: 'registered' as const, imageBytes: pins.imageBytes, imageHash: pins.imageHash, registrationPath: p.source };
      } finally { await image.close(); }
    },
    async status(dataRoot: string) {
      const p = await paths(dataRoot), state = await json(p.state, stateSchema, true), lock = await json(p.lock, lockSchema, true);
      return { state: state?.phase ?? 'not-checked', code: state?.code, cleanupRequired: !!lock || (!!state && !terminal(state)),
        ownerProcessAlive: lock ? isAlive(lock.ownerPid) : false, operationId: state?.id };
    },
    async cleanup(dataRoot: string) {
      const p = await paths(dataRoot), state = await json(p.state, stateSchema), lock = await json(p.lock, lockSchema, true);
      if (state && terminal(state) && !lock) return { state: 'already-clean' as const, receiptIssued: false as const };
      if (!state || !lock || state.id !== lock.id || state.ownerPid !== lock.ownerPid || state.imageHash !== pins.imageHash ||
          busy.has(p.root) || (lock.ownerPid !== process.pid && isAlive(lock.ownerPid)))
        fail('cleanup-blocked', '来源检查仍在进行或归属不明；不接管或重放');
      const source = await json(p.source, registrationSchema);
      if (!source || source.imagePath !== state.imagePath || source.imagePath.startsWith(p.root + sep))
        fail('cleanup-blocked', '待清理操作与本机准确来源登记不一致；不会操作其他磁盘');
      const image = await pinnedFile(source.imagePath, pins.imageHash, pins.imageBytes, true);
      try {
        await detach(p, state); await image.check(); state.phase = 'failed'; state.code = 'explicit-cleanup-complete';
        await writePrivate(p.state, state); await releaseLock(p, state);
        return { state: 'cleaned' as const, receiptIssued: false as const };
      } catch {
        state.phase = 'cleanup-required'; state.code = 'cleanup-unverified'; await writePrivate(p.state, state);
        return fail('cleanup-required', '未能确认本次镜像已正常清理；保留原记录，不重复挂载');
      } finally { await image.close(); }
    },
    async verify(dataRoot: string) {
      const p = await paths(dataRoot, true);
      const source = await json(p.source, registrationSchema, true);
      if (!source) fail('source-missing', '尚未登记固定官方 CN 镜像；请在本机运行 zcode-publisher-source register，不需要删除连接');
      if (source.imagePath.startsWith(p.root + sep)) fail('artifact-invalid', '官方镜像不能位于临时检查目录');
      const prior = await json(p.state, stateSchema, true);
      if (prior && !terminal(prior)) fail('cleanup-required', '上次官方来源检查待核实；请先查看并明确清理，不重复挂载');
      if (busy.has(p.root)) fail('check-busy', '此来源正在检查；不会重复挂载');
      const operationId = randomUUID(), mount = join(p.root, `mount-${operationId}`);
      try { await writePrivate(p.lock, { id: operationId, ownerPid: process.pid }, true); }
      catch (error: any) { if (error.code === 'EEXIST') fail('check-busy', '此来源正在检查或待清理；不会重复挂载'); throw error; }
      busy.add(p.root);
      let state: State | undefined, image: Awaited<ReturnType<typeof pinnedFile>> | undefined;
      const opened: Awaited<ReturnType<typeof pinnedFile>>[] = [];
      try {
        await mkdir(mount, { mode: 0o700 }); const st = await lstat(mount);
        state = { format: 1, id: operationId, ownerPid: process.pid, imagePath: source.imagePath,
          imageHash: pins.imageHash, mountDev: st.dev, mountIno: st.ino, phase: 'prepared' };
        await writePrivate(p.state, state, !prior);
        image = await pinnedFile(source.imagePath, pins.imageHash, pins.imageBytes, true);
        const previousMounts = await inventory();
        if (!Array.isArray(previousMounts?.images)) fail('mount-unverified', '系统挂载清单无法核实；不会挂载');
        if (previousMounts.images.some((entry: any) => entry?.['image-path'] === source.imagePath ||
            entry?.['system-entities']?.some((item: any) => item?.['mount-point'] === mount)))
          fail('source-already-mounted', '准确镜像已挂载或本次位置已被占用；不会复用或卸载原有挂载');
        state.phase = 'attaching'; await writePrivate(p.state, state);
        const attached = await plist((await command('/usr/bin/hdiutil', ['attach', '-readonly', '-nobrowse', '-noautoopen',
          '-mountpoint', mount, '-plist', source.imagePath])).stdout);
        const entities = attached?.['system-entities'];
        const attachedRoot = Array.isArray(entities) ? entities.filter((entry: any) => device.safeParse(entry?.['dev-entry']).success) : [];
        const attachedMount = Array.isArray(entities) ? entities.filter((entry: any) => entry?.['mount-point'] === mount) : [];
        if (attachedRoot.length !== 1 || attachedMount.length !== 1 ||
            typeof attachedMount[0]['dev-entry'] !== 'string' ||
            !new RegExp(`^${attachedRoot[0]['dev-entry']}(?:s[0-9]+)*$`).test(attachedMount[0]['dev-entry']))
          fail('mount-unverified', '本次挂载回应无法准确核对；不重复执行');
        const actual = ownMount(await inventory(), state, mount);
        if (!actual || actual !== attachedRoot[0]['dev-entry']) fail('mount-unverified', '本次只读挂载尚未核实；不重复执行');
        state.device = actual; state.phase = 'mounted'; await writePrivate(p.state, state);
        const app = join(mount, 'ZCode.app');
        for (const [relative, hash, size] of [
          ['Contents/_CodeSignature/CodeResources', pins.sealHash, pins.sealBytes],
          ['Contents/Resources/glm/zcode.cjs', pins.cliHash, pins.cliBytes],
          ['Contents/Resources/config/provider/zcode-builtin.json', pins.providerHash, pins.providerBytes],
        ] as const) opened.push(await pinnedFile(join(app, relative), hash, size));
        const signed = await publisher(app, { publisherId: 'z-ai', teamIdentifier: '8A5X4JJ39T', appIdentifier: 'dev.zcode.app' }, true);
        for (const file of opened) await file.check();
        await image.check();
        for (const file of opened.splice(0)) await file.close();
        await detach(p, state);
        await image.check();
        state.phase = 'complete'; state.code = 'publisher-verified'; await writePrivate(p.state, state); await releaseLock(p, state);
        return { ...signed, imageHash: pins.imageHash, resourceSealHash: pins.sealHash, cliHash: pins.cliHash, providerHash: pins.providerHash };
      } catch (error) {
        for (const file of opened.splice(0)) await file.close();
        if (state) {
          const unknown = state.phase === 'attaching' || state.phase === 'detaching';
          let cleaned = false;
          if (state.phase === 'prepared') try { await rmdir(mount); cleaned = true; } catch { /* Only our own empty, never-mounted directory. */ }
          else if (!unknown) try { await detach(p, state); cleaned = true; } catch { /* Retain exact uncertain mount for explicit cleanup. */ }
          state.phase = cleaned ? 'failed' : 'cleanup-required';
          state.code = cleaned ? 'verification-failed' : 'cleanup-unverified';
          await writePrivate(p.state, state);
          if (cleaned) await releaseLock(p, state);
          else return fail('cleanup-required', '本次来源检查或卸载待核实；保留现场，不重复挂载。请在本机查看并明确清理');
        }
        if (error instanceof ZCodePublisherError) throw error;
        return fail('verification-failed', 'ZCode 官方签名或固定资源核对未通过；未启动 Host、Agent 或模型');
      } finally { await image?.close(); busy.delete(p.root); }
    },
  };
}
const production = createZCodePublisher();
export const registerZCodePublisherSource = production.register, inspectZCodePublisherSource = production.status,
  cleanupZCodePublisherSource = production.cleanup, verifyZCodePublisherSource = production.verify;
