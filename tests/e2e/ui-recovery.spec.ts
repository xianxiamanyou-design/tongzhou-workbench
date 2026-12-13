import { test, expect, type Page, type Locator, type Browser } from '@playwright/test';
import { grantTestConnections } from './connection-fixture.js';

async function api(page: Page, path: string, body?: unknown): Promise<any> {
  const session = await (await page.request.get('/api/session')).json();
  const response = body === undefined ? await page.request.get('/api' + path)
    : await page.request.post('/api' + path, { headers: { 'x-relay-csrf': session.csrf }, data: body });
  expect(response.ok(), await response.text()).toBe(true);
  return response.json();
}
async function login(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 }); await page.goto('/');
  const setup = await page.getByRole('heading', { name: '建立你的账号' }).isVisible();
  if (setup) await page.getByLabel('一次性凭证').fill('E2E-ONLY-BOOTSTRAP-TOKEN-32-CHARS');
  await page.getByLabel('用户名').fill('小明'); await page.getByLabel('密码').fill('ab12cd');
  await page.getByRole('button', { name: setup ? '创建账号' : '登录', exact: true }).click();
  await expect(page.getByRole('navigation', { name: '工作区导航' })).toBeVisible();
}
async function seedGroup(page: Page, title: string, count = 55, inviteeIds: string[] = []) {
  const group = await api(page, '/social/conversations', { kind: 'group', title, inviteeIds, clientId: crypto.randomUUID() });
  let first: any;
  for (let i = 0; i < count; i++) {
    const message = await api(page, `/social/conversations/${group.id}/messages`, { clientId: crypto.randomUUID(), text: `旧引用消息 ${i + 1}：固定来源。` });
    first ??= message;
  }
  return { group, first };
}
async function openGroup(page: Page, title: string) {
  await page.getByRole('navigation').getByRole('button', { name: '消息', exact: true }).click();
  await page.locator('.social-conversation-row').filter({ hasText: title }).click();
  await expect(page.getByLabel('社交聊天消息')).toBeEnabled();
}
async function selectOlderReply(page: Page) {
  await page.getByRole('button', { name: '查看更早消息', exact: true }).click();
  await page.locator('.social-message').filter({ hasText: '旧引用消息 1：' }).getByRole('button', { name: '引用回复', exact: true }).click();
  await page.getByLabel('社交聊天消息').fill('断网后仍保留的正文');
  return page.evaluate(() => Object.entries(sessionStorage).find(([key]) => key.startsWith('tongzhou-social-reply:'))?.[1]);
}
async function invited(page: Page, browser: Browser) {
  const invite = await api(page, '/account-invitations', { label: '引用权限测试' });
  const context = await browser.newContext(); const peer = await context.newPage();
  await peer.goto(invite.linkPath); await peer.getByLabel('用户名').fill('引用乙' + Date.now().toString().slice(-6));
  await peer.getByLabel('密码').fill('peer-ui-recovery');
  await peer.getByRole('button', { name: '创建账号并加入同舟', exact: true }).click();
  await expect(peer.getByRole('navigation', { name: '工作区导航' })).toBeVisible();
  const profile = await api(peer, '/social/profile');
  const request = await api(page, '/social/friend-requests', { targetUserId: profile.userId, clientId: crypto.randomUUID() });
  await api(peer, `/social/friend-requests/${request.id}/accept`, {});
  return { context, page: peer, profile };
}

test('旧引用断网保留身份、阻止无引用误发，恢复后准确发送一次', async ({ page }, info) => {
  test.setTimeout(60000); await login(page);
  const { group, first } = await seedGroup(page, 'C60旧引用恢复'); await openGroup(page, group.title);
  const marker = await selectOlderReply(page); expect(marker).toBeTruthy(); expect(marker).not.toContain(first.text);
  let fail = true, failures = 0;
  await page.route(`**/api/social/conversations/${group.id}/messages?**`, async route => {
    const url = new URL(route.request().url());
    if (fail && url.searchParams.get('before') === String(first.seq + 1) && url.searchParams.get('limit') === '1') {
      failures++; await route.abort('internetdisconnected');
    } else await route.continue();
  });
  await api(page, `/social/conversations/${group.id}/messages`, { clientId: crypto.randomUUID(), text: '刷新引用' });
  await expect(page.getByRole('button', { name: '重新核对引用', exact: true })).toBeVisible();
  await expect(page.locator('.social-composer-reply')).toHaveCount(0);
  expect(await page.evaluate(() => Object.entries(sessionStorage).find(([key]) => key.startsWith('tongzhou-social-reply:'))?.[1])).toBe(marker);
  const input = page.getByLabel('社交聊天消息'); await input.press('Enter');
  await expect(input).toHaveValue('断网后仍保留的正文');
  expect((await api(page, `/social/conversations/${group.id}/messages?limit=100`)).items).toHaveLength(56);
  await page.getByRole('button', { name: '取消引用回复', exact: true }).click();
  await expect(page.getByRole('button', { name: '重新核对引用', exact: true })).toHaveCount(0);
  await expect(input).toHaveValue('断网后仍保留的正文');
  await page.locator('.social-message').filter({ hasText: first.text }).getByRole('button', { name: '引用回复', exact: true }).click();
  await api(page, `/social/conversations/${group.id}/messages`, { clientId: crypto.randomUUID(), text: '重新选择后的引用核对' });
  await expect(page.getByRole('button', { name: '重新核对引用', exact: true })).toBeVisible();
  fail = false; await page.getByRole('button', { name: '重新核对引用', exact: true }).click();
  await expect(page.locator('.social-composer-reply')).toContainText(first.text);
  await page.locator('.social-composer').getByRole('button', { name: '发送', exact: true }).click();
  await expect(input).toHaveValue('');
  const sent = (await api(page, `/social/conversations/${group.id}/messages?limit=100`)).items.filter((m: any) => m.text === '断网后仍保留的正文');
  expect(sent).toHaveLength(1); expect(sent[0].reply.id).toBe(first.id);
  await info.attach('reply-recovery', { body: JSON.stringify({ failures, replyIdentityOnly: true, blockedUnverifiedSend: true, sent: 1, replyId: first.id, realModels: 0 }), contentType: 'application/json' });
});

