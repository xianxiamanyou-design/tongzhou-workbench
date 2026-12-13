import { test, expect, type Page } from "@playwright/test";
import { grantTestConnections } from "./connection-fixture.js";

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
async function newProject(page: Page, name: string) {
  await page.getByRole("button", { name: "新建或加入项目" }).click();
  await page.getByLabel("新项目名称").fill(name);
  await page.getByRole("button", { name: "创建共享项目", exact: true }).click();
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  await grantTestConnections(page, name);
  for (const key of ["agent-connection-codex", "agent-connection-hermes"])
    await post(page, `/api/connections/${key}/check`, {});
  return (await (await page.request.get("/api/projects")).json()).find(
    (p: any) => p.name === name,
  );
}
const ai = (page: Page) =>
  page.getByRole("region", { name: "AI 工作对话", exact: true });

test("迟到首页初始化不覆盖用户明确选择的项目", async ({ page, browser }) => {
  await login(page);
  const candidates = await Promise.all([
    post(page, "/api/projects", { name: "迟到首页选择 A", visibility: "shared" }),
    post(page, "/api/projects", { name: "迟到首页选择 B", visibility: "shared" }),
  ]);
  const before = await (await page.request.get("/api/home")).json();
  const first = before.projects.find((p: any) => p.visibility === "shared");
  const selected = candidates.find((p) => p.id !== first.id)!;
  // Keep the authenticated test cookies, with no saved project selection.
  const context = await browser.newContext({
    storageState: { cookies: await page.context().cookies(), origins: [] },
    viewport: { width: 1440, height: 900 },
  });
  const fresh = await context.newPage();
  let releaseHome!: () => void, homeHeld!: () => void;
  const held = new Promise<void>((resolve) => { homeHeld = resolve; });
  const release = new Promise<void>((resolve) => { releaseHome = resolve; });
  const handlers = new Set<Promise<void>>();
  const projectEvents: string[] = [];
  let heldFirst = false;
  let firstHomeRequest: import("@playwright/test").Request | undefined;
  const holdInitialHome = async (route: import("@playwright/test").Route) => {
    const pending = (async () => {
      if (route.request().method() === "GET" && !heldFirst) {
        heldFirst = true;
        firstHomeRequest = route.request();
        const response = await route.fetch();
        homeHeld();
        await release;
        await route.fulfill({ response });
      } else await route.continue();
    })();
    handlers.add(pending);
    try { await pending; } finally { handlers.delete(pending); }
  };
  const observeEvents = (request: import("@playwright/test").Request) => {
    const path = new URL(request.url()).pathname;
    if (/^\/api\/projects\/[^/]+\/events$/.test(path)) projectEvents.push(path);
  };
  fresh.on("request", observeEvents);
  await fresh.route("**/api/home", holdInitialHome);
  try {
    // The normal subsequent refresh makes the actual project list available
    // while the older empty-selection response remains in flight.
    const nextHome = fresh.waitForResponse((response) =>
      new URL(response.url()).pathname === "/api/home" && response.request().method() === "GET" && response.ok(),
    );
    await fresh.goto("/");
    await held;
    await nextHome;
    const selectedEvents = fresh.waitForRequest((request) =>
      new URL(request.url()).pathname === `/api/projects/${selected.id}/events`,
    );
    await fresh.locator(".tree-project").filter({ hasText: selected.name }).click();
    await selectedEvents;
    await expect(fresh.getByRole("heading", { name: selected.name, exact: true })).toBeVisible();
    const lateHome = fresh.waitForResponse((response) =>
      response.request() === firstHomeRequest && response.ok(),
    );
    releaseHome();
    await (await lateHome).finished();
    // Let the delivered response and React's scheduled render finish, without
    // an elapsed-time sleep or a larger assertion timeout.
    await fresh.evaluate(() => new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    ));
    await expect(fresh.getByRole("heading", { name: selected.name, exact: true })).toBeVisible();
    expect(projectEvents.at(-1)).toBe(`/api/projects/${selected.id}/events`);
    expect((await (await page.request.get("/api/home")).json()).usage.runs).toBe(before.usage.runs);
  } finally {
    releaseHome();
    await fresh.unroute("**/api/home", holdInitialHome);
    await Promise.allSettled([...handlers]);
    fresh.off("request", observeEvents);
    await context.close();
  }
});

