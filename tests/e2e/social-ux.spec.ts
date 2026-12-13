import { test, expect, type Page, type Browser, type APIRequestContext, type Route } from '@playwright/test';
import { request as httpRequest } from 'node:http';
import { randomUUID } from 'node:crypto';

async function api(context: APIRequestContext, path: string, body?: unknown) {
  const session = await (await context.get('/api/session')).json();
  const response = body === undefined ? await context.get('/api' + path) : await context.post('/api' + path, { headers: { 'X-Relay-CSRF': session.csrf }, data: body });
  expect(response.ok(), await response.text()).toBe(true);
  return response.json();
}
async function ownerLogin(page: Page) {
  await page.goto('/');
  const setup = await page.getByRole('heading', { name: '建立你的账号' }).isVisible();
  if (setup) await page.getByLabel('一次性凭证').fill('E2E-ONLY-BOOTSTRAP-TOKEN-32-CHARS');
  await page.getByLabel('用户名').fill('小明');
  await page.getByLabel('密码').fill('ab12cd');
  await page.getByRole('button', { name: setup ? '创建账号' : '登录', exact: true }).click();
  await expect(page.getByRole('navigation', { name: '工作区导航' })).toBeVisible();
}
async function invited(owner: Page, browser: Browser, name: string) {
  const invitation = await api(owner.request, '/account-invitations', { label: name });
  const context = await browser.newContext();
  const response = await context.request.post('/api/account-invitations/accept', { data: { token: invitation.token, username: name, password: 'social-ux-only-password' } });
  expect(response.ok(), await response.text()).toBe(true);
  const profile = await api(context.request, '/social/profile');
  const request = await api(owner.request, '/social/friend-requests', { targetUserId: profile.userId, clientId: randomUUID() });
  await api(context.request, `/social/friend-requests/${request.id}/accept`, {});
  return { context, profile };
}
async function openGroup(page: Page, title: string) {
  await page.getByRole('navigation').getByRole('button', { name: '消息', exact: true }).click();
  await page.locator('.social-conversation-row').filter({ hasText: title }).click();
  await expect(page.getByLabel('社交聊天消息')).toBeEnabled();
}

// Only the transport is paced: the unchanged real multipart route, streaming
// manager, reservation limit, private files and HTTP response remain in use.
async function slowMultipart(route: Route, gate: Promise<void>, statuses: number[], active: Set<import('node:http').ClientRequest>) {
  const incoming = route.request();
  const target = new URL(incoming.url());
  const bytes = incoming.postDataBuffer()!;
  const headers = await incoming.allHeaders();
  return new Promise<void>((resolve, reject) => {
    const upstream = httpRequest({ hostname: target.hostname, port: Number(target.port), path: target.pathname, method: 'POST', headers }, response => {
      statuses.push(response.statusCode!);
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(Buffer.from(chunk)));
      response.on('end', () => {
        const headers = Object.fromEntries(Object.entries(response.headers).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
        delete headers['transfer-encoding']; delete headers['content-length'];
        void route.fulfill({ status: response.statusCode!, headers, body: Buffer.concat(chunks) }).then(resolve, reject);
      });
    });
    active.add(upstream);
    upstream.on('close', () => active.delete(upstream));
    upstream.on('error', reject);
    const split = Math.min(2048, bytes.length - 32);
    upstream.write(bytes.subarray(0, split));
    void gate.then(() => { if (!upstream.destroyed) upstream.end(bytes.subarray(split)); });
  });
}

