import { useEffect, useState } from "react";
import { api } from "./main.js";
import type {
  BrowserVerification,
  BrowserPreflight,
} from "../../../packages/contracts/src/project-work.js";
import type {
  CodeVersion,
  TaskDetail,
  AgentConnection,
  ExecutionRequest,
} from "../../../packages/contracts/src/index.js";
import { ConnectionChoice, type ConnectionSelection } from "./connections.js";
const stateNames: Record<BrowserVerification["state"], string> = {
  prepared: "等待确认",
  running: "执行中",
  stopping: "停止中",
  succeeded: "执行结束",
  failed: "执行失败",
  stopped: "已停止",
  unknown: "状态待核实",
};
function BrowserReport({
  report: r,
  previous,
  busy,
  onStop,
}: {
  report: BrowserVerification;
  previous?: BrowserVerification;
  busy: boolean;
  onStop: () => void;
}) {
  const [view, setView] = useState<"result" | "images" | "actions">("result");
  return (
    <article className="work-card browser-report">
      <strong>
        {r.simulated ? "模拟" : "真实"}浏览器记录 · {stateNames[r.state]}
      </strong>
      <small>
        固定版本 {r.versionId.slice(0, 8)} · 资源 {r.resourceHash.slice(0, 16)}{" "}
        · {r.actions.length}/{r.maxActions} 动作
      </small>
      {!r.simulated && r.visualStatus === "real_verified" && (
        <small>
          本报告有真实图片识别核验证据；不代表其他报告或全部视觉判断准确。
        </small>
      )}
      {r.failure && <p role="alert">{r.failure}</p>}
      {["running", "stopping"].includes(r.state) && r.runId && (
        <button disabled={busy || r.state === "stopping"} onClick={onStop}>
          请求停止
        </button>
      )}
      <div
        role="group"
        aria-label="网页验收证据视图"
        className="browser-report-tabs"
      >
        {(
          [
            ["result", "结果"],
            ["images", "截图"],
            ["actions", "操作记录"],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            aria-pressed={view === key}
            onClick={() => setView(key)}
          >
            {label}
          </button>
        ))}
      </div>
      {view === "result" && (
        <>
          <p>
            {r.simulated
              ? "模拟流程不代表网页通过验收。"
              : "执行结束不等于检查通过；请结合断言与覆盖范围判断。"}
          </p>
          <small>
            实际断言：{r.actions.filter((a) => a.passed === true).length}{" "}
            项通过，{r.actions.filter((a) => a.passed === false).length}{" "}
            项失败／受限
          </small>
          <h4>AI 观察意见</h4>
          {r.replay && (
            <p>
              固定步骤复验：{r.replay.completed} 项重做，{r.replay.remaining}{" "}
              项未覆盖。{r.replay.reason}
            </p>
          )}
          <pre>{r.observations || "尚无已完成报告"}</pre>
          <details>
            <summary>页面错误与受限项目</summary>
            <pre>
              {[...r.errors, ...r.blocked].join("\n") ||
                "没有已记录的页面错误或阻止事件；不代表所有功能均已检查。"}
            </pre>
          </details>
          {r.environment && (
            <details>
              <summary>隔离环境证据</summary>
              <small>
                {r.environment.cliVersion} · {r.environment.policy}
              </small>
              <code>{r.environment.image}</code>
              <small>
                检查时间 {new Date(r.environment.checkedAt).toLocaleString()}
              </small>
            </details>
          )}
        </>
      )}
      {view === "actions" && (
        <>
          {!r.actions.length && <p>暂无操作证据。</p>}
          {r.actions.map((a) => (
            <pre key={a.number}>
              {a.input ? JSON.stringify(a.input) + "\n" : "历史输入未记录\n"}
              {a.number}. {a.action} ·{" "}
              {a.passed === undefined
                ? "操作／观察"
                : a.passed
                  ? "断言通过"
                  : "失败／未通过"}
              {"\n"}
              {a.result}
            </pre>
          ))}
        </>
      )}
      {view === "images" && (
        <>
          <p>截图来自本次固定版本；图片传送不等于 AI 视觉判断已经验证。</p>
          {previous && (
            <details open>
              <summary>
                前后版本对照（按截图顺序，不自动判定相同页面状态）
              </summary>
              <div className="browser-image-comparison">
                {[previous, r].map((report) => (
                  <section key={report.id}>
                    <strong>版本 {report.versionId.slice(0, 8)}</strong>
                    {report.screenshots.map((s) => (
                      <figure key={s.id}>
                        <img
                          loading="lazy"
                          className="evidence-image"
                          src={`/api/browser-evidence/${s.id}`}
                          alt={`版本 ${report.versionId.slice(0, 8)} 截图 ${s.id.slice(0, 8)}`}
                        />
                        <figcaption>{s.hash.slice(0, 12)}</figcaption>
                      </figure>
                    ))}
                  </section>
                ))}
              </div>
            </details>
          )}
          {!r.screenshots.length && <p>暂无截图；不会复用旧图片。</p>}
          {!previous &&
            r.screenshots.map((s) => (
              <figure key={s.id}>
                <img
                  loading="lazy"
                  className="evidence-image"
                  src={`/api/browser-evidence/${s.id}`}
                  alt={`${r.simulated ? "模拟图片，仅验流程" : "网页验收截图"} ${s.id.slice(0, 8)}`}
                />
                <figcaption>
                  {s.id.slice(0, 8)} · {s.hash.slice(0, 12)}
                </figcaption>
              </figure>
            ))}
        </>
      )}
    </article>
  );
}
export function BrowserVerificationPanel({
  detail,
  version,
  connections,
  onPrepared,
}: {
  detail: TaskDetail;
  version: CodeVersion;
  connections: AgentConnection[];
  onPrepared: (r: ExecutionRequest) => Promise<void>;
}) {
  const [cap, setCap] = useState<any>(),
    [preflightResponse, setPreflight] = useState<{
      versionId: string;
      data: BrowserPreflight;
    }>(),
    [reports, setReports] = useState<BrowserVerification[]>([]),
    [previousId, setPreviousId] = useState(""),
    [routeMode, setRouteMode] = useState<"files" | "spa">("files"),
    [viewport, setViewport] = useState<"desktop" | "tablet" | "mobile">(
      "desktop",
    ),
    [goal, setGoal] = useState(detail.task.criteria),
    [entry, setEntry] = useState("index.html"),
    [choice, setChoice] = useState<ConnectionSelection>({
      connectionId: "",
      model: "",
    }),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const preflight =
    preflightResponse?.versionId === version.id
      ? preflightResponse.data
      : undefined;
  const refresh = () =>
    api<BrowserVerification[]>(
      `/projects/${detail.task.projectId}/browser-verifications`,
    ).then(setReports);
  useEffect(() => {
    let alive = true;
    setPreflight(undefined);
    void api("/browser-verification/capability")
      .then((v) => {
        if (alive) setCap(v);
      })
      .catch((e) => {
        if (alive) setError(e.message);
      });
    const load = () =>
      void api<BrowserVerification[]>(
        `/projects/${detail.task.projectId}/browser-verifications`,
      )
        .then((v) => {
          if (alive) setReports(v);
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
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
      await refresh();
      setError("");
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <details className="project-work-panel">
      <summary>
        浏览器交互验收 ·{" "}
        {cap?.available
          ? cap.simulated
            ? "模拟流程可用"
            : "隔离环境可用"
          : "暂未开放"}
      </summary>
      <details className="browser-check-setup">
      <summary>发起新的网页检查</summary>
      <p className="handoff-warning">{cap?.reason ?? "正在读取能力边界…"}</p>
      <small>
        截图通过平台工具回传，视觉判断仍需核对对应图片。这不是 Codex
        桌面电脑操控；不会使用私人浏览器。
      </small>
      {cap?.canCheckEnvironment && !cap.simulated && (
        <button
          disabled={busy}
          onClick={() =>
            void act(async () =>
              setCap(await api("/browser-verification/environment/check", {})),
            )
          }
        >
          {busy ? "正在处理…" : "检查隔离环境（不调用 AI）"}
        </button>
      )}
      {cap?.environment?.checkedAt && (
        <small>
          最近环境检查：{new Date(cap.environment.checkedAt).toLocaleString()}
        </small>
      )}
      <button
        disabled={busy}
        onClick={() =>
          void act(async () => {
            setPreflight({
              versionId: version.id,
              data: await api<BrowserPreflight>(
                `/versions/${version.id}/browser-preflight`,
              ),
            });
          })
        }
      >
        检查网页资源（不调用 AI）
      </button>
      {preflight && (
        <details open className="browser-preflight">
          <summary>
            资源检查 · {preflight.files.length} 个文件 ·{" "}
            {(preflight.totalBytes / 1024).toFixed(1)} KiB
          </summary>
          <p>{preflight.note}</p>
          <small>
            可选入口：{preflight.entries.join("、") || "未发现 HTML 入口"}
          </small>
          {preflight.issues.length ? (
            <ul>
              {preflight.issues.map((item, i) => (
                <li key={i}>
                  {item.kind === "external"
                    ? "外部依赖（执行时阻止）"
                    : item.kind === "missing"
                      ? "缺失资源／导航目标"
                      : "不支持的地址"}
                  ：{item.file} → {item.value}
                </li>
              ))}
            </ul>
          ) : (
            <p>
              静态扫描未发现已识别的缺失或外部依赖；不代表动态行为已通过验收。
            </p>
          )}
          <details>
            <summary>固定文件清单与校验值</summary>
            {preflight.files.map((f) => (
              <div key={f.path}>
                <code>{f.path}</code> · {f.bytes} 字节 · <small>{f.hash}</small>
              </div>
            ))}
          </details>
        </details>
      )}
      {cap?.available && (
        <>
          <label>
            对照与复验
            <select
              value={previousId}
              onChange={(e) => {
                const id = e.target.value;
                setPreviousId(id);
                const prior = reports.find((r) => r.id === id);
                if (prior) {
                  setGoal(prior.goal);
                  setEntry(prior.entry);
                  setRouteMode(prior.routeMode ?? "files");
                  setViewport(prior.viewport ?? "desktop");
                }
              }}
            >
              <option value="">本版本首次检查</option>
              {reports
                .filter(
                  (r) =>
                    r.versionId !== version.id &&
                    ["succeeded", "failed", "stopped"].includes(r.state),
                )
                .map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.simulated ? "模拟" : "真实"} · 版本{" "}
                    {r.versionId.slice(0, 8)} ·{" "}
                    {new Date(r.createdAt).toLocaleString()}
                  </option>
                ))}
            </select>
          </label>
          <ConnectionChoice
            label="浏览器检查"
            connections={connections.filter((c) => c.agent === "codex")}
            value={choice}
            onChange={setChoice}
          />
          <label>
            网页入口
            <input
              disabled={!!previousId}
              value={entry}
              onChange={(e) => setEntry(e.target.value)}
            />
          </label>
          <details>
            <summary>页面路由与窗口</summary>
            <label>
              路由方式
              <select
                disabled={!!previousId}
                value={routeMode}
                onChange={(e) =>
                  setRouteMode(e.target.value as typeof routeMode)
                }
              >
                <option value="files">按实际文件路径</option>
                <option value="spa">单页应用入口回退</option>
              </select>
            </label>
            <label>
              检查窗口
              <select
                disabled={!!previousId}
                value={viewport}
                onChange={(e) => setViewport(e.target.value as typeof viewport)}
              >
                <option value="desktop">桌面</option>
                <option value="tablet">平板</option>
                <option value="mobile">手机</option>
              </select>
            </label>
          </details>
          <label>
            检查目标
            <textarea
              disabled={!!previousId}
              value={goal}
              onChange={(e) => setGoal(e.target.value)}
              maxLength={4000}
            />
          </label>
          <small>
            固定版本 {version.id.slice(0, 8)} · 最多 60 个动作 / 10 分钟 ·
            不修改源码
          </small>
          <button
            disabled={busy || !choice.model || !choice.connectionId}
            onClick={() =>
              void act(async () => {
                const p = await api<{ request: ExecutionRequest }>(
                  `/versions/${version.id}/browser-verifications`,
                  {
                    clientId: crypto.randomUUID(),
                    ...choice,
                    effort: undefined,
                    entry,
                    goal,
                    routeMode,
                    viewport,
                    previousVerificationId: previousId || undefined,
                  },
                );
                await onPrepared(p.request);
              })
            }
          >
            预览浏览器验收请求
          </button>
        </>
      )}
      </details>
      <button disabled={busy} onClick={() => void act(refresh)}>
        刷新此版本的报告
      </button>
      {reports
        .filter((r) => r.versionId === version.id)
        .map((r) => (
          <BrowserReport
            key={r.id}
            report={r}
            previous={reports.find((p) => p.id === r.previousVerificationId)}
            busy={busy}
            onStop={() => void act(() => api(`/runs/${r.runId}/stop`, {}))}
          />
        ))}
      {error && <p role="alert">{error}</p>}
    </details>
  );
}