test("子对话菜单：重命名、置顶未读、归档、回收站恢复不调用AI", async({page})=>{
  await login(page);
  const project=await newProject(page,"对话管理验收");
  await post(page,`/api/projects/${project.id}/work-conversations`,{clientId:crypto.randomUUID(),title:"需要管理的工作",kind:"document"});
  await page.reload();
  const tree=page.getByRole("navigation",{name:"项目会话列表"});
  const menu=async(title:string)=>{await tree.getByRole("button",{name:`管理对话：${title}`,exact:true}).click();};
  await menu("需要管理的工作");
  await page.getByRole("button",{name:"重命名",exact:true}).click();
  await page.getByLabel("对话名称",{exact:true}).fill("清晰的新名称");
  await page.getByRole("button",{name:"保存名称",exact:true}).click();
  await expect(tree.getByRole("button",{name:"清晰的新名称",exact:true})).toBeVisible();
  await expect(page.getByRole("dialog",{name:"重命名对话",exact:true})).toHaveCount(0);
  const anchor=tree.getByRole("button",{name:"管理对话：清晰的新名称",exact:true});
  let pinRequests=0,unreadRequests=0,releaseRefresh!:()=>void,refreshObserved!:()=>void;
  const heldRefresh=new Promise<void>(resolve=>{releaseRefresh=resolve;}),refreshStarted=new Promise<void>(resolve=>{refreshObserved=resolve;});
  const observeManagement=(request:import("@playwright/test").Request)=>{
    if(request.method()!=="POST"||!/^\/api\/tasks\/[^/]+\/manage$/.test(new URL(request.url()).pathname))return;
    const action=request.postDataJSON().action;
    if(action==="pin")pinRequests++;if(action==="unread")unreadRequests++;
  };
  const refreshUrl=`**/api/projects/${project.id}/messages`;
  const refreshHandlers=new Set<Promise<void>>();
  const holdRefresh=async(route:import("@playwright/test").Route)=>{
    const handled=(async()=>{
      if(route.request().method()==="GET"&&pinRequests){refreshObserved();await heldRefresh;}
      await route.continue();
    })();
    refreshHandlers.add(handled);
    try {await handled;} finally {refreshHandlers.delete(handled);}
  };
  page.on("request",observeManagement);
  await page.route(refreshUrl,holdRefresh);
  try {
    await menu("清晰的新名称");await page.getByRole("button",{name:"置顶",exact:true}).click();
    await refreshStarted;
    await expect(tree.getByLabel("已置顶",{exact:true})).toBeVisible();
    // The real write and navigation badge are already complete, but the
    // actual refresh response remains in flight. Exercise quick browser
    // clicks here, rather than treating the badge as operation completion.
    const popover=page.getByRole("region",{name:"对话操作：清晰的新名称",exact:true});
    for(const name of ["删除到回收站","重命名"]){
      const box=await popover.getByRole("button",{name,exact:true}).boundingBox();expect(box).not.toBeNull();
      await page.mouse.click(box!.x+box!.width/2,box!.y+box!.height/2);
      await expect(page.getByRole("dialog",{name:name==="重命名"?"重命名对话":"删除对话",exact:true})).toHaveCount(0);
    }
    const box=await anchor.boundingBox();expect(box).not.toBeNull();
    await page.mouse.click(box!.x+box!.width/2,box!.y+box!.height/2);
    await expect(anchor).toBeDisabled();expect(pinRequests).toBe(1);expect(unreadRequests).toBe(0);
  } finally {
    releaseRefresh();await Promise.all([...refreshHandlers]);
    await page.unroute(refreshUrl,holdRefresh);
  }
  await expect(anchor).toBeEnabled();
  await expect(page.getByRole("region",{name:"对话操作：清晰的新名称",exact:true})).toHaveCount(0);
  await menu("清晰的新名称");await page.getByRole("button",{name:"标为未读",exact:true}).click();
  await expect(tree.getByLabel("未读",{exact:true})).toBeVisible();
  await expect(anchor).toBeEnabled();expect(pinRequests).toBe(1);expect(unreadRequests).toBe(1);
  page.off("request",observeManagement);
  await menu("清晰的新名称");await page.getByRole("button",{name:"归档",exact:true}).click();
  await expect(tree.getByRole("button",{name:"管理对话：清晰的新名称",exact:true})).toHaveCount(0);
  await page.getByLabel("会话列表范围").selectOption("archived");
  await menu("清晰的新名称");await page.getByRole("button",{name:"取消归档",exact:true}).click();
  await page.getByLabel("会话列表范围").selectOption("active");
  await tree.locator(".tree-child").filter({hasText:"清晰的新名称"}).click();
  await expect(ai(page)).toContainText("清晰的新名称");
  await menu("清晰的新名称");await page.getByRole("button",{name:"删除到回收站",exact:true}).click();
  await expect(page.getByRole("dialog",{name:"删除对话",exact:true})).toContainText("待确认请求失效");
  await page.getByRole("button",{name:"确认移入回收站",exact:true}).click();
  await expect(tree.getByRole("button",{name:"管理对话：清晰的新名称",exact:true})).toHaveCount(0);
  await page.getByLabel("会话列表范围").selectOption("trash");
  await menu("清晰的新名称");await page.getByRole("button",{name:"恢复对话",exact:true}).click();
  await page.getByLabel("会话列表范围").selectOption("active");
  await expect(tree.getByRole("button",{name:"管理对话：清晰的新名称",exact:true})).toBeVisible();
  await page.reload();
  await expect(tree.getByLabel("已置顶",{exact:true})).toBeVisible();
  const detail=await(await page.request.get(`/api/projects/${project.id}/requests`)).json();
  expect(detail).toHaveLength(0);
});
const models = (page: Page) =>
  page.getByRole("region", { name: "工作模型选择", exact: true });
