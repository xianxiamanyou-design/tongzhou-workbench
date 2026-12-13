import { test as base, expect, type Browser, type Locator, type Page } from '@playwright/test';

type GeneratedInvitation = { id: string; url: string };
type ListedInvitation = { id: string; state: string; expiresAt: string };

const test = base.extend<{ invitations: GeneratedInvitation[] }>({
  invitations: async ({ page }, use) => {
    const invitations: GeneratedInvitation[] = [];
    await use(invitations);
    await page.unrouteAll({ behavior: 'wait' });
    if (!invitations.length) return;
    const session = await (await page.request.get('/api/session')).json();
    for (const invitation of invitations) {
      const response = await page.request.post(`/api/account-invitations/${invitation.id}/revoke`, {
        headers: { 'X-Relay-CSRF': session.csrf }, data: {},
      });
      expect(response.ok()).toBe(true);
    }
  },
});

async function invitationPanel(page: Page) {
  await page.goto('/');
  if (await page.getByRole('heading', { name: '建立你的账号' }).isVisible()) {
    await page.getByLabel('一次性凭证').fill('E2E-ONLY-BOOTSTRAP-TOKEN-32-CHARS');
    await page.getByLabel('用户名').fill('小明');
    await page.getByLabel('密码').fill('ab12cd');
    await page.getByRole('button', { name: '创建账号', exact: true }).click();
  } else {
    await page.getByLabel('用户名').fill('小明');
    await page.getByLabel('密码').fill('ab12cd');
    await page.getByRole('button', { name: '登录', exact: true }).click();
  }
  await expect(page.getByRole('navigation', { name: '工作区导航' })).toBeVisible();
  await page.getByRole('navigation').getByRole('button', { name: '好友', exact: true }).click();
  await page.getByRole('button', { name: '邀请朋友建号', exact: true }).click();
  const panel = page.getByRole('dialog', { name: '邀请朋友加入同舟', exact: true });
  await expect(panel).toBeVisible();
  return panel;
}

async function generate(page: Page, panel: Locator, invitations: GeneratedInvitation[]) {
  const response = page.waitForResponse(value => value.request().method() === 'POST' && new URL(value.url()).pathname === '/api/account-invitations');
  await panel.getByRole('button', { name: '生成建号邀请', exact: true }).click();
  const result = await response;
  expect(result.ok()).toBe(true);
  const value = await result.json() as { id: string; linkPath: string };
  const invitation = { id: value.id, url: new URL(value.linkPath, page.url()).href };
  invitations.push(invitation);
  await expect(panel.locator('.social-work-copy input')).toHaveValue(invitation.url);
  await expect(panel.getByRole('button', { name: '生成建号邀请', exact: true })).toBeEnabled();
  return invitation;
}

async function invitationRow(page: Page, panel: Locator, id: string) {
  const response = await page.request.get('/api/account-invitations');
  expect(response.ok()).toBe(true);
  const pending = (await response.json() as ListedInvitation[]).filter(value => value.state === 'pending' && Date.parse(value.expiresAt) > Date.now());
  const index = pending.findIndex(value => value.id === id);
  expect(index).toBeGreaterThanOrEqual(0);
  const rows = panel.locator('.social-work-invite');
  await expect(rows).toHaveCount(pending.length);
  return rows.nth(index);
}

async function anonymousEntry(browser: Browser, invitation: GeneratedInvitation, valid: boolean) {
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await page.goto(invitation.url);
    if (valid) {
      await expect(page.getByRole('heading', { name: '受邀加入同舟', exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: '创建账号并加入同舟', exact: true })).toBeVisible();
      await expect(page.getByRole('alert')).toHaveCount(0);
    } else {
      await expect(page.getByRole('alert')).toContainText('邀请不存在、已失效或无权访问');
      await expect(page.getByRole('button', { name: '创建账号并加入同舟', exact: true })).toHaveCount(0);
    }
  } finally {
    await context.close();
  }
}

test('建号邀请：撤销当前生成记录后清除链接和复制入口，游客不能使用', async ({ page, browser, invitations }) => {
  const panel = await invitationPanel(page);
  await generate(page, panel, invitations);
  const current = await generate(page, panel, invitations);
  const row = await invitationRow(page, panel, current.id);
  const count = await panel.locator('.social-work-invite').count();
  await row.getByRole('button', { name: '撤销', exact: true }).click();
  await expect(panel.locator('.social-work-copy input')).toHaveCount(0);
  await expect(panel.getByRole('button', { name: '复制链接', exact: true })).toHaveCount(0);
  await expect(panel.locator('.social-work-invite')).toHaveCount(count - 1);
  await expect(panel.getByRole('alert')).toHaveCount(0);
  await anonymousEntry(browser, current, false);
});

