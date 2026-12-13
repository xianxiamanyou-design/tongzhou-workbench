import { useState } from "react";
import { Folder, Search, X } from "lucide-react";
import type { Project } from "../../../packages/contracts/src/index.js";
import { ModalPanel } from "./layers.js";
import type { ReactNode } from "react";
import "./project-library.css";

export function ProjectDialog({ title, description, onClose, children, footer, danger = false }: {
  title: string; description?: string; onClose: () => void; children: ReactNode; footer?: ReactNode; danger?: boolean;
}) {
  return <ModalPanel label={title} onClose={onClose} className={`library-dialog${danger ? " library-dialog-danger" : ""}`}>
    <header className="library-dialog-head"><div className="library-dialog-icon"><Folder size={21}/></div><div><h2>{title}</h2>{description && <p>{description}</p>}</div><button className="icon-button" aria-label="关闭弹窗" onClick={onClose}><X size={18}/></button></header>
    <div className="library-dialog-body">{children}</div>{footer && <footer className="library-dialog-footer">{footer}</footer>}
  </ModalPanel>;
}

export function ProjectPicker({ projects, selected, onChange, disabled = false }: {
  projects: Project[]; selected: string[]; onChange: (ids: string[]) => void; disabled?: boolean;
}) {
  const [search, setSearch] = useState("");
  const shown = projects.filter(p => `${p.name} ${p.id}`.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()));
  return <section className="project-picker" aria-label="选择分类项目">
    <div className="picker-heading"><strong>选择项目</strong><small>已选 {selected.length} 个</small></div>
    <label className="picker-search"><Search size={16}/><input aria-label="搜索可选项目" placeholder="搜索项目名称…" value={search} onChange={e => setSearch(e.target.value)}/></label>
    <div className="picker-tools"><span>可多选，同一项目可加入不同分类</span><button type="button" disabled={disabled || !shown.length} onClick={() => onChange([...new Set([...selected, ...shown.map(p => p.id)])])}>选择当前结果</button><button type="button" disabled={disabled || !selected.length} onClick={() => onChange([])}>清空选择</button></div>
    <div className="library-batch-list">{shown.map(project => <label key={project.id} className={selected.includes(project.id) ? "picked" : ""}>
      <input type="checkbox" disabled={disabled} checked={selected.includes(project.id)} onChange={e => onChange(e.target.checked ? [...selected, project.id] : selected.filter(p => p !== project.id))}/><Folder size={16}/><span>{project.name}<small>{project.visibility === "private" ? "个人项目" : "共享项目"} · {project.id.slice(0,6)}</small></span>
    </label>)}</div>{!shown.length && <p className="muted">{projects.length ? "没有匹配的项目，试试其他名称。" : "暂时没有可以选择的项目，也可以先创建空分类。"}</p>}
  </section>;
}
