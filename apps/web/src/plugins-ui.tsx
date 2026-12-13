import {useEffect,useState} from 'react';
import type {AgentConnection,ExecutionRequest,Run} from '../../../packages/contracts/src/index.js';
import type {PluginManifest,RuntimeRelease,RuntimeEvidence,RuntimeSelection,CapabilityRecord} from '../../../packages/contracts/src/plugins.js';
import {api} from './main.js';
import {ConfirmRequestDialog} from './confirm-request.js';
import './plugins-ui.css';
type Catalog={plugins:PluginManifest[];releases:RuntimeRelease[];evidence:RuntimeEvidence[];selection?:RuntimeSelection;capabilities:CapabilityRecord[]};
type Acceptance={suite:{id:string;releaseId:string;taskId:string;state:'active'|'closed';model:string};steps:Record<string,{request?:ExecutionRequest;run?:Run}>};
const capabilities:Record<string,string>={
 'runtime.identity':'运行时身份','protocol.handshake':'协议握手','model.catalog':'模型目录','files.controlled':'受控文件',
 'task.answer':'问答','task.document':'文稿开发与修订','task.code':'代码开发与修订','task.review':'固定版本审阅',
 'session.resume':'会话接续','run.stop':'停止','run.reconcile':'核实未知运行','tests.node':'Node 测试',
 'browser.static':'静态网页验收','artifact.export':'交付导出','work.plan':'只读计划','work.goal':'持续目标','skill.text':'文本 Skill','browser.images':'浏览器图像证据',
};
const status={supported:'支持',unsupported:'不支持',unknown:'未知'};
const system={darwin:'macOS',win32:'Windows',linux:'Linux'};
export function PluginsPanel(){
 const [data,setData]=useState<Catalog>(),[error,setError]=useState('');
 useEffect(()=>{let live=true;void api<Catalog>('/plugins').then(v=>{if(live)setData(v);}).catch(e=>{if(live)setError(e.message);});return()=>{live=false;};},[]);
 return <section className="plugins-panel" aria-labelledby="plugins-heading">
  <header><p className="eyebrow">随平台发行</p><h2 id="plugins-heading">插件与能力目录</h2><p>查看接入方式和适配范围。具体入口仍以你的设备、模型和准确版本的验收结果为准。</p></header>
  {error&&<p role="alert">{error}</p>}{!data&&!error&&<p>正在读取目录…</p>}
  <div className="plugin-grid">{data?.plugins.map(p=><article className="plugin-card" key={p.id}>
   <div className="plugin-title"><h3>{p.name}</h3><span className="plugin-badge">{p.status==='pending-adaptation'?'待适配':'已内置'}</span></div>
   <p>{p.version} · 契约 {p.contractVersion} · {p.supportedSystems.map(s=>system[s]).join(' / ')}</p>
   <p>{p.protocol.id} · {p.protocol.version}</p>
   <ul className="plugin-capabilities">{p.capabilities.map(c=><li key={c.id}><span>{capabilities[c.id]??c.id}<small>{c.provider==='native'?'Agent 原生':'平台提供'}{c.systems?` · ${c.systems.map(s=>system[s]).join(' / ')}`:''}</small></span><span>{c.declared==='unsupported'?'不支持':c.declared==='unknown'?'待适配':'待设备验证'}</span></li>)}</ul>
   <p className="plugin-meta">界面位置：{p.uiSlots.length?p.uiSlots.map(s=>({'connection-details':'连接详情','work-modes':'工作模式','evidence-panel':'证据面板'}[s])).join('、'):'无'}</p>
   <a href={p.source.officialUrl} target="_blank" rel="noopener noreferrer">官方来源</a><span> · </span><a href={p.license.sourceUrl} target="_blank" rel="noopener noreferrer">许可证 {p.license.spdx==='NOASSERTION'?'待核对':p.license.spdx}</a>
  </article>)}</div>
 </section>;
}
export function RuntimeVersionsPanel({connection,onChanged}:{connection:AgentConnection;onChanged:()=>Promise<void>}){
 const [data,setData]=useState<Catalog>(),[version,setVersion]=useState(''),[notice,setNotice]=useState(''),[busy,setBusy]=useState(false);
 const [samples,setSamples]=useState<Acceptance[]>([]),[confirmation,setConfirmation]=useState<{request:ExecutionRequest;simulated:boolean}>();
 const [model,setModel]=useState(connection.defaultModel??connection.models?.[0]?.id??'');
 const path=`/connections/${connection.id}/runtime-releases`;
 async function load(){const [catalog,acceptances]=await Promise.all([api<Catalog>(`${path}${model?`?model=${encodeURIComponent(model)}`:''}`),api<Acceptance[]>(`/connections/${connection.id}/runtime-acceptances`)]);setData(catalog);setSamples(acceptances);}
 useEffect(()=>{const initialModel=connection.defaultModel??connection.models?.[0]?.id??'';setData(undefined);setSamples([]);setNotice('');setVersion(connection.info?.version??'');setModel(initialModel);setConfirmation(undefined);let live=true;void Promise.all([api<Catalog>(`${path}${initialModel?`?model=${encodeURIComponent(initialModel)}`:''}`),api<Acceptance[]>(`/connections/${connection.id}/runtime-acceptances`)]).then(([v,s])=>{if(live){setData(v);setSamples(s);}}).catch(e=>{if(live)setNotice(e.message);});return()=>{live=false;};},[connection.id,connection.configVersion]);
 async function sampleStep(releaseId:string,suiteId?:string,step?:string){const response=await api<{request:ExecutionRequest;preview:{simulated?:boolean}}>(suiteId?`/runtime-acceptances/${suiteId}/steps`:`${path}/${releaseId}/acceptance`,suiteId?{step}:{model});setConfirmation({request:response.request,simulated:response.preview.simulated??false});}
 async function act(fn:()=>Promise<unknown>){setBusy(true);setNotice('');try{await fn();await load();await onChanged();setNotice('记录已更新；请查看候选检查结果。');}catch(e:any){setNotice(e.message);try{await load();}catch{}}finally{setBusy(false);}}
 return <details className="runtime-versions"><summary>运行时版本与能力 <span>{data?.selection?.state==='active'?'稳定版已固定':data?.selection?'待重新检查':connection.runtimeIdentity?'已记录安装身份':'需重新检查运行时'}</span></summary>
  <p>候选检查独立保存。启用前会核对准确程序、策略和验收；切换会使旧预览与许可失效。</p>
  <button disabled={busy} onClick={()=>void act(()=>api(`${path}/prepare`,{upstreamVersion:'installed',expectedConfigVersion:connection.configVersion??1}))}>准备当前已安装版本</button>
  {data?.selection&&<p className="runtime-current">稳定版本：{data.selection.stable.upstreamVersion} · {data.selection.stable.digest.slice(0,12)}{data.selection.state==='needs-recheck'?' · 能力已暂停':''}</p>}
  <form className="runtime-prepare" onSubmit={e=>{e.preventDefault();void act(()=>api(`${path}/prepare`,{upstreamVersion:version,expectedConfigVersion:connection.configVersion??1}));}}>
   <label>已准备的官方版本<input required maxLength={200} value={version} disabled={busy} onChange={e=>setVersion(e.target.value)} placeholder="与已安装运行时完全一致的版本"/></label><button disabled={busy||!version.trim()}>准备独立候选</button>
  </form>
  {notice&&<p role="status">{notice}</p>}
  <label>候选验收模型<select aria-label="候选验收模型" value={model} disabled={busy} onChange={e=>setModel(e.target.value)}><option value="">选择已检查的模型</option>{connection.models?.map(m=><option key={m.id} value={m.id}>{m.name}</option>)}</select></label>
  <div className="runtime-list">{data?.releases.map(r=>{
   const e=data.evidence.filter(e=>e.releaseId===r.id).at(-1),stable=data.selection?.stable.releaseId===r.id,old=data.selection?.history.some(ref=>ref.releaseId===r.id);
   const sample=samples.filter(s=>s.suite.releaseId===r.id).at(-1);
   return <article key={r.id}><div className="plugin-title"><strong>{r.upstreamVersion}</strong><span>{stable?'稳定':old?'历史稳定':'候选'}</span></div>
    <small>{system[r.identity.platform]} · {r.identity.arch} · {r.identity.deviceId} · {r.digest.slice(0,12)}</small>
    <p>{e?`${e.kind==='acceptance'?'真实验收':'独立检查'}：${e.state==='passed'?'通过':e.state==='failed'?'失败':'待处理'}${e.simulated?'（模拟）':''} · ${e.detail}`:'尚未独立检查'}</p>
    <div className="runtime-actions">{!stable&&!old&&<><button disabled={busy} onClick={()=>void act(()=>api(`${path}/${r.id}/inspect`,{}))}>检查候选</button><button disabled={busy||!model||sample?.suite.state==='active'||e?.state!=='passed'} onClick={()=>void act(()=>sampleStep(r.id))}>准备文稿验收（先预览）</button><button disabled={busy||!model} onClick={()=>void act(()=>api(`${path}/${r.id}/verify`,{model}))}>核对验收证据</button></>}
     {!stable&&<button disabled={busy||e?.state!=='passed'} onClick={()=>void act(()=>api(`${path}/${r.id}/${old?'rollback':'activate'}`,{}))}>{old?'回退到此版本':'启用已验证候选'}</button>}</div>
    {sample&&<div className="runtime-sample"><p>文稿样本 · {sample.suite.model} · {sample.suite.state==='closed'?'已关闭':'独立验收中'}</p>{(['develop','revise','review'] as const).map((step,i)=>{
      const state=sample.steps[step],before=i===0||sample.steps[i===1?'develop':'revise']?.run?.state==='succeeded',label={develop:'生成',revise:'修订',review:'只读审阅'}[step];
      return <div className="runtime-sample-step" key={step}><span>{label}：{state?.run?.state??(state?.request?'待所有者确认':'尚未准备')}</span><button disabled={busy||sample.suite.state==='closed'||!before||!!state?.run} onClick={()=>void act(()=>sampleStep(r.id,sample.suite.id,step))}>{state?.request?'查看并确认此样本':'预览此样本'}</button></div>;
    })}<button disabled={busy} onClick={()=>void act(load)}>刷新验收状态</button></div>}
   </article>;
  })}</div>
  {!!data?.capabilities.length&&<ul className="plugin-capabilities">{data.capabilities.map(c=><li key={c.id} title={c.detail}><span>{capabilities[c.id]}<small>{c.provider==='native'?'Agent 原生':'平台提供'} · {c.detail}</small></span><strong>{status[c.status]}</strong></li>)}</ul>}
  {confirmation&&<ConfirmRequestDialog request={confirmation.request} taskTitle="候选准确版本文稿验收" requester="连接所有者" ownerName="连接所有者" connectionName={connection.name??connection.agent} simulated={confirmation.simulated} busy={busy} onClose={()=>setConfirmation(undefined)} onConfirm={()=>void act(async()=>{await api(`/requests/${confirmation.request.id}/confirm`,{});setConfirmation(undefined);})}/>}
 </details>;
}
