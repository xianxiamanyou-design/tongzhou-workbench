import { useEffect, useState, useRef } from "react";
import { Popover } from "./layers.js";
import { api } from "./main.js";
import type { PendingQuestion } from "../../../packages/contracts/src/index.js";
import type { WorkInboxItem } from "../../../packages/contracts/src/project-work.js";
import type { PendingReminder } from "../../../packages/contracts/src/pending-inbox.js";
import { Trash2 } from "lucide-react";
function GoalControl({
  goal,
  act,
}: {
  goal: { id: string; runCount: number; maxSteps: number; title: string };
  act: (url: string, body: unknown) => Promise<void>;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <button ref={trigger} onClick={() => setOpen(!open)} aria-expanded={open}>
        Goal · {goal.runCount}/{goal.maxSteps}
      </button>
      <Popover
        open={open}
        onClose={() => setOpen(false)}
        anchor={trigger}
        label="当前 Goal 控制"
      >
        <strong>{goal.title}</strong>
        <p>暂停后续允许当前步骤结束；立即停止会撤销工具访问并请求终止。</p>
        <button
          onClick={() =>
            void act(`/goals/${goal.id}/control`, { action: "pause" })
          }
        >
          暂停后续
        </button>
        <button
          onClick={() =>
            void act(`/goals/${goal.id}/control`, { action: "stop" })
          }
        >
          立即停止
        </button>
      </Popover>
    </>
  );
}
export function PendingActions({onOpen,onProjectCounts,projects=[]}:{onOpen?:(item:WorkInboxItem)=>void|Promise<void>;onProjectCounts?:(counts:Record<string,number>)=>void;projects?:{id:string;name:string}[]}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false),
    [data, setData] = useState<{
      questions: PendingQuestion[];
      approvals: any[];
      paused: any[];
      activeGoals?: {
        id: string;
        runCount: number;
        maxSteps: number;
        title: string;
      }[];
      grants?: { id: string; title: string }[];
      work?: WorkInboxItem[];
      reminders?: PendingReminder[]; removed?: PendingReminder[];
    }>({ questions: [], approvals: [], paused: [] }),
    [answers, setAnswers] = useState<Record<string, string>>({}),
    [error, setError] = useState(""), [removing, setRemoving] = useState(""), [undo, setUndo] = useState<PendingReminder>();
  const refresh = () =>
    api<typeof data>("/pending-actions")
      .then(setData)
      .catch(() => {});
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 5000);
    return () => clearInterval(timer);
  }, []);
  const act = async (url: string, body: unknown) => {
    try {
      await api(url, body);
      await refresh();
      setError("");
    } catch (e: any) {
      setError(e.message);
    }
  };
  const changeReminder = async (item: PendingReminder, restore = false) => {
    setRemoving(item.id); setError("");
    try {
      await api(`/pending-actions/${restore ? "restore" : "dismiss"}`, {itemId:item.id, fingerprint:item.fingerprint});
      setUndo(restore ? undefined : item); await refresh();
    } catch(e: any) {setError(e.message); await refresh();}
    finally {setRemoving("");}
  };
  const removeButton = (itemId: string) => {
    const item = data.reminders?.find(r=>r.id===itemId);
    return item && <button className="pending-remove" disabled={Boolean(removing)} title="只从自己的待办列表移除，不删除成果、停止任务或批准调用；可恢复" onClick={()=>void changeReminder(item)}><Trash2 size={14}/>删除待办</button>;
  };
  const count =
    data.questions.length +
    data.approvals.length +
    data.paused.length +
    (data.grants?.length ?? 0) + (data.work?.length ?? 0);
  useEffect(() => {
    const counts:Record<string,number> = {};
    for (const item of [...data.questions, ...data.paused, ...(data.work ?? [])]) {
      if (typeof item.projectId === "string") counts[item.projectId] = (counts[item.projectId] ?? 0) + 1;
    }
    onProjectCounts?.(counts);
  }, [data, onProjectCounts]);
  return (
    <div
      className="pending-entry"
      onKeyDown={(e) => {
        if (e.key === "Escape") setOpen(false);
      }}
    >
      <button ref={trigger} onClick={() => setOpen(!open)} aria-expanded={open}>
        待我处理{count ? ` · ${count}` : ""}
      </button>
      {data.activeGoals?.map((g) => (
        <GoalControl key={g.id} goal={g} act={act} />
      ))}
      <Popover
        open={open}
        onClose={() => setOpen(false)}
        anchor={trigger}
        label="待我处理"
      >
        <div className="pending-content">
          <header className="pending-heading"><div><h2>待我处理</h2><small>{count} 项事项 · 已读不代表批准或完成</small></div><button onClick={() => setOpen(false)}>收起</button></header>
          {error && <p role="status">{error}</p>}
          {undo && <p className="pending-undo" role="status">已从你的待办移除。<button disabled={Boolean(removing)} onClick={()=>void changeReminder(undo,true)}>撤销</button></p>}
          {!count && <p>暂时没有待处理事项。</p>}
          {data.work?.map(w=><section key={w.id} className="pending-card" data-kind={w.kind}><div className="pending-meta"><span className="pending-kind">{{work:"工作项",acceptance:"成果待验收",comment:"成果意见",handoff:"外部交接"}[w.kind]}</span><span>{w.read?"已读 · 未处理":"● 未读"}</span></div><h3>{w.title.length > 52 ? `${w.title.slice(0,52)}…` : w.title}</h3><small>{projects.find(p=>p.id===w.projectId)?.name ?? `项目 ${w.projectId.slice(0,8)}`} · 事项 {w.targetId.slice(0,8)}</small>{w.title.length > 52 && <details className="pending-detail"><summary>展开完整内容</summary><p>{w.title}</p></details>}<div className="pending-card-actions">
            {!w.read&&<button onClick={()=>void act("/work-inbox/read",{itemId:w.id})}>标为已读</button>}
            <button onClick={()=>{setOpen(false);void Promise.resolve(onOpen?.(w)).catch(e=>setError(e.message));}}>打开此事项</button>
            {removeButton(w.id)}
          </div></section>)}
          {data.grants?.map((g) => (
            <section key={g.id}>
              <h3>待确认持续授权 · {g.title}</h3>
              <p>
                请在此任务的“计划 ·
                Goal”里核对分工、输入和累计上限，再确认自己的 AI
                部分。此处不代为启动。
              </p>
              {removeButton(`grant:${g.id}`)}
            </section>
          ))}
          {data.questions.map((q) => (
            <section key={q.id}>
              <h3>AI 澄清问题</h3>
              <small>运行 {q.runId.slice(0, 8)} · 回答不授予新权限</small>
              {q.questions.map((item) => (
                <label key={item.id}>
                  {item.question}
                  {item.options?.map((o) => (
                    <button
                      type="button"
                      title={o.description}
                      key={o.label}
                      onClick={() =>
                        setAnswers({
                          ...answers,
                          [`${q.id}:${item.id}`]: o.label,
                        })
                      }
                    >
                      {o.label}
                    </button>
                  ))}
                  <input
                    value={answers[`${q.id}:${item.id}`] ?? ""}
                    onChange={(e) =>
                      setAnswers({
                        ...answers,
                        [`${q.id}:${item.id}`]: e.target.value,
                      })
                    }
                  />
                </label>
              ))}
              <button
                onClick={() =>
                  void act(
                    `/questions/${q.id}/answer`,
                    Object.fromEntries(
                      q.questions.map((i) => [
                        i.id,
                        { answers: [answers[`${q.id}:${i.id}`] ?? ""] },
                      ]),
                    ),
                  )
                }
              >
                提交答复
              </button>
              {removeButton(`question:${q.id}`)}
            </section>
          ))}
          {data.approvals.map((a) => (
            <section key={a.id}>
              <h3>工具授权：{a.action}</h3>
              <pre>{a.detail}</pre>
              <button
                onClick={() => void act(`/approvals/${a.id}`, { allow: true })}
              >
                允许这次操作
              </button>
              <button
                onClick={() => void act(`/approvals/${a.id}`, { allow: false })}
              >
                拒绝
              </button>
              {removeButton(`approval:${a.id}`)}
            </section>
          ))}
          {data.paused.map((g) => (
            <section key={g.id}>
              <h3>持续目标暂停 · {g.id.slice(0, 8)}</h3>
              <p>{g.reason}</p>
              <small>在对应任务的“计划 · Goal”中查看累计记录和继续条件。</small>
              {removeButton(`paused:${g.id}`)}
            </section>
          ))}
          {!!data.removed?.length && <details className="pending-removed"><summary>已删除的待办（{data.removed.length}）</summary><small>仅隐藏自己的提醒；原事项和审批仍保留。内容更新时会重新提醒。</small>{data.removed.map(item=><div key={item.id}><span>{item.title}</span><button disabled={Boolean(removing)} onClick={()=>void changeReminder(item,true)}>恢复待办</button></div>)}</details>}
        </div>
      </Popover>
    </div>
  );
}
