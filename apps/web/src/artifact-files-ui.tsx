import {useState} from 'react';
import type {CodeVersion} from '../../../packages/contracts/src/index.js';
import './artifact-files-ui.css';
export function ArtifactFiles({version,editable,onRevision,onSave}:{version:CodeVersion;editable:boolean;onRevision:(text:string)=>void;onSave:(file:{path:string;content:string})=>Promise<unknown>}){
 const [path,setPath]=useState(version.files[0]?.path??''),[editing,setEditing]=useState(false),[content,setContent]=useState(''),[request,setRequest]=useState(''),[busy,setBusy]=useState(false),[notice,setNotice]=useState('');
 const file=version.files.find(f=>f.path===path);
 function prepare(){if(!file||!request.trim())return;const excerpt=file.content.slice(0,3500);onRevision(`基于固定版本 ${version.id}\n版本 SHA-256：${version.hash}\n文件：${file.path}\n文件 SHA-256：${file.hash}\n修订要求：${request.trim()}\n固定正文${excerpt.length<file.content.length?'（开头摘录，完整文件仍以此固定版本为准）':''}：\n${excerpt}`);setNotice('修订要求已准备到工作对话；请查看预览后确认。');}
 return <section className="artifact-files" aria-label="固定版本文件">
  <label>查看文件<select aria-label="查看成果文件" value={path} disabled={editing} onChange={e=>{setPath(e.target.value);setNotice('');}}>{version.files.map(f=><option key={f.path} value={f.path}>{f.path}</option>)}</select></label>
  {file&&<><p className="artifact-file-identity">{file.path} · SHA-256 {file.hash.slice(0,16)}</p>
   {editing?<><label>文件内容<textarea aria-label="编辑成果文件" value={content} maxLength={200000} disabled={busy} spellCheck={false} onChange={e=>setContent(e.target.value)}/></label>
    <div className="artifact-file-actions"><button disabled={busy} onClick={()=>{setBusy(true);setNotice('');void onSave({path:file.path,content}).then(()=>{setEditing(false);setNotice('已保存新版本；请验证后再采纳。');}).catch(e=>setNotice(e.message)).finally(()=>setBusy(false));}}>保存为新版本</button><button disabled={busy} onClick={()=>setEditing(false)}>取消编辑</button></div></>:<pre className="artifact-file-content" tabIndex={0}>{file.content}</pre>}
   {editable&&!editing&&<button onClick={()=>{setContent(file.content);setEditing(true);setNotice('');}}>编辑此文件</button>}
   <label>让 Agent 修改<textarea aria-label="文件修订要求" value={request} maxLength={1000} onChange={e=>setRequest(e.target.value)} placeholder="说明希望怎样修改这个文件"/></label>
   <button disabled={!request.trim()||busy||editing} onClick={prepare}>基于此文件准备修订</button>
  </>}{notice&&<p role="status">{notice}</p>}
 </section>;
}
