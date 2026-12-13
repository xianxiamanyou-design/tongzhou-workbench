import { test, expect } from "@playwright/test";
import { grantTestConnections } from "./connection-fixture.js";

async function workspace(page: any, name: string) {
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
  await page.getByLabel("新项目名称").fill(name);
  await page.getByRole("button", { name: "创建共享项目", exact: true }).click();
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  await grantTestConnections(page, name);
}
async function task(page: any, title: string) {
  await page.locator(".center-tools-menu > summary").click();
  await page.getByRole("button", { name: "任务设置", exact: true }).click();
  await page.getByLabel("任务标题").fill(title);
  await page.getByLabel("任务目标").fill("整理文字");
  await page.getByLabel("完成标准").fill("保留原意");
  await page.getByRole("button", { name: "创建任务", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: title, exact: true }),
  ).toBeVisible();
}

test("文稿中的HTML与外部图片保持惰性，人工保存不产生运行", async ({ page }) => {
  await workspace(page, "安全展示验收");
  await task(page, "安全文稿");
  await page.getByRole("button", { name: "成果", exact: true }).click();
  if (await page.locator(".edit-fold").count() && !(await page.locator(".edit-fold").evaluate(el=>el.hasAttribute("open")))) await page.locator(".edit-fold > summary").click();
  const text =
    "# 安全文稿\n<img src=https://example.invalid/x onerror=alert(1)>\n<script>alert(1)</script>\n![图片](https://example.invalid/x)";
  let dialogs = 0;
  page.on("dialog", (d) => {
    dialogs++;
    void d.dismiss();
  });
  await page.getByLabel("文稿草稿").fill(text);
  await page.getByRole("button", { name: "保存新版本", exact: true }).click();
  await expect(page.locator(".safe-markdown")).toContainText("<script>");
  await expect(
    page.locator(
      ".safe-markdown img, .safe-markdown script, .safe-markdown iframe",
    ),
  ).toHaveCount(0);
  await page.locator(".center-tools-menu > summary").click();
  await page.getByRole("button", { name: "任务设置", exact: true }).click();
  await expect(page.locator(".run-row")).toHaveCount(0);
  expect(dialogs).toBe(0);
});

test("取消勾选全部资料后预览不再包含旧资料", async ({ page }) => {
  await workspace(page, "资料清空验收");
  await page.getByRole("button", { name: "项目信息" }).click();
  await page.getByLabel("资料名称").fill("audit.md");
  await page.getByLabel("资料正文").fill("UNSELECTED-SOURCE-MARKER");
  await page.getByRole("button", { name: "保存资料", exact: true }).click();
  await page.locator(".source-list input").check();
  await page.getByRole("button", { name: "关闭项目信息", exact: true }).click();
  await task(page, "资料任务");
  await page.getByRole("button", { name: "普通聊天", exact: true }).click();
  await page.getByRole("button", { name: "项目信息" }).click();
  await page.locator(".source-list input").uncheck();
  await page.getByRole("button", { name: "关闭项目信息", exact: true }).click();
  await page.locator(".center-tools-menu > summary").click();
  await page.getByRole("button", { name: "任务设置", exact: true }).click();
  await page.getByRole("button", { name: "预览发送内容", exact: true }).click();
  await expect(page.locator(".ai-preview pre")).not.toContainText(
    "UNSELECTED-SOURCE-MARKER",
    { timeout: 1000 },
  );
});

test("切换执行步骤后不得把旧预览当作新步骤提交", async ({ page }) => {
  await workspace(page, "步骤切换验收");
  await task(page, "步骤任务");
  await page.getByRole("button", { name: "成果", exact: true }).click();
  if (await page.locator(".edit-fold").count() && !(await page.locator(".edit-fold").evaluate(el=>el.hasAttribute("open")))) await page.locator(".edit-fold > summary").click();
  await page.getByLabel("文稿草稿").fill("# 第一稿");
  await page.getByRole("button", { name: "保存新版本", exact: true }).click();
  await expect(page.locator(".safe-markdown")).toContainText("第一稿");
  await page.locator(".center-tools-menu > summary").click();
  await page.getByRole("button", { name: "任务设置", exact: true }).click();
  await page.getByRole("button", { name: "审阅", exact: true }).click();
  await page.getByRole("button", { name: "预览发送内容", exact: true }).click();
  await expect(page.locator(".ai-preview pre")).toContainText("角色：review");
  await page.getByRole("button", { name: "修订", exact: true }).click();
  await expect(page.locator(".ai-preview")).toHaveCount(0, { timeout: 1000 });
});

