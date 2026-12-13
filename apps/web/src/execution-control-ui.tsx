import { useEffect, useState } from 'react';
import { api } from './main.js';
import type { AgentConnection, ExecutionRequest, Project } from '../../../packages/contracts/src/index.js';
import type { ExecutionControl, ExecutionDelegation } from '../../../packages/contracts/src/execution-control.js';
import type { ProjectWorkAccess } from './work-members.js';

type Grant=ExecutionDelegation&{callsRemaining:number;timeRemainingMs:number};
export function ExecutionControlPanel({project,userId,taskId,onChanged}:{project:Project;userId:string;taskId?:string;onChanged:()=>void}) {
  const [state,setState]=useState<{control:ExecutionControl;grants:Grant[]}>(),[access,setAccess]=useState<ProjectWorkAccess>();
  const [connections,setConnections]=useState<AgentConnection[]>([]),[requests,setRequests]=useState<ExecutionRequest[]>([]);
  const [member,setMember]=useState(''),[connectionId,setConnection]=useState(''),[model,setModel]=useState('');
  const [minutes,setMinutes]=useState(60),[calls,setCalls]=useState(3),[busy,setBusy]=useState(false),[error,setError]=useState('');
  const load=async()=>{
    const [controls,members,cs,rs]=await Promise.all([api(`/projects/${project.id}/execution-control`),api<ProjectWorkAccess>(`/projects/${project.id}/work-access`),api<AgentConnection[]>(`/connections?projectId=${project.id}`),api<ExecutionRequest[]>(`/projects/${project.id}/requests`)]);
    setState(controls);setAccess(members);setConnections(cs);setRequests(rs);
  };
  useEffect(()=>{let live=true;void load().catch(e=>{if(live)setError(e.message);});return()=>{live=false;};},[project.id,userId]);
  const act=async(fn:()=>Promise<unknown>)=>{setBusy(true);setError('');try{await fn();await load();onChanged();}catch(e:any){setError(e.message);}finally{setBusy(false);}};
  const selected=connections.find(c=>c.id===connectionId);
  const isOwner=project.ownerId===userId;
  const currentName=access?.members.find(m=>m.id===state?.control.controllerId)?.username??'项目负责人';
  const activeGrant=(r:ExecutionRequest)=>state?.grants.find(g=>g.memberId===userId&&g.controlRevision===state.control.revision&&!g.revokedAt&&Date.parse(g.expiresAt)>Date.now()&&g.connectionId===r.connectionId&&g.model===r.modelAtRequest&&(!g.taskId||g.taskId===r.taskId));
  return <section aria-label="协作操作权" className="execution-control-panel">
    <h3>协作操作权</h3><p>当前操作者：{currentName}。接管仅限这个项目的文稿工作；写回电脑原文件仍由本人确认。</p>
    {error&&<p role="alert">{error}</p>}
    <div className="button-row"><button disabled={busy} onClick={()=>void act(load)}>刷新状态</button>{isOwner&&state?.control.controllerId!==userId&&<button disabled={busy} onClick={()=>void act(()=>api(`/projects/${project.id}/execution-control/take`,{expectedRevision:state!.control.revision}))}>收回操作权</button>}</div>
    {isOwner&&<fieldset disabled={busy}>
      <legend>授权朋友继续工作</legend>
      <label>项目成员<select value={member} onChange={e=>setMember(e.target.value)}><option value="">选择已获工作写入许可的成员</option>{access?.members.filter(m=>m.id!==userId&&m.canWrite).map(m=><option key={m.id} value={m.id}>{m.username}</option>)}</select></label>
      <label>我的Agent<select value={connectionId} onChange={e=>{setConnection(e.target.value);setModel('');}}><option value="">选择可用原生连接</option>{connections.filter(c=>c.ownerId===userId&&c.health==='ready'&&c.state==='enabled'&&c.executionKind!=='model-api').map(c=><option key={c.id} value={c.id}>{c.name??c.agent} · {c.deviceId==='local-mac'?'本机':c.deviceId}</option>)}</select></label>
      <label>固定模型<select value={model} onChange={e=>setModel(e.target.value)}><option value="">本人明确选择模型</option>{selected?.models?.map(m=><option key={m.id} value={m.id}>{m.name}</option>)}</select></label>
      <label>有效分钟<input type="number" min={1} max={1440} value={minutes} onChange={e=>setMinutes(Number(e.target.value))}/></label>
      <label>最多调用次数<input type="number" min={1} max={100} value={calls} onChange={e=>setCalls(Number(e.target.value))}/></label>
      <p>默认每次最多10分钟，累计最多20分钟。次数和时间不代表金额；实际费用未知。允许采纳云端成果，不授权写回原文件。</p>
      <button disabled={!member||!connectionId||!model} onClick={()=>void act(()=>api(`/projects/${project.id}/execution-delegations`,{memberId:member,connectionId,model,effort:selected?.models?.find(m=>m.id===model)?.defaultReasoningEffort,taskId,minutes,maxCalls:calls,canAdopt:true}))}>确认范围并交给这位成员</button>
    </fieldset>}
    {state?.grants.map(g=><article key={g.id}><strong>{access?.members.find(m=>m.id===g.memberId)?.username??'成员'} · {g.model}</strong><p>{g.revokedAt?'已收回':g.controlRevision!==state.control.revision?'已被后续操作权替代':Date.parse(g.expiresAt)<=Date.now()?'已过期':`剩余${g.callsRemaining}次，最多${Math.ceil(g.timeRemainingMs/60000)}分钟`} · 到期 {new Date(g.expiresAt).toLocaleString()}</p>{isOwner&&!g.revokedAt&&g.controlRevision===state.control.revision&&<button disabled={busy} onClick={()=>void act(()=>api(`/execution-delegations/${g.id}/revoke`,{}))}>收回这份授权</button>}</article>)}
    {requests.filter(r=>r.state==='pending'&&r.requestedById===userId&&activeGrant(r)).map(r=><article key={r.id}><p>待执行：{r.role} · {r.modelAtRequest}</p><button disabled={busy} onClick={()=>void act(()=>api(`/requests/${r.id}/confirm`,{delegationGrantId:activeGrant(r)!.id,controlRevision:state!.control.revision}))}>使用这份授权执行一次</button></article>)}
  </section>;
}
