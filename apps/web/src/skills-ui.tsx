import { useEffect, useState } from "react";
import { api } from "./main.js";
import { createTwoFilesPatch } from "diff";
import type {
  ManagedSkill,
  SkillVersion,
  Project,
} from "../../../packages/contracts/src/index.js";
export type SkillItem = ManagedSkill & {
  version: SkillVersion;
  versions: SkillVersion[];
};
function SkillDifference({ skill }: { skill: SkillItem }) {
  const [before, setBefore] = useState(skill.versions[0]?.id ?? "");
  const prior = skill.versions.find((v) => v.id === before);
  const content = (v: SkillVersion) =>
    v.files.map((f) => `--- ${f.path}\n${f.content}`).join("\n");
  return (
    <div>
      <label>
        与当前版本比较
        <select value={before} onChange={(e) => setBefore(e.target.value)}>
          {skill.versions.map((v) => (
            <option key={v.id} value={v.id}>
              {new Date(v.createdAt).toLocaleString()} · {v.hash.slice(0, 8)}
            </option>
          ))}
        </select>
      </label>
      {prior && (
        <pre aria-label="Skill 版本差异">
          {prior.hash === skill.version.hash
            ? "内容相同"
            : createTwoFilesPatch(
                prior.hash.slice(0, 8),
                skill.version.hash.slice(0, 8),
                content(prior),
                content(skill.version),
                "",
                "",
                { context: 3 },
              )}
        </pre>
      )}
    </div>
  );
}
export function SkillsPanel({ projectId }: { projectId?: string }) {
  const [items, setItems] = useState<SkillItem[]>([]),
    [filter, setFilter] = useState(""),
    [name, setName] = useState(""),
    [content, setContent] = useState(""),
    [category, setCategory] = useState("通用"),
    [license, setLicense] = useState("未提供"),
    [source, setSource] = useState("用户导入"),
    [files, setFiles] = useState<{ path: string; content: string }[]>([]),
    [editing, setEditing] = useState<SkillItem>(),
    [notice, setNotice] = useState(""),
    [busy, setBusy] = useState(false),
    [projects, setProjects] = useState<Project[]>([]),
    [target, setTarget] = useState("");
  const refresh = async () =>
    setItems(
      await api<SkillItem[]>(
        `/skills${projectId ? `?projectId=${projectId}` : ""}`,
      ),
    );
  useEffect(() => {
    void refresh().catch((e) => setNotice(e.message));
    if (!projectId)
      void api<Project[]>("/projects")
        .then(setProjects)
        .catch(() => {});
  }, [projectId]);
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
      await refresh();
      setNotice("已保存；没有调用 AI，也没有执行 Skill 脚本。");
    } catch (e: any) {
      setNotice(e.message);
    } finally {
      setBusy(false);
    }
  };
  async function importFiles(selected: FileList | null) {
    if (!selected) return;
    try {
      if (selected.length > 50) throw Error("最多 50 个文件");
      const data = [];
      let bytes = 0;
      for (const file of Array.from(selected)) {
        bytes += file.size;
        if (bytes > 256 * 1024 || file.size > 200 * 1024)
          throw Error("资料超过 256 KiB 或单文件超过 200 KiB");
        const relative = file.webkitRelativePath;
        const path = relative
          ? relative.split("/").slice(1).join("/")
          : file.name;
        data.push({
          path,
          content: new TextDecoder("utf-8", { fatal: true }).decode(
            await file.arrayBuffer(),
          ),
        });
      }
      const main = data.find((f) => f.path === "SKILL.md");
      if (!main) throw Error("请选择包含 SKILL.md 的目录");
      setFiles(data);
      setContent(main.content);
      setName(selected[0].webkitRelativePath?.split("/")[0] || "导入的 Skill");
      setNotice(`已读取 ${data.length} 个文件，尚未保存。请检查内容与许可。`);
    } catch (e: any) {
      setNotice(e.message);
    }
  }
  return (
    <section
      className="workflow-section"
      aria-label={projectId ? "项目 Skill" : "个人 Skill"}
    >
      <h3>{projectId ? "项目 Skill" : "个人 Skill"}</h3>
      <p className="muted">
        保留自己的方法，主动分享才进入项目。这里只支持说明与文本参考资料，不运行脚本或安装命令。
      </p>
      <input
        aria-label="搜索 Skill"
        placeholder="按名称或分类搜索"
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
      />
      <details>
        <summary>
          {editing ? `更新 ${editing.name}` : "导入或编写 Skill"}
        </summary>
        <label>
          选择 Skill 目录
          <input
            type="file"
            multiple
            {...{ webkitdirectory: "" }}
            onChange={(e) => void importFiles(e.target.files)}
          />
        </label>
        <label>
          名称
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={80}
          />
        </label>
        <label>
          SKILL.md
          <textarea
            rows={6}
            value={content}
            onChange={(e) => setContent(e.target.value)}
          />
        </label>
        <details>
          <summary>来源与许可</summary>
          <label>
            来源 Agent
            <input value={source} onChange={(e) => setSource(e.target.value)} />
          </label>
          <label>
            分类
            <input
              value={category}
              onChange={(e) => setCategory(e.target.value)}
            />
          </label>
          <label>
            许可说明
            <input
              value={license}
              onChange={(e) => setLicense(e.target.value)}
            />
          </label>
        </details>
        <small>
          {files
            .filter((f) => f.path !== "SKILL.md")
            .map((f) => f.path)
            .join("、") || "未选择参考文件"}
        </small>
        <button
          disabled={busy || !name.trim() || !content.trim()}
          onClick={() =>
            void act(async () => {
              await api("/skills", {
                projectId,
                skillId: editing?.id,
                skill: {
                  name,
                  category,
                  sourceAgent: source,
                  license,
                  files: [
                    ...files.filter((f) => f.path !== "SKILL.md"),
                    { path: "SKILL.md", content },
                  ],
                  baseVersionId: editing?.currentVersionId,
                },
              });
              setEditing(undefined);
            })
          }
        >
          保存新版本（不调用 AI）
        </button>
        {editing && (
          <button
            onClick={() => {
              setEditing(undefined);
              setName("");
              setContent("");
              setFiles([]);
            }}
          >
            取消更新
          </button>
        )}
      </details>
      {notice && <p role="status">{notice}</p>}
      {items
        .filter((s) => `${s.name} ${s.version.category}`.includes(filter))
        .map((s) => (
          <details key={s.id} className="skill-item">
            <summary>
              {s.name} ·{" "}
              {s.state === "disabled"
                ? "已停用"
                : s.publishedVersionId
                  ? "已发布"
                  : s.projectId
                    ? "待负责人发布"
                    : "私有"}{" "}
              ·{" "}
              {s.version.compatibility === "compatible" ? "说明型" : "部分兼容"}
            </summary>
            <small>
              {s.version.sourceAgent} · {s.version.category} · 许可{" "}
              {s.version.license} · {s.version.hash.slice(0, 12)}
            </small>
            {s.version.warnings.map((w) => (
              <p key={w}>{w}</p>
            ))}
            <pre>
              {s.version.files.find((f) => f.path === "SKILL.md")?.content}
            </pre>
            <button
              onClick={() => {
                setEditing(s);
                setName(s.name);
                setContent(
                  s.version.files.find((f) => f.path === "SKILL.md")?.content ??
                    "",
                );
                setFiles(s.version.files);
                setCategory(s.version.category);
                setLicense(s.version.license);
                setSource(s.version.sourceAgent);
              }}
            >
              编辑为新版本
            </button>
            {projectId && (
              <button
                disabled={busy || s.state !== "active"}
                onClick={() =>
                  void act(() =>
                    api(`/skills/${s.currentVersionId}/publish`, {}),
                  )
                }
              >
                负责人发布
              </button>
            )}
            <button
              disabled={busy}
              onClick={() =>
                void act(() =>
                  api(`/skills/${s.id}/state`, {
                    disabled: s.state !== "disabled",
                  }),
                )
              }
            >
              {s.state === "disabled" ? "启用" : "停用"}
            </button>
            {!projectId && (
              <details>
                <summary>预览并复制到项目</summary>
                <p>
                  以上内容及参考资料将成为独立项目副本，成员可查看；源内容后续不会自动同步。
                </p>
                <select
                  aria-label="分享 Skill 的项目"
                  value={target}
                  onChange={(e) => setTarget(e.target.value)}
                >
                  <option value="">选择项目</option>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
                <button
                  disabled={busy || !target}
                  onClick={() =>
                    void act(() =>
                      api(`/skills/${s.currentVersionId}/share`, {
                        projectId: target,
                      }),
                    )
                  }
                >
                  确认复制分享
                </button>
              </details>
            )}
            <details>
              <summary>历史与版本比较（{s.versions.length}）</summary>
              <SkillDifference skill={s} />
              {s.versions.map((v) => (
                <details key={v.id}>
                  <summary>
                    {new Date(v.createdAt).toLocaleString()} ·{" "}
                    {v.hash.slice(0, 10)}
                  </summary>
                  <pre>
                    {v.files
                      .map((f) => `--- ${f.path}\n${f.content}`)
                      .join("\n")}
                  </pre>
                </details>
              ))}
            </details>
          </details>
        ))}
    </section>
  );
}
