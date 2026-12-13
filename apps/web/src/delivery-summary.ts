import type { CodeVersion, TaskDetail } from "../../../packages/contracts/src/index.js";
import type { ArtifactComment, BrowserVerification } from "../../../packages/contracts/src/project-work.js";

/** A view of recorded evidence, not an AI assessment or an approval decision. */
export function deliverySummary(detail: TaskDetail, version: CodeVersion,
  comments: ArtifactComment[], reports: BrowserVerification[]) {
  const source = detail.runs.find(r => r.id === version.runId);
  const completed = detail.reviews.filter(review => review.versionId === version.id &&
    detail.runs.some(r => r.id === review.runId && r.role === "review" &&
      !r.browserVerificationId && r.state === "succeeded" && r.inputVersionId === version.id));
  const realReviews = completed.filter(review =>
    detail.runs.find(r => r.id === review.runId)?.simulated === false).length;
  const browser = reports.filter(r => r.versionId === version.id && r.versionHash === version.hash);
  const openComments = comments.filter(c => c.versionId === version.id &&
    c.versionHash === version.hash && c.state === "open").length;
  const test = version.test;
  const testMatches = test.codeHash === version.hash &&
    (!test.afterCodeHash || test.afterCodeHash === version.hash);
  const testLabel = detail.task.kind === "document" ? "文稿未运行代码测试"
    : test.status === "not_run" ? "代码测试未运行"
    : !testMatches ? "代码测试记录与当前校验不一致"
    : `代码测试${test.status === "passed" ? "通过" : "未通过"} · 退出码 ${String(test.exitCode)}`;
  const pending = [
    ...(version.partial ? ["成果不完整，不能采纳"] : []),
    ...(version.conflict ? ["基于旧版本，需人工比较"] : []),
    ...(detail.task.kind === "code" && (test.status !== "passed" || !testMatches) ? [testLabel] : []),
    ...(openComments ? [`${openComments} 条批注待处理`] : []),
    ...(detail.task.adoptedVersionId !== version.id ? ["此版本尚未采纳"] : []),
  ];
  return {
    isLatest: detail.versions.at(-1)?.id === version.id,
    isAdopted: detail.task.adoptedVersionId === version.id,
    source: source ? `${source.simulated ? "模拟" : "真实"} AI · ${source.connectionName ?? source.agent}` : "人工／样本",
    model: source ? source.actualModel ?? "未知（执行时未报告）" : undefined,
    testLabel, realReviews, simulatedReviews: completed.length - realReviews,
    browser: browser.map(r => ({ id: r.id, simulated: r.simulated, state: r.state,
      passed: r.actions.filter(a => a.passed === true).length,
      failed: r.actions.filter(a => a.passed === false).length,
      visualVerified: !r.simulated && r.visualStatus === "real_verified" })),
    openComments, pending,
  };
}
