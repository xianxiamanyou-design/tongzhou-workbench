import { useEffect, useState, useRef } from "react";
import { api } from "./main.js";
import type {
  WorkItem,
  WorkSource,
  WorkCategory,
} from "../../../packages/contracts/src/project-work.js";
import type { Task } from "../../../packages/contracts/src/index.js";
import "./project-work.css";
export const workChanged = () =>
  window.dispatchEvent(new Event("relay-project-work"));
export const workLabels = {
  todo: "待办",
  doing: "进行中",
  acceptance: "待验收",
  done: "已完成",
};
const categoryLabels: Record<WorkCategory, string> = {
  main: "主线", blocker: "阻塞", efficiency: "提效", quality: "质量", later: "以后处理",
};
export function useWorkRefresh(refresh: () => void) {
  useEffect(() => {
    window.addEventListener("relay-project-work", refresh);
    return () => window.removeEventListener("relay-project-work", refresh);
  }, [refresh]);
}
export function WorkSidebar({
  projectId,
  onOpen,
}: {
  projectId: string;
  onOpen: () => void;
}) {
  const [items, setItems] = useState<WorkItem[]>([]);
  useEffect(() => {
    let alive = true;
    const refresh = () =>
      void api<WorkItem[]>(`/projects/${projectId}/work-items`)
        .then((v) => {
          if (alive) setItems(v);
        })
        .catch(() => {
          if (alive) setItems([]);
        });
    refresh();
    window.addEventListener("relay-project-work", refresh);
    return () => {
      alive = false;
      window.removeEventListener("relay-project-work", refresh);
    };
  }, [projectId]);
  return (
    <div className="work-sidebar">
      <button onClick={onOpen}>
        项目推进{" "}
        <span>{items.filter((i) => i.state !== "done").length} 项待办</span>
      </button>
      {items
        .filter((i) => i.state !== "done")
        .slice(0, 4)
        .map((i) => (
          <button key={i.id} className="work-sidebar-item" onClick={onOpen}>
            <span title={i.title}>{i.title}</span>
            <small>{i.blocker ? "受阻" : workLabels[i.state]}</small>
          </button>
        ))}
    </div>
  );
}
export function WorkBoard({
  projectId,
  userId,
  owner,
  tasks,
  members,
  source,
  onChooseTask,
  onPrepareTask,
  focusId,
  focusSignal,
}: {
  projectId: string;
  userId: string;
  owner: boolean;
  tasks: Task[];
  members: { id: string; username: string }[];
  source?: WorkSource;
  onChooseTask: (id: string) => void;
  onPrepareTask: (item: WorkItem) => void;
  focusId?: string;
  focusSignal?: number;
}) {
  const [items, setItems] = useState<WorkItem[]>([]),
    [title, setTitle] = useState(""),
    [description, setDescription] = useState(""),
    [criteria, setCriteria] = useState(""),
    [assignee, setAssignee] = useState(""),
    [priority, setPriority] = useState("normal"),
    [category, setCategory] = useState<WorkCategory>("main"),
    [filter, setFilter] = useState("active"),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const [sourceChoice, setSourceChoice] = useState<WorkSource | undefined>(
    source,
  );
  const createId = useRef(crypto.randomUUID());
  const [sources, setSources] = useState<
    (WorkSource & { title: string; text: string })[]
  >([]);
  const [overview, setOverview] = useState<{
    remaining: number;
    blocked: WorkItem[];
    adopted: { taskId: string; title: string; versionId: string }[];
  }>();
  const refresh = () =>
    api<WorkItem[]>(`/projects/${projectId}/work-items`).then(setItems);
  useEffect(() => {
    let alive = true;
    const load = () => {
      void Promise.all([
        api<WorkItem[]>(`/projects/${projectId}/work-items`),
        api<typeof sources>(`/projects/${projectId}/work-sources`),
        api<typeof overview>(`/projects/${projectId}/work-overview`),
      ])
        .then(([items, sources, overview]) => {
          if (alive) {
            setItems(items);
            setSources(sources);
            setOverview(overview);
          }
        })
        .catch((e) => {
          if (alive) setError(e.message);
        });
    };
    load();
    window.addEventListener("relay-project-work", load);
    return () => {
      alive = false;
      window.removeEventListener("relay-project-work", load);
    };
  }, [projectId]);
  useEffect(() => setSourceChoice(source), [source?.id]);
  useEffect(()=>{
    if(!focusId)return;
    setFilter("all");
    requestAnimationFrame(()=>document.getElementById(`work-item-${focusId}`)?.scrollIntoView({block:"center"}));
  },[focusId,focusSignal,items.length]);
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
    <section className="project-work-panel" aria-label="项目工作项">
      <header>
        <h2>项目推进</h2>
        <small>安排人的工作；不会启动 AI</small>
      </header>
      {overview && (
        <details>
          <summary>
            项目接续 · {overview.remaining} 项未完成 · {overview.blocked.length}{" "}
            项受阻
          </summary>
          <p>以下概况来自已有记录，不调用 AI。</p>
          {overview.adopted.map((a) => (
            <button key={a.taskId} onClick={() => onChooseTask(a.taskId)}>
              {a.title} · 已采纳 {a.versionId.slice(0, 8)}
            </button>
          ))}
          {!overview.adopted.length && <small>尚无正式采纳成果</small>}
          {overview.blocked.map((w) => (
            <p key={w.id}>
              {w.title}：{w.blocker}
            </p>
          ))}
        </details>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void act(async () => {
            await api(`/projects/${projectId}/work-items`, {
              clientId: createId.current,
              title,
              description,
              criteria,
              priority,
              category,
              assigneeId: assignee || undefined,
              source: sourceChoice,
            });
            createId.current = crypto.randomUUID();
            setTitle("");
            setDescription("");
            setCriteria("");
            setCategory("main");
            setSourceChoice(undefined);
          });
        }}
      >
        <div className="work-inline">
          <input
            aria-label="工作项标题"
            placeholder="接下来要做什么？"
            value={title}
            maxLength={120}
            onChange={(e) => setTitle(e.target.value)}
          />
          <button disabled={busy || !title.trim()}>加入清单</button>
        </div>
        {sourceChoice && (
          <small>
            引用 {sourceChoice.kind} · {sourceChoice.id.slice(0, 8)}{" "}
            <button type="button" onClick={() => setSourceChoice(undefined)}>
              移除引用
            </button>
          </small>
        )}
        <details>
          <summary>说明、负责人和优先级（可选）</summary>
          {!!sources.length && (
            <label>
              从计划、审阅或浏览器报告引用
              <select
                value={sourceChoice?.id ?? ""}
                onChange={(e) => {
                  const s = sources.find((s) => s.id === e.target.value);
                  setSourceChoice(s ? { kind: s.kind, id: s.id } : undefined);
                  if (s && !description) setDescription(s.text);
                }}
              >
                <option value="">不引用</option>
                {sources.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.title}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label>
            说明
            <textarea
              aria-label="工作项说明"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              maxLength={8000}
            />
          </label>
          <label>
            验收条件
            <textarea
              aria-label="工作项验收条件"
              value={criteria}
              onChange={(e) => setCriteria(e.target.value)}
              maxLength={4000}
            />
          </label>
          <label>
            负责人
            <select
              value={assignee}
              onChange={(e) => setAssignee(e.target.value)}
            >
              <option value="">暂不分配</option>
              {members
                .filter((m) => owner || m.id === userId)
                .map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.username}
                  </option>
                ))}
            </select>
          </label>
          <label>
            与当前目标的关系
            <select aria-label="工作项分类" value={category} onChange={e=>setCategory(e.target.value as WorkCategory)}>
              {Object.entries(categoryLabels).map(([value,label])=><option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          <label>
            优先级
            <select
              value={priority}
              onChange={(e) => setPriority(e.target.value)}
            >
              <option value="normal">普通</option>
              <option value="high">优先</option>
              <option value="low">稍后</option>
            </select>
          </label>
        </details>
      </form>
      {error && <p role="alert">{error}</p>}
      <div className="work-inline">
        <select
          aria-label="筛选工作项"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        >
          <option value="active">未完成</option>
          <option value="mine">由我负责</option>
          <option value="all">全部</option>
          <option value="blocked">有阻碍</option>
        </select>
        <button onClick={() => void act(refresh)} disabled={busy}>
          刷新
        </button>
      </div>
      <div className="work-board">
        {Object.entries(workLabels).map(([state, label]) => (
          <section key={state} className="work-column">
            <h3>{label}</h3>
            {items
              .filter(
                (w) =>
                  w.state === state &&
                  (filter === "all" ||
                    (filter === "mine" && w.assigneeId === userId) ||
                    (filter === "blocked" && (w.blocker || w.prerequisiteIds?.some(id=>items.find(p=>p.id===id)?.state!=="done"))) ||
                    (filter === "active" && w.state !== "done")),
              )
              .map((w) => (
                <WorkCard
                  key={`${w.id}:${w.revision}`}
                  item={w}
                  items={items}
                  members={members}
                  owner={owner}
                  userId={userId}
                  tasks={tasks}
                  disabled={busy}
                  onChange={(patch) =>
                    act(() =>
                      api(`/work-items/${w.id}`, {
                        ...patch,
                        revision: w.revision,
                      }),
                    )
                  }
                  onChooseTask={onChooseTask}
                  onPrepareTask={onPrepareTask}
                  focused={focusId===w.id}
                />
              ))}
            {!items.some((w) => w.state === state) && <small>暂无工作项</small>}
          </section>
        ))}
      </div>
      <details>
        <summary>把已有任务加入清单</summary>
        {tasks.map((t) => (
          <button
            key={t.id}
            disabled={busy || items.some((w) => w.taskIds.includes(t.id))}
            onClick={() =>
              void act(() =>
                api(`/projects/${projectId}/work-items`, {
                  clientId: crypto.randomUUID(),
                  title: t.title,
                  taskIds: [t.id],
                  source: { kind: "task", id: t.id },
                }),
              )
            }
          >
            {t.title}
          </button>
        ))}
      </details>
    </section>
  );
}
function WorkCard({
  item: w,
  items,
  members,
  owner,
  userId,
  tasks,
  disabled,
  onChange,
  onChooseTask,
  onPrepareTask,
  focused,
}: {
  item: WorkItem;
  items: WorkItem[];
  members: { id: string; username: string }[];
  owner: boolean;
  userId: string;
  tasks: Task[];
  disabled: boolean;
  onChange: (patch: any) => Promise<void>;
  onChooseTask: (key: string) => void;
  onPrepareTask: (item: WorkItem) => void;
  focused?: boolean;
}) {
  const [title, setTitle] = useState(w.title),
    [description, setDescription] = useState(w.description),
    [criteria, setCriteria] = useState(w.criteria),
    [blocker, setBlocker] = useState(w.blocker),
    [category, setCategory] = useState<WorkCategory>(w.category ?? "main"),
    [prerequisiteIds, setPrerequisiteIds] = useState(w.prerequisiteIds ?? []),
    [relatedIds, setRelatedIds] = useState(w.relatedIds ?? []),
    [relationsVisible, setRelationsVisible] = useState(Boolean(focused)),
    [linked, setLinked] = useState(w.taskIds[0] ?? "");
  const canEdit =
    owner ||
    (w.state !== "done" &&
      (w.assigneeId === userId || (!w.assigneeId && w.authorId === userId)));
  return (
    <article id={`work-item-${w.id}`} className="work-card" data-pending-focus={focused || undefined}>
      <strong>{w.title}</strong>
      <small>{categoryLabels[w.category ?? "main"]}</small>
      <small>
        {members.find((m) => m.id === w.assigneeId)?.username ??
          (w.assigneeId ? "原负责人已离开" : "未认领")}{" "}
        ·{" "}
        {w.priority === "high"
          ? "优先"
          : w.priority === "low"
            ? "稍后"
            : "普通"}
      </small>
      {w.blocker && <p role="note">受阻：{w.blocker}</p>}
      {!!w.prerequisiteIds?.length && <div aria-label={`${w.title}前置事项`}>
        {w.prerequisiteIds.map(id=>{const prior=items.find(p=>p.id===id);return <p key={id} role="note">
          {prior?.state==="done"?"前置已完成":"等待前置"}：{prior?.title??"事项已不可取得"}
        </p>;})}
      </div>}
      {!!w.relatedIds?.length && <p>相关事项：{w.relatedIds.map(id=>items.find(p=>p.id===id)?.title??"事项已不可取得").join("、")}</p>}
      {canEdit && (
        <button onClick={() => onPrepareTask(w)}>用此项准备 AI 任务</button>
      )}
      {w.taskIds.map((key) => (
        <button key={key} onClick={() => onChooseTask(key)}>
          打开 {tasks.find((t) => t.id === key)?.title ?? "关联任务"}
        </button>
      ))}
      {!w.assigneeId && !owner && (
        <button
          disabled={disabled}
          onClick={() => void onChange({ assigneeId: userId })}
        >
          我来负责
        </button>
      )}
      {canEdit && (
        <label>
          进度
          <select
            aria-label={`${w.title}进度`}
            value={w.state}
            disabled={disabled}
            onChange={(e) => void onChange({ state: e.target.value })}
          >
            {Object.entries(workLabels)
              .filter(([s]) => owner || s !== "done")
              .map(([s, label]) => (
                <option key={s} value={s}>
                  {label}
                </option>
              ))}
          </select>
        </label>
      )}
      <details open={focused || undefined} onToggle={event=>setRelationsVisible(event.currentTarget.open)}>
        <summary>详情与调整</summary>
        {w.source && (
          <small>
            来源：{w.source.kind} · {w.source.id}
          </small>
        )}
        {canEdit ? (
          <>
            <label>
              标题
              <input
                value={title}
                maxLength={120}
                onChange={(e) => setTitle(e.target.value)}
              />
            </label>
            <label>
              说明
              <textarea
                aria-label={`${w.title}工作项说明`}
                value={description}
                maxLength={8000}
                onChange={(e) => setDescription(e.target.value)}
              />
            </label>
            <label>
              验收条件
              <textarea
                aria-label={`${w.title}工作项验收条件`}
                value={criteria}
                maxLength={4000}
                onChange={(e) => setCriteria(e.target.value)}
              />
            </label>
            <label>
              工作项分类
              <select aria-label={`${w.title}分类`} value={category} onChange={e=>setCategory(e.target.value as WorkCategory)}>
                {Object.entries(categoryLabels).map(([value,label])=><option key={value} value={value}>{label}</option>)}
              </select>
            </label>
            {relationsVisible&&<><fieldset className="work-relation-options"><legend>需要先完成的事项</legend>
              {items.filter(p=>p.id!==w.id).map(p=><label key={p.id}>
                <input type="checkbox" checked={prerequisiteIds.includes(p.id)}
                  aria-label={`${w.title}等待${p.title}`} onChange={e=>setPrerequisiteIds(e.target.checked?[...prerequisiteIds,p.id]:prerequisiteIds.filter(id=>id!==p.id))}/>
                {p.title}
              </label>)}
              {items.length<2&&<small>先添加另一项工作，再选择前置事项。</small>}
            </fieldset>
            <fieldset className="work-relation-options"><legend>相关事项（不阻塞主线）</legend>
              {items.filter(p=>p.id!==w.id).map(p=><label key={p.id}>
                <input type="checkbox" checked={relatedIds.includes(p.id)}
                  aria-label={`${w.title}关联${p.title}`} onChange={e=>setRelatedIds(e.target.checked?[...relatedIds,p.id]:relatedIds.filter(id=>id!==p.id))}/>
                {p.title}
              </label>)}
            </fieldset></>}
            <small>关系只组织工作清单，不会自动增加 AI 调用或改变验收结果。</small>
            <label>
              阻碍原因
              <input
                value={blocker}
                maxLength={2000}
                placeholder="没有阻碍则留空"
                onChange={(e) => setBlocker(e.target.value)}
              />
            </label>
            <label>
              关联执行任务
              <select
                value={linked}
                onChange={(e) => setLinked(e.target.value)}
              >
                <option value="">不关联</option>
                {tasks.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.title}
                  </option>
                ))}
              </select>
            </label>
            {owner && (
              <label>
                分配负责人
                <select
                  aria-label={`${w.title}负责人`}
                  value={w.assigneeId ?? ""}
                  onChange={(e) =>
                    void onChange({ assigneeId: e.target.value || null })
                  }
                >
                  <option value="">暂不分配</option>
                  {members.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.username}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <button
              disabled={disabled || !title.trim()}
              onClick={() =>
                void onChange({
                  title,
                  description,
                  criteria,
                  blocker,
                  category,
                  prerequisiteIds,
                  relatedIds,
                  taskIds: linked
                    ? [
                        linked,
                        ...w.taskIds.filter((id) => id !== linked).slice(0, 19),
                      ]
                    : [],
                })
              }
            >
              保存调整
            </button>
          </>
        ) : (
          <>
            <p>{w.description || "未填写说明"}</p>
            <p>{w.criteria || "未填写完成标准"}</p>
          </>
        )}
      </details>
    </article>
  );
}
