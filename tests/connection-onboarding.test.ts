import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { Engine } from '../apps/server/src/engine.js';
import { Auth } from '../apps/server/src/auth.js';
import { Collab } from '../apps/server/src/collab.js';
import { Connections } from '../apps/server/src/connections.js';
import { ApiConnections } from '../apps/server/src/api-connections.js';
import { Devices } from '../apps/server/src/devices.js';
import { DeviceConnections } from '../apps/server/src/device-connections.js';
import { Usage } from '../apps/server/src/usage.js';
import { createApp } from '../apps/server/src/app.js';
import { localServiceProfile, readServiceProfile } from '../apps/server/src/service-profile.js';
import { deviceConnectTicketSchema } from '../packages/contracts/src/connection-onboarding.js';
import * as zcodeDeployment from '../apps/worker/src/zcode-deployment.js';

async function fixture(platform: NodeJS.Platform = 'darwin', mode: 'local' | 'friends' = 'local', simulated = true) {
  const root = await mkdtemp(join(tmpdir(), 'relay-onboarding-http-'));
  const runtimeCalls: string[] = [];
  const engine = new Engine(root, agent => {
    runtimeCalls.push(agent);
    return { start: async ctx => { await ctx.tool({ action: 'write', path: 'document.md', content: '合成 API 文稿' }); return { output: '合成执行已完成', stopped: false }; }, cancel: async () => {}, close: () => {} };
  }, simulated, mode, platform, platform === 'win32' ? 'x64' : 'arm64');
  const auth = new Auth(engine.store), owner = auth.bootstrap(auth.prepareBootstrap()!, '接入主人', 'fixture-password-123');
  const friend = auth.registerInvited('接入队友', 'fixture-password-123'), other = { ...auth.createSession(friend.id), user: friend };
  const profile = mode === 'local' ? localServiceProfile() : readServiceProfile({ RELAY_SERVICE_MODE: 'friends', RELAY_PUBLIC_ORIGIN: 'https://relay.example.invalid', RELAY_TRUSTED_PROXY_IPS: '127.0.0.1' });
  const app = await createApp(engine, 4317, undefined, undefined, profile);
  const source = mode === 'local' ? { host: '127.0.0.1:4317', origin: 'http://127.0.0.1:4317' } : { host: 'relay.example.invalid', origin: 'https://relay.example.invalid', 'x-forwarded-proto': 'https', 'x-forwarded-for': '192.0.2.10' };
  const headers = { ...source, cookie: `relay_session=${owner.token}`, 'x-relay-csrf': owner.csrf };
  const otherHeaders = { ...source, cookie: `relay_session=${other.token}`, 'x-relay-csrf': other.csrf };
  const worker = mode === 'local' ? { host: source.host } : { host: source.host, 'x-forwarded-proto': 'https', 'x-forwarded-for': '192.0.2.10' };
  return { root, engine, auth, owner, other, app, source, headers, otherHeaders, worker, runtimeCalls,
    close: async () => { await app.close(); await engine.shutdown(); await rm(root, { recursive: true, force: true }); } };
}
const intent = { agent: 'codex', name: '本人 Codex' };
const claim = (token: string, name = intent.name) => ({ pairingToken: token, deviceToken: randomBytes(32).toString('hex'), name, platform: 'win32', arch: 'x64', clientVersion: '0.1.0', protocolVersion: 1 });

