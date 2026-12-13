import { test, expect, type APIRequestContext, type Browser, type Page, type TestInfo } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import sharp from 'sharp';
import { grantTestConnections } from './connection-fixture.js';

const password = 'transparency-only-password';
async function api(context: APIRequestContext, path: string, body?: unknown) {
  const session = await (await context.get('/api/session')).json();
  const response = body === undefined ? await context.get('/api' + path) : await context.post('/api' + path, { headers: { 'X-Relay-CSRF': session.csrf }, data: body });
  expect(response.ok(), await response.text()).toBe(true);
  return response.json();
}
async function login(page: Page, username = '小明', accountPassword = 'ab12cd') {
  await page.goto('/');
  const setup = await page.getByRole('heading', { name: '建立你的账号' }).isVisible();
  if (setup) await page.getByLabel('一次性凭证').fill('E2E-ONLY-BOOTSTRAP-TOKEN-32-CHARS');
  await page.getByLabel('用户名').fill(username); await page.getByLabel('密码').fill(accountPassword);
  await page.getByRole('button', { name: setup ? '创建账号' : '登录', exact: true }).click();
  await expect(page.getByRole('navigation', { name: '工作区导航' })).toBeVisible();
}
async function settings(page: Page) {
  await page.getByRole('button', { name: '外观与背景', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '背景设置', exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: '导入本地图片…', exact: true })).toBeEnabled();
  return dialog;
}
async function finishSettings(page: Page) {
  await page.getByRole('dialog', { name: '背景设置', exact: true }).getByRole('button', { name: '完成', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '背景设置', exact: true })).toHaveCount(0);
}
async function logout(page: Page) {
  await page.getByRole('button', { name: '退出', exact: true }).click();
  await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible();
}
async function transparency(page: Page, value: number) {
  await settings(page);
  await page.getByLabel('聊天面板透明度', { exact: true }).fill(String(value));
  await expect(page.locator('.background-transparency-control')).toContainText(`${value}%`);
  await finishSettings(page);
  await expect.poll(() => page.locator('html').evaluate(element => (element as HTMLElement).style.getPropertyValue('--chat-panel-opacity'))).toBe(String((100 - value) / 100));
}
async function scene(page: Page, name: string, dim?: number) {
  await settings(page);
  await page.getByRole('button', { name: '背景：' + name, exact: true }).click();
  if (dim !== undefined) await page.getByLabel('背景明暗', { exact: true }).fill(String(dim));
  await finishSettings(page);
  await expect(page.locator('html')).toHaveAttribute('data-workspace-background', 'preset');
}
async function project(page: Page) {
  const name = '透明度验证' + randomUUID().slice(0, 8);
  await page.getByRole('navigation').getByRole('button', { name: '星织处', exact: true }).click();
  await page.getByRole('button', { name: '新建或加入项目' }).click();
  await page.getByLabel('新项目名称').fill(name);
  await page.getByRole('button', { name: '创建共享项目', exact: true }).click();
  await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
  await expect(page.getByLabel('普通聊天消息', { exact: true })).toBeEnabled();
  return name;
}
function track(page: Page) {
  const errors: string[] = [], aiCalls: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    if (request.method() === 'POST' && /\/runs$|\/requests\/[^/]+\/confirm$/.test(new URL(request.url()).pathname)) aiCalls.push(request.url());
  });
  return { errors, aiCalls };
}
async function runs(page: Page) { return (await api(page.request, '/home')).usage.runs; }
async function preference(page: Page, userId: string) {
  return page.evaluate(id => JSON.parse(localStorage.getItem('relay-workspace-appearance:' + encodeURIComponent(id)) ?? 'null'), userId);
}
async function syntheticFriend(owner: Page, browser: Browser) {
  const name = '透明度好友' + randomUUID().slice(0, 6);
  const invitation = await api(owner.request, '/account-invitations', { label: name });
  const context = await browser.newContext();
  const response = await context.request.post('/api/account-invitations/accept', { data: { token: invitation.token, username: name, password } });
  expect(response.ok(), await response.text()).toBe(true);
  const profile = await api(context.request, '/social/profile');
  const request = await api(owner.request, '/social/friend-requests', { targetUserId: profile.userId, clientId: randomUUID() });
  await api(context.request, `/social/friend-requests/${request.id}/accept`, {});
  const conversation = await api(owner.request, '/social/conversations', { kind: 'direct', userId: profile.userId, clientId: randomUUID() });
  return { context, conversation, profile };
}
async function colorBlocks() {
  const width = 1440, height = 900, pixels = Buffer.alloc(width * height * 3);
  const colors = [[239, 101, 63], [43, 220, 174], [103, 132, 255], [250, 197, 69]];
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const color = colors[(y >= height / 2 ? 2 : 0) + (x >= width / 2 ? 1 : 0)];
    const offset = (y * width + x) * 3;
    pixels[offset] = color[0]; pixels[offset + 1] = color[1]; pixels[offset + 2] = color[2];
  }
  return { name: '透明度验证四色背景.png', mimeType: 'image/png', buffer: await sharp(pixels, { raw: { width, height, channels: 3 } }).png().toBuffer() };
}
// Sample an actual empty piece of the message area. Every corner must hit the
// message-list itself so text, message plates and controls cannot create the delta.
async function blankPatch(page: Page, selector: string) {
  return page.locator(selector).evaluate(element => {
    const bounds = element.getBoundingClientRect();
    for (const fy of [.85, .65, .45, .25, .1, .05, .95]) for (const fx of [.5, .25, .75, .1, .9, .03, .97, .01, .99]) {
      const x = Math.round(bounds.x + bounds.width * fx), y = Math.round(bounds.y + bounds.height * fy);
      const clear = [[0, 0], [-5, -5], [5, -5], [-5, 5], [5, 5]].every(([dx, dy]) => document.elementFromPoint(x + dx, y + dy) === element);
      if (clear) return { left: x - 4, top: y - 4, width: 9, height: 9 };
    }
    throw Error('当前消息区域没有足够的可见空白像素供截图比较：' + element.className);
  });
}
async function screenshot(page: Page, info: TestInfo, name: string) {
  return page.screenshot({ path: info.outputPath(name + '.png'), animations: 'disabled', scale: 'css' });
}
async function average(buffer: Buffer, patch: { left: number; top: number; width: number; height: number }) {
  const { data, info } = await sharp(buffer).extract(patch).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const sum = [0, 0, 0];
  for (let offset = 0; offset < data.length; offset += info.channels) for (let channel = 0; channel < 3; channel++) sum[channel] += data[offset + channel];
  return sum.map(value => value / (info.width * info.height));
}
function luminance(rgb: number[]) {
  const linear = rgb.map(channel => { const value = channel / 255; return value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4; });
  return linear[0] * .2126 + linear[1] * .7152 + linear[2] * .0722;
}
async function renderedReplyContrast(page: Page, info: TestInfo, theme: 'light' | 'dark', name: string) {
  const output = page.locator('.work-turn-ai .ai-output');
  await output.scrollIntoViewIfNeeded();
  const patch = await blankPatch(page, '.work-turn-ai');
  const bounds = (await output.boundingBox())!;
  const viewport = page.viewportSize()!;
  const textRect = { left: Math.ceil(bounds.x), top: Math.ceil(bounds.y), width: Math.min(400, Math.floor(bounds.width), viewport.width - Math.ceil(bounds.x)), height: Math.min(50, Math.floor(bounds.height), viewport.height - Math.ceil(bounds.y)) };
  expect(textRect.width).toBeGreaterThan(50); expect(textRect.height).toBeGreaterThan(10);
  const png = await screenshot(page, info, name);
  const background = await average(png, patch);
  const { data, info: imageInfo } = await sharp(png).extract(textRect).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  let foreground = [data[0], data[1], data[2]], foregroundLuminance = luminance(foreground);
  // The output crop contains only plaintext and its reading plate. Select the
  // darkest light-theme glyph or brightest dark-theme glyph from actual pixels.
  for (let offset = 0; offset < data.length; offset += imageInfo.channels) {
    const rgb = [data[offset], data[offset + 1], data[offset + 2]], value = luminance(rgb);
    if (theme === 'light' ? value < foregroundLuminance : value > foregroundLuminance) { foreground = rgb; foregroundLuminance = value; }
  }
  const backgroundLuminance = luminance(background);
  const contrast = (Math.max(foregroundLuminance, backgroundLuminance) + .05) / (Math.min(foregroundLuminance, backgroundLuminance) + .05);
  expect(contrast, `${name} screenshot glyph/background contrast`).toBeGreaterThanOrEqual(4.5);
  if (theme === 'light') expect(Math.min(...background)).toBeGreaterThan(235);
  else expect(Math.max(...background)).toBeLessThan(60);
  return { theme, backgroundPatch: patch, textRect, background, foreground, contrast };
}