async function chooseModel(page: Page) {
  const connections = await (await page.request.get("/api/connections")).json();
  const codexName = connections.find((c: any) => c.id === "agent-connection-codex").name;
  await page.getByRole("button", { name: "选择工作 AI 和模型" }).click();
  await expect(
    models(page).getByRole("heading", { name: "我的 Agent" }),
  ).toBeVisible();
  await models(page)
    .getByRole("button")
    .filter({ hasText: codexName })
    .first()
    .click();
  await expect(models(page).getByLabel("工作模型", {exact:true})).toBeVisible();
  await models(page).getByRole("button", {name:"使用此配置",exact:true}).click();
}

test("两账号在中间工作对话：成员卡、发言授权、默认模型、Skill、引用与真实请求流程", async ({
  page,
  browser,
}, testInfo) => {
  test.setTimeout(90000);
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await login(page);
  const project = await newProject(page, "工作对话双账号验收");
  await expect(
    page.getByRole("button", { name: "计划 · Goal", exact: true }),
  ).toHaveCount(0);
  await page.getByLabel("普通聊天消息").fill("保留原有 API 行为，不夸大能力。");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await page.getByRole("button", { name: "查看 1 位成员" }).click();
  await expect(
    page.getByRole("region", { name: "项目成员概览" }),
  ).toContainText("项目负责人");
  await page.getByRole("button", { name: "成员详情", exact: true }).click();
  const memberDialog = page.getByRole("dialog", {
    name: "成员详情",
    exact: true,
  });
  await expect(memberDialog).toContainText("加入于");
  await memberDialog
    .getByRole("button", { name: "邀请成员", exact: true })
    .click();
  const token = await memberDialog.getByLabel("一次性邀请凭证").inputValue();
  const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    }),
    peer = await context.newPage();
  try {
    const existing = await context.request.post(
      "http://127.0.0.1:4318/api/login",
      { data: { username: "小红", password: "xy12ab" } },
    );
    const s = existing.ok()
      ? await (
          await context.request.get("http://127.0.0.1:4318/api/session")
        ).json()
      : undefined;
    const accepted = await context.request.post(
      "http://127.0.0.1:4318/api/invitations/accept",
      {
        headers: s ? { "x-relay-csrf": s.csrf } : {},
        data: s ? { token } : { token, username: "小红", password: "xy12ab" },
      },
    );
    expect(accepted.ok(), await accepted.text()).toBe(true);
    await page.getByRole("button", { name: "关闭成员详情" }).click();
    await page.getByRole("button", { name: "AI 工作", exact: true }).click();
    await page.getByLabel("AI 工作消息").fill("给团队写一份准确的项目介绍");
    await ai(page)
      .getByRole("button", { name: "创建工作对话（不调用 AI）", exact: true })
      .click();
    await expect(ai(page).locator(".ai-work-heading strong")).toHaveText(
      "给团队写一份准确的项目介绍",
    );
    await expect(page.getByLabel("AI 工作消息")).toHaveValue(
      "给团队写一份准确的项目介绍",
    );
    await chooseModel(page);
    await page.getByRole("button", { name: "选择工作 AI 和模型" }).click();
    await models(page)
      .getByRole("button", { name: "设为项目默认 AI 与模型" })
      .click();
    const skill = await post(page, "/api/skills", {
      projectId: project.id,
      skill: {
        name: "真实说明",
        files: [{ path: "SKILL.md", content: "只使用已给事实，不夸大能力。" }],
      },
    });
    await post(page, `/api/skills/${skill.id}/publish`, {});
    await ai(page).getByRole("button", { name: "Skill", exact: true }).click();
    const skillPicker = page.getByRole("region", { name: "本次工作 Skill" });
    await skillPicker.getByLabel(/真实说明/).check();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "普通聊天", exact: true }).click();
    await page
      .getByRole("button", { name: "引用到其他聊天／AI 工作" })
      .first()
      .click();
    const copy = page.getByRole("dialog", { name: "引用到另一处" });
    await copy
      .getByLabel("目标对话")
      .selectOption({ label: "AI 工作 · 给团队写一份准确的项目介绍" });
    await copy.getByRole("button", { name: "预览将复制的记录" }).click();
    await expect(copy).toContainText("保留原有 API 行为");
    await copy.getByRole("button", { name: "确认复制（不调用 AI）" }).click();
    await expect(page.getByLabel("AI 工作消息")).toBeVisible();
    await expect(page.getByLabel("AI 工作消息")).toHaveValue(
      "给团队写一份准确的项目介绍",
    );
    await peer.goto("/");
    await peer
      .locator(".tree-project")
      .filter({ hasText: "工作对话双账号验收" })
      .click();
    await peer.getByRole("button", { name: "AI 工作", exact: true }).click();
    await expect(peer.getByLabel("AI 工作消息")).toBeDisabled();
    await page.getByRole("button", { name: "查看 2 位成员" }).click();
    await page.getByRole("button", { name: "成员详情", exact: true }).click();
    await memberDialog.getByLabel("允许在 AI 工作中发言").click();
    await expect(memberDialog.getByLabel("允许在 AI 工作中发言")).toBeChecked();
    await page.getByRole("button", { name: "关闭成员详情" }).click();
    await expect(peer.getByLabel("AI 工作消息")).toBeEnabled();
    await peer
      .locator(".tree-child")
      .filter({ hasText: "给团队写一份准确的项目介绍" })
      .click();
    await expect(
      peer.getByRole("button", { name: "选择工作 AI 和模型" }),
    ).toContainText("模拟模型 A");
    await peer.getByRole("button", { name: "选择工作 AI 和模型" }).click();
    await expect(models(peer)).toContainText("小明的 Agent");
    await peer.keyboard.press("Escape");
    const before = (await (await page.request.get("/api/home")).json()).usage
      .runs;
    await peer
      .getByLabel("AI 工作消息")
      .fill("写清普通聊天不调用 AI，且任务要逐次确认。");
    await ai(peer).getByRole("button", { name: "发送并预览" }).click();
    await expect(ai(peer)).toContainText("等待 AI 所有者确认");
    expect(
      (await (await page.request.get("/api/home")).json()).usage.runs,
    ).toBe(before);
    await ai(page).getByRole("button", { name: "查看并确认这一步" }).click();
    await expect(
      page.getByRole("dialog", { name: "确认这一次 AI 调用" }),
    ).toContainText("小红");
    await page.getByRole("button", { name: "关闭调用确认" }).click();
    expect(
      (await (await page.request.get("/api/home")).json()).usage.runs,
    ).toBe(before);
    const closePane = page.getByRole("button", {name:"收起工作栏",exact:true});
    if (await closePane.isVisible()) await closePane.click();
    await expect(page.locator("#workspace-work")).toBeHidden();
    await ai(page).getByRole("button", { name: "查看并确认这一步" }).click();
    await page.getByRole("button", { name: "确认并执行这一步" }).click();
    await expect(ai(page)).toContainText("执行结束 · 待人工验收");
    await expect(
      ai(page).getByRole("button", { name: "版本 1", exact: true }),
    ).toBeVisible();
    await expect(page.locator("#workspace-work")).toBeVisible();
    await page.getByRole("button", {name:"收起工作栏",exact:true}).click();
    // Several refresh notifications must not reopen an explicitly dismissed artifact.
    const refreshed = page.waitForResponse(r=>r.url().includes("/api/work-conversations/") && r.request().method()==="GET");
    await page.evaluate(()=>window.dispatchEvent(new Event("relay-work-conversations")));
    await refreshed;
    await expect(page.locator("#workspace-work")).toBeHidden();
    await ai(page).getByRole("button", { name: "版本 1", exact: true }).click();
    await expect(ai(page)).toBeVisible();
    await expect(page.locator("#workspace-work").getByLabel("查看文稿版本")).not.toHaveValue("");
    await expect(page.locator(".center-tools-view")).toBeHidden();
    const conversations = await (await page.request.get(`/api/projects/${project.id}/work-conversations`)).json();
    expect(conversations).toHaveLength(1);
    await page.getByRole("button", {name:"收起工作栏",exact:true}).click();
    await post(page, `/api/tasks/${conversations[0].taskId}/plans`, {content:"先检查现有文稿，再由负责人确认交付。"});
    await expect(page.getByRole("region", {name:"方案展示"})).toBeVisible();
    await expect(page.getByRole("region", {name:"方案展示"})).toContainText("先检查现有文稿");
    await expect(ai(page)).toBeVisible();
    await page.getByRole("button", {name:"收起工作栏",exact:true}).click();
    await ai(page).getByRole("button", {name:"查看方案",exact:true}).click();
    await expect(page.getByRole("region", {name:"方案展示"})).toBeVisible();
    await ai(page)
      .getByRole("button", { name: "引用到聊天／其他工作" })
      .click();
    await copy.getByRole("button", { name: "预览将复制的记录" }).click();
    await copy.getByRole("button", { name: "确认复制（不调用 AI）" }).click();
    await page.getByRole("button", { name: "普通聊天", exact: true }).click();
    await expect(page.getByRole("log", { name: "聊天记录" })).toContainText(
      "AI 输出",
    );
    await page.getByRole("button", { name: "AI 工作", exact: true }).click();
    await page.reload();
    await expect(page.getByLabel("AI 工作消息")).toBeVisible();
    await expect(ai(page)).toContainText("写清普通聊天不调用 AI");
    await expect(page.getByLabel("AI 工作消息")).toHaveValue(
      "给团队写一份准确的项目介绍",
    );
    await page.getByRole("button", { name: "查看 2 位成员" }).click();
    await page.getByRole("button", { name: "成员详情", exact: true }).click();
    await memberDialog.getByLabel("允许在 AI 工作中发言").click();
    await expect(
      memberDialog.getByLabel("允许在 AI 工作中发言"),
    ).not.toBeChecked();
    await page.getByRole("button", { name: "关闭成员详情" }).click();
    await expect(peer.getByLabel("AI 工作消息")).toBeDisabled();
    expect(
      (await (await page.request.get("/api/home")).json()).usage.runs,
    ).toBe(before + 1);
    expect(errors).toEqual([]);
    await page.screenshot({ path: testInfo.outputPath("work-chat-desktop.png") });
  } finally {
    await context.close();
  }
});

