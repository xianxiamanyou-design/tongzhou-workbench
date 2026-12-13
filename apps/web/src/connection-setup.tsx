import {useEffect,useState} from 'react';
import {api} from './main.js';
type Item={id:string;name:string;agent:string;model?:string;status:string;checkedAt?:string;guide:string;note:string;canCheck:boolean};
type View={connections:Item[]};
type Preference={agent:string;name:string;model?:string;guide:string;matches:{id:string;name:string}[]};
export function ConnectionSetupPanel({openConnection,onChanged,unsupportedIds=[]}:{openConnection:(id:string)=>void;onChanged:()=>Promise<void>;unsupportedIds?:string[]}){
 const [view,setView]=useState<View>(),[busy,setBusy]=useState(false),[notice,setNotice]=useState(''),[preferences,setPreferences]=useState<Preference[]>([]);
 const load=()=>api<View>('/connection-setup').then(setView);
 useEffect(()=>{void load().catch(()=>setNotice('无法读取连接状态，请重新打开此页。'));},[]);
 async function check(id:string){setBusy(true);try{const r=await api<View&{message:string}>('/connection-setup/check',{id});setView(r);setNotice(r.message);await onChanged();}catch(e:any){setNotice(e.message);}finally{setBusy(false);}}
 async function download(){setBusy(true);try{const data=await api('/connection-setup/preferences');const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}));const a=document.createElement('a');a.href=url;a.download='同舟连接偏好.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}catch(e:any){setNotice(e.message);}finally{setBusy(false);}}
 async function read(file:File){setBusy(true);setPreferences([]);try{if(file.size>32768)throw Error('偏好文件最多32 KiB');const r=await api<{connections:Preference[];notice:string}>('/connection-setup/preview',JSON.parse(await file.text()));setPreferences(r.connections);setNotice(r.notice);}catch(e:any){setNotice(e.message);}finally{setBusy(false);}}
 async function apply(p:Preference,id:string){if(!id)return;setBusy(true);try{const {agent,name,model}=p;await api('/connection-setup/apply',{connectionId:id,preference:{agent,name,model}});await load();await onChanged();setNotice('已应用昵称与模型偏好；未修改授权或启动任务。');}catch(e:any){setNotice(e.message);}finally{setBusy(false);}}
 return <section className="connection-setup"><h2>连接自助与换机</h2><p>重启后不必重新添加连接。先检查原连接；只有登录失效才重新登录。检查可能联系官方服务，但不发送任务正文。</p>
 {notice&&<p role="status">{notice}</p>}
 <div className="tool-actions"><button onClick={()=>openConnection('product:devices')}>打开我的设备 · 配对与核对</button><button onClick={()=>openConnection('product:add')}>添加新连接</button></div>
 <h3>本机恢复检查</h3>
 {view?.connections.map(c=><details key={c.id}><summary>{c.name} · {unsupportedIds.includes(c.id)?'未适配此系统':{checked:'已有检查记录',needs_check:'需要检查',disabled:'已停用',verification_required:'需要核验'}[c.status]}</summary>
 <p>{unsupportedIds.includes(c.id)?'历史 Mac 连接未适配当前系统，旧检查记录不能用于此系统。请通过添加连接登记当前设备，不复制旧电脑登录或验收证明。':c.note}</p>{!unsupportedIds.includes(c.id)&&<p>{c.guide}</p>}{c.checkedAt&&<small>最近检查：{new Date(c.checkedAt).toLocaleString()}</small>}
 <div className="actions">{!unsupportedIds.includes(c.id)&&<button disabled={busy||!c.canCheck} onClick={()=>void check(c.id)}>检查并恢复连接</button>}<button onClick={()=>openConnection(c.id)}>打开连接设置</button></div></details>)}
 {!view&&<p>正在读取连接…</p>}
 {view&&!view.connections.length&&<p>还没有连接。原生 Agent 需主机所有者准备；自己的 API 可从“添加模型 API”开始。</p>}
 <details><summary>首次配置与换电脑</summary><ol><li>在目标 Mac 或 Windows 准备同舟源码及运行环境，并从“添加连接”登记本人设备；Windows 当前仅准备 Codex。网页账号或平台链接不能代替源码和环境。</li><li>实际检查与执行前准备受支持的官方 CLI，由你完成官方登录；API 使用自己的 Key。不要把密码或 Key 发到聊天。</li><li>导入下方连接偏好，选择已检查的本机连接。项目与成果另用完整备份恢复。</li><li>独立完成目标设备要求的检查、验收和执行许可，重新核对共享项目授权；停止、恢复和换机都不会自动继续 AI 任务。</li></ol><p>ZCode 独立 Host 和 Qoder 安全证据需在对应机器核验；本页不会绕过检查或代购套餐。</p></details>
 <details><summary>迁移连接偏好（不含凭据）</summary><p>仅含昵称、产品和模型；不含地址、Key、登录资料、项目正文或授权。请勿将秘密写在昵称里。</p>
 <button disabled={busy} onClick={()=>void download()}>下载连接偏好</button><label>导入偏好文件<input aria-label="导入连接偏好" disabled={busy} type="file" accept=".json,application/json" onChange={e=>{const f=e.target.files?.[0];if(f)void read(f);e.target.value='';}}/></label>
 {preferences.map((p,i)=><div key={i}><strong>{p.name}</strong><p>{p.agent} · {p.model??'未选择模型'}</p><p>{p.guide}</p>{p.matches.length?<label>应用到已有连接<select disabled={busy} value="" onChange={e=>void apply(p,e.target.value)}><option value="">选择明确目标后应用…</option>{p.matches.map(m=><option key={m.id} value={m.id}>{m.name}</option>)}</select></label>:<p>尚无对应连接，请先添加并完成检查；不会自动创建或绑定凭据。</p>}</div>)}
 </details></section>;
}
