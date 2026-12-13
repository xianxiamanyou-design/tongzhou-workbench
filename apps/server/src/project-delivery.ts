import { readFile, writeFile, mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { Store } from "./store.js";
import type { CodeVersion } from "../../../packages/contracts/src/index.js";
import type {
  ExternalHandoff,
  BrowserVerification,
} from "../../../packages/contracts/src/project-work.js";
import { securePath, hash } from "./files.js";

/** Export-time snapshot. Trace same-task provenance, but never inherit old verification. */
export async function projectDelivery(
  store: Store,
  root: string,
  target: string,
  version: CodeVersion,
  at: string,
) {
  const lineage: { id: string; hash: string; parentId?: string }[] = [];
  const seen = new Set<string>();
  let cursor: CodeVersion | undefined = version;
  while (cursor) {
    if (
      cursor.taskId !== version.taskId ||
      seen.has(cursor.id) ||
      seen.size >= 10000
    )
      throw Error("成果来源链无效，未登记导出");
    seen.add(cursor.id);
    lineage.push({
      id: cursor.id,
      hash: cursor.hash,
      parentId: cursor.parentId,
    });
    cursor = cursor.parentId
      ? store.get<CodeVersion>("version", cursor.parentId)
      : undefined;
  }
  const handoffs = store
    .all<ExternalHandoff>("external_handoff")
    .filter(
      (h) =>
        h.taskId === version.taskId &&
        h.returnedVersionId &&
        seen.has(h.returnedVersionId),
    );
  const reports = store
    .all<BrowserVerification>("browser_verification")
    .filter(
      (b) => b.versionId === version.id && b.versionHash === version.hash,
    );
  if (!handoffs.length && !reports.length)
    return { summary: "", files: [] as { path: string; hash: string }[] };
  const files: { path: string; hash: string }[] = [];
  for (const report of reports)
    for (const image of report.screenshots) {
      const input = `browser-evidence/${report.id}/${image.id}.png`;
      const bytes = await readFile(
        await securePath(root, input, "imported", [input]),
      );
      if (createHash("sha256").update(bytes).digest("hex") !== image.hash)
        throw Error("浏览器证据校验失败，未登记导出");
      await mkdir(join(target, "delivery", "evidence"), { recursive: true });
      const path = `delivery/evidence/${image.id}.png`;
      await writeFile(join(target, path), bytes, { flag: "wx", mode: 0o600 });
      files.push({ path, hash: image.hash });
    }
  const evidence = {
    versionId: version.id,
    versionHash: version.hash,
    exportedAt: at,
    lineage,
    externalHandoffs: handoffs.map((h) => ({
      id: h.id,
      source: "豆包 · 人工交接",
      baseVersionId: h.baseVersionId,
      baseHash: h.baseHash,
      authorId: h.authorId,
      returnedVersionId: h.returnedVersionId,
      appliesTo: h.returnedVersionId === version.id ? "current" : "ancestor",
      reportedModel: h.reportedModel ?? "未知",
      modelSource: h.reportedModel ? "用户提供" : "未知",
      usage: "未知",
      inputHash: h.inputHash,
    })),
    browser: reports.map((b) => ({
      id: b.id,
      runId: b.runId,
      state: b.state,
      simulated: b.simulated,
      versionId: b.versionId,
      versionHash: b.versionHash,
      resourceHash: b.resourceHash,
      resources: b.resources,
      policy: b.policy,
      entry: b.entry,
      goal: b.goal,
      createdAt: b.createdAt,
      endedAt: b.endedAt,
      actions: b.actions,
      observations: b.observations,
      errors: b.errors,
      blocked: b.blocked,
      failure: b.failure,
      visualStatus: b.visualStatus,
      screenshots: b.screenshots.map((s) => ({
        hash: s.hash,
        path: `delivery/evidence/${s.id}.png`,
      })),
    })),
  };
  const content = JSON.stringify(evidence, null, 2) + "\n";
  await writeFile(join(target, "delivery", "evidence.json"), content, {
    flag: "wx",
    mode: 0o600,
  });
  files.push({ path: "delivery/evidence.json", hash: hash(content) });
  const summary =
    "\n## 外部协作与浏览器记录（导出时快照）\n\n" +
    handoffs
      .map(
        (h) =>
          `- ${h.returnedVersionId === version.id ? "当前版本来源" : "上游原稿来源"}：豆包 · 人工交接 ${h.id}，原稿版本 ${h.returnedVersionId}；模型：${h.reportedModel ? `${h.reportedModel}（用户提供）` : "未知"}；用量和内部工具日志未知。\n`,
      )
      .join("") +
    reports
      .map(
        (b) =>
          `- ${b.simulated ? "模拟流程，不计作真实验收" : "真实浏览器运行"} ${b.id}：${b.state}；资源 ${b.resourceHash}；实际断言 ${b.actions.filter((a) => a.passed === true).length} 通过 / ${b.actions.filter((a) => a.passed === false).length} 未通过。\n`,
      )
      .join("") +
    "\n来源追溯不代表当前版本已经通过旧版验收；审阅、测试与浏览器记录仍只对应其准确版本。完整记录见 delivery/evidence.json；AI 观察不是实际断言，浏览器运行不代替代码测试。未附带全部聊天、私人 Skill 或外部任务包正文。\n";
  return { summary, files };
}
