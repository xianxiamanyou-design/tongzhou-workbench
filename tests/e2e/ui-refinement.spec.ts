import { test, expect, type Page } from '@playwright/test';
import { grantTestConnections } from './connection-fixture.js';

async function post(page: Page, path: string, body: unknown) {
  const s = await (await page.request.get('/api/session')).json();
  const response = await page.request.post('/api' + path, { headers: { 'x-relay-csrf': s.csrf }, data: body });
  expect(response.ok(), await response.text()).toBe(true); return response.json();
}
async function login(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 }); await page.goto('/');
  const setup = await page.getByRole('heading', { name: '建立你的账号' }).isVisible();
  if (setup) await page.getByLabel('一次性凭证').fill('E2E-ONLY-BOOTSTRAP-TOKEN-32-CHARS');
  await page.getByLabel('用户名').fill('小明'); await page.getByLabel('密码').fill('ab12cd');
  await page.getByRole('button', { name: setup ? '创建账号' : '登录', exact: true }).click();
  await expect(page.getByRole('navigation', { name: '工作区导航' })).toBeVisible();
}
async function project(page: Page, title: string) {
  await page.getByRole('button', { name: '新建或加入项目', exact: true }).click();
  await page.getByLabel('新项目名称').fill(title);
  await page.getByRole('button', { name: '创建共享项目', exact: true }).click();
  await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
  return (await (await page.request.get('/api/projects')).json()).find((p: any) => p.name === title);
}
async function ime(page: Page, label: string) {
  const input = page.getByLabel(label, { exact: true });
  await expect(input).toHaveAttribute('data-composer-input', 'true');
  await input.fill('拼音选字不发送');
  await input.dispatchEvent('compositionstart');
  await input.dispatchEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true, isComposing: true });
  await expect(input).toHaveValue('拼音选字不发送');
  await input.dispatchEvent('compositionend');
  await input.dispatchEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true });
  await expect(input).toHaveValue('拼音选字不发送');
  await input.press('Shift+Enter'); await expect(input).toHaveValue('拼音选字不发送\n');
}

test('统一输入保持中文、无匹配菜单、草稿与零调用边界', async ({ page }) => {
  await login(page); const p = await project(page, '界面精修输入');
  const before = (await (await page.request.get('/api/home')).json()).usage.runs;
  await ime(page, '普通聊天消息');
  const input = page.getByLabel('普通聊天消息', { exact: true });
  await input.fill('@不存在的Agent'); await input.press('Enter');
  await expect(input).toHaveValue('@不存在的Agent');
  await input.press('Escape'); await input.fill('跨页面仍保留的草稿');
  await page.reload(); await expect(input).toHaveValue('跨页面仍保留的草稿');
  expect((await (await page.request.get(`/api/projects/${p.id}/messages`)).json()).length).toBe(0);
  expect((await (await page.request.get('/api/home')).json()).usage.runs).toBe(before);
});

test('准确版本差异响应式、分栏Escape回滚与原成果不变', async ({ page }, info) => {
  await login(page); const p = await project(page, '界面精修成果');
  await grantTestConnections(page, p.name); await post(page, '/connections/agent-connection-codex/check', {});
  const access = await (await page.request.get(`/api/projects/${p.id}/work-access`)).json();
  await post(page, `/projects/${p.id}/work-access`, { revision: access.revision, defaultSelection: { connectionId: 'agent-connection-codex', model: 'simulated-a' } });
  const c = await post(page, `/projects/${p.id}/work-conversations`, { clientId: crypto.randomUUID(), title: '候选文稿', kind: 'document' });
  const original = await post(page, `/tasks/${c.taskId}/manual-version`, { content: '# 同舟\n原有的段落。\n' });
  const revised = await post(page, `/tasks/${c.taskId}/manual-version`, { content: '# 同舟\n更清楚的段落。\n新增一段说明。\n', parentId: original.id });
  expect(revised.parentId).toBe(original.id);
  await page.reload();
  await page.getByRole('navigation', { name: '项目会话列表' }).getByRole('button', { name: c.title, exact: true }).click();
  await ime(page, 'AI 工作消息');
  const ai = page.getByRole('region', { name: 'AI 工作对话', exact: true });
  await ai.getByRole('button', { name: '查看成果', exact: true }).click();
  const result = page.getByRole('region', { name: '成果', exact: true });
  await result.getByText('查看纯文本与修改差异', { exact: true }).click();
  const diff = result.getByLabel('准确版本修改对比');
  await expect(diff).toHaveAttribute('data-diff-mode', 'unified');
  await expect(diff).toContainText('更清楚的段落。'); await expect(diff).toContainText('原有的段落。');
  await page.setViewportSize({ width: 2200, height: 1000 });
  const handle = page.getByRole('separator', { name: '调整工作栏宽度' });
  await handle.focus(); await handle.press('End');
  await expect(diff.getByRole('button', { name: '左右对比', exact: true })).toBeEnabled();
  await diff.getByRole('button', { name: '左右对比', exact: true }).click();
  await expect(diff).toHaveAttribute('data-diff-mode', 'split');
  const width = await handle.getAttribute('aria-valuenow');
  const box = (await handle.boundingBox())!;
  await page.mouse.move(box.x + 2, box.y + 100); await page.mouse.down(); await page.mouse.move(box.x + 110, box.y + 100);
  await expect(page.locator('html')).toHaveAttribute('data-pane-dragging', 'true');
  await page.keyboard.press('Escape'); await page.mouse.up();
  await expect(handle).toHaveAttribute('aria-valuenow', width!);
  await expect(page.locator('html')).not.toHaveAttribute('data-pane-dragging');
  await handle.dblclick(); await expect(handle).toHaveAttribute('aria-valuenow', '460');
  const latest = await (await page.request.get(`/api/tasks/${c.taskId}`)).json();
  expect(latest.versions.find((v: any) => v.id === revised.id).hash).toBe(revised.hash);
  expect(latest.task.adoptedVersionId).toBeFalsy(); expect(latest.runs).toHaveLength(0);
  await page.screenshot({ path: info.outputPath('c59-project-work-light.png') });
});

