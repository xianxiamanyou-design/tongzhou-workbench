import { useEffect, useRef, useState } from "react";
import { Check, CircleHelp, Pencil, Trash2, X } from "lucide-react";
import type { AgentConnection, Project } from "../../../packages/contracts/src/index.js";
import { agentName } from "../../../packages/contracts/src/index.js";
import { connectionDisplay } from './connection-display.js';
import { api } from "./main.js";
import { ApiConnectionForm } from "./api-connections.js";
import { ModalPanel } from "./layers.js";

export function ConnectionRow({ c, selected, busy, unsupported = false, onSelect, onEdit, onRemove }: {
  c: AgentConnection; selected: boolean; busy: boolean; unsupported?: boolean;
  onSelect: () => void; onEdit: () => void; onRemove: () => void;
}) {
  const status = unsupported ? { tone: 'unavailable' as const, label: '未适配此系统 · 历史连接记录' } : connectionDisplay(c), name = c.name ?? agentName(c.agent);
  const model = c.models?.find(m => m.id === c.defaultModel)?.name ?? c.defaultModel ?? "未选择模型";
  const Status = status.tone === "ready" ? Check : status.tone === "unchecked" ? CircleHelp : X;
  return <div className={`connection-row${selected ? " selected" : ""}`} data-connection-id={c.id}>
    <button className="connection-select" aria-current={selected ? "true" : undefined} onClick={onSelect}>
      <span className={`connection-status connection-status--${status.tone}`} role="img" aria-label={status.label} title={status.label}><Status size={16} aria-hidden="true" /></span>
      <span className="connection-caption"><strong title={name}>{name}</strong><small title={`${model} · ${status.label}`}>{unsupported ? status.label : `${model} · ${status.label}`}</small></span>
    </button>
    <div className="connection-row-actions">
      <button aria-label="编辑连接" title={c.state === "archived" ? "归档连接只读；可删除后在已删除列表恢复" : "编辑连接"} disabled={busy || c.state === "archived"} onClick={onEdit}><Pencil size={15} aria-hidden="true" /></button>
      <button aria-label="删除连接" title="删除连接（可恢复）" className="connection-remove" disabled={busy} onClick={onRemove}><Trash2 size={15} aria-hidden="true" /></button>
    </div>
  </div>;
}