test("模型排序、草稿、窄屏与左右收缩不挤占工作对话", async ({ page }, testInfo) => {
  await login(page);
  await newProject(page, "工作对话布局与排序");
  await page.getByRole("button", { name: "AI 工作", exact: true }).click();
  await ai(page)
    .getByRole("button", { name: "创建工作对话（不调用 AI）", exact: true })
    .click();
  await chooseModel(page);
  await page.getByLabel("AI 工作消息").fill("尚未发送的工作草稿");
  await page.getByRole("button", { name: "选择工作 AI 和模型" }).click();
  await models(page).getByLabel("工作模型排序").selectOption("custom");
  await expect(models(page).getByRole("button", {name:/^选择 Agent /})).toHaveCount(2);
  await expect(models(page)).toContainText("本机 Mac");
  await expect(
    models(page).getByRole("button", { name: /上移/ }).last(),
  ).toBeEnabled();
  await models(page).getByRole("button", { name: /上移/ }).last().click();
  await page.keyboard.press("Escape");
  const before = (await (await page.request.get("/api/home")).json()).usage
    .runs;
  await page.getByRole("button", { name: "普通聊天", exact: true }).click();
  await page.getByLabel("普通聊天消息").fill("普通聊天草稿");
  await page.getByRole("button", { name: "AI 工作", exact: true }).click();
  await expect(page.getByLabel("AI 工作消息")).toHaveValue(
    "尚未发送的工作草稿",
  );
  await page.getByRole("button", { name: "收起工作栏" }).click();
  await page.getByRole("button", { name: "收起侧边栏" }).click();
  await expect(page.getByLabel("AI 工作消息")).toBeInViewport();
  expect(
    (await page.getByLabel("AI 工作消息").boundingBox())!.height,
  ).toBeLessThan(65);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(async () => (await page.locator(".collab-header").boundingBox())!.height).toBeLessThan(130);
  await expect.poll(async () => (await page.locator(".collab-header h1").boundingBox())!.height).toBeLessThan(45);
  await expect(
    page.getByRole("button", { name: "普通聊天", exact: true }),
  ).toBeInViewport();
  await expect(
    page.getByRole("button", { name: "AI 工作", exact: true }),
  ).toBeInViewport();
  await expect(page.getByLabel("AI 工作消息")).toBeInViewport();
  await page.getByRole("button", { name: "选择工作 AI 和模型" }).click();
  await expect(models(page)).toBeInViewport();
  await page.keyboard.press("Escape");
  await ai(page).getByRole("button", { name: "Skill", exact: true }).click();
  await expect(
    page.getByRole("region", { name: "本次工作 Skill" }),
  ).toBeInViewport();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "展开工作栏" }).click();
  await expect(page.locator("#workspace-work")).toBeInViewport();
  await page.getByRole("button", { name: "收起工作栏" }).click();
  await expect(page.getByLabel("AI 工作消息")).toBeInViewport();
  await page.getByLabel("界面主题").selectOption("dark");
  await page.screenshot({ path: testInfo.outputPath("work-chat-mobile-dark.png") });
  expect((await (await page.request.get("/api/home")).json()).usage.runs).toBe(
    before,
  );
});

