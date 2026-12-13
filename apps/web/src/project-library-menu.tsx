import { useRef, useState } from "react";
import { MoreHorizontal } from "lucide-react";
import { Popover } from "./layers.js";
import { ProjectDialog } from "./project-picker.js";
import type { Project } from "../../../packages/contracts/src/index.js";
import type { ProjectLibrary, ProjectManagement } from "../../../packages/contracts/src/project-library.js";

export function ProjectMenu({project, state, canManage, library, categoryId, onManage, onCategories, onRemove, onOrder}: {
  project: Project; state: ProjectManagement; canManage: boolean; library: ProjectLibrary; categoryId: string | null;
  onManage: (action: string, name?: string) => Promise<void>; onCategories: (categoryIds: string[]) => Promise<void>; onRemove: () => Promise<void>;
  onOrder: (direction: "up" | "down") => Promise<void>;
}) {
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false), [dialog, setDialog] = useState<"rename" | "delete" | "archive" | "categories" | null>(null);
  const [categories, setCategories] = useState<string[]>([]);
  const [name, setName] = useState(project.name), [error, setError] = useState(""), [busy, setBusy] = useState(false);
  const act = async (action: () => Promise<void>) => {
    setBusy(true); setError("");
    try { await action(); setDialog(null); setOpen(false); } catch (e: any) { setError(e.message); } finally { setBusy(false); }
  };
  return <>
    <button ref={anchor} className="tree-project-menu" aria-label={`管理项目：${project.name} · ${project.id.slice(0,6)}`} title="项目操作" onClick={() => {setOpen(!open); setError("");}}><MoreHorizontal size={16}/></button>
    <Popover open={open} onClose={() => setOpen(false)} anchor={anchor} label={`项目操作：${project.name}`} className="task-menu-popover">
      <div className="task-action-menu">
        <strong>{project.name}</strong>
        {error && <p role="alert">{error}</p>}
        {!state.deleted && <>
          <button onClick={()=>{setCategories(library.categories.filter(c=>c.projectIds.includes(project.id)).map(c=>c.id));setOpen(false);setDialog("categories");}}>管理所属分类</button>
          {categoryId && <button disabled={busy} onClick={()=>void act(onRemove)}>从此分类移除</button>}
          <div className="project-order-actions"><button disabled={busy} onClick={() => void act(() => onOrder("up"))}>上移项目</button><button disabled={busy} onClick={() => void act(() => onOrder("down"))}>下移项目</button></div>
          {canManage && <>
            <button onClick={() => {setName(project.name); setOpen(false); setDialog("rename");}}>重命名项目</button>
            {state.archived ? <button disabled={busy} onClick={() => void act(() => onManage("unarchive"))}>恢复归档项目</button> : <button onClick={() => {setOpen(false); setDialog("archive");}}>归档项目</button>}
            <button className="danger" onClick={() => {setOpen(false); setDialog("delete");}}>删除项目到回收站</button>
          </>}
          {!canManage && <small className="muted">分类仅影响你的列表；项目由负责人管理。</small>}
        </>}
        {state.deleted && canManage && <button disabled={busy} onClick={() => void act(() => onManage("restore"))}>恢复项目</button>}
      </div>
    </Popover>
    {dialog && <ProjectDialog title={dialog === "categories" ? "管理所属分类" : dialog === "rename" ? "重命名项目" : dialog === "archive" ? "归档项目" : "删除项目"} description={dialog === "categories" ? "可同时勾选多个分类，只影响你的列表。" : "先核对项目和影响范围，再确认操作。"} danger={dialog === "delete"} onClose={() => {if (!busy) setDialog(null);}} footer={<>
      <button disabled={busy} onClick={() => setDialog(null)}>取消</button><button className={dialog === "delete" ? "danger" : "primary"} disabled={busy || (dialog === "rename" && !name.trim())} onClick={() => void act(() => dialog === "categories" ? onCategories(categories) : onManage(dialog, dialog === "rename" ? name : undefined))}>{busy ? "处理中…" : dialog === "categories" ? "保存所属分类" : dialog === "rename" ? "保存项目名称" : dialog === "archive" ? "确认归档项目" : "确认删除项目"}</button>
    </>}>
      <div className="library-summary"><strong>{project.name}</strong><small>{project.visibility === "private" ? "个人项目" : "共享项目"} · {project.id.slice(0,8)}</small></div>
      {dialog === "categories" ? <div className="library-category-choices">{library.categories.map(c=><label key={c.id}><input type="checkbox" checked={categories.includes(c.id)} disabled={busy} onChange={e=>setCategories(old=>e.target.checked?[...old,c.id]:old.filter(x=>x!==c.id))}/>{c.name}</label>)}<small className="muted">不选择分类时，项目显示在“未分类”。{!library.categories.length && "请先在左栏创建分类。"}</small></div> : dialog === "rename" ? <label>项目名称<input maxLength={100} value={name} onChange={e => setName(e.target.value)}/></label> : <>
        <div className="library-summary"><strong>保留什么</strong><p>子对话、资料、成果和历史记录完整保留，可从{dialog === "archive" ? "归档项目" : "项目回收站"}恢复。</p></div>
        <p className="library-warning">{dialog === "archive" ? "归档后只保留历史读取，恢复后才能继续工作。" : "成员将失去此项目访问权；只有负责人可以从回收站恢复。"}待确认请求、未使用邀请和持续授权失效，恢复不会重新启动 AI。</p>
      </>}
      {error && <p role="alert">{error}</p>}
    </ProjectDialog>}
  </>;
}

export function CategoryMenu({name, onAction}: {name: string; onAction: (action: "rename" | "delete" | "up" | "down") => void}) {
  const anchor = useRef<HTMLButtonElement>(null), [open, setOpen] = useState(false);
  return <>
    <button ref={anchor} className="category-menu" aria-label={`管理分类：${name}`} onClick={() => setOpen(!open)}><MoreHorizontal size={14}/></button>
    <Popover open={open} onClose={() => setOpen(false)} anchor={anchor} label={`分类操作：${name}`} className="task-menu-popover">
      <div className="task-action-menu"><strong>{name}</strong>{([['rename','编辑分类'],['up','上移分类'],['down','下移分类'],['delete','移除分类']] as const).map(([action, label]) => <button key={action} onClick={() => {setOpen(false); onAction(action);}}>{label}</button>)}</div>
    </Popover>
  </>;
}
