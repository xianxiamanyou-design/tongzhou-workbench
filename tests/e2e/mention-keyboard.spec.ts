import { test, expect, type Page, type TestInfo } from '@playwright/test';

async function post(page: Page, path: string, body: unknown) {
  const session = await (await page.request.get('/api/session')).json();
  const response = await page.request.post('/api' + path, { headers: { 'x-relay-csrf': session.csrf }, data: body });
  expect(response.ok(), await response.text()).toBe(true); return response.json();
}

async function prepare(page: Page, personal: boolean) {
  await page.setViewportSize({ width: 1440, height: 900 }); await page.goto('/');
  const setup = await page.getByRole('heading', { name: '建立你的账号' }).isVisible();
  if (setup) await page.getByLabel('一次性凭证').fill('E2E-ONLY-BOOTSTRAP-TOKEN-32-CHARS');
  await page.getByLabel('用户名').fill('小明'); await page.getByLabel('密码').fill('ab12cd');
  await page.getByRole('button', { name: setup ? '创建账号' : '登录', exact: true }).click();
  await expect(page.getByRole('navigation', { name: '工作区导航' })).toBeVisible();
  expect((await (await page.request.get('/api/home')).json()).simulated).toBe(true);
  for (const [agent, name] of [['codex', '候选甲'], ['hermes', '候选乙']]) {
    await post(page, `/connections/agent-connection-${agent}/check`, {});
    await post(page, `/connections/agent-connection-${agent}/update`, { name });
  }
  await page.getByRole('button', { name: personal ? '独思间' : '星织处', exact: true }).click();
  await page.getByRole('button', { name: '新建或加入项目', exact: true }).click();
  const title = `键盘候选${personal ? '个人' : '共享'}`;
  await page.getByLabel('新项目名称').fill(title);
  await page.getByRole('button', { name: personal ? '创建个人项目' : '创建共享项目', exact: true }).click();
  await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
  const projects = await (await page.request.get('/api/projects')).json();
  const project = projects.find((item: { name: string }) => item.name === title);
  for (const agent of ['codex', 'hermes'])
    await post(page, `/connections/agent-connection-${agent}/update`, { projectIds: [project.id] });
  if (personal) {
    // Exercise a legitimate UI state: the former default is unavailable, while
    // two other checked choices remain. Only preference input is a fixture;
    // the actual component, keyboard, browser and send boundaries stay real.
    await page.route(`**/api/projects/${project.id}/personal-chat/preference`, route => route.fulfill({
      json: { projectId: project.id, connectionId: 'unavailable-former-default', model: 'simulated-a' },
    }));
  }
  await page.reload();
  return project;
}

for (const personal of [false, true]) test(`${personal ? '个人' : '共享'}聊天：双候选方向键选择、中文输入与零发送`, async ({ page }, info: TestInfo) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  const project = await prepare(page, personal);
  const input = page.getByLabel(personal ? '个人对话消息' : '普通聊天消息', { exact: true });
  const menu = page.getByRole('listbox', { name: personal ? '选择本次回答的 AI' : '选择共享项目 AI' });
  const capture = (name: string) => page.screenshot({ path: info.outputPath(`${personal ? 'personal' : 'shared'}-${name}.png`) });
  const before = (await (await page.request.get('/api/home')).json()).usage.runs;

  await input.fill('@'); await expect(menu.getByRole('option')).toHaveCount(2);
  const first = menu.getByRole('option').nth(0), second = menu.getByRole('option').nth(1);
  await expect(first).toHaveAttribute('aria-selected', 'true'); await capture('open');
  await input.press('ArrowDown'); await expect(second).toHaveAttribute('aria-selected', 'true');
  await expect(input).toHaveAttribute('aria-activedescendant', (await second.getAttribute('id'))!); await capture('second');
  await input.press('ArrowUp'); await expect(first).toHaveAttribute('aria-selected', 'true');
  await input.press('ArrowUp'); await expect(second).toHaveAttribute('aria-selected', 'true');
  await input.press('Enter'); await expect(input).toHaveValue('@候选乙 '); await expect(menu).toHaveCount(0);
  await expect(input).not.toHaveAttribute('aria-activedescendant'); await capture('chosen-without-send');

  await input.fill('@'); await input.dispatchEvent('compositionstart');
  await input.dispatchEvent('keydown', { key: 'ArrowDown', bubbles: true, isComposing: true });
  await input.dispatchEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true, isComposing: true });
  await expect(input).toHaveValue('@'); await expect(menu.getByRole('option').nth(0)).toHaveAttribute('aria-selected', 'true');
  await input.dispatchEvent('compositionend');
  await input.dispatchEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true });
  await expect(menu).toBeVisible(); await input.press('Escape');
  await expect(input).toHaveValue('@'); await expect(menu).toHaveCount(0); await capture('escape-retains-draft');

  await input.fill('@没有匹配'); await input.press('Enter'); await expect(input).toHaveValue('@没有匹配');
  await input.press('Escape'); await input.fill('原草稿');
  await page.getByRole('button', { name: personal ? '其他 AI' : 'AI', exact: true }).click();
  await expect(input).toBeFocused(); await expect(menu).toBeVisible();
  await input.press('ArrowDown'); await input.press('Enter'); await expect(input).toHaveValue('原草稿 @候选乙 ');
  await input.fill('@'); await input.press('Shift+Enter'); await expect(input).toHaveValue('@\n'); await capture('newline-retains-draft');

  expect((await (await page.request.get(`/api/projects/${project.id}/messages`)).json())).toHaveLength(0);
  expect((await (await page.request.get('/api/home')).json()).usage.runs).toBe(before);
  expect(errors).toEqual([]);
});
