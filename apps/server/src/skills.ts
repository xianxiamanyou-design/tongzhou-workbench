import { z } from "zod";
import type {
  ManagedSkill,
  SkillVersion,
  Task,
  Project,
} from "../../../packages/contracts/src/index.js";
import type { Collab } from "./collab.js";
import type { Store } from "./store.js";
import { id, now } from "./store.js";
import { hash, redact } from "./files.js";

const input = z
  .object({
    name: z.string().trim().min(1).max(80),
    category: z.string().max(60).default("通用"),
    sourceAgent: z.string().max(80).default("用户导入"),
    license: z.string().max(200).default("未提供"),
    files: z
      .array(
        z
          .object({
            path: z.string().max(220),
            content: z.string().max(256 * 1024),
          })
          .strict(),
      )
      .min(1)
      .max(50),
    baseVersionId: z.guid().optional(),
  })
  .strict();
export const skillDigest = (files: SkillVersion["files"]) =>
  hash(JSON.stringify(files.map((f) => ({ path: f.path, hash: f.hash }))));
export function resolveSkills(
  store: Store,
  task: Task,
  ids: string[],
  actor: string,
) {
  if (ids.length > 5 || new Set(ids).size !== ids.length)
    throw Error("最多选择五份不同 Skill");
  const project = store.get<Project>("project", task.projectId);
  let bytes = 0;
  return ids.map((key) => {
    const v = store.get<SkillVersion>("skill_version", key);
    const s = store.get<ManagedSkill>("skill", v.skillId);
    if (
      s.state !== "active" ||
      (v.projectId
        ? v.projectId !== task.projectId ||
          !store
            .all<{ versionId: string }>("skill_publication")
            .some((p) => p.versionId === v.id)
        : project.visibility !== "private" ||
          v.ownerId !== actor ||
          project.ownerId !== actor)
    )
      throw Error(
        "Skill 未发布、已停用或不属于可用范围；私人 Skill 请先明确分享",
      );
    if (v.compatibility !== "compatible")
      throw Error(
        "此 Skill 需要尚未开放的脚本或工具，请先调整说明并保存新版本",
      );
    if (
      skillDigest(v.files) !== v.hash ||
      v.files.some((f) => hash(f.content) !== f.hash)
    )
      throw Error("Skill 内容校验失败");
    bytes += v.files.reduce((n, f) => n + Buffer.byteLength(f.content), 0);
    if (bytes > 256 * 1024) throw Error("选定 Skill 资料合计超过 256 KiB");
    return v;
  });
}
export class Skills {
  constructor(public collab: Collab) {}
  get store() {
    return this.collab.store;
  }
  list(actor: string, projectId?: string) {
    if (projectId) this.collab.project(projectId, actor);
    const personalAllowed =
      !projectId ||
      this.collab.project(projectId, actor).visibility === "private";
    return this.store
      .all<ManagedSkill>("skill")
      .filter((s) =>
        s.projectId
          ? s.projectId === projectId
          : personalAllowed && s.ownerId === actor,
      )
      .map((s) => ({
        ...s,
        version: this.store.get<SkillVersion>(
          "skill_version",
          s.currentVersionId,
        ),
        versions: this.store
          .all<SkillVersion>("skill_version")
          .filter((v) => v.skillId === s.id),
      }));
  }
  import(actor: string, raw: unknown, projectId?: string, skillId?: string) {
    if (projectId) this.collab.project(projectId, actor);
    const d = input.parse(raw);
    const old = skillId
      ? this.store.get<ManagedSkill>("skill", skillId)
      : undefined;
    if (
      old &&
      (old.projectId !== projectId ||
        (old.ownerId !== actor &&
          (!projectId ||
            this.collab.project(projectId, actor).ownerId !== actor)))
    )
      throw Error("无权修改此 Skill");
    if (old && old.currentVersionId !== d.baseVersionId)
      throw Error("Skill 已有新版本，请重新打开，旧稿不会被覆盖");
    const paths = new Set<string>();
    let bytes = 0;
    const warnings: string[] = [];
    const files = d.files
      .map((f) => {
        if (
          !/^(?:SKILL\.md|(?:references|assets)\/[A-Za-z0-9_\-\u4e00-\u9fff/ .]+\.(?:md|txt)|scripts\/[A-Za-z0-9_./-]+)$/.test(
            f.path,
          ) ||
          f.path
            .split("/")
            .some((p) => !p || p === "." || p === ".." || p.startsWith(".")) ||
          paths.has(f.path)
        )
          throw Error("Skill 文件路径不合法或重复");
        paths.add(f.path);
        bytes += Buffer.byteLength(f.content);
        if (
          bytes > 256 * 1024 ||
          Buffer.byteLength(f.content) > 200 * 1024 ||
          f.content.includes("\0")
        )
          throw Error("Skill 超过文本大小限制或包含非文本内容");
        if (redact(f.content) !== f.content)
          throw Error("Skill 含疑似凭据，已拒绝导入");
        if (f.path.startsWith("scripts/"))
          warnings.push("包含脚本：仅存档，不允许执行或交给模型作为可用工具");
        return { ...f, hash: hash(f.content) };
      })
      .sort((a, b) => a.path.localeCompare(b.path));
    const main = files.find((f) => f.path === "SKILL.md");
    if (!main?.content.trim()) throw Error("必须包含非空的 SKILL.md");
    if (
      /!`|\bscripts\/|\b(?:Bash|Shell|WebFetch|WebSearch|npm install|pip install|curl)\b|requires_toolsets|requires_tools|hooks:|context:\s*fork/i.test(
        main.content,
      )
    )
      warnings.push(
        "主说明需要脚本、动态上下文或额外工具；本版不能完整执行，请调整说明",
      );
    const s: ManagedSkill = old ?? {
      id: id(),
      ownerId: actor,
      projectId,
      name: d.name,
      currentVersionId: "",
      state: "active",
      createdAt: now(),
    };
    const v: SkillVersion = {
      id: id(),
      skillId: s.id,
      ownerId: s.ownerId,
      projectId,
      name: d.name,
      category: d.category,
      sourceAgent: d.sourceAgent,
      deviceId: "local-mac",
      license: d.license,
      files,
      hash: skillDigest(files),
      createdAt: now(),
      compatibility: warnings.length ? "partial" : "compatible",
      warnings: [...new Set(warnings)],
    };
    this.store.transaction(() => {
      this.store.put("skill_version", v);
      this.store.put("skill", { ...s, name: d.name, currentVersionId: v.id });
    });
    return v;
  }
  publish(key: string, actor: string) {
    const v = this.store.get<SkillVersion>("skill_version", key);
    if (!v.projectId) throw Error("私人 Skill 请使用复制分享");
    this.collab.project(v.projectId, actor, true);
    const s = this.store.get<ManagedSkill>("skill", v.skillId);
    if (s.currentVersionId !== v.id || s.state !== "active")
      throw Error("只能发布当前启用版本");
    this.store.put("skill_publication", {
      id: `skill-publication:${v.id}`,
      versionId: v.id,
      projectId: v.projectId,
      publisherId: actor,
      createdAt: now(),
    });
    return this.store.put("skill", { ...s, publishedVersionId: v.id });
  }
  share(key: string, projectId: string, actor: string) {
    const v = this.store.get<SkillVersion>("skill_version", key);
    if (v.ownerId !== actor || v.projectId)
      throw Error("只能主动分享自己的私人 Skill");
    return this.import(
      actor,
      {
        name: v.name,
        category: v.category,
        sourceAgent: v.sourceAgent,
        license: v.license,
        files: v.files.map(({ path, content }) => ({ path, content })),
      },
      projectId,
    );
  }
  disable(key: string, actor: string, disabled: boolean) {
    const s = this.store.get<ManagedSkill>("skill", key);
    if (s.projectId) this.collab.project(s.projectId, actor, true);
    else if (s.ownerId !== actor) throw Error("无权管理此 Skill");
    this.store.put("skill", { ...s, state: disabled ? "disabled" : "active" });
    this.collab.engine.bus.emit("authorization-changed");
    return { done: true };
  }
}