test('窄屏键盘取消引用和关闭详情后可以接着操作，刷新不抢走焦点', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await ownerLogin(page);
  const title = '键盘接续' + Date.now().toString().slice(-7);
  const group = await api(page.request, '/social/conversations', { kind: 'group', title, inviteeIds: [], clientId: randomUUID() });
  await openGroup(page, title);
  const text = '供键盘引用的消息';
  await page.getByLabel('社交聊天消息', { exact: true }).fill(text);
  await page.getByLabel('社交聊天消息', { exact: true }).press('Enter');
  const row = page.locator('.social-message').filter({ hasText: text });
  await expect(row).toBeVisible();
  await page.getByLabel('社交聊天消息', { exact: true }).fill('取消引用后仍保留的草稿');
  await row.getByRole('button', { name: '引用回复', exact: true }).press('Enter');
  await expect(page.getByLabel('社交聊天消息', { exact: true })).toBeFocused();
  await page.getByRole('button', { name: '取消引用回复', exact: true }).press('Enter');
  await expect(page.getByRole('button', { name: '取消引用回复', exact: true })).toHaveCount(0);
  await expect(page.getByLabel('社交聊天消息', { exact: true })).toBeFocused();
  await expect(page.getByLabel('社交聊天消息', { exact: true })).toHaveValue('取消引用后仍保留的草稿');
  const toggle = page.getByRole('button', { name: '展开会话详情', exact: true });
  const details = page.getByRole('complementary', { name: '会话详情', exact: true });
  await toggle.press('Enter');
  const close = details.getByRole('button', { name: '收起会话详情', exact: true });
  await expect(close).toBeFocused();
  await close.press('Tab');
  const preference = details.getByRole('checkbox', { name: '会话免打扰', exact: true });
  await expect(preference).toBeFocused();
  await api(page.request, `/social/conversations/${group.id}/messages`, { clientId: randomUUID(), text: '刷新时继续保留焦点' });
  await expect(page.locator('.social-message').filter({ hasText: '刷新时继续保留焦点' })).toBeVisible();
  await expect(preference).toBeFocused();
  await preference.press('Shift+Tab');
  await close.press('Enter');
  await expect(toggle).toBeFocused();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.press('Enter');
  await expect(close).toBeFocused();
  await close.press('Escape');
  await expect(details).toBeHidden();
  await expect(toggle).toBeFocused();
  await expect(page.getByLabel('社交聊天消息', { exact: true })).toHaveValue('取消引用后仍保留的草稿');
  expect((await api(page.request, `/social/conversations/${group.id}/messages`)).items).toHaveLength(2);
});

test('合法五附件按有界队列自动完成，不因自身并发上限要求逐个重试', async ({ page }, testInfo) => {
  test.setTimeout(60000);
  await ownerLogin(page);
  const title = '五文件排队' + Date.now().toString().slice(-7);
  const group = await api(page.request, '/social/conversations', { kind: 'group', title, inviteeIds: [], clientId: randomUUID() });
  await openGroup(page, title);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const statuses: number[] = [], active = new Set<import('node:http').ClientRequest>();
  const networkErrors: string[] = [];
  let forwarded = 0;
  const uploadPath = `**/api/social/conversations/${group.id}/attachments`;
  await page.route(uploadPath, async route => { forwarded++; try { await slowMultipart(route, gate, statuses, active); } catch { networkErrors.push('paced-upload-transport-ended'); await route.abort().catch(() => {}); } });
  try {
    await page.locator('.social-hidden-file').setInputFiles(Array.from({ length: 5 }, (_, i) => ({ name: `合法文件${i + 1}.txt`, mimeType: 'text/plain', buffer: Buffer.from('同舟附件排队验证\n'.repeat(4096)) })));
    await expect.poll(() => forwarded).toBeGreaterThanOrEqual(2);
    // Give any excess browser XHR time to reach the actual service and receive
    // its real 429 while the first two readable streams remain unfinished.
    await new Promise(resolve => setTimeout(resolve, 800));
    const held = { forwarded, statuses: [...statuses], uploadRows: await page.locator('.social-upload').allTextContents(), response429: statuses.filter(s => s === 429).length };
    await testInfo.attach('held-upload-observation', { body: JSON.stringify(held, null, 2), contentType: 'application/json' });
    await page.screenshot({ path: testInfo.outputPath('held-five-files.png'), fullPage: true });
    release();
    await expect(page.locator('.social-upload').filter({ hasText: '待发送，仅你可见' })).toHaveCount(5);
    expect(held.forwarded).toBe(2);
    expect(statuses.filter(s => s === 429)).toEqual([]);
    expect(networkErrors).toEqual([]);
    await page.locator('.social-composer').getByRole('button', { name: '发送', exact: true }).click();
    await expect(page.locator('.social-upload')).toHaveCount(0);
    const sent = (await api(page.request, `/social/conversations/${group.id}/messages`)).items;
    expect(sent).toHaveLength(1);
    expect(sent[0].attachments.map((a: any) => a.name).sort()).toEqual(Array.from({ length: 5 }, (_, i) => `合法文件${i + 1}.txt`));
    await expect(page.locator('.social-upload')).toHaveCount(0);
  } finally { release(); for (const request of active) request.destroy(); await page.unroute(uploadPath); }
});

