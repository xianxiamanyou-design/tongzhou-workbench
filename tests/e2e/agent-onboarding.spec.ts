import { test, expect, type Page } from '@playwright/test';
import { readFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import {realpathSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import { randomUUID } from 'node:crypto';
import { DeviceClient } from '../../apps/worker/src/device-client.js';
import type { ConnectionOnboardingView, DeviceConnectTicket } from '../../packages/contracts/src/connection-onboarding.js';
import {runNativeDeviceConnect} from '../../scripts/device-connect-native.js';

async function login(page: Page, path = '/') {
  await page.goto(path);
  await expect(page.getByLabel('用户名')).toBeVisible();
  const setup = await page.getByRole('heading', { name: '建立你的账号' }).isVisible();
  if (setup) await page.getByLabel('一次性凭证').fill('E2E-ONLY-BOOTSTRAP-TOKEN-32-CHARS');
  await page.getByLabel('用户名').fill('小明'); await page.getByLabel('密码').fill('ab12cd');
  await page.getByRole('button', { name: setup ? '创建账号' : '登录', exact: true }).click();
  await expect(page.getByRole('navigation', { name: '工作区导航' })).toBeVisible();
}
async function readTicket(page: Page) {
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: '下载接入票 JSON', exact: true }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe('tongzhou-connect.json');
  return JSON.parse(await readFile((await file.path())!, 'utf8')) as DeviceConnectTicket;
}

test('云端接入提示与Skill使用服务来源和所选设备系统，不把Linux服务或浏览器地址当成本机安装（页面合成）', async ({page, context}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.route('**/api/connection-onboarding', async route => {
    const current = await (await route.fetch()).json() as ConnectionOnboardingView;
    await route.fulfill({json: {...current, platform: 'linux', arch: 'x64', serviceMode: 'friends',
      serviceOrigin: 'https://shared.example.com', nativeHostAvailable: false, modelApiAvailable: false,
      preparedDeviceConnectAvailable: false}});
  });
  await login(page, '/#connections/add');
  const onboarding=page.getByRole('region', {name: '添加连接', exact: true});
  await expect(onboarding).toContainText('服务运行环境：Linux');
  await onboarding.getByText('接入超时、断网或登记失败', {exact: true}).click();
  const failureHelp=onboarding.getByText('接入超时、断网或登记失败', {exact: true}).locator('..');
  await expect(failureHelp.locator(':scope > p').first()).toContainText('原接入设备的同舟准备窗口');
  await expect(failureHelp.locator(':scope > p').first()).toContainText('受控 connect-status');
  await expect(failureHelp.locator(':scope > p').first()).toContainText('不自动重试');
  await expect(failureHelp.locator(':scope > p').first()).not.toContainText('npm');
  await failureHelp.getByText('仅旧源码安装：状态检查命令', {exact: true}).click();
  await expect(failureHelp.locator('code').first()).toHaveText('npm.cmd run device -- connect-status');
  await onboarding.getByRole('button', {name: '复制给 Agent 的接入提示词', exact: true}).click();
  const windowsPrompt=await page.evaluate(() => navigator.clipboard.readText());
  expect(windowsPrompt).toContain('codex 登记到同舟平台 https://shared.example.com');
  expect(windowsPrompt).toContain('GetFolderPath("LocalApplicationData")');
  expect(windowsPrompt).not.toContain('http://127.0.0.1:4318');
  await onboarding.getByRole('combobox', {name: 'Agent 所在电脑', exact: true}).selectOption('darwin');
  await expect(failureHelp.locator('code').first()).toHaveText('npm run device -- connect-status');
  await expect(onboarding.getByRole('group', {name: '选择本机 Agent'}).getByRole('button')).toHaveCount(4);
  const downloaded=page.waitForEvent('download');
  await onboarding.getByRole('button', {name: '下载 SKILL.md', exact: true}).click();
  const skill=await readFile((await (await downloaded).path())!, 'utf8');
  expect(skill).toContain('~/Library/Application Support/Tongzhou/workbench');
  expect(skill).toContain('https://shared.example.com');expect(skill).not.toContain('GetFolderPath');
  expect(skill).toContain('网页已确认配对');expect(skill).toContain('不重复 join');
  expect(await onboarding.getByRole('button', {name: '下载接入票 JSON', exact: true}).count()).toBe(0);
});

test('准备窗口接入：网页下载→固定入口登记→人工设备码确认→刷新连接，零模型（本Mac合成）', async ({page, context}, testInfo) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.route('**/api/connection-onboarding', async route => {
    const current = await (await route.fetch()).json() as ConnectionOnboardingView;
    await route.fulfill({json: {...current, preparedDeviceConnectAvailable: true}});
  });
  const root = realpathSync(await mkdtemp(join(realpathSync(tmpdir()), 'tongzhou-window-onboarding-'))), storage = join(root, 'executor');
  let deviceId: string | undefined;
  try {
    await login(page, '/#connections/add');
    const runs = (await (await page.request.get('/api/home')).json()).usage.runs;
    const onboarding = page.getByRole('region', {name: '添加连接', exact: true});
    await expect(onboarding.getByRole('heading', {name: /在准备窗口登记/})).toBeVisible();
    await expect(onboarding).toContainText('无需查找安装目录');
    await page.screenshot({path: testInfo.outputPath('prepared-onboarding-desktop.png'), fullPage: true});
    await page.setViewportSize({width: 390, height: 844});
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const nav = page.getByRole('navigation', {name: '工作区导航', exact: true});
    const readingScroll = await page.evaluate(() => scrollY);
    await nav.locator('button:enabled, select').first().focus();
    const reached = [];
    for (let step = 0; step < 16; step++) {
      const current = await nav.evaluate(element => {
        const focused = document.activeElement;
        if (!(focused instanceof HTMLElement) || !element.contains(focused)) return null;
        const rect = focused.getBoundingClientRect();
        return {name: focused.textContent?.trim(), focused: true, left: rect.left, right: rect.right,
          documentWidth: document.documentElement.scrollWidth, viewport: innerWidth, readingScroll: scrollY,
          navWidth: element.clientWidth, navScrollWidth: element.scrollWidth, navScrollLeft: element.scrollLeft,
          overflowX: getComputedStyle(element).overflowX};
      });
      if (current?.name === '我的 AI' || current?.name === '退出') {
        reached.push(current);
        if (current.name === '退出') break;
      }
      await page.keyboard.press('Tab');
    }
    expect(reached.map(item => item.name)).toEqual(['我的 AI', '退出']);
    expect(await page.evaluate(() => scrollY)).toBe(readingScroll);
    await writeFile(testInfo.outputPath('prepared-narrow-navigation.json'), JSON.stringify(reached, null, 2));
    await page.screenshot({path: testInfo.outputPath('prepared-onboarding-mobile-navigation.png')});
    for (const current of reached) {expect(current.left).toBeGreaterThanOrEqual(0); expect(current.right).toBeLessThanOrEqual(390);}
    await nav.evaluate(element => {element.scrollLeft = 0;});
    await onboarding.getByRole('heading', {name: /在准备窗口登记/}).scrollIntoViewIfNeeded();
    await page.screenshot({path: testInfo.outputPath('prepared-onboarding-mobile.png')});
    await page.setViewportSize({width: 1280, height: 720});
    await onboarding.getByLabel('连接昵称', {exact: true}).fill('准备窗口合成连接');
    await onboarding.getByRole('button', {name: '复制给 Agent 的接入提示词', exact: true}).click();
    const preparedPrompt=await page.evaluate(() => navigator.clipboard.readText());
    expect(preparedPrompt).not.toMatch(/npm(?:\.cmd)?(?:\s+--silent)?\s+run/);
    expect(preparedPrompt).toContain('current.json');expect(preparedPrompt).toContain('connect-status --root');
    expect(preparedPrompt).toContain('网页已确认配对');
    await onboarding.getByText('Agent 可以自动完成什么', {exact: true}).click();
    await expect(onboarding).toContainText('不自动重复配对');
    await onboarding.getByRole('button', {name: '生成 5 分钟接入票', exact: true}).click();
    const downloaded = page.waitForEvent('download');
    await onboarding.getByRole('button', {name: '下载接入票 JSON', exact: true}).click();
    const ticketPath = realpathSync((await (await downloaded).path())!);
    const joined = await runNativeDeviceConnect('connect-join', storage, ticketPath);
    expect(joined.stage).toBe('awaiting_confirmation'); expect(joined.confirmationCode).toMatch(/^[A-F0-9]{8}$/);
    expect(await runNativeDeviceConnect('connect-status', storage)).toMatchObject({stage: 'awaiting_confirmation', confirmationCode: joined.confirmationCode});
    const identity = JSON.parse(await readFile(join(storage, 'executor-device/device-identity.json'), 'utf8'));
    deviceId = identity.deviceId;
    expect(await runNativeDeviceConnect('connect-finish', storage)).toMatchObject({stage: 'unverified', diagnosticCode: 'TZ_CONNECT_FINISH'});
    const devices = onboarding.getByRole('region', {name: '我的设备', exact: true});
    await devices.getByRole('button', {name: '刷新设备状态', exact: true}).click();
    const row = devices.locator('.device-row').filter({hasText: '准备窗口合成连接'});
    await row.getByLabel('输入设备端显示的8位设备码').fill(joined.confirmationCode!);
    await row.getByRole('button', {name: '确认是我的设备', exact: true}).click();
    await expect(onboarding.getByRole('status').first()).toContainText('网页确认后完成登记');
    expect(await runNativeDeviceConnect('connect-status', storage)).toMatchObject({stage: 'confirmed'});
    expect(await runNativeDeviceConnect('connect-finish', storage)).toMatchObject({stage: 'registered'});
    await onboarding.getByRole('button', {name: '登记后刷新我的连接', exact: true}).click();
    await expect(page.locator('.connection-row').filter({hasText: '准备窗口合成连接'})).toContainText('未选择模型');
    expect((await (await page.request.get('/api/home')).json()).usage.runs).toBe(runs);
  } finally {
    if (deviceId) {const session = await (await page.request.get('/api/session')).json(); await page.request.post(`/api/devices/${deviceId}/revoke`, {headers: {'x-relay-csrf': session.csrf}, data: {}});}
    await rm(root, {recursive: true, force: true});
  }
});

