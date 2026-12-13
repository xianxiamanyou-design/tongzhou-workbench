import type { AgentConnection, ReasoningEffort, Task, WorkGoal } from '../../../packages/contracts/src/index.js';

type Choice = {connectionId:string;model:string;effort?:ReasoningEffort};
export type GoalFormScope = {device:boolean;maxMinutes:number;blockers:string[]};
const deviceConnection = (c:AgentConnection|undefined) => Boolean(c && (c.deviceLocalConnectionId || c.deviceExecutionScope || (c.deviceId && c.deviceId !== 'local-mac')));

/** Presentation only: use the same public permission summary for owners and
 * collaborators. The server still rechecks the actual local approval. */
export function goalFormScope(connections:AgentConnection[],developer:Choice,reviewer:Choice,kind:Task['kind']|undefined,now=Date.now(),withReviewer=true):GoalFormScope {
  const choices=[developer,reviewer],selected=choices.map(choice=>connections.find(c=>c.id===choice.connectionId));
  const device=deviceConnection(selected[0])||(withReviewer&&deviceConnection(selected[1])),blockers:string[]=[];
  if(!device)return {device:false,maxMinutes:30,blockers};
  if(kind!=='document')blockers.push('设备两步接力只支持文稿任务；请选择或新建文稿任务。');
  if(!selected[0]||!selected[1])blockers.push('请选择开发 AI 和审阅 AI；设备接力必须包含只读审阅。');
  if(selected.every(Boolean)&&(!selected.every(deviceConnection)||selected[0]!.deviceId!==selected[1]!.deviceId))
    blockers.push('开发和审阅必须选择同一台设备上的连接；请本人重新选择，不会自动更换 Agent 或模型。');
  const limits:number[]=[];
  selected.forEach((c,index)=>{
    if(!c||!deviceConnection(c))return;
    const label=index===0?'开发 AI':'审阅 AI',scope=c.deviceExecutionScope,policy=scope?.goalPolicy;
    if(c.state!=='enabled'||c.health!=='ready')blockers.push(`${label}当前未通过检查或已停用；请在“我的 AI”查看原因，并在所属设备检查。`);
    if(!scope||!(Date.parse(scope.expiresAt)>now)){
      blockers.push(`${label}的设备许可缺失或已过期；请所有者在所属设备重新 check、authorize，并选择“两步接力”。`);
      return;
    }
    if(!policy||policy.protocolVersion!==3||policy.maxSteps!==2||!Number.isInteger(policy.maxMinutes)||policy.maxMinutes<1||policy.maxMinutes>30){
      blockers.push(`${label}只有逐次确认许可；请所有者在所属设备重新 check、authorize，并明确选择“两步接力”。`);
      return;
    }
    limits.push(policy.maxMinutes);
    if(choices[index].model!==scope.model||(choices[index].effort!==undefined&&choices[index].effort!==scope.effort))
      blockers.push(`${label}的模型或思考强度与设备许可不一致；请重新选择已许可设置，或由所有者在所属设备重新授权。`);
  });
  return {device:true,maxMinutes:limits.length?Math.min(...limits):30,blockers};
}

export type GoalFormSettings = {steps:number;minutes:number;withReviewer:boolean;tests:boolean;revise:boolean};
/** Change only the supported shape/limits; never substitute a connection/model. */
export function goalFormSettings(scope:GoalFormScope,settings:GoalFormSettings) {
  return scope.device
    ?{...settings,steps:2,minutes:Math.min(settings.minutes,scope.maxMinutes),withReviewer:true,tests:false,revise:false}
    :settings;
}

export function goalRecoveryOptions(goal:WorkGoal) {
  const device=Boolean(goal.developer.deviceScope||goal.reviewer?.deviceScope);
  return {retry:!device,extend:!device||!goal.startedAt};
}

/** Limit updates use the saved assignments, never the form's newly selected AI. */
export function goalLimitUpdate(goal:WorkGoal,connections:AgentConnection[],settings:GoalFormSettings,kind:Task['kind']|undefined,now=Date.now()) {
  let scope=goalFormScope(connections,goal.developer,goal.reviewer??{connectionId:'',model:''},kind,now,Boolean(goal.reviewer));
  if(goal.developer.deviceScope||goal.reviewer?.deviceScope){
    const unavailable=[goal.developer,goal.reviewer].some(assignment=>{
      const current=assignment&&connections.find(c=>c.id===assignment.connectionId);
      return !current||!assignment?.deviceScope||assignment.deviceScope.deviceId!==current.deviceId;
    });
    scope={...scope,device:true,...(unavailable?{blockers:[...scope.blockers,'此目标原有设备连接已不可用或所属设备改变；请在“我的 AI”恢复原连接及项目许可，再核对，不能改用其他连接。']}:{} )};
  }
  const values=goalFormSettings(scope,settings);
  const blocked=scope.blockers.length>0||!Number.isInteger(values.minutes)||!Number.isInteger(values.steps)||
    values.minutes<goal.maxMinutes||values.minutes>scope.maxMinutes||values.steps<goal.maxSteps;
  return {scope,values,blocked};
}