test('建号邀请：撤销其他记录保留当前链接，当前游客入口仍有效', async ({ page, browser, invitations }) => {
  const panel = await invitationPanel(page);
  const older = await generate(page, panel, invitations);
  const current = await generate(page, panel, invitations);
  const row = await invitationRow(page, panel, older.id);
  const count = await panel.locator('.social-work-invite').count();
  await row.getByRole('button', { name: '撤销', exact: true }).click();
  await expect(panel.locator('.social-work-invite')).toHaveCount(count - 1);
  await expect(panel.locator('.social-work-copy input')).toHaveValue(current.url);
  await expect(panel.getByRole('button', { name: '复制链接', exact: true })).toBeVisible();
  await expect(panel.getByRole('alert')).toHaveCount(0);
  await anonymousEntry(browser, older, false);
  await anonymousEntry(browser, current, true);
});

test('建号邀请：真实撤销拒绝保留原链接和记录，明确重试成功后清除旧错误', async ({ page, browser, invitations }) => {
  const panel = await invitationPanel(page);
  const current = await generate(page, panel, invitations);
  const row = await invitationRow(page, panel, current.id);
  const count = await panel.locator('.social-work-invite').count();
  const path = new URL(`/api/account-invitations/${current.id}/revoke`, page.url()).href;
  const statuses: number[] = [];
  await page.route(path, async route => {
    const response = await route.fetch({ headers: { ...route.request().headers(), 'x-relay-csrf': 'synthetic-invalid-csrf' } });
    statuses.push(response.status());
    await route.fulfill({ response });
  });
  await row.getByRole('button', { name: '撤销', exact: true }).click();
  await expect(panel.getByRole('alert')).toHaveText('请求校验失败');
  expect(statuses).toEqual([403]);
  await expect(panel.locator('.social-work-copy input')).toHaveValue(current.url);
  await expect(panel.locator('.social-work-invite')).toHaveCount(count);
  await expect(panel.getByRole('button', { name: '生成建号邀请', exact: true })).toBeEnabled();
  await anonymousEntry(browser, current, true);
  await page.unroute(path);
  await row.getByRole('button', { name: '撤销', exact: true }).click();
  await expect(panel.locator('.social-work-copy input')).toHaveCount(0);
  await expect(panel.getByRole('alert')).toHaveCount(0);
  await expect(panel.locator('.social-work-invite')).toHaveCount(count - 1);
  await anonymousEntry(browser, current, false);
});

test('建号邀请：真实撤销成功后列表读取故障仍清除当前链接，并准确说明刷新失败', async ({ page, browser, invitations }) => {
  const panel = await invitationPanel(page);
  const current = await generate(page, panel, invitations);
  const row = await invitationRow(page, panel, current.id);
  const count = await panel.locator('.social-work-invite').count();
  const revokePath = new URL(`/api/account-invitations/${current.id}/revoke`, page.url()).href;
  const listPath = new URL('/api/account-invitations', page.url()).href;
  const statuses: number[] = [];
  let failedLists = 0;
  await page.route(revokePath, async route => {
    const response = await route.fetch();
    statuses.push(response.status());
    await route.fulfill({ response });
  });
  await page.route(listPath, async route => {
    if (route.request().method() !== 'GET') { await route.continue(); return; }
    failedLists++;
    await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: '合成故障：列表读取暂不可用' }) });
  });
  await row.getByRole('button', { name: '撤销', exact: true }).click();
  await expect(panel.getByRole('alert')).toHaveText('邀请已撤销，但列表刷新失败，请重新打开确认。');
  expect(statuses).toEqual([200]);
  expect(failedLists).toBe(1);
  await expect(panel.locator('.social-work-copy input')).toHaveCount(0);
  await expect(panel.getByRole('button', { name: '复制链接', exact: true })).toHaveCount(0);
  await expect(panel.locator('.social-work-invite')).toHaveCount(count - 1);
  await expect(panel.getByRole('button', { name: '生成建号邀请', exact: true })).toBeEnabled();
  await anonymousEntry(browser, current, false);
});
