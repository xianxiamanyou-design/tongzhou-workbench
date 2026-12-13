import { test, expect } from "@playwright/test";

test("独思间默认 AI、单次 @AI、笔记和项目双向转换", async ({ page, browser }) => {
  test.setTimeout(90000);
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
  await expect(page.getByRole("navigation", { name: "工作区导航" })).toBeVisible();
  const session = await (await page.request.get("/api/session")).json();
  expect(session.csrf).toBeTruthy();
  await page.getByRole("button", { name: "独思间", exact: true }).click();
  await expect(page.getByRole("heading", { name: "项目", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "新建或加入项目" }).click();
  await page.getByLabel("新项目名称").fill("个人对话试验");
  await page.getByRole("button", { name: "创建个人项目" }).click();
  await expect(page.getByRole("heading", { name: "个人对话试验", exact: true, level: 1 })).toBeVisible();
  const projects = await (await page.request.get("/api/projects")).json();
  const project = projects.find((item: any) => item.name === "个人对话试验");
  expect(project.visibility).toBe("private");
  await page.getByRole("button", { name: "我的 AI · 连接与模型" }).click();
  for (const [agent, nickname] of [["Codex", "小码"], ["Hermes", "小赫"]]) {
    await page.locator(".connection-list").getByRole("button", { name: new RegExp(agent, "i") }).click();
    const card = page.locator(".tool-card").filter({ has: page.getByRole("heading", { name: new RegExp(`^${agent} `) }) });
    await card.getByRole("button", { name: "检查并刷新模型目录" }).click();
    await expect(card).toContainText("连接已检查，可提交请求");
    await page.locator(`.connection-row[data-connection-id="agent-connection-${agent.toLowerCase()}"]`).getByRole("button", { name: "编辑连接", exact: true }).click();
    const editor = page.getByRole("dialog", { name: "编辑连接", exact: true });
    await editor.getByLabel(`${agent.toLowerCase()} AI 昵称`).fill(nickname);
    await editor.getByRole("button", { name: "保存连接设置" }).click();
    await expect(editor).toHaveCount(0);
  }
  await page.getByRole("button", { name: "独思间", exact: true }).click();
  await expect(page.getByRole("heading", { name: "个人对话试验", exact: true, level: 1 })).toBeVisible();
  await page.getByLabel("默认 AI").selectOption("agent-connection-codex");
  await page.getByLabel("个人对话模型").selectOption("simulated-a");
  await page.getByLabel("个人对话思考强度").selectOption("low");
  await page.getByLabel("个人对话消息").fill("先和小码讨论一件事");
  const countBeforeUsage = (await (await page.request.get("/api/home")).json()).usage.runs;
  await page.getByRole("button", { name: "额度与订阅", exact: true }).click();
  const usage = page.getByRole("region", { name: "额度详情", exact: true });
  await usage.getByRole("button", {name:"刷新额度（不调用模型）"}).click();
  await expect(usage).toContainText("同账号至少间隔 30 秒");
  expect((await (await page.request.get("/api/home")).json()).usage.runs).toBe(countBeforeUsage);
  await expect(page.getByLabel("个人对话消息")).toHaveValue("先和小码讨论一件事");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "发送给 AI" }).click();
  await expect(page.getByText("模拟回答", { exact: false }).first()).toBeVisible();
  const firstRuns = (await (await page.request.get("/api/home")).json()).usage.runs;
  await page.getByLabel("个人对话消息").fill("只是记笔记，不用 AI");
  await page.getByRole("button", { name: "仅记笔记" }).click();
  await expect(page.getByText("只是记笔记，不用 AI", { exact: true })).toBeVisible();
  expect((await (await page.request.get("/api/home")).json()).usage.runs).toBe(firstRuns);
  await page.getByLabel("个人对话消息").fill("@小");
  await page.getByRole("option", { name: /@小赫/ }).click();
  await page.getByLabel("个人对话消息").fill("@小赫 换个角度回答");
  await expect(page.getByText("仅本条交给 小赫", { exact: false })).toBeVisible();
  await page.getByLabel("个人对话模型").selectOption("simulated-b");
  await page.getByRole("button", { name: "发送给 AI" }).click();
  await expect(page.getByText("小赫 · simulated-b", { exact: false }).first()).toBeVisible();
  await expect(page.getByLabel("默认 AI")).toHaveValue("agent-connection-codex");
  await expect.poll(async () => {
    const home = await (await page.request.get("/api/home")).json();
    const details = await Promise.all(home.tasks.filter((task: any) => task.projectId === project.id)
      .map(async (task: any) => (await (await page.request.get(`/api/tasks/${task.id}`)).json()).runs));
    const states = details.flat().map((run: any) => run.state);
    return states.length === 2 && states.every((state: string) => state === "succeeded");
  }).toBe(true);
  await page.getByLabel("个人对话消息").fill("@不存在 请回答");
  await expect(page.getByRole("button", { name: "发送给 AI" })).toBeDisabled();
  await page.getByLabel("个人对话消息").fill("@小赫 不点击候选也要准确投递");
  await expect(page.getByText("仅本条交给 小赫", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "发送给 AI" }).click();
  await expect(page.locator(".message-list article").filter({ hasText: "【模拟回答】" })).toHaveCount(3);
  await expect.poll(async () => {
    const home = await (await page.request.get("/api/home")).json();
    const details = await Promise.all(home.tasks.filter((task: any) => task.projectId === project.id)
      .map(async (task: any) => (await (await page.request.get(`/api/tasks/${task.id}`)).json()).runs));
    const states = details.flat().map((run: any) => run.state);
    return states.length === 3 && states.every((state: string) => state === "succeeded");
  }).toBe(true);
  const countBeforeMove = (await (await page.request.get("/api/home")).json()).usage.runs;
  await page.getByRole("button", { name: "项目信息" }).click();
  page.once("dialog", (dialog) => void dialog.accept());
  await page.getByRole("button", { name: "转到星织处 · 邀请协作" }).click();
  await expect(page.getByRole("heading", { name: "个人对话试验", exact: true, level: 1 })).toBeVisible();
  await expect.poll(async () => (await (await page.request.get("/api/projects")).json()).find((item: any) => item.id === project.id)?.visibility).toBe("shared");
  expect((await (await page.request.get("/api/home")).json()).usage.runs).toBe(countBeforeMove);
  const invitation = await page.request.post(`/api/projects/${project.id}/invitations`, {
    headers: { "x-relay-csrf": session.csrf }, data: {},
  });
  expect(invitation.ok(), await invitation.text()).toBe(true);
  const token = (await invitation.json()).token;
  const second = await browser.newContext();
  try {
    const peer = second.request;
    const base = "http://127.0.0.1:4318";
    const login = await peer.post(`${base}/api/login`, { data: { username: "小红", password: "xy12ab" } });
    const accepted = login.ok()
      ? await peer.post(`${base}/api/invitations/accept`, { headers: { "x-relay-csrf": (await (await peer.get(`${base}/api/session`)).json()).csrf }, data: { token } })
      : await peer.post(`${base}/api/invitations/accept`, { data: { token, username: "小红", password: "xy12ab" } });
    expect(accepted.ok(), await accepted.text()).toBe(true);
    const denied = await page.request.post(`/api/projects/${project.id}/privatize`, {
      headers: { "x-relay-csrf": session.csrf }, data: { confirmed: true },
    });
    expect(denied.status()).toBe(409);
    const other = (await (await peer.get(`${base}/api/session`)).json()).user;
    const removed = await page.request.post(`/api/projects/${project.id}/members/${other.id}/remove`, {
      headers: { "x-relay-csrf": session.csrf }, data: {},
    });
    expect(removed.ok()).toBe(true);
    await expect.poll(async () => (await (await page.request.get(`/api/projects/${project.id}/members`)).json()).length).toBe(1);
    await page.getByRole("button", { name: "项目信息" }).click();
    page.once("dialog", (dialog) => void dialog.accept());
    await page.getByRole("button", { name: "转到独思间", exact: true }).click();
    await expect(page.getByRole("heading", { name: "个人对话试验", exact: true, level: 1 })).toBeVisible();
    await expect(page.getByText("只是记笔记，不用 AI", { exact: true })).toBeVisible();
    expect((await peer.get(`${base}/api/projects/${project.id}/conversation`)).status()).toBe(404);
  } finally { await second.close(); }
});
