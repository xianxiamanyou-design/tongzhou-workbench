import { test, expect } from "@playwright/test";
test("用户自行配置 API，保存与检查不产生隐形模型调用", async ({ page }, testInfo) => {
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
  await page.getByRole("button", { name: "我的 AI", exact: true }).click();
  const before = (await (await page.request.get("/api/home")).json()).usage
    .runs;
  await page
    .getByRole("button", { name: "添加模型 API", exact: false })
    .click();
  const form = page.getByRole("region", { name: "配置模型 API" });
  await expect(form.getByLabel("API 基础地址")).toHaveValue(
    "https://api.deepseek.com",
  );
  await form.getByLabel("API 服务类型").selectOption("compatible");
  await form.getByLabel("API 连接昵称").fill("合成接口，未真实连接");
  await form.getByLabel("API 基础地址").fill("https://api.example.com/v1");
  await form
    .getByLabel("API Key", { exact: true })
    .fill("synthetic-key-cleared-on-destination-change");
  await form.getByLabel("API 接口协议").selectOption("anthropic-messages");
  await expect(form.getByLabel("API Key", { exact: true })).toHaveValue("");
  await form
    .getByLabel("API Key", { exact: true })
    .fill("synthetic-key-not-real");
  await form.getByLabel("API 模型来源").selectOption("manual");
  await form.getByLabel("API 手工模型 ID").fill("fixture-model");
  const save = form.getByRole("button", {
    name: "保存 API 配置（不调用模型）",
  });
  await expect(save).toBeDisabled();
  await form.getByRole("checkbox", {name:/我确认接收地址/}).check();
  await form.getByRole("button", { name: "保存前检查（不调用模型）" }).click();
  await expect(form.getByRole("status")).toContainText("模拟工作台不能");
  expect(
    (await (await page.request.get("/api/connections")).json()).filter(
      (c: any) => c.agent === "model-api",
    ),
  ).toHaveLength(0);
  await save.click();
  await expect(
    page.getByRole("button", { name: "合成接口，未真实连接", exact: false }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "检查并刷新模型目录", exact: true })
    .click();
  await expect(page.getByRole("status")).toContainText("模拟工作台不能");
  expect((await (await page.request.get("/api/home")).json()).usage.runs).toBe(
    before,
  );
  expect(
    JSON.stringify(await (await page.request.get("/api/connections")).json()),
  ).not.toContain("synthetic-key-not-real");
  const original = (
    await (await page.request.get("/api/connections")).json()
  ).find((c: any) => c.agent === "model-api");
  const row = page.locator(`.connection-row[data-connection-id="${original.id}"]`);
  await expect(row).toBeVisible();
  expect((await row.boundingBox())!.height).toBeLessThanOrEqual(65);
  await expect(row).not.toContainText("api.example.com");
  await row.getByRole("button", { name: "编辑连接", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "编辑连接", exact: true })).toBeVisible();
  await expect(page.getByLabel("API Key", { exact: true })).toHaveValue("");
  await form.getByLabel("API 连接昵称").fill("可自行修改的 API");
  await form
    .getByLabel("API 手工模型 ID")
    .fill("fixture-model\nfixture-second");
  await form.getByLabel("API 默认模型").selectOption("fixture-second");
  await form.getByLabel("搜索 API 模型").fill("second");
  await expect(
    form.getByRole("checkbox", { name: "选用 fixture-second", exact: true }),
  ).toBeVisible();
  await expect(
    form.getByRole("checkbox", { name: "选用 fixture-model", exact: true }),
  ).toHaveCount(0);
  await form.getByLabel("搜索 API 模型").fill("");
  await form
    .getByRole("checkbox", { name: "选用 fixture-model", exact: true })
    .uncheck();
  await form.getByRole("checkbox", { name: /我确认接收地址/ }).check();
  await form.getByRole("button", { name: "保存修改（不调用模型）" }).click();
  await expect(
    page.getByRole("button", { name: "可自行修改的 API", exact: false }),
  ).toBeVisible();
  const after = (
    await (await page.request.get("/api/connections")).json()
  ).filter((c: any) => c.agent === "model-api");
  expect(after).toHaveLength(1);
  expect(after[0].id).toBe(original.id);
  expect(after[0].defaultModel).toBe("fixture-second");
  await expect.poll(async()=>{
    const box=await page.getByRole("button",{name:"编辑连接 · 密钥与模型",exact:true}).boundingBox();
    return Boolean(box && box.y>=50 && box.y+box.height<(page.viewportSize()?.height ?? 720));
  }).toBe(true);
  expect(after[0].models.map((m: any) => m.id)).toEqual(["fixture-second"]);
  await page.reload();
  await page.getByRole("button", { name: "我的 AI", exact: true }).click();
  await page
    .getByRole("button", { name: "可自行修改的 API", exact: false })
    .click();
  await page
    .getByRole("button", { name: "编辑连接 · 密钥与模型", exact: true })
    .click();
  await expect(form.getByLabel("API Key", { exact: true })).toHaveValue("");
  await form.getByLabel("API 连接昵称").fill("取消不保存");
  await form.getByRole("button", { name: "取消编辑" }).click();
  await expect(
    page.getByRole("button", { name: "可自行修改的 API", exact: false }),
  ).toBeVisible();
  expect((await (await page.request.get("/api/home")).json()).usage.runs).toBe(
    before,
  );
  // Cancel is non-destructive; confirmed removal is reversible and never runs AI.
  await row.getByRole("button", { name: "删除连接", exact: true }).click();
  const remove = page.getByRole("dialog", { name: "删除连接", exact: true });
  await expect(remove).toContainText("已有聊天、任务、成果及审阅记录保留");
  await remove.getByRole("button", { name: "取消", exact: true }).click();
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: "删除连接", exact: true }).click();
  await remove.getByRole("button", { name: "确认删除", exact: true }).click();
  await expect(row).toHaveCount(0);
  await page.reload();
  await page.getByRole("button", { name: "我的 AI", exact: true }).click();
  await expect(row).toHaveCount(0);
  await page.getByText("已删除的连接（1）", { exact: true }).click();
  await page.locator(".removed-connections").getByRole("button", { name: "恢复", exact: true }).click();
  await expect(row).toBeVisible();
  await expect(row.getByRole("img")).toHaveAttribute("aria-label", "已停用，不可使用");
  const restored = (await (await page.request.get("/api/connections")).json()).find((c: any) => c.id === original.id);
  expect(restored.state).toBe("disabled");
  expect(restored.health).toBe("unchecked");
  expect(restored.projectIds).toEqual([]);
  await page.setViewportSize({ width: 390, height: 844 });
  await row.getByRole("button", { name: "编辑连接", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "编辑连接", exact: true });
  await expect(editor).toBeVisible();
  expect((await editor.boundingBox())!.width).toBeLessThanOrEqual(390);
  await page.keyboard.press("Escape");
  await expect(editor).toHaveCount(0);
  await expect(row.getByRole("button", { name: "编辑连接", exact: true })).toBeFocused();
  expect((await (await page.request.get("/api/home")).json()).usage.runs).toBe(before);
  await page.screenshot({ path: testInfo.outputPath("model-api-configuration.png") });
});