test('三账号：社交引用恢复只保存身份、重新核权，换账号清理草稿', async ({ page, browser }, info) => {
  test.setTimeout(90000);
  await login(page);
  const others: Awaited<ReturnType<typeof browser.newContext>>[] = [];
  const create = async (name: string) => {
    const invite = await post(page, '/account-invitations', { label: name });
    const context = await browser.newContext(); others.push(context); const peer = await context.newPage();
    await peer.goto(invite.linkPath); await peer.getByLabel('用户名').fill(name); await peer.getByLabel('密码').fill('social12');
    await peer.getByRole('button', { name: '创建账号并加入同舟', exact: true }).click();
    await expect(peer.getByRole('navigation', { name: '工作区导航' })).toBeVisible();
    const profile = await (await peer.request.get('/api/social/profile')).json(); return { page: peer, profile };
  };
  try {
    const suffix = Date.now().toString().slice(-6), b = await create('界面乙' + suffix), c = await create('界面丙' + suffix);
    await post(page, '/social/friend-requests', { targetUserId: b.profile.userId, clientId: crypto.randomUUID() });
    const incoming = (await (await b.page.request.get('/api/social/friends')).json()).incoming;
    await post(b.page, `/social/friend-requests/${incoming[0].id}/accept`, {});
    const dm = await post(page, '/social/conversations', { kind: 'direct', userId: b.profile.userId, clientId: crypto.randomUUID() });
    await post(page, `/social/conversations/${dm.id}/messages`, { clientId: crypto.randomUUID(), text: '这条引用只属于乙的私聊', attachmentIds: [] });
    await page.getByRole('navigation').getByRole('button', { name: '消息', exact: true }).click();
    await page.locator('.social-conversation-row').filter({ hasText: b.profile.nickname }).click();
    await page.locator('.social-message').filter({ hasText: '这条引用只属于乙的私聊' }).getByRole('button', { name: '引用回复', exact: true }).click();
    await ime(page, '社交聊天消息'); await page.getByLabel('社交聊天消息').fill('切换与刷新后保留的草稿');
    const marker = await page.evaluate(() => Object.entries(sessionStorage).find(([key]) => key.startsWith('tongzhou-social-reply:'))?.[1]);
    expect(marker).toBeTruthy(); expect(marker).not.toContain('这条引用只属于乙的私聊');
    for (let attempt = 0; attempt < 3; attempt++) {
      await page.reload();
      await post(b.page, `/social/conversations/${dm.id}/messages`, { clientId: crypto.randomUUID(), text: `刷新期间的新通知 ${attempt}`, attachmentIds: [] });
      await page.getByRole('navigation').getByRole('button', { name: '消息', exact: true }).click();
      await page.locator('.social-conversation-row').filter({ hasText: b.profile.nickname }).click();
      await expect(page.getByLabel('社交聊天消息')).toHaveValue('切换与刷新后保留的草稿');
      await expect(page.locator('.social-composer-reply')).toContainText('这条引用只属于乙的私聊');
    }
    expect((await c.page.request.get(`/api/social/conversations/${dm.id}/messages`)).status()).toBe(404);
    await page.screenshot({ path: info.outputPath('c59-social-light.png') });
    await page.getByRole('button', { name: '退出', exact: true }).click();
    await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible();
    expect(await page.evaluate(() => Object.keys(sessionStorage).filter(key => /tongzhou-social-(reply|draft):|relay-work-scroll:/.test(key)))).toEqual([]);
  } finally {
    await info.attach('reply-identity-diagnostics', { body: JSON.stringify(await page.evaluate(() => ({
      pointers: Object.entries(sessionStorage).filter(([key]) => key.startsWith('tongzhou-social-reply:')),
      replyVisible: !!document.querySelector('.social-composer-reply'),
    }))), contentType: 'application/json' });
    for (const context of others) await context.close();
  }
});

test('浅深主题与四档宽度保持输入可读、菜单可用及草稿不变', async ({ page }, info) => {
  await login(page); await project(page, '界面精修响应式');
  const input = page.getByLabel('普通聊天消息', { exact: true });
  await input.fill('测试所有宽度仍保留的草稿');
  for (const theme of ['light', 'dark']) {
    await page.getByLabel('界面主题').selectOption(theme);
    for (const width of [1440, 1024, 720, 390]) {
      await page.setViewportSize({ width, height: 1000 });
      await expect(input).toBeVisible(); await expect(input).toHaveValue('测试所有宽度仍保留的草稿');
      expect(await input.evaluate(element => getComputedStyle(element).fontSize)).toBe('16px');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      await page.screenshot({ path: info.outputPath(`c59-project-${theme}-${width}.png`) });
    }
  }
  await page.emulateMedia({ reducedMotion: 'reduce' });
  expect(await input.evaluate(element => getComputedStyle(element.closest('.composer-surface')!).transitionDuration.split(',').every(value => parseFloat(value) <= .01))).toBe(true);
  await input.focus(); await page.keyboard.press('Shift+Enter');
  await expect(input).toHaveValue('测试所有宽度仍保留的草稿\n');
});
