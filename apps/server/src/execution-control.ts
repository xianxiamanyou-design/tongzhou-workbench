import { createHash, randomUUID } from 'node:crypto';
import { delegationInputSchema, type ExecutionControl, type ExecutionDelegation } from '../../../packages/contracts/src/execution-control.js';
import type { AgentConnection, ExecutionRequest, Membership, Project, Run, Task } from '../../../packages/contracts/src/index.js';
import type { Collab } from './collab.js';
import { canWriteWork } from './work-access.js';

const conflict = (text: string) => Object.assign(Error(text), {statusCode: 409});
const denied = () => Object.assign(Error('没有此项接管权限'), {statusCode: 403});
const active = new Set(['queued','running','waiting_approval','stopping','unknown']);
const fingerprint = (c: AgentConnection) => createHash('sha256').update(JSON.stringify({
  runtimeRef:c.runtimeRef, runtimeIdentity:c.runtimeIdentity, configVersion:c.configVersion,
  deviceId:c.deviceId, ownerId:c.ownerId, model:c.defaultModel,
})).digest('hex');

/** A separate, finite owner grant. Never substitutes the owner's identity for
 * the actual caller, and never grants membership, directory writes or login. */
export class ExecutionControls {
  constructor(private collab: Collab, private clock = Date.now) {}
  private get store() { return this.collab.store; }
  private at() { return new Date(this.clock()).toISOString(); }
  control(projectId: string, actor: string): ExecutionControl {
    const p = this.collab.project(projectId, actor);
    return this.store.all<ExecutionControl>('execution_control').find(c=>c.projectId===projectId) ?? {
      id:`execution-control:${projectId}`, projectId, ownerId:p.ownerId,
      controllerId:p.ownerId, revision:0, updatedAt:this.at(),
    };
  }
  list(projectId: string, actor: string) {
    const p = this.collab.project(projectId, actor);
    this.settle();
    return {control:this.control(projectId,actor), grants:this.store.all<ExecutionDelegation>('execution_delegation')
      .filter(g=>g.projectId===projectId&&(p.ownerId===actor||g.memberId===actor))
      .map(g=>({...g, callsRemaining:Math.max(0,g.maxCalls-g.reservations.length),
        timeRemainingMs:Math.max(0,g.totalMs-g.reservations.reduce((n,r)=>n+(r.chargedMs??r.maxDurationMs),0))}))};
  }
  create(projectId: string, actor: string, raw: unknown) {
    const data = delegationInputSchema.parse(raw);
    return this.store.transaction(()=>{
      const p = this.collab.project(projectId, actor, true);
      if (data.memberId===actor || !canWriteWork(this.store,projectId,data.memberId))
        throw conflict('请先给这位现有项目成员授予工作写入许可');
      const membership = this.store.all<Membership>('membership').find(m=>m.projectId===projectId&&m.userId===data.memberId);
      const c = this.store.get<AgentConnection>('agent_connection',data.connectionId);
      if (!membership || c.ownerId!==actor || c.state!=='enabled' || c.health!=='ready' || !this.collab.connectionAuthorized(c,projectId)) throw denied();
      if ((c as any).runtimeAcceptanceId || c.executionKind==='model-api')
        throw conflict('此入口暂不支持接管预授权，请使用已验证的原生Agent');
      if (!c.models?.some(m=>m.id===data.model) && c.defaultModel!==data.model) throw conflict('请选择此入口已检查的模型');
      if (data.taskId) {
        const task=this.collab.task(data.taskId,actor);
        if(task.projectId!==p.id||task.kind!=='document'||task.sessionBindingId||task.comparisonId) throw conflict('接管首版只支持本项目的独立文稿任务');
      }
      if(this.store.all<Run>('run').some(r=>active.has(r.state))) throw conflict('已有在途或待核实任务，不能更换操作者');
      const current=this.control(projectId,actor);
      const grant: ExecutionDelegation = {id:randomUUID(),projectId,ownerId:actor,memberId:data.memberId,membershipId:membership.id,
        connectionId:c.id,deviceId:c.deviceId??'local-mac',taskId:data.taskId,model:data.model,effort:data.effort,
        configVersion:c.configVersion??1,runtimeFingerprint:fingerprint(c),controlRevision:current.revision+1,roles:[...new Set(data.roles)],
        createdAt:this.at(),expiresAt:new Date(this.clock()+data.minutes*60000).toISOString(),
        maxCalls:data.maxCalls,perCallMs:data.perCallMs,totalMs:data.totalMs,canAdopt:data.canAdopt,reservations:[]};
      this.store.put('execution_delegation',grant);
      this.store.put('execution_control',{...current,ownerId:p.ownerId,controllerId:data.memberId,revision:current.revision+1,updatedAt:this.at()});
      this.changed(projectId);
      return grant;
    });
  }
  take(projectId:string,actor:string,expectedRevision:number) {
    this.collab.project(projectId,actor,true);
    return this.store.transaction(()=>{
      const current=this.control(projectId,actor);
      if(current.revision!==expectedRevision)throw conflict('操作者已变化，请刷新');
      const result=this.store.put('execution_control',{...current,controllerId:actor,revision:current.revision+1,updatedAt:this.at()});
      this.changed(projectId);this.sweep();return result;
    });
  }
  revoke(id:string,actor:string) {
    return this.store.transaction(()=>{
      const grant=this.store.get<ExecutionDelegation>('execution_delegation',id);
      this.collab.project(grant.projectId,actor,true);
      if(grant.ownerId!==actor)throw denied();
      if(grant.revokedAt)return grant;
      const result=this.store.put('execution_delegation',{...grant,revokedAt:this.at()});
      const current=this.control(grant.projectId,actor);
      // A historical grant is distinct from a newer grant to the same member.
      // Revoking it must not invalidate the newer controller or its previews.
      if(current.controllerId===grant.memberId&&current.revision===grant.controlRevision){
        this.store.put('execution_control',{...current,controllerId:actor,revision:current.revision+1,updatedAt:this.at()});
        this.changed(grant.projectId);this.sweep();
      }
      return result;
    });
  }
  private changed(projectId:string) {
    for(const r of this.store.all<ExecutionRequest>('execution_request'))if(r.projectId===projectId&&r.state==='pending')
      this.store.put('execution_request',{...r,state:'expired',closeReason:'项目操作者或授权已变化，请重新预览'});
    this.collab.engine.bus.emit('authorization-changed',{projectId});
  }
  private validate(g:ExecutionDelegation,actor:string,task:Task,c:AgentConnection,revision:number) {
    const p=this.collab.project(g.projectId,actor),control=this.control(g.projectId,actor);
    const m=this.store.all<Membership>('membership').find(m=>m.projectId===p.id&&m.userId===actor);
    if(g.revokedAt||Date.parse(g.expiresAt)<=this.clock())throw conflict('接管授权已过期或被收回');
    if(g.ownerId!==p.ownerId||g.memberId!==actor||!m||m.id!==g.membershipId||!this.collab.isMember(p.id,g.ownerId)||!canWriteWork(this.store,p.id,actor))throw denied();
    if(task.projectId!==p.id||task.kind!=='document'||task.sessionBindingId||task.comparisonId||(g.taskId&&task.id!==g.taskId))throw denied();
    if(control.controllerId!==actor||control.revision!==revision||g.controlRevision!==control.revision)throw conflict('当前操作者或授权已改变，旧页面不能继续执行');
    if(c.id!==g.connectionId||c.ownerId!==g.ownerId||(c.deviceId??'local-mac')!==g.deviceId||c.state!=='enabled'||c.health!=='ready'||!this.collab.connectionAuthorized(c,p.id)||fingerprint(c)!==g.runtimeFingerprint)throw conflict('程序、设备或连接配置已变化，请所有者重新授权');
    return g;
  }
  reserve(grantId:string,actor:string,request:ExecutionRequest,revision:number) {
    this.settle();
    let g=this.store.get<ExecutionDelegation>('execution_delegation',grantId);
    const task=this.collab.task(request.taskId,actor),c=this.store.get<AgentConnection>('agent_connection',request.connectionId!);
    this.validate(g,actor,task,c,revision);
    if(request.ownerId!==g.ownerId||request.requestedById!==actor||request.modelAtRequest!==g.model||request.effortAtRequest!==g.effort||!g.roles.includes(request.role as any)||request.data.allowTests)throw denied();
    const used=g.reservations.reduce((n,r)=>n+(r.chargedMs??r.maxDurationMs),0);
    if(g.reservations.some(r=>r.requestId===request.id))throw conflict('此请求已占用授权次数，请读取原执行结果');
    const duration=Math.min(g.perCallMs,g.totalMs-used,Date.parse(g.expiresAt)-this.clock());
    if(g.reservations.length>=g.maxCalls||duration<1000)throw conflict('接管调用次数或时间已用完');
    g={...g,reservations:[...g.reservations,{requestId:request.id,reservedAt:this.at(),maxDurationMs:duration}]};
    this.store.put('execution_delegation',g);
    return {delegationGrantId:g.id,executionOwnerId:g.ownerId,controlRevision:revision,maxDurationMs:duration};
  }
  bind(grantId:string,requestId:string,runId:string) {
    const g=this.store.get<ExecutionDelegation>('execution_delegation',grantId);
    this.store.put('execution_delegation',{...g,reservations:g.reservations.map(r=>r.requestId===requestId?{...r,runId}:r)});
  }
  assertRun(run:Run) {
    if(!run.delegationGrantId)return;
    const g=this.store.get<ExecutionDelegation>('execution_delegation',run.delegationGrantId);
    const c=this.store.get<AgentConnection>('agent_connection',run.connectionId!),t=this.store.get<Task>('task',run.taskId);
    this.validate(g,run.confirmedById!,t,c,run.controlRevision!);
    const reservation=g.reservations.find(r=>r.runId===run.id&&r.requestId===run.executionRequestId);
    if(!reservation||run.executionOwnerId!==g.ownerId||run.requestedById!==g.memberId||run.requestedModel!==g.model||run.requestedEffort!==g.effort||!g.roles.includes(run.role as any)||this.clock()>=Date.parse(reservation.reservedAt)+reservation.maxDurationMs)throw conflict('接管运行授权已失效');
  }
  canAdopt(task:Task,actor:string) {
    const p=this.collab.project(task.projectId,actor);
    if(p.ownerId===actor)return true;
    return this.store.all<ExecutionDelegation>('execution_delegation').some(g=>{
      if(!g.canAdopt)return false;
      try{this.validate(g,actor,task,this.store.get('agent_connection',g.connectionId),this.control(p.id,actor).revision);return true;}catch{return false;}
    });
  }
  settle() {
    for(const g of this.store.all<ExecutionDelegation>('execution_delegation')) {
      let changed=false;
      const reservations=g.reservations.map(r=>{
        if(!r.runId||r.settledAt)return r;
        const run=this.store.get<Run>('run',r.runId);
        if(active.has(run.state)||!run.endedAt)return r;
        changed=true;
        return {...r,settledAt:this.at(),chargedMs:Math.min(r.maxDurationMs,Math.max(1000,Date.parse(run.endedAt)-Date.parse(r.reservedAt)))};
      });
      if(changed)this.store.put('execution_delegation',{...g,reservations});
    }
  }
  sweep() {
    this.settle();
    for(const run of this.store.all<Run>('run'))if(run.delegationGrantId&&['queued','running','waiting_approval'].includes(run.state)) {
      try{this.assertRun(run);}catch{
        this.store.put('run',{...run,publicationRevoked:true});
        // Cancellation is a request, never proof that an external call stopped.
        void this.collab.engine.stop(run.id).catch(()=>undefined);
      }
    }
  }
}
