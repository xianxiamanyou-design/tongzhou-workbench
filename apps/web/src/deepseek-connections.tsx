import { useEffect, useRef, useState } from 'react';
import type { AgentConnection } from '../../../packages/contracts/src/index.js';
import type { DeepSeekConnectionInput, DeepSeekAccountConnectionInput, DeepSeekAccountAuthorizationView } from '../../../packages/contracts/src/deepseek-connections.js';
import { api } from './main.js';

type FormProps = {
  connection?: AgentConnection; onSaved:(id:string)=>Promise<void>; onCancel?:()=>void; onBusyChange?:(busy:boolean)=>void;
};
export function DeepSeekConnectionForm(props:FormProps){
  const [choice,setChoice]=useState<'deepseek-account'|'deepseek-official'>();
  const provider=props.connection?.deepseek?.provider??choice;
  if(!provider)return <section className="api-managed-card api-connection-form" aria-label="选择 dsh 账号来源">
    <h2>dsh 原生调用 · 选择账号来源</h2>
    <p>先选择这条连接使用的账号来源。两种方式分别配置，不读取桌面凭据，不替你切换账号、模型或订阅。</p>
    <button onClick={()=>setChoice('deepseek-account')}>独立账号授权（打开官方登录页）</button>
    <button onClick={()=>setChoice('deepseek-official')}>官方 API Key（独立 API 计费）</button>
    <p>接通 MCP 可用于“在 Agent 中协作”；同舟主动调用仍需准确版本的检查与任务验收。</p>
    {props.onCancel&&<button onClick={props.onCancel}>关闭配置</button>}
  </section>;
  return provider==='deepseek-account'?<DeepSeekAccountForm key={props.connection?.id??'new-account'} {...props}/>:
    <DeepSeekApiForm key={props.connection?.id??'new-api'} {...props}/>;
}
function DeepSeekApiForm({connection, onSaved, onCancel, onBusyChange}:FormProps) {
  const selected = connection?.deepseek;
  const [name,setName] = useState(connection?.name ?? '我的 dsh');
  const [model,setModel] = useState(selected?.model ?? '');
  const [secret,setSecret] = useState('');
  const [thinking,setThinking] = useState(selected?.thinking ?? 'disabled');
  const [effort,setEffort] = useState(selected?.reasoningEffort ?? 'off');
  const [tokens,setTokens] = useState(selected?.maxOutputTokens ?? 2048);
  const [idleSeconds,setIdleSeconds] = useState((selected?.streamIdleTimeoutMs ?? 30000)/1000);
  const [ack,setAck] = useState(false), [busy,setBusy] = useState(false), [notice,setNotice] = useState('');
  const [unverified,setUnverified] = useState(false);
  const pending = useRef<DeepSeekConnectionInput | undefined>(undefined);
  const sending = useRef(false);
  const [savedId,setSavedId] = useState<string>();
  async function save() {
    if (sending.current) return;
    sending.current = true; setBusy(true); onBusyChange?.(true); setNotice('');
    try {
      if (savedId) { await onSaved(savedId); return; }
      pending.current ??= {name,provider:'deepseek-official',model,...(secret?{apiKey:secret}:{}),
        thinking,reasoningEffort:effort,maxOutputTokens:tokens,streamIdleTimeoutMs:idleSeconds*1000,
        acknowledgeApiBilling:true,clientRequestId:crypto.randomUUID(),
        ...(connection?{expectedConfigVersion:connection.configVersion??0,expectedRevision:connection.deepseekRevision??0}:{})};
      const c = await api<AgentConnection>(connection?`/deepseek/connections/${connection.id}`:'/deepseek/connections',pending.current);
      setSecret(''); pending.current = undefined; setUnverified(false); setSavedId(c.id);
      setNotice('配置已保存，未调用模型。下一步在原连接检查安装，再查看候选验收。');
      await onSaved(c.id);
    } catch (e) {
      if (pending.current) setUnverified(true);
      setNotice(`${e instanceof Error?e.message:'保存结果暂未取得'}。可核对同一次保存结果，或关闭后重新读取连接列表；请勿重新建号。`);
    } finally { sending.current=false; setBusy(false); onBusyChange?.(false); }
  }
  return <section className="api-managed-card api-connection-form" aria-label="dsh 原生配置候选">
    <header className="api-editor-heading"><h2>{connection?'配置原有 dsh 连接':'dsh 原生调用 · API Key 方式'}</h2>{onCancel&&<button disabled={busy} onClick={onCancel}>关闭配置</button>}</header>
    <p>这是 Apple 芯片 Mac 的原生调用候选，使用本机已安装的 dsh 和你明确选定的官方 API 模型。没有安装时会在后续检查中提示。</p>
    <p><strong>此方式使用 DeepSeek 官方 API 计费，不代表沿用桌面版订阅。</strong>此连接不会自动改用独立账号授权。已有桌面登录也可从“在 Agent 中协作”接入。</p>
    <p>接收地址固定为 <code>https://api.deepseek.com/anthropic</code>。只保存同舟自己的配置；密钥不回显、不存入浏览器、不发给队友或 AI。</p>
    {notice&&<p role={unverified?'alert':'status'}>{notice}</p>}
    <form onSubmit={e=>{e.preventDefault();void save();}}>
      <fieldset disabled={busy||unverified||!!savedId}>
        <label>连接名称<input value={name} maxLength={80} required onChange={e=>setName(e.target.value)}/></label>
        <label>官方模型 ID<input value={model} maxLength={128} required pattern="[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}" autoComplete="off" placeholder="填写本人要使用的准确模型 ID" onChange={e=>setModel(e.target.value)}/></label>
        <small>保存不会替你选择模型，也不证明这个模型或账号可用。</small>
        <label>{selected?'替换 API Key（留空保留原值）':'官方 API Key'}<input type="password" value={secret} required={!selected} maxLength={8192} autoComplete="new-password" spellCheck={false} onChange={e=>setSecret(e.target.value)}/></label>
        <details><summary>输出与等待设置</summary>
          <label>思考模式<select value={thinking} onChange={e=>{const v=e.target.value as 'enabled'|'disabled';setThinking(v);if(v==='disabled')setEffort('off');}}><option value="disabled">关闭</option><option value="enabled">开启（模型须支持）</option></select></label>
          <label>思考档位<select value={effort} disabled={thinking==='disabled'} onChange={e=>setEffort(e.target.value as typeof effort)}>{['off','low','high','max'].map(v=><option key={v} value={v}>{v}</option>)}</select></label>
          <label>最多输出 Token<input type="number" min={1} max={8192} required value={tokens} onChange={e=>setTokens(Number(e.target.value))}/></label>
          <label>无输出等待上限（秒）<input type="number" min={1} max={300} required value={idleSeconds} onChange={e=>setIdleSeconds(Number(e.target.value))}/></label>
          <small>这些设置不代表费用保证；真实任务仍按预览、预算及停止规则执行。</small>
        </details>
        <label className="check-line"><input type="checkbox" checked={ack} required onChange={e=>setAck(e.target.checked)}/>我选择官方 API 方式，了解它与桌面账号／订阅不同；本次只保存，不调用模型。</label>
      </fieldset>
      <div className="tool-actions"><button type="submit" disabled={busy||(!unverified&&!savedId&&(!ack||!name.trim()||!model.trim()||(!selected&&!secret)))}>
        {busy?'正在保存…':savedId?'打开已保存的连接':unverified?'核对上次保存结果':'保存配置（不调用模型）'}</button></div>
    </form>
    <p>现有连接的身份、历史和项目范围保留。改变模型或密钥后须重新检查与验收；保存不开放后台执行。</p>
  </section>;
}

