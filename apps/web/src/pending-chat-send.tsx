import './pending-chat-send.css';

export function PendingChatSend({ text, busy, work = false, canRetry = true, onRetry, onDiscard }: {
  text: string; busy: boolean; work?: boolean; canRetry?: boolean; onRetry: () => void; onDiscard: () => void;
}) {
  return <section className="pending-chat-send" aria-label={work ? '待核对工作消息' : '待核对聊天消息'}>
    <strong role="status">{busy ? '正在发送原消息…' : '上次发送尚未核对'}</strong>
    <details><summary>查看原消息</summary><pre>{text}</pre></details>
    <p>原正文、引用和 AI 选择保持不变；新草稿单独保留。{work ? '核对成功后仍需原有确认流程。' : ''}</p>
    <div><button type="button" disabled={busy || !canRetry} onClick={onRetry}>{work ? '核对并重试原工作消息' : '核对并重试原消息'}</button>
      <button type="button" disabled={busy} onClick={() => {
        if (window.confirm('放弃只移除本机的待核对记录，不会撤销可能已经送达的消息或 AI 任务。请先核对会话记录，避免再次发送相同内容。确定放弃本地核对？')) onDiscard();
      }}>放弃本地核对</button></div>
  </section>;
}
