import type {AgentConnection,GoalAssignment,Run,Task,WorkGoal} from '../../../packages/contracts/src/index.js';
import {deviceGoalPolicySchema} from '../../../packages/contracts/src/device-connection.js';
import {deviceTaskGoalSchema} from '../../../packages/contracts/src/device-task.js';
import {continuationSnapshotSchema} from '../../../packages/contracts/src/continuity.js';
import type {Store} from './store.js';
import {assertDeviceDocumentAccess} from './device-access.js';
import {continuationHash} from './continuity.js';

/** An older single-task grant is never a grant to continue a Goal. */
export function assertDeviceGoalConnection(connection:AgentConnection,task:Task,assignment?:GoalAssignment) {
  if(connection.deviceId==='local-mac'){
    if(assignment?.deviceScope)throw Error('已固定的设备身份不能切换为服务器本机执行');
    return;
  }
  if(connection.deviceInspection?.goalProtocolVersion!==3||!connection.deviceGrant?.goalPolicy)
    throw Error('此设备尚未开放持续 Goal 接力，请先在设备端明确允许两步接力；现有逐次确认的文稿许可仍保留');
  const policy=deviceGoalPolicySchema.parse(connection.deviceGrant.goalPolicy);
  assertDeviceDocumentAccess(connection,task,assignment?.model,assignment?.effort);
  if(assignment&&(!assignment.deviceScope||assignment.deviceScope.protocolVersion!==3||
    assignment.deviceScope.deviceId!==connection.deviceId||assignment.deviceScope.approvalId!==connection.deviceGrant.approvalId))
    throw Error('设备接力许可已变化，请保留历史目标并重新确认准确范围');
  return policy;
}

/** The first device Goal is deliberately one device, two independent sessions:
 * develop an exact artifact, then review that artifact without write access. */
export function assertDeviceGoalConfiguration(store:Store,g:WorkGoal,task:Task) {
  const choices=[g.developer,...(g.reviewer?[g.reviewer]:[])];
  const connections=choices.map(a=>store.get<AgentConnection>('agent_connection',a.connectionId));
  if(connections.every(c=>c.deviceId==='local-mac')){
    for(let i=0;i<connections.length;i++)assertDeviceGoalConnection(connections[i],task,choices[i]);
    return;
  }
  if(g.continuityVersion!==1||task.kind!=='document'||task.sessionBindingId||g.allowTests||g.allowRevision||
    g.maxSteps!==2||!g.reviewer||connections.some(c=>c.deviceId==='local-mac'||c.deviceId!==connections[0].deviceId))
    throw Error('设备 Goal 首轮仅支持同一设备的文稿整理、准确新版本只读审阅两步；不包含自动修订或测试');
  for(let i=0;i<connections.length;i++){
    const policy=assertDeviceGoalConnection(connections[i],task,choices[i])!;
    if(g.maxMinutes>policy.maxMinutes)throw Error('目标时限超过设备所有者允许的接力范围');
  }
}

/** Derive the packet from persisted scheduler and continuation records, never
 * from caller-supplied goal metadata. Every lease/tool check repeats this. */
export function deviceGoalPacket(store:Store,run:Run) {
  if(!run.goalId)return;
  const g=store.get<WorkGoal>('work_goal',run.goalId),task=store.get<Task>('task',run.taskId);
  assertDeviceGoalConfiguration(store,g,task);
  const step=g.runIds.indexOf(run.id)+1;
  const assignment=step===1?g.developer:g.reviewer;
  if(!assignment||![1,2].includes(step)||g.runIds.at(-1)!==run.id||g.taskId!==run.taskId||
    !['running','paused'].includes(g.state)||run.role!==(step===1?'develop':'review')||
    run.connectionId!==assignment.connectionId||run.confirmedById!==assignment.ownerId||run.requestedById!==g.ownerId||
    run.requestedModel!==assignment.model||run.requestedEffort!==assignment.effort||
    run.delegationGrantId||!run.continuationId||!g.continuationIds?.includes(run.continuationId))
    throw Error('设备接力步骤与当前目标、操作者或准确交接不一致');
  const snapshot=continuationSnapshotSchema.parse(store.get('continuation_snapshot',run.continuationId));
  const {hash:fixedHash,...body}=snapshot;
  if(fixedHash!==continuationHash(body)||snapshot.goalId!==g.id||snapshot.taskId!==task.id||
    snapshot.version?.id!==run.inputVersionId)
    throw Error('设备接力的固定交接版本或摘要已变化');
  return deviceTaskGoalSchema.parse({
    id:g.id,scopeHash:g.scopeHash,step,maxSteps:g.maxSteps,maxMinutes:g.maxMinutes,
    startedAt:g.startedAt,deadline:g.deadline,continuationId:snapshot.id,continuationHash:fixedHash,
  });
}
