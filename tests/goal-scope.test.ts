import {expect,it} from 'vitest';
import {goalFormScope,goalFormSettings,goalRecoveryOptions,goalLimitUpdate} from '../apps/web/src/goal-scope.js';
import {connectionStatus} from '../packages/contracts/src/connection-management.js';
import type {AgentConnection,WorkGoal} from '../packages/contracts/src/index.js';

const now=Date.parse('2026-10-20T00:00:00Z');
function connection(id:string,deviceId='local-mac',minutes=6):AgentConnection {
  return {id,agent:'codex',ownerId:'owner',quotaGroup:'test',createdAt:new Date(now).toISOString(),
    deviceId,state:'enabled',health:'ready',defaultModel:'synthetic',
    ...(deviceId!=='local-mac'?{deviceExecutionScope:{kind:'document' as const,model:'synthetic',effort:'low' as const,
      expiresAt:new Date(now+3600000).toISOString(),
      goalPolicy:{protocolVersion:3 as const,maxSteps:2 as const,maxMinutes:minutes,maxStepDurationMs:150000}}}:{})};
}
const choice=(id:string):Parameters<typeof goalFormScope>[1]=>({connectionId:id,model:'synthetic'});
const original={steps:3,minutes:30,withReviewer:false,tests:true,revise:true};
const scope=(connections:AgentConnection[],developer=choice('a'),reviewer=choice('b'))=>goalFormScope(connections,developer,reviewer,'document',now);

it('keeps host limits and options unchanged',()=>{
  const view=scope([connection('a'),connection('b')]);
  expect(view).toEqual({device:false,maxMinutes:30,blockers:[]});
  expect(goalFormSettings(view,original)).toBe(original);
});
it('ignores an unselected stale device reviewer for host work, but requires review for device work',()=>{
  expect(goalFormScope([connection('a'),connection('b','device')],choice('a'),choice('b'),'document',now,false).device).toBe(false);
  const device=goalFormScope([connection('a','device'),connection('b')],choice('a'),choice('b'),'document',now,false);
  expect(device.device).toBe(true);expect(device.blockers.join(' ')).toContain('同一台设备');
});
it('uses the public member projection and narrows the default form without changing choices',()=>{
  const connections=[connection('a','device',8),connection('b','device',6)],before=structuredClone(connections);
  const developer=choice('a'),reviewer=choice('b'),view=scope(connections,developer,reviewer);
  expect(view).toEqual({device:true,maxMinutes:6,blockers:[]});
  expect(goalFormSettings(view,original)).toEqual({steps:2,minutes:6,withReviewer:true,tests:false,revise:false});
  expect(goalFormSettings(view,{...original,minutes:3}).minutes).toBe(3);
  expect(connections).toEqual(before);expect(developer).toEqual(choice('a'));expect(reviewer).toEqual(choice('b'));
  expect(original).toEqual({steps:3,minutes:30,withReviewer:false,tests:true,revise:true});
});
it('does not treat a known device without a grant as a host',()=>{
  const a=connection('a','device');delete a.deviceExecutionScope;
  const view=scope([a,connection('b','device')]);
  expect(view.device).toBe(true);expect(view.blockers.join(' ')).toContain('许可缺失或已过期');
});
it('requires both device selections without substituting another connection',()=>{
  const view=scope([connection('a','device')],choice('a'),choice(''));
  expect(view.blockers.join(' ')).toContain('请选择开发 AI 和审阅 AI');
});
it.each(['local-mac','another-device'])('rejects a reviewer on %s before creating a request',deviceId=>{
  expect(scope([connection('a','device'),connection('b',deviceId)]).blockers.join(' ')).toContain('同一台设备');
});
it('requires an explicit two-step opt-in on each connection',()=>{
  const a=connection('a','device');delete a.deviceExecutionScope!.goalPolicy;
  expect(scope([a,connection('b','device')]).blockers.join(' ')).toContain('只有逐次确认许可');
});
it('reports expiration in a stale page and unready connection separately',()=>{
  const a=connection('a','device');a.deviceExecutionScope!.expiresAt=new Date(now).toISOString();
  const b=connection('b','device');b.health='unchecked';
  const problems=scope([a,b]).blockers.join(' ');
  expect(problems).toContain('已过期');expect(problems).toContain('未通过检查');
});
it('does not silently replace a selected model or reasoning setting',()=>{
  const connections=[connection('a','device'),connection('b','device')];
  expect(scope(connections,{...choice('a'),model:'other'}).blockers.join(' ')).toContain('模型或思考强度');
  expect(scope(connections,{...choice('a'),effort:'high'}).blockers.join(' ')).toContain('模型或思考强度');
  expect(scope(connections,{...choice('a'),effort:'low'}).blockers).toEqual([]);
});
it('does not present device Goal support for code tasks',()=>{
  expect(goalFormScope([connection('a','device'),connection('b','device')],choice('a'),choice('b'),'code',now).blockers.join(' ')).toContain('只支持文稿');
});
it('keeps host recovery controls but prevents unsupported device retry and extension',()=>{
  const host={developer:{},reviewer:{}} as WorkGoal;
  expect(goalRecoveryOptions(host)).toEqual({retry:true,extend:true});
  const device={...host,developer:{deviceScope:{protocolVersion:3,deviceId:'device',approvalId:'private'}}} as WorkGoal;
  expect(goalRecoveryOptions(device)).toEqual({retry:false,extend:true});
  expect(goalRecoveryOptions({...device,startedAt:new Date(now).toISOString()})).toEqual({retry:false,extend:false});
});
it('narrows an unstarted saved device Goal limit update by its own assignments',()=>{
  const connections=[connection('saved-dev','device',8),connection('saved-review','device',5),connection('unrelated','other-device',30)];
  const goal={developer:choice('saved-dev'),reviewer:choice('saved-review'),maxSteps:2,maxMinutes:4} as WorkGoal;
  const update=goalLimitUpdate(goal,connections,original,'document',now);
  expect(update.values).toEqual({steps:2,minutes:5,withReviewer:true,tests:false,revise:false});
  expect(update.blocked).toBe(false);
  expect(goalLimitUpdate({...goal,maxMinutes:6},connections,original,'document',now).blocked).toBe(true);
  expect(goalLimitUpdate(goal,connections.filter(c=>c.id!=='saved-review'),original,'document',now).blocked).toBe(true);
});
it('keeps a saved device Goal blocked when both projected connections disappear or change device',()=>{
  const assignment=(id:string)=>({...choice(id),deviceScope:{protocolVersion:3 as const,deviceId:'device',approvalId:'private'}});
  const goal={developer:assignment('a'),reviewer:assignment('b'),maxSteps:2,maxMinutes:4} as WorkGoal;
  for(const connections of [[],[connection('a'),connection('b')]]){
    const update=goalLimitUpdate(goal,connections,original,'document',now);
    expect(update.scope.device).toBe(true);expect(update.values.steps).toBe(2);
    expect(update.blocked).toBe(true);expect(update.scope.blockers.join(' ')).toContain('恢复原连接及项目许可');
  }
});
it('describes a projected Goal opt-in without claiming a completed real task',()=>{
  const c=connection('a','device');c.deviceExecutionScope!.expiresAt=new Date(Date.now()+3600000).toISOString();
  expect(connectionStatus(c).label).toContain('两步接力许可');
  expect(connectionStatus(c).label).toContain('真实验收');
  delete c.deviceExecutionScope!.goalPolicy;
  expect(connectionStatus(c).label).toContain('不支持默认聊天、Plan 或 Goal');
});
