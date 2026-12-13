import { createHash } from 'node:crypto';
import type { AgentConnection, ExecutionRequest, Run } from '../../../packages/contracts/src/index.js';
import { deepSeekConnectionInput, deepSeekAccountConnectionInput, type DeepSeekAccountConnectionInput, type DeepSeekConnectionInput, type DeepSeekConnectionReceipt } from '../../../packages/contracts/src/deepseek-connections.js';
import { saveApiSecret, discardUncommittedApiSecret } from '../../worker/src/api-secrets.js';
import { DEEPSEEK_QUOTA_GROUP } from '../../worker/src/deepseek-driver.js';
import type { Connections } from './connections.js';
import { id, now } from './store.js';

const active = new Set(['queued', 'running', 'waiting_approval', 'stopping', 'unknown']);
const conflict = (message: string) => Object.assign(Error(message), {statusCode: 409});
export type PreparedDeepSeekAccount = {credentialId:string; accountId:string; connectionId:string; commit:()=>void};

/** Saves explicit platform-owned config only. No inspection, account discovery,
 * model call or global DSH configuration change is performed here. */
export class DeepSeekConnections {
  private saving = new Set<string>();
  constructor(public connections: Connections, private secrets = {
    save: saveApiSecret, discard: discardUncommittedApiSecret,
  }) {}

  private current(actor: string, target?: string, provider = 'deepseek-official') {
    if (!target) return undefined;
    const c = this.connections.get(target, actor);
    if (c.agent !== 'deepseek-harness' || c.deviceId !== 'local-mac' || c.deviceLocalConnectionId ||
      (c as AgentConnection & {runtimeAcceptanceId?: string}).runtimeAcceptanceId)
      throw Error('此入口只管理本机的普通 DSH 连接，不修改候选或其他设备');
    if (c.deepseek && c.deepseek.provider !== provider)
      throw Error('此连接已有账号来源；不能自动换成 API Key 计费或其他账号来源，原连接保留');
    if (c.state === 'archived') throw Error('归档连接只读，请在原连接恢复后再修改');
    return c;
  }

  private idle(target?: string) {
    const store = this.connections.engine.store;
    const candidates = new Set(store.all<{connectionId:string;candidateConnectionId:string}>('runtime_acceptance')
      .filter(a => a.connectionId === target).map(a => a.candidateConnectionId));
    if (this.connections.checking || store.all<Run>('run').some(r =>
      (!!target && (r.connectionId === target || candidates.has(r.connectionId ?? ''))) && active.has(r.state)))
      throw conflict('此连接有检查、在途或状态待核实任务，请先核实原任务，未保存新设置');
  }

  validate(actor:string, target:string|undefined, d:{expectedConfigVersion?:number;expectedRevision?:number}, provider='deepseek-official') {
    const engine = this.connections.engine;
    if (engine.serviceMode !== 'local' || engine.hostPlatform !== 'darwin' || engine.hostArch !== 'arm64')
      throw Object.assign(Error('DSH 原生配置候选仅在 Apple 芯片 Mac 的本机服务开放；云端和其他系统不能借用此入口'), {statusCode: 403});
    const before = this.current(actor,target,provider);
    if (!target && engine.store.all<AgentConnection & {runtimeAcceptanceId?:string}>('agent_connection').some(c =>
      c.ownerId === actor && c.agent === 'deepseek-harness' && c.deviceId === 'local-mac' && !c.runtimeAcceptanceId))
      throw conflict('已有本机 DSH 连接，请先回到原连接核对或修复，不重复创建身份');
    if (target && (d.expectedConfigVersion !== (before?.configVersion ?? 0) || d.expectedRevision !== (before?.deepseekRevision ?? 0)))
      throw conflict('连接已改变，请重新打开原连接，未覆盖新设置');
    if (!target && (d.expectedConfigVersion !== undefined || d.expectedRevision !== undefined)) throw Error('新连接不能携带旧连接版本');
    this.idle(target);
    return before;
  }

  async save(actor:string, raw:unknown, target?:string) {
    return this.saveValidated(actor,deepSeekConnectionInput.parse(raw),target);
  }

  async saveAccount(actor:string, raw:unknown, target:string|undefined, resolve:()=>PreparedDeepSeekAccount) {
    return this.saveValidated(actor,deepSeekAccountConnectionInput.parse(raw),target,resolve);
  }

