import { ComposerFrame, ComposerInput } from './composer-ui.js';
import { RunStatusCard } from './run-status-card.js';
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Bot,
  ChevronRight,
  FileText,
  ListChecks,
  Plus,
  Send,
  Square,
  X,
} from "lucide-react";
import { api } from "./main.js";
import { PendingSendStore, pendingSendKey, validSendId, validSendText, validSendStrings } from './chat-send-state.js';
import { PendingChatSend } from './pending-chat-send.js';
const SharedDraftEditor = lazy(() => import('./shared-drafts.js').then(module => ({default:module.SharedDraftEditor})));
import { ExecutionControlPanel } from './execution-control-ui.js';
import { LocalWorkspacePanel } from './local-workspace-ui.js';
import './local-collaboration.css';
import { artifactArrival, type ArtifactSnapshot } from "./artifact-arrivals.js";
import { appendRevisionDraft, revisionMatches, type RevisionBase, type RevisionDraft } from "./revision-draft.js";
import {
  WorkModelPicker,
  SkillPicker,
  type WorkCatalog,
} from "./work-selectors.js";
import { ComposerTools, type WorkflowTab } from "./composer-tools.js";
import type { ProjectWorkAccess } from "./work-members.js";
import type {
  RecordSource,
  WorkConversation,
  WorkSelection,
  WorkTurn,
  WorkQuote,
} from "../../../packages/contracts/src/work-conversations.js";
import type {
  Project,
  Task,
  RunEvent,
  ImportedSnapshot,
} from "../../../packages/contracts/src/index.js";
type PendingWorkSend = { clientId: string; text: string; mode: WorkTurn['mode']; selection: WorkSelection; skillVersionIds: string[]; quoteIds: string[]; versionId?: string; allowTests: boolean };
function validWorkSend(value: unknown): value is PendingWorkSend {
  if (!value || typeof value !== 'object') return false;
  const item = value as PendingWorkSend;
  return validSendId(item.clientId) && validSendText(item.text) && !!item.text.trim() && ['execute', 'plan', 'review'].includes(item.mode) &&
    typeof item.selection?.connectionId === 'string' && !!item.selection.connectionId && typeof item.selection.model === 'string' && !!item.selection.model &&
    validSendStrings(item.skillVersionIds, 5) && validSendStrings(item.quoteIds, 10) && (item.versionId === undefined || validSendId(item.versionId)) && typeof item.allowTests === 'boolean';
}
type Turn = WorkTurn & {
  request: { id: string; state: string; ownerId: string; closeReason?: string };
  run?: {
    id: string;
    state: string;
    output: string;
    error?: string;
    actualModel?: string;
    simulated: boolean;
  };
  events: RunEvent[];
  versions: { id: string; number: number; hash: string; partial: boolean }[];
};
type Detail = {
  conversation: WorkConversation;
  kind: string;
  canWrite: boolean;
  turns: Turn[];
  quotes: WorkQuote[];
  versions: { id: string; number: number; hash: string; partial: boolean }[];
  plans: { id: string; content: string; createdAt: string }[];
};

export const workConversationChanged = () =>
  window.dispatchEvent(new Event("relay-work-conversations"));
export function WorkConversationList({
  projectId,
  selected,
  onSelect,
  onNew,
  onArtifact,
}: {
  projectId: string;
  selected?: string;
  onSelect: (c: WorkConversation) => void;
  onNew: () => void;
  onArtifact: (taskId: string, kind: "result" | "workflow") => void;
}) {
  const [items, setItems] = useState<WorkConversation[]>([]),
    [notice, setNotice] = useState("");
  useEffect(() => {
    let valid = true;
    const load = () =>
      void api<WorkConversation[]>(`/projects/${projectId}/work-conversations`)
        .then((r) => {
          if (valid) setItems(r);
        })
        .catch((e) => {
          if (valid) setNotice(e.message);
        });
    load();
    window.addEventListener("relay-work-conversations", load);
    return () => {
      valid = false;
      window.removeEventListener("relay-work-conversations", load);
    };
  }, [projectId]);
  return (
    <section className="work-conversation-list" aria-label="AI 工作与成果导航">
      <div className="side-section-title">
        <span>AI 工作</span>
        <button
          className="icon-button"
          aria-label="新建 AI 工作对话"
          onClick={onNew}
        >
          <Plus size={16} />
        </button>
      </div>
      {notice && <small>{notice}</small>}
      {items.map((c) => (
        <div
          className={
            c.id === selected ? "work-nav-item selected" : "work-nav-item"
          }
          key={c.id}
        >
          <button onClick={() => onSelect(c)}>
            <Bot size={14} />
            <span>{c.title}</span>
            <ChevronRight size={13} />
          </button>
          {c.id === selected && (
            <div className="work-artifact-nav">
              <button onClick={() => onArtifact(c.taskId, "result")}>
                <FileText size={13} />
                成果 · 文件与界面
              </button>
              <button onClick={() => onArtifact(c.taskId, "workflow")}>
                <ListChecks size={13} />
                方案 · 固定计划
              </button>
            </div>
          )}
        </div>
      ))}
      {!items.length && (
        <button className="side-ai-manage" onClick={onNew}>
          从一句要求开始工作
        </button>
      )}
    </section>
  );
}

