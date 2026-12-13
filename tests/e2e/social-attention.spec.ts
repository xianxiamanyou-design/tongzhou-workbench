import { test, expect, type Page, type Browser, type BrowserContext, type APIRequestContext } from '@playwright/test';

async function call<T = any>(request: APIRequestContext, path: string, body?: unknown): Promise<T> {
  const session = await (await request.get('/api/session')).json();
  const response = body === undefined ? await request.get('/api' + path) : await request.post('/api' + path, { headers: { 'X-Relay-CSRF': session.csrf }, data: body });
  const value = await response.json();
  if (!response.ok()) throw Error(`${response.status()}: ${value.error}`);
  return value;
}
async function ownerLogin(page: Page) {
  await page.goto('/');
  if (await page.getByRole('heading', { name: '建立你的账号' }).isVisible()) {
    await page.getByLabel('一次性凭证').fill('E2E-ONLY-BOOTSTRAP-TOKEN-32-CHARS');
    await page.getByLabel('用户名').fill('小明'); await page.getByLabel('密码').fill('ab12cd');
    await page.getByRole('button', { name: '创建账号', exact: true }).click();
  } else {
    await page.getByLabel('用户名').fill('小明'); await page.getByLabel('密码').fill('ab12cd');
    await page.getByRole('button', { name: '登录', exact: true }).click();
  }
  await expect(page.getByRole('navigation', { name: '工作区导航' })).toBeVisible();
}
async function peer(owner: Page, browser: Browser, name: string) {
  const invitation = await call<any>(owner.request, '/account-invitations', { label: name });
  const context = await browser.newContext(); const page = await context.newPage();
  await page.goto(invitation.linkPath);
  await page.getByLabel('用户名').fill(name); await page.getByLabel('密码').fill('social12');
  await page.getByRole('button', { name: '创建账号并加入同舟', exact: true }).click();
  await expect(page.getByRole('navigation', { name: '工作区导航' })).toBeVisible();
  const profile = await call<any>(context.request, '/social/profile');
  const request = await call<any>(owner.request, '/social/friend-requests', { targetUserId: profile.userId, clientId: crypto.randomUUID() });
  await call(context.request, `/social/friend-requests/${request.id}/accept`, {});
  return { context, page, profile };
}
async function send(request: APIRequestContext, cid: string, text: string) {
  return call<any>(request, `/social/conversations/${cid}/messages`, { clientId: crypto.randomUUID(), text });
}
function observe(context: BrowserContext, errors: string[], ai: string[]) {
  context.on('page', page => page.on('pageerror', error => errors.push(error.message)));
  for (const page of context.pages()) page.on('pageerror', error => errors.push(error.message));
  context.on('request', request => { if (request.method() === 'POST' && /\/runs$|\/requests\/[^/]+\/confirm$/.test(new URL(request.url()).pathname)) ai.push(request.url()); });
}
const nav = (page: Page) => page.getByRole('navigation', { name: '工作区导航' });
const badge = (page: Page) => nav(page).locator('.social-navigation-unread');
async function reminder(page: Page, count: number) { if (count) await expect(badge(page)).toHaveText(count > 99 ? '99+' : String(count)); else await expect(badge(page)).toHaveCount(0); }
const baseline = async (request: APIRequestContext) => (await call<any[]>(request, '/social/conversations')).reduce((n, c) => n + (c.muted ? 0 : c.unread), 0);