test('群名单SSE更新移除已入群选项后，仍可邀请其余明确选中的好友', async ({ page, browser }, testInfo) => {
  test.setTimeout(60000);
  await ownerLogin(page);
  const suffix = Date.now().toString().slice(-7);
  const first = await invited(page, browser, '邀请甲' + suffix), second = await invited(page, browser, '邀请乙' + suffix), manager = await invited(page, browser, '管理员' + suffix);
  try {
    const title = '并发群邀请' + suffix;
    const group = await api(page.request, '/social/conversations', { kind: 'group', title, inviteeIds: [manager.profile.userId], clientId: randomUUID() });
    const managementInvite = (await api(manager.context.request, '/social/invitations')).find((i: any) => i.conversationId === group.id);
    await api(manager.context.request, `/social/invitations/${managementInvite.id}/accept`, {});
    await api(page.request, `/social/conversations/${group.id}/members/${manager.profile.userId}/role`, { role: 'admin' });
    const managerFriend = await api(manager.context.request, '/social/friend-requests', { targetUserId: first.profile.userId, clientId: randomUUID() });
    await api(first.context.request, `/social/friend-requests/${managerFriend.id}/accept`, {});
    await openGroup(page, title);
    await page.getByRole('button', { name: '展开会话详情' }).click();
    await page.getByRole('button', { name: '邀请好友入群', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '邀请好友入群', exact: true });
    await dialog.getByLabel(first.profile.nickname, { exact: true }).check();
    await dialog.getByLabel(second.profile.nickname, { exact: true }).check();
    const concurrent = await api(manager.context.request, `/social/conversations/${group.id}/invitations`, { targetUserId: first.profile.userId, clientId: randomUUID() });
    await api(first.context.request, `/social/invitations/${concurrent.id}/accept`, {});
    await expect(dialog.getByLabel(first.profile.nickname, { exact: true })).toHaveCount(0);
    await expect(dialog.getByLabel(second.profile.nickname, { exact: true })).toBeChecked();
    await dialog.getByRole('button', { name: '发送群聊邀请', exact: true }).click();
    await new Promise(resolve => setTimeout(resolve, 300));
    const invitations = await api(second.context.request, '/social/invitations');
    const observation = { intendedRecipientInvited: invitations.some((i: any) => i.conversationId === group.id), alerts: await page.getByRole('alert').allTextContents(), managerJoinedUserPresent: (await api(page.request, `/social/conversations/${group.id}`)).members.some((m: any) => m.userId === first.profile.userId) };
    await testInfo.attach('sse-invitation-observation', { body: JSON.stringify(observation, null, 2), contentType: 'application/json' });
    await page.screenshot({ path: testInfo.outputPath('sse-invitation-result.png'), fullPage: true });
    await expect.poll(async () => (await api(second.context.request, '/social/invitations')).some((i: any) => i.conversationId === group.id)).toBe(true);
    const acceptedInvitation = (await api(second.context.request, '/social/invitations')).find((i: any) => i.conversationId === group.id);
    await api(second.context.request, `/social/invitations/${acceptedInvitation.id}/accept`, {});
    const info = await api(page.request, `/social/conversations/${group.id}`);
    expect(info.members).toHaveLength(4);
  } finally { await first.context.close(); await second.context.close(); await manager.context.close(); }
});


