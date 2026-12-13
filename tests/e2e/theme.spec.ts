import { test, expect } from "@playwright/test";

test("主题跟随系统、手动覆盖、刷新持久化与跨页面显示，无模型调用", async ({ page, context }, testInfo) => {
  const errors: string[] = [];
  const calls: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("request", r => { if (r.method() === "POST") calls.push(r.url()); });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/");
  const picker = page.getByLabel("界面主题");
  await expect(picker).toHaveValue("system");
  const scheme = () => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme);
  await expect.poll(scheme).toBe("dark");
  await picker.selectOption("light");
  await expect.poll(scheme).toBe("light");
  await page.reload();
  await expect(picker).toHaveValue("light");
  await picker.selectOption("system");
  await page.emulateMedia({ colorScheme: "light" });
  await expect.poll(scheme).toBe("light");
  await picker.selectOption("dark");
  await page.reload();
  await expect(picker).toHaveValue("dark");
  await expect.poll(scheme).toBe("dark");
  const second = await context.newPage();
  await second.goto("/");
  await picker.selectOption("light");
  await expect(second.getByLabel("界面主题")).toHaveValue("light");
  await second.close();
  expect(calls).toEqual([]);
  await picker.selectOption("dark");
  await page.screenshot({ path: testInfo.outputPath("theme-login-dark.png"), fullPage: true });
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
  await expect(page.locator(".account-bar")).toBeVisible();
  await picker.selectOption("light");
  await expect.poll(() => picker.evaluate((element) => getComputedStyle(element).color)).toBe("rgb(32, 50, 41)");
  await picker.selectOption("dark");
  calls.length = 0;
  await page.screenshot({ path: testInfo.outputPath("theme-chat-dark.png"), fullPage: true });
  await page.getByRole("button", { name: "我的 AI", exact: true }).click();
  await expect(page.locator(".tools-page")).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("theme-connections-dark.png"), fullPage: true });
  await page.getByRole("button", { name: "独思间", exact: true }).click();
  await page.getByRole("button", { name: "打开 Todo 经典任务视图" }).click();
  await page.getByRole("button", { name: "新建任务", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("theme-dialog-dark.png"), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: testInfo.outputPath("theme-mobile-dark.png"), fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  // Opening account details now refreshes official quota metadata, never a prompt.
  expect(calls.every(url => /\/api\/connections\/[^/]+\/usage\/refresh$/.test(url))).toBe(true);
  expect(errors).toEqual([]);
});
