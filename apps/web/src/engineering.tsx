import { useEffect, useMemo, useRef, useState } from "react";
import { BookOpen, GitBranch, History, ShieldCheck } from "lucide-react";
import { api } from "./main.js";
import type {
  AgentConnection,
  ContextSections,
  User,
} from "../../../packages/contracts/src/index.js";

const empty: ContextSections = {
  goal: "",
  constraints: "",
  decisions: "",
  openQuestions: "",
  workingAgreement: "",
};
const labels: Record<keyof ContextSections, string> = {
  goal: "项目目标",
  constraints: "约束",
  decisions: "已确认决定与理由",
  openQuestions: "未解决问题与风险",
  workingAgreement: "工作约定与受控任务说明",
};
export function EngineeringPanel({
  projectId,
  user,
  overview,
  onRefresh,
  onChooseTask,
}: {
  projectId: string;
  user: User;
  overview: any;
  onRefresh: () => Promise<void>;
  onChooseTask: (id: string) => void;
}) {
  const [sections, setSections] = useState<ContextSections>(empty);
  const [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [busy, setBusy] = useState(false);
  const [baseVersion, setBaseVersion] = useState(""),
    [completed, setCompleted] = useState(""),
    [reasons, setReasons] = useState(""),
    [todos, setTodos] = useState(""),
    [request, setRequest] = useState("");
  const [connections, setConnections] = useState<AgentConnection[]>([]),
    [developer, setDeveloper] = useState(""),
    [reviewer, setReviewer] = useState("");
  const [experimentConnection, setExperimentConnection] = useState(""),
    [experimentModel, setExperimentModel] = useState(""),
    [experimentEffort, setExperimentEffort] = useState<import("../../../packages/contracts/src/index.js").ReasoningEffort | undefined>(),
    [experimentTitle, setExperimentTitle] = useState("续接实验");
  const proposalKey = useRef(crypto.randomUUID()),
    handoffKey = useRef(crypto.randomUUID());
  const experimentKey = useRef(crypto.randomUUID());
  const owner = overview?.project?.ownerId === user.id;
  const versions = useMemo(
    () =>
      (overview?.tasks ?? []).flatMap((item: any) =>
        item.versions.map((v: any) => ({
          ...v,
          title: item.task.title,
          kind: item.task.kind,
        })),
      ),
    [overview],
  );
  useEffect(() => {
    const current = overview?.currentContext;
    if (current) setSections(current.sections);
    void api<AgentConnection[]>(`/connections?projectId=${projectId}`)
      .then((items) => {
        setConnections(items);
        setDeveloper((v) => v || items[0]?.id || "");
        setReviewer((v) => v || items[1]?.id || items[0]?.id || "");
        const own = items.find((item) => item.ownerId === user.id);
        setExperimentConnection((v) => v || own?.id || "");
        setExperimentModel(
          (v) => v || own?.defaultModel || own?.models?.[0]?.id || "",
        );
      })
      .catch((e) => setError(e.message));
  }, [projectId, overview?.currentContext?.id]);
  async function action(fn: () => Promise<any>, success: string) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await fn();
      setNotice(success);
      await onRefresh();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="engineering-panel">
      <div className="engineering-hero">
        <div>
          <p className="eyebrow">工程工作区</p>
          <h2>让任务知道项目走到哪里</h2>
          <p>
            聊天不会自动成为指令。只有负责人发布的正式上下文，或你主动创建的固定交接包，才会进入后续任务。
          </p>
        </div>
        <div className="context-badge">
          <ShieldCheck size={20} />
          <span>当前正式上下文</span>
          <strong>
            {overview?.currentContext
              ? `v${overview.currentContext.revision}`
              : "尚未建立"}
          </strong>
        </div>
      </div>
      {error && (
        <p role="alert" className="alert">
          {error}
        </p>
      )}
      {notice && <p className="notice">{notice}</p>}
      <div className="engineering-grid">
        <section className="collab-card context-card">
          <div className="section-heading">
            <BookOpen size={18} />
            <div>
              <h3>正式工程上下文</h3>
              <small>项目 ID：{projectId}</small>
            </div>
          </div>
          {(Object.keys(labels) as (keyof ContextSections)[]).map((key) => (
            <label key={key}>
              {labels[key]}
              <textarea
                value={sections[key]}
                maxLength={8000}
                onChange={(e) =>
                  setSections({ ...sections, [key]: e.target.value })
                }
              />
            </label>
          ))}
          <button
            className="primary"
            disabled={busy}
            onClick={() =>
              void action(
                async () => {
                  await api(`/projects/${projectId}/context-proposals`, {
                    requestId: proposalKey.current,
                    baseVersionId: overview?.currentContext?.id ?? null,
                    sections,
                    sourceIds: [],
                    messageIds: [],
                  });
                  proposalKey.current = crypto.randomUUID();
                },
                owner
                  ? "提议已保存；请在下方确认发布。"
                  : "提议已交给项目负责人，不会自动生效。",
              )
            }
          >
            提交上下文提议
          </button>
        </section>
        <section className="collab-card">
          <div className="section-heading">
            <History size={18} />
            <div>
              <h3>提议与版本</h3>
              <small>并发发布会被拒绝，旧版本不会被改写</small>
            </div>
          </div>
          {(overview?.proposals ?? [])
            .filter((p: any) => p.state === "pending")
            .map((p: any) => (
              <article className="proposal-row" key={p.id}>
                <strong>
                  {p.authorId === user.id ? "我的提议" : "成员提议"}
                </strong>
                <small>{new Date(p.createdAt).toLocaleString()}</small>
                {owner && (
                  <div className="tool-actions">
                    <button
                      onClick={() =>
                        void action(
                          () =>
                            api(`/context-proposals/${p.id}/review`, {
                              action: "publish",
                              note: "负责人确认",
                            }),
                          "已发布为新的正式上下文。",
                        )
                      }
                    >
                      确认发布
                    </button>
                    <button
                      onClick={() =>
                        void action(
                          () =>
                            api(`/context-proposals/${p.id}/review`, {
                              action: "return",
                              note: "请补充后重提",
                            }),
                          "已退回提议。",
                        )
                      }
                    >
                      退回
                    </button>
                    <button
                      onClick={() =>
                        void action(
                          () =>
                            api(`/context-proposals/${p.id}/review`, {
                              action: "reject",
                              note: "本次不采用",
                            }),
                          "已拒绝提议。",
                        )
                      }
                    >
                      拒绝
                    </button>
                  </div>
                )}
              </article>
            ))}
          {!(overview?.proposals ?? []).some(
            (p: any) => p.state === "pending",
          ) && <p className="muted">没有待处理提议。</p>}
          {(overview?.contextVersions ?? []).map((v: any) => (
            <details key={v.id}>
              <summary>
                v{v.revision} · {v.usable ? "可用于新任务" : "已停用"} ·{" "}
                {v.hash.slice(0, 12)}
              </summary>
              <pre>
                {Object.entries(v.sections)
                  .map(
                    ([k, value]) =>
                      `${labels[k as keyof ContextSections]}：${value}`,
                  )
                  .join("\n\n")}
              </pre>
              {owner && v.usable && (
                <button
                  onClick={() =>
                    void action(
                      () =>
                        api(`/context-versions/${v.id}/retire`, {
                          reason: "负责人停止后续使用",
                        }),
                      "已停止该版本用于新的或待确认请求。",
                    )
                  }
                >
                  停止后续使用
                </button>
              )}
            </details>
          ))}
        </section>
        <section className="collab-card handoff-card">
          <div className="section-heading">
            <GitBranch size={18} />
            <div>
              <h3>从固定成果继续</h3>
              <small>复制到新任务，不覆盖原任务</small>
            </div>
          </div>
          <label>
            来源成果
            <select
              value={baseVersion}
              onChange={(e) => setBaseVersion(e.target.value)}
            >
              <option value="">选择完整固定版本</option>
              {versions
                .filter((v: any) => !v.partial)
                .map((v: any) => (
                  <option key={v.id} value={v.id}>
                    {v.title} · {v.id.slice(0, 8)}
                  </option>
                ))}
            </select>
          </label>
          <label>
            已经完成
            <textarea
              value={completed}
              onChange={(e) => setCompleted(e.target.value)}
              maxLength={4000}
            />
          </label>
          <label>
            关键理由
            <textarea
              value={reasons}
              onChange={(e) => setReasons(e.target.value)}
              maxLength={4000}
            />
          </label>
          <label>
            还要处理
            <textarea
              value={todos}
              onChange={(e) => setTodos(e.target.value)}
              maxLength={4000}
            />
          </label>
          <label>
            下一步要求
            <textarea
              value={request}
              onChange={(e) => setRequest(e.target.value)}
              maxLength={16000}
            />
          </label>
          <div className="comparison-columns">
            <label>
              开发入口
              <select
                value={developer}
                onChange={(e) => setDeveloper(e.target.value)}
              >
                {connections.map((c) => (
                  <option value={c.id} key={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              审阅入口
              <select
                value={reviewer}
                onChange={(e) => setReviewer(e.target.value)}
              >
                {connections.map((c) => (
                  <option value={c.id} key={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <button
            className="primary"
            disabled={
              !baseVersion || !request.trim() || !developer || !reviewer || busy
            }
            onClick={() =>
              void action(async () => {
                const base = versions.find((v: any) => v.id === baseVersion);
                const dev = connections.find((c) => c.id === developer)!;
                const result = await api<any>(
                  `/projects/${projectId}/continuations`,
                  {
                    requestId: handoffKey.current,
                    baseVersionId: baseVersion,
                    title: `${base?.title ?? "成果"} · 接续`,
                    goal: request,
                    criteria:
                      "基于固定交接包完成要求，并明确验证结果与未完成项。",
                    completed,
                    reasons,
                    todos,
                    request,
                    contextVersionId: overview?.currentContext?.id ?? null,
                    developerConnectionId: developer,
                    reviewerConnectionId: reviewer,
                    model: dev.defaultModel,
                  },
                );
                handoffKey.current = crypto.randomUUID();
                onChooseTask(result.task.id);
              }, "已创建新的接续任务，尚未调用 AI。")
            }
          >
            生成交接包并创建新任务
          </button>
        </section>
        <section className="collab-card">
          <h3>项目轨迹</h3>
          <p>
            {overview?.members?.length ?? 0} 位成员 ·{" "}
            {overview?.tasks?.length ?? 0} 个任务 · {versions.length} 个固定成果
          </p>
          {(overview?.tasks ?? []).slice(0, 8).map((item: any) => (
            <button
              className="task-trace"
              key={item.task.id}
              onClick={() => onChooseTask(item.task.id)}
            >
              <span>{item.task.title}</span>
              <small>
                {item.task.adoptedVersionId
                  ? "已有正式成果"
                  : item.unresolved
                    ? "状态待处理"
                    : `${item.versions.length} 个版本`}
              </small>
            </button>
          ))}
          <h3>会话续接实验</h3>
          <p className="muted">
            默认任务仍使用新会话。只有专门实验任务会绑定平台会话；跨 Agent、A/B
            和独立审阅永不续接。
          </p>
          {owner && (
            <div className="session-experiment-form">
              <label>
                我的实验入口
                <select
                  value={experimentConnection}
                  onChange={(e) => {
                    const c = connections.find(
                      (item) => item.id === e.target.value,
                    );
                    setExperimentConnection(e.target.value);
                    setExperimentModel(
                      c?.defaultModel || c?.models?.[0]?.id || "",
                    );
                    setExperimentEffort(undefined);
                  }}
                >
                  <option value="">选择连接</option>
                  {connections
                    .filter((c) => c.ownerId === user.id)
                    .map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                </select>
              </label>
              <label>
                模型
                <select
                  value={experimentModel}
                  onChange={(e) => { setExperimentModel(e.target.value); setExperimentEffort(undefined); }}
                >
                  {(
                    connections.find((c) => c.id === experimentConnection)
                      ?.models ?? []
                  ).map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                思考强度
                <select value={experimentEffort ?? ""}
                  disabled={!connections.find((c) => c.id === experimentConnection)?.models?.find((m) => m.id === experimentModel)?.supportedReasoningEfforts?.length}
                  onChange={(e) => setExperimentEffort((e.target.value || undefined) as typeof experimentEffort)}>
                  <option value="">运行时默认</option>
                  {connections.find((c) => c.id === experimentConnection)?.models?.find((m) => m.id === experimentModel)?.supportedReasoningEfforts?.map((effort) => <option key={effort} value={effort}>{effort}</option>)}
                </select>
              </label>
              <label>
                实验任务名
                <input
                  value={experimentTitle}
                  onChange={(e) => setExperimentTitle(e.target.value)}
                  maxLength={120}
                />
              </label>
              <button
                disabled={!experimentConnection || !experimentModel || busy}
                onClick={() =>
                  void action(async () => {
                    const c = connections.find(
                      (item) => item.id === experimentConnection,
                    )!;
                    const result = await api<any>(
                      `/projects/${projectId}/session-experiments`,
                      {
                        requestId: experimentKey.current,
                        agent: c.agent,
                        connectionId: c.id,
                        model: experimentModel,
                        effort: experimentEffort,
                        title: experimentTitle,
                        goal: "先生成一段简短文稿，第二轮基于上一成果修订，以验证平台专用会话续接。",
                        criteria:
                          "两轮都生成固定版本；第二轮明确基于第一轮；平台记录真实会话续接证据。",
                        kind: "document",
                        contextVersionId: overview?.currentContext?.id ?? null,
                      },
                    );
                    experimentKey.current = crypto.randomUUID();
                    onChooseTask(result.task.id);
                  }, "已创建隔离实验任务，尚未调用 AI。")
                }
              >
                创建隔离实验任务
              </button>
            </div>
          )}
          {(overview?.sessionReports ?? []).map((r: any) => (
            <article key={r.id} className="proposal-row">
              <strong>
                {r.agent} · {r.stage === "restart" ? "跨进程续接" : "首轮绑定"}{" "}
                · {r.status}
              </strong>
              <p>{r.detail}</p>
            </article>
          ))}
        </section>
      </div>
    </section>
  );
}