export function WorkChat({
  project,
  userId,
  active,
  conversationId,
  onChoose,
  onConfirm,
  onArtifact,
  onWorkflow,
  onCopy,
  onChanged,
  onManage,
  onHandoff,
  onReveal,
  revisionDraft,
  onContinueRevision,
}: {
  project: Project;
  userId: string;
  active: boolean;
  conversationId?: string;
  onChoose: (c: WorkConversation) => void;
  onConfirm: (requestId: string) => void;
  onArtifact: (taskId: string, versionId?: string) => void;
  onWorkflow: (tab: WorkflowTab, taskId?: string) => void;
  onCopy: (source: RecordSource) => void;
  onChanged: () => void;
  onManage?: (connectionId?: string) => void;
  onHandoff?: (taskId: string, instructions: string) => void;
  onReveal?: (taskId: string, kind: "plan" | "result", id: string) => void;
  revisionDraft?: RevisionDraft;
  onContinueRevision?: (taskId: string, base: RevisionBase, text: string) => void;
}) {
  const [selectionLabel,setSelectionLabel]=useState('选择 AI 与模型');
  const [detail, setDetail] = useState<Detail>(),
    [access, setAccess] = useState<ProjectWorkAccess>(),
    [selection, setSelection] = useState<WorkSelection>(),
    [followDefault, setFollowDefault] = useState(true),
    [busy, setBusy] = useState(false),
    [notice, setNotice] = useState(""),
    [kind, setKind] = useState<"document" | "code">(
      project.importSnapshotId ? "code" : "document",
    ),
    [scope, setScope] = useState<string[]>([]),
    [snapshot, setSnapshot] = useState<ImportedSnapshot>(),
    [legacy, setLegacy] = useState<Task[]>([]),
    [existing, setExisting] = useState("");
  const [text, setText] = useState(""),
    [skills, setSkills] = useState<string[]>([]),
    [quotes, setQuotes] = useState<string[]>([]),
    [mode, setMode] = useState<WorkTurn["mode"]>("execute"),
    [tests, setTests] = useState(false),
    [newActivity, setNewActivity] = useState(false);
  const [proposedRevision,setProposedRevision] = useState<RevisionDraft>();
  const [collaboration,setCollaboration]=useState<'draft'|'control'|'files'>();
  const [revisionBase,setRevisionBase] = useState<RevisionBase>();
  const consumedRevision = useRef<number | undefined>(undefined);
  const list = useRef<HTMLDivElement>(null),
    nearBottom = useRef(true),
    textarea = useRef<HTMLTextAreaElement>(null),
    current = useRef(project.id + ":" + conversationId),
    client = useRef(crypto.randomUUID()),
    refreshRef = useRef<() => Promise<void>>(async () => {});
  const workOutbox = useRef(new PendingSendStore<PendingWorkSend>(validWorkSend));
  const [, updateWorkOutbox] = useState(0);
  const mounted = useRef(true), actionInFlight = useRef(false);
  useEffect(() => { mounted.current = true; setBusy(actionInFlight.current); return () => { mounted.current = false; }; }, []);
  current.current = project.id + ":" + conversationId;
  const seenArtifacts = useRef<ArtifactSnapshot | undefined>(undefined);
  const loadSequence = useRef(0);
  const reveal = useRef(onReveal);
  reveal.current = onReveal;
  const draftKey = `relay-work-draft:${userId}:${project.id}:${conversationId ?? "new"}`;
  const scrollKey = `relay-work-scroll:${userId}:${project.id}:${conversationId ?? 'new'}`;
  const restoredScrollKey = useRef('');
  async function load() {
    const sequence = ++loadSequence.current;
    const key = project.id + ":" + conversationId;
    const [a, d] = await Promise.all([
      api<ProjectWorkAccess>(`/projects/${project.id}/work-access`),
      conversationId
        ? api<Detail>(`/work-conversations/${conversationId}`)
        : undefined,
    ]);
    if (current.current !== key || sequence !== loadSequence.current) return;
    setAccess(a);
    setDetail(d);
    if (d) {
      const next = { key, plans: d.plans.map(p => p.id), versions: d.versions.map(v => v.id) };
      const arrival = artifactArrival(seenArtifacts.current, next);
      seenArtifacts.current = next;
      if (arrival) reveal.current?.(d.conversation.taskId, arrival.kind, arrival.id);
    } else seenArtifacts.current = undefined;
    if (d) setKind(d.kind === "code" ? "code" : "document");
  }
  refreshRef.current = load;
  useEffect(() => {
    if (!active) return;
    const reload = () =>
      void refreshRef.current().catch((e) => setNotice(e.message));
    reload();
    const t = setInterval(reload, 2500);
    window.addEventListener("relay-work-conversations", reload);
    return () => {
      clearInterval(t);
      window.removeEventListener("relay-work-conversations", reload);
    };
  }, [project.id, conversationId, active]);
  useEffect(() => {
    if (followDefault) setSelection(access?.defaultSelection);
  }, [access?.revision, followDefault, project.id, conversationId]);
  useEffect(() => {
    setNotice("");
    setDetail(undefined);
    setQuotes([]);
    nearBottom.current = true;
    setNewActivity(false);
    client.current = crypto.randomUUID();
    try {
      const d = JSON.parse(sessionStorage.getItem(draftKey) ?? "{}");
      setText(typeof d.text === "string" ? d.text : "");
      setQuotes(Array.isArray(d.quotes) ? d.quotes.filter((id: unknown) => typeof id === 'string') : []);
      setRevisionBase(typeof d.revisionBase?.versionId === "string" && typeof d.revisionBase?.versionHash === "string" ? d.revisionBase : undefined);
      setSkills(Array.isArray(d.skills) ? d.skills : []);
      setMode(
        ["execute", "plan", "review"].includes(d.mode) ? d.mode : "execute",
      );
      const override =
        d.followDefault === false &&
        typeof d.selection?.connectionId === "string" &&
        typeof d.selection?.model === "string";
      setFollowDefault(!override);
      setSelection(override ? d.selection : access?.defaultSelection);
    } catch {
      setText("");
      setRevisionBase(undefined);
      setSkills([]);
      setMode("execute");
      setFollowDefault(true);
      setSelection(access?.defaultSelection);
    }
  }, [draftKey]);
  useEffect(()=>{
    setProposedRevision(undefined);
  },[draftKey]);
  useEffect(()=>{
    if(revisionDraft && detail?.conversation.taskId === revisionDraft.taskId && consumedRevision.current !== revisionDraft.serial) {
      consumedRevision.current=revisionDraft.serial;
      setProposedRevision(revisionDraft);
    }
  },[revisionDraft?.serial,detail?.conversation.taskId]);
  useEffect(() => {
    if (conversationId) return;
    let valid = true;
    void api<any>("/home")
      .then((h) => {
        if (valid)
          setLegacy(
            h.tasks.filter(
              (t: Task) =>
                t.projectId === project.id &&
                t.kind !== "discussion" &&
                !t.comparisonId &&
                !t.workConversationId &&
                !t.validationStep,
            ),
          );
      })
      .catch((e) => setNotice(e.message));
    if (project.importSnapshotId)
      void api<ImportedSnapshot>(`/projects/${project.id}/import`)
        .then((s) => {
          if (valid) setSnapshot(s);
        })
        .catch((e) => setNotice(e.message));
    return () => {
      valid = false;
    };
  }, [project.id, conversationId]);
  function saveDraft(
    nextText = text,
    nextSkills = skills,
    nextMode = mode,
    nextSelection = selection,
    nextFollow = followDefault,
    nextBase: RevisionBase | null | undefined = revisionBase,
    nextQuotes = quotes,
  ) {
    try {
      sessionStorage.setItem(
        draftKey,
        JSON.stringify({
          text: nextText,
          skills: nextSkills,
          mode: nextMode,
          selection: nextSelection,
          followDefault: nextFollow,
          revisionBase: nextBase ?? null,
          quotes: nextQuotes,
        }),
      );
    } catch {
      /* In-memory draft remains usable. */
    }
  }
  const activity = detail?.turns
    .map(
      (t) =>
        `${t.id}:${t.run?.state}:${t.run?.output.length}:${t.events.at(-1)?.seq}`,
    )
    .join("|");
  useLayoutEffect(() => {
    if (!list.current || !detail || detail.conversation.id !== conversationId || !active) return;
    if (restoredScrollKey.current !== scrollKey) {
      restoredScrollKey.current = scrollKey;
      try {
        const saved = sessionStorage.getItem(scrollKey);
        if (saved !== null && Number.isFinite(Number(saved)) && Number(saved) >= 0) {
          list.current.scrollTop = Number(saved);
          nearBottom.current = list.current.scrollHeight - list.current.scrollTop - list.current.clientHeight < 72;
          setNewActivity(!nearBottom.current);
          return;
        }
      } catch { /* Disabled session storage leaves ordinary following available. */ }
    }
    if (nearBottom.current) list.current.scrollTop = list.current.scrollHeight;
    else setNewActivity(true);
  }, [activity, scrollKey, !!detail, active]);
  const canWrite = access?.canWrite === true,
    latest = detail?.versions.at(-1),
    staleRevision = Boolean(revisionBase && !revisionMatches(revisionBase,latest)),
    waiting = detail?.turns.find(
      (t) =>
        t.request.state === "pending" ||
        [
          "queued",
          "running",
          "waiting_approval",
          "stopping",
          "unknown",
        ].includes(t.run?.state ?? ""),
    );
  async function act(fn: () => Promise<unknown>) {
    if (actionInFlight.current) return;
    const scope = current.current;
    actionInFlight.current = true;
    setBusy(true);
    setNotice("");
    try {
      await fn();
      if (!mounted.current || current.current !== scope) return;
      await load();
      workConversationChanged();
      onChanged();
    } catch (e: any) {
      if (mounted.current && current.current === scope) setNotice(e.message);
    } finally {
      actionInFlight.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  async function create() {
    const c = await api<WorkConversation>(
      `/projects/${project.id}/work-conversations`,
      {
        clientId: client.current,
        title: text.trim().slice(0, 60) || "新的 AI 工作",
        kind,
        taskId: existing || undefined,
        fileScope: scope,
      },
    );
    // Carry the unsent draft, not a request. Creating/opening a conversation never invokes AI.
    try {
      sessionStorage.setItem(
        `relay-work-draft:${userId}:${project.id}:${c.id}`,
        JSON.stringify({ text, skills, mode, selection, followDefault }),
      );
    } catch {}
    onChoose(c);
    return c;
  }
  async function send() {
    if (!conversationId || !selection) return;
    if (staleRevision) throw Error("修订起点已变化；原草稿已保留，请从原固定版本接续。");
    const key = pendingSendKey('work', userId, `${project.id}:${conversationId}`);
    if (workOutbox.current.read(key).length) throw Error('请先核对上次发送的原工作消息；当前新草稿已保留。');
    const payload: PendingWorkSend = {
      clientId: crypto.randomUUID(),
      text,
      mode,
      selection,
      skillVersionIds: skills,
      quoteIds: quotes,
      versionId: revisionBase?.versionId ?? latest?.id,
      allowTests: mode === "plan" ? false : tests,
    };
    if (!workOutbox.current.remember(key, payload)) {
      workOutbox.current.forget(key, payload.clientId);
      throw Error('浏览器暂时无法保存待核对工作消息，草稿已保留。请恢复本地存储后再发送。');
    }
    setText("");
    saveDraft("", skills, mode,selection,followDefault,null,[]);
    setRevisionBase(undefined);
    setQuotes([]);
    updateWorkOutbox(value => value + 1);
    await deliverWorkMessage(workOutbox.current.read(key).find(item => item.clientId === payload.clientId)!);
  }
  async function deliverWorkMessage(payload: PendingWorkSend) {
    if (!conversationId) return;
    const scope = `${project.id}:${conversationId}`, key = pendingSendKey('work', userId, scope);
    if (!workOutbox.current.acquire(key, payload.clientId)) return;
    let turn: WorkTurn;
    try { turn = await api<WorkTurn>(`/work-conversations/${conversationId}/turns`, payload); }
    finally { workOutbox.current.release(key, payload.clientId); }
    if (!mounted.current) return;
    workOutbox.current.forget(key, payload.clientId); updateWorkOutbox(value => value + 1);
    if (current.current !== scope) return;
    await load();
    if (!mounted.current || current.current !== scope) return;
    const requests = await api<any[]>(`/projects/${project.id}/requests`);
    if (!mounted.current || current.current !== scope) return;
    if (requests.find((r) => r.id === turn.requestId)?.ownerId === userId)
      onConfirm(turn.requestId);
    else setNotice("工作消息已固定，等待连接所有者查看并确认；尚未调用 AI。");
  }
  const pendingWorkMessages = conversationId ? workOutbox.current.read(pendingSendKey('work', userId, `${project.id}:${conversationId}`)) : [];
  return (
    <section className="ai-work-conversation" aria-label="AI 工作对话">
      <header className="ai-work-heading">
        <div>
          <strong>{detail?.conversation.title ?? "开始一段 AI 工作"}</strong>
          <small>
            {canWrite
              ? "输入要求 → 核对本次调用 → 查看固定成果"
              : "只读参与 · 可在普通聊天讨论，由负责人授予工作发言权"}
          </small>
        </div>
        {detail && (
          <div className="button-row">
          {detail.kind==='document'&&<button onClick={()=>setCollaboration(collaboration==='draft'?undefined:'draft')}>共同编辑</button>}
          <button onClick={()=>setCollaboration(collaboration==='control'?undefined:'control')}>协作操作权</button>
          {detail.kind==='document'&&project.ownerId===userId&&<button onClick={()=>setCollaboration(collaboration==='files'?undefined:'files')}>本机文件</button>}
          {detail.plans.length > 0 && <button onClick={()=>onReveal?.(detail.conversation.taskId,"plan",detail.plans.at(-1)!.id)}>查看方案</button>}
          <button onClick={() => onArtifact(detail.conversation.taskId)}>
            查看成果
          </button>
          </div>
        )}
      </header>
      {detail&&collaboration&&<section className="work-collaboration-panel" aria-label="协作面板">
        <button className="close-collaboration" aria-label="关闭协作面板" onClick={()=>setCollaboration(undefined)}><X size={16}/></button>
        {collaboration==='draft'?<Suspense fallback={<p role="status">正在准备共同编辑器…</p>}><SharedDraftEditor key={`${userId}:${detail.conversation.taskId}`} taskId={detail.conversation.taskId} userId={userId}
          request={(path,body)=>api(path.replace(/^\/api/,''),body)}
          onSaveSnapshot={async snapshot=>{
            const version=await api(`/tasks/${snapshot.taskId}/manual-version`,{content:snapshot.content,parentId:snapshot.parentVersionId});
            setNotice('共同文稿已保存为固定版本；AI调用请使用这个版本继续修订。');onChanged();onArtifact(snapshot.taskId,version.id);
          }}/></Suspense>:collaboration==='files'?<LocalWorkspacePanel key={`${userId}:${detail.conversation.taskId}`} taskId={detail.conversation.taskId} onChanged={onChanged}/>:<ExecutionControlPanel key={`${userId}:${project.id}:${detail.conversation.taskId}`} project={project} userId={userId} taskId={detail.conversation.taskId} onChanged={onChanged}/>}
      </section>}
      {notice && (
        <div className="work-chat-notice" role="status">
          {notice}
          <button aria-label="关闭工作提示" onClick={() => setNotice("")}>
            <X size={13} />
          </button>
        </div>
      )}
      <div
        ref={list}
        className="ai-work-messages"
        role="log"
        aria-label="AI 工作记录"
        onWheel={event => { if (event.deltaY < 0) nearBottom.current = false; }}
        onScroll={() => {
          const e = list.current!;
          if (detail?.conversation.id !== conversationId || !active) return;
          nearBottom.current =
            e.scrollHeight - e.scrollTop - e.clientHeight < 72;
          if (nearBottom.current) setNewActivity(false);
          try { sessionStorage.setItem(scrollKey, String(e.scrollTop)); } catch { /* Keep the current viewport. */ }
        }}
      >
        {!conversationId ? (
          <div className="work-start">
            <Bot size={28} />
            <h2>把要求留在对话里，把成果留在版本里</h2>
            <p>
              不用来回切换表单。创建一次工作，之后可继续开发、只读规划或更换 AI
              审阅；每一步仍明确确认。
            </p>
            {legacy.length > 0 && (
              <label>
                接着已有任务做
                <select
                  aria-label="选择已有工作任务"
                  value={existing}
                  onChange={(e) => setExisting(e.target.value)}
                >
                  <option value="">新建工作</option>
                  {legacy.map((t) => (
                    <option value={t.id} key={t.id}>
                      {t.title}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {!existing && (
              <>
                <label>
                  成果类型
                  <select
                    aria-label="新工作成果类型"
                    value={kind}
                    onChange={(e) =>
                      setKind(e.target.value as "document" | "code")
                    }
                  >
                    <option
                      value="document"
                      disabled={!!project.importSnapshotId}
                    >
                      Markdown 文稿
                    </option>
                    <option
                      value="code"
                      disabled={
                        !project.importSnapshotId &&
                        (project.visibility === "shared" ||
                          userId !== "local-owner")
                      }
                    >
                      {project.importSnapshotId ? "导入工程" : "Todo 代码"}
                    </option>
                  </select>
                </label>
                {snapshot && (
                  <details>
                    <summary>
                      选择本次允许处理的工程文件 · {scope.length} 个
                    </summary>
                    {snapshot.files
                      .filter((f) => f.kind === "text")
                      .map((f) => (
                        <label key={f.path}>
                          <input
                            type="checkbox"
                            checked={scope.includes(f.path)}
                            onChange={(e) =>
                              setScope(
                                e.target.checked
                                  ? [...scope, f.path]
                                  : scope.filter((p) => p !== f.path),
                              )
                            }
                          />
                          {f.path}
                        </label>
                      ))}
                  </details>
                )}
              </>
            )}
            <button
              className="primary"
              disabled={busy || !canWrite}
              onClick={() => void act(create)}
            >
              {existing ? "打开此任务的工作对话" : "创建工作对话"}（不调用 AI）
            </button>
          </div>
        ) : (
          <>
            {!detail?.turns.length && (
              <div className="work-start">
                <h2>我们这次要完成什么？</h2>
                <p>
                  下方选择 AI、工作方式和
                  Skill，写清要求即可。普通聊天不会自动进入本次工作。
                </p>
              </div>
            )}
            {detail?.turns.map((t) => (
              <article className="work-turn" key={t.id}>
                <div className="work-turn-user">
                  <div>
                    <strong>
                      {access?.members.find((m) => m.id === t.authorId)
                        ?.username ?? "原成员"}
                    </strong>
                    <small>{new Date(t.createdAt).toLocaleString()}</small>
                  </div>
                  <p>{t.text}</p>
                  <small>
                    {t.mode === "plan"
                      ? "只读计划"
                      : t.mode === "review"
                        ? "只读审阅"
                        : "执行"}{" "}
                    · {t.skillVersionIds.length} 份固定 Skill ·{" "}
                    {t.quoteIds.length} 条引用
                  </small>
                </div>
                <div className="work-turn-ai">
                  <RunStatusCard state={t.run?.state ?? t.request.state} connection={t.connectionName ?? '连接名称未报告'}
                    model={t.selection.model} actualModel={t.run?.actualModel} simulated={t.run?.simulated}
                    summary={`已保存 ${t.events.filter(e => e.kind !== "text").length} 条执行事件 · ${t.versions.length} 个固定版本`} />
                  <div className="ai-output">
                    {t.run?.output ||
                      t.events
                        .filter((e) => e.kind === "text")
                        .map((e) => e.text)
                        .join("") ||
                      "尚未生成回答。等待确认不消耗模型额度。"}
                  </div>
                  {(t.run?.error || t.request.closeReason) && (
                    <p role="status">{t.run?.error ?? t.request.closeReason}</p>
                  )}
                  {t.events.some((e) => e.kind !== "text") && (
                    <details>
                      <summary>
                        {t.run?.simulated
                          ? "本轮模拟事件（不计入真实验收）"
                          : "本轮执行事件与证据"}
                      </summary>
                      <pre>
                        {t.events
                          .filter((e) => e.kind !== "text")
                          .map((e) => `${e.kind}: ${e.text}`)
                          .join("\n")}
                      </pre>
                    </details>
                  )}
                  <div className="work-turn-actions">
                    {t.request.state === "pending" &&
                      t.request.ownerId === userId && (
                        <button onClick={() => onConfirm(t.request.id)}>
                          查看并确认这一步
                        </button>
                      )}
                    {t.request.state === "pending" &&
                      (t.authorId === userId ||
                        t.request.ownerId === userId) && (
                        <button
                          disabled={busy}
                          onClick={() =>
                            void act(() =>
                              api(`/requests/${t.request.id}/cancel`, {}),
                            )
                          }
                        >
                          撤销请求
                        </button>
                      )}
                    {t.run &&
                      [
                        "queued",
                        "running",
                        "waiting_approval",
                        "stopping",
                      ].includes(t.run.state) &&
                      (t.authorId === userId ||
                        t.request.ownerId === userId ||
                        access?.ownerId === userId) && (
                        <button
                          disabled={busy || t.run.state === "stopping"}
                          onClick={() =>
                            void act(() => api(`/runs/${t.run!.id}/stop`, {}))
                          }
                        >
                          <Square size={13} />
                          请求停止
                        </button>
                      )}
                    {t.versions.map((v) => (
                      <button
                        key={v.id}
                        onClick={() => onArtifact(t.taskId, v.id)}
                      >
                        <FileText size={13} />
                        版本 {v.number}
                        {v.partial ? " · 不完整" : ""}
                      </button>
                    ))}
                    <button
                      onClick={() => onCopy({ kind: "work-turn", id: t.id })}
                    >
                      引用到聊天／其他工作
                    </button>
                  </div>
                </div>
              </article>
            ))}
          </>
        )}
        {newActivity && (
          <button
            className="work-new-activity"
            onClick={() => {
              nearBottom.current = true;
              list.current!.scrollTop = list.current!.scrollHeight;
              setNewActivity(false);
            }}
          >
            回到最新进度
          </button>
        )}
      </div>
      <ComposerFrame as="div" className="work-chat-composer">
        {pendingWorkMessages.map(item => <PendingChatSend key={item.clientId} text={item.text} busy={busy} work canRetry={canWrite} onRetry={() => void act(() => deliverWorkMessage(item))} onDiscard={() => { workOutbox.current.forget(pendingSendKey('work', userId, `${project.id}:${conversationId}`), item.clientId); updateWorkOutbox(value => value + 1); }} />)}
        {proposedRevision&&<section className="revision-proposal" aria-label="准备批注修订">
          <strong>将选中意见加入本次修订</strong><p>固定版本 {proposedRevision.versionId.slice(0,8)} · 原草稿保留，加入后仍需发送并确认。</p>
          <details><summary>查看修订意见</summary><pre>{proposedRevision.text}</pre></details>
          {revisionMatches(proposedRevision,latest) ? <button disabled={!canWrite || busy} onClick={()=>{
            try {const next=appendRevisionDraft(text,proposedRevision);const base={versionId:proposedRevision.versionId,versionHash:proposedRevision.versionHash};setText(next);setMode("execute");setRevisionBase(base);saveDraft(next,skills,"execute",selection,followDefault,base);setProposedRevision(undefined);setNotice("意见已加入原草稿，尚未发送或调用 AI。");textarea.current?.focus();} catch(e:any){setNotice(e.message);}
          }}>加入当前草稿</button> : <><p>已有更新版本，不会自动改用新版。</p><button disabled={!canWrite || busy} onClick={()=>onContinueRevision?.(proposedRevision.taskId,proposedRevision,proposedRevision.text)}>从此固定版本准备接续</button></>}
          <button onClick={()=>setProposedRevision(undefined)}>取消加入</button>
        </section>}
        {revisionBase&&<section className="revision-base" aria-label="固定修订起点"><p>修订起点：{revisionBase.versionId.slice(0,8)} · SHA-256 {revisionBase.versionHash.slice(0,12)}</p>{staleRevision&&<><p role="alert">已有更新版本，当前草稿不会静默换版。</p><button onClick={()=>detail&&onContinueRevision?.(detail.conversation.taskId,revisionBase,text)}>从原固定版本准备接续</button></>}</section>}
        {!!detail?.quotes.length && (
          <details className="work-quote-picker">
            <summary>可引用的固定记录 · 本次已选 {quotes.length}</summary>
            {detail.quotes.map((q) => (
              <label key={q.id}>
                <input
                  type="checkbox"
                  checked={quotes.includes(q.id)}
                  onChange={(e) => {
                    const next = e.target.checked ? [...quotes, q.id] : quotes.filter(id => id !== q.id);
                    setQuotes(next); saveDraft(text, skills, mode, selection, followDefault, revisionBase, next);
                  }}
                />
                <span>
                  {q.sourceLabel}
                  <small>{q.text.slice(0, 140)}</small>
                </span>
              </label>
            ))}
          </details>
        )}
        <details className="work-composer-options"><summary>{selectionLabel} · {mode==='execute'?'执行':mode==='plan'?'只读计划':'只读审阅'}</summary><div className="work-composer-settings">
          <WorkModelPicker
            onLabel={setSelectionLabel}
            projectId={project.id}
            onManage={() => onManage?.(selection?.connectionId)}
            onExternal={() => void act(async () => {
              if ((detail?.kind ?? kind) === "code" && !snapshot?.profiles.includes("static")) {
                setNotice("豆包人工交接支持文稿和静态网页。当前 Todo 任务不支持；可新建文稿工作，或在我的 AI 查看豆包说明。");
                return;
              }
              const c = detail?.conversation ?? await create();
              onHandoff?.(c.taskId, text);
            })}
            value={selection}
            disabled={!canWrite}
            onChange={(value) => {
              setFollowDefault(false);
              setSelection(value);
              saveDraft(text, skills, mode, value, false);
            }}
            onDefault={
              access?.ownerId === userId && selection
                ? () =>
                    void act(() =>
                      api(`/projects/${project.id}/work-access`, {
                        revision: access.revision,
                        defaultSelection: selection,
                      }),
                    )
                : undefined
            }
          />
          <select
            aria-label="AI 工作方式"
            value={mode}
            disabled={!canWrite}
            onChange={(e) => {
              const m = e.target.value as WorkTurn["mode"];
              setMode(m);
              if(m!=="execute")setRevisionBase(undefined);
              saveDraft(text, skills, m,selection,followDefault,m==="execute"?revisionBase:null);
            }}
          >
            <option value="execute">执行</option>
            <option value="plan">只读计划</option>
            <option value="review" disabled={!latest}>
              只读审阅
            </option>
          </select>
          <SkillPicker
            projectId={project.id}
            selected={skills}
            disabled={!canWrite}
            onChange={(ids) => {
              setSkills(ids);
              saveDraft(text, ids);
            }}
          />
        </div></details>
        <ComposerInput
          ref={textarea}
          aria-label="AI 工作消息"
          rows={1}
          maxLength={8000}
          placeholder={
            canWrite
              ? "描述要完成的工作…"
              : "负责人尚未授权你在这里发送；请在普通聊天讨论"
          }
          disabled={!canWrite || busy}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            saveDraft(e.target.value);
          }}
          onKeyDown={(e) => {
            if (
              e.key === "Enter" &&
              !e.shiftKey &&
              !e.nativeEvent.isComposing &&
              e.nativeEvent.keyCode !== 229 &&
              canWrite &&
              conversationId &&
              text.trim() &&
              selection &&
              !waiting &&
              !staleRevision &&
              !busy
            ) {
              e.preventDefault();
              void act(send);
            }
          }}
        />
        <footer>
          <ComposerTools
            onSelect={(tab) => onWorkflow(tab, detail?.conversation.taskId)}
          />
          <small>
            {followDefault ? "使用项目默认" : "本次选择"}
            {selection?.effort ? ` · ${selection.effort}` : ""}
            {revisionBase ? ` · 固定起点 ${revisionBase.versionId.slice(0,8)}` : latest ? ` · 起点 v${latest.number}` : " · 初始副本"}
          </small>
          {!followDefault && (
            <button
              onClick={() => {
                setFollowDefault(true);
                saveDraft(text, skills, mode, access?.defaultSelection, true);
              }}
            >
              恢复项目默认
            </button>
          )}
          {kind === "code" && mode !== "plan" && (
            <label className="inline-check">
              <input
                type="checkbox"
                checked={tests}
                onChange={(e) => setTests(e.target.checked)}
              />
              允许受限测试
            </label>
          )}
          <button
            className="primary"
            disabled={
              !conversationId ||
              !canWrite ||
              busy ||
              !text.trim() ||
              !selection ||
              !!waiting
              || staleRevision
            }
            onClick={() => void act(send)}
          >
            <Send size={15} />
            发送并预览
          </button>
        </footer>
        {!selection && (
          <small className="muted">
            负责人尚未选择项目默认模型；可先选择本次模型，不会自动替换。
          </small>
        )}
      </ComposerFrame>
    </section>
  );
}
