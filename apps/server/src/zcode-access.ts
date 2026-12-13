import type { AgentConnection,AgentProductStatus,Task,QoderAcceptance } from '../../../packages/contracts/src/index.js';
import type { Store } from './store.js';
import { ZCODE_POLICY_VERSION } from '../../worker/src/zcode-policy.js';
import { assertRuntimeAcceptanceAccess, type RuntimeCandidateProbe } from './runtime-acceptance.js';

export function zcodeSafetyReady(r:AgentProductStatus|undefined,simulated:boolean) {
  return Boolean(r?.id==='zcode' && r.installed && r.authenticated===true && r.protocolChecked &&
    r.modelCatalogChecked && r.isolation?.runtime==='verified' && Boolean(r.simulated)===simulated &&
    r.toolPolicyVersion===ZCODE_POLICY_VERSION && r.adapterVersion==='managed-host-v1' &&
    /^[a-f0-9]{64}$/.test(r.binaryFingerprint??'') && (simulated ||
    (r.isolation.evidence?.kind==='local-host-deployment' && r.isolation.evidence.digest===r.binaryFingerprint)));
}
export function assertZCodeAccess(store:Store,c:AgentConnection,task:Task,requestId:string,simulated:boolean) {
  if(c.agent!=='zcode') return;
  const candidate=assertRuntimeAcceptanceAccess(store,c,task,requestId);
  if(candidate) {
    const probe=store.all<RuntimeCandidateProbe>('runtime_candidate_probe').filter(p=>
      p.connectionId===candidate.connectionId&&p.releaseId===candidate.releaseId&&!p.invalidatedAt).at(-1);
    if(!zcodeSafetyReady(probe?.report,simulated)||c.health!=='ready'||
      probe?.verificationFingerprint!==c.verificationFingerprint||probe?.report?.binaryFingerprint!==c.verificationFingerprint)
      throw Error('ZCode 候选独立权限证据缺失或过期；正式接入记录不能代替');
    return;
  }
  const report=store.all<AgentProductStatus>('product_inspection').find(r=>r.id==='zcode');
  if(!zcodeSafetyReady(report,simulated)||c.health!=='ready'||c.verificationFingerprint!==report?.binaryFingerprint)
    throw Error('ZCode 权限或配置证据过期，请重新检查');
  if(task.sessionBindingId) throw Error('ZCode 暂不支持会话续接');
  if(c.releaseState==='ready') return;
  const project=store.get<any>('project',task.projectId);
  const suite=store.all<QoderAcceptance>('zcode_acceptance').find(s=>s.connectionId===c.id && s.fingerprint===c.verificationFingerprint &&
    s.ownerId===c.ownerId && s.projectId===task.projectId && Object.values(s.steps).some(v=>v?.taskId===task.id && v.clientRequestId===requestId));
  if(!suite||!task.validationStep||project.visibility!=='private'||project.ownerId!==c.ownerId||task.ownerId!==c.ownerId)
    throw Error('ZCode 尚未通过正式验收；只允许服务器登记的私有样本');
}