test('未静音消息在工作页提醒，免打扰保留中性未读且不计导航，取消后恢复', async ({ page, browser }, testInfo) => {
  test.setTimeout(90000);
  const errors: string[] = [], ai: string[] = []; observe(page.context(), errors, ai);
  await ownerLogin(page);
  const priorUnread = await baseline(page.request);
  const b = await peer(page, browser, '提醒乙' + Date.now().toString().slice(-7)); observe(b.context, errors, ai);
  try {
    const dm = await call<any>(page.request, '/social/conversations', { kind: 'direct', userId: b.profile.userId, clientId: crypto.randomUUID() });
    await send(b.context.request, dm.id, '工作中的未静音新消息');
    await reminder(page, priorUnread + 1);
    await nav(page).getByRole('button', { name: '消息', exact: true }).click();
    await page.locator('.social-conversation-row').filter({ hasText: b.profile.nickname }).click();
    await expect(page.locator('.social-message-text')).toContainText('工作中的未静音新消息');
    await reminder(page, priorUnread);
    await page.getByRole('button', { name: '展开会话详情' }).click();
    await page.getByLabel('会话免打扰').check();
    await expect(page.getByLabel('会话免打扰')).toBeChecked();
    await page.getByRole('button', { name: '收起会话详情', exact: true }).last().click();
    const other = await call<any>(page.request, '/social/conversations', { kind: 'group', title: '保留其他会话' + Date.now().toString().slice(-7), inviteeIds: [], clientId: crypto.randomUUID() });
    await page.locator('.social-conversation-row').filter({ hasText: other.title }).click();
    await send(b.context.request, dm.id, '免打扰第一条');
    const row = page.locator('.social-conversation-row').filter({ hasText: b.profile.nickname });
    await expect(row.locator('.social-unread-muted')).toHaveText('1');
    await expect(row).toContainText('免打扰');
    await expect(row.locator('b')).toHaveCount(0);
    await reminder(page, priorUnread);
    await nav(page).getByRole('button', { name: '星织处', exact: true }).click();
    await send(b.context.request, dm.id, '工作中的免打扰第二条');
    await expect.poll(async () => (await call<any[]>(page.request, '/social/conversations')).find(c => c.id === dm.id)?.unread).toBe(2);
    await reminder(page, priorUnread);
    await nav(page).getByRole('button', { name: '消息', exact: true }).click();
    await expect(row.locator('.social-unread-muted')).toHaveText('2');
    await nav(page).getByRole('button', { name: '星织处', exact: true }).click();
    // The same authenticated preference route used by the checkbox; preserve unread while another page changes it.
    await call(page.request, `/social/conversations/${dm.id}/preferences`, { muted: false });
    await reminder(page, priorUnread + 2);
    expect((await call<any[]>(page.request, '/social/conversations')).find(c => c.id === dm.id)?.unread).toBe(2);
    await testInfo.attach('attention-proof', { body: JSON.stringify({ quietUnread: 2, quietNavigation: 0, restoredNavigation: 2, readChangedBySummary: false, aiPosts: ai.length }), contentType: 'application/json' });
    expect(errors).toEqual([]); expect(ai).toEqual([]);
  } finally { await b.context.close(); }
});

test('群历史批准和收回不泄露入群前计数，退群撤销工作页提醒且迟到摘要不能复活', async ({ page, browser }, testInfo) => {
  test.setTimeout(90000);
  const errors: string[] = [], ai: string[] = []; observe(page.context(), errors, ai);
  await ownerLogin(page);
  const b = await peer(page, browser, '历史提醒乙' + Date.now().toString().slice(-7)); observe(b.context, errors, ai);
  try {
    const group = await call<any>(page.request, '/social/conversations', { kind: 'group', title: '历史提醒群', inviteeIds: [b.profile.userId], clientId: crypto.randomUUID() });
    for (let i = 0; i < 3; i++) await send(page.request, group.id, '本次入群前隐藏消息' + i);
    const invitation = (await call<any[]>(b.context.request, '/social/invitations')).find(i => i.conversationId === group.id);
    await call(b.context.request, `/social/invitations/${invitation.id}/accept`, {});
    await send(page.request, group.id, '入群后可见未读');
    await expect(badge(b.page)).toHaveText('1');
    await call(page.request, `/social/conversations/${group.id}/members/${b.profile.userId}/history/grant`, {});
    await expect.poll(async () => (await call<any>(b.context.request, `/social/conversations/${group.id}`)).membership.history).toBe('all');
    await expect(badge(b.page)).toHaveText('1');
    let release!: () => void, captured!: () => void, completed!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; }); const received = new Promise<void>(resolve => { captured = resolve; });
    const delivered = new Promise<void>(resolve => { completed = resolve; });
    let heldOnce = false;
    await b.page.route('**/api/social/conversations', async route => {
      if (heldOnce) { await route.continue(); return; }
      heldOnce = true; const response = await route.fetch(); captured(); await held; await route.fulfill({ response }); completed();
    });
    await send(page.request, group.id, '撤权前准备的摘要'); await received;
    await call(page.request, `/social/conversations/${group.id}/members/${b.profile.userId}/history/revoke`, {});
    await call(b.context.request, `/social/conversations/${group.id}/leave`, {});
    await expect(badge(b.page)).toHaveCount(0);
    await b.page.evaluate(() => {
      const state = window as unknown as { reminderNumbers: string[]; reminderObserver: MutationObserver };
      state.reminderNumbers = [];
      state.reminderObserver = new MutationObserver(() => { const text = document.querySelector('.social-navigation-unread')?.textContent; if (text) state.reminderNumbers.push(text); });
      state.reminderObserver.observe(document.querySelector('.account-social')!, { childList: true, subtree: true, characterData: true });
    });
    release(); await delivered; await b.page.unroute('**/api/social/conversations');
    await expect(b.page.getByLabel('消息提醒待更新', { exact: true })).toHaveCount(0);
    await expect(badge(b.page)).toHaveCount(0);
    expect((await b.context.request.get(`/api/social/conversations/${group.id}/messages`)).status()).toBe(404);
    expect(await call<any[]>(b.context.request, '/social/conversations')).toEqual([]);
    const displayedLateNumbers = await b.page.evaluate(() => { const state = window as unknown as { reminderNumbers: string[]; reminderObserver: MutationObserver }; state.reminderObserver.disconnect(); return state.reminderNumbers; });
    expect(displayedLateNumbers).toEqual([]);
    await testInfo.attach('history-attention-proof', { body: JSON.stringify({ preJoinMessages: 3, navigationWithGrant: 1, navigationAfterLeave: 0, retiredHeldSummary: true, oldMessagesStatus: 404, aiPosts: ai.length }), contentType: 'application/json' });
    expect(errors).toEqual([]); expect(ai).toEqual([]);
  } finally { await b.context.close(); }
});

