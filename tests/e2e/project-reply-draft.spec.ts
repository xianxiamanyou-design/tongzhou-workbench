import { test, expect, type Page } from '@playwright/test';

async function api(page: Page, path: string, body?: unknown): Promise<any> {
  const session = await (await page.request.get('/api/session')).json();
  const response = body === undefined ? await page.request.get('/api' + path)
    : await page.request.post('/api' + path, { headers: { 'x-relay-csrf': session.csrf }, data: body });
  expect(response.ok(), await response.text()).toBe(true); return response.json();
}
async function login(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 }); await page.goto('/');
  const setup = await page.getByRole('heading', { name: '建立你的账号' }).isVisible();
  if (setup) await page.getByLabel('一次性凭证').fill('E2E-ONLY-BOOTSTRAP-TOKEN-32-CHARS');
  await page.getByLabel('用户名').fill('小明'); await page.getByLabel('密码').fill('ab12cd');
  await page.getByRole('button', { name: setup ? '创建账号' : '登录', exact: true }).click();
  await expect(page.getByRole('navigation', { name: '工作区导航' })).toBeVisible();
  expect((await api(page, '/home')).simulated).toBe(true);
  await page.getByRole('button', { name: '星织处', exact: true }).click();
}
async function seedProject(page: Page, name: string) {
  const project = await api(page, '/projects', { name, visibility: 'shared' });
  const source = `只属于${name}的服务端引用正文`;
  await api(page, `/projects/${project.id}/messages`, { clientId: crypto.randomUUID(), text: source });
  const conversation = await api(page, `/projects/${project.id}/conversation`);
  const entry = conversation.items.find((item: any) => item.message?.text === source);
  expect(entry).toBeTruthy(); return { ...project, source, entryId: entry.id };
}
async function openProject(page: Page, project: { name: string }) {
  await page.getByRole('navigation', { name: '项目会话列表' }).getByRole('button', { name: project.name, exact: true }).click();
  await expect(page.getByRole('heading', { name: project.name, exact: true })).toBeVisible();
  await expect(page.getByLabel('普通聊天消息', { exact: true })).toBeVisible();
}
async function selectReply(page: Page, project: { source: string; entryId: string }, text: string) {
  await page.locator(`#entry-${project.entryId}`).getByRole('button', { name: '引用回复', exact: true }).click();
  await page.getByLabel('普通聊天消息', { exact: true }).fill(text);
  await expect(page.getByLabel('当前引用', { exact: true })).toContainText(project.source);
}
const markers = (page: Page) => page.evaluate(() => Object.entries(sessionStorage).filter(([key]) => key.startsWith('tongzhou-project-reply:')));

