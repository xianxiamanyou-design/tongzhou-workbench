import { test, expect, type Page } from "@playwright/test";

async function login(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  const setup = await page
    .getByRole("heading", { name: "建立你的账号" })
    .isVisible();
  if (setup)
    await page
      .getByLabel("一次性凭证")
      .fill("E2E-ONLY-BOOTSTRAP-TOKEN-32-CHARS");
  await page.getByLabel("用户名").fill("小明");
  await page.getByLabel("密码").fill("ab12cd");
  await page
    .getByRole("button", { name: setup ? "创建账号" : "登录", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "我的 AI", exact: true }),
  ).toBeVisible();
}
async function post(page: Page, url: string, data: unknown) {
  const s = await (await page.request.get("/api/session")).json();
  const r = await page.request.post(url, {
    headers: { "x-relay-csrf": s.csrf },
    data,
  });
  expect(r.ok(), await r.text()).toBe(true);
  return r.json();
}
const panel = (page: Page) =>
  page.getByRole("region", { name: "项目工作项", exact: true });

test("两账号推进工作项，人工交接、批注、采纳导出均无模型调用", async ({
  page,
  browser,
}, testInfo) => {
  test.setTimeout(90000);
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await login(page);
  await page.getByRole("button", { name: "新建或加入项目" }).click();
  await page.getByLabel("新项目名称").fill("推进与外部交接页面验收");
  await page.getByRole("button", { name: "创建共享项目", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "推进与外部交接页面验收", exact: true }),
  ).toBeVisible();
  const home = await (await page.request.get("/api/home")).json(),
    project = home.projects.find(
      (p: any) => p.name === "推进与外部交接页面验收",
    );
  const invitation = await post(
    page,
    `/api/projects/${project.id}/invitations`,
    {},
  );
  const ctx = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    }),
    member = await ctx.newPage();
  const peerLogin = await ctx.request.post("http://127.0.0.1:4318/api/login", {
    data: { username: "小红", password: "xy12ab" },
  });
  const invited = peerLogin.ok()
    ? await ctx.request.post("http://127.0.0.1:4318/api/invitations/accept", {
        headers: {
          "x-relay-csrf": (
            await (
              await ctx.request.get("http://127.0.0.1:4318/api/session")
            ).json()
          ).csrf,
        },
        data: { token: invitation.token },
      })
    : await ctx.request.post("http://127.0.0.1:4318/api/invitations/accept", {
        data: { token: invitation.token, username: "小红", password: "xy12ab" },
      });
  expect(invited.ok(), await invited.text()).toBe(true);
  await member.goto("/");
  await member
    .getByRole("button", { name: "推进与外部交接页面验收", exact: true })
    .click();
  await expect(
    member.getByRole("heading", {
      name: "推进与外部交接页面验收",
      exact: true,
    }),
  ).toBeVisible();
  await page.locator(".center-tools-menu > summary").click();
  await page.getByRole("button", { name: "项目推进", exact: true }).click();
  await panel(page).getByLabel("工作项标题").fill("完善项目介绍");
  await panel(page)
    .getByRole("button", { name: "加入清单", exact: true })
    .click();
  await member.locator(".center-tools-menu > summary").click();
  await member.getByRole("button", { name: "项目推进", exact: true }).click();
  const card = panel(member)
    .locator(".work-card")
    .filter({ hasText: "完善项目介绍" });
  await card.getByRole("button", { name: "我来负责" }).click();
  await card.getByLabel("完善项目介绍进度").selectOption("acceptance");
  const ownerCard = panel(page)
    .locator(".work-card")
    .filter({ hasText: "完善项目介绍" });
  await expect(ownerCard.getByLabel("完善项目介绍进度")).toHaveValue(
    "acceptance",
  );
  await ownerCard.getByLabel("完善项目介绍进度").selectOption("done");
  await panel(page).getByLabel("筛选工作项").selectOption("all");
  await expect(ownerCard.getByLabel("完善项目介绍进度")).toHaveValue("done");
  await expect(panel(page)).toBeInViewport();
  await page.locator(".center-tools-menu > summary").click();
  await page
    .getByRole("button", { name: "任务设置", exact: true })
    .first()
    .click();
  await page.getByLabel("任务标题", { exact: true }).fill("外部项目介绍");
  await page.getByLabel("任务目标", { exact: true }).fill("介绍本地协作工作台");
  await page.getByLabel("完成标准", { exact: true }).fill("普通聊天不调用 AI");
  await page.getByRole("button", { name: "创建任务", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "外部项目介绍", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "成果", exact: true }).first().click();
  if (await page.locator(".edit-fold").count() && !(await page.locator(".edit-fold").evaluate(el=>el.hasAttribute("open")))) await page.locator(".edit-fold > summary").click();
  await page.locator(".result-extra-tools > summary").click();
  const handoff = page
    .locator("details.project-work-panel")
    .filter({ has: page.locator("summary", { hasText: /^豆包 · 人工交接$/ }) });
  await handoff.locator(":scope > summary").click();
  await handoff.getByText("准备一份新交接", { exact: true }).click();
  await handoff.getByRole("button", { name: "预览交接内容" }).click();
  await expect(handoff).toContainText("允许返回：document.md");
  await handoff
    .getByRole("button", { name: "确认保存交接包（不发送）" })
    .click();
  await handoff.getByRole("button", { name: "我已在豆包提交" }).click();
  // Fixture stands in for an externally returned text, not a claim of real Doubao use.
  await handoff
    .getByLabel("豆包返回文稿")
    .fill(
      "# 外部回传模拟\n当前在 Mac 运行，普通聊天不调用 AI，AI 任务逐次确认。",
    );
  await handoff.getByRole("button", { name: "预检返回内容与差异" }).click();
  await handoff.getByRole("button", { name: "确认保存外部成果" }).click();
  await expect(handoff).toContainText("已保存独立版本");
  await page.getByLabel("查看文稿版本").selectOption({ index: 1 });
  const feedback = page
    .locator("details.project-work-panel")
    .filter({ has: page.locator("summary", { hasText: /^批注与修改意见/ }) });
  await feedback.locator(":scope > summary").click();
  await feedback.getByLabel("成果批注").fill("补充未支持跨设备的边界");
  await feedback.getByRole("button", { name: "添加批注", exact: true }).click();
  await feedback
    .getByRole("button", { name: "转为工作项", exact: true })
    .click();
  await expect(feedback).toContainText("补充未支持跨设备的边界");
  await page.getByRole("button", { name: "采纳此版本", exact: true }).click();
  await page
    .getByRole("button", { name: "导出已采纳副本", exact: true })
    .click();
  await expect(page.getByRole("status")).toContainText("导出");
  const after = await (await page.request.get("/api/home")).json();
  expect(after.usage.runs).toBe(home.usage.runs);
  await page.locator(".center-tools-menu > summary").click();
  await page.getByRole("button", { name: "项目推进", exact: true }).click();
  await page.screenshot({ path: testInfo.outputPath("project-work-desktop.png") });
  await page.setViewportSize({ width: 760, height: 850 });
  await expect(page.locator("#workspace-work")).toBeHidden();
  await page.locator(".center-tools-menu > summary").click();
  await page.getByRole("button", { name: "项目推进", exact: true }).click();
  await expect(panel(page)).toBeInViewport();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("project-work-narrow.png") });
  await page.getByRole("button", { name: "展开工作栏" }).click();
  await expect(page.locator("#workspace-work")).toBeInViewport();
  await page.getByRole("button", { name: "收起工作栏" }).click();
  await expect(panel(page)).toBeInViewport();
  expect(errors).toEqual([]);
  await ctx.close();
});

