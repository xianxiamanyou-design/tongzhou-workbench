import { useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Folder, MessageCircle, Plus, FolderPlus, ListFilter } from "lucide-react";
import type { Project, Task, ExecutionRequest, PlanVersion } from "../../../packages/contracts/src/index.js";
import { api } from "./main.js";
import { TaskMenu, type NavigationState } from "./task-menu.js";
import type { ProjectLibraryCommand, ProjectLibrarySnapshot } from "../../../packages/contracts/src/project-library.js";
import { ProjectMenu, CategoryMenu } from "./project-library-menu.js";
import { ProjectDialog, ProjectPicker } from "./project-picker.js";
import "./project-library.css";

/** Navigation only: selecting a row never creates work or starts an Agent. */
export function ProjectNavigation({ projects, tasks, workspaceMode, selectedProject, selectedTask, chat, search, requests, userId, pendingProjects, onProject, onTask, onChat, onNew, onChanged }: {
  projects: Project[]; tasks: Task[]; selectedProject: string; selectedTask: string; chat: boolean; search: string;
  workspaceMode: "personal" | "shared";
  requests: ExecutionRequest[]; userId: string;
  pendingProjects: Record<string,number>;
  onProject: (id: string) => void; onTask: (task: Task) => void; onChat: (id: string) => void; onNew: (id: string) => void;
  onChanged:()=>Promise<void>;
}) {
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set([selectedProject]));
  const [snapshot, setSnapshot] = useState<ProjectLibrarySnapshot>(), [scope, setScope] = useState("active");
  const [dialog, setDialog] = useState<{kind: "create" | "rename" | "delete" | "batch"; id?: string; name?: string}>();
  const [categoryName, setCategoryName] = useState(""), [batch, setBatch] = useState<string[]>([]), [targetCategory, setTargetCategory] = useState("");
  const [busy, setBusy] = useState(false), [notice, setNotice] = useState(""), [dragging, setDragging] = useState(""), [dropTarget, setDropTarget] = useState("");
  const [management,setManagement]=useState<NavigationState[]>([]),[filter,setFilter]=useState("active"),[error,setError]=useState("");
  const load=()=>api<NavigationState[]>("/task-management").then(setManagement);
  const loadLibrary = () => api<ProjectLibrarySnapshot>("/project-library").then(setSnapshot);
  useEffect(() => {let current = true; void api<ProjectLibrarySnapshot>("/project-library").then(v => {if(current) setSnapshot(v);}).catch(e => {if(current) setError(e.message);}); return () => {current = false;};}, [projects, tasks, userId]);
  const changeLibrary = async (data: Omit<ProjectLibraryCommand, "revision">) => {
    if (!snapshot) return;
    setBusy(true); setError("");
    try {setSnapshot(await api<ProjectLibrarySnapshot>("/project-library", {...data, revision: snapshot.library.revision})); setNotice("项目列表已保存");}
    catch (e: any) {setError(e.message); await loadLibrary().catch(() => {}); throw e;}
    finally {setBusy(false);}
  };
  const quietChange = (data: Omit<ProjectLibraryCommand, "revision">) => void changeLibrary(data).catch(() => {});
  useEffect(()=>{let valid=true;void api<NavigationState[]>("/task-management").then(v=>{if(valid)setManagement(v);}).catch(e=>{if(valid)setError(e.message);});return()=>{valid=false;};},[tasks,userId]);
  const managementByTask = useMemo(() => new Map(management.map(s => [s.taskId, s])), [management]);
  const state=(task:Task):NavigationState=>managementByTask.get(task.id)??{taskId:task.id,revision:0,archived:false,deleted:false,preference:{pinned:false,unread:false}};
  const tasksByProject = useMemo(() => {
    const grouped = new Map<string, Task[]>();
    for (const task of tasks) {
      if (task.comparisonId || (task.kind === "discussion" && !task.workConversationId)) continue;
      const group = grouped.get(task.projectId) ?? [];
      group.push(task); grouped.set(task.projectId, group);
    }
    return grouped;
  }, [tasks]);
  const pendingByTask = useMemo(() => {
    const counts = new Map<string,number>();
    for (const r of requests) if (r.state === "pending" && r.ownerId === userId) counts.set(r.taskId, (counts.get(r.taskId) ?? 0) + 1);
    return counts;
  }, [requests, userId]);
  const pendingByProject = useMemo(() => {
    const counts = new Map<string,number>();
    for (const r of requests) if (r.state === "pending" && r.ownerId === userId) counts.set(r.projectId, (counts.get(r.projectId) ?? 0) + 1);
    return counts;
  }, [requests, userId]);
  const manage=async(task:Task,action:string,title?:string)=>{
    try {await api(`/tasks/${task.id}/manage`,{revision:state(task).revision,action,...(title?{title}:{})});
      if(task.id===selectedTask&&["archive","delete"].includes(action))onChat(task.projectId);
      await load();await onChanged();setError("");
    }catch(e){await load().catch(()=>{});throw e;}
  };
  useEffect(() => { setExpanded(old => new Set([...old, selectedProject])); }, [selectedProject]);
  const query = search.trim().toLocaleLowerCase();
  const catalog = snapshot?.projects.filter(p => (p.project.visibility ?? "private") === (workspaceMode === "personal" ? "private" : "shared")) ?? projects.map(project => ({project, management: {id:`project-management:${project.id}`,projectId:project.id,revision:0,archived:false,deleted:false}, canManage:project.ownerId === userId}));
  const rows = catalog.filter(({management: m}) => scope === "trash" ? m.deleted : scope === "archived" ? m.archived && !m.deleted : !m.archived && !m.deleted).map(entry => ({ ...entry, children: (tasksByProject.get(entry.project.id) ?? []).filter(t=>{const s=state(t);return filter==="trash"?s.deleted:filter==="archived"?s.archived&&!s.deleted:!s.archived&&!s.deleted;}).sort((a,b)=>Number(state(b).preference.pinned)-Number(state(a).preference.pinned)) }))
    .filter(({ project, children }) => project.name.toLocaleLowerCase().includes(query) || children.some(t => t.title.toLocaleLowerCase().includes(query)));
  const library = snapshot?.library ?? {id: "", userId, revision:0, categories:[], uncategorized:projects.map(p => p.id), uncategorizedCollapsed:false};
  const rowsById = new Map(rows.map(row => [row.project.id, row]));
  const names = new Map<string,number>();
  for (const row of catalog) names.set(row.project.name, (names.get(row.project.name) ?? 0) + 1);
  const groups = [...library.categories.map(c => ({...c, categoryId:c.id})), {id:"uncategorized", categoryId:null, name:library.categories.length ? "未分类" : "全部项目", projectIds:library.uncategorized, collapsed:library.uncategorizedCollapsed}];
  const saveDialog = async () => {
    if (!dialog) return;
    try {
      await changeLibrary(dialog.kind === "create" ? {action:"create_category", name: categoryName, projectIds:batch} : dialog.kind === "rename" ? {action:"rename_category", categoryId:dialog.id, name:categoryName, projectIds:batch} : dialog.kind === "delete" ? {action:"delete_category", categoryId:dialog.id} : {action:"assign", categoryId:targetCategory || null, projectIds:batch});
      setDialog(undefined);
    } catch { /* Keep the dialog and its draft for correction. */ }
  };
  const drop = (event: React.DragEvent, categoryId: string | null, beforeId?: string) => {
    event.preventDefault(); event.stopPropagation();
    const projectId = event.dataTransfer.getData("application/x-tongzhou-project");
    setDragging(""); setDropTarget("");
    if (!projectId || projectId === beforeId || !rowsById.has(projectId) || busy) return;
    quietChange({action:"assign", categoryId, projectIds:[projectId], beforeId});
  };
  return <nav className="project-tree" aria-label="项目会话列表">
    <div className="library-toolbar"><select aria-label="项目列表范围" value={scope} onChange={e=>{setScope(e.target.value);setError("");}}><option value="active">当前项目</option><option value="archived">归档项目</option><option value="trash">项目回收站</option></select><button aria-label="创建分类" title="创建分类" disabled={busy || !snapshot} onClick={()=>{setCategoryName("");setBatch([]);setError("");setDialog({kind:"create"});}}><FolderPlus size={16}/></button><button aria-label="批量整理项目" title="选择项目加入分类" disabled={busy || !snapshot} onClick={()=>{setBatch([]);setTargetCategory(library.categories[0]?.id ?? "");setError("");setDialog({kind:"batch"});}}><ListFilter size={16}/></button></div>
    <label className="tree-filter">对话<select aria-label="会话列表范围" value={filter} onChange={e=>setFilter(e.target.value)}><option value="active">当前对话</option><option value="archived">已归档</option><option value="trash">回收站</option></select></label>
    {error&&<small role="alert">{error}</small>}
    <span className="sr-only" aria-live="polite">{notice}</span>
    {scope !== "active" && <p className="library-hint">{scope === "trash" ? "仅显示你负责的已删除项目；恢复不会重启 AI。" : "历史完整保留；请先恢复项目，再继续工作。"}</p>}
    {groups.map(group => {
      const entries = group.projectIds.map(id => rowsById.get(id)).filter((r): r is typeof rows[number] => !!r);
      if (query && !entries.length) return null;
      const groupOpen = !group.collapsed || Boolean(query);
      return <section className={`library-group ${dropTarget === group.id ? "drop-category" : ""}`} key={group.id} data-category-id={group.categoryId ?? ""} onDragOver={e=>{if(dragging&&!busy){e.preventDefault();setDropTarget(group.id);}}} onDragLeave={e=>{if(!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget))setDropTarget("");}} onDrop={e=>drop(e,group.categoryId)}>
        <div className="library-group-heading"><button className="library-group-toggle" aria-label={`${groupOpen ? "收起" : "展开"}分类：${group.name}`} aria-expanded={groupOpen} disabled={busy} onClick={()=>quietChange({action:"collapse",categoryId:group.categoryId,collapsed:groupOpen})}>{groupOpen ? <ChevronDown size={12}/> : <ChevronRight size={12}/>}<span>{group.name}</span><small>{entries.length}</small></button>{group.categoryId && <CategoryMenu name={group.name} onAction={action=>{setError("");if(action==="up"||action==="down")quietChange({action:"order_category",categoryId:group.categoryId,direction:action});else{setCategoryName(group.name);setBatch(group.projectIds);setDialog({kind:action,id:group.categoryId!,name:group.name});}}}/>}</div>
        {groupOpen && <div className="library-group-projects">{entries.map(({ project, children, management: projectState, canManage }, entryIndex) => {
      const open = expanded.has(project.id) || Boolean(query);
      const duplicate = (names.get(project.name) ?? 0) > 1;
      const pendingCount = (pendingProjects[project.id] ?? 0) + (pendingByProject.get(project.id) ?? 0);
      return <section className={`project-tree-group ${dropTarget === project.id && dragging !== project.id ? "drop-before" : ""}`} key={project.id} data-project-id={project.id} onDragOver={e=>{if(dragging&&!busy){e.preventDefault();e.stopPropagation();setDropTarget(project.id);}}} onDrop={e=>drop(e,group.categoryId,project.id)}>
        <div className="project-tree-heading" draggable={scope === "active" && !busy} onDragStart={e=>{e.dataTransfer.setData("application/x-tongzhou-project",project.id);e.dataTransfer.effectAllowed="move";setDragging(project.id);}} onDragEnd={()=>{setDragging("");setDropTarget("");}}>
          <button className="tree-toggle" disabled={scope !== "active"} aria-label={`${open ? "收起" : "展开"}项目：${project.name} · ${project.id.slice(0, 6)}`} aria-expanded={scope === "active" && open} onClick={() => setExpanded(old => { const next = new Set(old); open ? next.delete(project.id) : next.add(project.id); return next; })}>{open && scope === "active" ? <ChevronDown size={13}/> : <ChevronRight size={13}/>}</button>
          <button className="tree-project" disabled={scope !== "active"} aria-current={project.id === selectedProject ? "true" : undefined} onClick={() => { setExpanded(old => new Set([...old, project.id])); onProject(project.id); }} title={`${project.name}${duplicate ? ` · ${project.id.slice(0,6)}` : ""}`}><Folder size={16}/><span>{project.name}</span>{duplicate && <small aria-hidden="true">{project.id.slice(0,4)}</small>}{scope === "active" && pendingCount > 0 && <span aria-hidden="true" className="tree-pending" title="待你处理">{pendingCount}</span>}</button>
          {scope === "active" && <button className="tree-new" aria-label={`新建子对话：${project.name}`} title="新建子对话" onClick={() => onNew(project.id)}><Plus size={15}/></button>}
          <ProjectMenu project={project} state={projectState} canManage={canManage} library={library} categoryId={group.categoryId} onCategories={categoryIds=>changeLibrary({action:"set_categories",projectId:project.id,categoryIds})} onRemove={()=>changeLibrary({action:"remove_from_category",projectId:project.id,categoryId:group.categoryId})} onOrder={direction=>changeLibrary({action:"order_project",projectId:project.id,categoryId:group.categoryId,beforeId: direction === "up" ? entries[Math.max(0,entryIndex-1)].project.id : entries[entryIndex+2]?.project.id ?? null})} onManage={async(action,name)=>{
            await api(`/projects/${project.id}/manage`,{revision:projectState.revision,action,...(name?{name}:{})}); await loadLibrary(); await onChanged(); setNotice(action === "delete" ? "项目已移入回收站，可以恢复" : "项目状态已更新");
          }}/>
        </div>
        {open && scope === "active" && <div className="project-tree-children task-switch">
          <button className={`tree-child ${project.id === selectedProject && chat ? "selected" : ""}`} onClick={() => onChat(project.id)}><MessageCircle size={13}/><span>项目讨论</span></button>
          {children.filter(t => !query || project.name.toLocaleLowerCase().includes(query) || t.title.toLocaleLowerCase().includes(query)).map(task => {
            const pending = pendingByTask.get(task.id) ?? 0;
            const s=state(task);
            return <div className="tree-task-row" key={task.id}><button disabled={s.deleted} className={`tree-child ${selectedTask === task.id && project.id === selectedProject && !chat ? "selected" : ""}`} onClick={() => onTask(task)} title={task.title}>
              {s.preference.pinned&&<small aria-label="已置顶">↑</small>}{s.preference.unread&&<small aria-label="未读">●</small>}
              <span className="tree-child-title">{task.title}</span>
              {pending > 0 && <span className="tree-pending" aria-label={`${pending}项待你确认`} title="待你确认">{pending}</span>}
            </button><TaskMenu task={task} state={s} canManage={task.ownerId===userId||project.ownerId===userId} onAction={(action,title)=>manage(task,action,title)}/></div>;
          })}
          {!children.length && <span className="tree-empty">还没有工作对话</span>}
        </div>}
      </section>;
    })}{!entries.length && <p className="tree-empty">拖入项目，或用“批量整理”选择项目</p>}</div>}
      </section>;
    })}
    {!rows.length && <p className="tree-empty">没有匹配的项目或对话</p>}
    {dialog && <ProjectDialog key={dialog.kind} title={dialog.kind === "batch" ? "批量整理项目" : dialog.kind === "delete" ? "移除分类" : dialog.kind === "rename" ? "编辑分类" : "创建分类"} description="只整理你的项目列表，不改变权限或队友的安排。" danger={dialog.kind === "delete"} onClose={()=>{if(!busy)setDialog(undefined);}} footer={<>
      <button disabled={busy} onClick={()=>setDialog(undefined)}>取消</button><button className={dialog.kind === "delete" ? "danger" : "primary"} disabled={busy || (dialog.kind === "batch" ? !batch.length : dialog.kind !== "delete" && !categoryName.trim())} onClick={()=>void saveDialog()}>{busy ? "保存中…" : dialog.kind === "batch" ? `${targetCategory ? "添加" : "移回"}${batch.length || ""}个项目` : dialog.kind === "delete" ? "确认移除分类" : "保存分类"}</button>
    </>}>
      {(dialog.kind === "create" || dialog.kind === "rename") && <label>分类名称<input value={categoryName} maxLength={40} placeholder="例如：测试项目、正式项目" onChange={e=>setCategoryName(e.target.value)}/></label>}
      {dialog.kind === "delete" ? <><div className="library-summary"><strong>{dialog.name}</strong><p>仅移除此分类。项目、子对话和成果都保留。</p></div><p className="library-warning">项目在其他分类中的位置不变；没有其他分类的项目会显示在“未分类”。</p></> : <>
        {dialog.kind === "batch" && <label>目标分类<select aria-label="目标分类" value={targetCategory} onChange={e=>setTargetCategory(e.target.value)}><option value="">移回未分类（移除所有分类）</option>{library.categories.map(c=><option value={c.id} key={c.id}>{c.name}</option>)}</select></label>}
        <ProjectPicker projects={catalog.filter(p=>!p.management.deleted || batch.includes(p.project.id)).map(p=>p.project)} selected={batch} onChange={setBatch} disabled={busy}/>
        {dialog.kind === "batch" && !targetCategory && <p className="library-warning">此操作会移除所选项目的所有分类归属，项目本身不删除。</p>}
      </>}
      {error && <p role="alert">{error}</p>}
    </ProjectDialog>}
  </nav>;
}

/** The right pane displays saved plans; editing and approvals stay in the center. */
export function PlanReader({ taskId, revision, onEdit }: { taskId?: string; revision: string; onEdit: () => void }) {
  const [plans, setPlans] = useState<PlanVersion[]>([]), [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    setPlans([]); setError("");
    if (taskId) void api<PlanVersion[]>(`/tasks/${taskId}/plans`).then(v => { if (current) setPlans(v); }).catch(e => { if (current) setError(e.message); });
    return () => { current = false; };
  }, [taskId, revision]);
  return <section className="workspace-work-section" aria-label="方案展示">
    <div className="workspace-section-title"><strong>工作方案</strong><button onClick={onEdit}>在工作区编辑</button></div>
    {error && <p role="alert">{error}</p>}
    {!plans.length && <p className="muted">{taskId ? "这段工作还没有保存的计划。可在中间工作区讨论或编写方案。" : "选择左侧子对话后，在这里查看它的方案。"}</p>}
    {plans.map((plan, index) => <details className="plan-reader" key={plan.id} open={index === plans.length - 1}><summary>方案 · {plan.id.slice(0,8)}</summary><pre>{plan.content}</pre></details>)}
  </section>;
}
