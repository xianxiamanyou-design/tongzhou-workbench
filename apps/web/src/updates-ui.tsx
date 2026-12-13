import { useState } from "react";
import type {
  FeatureAssessment, FeatureState, UpstreamFeature, UpstreamUpdatesView,
} from "../../../packages/contracts/src/upstream-updates.js";
import "./updates-ui.css";

const states: Record<FeatureState, string> = {
  discovered: "待评估", evaluating: "评估中", planned: "列入计划", deferred: "暂缓", rejected: "不采用",
};
const costs: Record<FeatureAssessment["cost"], string> = { unknown: "待估算", small: "较小", medium: "中等", large: "较大" };
const dates = (value: string | null) => value ? new Date(value).toLocaleString() : "尚无记录";
function AssessmentEditor({ feature, busy, onSave, onClose }: {
  feature: UpstreamFeature; busy: boolean; onSave: (value: FeatureAssessment) => Promise<void>; onClose: () => void;
}) {
  const [draft, setDraft] = useState<FeatureAssessment>({ state: feature.state, userValue: feature.userValue,
    impact: feature.impact, cost: feature.cost, validation: feature.validation });
  return <form className="updates-assessment" onSubmit={event => { event.preventDefault(); void onSave(draft); }}>
    <div className="updates-fields">
      <label>评估状态<select value={draft.state} disabled={busy} onChange={event => setDraft({ ...draft, state: event.target.value as FeatureState })}>
        {Object.entries(states).map(([id, name]) => <option value={id} key={id}>{name}</option>)}
      </select></label>
      <label>实施成本<select value={draft.cost} disabled={busy} onChange={event => setDraft({ ...draft, cost: event.target.value as FeatureAssessment["cost"] })}>
        {Object.entries(costs).map(([id, name]) => <option value={id} key={id}>{name}</option>)}
      </select></label>
    </div>
    <label>用户价值<textarea required maxLength={1000} value={draft.userValue} disabled={busy} onChange={event => setDraft({ ...draft, userValue: event.target.value })}/></label>
    <label>对现有功能的影响<textarea required maxLength={1000} value={draft.impact} disabled={busy} onChange={event => setDraft({ ...draft, impact: event.target.value })}/></label>
    <label>验证方法<textarea required maxLength={2000} value={draft.validation} disabled={busy} onChange={event => setDraft({ ...draft, validation: event.target.value })}/></label>
    <div className="updates-actions"><button type="submit" disabled={busy}>保存评估</button><button type="button" disabled={busy} onClick={onClose}>取消</button></div>
  </form>;
}
/** Parent supplies authenticated API callbacks. This component has no timer, fetching or installation path. */
export function UpdatesPanel({ view, onRefresh, onAssess }: {
  view: UpstreamUpdatesView;
  onRefresh: (input: { force: true }) => Promise<unknown>;
  onAssess: (featureId: string, assessment: FeatureAssessment) => Promise<unknown>;
}) {
  const [busy, setBusy] = useState(false), [notice, setNotice] = useState(""), [editing, setEditing] = useState<string>();
  async function act(action: () => Promise<unknown>, success: string) {
    setBusy(true); setNotice("");
    try { await action(); setNotice(success); }
    catch (error) { setNotice(error instanceof Error ? error.message : "操作未完成，请稍后再试。"); }
    finally { setBusy(false); }
  }
  const version = view.current.version ?? "发行版本未知";
  const provenance = { "active-release": "当前服务发行版", "development-source": "当前开发源码", unknown: "当前服务" }[view.current.provenance];
  return <section className="updates-panel" aria-labelledby="updates-title">
    <header className="updates-heading"><div><span className="updates-eyebrow">版本与适配</span><h2 id="updates-title">更新发现与功能评估</h2></div>
      {view.canManage && <button disabled={busy} onClick={() => void act(() => onRefresh({ force: true }), "官方发行信息已刷新。可在下方记录功能评估。")}>{busy ? "处理中…" : "刷新官方信息"}</button>}
    </header>
    <div className="updates-version"><div><strong>{provenance}</strong><p>{version} · {view.current.platform} / {view.current.arch}</p>
      {view.current.sourceDigest && <code title={view.current.sourceDigest}>源码摘要 {view.current.sourceDigest.slice(0, 16)}</code>}</div>
      <div><span className={`updates-badge ${view.catalog.metadataVerified ? "updates-badge-verified" : ""}`}>
        {view.catalog.metadataVerified ? "发行元信息已验签" : view.catalog.status === "expired" ? "发行签名已过期" : view.catalog.status === "invalid" ? "发行签名未通过" : "发行签名待配置"}</span>
        <p>{view.catalog.reason}</p></div>
    </div>
    <p className="updates-policy">每天缓存一次官方发行信息，所有者也可手动刷新。新版本和官方功能声明需完成本平台适配与验收后才能使用。</p>
    <p className="updates-meta">最近读取：{dates(view.checkedAt)}{view.stale ? " · 信息待刷新" : ""}。本页不会安装软件、启动 Agent 或调用模型。</p>
    {notice && <p className="updates-notice" role="status">{notice}</p>}
    <div className="updates-sources" aria-label="官方更新来源">{view.observations.map(source => <article key={source.id} className="updates-source">
      <div className="updates-source-title"><a href={source.officialUrl} target="_blank" rel="noopener noreferrer">{source.name}</a>
        <span className="updates-badge">{source.adaptation === "candidate" ? "待适配候选" : "已有适配入口"}</span></div>
      <strong>{source.release ? source.release.version : "版本未知"}</strong>
      <p>{source.reason}{source.stale ? "；下方保留上次记录。" : ""}</p>
      {source.release && <a href={source.release.url} target="_blank" rel="noopener noreferrer">查看官方发行说明</a>}
      <small>{dates(source.checkedAt)}</small>
    </article>)}</div>
    <div className="updates-queue-heading"><h3>功能评估队列</h3><span>{view.features.length} 条候选</span></div>
    {!view.features.length && <p className="updates-empty">取得官方发行记录后，相关变化会进入这里。读取失败时会保留未知状态。</p>}
    <div className="updates-queue">{view.features.map(feature => <article key={feature.id} className="updates-feature">
      <div className="updates-feature-top"><h4>{feature.title}</h4><span className="updates-badge">{states[feature.state]}</span></div>
      <a href={feature.source.url} target="_blank" rel="noopener noreferrer">{feature.source.upstreamId} · {feature.source.version} · 官方来源</a>
      <dl><div><dt>用户价值</dt><dd>{feature.userValue}</dd></div><div><dt>影响</dt><dd>{feature.impact}</dd></div>
        <div><dt>成本</dt><dd>{costs[feature.cost]}</dd></div><div><dt>验证</dt><dd>{feature.validation}</dd></div></dl>
      {feature.excerpt && <details><summary>发行说明摘录（外部资料）</summary><pre>{feature.excerpt}</pre></details>}
      {editing === feature.id && view.canManage ? <AssessmentEditor key={feature.id} feature={feature} busy={busy} onClose={() => setEditing(undefined)}
        onSave={async assessment => { await act(async () => { await onAssess(feature.id, assessment); setEditing(undefined); }, "功能评估已保存；执行权限与验收状态未改变。"); }}/>
        : view.canManage && <button disabled={busy} onClick={() => setEditing(feature.id)}>记录评估</button>}
      <small>{feature.assessedAt ? `评估记录：${dates(feature.assessedAt)}` : "规则归类的候选，尚未人工评估"} · 本平台运行尚未验收</small>
    </article>)}</div>
  </section>;
}
