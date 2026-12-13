import { expect, it, vi } from 'vitest';
import { createZCodeHostChannel } from '../apps/worker/src/zcode-host-channel.js';
import type { ZCodeRunHost } from '../apps/worker/src/zcode-runtime.js';
import { ZCodeProviderNotReadyError } from '../apps/worker/src/zcode-host-errors.js';
it('settles hung calls on timeout and never reconnects', async () => {
  const remote = { readSession: vi.fn(() => new Promise(() => {})) } as unknown as ZCodeRunHost;
  const disconnect = vi.fn();
  const c = createZCodeHostChannel(remote, disconnect, 5);
  await expect(c.api.readSession({})).rejects.toThrow('通信中断');
  await expect(c.api.readSession({})).rejects.toThrow('不自动重连');
  expect(disconnect).toHaveBeenCalledOnce();
  expect(remote.readSession).toHaveBeenCalledOnce();
});
it('disconnection rejects pending calls and ignores late success', async () => {
  let finish!: (value: any) => void;
  const remote = { sendPrompt: vi.fn(() => new Promise(resolve => { finish = resolve; })) } as unknown as ZCodeRunHost;
  const c = createZCodeHostChannel(remote, vi.fn());
  const p = c.api.sendPrompt({}); await Promise.resolve();
  c.close(); finish({ accepted: true });
  await expect(p).rejects.toThrow('通信中断');
});
it('sanitizes upstream errors and preserves normal result shape', async () => {
  const remote = { readSession: vi.fn(async () => { throw Error('secret URL token'); }),
    readSessionEvents: vi.fn(async () => []) } as unknown as ZCodeRunHost;
  const c = createZCodeHostChannel(remote, vi.fn());
  await expect(c.api.readSession({})).rejects.toThrow('Host 请求失败');
  expect(await c.api.readSessionEvents({})).toEqual([]);
  c.close();
});
it('keeps the typed provider rejection only before a session and strips mutated details', async () => {
  const upstream = new ZCodeProviderNotReadyError();upstream.message='secret account path token';
  const remote={createSession:vi.fn(async()=>{throw upstream}),sendPrompt:vi.fn(async()=>{throw upstream})} as unknown as ZCodeRunHost;
  const c=createZCodeHostChannel(remote,vi.fn());
  const error=await c.api.createSession({}).catch(e=>e);
  expect(error).toBeInstanceOf(ZCodeProviderNotReadyError);expect(error).not.toBe(upstream);
  expect(error.message).not.toContain('secret');expect(error.message).toContain('登录、订阅或模型配置');
  await expect(c.api.sendPrompt({})).rejects.not.toBeInstanceOf(ZCodeProviderNotReadyError);
  expect(remote.createSession).toHaveBeenCalledOnce();expect(remote.sendPrompt).toHaveBeenCalledOnce();c.close();
});
