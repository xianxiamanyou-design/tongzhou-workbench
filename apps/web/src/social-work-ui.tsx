import React, {useEffect,useState,useRef} from 'react';
import {X,FolderPlus,Link2} from 'lucide-react';
import {api} from './main.js';
import {ModalPanel} from './layers.js';
import {subscribePageEvents} from './page-events.js';
import {socialError, type TogetherContext} from './social-ui.js';
import type {SocialFriends,SocialWorkCard} from '../../../packages/contracts/src/social.js';
import type {Project,Task,CodeVersion} from '../../../packages/contracts/src/index.js';
import type {SocialWorkPreviewView,SocialWorkResult,ProjectUserInvitationView} from '../../../packages/contracts/src/social-work.js';
import './social-work-ui.css';
function Panel({title,onClose,children,busy=false}:{title:string;onClose:()=>void;children:React.ReactNode;busy?:boolean}) {
  return <ModalPanel label={title} onClose={()=>{if(!busy)onClose();}} className="social-dialog social-work-dialog"><header><h2>{title}</h2><button type="button" className="icon-button" aria-label={`关闭${title}`} disabled={busy} onClick={onClose}><X size={19}/></button></header>{children}</ModalPanel>;
}
export function SocialWorkDialog({context,onClose,onOpenProject}:{context:TogetherContext;onClose:()=>void;onOpenProject:(id:string)=>void}) {
  const [friends,setFriends]=useState<SocialFriends>();const [projects,setProjects]=useState<Project[]>([]);
  const [mode,setMode]=useState<'new'|'existing'>('new'),[projectId,setProjectId]=useState(''),[name,setName]=useState('我们的共同工作');
  const [users,setUsers]=useState(context.userIds),[messages,setMessages]=useState((context.selectedMessages??[]).filter(m=>m.text).map(m=>m.id)),[files,setFiles]=useState<string[]>([]);
  const [preview,setPreview]=useState<SocialWorkPreviewView>(),[result,setResult]=useState<SocialWorkResult>(),[busy,setBusy]=useState(false),[error,setError]=useState('');
  useEffect(()=>{let alive=true;void Promise.all([api<SocialFriends>('/social/friends'),api<Project[]>('/projects'),api<any>('/session')]).then(([fs,ps,session])=>{if(!alive)return;setFriends(fs);setUsers(context.userIds.filter(id=>fs.friends.some(f=>f.userId===id)));setProjects(ps.filter(p=>p.ownerId===session.user.id));}).catch(e=>alive&&setError(socialError(e)));return()=>{alive=false;};},[]);
  const toggle=(ids:string[],key:string)=>ids.includes(key)?ids.filter(x=>x!==key):[...ids,key];
  async function prepare(){setBusy(true);setError('');try{setPreview(await api('/social/work/preview',{mode,...(mode==='new'?{name}:{projectId}),userIds:users,conversationId:context.conversationId,messageIds:messages,attachmentIds:files,shareCard:!!context.conversationId}));}catch(e:any){setError(socialError(e));}finally{setBusy(false);}}
  async function confirm(){if(!preview)return;setBusy(true);setError('');try{setResult(await api(`/social/work/previews/${preview.id}/confirm`,{confirmed:true}));}catch(e:any){setError(socialError(e)+'；请使用同一预览再次确认，平台会核对是否已经完成。');}finally{setBusy(false);}}
  const plainFiles=(context.selectedMessages??[]).flatMap(m=>m.attachments).filter(f=>/\.(txt|md|markdown|csv)$/i.test(f.name));
  return <Panel title="一起工作" onClose={onClose} busy={busy}>{error&&<p role="alert" className="social-work-error">{error}</p>}
    {result?<><div className="social-work-success"><FolderPlus size={28}/><h3>项目已准备好</h3><p>已发送 {result.invitations.length} 份站内邀请。朋友点击接受后加入，未启动 AI。</p>{result.source&&<p>选中的聊天内容已保存为固定项目资料。</p>}</div><button className="primary" onClick={()=>{onOpenProject(result.project.id);onClose();}}>进入项目</button></>:preview?<><p className="social-work-step">确认共同工作</p><h3>{preview.projectName}</h3><p>协作者：{preview.collaborators.map(p=>p.name).join('、')||'暂不邀请，之后可添加'}</p><p className="social-work-disclosure">{preview.disclosure}</p>{preview.source&&<details open><summary>将转存的资料 · {preview.source.name}</summary><pre className="social-work-source">{preview.source.content}</pre><small>只复制这里明确展示的内容，不会自动把整段聊天交给 AI。</small></details>}<div className="social-work-actions"><button disabled={busy} onClick={()=>setPreview(undefined)}>返回修改</button><button disabled={busy} className="primary" onClick={()=>void confirm()}>{busy?'正在准备…':preview.privateProject?'确认转共享并邀请':'确认创建或邀请'}</button></div></>:<div className="social-work-form">
      <p>把商量好的事情放进项目。朋友接受邀请后就能一起查看、讨论和交付成果。</p>
      <label>工作项目<select value={mode} onChange={e=>setMode(e.target.value as typeof mode)}><option value="new">新建共享项目</option><option value="existing">使用我负责的项目</option></select></label>
      {mode==='new'?<label>项目名称<input value={name} maxLength={100} onChange={e=>setName(e.target.value)}/></label>:<label>选择项目<select value={projectId} onChange={e=>setProjectId(e.target.value)}><option value="">请选择项目</option>{projects.map(p=><option key={p.id} value={p.id}>{p.name}{p.visibility==='private'?'（私人，需转共享）':''}</option>)}</select></label>}
      <fieldset><legend>邀请自己的好友</legend>{!friends?<p>正在读取好友…</p>:friends.friends.length?friends.friends.map(f=><label className="social-work-check" key={f.userId}><input type="checkbox" checked={users.includes(f.userId)} onChange={()=>setUsers(toggle(users,f.userId))}/>{f.nickname}</label>):<p>先添加好友，之后可从这里邀请。</p>}</fieldset>
      {!!context.selectedMessages?.length&&<fieldset><legend>转存到项目的聊天资料</legend>{context.selectedMessages.filter(m=>m.text).map(m=><label className="social-work-check" key={m.id}><input type="checkbox" checked={messages.includes(m.id)} onChange={()=>setMessages(toggle(messages,m.id))}/><span>{m.author.nickname}：{m.text.slice(0,120)}</span></label>)}{plainFiles.map(f=><label className="social-work-check" key={f.id}><input type="checkbox" checked={files.includes(f.id)} onChange={()=>setFiles(toggle(files,f.id))}/>{f.name}（纯文本）</label>)}<small>图片、Office 和 PDF 保留在聊天里，暂不自动解析。</small></fieldset>}
      <button className="primary" disabled={busy||!friends||(mode==='existing'&&!projectId)} onClick={()=>void prepare()}>{busy?'正在准备预览…':'查看预览'}</button>
    </div>}
  </Panel>;
}
export function AdmissionPanel({token,onCancel,onJoined}:{token:string;onCancel:()=>void;onJoined:(result:{user:any;csrf:string})=>void}) {
  const [preview,setPreview]=useState<any>(),[username,setUsername]=useState(''),[password,setPassword]=useState(''),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  useEffect(()=>{let live=true;void api('/account-invitations/preview',{token}).then(v=>live&&setPreview(v)).catch(e=>live&&setError(socialError(e)));return()=>{live=false;};},[token]);
  async function submit(e:React.FormEvent){e.preventDefault();setBusy(true);setError('');try{onJoined(await api('/account-invitations/accept',{token,username,password}));}catch(e:any){setError(socialError(e));}finally{setBusy(false);}}
  return <form className="login-card" onSubmit={e=>void submit(e)}><h1>欢迎登上同舟</h1>{preview&&<><p>{preview.label}</p><p>{preview.disclosure}</p></>}{error&&<p role="alert">{error}</p>}<label>你的昵称<input autoComplete="username" value={username} onChange={e=>setUsername(e.target.value)} required/></label><label>登录密码<input type="password" minLength={6} autoComplete="new-password" value={password} onChange={e=>setPassword(e.target.value)} required/></label><button className="primary" disabled={busy||!preview?.capacityAvailable}>{busy?'正在建号…':'创建账号并进入'}</button><button type="button" onClick={onCancel}>返回登录</button></form>;
}
export function AccountInvitationPanel({onClose}:{onClose:()=>void}) {
  const [items,setItems]=useState<any[]>([]),[currentInvite,setCurrentInvite]=useState<{id:string;url:string}>(),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  const refresh=()=>api<any[]>('/account-invitations').then(setItems);
  useEffect(()=>{void refresh().catch(e=>setError(socialError(e)));},[]);
  async function create(){setBusy(true);setError('');try{const value=await api<{id:string;linkPath:string}>('/account-invitations',{});setCurrentInvite({id:value.id,url:location.origin+value.linkPath});await refresh();}catch(e:any){setError(socialError(e));}finally{setBusy(false);}}
  async function revoke(invitationId:string){
    setBusy(true);setError('');
    try{
      await api(`/account-invitations/${invitationId}/revoke`,{});
      setItems(values=>values.filter(value=>value.id!==invitationId));
      setCurrentInvite(value=>value?.id===invitationId?undefined:value);
      try{await refresh();}catch{setError('邀请已撤销，但列表刷新失败，请重新打开确认。');}
    }catch(e:any){setError(socialError(e));}finally{setBusy(false);}
  }
  return <Panel title="邀请朋友加入同舟" onClose={onClose} busy={busy}><p>生成一份七天内有效、只能使用一次的建号邀请。朋友打开链接即可创建自己的账号。</p><p>本机地址只能在这台电脑打开；跨电脑试用需要大家访问同一个云端入口。</p>{error&&<p role="alert" className="social-work-error">{error}</p>}<button className="primary" disabled={busy} onClick={()=>void create()}>生成建号邀请</button>{currentInvite&&<label className="social-work-copy">邀请链接<input readOnly value={currentInvite.url}/><button onClick={()=>void navigator.clipboard.writeText(currentInvite.url).catch(()=>setError('复制失败，请选中链接手动复制。'))}><Link2 size={14}/>复制链接</button><small>请发送给想邀请的朋友，勿公开发布。</small></label>}{items.filter(x=>x.state==='pending'&&Date.parse(x.expiresAt)>Date.now()).map(x=><div className="social-work-invite" key={x.id}><span>{x.label}<small>{new Date(x.expiresAt).toLocaleString('zh-CN')} 到期</small></span><button disabled={busy} onClick={()=>void revoke(x.id)}>撤销</button></div>)}</Panel>;
}
export function ProjectInvitationInbox({onOpenProject}:{onOpenProject:(id:string)=>void}) {
  const [items,setItems]=useState<ProjectUserInvitationView[]>([]),[actor,setActor]=useState(''),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  useEffect(()=>{let live=true;const refresh=()=>void Promise.all([api<ProjectUserInvitationView[]>('/social/project-invitations'),api<any>('/session')]).then(([v,s])=>{if(live){setItems(v);setActor(s.user.id);}}).catch(e=>live&&setError(socialError(e)));refresh();const unsubscribe=subscribePageEvents('/api/social/events',{onRefresh:refresh,onOpen:refresh});return()=>{live=false;unsubscribe();};},[]);
  async function decide(item:ProjectUserInvitationView,action:'accept'|'reject'|'cancel'){setBusy(true);setError('');try{await api(`/social/project-invitations/${item.id}/${action}`,{});setItems(items.filter(x=>x.id!==item.id));if(action==='accept')onOpenProject(item.projectId);}catch(e:any){setError(socialError(e));}finally{setBusy(false);}}
  return <>{error&&<p role="alert" className="social-work-error">{error}</p>}{items.length>0&&<h2>一起工作的邀请</h2>}{items.map(item=><div className="social-request" key={item.id}><strong>{item.projectName}</strong><small>{item.toUserId===actor?`${item.fromName} 邀请你一起工作`:`已邀请 ${item.toName}`}</small><p>{item.disclosure}</p><div className="social-row-actions">{item.toUserId===actor?<><button disabled={busy} onClick={()=>void decide(item,'reject')}>拒绝</button><button className="primary" disabled={busy} onClick={()=>void decide(item,'accept')}>接受并打开项目</button></>:<button disabled={busy} onClick={()=>void decide(item,'cancel')}>撤销邀请</button>}</div></div>)}</>;
}
export function WorkCardChooser({conversationId,onClose,onShared}:{conversationId:string;onClose:()=>void;onShared?:()=>void}) {
  const [projects,setProjects]=useState<Project[]>([]),[tasks,setTasks]=useState<Task[]>([]),[versions,setVersions]=useState<CodeVersion[]>([]);
  const [projectId,setProjectId]=useState(''),[taskId,setTaskId]=useState(''),[versionId,setVersionId]=useState(''),[kind,setKind]=useState<SocialWorkCard['kind']>('project'),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  useEffect(()=>{let alive=true;void api<any>('/home').then(v=>{if(alive){setProjects(v.projects);setTasks(v.tasks);}}).catch(e=>alive&&setError(socialError(e)));return()=>{alive=false;};},[]);
  useEffect(()=>{let alive=true;setVersions([]);setVersionId('');if(taskId)void api<any>(`/tasks/${encodeURIComponent(taskId)}`).then(v=>alive&&setVersions(v.versions)).catch(e=>alive&&setError(socialError(e)));return()=>{alive=false;};},[taskId]);
  const pendingCard=useRef<{key:string;clientId:string}|undefined>(undefined);
  async function send(){if(busy)return;const workCard={kind,projectId,title:'工作内容',...(kind!=='project'?{taskId}:{}),...(kind==='version'?{versionId}:{})};const key=JSON.stringify(workCard);if(pendingCard.current?.key!==key)pendingCard.current={key,clientId:crypto.randomUUID()};setBusy(true);setError('');try{await api(`/social/conversations/${conversationId}/messages`,{clientId:pendingCard.current!.clientId,text:'分享工作内容',workCard});onShared?.();onClose();}catch(e:any){setError(socialError(e)+' 重试会核对原卡片，避免重复。');}finally{setBusy(false);}}
  return <Panel title="分享工作内容" onClose={onClose} busy={busy}><p>分享卡片只提供入口。朋友仍需有项目权限才能打开，固定成果卡片始终对应你选中的版本。</p>{error&&<p role="alert" className="social-work-error">{error}</p>}<div className="social-work-form"><label>分享类型<select value={kind} onChange={e=>setKind(e.target.value as typeof kind)}><option value="project">项目</option><option value="task">任务</option><option value="version">固定成果</option></select></label><label>项目<select value={projectId} onChange={e=>{setProjectId(e.target.value);setTaskId('');}}><option value="">请选择</option>{projects.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label>{kind!=='project'&&<label>任务<select value={taskId} onChange={e=>setTaskId(e.target.value)}><option value="">请选择</option>{tasks.filter(t=>t.projectId===projectId).map(t=><option key={t.id} value={t.id}>{t.title}</option>)}</select></label>}{kind==='version'&&<label>固定成果<select value={versionId} onChange={e=>setVersionId(e.target.value)}><option value="">请选择</option>{versions.map((v,i)=><option key={v.id} value={v.id}>第 {i+1} 版 · {v.id.slice(0,8)}</option>)}</select></label>}<button className="primary" disabled={busy||!projectId||(kind!=='project'&&!taskId)||(kind==='version'&&!versionId)} onClick={()=>void send()}>发送卡片</button></div></Panel>;
}
