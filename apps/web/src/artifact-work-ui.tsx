import { useEffect, useRef, useState } from "react";
import { api } from "./main.js";
import type {
  ArtifactComment,
  BrowserVerification,
} from "../../../packages/contracts/src/project-work.js";
import type {
  CodeVersion,
  TaskDetail,
  AgentConnection,
  ExecutionRequest,
} from "../../../packages/contracts/src/index.js";
import { workChanged } from "./project-work-ui.js";
import { ConnectionChoice, type ConnectionSelection } from "./connections.js";
export function ArtifactFeedback({
  detail,
  version,
  onRevise,
  focusId,
  openSignal,
}: {
  detail: TaskDetail;
  version: CodeVersion;
  onRevise: (text: string) => void;
  focusId?: string;
  openSignal?: number;
}) {
  const panel = useRef<HTMLDetailsElement>(null);
  const [comments, setComments] = useState<ArtifactComment[]>([]),
    [selected, setSelected] = useState<string[]>([]),
    [text, setText] = useState(""),
    [file, setFile] = useState(""),
    [line, setLine] = useState(""),
    [screenshot, setScreenshot] = useState(""),
    [images, setImages] = useState<{ id: string }[]>([]),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const refresh = () =>
    api<ArtifactComment[]>(`/versions/${version.id}/comments`).then(
      setComments,
    );
  useEffect(() => {
    let alive = true;
    const load = () =>
      void Promise.all([
        api<ArtifactComment[]>(`/versions/${version.id}/comments`),
        api<BrowserVerification[]>(
          `/versions/${version.id}/browser-verifications`,
        ),
      ])
        .then(([comments, reports]) => {
          if (alive) {
            setComments(comments);
            setImages(reports.flatMap((b) => b.screenshots));
          }
        })
        .catch((e) => {
          if (alive) setError(e.message);
        });
    load();
    window.addEventListener("relay-project-work", load);
    return () => {
      alive = false;
      window.removeEventListener("relay-project-work", load);
    };
  }, [version.id]);
  useEffect(()=>{
    if(focusId&&comments.some(c=>c.id===focusId)){
      if(panel.current)panel.current.open=true;
      document.getElementById(`artifact-comment-${focusId}`)?.scrollIntoView({block:"nearest"});
    }
  },[focusId,openSignal,comments.length]);
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
      await refresh();
      workChanged();
      setError("");
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <details ref={panel} className="project-work-panel">
      <summary>
        批注与修改意见 · {comments.filter((c) => c.state === "open").length}{" "}
        待处理
      </summary>
      <small>绑定此固定版本；不会自动移到新版本，也不会自动调用 AI。</small>
      <label>
        意见
        <textarea
          aria-label="成果批注"
          value={text}
          maxLength={4000}
          onChange={(e) => setText(e.target.value)}
        />
      </label>
      <details>
        <summary>定位到文件、行或截图（可选）</summary>
        <label>
          文件
          <select
            value={file}
            onChange={(e) => {
              setFile(e.target.value);
              setLine("");
            }}
          >
            <option value="">整个成果</option>
            {version.files.map((f) => (
              <option key={f.path}>{f.path}</option>
            ))}
          </select>
        </label>
        <label>
          行号
          <input
            type="number"
            min="1"
            value={line}
            disabled={!file}
            onChange={(e) => setLine(e.target.value)}
          />
        </label>
        {!!images.length && (
          <label>
            截图
            <select
              value={screenshot}
              onChange={(e) => setScreenshot(e.target.value)}
            >
              <option value="">不指定</option>
              {images.map((i) => (
                <option key={i.id}>{i.id}</option>
              ))}
            </select>
          </label>
        )}
      </details>
      <button
        disabled={busy || !text.trim()}
        onClick={() =>
          void act(async () => {
            await api(`/versions/${version.id}/comments`, {
              text,
              file: file || undefined,
              startLine: line ? Number(line) : undefined,
              screenshotId: screenshot || undefined,
              clientId: crypto.randomUUID(),
            });
            setText("");
          })
        }
      >
        添加批注
      </button>
      {comments.map((c) => (
        <article key={c.id} id={`artifact-comment-${c.id}`} className="work-card" data-pending-focus={focusId===c.id || undefined}>
          <label>
            <input
              type="checkbox"
              checked={selected.includes(c.id)}
              onChange={(e) =>
                setSelected(
                  e.target.checked
                    ? [...selected, c.id]
                    : selected.filter((i) => i !== c.id),
                )
              }
            />
            {c.text}
          </label>
          <small>
            {c.file ?? "整个成果"}
            {c.startLine ? `:${c.startLine}` : ""} ·{" "}
            {c.state === "open" ? "待处理" : "成员已确认处理"}
          </small>
          <div className="work-inline">
            <button
              disabled={busy}
              onClick={() =>
                void act(() =>
                  api(`/comments/${c.id}/resolve`, {
                    revision: c.revision,
                    resolved: c.state === "open",
                  }),
                )
              }
            >
              {c.state === "open" ? "确认已处理" : "重新打开"}
            </button>
            <button
              disabled={busy}
              onClick={() =>
                void act(() =>
                  api(`/projects/${detail.task.projectId}/work-items`, {
                    clientId: crypto.randomUUID(),
                    title: c.text.slice(0, 120),
                    description: c.text,
                    taskIds: [detail.task.id],
                    source: { kind: "comment", id: c.id },
                  }),
                )
              }
            >
              转为工作项
            </button>
          </div>
        </article>
      ))}
      <button
        disabled={busy || !selected.length}
        onClick={() =>
          void act(async () => {
            const f = await api<{ feedback: string }>(
              `/versions/${version.id}/feedback`,
              { commentIds: selected },
            );
            onRevise(f.feedback);
          })
        }
      >
        用选中意见准备修订
      </button>
      {error && <p role="alert">{error}</p>}
    </details>
  );
}
export { BrowserVerificationPanel } from "./browser-verification-ui.js";
export function VersionTimeline({
  detail,
  viewing,
  onView,
  onContinue,
  connections,
  continuation,
}: {
  detail: TaskDetail;
  viewing: string;
  onView: (id: string) => void;
  onContinue: (id: string) => void;
  connections: AgentConnection[];
  continuation?: {serial:number;versionId:string;text:string};
}) {
  const panel=useRef<HTMLDetailsElement>(null);
  const [data, setData] = useState<any>(),
    [continuing, setContinuing] = useState(""),
    [goal, setGoal] = useState(detail.task.goal),
    [choice, setChoice] = useState<ConnectionSelection>({
      connectionId: detail.task.developerConnectionId ?? "",
      model:
        detail.task.defaultModel ??
        connections.find((c) => c.id === detail.task.developerConnectionId)
          ?.defaultModel ??
        "",
    }),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    let alive = true;
    const load = () =>
      void api(`/tasks/${detail.task.id}/timeline`)
        .then((value) => {
          if (alive) setData(value);
        })
        .catch((e) => {
          if (alive) setError(e.message);
        });
    load();
    window.addEventListener("relay-project-work", load);
    return () => {
      alive = false;
      window.removeEventListener("relay-project-work", load);
    };
  }, [
    detail.task.id,
    detail.versions.length,
    detail.runs.map((r) => r.state).join(","),
    detail.task.adoptedVersionId,
  ]);
  useEffect(()=>{
    if(!continuation)return;
    setContinuing(continuation.versionId);setGoal(continuation.text);setError("");
    if(panel.current)panel.current.open=true;
    panel.current?.scrollIntoView({block:"nearest"});
  },[continuation?.serial]);
  return (
    <details ref={panel} className="project-work-panel">
      <summary>版本时间线与从此继续</summary>
      <small>最新版本不等于已采纳版本。继续会新建任务，不回写旧稿。</small>
      <div className="work-timeline">
        {data?.versions.map((v: any) => (
          <article key={v.id}>
            <strong>
              {v.id.slice(0, 8)} {v.isLatest ? "· 最新" : ""}{" "}
              {v.isAdopted ? "· 已采纳" : ""}{" "}
              {viewing === v.id ? "· 正在查看" : ""}
            </strong>
            <small>
              父版本 {v.parentId?.slice(0, 8) ?? "任务起点"} ·{" "}
              {new Date(v.createdAt).toLocaleString()}
            </small>
            <p>
              {v.external.length
                ? "豆包 · 人工交接"
                : v.run
                  ? `${v.run.simulated ? "模拟" : "真实"} AI 成果`
                  : "人工／样本"}{" "}
              · 测试 {v.test.status} · 审阅 {v.reviews.length} · 浏览器记录{" "}
              {v.browser.length} · 批注 {v.comments.length}
            </p>
            <button onClick={() => onView(v.id)}>查看此版</button>
            {!v.partial && (
              <button onClick={() => setContinuing(v.id)}>
                从此版本新建任务
              </button>
            )}
          </article>
        ))}
      </div>
      {continuing && (
        <div className="work-card">
          <label>
            接下来要做什么
            <textarea
              value={goal}
              onChange={(e) => setGoal(e.target.value)}
              maxLength={8000}
            />
          </label>
          <ConnectionChoice
            label="接续开发"
            connections={connections}
            value={choice}
            onChange={setChoice}
          />
          <button
            disabled={busy || !choice.connectionId || !choice.model}
            onClick={() => {
              setBusy(true);
              void api<any>(
                `/projects/${detail.task.projectId}/continuations`,
                {
                  requestId: crypto.randomUUID(),
                  baseVersionId: continuing,
                  title: `${detail.task.title.slice(0, 100)} · 接续`,
                  goal,
                  criteria: detail.task.criteria,
                  request: goal,
                  developerConnectionId: choice.connectionId,
                  reviewerConnectionId:
                    detail.task.reviewerConnectionId ?? choice.connectionId,
                  model: choice.model,
                },
              )
                .then((r) => {
                  setContinuing("");
                  onContinue(r.task.id);
                })
                .catch((e) => setError(e.message))
                .finally(() => setBusy(false));
            }}
          >
            创建接续任务（不调用 AI）
          </button>
          <button onClick={() => setContinuing("")}>取消</button>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
    </details>
  );
}