function DeepSeekAccountForm({connection,onSaved,onCancel,onBusyChange}:FormProps){
  const [name,setName]=useState(connection?.name??'我的 dsh'),[model,setModel]=useState(connection?.deepseek?.model??'');
  const [ack,setAck]=useState(false),[busy,setBusy]=useState(false),[loaded,setLoaded]=useState(false),[notice,setNotice]=useState('');
  const [attempt,setAttempt]=useState<DeepSeekAccountAuthorizationView|null>(null);
  const [uncertain,setUncertain]=useState(false),[savedId,setSavedId]=useState<string>();
  const sending=useRef(false),beginRequest=useRef<Record<string,unknown>|undefined>(undefined),saveRequest=useRef<DeepSeekAccountConnectionInput|undefined>(undefined);
  const generation=useRef(0);
  const endpoint='/deepseek/account-authorizations';
  const latest=endpoint+(connection?`?target=${encodeURIComponent(connection.id)}`:'');
  const revisions=connection?{expectedConfigVersion:connection.configVersion??0,expectedRevision:connection.deepseekRevision??0}:{};
  useEffect(()=>{let alive=true;const observed=generation.current;
    void api<DeepSeekAccountAuthorizationView|null>(latest).then(a=>{if(alive&&observed===generation.current){setAttempt(a);setLoaded(true);}})
      .catch(()=>{if(alive&&observed===generation.current)setNotice('未能查回原授权申请，请先核对原结果；不会自动开始新授权。');});
    return()=>{alive=false;};
  },[latest]);
  useEffect(()=>{
    if(!attempt||!['starting','waiting-browser'].includes(attempt.state))return;
    let alive=true;const observed=generation.current;const timer=setTimeout(()=>{
      void api<DeepSeekAccountAuthorizationView>(`${endpoint}/${attempt.id}`).then(a=>{if(alive&&observed===generation.current)setAttempt(a);})
        .catch(()=>{if(alive&&observed===generation.current)setNotice('暂时无法取得授权状态，请手动核对原结果；未重新启动。');});
    },2000);
    return()=>{alive=false;clearTimeout(timer);};
  },[attempt]);
  async function action(work:()=>Promise<void>){
    if(sending.current)return;sending.current=true;generation.current++;setBusy(true);onBusyChange?.(true);setNotice('');
    try{await work();}catch(e){setNotice(e instanceof Error?e.message:'结果暂未取得，请核对原申请');}
    finally{sending.current=false;setBusy(false);onBusyChange?.(false);}
  }
  async function refresh(){await action(async()=>{
    const a=beginRequest.current?await api<DeepSeekAccountAuthorizationView>(endpoint,beginRequest.current):
      await api<DeepSeekAccountAuthorizationView|null>(latest);
    setAttempt(a);setLoaded(true);beginRequest.current=undefined;
  });}
  async function begin(){await action(async()=>{
    beginRequest.current??={clientRequestId:crypto.randomUUID(),...(connection?{target:connection.id}:{}),...revisions,acknowledgeAccountAuthorization:true};
    const a=await api<DeepSeekAccountAuthorizationView>(endpoint,beginRequest.current);
    setAttempt(a);beginRequest.current=undefined;
  });}
  async function save(){await action(async()=>{
    if(savedId){await onSaved(savedId);return;}
    saveRequest.current??={name,model,provider:'deepseek-account',clientRequestId:crypto.randomUUID(),acknowledgeAccountAuthorization:true,
      ...revisions,...(attempt?.state==='authorized'?{authorizationId:attempt.id}:{}),
      thinking:connection?.deepseek?.thinking??'disabled',reasoningEffort:connection?.deepseek?.reasoningEffort??'off',
      maxOutputTokens:connection?.deepseek?.maxOutputTokens??2048,streamIdleTimeoutMs:connection?.deepseek?.streamIdleTimeoutMs??30000};
    try{
      const c=await api<AgentConnection>('/deepseek/account-connections'+(connection?`/${connection.id}`:''),saveRequest.current);
      saveRequest.current=undefined;setUncertain(false);setSavedId(c.id);await onSaved(c.id);
    }catch(e){if(saveRequest.current)setUncertain(true);throw e;}
  });}
  const hasOriginal=!!connection?.deepseekAccount;
  const pending=!!attempt&&['starting','waiting-browser','unknown','authorized'].includes(attempt.state);
  return <section className="api-managed-card api-connection-form" aria-label="dsh 独立账号授权候选">
    <header className="api-editor-heading"><h2>dsh · 独立账号授权</h2>{onCancel&&<button disabled={busy} onClick={onCancel}>关闭配置</button>}</header>
    <p>在这台 Mac 的浏览器完成官方账号授权。只保存同舟自己的授权，不读取桌面登录文件；不能在这里自动换成 API 计费。</p>
    <p>授权有效期 10 分钟。关闭配置后可查回原申请；重启后不会重放。授权成功不代表所选模型、订阅额度或真实任务已经验证。</p>
    {hasOriginal&&<p>原账号：<code>{connection.deepseekAccount!.accountId}</code>。重新授权须使用这个账号，原连接身份和历史保留。</p>}
    {notice&&<p role="alert">{notice}</p>}
    {attempt&&<div role="status"><p>{attempt.detail}</p>
      <p>到期时间：{new Date(attempt.expiresAt).toLocaleTimeString()}</p>
      {attempt.accountId&&<p>已核对账号：<code>{attempt.accountId}</code></p>}
      {attempt.authorizeUrl&&<div className="dsh-authorization-next-step">
        <strong>下一步：打开官方页面，完成本人登录与授权</strong>
        <p>申请已开始，无需再点“开始独立授权”。点击下面的绿色按钮；完成后回到此页查看结果。</p>
        <a className="dsh-authorization-link" href={attempt.authorizeUrl} target="_blank" rel="noopener noreferrer">打开 DeepSeek 官方授权页（新窗口） ↗</a>
      </div>}
      {attempt.state==='expired'&&<p>这次申请已过期。可点击“重新开始授权”，取得新链接后打开官方页面；不会自动重新申请。</p>}
      {attempt.state==='saved'&&attempt.connectionId&&<button disabled={busy} onClick={()=>void action(()=>onSaved(attempt.connectionId!))}>打开已保存的原连接</button>}
    </div>}
    <label className="check-line"><input type="checkbox" checked={ack} disabled={busy||uncertain} onChange={e=>setAck(e.target.checked)}/>我选择独立账号授权，使用本人账号；本次配置不调用模型。</label>
    <div className="tool-actions">
      <button disabled={busy||!loaded||!ack||pending||!!beginRequest.current||uncertain} onClick={()=>void begin()}>
        {attempt?.state==='waiting-browser'?'申请已开始，请打开官方授权页':attempt?.state==='starting'?'正在准备官方授权页…':
          attempt?.state==='authorized'?'账号已授权，请保存配置':attempt?.state==='unknown'?'原申请结果待核实':
          attempt?.state==='expired'?'重新开始授权':hasOriginal?'重新授权原账号':'开始独立授权'}
      </button>
      <button disabled={busy||uncertain} onClick={()=>void refresh()}>核对原申请结果</button>
      {attempt&&attempt.state!=='saved'&&attempt.state!=='cancelled'&&<button disabled={busy||uncertain} onClick={()=>void action(async()=>{
        setAttempt(await api<DeepSeekAccountAuthorizationView>(`${endpoint}/${attempt.id}/cancel`,{}));
      })}>取消本次申请</button>}
    </div>
    <form onSubmit={e=>{e.preventDefault();void save();}}>
      <fieldset disabled={busy||uncertain||!!savedId}>
        <label>连接名称<input value={name} required maxLength={80} onChange={e=>setName(e.target.value)}/></label>
        <label>官方模型 ID<input value={model} required maxLength={128} pattern="[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}" placeholder="填写本人要使用的准确模型 ID" autoComplete="off" onChange={e=>setModel(e.target.value)}/></label>
      </fieldset>
      <p>不会替你选模型。保存后仍需安装检查和候选任务验收，才可由同舟主动调用。</p>
      <button type="submit" disabled={busy||(!uncertain&&!savedId&&(!loaded||!ack||!name.trim()||!model.trim()||(!hasOriginal&&attempt?.state!=='authorized')))}>
        {busy?'正在处理…':savedId?'打开已保存的连接':uncertain?'核对上次保存结果':'保存配置（不调用模型）'}</button>
    </form>
  </section>;
}
