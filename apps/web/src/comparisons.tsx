import { useEffect, useRef, useState } from "react";
import { api } from "./main.js";
import { ConnectionChoice } from "./connections.js";
import { ConfirmRequestDialog } from "./confirm-request.js";
import type {
  AgentConnection,
  CodeVersion,
  ExecutionRequest,
  TaskDetail,
  User,
  ImportedSnapshot,
} from "../../../packages/contracts/src/index.js";
type Choice = { connectionId: string; model: string; effort?: import("../../../packages/contracts/src/index.js").ReasoningEffort };
const blank: Choice = { connectionId: "", model: "" };
export function ComparisonsPanel({
  projectId,
  user,
  sourceIds,
  messageIds,
  currentContextId,
  simulated,
  importedSnapshot,
  fileScope,
}: {
  projectId: string;
  user: User;
  sourceIds: string[];
  messageIds: string[];
  currentContextId?: string;
  simulated: boolean;
  importedSnapshot?: ImportedSnapshot;
  fileScope: string[];
}) {
  const [connections, setConnections] = useState<AgentConnection[]>([]),
    [list, setList] = useState<any[]>([]),
    [detail, setDetail] = useState<any>();
  const [selected, setSelected] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const [exportDownload, setExportDownload] = useState("");
  const [creating, setCreating] = useState(false),
    [kind, setKind] = useState("document"),
    [title, setTitle] = useState(""),
    [goal, setGoal] = useState(""),
    [criteria, setCriteria] = useState("");
  const [a, setA] = useState<Choice>(blank),
    [b, setB] = useState<Choice>(blank),
    [baseline, setBaseline] = useState(""),
    [baselines, setBaselines] = useState<any[]>([]);
  const [useSkill, setUseSkill] = useState(true),
    [useContext, setUseContext] = useState(true),
    [tab, setTab] = useState("both"),
    [va, setVa] = useState(""),
    [vb, setVb] = useState("");
  const [diff, setDiff] = useState(""),
    [text, setText] = useState(""),
    [reason, setReason] = useState("");
  const [integrationChoice, setIntegrationChoice] = useState<Choice>(blank),
    [integrationBase, setIntegrationBase] = useState(""),
    [instructions, setInstructions] = useState(""),
    [commentIds, setCommentIds] = useState<string[]>([]);
  const active = useRef(selected);
  const createKey = useRef(crypto.randomUUID());
  const commentKey = useRef(crypto.randomUUID());
  const integrationKey = useRef(crypto.randomUUID());
  active.current = selected;
  async function refresh() {
    const [cs, ls] = await Promise.all([
      api<AgentConnection[]>(`/connections?projectId=${projectId}`),
      api<any[]>(`/projects/${projectId}/comparisons`),
    ]);
    setConnections(cs);
    setList(ls);
    if (selected) {
      const d = await api(`/comparisons/${selected}`);
      if (active.current === selected) setDetail(d);
    }
  }
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const [cs, ls] = await Promise.all([
          api<AgentConnection[]>(`/connections?projectId=${projectId}`),
          api<any[]>(`/projects/${projectId}/comparisons`),
        ]);
        const d = selected ? await api(`/comparisons/${selected}`) : undefined;
        if (alive) {
          setConnections(cs);
          setList(ls);
          setDetail(d);
        }
      } catch (e: any) {
        if (alive) setError(e.message);
      }
    };
    void load();
    const timer = setInterval(load, 2500);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [projectId, selected]);
  useEffect(() => { setExportDownload(""); }, [projectId, selected]);
  async function action(fn: () => Promise<any>) {
    setBusy(true);
    setError("");
    try {
      const result = await fn();
      await refresh();
      return result;
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  async function openCreate() {
    if (importedSnapshot) setKind("code");
    setCreating(true);
    await action(async () => {
      const home = await api<any>("/home");
      const ds = await Promise.all(
        home.tasks
          .filter((t: any) => t.projectId === projectId)
          .map((t: any) => api<TaskDetail>(`/tasks/${t.id}`)),
      );
      setBaselines(
        ds.flatMap((d: TaskDetail) =>
          d.versions
            .filter((v) => !v.partial)
            .map((v) => ({ ...v, kind: d.task.kind, title: d.task.title, importSnapshotId: d.task.importSnapshotId, fileScope: d.task.fileScope })),
        ),
      );
    });
  }
  const tasks: TaskDetail[] = detail?.tasks ?? [];
  const ca = tasks[0]?.versions.find((v) => v.id === va),
    cb = tasks[1]?.versions.find((v) => v.id === vb);
  async function adopt(v: CodeVersion) {
    await action(() =>
      api(`/comparisons/${selected}/adopt`, {
        versionId: v.id,
        expectedRevision: detail.comparison.adoptionRevision,
        reason,
      }),
    );
  }
  return (
    <section className="comparison-panel">
      <div className="tool-actions">
        <button onClick={() => void openCreate()}>创建双方案对比</button>
        <span>{importedSnapshot ? "导入工程" : "文稿 / Todo 示例"} · A/B 逐次确认</span>
      </div>
      {error && (
        <p role="alert" className="tool-notice">
          {error}
        </p>
      )}
      {!connections.length && (
        <p>
          本项目还没有获授权的连接，请 AI 所有者在“我的
          AI”中检查连接并授权本项目。
        </p>
      )}
      {creating && (
        <form
          className="tool-card"
          onSubmit={(e) => {
            e.preventDefault();
            void action(async () => {
              const c = await api<any>(`/projects/${projectId}/comparisons`, {
                requestId: createKey.current,
                title,
                goal,
                criteria,
                kind,
                ...(importedSnapshot ? { fileScope } : {}),
                a,
                b,
                sourceIds,
                messageIds,
                useSkill,
                contextVersionId:
                  useContext && currentContextId ? currentContextId : null,
                ...(baseline ? { baselineVersionId: baseline } : {}),
              });
              setSelected(c.id);
              setCreating(false);
              createKey.current = crypto.randomUUID();
              setVa("");
              setVb("");
            });
          }}
        >
          <h2>同一任务，两份独立方案</h2>
          <label>
            任务类型
            <select
              aria-label="对比任务类型"
              value={kind}
              onChange={(e) => {
                setKind(e.target.value);
                setBaseline("");
              }}
            >
              {!importedSnapshot && <option value="document">Markdown 文稿</option>}
              <option value="code">{importedSnapshot ? "导入工程" : "Todo 代码示例"}</option>
            </select>
          </label>
          <label>
            对比标题
            <input
              required
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              maxLength={100}
            />
          </label>
          <label>
            共同目标
            <textarea
              required
              value={goal}
              onChange={(e) => setGoal(e.target.value)}
              maxLength={8000}
            />
          </label>
          <label>
            共同完成标准
            <textarea
              required
              value={criteria}
              onChange={(e) => setCriteria(e.target.value)}
              maxLength={4000}
            />
          </label>
          <label>
            公共起点
            <select
              value={baseline}
              onChange={(e) => setBaseline(e.target.value)}
            >
              <option value="">
                {importedSnapshot ? "导入来源快照" : kind === "code" ? "原始 Todo 示例" : "空白文稿"}
              </option>
              {baselines
                .filter((v) => v.kind === kind && (importedSnapshot ? v.importSnapshotId === importedSnapshot.id && JSON.stringify(v.fileScope) === JSON.stringify(fileScope) : !v.importSnapshotId))
                .map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.title} · {v.id.slice(0, 8)}
                  </option>
                ))}
            </select>
          </label>
          <p>
            固定当前已选 {sourceIds.length} 份资料、{messageIds.length}{" "}
            条消息。以后修改资料需新建对比。
          </p>
          {importedSnapshot && <p>共同工程起点 {importedSnapshot.rootHash.slice(0, 12)} · 两支只接触相同的 {fileScope.length} 个选定文本文件。静态资源不会被 AI 修改。</p>}
          <label className="check-line">
            <input
              type="checkbox"
              checked={useContext}
              disabled={!currentContextId}
              onChange={(e) => setUseContext(e.target.checked)}
            />
            两份方案使用同一正式工程上下文
            {currentContextId ? "" : "（尚未建立）"}
          </label>
          <label className="check-line">
            <input
              type="checkbox"
              checked={useSkill}
              onChange={(e) => setUseSkill(e.target.checked)}
            />
            共同使用受控任务说明
          </label>
          <div className="comparison-columns">
            <ConnectionChoice
              connections={connections}
              label="A"
              value={a}
              onChange={setA}
            />
            <ConnectionChoice
              connections={connections}
              label="B"
              value={b}
              onChange={setB}
            />
          </div>
          {a.connectionId &&
            a.connectionId === b.connectionId &&
            a.model === b.model && <p>两份方案使用相同连接和模型。</p>}
          <div className="tool-actions">
            <button disabled={busy || !a.model || !b.model || Boolean(importedSnapshot && !fileScope.length)}>
              创建对比，不启动 AI
            </button>
            <button type="button" onClick={() => setCreating(false)}>
              取消
            </button>
          </div>
        </form>
      )}
      <div className="comparison-tabs">
        {list.map((c) => (
          <button
            key={c.id}
            aria-pressed={selected === c.id}
            onClick={() => {
              setSelected(c.id);
              setVa("");
              setVb("");
              setDiff("");
              setCommentIds([]);
              setIntegrationBase("");
            }}
          >
            {c.title}
          </button>
        ))}
      </div>
      {detail && (
        <>
          <p>
            共同输入：{detail.comparison.inputHash.slice(0, 16)} ·{" "}
            {detail.comparison.kind === "code" ? "Todo 代码" : "文稿"} ·
            同一订阅顺序执行
          </p>
          <div className="comparison-tabs">
            {[
              ["a", "A 方案"],
              ["b", "B 方案"],
              ["both", "并排对比"],
              ["discussion", "讨论记录"],
            ].map(([id, label]) => (
              <button
                key={id}
                aria-pressed={tab === id}
                onClick={() => setTab(id)}
              >
                {label}
              </button>
            ))}
          </div>
          {tab !== "discussion" && (
            <div className={tab === "both" ? "comparison-columns" : ""}>
              {tasks.slice(0, 2).map(
                (t, i) =>
                  (tab === "both" || tab === (i === 0 ? "a" : "b")) && (
                    <Branch
                      key={t.task.id}
                      detail={t}
                      label={i === 0 ? "A" : "B"}
                      connections={connections}
                      user={user}
                      simulated={simulated}
                      canAcknowledge={detail.canAdopt}
                      selectedVersion={i === 0 ? va : vb}
                      onSelect={(v) => {
                        (i === 0 ? setVa : setVb)(v);
                        setDiff("");
                      }}
                      action={action}
                      busy={busy}
                    />
                  ),
              )}
            </div>
          )}
          {tab === "both" && (
            <section className="tool-card">
              <h3>固定版本差异</h3>
              <p>分别选择 A/B 版本后查看差异，不调用模型。</p>
              <div className="tool-actions">
                <button
                  disabled={!ca || !cb || busy}
                  onClick={() =>
                    void action(async () =>
                      setDiff(
                        (
                          await api<any>(
                            `/comparisons/${selected}/diff?a=${va}&b=${vb}`,
                          )
                        ).diff || "两个版本的文件内容相同",
                      ),
                    )
                  }
                >
                  比较选定版本
                </button>
              </div>
              {diff && <pre>{diff}</pre>}
            </section>
          )}
          {tab === "discussion" && (
            <section className="tool-card">
              <h3>对比讨论</h3>
              {detail.comments.map((c: any) => (
                <article key={c.id}>
                  <p>
                    {c.authorId === user.id ? "我" : "成员"} ·{" "}
                    {new Date(c.createdAt).toLocaleString()}
                  </p>
                  <pre>{c.text}</pre>
                  <small>引用：{c.versionIds.join(", ") || "无固定版本"}</small>
                  <label className="check-line">
                    <input
                      type="checkbox"
                      checked={commentIds.includes(c.id)}
                      onChange={(e) =>
                        setCommentIds(
                          e.target.checked
                            ? [...commentIds, c.id]
                            : commentIds.filter((x) => x !== c.id),
                        )
                      }
                    />
                    加入整合请求
                  </label>
                </article>
              ))}
              <textarea
                aria-label="对比评论"
                value={text}
                onChange={(e) => setText(e.target.value)}
                maxLength={8000}
              />
              <div className="tool-actions">
                <button
                  disabled={!text.trim() || busy}
                  onClick={() =>
                    void action(async () => {
                      await api(`/comparisons/${selected}/comments`, {
                        requestId: commentKey.current,
                        text,
                        versionIds: [va, vb].filter(Boolean),
                      });
                      setText("");
                      commentKey.current = crypto.randomUUID();
                    })
                  }
                >
                  发布评论，不调用 AI
                </button>
              </div>
            </section>
          )}
          <section className="tool-card">
            <h3>正式成果</h3>
            <p>当前采纳：{detail.comparison.adoptedVersionId ?? "尚未采纳"}</p>
            <label>
              采纳说明（代码未通过验证时必填）
              <input
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                maxLength={2000}
              />
            </label>
            <div className="tool-actions">
              {[ca, cb].map((v, i) => (
                <button
                  key={i}
                  disabled={!detail.canAdopt || !v || v.partial || busy}
                  onClick={() => v && void adopt(v)}
                >
                  采纳选定 {i === 0 ? "A" : "B"}
                </button>
              ))}
              <button
                disabled={!detail.comparison.adoptedVersionId || busy}
                onClick={() =>
                  void action(async () => {
                    const r = await api<any>(
                      `/comparisons/${selected}/export`,
                      {},
                    );
                    setExportDownload(r.downloadUrl ?? "");
                    setError(r.path ? `已导出新副本：${r.path}` : "已准备完整交付包");
                  })
                }
              >
                导出已采纳成果
              </button>
            </div>
            {exportDownload && <a href={exportDownload} download>下载完整交付包</a>}
            <small>采纳由项目负责人决定。采纳不表示测试通过。</small>
          </section>
          <section className="tool-card">
            <h3>另建整合任务</h3>
            <p>
              先选择 A/B
              固定版本。整合在第三份副本中进行，创建后仍需单独确认启动。
            </p>
            <label>
              整合起点
              <select
                value={integrationBase || va}
                onChange={(e) => setIntegrationBase(e.target.value)}
              >
                <option value="">选择版本</option>
                {[ca, cb].filter(Boolean).map((v) => (
                  <option key={v!.id} value={v!.id}>
                    {v!.id}
                  </option>
                ))}
              </select>
            </label>
            <label>
              希望结合哪些优点
              <textarea
                value={instructions}
                onChange={(e) => setInstructions(e.target.value)}
                maxLength={8000}
              />
            </label>
            <ConnectionChoice
              label="整合"
              connections={connections}
              value={integrationChoice}
              onChange={setIntegrationChoice}
            />
            <div className="tool-actions">
              <button
                disabled={
                  !ca ||
                  !cb ||
                  !instructions.trim() ||
                  !integrationChoice.model ||
                  busy
                }
                onClick={() =>
                  void action(async () => {
                    await api(`/comparisons/${selected}/integrations`, {
                      requestId: integrationKey.current,
                      baselineVersionId: integrationBase || va,
                      referenceVersionIds: [va, vb],
                      commentIds,
                      instructions,
                      connection: integrationChoice,
                    });
                    integrationKey.current = crypto.randomUUID();
                  })
                }
              >
                创建整合任务，不启动 AI
              </button>
            </div>
          </section>
          {tasks.slice(2).map((t) => (
            <section key={t.task.id}>
              <Branch
                detail={t}
                label="整合"
                connections={connections}
                user={user}
                simulated={simulated}
                canAcknowledge={detail.canAdopt}
                selectedVersion=""
                onSelect={() => {}}
                action={action}
                busy={busy}
              />
              <div className="tool-actions">
                {t.versions
                  .filter((v) => !v.partial)
                  .map((v) => (
                    <button
                      key={v.id}
                      disabled={busy || !detail.canAdopt}
                      onClick={() => void adopt(v)}
                    >
                      采纳整合版本 {v.id.slice(0, 8)}
                    </button>
                  ))}
              </div>
            </section>
          ))}
        </>
      )}
    </section>
  );
}
function Branch({
  detail: d,
  label,
  connections,
  user,
  simulated,
  canAcknowledge,
  selectedVersion,
  onSelect,
  action,
  busy,
}: {
  detail: TaskDetail;
  label: string;
  connections: AgentConnection[];
  user: User;
  simulated: boolean;
  canAcknowledge: boolean;
  selectedVersion: string;
  onSelect: (v: string) => void;
  action: (fn: () => Promise<any>) => Promise<any>;
  busy: boolean;
}) {
  const [choice, setChoice] = useState<Choice>({
    connectionId: d.task.developerConnectionId ?? "",
    model: d.task.defaultModel ?? "",
    effort: d.task.defaultEffort,
  });
  const [role, setRole] = useState("develop"),
    [feedback, setFeedback] = useState(""),
    [preview, setPreview] = useState<any>();
  const [requests, setRequests] = useState<ExecutionRequest[]>([]),
    [localVersion, setLocalVersion] = useState("");
  const [confirmRequestId, setConfirmRequestId] = useState("");
  const confirmRequest = requests.find((request) => request.id === confirmRequestId && request.ownerId === user.id);
  const versionId = selectedVersion || localVersion;
  const version = d.versions.find((v) => v.id === versionId);
  const inputSignature = useRef("");
  inputSignature.current = JSON.stringify([
    d.task.id,
    choice,
    role,
    versionId,
    feedback,
  ]);
  useEffect(() => {
    setPreview(undefined);
  }, [choice.connectionId, choice.model, role, versionId, feedback]);
  useEffect(() => {
    let alive = true;
    const load = () =>
      api<ExecutionRequest[]>(`/projects/${d.task.projectId}/requests`)
        .then((r) => {
          if (alive) setRequests(r.filter((x) => x.taskId === d.task.id));
        })
        .catch(() => {});
    void load();
    const t = setInterval(load, 2500);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [d.task.id]);
  const data = () => ({
    requestId: crypto.randomUUID(),
    role,
    connectionId: choice.connectionId,
    model: choice.model,
    effort: choice.effort,
    ...(role !== "develop" ? { versionId } : {}),
    feedback: role === "develop" ? "" : feedback,
    allowTests: d.task.kind === "code" && !d.task.importSnapshotId,
    useSkill: false,
  });
  return (
    <section className="tool-card">
      <h2>{label} 方案</h2>
      <ConnectionChoice
        label={label + "请求"}
        connections={connections}
        value={choice}
        onChange={setChoice}
      />
      <label>
        固定版本
        <select
          aria-label={`${label}固定版本`}
          value={versionId}
          onChange={(e) => {
            setLocalVersion(e.target.value);
            onSelect(e.target.value);
          }}
        >
          <option value="">选择版本</option>
          {d.versions.map((v, i) => (
            <option key={v.id} value={v.id}>
              版本 {i + 1} · {v.partial ? "不完整" : "完整"} ·{" "}
              {v.id.slice(0, 8)}
            </option>
          ))}
        </select>
      </label>
      {version && (
        <>
          <p>
            校验：{version.hash.slice(0, 16)} ·{" "}
            {d.task.kind === "code"
              ? `测试 ${version.test.status} / 退出码 ${version.test.exitCode}`
              : "文稿文件核验，不运行代码测试"}
          </p>
          {version.files.map((f) => (
            <details key={f.path} open={d.task.kind === "document"}>
              <summary>{f.path}</summary>
              <pre>{f.content}</pre>
            </details>
          ))}
          <details>
            <summary>相对公共起点的总变化</summary>
            <pre>{version.baselineDiff || "与公共起点内容相同"}</pre>
          </details>
          <details>
            <summary>本次修改与测试证据</summary>
            <pre>{version.diff.trim() || "相对本次执行的起点没有修改"}</pre>
            <pre>{JSON.stringify(version.test, null, 2)}</pre>
          </details>
        </>
      )}
      <label>
        执行步骤
        <select
          aria-label={`${label}执行步骤`}
          value={role}
          onChange={(e) => setRole(e.target.value)}
        >
          <option value="develop">开发 / 撰写</option>
          <option value="review">审阅选定版本</option>
          <option value="revise">修订选定版本</option>
        </select>
      </label>
      <label>
        本次补充意见
        <textarea
          aria-label={`${label}补充意见`}
          disabled={role === "develop"}
          placeholder={
            role === "develop"
              ? "首轮使用固定输入；新增要求请新建对比，已有成果请修订"
              : "填写审阅或修订意见"
          }
          value={role === "develop" ? "" : feedback}
          onChange={(e) => setFeedback(e.target.value)}
          maxLength={8000}
        />
      </label>
      <div className="tool-actions">
        <button
          disabled={busy || !choice.model || (role !== "develop" && !versionId)}
          onClick={() =>
            void action(async () => {
              const signature = inputSignature.current;
              const input = data();
              const p = await api(`/tasks/${d.task.id}/preview`, input);
              if (signature === inputSignature.current)
                setPreview({ input, p });
            })
          }
        >
          预览实际发送内容
        </button>
      </div>
      {preview && (
        <section>
          <pre>{preview.p.input}</pre>
          <p>
            接收：{preview.p.agent} · {preview.p.model}
            。共享额度，人工逐次启动。
          </p>
          <div className="tool-actions">
            <button
              disabled={busy}
              onClick={() =>
                void action(async () => {
                  const r = await api<any>(
                    `/tasks/${d.task.id}/requests`,
                    preview.input,
                  );
                  setRequests((old) => [
                    ...old.filter((x) => x.id !== r.id),
                    r,
                  ]);
                  setPreview(undefined);
                })
              }
            >
              提交 AI 请求
            </button>
            <button onClick={() => setPreview(undefined)}>关闭预览</button>
          </div>
        </section>
      )}
      {requests
        .filter((r) => r.state === "pending")
        .map((r) => (
          <section key={r.id}>
            <p>
              等待确认 · {r.agent} / {r.modelAtRequest}
            </p>
            {r.ownerId === user.id && (
              <details>
                <summary>核对请求正文</summary>
                <pre>{r.input}</pre>
              </details>
            )}
            <div className="tool-actions">
              {r.ownerId === user.id && (
                <button
                  disabled={busy}
                  onClick={() => setConfirmRequestId(r.id)}
                >
                  查看后确认
                </button>
              )}
              {[r.ownerId, r.requestedById].includes(user.id) && (
                <button
                  disabled={busy}
                  onClick={() =>
                    void action(async () => {
                      await api(`/requests/${r.id}/cancel`, {});
                      setRequests((old) => old.filter((x) => x.id !== r.id));
                    })
                  }
                >
                  撤销 / 拒绝
                </button>
              )}
            </div>
          </section>
        ))}
      {d.runs.map((r) => (
        <article key={r.id}>
          <p>
            {r.simulated ? "模拟运行" : "真实运行"} · {r.state} ·{" "}
            {r.connectionName ?? r.agent}
          </p>
          <small>
            请求模型：{r.requestedModel ?? "历史未记录"}；实际报告：
            {r.actualModel ?? (r.requestedModel ? "尚未报告" : r.model)}；
            请求思考强度：{r.requestedEffort ?? "运行时默认（实际等级未报告）"}；
            {r.endedAt
              ? `${Math.round((Date.parse(r.endedAt) - Date.parse(r.createdAt)) / 1000)} 秒`
              : "尚未结束"}
          </small>
          <details>
            <summary>输出与事件</summary>
            <pre>{r.output || r.error || "暂无输出"}</pre>
            <pre>
              {d.events
                .filter((e) => e.runId === r.id)
                .map((e) => e.text)
                .join("\n")}
            </pre>
          </details>
          {["running", "queued", "waiting_approval", "stopping"].includes(
            r.state,
          ) && (
            <div className="tool-actions">
              <button
                disabled={busy}
                onClick={() => void action(() => api(`/runs/${r.id}/stop`, {}))}
              >
                请求停止
              </button>
            </div>
          )}
          {r.state === "unknown" && canAcknowledge && (
            <div className="tool-actions">
              <p>
                请先在原执行器核实任务确实停止。此操作不会终止外部进程，也不会重试任务。
              </p>
              <button
                disabled={busy}
                onClick={() => {
                  if (
                    confirm(
                      "我已在原执行器核实此任务确实停止。确认解除待核实状态？这不会再次调用 AI。",
                    )
                  )
                    void action(() =>
                      api(`/runs/${r.id}/acknowledge-stopped`, {
                        confirmed: true,
                      }),
                    );
                }}
              >
                已核实停止，解除阻塞
              </button>
            </div>
          )}
        </article>
      ))}
      {d.reviews.map((r) => (
        <details key={r.id}>
          <summary>审阅版本 {r.versionId.slice(0, 8)}</summary>
          <pre>{r.text}</pre>
        </details>
      ))}
      {d.approvals
        .filter(
          (a) =>
            a.state === "pending" &&
            d.runs.find((r) => r.id === a.runId)?.confirmedById === user.id,
        )
        .map((a) => (
          <div className="tool-actions" key={a.id}>
            <span>{a.detail}</span>
            <button
              disabled={busy}
              onClick={() =>
                void action(() => api(`/approvals/${a.id}`, { allow: true }))
              }
            >
              批准
            </button>
            <button
              disabled={busy}
              onClick={() =>
                void action(() => api(`/approvals/${a.id}`, { allow: false }))
              }
            >
              拒绝
            </button>
          </div>
        ))}
      {confirmRequest && (
        <ConfirmRequestDialog
          request={confirmRequest}
          taskTitle={d.task.title}
          requester={confirmRequest.requestedById === user.id ? user.username : "项目成员"}
          connectionName={connections.find((connection) => connection.id === confirmRequest.connectionId)?.name ?? confirmRequest.agent}
          ownerName={user.username}
          simulated={simulated}
          busy={busy}
          onClose={() => setConfirmRequestId("")}
          onConfirm={() => void action(async () => {
            await api(`/requests/${confirmRequest.id}/confirm`, {});
            setRequests((old) => old.filter((request) => request.id !== confirmRequest.id));
            setConfirmRequestId("");
          })}
        />
      )}
    </section>
  );
}
