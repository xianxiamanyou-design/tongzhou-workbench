import { afterEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import type { AgentConnection } from '../packages/contracts/src/index.js';

const hooks = vi.hoisted(() => ({ publisher: vi.fn(), deployment: vi.fn(), binary: vi.fn() }));
vi.mock('../apps/worker/src/zcode-publisher.js', async original => ({ ...await original<typeof import('../apps/worker/src/zcode-publisher.js')>(),
  verifyZCodePublisherSource: hooks.publisher }));
vi.mock('../apps/worker/src/zcode-deployment.js', async original => ({ ...await original<typeof import('../apps/worker/src/zcode-deployment.js')>(),
  resolveZCodeTransportDeployment: hooks.deployment }));
vi.mock('../apps/worker/src/zcode-binary.js', async original => ({ ...await original<typeof import('../apps/worker/src/zcode-binary.js')>(),
  checkedZCodeBinary: hooks.binary }));
import { inspectInstalledRuntime } from '../apps/worker/src/runtime-identity.js';

const connection: AgentConnection = { id: 'fixture-zcode', agent: 'zcode', ownerId: 'fixture-owner', deviceId: 'local-mac',
  quotaGroup: 'fixture-zcode', createdAt: new Date().toISOString() };
const fingerprint = 'd'.repeat(64), data = '/synthetic/private data';
const receipt = { publisher: 'z-ai', teamIdentifier: '8A5X4JJ39T', appIdentifier: 'dev.zcode.app',
  signatureReceipt: 'a'.repeat(64), imageHash: 'b'.repeat(64), resourceSealHash: 'c'.repeat(64), cliHash: 'e'.repeat(64), providerHash: 'f'.repeat(64) };
function fixture() {
  hooks.deployment.mockResolvedValue({ directory: '/synthetic/independent-host', fingerprint });
  hooks.binary.mockResolvedValue('/synthetic/independent-host/runtime/zcode.cjs'); hooks.publisher.mockResolvedValue(receipt);
}
afterEach(() => { vi.resetAllMocks(); });

it.skipIf(process.platform !== 'darwin' || process.arch !== 'arm64')('普通身份观察不挂载来源，prepare才调用一次来源检查并签发准确方法', async () => {
  fixture(); const plain = await inspectInstalledRuntime(connection, data);
  expect(plain.source.verification).toBeUndefined(); expect(hooks.publisher).not.toHaveBeenCalled();
  const checked = await inspectInstalledRuntime(connection, data, { verifyPublisher: true });
  expect(hooks.publisher).toHaveBeenCalledExactlyOnceWith(data);
  expect(hooks.deployment).toHaveBeenCalledTimes(3); expect(hooks.binary).toHaveBeenCalledTimes(3);
  const expected = createHash('sha256').update(JSON.stringify({ ...receipt, deployment: fingerprint })).digest('hex');
  expect(checked.source.verification).toMatchObject({ method: 'publisher-signature', receiptHash: expected });
  expect(checked.identity).toEqual(plain.identity); expect(JSON.stringify(checked)).not.toContain(data);
});

it.skipIf(process.platform !== 'darwin' || process.arch !== 'arm64')('来源unknown原样阻断且不重试，不把旧登记或部署hash当作通过', async () => {
  fixture(); const original = Object.assign(Error('synthetic cleanup pending'), { code: 'cleanup-required' });
  hooks.publisher.mockRejectedValue(original);
  await expect(inspectInstalledRuntime(connection, data, { verifyPublisher: true })).rejects.toBe(original);
  expect(hooks.publisher).toHaveBeenCalledTimes(1); expect(hooks.deployment).toHaveBeenCalledTimes(1);
});

it.skipIf(process.platform !== 'darwin' || process.arch !== 'arm64')('来源检查期间独立部署改变不能返回过期runtime身份', async () => {
  fixture(); hooks.deployment.mockResolvedValueOnce({ directory: '/synthetic/independent-host', fingerprint })
    .mockResolvedValueOnce({ directory: '/synthetic/independent-host', fingerprint: '9'.repeat(64) });
  await expect(inspectInstalledRuntime(connection, data, { verifyPublisher: true })).rejects.toThrow('独立部署在官方来源检查期间改变');
  expect(hooks.publisher).toHaveBeenCalledTimes(1); expect(hooks.binary).toHaveBeenCalledTimes(2);
});
