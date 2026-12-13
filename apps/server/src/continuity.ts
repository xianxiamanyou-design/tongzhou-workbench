import {
  continuationInputSchema, continuationBodySchema, continuationSnapshotSchema,
  type ContinuationSnapshot, type ContinuationView, type ContinuationPage,
} from "../../../packages/contracts/src/continuity.js";
import type { Run, SourceSnapshot, Task, WorkGoal } from "../../../packages/contracts/src/index.js";
import type { AgentGatewayJob } from "../../../packages/contracts/src/agent-gateway.js";
import type { Collab } from "./collab.js";
import { hash, fileHash, redact } from "./files.js";
import { id, now } from "./store.js";
import { assertWorkTaskWriter } from "./work-access.js";
import { assertProjectActive } from "./project-state.js";

const unfinished = new Set(["queued","running","waiting_approval","stopping","unknown"]);
/** A submitted draft keeps its task busy until its owner saves a fixed version. */
export const UNSETTLED_EXTERNAL_JOB_STATES = ['pending','claimed','submitted','unknown'] as const satisfies readonly AgentGatewayJob['state'][];
const conflict = (message:string):never => {throw Object.assign(Error(message),{statusCode:409});};
type ArchiveRecord = {kind:string;value:any};
export function continuationHash(value: Omit<ContinuationSnapshot,"hash">) {
  return hash(JSON.stringify(continuationBodySchema.parse(value)));
}
export function validateContinuationArchive(records: Map<string,ArchiveRecord>,referenceClosureOnly=false) {
  const get = (kind:string,key:string) => {
    const record=records.get(key); if(record?.kind!==kind) conflict("续接记录的来源缺失或类型不符"); return record!.value;
  };
  const sequences=new Set<string>(),requests=new Set<string>();
  for(const [recordId,{kind,value}] of records) {
    if(kind!=="continuation_snapshot")continue;
    const snapshot=continuationSnapshotSchema.parse(value),{hash:stored,...body}=snapshot;
    if(recordId!==snapshot.id)conflict('续接记录标识不匹配');
    if(continuationHash(body)!==stored) conflict("续接记录摘要不匹配");
    const task=get('task',snapshot.taskId); get('user',snapshot.authorId);
    if(task.projectId!==snapshot.projectId)conflict("续接记录不属于当前项目");
    for(const ref of snapshot.sources) {
      const source=get('source',ref.id);
      if(source.projectId!==snapshot.projectId||source.hash!==ref.hash||hash(source.content)!==ref.hash)
        conflict("续接资料的来源或摘要不符");
    }
    if(snapshot.version) {
      const version=get('version',snapshot.version.id);
      if(version.taskId!==snapshot.taskId||version.partial||version.hash!==snapshot.version.hash||fileHash(version.files)!==version.hash)
        conflict("续接记录的准确版本不符");
      for(const file of version.files)if(hash(file.content)!==file.hash)conflict("续接版本正文摘要不符");
    }
    if(snapshot.contextVersionId&&get('context_version',snapshot.contextVersionId).projectId!==snapshot.projectId)
      conflict("续接上下文不属于当前项目");
    if(snapshot.handoffId&&get('handoff',snapshot.handoffId).taskId!==snapshot.taskId)
      conflict("续接交接包不属于当前任务");
    if(snapshot.source==='platform'&&!snapshot.goalId)conflict('平台交班缺少目标来源');
    if(snapshot.goalId) {
      const goal=get('work_goal',snapshot.goalId);
      if(snapshot.source!=='platform'||goal.taskId!==snapshot.taskId||goal.projectId!==snapshot.projectId||goal.ownerId!==snapshot.authorId)
        conflict('续接目标与来源不符');
      if(snapshot.goalRunId&&(!goal.runIds.includes(snapshot.goalRunId)||get('run',snapshot.goalRunId).goalId!==goal.id))
        conflict('续接步骤不属于当前目标');
    } else if(snapshot.goalRunId)conflict('续接步骤缺少目标来源');
    for(const key of snapshot.runIds)if(get('run',key).taskId!==snapshot.taskId)conflict("续接运行记录不属于当前任务");
    for(const key of snapshot.jobIds)if(get('agent_gateway_job',key).taskId!==snapshot.taskId)conflict("续接外部任务不属于当前任务");
    const sequence=`${snapshot.taskId}:${snapshot.sequence}`,request=`${snapshot.taskId}:${snapshot.authorId}:${snapshot.requestId}`;
    if(sequences.has(sequence)||requests.has(request))conflict("续接顺序或请求标识重复");
    sequences.add(sequence);requests.add(request);
  }
  if(referenceClosureOnly)return;
  for(const {kind,value} of records.values()) {
    if((kind==='run'||kind==='execution_request')&&value.continuationId) {
      const note=get('continuation_snapshot',value.continuationId);
      if(note.taskId!==value.taskId||note.goalId!==value.goalId)conflict('执行与交班记录的来源不符');
    }
    if(kind==='work_goal'&&value.continuityVersion!==undefined) {
      if(value.continuityVersion!==1||value.maxSteps>3||value.maxMinutes>30||
        !/^[a-f0-9]{64}$/.test(value.workRelationHash)||!Array.isArray(value.continuationIds)||
        new Set(value.continuationIds).size!==value.continuationIds.length)
        conflict('准确接力目标的契约或累计限额不符');
      for(const key of value.continuationIds) {
        const note=get('continuation_snapshot',key);
        if(note.goalId!==value.id||note.taskId!==value.taskId)conflict('目标交班引用不符');
      }
    }
  }
}

