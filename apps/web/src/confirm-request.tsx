import { useEffect, useRef } from "react";
import type { ExecutionRequest } from "../../../packages/contracts/src/index.js";
import { RequestContextEvidence } from "./context-evidence.js";

export function ConfirmRequestDialog({
  request,
  taskTitle,
  requester,
  connectionName,
  ownerName,
  simulated,
  busy,
  onClose,
  onConfirm,
}: {
  request: ExecutionRequest;
  taskTitle: string;
  requester: string;
  connectionName: string;
  ownerName: string;
  simulated: boolean;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const dialog = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog.current?.focus();
    return () => previous?.focus();
  }, [request.id]);
  return (
    <div className="modal-backdrop">
      <div
        ref={dialog}
        className="modal request-confirm-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="request-confirm-title"
        tabIndex={-1}
        onKeyDown={(event) => {
          if (event.key === "Escape") onClose();
          if (event.key !== "Tab") return;
          const controls = Array.from(dialog.current?.querySelectorAll<HTMLElement>(
            "button:not(:disabled), summary, a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex='0']",
          ) ?? []).filter(element => element.getClientRects().length > 0);
          const first = controls[0];
          const last = controls.at(-1);
          if (!first || !last) return;
          if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog.current)) {
            event.preventDefault();
            last.focus();
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus();
          }
        }}
      >
        <header>
          <h2 id="request-confirm-title">确认这一次 AI 调用</h2>
          <button type="button" onClick={onClose} aria-label="关闭调用确认">关闭</button>
        </header>
        <p>请核对接收方、模型和将发送的全文。关闭窗口不会启动 AI。</p>
        {simulated && <p className="simulation">模拟测试模式：只会运行模拟连接器，不调用任何真实 Agent，也不计入真实验收。</p>}
        <dl className="request-confirm-meta">
          <div><dt>任务</dt><dd>{taskTitle}</dd></div>
          <div><dt>请求人</dt><dd>{requester}</dd></div>
          <div><dt>接收方</dt><dd>{connectionName} · {request.agent}</dd></div>
          <div><dt>AI 所有者</dt><dd>{ownerName}</dd></div>
          <div><dt>本次模型</dt><dd>{request.modelAtRequest ?? "未知"}</dd></div>
          <div><dt>思考强度</dt><dd>{request.effortAtRequest ?? "运行时默认（实际等级未报告）"}</dd></div>
          <div><dt>共享额度组</dt><dd>{request.quotaGroup ?? "未知"}</dd></div>
          <div><dt>有效期至</dt><dd>{new Date(request.expiresAt).toLocaleString("zh-CN")}</dd></div>
        </dl>
        <RequestContextEvidence request={request} />
        <h3>实际发送内容</h3>
        {request.apiDestination && <p className="simulation">模型 API 接收方：{request.apiDestination.baseUrl} · {request.apiDestination.protocol}。本步最多 {request.apiDestination.maxRounds} 轮底层请求，每轮最多输出 {request.apiDestination.maxOutputTokens} Token（不是精确费用上限）。选定资料和受控工具读取的内容会发送给此服务商；中转站可能继续转发。不会自动重试或换模型。</p>}
        <pre className="request-confirm-input">{request.input}</pre>
        <p className="muted">{simulated ? "本次模拟不会消耗真实订阅额度。" : "此调用会使用连接所有者的额度；"}服务器会在启动时再次检查请求、权限和连接状态。</p>
        <div className="request-confirm-actions">
          <button type="button" onClick={onClose}>暂不执行</button>
          <button type="button" className="primary" disabled={busy || !request.input || request.state !== "pending"} onClick={onConfirm}>
            确认并执行这一步
          </button>
        </div>
      </div>
    </div>
  );
}