describe('连接初始化的认证与一次性票据', () => {
  it.each(['darwin', 'win32'] as const)('已准备%s安装提供窗口入口提示而不暴露源码路径或授予执行权', async platform => {
    vi.stubEnv('RELAY_PREPARED_DEVICE_CONNECT', '1');
    const f = await fixture(platform);
    try {
      const response = await f.app.inject({url: '/api/connection-onboarding', headers: f.headers});
      expect(response.statusCode).toBe(200); expect(response.json()).toMatchObject({preparedDeviceConnectAvailable: true});
      expect(response.body).not.toContain(f.root); expect(f.engine.store.all('device_pairing')).toEqual([]); expect(f.runtimeCalls).toEqual([]);
    } finally {await f.close(); vi.unstubAllEnvs();}
  });
  it('共享服务不把服务器的准备窗口冒充朋友设备的可用入口', async () => {
    vi.stubEnv('RELAY_PREPARED_DEVICE_CONNECT', '1');
    const f = await fixture('win32', 'friends');
    try {
      const response = await f.app.inject({url: '/api/connection-onboarding', headers: f.headers});
      expect(response.statusCode).toBe(200); expect(response.json().preparedDeviceConnectAvailable).toBeUndefined();
      expect(f.engine.store.all('device_pairing')).toEqual([]); expect(f.runtimeCalls).toEqual([]);
    } finally {await f.close(); vi.unstubAllEnvs();}
  });
  it.each([
    ['darwin', true, ['codex', 'hermes', 'qoder-cn', 'zcode']],
    ['win32', false, ['codex']],
    ['linux', false, []],
    ['freebsd', false, []],
  ] as const)('真实主机元数据：%s，未知支持不宣称可执行', async (platform, native, supported) => {
    const f = await fixture(platform);
    try {
      const response = await f.app.inject({ url: '/api/connection-onboarding', headers: f.headers });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ platform: platform === 'freebsd' ? 'other' : platform, arch: platform === 'win32' ? 'x64' : 'arm64', serviceMode: 'local', serviceOrigin: 'http://127.0.0.1:4317', nativeHostAvailable: native, supportedDeviceAgents: supported, modelApiAvailable: true });
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).not.toContain(f.root);
      expect(f.engine.store.all('device_pairing')).toEqual([]);
      expect(f.runtimeCalls).toEqual([]);
    } finally { await f.close(); }
  });

  it('沿用Cookie身份、CSRF、Host、Origin和输入限制，不接受设备Bearer或伪造所有者', async () => {
    const f = await fixture('win32');
    try {
      for (const url of ['/api/connection-onboarding', '/api/connection-onboarding/ticket']) {
        const method = url.endsWith('/ticket') ? 'POST' : 'GET';
        const payload = method === 'POST' ? intent : undefined;
        expect((await f.app.inject({ method, url, headers: { ...f.source, authorization: `Bearer ${'a'.repeat(64)}` }, payload })).statusCode).toBe(401);
        for (const hostile of [{ host: 'hostile.invalid' }, { origin: 'https://hostile.invalid' }, { 'sec-fetch-site': 'cross-site' }])
          expect((await f.app.inject({ method, url, headers: { ...f.headers, ...hostile }, payload })).statusCode).toBe(403);
      }
      expect((await f.app.inject({ method: 'POST', url: '/api/connection-onboarding/ticket', headers: { ...f.headers, 'x-relay-csrf': 'bad' }, payload: intent })).statusCode).toBe(403);
      for (const payload of [{ ...intent, ownerId: f.other.user.id }, { ...intent, agent: 'hermes' }, { ...intent, name: 'bad\nname' }, { ...intent, name: 'x'.repeat(61) }])
        expect((await f.app.inject({ method: 'POST', url: '/api/connection-onboarding/ticket', headers: f.headers, payload })).statusCode).toBe(400);
      expect((await f.app.inject({ method: 'POST', url: '/api/connection-onboarding/ticket', headers: f.headers, payload: { ...intent, name: 'x'.repeat(5000) } })).statusCode).toBe(413);
      expect(f.engine.store.all('device_pairing')).toEqual([]);
      expect(f.runtimeCalls).toEqual([]);
    } finally { await f.close(); }
  });

  it('浏览器读取与出票共享有界限流；拒绝后不生成票', async () => {
    const f = await fixture();
    try {
      for (let i = 0; i < 60; i++) expect((await f.app.inject({ url: '/api/connection-onboarding', headers: f.headers })).statusCode).toBe(200);
      expect((await f.app.inject({ method: 'POST', url: '/api/connection-onboarding/ticket', headers: f.headers, payload: intent })).statusCode).toBe(429);
      expect(f.engine.store.all('device_pairing')).toEqual([]);
    } finally { await f.close(); }
  });

  it('使用配置与已校验来源，不把转发Header变成票的目标；friends禁用hostnative/API', async () => {
    const local = await fixture(), friends = await fixture('win32', 'friends');
    try {
      const localView = await local.app.inject({ url: '/api/connection-onboarding', headers: { ...local.headers, host: 'localhost:4317', 'x-forwarded-host': 'hostile.invalid', 'x-forwarded-proto': 'https' } });
      expect(localView.json().serviceOrigin).toBe('http://localhost:4317');
      const view = await friends.app.inject({ url: '/api/connection-onboarding', headers: friends.headers });
      expect(view.statusCode, view.body).toBe(200);
      expect(view.json()).toMatchObject({ platform: 'win32', serviceMode: 'friends', serviceOrigin: 'https://relay.example.invalid', nativeHostAvailable: false, modelApiAvailable: false, supportedDeviceAgents: ['codex', 'hermes', 'qoder-cn', 'zcode'] });
      const ticket = await friends.app.inject({ method: 'POST', url: '/api/connection-onboarding/ticket', headers: friends.headers, payload: intent });
      expect(ticket.statusCode, ticket.body).toBe(200);
      expect(ticket.json().serviceOrigin).toBe('https://relay.example.invalid');
      expect((await friends.app.inject({ method: 'POST', url: '/api/connection-onboarding/ticket', headers: { ...friends.headers, 'x-forwarded-host': 'hostile.invalid' }, payload: intent })).statusCode).toBe(403);
      expect((await friends.app.inject({ url: '/api/connection-onboarding', headers: friends.headers, remoteAddress: '198.51.100.2' })).statusCode).toBe(403);
    } finally { await local.close(); await friends.close(); }
  });

  it('五分钟票仅属于本人，撤销本人的旧票，产品/名称由服务端绑定；重复登记幂等', async () => {
    const f = await fixture('win32');
    try {
      const issue = async (headers: typeof f.headers) => {
        const response = await f.app.inject({ method: 'POST', url: '/api/connection-onboarding/ticket', headers, payload: intent });
        expect(response.statusCode, response.body).toBe(200); return deviceConnectTicketSchema.parse(response.json());
      };
      const before = Date.now(), old = await issue(f.headers), other = await issue(f.otherHeaders), ticket = await issue(f.headers);
      expect(Date.parse(ticket.expiresAt)).toBeGreaterThanOrEqual(before + 5 * 60_000);
      expect(Date.parse(ticket.expiresAt)).toBeLessThanOrEqual(Date.now() + 5 * 60_000);
      const rows = f.engine.store.all<any>('device_pairing');
      expect(rows.find(p => p.id === old.pairingId).closed).toBe(true);
      expect(rows.find(p => p.id === other.pairingId).closed).toBe(false);
      expect(JSON.stringify(rows)).not.toContain(ticket.pairingToken);
      expect(rows.find(p => p.id === ticket.pairingId)).toMatchObject({ ownerId: f.owner.user.id, registrationIntent: intent });
      expect((await f.app.inject({ method: 'POST', url: '/executor/v1/claim', headers: f.worker, payload: claim(old.pairingToken) })).statusCode).toBe(403);
      expect((await f.app.inject({ method: 'POST', url: '/executor/v1/claim', headers: f.worker, payload: claim(ticket.pairingToken, '篡改票的名称') })).statusCode).toBe(403);
      const payload = claim(ticket.pairingToken), claimed = await f.app.inject({ method: 'POST', url: '/executor/v1/claim', headers: f.worker, payload });
      expect(claimed.statusCode, claimed.body).toBe(200);
      const d = claimed.json();
      expect((await f.app.inject({ method: 'POST', url: `/api/devices/${d.deviceId}/approve`, headers: f.otherHeaders, payload: { code: d.confirmationCode } })).statusCode).toBe(403);
      expect((await f.app.inject({ method: 'POST', url: `/api/devices/pairings/${ticket.pairingId}/cancel`, headers: f.otherHeaders })).statusCode).toBe(403);
      expect((await f.app.inject({ method: 'POST', url: '/executor/v1/claim', headers: f.worker, payload })).json()).toEqual(d);
      expect((await f.app.inject({ method: 'POST', url: '/executor/v1/claim', headers: f.worker, payload: { ...payload, deviceToken: randomBytes(32).toString('hex') } })).statusCode).toBe(403);
      expect((await f.app.inject({ method: 'POST', url: `/api/devices/${d.deviceId}/approve`, headers: f.headers, payload: { code: d.confirmationCode } })).statusCode).toBe(200);
      expect((await f.app.inject({ method: 'POST', url: '/executor/v1/claim', headers: f.worker, payload })).statusCode).toBe(403);
      const worker = { ...f.worker, authorization: `Bearer ${payload.deviceToken}` }, url = `/executor/v1/devices/${d.deviceId}/connections`, data = { ...intent, localConnectionId: randomUUID() };
      for (const patch of [{ agent: 'hermes' }, { name: '篡改票的名称' }]) expect((await f.app.inject({ method: 'POST', url, headers: worker, payload: { ...data, ...patch } })).statusCode).toBe(403);
      const registered = await f.app.inject({ method: 'POST', url, headers: worker, payload: data });
      expect(registered.statusCode, registered.body).toBe(200);
      expect((await f.app.inject({ method: 'POST', url, headers: worker, payload: data })).json()).toEqual(registered.json());
      expect((await f.app.inject({ method: 'POST', url, headers: worker, payload: { ...data, localConnectionId: randomUUID() } })).statusCode).toBe(409);
      expect(f.engine.store.all<any>('agent_connection')).toHaveLength(1);
      expect(f.engine.store.all<any>('agent_connection')[0]).toMatchObject({ ownerId: f.owner.user.id, agent: 'codex', name: intent.name, state: 'disabled', health: 'unchecked', projectIds: [], models: [], realTaskVerified: false });
      expect(f.engine.store.all('run')).toEqual([]); expect(f.runtimeCalls).toEqual([]);
    } finally { await f.close(); }
  });

  it('票按服务端时钟到期；历史手工配对仍可登记，Windows非Codex始终被服务端拒绝', async () => {
    const f = await fixture('win32'); let clock = 1000;
    try {
      const devices = new Devices(f.engine.store, () => clock), connections = new DeviceConnections(f.engine.store, devices);
      const expired = devices.begin(f.owner.user.id, { agent: 'codex', name: intent.name });
      clock += 5 * 60_000; expect(() => devices.claim(claim(expired.pairingToken))).toThrow('过期');
      for (const platform of ['darwin', 'win32']) {
        const ticket = devices.begin(f.owner.user.id), payload = { ...claim(ticket.pairingToken, '手工旧设备'), platform };
        const d = devices.claim(payload); devices.approve(f.owner.user.id, d.deviceId, d.confirmationCode);
        const data = { localConnectionId: randomUUID(), agent: 'hermes', name: '手工 Hermes' };
        if (platform === 'darwin') expect(connections.register(d.deviceId, payload.deviceToken, data).executionAuthorized).toBe(false);
        else expect(() => connections.register(d.deviceId, payload.deviceToken, data)).toThrow('只开放 Codex');
      }
      expect(f.runtimeCalls).toEqual([]);
    } finally { await f.close(); }
  });

  it('待批准与已撤销token仅能读接入stage，跨设备、Cookie、认证、登记和任务均不放行', async () => {
    const f = await fixture('win32');
    try {
      const issueClaim = async (headers: typeof f.headers) => {
        const issued = await f.app.inject({ method: 'POST', url: '/api/connection-onboarding/ticket', headers, payload: intent });
        const ticket = issued.json(), payload = claim(ticket.pairingToken);
        const claimed = await f.app.inject({ method: 'POST', url: '/executor/v1/claim', headers: f.worker, payload });
        return { ticket, payload, ...claimed.json() };
      };
      const a = await issueClaim(f.headers), b = await issueClaim(f.otherHeaders), headers = { ...f.worker, authorization: `Bearer ${a.payload.deviceToken}` };
      const stageUrl = `/executor/v1/devices/${a.deviceId}/onboarding-status`;
      const before = JSON.stringify([f.engine.store.all('execution_device'), f.engine.store.all('device_pairing'), f.engine.store.all('agent_connection')]);
      const pending = await f.app.inject({ url: stageUrl, headers });
      expect(pending.statusCode, pending.body).toBe(200);
      expect(pending.json()).toEqual({ deviceId: a.deviceId, state: 'awaiting_approval', canConfirm: true, expiresAt: a.ticket.expiresAt });
      expect(pending.body).not.toContain(a.confirmationCode); expect(pending.body).not.toContain(f.owner.user.id);
      expect((await f.app.inject({ url: `/executor/v1/devices/${b.deviceId}/onboarding-status`, headers })).statusCode).toBe(401);
      expect((await f.app.inject({ url: stageUrl, headers: { ...headers, authorization: `Bearer ${b.payload.deviceToken}` } })).statusCode).toBe(401);
      expect((await f.app.inject({ url: stageUrl, headers: { ...headers, cookie: f.headers.cookie } })).statusCode).toBe(403);
      for (const url of [`/executor/v1/devices/${a.deviceId}`, `/executor/v1/devices/${a.deviceId}/task`])
        expect((await f.app.inject({ url, headers })).statusCode).toBe(401);
      expect(JSON.stringify([f.engine.store.all('execution_device'), f.engine.store.all('device_pairing'), f.engine.store.all('agent_connection')])).toBe(before);
      await f.app.inject({ method: 'POST', url: `/api/devices/${a.deviceId}/approve`, headers: f.headers, payload: { code: a.confirmationCode } });
      await f.app.inject({ method: 'POST', url: `/api/devices/${a.deviceId}/revoke`, headers: f.headers });
      const revoked = await f.app.inject({ url: stageUrl, headers });
      expect(revoked.statusCode, revoked.body).toBe(200);
      expect(revoked.json()).toEqual({ deviceId: a.deviceId, state: 'revoked', canConfirm: false, expiresAt: new Date(f.engine.store.get<any>('execution_device', a.deviceId).expiresAt).toISOString() });
      for (const url of [`/executor/v1/devices/${a.deviceId}`, `/executor/v1/devices/${a.deviceId}/task`])
        expect((await f.app.inject({ url, headers })).statusCode).toBe(401);
      expect((await f.app.inject({ method: 'POST', url: `/executor/v1/devices/${a.deviceId}/heartbeat`, headers, payload: { sequence: 1 } })).statusCode).toBe(401);
      expect((await f.app.inject({ method: 'POST', url: `/executor/v1/devices/${a.deviceId}/connections`, headers, payload: { ...intent, localConnectionId: randomUUID() } })).statusCode).toBe(401);
      expect(f.engine.store.all('agent_connection')).toEqual([]); expect(f.engine.store.all('run')).toEqual([]); expect(f.runtimeCalls).toEqual([]);
    } finally { await f.close(); }
  });
});

