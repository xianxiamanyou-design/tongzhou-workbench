import { WorkspaceShell } from './workspace-shell.js';
import { runPresentation } from './run-presentation.js';
import { ArtifactDiff } from './artifact-diff-ui.js';
import React, { Activity, useReducer, useState, useEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import {
  Layers,
  Plus,
  ArrowUpRight,
  ArrowRight,
  ArrowLeft,
  Check,
  ChevronDown,
  Code2,
  FileText,
  Folder,
  MessageSquare,
  Play,
  Square,
  RefreshCw,
  Download,
  ShieldCheck,
  X,
  GitCompare,
  Clock,
  PanelLeft,
  CheckCircle2,
  AlertCircle,
  Terminal,
  Settings2,
  Link2,
} from "lucide-react";
import type {
  Task,
  TaskDetail,
  AgentInfo,
  Role,
  CodeVersion,
} from "../../../packages/contracts/src/index.js";
import {
  DEFAULT_GOAL,
  DEFAULT_CRITERIA,
  DEFAULT_WORKSPACE_NAMES,
  agentName,
} from "../../../packages/contracts/src/index.js";
import type { WorkspaceNames } from "../../../packages/contracts/src/index.js";
import "./style.css";
import "./theme.css";
import "./workspace-polish.css";
import { ThemePicker } from "./theme.js";
import { clearCollabSessionState, CollabApp } from "./collab.js";
import { clearSocialSessionState, SocialApp, type TogetherContext } from "./social-ui.js";
import { AccountInvitationPanel, ProjectInvitationInbox, SocialWorkDialog, WorkCardChooser } from './social-work-ui.js';
import { SocialAttention, type SocialAttentionState } from './social-attention.js';
import { subscribePageEvents } from './page-events.js';
import type { SocialConversationView } from '../../../packages/contracts/src/social.js';
import { ConnectionsPage, TaskModelPicker } from "./connections.js";
import { AgentGateway } from './agent-gateway.js';
import { connectionFromHash, connectionHash, profileFromHash, profileHash, initialNavigation, navigationReducer, isAgentEntry } from "./navigation.js";
import type { AppView } from "./navigation.js";
let csrf = "";
export const setCsrf = (value: string) => { csrf = value; };
export const getCsrf = () => csrf;
export async function api<T = any>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch("/api" + path, {
    method: body === undefined ? "GET" : "POST",
    headers:
      body === undefined
        ? {}
        : { "Content-Type": "application/json", "X-Relay-CSRF": csrf },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  const data = await response.json();
  if (!response.ok) throw Error(data.error ?? "请求失败");
  return data;
}

const roleLabels: Record<string, string> = {
  develop: "开发",
  review: "审阅",
  revise: "修订",
};
function App() {
  const [home, setHome] = useState<any>();
  const [taskId, setTaskId] = useState("");
  const [detail, setDetail] = useState<TaskDetail>();
  const [tab, setTab] = useState("work");
  const [rightTab, setRightTab] = useState("diff");
  const [versionId, setVersionId] = useState("");
  const [creating, setCreating] = useState(false);
  const [settings, setSettings] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [exportDownload, setExportDownload] = useState("");
  const [note, setNote] = useState("");
  const [selectedNotes, setSelectedNotes] = useState<string[]>([]);
  const [feedback, setFeedback] = useState("");
  const [preview, setPreview] = useState<any>();
  const [allowTests, setAllowTests] = useState(false);
  const [useSkill, setUseSkill] = useState(true);
  const [mobileMenu, setMobileMenu] = useState(false);
  const selected = useRef("");
  const knownLatest = useRef(new Map<string, string>());
  const refreshTimer = useRef<any>(undefined);
  async function reload(key = selected.current) {
    const h = await api("/home");
    // This legacy screen is a private Todo workspace, not a second editor for
    // shared document or comparison tasks (which have different adoption rules).
    setHome({ ...h, tasks: h.tasks.filter((t: Task) => t.projectId === "todo-example" && t.kind === "code" && !t.comparisonId) });
    if (key) {
      const d = await api<TaskDetail>("/tasks/" + key);
      if (selected.current === key) {
        const newest = d.versions.at(-1)?.id ?? "";
        const previousLatest = knownLatest.current.get(key);
        knownLatest.current.set(key, newest);
        setDetail(d);
        setVersionId((current) => {
          if (!d.versions.some((v) => v.id === current)) return newest;
          if (
            previousLatest &&
            current === previousLatest &&
            newest !== previousLatest
          )
            return newest;
          return current;
        });
      }
    }
  }
  async function action(fn: () => Promise<any>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await fn();
      await reload();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    let unsubscribe: (() => void) | undefined;
    let cancelled = false;
    void (async () => {
      try {
        const session = await api("/session");
        if (cancelled) return;
        csrf = session.csrf;
        await reload();
        if (cancelled) return;
        const refresh = () => {
          clearTimeout(refreshTimer.current);
          refreshTimer.current = setTimeout(
            () => { if (!cancelled) void reload().catch((e) => !cancelled && setError(e.message)); },
            160,
          );
        };
        unsubscribe = subscribePageEvents("/api/events", {
          onMessage: refresh,
          onOpen: refresh,
          onError: () => setNotice("连接暂时中断，正在重连；不会重新发起 AI 任务。"),
        });
      } catch (e: any) {
        if (!cancelled) setError(e.message);
      }
    })();
    return () => {
      cancelled = true;
      unsubscribe?.();
      clearTimeout(refreshTimer.current);
    };
  }, []);
  useEffect(() => {
    selected.current = taskId;
    setExportDownload("");
    setSelectedNotes([]);
    setDetail(undefined);
    setVersionId("");
    setFeedback("");
    if (taskId) void reload(taskId).catch((e) => setError(e.message));
  }, [taskId]);
  const version = detail?.versions.find((v) => v.id === versionId);
  const latest = detail?.runs.at(-1);
  const active = detail?.runs.find((r) =>
    ["queued", "running", "waiting_approval", "stopping", "unknown"].includes(
      r.state,
    ),
  );
  async function begin(role: Role) {
    await action(async () => {
      const data = {
        requestId: crypto.randomUUID(),
        role,
        versionId: role === "develop" ? undefined : versionId,
        noteIds: selectedNotes,
        feedback,
        useSkill,
        allowTests,
      };
      const result = await api("/tasks/" + taskId + "/preview", data);
      setPreview({ ...result, data, taskId });
    });
  }
  async function launch() {
    if (!preview) return;
    await action(async () => {
      await api("/tasks/" + preview.taskId + "/runs", {
        ...preview.data,
        useSkill,
        allowTests,
      });
      setPreview(undefined);
      setTab("work");
    });
  }
  async function changePreviewSkill(enabled: boolean) {
    await action(async () => {
      const data = { ...preview.data, useSkill: enabled };
      const result = await api("/tasks/" + preview.taskId + "/preview", data);
      setUseSkill(enabled);
      setPreview({ ...result, data, taskId: preview.taskId });
    });
  }
  if (!home)
    return (
      <div className="boot">
        <Layers />
        <h2>正在打开协作台</h2>
        <p>{error || "读取本地项目与任务…"}</p>
        {error && <button onClick={() => location.reload()}>重新打开</button>}
      </div>
    );
  const simulated = home.simulated;
  return (
    <div className="app">
      <aside className={"sidebar " + (mobileMenu ? "visible" : "")}>
        <a
          className="brand"
          href="#"
          onClick={() => {
            setTaskId("");
            setMobileMenu(false);
          }}
        >
          <span className="brand-icon">
            <Layers size={20} />
          </span>
          <strong>
            同舟<span>AI 协作台</span>
          </strong>
        </a>
        <button
          className="workspace"
          onClick={() => {
            setTaskId("");
            setMobileMenu(false);
          }}
        >
          <span className="avatar">M</span>
          <span>
            我的工作空间<small>Mac · 本地个人版</small>
          </span>
          <ChevronDown size={15} />
        </button>
        <button className="new-task" onClick={() => setCreating(true)}>
          <Plus size={17} />
          新建代码任务<span>＋</span>
        </button>
        <p className="section-label">
          项目空间 <span>01</span>
        </p>
        <button className="project-nav" onClick={() => setTaskId("")}>
          <Folder size={17} />
          Todo 代码示例
          <span className="dot" />
        </button>
        <div className="task-nav">
          <p className="section-label">
            最近任务{" "}
            <span>{home.tasks.length.toString().padStart(2, "0")}</span>
          </p>
          {home.tasks.length ? (
            home.tasks.map((t: Task) => (
              <button
                key={t.id}
                className={t.id === taskId ? "selected" : ""}
                onClick={() => {
                  setTaskId(t.id);
                  setMobileMenu(false);
                }}
              >
                <Code2 size={15} />
                <span>{t.title}</span>
              </button>
            ))
          ) : (
            <p className="nav-empty">
              你的第一个协作，从一份
              <br />
              清晰的代码任务开始。
            </p>
          )}
        </div>
        <div className="sidebar-bottom">
          <button onClick={() => setSettings(true)}>
            <Settings2 size={17} />
            执行入口与任务说明
          </button>
          <div className="local-state">
            <span className="dot" />
            资料保存在本机
            <ShieldCheck size={15} />
          </div>
          <small>FIRST STAGE / 0.1</small>
        </div>
      </aside>
      <div className="main-shell">
        <header className="topbar">
          <button
            className="menu-button"
            aria-label="打开导航"
            onClick={() => setMobileMenu(!mobileMenu)}
          >
            <PanelLeft size={19} />
          </button>
          <div className="breadcrumb">
            工作空间 <span>/</span> Todo 代码示例{" "}
            {taskId && (
              <>
                <span>/</span>
                <strong>{detail?.task.title ?? "任务"}</strong>
              </>
            )}
          </div>
          <span className="local-pill">
            <span className="dot" />
            本地运行
          </span>
          <span className="user-avatar">M</span>
        </header>
        {simulated && (
          <div className="simulation">
            <AlertCircle size={16} />
            模拟测试模式 · 本次操作不会调用真实模型，结果不计为真实接入。
          </div>
        )}
        {error && (
          <div className="alert" role="alert">
            <AlertCircle size={17} />
            <span>{error}</span>
            <button aria-label="关闭错误" onClick={() => setError("")}>
              <X size={16} />
            </button>
          </div>
        )}
        {notice && (
          <div className="notice" role="status">
            <CheckCircle2 size={17} />
            <span>{notice}</span>
            {exportDownload && <a href={exportDownload} download>下载完整交付包</a>}
            <button aria-label="关闭提示" onClick={() => setNotice("")}>
              <X size={16} />
            </button>
          </div>
        )}
        {!taskId ? (
          <main className="overview">
            <div className="page-heading">
              <div>
                <p className="eyebrow">BUILD TOGETHER, STEP BY STEP</p>
                <h1>
                  让想法，一步步成为代码<span>。</span>
                </h1>
                <p>开发、审阅与采纳，都在同一份任务里有迹可循。</p>
              </div>
              <button className="primary" onClick={() => setCreating(true)}>
                <Plus size={16} />
                新建任务
              </button>
            </div>
            <div className="overview-grid">
              <section className="project-card">
                <div className="project-card-top">
                  <span className="project-icon">
                    <Code2 size={24} />
                  </span>
                  <span className="tag">内置示例</span>
                </div>
                <h2>Todo 代码协作示例</h2>
                <p>从一个小功能开始，体验两个 AI 之间的代码交接。</p>
                <div className="file-list">
                  <span>
                    <FileText size={15} />
                    src/todo.mjs
                  </span>
                  <span>
                    <FileText size={15} />
                    tests/todo.test.mjs
                  </span>
                  <span>
                    <FileText size={15} />
                    README.md
                  </span>
                </div>
                <div className="project-meta">
                  <span>
                    <span className="dot" />
                    Node.js 22
                  </span>
                  <span>无第三方依赖</span>
                </div>
                <button className="text-link" onClick={() => setCreating(true)}>
                  创建状态筛选任务 <ArrowUpRight size={17} />
                </button>
              </section>
              <section className="connection-panel">
                <div className="panel-heading">
                  <h2>你的协作成员</h2>
                  <button
                    className="icon-button"
                    aria-label="检查接入"
                    disabled={busy}
                    onClick={() =>
                      action(async () => {
                        await api("/agents/check", {});
                        setNotice("接入检查完成，未调用模型。");
                      })
                    }
                  >
                    <RefreshCw size={17} />
                  </button>
                </div>
                {home.agents.map((a: AgentInfo) => (
                  <AgentCard key={a.id} agent={a} />
                ))}
                <div className="quota-note">
                  <Link2 size={16} />
                  <div>
                    <strong>共享一份 GPT 订阅</strong>
                    <p>
                      两个入口顺序执行。
                      {home.usage.subscription?.detail ??
                        "剩余额度：未提供；启动前核实。"}
                    </p>
                    <small>
                      {checkedAtLabel(home.usage.subscription?.checkedAt)}
                      ；非实时，启动前复查。
                    </small>
                  </div>
                </div>
              </section>
            </div>
            <section className="journey">
              <div className="panel-heading">
                <h2>一次完整的代码协作</h2>
                <span>每一步，由你决定</span>
              </div>
              <div className="journey-steps">
                {[
                  ["01", "明确任务", "目标与完成标准"],
                  ["02", "AI 开发", "工作副本与实际测试"],
                  ["03", "按需审阅", "交接固定代码版本"],
                  ["04", "采纳导出", "获得可运行的新副本"],
                ].map(([n, title, desc], i) => (
                  <React.Fragment key={n}>
                    <div>
                      <span>{n}</span>
                      <strong>{title}</strong>
                      <p>{desc}</p>
                    </div>
                    {i < 3 && <ArrowRight size={18} />}
                  </React.Fragment>
                ))}
              </div>
            </section>
            <section className="recent">
              <div className="panel-heading">
                <h2>最近任务</h2>
                <span>{home.tasks.length} 个任务</span>
              </div>
              {home.tasks.length ? (
                home.tasks.slice(0, 5).map((t: Task) => (
                  <button
                    className="recent-row"
                    key={t.id}
                    onClick={() => setTaskId(t.id)}
                  >
                    <Code2 size={18} />
                    <strong>{t.title}</strong>
                    <span>
                      {t.developer} → {t.reviewer}
                    </span>
                    <ArrowUpRight size={17} />
                  </button>
                ))
              ) : (
                <div className="empty-recent">
                  <Folder size={24} />
                  <p>还没有任务。创建第一个任务，开始你的协作记录。</p>
                </div>
              )}
            </section>
          </main>
        ) : !detail ? (
          <div className="boot">
            <p>正在读取任务…</p>
          </div>
        ) : (
          <main className="task-page">
            <div className="task-heading">
              <div>
                <p className="eyebrow">
                  CODE COLLABORATION / {detail.task.id.slice(0, 8)}
                </p>
                <h1>{detail.task.title}</h1>
                <div className="task-meta">
                  <span className="tag">
                    {latest ? runPresentation(latest.state).label : "准备开始"}
                  </span>
                  <span>
                    <Clock size={13} />
                    {new Date(detail.task.createdAt).toLocaleDateString(
                      "zh-CN",
                    )}
                  </span>
                  <span>
                    {detail.task.developer} 开发 · {detail.task.reviewer} 审阅
                  </span>
                </div>
              </div>
              <button
                className="secondary"
                disabled={busy || !detail.task.adoptedVersionId}
                onClick={() =>
                  action(async () => {
                    const result = await api(
                      "/tasks/" + taskId + "/export",
                      {},
                    );
                    setExportDownload(result.downloadUrl ?? "");
                    setNotice(result.path ? "已导出新副本：" + result.path : "已准备完整交付包");
                  })
                }
              >
                <Download size={16} />
                导出新副本
              </button>
            </div>
            <div className="task-layout">
              <section className="work-panel">
                <div className="tabs">
                  <button
                    className={tab === "work" ? "active" : ""}
                    onClick={() => setTab("work")}
                  >
                    <Code2 size={16} />
                    AI 工作
                  </button>
                  <button
                    className={tab === "notes" ? "active" : ""}
                    onClick={() => setTab("notes")}
                  >
                    <MessageSquare size={16} />
                    讨论记录 <span>{detail.notes.length}</span>
                  </button>
                </div>
                {tab === "notes" ? (
                  <div className="notes-panel">
                    <p className="muted">
                      记录不会启动 AI。勾选后，才会加入下一次任务资料。
                    </p>
                    {detail.notes.map((n) => (
                      <label className="note-item" key={n.id}>
                        <input
                          type="checkbox"
                          checked={selectedNotes.includes(n.id)}
                          onChange={(e) =>
                            setSelectedNotes((old) =>
                              e.target.checked
                                ? [...old, n.id]
                                : old.filter((k) => k !== n.id),
                            )
                          }
                        />
                        <span>
                          {n.text}
                          <small>
                            {new Date(n.createdAt).toLocaleString("zh-CN")}
                          </small>
                        </span>
                      </label>
                    ))}
                    <label className="input-label">
                      添加讨论记录
                      <textarea
                        value={note}
                        onChange={(e) => setNote(e.target.value)}
                        placeholder="写下补充想法，或你希望 AI 留意的问题…"
                        rows={4}
                      />
                    </label>
                    <button
                      className="primary"
                      disabled={busy || !note.trim()}
                      onClick={() =>
                        action(async () => {
                          await api("/tasks/" + taskId + "/notes", {
                            text: note,
                          });
                          setNote("");
                        })
                      }
                    >
                      保存记录
                    </button>
                  </div>
                ) : (
                  <div className="work-content">
                    <section className="goal-box">
                      <p className="eyebrow">任务简报</p>
                      <p>{detail.task.goal}</p>
                      <details>
                        <summary>
                          完成标准 <ChevronDown size={14} />
                        </summary>
                        <p>{detail.task.criteria}</p>
                      </details>
                      <div className="goal-foot">
                        <ShieldCheck size={14} />
                        仅内置示例 · 原始项目不会被覆盖
                        {selectedNotes.length > 0 && (
                          <span>＋ {selectedNotes.length} 条选定记录</span>
                        )}
                      </div>
                    </section>
                    <div className="execution-head">
                      <h3>执行记录</h3>
                      <span>{detail.runs.length} 次运行</span>
                    </div>
                    {!detail.runs.length ? (
                      <div className="ready">
                        <span className="ready-icon">
                          <Terminal size={24} />
                        </span>
                        <h3>准备好开始开发了吗？</h3>
                        <p>
                          先确认任务资料和执行入口，
                          <br />
                          AI 会在独立工作副本中完成修改。
                        </p>
                        <button
                          className="primary"
                          disabled={busy}
                          onClick={() => begin("develop")}
                        >
                          <Play size={15} />
                          开始开发
                        </button>
                      </div>
                    ) : (
                      detail.runs.map((r) => (
                        <article className="run-card" key={r.id}>
                          <div className="run-card-head">
                            <span className={"agent-logo " + r.agent}>
                              {r.agent === "codex" ? (
                                <Code2 size={17} />
                              ) : (
                                <Layers size={17} />
                              )}
                            </span>
                            <strong>
                              {agentName(r.agent)}
                              <small>
                                {roleLabels[r.role]}{" "}
                                {r.simulated ? "· 模拟" : ""}
                              </small>
                            </strong>
                            <span className={"state " + r.state}>
                              {runPresentation(r.state).label}
                            </span>
                          </div>
                          {r.externalSessionId && (
                            <p className="run-id">
                              会话 {r.externalSessionId.slice(0, 24)} ·{" "}
                              {r.model}
                            </p>
                          )}
                          {r.output && (
                            <pre className="response">{r.output}</pre>
                          )}
                          {r.error && <p className="run-error">{r.error}</p>}
                          <details className="logs">
                            <summary>工具与状态记录</summary>
                            {detail.events
                              .filter(
                                (e) => e.runId === r.id && e.kind !== "text",
                              )
                              .map((e) => (
                                <div key={e.seq}>
                                  <time>
                                    {new Date(e.at).toLocaleTimeString("zh-CN")}
                                  </time>
                                  <span>
                                    {e.kind === "test"
                                      ? testEventLabel(e.text)
                                      : e.text}
                                  </span>
                                </div>
                              ))}
                          </details>
                          {detail.approvals
                            .filter(
                              (a) => a.runId === r.id && a.state === "pending",
                            )
                            .map((a) => (
                              <div className="approval-box" key={a.id}>
                                <strong>等待你的确认：{a.action}</strong>
                                <pre>{a.detail}</pre>
                                <div>
                                  <button
                                    className="secondary"
                                    disabled={busy}
                                    onClick={() =>
                                      action(() =>
                                        api("/approvals/" + a.id, {
                                          allow: false,
                                        }),
                                      )
                                    }
                                  >
                                    拒绝
                                  </button>
                                  <button
                                    className="primary"
                                    disabled={busy}
                                    onClick={() =>
                                      action(() =>
                                        api("/approvals/" + a.id, {
                                          allow: true,
                                        }),
                                      )
                                    }
                                  >
                                    允许这一次
                                  </button>
                                </div>
                              </div>
                            ))}
                          {["running", "waiting_approval", "queued"].includes(
                            r.state,
                          ) && (
                            <button
                              className="stop-button"
                              disabled={busy}
                              onClick={() =>
                                action(() => api("/runs/" + r.id + "/stop", {}))
                              }
                            >
                              <Square size={13} />
                              请求停止
                            </button>
                          )}
                          {r.state === "unknown" && (
                            <button
                              className="secondary"
                              onClick={() => {
                                if (
                                  window.confirm(
                                    "请先在原执行器中核实该任务已停止。确认后只解除平台调度阻塞，不代表外部未消耗额度。",
                                  )
                                )
                                  void action(() =>
                                    api(
                                      "/runs/" + r.id + "/acknowledge-stopped",
                                      { confirmed: true },
                                    ),
                                  );
                              }}
                            >
                              我已核实原执行器停止
                            </button>
                          )}
                        </article>
                      ))
                    )}
                    {detail.runs.length > 0 && !active && (
                      <div className="next-actions">
                        {version && !version.partial ? (
                          <>
                            <p className="muted">
                              下一步由你选择，不会自动调用其他 AI。
                            </p>
                            <button
                              className="primary"
                              disabled={busy}
                              onClick={() => begin("review")}
                            >
                              <ArrowRight size={15} />
                              交给 {detail.task.reviewer} 审阅
                            </button>
                            <label className="input-label">
                              选定修订意见
                              <textarea
                                value={feedback}
                                onChange={(e) => setFeedback(e.target.value)}
                                rows={3}
                                placeholder="从审阅意见中选择要落实的修改…"
                              />
                            </label>
                            <button
                              className="secondary"
                              disabled={busy || !feedback.trim()}
                              onClick={() => begin("revise")}
                            >
                              <RefreshCw size={14} />
                              交回 {detail.task.developer} 修订
                            </button>
                          </>
                        ) : (
                          <button
                            className="primary"
                            disabled={busy}
                            onClick={() => begin("develop")}
                          >
                            <Play size={14} />
                            发起新的开发尝试
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </section>
              <aside className="artifact-panel">
                <div className="artifact-title">
                  <h3>
                    <GitCompare size={17} />
                    代码与成果
                  </h3>
                  <span>{detail.versions.length} 个版本</span>
                </div>
                {detail.versions.length ? (
                  <>
                    <select
                      aria-label="代码版本"
                      value={versionId}
                      onChange={(e) => setVersionId(e.target.value)}
                    >
                      {detail.versions.map((v, i) => (
                        <option key={v.id} value={v.id}>
                          版本 {i + 1} {v.partial ? "· 不完整" : ""}
                          {detail.task.adoptedVersionId === v.id
                            ? " · 已采纳"
                            : ""}
                        </option>
                      ))}
                    </select>
                    <div className="artifact-tabs">
                      <button
                        className={rightTab === "diff" ? "active" : ""}
                        onClick={() => setRightTab("diff")}
                      >
                        差异
                      </button>
                      <button
                        className={rightTab === "files" ? "active" : ""}
                        onClick={() => setRightTab("files")}
                      >
                        文件
                      </button>
                      <button
                        className={rightTab === "review" ? "active" : ""}
                        onClick={() => setRightTab("review")}
                      >
                        审阅
                      </button>
                    </div>
                    {version && (
                      <>
                        <div className={"test-state " + version.test.status}>
                          {version.test.status === "passed" ? (
                            <CheckCircle2 size={15} />
                          ) : (
                            <AlertCircle size={15} />
                          )}
                          实际测试：
                          {version.test.status === "passed"
                            ? "通过"
                            : version.test.status === "failed"
                              ? "未通过"
                              : "未执行"}
                        </div>
                        <div className="test-actions">
                          <button
                            className="secondary"
                            disabled={
                              busy || Boolean(active) || version.partial
                            }
                            onClick={() =>
                              action(async () => {
                                const result = await api(
                                  `/tasks/${taskId}/versions/${version.id}/test`,
                                  {},
                                );
                                setNotice(
                                  `已补测固定版本：${result.status === "passed" ? "通过" : result.status === "failed" ? "未通过" : "未执行"}；没有调用 AI。`,
                                );
                              })
                            }
                          >
                            <RefreshCw size={14} />
                            {busy ? "测试中…" : "重新运行此版本测试"}
                          </button>
                          <small>
                            仅测试固定副本，不调用 AI；不会修改代码。
                          </small>
                        </div>
                        <div className="artifact-content">
                          {rightTab === "diff" ? (
                            <>
                              <ArtifactDiff version={version} parentAvailable={!!version.parentId && !!detail?.versions.some(parent => parent.id === version.parentId)} />
                              <details className="test-log">
                                <summary>实际测试日志</summary>
                                <pre>
                                  {version.test.command}\n退出码：
                                  {String(version.test.exitCode)}\n
                                  {version.test.output}
                                </pre>
                              </details>
                              {version.testHistory &&
                                version.testHistory.length > 1 && (
                                  <details className="test-log">
                                    <summary>
                                      历次测试（{version.testHistory.length}）
                                    </summary>
                                    {version.testHistory.map((item, index) => (
                                      <pre key={index}>
                                        {new Date(item.at).toLocaleString(
                                          "zh-CN",
                                        )}{" "}
                                        · {item.status}\n{item.command}
                                        \n退出码：{String(item.exitCode)}\n
                                        {item.output}
                                      </pre>
                                    ))}
                                  </details>
                                )}
                            </>
                          ) : rightTab === "files" ? (
                            version.files.map((f) => (
                              <details className="source-file" key={f.path}>
                                <summary>
                                  <FileText size={14} />
                                  {f.path}
                                </summary>
                                <pre>{f.content}</pre>
                              </details>
                            ))
                          ) : (
                            <div className="reviews">
                              {detail.reviews.filter(
                                (r) => r.versionId === version.id,
                              ).length ? (
                                detail.reviews
                                  .filter((r) => r.versionId === version.id)
                                  .map((r) => (
                                    <article key={r.id}>
                                      <span className="tag">关联当前版本</span>
                                      <pre>{r.text}</pre>
                                      <button
                                        className="text-link"
                                        onClick={() => {
                                          setFeedback(r.text);
                                          setTab("work");
                                        }}
                                      >
                                        选为修订意见 <ArrowRight size={14} />
                                      </button>
                                    </article>
                                  ))
                              ) : (
                                <p className="muted">
                                  此版本还没有审阅报告。
                                  <br />
                                  可以按需交给另一 AI。
                                </p>
                              )}
                            </div>
                          )}
                        </div>
                        <div className="adopt-box">
                          <small>版本校验 {version.hash.slice(0, 12)}</small>
                          <button
                            className={
                              detail.task.adoptedVersionId === version.id
                                ? "secondary adopted"
                                : "primary"
                            }
                            disabled={busy || version.partial}
                            onClick={() =>
                              action(() =>
                                api("/tasks/" + taskId + "/adopt", {
                                  versionId: version.id,
                                }),
                              )
                            }
                          >
                            <Check size={15} />
                            {detail.task.adoptedVersionId === version.id
                              ? "已采纳此版本"
                              : "采纳此版本"}
                          </button>
                          <p>采纳由你决定，执行结束不会自动采纳。</p>
                        </div>
                      </>
                    )}
                  </>
                ) : (
                  <div className="artifact-empty">
                    <GitCompare size={28} />
                    <h4>成果将在这里呈现</h4>
                    <p>
                      开发结束后，可查看代码差异、
                      <br />
                      实际测试和每次修订的版本。
                    </p>
                  </div>
                )}
              </aside>
            </div>
          </main>
        )}
      </div>
      {creating && (
        <Modal title="新建代码任务" close={() => setCreating(false)}>
          <CreateForm
            busy={busy}
            onCreate={(data) =>
              action(async () => {
                const t = await api("/tasks", data);
                setCreating(false);
                setTaskId(t.id);
              })
            }
          />
        </Modal>
      )}
      {preview && (
        <Modal
          title={`确认${roleLabels[preview.data.role]}任务`}
          close={() => setPreview(undefined)}
        >
          <div className="preview-meta">
            <span className="tag">{preview.agent}</span>
            <span>{preview.model}</span>
            <span>共享 GPT 订阅</span>
          </div>
          <TaskModelPicker projectId={detail!.task.projectId} connectionId={preview.connectionId} model={preview.model} disabled={busy} onChange={choice => void action(async () => {
            const data = { ...preview.data, ...choice }; const result = await api(`/tasks/${preview.taskId}/preview`, data); setPreview({ ...result, data, taskId: preview.taskId });
          })}/>
          <p className="muted">
            模型名称来自上次接入检查（
            {checkedAtLabel(
              home.agents.find((a: AgentInfo) => a.id === preview.agent)
                ?.checkedAt,
            )}
            ）；实际使用模型以运行记录为准。
          </p>
          <p className="muted">
            以下选定资料会发往该入口的模型服务。此次仅执行一个步骤。
          </p>
          <pre className="input-preview">{preview.input}</pre>
          <label className="check-label">
            <input
              type="checkbox"
              checked={allowTests}
              onChange={(e) => setAllowTests(e.target.checked)}
            />
            允许本步骤运行示例测试（受限子进程）
          </label>
          <label className="check-label">
            <input
              type="checkbox"
              checked={useSkill}
              disabled={busy}
              onChange={(e) => void changePreviewSkill(e.target.checked)}
            />
            使用受控任务说明（内容与版本将被记录）
          </label>
          <p className="muted">
            {simulated
              ? "当前是模拟测试模式，不调用模型。"
              : "点击确认会消耗现有订阅额度；本平台无法约束原应用的同时使用。"}
          </p>
          <button className="primary full" disabled={busy} onClick={launch}>
            <Play size={15} />
            确认并执行这一步
          </button>
        </Modal>
      )}
      {settings && (
        <Modal title="执行入口与任务说明" close={() => setSettings(false)}>
          {home.agents.map((a: AgentInfo) => (
            <AgentCard key={a.id} agent={a} />
          ))}
          <button
            className="secondary full"
            disabled={busy}
            onClick={() =>
              action(async () => {
                await api("/agents/check", {});
                setNotice("已检查协议，未调用模型。");
              })
            }
          >
            <RefreshCw size={15} />
            检查两个入口（不调用模型）
          </button>
          <h4>受控任务说明</h4>
          <p className="muted">
            {home.usage.subscription?.detail ?? "共享订阅用量尚未检查。"}
          </p>
          <p className="muted">
            {checkedAtLabel(home.usage.subscription?.checkedAt)}
            ；下列百分比不是实时额度，启动前会复查。
          </p>
          {home.usage.subscription?.windows?.map((w: any, i: number) => (
            <p className="muted" key={i}>
              {w.label}：剩余 {w.remainingPercent}%
            </p>
          ))}
          <pre className="input-preview">{home.skill.text}</pre>
          <small className="muted">SHA256 {home.skill.hash}</small>
          {home.agents.some(
            (a: AgentInfo) => a.inheritedInstructions?.length,
          ) && (
            <>
              <h4>运行时报告的继承说明文件</h4>
              <p className="muted">
                以下是空会话检查时报告的来源路径；平台没有复制其内容，不能保证后续运行时完全不继承全局说明。个人
                Skill 与 MCP 已通过本次执行配置禁用。
              </p>
              <pre className="input-preview">
                {home.agents
                  .flatMap((a: AgentInfo) => a.inheritedInstructions ?? [])
                  .join("\n")}
              </pre>
            </>
          )}
          <p className="muted">
            取消依运行时证据确认。两个入口的重启后自动执行对账均未支持；未知状态需要人工核实。个人插件、记忆与任意仓库导入暂未开放。
          </p>
        </Modal>
      )}
    </div>
  );
}
function AgentCard({ agent: a }: { agent: AgentInfo }) {
  return (
    <div className="agent-card">
      <span className={"agent-logo " + a.id}>
        {a.id === "codex" ? <Code2 size={20} /> : <Layers size={20} />}
      </span>
      <div>
        <strong>
          {a.name}
          <span className={"status-dot " + (a.protocol ? "connected" : "")} />
        </strong>
        <p>{a.protocol ? "协议已连接 · 真实任务待验收" : "等待接入检查"}</p>
        <small>{a.detail}</small>
        <small>{checkedAtLabel(a.checkedAt)}</small>
      </div>
    </div>
  );
}
function checkedAtLabel(at?: string) {
  if (!at || Number.isNaN(Date.parse(at))) return "尚未检查";
  return `上次检查：${new Date(at).toLocaleString("zh-CN")}`;
}
function testEventLabel(text: string) {
  try {
    const value = JSON.parse(text);
    return "平台测试：" + (value.status ?? "状态未知");
  } catch {
    return "平台测试记录不完整；请查看版本中的测试日志";
  }
}
function Modal({
  title,
  close,
  children,
}: {
  title: string;
  close: () => void;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const previous = useRef<HTMLElement | null>(null);
  useEffect(() => {
    previous.current = document.activeElement as HTMLElement;
    ref.current?.focus();
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
      if (e.key === "Tab") {
        const nodes = ref.current?.querySelectorAll<HTMLElement>(
          'button:not(:disabled),input,textarea,select,[tabindex="0"]',
        );
        if (!nodes?.length) return;
        const first = nodes[0],
          last = nodes[nodes.length - 1];
        if (
          e.shiftKey &&
          (document.activeElement === first ||
            document.activeElement === ref.current)
        ) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener("keydown", handler);
    return () => {
      document.removeEventListener("keydown", handler);
      previous.current?.focus();
    };
  }, []);
  return (
    <div className="modal-backdrop">
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        ref={ref}
      >
        <header>
          <h2>{title}</h2>
          <button
            className="icon-button"
            aria-label="关闭对话框"
            onClick={close}
          >
            <X size={20} />
          </button>
        </header>
        {children}
      </div>
    </div>
  );
}
function CreateForm({
  busy,
  onCreate,
}: {
  busy: boolean;
  onCreate: (data: any) => void;
}) {
  const [title, setTitle] = useState("为 Todo 增加状态筛选");
  const [goal, setGoal] = useState(DEFAULT_GOAL);
  const [criteria, setCriteria] = useState(DEFAULT_CRITERIA);
  const [developer, setDeveloper] = useState("codex");
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onCreate({
          title,
          goal,
          criteria,
          developer,
          reviewer: developer === "codex" ? "hermes" : "codex",
        });
      }}
    >
      <p className="muted">
        基于内置 Todo 示例创建任务。代码在独立副本中修改。
      </p>
      <label className="input-label">
        任务名称
        <input
          required
          maxLength={120}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
      </label>
      <label className="input-label">
        开发目标
        <textarea
          required
          maxLength={8000}
          rows={3}
          value={goal}
          onChange={(e) => setGoal(e.target.value)}
        />
      </label>
      <label className="input-label">
        完成标准
        <textarea
          required
          maxLength={4000}
          rows={3}
          value={criteria}
          onChange={(e) => setCriteria(e.target.value)}
        />
      </label>
      <label className="input-label">
        角色分工
        <select
          value={developer}
          onChange={(e) => setDeveloper(e.target.value)}
        >
          <option value="codex">Codex 开发 → Hermes 审阅</option>
          <option value="hermes">Hermes 开发 → Codex 审阅</option>
        </select>
      </label>
      <button className="primary full" disabled={busy} type="submit">
        <Plus size={15} />
        创建任务（不会启动 AI）
      </button>
    </form>
  );
}
function joinInvitationFromHash() {
  return /^#join\/([A-Fa-f0-9]{32,128})$/.exec(window.location.hash)?.[1] ?? '';
}
function Root() {
  const lastProjects = useRef<{ userId: string; personal: string; shared: string }>({ userId: "", personal: "", shared: "" });
  const [session, setSession] = useState<any>();
  const [needed, setNeeded] = useState(false);
  const [navigation, navigate] = useReducer(navigationReducer, initialNavigation, state => isAgentEntry(window.location.pathname) ? { ...state, current: { page: 'agent' as const } } : state);
  const resolvingAgentEntry = useRef(false);
  const mode = navigation.current.page;
  const navigationPage = useRef(mode);
  navigationPage.current = mode;
  const workspaceMode = navigation.workspace === "shared" ? "shared" : "personal";
  const visit = (view: AppView) => navigate({ type: "visit", view });
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [token, setToken] = useState("");
  const [invite, setInvite] = useState<any>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [nameDialog, setNameDialog] = useState(false);
  const [nameDraft, setNameDraft] = useState<WorkspaceNames>({ ...DEFAULT_WORKSPACE_NAMES });
  const [nameSaving, setNameSaving] = useState(false);
  const [nameError, setNameError] = useState("");
  const [together, setTogether] = useState<TogetherContext>();
  const [accountInvitations, setAccountInvitations] = useState(false);
  const [externalWorkTarget, setExternalWorkTarget] = useState<{ projectId: string; taskId?: string; versionId?: string; serial: number }>();
  const [navigationError, setNavigationError] = useState('');
  const [joinToken, setJoinToken] = useState(joinInvitationFromHash);
  const joinEntry = useRef({ token: joinToken, generation: 0 });
  const [admission, setAdmission] = useState<any>();
  const [attention, setAttention] = useState<SocialAttentionState>();
  const attentionController = useRef<SocialAttention | undefined>(undefined);
  useEffect(() => {
    const actorId = session?.user.id;
    if (!actorId) { setAttention(undefined); return; }
    // The login-scoped subscription shares the social connection with visible panes.
    // Returning to this browser tab opens it again and re-reads the permission-filtered summary.
    let activeRead: AbortController | undefined;
    const controller = new SocialAttention(actorId, async () => {
      const read = new AbortController(); activeRead = read;
      const deadline = setTimeout(() => read.abort(), 15000);
      try { return await api<SocialConversationView[]>('/social/conversations', undefined, read.signal); }
      finally { clearTimeout(deadline); if (activeRead === read) activeRead = undefined; }
    }, setAttention, 1000, () => activeRead?.abort());
    attentionController.current = controller;
    const unsubscribe = subscribePageEvents('/api/social/events', {
      onRefresh: () => controller.refresh(),
      onOpen: () => controller.reconnected(),
      onError: () => controller.disconnected(),
    });
    controller.refresh();
    return () => {
      controller.stop(); unsubscribe(); activeRead?.abort();
      if (attentionController.current === controller) attentionController.current = undefined;
    };
  }, [session?.user.id]);
  function clearJoinEntry() {
    joinEntry.current = { token: '', generation: joinEntry.current.generation + 1 };
    setJoinToken(''); setAdmission(undefined); setToken('');
    if (joinInvitationFromHash()) window.history.replaceState(null, '', window.location.pathname + window.location.search);
  }
  async function refresh() {
    const status = await api("/bootstrap-status");
    setNeeded(status.needed);
    try {
      const value = await api("/session");
      setCsrf(value.csrf);
      setSession(value);
    } catch { setSession(undefined); }
    setLoading(false);
  }
  useEffect(() => { void refresh(); }, []);
  useEffect(() => {
    const syncJoinEntry = () => {
      const next = joinInvitationFromHash();
      if (next === joinEntry.current.token) return;
      joinEntry.current = { token: next, generation: joinEntry.current.generation + 1 };
      setJoinToken(next); setAdmission(undefined); setInvite(undefined); setToken(''); setError('');
    };
    window.addEventListener('hashchange', syncJoinEntry);
    syncJoinEntry();
    return () => window.removeEventListener('hashchange', syncJoinEntry);
  }, []);
  useEffect(() => {
    if (!joinToken || session) return;
    let active = true;
    const generation = joinEntry.current.generation;
    const current = () => active && joinEntry.current.token === joinToken && joinEntry.current.generation === generation;
    void api('/account-invitations/preview', { token: joinToken }).then(value => { if (current()) { setAdmission(value); setToken(joinToken); } }).catch(e => current() && setError(e.message));
    return () => { active = false; };
  }, [joinToken, session?.user.id]);
  useEffect(() => {
    if (!session) return;
    const openPublicEntry = () => {
      if (isAgentEntry(window.location.pathname)) { resolvingAgentEntry.current = navigationPage.current !== 'agent'; navigate({ type: 'visit', view: { page: 'agent' } }); return; }
      const id = connectionFromHash(window.location.hash);
      if (id) navigate({ type: 'visit', view: { page: 'connections', connectionId: id } });
      const person = profileFromHash(window.location.hash);
      if (person) navigate({ type: 'visit', view: { page: 'friends', profileId: person } });
    };
    openPublicEntry();
    window.addEventListener('hashchange', openPublicEntry);
    window.addEventListener('popstate', openPublicEntry);
    return () => { window.removeEventListener('hashchange', openPublicEntry); window.removeEventListener('popstate', openPublicEntry); };
  }, [session?.user.id]);
  useEffect(() => {
    if (!session) return;
    if (resolvingAgentEntry.current && navigation.current.page !== 'agent') return;
    resolvingAgentEntry.current = false;
    const hash = navigation.current.page === 'connections' ? connectionHash(navigation.current.connectionId) : navigation.current.page === 'friends' || navigation.current.page === 'messages' ? profileHash(navigation.current.profileId) : '';
    const agentEntry = navigation.current.page === 'agent';
    const pathname = agentEntry ? '/agent' : isAgentEntry(window.location.pathname) ? '/' : window.location.pathname;
    // OAuth request IDs survive sign-in on /agent, but are not carried into workspaces.
    const query = new URLSearchParams(window.location.search);
    if (!agentEntry) query.delete('oauth_request');
    const url = pathname + (query.size ? `?${query.toString()}` : '') + hash;
    if (window.location.pathname + window.location.search + window.location.hash !== url) window.history.replaceState(null, '', url);
  }, [navigation.current, session?.user.id]);
  async function submit(event: React.FormEvent) {
    event.preventDefault(); setError("");
    try {
      let result;
      if (admission) result = await api('/account-invitations/accept', { token: joinToken, username, password });
      else if (invite) result = await api("/invitations/accept", { token, username, password });
      else if (needed) result = await api("/bootstrap", { token, username, password });
      else result = await api("/login", { username, password });
      setCsrf(result.csrf);
      setSession({ user: result.user, csrf: result.csrf });
      setNeeded(false);
      setInvite(undefined);
      clearJoinEntry();
    } catch (e: any) { setError(e.message); }
  }
  async function previewInvite() {
    try { setInvite(await api("/invitations/preview", { token })); setError(""); }
    catch (e: any) { setError(e.message); }
  }
  function openNameDialog() {
    setNameDraft({ ...DEFAULT_WORKSPACE_NAMES, ...session.user.workspaceNames });
    setNameError("");
    setNameDialog(true);
  }
  async function saveWorkspaceNames(event: React.FormEvent) {
    event.preventDefault();
    setNameSaving(true);
    setNameError("");
    try {
      const result = await api<{ user: any }>("/account/workspace-names", nameDraft);
      setSession((current: any) => ({ ...current, user: result.user }));
      setNameDialog(false);
    } catch (e: any) {
      setNameError(e.message);
    } finally {
      setNameSaving(false);
    }
  }
  function openSocialWork(projectId: string, taskId?: string, versionId?: string) {
    setNavigationError('');
    void api<{ id: string; visibility: string }[]>('/projects').then(projects => {
      const project = projects.find(item => item.id === projectId);
      if (!project) throw Error('当前无权打开这个项目。请先接受项目邀请，或联系项目负责人。');
      const next = project.visibility === 'private' ? 'personal' : 'shared';
      lastProjects.current = { ...lastProjects.current, userId: session.user.id, [next]: projectId };
      setExternalWorkTarget({ projectId, taskId, versionId, serial: Date.now() });
      visit({ page: next });
    }).catch(e => setNavigationError(e.message));
  }
  if (loading) return <div className="login-shell">正在检查本地会话…</div>;
  if (!session) return <main className="login-shell"><form className="login-card" onSubmit={submit}>
    <ThemePicker userId={undefined} />
    <p className="eyebrow">同舟 · 聊天与共同工作</p><h1>{admission ? '受邀加入同舟' : invite ? "加入共享项目" : needed ? "建立你的账号" : "欢迎回来"}</h1>
    {admission && <p className="muted">你的加入资格已经从邀请链接带入。设定自己的用户名和密码，就能与朋友聊天；加入项目时会另行邀请。</p>}
    {!admission && <p className="muted">{invite ? `${invite.projectName} · 加入后可查看该项目全部已发布历史、任务和成果。` : needed ? "这是首次建号：凭证在启动窗口，只需使用一次。以后用自己设定的用户名和密码登录；已有个人成果会归属这个账号。" : "使用你已建立的用户名和密码登录。"}</p>}
    {(needed || invite) && !admission && <label>一次性凭证<input value={token} onChange={(e) => setToken(e.target.value)} autoComplete="off" required /></label>}
    <label>用户名{(needed || invite || admission) && <span className="muted"> · 2–32 位中文、英文、数字、_ 或 -</span>}<input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" required /></label>
    <label>密码{(needed || invite || admission) && <span className="muted"> · 至少 6 位</span>}<input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete={invite || needed || admission ? "new-password" : "current-password"} required /></label>
    {(needed || invite) && <p className="muted">6 位只是最低要求，建议使用 12 位以上，避免学号、生日或常用密码。</p>}
    {error && <p className="alert" role="alert">{error}</p>}
    <button className="primary" type="submit">{admission ? '创建账号并加入同舟' : invite ? "确认加入" : needed ? "创建账号" : "登录"}</button>
    {!needed && !invite && !admission && <div className="invite-entry"><p>收到项目邀请？填入凭证后先查看共享范围。</p><input value={token} onChange={(e) => setToken(e.target.value)} placeholder="邀请凭证" /><button type="button" onClick={previewInvite}>预览邀请</button></div>}
    {admission && <button type="button" onClick={() => { clearJoinEntry(); setError(''); }}>已有账号，返回登录</button>}
    {invite && <button type="button" onClick={() => setInvite(undefined)}>返回登录</button>}
  </form></main>;
  const names: WorkspaceNames = { ...DEFAULT_WORKSPACE_NAMES, ...session.user.workspaceNames };
  const currentAttention = attention?.actorId === session.user.id ? attention : undefined;
  const attentionUnread = currentAttention?.status === 'ready' ? currentAttention.unread ?? 0 : 0;
  const attentionUncertain = currentAttention?.status === 'failed' || currentAttention?.status === 'offline';
  const attentionExplanation = currentAttention?.status === 'offline'
    ? '消息连接暂时中断，恢复后会更新。'
    : '暂未更新消息提醒，请点击刷新。';
  const previous = navigation.past.at(-1);
  const previousName = previous?.page === "personal" ? names.personal : previous?.page === "shared" ? names.shared : previous?.page === "legacy" ? "Todo 经典任务" : "上一个界面";
  return <WorkspaceShell userId={session.user.id} page={mode} navigation={<nav className="shell-navigation" aria-label="工作区导航">
      <button type="button" className="navigation-back" aria-label="返回上一个界面" title={previous?`返回${previousName}`:'当前没有上一个界面'} disabled={!previous} onClick={()=>navigate({type:'back'})}><ArrowLeft size={15}/>返回</button>
      <button type="button" aria-label="消息" aria-describedby={attentionUnread > 0 || attentionUncertain ? 'social-attention-description' : undefined} aria-current={mode === 'messages' ? 'page' : undefined} onClick={() => visit({ page: 'messages' })}>消息
          {attentionUnread > 0 && <span id="social-attention-description" className="social-navigation-unread" aria-label={`${attentionUnread}条未静音消息未读`}>{attentionUnread > 99 ? '99+' : attentionUnread}</span>}
          {currentAttention?.status === 'pending' && <span className="social-navigation-pending" aria-label="消息提醒待更新" title="正在更新消息提醒">…</span>}
          {attentionUncertain && <span id="social-attention-description" className="social-navigation-uncertain" aria-label="消息提醒待核实" title={attentionExplanation}>待核实</span>}
        </button><button type="button" aria-current={mode==='friends'?'page':undefined} onClick={()=>visit({page:'friends'})}>好友</button>
      <button type="button" aria-current={mode==='personal'?'page':undefined} onClick={()=>visit({page:'personal'})}><Folder size={16}/>{names.personal}</button>
      <button type="button" aria-current={mode==='shared'?'page':undefined} onClick={()=>visit({page:'shared'})}><Layers size={16}/>{names.shared}</button>
      <button type="button" aria-current={['connections','agent'].includes(mode)?'page':undefined} onClick={()=>visit({page:'connections'})}><Link2 size={16}/>我的 AI</button>
      {attentionUncertain&&<button type="button" aria-label="刷新消息提醒" title={attentionExplanation} onClick={()=>attentionController.current?.retry()}><RefreshCw size={14}/>刷新消息提醒</button>}
    </nav>} footer={<details className="shell-settings"><summary><Settings2 size={16}/><span>{session.user.username}</span><span>设置与外观</span></summary><div><ThemePicker userId={session.user.id}/><button type="button" onClick={openNameDialog}>入口名称</button><button type="button" onClick={async () => { await api("/logout", {}); attentionController.current?.stop(); setAttention(undefined); clearCollabSessionState(); clearSocialSessionState(); clearJoinEntry(); lastProjects.current = { userId: "", personal: "", shared: "" }; setSession(undefined); navigate({ type: "reset" }); setNameDialog(false); setTogether(undefined); setExternalWorkTarget(undefined); setAccountInvitations(false); window.history.replaceState(null, '', window.location.pathname + window.location.search); }}>退出</button></div></details>}>

    {navigationError && <div className="social-banner error" role="alert"><span>{navigationError}</span><button className="icon-button" aria-label="关闭打开项目提示" onClick={() => setNavigationError('')}><X size={16} /></button></div>}
    {nameDialog && <Modal title="自定义入口名称" close={() => !nameSaving && setNameDialog(false)}>
      <form className="workspace-name-form" onSubmit={saveWorkspaceNames}>
        <p className="muted">只改变你自己看到的入口文字，不影响队友、项目名称或已有成果。</p>
        <label>个人入口
          <input value={nameDraft.personal} maxLength={20} required onChange={(e) => setNameDraft((current) => ({ ...current, personal: e.target.value }))} />
        </label>
        <label>协作入口
          <input value={nameDraft.shared} maxLength={20} required onChange={(e) => setNameDraft((current) => ({ ...current, shared: e.target.value }))} />
        </label>
        {nameError && <p className="alert" role="alert">{nameError}</p>}
        <div className="workspace-name-actions">
          <button type="button" onClick={() => setNameDraft({ ...DEFAULT_WORKSPACE_NAMES })}>填入默认名称</button>
          <button type="button" onClick={() => setNameDialog(false)} disabled={nameSaving}>取消</button>
          <button className="primary" type="submit" disabled={nameSaving}>{nameSaving ? "保存中…" : "保存名称"}</button>
        </div>
      </form>
    </Modal>}
    <Activity mode={['connections','messages','friends','agent'].includes(mode) ? "hidden" : "visible"}>
      {navigation.workspace === "legacy" ? <><button className="legacy-back" onClick={() => visit({ page: "personal" })}>← 返回独思间</button><App /></> : <CollabApp active={!['connections','messages','friends','agent'].includes(mode)} key={`${session.user.id}:${workspaceMode}`} user={session.user} workspaceMode={workspaceMode}
        externalOpen={externalWorkTarget}
        initialProjectId={lastProjects.current.userId === session.user.id ? lastProjects.current[workspaceMode] : ""}
        onProjectChange={id => { lastProjects.current = { ...lastProjects.current, userId: session.user.id, [workspaceMode]: id }; }}
        onMoveProject={(id, next) => { lastProjects.current = { ...lastProjects.current, userId: session.user.id, [next]: id, [workspaceMode]: "" }; visit({ page: next }); }}
        onOpenConnections={connectionId => visit({ page: "connections", connectionId })} onOpenLegacyTodo={() => visit({ page: "legacy" })} />}
    </Activity>
    {navigation.current.page === "connections" && <ConnectionsPage selection={navigation.current.connectionId ?? ""}
      onSelect={(id, replace) => navigate({ type: "connection", id, replace })} onOpenGateway={() => visit({ page: 'agent' })} />}
    {mode === 'agent' && <AgentGateway key={session.user.id} onNative={() => visit({ page: 'connections', connectionId: 'product:add' })} onOpenTask={openSocialWork} />}
    <Activity mode={mode === 'messages' || mode === 'friends' ? 'visible' : 'hidden'}>
      <SocialApp active={mode==='messages'||mode==='friends'} key={session.user.id} user={session.user} page={mode === 'friends' ? 'friends' : 'messages'}
        profileId={navigation.current.page === 'friends' || navigation.current.page === 'messages' ? navigation.current.profileId : undefined}
        onOpenMessages={() => visit({ page: 'messages' })} onTogetherWork={setTogether} onOpenProject={openSocialWork}
        accountInvitationEntry={session.user.id === 'local-owner' ? <button className="social-create-group" onClick={() => setAccountInvitations(true)}>邀请朋友建号</button> : undefined}
        workInbox={<ProjectInvitationInbox onOpenProject={openSocialWork} />}
        workCardChooser={(conversationId, onClose) => <WorkCardChooser conversationId={conversationId} onClose={onClose} />} />
    </Activity>
    {together && <SocialWorkDialog context={together} onClose={() => setTogether(undefined)} onOpenProject={openSocialWork} />}
    {accountInvitations && <AccountInvitationPanel onClose={() => setAccountInvitations(false)} />}
  </WorkspaceShell>;
}
createRoot(document.getElementById("root")!).render(<Root />);
