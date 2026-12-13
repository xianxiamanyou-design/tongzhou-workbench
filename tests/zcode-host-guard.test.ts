import { expect, it, vi } from "vitest";
import { restrictZCodeHostService } from "../apps/worker/src/zcode-host-guard.js";
it("uses a fixed copy of session MCP configuration and rejects caller overrides", async () => {
  const inspect = vi.fn(async (_p: any) => ({}));
  const api = restrictZCodeHostService({ createSession: async (_p: any) => ({ session: { sessionId: 's' } }), listMcpServerStatuses: inspect });
  const target = { workspacePath: '/empty', sessionId: 's' };
  const mcpServers = [{ name: 'relay' }];
  await api.createSession({ ...target, mcpServers });
  mcpServers[0].name = 'changed';
  expect(() => api.listMcpServerStatuses({ ...target, mcpServers })).toThrow();
  await api.listMcpServerStatuses(target);
  expect(inspect).toHaveBeenCalledWith({ ...target, mcpServers: [{ name: 'relay' }], mode: 'connect' });
});
it("deduplicates stop and blocks restart, including after uncertain cleanup", async () => {
  const stop = vi.fn(async (_p: any) => { throw Error('termination unknown'); });
  const api = restrictZCodeHostService({ createSession: async (_p: any) => ({ session: { sessionId: 's' } }),
    disposeWorkspace: stop, initialize: vi.fn((_p: any) => ({})) });
  expect(() => api.disposeWorkspace({ workspacePath: '/foreign' })).toThrow();
  await api.createSession({ workspacePath: '/empty' });
  const first = api.disposeWorkspace({ workspacePath: '/empty' });
  expect(api.disposeWorkspace({ workspacePath: '/empty' })).toBe(first);
  expect(() => api.initialize({ workspacePath: '/empty' })).toThrow();
  await expect(first).rejects.toThrow('termination unknown');
  expect(() => api.createSession({ workspacePath: '/other' })).toThrow();
  expect(stop).toHaveBeenCalledTimes(1);
});
it("permits passive lifecycle wiring while blocking desktop command surfaces", () => {
  const listener = vi.fn();
  const attach = vi.fn(() => ({ dispose() {} }));
  const api = restrictZCodeHostService({ onAgentRuntimeLifecycle: attach, goalSession: vi.fn() });
  expect(api.onAgentRuntimeLifecycle()).toHaveProperty('dispose');
  expect(attach).toHaveBeenCalledTimes(1);
  expect(() => api.goalSession()).toThrow();
  expect(listener).not.toHaveBeenCalled();
});
it("blocks desktop escalation, foreign sessions and duplicate sends", async () => {
  const send = vi.fn(async (_p: any) => ({}));
  const extension = vi.fn();
  const api = restrictZCodeHostService({
    createSession: async (_p: any) => ({ session: { sessionId: "s" } }), sendPrompt: send,
    resumeSession: extension, grantWorkspaceHookTrust: extension, sendConversationCommandV4: extension,
    closeSession: async (_p: any) => true,
  });
  for (const fn of [api.resumeSession, api.grantWorkspaceHookTrust, api.sendConversationCommandV4]) expect(() => fn()).toThrow();
  expect(extension).not.toHaveBeenCalled();
  const p = { workspacePath: "/empty", sessionId: "s", content: "synthetic" };
  expect(() => api.sendPrompt(p)).toThrow();
  await api.createSession({ workspacePath: p.workspacePath });
  expect(() => api.sendPrompt({ ...p, workspacePath: "/other" })).toThrow();
  expect(() => api.sendPrompt({ ...p, attachments: [{ path: "/private" }] })).toThrow();
  await api.sendPrompt(p);
  expect(() => api.sendPrompt(p)).toThrow();
  expect(send).toHaveBeenCalledTimes(1);
  await api.closeSession(p);
  expect(() => api.sendPrompt(p)).toThrow();
});
it("keeps failed close observable without reviving or rerouting a session", async () => {
  const read = vi.fn(async (_p: any) => ({}));
  const close = vi.fn(async (_p: any) => false);
  const model = vi.fn(async (_p: any) => ({}));
  const api = restrictZCodeHostService({ createSession: async (_p: any) => ({ session: { sessionId: "s" } }),
    readSession: read, closeSession: close, setModel: model });
  const p = { workspacePath: "/empty", sessionId: "s" };
  expect(() => api.readSession(p)).toThrow();
  await api.createSession(p);
  expect(() => api.readSession({ ...p, remoteSessionId: "other" })).toThrow();
  expect(() => api.setModel({ ...p, persistAsWorkspaceLastUsed: true })).toThrow();
  expect(model).not.toHaveBeenCalled();
  expect(await api.closeSession(p)).toBe(false);
  await api.readSession({ ...p, runtimePolicy: "default" });
  expect(read).toHaveBeenLastCalledWith({ ...p, runtimePolicy: "existing-only" });
});