test('添加Agent：默认入口、无凭据交接、下载、人工8位码核对与待检查登记（同一Mac合成，不是Windows真机验收）', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await login(page);
  const runs = (await (await page.request.get('/api/home')).json()).usage.runs;
  await page.getByRole('navigation', { name: '工作区导航' }).getByRole('button', { name: '我的 AI', exact: true }).click();
  const onboarding = page.getByRole('region', { name: '添加连接', exact: true });
  await expect(onboarding).toBeVisible();
  await expect(page).toHaveURL(/#connections\/add$/);
  await expect(page.getByRole('navigation', { name: '我的 AI 连接' }).getByRole('button', { name: '添加连接', exact: true })).toBeVisible();
  await expect(onboarding.getByRole('group', { name: '选择本机 Agent' }).getByRole('button')).toHaveCount(4);
  await onboarding.getByLabel('连接昵称', { exact: true }).fill('页面接入的入口');
  await onboarding.getByRole('button', { name: '复制给 Agent 的接入提示词', exact: true }).click();
  const prompt = await page.evaluate(() => navigator.clipboard.readText());
  expect(prompt).toContain('join --ticket'); expect(prompt).toContain('connect-finish'); expect(prompt).toContain('停止');
  const skillDownload = page.waitForEvent('download');
  await onboarding.getByRole('button', { name: '下载 SKILL.md', exact: true }).click();
  const skill=await skillDownload;
  expect(skill.suggestedFilename()).toBe('SKILL.md');
  const skillText=await readFile((await skill.path())!, 'utf8');
  expect(skillText).toContain('codex 登记到同舟平台');
  expect(skillText).toContain('current.json');expect(skillText).toContain('先做安装定位与状态检查');
  await onboarding.getByRole('button', { name: '生成 5 分钟接入票', exact: true }).click();
  const ticket = await readTicket(page);
  expect(ticket.agent).toBe('codex'); expect(ticket.name).toBe('页面接入的入口');
  expect(Date.parse(ticket.expiresAt) - Date.now()).toBeLessThanOrEqual(300000);
  expect(prompt).not.toContain(ticket.pairingToken);
  expect(await onboarding.innerText()).not.toContain(ticket.pairingToken);
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(ticket.pairingToken);
  expect(page.url()).not.toContain(ticket.pairingToken);
  await onboarding.getByRole('button', { name: '复制连接链接', exact: true }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`${ticket.serviceOrigin}/#connections/add`);
  const client = new DeviceClient(ticket.serviceOrigin);
  const claimed = await client.claim(ticket.pairingToken, { name: ticket.name, platform: 'darwin', arch: 'arm64', clientVersion: '0.1.0', protocolVersion: 1 });
  await expect(client.heartbeat()).rejects.toThrow('401');
  const devices = onboarding.getByRole('region', { name: '我的设备', exact: true });
  await devices.getByRole('button', { name: '刷新设备状态', exact: true }).click();
  const row = devices.locator('.device-row').filter({ hasText: ticket.name });
  await row.getByLabel('输入设备端显示的8位设备码').fill(claimed.confirmationCode);
  await row.getByRole('button', { name: '确认是我的设备', exact: true }).click();
  await expect(devices.getByRole('status')).toContainText('尚未授予任务执行权');
  expect((await client.identity()).executionAuthorized).toBe(false);
  await expect(onboarding.getByRole('button', { name: '下载接入票 JSON' })).toHaveCount(0);
  const registered = await client.registerConnection({ localConnectionId: randomUUID(), agent: ticket.agent, name: ticket.name });
  const connection = await client.connectionMetadata(registered.connectionId);
  expect(connection.state).toBe('disabled'); expect(connection.inspection).toBeNull();
  await onboarding.getByRole('button', { name: 'Agent 登记后刷新我的连接', exact: true }).click();
  await expect(page.locator('.connection-row').filter({ hasText: ticket.name })).toContainText('未选择模型');
  await page.reload();
  await expect(page.getByRole('heading', { name: '添加连接', exact: true })).toBeVisible();
  await expect(page.locator('.connection-row').filter({ hasText: ticket.name })).toContainText('未选择模型');
  expect((await (await page.request.get('/api/home')).json()).usage.runs).toBe(runs);
  const session = await (await page.request.get('/api/session')).json();
  expect((await page.request.post(`/api/devices/${claimed.deviceId}/revoke`, { headers: { 'x-relay-csrf': session.csrf }, data: {} })).ok()).toBe(true);
});