test('真实流式上传进度、等待项取消和活动XHR取消后仅手动重试', async ({ page }, testInfo) => {
  test.setTimeout(60000);
  await ownerLogin(page);
  const title = '取消上传' + Date.now().toString().slice(-7);
  const group = await api(page.request, '/social/conversations', { kind: 'group', title, inviteeIds: [], clientId: randomUUID() });
  await openGroup(page, title);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: 5 * 1048576, uploadThroughput: 65536 });
  const uploadPath = `/api/social/conversations/${group.id}/attachments`;
  const requests: string[] = [], failedRequests: string[] = [];
  page.on('request', request => { if (new URL(request.url()).pathname === uploadPath) requests.push(request.method()); });
  page.on('requestfailed', request => { if (new URL(request.url()).pathname === uploadPath) failedRequests.push(request.failure()?.errorText ?? 'failed'); });
  try {
    await page.locator('.social-hidden-file').setInputFiles(Array.from({ length: 3 }, (_, i) => ({ name: `取消验证${i + 1}.txt`, mimeType: 'text/plain', buffer: Buffer.alloc(512 * 1024, 65 + i) })));
    const first = page.locator('.social-upload').filter({ hasText: '取消验证1.txt' });
    const second = page.locator('.social-upload').filter({ hasText: '取消验证2.txt' });
    const queued = page.locator('.social-upload').filter({ hasText: '取消验证3.txt' });
    await expect(queued).toContainText('等待上传');
    await expect(first).toContainText(/上传中 [1-9][0-9]*%/, { timeout: 15000 });
    await queued.getByRole('button', { name: '取消', exact: true }).click();
    await first.getByRole('button', { name: '取消', exact: true }).click();
    await expect(first).toContainText('上传已取消，可重试或移除');
    await expect(queued).toContainText('上传已取消，可重试或移除');
    await expect(second).toContainText('待发送，仅你可见', { timeout: 25000 });
    expect(requests).toHaveLength(2);
    expect(failedRequests.length).toBeGreaterThanOrEqual(1);
    const beforeRetry = { requests: requests.length, failures: failedRequests, rows: await page.locator('.social-upload').allTextContents() };
    await testInfo.attach('actual-xhr-cancellation', { body: JSON.stringify(beforeRetry, null, 2), contentType: 'application/json' });
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await first.getByRole('button', { name: '重试', exact: true }).click();
    await expect(first).toContainText('待发送，仅你可见');
    await queued.getByRole('button', { name: '移除取消验证3.txt', exact: true }).click();
    expect(requests).toHaveLength(3);
    await page.locator('.social-composer').getByRole('button', { name: '发送', exact: true }).click();
    await expect(page.locator('.social-upload')).toHaveCount(0);
    const sent = (await api(page.request, `/social/conversations/${group.id}/messages`)).items;
    expect(sent).toHaveLength(1);
    expect(sent[0].attachments.map((a: any) => a.name).sort()).toEqual(['取消验证1.txt', '取消验证2.txt']);
    // React Activity hides the social view when entering work. Its real effect
    // cleanup must stop active and not-yet-started attempts, retaining choices
    // only as explicit retry rows on return.
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: 5 * 1048576, uploadThroughput: 65536 });
    // Sending clears attachment rows before its permission/list refresh finishes.
    // Use the visible picker's readiness; direct setInputFiles bypasses its disabled state.
    await expect(page.getByRole('button', { name: '添加聊天文件', exact: true })).toBeEnabled();
    await page.locator('.social-hidden-file').setInputFiles(Array.from({ length: 3 }, (_, i) => ({ name: `暂停验证${i + 1}.txt`, mimeType: 'text/plain', buffer: Buffer.alloc(512 * 1024, 80 + i) })));
    await expect(page.locator('.social-upload').filter({ hasText: '暂停验证1.txt' })).toContainText(/上传中 [1-9][0-9]*%/, { timeout: 15000 });
    await expect(page.locator('.social-upload').filter({ hasText: '等待上传' })).toHaveCount(1);
    const personalName = (await api(page.request, '/session')).user.workspaceNames?.personal ?? '独思间';
    await page.getByRole('navigation').getByRole('button', { name: personalName, exact: true }).click();
    await expect(page.getByRole('main', { name: '消息', exact: true })).toBeHidden();
    await page.getByRole('navigation').getByRole('button', { name: '消息', exact: true }).click();
    await expect(page.getByRole('main', { name: '消息', exact: true })).toBeVisible();
    await expect(page.locator('.social-upload').filter({ hasText: '上传已暂停，请手动重试或移除' })).toHaveCount(3);
    expect(requests).toHaveLength(5);
    await expect.poll(() => failedRequests.length).toBeGreaterThanOrEqual(3);
    await new Promise(resolve => setTimeout(resolve, 400));
    expect(requests).toHaveLength(5);
    expect((await api(page.request, `/social/conversations/${group.id}/messages`)).items).toHaveLength(1);
    await testInfo.attach('activity-pause-without-automatic-retry', { body: JSON.stringify({ requests: requests.length, failures: failedRequests, rows: await page.locator('.social-upload').allTextContents(), publishedMessages: 1 }, null, 2), contentType: 'application/json' });
  } finally { await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }).catch(() => {}); await cdp.detach(); }
});


