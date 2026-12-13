import { RunStatusCard } from './run-status-card.js';
import { runPresentation } from './run-presentation.js';
import { useEffect, useRef, useState } from "react";
import {
  Bot,
  ChevronDown,
  FileText,
  MessageSquareReply,
  Search,
  X,
} from "lucide-react";
import { api } from "./main.js";
import { ConnectionChoice } from "./connections.js";
import "./discussion.css";
import type {
  AgentConnection,
  ConversationItem,
  TaskDetail,
} from "../../../packages/contracts/src/index.js";

const short = (value: string, max = 300) =>
  value.length > max ? value.slice(0, max) + "…" : value;
const time = (value: string) =>
  new Date(value).toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });


export function ConversationFeed({
  items,
  members,
  userId,
  personal = false,
  selecting,
  selectedMessages,
  onSelect,
  onReply,
  onAskAnswer,
  onInspect,
  onReviewRequest,
  onCancel,
  onLoadOlder,
  hasOlder,
  onLocate,
  onSaveAnswer,
  onCopy,
}: {
  items: ConversationItem[];
  members: { id: string; username: string }[];
  userId: string;
  personal?: boolean;
  selecting: boolean;
  selectedMessages: string[];
  onSelect: (id: string) => void;
  onReply: (item: ConversationItem) => void;
  onAskAnswer: (item: ConversationItem) => void;
  onInspect: (item: ConversationItem) => void;
  onReviewRequest: (id: string) => void;
  onCancel: (id: string) => void;
  onLoadOlder: () => void;
  hasOlder: boolean;
  onLocate: (id: string) => void;
  onSaveAnswer: (item: ConversationItem) => void;
  onCopy?: (source: import("../../../packages/contracts/src/work-conversations.js").RecordSource) => void;
}) {
  return (
    <>
      {hasOlder && (
        <button className="history-more" onClick={onLoadOlder}>
          加载更早的讨论
        </button>
      )}
      {!items.length && (
        <div className="message-empty">
          <h2>从一句话开始</h2>
          <p>{personal ? "选择默认 AI 开始讨论，也可以只记下一条想法。" : "成员可以直接聊天；需要时再邀请 AI 参与。"}</p>
        </div>
      )}
      {items.map((item) => {
        if (item.kind === "message" && item.message) {
          const m = item.message;
          const mine = m.authorId === userId;
          const name =
            members.find((member) => member.id === m.authorId)?.username ??
            "成员";
          return (
            <article
              key={item.id}
              id={`entry-${item.id}`}
              className={`message-row ${mine ? "mine" : "theirs"} ${selectedMessages.includes(m.id) ? "selected" : ""}`}
            >
              {selecting && (
                <label className="message-select">
                  <input
                    type="checkbox"
                    aria-label={`选择 ${name} 的消息`}
                    checked={selectedMessages.includes(m.id)}
                    onChange={() => onSelect(m.id)}
                  />
                </label>
              )}
              {!mine && (
                <span className="message-avatar" aria-hidden="true">
                  {name[0]}
                </span>
              )}
              <div className="message-content">
                <div className="message-meta">
                  <strong>{mine ? "我" : name}</strong>
                  <time dateTime={m.createdAt}>{time(m.createdAt)}</time>
                </div>
                <div className="message-bubble">
                  {item.reply && (
                    <button
                      className="reply-quote"
                      onClick={() => onLocate(item.reply!.id)}
                    >
                      回复 {item.reply.author}：{short(item.reply.text, 80)}
                    </button>
                  )}
                  <p>{m.text}</p>
                </div>
                {item.requests?.map((request) => <div className="personal-request-state" key={request.id}>
                  <Bot size={13} /> {request.connectionName} · {request.model} · {runPresentation(request.runState ?? request.state, "chat").label}
                  {request.state === "pending" && userId === request.ownerId &&
                    <button onClick={() => onReviewRequest(request.id)}>查看后确认</button>}
                </div>)}
                <div className="message-actions" aria-label="消息操作">
                <button
                  className="message-inline-action"
                  onClick={() => onReply(item)}
                >
                  <MessageSquareReply size={13} /> 引用回复
                </button>
                {onCopy&&<button className="message-inline-action" aria-label="引用到其他聊天／AI 工作" title="引用到其他聊天／AI 工作" onClick={()=>onCopy({kind:"message",id:m.id})}>用于其他对话</button>}
                </div>
              </div>
              {mine && (
                <span className="message-avatar mine" aria-hidden="true">
                  我
                </span>
              )}
            </article>
          );
        }
        if (item.kind === "answer" && item.answer) {
          const answer = item.answer;
          return (
            <article
              key={item.id}
              id={`entry-${item.id}`}
              className="feed-card ai-answer"
            >
              <div className="feed-card-title">
                <Bot size={17} />
                <strong>{answer.connectionName}</strong>
                <span>
                  AI 回答 · {answer.actualModel ?? answer.requestedModel}
                  {answer.requestedEffort ? ` · 请求强度 ${answer.requestedEffort}` : ""}
                  {answer.simulated ? " · 模拟" : ""}
                </span>
                <time>{time(answer.createdAt)}</time>
              </div>
              {personal ? <div className="personal-answer-text">{answer.text}</div> : <details>
                <summary>{short(answer.text, 380)}</summary>
                <pre>{answer.text}</pre>
              </details>}
              <div className="feed-actions">
                <button onClick={() => onReply(item)}>引用回答</button>
                <button onClick={() => onAskAnswer(item)}>继续提问</button>
                <button onClick={() => onSaveAnswer(item)}>
                  保存为项目资料
                </button>
                <button onClick={() => onInspect(item)}>查看来源</button>
                {onCopy&&<button onClick={()=>onCopy({kind:"answer",id:item.answer!.id})}>引用到其他聊天／AI 工作</button>}
              </div>
            </article>
          );
        }
        if (item.task) {
          const question = item.kind === "question";
          return (
            <article
              key={item.id}
              id={`entry-${item.id}`}
              className="feed-card task-entry"
            >
              <div className="feed-card-title">
                {question ? <Bot size={17} /> : <FileText size={17} />}
                <strong>{question ? "邀请 AI 回答" : "协作任务"}</strong>
                {question && (
                  <span>
                    由{" "}
                    {members.find((member) => member.id === item.task?.ownerId)
                      ?.username ?? "成员"}
                    提出
                  </span>
                )}
                <time>{time(item.createdAt)}</time>
              </div>
              <p>{item.task.title}</p>
              {item.requests?.map((request) => (
                <div className="feed-request" key={request.id}>
                  <RunStatusCard state={request.runState ?? request.state} connection={request.connectionName} model={request.model} context="chat" />
                  {request.state === "pending" &&
                    userId === request.requestedById && (
                      <button onClick={() => onCancel(request.id)}>撤销</button>
                    )}
                  {request.state === "pending" &&
                    userId === request.ownerId && (
                      <button onClick={() => onReviewRequest(request.id)}>
                        查看后确认
                      </button>
                    )}
                </div>
              ))}
              <button
                className="message-inline-action"
                onClick={() => onInspect(item)}
              >
                查看{question ? "请求和状态" : "任务成果"}{" "}
                <ChevronDown size={13} />
              </button>
            </article>
          );
        }
        return null;
      })}
    </>
  );
}

