import { SidebarContent, useWorkspaceSidebar } from './workspace-shell.js';
import { ArtifactDiff } from './artifact-diff-ui.js';
import React, { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  CheckSquare,
  ChevronRight,
  FileText,
  FolderPlus,
  Info,
  MessageCircle,
  Bot,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Search,
  Users,
  X,
} from "lucide-react";
import { api } from "./main.js";
import { PendingSendStore, pendingSendKey, validSendId, validSendText, validSendStrings, clearPendingSends, restoreChatScroll } from './chat-send-state.js';
import { PendingChatSend } from './pending-chat-send.js';
import { PROJECT_REPLY_PREFIX, useProjectReplyDraft } from './project-reply-draft.js';
import { subscribePageEvents } from "./page-events.js";
import { ComparisonsPanel } from "./comparisons.js";
import { TaskModelPicker } from "./connections.js";
import { EngineeringPanel } from "./engineering.js";
import { ConversationFeed, ConversationSearch, ConversationSide, QuestionComposer } from "./discussion-ui.js";
import { ConfirmRequestDialog } from "./confirm-request.js";
import { ImportProjectForm, ImportedProjectPanel } from "./imported-projects.js";
import { PersonalComposer } from "./personal-chat.js";
import { SharedComposer } from "./shared-chat.js";
import { WorkflowPanel } from "./workflow-ui.js";
import { ModalPanel } from "./layers.js";
import { MemberControl } from "./work-members.js";
import { WorkChat, workConversationChanged } from "./work-chat.js";
import { ProjectNavigation, PlanReader } from "./project-navigation.js";
import { ProjectDialog } from "./project-picker.js";
import { artifactArrival, type ArtifactSnapshot } from "./artifact-arrivals.js";
import "./workspace-center.css";
import { SkillsPanel } from "./skills-ui.js";
import type { RecordSource, WorkConversation } from "../../../packages/contracts/src/work-conversations.js";
import "./work-conversations.css";
import type { WorkflowTab } from "./composer-tools.js";
import { PendingActions } from "./pending-ui.js";
import { WorkSidebar, WorkBoard, workChanged } from "./project-work-ui.js";
import { ExternalHandoffPanel } from "./handoff-ui.js";
import { ArtifactFeedback, BrowserVerificationPanel, VersionTimeline } from "./artifact-work-ui.js";
import { DeliverySummary } from "./delivery-summary-ui.js";
import {ArtifactFiles} from './artifact-files-ui.js';
import type { RevisionBase, RevisionDraft } from "./revision-draft.js";
import type { WorkSource, WorkInboxItem } from "../../../packages/contracts/src/project-work.js";
import type {
  Project,
  Task,
  TaskDetail,
  Message,
  SourceSnapshot,
  ExecutionRequest,
  CodeVersion,
  ConversationItem,
  AgentConnection,
  ImportedSnapshot,
} from "../../../packages/contracts/src/index.js";

const display = (value?: string) =>
  value ? new Date(value).toLocaleString("zh-CN") : "—";