test('切换会话期间晚到的真实上传只归原会话，回去后可发送全部附件', async ({ page }, testInfo) => {
  test.setTimeout(60000);
  await ownerLogin(page);
  const suffix = Date.now().toString().slice(-7);
  const original = await api(page.request, '/social/conversations', { kind: 'group', title: '原附件会话' + suffix, inviteeIds: [], clientId: randomUUID() });
  const other = await api(page.request, '/social/conversations', { kind: 'group', title: '另一个会话' + suffix, inviteeIds: [], clientId: randomUUID() });
  await openGroup(page, original.title);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const statuses: number[] = [], active = new Set<import('node:http').ClientRequest>();
  const networkErrors: string[] = [];
  let forwarded = 0;
  const uploadPath = `**/api/social/conversations/${original.id}/attachments`;
  await page.route(uploadPath, async route => { forwarded++; try { await slowMultipart(route, gate, statuses, active); } catch { networkErrors.push('paced-upload-transport-ended'); await route.abort().catch(() => {}); } });
  try {
    await page.locator('.social-hidden-file').setInputFiles(Array.from({ length: 3 }, (_, i) => ({ name: `原会话文件${i + 1}.txt`, mimeType: 'text/plain', buffer: Buffer.alloc(65536, 70 + i) })));
    await expect.poll(() => forwarded).toBe(2);
    await expect(page.locator('.social-upload').filter({ hasText: '等待上传' })).toHaveCount(1);
    await page.locator('.social-conversation-row').filter({ hasText: other.title }).click();
    await expect(page.getByLabel('社交聊天消息')).toBeEnabled();
    await expect(page.locator('.social-upload')).toHaveCount(0);
    release();
    await expect.poll(() => statuses.length).toBe(3);
    expect(statuses).toEqual([200, 200, 200]);
    expect(networkErrors).toEqual([]);
    await expect(page.locator('.social-upload')).toHaveCount(0);
    expect((await api(page.request, `/social/conversations/${other.id}/messages`)).items).toEqual([]);
    await page.locator('.social-conversation-row').filter({ hasText: original.title }).click();
    await expect(page.locator('.social-upload').filter({ hasText: '待发送，仅你可见' })).toHaveCount(3);
    await testInfo.attach('late-original-conversation-upload', { body: JSON.stringify({ forwarded, statuses, otherConversationFiles: 0, originalRows: await page.locator('.social-upload').allTextContents() }, null, 2), contentType: 'application/json' });
    await page.locator('.social-composer').getByRole('button', { name: '发送', exact: true }).click();
    await expect(page.locator('.social-upload')).toHaveCount(0);
    const sent = (await api(page.request, `/social/conversations/${original.id}/messages`)).items;
    expect(sent).toHaveLength(1);
    expect(sent[0].attachments.map((a: any) => a.name).sort()).toEqual(['原会话文件1.txt', '原会话文件2.txt', '原会话文件3.txt']);
    expect((await api(page.request, `/social/conversations/${other.id}/messages`)).items).toEqual([]);
  } finally { release(); for (const request of active) request.destroy(); await page.unroute(uploadPath); }
});