test('引用待核对时历史撤权清除旧引用，不恢复隐藏正文', async ({ page, browser }, info) => {
  test.setTimeout(60000); await login(page); const peer = await invited(page, browser);
  try {
    const { group, first } = await seedGroup(page, 'C60待核对期间撤权', 55, [peer.profile.userId]);
    const invitation = (await api(peer.page, '/social/invitations')).find((i: any) => i.conversationId === group.id);
    await api(peer.page, `/social/invitations/${invitation.id}/accept`, {});
    await api(page, `/social/conversations/${group.id}/messages`, { clientId: crypto.randomUUID(), text: '加入后仍可查看的消息' });
    await api(page, `/social/conversations/${group.id}/members/${peer.profile.userId}/history/grant`, {});
    await openGroup(peer.page, group.title); await selectOlderReply(peer.page);
    await peer.page.route(`**/api/social/conversations/${group.id}/messages?**`, async route => {
      const u = new URL(route.request().url());
      if (u.searchParams.get('before') === String(first.seq + 1) && u.searchParams.get('limit') === '1') await route.abort('internetdisconnected');
      else await route.continue();
    });
    await api(page, `/social/conversations/${group.id}/messages`, { clientId: crypto.randomUUID(), text: '触发待核对' });
    await expect(peer.page.getByRole('button', { name: '重新核对引用', exact: true })).toBeVisible();
    await api(page, `/social/conversations/${group.id}/members/${peer.profile.userId}/history/revoke`, {});
    await expect(peer.page.getByRole('button', { name: '重新核对引用', exact: true })).toHaveCount(0);
    await expect(peer.page.locator('.social-message').filter({ hasText: first.text })).toHaveCount(0);
    await expect(peer.page.locator('.social-composer-reply')).toHaveCount(0);
    await expect(peer.page.getByLabel('社交聊天消息')).toHaveValue('断网后仍保留的正文');
    const range = await api(peer.page, `/social/conversations/${group.id}/messages?before=${first.seq + 1}&limit=1`);
    expect(range.items).toHaveLength(0);
    expect(await peer.page.evaluate(() => Object.keys(sessionStorage).filter(key => key.startsWith('tongzhou-social-reply:')))).toEqual([]);
    await info.attach('reply-history-revocation', { body: JSON.stringify({ oldBodyHidden: true, backendRangeEmpty: true, draftPreserved: true, realModels: 0 }), contentType: 'application/json' });
  } finally { await peer.context.close(); }
});

async function fontMatrix(page: Page, bodies: Locator[], input: Locator) {
  for (const theme of ['light', 'dark']) for (const width of [1440, 1024, 720, 390]) {
    await page.setViewportSize({ width, height: 1000 }); await page.getByLabel('界面主题').selectOption(theme);
    await expect(input).toBeVisible();
    expect(await input.evaluate(e => getComputedStyle(e).fontSize)).toBe('16px');
    for (const body of bodies) expect(await body.evaluate(e => getComputedStyle(e).fontSize)).toBe('16px');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  }
  await page.setViewportSize({ width: 1440, height: 900 }); await page.getByLabel('界面主题').selectOption('light');
  const expandSidebar = page.getByRole('button', { name: '展开侧边栏', exact: true });
  if (await expandSidebar.isVisible()) await expandSidebar.click();
}