test('旧偏好保留星河与明暗，键盘和390px可用；恢复默认不动草稿或AI运行', async ({ page }, testInfo) => {
  test.setTimeout(60000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const observed = track(page);
  await login(page); await project(page);
  const beforeRuns = await runs(page);
  const userId = (await api(page.request, '/session')).user.id;
  await page.evaluate(id => localStorage.setItem('relay-workspace-appearance:' + encodeURIComponent(id), JSON.stringify({ mode: 'preset', preset: 'stars', dim: 31 })), userId);
  await page.reload();
  await expect(page.locator('.workspace-background-art')).toHaveClass(/background-scene-stars/);
  await settings(page);
  await expect(page.getByLabel('背景明暗', { exact: true })).toHaveValue('31');
  const slider = page.getByLabel('聊天面板透明度', { exact: true });
  await expect(slider).toHaveValue('55');
  await expect(slider).toBeEnabled();
  await expect(page.locator('#background-chat-transparency-help')).toContainText('透明度越高，背景越明显；消息和输入框仍保持清楚。');
  await finishSettings(page);
  for (const theme of ['light', 'dark']) {
    await page.getByLabel('界面主题', { exact: true }).selectOption(theme);
    await screenshot(page, testInfo, `legacy-stars-project-${theme}-55`);
  }
  await settings(page);
  await slider.focus(); await page.keyboard.press('Home'); await expect(slider).toHaveValue('0');
  await page.keyboard.press('ArrowRight'); await expect(slider).toHaveValue('1');
  await page.keyboard.press('End'); await expect(slider).toHaveValue('80');
  await page.keyboard.press('ArrowLeft'); await expect(slider).toHaveValue('79');
  await finishSettings(page);
  expect(await preference(page, userId)).toMatchObject({ mode: 'preset', preset: 'stars', dim: 31, chatTransparency: 79 });
  await page.getByLabel('普通聊天消息', { exact: true }).fill('透明度调整保留普通聊天草稿');
  await page.getByRole('button', { name: 'AI 工作', exact: true }).click();
  await page.getByLabel('AI 工作消息', { exact: true }).fill('透明度调整保留AI草稿');
  if (await page.getByRole('button', { name: '收起工作栏', exact: true }).isVisible()) await page.getByRole('button', { name: '收起工作栏', exact: true }).click();
  if (await page.getByRole('button', { name: '收起侧边栏', exact: true }).isVisible()) await page.getByRole('button', { name: '收起侧边栏', exact: true }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByLabel('AI 工作消息', { exact: true })).toBeInViewport();
  const dialog = await settings(page);
  await slider.scrollIntoViewIfNeeded();
  await expect(slider).toBeInViewport();
  await expect(dialog).toBeInViewport();
  const bounds = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, view: innerWidth }));
  expect(bounds.scroll).toBeLessThanOrEqual(bounds.view);
  await screenshot(page, testInfo, 'mobile-settings-dark');
  await finishSettings(page);
  await screenshot(page, testInfo, 'mobile-stars-ai-dark');
  await page.getByLabel('界面主题', { exact: true }).selectOption('light');
  await screenshot(page, testInfo, 'mobile-stars-ai-light');
  await settings(page);
  await page.getByRole('button', { name: '恢复默认背景', exact: true }).click();
  await expect(slider).toHaveValue('55'); await expect(slider).toBeDisabled();
  await expect(page.locator('#background-chat-transparency-help')).toContainText('请先选择场景或导入图片');
  await expect(page.locator('html')).not.toHaveAttribute('data-workspace-background');
  expect(await page.locator('html').evaluate(element => (element as HTMLElement).style.getPropertyValue('--chat-panel-opacity'))).toBe('');
  await finishSettings(page);
  await expect(page.getByLabel('AI 工作消息', { exact: true })).toHaveValue('透明度调整保留AI草稿');
  await page.getByRole('button', { name: '普通聊天', exact: true }).click();
  await expect(page.getByLabel('普通聊天消息', { exact: true })).toHaveValue('透明度调整保留普通聊天草稿');
  expect(await runs(page)).toBe(beforeRuns); expect(observed.aiCalls).toEqual([]); expect(observed.errors).toEqual([]);
});

