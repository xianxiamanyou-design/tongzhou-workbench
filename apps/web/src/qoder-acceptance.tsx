import { useEffect, useState } from "react";
import type { ExecutionRequest, TaskDetail } from "../../../packages/contracts/src/index.js";
import { api } from "./main.js";
import { ConfirmRequestDialog } from "./confirm-request.js";

type Progress = {
  safetyReady: boolean;
  simulated: boolean;
  blocker: string | null;
  releaseState: string;
  exportChecked: boolean;
  canRelease: boolean;
  history: {id:string; current:boolean; createdAt:string; attempts:Attempt[]}[];
  steps: {
    step: string;
    title: string;
    goal: string;
    criteria: string;
    modelName: string;
    passed: boolean;
    state: string;
    requestId?: string;
    taskId?: string;
    attemptId?: string;
    executionState: string;
    canRetry: boolean;
    canVerifyCode: boolean;
    runId?: string;
    result?: Attempt;
  }[];
};
type Attempt = {id:string;step:string;taskId:string;createdAt:string;passed:boolean;reason:string;executionState:string;
  runId?:string;output:string;versionId?:string;requestedModel?:string;effectiveModel?:string;actualModel?:string;effectiveEffort?:string;diagnostic:unknown};
const labels: Record<string, string> = {
  queued: "准备中",
  running: "执行中",
  stopping: "请求停止中",
  unknown: "状态待核实",
  failed: "失败",
  stopped: "已停止",
  waiting_approval: "等待工具授权",
  succeeded: "成功结束",
  pending: "等待确认",
  not_started: "未开始",
  expired: "请求已过期",
  cancelled: "请求已撤销",
};
export function QoderAcceptancePanel({ checkedAt, product = "qoder" }: { checkedAt?: string; product?: "qoder" | "zcode" }) {
  const endpoint = "/" + product + "-acceptance";
  const label = product === "zcode" ? "ZCode" : "Qoder CN";
  const [progress, setProgress] = useState<Progress | null>(null);
  const [request, setRequest] = useState<ExecutionRequest | null>(null);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [watching, setWatching] = useState(false);
  const [opened, setOpened] = useState<Attempt | null>(null);
  const [artifact, setArtifact] = useState<TaskDetail | null>(null);
  const isWatching = (p: Progress) => p.steps.some(s => ["queued","running","waiting_approval","stopping"].includes(s.executionState));
  async function refresh() {
    const next = await api<Progress>(endpoint);
    setProgress(next);
    setWatching(isWatching(next));
  }
  useEffect(() => {
    let alive = true;
    void api<Progress>(endpoint)
      .then((p) => {
        if (alive) { setProgress(p); setWatching(isWatching(p)); }
      })
      .catch((e) => {
        if (alive) setNotice(e.message);
      });
    return () => {
      alive = false;
    };
  }, [checkedAt, product]);
  useEffect(() => {
    if (!watching) return;
    const timer = setInterval(() => {
      void refresh().catch((e) => {
        setNotice(e.message);
        setWatching(false);
      });
    }, 2000);
    return () => clearInterval(timer);
  }, [watching]);
  async function act(action: () => Promise<void>) {
    setBusy(true);
    setNotice("");
    try {
      await action();
      await refresh();
    } catch (e: any) {
      setNotice(e.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section aria-label={product==='zcode'?'ZCode 完整验收':'Qoder 完整验收'} className="product-check qoder-acceptance">
      <h3>完整验收后再开放</h3>
      <p>安装 → 登录 → 模型目录 → 运行时权限 → 四步真实验收 → 日常使用</p>
      {notice && <p role="status">{notice}</p>}
      {progress?.blocker && (
        <p role="note">
          当前阻碍：{progress.blocker} 不会通过放宽权限跳过检查。
        </p>
      )}
      <p>
        以下是固定非敏感样本。每一步先预览全文，再单独确认；不自动执行下一步或重试。
      </p>
      <ol>
        {progress?.steps.map((step, index) => (
          <li key={step.step}>
            <strong>{step.title}</strong>
            <p>执行：{labels[step.executionState] ?? step.executionState} · 验收：{step.passed ? "通过" : step.state}</p>
            <details>
              <summary>查看样本与模型</summary>
              <p>{step.goal}</p>
              <p>{step.criteria}</p>
              <p>
                计划入口／模型：{step.step === "review" ? "Codex" : "Qoder CN"}{" "}
                · {step.modelName}；无可用模型时停止，不自动替换。
              </p>
            </details>
            <button
              disabled={
                busy ||
                !progress.safetyReady ||
                step.passed ||
                Boolean(step.requestId && step.executionState !== "pending") ||
                (index > 0 && !progress.steps[index - 1].passed)
              }
              onClick={() =>
                void act(async () => {
                  setRequest(
                    await api<ExecutionRequest>(endpoint + "/prepare", {
                      step: step.step,
                    }),
                  );
                })
              }
            >
              预览第 {index + 1} 步
            </button>
            {step.canRetry && <button disabled={busy || !progress.safetyReady} onClick={() => void act(async () => {
              setRequest(await api<ExecutionRequest>(endpoint + "/retry", {
                step:step.step, previousAttemptId:step.attemptId, clientRequestId:crypto.randomUUID(),
              }));
            })}>重新预览这一步</button>}
            {step.result && <button disabled={busy} onClick={() => {setOpened(step.result!);setArtifact(null);}}>查看本次结果</button>}
            {step.runId && ["queued","running","waiting_approval"].includes(step.executionState) && <button disabled={busy} onClick={() => void act(async () => {
              await api(`/runs/${step.runId}/stop`,{}); setNotice("已请求停止，需等待实际结束；不会自动重试。");
            })}>请求停止</button>}
            {step.canVerifyCode && !step.passed && <button disabled={busy} onClick={() => void act(async () => {
              const result = await api(endpoint + "/verify-code",{});
              setNotice(result.passed ? "平台固定功能核验通过；未调用 AI。" : "平台固定功能核验未通过，请查看测试结果。");
            })}>运行平台固定功能核验（不调用 AI）</button>}
          </li>
        ))}
      </ol>
      <details><summary>历史尝试</summary>
        {progress?.history?.map(s => <section key={s.id}>
          <p>{s.current ? "当前配置" : "历史套件，不计入当前配置通过记录"} · {s.createdAt}</p>
          {s.attempts.map(a => <button key={a.id} onClick={() => {setOpened(a);setArtifact(null);}}>
            {a.step} · {a.createdAt} · {labels[a.executionState] ?? a.executionState} · {a.passed ? "通过" : a.reason}
          </button>)}
        </section>)}
      </details>
      {opened && <section aria-label="验收尝试结果">
        <h3>本次结果</h3><button onClick={() => {setOpened(null);setArtifact(null);}}>关闭结果</button>
        <p>运行：{opened.runId ?? "尚未启动"} · {opened.reason}</p>
        <p>请求模型：{opened.requestedModel ?? "未知"}；会话配置：{opened.effectiveModel ?? "未知"}；生成模型：{opened.actualModel ?? "未知（未报告）"}；会话思考强度：{opened.effectiveEffort ?? "未知（未报告）"}</p>
        <pre>{opened.output || "尚无回答正文"}</pre>
        <button onClick={() => void act(async () => {await navigator.clipboard.writeText(JSON.stringify(opened.diagnostic,null,2));setNotice("已复制脱敏诊断；不含正文、认证路径或外部会话标识。");})}>复制脱敏诊断</button>
        <button disabled={busy} onClick={() => void act(async () => setArtifact(await api<TaskDetail>(`/tasks/${opened.taskId}`)))}>打开成果</button>
        {artifact && <>
          {artifact.versions.filter(v => v.id === opened.versionId).map(v => <section key={v.id}>
            <h4>固定版本 {v.id}</h4><p>校验：{v.hash}</p>
            {v.files.map(f => <details key={f.path}><summary>{f.path}</summary><pre>{f.content}</pre></details>)}
            <details><summary>修改差异与项目测试</summary><pre>{v.diff}</pre><p>{v.test.status} · 退出码 {String(v.test.exitCode)}</p><pre>{v.test.output}</pre></details>
            {v.platformAcceptance && <details><summary>平台固定功能验收：{v.platformAcceptance.test.status}</summary><p>版本校验：{v.platformAcceptance.test.codeHash}</p><pre>{v.platformAcceptance.test.output}</pre></details>}
            {artifact.reviews.filter(r=>r.versionId===v.id).map(r=><pre key={r.id}>{r.text}</pre>)}
            {!v.partial && <button disabled={busy || artifact.task.adoptedVersionId===v.id} onClick={() => void act(async () => {
              await api(`/tasks/${opened.taskId}/adopt`,{versionId:v.id,expectedAdoptedVersionId:artifact.task.adoptedVersionId ?? null});
              setArtifact(await api<TaskDetail>(`/tasks/${opened.taskId}`));setNotice("已人工采纳此版本。");
            })}>采纳此版本</button>}
            {artifact.task.adoptedVersionId===v.id && <button disabled={busy} onClick={() => void act(async () => {
              const result=await api(`/tasks/${opened.taskId}/export`,{});setNotice(`已导出新副本：${result.path}`);
            })}>导出已采纳版本</button>}
          </section>)}
        </>}
      </section>}
      <button disabled={busy} onClick={() => void act(refresh)}>
        刷新验收进度（不调用 AI）
      </button>
      <p>
        四步完成后，在验收项目中人工查看、采纳并导出代码版本，再核验导出副本。
      </p>
      <button
        disabled={busy || !progress?.steps.every((s) => s.passed)}
        onClick={() =>
          void act(async () => {
            await api(endpoint + "/verify-export", {});
            setNotice("导出副本独立测试及文件校验通过；没有调用 AI。");
          })
        }
      >
        核验已导出的副本
      </button>
      <button
        disabled={
          busy || !progress?.canRelease || progress.releaseState === "ready"
        }
        onClick={() =>
          void act(async () => {
            await api(endpoint + "/release", {});
            setNotice(
              "已启用日常使用。重新进入“我的 AI”可命名、选模型并授权项目。",
            );
          })
        }
      >
        启用日常使用
      </button>
      {request && (
        <ConfirmRequestDialog
          request={request}
          taskTitle={label + " 完整接入验收"}
          requester="本机所有者"
          ownerName="本机所有者"
          connectionName={
            request.agent === (product==='zcode'?'zcode':'qoder-cn')
              ? label + " 验收入口"
              : "Codex 只读审阅"
          }
          simulated={progress?.simulated ?? false}
          busy={busy}
          onClose={() => setRequest(null)}
          onConfirm={() =>
            void act(async () => {
              await api(`/requests/${request.id}/confirm`, {});
              setRequest(null);
              setWatching(true);
              setNotice("已启动这一项；后续步骤仍需你单独确认。");
            })
          }
        />
      )}
    </section>
  );
}
