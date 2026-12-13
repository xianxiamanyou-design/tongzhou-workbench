import { ComposerFrame, ComposerInput } from './composer-ui.js';
import { useRef, useState } from "react";
import { AtSign, Bot, Send } from "lucide-react";
import { shouldSendChatMessage } from "./chat-input.js";
import { useMentionNavigation } from './mention-navigation.js';
import { ComposerTools, type WorkflowTab } from "./composer-tools.js";
import type { AgentConnection } from "../../../packages/contracts/src/index.js";

const label = (connection: AgentConnection) => connection.name ?? connection.agent;
const pattern = (name: string) => new RegExp(`(^|\\s)@${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=$|\\s|[，。！？,.!?])`);

export function SharedComposer({ connections, message, busy, onMessageChange, onSend, onNote, onAsk, onPlan }: {
  connections: AgentConnection[];
  message: string;
  busy: boolean;
  onMessageChange: (value: string) => void;
  onSend: (connectionIds: string[]) => void;
  onNote: () => void;
  onAsk: () => void;
  onPlan?: (tab: WorkflowTab) => void;
}) {
  const input = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const [caret, setCaret] = useState(0);
  const [menuOpen, setMenuOpen] = useState(false);
  const ready = connections.filter((connection) => connection.state === "enabled" && connection.health === "ready" &&
    connection.defaultModel && connection.models?.some((model) => model.id === connection.defaultModel));
  const matches = ready.filter((connection) => pattern(label(connection)).test(message));
  const markerCount = [...message.matchAll(/(^|\s)@/g)].length;
  const ambiguous = matches.some((connection) => ready.filter((other) => label(other) === label(connection)).length > 1);
  const invalidMention = markerCount > 0 && (matches.length !== markerCount || matches.length > 2 || ambiguous);
  const query = /(?:^|\s)@([^\s@]*)$/.exec(message.slice(0, caret))?.[1];
  const options = ready.filter((connection) => query === undefined || label(connection).toLowerCase().includes(query.toLowerCase()));
  function choose(connection: AgentConnection) {
    const node = input.current;
    const position = node?.selectionStart ?? message.length;
    const before = message.slice(0, position);
    const next = /(?:^|\s)@[^\s@]*$/.test(before)
      ? before.replace(/(^|\s)@[^\s@]*$/, (_, space: string) => `${space}@${label(connection)} `) + message.slice(position)
      : `${before}${before && !before.endsWith(" ") ? " " : ""}@${label(connection)} ${message.slice(position)}`;
    onMessageChange(next);
    setMenuOpen(false);
    requestAnimationFrame(() => node?.focus());
  }
  const menu = useMentionNavigation(menuOpen, options, () => setMenuOpen(false), choose);
  return <ComposerFrame className="message-composer shared-composer" onSubmit={(event) => {
    event.preventDefault();
    if (!busy && message.trim() && !invalidMention) onSend(matches.map((connection) => connection.id));
  }}>
    <ComposerInput ref={input} {...menu.inputProps} aria-label="普通聊天消息" disabled={busy} value={message} rows={1} maxLength={4000}
      placeholder="发消息或 @AI，Enter 发送"
      onChange={(event) => { onMessageChange(event.target.value); setCaret(event.target.selectionStart); menu.reset();
        setMenuOpen(/(?:^|\s)@[^\s@]*$/.test(event.target.value.slice(0, event.target.selectionStart))); }}
      onClick={(event) => setCaret(event.currentTarget.selectionStart)}
      onCompositionStart={() => { composing.current = true; }}
      onCompositionEnd={() => { composing.current = false; }}
      onKeyDown={(event) => {
        if (composing.current || event.nativeEvent.isComposing) return;
        if (menu.onKeyDown(event)) return;
        if (shouldSendChatMessage(event, composing.current)) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); }
      }} />
    {menuOpen && options.length > 0 && <div ref={menu.list} id={menu.listId} className="mention-menu" role="listbox" aria-label="选择共享项目 AI">
      {options.map((connection) => <button type="button" role="option" tabIndex={-1} id={menu.optionId(connection.id)} aria-selected={menu.activeId === connection.id} key={connection.id}
        onMouseDown={event => event.preventDefault()} onPointerMove={() => menu.activate(connection.id)}
        onClick={() => choose(connection)}>@{label(connection)} <small>默认模型 {connection.defaultModel}</small></button>)}
    </div>}
    {invalidMention && <p className="mention-warning">@ 尚未准确匹配 AI、昵称重复或超过 2 位；请选择候选，或仅发送普通消息。</p>}
    {!!matches.length && !invalidMention && <div className="mention-indicator"><AtSign size={14} /> 本条请求 {matches.map((connection) => `${label(connection)} · ${connection.defaultModel}`).join("、")}；等待 AI 所有者确认，不会立即调用。</div>}
    <div className="composer-actions">
      <span>{message.length}/4000 · {matches.length && !invalidMention ? "使用连接默认模型" : "普通聊天不调用 AI"}</span>
      {onPlan && <ComposerTools onSelect={onPlan} />}
      <button type="button" className="mention-trigger" disabled={!ready.length} aria-haspopup="listbox" aria-expanded={menuOpen && options.length > 0} aria-controls={menuOpen && options.length ? menu.listId : undefined} onClick={() => { menu.reset(); setMenuOpen((open) => !open); input.current?.focus(); }}><AtSign size={15} /> AI</button>
      {invalidMention && <button type="button" className="mention-trigger" disabled={busy || !message.trim()} onClick={onNote}>仅发普通消息</button>}
      <button type="button" className="ask-ai-button" onClick={onAsk}><Bot size={16} /> 请 AI 协助</button>
      <button className="send-button" aria-label={matches.length && !invalidMention ? "提交 AI 请求" : "发送消息"}
        disabled={busy || !message.trim() || invalidMention}>
        {matches.length ? <Bot size={16} /> : null}<Send size={17} /><span>{matches.length && !invalidMention ? "提交请求" : "发送"}</span>
      </button>
    </div>
  </ComposerFrame>;
}