test('摘要失败明确待核实且事件不自动重试，手动刷新恢复；退出换账号忽略旧响应', async ({ page, browser }, testInfo) => {
  test.setTimeout(90000);
  const errors: string[] = [], ai: string[] = []; observe(page.context(), errors, ai);
  await page.addInitScript(() => {
    const state = window as unknown as { observedSocialRefreshes: number }; state.observedSocialRefreshes = 0;
    const NativeEventSource = window.EventSource;
    window.EventSource = class extends NativeEventSource { constructor(url: string | URL, options?: EventSourceInit) { super(url, options); if (String(url).includes('/social/events')) this.addEventListener('refresh', () => { state.observedSocialRefreshes++; }); } };
  });
  await ownerLogin(page);
  const priorUnread = await baseline(page.request);
  const b = await peer(page, browser, '换号提醒乙' + Date.now().toString().slice(-7)); observe(b.context, errors, ai);
  const c = await peer(page, browser, '换号提醒丙' + Date.now().toString().slice(-7)); observe(c.context, errors, ai);
  try {
    const dm = await call<any>(page.request, '/social/conversations', { kind: 'direct', userId: b.profile.userId, clientId: crypto.randomUUID() });
    await send(b.context.request, dm.id, '故障前未读'); await reminder(page, priorUnread + 1);
    let attempts = 0;
    await page.route('**/api/social/conversations', async route => { attempts++; await route.abort('failed'); });
    await send(b.context.request, dm.id, '触发一次读取失败');
    await expect(nav(page).getByLabel('消息提醒待核实', { exact: true })).toBeVisible();
    const atFailure = attempts;
    const beforeEvents = await page.evaluate(() => (window as unknown as { observedSocialRefreshes: number }).observedSocialRefreshes);
    for (let i = 0; i < 8; i++) await send(b.context.request, dm.id, '失败后不自动重试' + i);
    await expect.poll(() => page.evaluate(() => (window as unknown as { observedSocialRefreshes: number }).observedSocialRefreshes)).toBeGreaterThanOrEqual(beforeEvents + 8);
    await expect(nav(page).getByLabel('消息提醒待核实', { exact: true })).toBeVisible();
    expect(attempts).toBe(atFailure);
    await page.unroute('**/api/social/conversations');
    await nav(page).getByRole('button', { name: '刷新消息提醒', exact: true }).click();
    await reminder(page, priorUnread + 10);
    let release!: () => void, captured!: () => void, completed!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; }); const received = new Promise<void>(resolve => { captured = resolve; });
    const delivered = new Promise<void>(resolve => { completed = resolve; });
    let heldOnce = false;
    await page.route('**/api/social/conversations', async route => { if (heldOnce) { await route.continue(); return; } heldOnce = true; const response = await route.fetch(); captured(); await held; await route.fulfill({ response }); completed(); });
    await send(b.context.request, dm.id, '属于退出账号的迟到计数'); await received;
    let releaseLogout!: () => void, captureLogout!: () => void, completeLogout!: () => void;
    const heldLogout = new Promise<void>(resolve => { releaseLogout = resolve; }), receivedLogout = new Promise<void>(resolve => { captureLogout = resolve; }), deliveredLogout = new Promise<void>(resolve => { completeLogout = resolve; });
    await page.route('**/api/logout', async route => { const response = await route.fetch(); captureLogout(); await heldLogout; await route.fulfill({ response }); completeLogout(); });
    await nav(page).getByRole('button', { name: '退出', exact: true }).click();
    await receivedLogout;
    // The server has processed logout but its acknowledgement is still delayed. Keep the old read
    // in flight through that delay, and through a new login, before releasing its actual response.
    await expect(page.getByRole('heading', { name: '欢迎回来' })).toHaveCount(0);
    releaseLogout(); await deliveredLogout; await page.unroute('**/api/logout');
    await expect(page.getByRole('heading', { name: '欢迎回来' })).toBeVisible();
    await page.getByLabel('用户名').fill(c.profile.nickname); await page.getByLabel('密码').fill('social12');
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(nav(page)).toContainText(c.profile.nickname);
    release(); await delivered; await page.unroute('**/api/social/conversations');
    await expect(nav(page).getByLabel('消息提醒待更新', { exact: true })).toHaveCount(0);
    await expect(badge(page)).toHaveCount(0);
    expect(await call<any[]>(page.request, '/social/conversations')).toEqual([]);
    await testInfo.attach('retired-attention-proof', { body: JSON.stringify({ failedRequests: atFailure, automaticRetries: attempts - atFailure, manualRefreshUnread: 10, delayedLogoutAcknowledgement: true, lateOldAccountDiscarded: true, nextAccountUnread: 0, aiPosts: ai.length }), contentType: 'application/json' });
    expect(errors).toEqual([]); expect(ai).toEqual([]);
  } finally { await b.context.close(); await c.context.close(); }
});