test("独立网页样本浏览器模拟验收要确认，报告图片不冒充真实验收", async ({
  page,
}, testInfo) => {
  test.setTimeout(60000);
  await login(page);
  const s = await post(page, "/api/project-work/sample", {
    clientId: crypto.randomUUID(),
  });
  await post(page, "/api/connections/agent-connection-codex/check", {});
  await page.reload();
  await page.getByRole("button", { name: "独思间", exact: true }).click();
  await page.getByRole("button", { name: "小网页 · 交接与验收样本", exact: true }).click();
  await page
    .getByRole("button", { name: "修复网页计数按钮", exact: true })
    .first()
    .click();
  await expect(
    page.getByRole("heading", { name: "修复网页计数按钮", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "成果", exact: true }).first().click();
  if (await page.locator(".edit-fold").count() && !(await page.locator(".edit-fold").evaluate(el=>el.hasAttribute("open")))) await page.locator(".edit-fold > summary").click();
  const panel = page
    .locator("details.project-work-panel")
    .filter({ has: page.locator("summary", { hasText: /^浏览器交互验收/ }) });
  await panel.locator(":scope > summary").click();
  await expect(panel.getByRole("button", {name:"预览浏览器验收请求"})).toBeHidden();
  await panel.locator(".browser-check-setup > summary").click();
  await expect(panel).toContainText("模拟环境仅验证流程");
  await panel
    .getByRole("button", { name: "检查网页资源（不调用 AI）" })
    .click();
  await expect(panel).toContainText("可选入口：index.html");
  expect(
    (await (await page.request.get(`/api/tasks/${s.task.id}`)).json()).runs,
  ).toHaveLength(0);
  await panel
    .getByLabel("浏览器检查执行入口", { exact: true })
    .selectOption("agent-connection-codex");
  await panel
    .getByLabel("浏览器检查模型", { exact: true })
    .selectOption("simulated-a");
  await panel.getByRole("button", { name: "预览浏览器验收请求" }).click();
  const dialog = page.getByRole("dialog", { name: "确认这一次 AI 调用" });
  await expect(dialog).toContainText(s.versionId);
  await expect(dialog).toContainText("browser_tool");
  await page.getByRole("button", { name: "关闭调用确认" }).click();
  const taskBefore = await (
    await page.request.get(`/api/tasks/${s.task.id}`)
  ).json();
  expect(taskBefore.runs).toHaveLength(0);
  // Confirmation uses the same persisted request after closing, without preparing an extra one.
  const requests = await (
    await page.request.get(`/api/projects/${s.project.id}/requests`)
  ).json();
  await post(page, `/api/requests/${requests[0].id}/confirm`, {});
  await expect(panel).toContainText("执行结束", { timeout: 15000 });
  await expect(panel.getByRole("img")).toHaveCount(0);
  await panel.getByRole("button", { name: "截图", exact: true }).click();
  await expect(panel.getByRole("img")).toHaveCount(1);
  await expect(panel.getByRole("img")).toHaveAttribute("alt", /模拟图片/);
  const detail = await (
    await page.request.get(`/api/tasks/${s.task.id}`)
  ).json();
  expect(detail.reviews).toHaveLength(0);
  expect(detail.versions).toHaveLength(1);
  await page.screenshot({ path: testInfo.outputPath("browser-verification-mock.png") });
});
