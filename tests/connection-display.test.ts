import { describe, expect, it } from 'vitest';
import { connectionDisplay } from '../apps/web/src/connection-display.js';
import type { AgentConnection } from '../packages/contracts/src/index.js';
import { ZCodeProviderNotReadyError } from '../apps/worker/src/zcode-host-errors.js';
const ready: AgentConnection = { id: 'connection', agent: 'qoder-cn', ownerId: 'owner', quotaGroup: 'q', createdAt: '2026-10-11T00:00:00Z', state: 'enabled', health: 'ready', defaultModel: 'm', models: [{ id: 'm', name: 'Model' }], releaseState: 'ready', realTaskVerified: true };
describe('connection explanations', () => {
  it('distinguishes a retained check from daily task acceptance for both restricted adapters', () => {
    for (const agent of ['qoder-cn', 'zcode'] as const) {
      expect(connectionDisplay({ ...ready, agent, releaseState: 'verification_only' })).toMatchObject({ tone: 'unchecked', label: '接入检查通过，日常任务待验证' });
      expect(connectionDisplay({ ...ready, agent }).label).toBe('可日常使用');
    }
  });
  it('does not describe runtime replacement or an unknown check as an account logout', () => {
    const result = connectionDisplay({ ...ready, health: 'unchecked', recheckReason: { code: 'runtime-changed', detail: '程序文件已改变。', checkedAt: ready.createdAt } });
    expect(result.label).toBe('Agent 程序已更新，待检查');
    expect(result.detail).toContain('无需删除后重新添加');
    expect(connectionDisplay({ ...ready, health: 'unchecked', realTaskVerified: false }).label).toBe('连接保留，等待检查');
  });
  it('does not turn stale acceptance into availability when the connection is disabled or lacks a model', () => {
    expect(connectionDisplay({ ...ready, state: 'disabled' }).tone).toBe('unavailable');
    expect(connectionDisplay({ ...ready, defaultModel: undefined }).tone).toBe('unavailable');
  });
  it('retains the exact no-model reason without hiding a newer identity change or granting readiness',()=>{
    const c:AgentConnection={...ready,agent:'zcode',health:'unavailable',info:{id:'zcode',name:'ZCode',version:'旧信息',
      provider:'未核对',model:'m',quotaGroup:'q',available:false,protocol:false,detail:new ZCodeProviderNotReadyError().message,
      checkedAt:'2026-10-14T01:00:00Z',capabilities:{tools:false,cancel:false,reconcile:false}}};
    expect(connectionDisplay(c)).toMatchObject({tone:'unavailable',label:'ZCode 当前没有可用模型'});
    expect(connectionDisplay({...c,state:'disabled'}).label).not.toBe('ZCode 当前没有可用模型');
    expect(connectionDisplay({...c,health:'ready'}).label).not.toBe('ZCode 当前没有可用模型');
    expect(connectionDisplay({...c,recheckReason:{code:'policy-changed',detail:'规则变化',checkedAt:'2026-10-14T02:00:00Z'}}).label).toBe('执行权限规则已变化，待检查');
    const after=connectionDisplay({...c,recheckReason:{code:'policy-changed',detail:'规则变化',checkedAt:'2026-10-14T00:00:00Z'}});
    expect(after.label).toBe('ZCode 当前没有可用模型');expect(after.detail).toContain('旧许可不会自动恢复');
  });
});
