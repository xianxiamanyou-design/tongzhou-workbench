import { test, expect } from "@playwright/test";
import type { Locator } from "@playwright/test";
// Exercise the full document/code workflow in the system-following dark theme.
test.use({ colorScheme: "dark" });
for (const kind of ["document", "code"] as const) {
test(`${kind} 连接中心授权、双方案、固定对比、整合和导出（模拟）`, async ({ page }, testInfo) => {
  test.setTimeout(90000);
  const projectName = `双方案页面验收-${kind}-${testInfo.repeatEachIndex}`;
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("dialog", (d) => void d.accept());
  async function confirmBranch(branch: Locator) {
    await branch.getByRole("button", { name: "查看后确认", exact: true }).click();
    const confirmation = page.getByRole("dialog", { name: "确认这一次 AI 调用" });
    await expect(confirmation.getByText("实际发送内容")).toBeVisible();
    await expect(confirmation).toContainText("模拟测试模式：只会运行模拟连接器");
    await confirmation.getByRole("button", { name: "确认并执行这一步" }).click();
  }
  await page.goto("/");
  if (await page.getByRole("heading", { name: "建立你的账号" }).isVisible()) {
    await page
      .getByLabel("一次性凭证")
      .fill("E2E-ONLY-BOOTSTRAP-TOKEN-32-CHARS");
    await page.getByLabel("用户名").fill("小明");
    await page.getByLabel("密码").fill("ab12cd");
    await page.getByRole("button", { name: "创建账号", exact: true }).click();
  } else {
    await page.getByLabel("用户名").fill("小明");
    await page.getByLabel("密码").fill("ab12cd");
    await page.getByRole("button", { name: "登录", exact: true }).click();
  }
  await page.getByRole("button", { name: "新建或加入项目" }).click();
  await page.getByLabel("新项目名称").fill(projectName);
  await page.getByRole("button", { name: "创建共享项目", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: projectName, exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "我的 AI", exact: true }).click();
  for (const name of ["Codex", "Hermes"]) {
    await page.locator(".connection-list").getByRole("button", { name: new RegExp(name, "i") }).click();
    const card = page
      .locator(".tool-card")
      .filter({
        has: page.getByRole("heading", { name: new RegExp(`^${name} `) }),
      });
    await card.getByRole("button", { name: "检查并刷新模型目录", exact: true }).click();
    await expect(card).toContainText("连接已检查，可提交请求");
    const row = page.locator(`.connection-row[data-connection-id="agent-connection-${name.toLowerCase()}"]`);
    expect((await row.boundingBox())!.height).toBeLessThanOrEqual(65);
    await page.locator(`.connection-row[data-connection-id="agent-connection-${name.toLowerCase()}"]`).getByRole("button", { name: "编辑连接", exact: true }).click();
    const editor = page.getByRole("dialog", { name: "编辑连接", exact: true });
    await editor.getByLabel(projectName, { exact: true }).check();
    await editor.getByRole("button", { name: "保存连接设置" }).click();
    await expect(editor).toHaveCount(0);
    await expect(page.getByRole("status")).toContainText("已保存");
  }
  await page.getByRole("button", { name: "ZCode 独立 Host · 尚未建立连接" }).click();
  await expect(page.getByLabel("ZCode Host 部署检查")).toBeVisible();
  await expect(page.getByLabel("ZCode Host 部署检查")).toContainText("模拟环境不读取真实 Host 部署");
  await page.getByRole("button", { name: "检查 ZCode" }).click();
  await expect(page.getByLabel("ZCode 接入状态")).toContainText("模拟测试环境不检查真实 ZCode");
  await expect(page.getByLabel("ZCode 接入状态")).toContainText("可执行任务：不可用");
  await expect(page.getByRole('region',{name:'ZCode 完整验收'})).toBeVisible();
  await expect(page.getByRole('region',{name:'ZCode 完整验收'}).getByRole('button',{name:'预览第 1 步'})).toBeDisabled();
  await page.locator(".connection-list").getByRole("button", { name: /Qoder CN/ }).click();
  await expect(page.getByRole("heading", { name: "Qoder CN 接入准备" })).toBeInViewport();
  await expect(page.locator(".connection-list").getByRole("button", { name: /Qoder CN/ })).toContainText("暂不可执行任务");
  await page.getByRole("button", { name: "检查 Qoder CN 安装", exact: true }).click();
  await expect(page.getByLabel("Qoder CN 接入状态")).toContainText("模拟环境：未检查真实安装，也未调用模型");
  await expect(page.getByLabel("Qoder CN 接入状态")).toContainText("可执行任务：未开放");
  const acceptance = page.getByRole("region", { name: "Qoder 完整验收" });
  await expect(acceptance).toContainText("不自动执行下一步或重试");
  for (const step of [1, 2, 3, 4])
    await expect(acceptance.getByRole("button", { name: `预览第 ${step} 步` })).toBeDisabled();
  await expect(acceptance.getByRole("button", { name: "启用日常使用", exact: true })).toBeDisabled();
  // Product entry count evolves; assert discoverability and unique identities.
  const list=page.getByRole('navigation',{name:'我的 AI 连接'});
  for(const id of ['agent-connection-codex','agent-connection-hermes'])
    await expect(list.locator(`.connection-row[data-connection-id="${id}"]`)).toHaveCount(1);
  await expect(list.getByRole('button',{name:/连接自助与换机/})).toHaveCount(1);
  await expect(list.getByRole('button',{name:/其他接入指引/})).toHaveCount(1);
  await expect(page.locator(".connection-list").getByRole("button", { name: /豆包 · 人工交接/ })).toBeVisible();
  await expect(page.locator(".connection-list").getByRole("button", { name: /添加模型 API/ })).toBeVisible();
  await expect(page.locator(".connection-list").getByRole("button", { name: /个人 Skill/ })).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath("connections-desktop.png"),
    fullPage: true,
  });
  await page.getByRole("button", { name: "星织处", exact: true }).click();
  await expect(page.getByRole("heading", { name: projectName, exact: true })).toBeVisible();
  await page.locator(".center-tools-menu > summary").click();
  await page.getByRole("button", { name: "任务设置", exact: true }).click();
  await page.locator(".comparison-fold > summary").click();
  await page
    .getByRole("button", { name: "创建双方案对比", exact: true })
    .click();
  await page.getByLabel("对比任务类型", { exact: true }).selectOption(kind);
  await page.getByLabel("对比标题", { exact: true }).fill("文稿 A/B 验收");
  await page.getByLabel("共同目标", { exact: true }).fill("写简短项目介绍");
  await page.getByLabel("共同完成标准", { exact: true }).fill("保留目的和范围");
  await page
    .getByLabel("A执行入口", { exact: true })
    .selectOption("agent-connection-codex");
  await page
    .getByLabel("B执行入口", { exact: true })
    .selectOption("agent-connection-hermes");
  await page.getByLabel("B模型", { exact: true }).selectOption("simulated-b");
  await page
    .getByRole("button", { name: "创建对比，不启动 AI", exact: true })
    .click();
  for (const name of ["A", "B"]) {
    const branch = page
      .locator(".tool-card")
      .filter({
        has: page.getByRole("heading", { name: `${name} 方案`, exact: true }),
      });
    await branch.getByRole("button", { name: "预览实际发送内容" }).click();
    await branch
      .getByRole("button", { name: "提交 AI 请求", exact: true })
      .click();
    await confirmBranch(branch);
    await expect(branch).toContainText("succeeded", { timeout: 15000 });
    await branch
      .getByLabel(`${name}固定版本`, { exact: true })
      .selectOption({ index: 1 });
  }
  await page.getByRole("button", { name: "比较选定版本", exact: true }).click();
  await expect(
    page.getByText("两个版本的文件内容相同", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "讨论记录", exact: true }).click();
  await page.getByLabel("对比评论").fill("建议保留清楚的介绍");
  await page.getByRole("button", { name: "发布评论，不调用 AI" }).click();
  await expect(
    page.getByText("建议保留清楚的介绍", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "并排对比", exact: true }).click();
  await page.screenshot({
    path: testInfo.outputPath("comparison-desktop.png"),
    fullPage: true,
  });
  await expect(page.locator("#workspace-work")).toBeVisible();
  await page.getByRole("button", { name: "采纳选定 A", exact: true }).click();
  await page.getByRole("button", { name: "导出已采纳成果" }).click();
  await expect(page.getByRole("alert")).toContainText("已导出新副本");
  await page.getByLabel("希望结合哪些优点").fill("结合两份的清晰表达");
  await page
    .getByLabel("整合执行入口", { exact: true })
    .selectOption("agent-connection-codex");
  await page.getByRole("button", { name: "创建整合任务，不启动 AI" }).click();
  const integration = page
    .locator(".tool-card")
    .filter({
      has: page.getByRole("heading", { name: "整合 方案", exact: true }),
    });
  await integration.getByRole("button", { name: "预览实际发送内容" }).click();
  await integration
    .getByRole("button", { name: "提交 AI 请求", exact: true })
    .click();
  await confirmBranch(integration);
  await expect(integration).toContainText("succeeded", { timeout: 15000 });
  await integration.getByLabel("整合固定版本", { exact: true }).selectOption({ index: 1 });
  if (kind === "document") await expect(integration.getByText("这是模拟生成的文稿，仅用于流程测试。", { exact: false }).first()).toBeVisible();
  else await expect(integration).toContainText("测试 passed / 退出码 0");
  await page.getByRole("button", { name: /^采纳整合版本/ }).click();
  await page.getByRole("button", { name: "导出已采纳成果" }).click();
  await expect(page.getByRole("alert")).toContainText("已导出新副本");
  // Review and revision must be explicit, including for an integration task.
  await integration.getByLabel("整合执行步骤", { exact: true }).selectOption("review");
  await integration.getByRole("button", { name: "预览实际发送内容" }).click();
  await integration.getByRole("button", { name: "提交 AI 请求", exact: true }).click();
  await confirmBranch(integration);
  await expect(integration.getByText(/^审阅版本/)).toBeVisible({ timeout: 15000 });
  await integration.getByLabel("整合执行步骤", { exact: true }).selectOption("revise");
  await integration.getByLabel("整合补充意见", { exact: true }).fill("保持已有信息，补充简明说明");
  await integration.getByRole("button", { name: "预览实际发送内容" }).click();
  await integration.getByRole("button", { name: "提交 AI 请求", exact: true }).click();
  await confirmBranch(integration);
  await expect(integration.getByLabel("整合固定版本").locator("option")).toHaveCount(3, { timeout: 15000 });
  await integration.getByLabel("整合固定版本").selectOption({ index: 2 });
  await page.getByRole("button", { name: /^采纳整合版本/ }).last().click();
  await page.getByRole("button", { name: "导出已采纳成果" }).click();
  await expect(page.getByRole("alert")).toContainText("已导出新副本");
  await page.setViewportSize({ width: 390, height: 844 });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  expect(errors).toEqual([]);
  await page.getByRole("button", { name: "独思间", exact: true }).click();
  await page.getByRole("button", { name: "展开侧边栏" }).click();
  await page.getByRole("button", { name: "打开 Todo 经典任务视图" }).click();
  await expect(page.getByRole("heading", { name: "Todo 代码协作示例", exact: true })).toBeVisible();
  await expect(page.locator(".task-nav")).not.toContainText("文稿 A/B 验收");
});
}