test('接入票显式取消、过期、刷新及退出清除；公开hash登录后直达设备页（本Mac合成，无模型调用）', async ({ page, request }) => {
  await login(page, '/#connections/add');
  const onboarding = page.getByRole('region', { name: '添加连接', exact: true });
  await expect(onboarding).toBeVisible();
  await onboarding.getByRole('button', { name: '生成 5 分钟接入票', exact: true }).click();
  const first = await readTicket(page);
  await onboarding.getByRole('button', { name: '取消本次接入', exact: true }).click();
  await expect(onboarding.getByRole('status')).toContainText('已取消本次接入');
  const cancelled = await request.post('/executor/v1/claim', { data: { pairingToken: first.pairingToken, deviceToken: 'e'.repeat(64), name: first.name, platform: 'darwin', arch: 'arm64', clientVersion: '0.1.0', protocolVersion: 1 } });
  expect(cancelled.status()).toBe(403);
  expect((await cancelled.json()).error).toBe('设备请求被拒绝，请检查登录、配对状态或输入');
  await onboarding.getByRole('button', { name: '生成 5 分钟接入票', exact: true }).click();
  const second = await readTicket(page);
  await page.clock.install({ time: new Date() });
  await page.clock.fastForward(301000);
  await expect(onboarding.getByRole('button', { name: '重新生成接入票', exact: true })).toBeVisible();
  await expect(onboarding.getByRole('button', { name: '下载接入票 JSON' })).toHaveCount(0);
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(second.pairingToken);
  await page.clock.setSystemTime(new Date());
  await page.reload();
  await expect(onboarding.getByRole('button', { name: '生成 5 分钟接入票', exact: true })).toBeVisible();
  await onboarding.getByRole('button', { name: '生成 5 分钟接入票', exact: true }).click();
  await expect(onboarding.getByRole('button', { name: '下载接入票 JSON', exact: true })).toBeVisible();
  await page.getByRole('navigation', { name: '工作区导航' }).getByRole('button', { name: '退出', exact: true }).click();
  await expect(page.getByRole('heading', { name: '欢迎回来', exact: true })).toBeVisible();
  await expect(page).toHaveURL(url => url.hash === '');
  await page.goto('/#connections/devices');
  await page.getByLabel('用户名').fill('小明'); await page.getByLabel('密码').fill('ab12cd');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.getByRole('region', { name: '我的设备', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '下载接入票 JSON' })).toHaveCount(0);
});

