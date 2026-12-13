import { ComposerFrame, ComposerInput } from './composer-ui.js';
import { useEffect, useRef, useState } from "react";
import { AtSign, Bot, Send } from "lucide-react";
import { api } from "./main.js";
import { shouldSendChatMessage } from "./chat-input.js";
import { useMentionNavigation } from './mention-navigation.js';
import { UsagePanel } from "./usage-ui.js";
import { ComposerTools, type WorkflowTab } from "./composer-tools.js";
import type { AgentConnection, PersonalChatPreference, ReasoningEffort } from "../../../packages/contracts/src/index.js";

type Choice = { connectionId: string; model: string; effort?: ReasoningEffort };
const mentionPattern = (name: string) => new RegExp(`(^|\\s)@${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=$|\\s|[，。！？,.!?])`);

export function PersonalComposer({ projectId, connections, message, busy, onMessageChange,
  onSend, onNote, onError, onOpenConnections, onPlan }: {
  projectId: string;
  connections: AgentConnection[];
  message: string;
  busy: boolean;
  onMessageChange: (text: string) => void;
  onSend: (choice: Choice) => void;
  onNote: () => void;
  onError: (message: string) => void;
  onOpenConnections?: () => void;
  onPlan?: (tab: WorkflowTab) => void;
}) {
  const [saved, setSaved] = useState<PersonalChatPreference | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [mentionedId, setMentionedId] = useState("");
  const [mentionModel, setMentionModel] = useState("");
  const [mentionEffort, setMentionEffort] = useState<ReasoningEffort | undefined>();
  const [mentionOpen, setMentionOpen] = useState(false);
  const [caret, setCaret] = useState(0);
  const input = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  useEffect(() => {
    let live = true;
    setLoading(true);
    void api<PersonalChatPreference | null>(`/projects/${projectId}/personal-chat/preference`)
      .then((value) => { if (live) setSaved(value); })
      .catch((failure) => { if (live) onError(failure.message); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [projectId]);
  useEffect(() => {
    if (!message) { setMentionedId(""); setMentionModel(""); setMentionEffort(undefined); setMentionOpen(false); }
  }, [message]);
  const ready = connections.filter((item) => item.state === "enabled" && item.health === "ready" && item.models?.length);
  const defaultConnection = saved
    ? ready.find((item) => item.id === saved.connectionId)
    : ready[0];
  const typedMatches = ready.filter((item) => mentionPattern(item.name ?? item.agent).test(message));
  const mentioned = ready.find((item) => item.id === mentionedId) ??
    (typedMatches.length === 1 && typedMatches[0].id !== defaultConnection?.id ? typedMatches[0] : undefined);
  const unresolvedMention = /(^|\s)@/.test(message) &&
    (typedMatches.length !== 1 || (mentionedId && typedMatches[0]?.id !== mentionedId));
  const target = mentioned ?? defaultConnection;
  const model = mentioned
    ? mentionModel || mentioned.defaultModel || mentioned.models?.[0]?.id || ""
    : saved?.model || defaultConnection?.defaultModel || defaultConnection?.models?.[0]?.id || "";
  const modelOption = target?.models?.find((item) => item.id === model);
  const effort = mentioned ? mentionEffort : saved?.effort;
  const mentionQuery = /(?:^|\s)@([^\s@]*)$/.exec(message.slice(0, caret))?.[1];
  const mentionOptions = ready.filter((item) =>
    item.id !== defaultConnection?.id &&
    (mentionQuery === undefined || (item.name ?? item.agent).toLowerCase().includes(mentionQuery.toLowerCase())));
  async function saveDefault(choice: Choice) {
    const previous = saved;
    setSaving(true);
    try {
      const updated = await api<PersonalChatPreference>(`/projects/${projectId}/personal-chat/preference`, choice);
      setSaved(updated);
    } catch (failure: any) { setSaved(previous); onError(failure.message); }
    finally { setSaving(false); }
  }
  function chooseMention(connection: AgentConnection) {
    const node = input.current;
    const position = node?.selectionStart ?? message.length;
    const before = message.slice(0, position);
    const next = /(?:^|\s)@[^\s@]*$/.test(before)
      ? before.replace(/(^|\s)@[^\s@]*$/, (_, space: string) => `${space}@${connection.name ?? connection.agent} `) + message.slice(position)
      : `${message}${message && !message.endsWith(" ") ? " " : ""}@${connection.name ?? connection.agent} `;
    onMessageChange(next);
    setMentionedId(connection.id);
    setMentionModel(connection.defaultModel ?? connection.models?.[0]?.id ?? "");
    setMentionEffort(undefined);
    setMentionOpen(false);
    requestAnimationFrame(() => node?.focus());
  }
  const mentionMenu = useMentionNavigation(mentionOpen, mentionOptions, () => setMentionOpen(false), chooseMention);
  function send() {
    if (!message.trim() || busy || saving || loading) return;
    if (unresolvedMention) { onError("@AI 尚未明确匹配，请从候选中选择一位或移除 @"); return; }
    if (mentionedId && !mentioned) { onError("本次 @ 的 AI 当前不可用，请重新选择"); return; }
    if (!target || !modelOption) { onError("请先在“我的 AI”检查连接并选择可用模型"); return; }
    if (saved && !defaultConnection && !mentioned) { onError("默认 AI 当前不可用，请重新选择"); return; }
    onSend({ connectionId: target.id, model, effort });
  }
  return <div className="personal-composer" aria-label="个人 AI 对话输入">
    <details className="composer-choice"><summary><Bot size={14}/><span>{target?.name ?? target?.agent ?? '选择 AI'} · {modelOption?.name ?? (model || '未选模型')}{effort ? ` · ${effort}` : ''}</span></summary><div className="personal-ai-controls">
      <label>默认 AI
        <select aria-label="默认 AI" disabled={busy || saving || loading || !ready.length}
          value={saved?.connectionId ?? defaultConnection?.id ?? ""}
          onChange={(event) => {
            const connection = ready.find((item) => item.id === event.target.value);
            if (connection) void saveDefault({ connectionId: connection.id,
              model: connection.defaultModel ?? connection.models![0].id });
          }}>
          {!ready.length && <option value="">尚无可用 AI</option>}
          {saved && !defaultConnection && <option value={saved.connectionId}>原默认 AI 不可用</option>}
          {ready.map((item) => <option key={item.id} value={item.id}>{item.name ?? item.agent} · {item.agent}</option>)}
        </select>
      </label>
      <label>{mentioned ? "本条模型" : "对话模型"}
        <select aria-label="个人对话模型" disabled={busy || saving || !target} value={model}
          onChange={(event) => {
            if (!target) return;
            if (mentioned) { setMentionModel(event.target.value); setMentionEffort(undefined); }
            else void saveDefault({ connectionId: target.id, model: event.target.value });
          }}>
          {!target && <option value="">先选择 AI</option>}
          {target?.models?.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </label>
      <label>思考强度
        <select aria-label="个人对话思考强度" disabled={busy || saving || !modelOption} value={effort ?? ""}
          onChange={(event) => {
            const next = (event.target.value || undefined) as ReasoningEffort | undefined;
            if (mentioned) setMentionEffort(next);
            else if (target) void saveDefault({ connectionId: target.id, model, effort: next });
          }}>
          <option value="">运行时默认</option>
          {modelOption?.supportedReasoningEfforts?.map((item) => <option key={item} value={item}>{item}</option>)}
        </select>
      </label>
    </div></details>
    {mentioned && <div className="mention-indicator"><AtSign size={14} /> 仅本条交给 {mentioned.name ?? mentioned.agent}；发送后恢复默认 AI
      <button type="button" onClick={() => { onMessageChange(message.replace(mentionPattern(mentioned.name ?? mentioned.agent), "$1").trim()); setMentionedId(""); setMentionModel(""); setMentionEffort(undefined); }}>取消指定</button></div>}
    {unresolvedMention && <p className="mention-warning">@AI 尚未明确匹配；请选择候选，避免发给错误的 AI。</p>}
    {!ready.length && <p className="muted">还没有检查通过的个人 AI。你可以先记笔记，或到“我的 AI”检查连接。 <button type="button" onClick={onOpenConnections}>打开我的 AI</button></p>}
    <ComposerFrame className="message-composer" onSubmit={(event) => { event.preventDefault(); send(); }}>
      <ComposerInput ref={input} {...mentionMenu.inputProps} aria-label="个人对话消息" value={message} disabled={busy} rows={1} maxLength={4000}
        placeholder="给默认 AI 发消息；@ 可临时切换"
        onChange={(event) => {
          const text = event.target.value;
          onMessageChange(text); setCaret(event.target.selectionStart); mentionMenu.reset();
          if (mentioned && !text.includes(`@${mentioned.name ?? mentioned.agent}`)) {
            setMentionedId(""); setMentionModel(""); setMentionEffort(undefined);
          }
          setMentionOpen(/(?:^|\s)@[^\s@]*$/.test(text.slice(0, event.target.selectionStart)));
        }}
        onClick={(event) => setCaret(event.currentTarget.selectionStart)}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => { composing.current = false; }}
        onKeyDown={(event) => {
          if (composing.current || event.nativeEvent.isComposing) return;
          if (mentionMenu.onKeyDown(event)) return;
          if (shouldSendChatMessage(event, composing.current)) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); }
        }} />
      {mentionOpen && mentionOptions.length > 0 && <div ref={mentionMenu.list} id={mentionMenu.listId} className="mention-menu" role="listbox" aria-label="选择本次回答的 AI">
        {mentionOptions.map((item) => <button type="button" key={item.id} role="option" tabIndex={-1} id={mentionMenu.optionId(item.id)} aria-selected={mentionMenu.activeId === item.id}
          onMouseDown={event => event.preventDefault()} onPointerMove={() => mentionMenu.activate(item.id)}
          onClick={() => chooseMention(item)}>@{item.name ?? item.agent} <small>{item.agent}</small></button>)}
      </div>}
      <div className="composer-actions"><span>{message.length}/4000 · {target ? `发送给 ${target.name ?? target.agent}` : "可仅记笔记"}</span>
        {target && <UsagePanel connectionId={target.id} compact floating />}
        {onPlan && <ComposerTools onSelect={onPlan} />}
        <button type="button" aria-haspopup="listbox" aria-expanded={mentionOpen && mentionOptions.length > 0} aria-controls={mentionOpen && mentionOptions.length ? mentionMenu.listId : undefined} onClick={() => { mentionMenu.reset(); setMentionOpen((open) => !open); input.current?.focus(); }} disabled={!mentionOptions.length}><AtSign size={15} /> 其他 AI</button>
        <button type="button" onClick={onNote} disabled={busy || !message.trim()}>仅记笔记</button>
        <button className="send-button" type="submit" disabled={busy || saving || loading || !message.trim() || !target || !modelOption || !!unresolvedMention}>
          <Bot size={16} /><Send size={15} /> 发送给 AI
        </button>
      </div>
    </ComposerFrame>
  </div>;
}
