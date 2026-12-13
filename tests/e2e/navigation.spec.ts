import { test, expect } from "@playwright/test";

test("左上返回逐页退回，保留工作区草稿和选择，退出清空历史，不调用 AI", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  const setup = await page.getByRole("heading", { name: "建立你的账号" }).isVisible();
  if (setup) await page.getByLabel("一次性凭证").fill("E2E-ONLY-BOOTSTRAP-TOKEN-32-CHARS");
  await page.getByLabel("用户名").fill("小明");
  await page.getByLabel("密码").fill("ab12cd");
  await page.getByRole("button", { name: setup ? "创建账号" : "登录", exact: true }).click();
  const nav = page.getByRole("navigation", { name: "工作区导航" });
  const back = nav.getByRole("button", { name: "返回上一个界面", exact: true });
  await expect(back).toBeDisabled();
  await nav.getByRole("button", { name: "星织处", exact: true }).click();
  await expect(back).toBeDisabled(); // Current page is not a new history entry.
  await nav.getByRole("button", { name: "独思间", exact: true }).click();
  await page.getByRole("button", { name: "Todo · 代码协作示例", exact: true }).click();
  const draft = page.getByLabel("个人对话消息");
  await draft.fill("离开前未发送的消息");
  await page.locator(".center-tools-menu > summary").click();
  await page.getByRole("button", { name: "任务设置", exact: true }).click();
  // Opening AI work already expands the task form when no task is selected.
  await expect(page.getByLabel("任务标题", { exact: true })).toBeVisible();
  await page.getByLabel("任务标题", { exact: true }).fill("未提交的任务草稿");
  await page.getByLabel("任务目标", { exact: true }).fill("查看连接后仍保留，不创建任务");
  const before = (await (await page.request.get("/api/home")).json()).usage.runs;
  await nav.getByRole("button", { name: "我的 AI", exact: true }).click();
  const addition = page.getByRole("heading", { name: "添加连接", exact: true });
  await expect(addition).toBeVisible();
  await page.getByRole("button", { name: /添加模型 API/ }).click();
  await expect(page.getByRole("region", { name: "配置模型 API" })).toBeVisible();
  await nav.getByRole("button", { name: "我的 AI", exact: true }).click();
  await expect(page.getByRole("region", { name: "配置模型 API" })).toBeVisible();
  await back.click();
  await expect(addition).toBeVisible();
  await expect(page.getByRole("region", { name: "配置模型 API" })).toHaveCount(0);
  await back.click();
  await expect(page.getByRole("heading", { name: "Todo · 代码协作示例", exact: true, level: 1 })).toBeVisible();
  await expect(draft).toHaveValue("离开前未发送的消息");
  await expect(page.getByLabel("任务标题", { exact: true })).toHaveValue("未提交的任务草稿");
  await expect(page.getByLabel("任务目标", { exact: true })).toHaveValue("查看连接后仍保留，不创建任务");
  await expect(page.locator("#workspace-work")).toBeVisible();
  await nav.getByRole("button", { name: "我的 AI", exact: true }).click();
  await expect(page.getByRole("heading", { name: "我的 AI", exact: true })).toBeVisible();
  for (const width of [980, 760, 390]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await back.focus();
    await nav.getByRole('button', { name: '退出', exact: true }).focus();
    await expect(nav.getByRole('button', { name: '退出', exact: true })).toBeInViewport();
  }
  await expect(back).toBeInViewport();
  expect(await back.evaluate(el => {
    const r = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
  })).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await back.focus();
  await page.keyboard.press("Enter");
  await expect(draft).toHaveValue("离开前未发送的消息");
  await page.setViewportSize({ width: 1440, height: 900 });
  await back.click();
  await expect(back).toBeDisabled();
  expect((await (await page.request.get("/api/home")).json()).usage.runs).toBe(before);
  await nav.getByRole("button", { name: "我的 AI", exact: true }).click();
  await nav.getByRole("button", { name: "退出", exact: true }).click();
  await page.getByLabel("用户名").fill("小明");
  await page.getByLabel("密码").fill("ab12cd");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(back).toBeDisabled();
});