test('实际挂起摘要15秒后取消并待核实，消息事件不另起读取，手动刷新恢复', async ({ page, browser }, testInfo) => {
  test.setTimeout(90000);
  const errors: string[] = [], ai: string[] = []; observe(page.context(), errors, ai);
  await ownerLogin(page); const priorUnread = await baseline(page.request);
  const b = await peer(page, browser, '超时提醒乙' + Date.now().toString().slice(-7)); observe(b.context, errors, ai);
  try {
    const dm = await call<any>(page.request, '/social/conversations', { kind: 'direct', userId: b.profile.userId, clientId: crypto.randomUUID() });
    await send(b.context.request, dm.id, '超时前消息'); await reminder(page, priorUnread + 1);
    let release!: () => void, captured!: () => void, completed!: () => void, reads = 0;
    const held = new Promise<void>(resolve => { release = resolve; }), received = new Promise<void>(resolve => { captured = resolve; }), delivered = new Promise<void>(resolve => { completed = resolve; });
    await page.route('**/api/social/conversations', async route => { reads++; const response = await route.fetch(); captured(); await held; await route.fulfill({ response }); completed(); });
    await send(b.context.request, dm.id, '实际挂起的摘要'); await received;
    await send(b.context.request, dm.id, '读取挂起时到来的事件不能自动重试');
    const started = Date.now();
    await expect(nav(page).getByLabel('消息提醒待核实', { exact: true })).toBeVisible({ timeout: 20000 });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThan(14000); expect(elapsed).toBeLessThan(20000); expect(reads).toBe(1);
    await send(b.context.request, dm.id, '超时后仍不自动重试');
    await expect(nav(page).getByLabel('消息提醒待核实', { exact: true })).toBeVisible(); expect(reads).toBe(1);
    release(); await delivered; await page.unroute('**/api/social/conversations');
    await nav(page).getByRole('button', { name: '刷新消息提醒', exact: true }).click();
    await reminder(page, priorUnread + 4);
    expect((await call<any[]>(page.request, '/social/conversations')).find(c => c.id === dm.id)?.unread).toBe(4);
    await testInfo.attach('deadline-attention-proof', { body: JSON.stringify({ actualElapsedMs: elapsed, simultaneousSummaryReads: reads, automaticRetries: 0, manualRefreshUnread: 4, aiPosts: ai.length }), contentType: 'application/json' });
    expect(errors).toEqual([]); expect(ai).toEqual([]);
  } finally { await b.context.close(); }
});
