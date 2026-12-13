import { useEffect, useRef, useState } from "react";
import { api } from "./main.js";
import type { UsageSnapshot } from "../../../packages/contracts/src/index.js";
import { RefreshCw } from "lucide-react";
import { Popover } from "./layers.js";
type UsageView = {
  snapshot: UsageSnapshot | null;
  sharedWith: string[];
  sharedSubscriptionDeclared: boolean;
  sharedUsage: { calls: number; simulatedCalls: number; durationMs: number };
  local: {
    calls: number;
    simulatedCalls: number;
    durationMs: number;
    tokens: number | null;
    measuredRuns: number;
    credits: null;
  };
  inspectSource: string;
};
export function UsagePanel({
  connectionId,
  compact = false,
  floating = false,
}: {
  connectionId: string;
  compact?: boolean;
  floating?: boolean;
}) {
  const [open, setOpen] = useState(!compact),
    [data, setData] = useState<UsageView>(),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const sequence = useRef(0);
  const trigger = useRef<HTMLButtonElement>(null);
  async function load(refresh = false) {
    const request = ++sequence.current;
    setBusy(true);
    setError("");
    try {
      const result = await api<UsageView>(
        `/connections/${connectionId}/usage${refresh ? "/refresh" : ""}`,
        refresh ? {} : undefined,
      );
      if (request === sequence.current) setData(result);
    } catch {
      if (request === sequence.current)
        setError("详细额度仅所有者可见；或本次查询不可用。");
    } finally {
      if (request === sequence.current) setBusy(false);
    }
  }
  useEffect(() => {
    setData(undefined);
    void load(false);
    return () => {
      sequence.current++;
    };
  }, [connectionId]);
  useEffect(() => { if (open) void load(true); }, [connectionId, open]);
  useEffect(() => {
    const focus = () => { if (open && document.visibilityState === "visible") void load(true); };
    window.addEventListener("focus", focus);
    return () => window.removeEventListener("focus", focus);
  }, [connectionId, open]);
  const s = data?.snapshot;
  const body = (
    <div className="usage-detail">
      {floating && <h4>额度与订阅</h4>}
      {error && <small role="status">{error}</small>}
      {s && (
        <>
          <p>
            {s.simulated ? "模拟 · " : ""}
            {s.plan ?? "套餐未知"} ·{" "}
            {s.stale
              ? "过期参考值"
              : s.status === "exhausted"
                ? "已耗尽"
                : s.status === "available"
                  ? "可用"
                  : "余量未知"}
          </p>
          {s.buckets.map((b, i) => (
            <div key={i} className="usage-row">
              <span>{b.label}</span>
              <strong>
                {b.remaining ?? "未知"}
                {b.total !== undefined ? ` / ${b.total}` : ""} {b.unit}
              </strong>
              {b.resetsAt && (
                <small>重置 {new Date(b.resetsAt).toLocaleString()}</small>
              )}
            </div>
          ))}
          {s.expiresAt && (
            <small>
              官方到期时间：{new Date(s.expiresAt).toLocaleString()}
            </small>
          )}
          <small>
            {s.source} · {new Date(s.checkedAt).toLocaleString()}
            <br />
            {s.detail}
          </small>
        </>
      )}
      {data && (
        <>
          <p>共享额度：{data.sharedWith.join("、")}（只计算一份）</p>
          {data.sharedSubscriptionDeclared && <small>由所有者声明共用订阅；不合并各设备余额快照。此组平台真实调用 {data.sharedUsage.calls} 次，模拟 {data.sharedUsage.simulatedCalls} 次。</small>}
          <small>
            本入口真实调用 {data.local.calls} 次 ·{" "}
            {Math.round(data.local.durationMs / 1000)} 秒；模拟{" "}
            {data.local.simulatedCalls} 次。Token {data.local.tokens ?? "未知"}
            （覆盖 {data.local.measuredRuns} 次有证据运行）；Credits
            消耗未知，不估算。
          </small>
        </>
      )}
      {!s && !error && <small>{busy ? "正在向官方查询，暂不影响聊天与成果查看。" : "尚未查询；未知不等于余额为零。"}</small>}
      <button type="button" disabled={busy} onClick={() => void load(true)}>
        {busy ? "查询中…" : "刷新额度（不调用模型）"}
      </button>
      <small>打开详情及回到此页面时自动更新；也可手动刷新。同账号至少间隔 30 秒，不持续后台查询。</small>
    </div>
  );
  return compact && floating ? <div className="usage-inline">
    <button ref={trigger} type="button" aria-expanded={open} aria-label="额度与订阅"
      onClick={() => setOpen(!open)}>额度与订阅 · {s ? s.stale ? "过期参考" : s.status === "available" ? "可用" : s.status === "exhausted" ? "已耗尽" : "未知" : "未查询"}</button>
    <button type="button" className="usage-refresh" aria-label="手动刷新额度" title="手动刷新额度（不调用模型）"
      disabled={busy} onClick={() => { if (open) void load(true); else setOpen(true); }}><RefreshCw size={13} /></button>
    <Popover open={open} onClose={() => setOpen(false)} anchor={trigger} label="额度详情">{body}</Popover>
  </div> : compact ? (
    <details
      className={`usage-compact${floating ? " usage-floating" : ""}`}
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
      onKeyDown={(e) => {
        if (e.key === "Escape") setOpen(false);
      }}
    >
      <summary>
        额度与订阅
        {s
          ? ` · ${s.stale ? "过期参考" : s.status === "available" ? "可用" : s.status === "exhausted" ? "已耗尽" : "未知"}`
          : " · 未查询"}
      </summary>
      {open && (
        <div className={floating ? "usage-popover" : undefined}>{body}</div>
      )}
    </details>
  ) : (
    <section aria-label="额度与订阅">
      <h3>额度与订阅</h3>
      {body}
    </section>
  );
}
