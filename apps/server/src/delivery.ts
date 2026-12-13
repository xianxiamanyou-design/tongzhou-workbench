import type { CodeVersion, Run, TaskDetail } from "../../../packages/contracts/src/index.js";

export function renderDelivery(detail: TaskDetail, version: CodeVersion, exportedAt: string) {
  const sourceRun = detail.runs.find((r) => r.id === version.runId);
  const attempts = detail.runs.filter(
    (r) => r.role === "review" && !r.browserVerificationId && r.inputVersionId === version.id,
  );
  const successful = attempts.filter((run) => run.state === "succeeded").flatMap((run) =>
    detail.reviews
      .filter((review) => review.runId === run.id && review.versionId === version.id)
      .map((review) => ({ run, review })),
  );
  const latest = attempts.at(-1);
  const realCount = successful.filter(({ run }) => !run.simulated).length;
  const simulatedCount = successful.length - realCount;
  const reviewState = successful.length
    ? successful.map(({ run, review }) =>
        `- ${run.simulated ? "模拟审阅" : "真实审阅"}：${run.agent}；模型：${run.actualModel ?? (["qoder-cn","model-api"].includes(run.agent) ? "未知（未报告生成模型）" : run.model || "未提供")}；请求模型／路由：${run.requestedModel ?? "历史未记录"}；完成：${run.endedAt ?? review.createdAt}；关联版本：${version.id}`,
      ).join("\n")
    : "- 截至本次导出，尚无该版本的已完成审阅报告。";
  const latestState = latest && latest.state !== "succeeded"
    ? `\n- 最近一次审阅尝试：${latest.state}（${latest.endedAt ?? latest.createdAt}）。此前完成的报告仍保留。`
    : "";
  const modelEvidence = sourceRun ? `\n\n执行连接：${sourceRun.connectionName ?? sourceRun.agent}\n请求模型／路由：${sourceRun.requestedModel ?? "历史未记录"}\n会话报告配置：${sourceRun.effectiveModel ?? "未记录"}\n生成时报告模型：${sourceRun.actualModel ?? "未记录／未知"}\n适配器与工具策略指纹：${sourceRun.verificationFingerprint ?? "历史未记录"}` : "";
  let verification = (detail.task.kind === "document"
    ? `文稿文件校验：${version.hash}；未运行代码测试。`
    : `命令：${version.test.command}\n结果：${version.test.status}\n退出码：${String(version.test.exitCode)}\n时间：${version.test.at}\n对应版本校验：${version.test.codeHash ?? "未记录"}\n\n\`\`\`text\n${version.test.output}\n\`\`\``) + modelEvidence;
  const platformEvidence = version.platformAcceptance
    ? `\n\n平台固定功能验收：${version.platformAcceptance.policy}\n结果：${version.platformAcceptance.test.status}\n退出码：${String(version.platformAcceptance.test.exitCode)}\n对应校验：${version.platformAcceptance.test.codeHash}\n\n\`\`\`text\n${version.platformAcceptance.test.output}\n\`\`\`` : "";
  const effortEvidence = sourceRun ? `\n\n请求思考强度：${sourceRun.requestedEffort ?? "运行时默认"}\n会话确认思考强度：${sourceRun.effectiveEffort ?? "未知（未报告）"}` : "";
  const reports = successful.length
    ? successful.map(({ run, review }) => `### ${run.agent} · ${review.createdAt}\n\n${review.text}`).join("\n\n")
    : "该版本没有已完成的审阅报告。";
  verification += platformEvidence + effortEvidence;
  if(sourceRun?.apiDestination) verification += `\n\nAPI 接收方：${sourceRun.apiDestination.baseUrl}\n协议：${sourceRun.apiDestination.protocol}\n请求上限：${sourceRun.apiDestination.maxRounds} 轮 / 每轮 ${sourceRun.apiDestination.maxOutputTokens} 输出 Token。API 是平台受控模型执行器，不等同于原生 Agent；不包含密钥。`;
  if (sourceRun?.goalId || sourceRun?.planVersionId || sourceRun?.skillVersionIds?.length)
    verification += `\n\n## 持续协作来源\n\n目标编号：${sourceRun.goalId ?? "单次任务"}\n固定计划：${sourceRun.planVersionId ?? "未选择"}\n固定 Skill 版本：${sourceRun.skillVersionIds?.join("、") || "未选择"}\n来源运行：${sourceRun.id}。上述引用不包含私人 Skill 正文或全部聊天记录。`;
  return `# 交付说明\n\n任务：${detail.task.title}\n版本：${version.id}\n校验：${version.hash}\n采纳人：${detail.task.adoptedById ?? detail.task.ownerId}\n导出时间：${exportedAt}\n\n## 截至导出的审阅状态\n\n该版本真实完成审阅：${realCount} 次；模拟审阅：${simulatedCount} 次（不计入真实完成数）。\n\n${reviewState}${latestState}\n\n“完成审阅”仅表示收到报告，不代表审阅者没有发现问题。\n\n## 验证证据\n\n${verification}\n\n## 开发时记录\n\n来源：${sourceRun?.agent ?? version.authorId ?? "人工"}；记录时间：${sourceRun?.endedAt ?? version.createdAt}。以下原话反映当时情况，其中的时态描述不代表导出时的状态。\n\n${version.summary}\n\n## 修改说明\n\n\`\`\`diff\n${version.diff}\n\`\`\`\n\n## 关联审阅报告\n\n${reports}\n`;
}
