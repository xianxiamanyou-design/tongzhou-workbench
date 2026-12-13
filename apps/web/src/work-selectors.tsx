import { useEffect, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  BookOpen,
  Check,
  ChevronDown,
  Search,
  X,
} from "lucide-react";
import { api } from "./main.js";
import { ModalPanel, Popover } from "./layers.js";
import { SkillsPanel, type SkillItem } from "./skills-ui.js";
import type {
  WorkSelection,
  ModelOrder,
} from "../../../packages/contracts/src/work-conversations.js";
import type { ReasoningEffort } from "../../../packages/contracts/src/index.js";
import {
  groupWorkAgents,
  workDeviceLabel,
  type WorkModelOption,
} from "./work-agent-catalog.js";
export type WorkCatalog = {
  groups: { id: string; label: string; options: WorkModelOption[] }[];
  order: ModelOrder;
  defaultSelection?: WorkSelection;
};
export function WorkModelPicker({
  projectId,
  value,
  onChange,
  onDefault,
  onManage,
  onExternal,
  onLabel,
  disabled = false,
}: {
  projectId: string;
  value?: WorkSelection;
  onChange: (value: WorkSelection) => void;
  onDefault?: () => void;
  onManage?: () => void;
  onExternal?: () => void;
  onLabel?: (label:string)=>void;
  disabled?: boolean;
}) {
  const [data, setData] = useState<WorkCatalog>(),
    [open, setOpen] = useState(false),
    [query, setQuery] = useState(""),
    [notice, setNotice] = useState(""),
    [saving, setSaving] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  const load = async () =>
    setData(await api<WorkCatalog>(`/projects/${projectId}/work-models`));
  useEffect(() => {
    let valid = true;
    void api<WorkCatalog>(`/projects/${projectId}/work-models`)
      .then((d) => {
        if (valid) setData(d);
      })
      .catch((e) => {
        if (valid) setNotice(e.message);
      });
    return () => {
      valid = false;
    };
  }, [projectId, open]);
  const groups =
    data?.groups.map((g) => ({
      ...g,
      agents: groupWorkAgents(g.options, data.order.mode),
    })) ?? [];
  const connection = groups
    .flatMap((g) => g.agents)
    .find((c) => c.id === value?.connectionId);
  const model = connection?.models.find((m) => m.model === value?.model);
  const selectedLabel=connection?`${connection.name} · ${model?.label ?? value?.model ?? "选择模型"}`:value?.model??"选择 AI 与模型";
  useEffect(()=>{onLabel?.(selectedLabel);},[selectedLabel,onLabel]);
  async function order(mode: ModelOrder["mode"], keys: string[] = []) {
    if (!data) return;
    setSaving(true);
    setNotice("");
    try {
      await api(`/projects/${projectId}/work-model-order`, {
        revision: data.order.revision,
        mode,
        keys,
      });
      await load();
    } catch (e: any) {
      setNotice(e.message);
    } finally {
      setSaving(false);
    }
  }
  function move(groupId: string, id: string, delta: number) {
    const group = groups.find((g) => g.id === groupId);
    if (!group) return;
    const agents = [...group.agents],
      i = agents.findIndex((c) => c.id === id),
      j = i + delta;
    if (i < 0 || j < 0 || j >= agents.length) return;
    [agents[i], agents[j]] = [agents[j], agents[i]];
    void order(
      "custom",
      groups.flatMap((g) =>
        (g.id === groupId ? agents : g.agents).flatMap((c) =>
          c.models.map((m) => m.key),
        ),
      ),
    );
  }
  return (
    <>
      <button
        ref={ref}
        className="work-model-trigger"
        disabled={disabled}
        aria-expanded={open}
        aria-label="选择工作 AI 和模型"
        onClick={() => setOpen(!open)}
      >
        <span>
          {connection
            ? `${connection.name} · ${model?.label ?? value?.model ?? "选择模型"}`
            : (value?.model ?? "选择 AI 与模型")}
        </span>
        <ChevronDown size={14} />
      </button>
      <Popover
        open={open}
        anchor={ref}
        onClose={() => setOpen(false)}
        label="工作模型选择"
        className="work-model-popover"
      >
        <header>
          <strong>先选 Agent，再选模型</strong>
          <small>区分所有者与执行设备；选择不会调用模型</small>
        </header>
        {notice && <p role="alert">{notice}</p>}
        <label className="selector-search">
          <Search size={15} />
          <input
            aria-label="搜索工作模型"
            placeholder="查找 Agent、队友、设备或模型"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <label>
          Agent 排序
          <select
            aria-label="工作模型排序"
            disabled={saving}
            value={data?.order.mode ?? "added"}
            onChange={(e) =>
              void order(
                e.target.value as ModelOrder["mode"],
                groups.flatMap((g) =>
                  g.agents.flatMap((c) => c.models.map((m) => m.key)),
                ),
              )
            }
          >
            <option value="added">加入顺序</option>
            <option value="usage">本项目使用次数</option>
            <option value="custom">自定义顺序</option>
          </select>
        </label>
        <div className="model-group-list">
          {groups.map((g) => (
            <section key={g.id}>
              <h4>{g.label}</h4>
              {g.agents
                .filter((c) =>
                  `${c.name} ${c.ownerName} ${workDeviceLabel(c.deviceId)} ${c.models.map((m) => m.label + " " + m.model).join(" ")}`
                    .toLowerCase()
                    .includes(query.toLowerCase()),
                )
                .map((c) => (
                  <div className="work-model-option" key={c.id}>
                    <button
                      aria-label={`选择 Agent ${c.name} · ${c.ownerName ?? "所有者"} · ${workDeviceLabel(c.deviceId)}`}
                      disabled={!c.models.some((m) => m.ready)}
                      aria-pressed={connection?.id === c.id}
                      onClick={() => {
                        const selected =
                          c.models.find(
                            (m) =>
                              m.model ===
                              (c.id === value?.connectionId
                                ? value.model
                                : c.defaultModel),
                          ) ?? c.models[0];
                        if (selected)
                          onChange({
                            connectionId: c.id,
                            model: selected.model,
                            ...(c.id === value?.connectionId
                              ? { effort: value.effort }
                              : {}),
                          });
                      }}
                    >
                      <span>
                        <strong>{c.name}</strong>
                        <small>
                          {c.ownerName ?? "所有者"} ·{" "}
                          {workDeviceLabel(c.deviceId)} · {c.models.length}{" "}
                          个模型 · {c.uses} 次
                        </small>
                      </span>
                      {connection?.id === c.id && <Check size={15} />}
                    </button>
                    {data?.order.mode === "custom" && (
                      <span className="model-move">
                        <button
                          disabled={saving || g.agents.indexOf(c) === 0}
                          aria-label={`上移 ${c.name}`}
                          onClick={() => move(g.id, c.id, -1)}
                        >
                          <ArrowUp size={13} />
                        </button>
                        <button
                          disabled={
                            saving ||
                            g.agents.indexOf(c) === g.agents.length - 1
                          }
                          aria-label={`下移 ${c.name}`}
                          onClick={() => move(g.id, c.id, 1)}
                        >
                          <ArrowDown size={13} />
                        </button>
                      </span>
                    )}
                  </div>
                ))}
            </section>
          ))}
        </div>
        {!groups.length && (
          <p>暂无已授权连接。请连接所有者在“我的 AI”授权此项目。</p>
        )}
        {connection && value && (
          <section className="work-agent-settings" aria-label="当前 Agent 配置">
            <strong>{connection.name}</strong>
            <small>
              {connection.ownerName} · {workDeviceLabel(connection.deviceId)}
            </small>
            <label>
              模型
              <select
                aria-label="工作模型"
                value={value.model}
                onChange={(e) =>
                  onChange({
                    connectionId: connection.id,
                    model: e.target.value,
                  })
                }
              >
                {connection.models.map((m) => (
                  <option key={m.model} value={m.model} disabled={!m.ready}>
                    {m.label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              思考强度
              <select
                aria-label="工作思考强度"
                value={value.effort ?? ""}
                disabled={!model?.efforts.length}
                onChange={(e) =>
                  onChange({
                    ...value,
                    effort: (e.target.value as ReasoningEffort) || undefined,
                  })
                }
              >
                <option value="">运行时默认</option>
                {model?.efforts.map((e) => (
                  <option key={e} value={e}>
                    {e}
                  </option>
                ))}
              </select>
            </label>
            {!model?.efforts.length && (
              <small>此模型未提供可选择的思考档位；不推测档位。</small>
            )}
            <div className="work-agent-actions">
              {onDefault && (
                <button
                  onClick={() => {
                    onDefault();
                    setOpen(false);
                  }}
                >
                  设为项目默认 AI 与模型
                </button>
              )}
              <button onClick={() => setOpen(false)}>使用此配置</button>
            </div>
          </section>
        )}
        <section className="work-agent-support">
          <strong>找不到需要的助手？</strong>
          {onManage && (
            <button
              onClick={() => {
                setOpen(false);
                onManage();
              }}
            >
              管理连接与项目授权
            </button>
          )}
          {onExternal && (
            <button
              onClick={() => {
                setOpen(false);
                onExternal();
              }}
            >
              豆包 · 人工交接
            </button>
          )}
          <small>
            已检查不等于已授权：共享项目须在“我的 AI”编辑连接并勾选本项目，
            未授权的连接不会出现在此列表。个人项目默认可使用自己的已检查连接。
          </small>
          <small>
            豆包通过任务包和成果导回协作，不自动调用；设备文稿试用与本机执行范围分别检查。
          </small>
        </section>
      </Popover>
    </>
  );
}
export function SkillPicker({
  projectId,
  selected,
  onChange,
  disabled = false,
}: {
  projectId: string;
  selected: string[];
  onChange: (ids: string[]) => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false),
    [manage, setManage] = useState(false),
    [items, setItems] = useState<SkillItem[]>([]),
    [query, setQuery] = useState(""),
    [notice, setNotice] = useState("");
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (open)
      void api<SkillItem[]>(`/skills?projectId=${projectId}`)
        .then(setItems)
        .catch((e) => setNotice(e.message));
  }, [projectId, open, manage]);
  return (
    <>
      <button
        ref={ref}
        className="work-skill-trigger"
        disabled={disabled}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <BookOpen size={15} />
        Skill{selected.length ? ` · ${selected.length}` : ""}
      </button>
      <Popover
        open={open}
        anchor={ref}
        onClose={() => setOpen(false)}
        label="本次工作 Skill"
        className="work-skill-popover"
      >
        <header>
          <strong>选用工作方法</strong>
          <small>固定选中版本，最多五份；不执行脚本或授予额外权限。</small>
        </header>
        {notice && <p role="alert">{notice}</p>}
        <input
          aria-label="查找 Skill"
          placeholder="查找 Skill"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {items
          .filter((s) => `${s.name} ${s.version.category}`.includes(query))
          .map((s) => {
            const key = s.publishedVersionId ?? s.currentVersionId,
              v = s.versions.find((v) => v.id === key)!,
              unavailable =
                s.state !== "active" ||
                v.compatibility !== "compatible" ||
                (!!s.projectId && !s.publishedVersionId);
            return (
              <label className="skill-pick-row" key={s.id}>
                <input
                  type="checkbox"
                  checked={selected.includes(key)}
                  disabled={
                    unavailable ||
                    (selected.length >= 5 && !selected.includes(key))
                  }
                  onChange={(e) =>
                    onChange(
                      e.target.checked
                        ? [...selected, key]
                        : selected.filter((k) => k !== key),
                    )
                  }
                />
                <span>
                  <strong>{s.name}</strong>
                  <small>
                    {unavailable
                      ? "未发布、停用或含不支持的能力"
                      : s.projectId
                        ? "项目发布版本"
                        : "我的私人版本"}{" "}
                    · {v.hash.slice(0, 8)}
                  </small>
                </span>
              </label>
            );
          })}
        {!items.length && (
          <p>还没有可用 Skill。先导入，项目 Skill 需负责人发布。</p>
        )}
        {selected.some(
          (key) =>
            !items.some(
              (s) => (s.publishedVersionId ?? s.currentVersionId) === key,
            ),
        ) && (
          <p>保留了此前选定的固定版本，未自动跟随更新。可清空后重新选择。</p>
        )}
        <div className="member-actions">
          <button onClick={() => onChange([])} disabled={!selected.length}>
            清空选择
          </button>
          <button
            onClick={() => {
              setOpen(false);
              setManage(true);
            }}
          >
            管理 Skill
          </button>
        </div>
      </Popover>
      {manage && (
        <ModalPanel label="Skill 管理" onClose={() => setManage(false)}>
          <div className="drawer-heading">
            <h2>Skill 管理</h2>
            <button
              aria-label="关闭 Skill 管理"
              onClick={() => setManage(false)}
            >
              <X size={17} />
            </button>
          </div>
          <SkillsPanel projectId={projectId} />
        </ModalPanel>
      )}
    </>
  );
}
