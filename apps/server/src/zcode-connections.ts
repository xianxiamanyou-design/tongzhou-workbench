import type { AgentConnection,AgentProductStatus,ExecutionRequest } from '../../../packages/contracts/src/index.js';
import type { Connections } from './connections.js';
import { checkZCodeHost } from '../../worker/src/zcode-driver.js';
import { ZCODE_POLICY_VERSION } from '../../worker/src/zcode-policy.js';

/** Called under the existing global connection-check lock. An explicit owner
 * target must never fall back to the first connection of the same product. */
export async function checkZCodeConnection(connections:Connections, target?:{connectionId:string;actor:string}) {
  const engine=connections.engine;
  engine.assertNativeHost();
  if(engine.simulated) throw Error('模拟环境不能连接真实 Host');
  const local = (c:AgentConnection) => c.agent==='zcode' && c.ownerId==='local-owner' && c.deviceId==='local-mac' &&
    !c.deviceLocalConnectionId && !(c as AgentConnection & {runtimeAcceptanceId?:string}).runtimeAcceptanceId && !(c as any).removal;
  const select = ():AgentConnection|undefined => {
    if(target) {
      const c=connections.get(target.connectionId,target.actor);
      if(!local(c) || c.state!=='enabled') throw Error('原 ZCode 本机连接不匹配；未改用其他连接');
      return c;
    }
    const matches=engine.store.all<AgentConnection>('agent_connection').filter(local);
    if(matches.length>1) throw Error('有多个 ZCode 本机连接，请从准确的原连接执行检查');
    if(matches[0] && matches[0].state!=='enabled') throw Error('请先启用原 ZCode 连接，不会新建替代连接');
    if(!matches.length && engine.store.all<AgentConnection>('agent_connection').some(c=>c.id==='agent-connection-zcode'))
      throw Error('ZCode 默认连接标识已被其他身份占用；未覆盖或新建连接');
    return matches[0];
  };
  const prior=select(), before=JSON.stringify(prior);
  const result=await checkZCodeHost(engine.root);
  // Changes while the Host was checking belong to the user. Do not overwrite
  // them, change the selected account/model, or publish the old result as ready.
  if(JSON.stringify(select())!==before) throw Error('检查期间 ZCode 连接已变化；保留新设置，请重新检查');
  if(prior?.defaultModel && !result.models.some(m=>m.id===prior.defaultModel))
    throw Error('原选 ZCode 模型不在当前目录中；保留原选择，不自动换用其他模型');
  const model=prior?.defaultModel??result.info.model;
  if(!model || !result.models.some(m=>m.id===model)) throw Error('ZCode 未返回可用的当前模型；请检查登录或权益');
  const changed=prior?.verificationFingerprint!==result.fingerprint;
  const c:AgentConnection={id:prior?.id??'agent-connection-zcode',agent:'zcode',ownerId:'local-owner',
    quotaGroup:'zcode-start-plan',createdAt:new Date().toISOString(),name:'我的 Mac ZCode',deviceId:'local-mac',state:'enabled',projectIds:[],...prior,
    productId:'zcode',executionKind:'native-agent',info:result.info,health:'ready',checkedAt:result.info.checkedAt,
    verificationFingerprint:result.fingerprint,releaseState:changed?'verification_only':prior?.releaseState??'verification_only',
    realTaskVerified:changed?false:prior?.realTaskVerified??false,configVersion:(prior?.configVersion??0)+(changed?1:0),
    defaultModel:model,models:result.models,modelSource:result.modelSource};
  const report:AgentProductStatus={id:'zcode',name:'ZCode',installed:true,version:result.info.version,
    binaryFingerprint:result.fingerprint,adapterVersion:'managed-host-v1',toolPolicyVersion:ZCODE_POLICY_VERSION,
    protocolChecked:true,authenticated:true,modelCatalogChecked:true,models:result.models.map(m=>m.id),modelOptions:result.models,
    sessionModel:result.info.model,checkedAt:result.info.checkedAt,executable:c.releaseState==='ready',realTaskVerified:c.realTaskVerified??false,
    isolation:{requested:['独立空工作区','关闭原生工具与扩展','仅受控文件桥','不续接会话'],runtime:'verified',
      detail:'已登记的受控 Host 部署与空会话检查；不是操作系统沙箱，正式任务单独验收。',
      evidence:{kind:'local-host-deployment',digest:result.fingerprint,checkedAt:result.info.checkedAt!}},
    detail:result.info.detail,nextStep:c.releaseState==='ready'?'可以设置昵称与项目授权。':'逐次完成以下正式验收；不复用实验运行作为正式成果。'};
  engine.store.transaction(()=>{
    engine.store.put('agent_connection',c);engine.store.put('product_inspection',report);
    if(changed) for(const r of engine.store.all<ExecutionRequest>('execution_request'))
      if(r.connectionId===c.id&&r.state==='pending') engine.store.put('execution_request',{...r,state:'expired',closeReason:'ZCode 配置已变化，请重新预览'});
  });
  return {report,connection:c};
}
