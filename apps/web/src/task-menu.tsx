import { useRef, useState } from "react";
import { MoreHorizontal } from "lucide-react";
import { Popover, ModalPanel } from "./layers.js";
import type { Task } from "../../../packages/contracts/src/index.js";
export type NavigationState = {taskId:string;revision:number;archived:boolean;deleted:boolean;preference:{pinned:boolean;unread:boolean}};
export function TaskMenu({task,state,canManage,onAction}:{task:Task;state:NavigationState;canManage:boolean;onAction:(action:string,title?:string)=>Promise<void>}) {
  const anchor=useRef<HTMLButtonElement>(null);
  const [open,setOpen]=useState(false),[dialog,setDialog]=useState<"rename"|"delete"|null>(null),[title,setTitle]=useState(task.title),[error,setError]=useState(""),[busy,setBusy]=useState(false);
  const act=async(action:string)=>{setBusy(true);setError("");try{await onAction(action,action==="rename"?title:undefined);setDialog(null);setOpen(false);}catch(e:any){setError(e.message);}finally{setBusy(false);}};
  return <>
    <button ref={anchor} className="tree-task-menu" disabled={busy} aria-label={`管理对话：${task.title}`} title="管理对话" onClick={()=>{setOpen(!open);setError("");}}><MoreHorizontal size={15}/></button>
    <Popover open={open} onClose={()=>setOpen(false)} anchor={anchor} label={`对话操作：${task.title}`} className="task-menu-popover">
      <div className="task-action-menu">
        <strong>{task.title}</strong>
        {error&&<p role="alert">{error}</p>}
        {!state.deleted&&<>
          <button disabled={busy} onClick={()=>void act(state.preference.pinned?"unpin":"pin")}>{state.preference.pinned?"取消置顶":"置顶"}</button>
          <button disabled={busy} onClick={()=>void act(state.preference.unread?"read":"unread")}>{state.preference.unread?"标为已读":"标为未读"}</button>
          {canManage&&<>
            <button disabled={busy} onClick={()=>{setTitle(task.title);setOpen(false);setDialog("rename");}}>重命名</button>
            <button disabled={busy} onClick={()=>void act(state.archived?"unarchive":"archive")}>{state.archived?"取消归档":"归档"}</button>
            <button className="danger" disabled={busy} onClick={()=>{setOpen(false);setDialog("delete");}}>删除到回收站</button>
          </>}
        </>}
        {state.deleted&&canManage&&<button disabled={busy} onClick={()=>void act("restore")}>恢复对话</button>}
      </div>
    </Popover>
    {dialog&&<ModalPanel onClose={()=>{if(!busy)setDialog(null);}} label={dialog==="rename"?"重命名对话":"删除对话"}>
      <h2>{dialog==="rename"?"重命名对话":"删除对话"}</h2>
      {dialog==="rename"?<label>对话名称<input value={title} maxLength={200} onChange={e=>setTitle(e.target.value)}/></label>:<p>将“{task.title}”移入回收站。固定成果与历史记录保留；待确认请求失效，恢复不会重新启动 AI。</p>}
      {error&&<p role="alert">{error}</p>}
      <div className="button-row"><button disabled={busy} onClick={()=>setDialog(null)}>取消</button><button disabled={busy||(dialog==="rename"&&!title.trim())} onClick={()=>void act(dialog!)}>{busy?"处理中…":dialog==="rename"?"保存名称":"确认移入回收站"}</button></div>
    </ModalPanel>}
  </>;
}