test('私聊、项目聊天与AI工作在浅深主题下真实显示图片和星点，0到80改变空白像素', async ({ page, browser }, testInfo) => {
  test.setTimeout(120000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const observed = track(page);
  await login(page); await project(page);
  const beforeRuns = await runs(page), friend = await syntheticFriend(page, browser);
  const comparisons: unknown[] = [];
  try {
    await page.getByLabel('普通聊天消息', { exact: true }).fill('这是可读的普通项目消息，零模型调用。');
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    await expect(page.locator('.message-list')).toContainText('这是可读的普通项目消息，零模型调用。');
    await api(page.request, `/social/conversations/${friend.conversation.id}/messages`, { text: '这是可读的好友私聊消息。', attachmentIds: [], clientId: randomUUID() });
    const file = await colorBlocks();
    await writeFile(testInfo.outputPath('actual-four-color-background.png'), file.buffer);
    await settings(page);
    await page.getByLabel('导入背景图片', { exact: true }).setInputFiles(file);
    await expect(page.locator('.background-file-name')).toContainText(file.name);
    await expect(page.locator('html')).toHaveAttribute('data-workspace-background', 'image');
    await expect(page.getByRole('button', { name: '导入本地图片…', exact: true })).toBeEnabled();
    await page.getByLabel('背景明暗', { exact: true }).fill('0');
    await finishSettings(page);
    const panes = [
      { name: 'private-chat', selector: '.social-message-feed', open: async () => {
        await page.getByRole('navigation').getByRole('button', { name: '消息', exact: true }).click();
        await page.locator('.social-conversation-row').filter({ hasText: friend.profile.nickname }).click();
        await expect(page.getByLabel('社交聊天消息', { exact: true })).toBeEnabled();
        await page.getByLabel('社交聊天消息', { exact: true }).fill('保留私聊草稿');
      } },
      { name: 'project-chat', selector: '.message-list', open: async () => {
        await page.getByRole('navigation').getByRole('button', { name: '星织处', exact: true }).click();
        await page.getByRole('button', { name: '普通聊天', exact: true }).click();
        await expect(page.getByLabel('普通聊天消息', { exact: true })).toBeVisible();
        await page.getByLabel('普通聊天消息', { exact: true }).fill('保留项目草稿');
      } },
      { name: 'ai-work', selector: '.ai-work-messages', open: async () => {
        await page.getByRole('navigation').getByRole('button', { name: '星织处', exact: true }).click();
        await page.getByRole('button', { name: 'AI 工作', exact: true }).click();
        await expect(page.getByLabel('AI 工作消息', { exact: true })).toBeVisible();
        await page.getByLabel('AI 工作消息', { exact: true }).fill('保留AI草稿，尚未发送');
      } },
    ];
    for (const pane of panes) for (const theme of ['light', 'dark']) {
      await pane.open();
      await page.getByLabel('界面主题', { exact: true }).selectOption(theme);
      await settings(page); await page.getByRole('button', { name: '背景：我的图片', exact: true }).click(); await finishSettings(page);
      await transparency(page, 0);
      const patch = await blankPatch(page, pane.selector);
      const opaque = await screenshot(page, testInfo, `${pane.name}-${theme}-image-0`);
      await transparency(page, 80);
      const transparent = await screenshot(page, testInfo, `${pane.name}-${theme}-image-80`);
      const before = await average(opaque, patch), after = await average(transparent, patch);
      const meanRgbDelta = before.reduce((sum, value, index) => sum + Math.abs(value - after[index]), 0) / 3;
      expect(meanRgbDelta, `${pane.name}/${theme} actual screenshot pixel delta`).toBeGreaterThan(25);
      comparisons.push({ pane: pane.name, theme, patch, opaque: before, transparent: after, meanRgbDelta });
      await scene(page, '深空星河', 0);
      await screenshot(page, testInfo, `${pane.name}-${theme}-stars-80`);
      const panel = page.locator(pane.name === 'private-chat' ? '.social-chat-pane' : pane.name === 'project-chat' ? '.conversation-panel' : '.ai-work-conversation');
      // The current glass design has a configurable 4px default, rather than
      // the old fixed no-blur surface. Verify both real settings still apply.
      await expect.poll(() => panel.evaluate(element => getComputedStyle(element).backdropFilter)).toBe('blur(4px)');
      await settings(page);await page.getByLabel('聊天面板模糊', { exact: true }).fill('0');await finishSettings(page);
      await expect.poll(() => panel.evaluate(element => getComputedStyle(element).backdropFilter)).toBe('blur(0px)');
      await settings(page);await page.getByLabel('聊天面板模糊', { exact: true }).fill('4');await finishSettings(page);
    }
    await panes[0].open(); await expect(page.getByLabel('社交聊天消息', { exact: true })).toHaveValue('保留私聊草稿');
    await panes[1].open(); await expect(page.getByLabel('普通聊天消息', { exact: true })).toHaveValue('保留项目草稿');
    await panes[2].open(); await expect(page.getByLabel('AI 工作消息', { exact: true })).toHaveValue('保留AI草稿，尚未发送');
    await writeFile(testInfo.outputPath('actual-chat-pixel-comparisons.json'), JSON.stringify({ comparisons, aiCalls: observed.aiCalls, runsBefore: beforeRuns, runsAfter: await runs(page) }, null, 2));
    expect(await runs(page)).toBe(beforeRuns); expect(observed.aiCalls).toEqual([]); expect(observed.errors).toEqual([]);
  } finally { await friend.context.close(); }
});

test('同账号刷新、重登及真实storage事件同步透明度，切换账号不串设置', async ({ page, context }, testInfo) => {
  test.setTimeout(90000);
  const observed = track(page);
  await login(page); await project(page);
  const beforeRuns = await runs(page), ownerId = (await api(page.request, '/session')).user.id;
  await scene(page, '远山晨雾', 37); await transparency(page, 80);
  await page.reload(); await settings(page);
  await expect(page.getByLabel('聊天面板透明度', { exact: true })).toHaveValue('80');
  await expect(page.getByLabel('背景明暗', { exact: true })).toHaveValue('37');
  await finishSettings(page);
  const peer = await context.newPage();
  try {
    await peer.goto('/'); await settings(peer);
    await peer.evaluate(() => {
      (window as any).__appearanceStorageEvents = [];
      addEventListener('storage', event => { if (event.key?.startsWith('relay-workspace-appearance:')) (window as any).__appearanceStorageEvents.push(event.key); });
    });
    await transparency(page, 62);
    await expect(peer.getByLabel('聊天面板透明度', { exact: true })).toHaveValue('62');
    await expect.poll(() => peer.locator('html').evaluate(element => (element as HTMLElement).style.getPropertyValue('--chat-panel-opacity'))).toBe('0.38');
    const events = await peer.evaluate(() => (window as any).__appearanceStorageEvents as string[]);
    expect(events).toContain('relay-workspace-appearance:' + encodeURIComponent(ownerId));
    await writeFile(testInfo.outputPath('same-account-storage-events.json'), JSON.stringify({ events, chatTransparency: 62, opacity: .38 }, null, 2));
    await peer.getByLabel('聊天面板透明度', { exact: true }).fill('24');
    await expect.poll(() => preference(page, ownerId)).toMatchObject({ chatTransparency: 24, dim: 37, preset: 'mist' });
    await expect.poll(() => page.locator('html').evaluate(element => (element as HTMLElement).style.getPropertyValue('--chat-panel-opacity'))).toBe('0.76');
  } finally { await peer.close(); }
  const invitation = await api(page.request, '/account-invitations', { label: '透明度账号隔离' });
  const ownerPreference = await preference(page, ownerId);
  await logout(page);
  await expect(page.locator('html')).not.toHaveAttribute('data-workspace-background');
  expect(await page.locator('html').evaluate(element => (element as HTMLElement).style.getPropertyValue('--chat-panel-opacity'))).toBe('');
  await login(page); await settings(page);
  await expect(page.getByLabel('聊天面板透明度', { exact: true })).toHaveValue('24');
  await expect(page.getByRole('button', { name: '背景：远山晨雾', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await finishSettings(page); await logout(page);
  await page.goto(invitation.linkPath);
  await expect(page.getByRole('heading', { name: '受邀加入同舟', exact: true })).toBeVisible();
  const username = '透明度隔离' + randomUUID().slice(0, 6);
  await page.getByLabel('用户名').fill(username); await page.getByLabel('密码').fill(password);
  await page.getByRole('button', { name: '创建账号并加入同舟', exact: true }).click();
  await expect(page.getByRole('navigation', { name: '工作区导航' })).toBeVisible();
  const secondId = (await api(page.request, '/session')).user.id;
  await settings(page);
  await expect(page.getByLabel('聊天面板透明度', { exact: true })).toHaveValue('55');
  await expect(page.getByLabel('聊天面板透明度', { exact: true })).toBeDisabled();
  await expect(page.locator('html')).not.toHaveAttribute('data-workspace-background');
  expect(await page.locator('html').evaluate(element => (element as HTMLElement).style.getPropertyValue('--chat-panel-opacity'))).toBe('');
  await finishSettings(page); await scene(page, '深空星河', 5); await transparency(page, 17);
  expect(await preference(page, ownerId)).toEqual(ownerPreference);
  expect(await preference(page, secondId)).toMatchObject({ preset: 'stars', dim: 5, chatTransparency: 17 });
  await logout(page); await login(page);
  await settings(page);
  await expect(page.getByLabel('聊天面板透明度', { exact: true })).toHaveValue('24');
  await expect(page.getByLabel('背景明暗', { exact: true })).toHaveValue('37');
  await finishSettings(page);
  expect(await runs(page)).toBe(beforeRuns); expect(observed.aiCalls).toEqual([]); expect(observed.errors).toEqual([]);
});

test('模拟AI回复在80%透明度仍有独立阅读底色，浅色星空与深色四彩图正文实际对比合格', async ({ page }, testInfo) => {
  test.setTimeout(90000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const observed = track(page);
  await login(page);
  const projectName = await project(page);
  // Fail before preparing execution if the isolated service is not simulated.
  await expect(page.locator('.simulation').filter({ hasText: '模拟测试模式' })).toBeVisible();
  await grantTestConnections(page, projectName);
  const checked = await api(page.request, '/connections/agent-connection-codex/check', {});
  expect(checked.modelSource).toContain('模拟连接器'); expect(checked.realTaskVerified).toBe(false);
  const selectedProject = (await api(page.request, '/projects')).find((item: any) => item.name === projectName);
  const conversation = await api(page.request, `/projects/${selectedProject.id}/work-conversations`, { clientId: randomUUID(), title: '模拟AI正文可读性验证', kind: 'document' });
  const beforeFixtureRuns = await runs(page);
  const turn = await api(page.request, `/work-conversations/${conversation.id}/turns`, { clientId: randomUUID(), text: '仅在模拟测试中生成一段正文，用于检验背景和文字的阅读对比。', mode: 'execute', selection: { connectionId: 'agent-connection-codex', model: 'simulated-a' } });
  expect(await runs(page)).toBe(beforeFixtureRuns);
  await api(page.request, `/requests/${turn.requestId}/confirm`, {});
  await expect.poll(async () => (await api(page.request, `/tasks/${conversation.taskId}`)).versions.length).toBe(1);
  const simulated = await api(page.request, `/tasks/${conversation.taskId}`);
  expect(simulated.runs).toHaveLength(1); expect(simulated.runs[0].simulated).toBe(true);
  const afterFixtureRuns = await runs(page);
  expect(afterFixtureRuns).toBe(beforeFixtureRuns + 1);
  await page.reload();
  await page.getByRole('navigation', { name: '项目会话列表', exact: true }).getByRole('button', { name: conversation.title, exact: true }).click();
  await expect(page.locator('.work-turn-ai')).toContainText('模拟');
  await expect(page.locator('.work-turn-ai .ai-output')).not.toContainText('尚未生成回答');
  await page.getByLabel('AI 工作消息', { exact: true }).fill('正文阅读检查保留这份未发送的AI草稿');
  await scene(page, '深空星河', 0); await transparency(page, 80);
  await page.getByLabel('界面主题', { exact: true }).selectOption('light');
  const contrast = [await renderedReplyContrast(page, testInfo, 'light', 'simulated-ai-reply-light-stars-80')];
  await settings(page);
  const file = await colorBlocks();
  await page.getByLabel('导入背景图片', { exact: true }).setInputFiles(file);
  await expect(page.locator('.background-file-name')).toContainText(file.name);
  await expect(page.getByRole('button', { name: '导入本地图片…', exact: true })).toBeEnabled();
  await finishSettings(page);
  await page.getByLabel('界面主题', { exact: true }).selectOption('dark');
  contrast.push(await renderedReplyContrast(page, testInfo, 'dark', 'simulated-ai-reply-dark-four-colors-80'));
  await expect(page.getByLabel('AI 工作消息', { exact: true })).toHaveValue('正文阅读检查保留这份未发送的AI草稿');
  await writeFile(testInfo.outputPath('actual-ai-reply-contrast.json'), JSON.stringify({ simulated: true, source: 'isolated RELAY_TEST_MODE connector', contrast, beforeFixtureRuns, afterFixtureRuns, afterAppearanceRuns: await runs(page) }, null, 2));
  expect(await runs(page)).toBe(afterFixtureRuns); expect(observed.aiCalls).toEqual([]); expect(observed.errors).toEqual([]);
});

test('五个真实摄影背景从本站解码，首屏可选并刷新保留，不访问外部图片服务', async ({ page }, testInfo) => {
  test.setTimeout(60000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const observed = track(page), external: string[] = [], photoResponses: { path: string; status: number }[] = [];
  page.on('request', request => { if (!request.url().startsWith('http://127.0.0.1:4318/')) external.push(request.url()); });
  page.on('response', response => { const path = new URL(response.url()).pathname; if (path.startsWith('/backgrounds/photo-')) photoResponses.push({ path, status: response.status() }); });
  await login(page); await project(page);
  const beforeRuns = await runs(page), userId = (await api(page.request, '/session')).user.id;
  await page.getByLabel('普通聊天消息', { exact: true }).fill('选择真实摄影时保留普通聊天草稿');
  await settings(page);
  const previews = page.locator('.background-photo-option img');
  await expect(previews).toHaveCount(5);
  await expect.poll(() => previews.evaluateAll(images => images.every(image => (image as HTMLImageElement).complete && (image as HTMLImageElement).naturalWidth > 0))).toBe(true);
  const decoded = await previews.evaluateAll(async images => Promise.all(images.map(async node => {
    const image = node as HTMLImageElement;
    await image.decode();
    return { src: new URL(image.currentSrc).pathname, width: image.naturalWidth, height: image.naturalHeight };
  })));
  expect(decoded.map(image => image.src).sort()).toEqual(['/backgrounds/photo-stars.webp', '/backgrounds/photo-aurora.webp', '/backgrounds/photo-lake.webp', '/backgrounds/photo-forest.webp', '/backgrounds/photo-coast.webp'].sort());
  for (const name of ['银河之夜', '北境极光', '翡翠山湖', '晨光森林', '晴日海岸']) await expect(page.getByRole('button', { name: '背景：' + name, exact: true })).toBeVisible();
  await screenshot(page, testInfo, 'photography-first-settings');
  await page.getByRole('button', { name: '背景：晴日海岸', exact: true }).click();
  await page.getByLabel('聊天面板透明度', { exact: true }).fill('65');
  await finishSettings(page);
  const background = page.locator('.workspace-background-photo');
  await expect(background).toHaveAttribute('src', '/backgrounds/photo-coast.webp');
  await expect.poll(() => background.evaluate(image => (image as HTMLImageElement).complete && (image as HTMLImageElement).naturalWidth > 0)).toBe(true);
  await background.evaluate(image => (image as HTMLImageElement).decode());
  await expect(page.getByLabel('普通聊天消息', { exact: true })).toHaveValue('选择真实摄影时保留普通聊天草稿');
  expect(await preference(page, userId)).toMatchObject({ mode: 'preset', preset: 'photo-coast', chatTransparency: 65 });
  await screenshot(page, testInfo, 'photography-coast-project');
  await page.reload();
  await expect(background).toHaveAttribute('src', '/backgrounds/photo-coast.webp');
  await background.evaluate(image => (image as HTMLImageElement).decode());
  await settings(page);
  await expect(page.getByRole('button', { name: '背景：晴日海岸', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByLabel('聊天面板透明度', { exact: true })).toHaveValue('65');
  await finishSettings(page);
  expect(external).toEqual([]); expect(observed.aiCalls).toEqual([]); expect(observed.errors).toEqual([]); expect(await runs(page)).toBe(beforeRuns);
  expect([...new Set(photoResponses.map(response => response.path))].sort()).toEqual(decoded.map(image => image.src).sort());
  expect(photoResponses.every(response => response.status >= 200 && response.status < 400)).toBe(true);
  await writeFile(testInfo.outputPath('local-photography-loads.json'), JSON.stringify({ decoded, photoResponses, externalRequests: external, chatTransparency: 65, runsBefore: beforeRuns, runsAfter: await runs(page) }, null, 2));
});