test('两个项目切换和刷新，引用与正文分别恢复且引用正文重新从服务端读取', async ({ page }, info) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await login(page);
  const a = await seedProject(page, '引用草稿甲'), b = await seedProject(page, '引用草稿乙');
  const beforeRuns = (await api(page, '/home')).usage.runs;
  await page.reload(); await openProject(page, a); await selectReply(page, a, '甲的未发送草稿');
  await page.screenshot({ path: info.outputPath('project-a-reply-draft.png') });
  await openProject(page, b);
  await expect(page.getByLabel('当前引用', { exact: true })).toHaveCount(0);
  await expect(page.getByLabel('普通聊天消息', { exact: true })).toHaveValue('');
  await selectReply(page, b, '乙的未发送草稿');
  const restoredA = page.waitForResponse(response => new URL(response.url()).pathname === `/api/projects/${a.id}/conversation` && new URL(response.url()).searchParams.get('around') === a.entryId);
  await openProject(page, a);
  const actualA = await restoredA; expect(actualA.ok()).toBe(true);
  expect((await actualA.json()).items.find((item: any) => item.id === a.entryId)?.message?.text).toBe(a.source);
  await expect(page.getByLabel('当前引用', { exact: true })).toContainText(a.source);
  await expect(page.getByLabel('当前引用', { exact: true })).not.toContainText(b.source);
  await expect(page.getByLabel('普通聊天消息', { exact: true })).toHaveValue('甲的未发送草稿');
  const persisted = await markers(page);
  expect(persisted.find(([key]) => key.endsWith(`:${a.id}`))?.[1]).toBe(a.entryId);
  expect(persisted.find(([key]) => key.endsWith(`:${b.id}`))?.[1]).toBe(b.entryId);
  expect(JSON.stringify(persisted)).not.toContain(a.source); expect(JSON.stringify(persisted)).not.toContain(b.source);
  await page.screenshot({ path: info.outputPath('project-a-returned.png') });

  const refreshedA = page.waitForResponse(response => new URL(response.url()).pathname === `/api/projects/${a.id}/conversation` && new URL(response.url()).searchParams.get('around') === a.entryId);
  await page.reload(); expect((await refreshedA).ok()).toBe(true);
  await expect(page.getByLabel('当前引用', { exact: true })).toContainText(a.source);
  await expect(page.getByLabel('普通聊天消息', { exact: true })).toHaveValue('甲的未发送草稿');
  await openProject(page, b);
  await expect(page.getByLabel('当前引用', { exact: true })).toContainText(b.source);
  await expect(page.getByLabel('普通聊天消息', { exact: true })).toHaveValue('乙的未发送草稿');
  await page.screenshot({ path: info.outputPath('project-b-restored.png') });
  expect(await api(page, `/projects/${a.id}/messages`)).toHaveLength(1);
  expect(await api(page, `/projects/${b.id}/messages`)).toHaveLength(1);
  expect((await api(page, '/home')).usage.runs).toBe(beforeRuns); expect(errors).toEqual([]);
});

test('引用核对响应迟到，取消后不复活且草稿保持', async ({ page }, info) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await login(page); const project = await seedProject(page, '引用迟到取消');
  const beforeRuns = (await api(page, '/home')).usage.runs;
  await page.reload(); await openProject(page, project); await selectReply(page, project, '取消引用也要留下这份草稿');
  let release!: () => void, captured!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const seen = new Promise<void>(resolve => { captured = resolve; });
  let responseCount = 0;
  await page.route(`**/api/projects/${project.id}/conversation?around=${project.entryId}`, async route => {
    // Delay the actual authorized response, never replace its business result.
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    expect((await response.json()).items.find((item: any) => item.id === project.entryId)?.message?.text).toBe(project.source);
    responseCount++; captured(); await gate; await route.fulfill({ response });
  });
  try {
    await page.reload(); await seen;
    await expect(page.getByText('正在核对原引用…', { exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath('reply-recheck-pending.png') });
    await page.getByRole('button', { name: '取消引用', exact: true }).click();
    await expect(page.getByLabel('普通聊天消息', { exact: true })).toHaveValue('取消引用也要留下这份草稿');
    expect((await markers(page)).some(([key]) => key.endsWith(`:${project.id}`))).toBe(false);
    const delayed = page.waitForResponse(response => new URL(response.url()).pathname === `/api/projects/${project.id}/conversation` && new URL(response.url()).searchParams.get('around') === project.entryId);
    release(); await (await delayed).finished();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(page.getByLabel('当前引用', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '重新核对引用', exact: true })).toHaveCount(0);
    await page.screenshot({ path: info.outputPath('reply-late-response-discarded.png') });
    await page.reload();
    await expect(page.getByLabel('普通聊天消息', { exact: true })).toHaveValue('取消引用也要留下这份草稿');
    await expect(page.getByLabel('当前引用', { exact: true })).toHaveCount(0);
    expect(responseCount).toBe(1);
    expect(await api(page, `/projects/${project.id}/messages`)).toHaveLength(1);
    expect((await api(page, '/home')).usage.runs).toBe(beforeRuns); expect(errors).toEqual([]);
  } finally { release(); }
});