test('群邀请部分成功且响应遗失后，手动重试只发送剩余好友并沿用原标识', async ({ page, browser }, testInfo) => {
  test.setTimeout(60000);
  await ownerLogin(page);
  const suffix = Date.now().toString().slice(-7);
  const first = await invited(page, browser, '重试甲' + suffix), second = await invited(page, browser, '重试乙' + suffix);
  const posted: { targetUserId: string; clientId: string }[] = [];
  let dropped = false;
  let processedStatus: number | undefined;
  let uploadPath = '';
  try {
    const group = await api(page.request, '/social/conversations', { kind: 'group', title: '原标识邀请' + suffix, inviteeIds: [], clientId: randomUUID() });
    await openGroup(page, group.title);
    await page.getByRole('button', { name: '展开会话详情' }).click();
    await page.getByRole('button', { name: '邀请好友入群', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '邀请好友入群', exact: true });
    await dialog.getByLabel(first.profile.nickname, { exact: true }).check();
    await dialog.getByLabel(second.profile.nickname, { exact: true }).check();
    uploadPath = `**/api/social/conversations/${group.id}/invitations`;
    await page.route(uploadPath, async route => {
      const body = route.request().postDataJSON();
      posted.push({ targetUserId: body.targetUserId, clientId: body.clientId });
      if (body.targetUserId === second.profile.userId && !dropped) {
        // The real server accepts and records this invitation. Only its browser
        // response is lost, exercising an unknown outcome rather than a mock 200.
        dropped = true;
        const response = await route.fetch();
        processedStatus = response.status();
        await route.abort('failed');
      } else await route.continue();
    });
    await dialog.getByRole('button', { name: '发送群聊邀请', exact: true }).click();
    await expect(dialog.getByLabel(first.profile.nickname, { exact: true })).not.toBeChecked();
    await expect(dialog.getByLabel(second.profile.nickname, { exact: true })).toBeChecked();
    await expect(dialog.getByRole('button', { name: '发送群聊邀请', exact: true })).toBeEnabled();
    expect(processedStatus).toBe(200);
    expect(posted).toHaveLength(2);
    const firstInvitations = (await api(first.context.request, '/social/invitations')).filter((i: any) => i.conversationId === group.id);
    const secondInvitations = (await api(second.context.request, '/social/invitations')).filter((i: any) => i.conversationId === group.id);
    expect(firstInvitations).toHaveLength(1); expect(secondInvitations).toHaveLength(1);
    await dialog.getByRole('button', { name: '发送群聊邀请', exact: true }).click();
    await expect(dialog).toBeHidden();
    expect(posted.map(item => item.targetUserId)).toEqual([first.profile.userId, second.profile.userId, second.profile.userId]);
    expect(posted[2].clientId).toBe(posted[1].clientId);
    const restoredFirst = (await api(first.context.request, '/social/invitations')).filter((i: any) => i.conversationId === group.id);
    const restoredSecond = (await api(second.context.request, '/social/invitations')).filter((i: any) => i.conversationId === group.id);
    expect(restoredFirst.map((i: any) => i.id)).toEqual(firstInvitations.map((i: any) => i.id));
    expect(restoredSecond.map((i: any) => i.id)).toEqual(secondInvitations.map((i: any) => i.id));
    await testInfo.attach('unknown-invitation-response-manual-retry', { body: JSON.stringify({ firstServerStatus: processedStatus, attempts: posted, retryIdentityUnchanged: posted[2].clientId === posted[1].clientId, pendingFirst: restoredFirst.length, pendingSecond: restoredSecond.length }, null, 2), contentType: 'application/json' });
  } finally { if (uploadPath) await page.unroute(uploadPath); await first.context.close(); await second.context.close(); }
});
