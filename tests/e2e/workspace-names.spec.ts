import { test, expect } from "@playwright/test";

test("入口默认名称、自定义、刷新保持和恢复默认，不调用 AI", async ({ page }) => {
  const calls: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST") calls.push(new URL(request.url()).pathname);
  });
  await page.goto("/");
  if (await page.getByRole("heading", { name: "建立你的账号" }).isVisible()) {
    await page.getByLabel("一次性凭证").fill("E2E-ONLY-BOOTSTRAP-TOKEN-32-CHARS");
    await page.getByLabel("用户名").fill("小明");
    await page.getByLabel("密码").fill("ab12cd");
    await page.getByRole("button", { name: "创建账号", exact: true }).click();
  } else {
    await page.getByLabel("用户名").fill("小明");
    await page.getByLabel("密码").fill("ab12cd");
    await page.getByRole("button", { name: "登录", exact: true }).click();
  }
  const nav = page.getByRole("navigation", { name: "工作区导航" });
  const work = nav.getByRole("group", { name: "工作入口" });
  const utilities = nav.getByRole("group", { name: "设置与账号" });
  await expect(work.getByRole("button", { name: "独思间" })).toBeVisible();
  await expect(work.getByRole("button", { name: "星织处" })).toBeVisible();
  await expect(utilities.getByRole("button", { name: "我的 AI" })).toBeVisible();
  const desktopGap = await page.evaluate(() =>
    document.querySelector(".account-utilities")!.getBoundingClientRect().left -
    document.querySelector(".account-workspaces")!.getBoundingClientRect().right,
  );
  expect(desktopGap).toBeGreaterThan(16);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.setViewportSize({ width: 1280, height: 800 });
  await nav.getByRole("button", { name: "入口名称" }).click();
  const dialog = page.getByRole("dialog", { name: "自定义入口名称" });
  await dialog.getByLabel("个人入口").fill("我的书房");
  await dialog.getByLabel("协作入口").fill("同行小筑");
  await dialog.getByRole("button", { name: "保存名称" }).click();
  await expect(nav.getByRole("button", { name: "我的书房" })).toBeVisible();
  await expect(nav.getByRole("button", { name: "同行小筑" })).toBeVisible();
  await page.reload();
  await expect(nav.getByRole("button", { name: "我的书房" })).toBeVisible();
  await nav.getByRole("button", { name: "入口名称" }).click();
  await dialog.getByRole("button", { name: "填入默认名称" }).click();
  await dialog.getByRole("button", { name: "保存名称" }).click();
  await expect(nav.getByRole("button", { name: "独思间" })).toBeVisible();
  await expect(nav.getByRole("button", { name: "星织处" })).toBeVisible();
  expect(calls.filter((path) => !["/api/bootstrap", "/api/login", "/api/account/workspace-names"].includes(path))).toEqual([]);
});