test('五类聊天的实际正文和输入在浅深主题、四档宽度均为16px', async ({ page, browser }, info) => {
  page.setDefaultTimeout(15000);
  test.setTimeout(120000); await login(page);
  const { group } = await seedGroup(page, 'C60正文群聊', 1); await openGroup(page, group.title);
  await fontMatrix(page, [page.locator('.social-message-text').last()], page.getByLabel('社交聊天消息'));
  const peer = await invited(page, browser);
  try {
    const dm = await api(page, '/social/conversations', { kind: 'direct', userId: peer.profile.userId, clientId: crypto.randomUUID() });
    await api(page, `/social/conversations/${dm.id}/messages`, { clientId: crypto.randomUUID(), text: '实际私聊正文' });
    await openGroup(page, peer.profile.nickname);
    await fontMatrix(page, [page.locator('.social-message-text').last()], page.getByLabel('社交聊天消息'));
  } finally { await peer.context.close(); }
  await page.getByRole('button', { name: '星织处', exact: true }).click();
  await page.getByRole('button', { name: '新建或加入项目' }).click(); await page.getByLabel('新项目名称').fill('C60正文项目');
  await page.getByRole('button', { name: '创建共享项目', exact: true }).click();
  await page.getByLabel('普通聊天消息').fill('实际项目讨论正文'); await page.getByLabel('普通聊天消息').press('Enter');
  await expect(page.locator('.message-bubble').last()).toContainText('实际项目讨论正文');
  await fontMatrix(page, [page.locator('.message-bubble p').last()], page.getByLabel('普通聊天消息'));
  const project = (await api(page, '/projects')).find((p: any) => p.name === 'C60正文项目');
  await grantTestConnections(page, project.name); await api(page, '/connections/agent-connection-codex/check', {});
  const access = await api(page, `/projects/${project.id}/work-access`);
  await api(page, `/projects/${project.id}/work-access`, { revision: access.revision, defaultSelection: { connectionId: 'agent-connection-codex', model: 'simulated-a' } });
  const conversation = await api(page, `/projects/${project.id}/work-conversations`, { clientId: crypto.randomUUID(), title: 'C60正文AI工作', kind: 'document' });
  await api(page, `/work-conversations/${conversation.id}/turns`, { clientId: crypto.randomUUID(), text: '实际AI工作要求正文', mode: 'execute', selection: { connectionId: 'agent-connection-codex', model: 'simulated-a' }, skillVersionIds: [], quoteIds: [], allowTests: false });
  await page.reload();
  await expect(page.getByRole('heading', { name: project.name, exact: true, level: 1 })).toBeVisible();
  const expandSidebar = page.getByRole('button', { name: '展开侧边栏', exact: true });
  if (await expandSidebar.isVisible()) await expandSidebar.click();
  await page.getByRole('navigation', { name: '项目会话列表' }).getByRole('button', { name: new RegExp('^' + conversation.title) }).click();
  await expect(page.locator('.work-turn-user p').last()).toBeVisible();
  const work = page.getByRole('region', { name: 'AI 工作对话', exact: true });
  const before = (await api(page, '/home')).usage.runs;
  await work.getByRole('button', { name: '查看并确认这一步', exact: true }).click(); await page.getByRole('button', { name: '关闭调用确认', exact: true }).click();
  expect((await api(page, '/home')).usage.runs).toBe(before);
  await work.getByRole('button', { name: '查看并确认这一步', exact: true }).click(); await page.getByRole('button', { name: '确认并执行这一步', exact: true }).click();
  await expect(work).toContainText('执行结束 · 待人工验收');
  const closePane = page.getByRole('button', { name: '收起工作栏', exact: true });
  if (await closePane.isVisible()) await closePane.click();
  await fontMatrix(page, [page.locator('.work-turn-user p').last(), page.locator('.ai-output').last()], page.getByLabel('AI 工作消息'));
  await page.getByRole('button', { name: '独思间', exact: true }).click(); await page.getByRole('button', { name: '新建或加入项目' }).click();
  await page.getByLabel('新项目名称').fill('C60正文个人'); await page.getByRole('button', { name: '创建个人项目', exact: true }).click();
  await page.getByLabel('个人对话消息').fill('实际个人对话正文'); await page.getByRole('button', { name: '仅记笔记', exact: true }).click();
  await expect(page.locator('.message-bubble p').last()).toContainText('实际个人对话正文');
  await fontMatrix(page, [page.locator('.message-bubble p').last()], page.getByLabel('个人对话消息'));
  await page.getByLabel('个人对话消息').fill('检查模拟回答正文'); await page.getByRole('button', { name: '发送给 AI', exact: true }).click();
  await expect(page.locator('.personal-answer-text').last()).toContainText('模拟');
  await fontMatrix(page, [page.locator('.personal-answer-text').last()], page.getByLabel('个人对话消息'));
  await info.attach('actual-body-font-matrix', { body: JSON.stringify({ entries: 5, themes: 2, widths: [1440, 1024, 720, 390], actualMessageBodies16px: true, previewCloseDidNotExecute: true, simulatedOnly: true, realModels: 0 }), contentType: 'application/json' });
});