export function ConnectionEditor({ c, projects, onClose, onSaved }: {
  c: AgentConnection; projects: Project[]; onClose: () => void; onSaved: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false), [notice, setNotice] = useState("");
  const [name, setName] = useState(c.name ?? agentName(c.agent));
  const [model, setModel] = useState(c.defaultModel ?? "");
  const [grants, setGrants] = useState(c.projectIds ?? []);
  const [subscriptionWith, setSubscriptionWith] = useState<string | undefined>();
  const [subscriptionCandidates, setSubscriptionCandidates] = useState<AgentConnection[]>([]);
  useEffect(() => {
    let alive = true;
    if (["codex", "hermes"].includes(c.agent)) void api("/connections").then((items: AgentConnection[]) => {
      if (alive) setSubscriptionCandidates(items.filter(a => a.id !== c.id && a.ownerId === c.ownerId && ["codex", "hermes"].includes(a.agent) && a.state !== "archived" && !(a as any).removal));
    }).catch(() => { if (alive) setNotice("共享订阅候选暂时未取得；昵称与项目授权仍可编辑。"); });
    return () => { alive = false; };
  }, [c.id, c.agent, c.ownerId]);
  const submitting = useRef(false);
  const close = () => { if (!busy) onClose(); };
  async function save() {
    if (submitting.current) return;
    submitting.current = true; setBusy(true); setNotice("");
    try {
      await api(`/connections/${c.id}/update`, { name, projectIds: grants, ...(model ? { defaultModel: model } : {}),
        ...(subscriptionWith !== undefined ? { sharedSubscriptionWith: subscriptionWith || null } : {}) });
      await onSaved();
    } catch (e: any) { setNotice(e.message); }
    finally { submitting.current = false; setBusy(false); }
  }
  return <ModalPanel label="编辑连接" onClose={close} className="connection-modal">
    {c.api ? <ApiConnectionForm connection={c} projects={projects} onSaved={onSaved} onCancel={close} onBusyChange={setBusy} /> : <section className="native-connection-editor">
      <header className="api-editor-heading"><h2>编辑连接</h2><button onClick={close} disabled={busy}>取消编辑</button></header>
      <p className="muted">{agentName(c.agent)} · 只修改平台配置，不改变原应用的登录或全局模型。</p>
      {notice && <p role="alert">{notice}</p>}
      <fieldset disabled={busy}>
        <label>AI 昵称<input aria-label={`${c.agent} AI 昵称`} value={name} maxLength={80} onChange={e => setName(e.target.value)} autoFocus /></label>
        <label>默认模型<select aria-label={`${c.agent}默认模型`} disabled={!!c.deviceLocalConnectionId} value={model} onChange={e => setModel(e.target.value)}>
          <option value="">先在状态页检查连接</option>
          {c.models?.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
        </select></label>
        <small>{c.deviceLocalConnectionId?'设备文稿许可固定模型；更换模型请在所属设备停用、检查并重新授权。':'仅影响后续请求，历史任务保持原配置。'}</small>
        {["codex", "hermes"].includes(c.agent) && <label>共享订阅（仅额度提示）<select aria-label="共享订阅" value={subscriptionWith ?? "__keep"} onChange={e => setSubscriptionWith(e.target.value === "__keep" ? undefined : e.target.value)}>
          <option value="__keep">{c.sharedSubscriptionGroupId ? "保留当前共享订阅组" : "保持现有额度分组"}</option>
          <option value="">不声明跨设备共享订阅</option>
          {subscriptionCandidates.map(a => <option key={a.id} value={a.id}>与 {a.name ?? agentName(a.agent)} 使用同一订阅</option>)}
        </select><small>只有你确认两连接属于同一账号时才选择。余量不相加，不复制登录或执行许可；远端余额未接通时仍为未知。</small></label>}
        <fieldset><legend>允许哪些共享项目提交请求</legend><small>个人项目默认可用；新共享项目须主动授权。</small>
          {projects.filter(p => p.visibility === "shared").map(p => <label key={p.id} className="check-line"><input type="checkbox" checked={grants.includes(p.id)} onChange={e => setGrants(e.target.checked ? [...grants, p.id] : grants.filter(id => id !== p.id))}/>{p.name}</label>)}
        </fieldset>
        <button className="primary" disabled={!name.trim()} onClick={() => void save()}>{busy ? "保存中…" : "保存连接设置"}</button>
      </fieldset>
    </section>}
  </ModalPanel>;
}

export function RemoveConnectionDialog({ c, onClose, onRemoved }: { c: AgentConnection; onClose: () => void; onRemoved: () => Promise<void> }) {
  const [busy, setBusy] = useState(false), [notice, setNotice] = useState("");
  const submitting = useRef(false);
  const close = () => { if (!busy) onClose(); };
  async function remove() {
    if (submitting.current) return;
    submitting.current = true; setBusy(true); setNotice("");
    try {
      await api(`/connections/${c.id}/remove`, { expectedConfigVersion: c.configVersion ?? 0, confirm: true });
      await onRemoved();
    } catch (e: any) { setNotice(e.message); }
    finally { submitting.current = false; setBusy(false); }
  }
  return <ModalPanel label="删除连接" onClose={close} className="connection-modal connection-delete-modal">
    <h2>删除这个连接？</h2>
    <p><strong>{c.name ?? agentName(c.agent)}</strong><br/>{c.defaultModel ?? "未选择模型"} · #{c.id.slice(0, 8)}</p>
    {c.api && <p className="muted">{c.api.baseUrl}</p>}
    <p>从常用列表移除，取消待确认请求并撤销项目授权。已有聊天、任务、成果及审阅记录保留。</p>
    <p className="muted">这是可恢复的删除，不卸载 Agent、不退出原应用，也不擦除本机保存的密钥。可从“已删除的连接”恢复；恢复后需重新启用、检查和授权，不会自动执行旧任务。</p>
    {notice && <p role="alert">{notice}</p>}
    <div className="tool-actions"><button disabled={busy} onClick={close} autoFocus>取消</button><button disabled={busy} className="danger" onClick={() => void remove()}>{busy ? "删除中…" : "确认删除"}</button></div>
  </ModalPanel>;
}
