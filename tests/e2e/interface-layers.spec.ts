import { test, expect } from "@playwright/test";

test("紧凑工作菜单、额度手动刷新、项目信息顶层与窄窗分栏不遮挡", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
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
  await expect(
    page.getByRole("button", { name: "独思间", exact: true }),
  ).toBeVisible();
  const session = await (await page.request.get("/api/session")).json();
  const checked = await page.request.post(
    "/api/connections/agent-connection-codex/check",
    {
      headers: { "x-relay-csrf": session.csrf },
      data: {},
    },
  );
  expect(checked.ok(), await checked.text()).toBe(true);
  await page.getByRole("button", { name: "独思间", exact: true }).click();
  await page.getByRole("button", { name: "新建或加入项目" }).click();
  await page.getByLabel("新项目名称").fill("浮层与菜单检查");
  await page.getByRole("button", { name: "创建个人项目", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "浮层与菜单检查", exact: true }),
  ).toBeVisible();
  const before = (await (await page.request.get("/api/home")).json()).usage
    .runs;
  const input = page.getByLabel("个人对话消息");
  await input.fill("未发送的草稿，不应因查看额度或计划而调用模型");
  if (await page.getByRole("button", { name: "收起工作栏" }).isVisible())
    await page.getByRole("button", { name: "收起工作栏" }).click();
  for (const [choice, name] of [
    ["计划模式", "计划"],
    ["持续目标", "持续目标"],
    ["选择 Skill", "Skill"],
  ]) {
    await page.getByRole("button", {name:"普通聊天",exact:true}).click();
    await page
      .getByRole("button", { name: "添加：计划、目标与 Skill", exact: true })
      .click();
    const menu = page.getByRole("region", { name: "工作方式", exact: true });
    await expect(menu).toBeInViewport();
    await menu.getByRole("button", { name: choice, exact: false }).click();
    if (choice === "选择 Skill") {
      const manager=page.getByRole("dialog",{name:"Skill 管理",exact:true});
      await expect(manager).toBeInViewport();
      await page.getByRole("button",{name:"关闭 Skill 管理"}).click();
      await expect(input).toHaveValue("未发送的草稿，不应因查看额度或计划而调用模型");
      continue;
    }
    await expect(
      page
        .getByRole("region", { name: "计划与持续协作", exact: true })
        .getByRole("button", { name, exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
    await expect(input).toHaveValue(
      "未发送的草稿，不应因查看额度或计划而调用模型",
    );
  }
  await page.getByRole("button", {name:"普通聊天",exact:true}).click();
  for (const width of [1120, 980, 760]) {
    await page.setViewportSize({ width, height: 900 });
    // Crossing this breakpoint intentionally collapses the pane via a media-query event.
    // Wait for that React update before opening and measuring, not a racing isVisible().
    if (width === 1120)
      await expect(page.getByRole("button", { name: "展开工作栏" })).toBeVisible();
    if (await page.getByRole("button", { name: "展开工作栏" }).isVisible())
      await page.getByRole("button", { name: "展开工作栏" }).click();
    await expect(page.locator("#workspace-work")).toBeVisible();
    const chat = await page.locator(".workspace-chat-lane").boundingBox();
    const work = await page.locator("#workspace-work").boundingBox();
    expect(chat!.x + chat!.width).toBeLessThanOrEqual(work!.x + 1);
    // Both auxiliary panes now remain open; their widths share this viewport.
    await expect(page.locator("#workspace-sidebar")).toBeVisible();
    expect(chat!.width).toBeGreaterThanOrEqual(width < 980 ? 240 : 300);
    await expect(input).toBeInViewport();
    const refresh = page.getByRole("button", {
      name: "手动刷新额度",
      exact: true,
    });
    await expect(refresh).toBeInViewport();
    await refresh.click();
    const quota = page.getByRole("region", { name: "额度详情", exact: true });
    await expect(quota).toBeInViewport();
    await expect(quota).toContainText("模拟窗口");
    const refreshInside = quota.getByRole("button", {
      name: "刷新额度（不调用模型）",
      exact: true,
    });
    await expect(refreshInside).toBeEnabled();
    expect(
      await refreshInside.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return el.contains(
          document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2),
        );
      }),
    ).toBe(true);
    await refreshInside.click();
    await page.keyboard.press("Escape");
    await expect(quota).toBeHidden();
    await page.getByRole("button", { name: "项目信息", exact: true }).click();
    const info = page.getByRole("dialog", { name: "项目信息", exact: true });
    await expect(info).toBeInViewport();
    expect(await info.evaluate((el) => el.matches(":modal"))).toBe(true);
    const source = info.getByLabel("资料名称", { exact: true });
    await source.fill("材料.md");
    expect(
      await source.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return document.elementFromPoint(r.left + 8, r.top + 8) === el;
      }),
    ).toBe(true);
    await page.keyboard.press("Escape");
    await expect(info).toBeHidden();
  }
  await page.screenshot({ path: testInfo.outputPath("interface-columns-760.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  if (await page.getByRole("button", { name: "展开工作栏" }).isVisible())
    await page.getByRole("button", { name: "展开工作栏" }).click();
  await expect(page.locator("#workspace-work")).toBeInViewport();
  await expect(page.locator(".workspace-chat-lane")).toBeHidden();
  await page.getByRole("button", { name: "收起工作栏" }).click();
  await expect(input).toBeInViewport();
  expect((await (await page.request.get("/api/home")).json()).usage.runs).toBe(
    before,
  );
});