test("Agent 内选模型和强度，项目授权管理与豆包交接直接可达且不调用", async ({page})=>{
  await login(page);
  await newProject(page,"Agent 分层与外部助手入口");
  await page.getByRole("button",{name:"AI 工作",exact:true}).click();
  await chooseModel(page);
  await page.getByRole("button",{name:"选择工作 AI 和模型"}).click();
  await expect(models(page).getByRole("button",{name:/^选择 Agent /})).toHaveCount(2);
  await expect(models(page).getByLabel("工作模型",{exact:true}).locator("option")).not.toHaveCount(0);
  await models(page).getByLabel("工作思考强度",{exact:true}).selectOption("high");
  await models(page).getByLabel("工作模型",{exact:true}).selectOption("simulated-b");
  await expect(models(page).getByLabel("工作思考强度",{exact:true})).toHaveValue("");
  await expect(models(page).getByLabel("工作思考强度",{exact:true}).locator('option[value="high"]')).toHaveCount(0);
  await expect(models(page)).toContainText("已检查不等于已授权");
  await models(page).getByRole("button",{name:"管理连接与项目授权"}).click();
  await expect(page.getByRole("navigation",{name:"我的 AI 连接"})).toBeVisible();
  await expect(page.getByRole("heading",{name:"Codex 启用",exact:true})).toBeVisible();
  await page.getByRole("button",{name:"返回上一个界面"}).click();
  await expect(page.getByLabel("AI 工作消息")).toBeVisible();
  const before=(await(await page.request.get("/api/home")).json()).usage.runs;
  const handoffText = "豆包人工交接入口检查。".repeat(15);
  await page.getByLabel("AI 工作消息").fill(handoffText);
  await page.getByRole("button",{name:"选择工作 AI 和模型"}).click();
  await models(page).getByRole("button",{name:"豆包 · 人工交接",exact:true}).click();
  const panel=page.locator("details.project-work-panel").filter({has:page.locator("summary",{hasText:"豆包 · 人工交接"})});
  await expect(panel).toHaveAttribute("open","");
  await expect(panel).toContainText("平台不会登录");
  await expect(panel.getByLabel("补充要求")).toHaveValue(handoffText);
  expect((await(await page.request.get("/api/home")).json()).usage.runs).toBe(before);
});
