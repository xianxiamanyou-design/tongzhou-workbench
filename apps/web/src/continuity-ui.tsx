import { useEffect, useRef, useState } from 'react';
import { api } from './main.js';
import type { TaskDetail } from '../../../packages/contracts/src/index.js';
import type { ContinuationPage } from '../../../packages/contracts/src/continuity.js';
import { ContinuationEvidence } from './context-evidence.js';

type Draft={requestId:string;versionId:string;completed:string;remaining:string;nextStep:string};
export function ContinuationsPanel({detail,userId}:{detail:TaskDetail;userId:string}) {
  const taskId=detail.task.id,key=`relay-continuation-draft:${userId}:${taskId}`;
  const live=useRef(true), generation=useRef(0);
  const [draft,setDraft]=useState<Draft>(()=>{
    try {
      const saved=JSON.parse(sessionStorage.getItem(key)??'null');
      if(saved&&/^[a-f0-9-]{36}$/.test(saved.requestId)&&['versionId','completed','remaining','nextStep'].every(k=>typeof saved[k]==='string')&&
        ['completed','remaining','nextStep'].every(k=>saved[k].length<=6000))return saved;
    } catch {/* Keep the current input usable when storage is disabled. */}
    return {requestId:crypto.randomUUID(),versionId:detail.versions.filter(v=>!v.partial).at(-1)?.id??'',completed:'',remaining:'',nextStep:''};
  });
  const [page,setPage]=useState<ContinuationPage>(),[error,setError]=useState(''),[busy,setBusy]=useState(false),[notice,setNotice]=useState('');
  useEffect(()=>{
    live.current=true;const ticket=++generation.current;
    void api<ContinuationPage>(`/tasks/${taskId}/continuations`).then(v=>{if(live.current&&ticket===generation.current)setPage(v);})
      .catch(e=>{if(live.current&&ticket===generation.current)setError(e.message);});
    return ()=>{live.current=false;generation.current++;};
  },[taskId]);
  const edit=(field:keyof Omit<Draft,'requestId'>,value:string)=>{
    const next={...draft,[field]:value,requestId:crypto.randomUUID()};setDraft(next);
    try {sessionStorage.setItem(key,JSON.stringify(next));} catch {/* Retain input in memory. */}
  };
  const versions=detail.versions.filter(v=>!v.partial);
  return <section aria-label="接力记录" className="continuity-panel">
    <h3>交班本</h3>
    <p>把做到哪里、还差什么和准确成果留给下一位。保存记录不会启动 Agent。</p>
    <form onSubmit={async event=>{
      event.preventDefault();if(busy)return;setBusy(true);setError('');
      const ticket=++generation.current;
      // Persist before transmission so refresh after a lost response retains
      // the same request. Never repopulate a cleared cache after logout.
      try {sessionStorage.setItem(key,JSON.stringify(draft));} catch {/* Input remains in memory. */}
      try {
        await api(`/tasks/${taskId}/continuations`,{...draft,versionId:draft.versionId||undefined});
        if(!live.current||ticket!==generation.current)return;
        const result=await api<ContinuationPage>(`/tasks/${taskId}/continuations`);
        if(!live.current||ticket!==generation.current)return;
        setPage(result);setNotice('交班记录已保存；尚未启动下一步或采纳成果。');
        // Keep the same request ID and text after success: a repeated click
        // queries the same immutable save, rather than adding a duplicate.
      } catch(e:any){if(live.current&&ticket===generation.current)setError(e.message);} finally {if(live.current)setBusy(false);}
    }}>
      <label>交班所用成果
        <select aria-label="交班所用成果" value={draft.versionId} disabled={busy} onChange={e=>edit('versionId',e.target.value)}>
          <option value="">{versions.length?'请选择准确版本':'尚无固定成果'}</option>
          {versions.map((v,i)=><option key={v.id} value={v.id}>v{i+1} · {v.hash.slice(0,8)}{i===versions.length-1?' · 最新':''}</option>)}
        </select>
      </label>
      {([
        ['completed','已经完成什么'],['remaining','还有什么没完成'],['nextStep','下一位要做什么'],
      ] as const).map(([field,label])=><label key={field}>{label}
        <textarea aria-label={label} maxLength={6000} value={draft[field]} disabled={busy} onChange={e=>edit(field,e.target.value)} />
      </label>)}
      <button disabled={busy||!!versions.length&&!draft.versionId}>保存交班记录</button>
    </form>
    {error&&<p role="alert">{error}</p>}{notice&&<p role="status">{notice}</p>}
    <button disabled={busy} onClick={async()=>{
      setBusy(true);const ticket=++generation.current;
      try {const result=await api<ContinuationPage>(`/tasks/${taskId}/continuations`);if(live.current&&ticket===generation.current){setPage(result);setError('');}}
      catch(e:any){if(live.current&&ticket===generation.current)setError(e.message);}finally{if(live.current)setBusy(false);}
    }}>刷新交班状态</button>
    {page?.items.length===0&&<p>还没有交班记录。</p>}
    {[...(page?.items??[])].reverse().map(({snapshot,current})=><article key={snapshot.id} className="work-card">
      <strong>第 {snapshot.sequence} 次交班 · {snapshot.version?`成果 ${snapshot.version.id.slice(0,8)}`:'尚无固定成果'}</strong>
      <small>{snapshot.source==='user'?'成员填写':snapshot.source==='external-agent'?'Agent 自述':'平台记录'} · {new Date(snapshot.createdAt).toLocaleString()}</small>
      <p role="status">{current.reason}</p>
      <details><summary>查看要求、进展与来源</summary>
        <p>任务目标：{snapshot.task.goal}</p><p>验收条件：{snapshot.task.criteria}</p>
        <p>已完成：{snapshot.completed||'未填写'}</p><p>未完成：{snapshot.remaining||'未填写'}</p><p>下一步：{snapshot.nextStep||'未填写'}</p>
        <small>这些说明保留原话，不作为平台测试通过的证明。</small>
        <ContinuationEvidence snapshot={snapshot} userId={userId} />
        {[...current.unresolvedRuns,...current.unresolvedJobs].map(operation=><p key={operation.id}>待核对操作 {operation.id.slice(0,8)} · {operation.state}</p>)}
      </details>
    </article>)}
    {page?.more&&<button disabled={busy} onClick={async()=>{
      setBusy(true);const ticket=++generation.current;
      try {const next=await api<ContinuationPage>(`/tasks/${taskId}/continuations?after=${page.nextAfter}`);if(live.current&&ticket===generation.current)setPage({...next,items:[...page.items,...next.items]});}
      catch(e:any){if(live.current&&ticket===generation.current)setError(e.message);}finally{if(live.current)setBusy(false);}
    }}>继续读取交班记录</button>}
  </section>;
}