const RecordCopyDialog = lazy(() => import("./record-copy.js").then(m=>({default:m.RecordCopyDialog})));
const CHAT_DRAFT_PREFIX = "relay-chat-draft:";
const CHAT_SCROLL_PREFIX = "relay-chat-scroll:";
const ACTIVE_PROJECT_PREFIX = "relay-active-project:";
const PENDING_TARGET_PREFIX = "relay-pending-target:";
type ProjectChatSend = { clientId: string; kind: 'note' | 'personal' | 'mention'; text: string; replyToEntryId?: string; connectionId?: string; model?: string; effort?: import('../../../packages/contracts/src/index.js').ReasoningEffort; connectionIds?: string[] };
function validProjectChatSend(value: unknown): value is ProjectChatSend {
  if (!value || typeof value !== 'object') return false;
  const item = value as ProjectChatSend;
  return validSendId(item.clientId) && validSendText(item.text, 4000) && !!item.text.trim() &&
    (item.replyToEntryId === undefined || validSendId(item.replyToEntryId)) &&
    (item.kind === 'note' || item.kind === 'personal' && typeof item.connectionId === 'string' && !!item.connectionId && typeof item.model === 'string' && !!item.model || item.kind === 'mention' && validSendStrings(item.connectionIds, 2) && item.connectionIds.length > 0);
}
function viewportBand(): "mobile" | "narrow" | "wide" | null {
  if (window.innerWidth <= 1 || window.innerHeight <= 1) return null;
  return window.innerWidth <= 720 ? "mobile" : window.innerWidth <= 1180 ? "narrow" : "wide";
}
const storage = {
  get(key: string) {
    try {
      return sessionStorage.getItem(key) ?? "";
    } catch {
      return "";
    }
  },
  set(key: string, value: string) {
    try {
      value
        ? sessionStorage.setItem(key, value)
        : sessionStorage.removeItem(key);
    } catch {
      /* 浏览器禁用存储时仍可编辑当前草稿 */
    }
  },
};
export function clearCollabSessionState() {
  clearPendingSends(['project', 'work']);
  try {
    for (let index = sessionStorage.length - 1; index >= 0; index -= 1) {
      const key = sessionStorage.key(index);
      if (
        key?.startsWith(CHAT_DRAFT_PREFIX) ||
        key?.startsWith(PROJECT_REPLY_PREFIX) ||
        key?.startsWith(CHAT_SCROLL_PREFIX) ||
        key?.startsWith("relay-work-draft:") ||
        key?.startsWith("relay-work-scroll:") ||
        key?.startsWith("relay-work-view:") ||
        key?.startsWith("relay-continuation-draft:") ||
        key?.startsWith(PENDING_TARGET_PREFIX) ||
        key?.startsWith(ACTIVE_PROJECT_PREFIX)
      )
        sessionStorage.removeItem(key);
    }
  } catch {
    /* 退出仍由服务器会话负责 */
  }
}
function messageTime(value: string) {
  const date = new Date(value);
  const today = new Date();
  return date.toDateString() === today.toDateString()
    ? date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })
    : date.toLocaleString("zh-CN", {
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
}
function avatar(name: string) {
  return Array.from(name.trim())[0]?.toUpperCase() ?? "友";
}
function Markdown({ text }: { text: string }) {
  return (
    <div className="safe-markdown">
      {text.split("\n").map((line, i) => {
        const heading = /^(#{1,3})\s+(.+)/.exec(line);
        return heading ? (
          <p key={i} className={`md-heading level-${heading[1].length}`}>
            {heading[2]}
          </p>
        ) : (
          <p key={i}>{line || "\u00a0"}</p>
        );
      })}
    </div>
  );
}
export function CollabApp({
  active=true, user,
  workspaceMode,
  initialProjectId = "",
  externalOpen,
  onProjectChange,
  onMoveProject,
  onOpenConnections,
  onOpenLegacyTodo,
}: {
  active?: boolean; user: { id: string; username: string };
  workspaceMode: "personal" | "shared";
  initialProjectId?: string;
  externalOpen?: {projectId:string;taskId?:string;versionId?:string;serial:number};
  onProjectChange?: (id: string) => void;
  onMoveProject?: (id: string, next: "personal" | "shared") => void;
  onOpenConnections?: (connectionId?: string) => void;
  onOpenLegacyTodo?: () => void;
}) {
  const shellSidebar=useWorkspaceSidebar();
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState(() =>
    initialProjectId || storage.get(`${ACTIVE_PROJECT_PREFIX}${user.id}:${workspaceMode}`));
  useEffect(() => {
    onProjectChange?.(projectId);
    storage.set(`${ACTIVE_PROJECT_PREFIX}${user.id}:${workspaceMode}`, projectId);
  }, [projectId, onProjectChange, user.id, workspaceMode]);
  const [home, setHome] = useState<any>();
  const [members, setMembers] = useState<any[]>([]);
  const [messages, setMessages] = useState<Message[]>([]);
  const [conversationItems, setConversationItems] = useState<ConversationItem[]>([]);
  const [hasOlderConversation, setHasOlderConversation] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [questionOpen, setQuestionOpen] = useState(false);
  const [questionAnswerId, setQuestionAnswerId] = useState<string>();
  const {reply: replyTo, select: setReplyTo, pending: replyPending, loading: replyLoading, storageWarning: replyStorageWarning, recheck: recheckReply} = useProjectReplyDraft(
    user.id, projectId, (project, entry) => api<{items: ConversationItem[]}>(`/projects/${project}/conversation?around=${entry}`),
  );
  const [focusedItem, setFocusedItem] = useState<ConversationItem>();
  const [sources, setSources] = useState<SourceSnapshot[]>([]);
  const [availableConnections, setAvailableConnections] = useState<AgentConnection[]>([]);
  const [requests, setRequests] = useState<ExecutionRequest[]>([]);
  const [confirmRequestId, setConfirmRequestId] = useState("");
  const [centerMode,setCenterMode]=useState<"chat"|"ai">("chat");
  const [centerTool, setCenterTool] = useState<"engineering" | "work" | "workflow" | "project" | null>(null);
  const treeIntent = useRef<{ projectId: string; task?: Task; mode?: "chat" | "new" } | undefined>(undefined);
  const [rightContent, setRightContent] = useState<"result" | "plan">("result");
  const [pendingProjects, setPendingProjects] = useState<Record<string,number>>({});
  const [planRefresh, setPlanRefresh] = useState(0);
  const legacyArtifacts = useRef<ArtifactSnapshot | undefined>(undefined);
  const detailSequence = useRef(0);
  const [workConversationId,setWorkConversationId]=useState<string>();
  const [handoffRequest,setHandoffRequest]=useState<{taskId:string;serial:number;instructions:string}>();
  const [revisionDraft,setRevisionDraft]=useState<RevisionDraft>();
  const [continuationRequest,setContinuationRequest]=useState<{taskId:string;serial:number;versionId:string;text:string}>();
  const [pendingIntent,setPendingIntent]=useState<WorkInboxItem>();
  const [focusedPending,setFocusedPending]=useState<{item:WorkInboxItem;serial:number}>();
  const deliverySequence=useRef(0);
  const [copyRecord,setCopyRecord]=useState<RecordSource>();
  const [skillManager,setSkillManager]=useState(false);
  const [workViewProject,setWorkViewProject]=useState("");
  useEffect(()=>{
    try { const saved=JSON.parse(storage.get(`relay-work-view:${user.id}:${projectId}`)||"{}");setCenterMode(saved.mode==="ai"?"ai":"chat");setWorkConversationId(typeof saved.conversationId==="string"?saved.conversationId:undefined); }
    catch {setCenterMode("chat");setWorkConversationId(undefined);}
    setWorkViewProject(projectId);
  },[projectId,user.id]);
  useEffect(()=>{if(workViewProject===projectId&&projectId)storage.set(`relay-work-view:${user.id}:${projectId}`,JSON.stringify({mode:centerMode,conversationId:workConversationId}));},[projectId,user.id,centerMode,workConversationId,workViewProject]);
  const [openedTaskIds, setOpenedTaskIds] = useState<string[]>([]);
  const [jumpToPending, setJumpToPending] = useState(false);
  const [taskId, setTaskId] = useState("");
  const [detail, setDetail] = useState<TaskDetail>();
  const [versionId, setVersionId] = useState("");
  const [tab, setTab] = useState<"chat" | "engineering" | "work" | "result">(
    "chat",
  );
  const [engineering, setEngineering] = useState<any>();
  const [includeContext, setIncludeContext] = useState(true);
  const [message, setMessage] = useState(() =>
    projectId ? storage.get(`${CHAT_DRAFT_PREFIX}${user.id}:${projectId}`) : "",
  );
  const [projectName, setProjectName] = useState("");
  const [projectDescription, setProjectDescription] = useState("");
  const [projectSearch, setProjectSearch] = useState("");
  const [importInfo, setImportInfo] = useState<{ projectId: string; snapshot: ImportedSnapshot }>();
  const [fileScope, setFileScope] = useState<string[]>([]);
  const [invite, setInvite] = useState<any>();
  const [sourceText, setSourceText] = useState("");
  const [sourceName, setSourceName] = useState("reference.md");
  const [selectedMessages, setSelectedMessages] = useState<string[]>([]);
  const [selectedSources, setSelectedSources] = useState<string[]>([]);
  const [taskTitle, setTaskTitle] = useState("");
  const [goal, setGoal] = useState("");
  const [criteria, setCriteria] = useState("");
  const [draft, setDraft] = useState("");
  const [parentId, setParentId] = useState<string | undefined>();
  const drafts = useRef(
    new Map<string, { content: string; parentId?: string }>(),
  );
  const [role, setRole] = useState<"develop" | "review" | "revise">("develop");
  const [feedback, setFeedback] = useState("");
  const [preview, setPreview] = useState<any>();
  const [exported, setExported] = useState<any>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [share, setShare] = useState<{
    kind: "note" | "version";
    id: string;
    text: string;
  }>();
  const [personalItems, setPersonalItems] = useState<
    { kind: "note" | "version"; id: string; text: string; label: string }[]
  >([]);
  const [joinToken, setJoinToken] = useState("");
  const [joinPreview, setJoinPreview] = useState<any>();
  const [projectToolsOpen, setProjectToolsOpen] = useState(false);
  const reconciledBand = useRef<ReturnType<typeof viewportBand>>(null);
  const [sidebarCollapsed, updateSidebarCollapsed] = useState(() => {
    try {
      const saved = localStorage.getItem(`relay-sidebar-collapsed:${user.id}`);
      return saved === null ? window.matchMedia("(max-width: 720px)").matches : saved === "1";
    } catch { return window.matchMedia("(max-width: 720px)").matches; }
  });
  useEffect(() => {
    try { localStorage.setItem(`relay-sidebar-collapsed:${user.id}`, sidebarCollapsed ? "1" : "0"); }
    catch { /* 不支持存储时仍可临时折叠 */ }
  }, [sidebarCollapsed, user.id]);
  const [workCollapsed, updateWorkCollapsed] = useState(() => {
    try {
      const saved = localStorage.getItem(`relay-work-collapsed:${user.id}`);
      return saved === null ? true : saved === "1";
    } catch { return window.matchMedia("(max-width: 1180px)").matches; }
  });
  // Explicit pane actions win over delayed resize events for this breakpoint.
  // A screenshot's temporary 1×1 viewport must not erase that intent.
  const rememberPaneIntent = () => {
    const band = viewportBand();
    if (band !== null) reconciledBand.current = band;
  };
  const setSidebarCollapsed = (collapsed: boolean) => {
    rememberPaneIntent();
    updateSidebarCollapsed(collapsed);
  };
  const setWorkCollapsed = (collapsed: boolean) => {
    rememberPaneIntent();
    updateWorkCollapsed(collapsed);
  };
  const [workSection, setWorkSection] = useState<"engineering" | "work" | "result" | "workflow" | "project">("work");
  const [workSource, setWorkSource] = useState<WorkSource>();
  const [workflowNavigation, setWorkflowNavigation] = useState<{ tab: WorkflowTab; serial: number }>({ tab: "plan", serial: 0 });
  const [leftPaneWidth, setLeftPaneWidth] = useState(() => {
    try { return Math.max(200, Math.min(480, Number(localStorage.getItem(`relay-left-pane-width:${user.id}:${workspaceMode}`)) || 264)); }
    catch { return 264; }
  });
  const [rightPaneWidth, setRightPaneWidth] = useState(() => {
    try { return Math.max(320, Math.min(900, Number(localStorage.getItem(`relay-right-pane-width:${user.id}:${workspaceMode}`)) || 460)); }
    catch { return 460; }
  });
  useEffect(() => {
    try {
      localStorage.setItem(`relay-left-pane-width:${user.id}:${workspaceMode}`, String(leftPaneWidth));
      localStorage.setItem(`relay-right-pane-width:${user.id}:${workspaceMode}`, String(rightPaneWidth));
    } catch { /* 禁用本地存储时仍可临时调宽 */ }
  }, [leftPaneWidth, rightPaneWidth, user.id, workspaceMode]);
  useEffect(() => {
    try { localStorage.setItem(`relay-work-collapsed:${user.id}`, workCollapsed ? "1" : "0"); }
    catch { /* 不支持存储时仍可临时折叠 */ }
  }, [workCollapsed, user.id]);
  useEffect(() => {
    const narrow = window.matchMedia("(max-width: 1180px)");
    const mobile = window.matchMedia("(max-width: 720px)");
    let settle: ReturnType<typeof setTimeout> | undefined;
    // Chromium can briefly expose a 1×1 viewport during a full-page capture.
    // Never persist that placeholder as the user's pane preference. Coalesce
    // resize events, then use the current metrics rather than a queued event.
    const fitStableViewport = () => {
      clearTimeout(settle);
      if (viewportBand() === null) return;
      settle = setTimeout(() => {
        const band = viewportBand();
        if (band === null || band === reconciledBand.current) return;
        reconciledBand.current = band;
        if (band !== "wide") updateWorkCollapsed(true);
        if (band === "mobile") updateSidebarCollapsed(true);
      }, 120);
    };
    narrow.addEventListener("change", fitStableViewport);
    mobile.addEventListener("change", fitStableViewport);
    // A workspace can mount (or resume from Activity) after the resize event.
    // Reconcile the current window even when a saved desktop preference exists.
    fitStableViewport();
    return () => {
      clearTimeout(settle);
      narrow.removeEventListener("change", fitStableViewport);
      mobile.removeEventListener("change", fitStableViewport);
    };
  }, []);
  useEffect(() => {
    const fitVisiblePanes = () => {
      if (window.innerWidth <= 720 || sidebarCollapsed || workCollapsed) return;
      const available = window.innerWidth - (window.innerWidth <= 1180 ? 330 : 430);
      if (leftPaneWidth + rightPaneWidth <= available) return;
      const right = Math.max(320, Math.min(rightPaneWidth, available - leftPaneWidth));
      const left = Math.max(200, Math.min(leftPaneWidth, available - right));
      if (right !== rightPaneWidth) setRightPaneWidth(right);
      if (left !== leftPaneWidth) setLeftPaneWidth(left);
    };
    fitVisiblePanes();
    window.addEventListener("resize", fitVisiblePanes);
    return () => window.removeEventListener("resize", fitVisiblePanes);
  }, [leftPaneWidth, rightPaneWidth, sidebarCollapsed, workCollapsed]);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [selectingMessages, setSelectingMessages] = useState(false);
  const [newMessageCount, setNewMessageCount] = useState(0);
  const [projectPreviews, setProjectPreviews] = useState<
    Record<string, { text: string; at?: string }>
  >({});
  const activeProjectId = useRef("");
  const activeTaskId = useRef("");
  const workConfirmationScope = useRef({ projectId, conversationId: workConversationId });
  if (workConfirmationScope.current.projectId !== projectId || workConfirmationScope.current.conversationId !== workConversationId) {
    workConfirmationScope.current = { projectId, conversationId: workConversationId };
  }
  const messageList = useRef<HTMLDivElement>(null);
  const finishPaneResize = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => finishPaneResize.current?.(), []);
  const mainPanel = useRef<HTMLElement>(null);
  const workBody = useRef<HTMLElement>(null);
  const engineeringFold = useRef<HTMLDetailsElement>(null);
  const comparisonFold = useRef<HTMLDetailsElement>(null);
  const newTaskFold = useRef<HTMLDetailsElement>(null);
  const editFold = useRef<HTMLDetailsElement>(null);
  const resultToolsFold = useRef<HTMLDetailsElement>(null);
  useEffect(() => { if ((handoffRequest || continuationRequest || focusedPending?.item.kind === "comment" || focusedPending?.item.kind === "handoff") && resultToolsFold.current) resultToolsFold.current.open = true; }, [handoffRequest,continuationRequest,focusedPending,detail?.task.id]);
  const viewScroll = useRef(new Map<string, number>());
  const loadedOlderConversation = useRef(false);
  const previousMessages = useRef<{ projectId: string; count: number }>({
    projectId: "",
    count: 0,
  });
  const pinnedToBottom = useRef(true);
  const chatOutbox = useRef(new PendingSendStore<ProjectChatSend>(validProjectChatSend));
  const chatSending = useRef(false), chatMounted = useRef(true);
  const [, updateChatOutbox] = useState(0);
  const [conversationLoadedFor, setConversationLoadedFor] = useState('');
  const restoredChatScope = useRef('');
  useEffect(() => { chatMounted.current = true; setBusy(chatSending.current); return () => { chatMounted.current = false; }; }, []);
  const currentInput = useRef("");
  activeProjectId.current = projectId;
  activeTaskId.current = taskId;
  currentInput.current = JSON.stringify([
    projectId,
    taskId,
    role,
    versionId,
    feedback,
    selectedSources,
    selectedMessages,
  ]);
  const project = projects.find((p) => p.id === projectId);
  const importedSnapshot = importInfo?.projectId === projectId ? importInfo.snapshot : undefined;
  const visibleProjects = projects.filter((p) => (p.visibility ?? "private") === (workspaceMode === "personal" ? "private" : "shared"));
  useEffect(() => { setFileScope([]); setImportInfo(undefined); }, [projectId]);
  const owner = project?.ownerId === user.id;
  const tasks = ((home?.tasks as Task[]) ?? []).filter(
    (t) => t.projectId === projectId && !t.comparisonId && t.kind !== "discussion",
  );
  const pendingForMe = requests.filter(
    (request) => request.state === "pending" && request.ownerId === user.id,
  );
  const confirmRequest = requests.find(
    (request) => request.id === confirmRequestId && request.ownerId === user.id,
  );
  const version = detail?.versions.find((v) => v.id === versionId);
  useLayoutEffect(() => {
    const key = `${projectId}:${taskId}:${tab}`;
    if (mainPanel.current) mainPanel.current.scrollTop = viewScroll.current.get(key) ?? 0;
    return () => {
      if (mainPanel.current) viewScroll.current.set(key, mainPanel.current.scrollTop);
    };
  }, [projectId, taskId, tab]);
  useEffect(() => {
    if (tab !== "work" || !jumpToPending) return;
    const frame = requestAnimationFrame(() => {
      const target = document.getElementById("pending-ai-requests");
      if (target && workBody.current)
        workBody.current.scrollTop += target.getBoundingClientRect().top - workBody.current.getBoundingClientRect().top;
      setJumpToPending(false);
    });
    return () => cancelAnimationFrame(frame);
  }, [jumpToPending, tab]);
  const showWorkSection = (section: "engineering" | "work" | "result" | "workflow" | "project") => {
    setDetailsOpen(false);
    setFocusedItem(undefined);
    setWorkSection(section);
    if (section === "result") { setRightContent("result"); setWorkCollapsed(false); }
    else { setCenterTool(section); if (window.innerWidth <= 720) setWorkCollapsed(true); }
    if (window.innerWidth <= 720) setSidebarCollapsed(true);
    setTab(section === "workflow" || section === "project" ? "work" : section);
  };
  const showWorkflow = (tab: WorkflowTab) => {
    if (tab === "skills") { setSkillManager(true); return; }
    setWorkflowNavigation(old => ({ tab, serial: old.serial + 1 }));
    showWorkSection("workflow");
  };
  const paneLimit = (side: "left" | "right", width: number) => {
    const other = side === "left" ? (workCollapsed ? 0 : rightPaneWidth) : (sidebarCollapsed ? 0 : leftPaneWidth);
    const minimum = side === "left" ? 200 : 320;
    const maximum = Math.max(minimum, Math.min(side === "left" ? 480 : 900, window.innerWidth - other - 430));
    return Math.round(Math.max(minimum, Math.min(maximum, width)));
  };
  const resizePane = (side: "left" | "right", event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    finishPaneResize.current?.();
    event.preventDefault();
    const handle = event.currentTarget, pointerId = event.pointerId, startX = event.clientX;
    const startWidth = side === "left" ? leftPaneWidth : rightPaneWidth;
    const setWidth = side === "left" ? setLeftPaneWidth : setRightPaneWidth;
    const update = (move: PointerEvent) => {
      if (move.pointerId === pointerId) setWidth(paneLimit(side, startWidth + (side === "left" ? move.clientX - startX : startX - move.clientX)));
    };
    const finish = () => {
      handle.removeEventListener("pointermove", update);
      handle.removeEventListener("pointerup", onEnd);
      handle.removeEventListener("pointercancel", onCancel);
      handle.removeEventListener("lostpointercapture", finish);
      window.removeEventListener("keydown", onKey, true);
      if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
      delete document.documentElement.dataset.paneDragging;
      finishPaneResize.current = undefined;
    };
    const onEnd = (end: PointerEvent) => { if (end.pointerId === pointerId) finish(); };
    const onCancel = (end: PointerEvent) => { if (end.pointerId === pointerId) { setWidth(startWidth); finish(); } };
    const onKey = (key: KeyboardEvent) => {
      if (key.key !== "Escape" || key.isComposing || key.keyCode === 229) return;
      key.preventDefault(); key.stopPropagation(); setWidth(startWidth); finish();
    };
    handle.setPointerCapture(pointerId);
    document.documentElement.dataset.paneDragging = 'true';
    handle.addEventListener("pointermove", update);
    handle.addEventListener("pointerup", onEnd);
    handle.addEventListener("pointercancel", onCancel);
    handle.addEventListener("lostpointercapture", finish);
    window.addEventListener("keydown", onKey, true);
    finishPaneResize.current = finish;
  };
  const resizePaneWithKey = (side: "left" | "right", event: React.KeyboardEvent<HTMLDivElement>) => {
    const current = side === "left" ? leftPaneWidth : rightPaneWidth;
    const direction = side === "left" ? 1 : -1;
    const next = event.key === "Home" ? 0 : event.key === "End" ? 2000
      : event.key === "ArrowRight" ? current + direction * 20
      : event.key === "ArrowLeft" ? current - direction * 20 : null;
    if (next === null) return;
    event.preventDefault();
    (side === "left" ? setLeftPaneWidth : setRightPaneWidth)(paneLimit(side, next));
  };
  async function refresh(
    targetProjectId = activeProjectId.current,
    targetTaskId = activeTaskId.current,
  ) {
    const h = await api("/home");
    setHome(h);
    setProjects(h.projects);
    if (!targetProjectId) {
      if (activeProjectId.current) return;
      const first = h.projects.find(
        (candidate: Project) => (candidate.visibility ?? "private") === (workspaceMode === "personal" ? "private" : "shared"),
      );
      if (first) {
        activeProjectId.current = first.id;
        setMessage(storage.get(`${CHAT_DRAFT_PREFIX}${user.id}:${first.id}`));
        setProjectId(first.id);
      }
      return;
    }
    if (targetProjectId) {
      if (!h.projects.some((p: Project) => p.id === targetProjectId &&
        (p.visibility ?? "private") === (workspaceMode === "personal" ? "private" : "shared"))) {
        if (activeProjectId.current === targetProjectId) {
          activeProjectId.current = "";
          activeTaskId.current = "";
          setProjectId("");
          setTaskId("");
          setDetail(undefined);
        }
        return;
      }
      const [ms, ss, rr, mm, ee, timeline, available, importedSource] = await Promise.all([
        api(`/projects/${targetProjectId}/messages`),
        api(`/projects/${targetProjectId}/sources`),
        api(`/projects/${targetProjectId}/requests`),
        api(`/projects/${targetProjectId}/members`),
        api(`/projects/${targetProjectId}/engineering`),
        api<{ items: ConversationItem[] }>(`/projects/${targetProjectId}/conversation`),
        api<AgentConnection[]>(`/connections?projectId=${targetProjectId}`),
        h.projects.find((p: Project) => p.id === targetProjectId)?.importSnapshotId
          ? api<ImportedSnapshot>(`/projects/${targetProjectId}/import`)
          : Promise.resolve(undefined),
      ]);
      if (activeProjectId.current !== targetProjectId) return;
      setMessages(ms);
      setSources(ss);
      setAvailableConnections(available);
      setRequests(rr);
      setMembers(mm);
      setEngineering(ee);
      setImportInfo(importedSource ? { projectId: targetProjectId, snapshot: importedSource } : undefined);
      setConversationItems((current) => {
        const old = current.filter((item) => item.projectId === targetProjectId);
        const next = new Map([...old, ...timeline.items].map((item) => [item.id, item]));
        return [...next.values()].sort((a, b) => a.seq - b.seq);
      });
      setConversationLoadedFor(targetProjectId);
      if (!loadedOlderConversation.current)
        setHasOlderConversation(timeline.items.length >= 50);
      const latest = timeline.items.at(-1);
      const previewText = latest?.kind === "message"
        ? latest.message?.text
        : latest?.kind === "answer"
          ? `AI 回答 · ${latest.answer?.connectionName ?? "AI"}：${latest.answer?.text ?? ""}`
          : latest?.kind === "question"
            ? `AI 请求 · ${latest.task?.title ?? "待确认"}`
            : latest?.task
              ? `任务 · ${latest.task.title}`
              : undefined;
      setProjectPreviews((current) => ({
        ...current,
        [targetProjectId]: {
          text: previewText?.slice(0, 100) ?? "还没有讨论",
          at: latest?.createdAt,
        },
      }));
    }
    if (targetTaskId) {
      const sequence = ++detailSequence.current;
      const d = await api<TaskDetail>(`/tasks/${targetTaskId}`);
      const plans = !d.task.workConversationId ? await api<{id:string}[]>(`/tasks/${targetTaskId}/plans`) : [];
      if (
        activeProjectId.current !== targetProjectId ||
        activeTaskId.current !== targetTaskId || sequence !== detailSequence.current
      )
        return;
      setDetail(d);
      if (!d.task.workConversationId) {
        const next = {key:`${targetProjectId}:${targetTaskId}`,plans:plans.map(p=>p.id),versions:d.versions.map(v=>v.id)};
        const arrival = artifactArrival(legacyArtifacts.current,next);
        legacyArtifacts.current = next;
        if (arrival) {
          setRightContent(arrival.kind);setWorkCollapsed(false);
          if (arrival.kind === "plan") setPlanRefresh(n=>n+1);
          if (window.innerWidth<=720)setSidebarCollapsed(true);
          if (arrival.kind === "result")setVersionId(arrival.id);
        }
      }
      setVersionId((current) =>
        d.versions.some((v) => v.id === current)
          ? current
          : (d.versions.at(-1)?.id ?? ""),
      );
    }
  }
  useEffect(() => {
    void refresh(projectId, taskId).catch((e) => setError(e.message));
    const onRefresh = () => { workChanged(); workConversationChanged(); void refresh(projectId, taskId).catch(() => {}); };
    const unsubscribe = projectId
      ? subscribePageEvents(`/api/projects/${projectId}/events`, { onRefresh, onOpen: onRefresh })
      : undefined;
    const timer = setInterval(
      () => void refresh(projectId, taskId).catch(() => {}),
      5000,
    );
    return () => {
      clearInterval(timer);
      unsubscribe?.();
    };
  }, [projectId, taskId]);
  useEffect(() => {
    if (!projectId) {
      setMessage("");
      setConversationItems([]);
      return;
    }
    setNewMessageCount(0);
    loadedOlderConversation.current = false;
  }, [projectId, user.id]);
  useLayoutEffect(() => {
    if (tab !== "chat" || centerMode !== 'chat' || !projectId || conversationLoadedFor !== projectId || !messageList.current) return;
    const node = messageList.current;
    const scope = `${user.id}:${projectId}`;
    const previous = previousMessages.current;
    const sameConversation = previous.projectId === projectId;
    const latestSeq = conversationItems.at(-1)?.seq ?? 0;
    const added = sameConversation
      ? conversationItems.filter((item) => item.seq > previous.count).length
      : 0;
    previousMessages.current = { projectId, count: latestSeq };
    if (restoredChatScope.current !== scope) {
      restoredChatScope.current = scope;
      pinnedToBottom.current = restoreChatScroll(node, storage.get(`${CHAT_SCROLL_PREFIX}${scope}`));
    } else if (added && pinnedToBottom.current) {
      node.scrollTop = node.scrollHeight;
    } else if (added) setNewMessageCount((count) => count + added);
  }, [conversationItems, projectId, tab, user.id, centerMode, conversationLoadedFor]);
  async function action(fn: () => Promise<unknown>, success?: string) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await fn();
      if (success) setNotice(success);
      await refresh();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  const switchDraft = (key: string) => {
    if (taskId) drafts.current.set(taskId, { content: draft, parentId });
    const saved = drafts.current.get(key);
    setDraft(saved?.content ?? "");
    setParentId(saved?.parentId);
    setPreview(undefined);
    setExported(undefined);
    setFeedback("");
    setRole("develop");
  };
  const chooseProject = (key: string) => {
    if (key === projectId) return;
    if (projectId)
      storage.set(`${CHAT_DRAFT_PREFIX}${user.id}:${projectId}`, message);
    switchDraft("");
    activeProjectId.current = key;
    activeTaskId.current = "";
    setMessage(storage.get(`${CHAT_DRAFT_PREFIX}${user.id}:${key}`));
    setConversationLoadedFor('');
    setProjectId(key);
    setCenterTool(null);
    setCenterMode("chat");setWorkConversationId(undefined);setCopyRecord(undefined);setSkillManager(false);
    setTaskId("");
    setDetail(undefined);
    setTab("chat");
    setSelectedMessages([]);
    setWorkSource(undefined);
    setSelectedSources([]);
    setSelectingMessages(false);
    setDetailsOpen(false);
    setFocusedItem(undefined);
    setConversationItems([]);
    setHasOlderConversation(false);
    loadedOlderConversation.current = false;
    setQuestionOpen(false);
    setConfirmRequestId("");
    setOpenedTaskIds([]);
    setJumpToPending(false);
    setSearchOpen(false);
    if (window.matchMedia("(max-width: 720px)").matches) setSidebarCollapsed(true);
  };
  const chooseTask = (key: string) => {
    setDetailsOpen(false);
    setFocusedItem(undefined);
    switchDraft(key);
    setOpenedTaskIds((current) => [...current.filter((id) => id !== key), key].slice(-5));
    activeTaskId.current = key;
    setTaskId(key);
    setVersionId("");
    setDetail(undefined);
    showWorkSection("work");
    if (window.matchMedia("(max-width: 720px)").matches) setSidebarCollapsed(true);
  };
  const openWorkConversation = (c:Pick<WorkConversation,"id"|"taskId">) => {
    setCenterTool(null);
    if (activeTaskId.current !== c.taskId) { setDetail(undefined); setVersionId(""); }
    setWorkConversationId(c.id);setCenterMode("ai");
    activeTaskId.current=c.taskId;setTaskId(c.taskId);
    if(window.innerWidth<=720)setSidebarCollapsed(true);
    workConversationChanged();
  };
  const openWorkArtifact = async (key:string, v?:string) => {
    chooseTask(key);setCenterTool(centerTool);showWorkSection("result");
    await refresh(projectId,key);if(v&&activeTaskId.current===key&&activeProjectId.current===projectId)setVersionId(v);
  };
  const handledSocialOpen = useRef<number | undefined>(undefined);
  useEffect(()=>{
    if(!externalOpen||handledSocialOpen.current===externalOpen.serial)return;
    let alive=true;
    void (async()=>{
      const available=await api<Project[]>('/projects');
      if(!alive)return;
      const target=available.find(p=>p.id===externalOpen.projectId);
      if(!target)throw Error('这份工作内容已不可访问，请先接受项目邀请或联系负责人。');
      if((target.visibility==='private'?'personal':'shared')!==workspaceMode)return;
      handledSocialOpen.current=externalOpen.serial;
      chooseProject(target.id);
      if(externalOpen.taskId){
        const exact=await api<TaskDetail>(`/tasks/${encodeURIComponent(externalOpen.taskId)}`);
        if(!alive)return;
        if(exact.task.projectId!==target.id)throw Error('任务与分享的项目不一致。');
        if(externalOpen.versionId&&!exact.versions.some(v=>v.id===externalOpen.versionId))throw Error('分享的固定成果已不可访问，请重新分享。');
        chooseTask(exact.task.id);
        await refresh(target.id,exact.task.id);
        if(!alive||activeProjectId.current!==target.id||activeTaskId.current!==exact.task.id)return;
        if(externalOpen.versionId){setVersionId(externalOpen.versionId);setWorkCollapsed(false);showWorkSection('result');}
        else if(exact.task.workConversationId)openWorkConversation({id:exact.task.workConversationId,taskId:exact.task.id});
      }else await refresh(target.id,'');
    })().catch(e=>{if(alive){handledSocialOpen.current=externalOpen.serial;setError(e.message);}});
    return()=>{alive=false;};
  },[externalOpen?.serial,workspaceMode]);
  const prepareContinuation = (key:string,base:RevisionBase,text:string) => {
    setContinuationRequest({taskId:key,serial:++deliverySequence.current,versionId:base.versionId,text});
    void openWorkArtifact(key,base.versionId).catch(e=>setError(e.message));
  };
  const prepareFeedbackRevision = (text:string) => {
    if(!detail||!version)return;
    if(detail.versions.at(-1)?.id!==version.id){prepareContinuation(detail.task.id,{versionId:version.id,versionHash:version.hash},text);return;}
    if(detail.task.workConversationId){
      const proposal={taskId:detail.task.id,versionId:version.id,versionHash:version.hash,text,serial:++deliverySequence.current};
      openWorkConversation({id:detail.task.workConversationId,taskId:detail.task.id});setRevisionDraft(proposal);
    }else{setRole("revise");setFeedback(text);showWorkSection("work");}
  };
  async function currentPending(item:WorkInboxItem) {
    const data=await api<{work:WorkInboxItem[]}>("/pending-actions");
    const current=data.work.find(row=>row.id===item.id&&row.projectId===item.projectId&&row.kind===item.kind&&row.targetId===item.targetId);
    if(!current)throw Error("此事项已结束、已移除或你已无权查看，请重新打开待我处理。");
    return current;
  }
  async function openPending(item:WorkInboxItem) {
    try{
      const current=await currentPending(item), destination=home?.projects.find((p:Project)=>p.id===current.projectId);
      if(!destination)throw Error("对应项目已不可访问，请刷新待我处理。");
      const next=destination.visibility==="shared"?"shared":"personal";
      if(next!==workspaceMode){
        storage.set(`${PENDING_TARGET_PREFIX}${user.id}`,JSON.stringify({id:current.id,projectId:current.projectId,kind:current.kind,targetId:current.targetId}));
        onMoveProject?.(current.projectId,next);return;
      }
      setPendingIntent(current);
    }catch(e:any){setError(e.message);}
  }
  useEffect(()=>{
    const key=`${PENDING_TARGET_PREFIX}${user.id}`, saved=storage.get(key);
    storage.set(key,"");
    if(saved)try{setPendingIntent(JSON.parse(saved));}catch{setError("待办定位信息无法读取，请重新打开待我处理。");}
  },[user.id]);
  useEffect(()=>{
    if(!pendingIntent||!home)return;
    if(!home.projects.some((p:Project)=>p.id===pendingIntent.projectId)){setError("对应项目已不可访问，请重新打开待我处理。");setPendingIntent(undefined);return;}
    if(pendingIntent.projectId!==projectId){chooseProject(pendingIntent.projectId);return;}
    if(workViewProject!==projectId)return;
    let alive=true;
    void currentPending(pendingIntent).then(async item=>{
      if(!alive)return;
      const serial=++deliverySequence.current;
      if(item.kind==="work"||item.kind==="acceptance"){
        const work=await api<{id:string}[]>(`/projects/${item.projectId}/work-items`);
        if(!alive)return;
        if(!work.some(w=>w.id===item.targetId))throw Error("工作项已不可访问，请重新打开待我处理。");
        setFocusedPending({item,serial});showWorkSection("project");return;
      }
      if(!item.taskId)throw Error("缺少任务定位信息，请刷新页面后重新打开待我处理。");
      const target=await api<TaskDetail>(`/tasks/${item.taskId}`);
      if(!alive)return;
      if(target.task.projectId!==item.projectId)throw Error("待办与项目不匹配，请重新打开待我处理。");
      const selected=item.kind==="comment"?item.targetId:target.task.adoptedVersionId??target.versions.at(-1)?.id;
      if(item.kind==="comment"&&!target.versions.some(v=>v.id===selected))throw Error("批注版本已不可访问，请重新打开待我处理。");
      await openWorkArtifact(target.task.id,selected);
      if(alive)setFocusedPending({item,serial});
    }).catch(e=>{if(alive)setError(e.message);}).finally(()=>{if(alive)setPendingIntent(undefined);});
    return()=>{alive=false;};
  },[pendingIntent,projectId,workViewProject,Boolean(home)]);
  useEffect(() => {
    setPreview(undefined);
  }, [
    role,
    versionId,
    feedback,
    selectedSources,
    selectedMessages,
    taskId,
    projectId,
  ]);
  const toggle = (list: string[], setter: (v: string[]) => void, key: string) =>
    setter(list.includes(key) ? list.filter((x) => x !== key) : [...list, key]);
  const requestData = () => ({
    requestId: crypto.randomUUID(),
    role,
    versionId: role === "develop" ? undefined : versionId,
    effort: detail?.task.defaultEffort,
    noteIds: [],
    sourceIds: selectedSources,
    messageIds: selectedMessages,
    feedback,
    useSkill: false,
    allowTests: false,
  });
  const startPreview = async () => {
    if (!taskId) return;
    await action(async () => {
      const signature = currentInput.current;
      const data = requestData();
      const p = await api(`/tasks/${taskId}/preview`, data);
      if (signature === currentInput.current) setPreview({ ...p, data });
    }, "仅生成预览，尚未调用 AI。");
  };
  async function confirmWorkRequest(requestId: string) {
    const scope = workConfirmationScope.current;
    const stillCurrent = () => chatMounted.current && workConfirmationScope.current === scope &&
      scope.projectId === projectId && scope.conversationId === workConversationId && activeProjectId.current === projectId;
    if (!stillCurrent()) return;
    try {
      await refresh(projectId, taskId);
      if (stillCurrent()) setConfirmRequestId(requestId);
    } catch (failure: any) {
      if (stillCurrent()) setError(failure.message);
    }
  }
  async function deliverProjectMessage(item: ProjectChatSend, targetProjectId = projectId) {
    const key = pendingSendKey('project', user.id, targetProjectId);
    if (chatSending.current || !chatOutbox.current.acquire(key, item.clientId)) return;
    chatSending.current = true; setBusy(true); setError('');
    let confirmed = false;
    try {
      const { kind, ...body } = item;
      const endpoint = kind === 'note' ? 'messages' : kind === 'personal' ? 'personal-chat' : 'shared-mention';
      const result = await api<{ startError?: string; requests?: ExecutionRequest[] }>(`/projects/${targetProjectId}/${endpoint}`, body);
      if (!chatMounted.current) return;
      confirmed = true; chatOutbox.current.forget(key, item.clientId); updateChatOutbox(value => value + 1);
      if (activeProjectId.current !== targetProjectId) return;
      pinnedToBottom.current = true;
      if (kind === 'personal') setNotice(result.startError ? `消息已保存，AI 尚未启动：${result.startError}` : '已发送给 AI。等待回答期间可以继续浏览项目。');
      if (kind === 'mention') setNotice(`消息已发布，${result.requests?.length ?? 0} 个 AI 请求等待所有者确认；尚未调用 AI。`);
      await refresh();
    } catch (failure: any) {
      if (chatMounted.current && activeProjectId.current === targetProjectId) setError(confirmed ? `消息已保存，页面刷新未完成：${failure.message}` : `${failure.message}；原消息已保留在待核对区，新草稿不会替代它。`);
    } finally {
      chatOutbox.current.release(key, item.clientId); chatSending.current = false;
      if (chatMounted.current) setBusy(false);
    }
  }
  async function queueProjectMessage(kind: ProjectChatSend['kind'], choice: Partial<ProjectChatSend> = {}) {
    const text = message.trim();
    if (!projectId || !text || busy || chatSending.current) return;
    if (replyPending) { setError('请先核对或取消原引用；正文草稿已保留。'); return; }
    const key = pendingSendKey('project', user.id, projectId);
    if (chatOutbox.current.read(key).length) { setError('请先核对上次发送的原消息；当前新草稿已保留，不会改动原请求。'); return; }
    const item: ProjectChatSend = { ...choice, clientId: crypto.randomUUID(), kind, text, ...(replyTo ? { replyToEntryId: replyTo.id } : {}) };
    try {
      const remembered = chatOutbox.current.remember(key, item);
      if (!remembered) { chatOutbox.current.forget(key, item.clientId); setError('浏览器暂时无法保存待核对消息，草稿已保留。请恢复本地存储后再发送。'); return; }
    } catch (failure: any) { setError(failure.message); return; }
    // Move the original text to its immutable outbox before any asynchronous boundary.
    setMessage(''); setReplyTo(undefined); storage.set(`${CHAT_DRAFT_PREFIX}${user.id}:${projectId}`, '');
    updateChatOutbox(value => value + 1);
    await deliverProjectMessage(chatOutbox.current.read(key).find(pending => pending.clientId === item.clientId)!);
  }
  const sendMessage = () => queueProjectMessage('note');
  const sendPersonalMessage = (choice: { connectionId: string; model: string; effort?: import('../../../packages/contracts/src/index.js').ReasoningEffort }) => queueProjectMessage('personal', choice);
  const sendSharedMention = (connectionIds: string[]) => queueProjectMessage('mention', { connectionIds });
  const pendingChatMessages = projectId ? chatOutbox.current.read(pendingSendKey('project', user.id, projectId)) : [];
  const convertProject = async (next: "personal" | "shared") => {
    if (!projectId || !project || !owner || busy) return;
    const prompt = next === "shared"
      ? "本项目已发布的聊天、资料、任务和成果会对后来加入的成员可见。转换后须重新授权 AI。确定转为共享项目？"
      : "确认成员已离开？转为个人项目后，旧成员曾合法取得的内容无法收回。确定继续？";
    if (!window.confirm(prompt)) return;
    setBusy(true); setError("");
    try {
      await api(`/projects/${projectId}/${next === "shared" ? "share" : "privatize"}`, { confirmed: true });
      onMoveProject?.(projectId, next);
    } catch (failure: any) { setError(failure.message); }
    finally { setBusy(false); }
  };
  const handleMessageScroll = () => {
    const node = messageList.current;
    if (!node || !projectId || restoredChatScope.current !== `${user.id}:${projectId}`) return;
    pinnedToBottom.current =
      node.scrollHeight - node.scrollTop - node.clientHeight < 48;
    if (pinnedToBottom.current) setNewMessageCount(0);
    storage.set(
      `${CHAT_SCROLL_PREFIX}${user.id}:${projectId}`,
      String(node.scrollTop),
    );
  };
  const jumpToLatest = () => {
    const node = messageList.current;
    if (!node) return;
    node.scrollTop = node.scrollHeight;
    pinnedToBottom.current = true;
    setNewMessageCount(0);
  };
  const loadOlderConversation = async () => {
    const before = conversationItems[0]?.seq;
    if (!projectId || !before) return;
    try {
      const data = await api<{ items: ConversationItem[] }>(`/projects/${projectId}/conversation?before=${before}`);
      if (activeProjectId.current !== projectId) return;
      const node = messageList.current;
      const previousHeight = node?.scrollHeight ?? 0;
      setConversationItems((current) => [...data.items, ...current]);
      setHasOlderConversation(data.items.length >= 50);
      loadedOlderConversation.current = true;
      requestAnimationFrame(() => { if (node && activeProjectId.current === projectId) node.scrollTop += node.scrollHeight - previousHeight; });
    } catch (e: any) { if (activeProjectId.current === projectId) setError(e.message); }
  };
  const locateEntry = async (entryId: string) => {
    if (!projectId) return;
    try {
      const data = await api<{ items: ConversationItem[] }>(`/projects/${projectId}/conversation?around=${entryId}`);
      if (activeProjectId.current !== projectId) return;
      setConversationItems((current) => {
        const merged = new Map([...current, ...data.items].map((item) => [item.id, item]));
        return [...merged.values()].sort((a, b) => a.seq - b.seq);
      });
      setSearchOpen(false);
      requestAnimationFrame(() => { if (activeProjectId.current === projectId) document.getElementById(`entry-${entryId}`)?.scrollIntoView({ block: "center" }); });
    } catch (e: any) { if (activeProjectId.current === projectId) setError(e.message); }
  };
  const selectTreeItem = (intent: { projectId: string; task?: Task; mode?: "chat" | "new" }) => {
    if (intent.projectId !== projectId) { treeIntent.current = intent; chooseProject(intent.projectId); return; }
    setCenterTool(null);
    if (intent.task) {
      if (intent.task.workConversationId) openWorkConversation({id:intent.task.workConversationId, taskId:intent.task.id});
      else chooseTask(intent.task.id);
    } else {
      setCenterMode(intent.mode === "new" ? "ai" : "chat"); setWorkConversationId(undefined);
      activeTaskId.current = ""; setTaskId(""); setDetail(undefined); setVersionId("");
    }
    if (window.innerWidth <= 720) setSidebarCollapsed(true);
  };
  useEffect(() => {
    const intent = treeIntent.current;
    if (intent && intent.projectId === projectId && workViewProject === projectId) { treeIntent.current = undefined; selectTreeItem(intent); }
  }, [projectId, workViewProject]);
  const centerPanels = <>
              <section className="workspace-work-section" aria-label="项目推进工作栏" hidden={centerTool !== "project"}>
                {project && <WorkBoard key={projectId} projectId={projectId} userId={user.id} owner={owner} tasks={tasks} members={members} source={workSource} focusId={focusedPending?.item.projectId===projectId&&["work","acceptance"].includes(focusedPending.item.kind)?focusedPending.item.targetId:undefined} focusSignal={focusedPending?.serial} onChooseTask={key => {chooseTask(key);showWorkSection("work");}} onPrepareTask={item=>{setTaskTitle(item.title);setGoal(item.description||item.title);setCriteria(item.criteria||"由项目负责人检查确认");showWorkSection("work");if(newTaskFold.current)newTaskFold.current.open=true;setNotice("已填入任务草稿，尚未创建或调用 AI。创建后可在工作项详情关联该任务。");}} />}
                <details className="project-work-panel"><summary>新建独立小网页样本</summary><p>建立私人样本项目，预置一个按钮问题；不修改平台源码，也不调用 AI。</p><button disabled={busy} onClick={()=>void action(async()=>{const r=await api<any>("/project-work/sample",{clientId:crypto.randomUUID()});if(workspaceMode === "personal") { chooseProject(r.project.id); chooseTask(r.task.id); await refresh(r.project.id,r.task.id); } else onMoveProject?.(r.project.id,"personal");},"已建立独立网页样本，尚未执行任何模型或浏览器验收。")}>创建网页协作样本</button></details>
              </section>
              <section className="workspace-work-section" aria-label="计划与目标" hidden={centerTool !== "workflow"}>
                <WorkflowPanel key={taskId || projectId} detail={detail} projectId={projectId} userId={user.id} owner={owner} simulated={Boolean(home?.simulated)} refresh={async () => { await refresh(); setPlanRefresh(n=>n+1); }} navigation={workflowNavigation} />
              </section>
              <section className="workspace-work-section" aria-label="工程" hidden={centerTool !== "engineering"}>
              {project?.importSnapshotId && importedSnapshot && <ImportedProjectPanel
                project={project} snapshot={importedSnapshot} selected={fileScope}
                onSelected={setFileScope}
              />}
              <details ref={engineeringFold} className="workspace-fold engineering-fold">
                <summary>工程资料 <span>{engineering?.currentContext ? `正式上下文 v${engineering.currentContext.revision}` : "尚未建立正式上下文"}</span></summary>
                {engineering && <EngineeringPanel
                projectId={projectId}
                user={user as any}
                overview={engineering}
                onRefresh={() => refresh(projectId, taskId)}
                onChooseTask={chooseTask}
              />}
              </details>
              </section>
              <section ref={workBody} className="workspace-work-section" aria-label="AI 工作" hidden={centerTool !== "work"}>
              <details ref={comparisonFold} className="workspace-fold comparison-fold">
                <summary>双方案对比 <span>需要时展开创建或查看 A/B</span></summary>
              <ComparisonsPanel
                key={projectId}
                projectId={projectId}
                user={user as any}
                sourceIds={selectedSources}
                messageIds={selectedMessages}
                currentContextId={engineering?.currentContext?.id}
                simulated={Boolean(home?.simulated)}
                importedSnapshot={importedSnapshot}
                fileScope={fileScope}
              />
              </details>
              <div className="collab-grid">
                <details ref={newTaskFold} className="collab-card workspace-fold new-task-fold">
                  <summary>{importedSnapshot ? "新建工程任务" : projectId === "todo-example" ? "新建 Todo 任务" : "新建文稿任务"} <span>明确目标后提交，不会自动调用 AI</span></summary>
                  <p className="muted">
                    成员都可创建；创建与选取资料本身不调用模型。{importedSnapshot && "AI 仅能操作上方勾选的文本文件。"}
                  </p>
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      void action(async () => {
                        const t = await api<Task>("/tasks", {
                          projectId,
                          kind: importedSnapshot || projectId === "todo-example" ? "code" : "document",
                          title: taskTitle,
                          goal,
                          criteria,
                          developer: "codex",
                          reviewer: "hermes",
                          sourceIds: selectedSources,
                          messageIds: selectedMessages,
                          ...(importedSnapshot ? { fileScope } : {}),
                          contextVersionId:
                            includeContext && engineering?.currentContext?.id
                              ? engineering.currentContext.id
                              : null,
                        });
                        setTaskTitle("");
                        chooseTask(t.id);
                      }, "任务已创建，尚未调用 AI。");
                    }}
                  >
                    <input
                      aria-label="任务标题"
                      placeholder="任务标题"
                      value={taskTitle}
                      onChange={(e) => setTaskTitle(e.target.value)}
                      required
                    />
                    <textarea
                      aria-label="任务目标"
                      placeholder={importedSnapshot ? "希望修改或实现什么" : "希望写成什么"}
                      value={goal}
                      onChange={(e) => setGoal(e.target.value)}
                      required
                    />
                    <textarea
                      aria-label="完成标准"
                      placeholder={importedSnapshot ? "如何判断改动可用" : "如何判断文稿可用"}
                      value={criteria}
                      onChange={(e) => setCriteria(e.target.value)}
                      required
                    />
                    <p>
                      已选 {selectedSources.length} 份资料、
                      {selectedMessages.length} 条消息
                    </p>
                    <label className="check-line">
                      <input
                        type="checkbox"
                        checked={includeContext}
                        disabled={!engineering?.currentContext}
                        onChange={(e) => setIncludeContext(e.target.checked)}
                      />
                      使用当前正式工程上下文
                      {engineering?.currentContext
                        ? ` v${engineering.currentContext.revision}`
                        : "（尚未建立）"}
                    </label>
                    <button className="primary" disabled={busy || Boolean(importedSnapshot && !fileScope.length)}>
                      创建任务{importedSnapshot ? `（${fileScope.length} 个文件）` : ""}
                    </button>
                  </form>
                </details>
                <section className="collab-card">
                  {detail ? (
                    <>
                      <h2>{detail.task.title}</h2>
                      <p>{detail.task.goal}</p>
                      {detail.task.workConversationId ? <p className="muted">本任务由中间的 AI 工作对话推进。<button onClick={()=>{setCenterTool(null);setCenterMode("ai");setWorkConversationId(detail.task.workConversationId);}}>回到工作对话</button>每轮连接、模型和权限在发送前核对。</p> : <>
                      <p className="muted">
                        开发：{detail.task.developer} · 审阅：
                        {detail.task.reviewer} · 共用一份订阅额度
                      </p>
                      <div className="segmented">
                        <button onClick={() => setRole("develop")}>{detail.task.kind === "code" ? "开发" : "撰写"}</button>
                        <button onClick={() => setRole("review")}>审阅</button>
                        <button onClick={() => setRole("revise")}>修订</button>
                      </div>
                      {role !== "develop" && (
                        <select
                          aria-label="交接版本"
                          value={versionId}
                          onChange={(e) => setVersionId(e.target.value)}
                        >
                          {detail.versions.map((v) => (
                            <option key={v.id} value={v.id}>
                              {v.id.slice(0, 8)} · {display(v.createdAt)}
                            </option>
                          ))}
                        </select>
                      )}
                      {role === "revise" && (
                        <textarea
                          value={feedback}
                          onChange={(e) => setFeedback(e.target.value)}
                          placeholder="选定修订意见"
                        />
                      )}
                      <button
                        className="secondary"
                        disabled={busy || (role !== "develop" && !versionId)}
                        onClick={() => void startPreview()}
                      >
                        预览发送内容
                      </button>
                      {preview && (
                        <div className="ai-preview">
                          <h3>
                            本次{" "}
                            {role === "review"
                              ? "审阅"
                              : role === "revise"
                                ? "修订"
                                : detail.task.kind === "code" ? "开发" : "撰写"}
                            资料
                          </h3>
                          <p>
                            {preview.agent} · 模型 {preview.model} · 思考强度 {preview.data.effort ?? "运行时默认"} · 共用 GPT
                            订阅
                          </p>
                          <pre>{preview.input}</pre>
                          <TaskModelPicker
                            projectId={projectId}
                            connectionId={preview.connectionId}
                            model={preview.model}
                            effort={preview.data.effort}
                            disabled={busy}
                            onChange={(choice) =>
                              void action(async () => {
                                const signature = currentInput.current;
                                const data = { ...preview.data, ...choice };
                                const result = await api(
                                  `/tasks/${taskId}/preview`,
                                  data,
                                );
                                if (signature === currentInput.current)
                                  setPreview({ ...result, data });
                              })
                            }
                          />
                          <button
                            className="primary"
                            disabled={busy}
                            onClick={() =>
                              void action(async () => {
                                await api(
                                  `/tasks/${taskId}/requests`,
                                  preview.data,
                                );
                                setPreview(undefined);
                              }, "请求已提交；所有者确认前不会调用 AI。")
                            }
                          >
                            提交给 AI 所有者确认
                          </button>
                          <button onClick={() => setPreview(undefined)}>
                            关闭
                          </button>
                        </div>
                      )}
                      </>}
                      <h3>运行记录</h3>
                      {detail.runs.map((r) => (
                        <div key={r.id} className="run-row">
                          <span>
                          {r.role} · {r.agent} · {r.requestedModel ?? r.model} · 思考强度 {r.requestedEffort ?? "运行时默认"} · {r.state}
                            {r.simulated ? " · 模拟" : ""}
                          </span>
                          <small>{display(r.createdAt)}</small>
                          {r.error && <p>{r.error}</p>}
                          {r.output && (
                            <details>
                              <summary>查看输出</summary>
                              <pre>{r.output}</pre>
                            </details>
                          )}
                          {[
                            "queued",
                            "running",
                            "waiting_approval",
                            "stopping",
                          ].includes(r.state) &&
                            (owner ||
                              r.requestedById === user.id ||
                              user.id === "local-owner") && (
                              <button
                                onClick={() =>
                                  void action(
                                    () => api(`/runs/${r.id}/stop`, {}),
                                    "已请求停止",
                                  )
                                }
                              >
                                请求停止
                              </button>
                            )}
                        </div>
                      ))}
                      {detail.approvals
                        .filter(
                          (a) =>
                            a.state === "pending" && user.id === "local-owner",
                        )
                        .map((a) => (
                          <div key={a.id} className="approval-row">
                            <p>
                              {a.action}：{a.detail}
                            </p>
                            <button
                              onClick={() =>
                                void action(() =>
                                  api(`/approvals/${a.id}`, { allow: true }),
                                )
                              }
                            >
                              允许
                            </button>
                            <button
                              onClick={() =>
                                void action(() =>
                                  api(`/approvals/${a.id}`, { allow: false }),
                                )
                              }
                            >
                              拒绝
                            </button>
                          </div>
                        ))}
                    </>
                  ) : (
                    <p className="muted">从左侧选择任务后，再选择执行步骤。</p>
                  )}
                </section>
                <section id="pending-ai-requests" className="collab-card request-card">
                  <h2>待确认的 AI 请求</h2>
                  <p className="muted">
                    只有 AI 所有者能发起实际调用；等待中的请求 24 小时后过期。
                  </p>
                  {requests
                    .filter((r) => r.state === "pending")
                    .map((r) => (
                      <div key={r.id} className="request-item">
                        <strong>
                          {home?.tasks.find((t: Task) => t.id === r.taskId)
                            ?.title ?? "任务"}{" "}
                          · {r.role}
                        </strong>
                        <p>
                          请求人：
                          {members.find((m) => m.id === r.requestedById)
                            ?.username ?? "成员"}{" "}
                          · 入口：{r.agent}
                        </p>
                        <small>
                          模型：{r.modelAtRequest ?? "未知"}（检查于{" "}
                          {display(r.agentCheckedAt)}；实际以运行记录为准） ·
                          共享额度组：{r.quotaGroup ?? "未知"}
                        </small>
                        <small>
                          到期 {display(r.expiresAt)} · 输入校验{" "}
                          {r.inputHash.slice(0, 12)}
                        </small>
                        {user.id === r.ownerId && (
                          <>
                            <details>
                              <summary>查看将发送的全部内容</summary>
                              <pre>{r.input}</pre>
                            </details>
                            <button className="primary" disabled={busy} onClick={() => setConfirmRequestId(r.id)}>
                              查看后确认
                            </button>
                            <button
                              onClick={() =>
                                void action(
                                  () => api(`/requests/${r.id}/cancel`, {}),
                                  "已拒绝",
                                )
                              }
                            >
                              拒绝
                            </button>
                          </>
                        )}
                        {user.id === r.requestedById && (
                          <button
                            onClick={() =>
                              void action(
                                () => api(`/requests/${r.id}/cancel`, {}),
                                "已撤销",
                              )
                            }
                          >
                            撤销请求
                          </button>
                        )}
                      </div>
                    ))}
                </section>
              </div>
              </section>
  </>;
    return (
    <div className={`collab-layout ${workspaceMode === "personal" ? "personal-workspace" : "shared-workspace"}${sidebarCollapsed ? " sidebar-collapsed" : ""}${workCollapsed ? " work-collapsed" : ""}`}
      style={{ "--left-pane-width": `${leftPaneWidth}px`, "--right-pane-width": `${rightPaneWidth}px` } as React.CSSProperties}>
      <SidebarContent active={active}><aside className="collab-side" id="workspace-sidebar" hidden={!shellSidebar&&sidebarCollapsed}>
        <div className="conversation-list-head">
          <button className="icon-button sidebar-toggle" aria-label="收起侧边栏" aria-expanded="true" aria-controls="workspace-sidebar" title="收起侧边栏" onClick={() => setSidebarCollapsed(true)}>
            <PanelLeftClose size={18} />
          </button>
          <div>
            <p className="eyebrow">工作空间</p>
            <h2>项目</h2>
          </div>
          <button
            className="icon-button"
            aria-label="新建或加入项目"
            title="新建或加入项目"
            onClick={() => setProjectToolsOpen((open) => !open)}
          >
            <FolderPlus size={18} />
          </button>
        </div>
        {projectToolsOpen && (
          <ProjectDialog title={workspaceMode === "personal" ? "创建个人项目" : "创建共享项目"} description={workspaceMode === "personal" ? "从一个想法开始。项目和对话默认仅自己可见。" : "创建团队的工作空间，再邀请朋友加入。AI 授权单独设置。"} onClose={()=>{if(!busy)setProjectToolsOpen(false);}} footer={<><button disabled={busy} onClick={()=>setProjectToolsOpen(false)}>取消</button><button className="primary" type="submit" form="new-project-form" disabled={busy || !projectName.trim()}>{busy ? "创建中…" : `创建${workspaceMode === "personal" ? "个人" : "共享"}项目`}</button></>}>
            <form
              id="new-project-form" className="library-project-form"
              onSubmit={(e) => {
                e.preventDefault();
                void action(async () => {
                  const p = await api<Project>("/projects", {
                    name: projectName,
                    description: projectDescription,
                    visibility: workspaceMode === "personal" ? "private" : "shared",
                  });
                  setProjectName("");
                  setProjectDescription("");
                  setProjectToolsOpen(false);
                  chooseProject(p.id);
                }, workspaceMode === "personal" ? "已建立个人项目。" : "已建立共享项目；个人历史仍是私有的。");
              }}
            >
              <label>项目名称<input
                aria-label="新项目名称"
                placeholder={workspaceMode === "personal" ? "新个人项目" : "新共享项目"}
                value={projectName}
                maxLength={100}
                onChange={(e) => setProjectName(e.target.value)}
              /></label>
              <label>简介 <small>可选</small><textarea aria-label="项目简介" placeholder="这个项目要完成什么？" maxLength={1000} value={projectDescription} onChange={e=>setProjectDescription(e.target.value)}/></label>
              {error && <p role="alert">{error}</p>}
            </form>
            <details><summary>从工程文件夹导入</summary><ImportProjectForm onImported={(p) => { setProjectToolsOpen(false); if (workspaceMode === "personal") chooseProject(p.id); else onMoveProject?.(p.id, "personal"); }} /></details>
            {workspaceMode === "shared" && <div className="join-panel">
              <input
                aria-label="加入项目凭证"
                placeholder="输入邀请凭证"
                value={joinToken}
                onChange={(e) => setJoinToken(e.target.value)}
              />
              <button
                className="secondary"
                disabled={busy || !joinToken}
                onClick={() =>
                  void action(async () =>
                    setJoinPreview(
                      await api("/invitations/preview", { token: joinToken }),
                    ),
                  )
                }
              >
                查看邀请
              </button>
              {joinPreview && (
                <>
                  <p>{joinPreview.projectName}</p>
                  <small>{joinPreview.disclosure}</small>
                  <button
                    className="primary"
                    disabled={busy}
                    onClick={() =>
                      void action(async () => {
                        const result = await api("/invitations/accept", {
                          token: joinToken,
                        });
                        setJoinToken("");
                        setJoinPreview(undefined);
                        setProjectToolsOpen(false);
                        chooseProject(result.projectId);
                      }, "已加入项目")
                    }
                  >
                    确认加入
                  </button>
                </>
              )}
            </div>}
          </ProjectDialog>
        )}
        <input aria-label="搜索项目" placeholder="搜索项目名称…" value={projectSearch} onChange={e=>setProjectSearch(e.target.value)} />
        <ProjectNavigation projects={visibleProjects} tasks={home?.tasks ?? []} workspaceMode={workspaceMode} selectedProject={projectId} selectedTask={taskId}
          onChanged={()=>refresh()}
          chat={centerMode === "chat" && !centerTool} search={projectSearch} requests={requests} userId={user.id} pendingProjects={pendingProjects}
          onProject={chooseProject} onTask={task=>selectTreeItem({projectId:task.projectId,task})}
          onChat={key=>selectTreeItem({projectId:key,mode:"chat"})} onNew={key=>selectTreeItem({projectId:key,mode:"new"})}/>
        {!visibleProjects.length && <button onClick={()=>setProjectToolsOpen(true)}>创建第一个项目</button>}
        {workspaceMode === "personal" && projectId === "todo-example" && user.id === "local-owner" && <button className="side-ai-manage legacy-todo-link" onClick={onOpenLegacyTodo}>打开 Todo 经典任务视图</button>}
        <button className="side-ai-manage" onClick={()=>onOpenConnections?.()}><Bot size={16} /> 我的 AI · 连接与模型</button>
        <small className="privacy-note">
          {workspaceMode === "personal" ? "个人项目只有你可以读取；发给 AI 前请核对所选入口。" : "消息只对项目成员可见。普通聊天不会调用 AI。"}
        </small>
      </aside></SidebarContent>
      {!shellSidebar&&!sidebarCollapsed && <div className="pane-resizer left-resizer" role="separator" tabIndex={0}
        aria-label="调整会话栏宽度" aria-orientation="vertical" aria-controls="workspace-sidebar"
        aria-valuemin={200} aria-valuemax={paneLimit("left", 2000)} aria-valuenow={leftPaneWidth}
        title="拖动调整会话栏宽度；方向键微调，双击恢复默认宽度"
        onPointerDown={(event) => resizePane("left", event)} onKeyDown={(event) => resizePaneWithKey("left", event)}
        onDoubleClick={() => setLeftPaneWidth(paneLimit("left", 264))} />}
      <main ref={mainPanel} className="collab-main chat-mode unified-main">
        <header className="collab-header">
          {!shellSidebar&&sidebarCollapsed && <button className="icon-button sidebar-toggle" aria-label="展开侧边栏" aria-expanded="false" aria-controls="workspace-sidebar" title="展开侧边栏" onClick={() => { setSidebarCollapsed(false); if (window.innerWidth <= 720) setWorkCollapsed(true); }}>
            <PanelLeftOpen size={18} />
          </button>}
          <div>
            <p className="eyebrow">{workspaceMode === "personal" ? "独思间 · 个人项目" : "星织处 · 共享项目"}</p>
            <h1 title={project?.name}>{project?.name ?? "选择或创建项目"}</h1>
            <p>
              {project?.description ??
                (workspaceMode === "personal" ? "从想法、对话到成果，都保存在自己的项目中。" : "与队友聊天，需要时再请 AI 协助。")}
            </p>
          </div>
            <div className="header-actions">
              <PendingActions projects={home?.projects ?? []} onProjectCounts={setPendingProjects} onOpen={openPending} />
              {workCollapsed && <button className="icon-button work-toggle" aria-label="展开工作栏"
                aria-expanded="false" aria-controls="workspace-work" title="展开工作栏"
                onClick={() => { setWorkCollapsed(false); if (window.innerWidth <= 720) setSidebarCollapsed(true); }}><PanelRightOpen size={18} /></button>}
              {project && <>
              <MemberControl key={projectId} projectId={projectId} userId={user.id} count={members.length} shared={project.visibility === "shared"} onChanged={()=>void refresh()}/>
              <button
                className={detailsOpen ? "icon-button active" : "icon-button"}
                aria-label="项目信息"
                title="项目信息"
                onClick={() => { setFocusedItem(undefined); setDetailsOpen((open) => !open); }}
              >
                <Info size={18} />
              </button>
              </>}
            </div>
        </header>
        {home?.simulated && (
          <div className="simulation">模拟测试模式 · 本页的 AI 请求不会调用真实 Codex 或 Hermes，成果不计入真实验收。</div>
        )}
        {error && (
          <div className="alert floating-alert" role="alert">
            {error}
            <button onClick={() => setError("")}>关闭</button>
          </div>
        )}
        {notice && (
          <div className="notice floating-alert" role="status">
            {notice}
            <button onClick={() => setNotice("")}>关闭</button>
          </div>
        )}
        {project && (
          <>
            <div className="workspace-navigation">
              <nav className="opened-work-tabs" aria-label="已打开的讨论与任务">
                <button aria-pressed={!centerTool && centerMode === "chat"} onClick={()=>{setCenterTool(null);setCenterMode("chat");setTab("chat");}}><MessageCircle size={14}/> 普通聊天</button>
                <button aria-pressed={centerTool === "work" || (!centerTool && centerMode === "ai")} onClick={()=>{setCenterTool(null);setCenterMode("ai");}}><Bot size={14}/> AI 工作</button>
              </nav>
              <div className="workspace-shortcuts" aria-label="工作栏切换">
                <details className="center-tools-menu"><summary>工作工具</summary><div>
                  <button onClick={(e)=>{e.currentTarget.closest("details")?.removeAttribute("open");showWorkSection("engineering");if(engineeringFold.current)engineeringFold.current.open=true;}}>工程</button>
                  <button onClick={(e)=>{e.currentTarget.closest("details")?.removeAttribute("open");showWorkSection("work");if(newTaskFold.current)newTaskFold.current.open=true;}}>任务设置</button>
                  <button onClick={(e)=>{e.currentTarget.closest("details")?.removeAttribute("open");showWorkSection("project");}}>项目推进</button>
                  <button onClick={(e)=>{e.currentTarget.closest("details")?.removeAttribute("open");showWorkflow("plan");}}>计划与目标</button>
                </div></details>
                {workCollapsed && <button onClick={()=>showWorkSection("result")}>成果</button>}
              </div>
            </div>
            <div className="unified-workspace">
              <div className="workspace-chat-lane" id="workspace-chat">
              <div className="center-tools-view" hidden={!centerTool}>
                <header className="center-tools-heading"><button onClick={()=>setCenterTool(null)}>← 返回对话</button><strong>{centerTool === "work" ? (detail?.task.title ?? "新建任务") : centerTool === "engineering" ? "工程资料" : centerTool === "project" ? "项目推进" : "计划与持续目标"}</strong><button onClick={()=>showWorkSection("result")}>查看成果</button></header>
                {centerPanels}
              </div>
              <div className="center-work-view" hidden={Boolean(centerTool)||centerMode!=="ai"}>
                <WorkChat key={projectId} active={centerMode==="ai"} project={project} userId={user.id} conversationId={workConversationId}
                  revisionDraft={revisionDraft} onContinueRevision={prepareContinuation}
                  onChoose={openWorkConversation} onConfirm={confirmWorkRequest}
                  onArtifact={(key,v)=>void openWorkArtifact(key,v)} onWorkflow={(tab,key)=>{if(key&&key!==taskId)chooseTask(key);showWorkflow(tab);}}
                  onCopy={setCopyRecord} onChanged={()=>void refresh()} onManage={onOpenConnections}
                  onReveal={(key,kind,id)=>{if(activeTaskId.current!==key)return;if(kind==="result")void openWorkArtifact(key,id).catch(e=>setError(e.message));else {setRightContent("plan");setPlanRefresh(n=>n+1);setWorkCollapsed(false);if(window.innerWidth<=720)setSidebarCollapsed(true);}}}
                  onHandoff={(key,instructions)=>{void openWorkArtifact(key).then(()=>setHandoffRequest({taskId:key,serial:Date.now(),instructions})).catch(e=>setError(e.message));}}/>
              </div>
              <div className="center-chat-view" hidden={Boolean(centerTool)||centerMode!=="chat"}>
              <div
                className={`conversation-shell ${detailsOpen || focusedItem ? "with-details" : ""}`}
              >
                <section className="conversation-panel" aria-label={workspaceMode === "personal" ? "个人对话" : "普通聊天"}>
                  <div className="chat-toolbar">
                    <div>
                      <strong>{workspaceMode === "personal" ? "我的对话" : "项目聊天"}</strong>
                      <span>{workspaceMode === "personal" ? "默认 AI 回复；也能仅记笔记或临时 @ 其他 AI" : "普通聊天不调用 AI；@ 已授权 AI 将等待其所有者确认"}</span>
                    </div>
                    <div className="chat-toolbar-actions"><button className="secondary" onClick={() => setSearchOpen((open) => !open)}><Search size={15} /> 搜索</button><button
                      className={
                        selectingMessages ? "secondary active" : "secondary"
                      }
                      aria-pressed={selectingMessages}
                      onClick={() => {
                        setSelectingMessages((value) => !value);
                        if (selectingMessages) setSelectedMessages([]);
                      }}
                    >
                      <CheckSquare size={15} />
                      {selectingMessages ? "完成多选" : "多选消息"}
                    </button></div>
                  </div>
                  <div className="chat-subbar">
                  {searchOpen && <ConversationSearch projectId={projectId} onSelect={(item) => void locateEntry(item.id)} />}
                  {selectingMessages && (
                    <div className="selection-bar">
                      <span>已选择 {selectedMessages.length} 条消息</span>
                      <button disabled={selectedMessages.length !== 1} onClick={() => {setWorkSource({kind:"message",id:selectedMessages[0]});showWorkSection("project");}}>转为工作项</button>
                      <button
                        disabled={!selectedMessages.length}
                        onClick={() => showWorkSection("work")}
                      >
                        用于新任务
                      </button>
                      <button
                        aria-label="退出多选"
                        onClick={() => {
                          setSelectingMessages(false);
                          setSelectedMessages([]);
                        }}
                      >
                        <X size={16} />
                      </button>
                    </div>
                  )}
                  </div>
                  <div
                    className="message-list"
                    ref={messageList}
                    role="log"
                    aria-live="polite"
                    aria-label="聊天记录"
                    onWheel={event => { if (event.deltaY < 0) pinnedToBottom.current = false; }}
                    onScroll={handleMessageScroll}
                  >
                    <ConversationFeed items={conversationItems} members={members} userId={user.id} personal={workspaceMode === "personal"}
                      onCopy={setCopyRecord}
                      selecting={selectingMessages} selectedMessages={selectedMessages}
                      hasOlder={hasOlderConversation} onLoadOlder={() => void loadOlderConversation()}
                      onLocate={(key) => void locateEntry(key)}
                      onSelect={(key) => toggle(selectedMessages, setSelectedMessages, key)}
                      onReply={(item) => setReplyTo(item)}
                      onAskAnswer={(item) => {
                        if (workspaceMode === "personal") {
                          setReplyTo(item);
                          requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="个人对话消息"]')?.focus());
                        } else { setQuestionAnswerId(item.answer?.id); setQuestionOpen(true); }
                      }}
                      onInspect={(item) => { setFocusedItem(item); setDetailsOpen(false); }}
                      onSaveAnswer={(item) => void action(async () => {
                        if (!item.answer) return;
                        const source = await api<SourceSnapshot>(`/projects/${projectId}/sources`, {
                          name: `AI 回答 ${item.answer.connectionName} ${item.answer.id.slice(0, 8)}.md`,
                          content: `来源：${item.answer.connectionName} · ${item.answer.actualModel ?? item.answer.requestedModel}\n回答 ID：${item.answer.id}\n\n${item.answer.text}`,
                        });
                        setSelectedSources((current) => [...current, source.id]);
                        setFocusedItem(undefined); setDetailsOpen(true);
                      }, "回答已保存为项目资料，可用于后续任务；未调用 AI。")}
                      onReviewRequest={setConfirmRequestId}
                      onCancel={(key) => void action(() => api(`/requests/${key}/cancel`, {}), "请求已撤销。")}
                    />
                    {newMessageCount > 0 && (
                      <button
                        className="new-message-button"
                        onClick={jumpToLatest}
                      >
                        {newMessageCount} 条新消息
                      </button>
                    )}
                  </div>
                  <div className="composer-stack">
                  {replyStorageWarning && <p className="reply-composer" role="status">{replyStorageWarning}</p>}
                  {pendingChatMessages.map(item => <PendingChatSend key={item.clientId} text={item.text} busy={busy} onRetry={() => void deliverProjectMessage(item)} onDiscard={() => { chatOutbox.current.forget(pendingSendKey('project', user.id, projectId), item.clientId); updateChatOutbox(value => value + 1); }} />)}
                  {workspaceMode === "shared" && questionOpen && <QuestionComposer key={`${projectId}:${questionAnswerId ?? "new"}`} projectId={projectId}
                    sourceIds={selectedSources} messageIds={selectedMessages}
                    contextVersionId={engineering?.currentContext?.id} initialAnswerId={questionAnswerId}
                    onClose={() => { setQuestionOpen(false); setQuestionAnswerId(undefined); }}
                    onCreated={() => { setQuestionOpen(false); setQuestionAnswerId(undefined); setNotice("AI 请求已提交，等待所有者确认。"); void refresh(); }} />}
                  {replyPending && <div className="reply-composer reply-pending" role="status"><span>{replyLoading ? '正在核对原引用…' : '原引用暂时无法读取，正文草稿已保留。'}</span><button type="button" disabled={replyLoading} onClick={() => void recheckReply()}>重新核对引用</button><button type="button" onClick={() => setReplyTo(undefined)}>取消引用</button></div>}
                  {replyTo && <div className="reply-composer" aria-label="当前引用"><span>引用 {replyTo.kind === "answer" ? replyTo.answer?.connectionName : members.find((m) => m.id === replyTo.message?.authorId)?.username ?? "成员"}：{(replyTo.message?.text ?? replyTo.answer?.text ?? "").slice(0, 100)}</span><button type="button" onClick={() => setReplyTo(undefined)}>取消引用</button></div>}
                  {workspaceMode === "personal" ? <PersonalComposer key={projectId} projectId={projectId}
                    connections={availableConnections.filter((connection) => connection.ownerId === user.id&&!connection.deviceExecutionScope)}
                    message={message} busy={busy} onOpenConnections={onOpenConnections}
                    onPlan={showWorkflow}
                    onMessageChange={(text) => { setMessage(text); storage.set(`${CHAT_DRAFT_PREFIX}${user.id}:${projectId}`, text); }}
                    onSend={(choice) => void sendPersonalMessage(choice)} onNote={() => void sendMessage()}
                    onError={setError} /> : <div className="shared-composer-wrap">
                      <SharedComposer key={projectId} connections={availableConnections.filter(connection=>!connection.deviceExecutionScope)} message={message} busy={busy}
                        onPlan={showWorkflow}
                        onMessageChange={(text) => { setMessage(text); storage.set(`${CHAT_DRAFT_PREFIX}${user.id}:${projectId}`, text); }}
                        onSend={(connectionIds) => void (connectionIds.length ? sendSharedMention(connectionIds) : sendMessage())}
                        onNote={() => void sendMessage()}
                        onAsk={() => { setQuestionAnswerId(undefined); setQuestionOpen((open) => !open); }} />
                    </div>}
                  </div>
                </section>
                {focusedItem && <ConversationSide item={conversationItems.find((item) => item.id === focusedItem.id) ?? focusedItem} members={members} onClose={() => setFocusedItem(undefined)} onOpenTask={chooseTask} />}
                {detailsOpen && (
                  <ModalPanel label="项目信息" onClose={() => setDetailsOpen(false)}>
                    <div className="drawer-heading">
                      <div>
                        <p className="eyebrow">项目资料</p>
                        <h2>{project.name}</h2>
                      </div>
                      <button
                        className="icon-button"
                        aria-label="关闭项目信息"
                        onClick={() => setDetailsOpen(false)}
                      >
                        <X size={18} />
                      </button>
                    </div>
                    <p className="muted">
                      选中的资料和消息只有在创建任务并确认发送后，才会提供给页面标明的
                      AI。
                    </p>
                    <div className="source-list">
                      {sources.map((s) => (
                        <label key={s.id}>
                          <input
                            type="checkbox"
                            checked={selectedSources.includes(s.id)}
                            onChange={() =>
                              toggle(selectedSources, setSelectedSources, s.id)
                            }
                          />
                          <span>
                            {s.name}
                            <small> · {s.hash.slice(0, 10)}</small>
                          </span>
                        </label>
                      ))}
                    </div>
                    <div className="source-editor">
                      <input
                        aria-label="资料名称"
                        value={sourceName}
                        onChange={(e) => setSourceName(e.target.value)}
                      />
                      <textarea
                        aria-label="资料正文"
                        value={sourceText}
                        onChange={(e) => setSourceText(e.target.value)}
                        rows={5}
                        placeholder="粘贴正文"
                      />
                      <input
                        aria-label="导入文本资料"
                        type="file"
                        accept=".md,.txt,text/plain,text/markdown"
                        onChange={async (e) => {
                          const f = e.target.files?.[0];
                          if (!f) return;
                          if (
                            f.size > 200 * 1024 ||
                            !/\.(md|txt)$/i.test(f.name)
                          ) {
                            setError("仅支持 200 KiB 以内的 .md / .txt");
                            return;
                          }
                          setSourceName(f.name);
                          setSourceText(await f.text());
                        }}
                      />
                      <button
                        className="secondary"
                        disabled={busy || !sourceText}
                        onClick={() =>
                          void action(async () => {
                            await api(`/projects/${projectId}/sources`, {
                              name: sourceName,
                              content: sourceText,
                            });
                            setSourceText("");
                          }, "资料已保存，未调用 AI。")
                        }
                      >
                        保存资料
                      </button>
                    </div>
                    {owner && (
                      <div className="share-panel">
                        <h3>从个人任务主动分享</h3>
                        <p className="muted">
                          先预览，再复制为独立快照；原内容不会同步。
                        </p>
                        <select
                          aria-label="选择个人任务"
                          onChange={async (e) => {
                            const key = e.target.value;
                            setShare(undefined);
                            setPersonalItems([]);
                            if (!key) return;
                            const d = await api<TaskDetail>(`/tasks/${key}`);
                            setPersonalItems([
                              ...d.notes.map((n, i) => ({
                                kind: "note" as const,
                                id: n.id,
                                text: n.text,
                                label: `记录 ${i + 1} · ${display(n.createdAt)}`,
                              })),
                              ...d.versions.map((v, i) => ({
                                kind: "version" as const,
                                id: v.id,
                                text: v.files
                                  .map((f) => `## ${f.path}\n${f.content}`)
                                  .join("\n"),
                                label: `成果版本 ${i + 1} · ${display(v.createdAt)}`,
                              })),
                            ]);
                          }}
                        >
                          <option value="">选择个人任务</option>
                          {((home?.tasks as Task[]) ?? [])
                            .filter((t) => t.projectId === "todo-example")
                            .map((t) => (
                              <option key={t.id} value={t.id}>
                                {t.title}
                              </option>
                            ))}
                        </select>
                        {personalItems.length > 0 && (
                          <select
                            aria-label="选择分享内容"
                            onChange={(e) => {
                              const item = personalItems.find(
                                (x) => x.id === e.target.value,
                              );
                              setShare(item);
                            }}
                          >
                            <option value="">选择记录或成果版本</option>
                            {personalItems.map((item) => (
                              <option key={item.id} value={item.id}>
                                {item.label}
                              </option>
                            ))}
                          </select>
                        )}
                        {share && (
                          <>
                            <pre>{share.text}</pre>
                            <button
                              className="secondary"
                              onClick={() =>
                                void action(async () => {
                                  await api(`/projects/${projectId}/copy`, {
                                    kind: share.kind,
                                    id: share.id,
                                  });
                                  setShare(undefined);
                                }, "已复制到共享项目。")
                              }
                            >
                              确认分享这份快照
                            </button>
                          </>
                        )}
                      </div>
                    )}
                    {owner && <div className="project-conversion">
                      <h3>项目所在工作站</h3>
                      <p>{project.visibility === "private" ? "目前只有你可读取。转为共享后，可以邀请成员；他们会看到本项目全部已发布历史。" : "成员退出后可以转回独思间。转换不会删除过去的聊天和成果。"}</p>
                      {project.visibility === "private" ?
                        <button type="button" disabled={busy} onClick={() => void convertProject("shared")}>转到星织处 · 邀请协作</button>
                        : <button type="button" disabled={busy || members.length !== 1} onClick={() => void convertProject("personal")}>转到独思间{members.length !== 1 ? "（先让其他成员退出）" : ""}</button>}
                    </div>}
                    <div className="member-panel drawer-members">
                      <span>
                        项目负责人：
                        {members.find((member) => member.id === project.ownerId)
                          ?.username ?? "负责人"}
                      </span>
                      {owner && (
                        <>
                          <button
                            onClick={() =>
                              void action(async () =>
                                setInvite(
                                  await api(
                                    `/projects/${projectId}/invitations`,
                                    {},
                                  ),
                                ),
                              )
                            }
                          >
                            生成一次性邀请
                          </button>
                          {invite && (
                            <span>
                              邀请凭证：<code>{invite.token}</code>（24
                              小时有效）
                              <button
                                onClick={() =>
                                  void action(
                                    () =>
                                      api(
                                        `/projects/${projectId}/invitations/${invite.id}/revoke`,
                                        {},
                                      ),
                                    "邀请已撤销",
                                  )
                                }
                              >
                                撤销
                              </button>
                            </span>
                          )}
                          {members
                            .filter((m) => m.id !== user.id)
                            .map((m) => (
                              <button
                                key={m.id}
                                onClick={() =>
                                  void action(
                                    () =>
                                      api(
                                        `/projects/${projectId}/members/${m.id}/remove`,
                                        {},
                                      ),
                                    "成员已移除",
                                  )
                                }
                              >
                                移除 {m.username}
                              </button>
                            ))}
                        </>
                      )}
                      {!owner && (
                        <button
                          onClick={() =>
                            void action(
                              () =>
                                api(
                                  `/projects/${projectId}/members/${user.id}/remove`,
                                  {},
                                ),
                              "已退出项目",
                            )
                          }
                        >
                          退出项目
                        </button>
                      )}
                    </div>
                  </ModalPanel>
                )}
              </div>
              </div>
              </div>
              {!workCollapsed && <div className="pane-resizer right-resizer" role="separator" tabIndex={0}
                aria-label="调整工作栏宽度" aria-orientation="vertical" aria-controls="workspace-work"
                aria-valuemin={320} aria-valuemax={paneLimit("right", 2000)} aria-valuenow={rightPaneWidth}
                title="拖动调整工作栏宽度；方向键微调，双击恢复默认宽度"
                onPointerDown={(event) => resizePane("right", event)} onKeyDown={(event) => resizePaneWithKey("right", event)}
                onDoubleClick={() => setRightPaneWidth(paneLimit("right", 460))} />}
              <aside className="workspace-work-lane" id="workspace-work" aria-label="工作栏" hidden={workCollapsed}>
              <div className="workspace-work-heading"><nav className="workspace-pane-tabs" aria-label="工作栏内容">
                <button aria-pressed={rightContent === "plan"} onClick={()=>setRightContent("plan")}>方案</button>
                <button aria-pressed={rightContent === "result"} onClick={()=>setRightContent("result")}>成果</button>
              </nav><button className="icon-button work-toggle" aria-label="收起工作栏" aria-expanded="true" aria-controls="workspace-work" title="收起工作栏" onClick={()=>setWorkCollapsed(true)}><PanelRightClose size={18}/></button></div>
              {rightContent === "plan" && <PlanReader taskId={taskId} revision={`${planRefresh}:${detail?.runs.map(r=>r.state).join(",") ?? ""}`} onEdit={()=>showWorkflow("plan")}/>}

              <section className="workspace-work-section workspace-results" id="workspace-result" aria-label="成果" hidden={rightContent !== "result"}>
              <div className="workspace-section-title"><strong>成果</strong><span>固定版本与实际验证</span></div>
              {detail && <p className="result-task-name">{detail.task.title}</p>}
              {detail && version && <DeliverySummary key={version.id} detail={detail} version={version}/>}
              <details ref={resultToolsFold} className="workspace-fold result-extra-tools" hidden={!detail}>
                <summary>更多成果工具 <span>历史版本、批注、外部交接</span></summary>
              {detail && <VersionTimeline key={`timeline-${taskId}`} detail={detail} viewing={versionId} onView={setVersionId} connections={availableConnections} continuation={continuationRequest?.taskId===taskId?continuationRequest:undefined} onContinue={key=>{void refresh(projectId,key);chooseTask(key);showWorkSection("work");}} />}
              {detail && (detail.task.kind === "document" || importedSnapshot?.profiles.includes("static")) && <ExternalHandoffPanel key={`handoff-${taskId}`} detail={detail} versionId={versionId} sources={sources} refresh={()=>refresh()} onViewVersion={setVersionId} openSignal={focusedPending?.item.taskId===taskId&&focusedPending.item.kind==="handoff"?focusedPending.serial:handoffRequest?.taskId===taskId?handoffRequest.serial:undefined} focusHandoffId={focusedPending?.item.taskId===taskId&&focusedPending.item.kind==="handoff"?focusedPending.item.targetId:undefined} initialInstructions={handoffRequest?.taskId===taskId?handoffRequest.instructions:undefined} />}
              {detail && version && <ArtifactFeedback key={`feedback-${version.id}`} detail={detail} version={version} focusId={focusedPending?.item.kind==="comment"&&focusedPending.item.targetId===version.id?focusedPending.item.commentId:undefined} openSignal={focusedPending?.serial} onRevise={prepareFeedbackRevision} />}
              </details>
              {detail && version && importedSnapshot?.profiles.includes("static") && <BrowserVerificationPanel key={`browser-${version.id}`} detail={detail} version={version} connections={availableConnections} onPrepared={async request=>{await refresh();setConfirmRequestId(request.id);}} />}
              <div className="collab-grid">
                <section className="collab-card">
                  <h2>{detail?.task.kind === "code" ? "工程版本" : "文稿版本"}</h2>
                  {detail ? (
                    <>
                      <select
                        aria-label="查看文稿版本"
                        value={versionId}
                        onChange={(e) => setVersionId(e.target.value)}
                      >
                        <option value="">选择版本</option>
                        {detail.versions.map((v) => (
                          <option key={v.id} value={v.id}>
                            {v.id.slice(0, 8)} · {v.authorId ? "人工" : "AI"} ·{" "}
                            {display(v.createdAt)}
                          </option>
                        ))}
                      </select>
                      {version && (
                        <>
                          <p>
                            SHA-256 {version.hash.slice(0, 16)} ·{" "}
                            {version.conflict
                              ? "基于旧版本，需人工比较"
                              : version.partial
                                ? "部分成果"
                                : "完整版本"}
                          </p>
                          {detail.task.kind === "code" ? <>
                            <p>测试状态：{version.test.status} · 退出码 {String(version.test.exitCode)} · 父版本 {version.parentId?.slice(0, 8) ?? "来源快照"}</p>
                            <ArtifactFiles key={version.id} version={version} editable={!version.partial} onRevision={prepareFeedbackRevision} onSave={async file=>{const created=await api<CodeVersion>(`/tasks/${taskId}/file-version`,{...file,parentId:version.id,parentHash:version.hash});await refresh();setVersionId(created.id);setNotice('已创建独立代码版本；旧版测试证据未沿用。');}}/>
                            <details><summary>实际验证证据</summary><pre>{JSON.stringify(version.test, null, 2)}</pre></details>
                            {detail.task.importSnapshotId && importedSnapshot?.profiles.includes("node_test") && !version.partial && <button className="secondary" disabled={busy} onClick={() => void action(() => api(`/tasks/${taskId}/versions/${version.id}/test`, {}), "已对固定版本运行本机受限测试；没有调用 AI。")}>重新运行此版本测试</button>}
                          </> : <Markdown
                            text={version.files.find((f) => f.path === "document.md")?.content ?? ""}
                          />}
                          <details>
                            <summary>查看纯文本与修改差异</summary>
                            <ArtifactDiff version={version} parentAvailable={!!version.parentId && detail.versions.some(parent => parent.id === version.parentId)} />
                          </details>
                          {detail.task.kind === "document" && <a
                            className="secondary"
                            href={`/api/tasks/${taskId}/versions/${version.id}/download`}
                          >
                            下载此文稿
                          </a>}
                          {owner && !version.partial && (
                            <button
                              className="primary"
                              disabled={busy || detail.task.adoptedVersionId===version.id}
                              onClick={() =>
                                void action(
                                  () =>
                                    api(`/tasks/${taskId}/adopt`, {
                                      versionId: version.id,
                                      expectedAdoptedVersionId:
                                        detail.task.adoptedVersionId ?? null,
                                    }),
                                  "已采纳所选版本",
                                )
                              }
                            >
                              {detail.task.adoptedVersionId===version.id?"已采纳此版本":"采纳此版本"}
                            </button>
                          )}
                        </>
                      )}
                      {detail.task.adoptedVersionId && (
                        <>
                          <p>
                            当前采纳版本：
                            {detail.task.adoptedVersionId.slice(0, 8)}
                          </p>
                          <button
                            className="secondary"
                            disabled={busy}
                            onClick={() =>
                              void action(async () => {
                                setExported(
                                  await api(`/tasks/${taskId}/export`, {}),
                                );
                              }, "已导出新的独立副本，未调用 AI。")
                            }
                          >
                            导出已采纳副本
                          </button>
                          {exported?.path && <p>导出位置：{exported.path}</p>}
                          {exported?.downloadUrl && <a className="secondary" href={exported.downloadUrl}>下载完整交付包</a>}
                        </>
                      )}
                    </>
                  ) : (
                    <p>选择任务后查看成果。</p>
                  )}
                </section>
                {detail && detail.task.kind !== "code" && <details ref={editFold} className="collab-card workspace-fold edit-fold">
                  <summary>人工编辑草稿 <span>保存为新版本，不覆盖旧稿</span></summary>
                  <p className="muted">
                    保存会创建新版本，不覆盖旧版本；多人从同一版出发时两份都保留。
                  </p>
                  {detail.canSaveManualVersion === false && <p role="status">你目前可以查看此文稿。项目需处于可工作状态，协作者还需负责人在成员详情中授予写入许可，才能保存新版本。</p>}
                  <button
                    className="secondary"
                    disabled={!version || detail.canSaveManualVersion === false}
                    onClick={() => {
                      setDraft(
                        version?.files.find((f) => f.path === "document.md")
                          ?.content ?? "",
                      );
                      setParentId(version?.id);
                    }}
                  >
                    以所选版本开始编辑
                  </button>
                  <textarea
                    aria-label="文稿草稿"
                    value={draft}
                    readOnly={detail.canSaveManualVersion === false}
                    onChange={(e) => setDraft(e.target.value)}
                    rows={16}
                    placeholder="# 文稿标题"
                  />
                  <p>基础版本：{parentId?.slice(0, 8) ?? "新文稿"}</p>
                  <button
                    className="primary"
                    disabled={busy || !detail || detail.canSaveManualVersion === false}
                    onClick={() =>
                      void action(async () => {
                        const v = await api<CodeVersion>(
                          `/tasks/${taskId}/manual-version`,
                          { content: draft, parentId },
                        );
                        setVersionId(v.id);
                        setParentId(v.id);
                      }, "已保存固定文稿版本，未调用 AI。")
                    }
                  >
                    保存新版本
                  </button>
                  <h3>关联审阅</h3>
                  {detail?.reviews
                    .filter((r) => r.versionId === versionId)
                    .map((r) => (
                      <div key={r.id} className="review-item">
                        <small>{display(r.createdAt)}</small>
                        <pre>{r.text}</pre>
                      </div>
                    ))}
                </details>}
              </div>
              </section>
              </aside>
              </div>
          </>
        )}
      </main>
      {copyRecord&&<Suspense fallback={<div role="status">正在打开引用预览…</div>}><RecordCopyDialog source={copyRecord} projectId={projectId} onClose={()=>setCopyRecord(undefined)} onCopied={(target,c)=>{workConversationChanged();void refresh();setNotice("记录已复制，没有调用 AI。目标项目中的成员可阅读这份固定副本。");if(target===projectId&&c){setWorkConversationId(c);setCenterMode("ai");}}}/></Suspense>}
      {skillManager&&<ModalPanel label="Skill 管理" onClose={()=>setSkillManager(false)}><div className="drawer-heading"><h2>Skill 管理</h2><button aria-label="关闭 Skill 管理" onClick={()=>setSkillManager(false)}><X size={18}/></button></div><SkillsPanel projectId={projectId}/></ModalPanel>}
      {confirmRequest && (
        <ConfirmRequestDialog
          request={confirmRequest}
          taskTitle={home?.tasks.find((task: Task) => task.id === confirmRequest.taskId)?.title ?? "任务"}
          requester={members.find((member) => member.id === confirmRequest.requestedById)?.username ?? "成员"}
          connectionName={availableConnections.find((connection) => connection.id === confirmRequest.connectionId)?.name ?? confirmRequest.agent}
          ownerName={user.username}
          simulated={Boolean(home?.simulated)}
          busy={busy}
          onClose={() => setConfirmRequestId("")}
          onConfirm={() => void action(async () => {
            await api(`/requests/${confirmRequest.id}/confirm`, {});
            setConfirmRequestId("");
          }, "执行请求已提交；请在对应任务中查看状态和成果。")}
        />
      )}
    </div>
  );
}
