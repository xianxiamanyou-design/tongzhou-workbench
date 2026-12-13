import { test, expect } from "@playwright/test";
import { grantTestConnections } from "./connection-fixture.js";

test("从只读计划到 Skill 与限额协作，三栏不挤压聊天且关闭预览不调用", async ({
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
  await page.getByRole("button", { name: "新建或加入项目" }).click();
  await page.getByLabel("新项目名称").fill("持续协作页面验收");
  await page.getByRole("button", { name: "创建共享项目", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "持续协作页面验收", exact: true }),
  ).toBeVisible();
  await grantTestConnections(page, "持续协作页面验收");
  const session = await (await page.request.get("/api/session")).json();
  for (const key of ["agent-connection-codex", "agent-connection-hermes"])
    expect(
      (
        await page.request.post(`/api/connections/${key}/check`, {
          headers: { "x-relay-csrf": session.csrf },
          data: {},
        })
      ).ok(),
    ).toBe(true);
  await page.locator(".center-tools-menu > summary").click();
  await page.getByRole("button", { name: "任务设置", exact: true }).click();
  await page.getByLabel("任务标题").fill("连续撰写与审阅");
  await page.getByLabel("任务目标").fill("说明普通聊天不调用 AI");
  await page.getByLabel("完成标准").fill("简洁准确");
  await page.getByRole("button", { name: "创建任务", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "连续撰写与审阅", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "← 返回对话", exact: true }).click();
  await page.getByRole("button", { name: "添加：计划、目标与 Skill", exact: true }).click();
  await page.getByRole("button", { name: "计划模式", exact: false }).click();
  const panel = page.getByRole("region", {
    name: "计划与持续协作",
    exact: true,
  });
  await expect(panel).toBeVisible();
  await expect(panel).toBeInViewport();
  await panel
    .getByRole("button", { name: "预览本次输入", exact: true })
    .click();
  await expect(panel.locator(".workflow-preview")).toContainText("只读");
  await panel.getByRole("button", { name: "提交请求", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("模拟");
  await page.getByRole("button", { name: "关闭调用确认" }).click();
  const before = await (await page.request.get("/api/home")).json();
  await expect(
    panel.getByRole("button", { name: "打开调用确认" }),
  ).toBeVisible();
  const closeWork = page.getByRole("button", {name:"收起工作栏",exact:true});
  if(await closeWork.isVisible())await closeWork.click();
  await expect(page.locator("#workspace-work")).toBeHidden();
  await panel.getByRole("button", { name: "打开调用确认" }).click();
  await page.getByRole("button", { name: "确认并执行这一步" }).click();
  await expect(panel.getByLabel("固定计划").locator("option")).toHaveCount(2, {
    timeout: 15000,
  });
  await expect(page.getByRole("region",{name:"方案展示",exact:true})).toBeVisible();
  await panel.getByLabel("固定计划").selectOption({ index: 1 });
  await panel.getByText("查看计划与来源", { exact: true }).click();
  await panel.getByRole("button", { name: "负责人批准此计划" }).click();
  await panel.getByRole("button", { name: "Skill", exact: true }).click();
  const skills = panel.getByRole("region", { name: "项目 Skill", exact: true });
  await skills.getByText("导入或编写 Skill", { exact: true }).click();
  await skills.getByLabel("名称", { exact: true }).fill("精简事实");
  await skills
    .getByLabel("SKILL.md", { exact: true })
    .fill("保持已给事实，不夸大能力。");
  await skills.getByRole("button", { name: "保存新版本（不调用 AI）" }).click();
  await skills.locator(".skill-item summary").first().click();
  await skills.getByRole("button", { name: "负责人发布", exact: true }).click();
  await panel.getByRole("button", { name: "持续目标", exact: true }).click();
  await panel.getByText("上下文与 Skill · 已选 0", { exact: true }).click();
  await panel.getByLabel("精简事实 · 发布版本").check();
  await panel
    .getByRole("button", { name: "建立有界 Goal（不调用 AI）" })
    .click();
  const goal = panel.locator(".goal-card").first();
  await goal.getByText("核对持续授权范围与记录", { exact: true }).click();
  await goal
    .getByRole("button", { name: "确认授权我的 AI（限额内连续执行）" })
    .click();
  await goal.getByRole("button", { name: "启动／继续此 Goal" }).click();
  await expect(goal).toContainText("待人工验收", { timeout: 15000 });
  await expect(goal).toContainText("2/3 步");
  const after = await (await page.request.get("/api/home")).json();
  expect(after.usage.runs - before.usage.runs).toBe(3);
  const handoffTask=after.tasks.find((t:any)=>t.title==='连续撰写与审阅');
  const goalRecords=await(await page.request.get(`/api/tasks/${handoffTask.id}/goals`)).json();
  expect(goalRecords[0].continuityVersion).toBe(1);
  const handoffs=await(await page.request.get(`/api/tasks/${handoffTask.id}/continuations`)).json();
  expect(handoffs.items.length).toBeGreaterThanOrEqual(3);
  expect(handoffs.items.every((item:any)=>item.snapshot.source==='platform'&&item.snapshot.goalId===goalRecords[0].id)).toBe(true);
  await goal.screenshot({path:testInfo.outputPath('goal-exact-handoff.png')});
  await goal.getByRole('button',{name:'查看交班记录',exact:true}).click();
  await expect(panel.getByRole('heading',{name:'交班本',exact:true})).toBeVisible();
  await expect(panel).toContainText('平台记录');
  await panel.getByRole('button',{name:'持续目标',exact:true}).click();
  await expect(panel).toBeInViewport();
  await page.getByRole("button", { name: "收起工作栏" }).click();
  await expect(page.locator("#workspace-work")).toBeHidden();
  await page.getByRole("button", { name: "展开工作栏" }).click();
  await page.screenshot({ path: testInfo.outputPath("continuous-work-desktop.png") });
  await page.setViewportSize({ width: 760, height: 850 });
  await page.getByRole("button", { name: "展开工作栏" }).click();
  await expect(page.locator("#workspace-work")).toBeInViewport();
  await expect(page.locator("#workspace-sidebar")).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("continuous-work-narrow.png") });
  await page.getByRole("button", { name: "收起工作栏" }).click();
  await expect(panel).toBeInViewport();
  await page.getByLabel("界面主题").selectOption("dark");
  await page.getByRole("button", { name: "展开工作栏" }).click();
  await expect.poll(() => goal.evaluate(el => getComputedStyle(el).backgroundColor)).not.toBe("rgb(255, 255, 255)");
  await page.screenshot({ path: testInfo.outputPath("continuous-work-dark.png") });
  await page.setViewportSize({width:1440,height:900});
  await panel.getByRole("button",{name:"计划",exact:true}).click();
  await panel.getByText("人工编写／修改计划（不调用 AI）",{exact:true}).click();
  await panel.getByLabel("目标、步骤、影响文件、验证方式与风险").fill("人工接续方案：核对成果，再决定是否采纳。");
  if(await page.getByRole("button",{name:"收起工作栏",exact:true}).isVisible())await page.getByRole("button",{name:"收起工作栏",exact:true}).click();
  await panel.getByRole("button",{name:"保存计划新版本",exact:true}).click();
  await expect(page.getByRole("region",{name:"方案展示",exact:true})).toContainText("人工接续方案");
  await expect(page.getByRole("region",{name:"方案展示",exact:true})).toBeVisible();
  expect((await(await page.request.get("/api/home")).json()).usage.runs).toBe(after.usage.runs);
});
