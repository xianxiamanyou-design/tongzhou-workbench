import { useEffect, useState, useRef } from "react";
import { api } from "./main.js";
import type { ExternalHandoff } from "../../../packages/contracts/src/project-work.js";
import type {
  TaskDetail,
  SourceSnapshot,
} from "../../../packages/contracts/src/index.js";
import { workChanged } from "./project-work-ui.js";
export function ExternalHandoffPanel({
  detail,
  versionId,
  sources,
  refresh,
  onViewVersion,
  openSignal,
  initialInstructions,
  focusHandoffId,
}: {
  detail: TaskDetail;
  versionId: string;
  sources: SourceSnapshot[];
  refresh: () => Promise<unknown>;
  onViewVersion: (id: string) => void;
  openSignal?: number;
  initialInstructions?: string;
  focusHandoffId?: string;
}) {
  const panel = useRef<HTMLDetailsElement>(null);
  const preparation = useRef<HTMLDetailsElement>(null);
  const creation = useRef(crypto.randomUUID());
  const [list, setList] = useState<ExternalHandoff[]>([]),
    [selected, setSelected] = useState<ExternalHandoff>(),
    [preview, setPreview] = useState<any>(),
    [returnPreview, setReturnPreview] = useState<any>(),
    [instructions, setInstructions] = useState(""),
    [sourceIds, setSourceIds] = useState<string[]>([]),
    [skillIds, setSkillIds] = useState<string[]>([]),
    [skills, setSkills] = useState<any[]>([]),
    [files, setFiles] = useState<{ path: string; content: string }[]>([]),
    [model, setModel] = useState(""),
    [text, setText] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  useEffect(() => {
    if (openSignal && panel.current) {
      panel.current.open = true;
      if (preparation.current) preparation.current.open = true;
      if (initialInstructions !== undefined) setInstructions(initialInstructions);
    }
  }, [openSignal, initialInstructions]);
  const refreshList = () =>
    api<ExternalHandoff[]>(
      `/projects/${detail.task.projectId}/external-handoffs`,
    ).then((v) => setList(v.filter((h) => h.taskId === detail.task.id)));
  useEffect(() => {
    let alive = true;
    void api<ExternalHandoff[]>(
      `/projects/${detail.task.projectId}/external-handoffs`,
    )
      .then((v) => {
        if (alive) setList(v.filter((h) => h.taskId === detail.task.id));
      })
      .catch((e) => {
        if (alive) setError(e.message);
      });
    void api<any[]>(`/skills?projectId=${detail.task.projectId}`)
      .then((v) => {
        if (alive) setSkills(v);
      })
      .catch((e) => {
        if (alive) setError(e.message);
      });
    return () => {
      alive = false;
    };
  }, [detail.task.id]);
  useEffect(()=>{
    if(!focusHandoffId)return;
    let alive=true;
    void api<ExternalHandoff>(`/external-handoffs/${focusHandoffId}`).then(h=>{
      if(!alive)return;
      if(h.taskId!==detail.task.id)throw Error("交接不属于当前任务，请重新打开待办。");
      setSelected(h);setReturnPreview(undefined);
      if(panel.current)panel.current.open=true;
      panel.current?.scrollIntoView({block:"nearest"});
    }).catch(e=>{if(alive)setError(e.message);});
    return()=>{alive=false;};
  },[focusHandoffId,openSignal,detail.task.id]);
  useEffect(() => {
    setPreview(undefined);
  }, [versionId]);
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try {
      await fn();
      await refreshList();
      workChanged();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  const returnInput = () => ({
    revision: selected!.revision,
    files:
      detail.task.kind === "document"
        ? [{ path: "document.md", content: text }]
        : files,
    reportedModel: model,
  });
  const selectHandoff = async (key: string) => {
    setSelected(await api<ExternalHandoff>(`/external-handoffs/${key}`));
    setReturnPreview(undefined);
    setFiles([]);
    setText("");
    setModel("");
  };
  return (
    <details ref={panel} className="project-work-panel">
      <summary>豆包 · 人工交接</summary>
      <p className="handoff-warning">
        手动复制到你自己的豆包。平台不会登录、发送正文或读取豆包历史；会员不是
        API 额度。取消交接不能停止豆包中的工作。
      </p>
      <details ref={preparation}>
        <summary>准备一份新交接</summary>
        <small>
          起点：{versionId ? versionId.slice(0, 8) : "本任务初始文件"}
          。仅分享以下选中内容。
        </small>
        <label>
          补充要求
          <textarea
            value={instructions}
            onChange={(e) => {
              setInstructions(e.target.value);
              setPreview(undefined);
            }}
            maxLength={8000}
          />
        </label>
        {!!sources.length && (
          <fieldset>
            <legend>资料（可不选）</legend>
            {sources.map((s) => (
              <label key={s.id}>
                <input
                  type="checkbox"
                  checked={sourceIds.includes(s.id)}
                  onChange={(e) => {
                    setSourceIds(
                      e.target.checked
                        ? [...sourceIds, s.id]
                        : sourceIds.filter((i) => i !== s.id),
                    );
                    setPreview(undefined);
                  }}
                />
                {s.name}
              </label>
            ))}
          </fieldset>
        )}
        {!!skills.length && (
          <fieldset>
            <legend>已授权 Skill（固定当前版本）</legend>
            {skills
              .filter(
                (s) =>
                  s.state === "active" &&
                  s.version.compatibility === "compatible",
              )
              .map((s) => (
                <label key={s.id}>
                  <input
                    type="checkbox"
                    checked={skillIds.includes(s.version.id)}
                    onChange={(e) => {
                      setSkillIds(
                        e.target.checked
                          ? [...skillIds, s.version.id]
                          : skillIds.filter((i) => i !== s.version.id),
                      );
                      setPreview(undefined);
                    }}
                  />
                  {s.name}
                </label>
              ))}
          </fieldset>
        )}
        <button
          disabled={busy}
          onClick={() =>
            void act(async () =>
              setPreview(
                await api("/external-handoffs/preview", {
                  taskId: detail.task.id,
                  baseVersionId: versionId || undefined,
                  instructions,
                  sourceIds,
                  skillVersionIds: skillIds,
                }),
              ),
            )
          }
        >
          预览交接内容
        </button>
        {preview && (
          <>
            <pre>{preview.input}</pre>
            <button
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  const h = await api<ExternalHandoff>("/external-handoffs", {
                    clientId: creation.current,
                    previewHash: preview.inputHash,
                    input: preview.data,
                  });
                  setSelected(h);
                  creation.current = crypto.randomUUID();
                  setPreview(undefined);
                })
              }
            >
              确认保存交接包（不发送）
            </button>
          </>
        )}
      </details>
      <label>
        查看交接记录
        <select
          aria-label="交接记录"
          value={selected?.id ?? ""}
          onChange={(e) => {
            if (e.target.value) void act(() => selectHandoff(e.target.value));
            else setSelected(undefined);
          }}
        >
          <option value="">选择交接</option>
          {list.map((h) => (
            <option key={h.id} value={h.id}>
              {new Date(h.createdAt).toLocaleString()} ·{" "}
              {
                {
                  prepared: "已准备",
                  awaiting_return: "待导回",
                  returned: "已导回",
                  cancelled: "已取消",
                }[h.state]
              }
            </option>
          ))}
        </select>
      </label>
      {selected && (
        <>
          <small>
            交接包校验 {selected.inputHash.slice(0, 16)} · 约定文件{" "}
            {selected.allowedFiles.join("、")}
          </small>
          <details>
            <summary>查看固定任务包</summary>
            <pre>{selected.input}</pre>
          </details>
          <div className="work-inline">
            <button
              disabled={busy}
              onClick={() =>
                void act(() => navigator.clipboard.writeText(selected.input))
              }
            >
              复制任务包
            </button>
            <a href={`/api/external-handoffs/${selected.id}/download`}>
              下载任务包
            </a>
          </div>
          {["prepared", "awaiting_return"].includes(selected.state) && (
            <>
              <div className="work-inline">
                <button
                  disabled={busy}
                  onClick={() =>
                    void act(async () => {
                      const updated = await api<ExternalHandoff>(
                        `/external-handoffs/${selected.id}/state`,
                        {
                          revision: selected.revision,
                          state: "awaiting_return",
                        },
                      );
                      setSelected({
                        ...selected,
                        ...updated,
                        input: selected.input,
                      });
                      setReturnPreview(undefined);
                    })
                  }
                >
                  我已在豆包提交
                </button>
                <button
                  disabled={busy}
                  onClick={() =>
                    void act(async () => {
                      const updated = await api<ExternalHandoff>(
                        `/external-handoffs/${selected.id}/state`,
                        {
                          revision: selected.revision,
                          state: "cancelled",
                        },
                      );
                      setSelected({
                        ...selected,
                        ...updated,
                        input: selected.input,
                      });
                      setReturnPreview(undefined);
                    })
                  }
                >
                  取消这份交接
                </button>
              </div>
              {detail.task.kind === "document" ? (
                <label>
                  粘贴返回文稿
                  <textarea
                    aria-label="豆包返回文稿"
                    value={text}
                    maxLength={200000}
                    onChange={(e) => {
                      setText(e.target.value);
                      setReturnPreview(undefined);
                    }}
                  />
                </label>
              ) : (
                <div>
                  <label>
                    选择约定网页文件
                    <input
                      type="file"
                      multiple
                      aria-label="豆包返回文件"
                      onChange={(e) => {
                        const chosen = Array.from(e.target.files ?? []);
                        void act(async () => {
                          if (
                            chosen.length > 30 ||
                            chosen.some((f) => f.size > 256 * 1024)
                          )
                            throw Error(
                              "每次最多 30 份文本，每份不超过 256 KiB",
                            );
                          setFiles(
                            await Promise.all(
                              chosen.map(async (f) => ({
                                path: f.webkitRelativePath
                                  ? f.webkitRelativePath
                                      .split("/")
                                      .slice(1)
                                      .join("/")
                                  : selected.allowedFiles.filter(
                                        (path) =>
                                          path === f.name ||
                                          path.endsWith(`/${f.name}`),
                                      ).length === 1
                                    ? selected.allowedFiles.find(
                                        (path) =>
                                          path === f.name ||
                                          path.endsWith(`/${f.name}`),
                                      )!
                                    : f.name,
                                content: new TextDecoder("utf-8", {
                                  fatal: true,
                                }).decode(await f.arrayBuffer()),
                              })),
                            ),
                          );
                          setReturnPreview(undefined);
                        });
                      }}
                    />
                  </label>
                  {files.map((f, index) => (
                    <label key={index}>
                      返回文件 {index + 1} 对应位置
                      <select
                        aria-label={`返回文件 ${index + 1} 对应位置`}
                        value={f.path}
                        onChange={(e) => {
                          setFiles((current) =>
                            current.map((item, i) =>
                              i === index
                                ? { ...item, path: e.target.value }
                                : item,
                            ),
                          );
                          setReturnPreview(undefined);
                        }}
                      >
                        {!selected.allowedFiles.includes(f.path) && (
                          <option value={f.path}>
                            {f.path}（不在约定范围，请选择）
                          </option>
                        )}
                        {selected.allowedFiles.map((path) => (
                          <option key={path}>{path}</option>
                        ))}
                      </select>
                    </label>
                  ))}
                </div>
              )}
              <label>
                返回模型名（选填，标为用户提供）
                <input
                  value={model}
                  maxLength={100}
                  onChange={(e) => {
                    setModel(e.target.value);
                    setReturnPreview(undefined);
                  }}
                />
              </label>
              <button
                disabled={busy}
                onClick={() =>
                  void act(async () =>
                    setReturnPreview(
                      await api(
                        `/external-handoffs/${selected.id}/return-preview`,
                        returnInput(),
                      ),
                    ),
                  )
                }
              >
                预检返回内容与差异
              </button>
              {returnPreview && (
                <>
                  <small>
                    {returnPreview.conflict
                      ? "已有较新版本；本次保存会保留为独立分支，不覆盖新稿。"
                      : "保存为新版本，不覆盖原稿。"}
                  </small>
                  <pre>{returnPreview.diff || "文件内容没有变化"}</pre>
                  <button
                    disabled={busy}
                    onClick={() =>
                      void act(async () => {
                        const saved = await api<{ id: string }>(
                          `/external-handoffs/${selected.id}/return`,
                          {
                            previewHash: returnPreview.hash,
                            input: returnInput(),
                          },
                        );
                        await selectHandoff(selected.id);
                        await refresh();
                        onViewVersion(saved.id);
                      })
                    }
                  >
                    确认保存外部成果
                  </button>
                </>
              )}
            </>
          )}
          {selected.returnedVersionId && (
            <p>
              已保存独立版本 {selected.returnedVersionId.slice(0, 8)}
              。在成果区查看、审阅与采纳；内部用量未知。
            </p>
          )}
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </details>
  );
}
