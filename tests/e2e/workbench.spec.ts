import { test, expect } from "@playwright/test";
import { grantTestConnections } from "./connection-fixture.js";
const ownerName = "小明";
const ownerPassword = "ab12cd";
async function ownerSession(page: any) {
  await page.goto("/");
  if (await page.getByRole("heading", { name: "建立你的账号" }).isVisible()) {
    await page
      .getByLabel("一次性凭证")
      .fill("E2E-ONLY-BOOTSTRAP-TOKEN-32-CHARS");
    await page.getByLabel("用户名").fill(ownerName);
    await page.getByLabel("密码").fill(ownerPassword);
    await page.getByRole("button", { name: "创建账号" }).click();
  } else {
    await page.getByLabel("用户名").fill(ownerName);
    await page.getByLabel("密码").fill(ownerPassword);
    await page.getByRole("button", { name: "登录" }).click();
  }
}
async function ownerLogin(page: any) {
  await ownerSession(page);
  await page.getByRole("button", { name: "独思间" }).click();
  if (await page.getByRole("button", { name: "展开侧边栏" }).isVisible())
    await page.getByRole("button", { name: "展开侧边栏" }).click();
  await page.getByRole("button", { name: "打开 Todo 经典任务视图" }).click();
}
test("创建、记录、模拟开发、审阅、采纳、导出与刷新", async ({ page }, testInfo) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await ownerLogin(page);
  await expect(page.getByText("模拟测试模式 ·")).toBeVisible();
  await page.getByRole("button", { name: "新建任务", exact: true }).click();
  await page.getByRole("button", { name: "创建任务（不会启动 AI）" }).click();
  await expect(
    page.getByRole("heading", { name: "为 Todo 增加状态筛选", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "讨论记录" }).click();
  await page
    .getByPlaceholder("写下补充想法")
    .fill("<img src=x onerror=alert(1)> 只作文本显示");
  await page.getByRole("button", { name: "保存记录" }).click();
  await expect(page.getByText("只作文本显示")).toBeVisible();
  await page.getByRole("button", { name: "AI 工作", exact: true }).click();
  await page.getByRole("button", { name: "开始开发", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.getByLabel("允许本步骤运行示例测试").check();
  await page.getByRole("button", { name: "确认并执行这一步" }).click();
  await expect(page.getByText("实际测试：通过")).toBeVisible();
  await page.getByRole("button", { name: "重新运行此版本测试" }).click();
  await expect(page.getByRole("status")).toContainText("没有调用 AI");
  await expect(page.getByText("历次测试（2）")).toBeVisible();
  await expect(page.getByText("1 次运行")).toBeVisible();
  await page.getByRole("button", { name: "交给 hermes 审阅" }).click();
  await page.getByRole("button", { name: "确认并执行这一步" }).click();
  await expect(
    page.getByText("【模拟审阅】", { exact: false }).first(),
  ).toBeVisible();
  await page.getByRole("button", { name: "审阅", exact: true }).click();
  await expect(page.getByText("关联当前版本")).toBeVisible();
  const firstVersion = await page
    .getByRole("combobox", { name: "代码版本" })
    .inputValue();
  await page.getByRole("button", { name: "选为修订意见" }).click();
  await page.getByRole("button", { name: "交回 codex 修订" }).click();
  await page.getByRole("button", { name: "确认并执行这一步" }).click();
  await expect(
    page.getByRole("combobox", { name: "代码版本" }).locator("option"),
  ).toHaveCount(2);
  await expect(page.getByRole("combobox", { name: "代码版本" })).toHaveValue(
    /.+/,
  );
  const revisedVersion = await page
    .getByRole("combobox", { name: "代码版本" })
    .inputValue();
  expect(revisedVersion).not.toBe(firstVersion);
  await page.getByRole("button", { name: "交给 hermes 审阅" }).click();
  await expect(
    page.getByRole("dialog").locator(".input-preview"),
  ).toContainText(`成果版本：${revisedVersion}`);
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "关闭对话框" })
    .click();
  await page.getByRole("button", { name: "采纳此版本", exact: true }).click();
  await page.getByRole("button", { name: "导出新副本", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("已导出新副本");
  await page.screenshot({
    path: testInfo.outputPath("task.png"),
    fullPage: true,
  });
  await page.reload();
  await page.getByRole("button", { name: "独思间" }).click();
  await page.getByRole("button", { name: "打开 Todo 经典任务视图" }).click();
  await page
    .getByRole("button", { name: "为 Todo 增加状态筛选", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "已采纳此版本" }),
  ).toBeVisible();
  expect(errors).toEqual([]);
});
test("窄屏布局和创建入口可用", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await ownerLogin(page);
  await expect(
    page.getByRole("heading", { name: "让想法，一步步成为代码。" }),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({
    path: testInfo.outputPath("mobile.png"),
    fullPage: true,
  });
  await page.getByRole("button", { name: "新建任务", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
});
test("两个独立会话完成聊天、文稿请求、所有者确认、审阅与导出", async ({
  page,
  browser,
}) => {
  test.setTimeout(60000);
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await ownerSession(page);
  await page.getByRole("button", { name: "新建或加入项目" }).click();
  await page.getByLabel("新项目名称").fill("双人文稿试验");
  await page.getByRole("button", { name: "创建共享项目" }).click();
  await expect(
    page.getByRole("heading", { name: "双人文稿试验" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "项目信息" }).click();
  await grantTestConnections(page, "双人文稿试验");
  await page.getByRole("button", { name: "生成一次性邀请" }).click();
  const invite = await page.locator(".member-panel code").innerText();
  await page.getByRole("button", { name: "关闭项目信息", exact: true }).click();
  const context = await browser.newContext();
  const teammate = await context.newPage();
  teammate.on("pageerror", (e) => errors.push(e.message));
  await teammate.goto("/");
  await teammate.getByLabel("用户名").fill("小红");
  await teammate.getByLabel("密码").fill("xy12ab");
  await teammate.getByRole("button", { name: "登录", exact: true }).click();
  await teammate.waitForFunction(() => !!document.querySelector(".collab-layout") || !!document.querySelector("[role=alert]"));
  if (await teammate.locator(".collab-layout").isVisible()) {
    await teammate.getByRole("button", { name: "新建或加入项目" }).click();
    await teammate.getByLabel("加入项目凭证").fill(invite);
    await teammate.getByRole("button", { name: "查看邀请" }).click();
    await teammate.getByRole("button", { name: "确认加入" }).click();
  } else {
    await teammate.getByPlaceholder("邀请凭证").fill(invite);
    await teammate.getByRole("button", { name: "预览邀请" }).click();
    await expect(teammate.getByRole("heading", { name: "加入共享项目" })).toBeVisible();
    await teammate.getByLabel("用户名").fill("小红");
    await teammate.getByLabel("密码").fill("xy12ab");
    await teammate.getByRole("button", { name: "确认加入" }).click();
  }
  await teammate
    .locator(".project-tree")
    .getByRole("button", { name: "双人文稿试验", exact: true })
    .click();
  await teammate
    .getByLabel("普通聊天消息")
    .fill("请把这段资料写成简短 Markdown。");
  await teammate.getByRole("button", { name: "发送消息" }).click();
  await teammate.getByRole("button", { name: "项目信息" }).click();
  await teammate.getByLabel("资料名称").fill("outline.md");
  await teammate.getByLabel("资料正文").fill("# 大纲\n请用三段说明项目目的。");
  await teammate.getByRole("button", { name: "保存资料" }).click();
  await teammate.locator(".source-list input[type=checkbox]").first().check();
  await teammate.getByRole("button", { name: "关闭项目信息", exact: true }).click();
  await teammate.getByRole("button", { name: "多选消息" }).click();
  await teammate.locator(".message-list input[type=checkbox]").first().check();
  await teammate.locator(".center-tools-menu > summary").click();
  await teammate.getByRole("button", { name: "任务设置", exact: true }).click();
  await teammate.getByLabel("任务标题").fill("项目介绍");
  await teammate.getByLabel("任务目标").fill("写一个项目介绍");
  await teammate.getByLabel("完成标准").fill("包含标题与三段正文");
  await teammate.getByRole("button", { name: "创建任务" }).click();
  await teammate.getByRole("button", { name: "预览发送内容" }).click();
  await expect(teammate.locator(".ai-preview pre")).toContainText("大纲");
  await teammate.getByRole("button", { name: "提交给 AI 所有者确认" }).click();
  await expect(
    teammate.getByText("请求已提交；所有者确认前不会调用 AI。"),
  ).toBeVisible();
  await page.locator(".center-tools-menu > summary").click();
  await page.getByRole("button", { name: "任务设置", exact: true }).click();
  await expect(page.locator(".request-item")).toContainText("项目介绍", {
    timeout: 10000,
  });
  await page
    .locator(".request-item")
    .getByRole("button", { name: "查看后确认" })
    .click();
  await expect(page.getByRole("dialog", { name: "确认这一次 AI 调用" })).toContainText("项目介绍");
  await page.getByRole("dialog").getByRole("button", { name: "确认并执行这一步" }).click();
  await expect(page.locator(".request-item")).toHaveCount(0);
  await teammate.getByRole("button", { name: "成果", exact: true }).click();
  if (await teammate.locator(".edit-fold").count() && !(await teammate.locator(".edit-fold").evaluate(el=>el.hasAttribute("open")))) await teammate.locator(".edit-fold > summary").click();
  await expect(teammate.locator(".safe-markdown")).toContainText("协作文稿", {
    timeout: 10000,
  });
  await teammate.locator(".center-tools-menu > summary").click();
  await teammate.getByRole("button", { name: "任务设置", exact: true }).click();
  await teammate.getByRole("button", { name: "审阅", exact: true }).click();
  await teammate.getByRole("button", { name: "预览发送内容" }).click();
  await teammate.getByRole("button", { name: "提交给 AI 所有者确认" }).click();
  await expect(page.locator(".request-item")).toContainText("review", {
    timeout: 10000,
  });
  await page
    .locator(".request-item")
    .getByRole("button", { name: "查看后确认" })
    .click();
  await page.getByRole("dialog").getByRole("button", { name: "确认并执行这一步" }).click();
  await page
    .locator(".task-switch")
    .getByRole("button", { name: "项目介绍", exact: true })
    .click();
  await page.getByRole("button", { name: "成果", exact: true }).click();
  if (await page.locator(".edit-fold").count() && !(await page.locator(".edit-fold").evaluate(el=>el.hasAttribute("open")))) await page.locator(".edit-fold > summary").click();
  await expect(page.locator(".review-item")).toContainText("模拟审阅", {
    timeout: 10000,
  });
  await page.getByRole("button", { name: "采纳此版本" }).click();
  await page.getByRole("button", { name: "导出已采纳副本" }).click();
  await expect(page.getByText("导出位置：")).toBeVisible();
  expect(errors).toEqual([]);
  await context.close();
});

test("聊天符合常用输入习惯并按项目保留草稿", async ({ page }) => {
  await ownerSession(page);
  await page.getByRole("button", { name: "新建或加入项目" }).click();
  await page.getByLabel("新项目名称").fill("聊天体验验收");
  await page.getByRole("button", { name: "创建共享项目" }).click();

  const composer = page.getByLabel("普通聊天消息");
  await composer.fill("第一行");
  await composer.press("Shift+Enter");
  await composer.pressSequentially("第二行");
  await expect(composer).toHaveValue("第一行\n第二行");
  await expect(page.locator(".message-row")).toHaveCount(0);
  await composer.press("Enter");
  await expect(page.locator(".message-row.mine .message-bubble")).toContainText(
    "第一行\n第二行",
  );
  await expect(page.getByText("消息已保存", { exact: false })).toHaveCount(0);
  await expect(page.locator(".message-list input[type=checkbox]")).toHaveCount(
    0,
  );

  await composer.fill("刷新后仍保留的草稿");
  await page.reload();
  await page
    .locator(".project-tree")
    .getByRole("button", { name: "聊天体验验收", exact: true })
    .click();
  await expect(page.getByLabel("普通聊天消息")).toHaveValue(
    "刷新后仍保留的草稿",
  );
  await page.getByRole("button", { name: "多选消息" }).click();
  await expect(page.locator(".message-list input[type=checkbox]")).toHaveCount(
    1,
  );
});