export function QuestionComposer({
  projectId,
  sourceIds,
  messageIds,
  contextVersionId,
  initialAnswerId,
  onClose,
  onCreated,
}: {
  projectId: string;
  sourceIds: string[];
  messageIds: string[];
  contextVersionId?: string;
  initialAnswerId?: string;
  onClose: () => void;
  onCreated: () => void;
}) {
  const [connections, setConnections] = useState<AgentConnection[]>([]);
  const [question, setQuestion] = useState("");
  const [choices, setChoices] = useState<
    { connectionId: string; model: string; effort?: import("../../../packages/contracts/src/index.js").ReasoningEffort }[]
  >([{ connectionId: "", model: "" }]);
  const [includeContext, setIncludeContext] = useState(false);
  const [preview, setPreview] = useState<{
    input: string;
    targets: { name: string; model: string }[];
    signature: string;
  }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [clientId] = useState(() => crypto.randomUUID());
  useEffect(() => {
    void api<AgentConnection[]>(`/connections?projectId=${projectId}`)
      .then((items) => {
        setConnections(items);
        const first = items.find((item) => item.health === "ready");
        if (first)
          setChoices([
            {
              connectionId: first.id,
              model: first.defaultModel ?? first.models?.[0]?.id ?? "",
              effort: undefined,
            },
          ]);
      })
      .catch((e) => setError(e.message));
  }, [projectId]);
  const input = () => ({
    clientId,
    question,
    targets: choices,
    sourceIds,
    messageIds,
    answerIds: initialAnswerId ? [initialAnswerId] : [],
    contextVersionId: includeContext ? (contextVersionId ?? null) : null,
  });
  async function requestPreview() {
    setBusy(true);
    setError("");
    const payload = input();
    try {
      const result = await api<{
        input: string;
        targets: { name: string; model: string }[];
      }>(`/projects/${projectId}/questions/preview`, payload);
      setPreview({ ...result, signature: JSON.stringify(payload) });
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  async function submit() {
    if (preview?.signature !== JSON.stringify(input())) {
      setError("内容已变化，请重新预览");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await api(`/projects/${projectId}/questions`, input());
      onCreated();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="question-composer" aria-label="邀请 AI 回答">
      <div className="question-heading">
        <div>
          <strong>请 AI 协助</strong>
          <p>每位 AI 由所有者单独确认；回答会发布到项目聊天。</p>
        </div>
        <button aria-label="关闭 AI 请求" onClick={onClose}>
          <X size={17} />
        </button>
      </div>
      <textarea
        aria-label="本次问题"
        value={question}
        onChange={(e) => {
          setQuestion(e.target.value);
          setPreview(undefined);
        }}
        rows={3}
        maxLength={8000}
        placeholder="希望 AI 回答什么？"
      />
      {choices.map((choice, index) => (
        <div className="question-target" key={index}>
          <ConnectionChoice
            label={`接收方 ${index + 1}`}
            connections={connections}
            value={choice}
            onChange={(value) => {
              setChoices((current) =>
                current.map((item, i) => (i === index ? value : item)),
              );
              setPreview(undefined);
            }}
          />
          {index === 1 && (
            <button
              onClick={() => {
                setChoices(choices.slice(0, 1));
                setPreview(undefined);
              }}
            >
              移除第二位
            </button>
          )}
        </div>
      ))}
      {choices.length === 1 && (
        <button
          className="secondary"
          onClick={() => {
            setChoices([...choices, { connectionId: "", model: "" }]);
            setPreview(undefined);
          }}
        >
          再邀请一位 AI
        </button>
      )}
      <div className="question-context">
        <span>
          已选 {messageIds.length} 条消息、{sourceIds.length} 份资料
          {initialAnswerId ? "、1 条 AI 回答" : ""}
        </span>
        {contextVersionId && (
          <label>
            <input
              type="checkbox"
              checked={includeContext}
              onChange={(e) => {
                setIncludeContext(e.target.checked);
                setPreview(undefined);
              }}
            />{" "}
            带入正式工程上下文
          </label>
        )}
      </div>
      {error && (
        <p className="alert" role="alert">
          {error}
        </p>
      )}
      {!preview || preview.signature !== JSON.stringify(input()) ? (
        <button
          className="primary"
          disabled={
            busy ||
            !question.trim() ||
            choices.some((choice) => !choice.connectionId || !choice.model)
          }
          onClick={() => void requestPreview()}
        >
          预览发送内容
        </button>
      ) : (
        <div className="question-preview">
          <p>
            将分别发送给：
            {preview.targets
              .map((target) => `${target.name} · ${target.model}`)
              .join("、")}
            。本次不会自动调用。
          </p>
          <pre>{preview.input}</pre>
          <button
            className="primary"
            disabled={busy}
            onClick={() => void submit()}
          >
            提交给 AI 所有者确认
          </button>
          <button onClick={() => setPreview(undefined)}>返回修改</button>
        </div>
      )}
    </section>
  );
}

export function ConversationSearch({
  projectId,
  onSelect,
}: {
  projectId: string;
  onSelect: (item: ConversationItem) => void;
}) {
  const [query, setQuery] = useState("");
  const [type, setType] = useState<"all" | "member" | "ai">("all");
  const [results, setResults] = useState<ConversationItem[]>([]);
  const [nextBefore, setNextBefore] = useState<number>();
  const [hasMore, setHasMore] = useState(false);
  const [error, setError] = useState("");
  const generation = useRef(0);
  useEffect(() => {
    generation.current++;
    setQuery("");
    setResults([]);
    setNextBefore(undefined);
    setHasMore(false);
    setError("");
  }, [projectId]);
  function clearResults() {
    generation.current++;
    setResults([]);
    setNextBefore(undefined);
    setHasMore(false);
    setError("");
  }
  async function search(more = false) {
    if (!query.trim()) return;
    const currentGeneration = generation.current;
    try {
      const data = await api<{
        items: ConversationItem[];
        nextBefore?: number;
      }>(
        `/projects/${projectId}/conversation/search?query=${encodeURIComponent(query)}&type=${type}${more && nextBefore ? `&before=${nextBefore}` : ""}`,
      );
      if (currentGeneration !== generation.current) return;
      setResults((current) =>
        more ? [...current, ...data.items] : data.items,
      );
      setNextBefore(data.nextBefore);
      setHasMore(data.items.length === 20);
      setError("");
    } catch (e: any) {
      if (currentGeneration === generation.current) setError(e.message);
    }
  }
  return (
    <div className="conversation-search">
      <div>
        <Search size={16} />
        <input
          aria-label="搜索项目讨论"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            clearResults();
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") void search();
          }}
          placeholder="搜索本项目消息与 AI 回答"
        />
        <select
          aria-label="搜索范围"
          value={type}
          onChange={(e) => {
            setType(e.target.value as typeof type);
            clearResults();
          }}
        >
          <option value="all">全部</option>
          <option value="member">成员</option>
          <option value="ai">AI</option>
        </select>
        <button onClick={() => void search()}>搜索</button>
      </div>
      {error && <p role="alert">{error}</p>}
      {query &&
        results.map((item) => (
          <button key={item.id} onClick={() => onSelect(item)}>
            {short(item.message?.text ?? item.answer?.text ?? "", 110)}
          </button>
        ))}
      {hasMore && <button onClick={() => void search(true)}>更多结果</button>}
    </div>
  );
}

export function ConversationSide({
  item,
  members,
  onClose,
  onOpenTask,
}: {
  item: ConversationItem;
  members: { id: string; username: string }[];
  onClose: () => void;
  onOpenTask: (taskId: string) => void;
}) {
  const [detail, setDetail] = useState<TaskDetail>();
  useEffect(() => {
    setDetail(undefined);
    if (item.kind === "task" && item.task)
      void api<TaskDetail>(`/tasks/${item.task.id}`)
        .then(setDetail)
        .catch(() => {});
  }, [item.kind, item.objectId]);
  const latest = detail?.versions.at(-1);
  return (
    <aside
      className="project-drawer conversation-inspector"
      aria-label="讨论详情"
    >
      <div className="drawer-heading">
        <div>
          <p className="eyebrow">当前选中</p>
          <h2>
            {item.kind === "answer"
              ? "AI 回答"
              : item.kind === "question"
                ? "AI 问答请求"
                : "任务成果"}
          </h2>
        </div>
        <button className="icon-button" aria-label="关闭详情" onClick={onClose}>
          <X size={18} />
        </button>
      </div>
      {item.answer && (
        <>
          <p>
            <strong>{item.answer.connectionName}</strong> ·{" "}
            {item.answer.actualModel ?? item.answer.requestedModel}
            {item.answer.requestedEffort ? ` · 请求强度 ${item.answer.requestedEffort}` : ""}
            {item.answer.simulated ? " · 模拟" : ""}
          </p>
          <p className="muted">
            由{" "}
            {members.find((m) => m.id === item.answer?.requestedById)
              ?.username ?? "成员"}
            请求，
            {members.find((m) => m.id === item.answer?.confirmedById)
              ?.username ?? "AI 所有者"}
            确认 · {time(item.answer.createdAt)}
          </p>
          <pre>{item.answer.text}</pre>
        </>
      )}
      {item.task && (
        <>
          <h3>{item.task.title}</h3>
          {item.kind === "question" && (
            <>
              <p>以下是创建时固定的发送内容。后续聊天不会自动加入。</p>
              <pre>{item.task.fixedInput}</pre>
              {item.requests?.map((request) => (
                <p key={request.id}>
                  {request.connectionName} · {request.model} ·{" "}
                  {runPresentation(request.runState ?? request.state, "chat").label}
                </p>
              ))}
            </>
          )}
          {item.kind === "task" && (
            <>
              {latest ? (
                <>
                  <p>最新固定版本 · {latest.id.slice(0, 8)}</p>
                  <pre>
                    {latest.files
                      .map((file) => `## ${file.path}\n${file.content}`)
                      .join("\n\n")}
                  </pre>
                  <details>
                    <summary>变化与验证</summary>
                    <pre>{latest.diff || "内容没有变化"}</pre>
                    <p>
                      测试：{latest.test.status} · 退出码{" "}
                      {latest.test.exitCode ?? "未运行"}
                    </p>
                  </details>
                </>
              ) : (
                <p>暂未产生固定成果。</p>
              )}
              <button
                className="primary"
                onClick={() => onOpenTask(item.task!.id)}
              >
                打开 AI 工作与成果
              </button>
            </>
          )}
        </>
      )}
    </aside>
  );
}
