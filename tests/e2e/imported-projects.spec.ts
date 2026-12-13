import { test, expect } from "@playwright/test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";

test("浏览器选择工程文件夹、预检、私有转共享、验证与创建受限任务，不调用 AI", async ({ page, browser }) => {
  test.setTimeout(90000);
  const folder = mkdtempSync(join(tmpdir(), "relay-browser-project-"));
  const fixtureName = basename(folder);
  const sent: string[] = [];
  const outsideRequests: string[] = [];
  const outsideFailures: string[] = [];
  const outsideResponses: string[] = [];
  page.on("request", (request) => {
    if (!request.url().startsWith("http://127.0.0.1:4318/")) outsideRequests.push(request.url());
    if (request.method() === "POST" && /\/api\/(?:tasks\/[^/]+\/(?:requests|runs)|requests\/[^/]+\/confirm)/.test(new URL(request.url()).pathname))
      sent.push(request.url());
  });
  page.on("requestfailed", (request) => {
    if (request.url().startsWith("https://example.invalid/")) outsideFailures.push(request.failure()?.errorText ?? "unknown");
  });
  page.on("response", (response) => {
    if (response.url().startsWith("https://example.invalid/")) outsideResponses.push(response.url());
  });
  try {
    mkdirSync(join(folder, "src")); mkdirSync(join(folder, "tests")); mkdirSync(join(folder, "node_modules"));
    writeFileSync(join(folder, "package.json"), JSON.stringify({ name: "browser-fixture", type: "module" }));
    writeFileSync(join(folder, "src", "app.mjs"), "export const answer = 42;\n");
    writeFileSync(join(folder, "tests", "app.test.mjs"), "import { test } from 'node:test'; import { strict as assert } from 'node:assert'; import { answer } from '../src/app.mjs'; test('answer', () => assert.equal(answer, 42));\n");
    writeFileSync(join(folder, "index.html"), "<!doctype html><html><body><h1>安全预览</h1><img src=\"https://example.invalid/leak\"><script src=\"script.js\"></script></body></html>");
    writeFileSync(join(folder, "script.js"), "document.body.dataset.unsafe = 'ran';");
    writeFileSync(join(folder, "node_modules", "cache.js"), "ignored");
    for (let index = 0; index < 501; index++)
      writeFileSync(join(folder, "node_modules", `cache-${index}.js`), "ignored");
    writeFileSync(join(folder, ".env"), "API_KEY=do-not-import");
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
    await page.getByRole("button", { name: "星织处", exact: true }).click();
    await page.getByRole("button", { name: "新建或加入项目" }).click();
    await page.getByText("从工程文件夹导入", {exact:true}).click();
    await page.getByLabel("选择本机工程文件夹").setInputFiles(folder);
    await expect(page.getByText("被排除的文件（503）")).toBeVisible();
    await expect(page.getByText("未上传", { exact: false }).first()).toBeVisible();
    await page.getByRole("button", { name: "确认导入为私人工程" }).click();
    await page.locator(".center-tools-menu > summary").click();
  await page.getByRole("button", { name: "工程", exact: true }).click();
    await expect(page.getByRole("heading", { name: `工程副本 · ${fixtureName}` })).toBeVisible();
    await expect(page.getByText("仅自己可见", { exact: true })).toBeVisible();
    const session = await (await page.request.get("/api/session")).json();
    const projects = await (await page.request.get("/api/projects")).json();
    const project = projects.find((item: any) => item.name === fixtureName);
    expect(project.visibility).toBe("private");
    const source = await (await page.request.get(`/api/projects/${project.id}/import`)).json();
    expect(source.files.some((file: any) => file.path === ".env")).toBe(false);
    await page.getByRole("checkbox", { name: "src/app.mjs" }).check();
    await page.locator(".center-tools-menu > summary").click();
  await page.getByRole("button", { name: "任务设置", exact: true }).click();
    const newTask = page.locator(".new-task-fold");
    if (!(await newTask.evaluate((element) => element.hasAttribute("open"))))
      await newTask.locator("summary").click();
    await page.getByLabel("任务标题").fill("浏览器工程任务");
    await page.getByLabel("任务目标").fill("保留现有行为");
    await page.getByLabel("完成标准").fill("已有测试通过");
    await page.getByRole("button", { name: "创建任务（1 个文件）" }).click();
    await expect(page.getByRole("heading", { name: "浏览器工程任务" })).toBeVisible();
    await page.locator(".center-tools-menu > summary").click();
  await page.getByRole("button", { name: "工程", exact: true }).click();
    await page.getByRole("button", { name: "运行受限测试 · node --test" }).click();
    await expect(page.getByText("最近一次来源测试：passed", { exact: false })).toBeVisible();
    await page.getByRole("button", { name: "打开隔离静态预览" }).click();
    await expect(page.frameLocator('iframe[title="隔离静态网页预览"]').getByRole("heading", { name: "安全预览" })).toBeVisible();
    expect(await page.frameLocator('iframe[title="隔离静态网页预览"]').locator("body").getAttribute("data-unsafe")).toBeNull();
    expect(outsideRequests).toEqual(["https://example.invalid/leak"]);
    await expect.poll(() => outsideFailures.length).toBe(1);
    expect(outsideFailures[0].toLowerCase()).toContain("csp");
    expect(outsideResponses).toEqual([]);
    await page.getByRole("button", { name: "项目信息" }).click();
    page.once("dialog", (dialog) => void dialog.accept());
    await page.getByRole("button", { name: "转到星织处 · 邀请协作" }).click();
    await expect(page.getByRole("heading", { name: fixtureName, exact: true, level: 1 })).toBeVisible();
    const invitation = await page.request.post(`/api/projects/${project.id}/invitations`, { headers: { "x-relay-csrf": session.csrf }, data: {} });
    expect(invitation.ok()).toBe(true);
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
      const peerPage = await second.newPage();
      await peerPage.goto("/");
      await peerPage.getByRole("button", { name: "星织处", exact: true }).click();
      await expect(peerPage.getByRole("button", { name: fixtureName, exact: true })).toBeVisible();
      const peerSource = await peer.get(`http://127.0.0.1:4318/api/projects/${project.id}/import`);
      expect(peerSource.ok()).toBe(true);
      expect(sent).toEqual([]);
    } finally { await second.close(); }
  } finally { rmSync(folder, { recursive: true, force: true }); }
});