describe('Windows旧主机连接保护与历史保留', () => {
  it('真实Windows Engine完整读取连接页面：连接、产品目录、已删除连接及接入信息均成功，零主机检查', async () => {
    const f = await fixture('win32', 'local', false);
    const inspect = vi.spyOn(zcodeDeployment, 'inspectZCodeDeployment').mockRejectedValue(Error('Windows读取不得检查Mac部署'));
    try {
      expect(f.engine.hostPlatform).toBe('win32'); expect(f.engine.simulated).toBe(false);
      const urls = ['/api/connections', '/api/agent-products', '/api/connections/removed', '/api/connection-onboarding'];
      const responses = await Promise.all(urls.map(url => f.app.inject({ url, headers: f.headers })));
      responses.forEach((response, index) => expect(response.statusCode, `${urls[index]}: ${response.body}`).toBe(200));
      expect(responses[0].json()).toEqual([]); expect(responses[2].json()).toEqual([]);
      const readonly = { canCheckQoderCN: false, canCheckZcode: false, qoderCN: null, zcode: null, zcodeDeployment: null };
      expect(responses[1].json()).toMatchObject(readonly);
      expect(responses[3].json()).toMatchObject({ platform: 'win32', nativeHostAvailable: false, supportedDeviceAgents: ['codex'] });
      expect(f.engine.store.all('agent_connection')).toEqual([]);
      f.engine.store.put('product_inspection', { id: 'qoder-cn', detail: '旧Mac检查记录' });
      f.engine.store.put('product_inspection', { id: 'zcode', detail: '旧Mac检查记录' });
      const historic = await f.app.inject({ url: '/api/agent-products', headers: f.headers });
      expect(historic.statusCode, historic.body).toBe(200); expect(historic.json()).toMatchObject(readonly);
      expect(historic.body).not.toContain('旧Mac检查记录'); expect(f.engine.store.all('product_inspection')).toHaveLength(2);
      for (const url of ['/api/agent-products/qoder-cn/check', '/api/agent-products/zcode/check', '/api/qoder-acceptance/prepare', '/api/zcode-acceptance/release'])
        expect((await f.app.inject({ method: 'POST', url, headers: f.headers, payload: {} })).statusCode).toBe(403);
      expect(inspect).not.toHaveBeenCalled(); expect(f.runtimeCalls).toEqual([]); expect(f.engine.store.all('run')).toEqual([]);
    } finally { inspect.mockRestore(); await f.close(); }
  });

  it('新库不预置Mac连接；旧ID、成果、运行原文保留，所有native检查/执行阻止，API仍可使用', async () => {
    const f = await fixture('win32');
    try {
      expect(f.engine.store.all('agent_connection')).toEqual([]);
      const old = { id: 'agent-connection-codex', agent: 'codex', ownerId: f.owner.user.id, deviceId: 'local-mac', name: '旧Mac Codex', quotaGroup: 'gpt-subscription', state: 'enabled', health: 'ready', configVersion: 1, projectIds: ['todo-example'], createdAt: new Date().toISOString() };
      f.engine.store.put('agent_connection', old);
      const task = f.engine.createTask({ title: '旧文稿', goal: '保存历史', criteria: '历史不变', developer: 'codex', reviewer: 'hermes', kind: 'document' });
      const run = { id: randomUUID(), taskId: task.id, connectionId: old.id, state: 'succeeded', simulated: false, output: '旧真实历史原文', role: 'develop' };
      const version = { id: randomUUID(), taskId: task.id, runId: run.id, files: [{ path: 'document.md', content: '旧成果', hash: 'saved-hash' }], hash: 'saved-version-hash' };
      f.engine.store.put('run', run); f.engine.store.put('version', version);
      const before = JSON.stringify([old, task, run, version]);
      const native = { requestId: randomUUID(), role: 'develop' as const, connectionId: old.id, noteIds: [], feedback: '', useSkill: false, allowTests: false };
      expect(() => f.engine.preview(task.id, native)).toThrow('添加连接');
      expect(() => f.engine.start(task.id, native)).toThrow('Windows');
      await expect(f.engine.probe()).rejects.toThrow('真机验收');
      const connections = new Connections(f.engine, new Collab(f.engine, f.auth));
      await expect(connections.check(old.id, f.owner.user.id)).rejects.toThrow('Windows');
      expect(connections.list(f.owner.user.id).map(c => c.id)).toEqual([old.id]);
      expect(connections.list(f.owner.user.id, task.projectId)).toEqual([]);
      const setup = await f.app.inject({ url: '/api/connection-setup', headers: f.headers });
      expect(setup.json().connections[0]).toMatchObject({ id: old.id, status: 'verification_required', canCheck: false });
      for (const [method, url, payload] of [
        ['POST', '/api/agents/check', {}], ['POST', `/api/connections/${old.id}/check`, {}],
        ['POST', '/api/connection-setup/check', { id: old.id }],
        ['POST', '/api/agent-products/qoder-cn/check', {}], ['POST', '/api/agent-products/zcode/check', {}],
        ['POST', '/api/qoder-acceptance/prepare', {}], ['POST', '/api/zcode-acceptance/release', {}],
      ] as const) {
        const response = await f.app.inject({ method, url, headers: f.headers, payload }); expect(response.statusCode, `${url}: ${response.body}`).toBe(403);
      }
      expect(f.runtimeCalls).toEqual([]);
      expect(JSON.stringify([f.engine.store.get('agent_connection', old.id), f.engine.store.get('task', task.id), f.engine.store.get('run', run.id), f.engine.store.get('version', version.id)])).toBe(before);
      const api = { ...old, id: 'api-local', agent: 'model-api', name: '本人 API', quotaGroup: 'model-api:api-local', defaultModel: 'fixture-api', models: [{ id: 'fixture-api', name: '合成API模型' }] };
      f.engine.store.put('agent_connection', api);
      const spy = vi.spyOn(ApiConnections.prototype, 'check').mockImplementation(async c => c);
      try {
        const checked = await f.app.inject({ method: 'POST', url: '/api/connections/api-local/check', headers: f.headers, payload: {} });
        expect(checked.statusCode, checked.body).toBe(200); expect(spy).toHaveBeenCalledTimes(1);
      } finally { spy.mockRestore(); }
      const input = { ...native, requestId: randomUUID(), connectionId: api.id, model: 'fixture-api' };
      expect(f.engine.preview(task.id, input).agent).toBe('model-api');
      f.engine.start(task.id, input);
      const deadline = Date.now() + 5000;
      while (f.engine.active || f.engine.store.all<any>('run').some(r => r.connectionId === api.id && ['queued', 'running'].includes(r.state))) {
        if (Date.now() > deadline) throw Error('合成API任务未结束'); await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(f.engine.store.all<any>('run').find(r => r.connectionId === api.id).state).toBe('succeeded');
      expect(f.runtimeCalls).toEqual(['model-api']);
    } finally { await f.close(); }
  });

  it('Mac历史数据库换为Windows主机后不改写既有连接/成果/运行，也不附加Mac额度快照', async () => {
    const root = await mkdtemp(join(tmpdir(), 'relay-onboarding-history-'));
    const mac = new Engine(root, undefined, true, 'local', 'darwin', 'arm64');
    const auth = new Auth(mac.store), owner = auth.bootstrap(auth.prepareBootstrap()!, '历史主人', 'fixture-password-123');
    const codex = { ...mac.store.get<any>('agent_connection', 'agent-connection-codex'), health: 'ready', name: '旧Mac Codex' };
    const hermes = { ...mac.store.get<any>('agent_connection', 'agent-connection-hermes'), health: 'ready', name: '旧Mac Hermes' };
    const task = mac.createTask({ title: '历史任务', goal: '保留', criteria: '保持原文', developer: 'codex', reviewer: 'hermes', kind: 'document' });
    const run = { id: randomUUID(), taskId: task.id, connectionId: codex.id, state: 'succeeded', simulated: false, output: '保留真实原文', role: 'develop' };
    const version = { id: randomUUID(), taskId: task.id, runId: run.id, hash: 'old-hash', files: [{ path: 'document.md', content: '保留旧成果', hash: 'old-file-hash' }] };
    const snapshot = { id: 'local-owner:gpt-subscription', ownerId: owner.user.id, connectionId: codex.id, quotaGroup: codex.quotaGroup, source: 'Mac Codex official', plan: 'private-mac-plan', status: 'available', buckets: [{ remaining: 87 }], checkedAt: new Date().toISOString(), attemptedAt: new Date().toISOString(), stale: false };
    mac.store.put('agent_connection', codex); mac.store.put('agent_connection', hermes); mac.store.put('run', run); mac.store.put('version', version); mac.store.put('usage_snapshot', snapshot); mac.store.put('usage', { id: 'subscription', plan: 'private-mac-plan' });
    const before = JSON.stringify([codex, hermes, task, run, version, snapshot]); await mac.shutdown();
    const windows = new Engine(root, () => { throw Error('不得进入原生执行器'); }, true, 'local', 'win32', 'x64');
    const windowsAuth = new Auth(windows.store), collab = new Collab(windows, windowsAuth), reader = vi.fn(async () => { throw Error('不得读取Mac额度'); }), usage = new Usage(collab, reader);
    const app = await createApp(windows), login = windowsAuth.login('历史主人', 'fixture-password-123', '127.0.0.1');
    try {
      expect(windows.store.all('agent_connection')).toHaveLength(2);
      expect(usage.view(codex.id, owner.user.id)).toMatchObject({ snapshot: null, sharedWith: ['旧Mac Codex'], sharedSubscriptionDeclared: false });
      expect(await usage.refresh(codex.id, owner.user.id)).toMatchObject({ status: 'unknown', buckets: [] });
      expect(usage.view(codex.id, owner.user.id).snapshot?.plan).toBeUndefined(); expect(reader).not.toHaveBeenCalled();
      expect(JSON.stringify([windows.store.get('agent_connection', codex.id), windows.store.get('agent_connection', hermes.id), windows.store.get('task', task.id), windows.store.get('run', run.id), windows.store.get('version', version.id), windows.store.get('usage_snapshot', snapshot.id)])).toBe(before);
      const home = await app.inject({ url: '/api/home', headers: { host: '127.0.0.1:4317', cookie: `relay_session=${login.token}` } });
      expect(home.statusCode, home.body).toBe(200); expect(home.json().agents).toEqual([]); expect(home.json().usage.subscription).toBeNull(); expect(home.body).not.toContain('private-mac-plan');
    } finally { usage.close(); await app.close(); await windows.shutdown(); await rm(root, { recursive: true, force: true }); }
  });
});
