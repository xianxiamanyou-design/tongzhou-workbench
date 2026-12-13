import { expect, it, vi } from 'vitest';
import { prepareZCodeSession } from '../apps/worker/src/zcode-prepared-session.js';
import { UncertainRunError } from '../apps/worker/src/connectors.js';
function fixture() {
  const model = { providerId: 'account:test', modelId: 'model', options: { reasoningLevel: 'low' } };
  const snapshot = { session: { sessionId: 's' }, settings: { model: { current: model,
    available: [{ ref: model, reasoning: { levels: [{ value: 'low' }] } }] } } };
  const host = { createSession: vi.fn(async () => snapshot), readSession: vi.fn(async () => snapshot),
    setModel: vi.fn(async (_p: any) => snapshot), setThoughtLevel: vi.fn(async (_p: any) => snapshot),
    sendPrompt: vi.fn(async () => ({ accepted: true, sessionId: 's' })), disposeWorkspace: vi.fn(async () => {}) };
  return { host, snapshot, options: { workspacePath: '/synthetic', providerId: model.providerId, modelId: model.modelId, effort: 'low' } };
}
it('unknown create and unconfirmed cleanup retain the engine execution lock', async () => {
  const first = fixture();
  first.host.createSession.mockRejectedValue(Error('connection lost'));
  await expect(prepareZCodeSession(first.host, first.options)).rejects.toBeInstanceOf(UncertainRunError);
  expect(first.host.sendPrompt).not.toHaveBeenCalled();
  const second = fixture();
  second.options.modelId = 'missing';
  second.host.disposeWorkspace.mockRejectedValue(Error('cleanup lost'));
  await expect(prepareZCodeSession(second.host, second.options)).rejects.toBeInstanceOf(UncertainRunError);
  expect(second.host.sendPrompt).not.toHaveBeenCalled();
});
it('prepares without sending, checks configuration, sends once and stops idempotently', async () => {
  const { host, options } = fixture();
  const session = await prepareZCodeSession(host, options);
  expect(host.sendPrompt).not.toHaveBeenCalled();
  expect(host.setModel.mock.calls[0][0].model.options.reasoningLevel).toBe('low');
  expect(host.setThoughtLevel.mock.calls[0][0].persistAsWorkspaceLastUsed).toBe(false);
  expect(await session.send('synthetic')).toEqual({ accepted: true, inputId: expect.any(String) });
  await expect(session.send('again')).rejects.toThrow();
  await Promise.all([session.stop(), session.stop()]);
  expect(host.disposeWorkspace).toHaveBeenCalledTimes(1);
  expect(host.sendPrompt).toHaveBeenCalledTimes(1);
});
it('refuses unsupported models and mismatched applied settings without prompt', async () => {
  for (const mode of ['missing', 'mismatch']) {
    const { host, options, snapshot } = fixture();
    if (mode === 'missing') options.modelId = 'other';
    else host.readSession.mockResolvedValue({ ...snapshot, settings: { model: { ...snapshot.settings.model, current: { ...snapshot.settings.model.current, modelId: 'other' } } } });
    await expect(prepareZCodeSession(host, options)).rejects.toThrow();
    expect(host.sendPrompt).not.toHaveBeenCalled();
    expect(host.disposeWorkspace).toHaveBeenCalledOnce();
  }
});
it('does not retry unknown acknowledgement or claim completion', async () => {
  const { host, options } = fixture();
  host.sendPrompt.mockRejectedValue(Error('transport lost'));
  const session = await prepareZCodeSession(host, options);
  await expect(session.send('synthetic')).rejects.toThrow();
  await expect(session.send('retry')).rejects.toThrow();
  expect(host.sendPrompt).toHaveBeenCalledOnce();
  await session.stop();
});
