import { useEffect, useState } from "react";
import { api } from "./main.js";
import { ConnectionChoice, type ConnectionSelection } from "./connections.js";
import { SkillsPanel, type SkillItem } from "./skills-ui.js";
import { ConfirmRequestDialog } from "./confirm-request.js";
import type {
  AgentConnection,
  ExecutionRequest,
  PlanVersion,
  TaskDetail,
  WorkGoal,
} from "../../../packages/contracts/src/index.js";
import "./workflow.css";
import type { WorkflowTab } from "./composer-tools.js";
import { ContinuationsPanel } from './continuity-ui.js';
import { goalFormScope, goalFormSettings, goalRecoveryOptions, goalLimitUpdate } from './goal-scope.js';
type Plan = PlanVersion & { approval?: unknown };
type Goal = WorkGoal & { grants: { ownerId: string; valid: boolean }[];
  workRelations?: {matches:boolean;blockers:string[];items:{id:string;title:string;prerequisites:{id:string;title:string}[]}[]}; };
const goalNames = {
  draft: "待授权",
  running: "推进中",
  paused: "已暂停",
  ready: "待人工验收",
  exhausted: "已停止追加",
};
export function WorkflowPanel({
  detail,
  projectId,
  userId,
  owner,
  simulated,
  refresh,
  navigation,
}: {
  detail?: TaskDetail;
  projectId: string;
  userId: string;
  owner: boolean;
  simulated: boolean;
  refresh: () => Promise<unknown>;
  navigation?: { tab: WorkflowTab; serial: number };
}) {
  const [tab, setTab] = useState("plan"),
    [plans, setPlans] = useState<Plan[]>([]),
    [goals, setGoals] = useState<Goal[]>([]),
    [skills, setSkills] = useState<SkillItem[]>([]),
    [connections, setConnections] = useState<AgentConnection[]>([]),
    [selected, setSelected] = useState<string[]>([]),
    [planId, setPlanId] = useState(""),
    [text, setText] = useState(""),
    [basePlan, setBasePlan] = useState<string>(),
    [baseVersion, setBaseVersion] = useState(""),
    [mode, setMode] = useState<"plan" | "develop" | "revise">("plan"),
    [tests, setTests] = useState(false),
    [revise, setRevise] = useState(false),
    [steps, setSteps] = useState(3),
    [minutes, setMinutes] = useState(30),
    [withReviewer, setWithReviewer] = useState(true),
    [busy, setBusy] = useState(false),
    [notice, setNotice] = useState(""),
    [preview, setPreview] = useState<any>(),
    [request, setRequest] = useState<ExecutionRequest>(),
    [confirm, setConfirm] = useState(false);
  const empty = { connectionId: "", model: "" };
  const [developer, setDeveloper] = useState<ConnectionSelection>(empty),
    [reviewer, setReviewer] = useState<ConnectionSelection>(empty);
  const taskId = detail?.task.id;
  useEffect(() => { if (navigation) setTab(navigation.tab); }, [navigation]);
  async function load() {
    const [s, c, p, g] = await Promise.all([
      api<SkillItem[]>(`/skills?projectId=${projectId}`),
      api<AgentConnection[]>(`/connections?projectId=${projectId}`),
      taskId ? api<Plan[]>(`/tasks/${taskId}/plans`) : [],
      taskId ? api<Goal[]>(`/tasks/${taskId}/goals`) : [],
    ]);
    setSkills(s);
    setConnections(c);
    setPlans(p);
    setGoals(g);
    setDeveloper((old) =>
      old.connectionId
        ? old
        : { connectionId: c[0]?.id ?? "", model: c[0]?.defaultModel ?? "" },
    );
    setReviewer((old) =>
      old.connectionId
        ? old
        : {
            connectionId: c[1]?.id ?? c[0]?.id ?? "",
            model: c[1]?.defaultModel ?? c[0]?.defaultModel ?? "",
          },
    );
  }
  useEffect(() => {
    setPlans([]);
    setGoals([]);
    setPreview(undefined);
    setRequest(undefined);
    setSelected([]);
    setPlanId("");
    setText("");
    setBasePlan(undefined);
    setBaseVersion("");
    void load().catch((e) => setNotice(e.message));
  }, [taskId, projectId]);
  useEffect(() => {
    void load().catch(() => {});
  }, [detail?.runs.map((r) => r.state).join(","), tab]);
  useEffect(() => {
    if (!goals.some((g) => g.state === "running")) return;
    const t = setInterval(() => void load().catch(() => {}), 2000);
    return () => clearInterval(t);
  }, [goals.some((g) => g.state === "running"), taskId]);
  const act = async (fn: () => Promise<unknown>, message = "已保存") => {
    setBusy(true);
    try {
      await fn();
      await load();
      await refresh();
      setNotice(message);
    } catch (e: any) {
      setNotice(e.message);
    } finally {
      setBusy(false);
    }
  };
  const selectedPlan = plans.find((p) => p.id === planId);
  const goalScope = goalFormScope(connections, developer, reviewer, detail?.task.kind, Date.now(), withReviewer);
  const goalSettings = goalFormSettings(goalScope, { steps, minutes, withReviewer, tests, revise });
  const goalFormInvalid = goalScope.blockers.length > 0 || !Number.isInteger(goalSettings.minutes) ||
    goalSettings.minutes < 1 || goalSettings.minutes > goalScope.maxMinutes;
  const contextReport = [...(detail?.runs ?? [])]
    .reverse()
    .find((r) => r.usageEvidence?.lastInputTokens !== undefined)?.usageEvidence;
  return (
    <section className="workflow-section" aria-label="计划与持续协作">
      <nav className="segmented">
        <button aria-pressed={tab === "plan"} onClick={() => setTab("plan")}>
          计划
        </button>
        <button aria-pressed={tab === "goal"} onClick={() => setTab("goal")}>
          持续目标
        </button>
        <button aria-pressed={tab === "continuation"} onClick={() => setTab("continuation")}>接力记录</button>
        <button
          aria-pressed={tab === "skills"}
          onClick={() => setTab("skills")}
        >
          Skill
        </button>
      </nav>
      {notice && <p role="status">{notice}</p>}
      <div hidden={tab !== "skills"}>
        <SkillsPanel projectId={projectId} />
      </div>
      {tab === 'continuation' && (detail&&detail.task.kind!=='discussion'
        ? <ContinuationsPanel key={`${userId}:${taskId}`} detail={detail} userId={userId}/>
        : <p>先选择需要接续的工程或文稿任务。</p>)}
      {tab !== "skills" && tab !== "continuation" &&
        (!detail ? (
          <p>先在左栏选择或新建任务。普通聊天不会因为切换模式而调用 AI。</p>
        ) : detail.task.kind === "discussion" ? (
          <p>
            这是普通问答。需要计划或持续开发时，请在 AI
            工作中新建工程／文稿任务。
          </p>
        ) : (
          <>
            <h3>{detail.task.title}</h3>
            <label>
              固定计划
              <select
                aria-label="固定计划"
                value={planId}
                onChange={(e) => {
                  setPlanId(e.target.value);
                  setPreview(undefined);
                }}
              >
                <option value="">不选择计划</option>
                {plans.map((p, i) => (
                  <option key={p.id} value={p.id}>
                    v{i + 1} · {p.approval ? "已批准" : "待确认"} ·{" "}
                    {p.hash.slice(0, 8)}
                  </option>
                ))}
              </select>
            </label>
            {selectedPlan && (
              <details>
                <summary>查看计划与来源</summary>
                <pre>{selectedPlan.content}</pre>
                <small>
                  {selectedPlan.runId
                    ? `AI 运行 ${selectedPlan.runId}`
                    : "人工编写"}{" "}
                  · {selectedPlan.hash}
                </small>
                <button
                  onClick={() => {
                    setText(selectedPlan.content);
                    setBasePlan(plans.at(-1)?.id);
                  }}
                >
                  编辑为新版本
                </button>
                {owner && !selectedPlan.approval && (
                  <button
                    disabled={busy}
                    onClick={() =>
                      void act(
                        () => api(`/plans/${selectedPlan.id}/approve`, {}),
                        "项目计划已批准；这不等于授权模型调用",
                      )
                    }
                  >
                    负责人批准此计划
                  </button>
                )}
              </details>
            )}
            {tab === "plan" && (
              <details>
                <summary>人工编写／修改计划（不调用 AI）</summary>
                <label>
                  目标、步骤、影响文件、验证方式与风险
                  <textarea
                    rows={7}
                    value={text}
                    onChange={(e) => {
                      setText(e.target.value);
                      if (!text) setBasePlan(plans.at(-1)?.id);
                    }}
                  />
                </label>
                <button
                  disabled={busy || !text.trim()}
                  onClick={() =>
                    void act(async () => {
                      const p = await api<Plan>(`/tasks/${taskId}/plans`, {
                        content: text,
                        baseVersionId: basePlan,
                      });
                      setPlanId(p.id);
                      setBasePlan(p.id);
                    })
                  }
                >
                  保存计划新版本
                </button>
              </details>
            )}
            <details>
              <summary>上下文与 Skill · 已选 {selected.length}</summary>
              <p>目标：{detail.task.goal}</p>
              <p>完成标准：{detail.task.criteria}</p>
              <small>
                {contextReport
                  ? `最近运行回报输入 ${contextReport.lastInputTokens} Token，窗口 ${contextReport.contextWindow ?? "未知"}（${contextReport.source}）；这不是本次尚未发送输入的估算。`
                  : "上下文 Token：未知。"}
                不自动总结聊天；本次完整输入会在启动前预览。
              </small>
              {skills
                .filter((s) => s.state === "active")
                .map((s) => {
                  const version =
                    s.versions.find(
                      (v) =>
                        v.id === (s.publishedVersionId ?? s.currentVersionId),
                    ) ?? s.version;
                  return (
                    <label className="workflow-check" key={s.id}>
                      <input
                        type="checkbox"
                        disabled={
                          version.compatibility !== "compatible" ||
                          Boolean(s.projectId && !s.publishedVersionId)
                        }
                        checked={selected.includes(
                          s.publishedVersionId ?? s.currentVersionId,
                        )}
                        onChange={(e) => {
                          const key =
                            s.publishedVersionId ?? s.currentVersionId;
                          setSelected(
                            e.target.checked
                              ? [...selected, key]
                              : selected.filter((i) => i !== key),
                          );
                          setPreview(undefined);
                        }}
                      />
                      {s.name} ·{" "}
                      {s.publishedVersionId ? "发布版本" : "个人版本"}
                      {version.compatibility !== "compatible"
                        ? "（不兼容）"
                        : ""}
                    </label>
                  );
                })}
              {!skills.length && (
                <p>尚无 Skill，可在本栏 Skill 页导入并发布。</p>
              )}
            </details>
            <label>
              起始成果
              <select
                aria-label="起始成果"
                value={baseVersion}
                onChange={(e) => {
                  setBaseVersion(e.target.value);
                  setPreview(undefined);
                }}
              >
                <option value="">任务初始副本</option>
                {detail.versions
                  .filter((v) => !v.partial)
                  .map((v, i) => (
                    <option key={v.id} value={v.id}>
                      版本 {i + 1} · {v.hash.slice(0, 8)}
                    </option>
                  ))}
              </select>
            </label>
            <ConnectionChoice
              label={tab === "goal" ? "开发 AI" : "本次 AI"}
              connections={connections}
              value={developer}
              onChange={(v) => {
                setDeveloper(v);
                setPreview(undefined);
              }}
            />
            {tab === "plan" ? (
              <>
                <label>
                  工作模式
                  <select
                    aria-label="工作模式"
                    value={mode}
                    onChange={(e) => {
                      setMode(e.target.value as typeof mode);
                      setPreview(undefined);
                    }}
                  >
                    <option value="plan">计划 · 只读，不运行测试</option>
                    <option value="develop">执行 · 单次开发</option>
                    <option value="revise">执行 · 基于固定版本修订</option>
                  </select>
                </label>
                <small>
                  {mode === "plan"
                    ? connections.find((c) => c.id === developer.connectionId)
                        ?.agent === "codex"
                      ? "请求 Codex 原生 Plan 字段 + 平台只读限制；真实协议效果单独验收。"
                      : "平台受控只读计划，不等同于 Agent 原生 Plan。"
                    : "这只是一次请求，所有者仍需确认。"}
                </small>
                {mode !== "plan" && (
                  <label className="workflow-check">
                    <input
                      type="checkbox"
                      checked={tests}
                      onChange={(e) => {
                        setTests(e.target.checked);
                        setPreview(undefined);
                      }}
                    />
                    预先允许本次受限测试
                  </label>
                )}
                <button
                  disabled={busy || !developer.model}
                  onClick={() =>
                    void act(async () => {
                      const data = {
                        ...developer,
                        requestId: crypto.randomUUID(),
                        role: mode,
                        versionId: baseVersion || undefined,
                        skillVersionIds: selected,
                        planVersionId:
                          mode === "plan" ? undefined : planId || undefined,
                        allowTests: mode !== "plan" && tests,
                      };
                      setPreview({
                        data,
                        ...(await api(`/tasks/${taskId}/preview`, data)),
                      });
                    }, "请核对完整输入，预览不调用 AI")
                  }
                >
                  预览本次输入
                </button>
                {preview && (
                  <div className="workflow-preview">
                    <p>
                      {preview.agent} · {preview.model} · {preview.data.role}
                    </p>
                    <pre>{preview.input}</pre>
                    <button
                      disabled={busy}
                      onClick={() =>
                        void act(async () => {
                          const r = await api<ExecutionRequest>(
                            `/tasks/${taskId}/requests`,
                            preview.data,
                          );
                          setRequest(r);
                          setPreview(undefined);
                          if (r.ownerId === userId) setConfirm(true);
                        }, "请求已保存；等待 AI 所有者确认")
                      }
                    >
                      提交请求
                    </button>
                  </div>
                )}
                {request && (
                  <button
                    onClick={() => setConfirm(true)}
                    disabled={
                      request.ownerId !== userId || request.state !== "pending"
                    }
                  >
                    打开调用确认
                  </button>
                )}
              </>
            ) : (
              <>
                <label className="workflow-check">
                  <input
                    type="checkbox"
                    checked={goalSettings.withReviewer}
                    disabled={goalScope.device}
                    onChange={(e) => setWithReviewer(e.target.checked)}
                  />
                  指定另一 AI 审阅
                </label>
                {goalSettings.withReviewer && (
                  <ConnectionChoice
                    label="审阅 AI"
                    connections={connections}
                    value={reviewer}
                    onChange={setReviewer}
                  />
                )}
                <div className="workflow-limits">
                  <label>
                    最多 AI 步骤
                    <input
                      type="number"
                      min={goalScope.device ? 2 : 1}
                      max={goalScope.device ? 2 : 3}
                      value={goalSettings.steps}
                      disabled={goalScope.device}
                      onChange={(e) => setSteps(Number(e.target.value))}
                    />
                  </label>
                  <label>
                    总时限／分钟
                    <input
                      type="number"
                      min={1}
                      max={goalScope.maxMinutes}
                      value={goalSettings.minutes}
                      onChange={(e) => setMinutes(Number(e.target.value))}
                    />
                  </label>
                </div>
                <label className="workflow-check">
                  <input
                    type="checkbox"
                    checked={goalSettings.tests}
                    disabled={goalScope.device}
                    onChange={(e) => setTests(e.target.checked)}
                  />
                  允许平台受限测试
                </label>
                <label className="workflow-check">
                  <input
                    type="checkbox"
                    checked={goalSettings.revise}
                    disabled={goalScope.device}
                    onChange={(e) => setRevise(e.target.checked)}
                  />
                  允许在原范围内按测试或审阅意见修订
                </label>
                <p className="muted">
                  {goalScope.device
                    ? `设备接力固定为同一台电脑开发→只读审阅两步，不包含测试或自动修订。${goalScope.blockers.length ? '请先处理下方接入提示，再核对两条本机许可的共同限额。' : `当前累计时限不超过两条本机许可的共同上限 ${goalScope.maxMinutes} 分钟。`}设备需运行 execute 保持在线，真实任务能力另行验证。`
                    : '预授权内串行接力，首轮最多3步、30分钟。'}
                  每步保存准确交班资料，相关建议不会自动加入执行。步骤数不是模型次数或费用保证；失败或待核实暂停，采纳与写回由人确认。
                </p>
                {goalScope.blockers.length > 0 && <div role="status">
                  {goalScope.blockers.map((reason,index)=><p key={index}>{reason}</p>)}
                </div>}
                <button
                  disabled={busy || !owner || !selectedPlan?.approval || goalFormInvalid}
                  onClick={() =>
                    void act(
                      () =>
                        api(`/tasks/${taskId}/goals`, {
                          clientId: crypto.randomUUID(),
                          planVersionId: planId,
                          baseVersionId: baseVersion || undefined,
                          skillVersionIds: selected,
                          developer,
                          reviewer: goalSettings.withReviewer ? reviewer : undefined,
                          maxSteps: goalSettings.steps,
                          maxMinutes: goalSettings.minutes,
                          allowTests: goalSettings.tests,
                          allowRevision: goalSettings.revise,
                          continuityVersion: 1,
                        }),
                      "持续目标已建立，尚未执行；请各 AI 所有者确认授权",
                    )
                  }
                >
                  建立有界 Goal（不调用 AI）
                </button>
                {goals.map((g) => {
                  const limitUpdate=goalLimitUpdate(g,connections,{steps,minutes,withReviewer,tests,revise},detail.task.kind);
                  return (
                  <section key={g.id} className="goal-card">
                    <h4>
                      {goalNames[g.state]} · {g.runIds.length}/{g.maxSteps} 步
                    </h4>
                    <p>{g.reason}</p>
                    {g.continuityVersion===1&&<p className="muted">准确接力 · 已保存 {g.continuationIds?.length??0} 份交班记录 <button onClick={()=>setTab('continuation')}>查看交班记录</button></p>}
                    {g.workRelations&&<div>
                      {!g.workRelations.matches&&<p role="status">工作范围或前置关系已改变，旧授权不能继续。</p>}
                      {g.workRelations.blockers.map((text,index)=><p key={index} role="status">{text}</p>)}
                      {!!g.workRelations.items.length&&<details><summary>对应工作项与前置事项</summary>{g.workRelations.items.map(item=><p key={item.id}>{item.title} · 前置：{item.prerequisites.map(before=>before.title).join('、')||'无'}</p>)}</details>}
                    </div>}
                    <small>
                      开发 {g.developer.model} · 审阅{" "}
                      {g.reviewer?.model ?? "未指定"}
                      <br />
                      累计时限 {g.maxMinutes} 分钟 · Skill{" "}
                      {g.skillVersionIds.length} 份<br />
                      授权 {g.grants.filter((a) => a.valid).length} 人 · 计划{" "}
                      {g.planVersionId.slice(0, 8)}
                    </small>
                    <details>
                      <summary>核对持续授权范围与记录</summary>
                      <p>{detail.task.goal}</p>
                      <p>
                        {plans.find((p) => p.id === g.planVersionId)?.content}
                      </p>
                      <p>
                        受限测试：{g.allowTests ? "允许" : "未授权"}
                        ；原范围修订：{g.allowRevision ? "允许" : "未授权"}
                        。仅上述连接、模型、固定资料和任务文件。不允许任意
                        Shell、联网、自动采纳或换人。
                      </p>
                      <pre>
                        {JSON.stringify(
                          {
                            developer: g.developer,
                            reviewer: g.reviewer,
                            baseVersionId: g.baseVersionId,
                            skillVersionIds: g.skillVersionIds,
                            scopeHash: g.scopeHash,
                            runIds: g.runIds,
                          },
                          null,
                          2,
                        )}
                      </pre>
                      {[g.developer.ownerId, g.reviewer?.ownerId].includes(
                        userId,
                      ) &&
                        g.state !== "running" &&
                        g.state !== "ready" && (
                          <button
                            disabled={busy}
                            onClick={() =>
                              void act(
                                () => api(`/goals/${g.id}/authorize`, {}),
                                "已授权自己的 AI 部分，仍需负责人启动",
                              )
                            }
                          >
                            确认授权我的 AI（限额内连续执行）
                          </button>
                        )}
                    </details>
                    {owner && ["draft", "paused"].includes(g.state) && (
                      <button
                        disabled={busy}
                        onClick={() =>
                          void act(
                            () => api(`/goals/${g.id}/start`, {}),
                            "已请求按固定分工推进",
                          )
                        }
                      >
                        启动／继续此 Goal
                      </button>
                    )}
                    {owner &&
                      goalRecoveryOptions(g).retry &&
                      g.state === "paused" &&
                      ["failed", "stopped"].includes(
                        detail.runs.find((r) => r.id === g.runIds.at(-1))
                          ?.state ?? "",
                      ) && (
                        <details>
                          <summary>上一步失败后的手动重试</summary>
                          <p>
                            先检查失败原因并在上方重新授权。仍使用原分工、模型、资料和起点，新增一步会计入累计限额；不自动重试。
                          </p>
                          <button
                            disabled={busy}
                            onClick={() =>
                              void act(
                                () =>
                                  api(`/goals/${g.id}/retry`, {
                                    confirmed: true,
                                  }),
                                "已确认单次重试；仍受原累计上限约束",
                              )
                            }
                          >
                            确认重试上一步
                          </button>
                        </details>
                      )}
                    {g.state === "running" && (
                      <>
                        <button
                          onClick={() =>
                            void act(() =>
                              api(`/goals/${g.id}/control`, {
                                action: "pause",
                              }),
                            )
                          }
                        >
                          暂停后续
                        </button>
                        <button
                          onClick={() =>
                            void act(() =>
                              api(`/goals/${g.id}/control`, { action: "stop" }),
                            )
                          }
                        >
                          立即停止
                        </button>
                      </>
                    )}
                    {owner && ["paused", "exhausted"].includes(g.state) && (
                      <details>
                        <summary>{goalRecoveryOptions(g).extend ? '增加累计限额' : '结束设备接力目标'}</summary>
                        {goalRecoveryOptions(g).extend ? <><p>
                          使用 {limitUpdate.values.steps} 步／{limitUpdate.values.minutes}{" "}
                          分钟作为新的总上限{limitUpdate.scope.device?'（依照此目标原有两条设备连接的许可收窄）':''}；不会清零历史，必须重新授权。
                        </p>
                        {limitUpdate.scope.blockers.map((reason,index)=><p key={index}>{reason}</p>)}
                        <button
                          disabled={busy || limitUpdate.blocked}
                          onClick={() =>
                            void act(() =>
                              api(`/goals/${g.id}/limits`, {
                                maxSteps: limitUpdate.values.steps,
                                maxMinutes: limitUpdate.values.minutes,
                              }),
                            )
                          }
                        >
                          更新累计上限
                        </button></> : <p>设备两步接力开始后不能延长时限或重试已结束步骤。先核实原运行并结束此目标；需要新的工作时，另建目标并重新授权。待核实期间不能启动新调用。</p>}
                        <button
                          onClick={() =>
                            void act(() =>
                              api(`/goals/${g.id}/control`, {
                                action: "close",
                              }),
                            )
                          }
                        >
                          结束此目标
                        </button>
                      </details>
                    )}
                  </section>
                );})}
              </>
            )}
            {confirm && request && request.ownerId === userId && (
              <ConfirmRequestDialog
                request={request}
                taskTitle={detail.task.title}
                requester="本次请求"
                connectionName={
                  connections.find((c) => c.id === request.connectionId)
                    ?.name ?? request.agent
                }
                ownerName="连接所有者"
                simulated={simulated}
                busy={busy}
                onClose={() => setConfirm(false)}
                onConfirm={() =>
                  void act(async () => {
                    await api(`/requests/${request.id}/confirm`, {});
                    setRequest({ ...request, state: "started" });
                    setConfirm(false);
                  }, "本次调用已确认，进度见运行记录")
                }
              />
            )}
          </>
        ))}
    </section>
  );
}
