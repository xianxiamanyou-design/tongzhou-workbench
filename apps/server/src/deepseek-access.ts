import type { AgentConnection, Task, Role } from '../../../packages/contracts/src/index.js';
import type { Store } from './store.js';
import { assertRuntimeAcceptanceAccess, type RuntimeCandidateProbe } from './runtime-acceptance.js';
import { deepSeekModelSelectionSchema } from '../../worker/src/deepseek-selected-provider.js';

/** No permission is implied by installing DSH, passing MCP, or a ready label.
 * Initial native use is restricted to core-created owner acceptance samples. */
export function assertDeepSeekAccess(store: Store, c: AgentConnection, task: Task, requestId: string,
  role: Role, allowTests: boolean, simulated: boolean,
  selected: {model?: string; effort?: string; useSkill?: boolean; runtimeChecked: boolean}) {
  if(c.agent !== 'deepseek-harness') return;
  const config = deepSeekModelSelectionSchema.parse(c.deepseek);
  if(!selected.runtimeChecked || selected.model !== config.model || selected.effort || selected.useSkill ||
    c.deviceId !== 'local-mac' || c.deviceLocalConnectionId || task.kind !== 'document' || task.sessionBindingId ||
    !['develop','revise','review'].includes(role) || allowTests || c.defaultModel !== config.model ||
    c.health !== 'ready' || !/^[a-f0-9]{64}$/.test(c.verificationFingerprint ?? ''))
    throw Error('DSH仅允许准确模型的独立受控文稿，不支持此任务范围或未完成检查');
  const candidate = assertRuntimeAcceptanceAccess(store,c,task,requestId,{taskId:task.id,requestId,role,allowTests});
  if(candidate) {
    const probe = store.all<RuntimeCandidateProbe>('runtime_candidate_probe').filter(p=>
      p.connectionId===candidate.connectionId && p.releaseId===candidate.releaseId && !p.invalidatedAt).at(-1);
    if(!probe || probe.verificationFingerprint !== c.verificationFingerprint || !probe.models.some(m=>m.id===config.model))
      throw Error('DSH候选缺少本次独立检查，不能借用其他连接的通过记录');
    return;
  }
  if(simulated || !c.runtimeRef || !c.runtimeIdentity || c.releaseState !== 'ready' || c.realTaskVerified !== true)
    throw Error('DSH尚未通过准确原生任务验收，只允许所有者确认的私有验收样本');
  // RuntimeIntegration checks the immutable accepted release/evidence again at
  // preview, execution and tools. Never permit an unmanaged legacy fallback.
}