  private async saveValidated(actor:string, d:DeepSeekConnectionInput|DeepSeekAccountConnectionInput, target?:string,
    resolveAccount?:()=>PreparedDeepSeekAccount):Promise<AgentConnection> {
    const engine = this.connections.engine;
    if (engine.serviceMode !== 'local' || engine.hostPlatform !== 'darwin' || engine.hostArch !== 'arm64')
      throw Object.assign(Error('DSH 原生配置候选仅在 Apple 芯片 Mac 的本机服务开放'),{statusCode:403});
    const receiptId = `dsh-config:${actor}:${d.clientRequestId}`;
    // A digest detects changed retries without persisting the supplied credential.
    const inputDigest = createHash('sha256').update(JSON.stringify({target, ...d})).digest('hex');
    const receipt = engine.store.all<DeepSeekConnectionReceipt>('deepseek_config_receipt').find(r => r.id === receiptId);
    if (receipt) {
      if (receipt.ownerId !== actor || receipt.target !== target || receipt.inputDigest !== inputDigest)
        throw conflict('同一次保存的内容已改变，请重新打开原连接后保存');
      return this.connections.get(receipt.connectionId, actor);
    }
    const before = this.validate(actor,target,d,d.provider);
    if (d.provider === 'deepseek-official' && !d.apiKey && !before?.deepseek) throw Error('此方式需要本人明确提供官方 API Key；不会读取桌面账号');
    if (this.saving.has(actor)) throw conflict('正在保存此账号的 DSH 配置，请等待原结果');
    this.idle(target);
    this.saving.add(actor);
    let pendingSecret: string | undefined, committed = false;
    try {
      if (d.provider === 'deepseek-official' && d.apiKey) pendingSecret = await this.secrets.save(engine.root, d.apiKey);
      const account = d.provider === 'deepseek-account' ? resolveAccount?.() : undefined;
      if (d.provider === 'deepseek-account' && !account) throw Error('缺少独立账号授权，请回到原连接核对');
      const latest = this.current(actor, target, d.provider);
      if (JSON.stringify(before) !== JSON.stringify(latest))
        throw conflict('连接在保存期间已改变，保留新设置；请重新打开原连接');
      this.validate(actor,target,d,d.provider);
      this.idle(target);
      const deepseek = {provider:d.provider, model:d.model, credentialId:account?.credentialId ?? pendingSecret ?? before!.deepseek!.credentialId,
        thinking:d.thinking, reasoningEffort:d.reasoningEffort, maxOutputTokens:d.maxOutputTokens, streamIdleTimeoutMs:d.streamIdleTimeoutMs};
      const changed = JSON.stringify(deepseek) !== JSON.stringify(before?.deepseek);
      const c: AgentConnection = {...before,
        id:before?.id ?? account?.connectionId ?? id(), ownerId:actor, agent:'deepseek-harness', productId:'deepseek-harness',
        executionKind:'native-agent', deviceId:'local-mac', createdAt:before?.createdAt ?? now(),
        name:d.name, state:before?.state ?? 'enabled', quotaGroup:DEEPSEEK_QUOTA_GROUP,
        projectIds:before?.projectIds ?? [], deepseek, defaultModel:d.model,
        ...(account ? {deepseekAccount:{accountId:account.accountId,connectionId:account.connectionId}} : {}),
        configVersion:(before?.configVersion ?? 0) + (changed ? 1 : 0), deepseekRevision:(before?.deepseekRevision ?? 0) + 1,
        health:changed ? 'unchecked' : before!.health,
        ...(changed ? {models:[{id:d.model,name:d.model}], modelSource:'本人选定的模型；尚未验证账号、完整目录或任务',
          checkedAt:undefined, info:undefined, verificationFingerprint:undefined, capabilityReport:undefined,
          realTaskVerified:false, releaseState:'verification_only' as const,
          recheckReason:undefined, nativeContinuity:undefined} : {}),
      };
      engine.store.transaction(() => {
        account?.commit();
        engine.store.put('agent_connection', c);
        engine.store.put<DeepSeekConnectionReceipt>('deepseek_config_receipt', {
          id:receiptId,ownerId:actor,connectionId:c.id,target,inputDigest,createdAt:now(),
        });
        if (changed) {
          const affected = new Set([c.id,...engine.store.all<{connectionId:string;candidateConnectionId:string}>('runtime_acceptance')
            .filter(s => s.connectionId === c.id).map(s => s.candidateConnectionId)]);
          for (const r of engine.store.all<ExecutionRequest>('execution_request'))
            if (r.connectionId && affected.has(r.connectionId) && r.state === 'pending')
              engine.store.put('execution_request', {...r,state:'expired',closeReason:'DSH 的准确配置已改变，请重新检查和预览'});
          for (const probe of engine.store.all<{id:string;connectionId:string;invalidatedAt?:string}>('runtime_candidate_probe'))
            if (probe.connectionId === c.id && !probe.invalidatedAt)
              engine.store.put('runtime_candidate_probe',{...probe,invalidatedAt:now()});
          for (const suite of engine.store.all<{id:string;connectionId:string;candidateConnectionId:string;state:string}>('runtime_acceptance'))
            if (suite.connectionId === c.id && suite.state === 'active') {
              engine.store.put('runtime_acceptance',{...suite,state:'closed'});
              const alias = engine.store.get<AgentConnection>('agent_connection',suite.candidateConnectionId);
              engine.store.put('agent_connection',{...alias,state:'disabled',health:'unchecked',deviceGrant:undefined});
            }
        }
      });
      committed = true;
      if (changed) engine.bus.emit('authorization-changed');
      return c;
    } finally {
      try {
        if (pendingSecret && !committed) await this.secrets.discard(engine.root, pendingSecret);
      } finally { this.saving.delete(actor); }
    }
  }
}