test('Windows界面仅准备Codex并保留未适配Mac历史；API及窄屏入口可用（本Mac浏览器合成，不是Windows真机）', async ({ page }, testInfo) => {
  let nativeProductRequests = 0;
  await page.route('**/api/agent-products', route => { nativeProductRequests++; return route.fulfill({ status: 403, json: { error: '此系统未开放Mac本机入口' } }); });
  await page.route('**/api/connection-onboarding', async route => {
    const current = await (await route.fetch()).json() as ConnectionOnboardingView;
    await route.fulfill({ json: { ...current, platform: 'win32', arch: 'x64', nativeHostAvailable: false, supportedDeviceAgents: ['codex'] } });
  });
  await login(page, '/#connections/add');
  const onboarding = page.getByRole('region', { name: '添加连接', exact: true });
  await expect(onboarding).toContainText('Codex 桌面版与 Codex CLI 是两个入口');
  await expect(onboarding.getByRole('group', { name: '选择本机 Agent' }).getByRole('button')).toHaveCount(1);
  await page.screenshot({path:testInfo.outputPath('onboarding-desktop.png'),fullPage:true});
  const list = page.getByRole('navigation', { name: '我的 AI 连接' });
  await expect(list.getByRole('button', { name: /^Qoder CN|^ZCode/ })).toHaveCount(0);
  const historical = list.locator('.connection-row').filter({ hasText: '未适配此系统' }).first();
  await expect(historical).toBeVisible(); await historical.getByRole('button').first().click();
  await expect(page.getByText('未适配此系统 · 历史 Mac 连接', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '检查并刷新模型目录', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '重新启用', exact: true })).toHaveCount(0);
  await list.getByRole('button', { name: /连接自助与换机/ }).click();
  await page.getByRole('button', { name: '打开我的设备 · 配对与核对', exact: true }).click();
  await expect(page.getByRole('region', { name: '我的设备', exact: true })).toBeVisible();
  await list.getByRole('button', { name: '添加连接', exact: true }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await onboarding.getByRole('heading',{name:/让 Agent 帮你登记/}).scrollIntoViewIfNeeded();
  await page.screenshot({path:testInfo.outputPath('onboarding-mobile.png')});
  await onboarding.getByRole('button', { name: /模型 API/, exact: false }).click();
  await onboarding.getByRole('button', { name: '填写模型 API', exact: true }).click();
  await expect(page.getByRole('region', { name: '配置模型 API' })).toBeVisible();
  expect(nativeProductRequests).toBe(0);
});
