import { test, expect } from "@playwright/test";

test("两人聊天、搜索引用、依次邀请两个 AI 回答并继续讨论", async ({
  page,
  browser,
}, testInfo) => {
  test.setTimeout(180000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/");
  if (await page.getByRole("heading", { name: "建立你的账号" }).isVisible()) {
    await page
      .getByLabel("一次性凭证")
      .fill("E2E-ONLY-BOOTSTRAP-TOKEN-32-CHARS");
    await page.getByLabel("用户名").fill("小明");
    await page.getByLabel("密码").fill("ab12cd");
    await page.getByRole("button", { name: "创建账号" }).click();
  } else {
    await page.getByLabel("用户名").fill("小明");
    await page.getByLabel("密码").fill("ab12cd");
    await page.getByRole("button", { name: "登录", exact: true }).click();
  }
  await page.getByRole("button", { name: "新建或加入项目" }).click();
  await page.getByLabel("新项目名称").fill("工作台改版验收");
  await page.getByRole("button", { name: "创建共享项目" }).click();
  await expect(page.getByText("模拟测试模式 · 本页的 AI 请求不会调用真实 Codex 或 Hermes，成果不计入真实验收。")).toBeVisible();
  await page.getByRole("button", { name: "我的 AI", exact: true }).click();
  for (const name of ["Codex", "Hermes"]) {
    await page
      .locator(".connection-list")
      .getByRole("button", { name: new RegExp(name, "i") })
      .click();
    await page.getByRole("button", { name: "检查并刷新模型目录", exact: true }).click();
    await page.locator(`.connection-row[data-connection-id="agent-connection-${name.toLowerCase()}"]`).getByRole("button", { name: "编辑连接", exact: true }).click();
    await page.getByLabel("工作台改版验收", { exact: true }).check();
    await page.getByRole("button", { name: "保存连接设置" }).click();
    await expect(page.getByRole("dialog", { name: "编辑连接", exact: true })).toHaveCount(0);
  }
  await page.getByRole("button", { name: "星织处", exact: true }).click();
  await expect(page.getByRole("button", {name:"请 AI 协助",exact:true})).toBeVisible();
  await page.getByRole("button", { name: "项目信息" }).click();
  await page.getByRole("button", { name: "生成一次性邀请" }).click();
  const invite = await page.locator(".member-panel code").innerText();
  await page.getByRole("button", { name: "关闭项目信息" }).click();
  const context = await browser.newContext();
  const teammate = await context.newPage();
  teammate.on("pageerror", (error) => errors.push(error.message));
  try {
    await teammate.goto("/");
    await teammate.getByPlaceholder("邀请凭证").fill(invite);
    await teammate.getByRole("button", { name: "预览邀请" }).click();
    await teammate.getByLabel("用户名").fill("小红");
    await teammate.getByLabel("密码").fill("xy12ab");
    await teammate.getByRole("button", { name: "确认加入" }).click();
    await teammate
      .locator(".project-tree")
      .getByRole("button", { name: "工作台改版验收", exact: true })
      .click();
    await teammate.getByLabel("普通聊天消息").fill("请保留原来的项目目标");
    await teammate.getByRole("button", { name: "发送消息" }).click();
    await expect(page.locator(".message-list")).toContainText(
      "请保留原来的项目目标",
    );
    await page
      .locator(".message-row")
      .filter({ hasText: "请保留原来的项目目标" })
      .getByRole("button", { name: "引用回复" })
      .click();
    await page.getByLabel("普通聊天消息").fill("同意，我会在任务里明确写出");
    await page.getByRole("button", { name: "发送消息" }).click();
    await expect(page.locator(".reply-quote")).toContainText("小红");
    await page.getByRole("button", { name: "搜索" }).click();
    await page.getByLabel("搜索项目讨论").fill("原来的项目目标");
    await page
      .locator(".conversation-search")
      .getByRole("button", { name: "搜索" })
      .click();
    await expect(page.locator(".conversation-search")).toContainText(
      "请保留原来的项目目标",
    );
    await page.getByLabel("搜索项目讨论").fill("没有的结果");
    await expect(page.locator(".conversation-search")).not.toContainText(
      "请保留原来的项目目标",
    );
    await page.getByLabel("搜索项目讨论").fill("原来的项目目标");
    await page
      .locator(".conversation-search")
      .getByRole("button", { name: "搜索" })
      .click();
    await expect(page.locator(".conversation-search")).toContainText(
      "请保留原来的项目目标",
    );
    await page.locator(".conversation-search > button").first().click();
    await teammate.getByRole("button", { name: "请 AI 协助" }).click();
    await teammate.getByLabel("本次问题").fill("如何理解保留项目目标？");
    await teammate.getByRole("button", { name: "再邀请一位 AI" }).click();
    await teammate
      .getByLabel("接收方 2执行入口")
      .selectOption("agent-connection-hermes");
    await teammate.getByLabel("接收方 2模型").selectOption("simulated-b");
    await teammate.getByRole("button", { name: "预览发送内容" }).click();
    await expect(teammate.locator(".question-preview pre")).toContainText(
      "如何理解保留项目目标",
    );
    const before = (await (await teammate.request.get("/api/home")).json())
      .usage.runs;
    await teammate
      .getByRole("button", { name: "提交给 AI 所有者确认" })
      .click();
    expect(
      (await (await teammate.request.get("/api/home")).json()).usage.runs,
    ).toBe(before);
    const question = page
      .locator(".task-entry")
      .filter({ hasText: "如何理解保留项目目标" });
    await expect(question).toContainText("等待 AI 所有者确认");
    await expect(page.locator(".tree-project").filter({hasText:"工作台改版验收"}).locator(".tree-pending")).toHaveText("2");
    const ownerRunsBefore = (await (await page.request.get("/api/home")).json()).usage.runs;
    await page.locator(".center-tools-menu > summary").click();
    await page.getByRole("button", {name:"任务设置",exact:true}).click();
    await page.locator("#pending-ai-requests").scrollIntoViewIfNeeded();
    await expect(page.locator("#pending-ai-requests")).toBeInViewport();
    await page.getByRole("navigation", { name: "已打开的讨论与任务" }).getByRole("button", { name: "普通聊天" }).click();
    await question
      .locator(".feed-request")
      .first()
      .getByRole("button", { name: "查看后确认" })
      .click();
    const confirm = page.getByRole("dialog", { name: "确认这一次 AI 调用" });
    await expect(confirm).toContainText("如何理解保留项目目标？");
    await expect(confirm).toContainText("我的 Mac codex");
    await expect(confirm).toContainText("simulated-a");
    await expect(confirm).toContainText("本次模拟不会消耗真实订阅额度");
    await page.keyboard.press("Shift+Tab");
    await expect(confirm.getByRole("button", { name: "确认并执行这一步" })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(confirm.getByRole("button", { name: "关闭调用确认" })).toBeFocused();
    await page.screenshot({ path: testInfo.outputPath("workbench-call-confirm.png") });
    await confirm.getByRole("button", { name: "暂不执行" }).click();
    expect((await (await page.request.get("/api/home")).json()).usage.runs).toBe(ownerRunsBefore);
    await question.locator(".feed-request").first().getByRole("button", { name: "查看后确认" }).click();
    await confirm.getByRole("button", { name: "确认并执行这一步" }).click();
    await expect(page.getByText("执行请求已提交；请在对应任务中查看状态和成果。")).toBeVisible();
    await expect(page.locator(".ai-answer")).toHaveCount(1);
    await question
      .locator(".feed-request")
      .nth(1)
      .getByRole("button", { name: "查看后确认" })
      .click();
    await expect(confirm).toContainText("simulated-b");
    await confirm.getByRole("button", { name: "确认并执行这一步" }).click();
    await expect(page.locator(".ai-answer")).toHaveCount(2);
    await expect(page.locator(".tree-project").filter({ hasText: "工作台改版验收" })).toHaveText("工作台改版验收");
    await expect(page.locator(".available-ai-list")).toHaveCount(0);
    await teammate
      .locator(".ai-answer")
      .first()
      .getByRole("button", { name: "引用回答" })
      .click();
    await teammate.getByLabel("普通聊天消息").fill("这条回答还需要补充范围");
    await teammate
      .getByRole("button", { name: "发送消息" })
      .click({ timeout: 5000 });
    await expect(teammate.locator(".message-list")).toContainText(
      "这条回答还需要补充范围",
    );
    await page
      .locator(".ai-answer")
      .first()
      .getByRole("button", { name: "查看来源" })
      .click();
    await expect(
      page.getByRole("complementary", { name: "讨论详情" }),
    ).toContainText("小红");
    const sharedInput = teammate.getByLabel("普通聊天消息");
    await sharedInput.fill("@");
    await teammate.getByRole("listbox", { name: "选择共享项目 AI" }).getByRole("option", { name: /Codex/i }).click();
    await sharedInput.fill(`${await sharedInput.inputValue()}请再给团队一个建议`);
    await expect(teammate.getByText("等待 AI 所有者确认，不会立即调用", { exact: false })).toBeVisible();
    const mentionRunsBefore = (await (await teammate.request.get("/api/home")).json()).usage.runs;
    await teammate.getByRole("button", { name: "提交 AI 请求" }).click();
    await expect(teammate.locator(".message-list")).toContainText("请再给团队一个建议");
    expect((await (await teammate.request.get("/api/home")).json()).usage.runs).toBe(mentionRunsBefore);
    await expect(page.locator(".message-list")).toContainText("请再给团队一个建议");
    await expect(page.locator(".message-row").filter({ hasText: "请再给团队一个建议" })).toContainText("等待 AI 所有者确认");
    await page.getByRole("button", { name: "关闭详情" }).click();
    const side = page.locator("#workspace-sidebar");
    const wideBefore = await page.locator(".workspace-chat-lane").boundingBox();
    await page.getByRole("button", { name: "收起侧边栏" }).click({ timeout: 10000 });
    await expect(side).toBeHidden();
    const wideAfter = await page.locator(".workspace-chat-lane").boundingBox();
    expect(wideAfter!.width).toBeGreaterThan(wideBefore!.width);
    await page.reload();
    await expect(page.getByRole("button", { name: "展开侧边栏" })).toBeVisible();
    await page.getByRole("button", { name: "展开侧边栏" }).click({ timeout: 10000 });
    await expect(side).toBeVisible();
    const composerHeight = (await page.getByLabel("普通聊天消息").boundingBox())!.height;
    expect(composerHeight).toBeGreaterThanOrEqual(48);
    expect(composerHeight).toBeLessThan(70);
    await page.screenshot({
      path: testInfo.outputPath("workbench-discussion-desktop.png"),
      fullPage: true,
    });
    await page.locator(".ai-answer").first().getByRole("button", { name: "查看来源" }).click();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(
      page.getByRole("complementary", { name: "讨论详情" }),
    ).toBeInViewport();
    await page.screenshot({
      path: testInfo.outputPath("workbench-discussion-mobile-detail.png"),
    });
    await page.getByRole("button", { name: "关闭详情" }).click();
    await page.screenshot({
      path: testInfo.outputPath("workbench-discussion-mobile.png"),
      fullPage: true,
    });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});