test("切换任务不会携带上一任务尚未保存的草稿", async ({ page }, testInfo) => {
  await workspace(page, "草稿归属验收");
  await task(page, "甲任务");
  await page.getByRole("button", { name: "成果", exact: true }).click();
  if (await page.locator(".edit-fold").count() && !(await page.locator(".edit-fold").evaluate(el=>el.hasAttribute("open")))) await page.locator(".edit-fold > summary").click();
  await page.getByLabel("文稿草稿").fill("甲任务未保存内容");
  await task(page, "乙任务");
  await page.getByRole("button", { name: "成果", exact: true }).click();
  if (await page.locator(".edit-fold").count() && !(await page.locator(".edit-fold").evaluate(el=>el.hasAttribute("open")))) await page.locator(".edit-fold > summary").click();
  await expect(page.getByLabel("文稿草稿")).not.toHaveValue(
    "甲任务未保存内容",
    { timeout: 1000 },
  );
  await page.setViewportSize({ width: 390, height: 844 });
  if (await page.getByRole("button",{name:"收起工作栏"}).isVisible()) await page.getByRole("button",{name:"收起工作栏"}).click();
  if (await page.locator("#workspace-sidebar").isHidden()) await page.getByRole("button",{name:"展开侧边栏"}).click();
  const opened = page.locator(".project-tree");
  await expect(opened.getByRole("button", { name: "甲任务", exact:true })).toBeVisible();
  await expect(opened.getByRole("button", { name: "乙任务", exact:true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("workbench-mobile-task-tabs.png") });
  await opened.getByRole("button", { name: "甲任务", exact:true }).click();
  await page.getByRole("button", { name: "查看成果", exact: true }).click();
  if (await page.locator(".edit-fold").count() && !(await page.locator(".edit-fold").evaluate(el=>el.hasAttribute("open")))) await page.locator(".edit-fold > summary").click();
  await expect(page.getByLabel("文稿草稿")).toHaveValue("甲任务未保存内容");
});

test("工程上下文经负责人发布后，按选择进入新任务预览且不自动调用模型", async ({
  page,
}) => {
  await workspace(page, "工程上下文验收");
  await page.locator(".center-tools-menu > summary").click();
  await page.getByRole("button", { name: "工程", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "让任务知道项目走到哪里" }),
  ).toBeVisible();
  await page
    .getByLabel("项目目标")
    .fill("ENGINEERING-CONTEXT-MARKER：完成可追溯协作平台");
  await page.getByLabel("约束").fill("每次模型调用由所有者确认");
  await page
    .getByLabel("已确认决定与理由")
    .fill("聊天与正式指令分开，因为普通交流不应消耗额度");
  await page.getByLabel("未解决问题与风险").fill("跨设备执行待后续验证");
  await page
    .getByLabel("工作约定与受控任务说明")
    .fill("仅使用受控工具，并保留测试证据");
  await page.getByRole("button", { name: "提交上下文提议" }).click();
  await page.getByRole("button", { name: "确认发布" }).click();
  await expect(page.locator(".context-badge")).toContainText("v1");
  await page.locator(".center-tools-menu > summary").click();
  await page.getByRole("button", { name: "任务设置", exact: true }).click();
  await expect(page.getByText("使用当前正式工程上下文 v1")).toBeVisible();
  await page.getByLabel("任务标题").fill("带上下文的新任务");
  await page.getByLabel("任务目标").fill("整理项目简介");
  await page.getByLabel("完成标准").fill("保留正式约束");
  await page.getByRole("button", { name: "创建任务", exact: true }).click();
  await page.getByRole("button", { name: "预览发送内容", exact: true }).click();
  await expect(page.locator(".ai-preview pre")).toContainText(
    "ENGINEERING-CONTEXT-MARKER",
  );
  await expect(page.locator(".run-row")).toHaveCount(0);
});