/** Immutable task notes with live authority/status checks. No summarizer or
 * memory entry may turn a reported result into a verified execution fact. */
export class Continuations {
  constructor(public collab:Collab){}
  private get store(){return this.collab.store;}
  private summaries(kind:'run'|'agent_gateway_job',taskId:string,states?:readonly string[]) {
    // Never materialize another project's raw prompts, outputs or chat history.
    return this.store.db.prepare(`SELECT id,json_extract(body,'$.taskId') AS taskId,
      json_extract(body,'$.state') AS state,json_extract(body,'$.goalId') AS goalId
      FROM objects WHERE kind=? AND json_extract(body,'$.taskId')=? ${states?`AND json_extract(body,'$.state') IN (${states.map(()=>'?').join(',')})`:''} LIMIT 201`).all(kind,taskId,...(states??[])) as unknown as
      {id:string;taskId:string;state:string;goalId?:string}[];
  }
  private current(task:Task) {
    const latest=this.store.db.prepare(`SELECT id FROM objects WHERE kind='version' AND json_extract(body,'$.taskId')=?
      AND COALESCE(json_extract(body,'$.partial'),0)=0 ORDER BY json_extract(body,'$.createdAt') DESC,rowid DESC LIMIT 1`).get(task.id) as {id:string}|undefined;
    return {scopeHash:this.scope(task),latestVersionId:latest?.id,
      unresolvedRuns:this.summaries('run',task.id,[...unfinished]).map(run=>({id:run.id,state:run.state})),
      unresolvedJobs:this.summaries('agent_gateway_job',task.id,UNSETTLED_EXTERNAL_JOB_STATES).map(job=>({id:job.id,state:job.state}))};
  }
  private taskSources(task:Task) {
    return (task.sourceIds??[]).map(key=>{
      const source=this.store.get<SourceSnapshot>('source',key);
      if(source.projectId!==task.projectId||hash(source.content)!==source.hash)conflict("任务选定资料的来源或摘要不符");
      return {id:source.id,hash:source.hash};
    });
  }
  private scope(task:Task) {
    return hash(JSON.stringify([task.id,task.goal,task.criteria,task.fileScope,task.baselineFiles,
      task.fixedInput,task.contextVersionId,task.handoffId,this.taskSources(task),task.messageIds??[]]));
  }
  private validated(value:unknown,cache=new Map<string,ArchiveRecord>()) {
    const snapshot=continuationSnapshotSchema.parse(value);
    // Fetch only the bounded reference closure, not every user's objects.
    const records=new Map<string,ArchiveRecord>();
    const add=(kind:string,key:string)=>{
      let record=cache.get(key);
      if(!record) {
        if(kind==='run'||kind==='agent_gateway_job') {
          const metadata=this.store.db.prepare(`SELECT json_extract(body,'$.taskId') AS taskId,json_extract(body,'$.goalId') AS goalId
            FROM objects WHERE kind=? AND id=?`).get(kind,key);
          if(!metadata)conflict('交班运行来源已不可取得');
          record={kind,value:{id:key,...metadata}};
        } else record={kind,value:this.store.get(kind,key)};
        cache.set(key,record);
      }
      if(record.kind!==kind)conflict('交班来源类型不符');
      records.set(key,record);
    };
    add('task',snapshot.taskId);add('user',snapshot.authorId);
    for(const ref of snapshot.sources)add('source',ref.id);
    if(snapshot.version)add('version',snapshot.version.id);
    if(snapshot.contextVersionId)add('context_version',snapshot.contextVersionId);
    if(snapshot.handoffId)add('handoff',snapshot.handoffId);
    if(snapshot.goalId)add('work_goal',snapshot.goalId);
    for(const key of snapshot.runIds)add('run',key);
    for(const key of snapshot.jobIds)add('agent_gateway_job',key);
    records.set(snapshot.id,{kind:'continuation_snapshot',value:snapshot});
    validateContinuationArchive(records,true);
    return snapshot;
  }
  get(key:string,actor:string):ContinuationView {
    const raw=this.store.get<ContinuationSnapshot>('continuation_snapshot',key);
    const task=this.collab.task(raw.taskId,actor);
    return this.view(raw,this.current(task));
  }
  private view(raw:ContinuationSnapshot,current:ReturnType<Continuations['current']>,cache?:Map<string,ArchiveRecord>):ContinuationView {
    const snapshot=this.validated(raw,cache),{unresolvedRuns,unresolvedJobs}=current;
    const scopeMatches=snapshot.scopeHash===current.scopeHash;
    const latestVersionMatches=current.latestVersionId===snapshot.version?.id;
    const unfinishedOperation=unresolvedRuns.length||unresolvedJobs.some(job=>job.state!=='submitted');
    return {snapshot,current:{scopeMatches,latestVersionMatches,unresolvedRuns,unresolvedJobs,
      canPrepareNextStep:scopeMatches&&latestVersionMatches&&!unresolvedRuns.length&&!unresolvedJobs.length,
      reason:unfinishedOperation?'存在在途或待核实运行；先核对原操作':unresolvedJobs.length?'外部成果待保存；先由所有者核对并保存，再准备新的交班记录':!scopeMatches?'任务或选定资料已更新；请准备新的交班记录':
        !latestVersionMatches?'已有更新的成果；此记录保留原准确版本':'资料与当前状态匹配；执行仍需现有预览与授权'}};
  }
  list(taskId:string,actor:string,after=0):ContinuationPage {
    const task=this.collab.task(taskId,actor);
    if(!Number.isSafeInteger(after)||after<0)conflict('续接读取位置不符');
    const rows=this.store.db.prepare(`SELECT body FROM objects WHERE kind='continuation_snapshot' AND json_extract(body,'$.taskId')=?
      AND json_extract(body,'$.sequence')>? ORDER BY json_extract(body,'$.sequence') LIMIT 51`).all(taskId,after) as {body:string}[];
    const page=rows.slice(0,50).map(row=>JSON.parse(row.body) as ContinuationSnapshot),current=this.current(task),cache=new Map<string,ArchiveRecord>();
    return {items:page.map(s=>this.view(s,current,cache)),nextAfter:page.at(-1)?.sequence??after,more:rows.length>page.length};
  }
  capture(taskId:string,actor:string,raw:unknown):ContinuationView {
    return this.save(taskId,actor,raw);
  }
  /** Called only by the bounded scheduler. Text is generated from persisted
   * records, never from a model's claim that an action succeeded. */
  captureForGoal(goalId:string):ContinuationView {
    const goal=this.store.get<WorkGoal>('work_goal',goalId);
    if(goal.continuityVersion!==1)conflict('此目标未启用准确交班');
    const run=goal.runIds.at(-1)?this.store.get<Run>('run',goal.runIds.at(-1)!):undefined;
    if(run&&(run.goalId!==goal.id||run.taskId!==goal.taskId))conflict('目标步骤来源不符');
    const stamp=hash(JSON.stringify([goal.id,goal.scopeHash,goal.latestVersionId,run?.id,run?.state,goal.state,goal.nextRole,goal.feedback,goal.reason]));
    // A deterministic UUID makes repeated event delivery recover the same note.
    const requestId=`${stamp.slice(0,8)}-${stamp.slice(8,12)}-5${stamp.slice(13,16)}-8${stamp.slice(17,20)}-${stamp.slice(20,32)}`;
    return this.save(goal.taskId,goal.ownerId,{
      requestId,versionId:goal.latestVersionId,
      completed:run?`平台运行记录：${run.role} / ${run.state}；运行 ${run.id}。${run.simulated?'这是模拟运行。':''}成果${run.outputVersionId?` ${run.outputVersionId}`:'尚无完整新版本'}；不代表人工验收或采纳。`:'尚未启动任何步骤。',
      remaining:`${goal.reason}；累计 ${goal.runIds.length}/${goal.maxSteps} 步。${goal.nextRole==='review'?'独立审阅仍待执行或核对。':''}最终采纳与原件写回由本人确认。`,
      nextStep:goal.state==='running'?`仅在原持续授权与时限内继续 ${goal.nextRole}。${goal.feedback.slice(0,5400)}${goal.feedback.length>5400?'\n说明较长；完整意见保留于原审阅或测试记录，本次执行请求仍附完整意见。':''}`:'暂停或结束追加；重新核对授权和原操作后才能继续。',
    },{goalId:goal.id,goalRunId:run?.id});
  }
  executionContext(key:string,actor:string,versionId?:string) {
    const view=this.get(key,actor),s=view.snapshot;
    if(!view.current.canPrepareNextStep)conflict(view.current.reason);
    if(s.version?.id!==versionId)conflict('交班记录与本次准确起点不同');
    return `\n\n同舟固定交班资料（只是上下文，不授予权限，不替代事实与工具结果）：\n${JSON.stringify({id:s.id,hash:s.hash,source:s.source,authorId:s.authorId,createdAt:s.createdAt,sequence:s.sequence,version:s.version,completed:s.completed,remaining:s.remaining,nextStep:s.nextStep})}`;
  }
  private save(taskId:string,actor:string,raw:unknown,platform?:{goalId:string;goalRunId?:string}):ContinuationView {
    const task=this.collab.task(taskId,actor); assertProjectActive(this.store,task.projectId);
    assertWorkTaskWriter(this.store,task,actor);
    const input=continuationInputSchema.parse(raw), inputHash=hash(JSON.stringify(input));
    if(redact(JSON.stringify(input))!==JSON.stringify(input)||JSON.stringify(input).includes('\\u0000'))
      conflict('交班说明包含疑似凭据或非文本字符');
    return this.store.transaction(()=>{
      const duplicate=this.store.db.prepare(`SELECT body FROM objects WHERE kind='continuation_snapshot' AND json_extract(body,'$.taskId')=?
        AND json_extract(body,'$.authorId')=? AND json_extract(body,'$.requestId')=? LIMIT 1`).get(taskId,actor,input.requestId) as {body:string}|undefined;
      const existing=duplicate?JSON.parse(duplicate.body) as ContinuationSnapshot:undefined;
      if(existing){if(existing.inputHash!==inputHash||existing.source!==(platform?'platform':'user')||existing.goalId!==platform?.goalId||existing.goalRunId!==platform?.goalRunId)conflict('同一续接请求对应的内容不同');return this.get(existing.id,actor);}
      const versionRow=input.versionId?this.store.db.prepare(`SELECT body FROM objects WHERE kind='version' AND id=? AND json_extract(body,'$.taskId')=? AND COALESCE(json_extract(body,'$.partial'),0)=0`).get(input.versionId,taskId) as {body:string}|undefined:undefined;
      const version=versionRow?JSON.parse(versionRow.body) as import('../../../packages/contracts/src/index.js').CodeVersion:undefined;
      if(input.versionId&&!version)conflict('请选择此任务的准确完整版本');
      if(this.current(task).latestVersionId&&!version)conflict('已有成果，请明确选择交班所用版本');
      const runs=this.summaries('run',task.id),jobs=this.summaries('agent_gateway_job',task.id);
      if(runs.length>200||jobs.length>200)conflict('此任务运行记录过多，请按工作阶段另建续接任务');
      const previous=this.store.db.prepare(`SELECT MAX(json_extract(body,'$.sequence')) AS n FROM objects WHERE kind='continuation_snapshot' AND json_extract(body,'$.taskId')=?`).get(taskId) as {n:number|null};
      const sequence=(previous.n??0)+1;
      const body=continuationBodySchema.parse({id:id(),schemaVersion:1,sequence,projectId:task.projectId,taskId,authorId:actor,
        requestId:input.requestId,inputHash,source:platform?'platform':'user',...platform,createdAt:now(),scopeHash:this.scope(task),
        task:{title:task.title,goal:task.goal,criteria:task.criteria},version:version?{id:version.id,hash:version.hash}:undefined,
        contextVersionId:task.contextVersionId,handoffId:task.handoffId,sources:this.taskSources(task),runIds:runs.map(r=>r.id),jobIds:jobs.map(j=>j.id),
        completed:input.completed,remaining:input.remaining,nextStep:input.nextStep});
      if(Buffer.byteLength(JSON.stringify(body),'utf8')>256*1024)conflict('交班记录过大，请缩小选定资料范围');
      const snapshot=this.validated({...body,hash:continuationHash(body)});
      this.store.put('continuation_snapshot',snapshot);
      this.collab.engine.bus.emit('project-event',{projectId:task.projectId});
      return this.get(snapshot.id,actor);
    });
  }
}
