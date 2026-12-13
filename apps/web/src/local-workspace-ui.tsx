import { useEffect, useState } from 'react';
import { api } from './main.js';
type Workspace={id:string;deviceId:string;files:{path:string;writable:boolean}[];baseManifestHash:string};
export function LocalWorkspacePanel({taskId,onChanged}:{taskId:string;onChanged:()=>void}){
  const [items,setItems]=useState<Workspace[]>([]),[devices,setDevices]=useState<{id:string;name:string;online:boolean}[]>([]);
  const [selected,setSelected]=useState(''),[path,setPath]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState('');
  const load=async()=>{const [workspaces,ds]=await Promise.all([api<Workspace[]>('/local-workspaces'),api<any[]>('/devices')]);setItems(workspaces);setDevices(ds);};
  useEffect(()=>{void load().catch(e=>setError(e.message));},[taskId]);
  const workspace=items.find(w=>w.id===selected);
  return <section className="local-workspace-panel" aria-label="本机文件与工作副本"><h3>本机文件与工作副本</h3>
    <p>原件留在你的电脑。Agent修改独立副本，朋友只能看到你选中的资料和提交成果。采纳后仍须你在本机确认写回。</p>
    <p>首次请在同舟设备端选择“本机工作副本”并选择目录、文件及保存位置。登记并确认共享后，在这里刷新。</p>
    <p>共同编辑的文稿先保存为固定版本并采纳，再到本机窗口选择“取回已采纳文稿…”。查看差异后由目录所有者确认写回；朋友采纳不会自动修改你的电脑。</p>
    {error&&<p role="alert">{error}</p>}<button disabled={busy} onClick={()=>void load().catch(e=>setError(e.message))}>刷新我的目录</button>
    {!items.length&&<p>还没有共享目录。不会自动读取或上传电脑中的文件。</p>}
    <label>已登记目录<select value={selected} onChange={e=>{setSelected(e.target.value);setPath('');}}><option value="">选择设备上的目录</option>{items.map(w=><option key={w.id} value={w.id}>{devices.find(d=>d.id===w.deviceId)?.name??'已配对电脑'} · {w.files.map(f=>f.path).join('、')}</option>)}</select></label>
    <label>这次修改的文稿<select value={path} onChange={e=>setPath(e.target.value)}><option value="">选择本人允许修改的文件</option>{workspace?.files.filter(f=>f.writable&&/\.(md|txt)$/i.test(f.path)).map(f=><option key={f.path} value={f.path}>{f.path}</option>)}</select></label>
    <button disabled={busy||!selected||!path} onClick={async()=>{setBusy(true);setError('');try{await api(`/tasks/${taskId}/local-workspace`,{bindingId:selected,documentPath:path});onChanged();setError('已将选定文稿保存为固定基础版本；原件未改动。任务需选择同一设备的Agent。');}catch(e:any){setError(e.message);}finally{setBusy(false);}}}>使用这份文稿作为基础</button>
  </section>;
}
