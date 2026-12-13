import { useEffect, useState } from "react";
import { api } from "./main.js";
import { deliverySummary } from "./delivery-summary.js";
import type { TaskDetail, CodeVersion } from "../../../packages/contracts/src/index.js";
import type { ArtifactComment, BrowserVerification } from "../../../packages/contracts/src/project-work.js";
import "./delivery-summary.css";

const states: Record<string, string> = {prepared:"待确认",running:"运行中",stopping:"停止中",succeeded:"运行结束",failed:"失败",stopped:"已停止",unknown:"状态待核实"};
export function DeliverySummary({ detail, version }: { detail: TaskDetail; version: CodeVersion }) {
  const [evidence, setEvidence] = useState<{comments:ArtifactComment[];reports:BrowserVerification[]}>();
  const [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    const load = () => void Promise.all([
      api<ArtifactComment[]>(`/versions/${version.id}/comments`),
      api<BrowserVerification[]>(`/versions/${version.id}/browser-verifications`),
    ]).then(([comments,reports])=>{if(alive){setEvidence({comments,reports});setError("");}})
      .catch(e=>{if(alive){setEvidence(undefined);setError(e.message);}});
    load();window.addEventListener("relay-project-work",load);
    return ()=>{alive=false;window.removeEventListener("relay-project-work",load);};
  },[version.id,version.hash,detail.runs.map(r=>`${r.id}:${r.state}`).join(",")]);
  const summary = deliverySummary(detail,version,evidence?.comments ?? [],evidence?.reports ?? []);
  return <section className="delivery-summary" aria-label="交付摘要">
    <header><strong>交付摘要</strong><div className="delivery-summary-tags"><span>正在查看</span>{summary.isLatest&&<span>最新版本</span>}<span>{summary.isAdopted?"已采纳":"未采纳"}</span></div></header>
    <small>版本 {version.id.slice(0,8)} · 父版本 {version.parentId?.slice(0,8) ?? "任务起点"}</small>
    <code title={version.hash}>SHA-256 {version.hash.slice(0,16)}</code>
    <p>{summary.source}{summary.model&&` · 生成模型：${summary.model}`}</p>
    {version.summary&&<details><summary>本版修改说明</summary><p>{version.summary}</p></details>}
    <div className="delivery-summary-evidence"><p>{summary.testLabel}</p><p>已收到审阅：真实 {summary.realReviews} 份 · 模拟 {summary.simulatedReviews} 份</p>
    {evidence ? <>{summary.browser.map(b=><p key={b.id}>{b.simulated?"模拟浏览器":"真实浏览器"} · {states[b.state] ?? b.state} · 断言 {b.passed} 通过／{b.failed} 未通过 · {b.visualVerified?"已完成真实识图":"识图未验证"}</p>)}{!summary.browser.length&&<p>此版本暂无浏览器记录</p>}<p>待处理批注：{summary.openComments} 条</p></> : <p role={error?"alert":undefined}>{error?`批注与浏览器证据读取失败：${error}`:"正在读取批注与浏览器证据…"}</p>}</div>
    {!!summary.pending.length&&<p className="delivery-summary-pending">待处理：{summary.pending.join("；")}</p>}
    <small>摘要来自已有记录；收到审阅或运行结束不等于通过验收。</small>
  </section>;
}
