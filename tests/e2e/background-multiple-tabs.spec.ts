import { test, expect, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';

// Automation keeps every page visible. Model only the browser visibility API;
// HTTP connections, resource decoding, messages and permission checks remain real.
// The user's native Chrome tabs are verified separately after the daily update.
test('三个同源项目页在模拟可见性切换后摄影、成员与新消息均可读取', async ({ page, context }, info) => {
  test.setTimeout(60000);
  const tabs: Page[] = [page];
  const failures: string[] = [];
  const modelCalls: string[] = [];
  await context.addInitScript(() => {
    let visibility: DocumentVisibilityState = 'visible';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
    (window as any).__setTestVisibility = (state: DocumentVisibilityState) => { visibility = state; document.dispatchEvent(new Event('visibilitychange')); };
    const Original = window.EventSource;
    const sources = new Set<EventSource>();
    (window as any).__pageEventProbe = () => [...sources].filter(s => s.readyState !== Original.CLOSED).map(s => new URL(s.url).pathname);
    window.EventSource = class extends Original {
      constructor(url: string | URL, options?: EventSourceInit) { super(url, options); sources.add(this); }
      close() { super.close(); sources.delete(this); }
    };
  });
  const activate = async (current: Page) => {
    for (const tab of tabs) if (tab !== current) await tab.evaluate(() => (window as any).__setTestVisibility('hidden'));
    await current.evaluate(() => (window as any).__setTestVisibility('visible'));
  };
  context.on('page', p => {
    p.on('requestfailed', request => failures.push(request.failure()?.errorText ?? 'request failed'));
    p.on('request', request => {
      if (request.method() === 'POST' && /\/runs$|\/requests\/[^/]+\/confirm$/.test(new URL(request.url()).pathname)) modelCalls.push(request.url());
    });
  });
  const name = '多页背景验证' + randomUUID().slice(0, 8);
  const olderProjectName = '不参与同步的旧项目' + randomUUID().slice(0, 8);
  try {
    await page.goto('/');
    const setup = await page.getByRole('heading', { name: '建立你的账号' }).isVisible();
    if (setup) await page.getByLabel('一次性凭证').fill('E2E-ONLY-BOOTSTRAP-TOKEN-32-CHARS');
    await page.getByLabel('用户名').fill('小明');
    await page.getByLabel('密码').fill('ab12cd');
    await page.getByRole('button', { name: setup ? '创建账号' : '登录', exact: true }).click();
    await page.getByRole('navigation').getByRole('button', { name: '星织处', exact: true }).click();
    for (const projectName of [olderProjectName, name]) {
      await page.getByRole('button', { name: '新建或加入项目' }).click();
      await page.getByLabel('新项目名称').fill(projectName);
      await page.getByRole('button', { name: '创建共享项目', exact: true }).click();
      await expect(page.getByRole('heading', { name: projectName, exact: true })).toBeVisible();
    }
    await page.getByLabel('普通聊天消息', { exact: true }).fill('原页面草稿仍保留');
    for (let i = 0; i < 2; i++) {
      const tab = await context.newPage(); tabs.push(tab);
      await tab.goto('/', { waitUntil: 'domcontentloaded' });
      await activate(tab);
      await expect(tab.getByRole('navigation', { name: '工作区导航' })).toBeVisible();
      await tab.getByRole('navigation').getByRole('button', { name: '星织处', exact: true }).click();
      // Each tab keeps its own project selection. Other full-suite projects
      // must not turn a same-project synchronization check into two projects.
      await tab.getByRole('navigation', { name: '项目会话列表' }).locator('.tree-project').filter({ hasText: name }).click();
      await expect(tab.getByRole('heading', { name, exact: true })).toBeVisible();
    }
    const last = tabs.at(-1)!;
    await activate(last);
    await expect.poll(() => page.evaluate(() => document.visibilityState)).toBe('hidden');
    await last.getByRole('button', { name: '外观与背景', exact: true }).click();
    const photos = last.locator('.background-photo-option .background-scene-preview img');
    await expect(photos).toHaveCount(5);
    await expect.poll(() => photos.evaluateAll(images => images.map(i => (i as HTMLImageElement).naturalWidth)), { timeout: 8000 }).toEqual([1600,1600,1600,1600,1600]);
    await last.getByRole('button', { name: '背景：翡翠山湖', exact: true }).click();
    await expect.poll(() => last.locator('.workspace-background-photo').evaluate(i => (i as HTMLImageElement).naturalWidth)).toBe(1600);
    await last.getByRole('button', { name: '完成', exact: true }).click();
    await expect(last.getByRole('button', { name: '查看 1 位成员', exact: true })).toBeVisible();
    await last.getByLabel('普通聊天消息', { exact: true }).fill('另一个页面发来的新消息');
    await last.getByRole('button', { name: '发送消息', exact: true }).click();
    await expect(last.locator('.message-list')).toContainText('另一个页面发来的新消息');
    await activate(page);
    await expect(page.getByLabel('普通聊天消息', { exact: true })).toHaveValue('原页面草稿仍保留');
    await expect(page.locator('.message-list')).toContainText('另一个页面发来的新消息');
    await expect.poll(async () => Promise.all(tabs.map(tab => tab.evaluate(() => ({ state: document.visibilityState, streams: (window as any).__pageEventProbe() }))))).toEqual([
      { state: 'visible', streams: expect.arrayContaining(['/api/social/events']) },
      { state: 'hidden', streams: [] },
      { state: 'hidden', streams: [] },
    ]);
    await page.getByRole('navigation').getByRole('button', { name: '好友', exact: true }).click();
    await expect.poll(() => page.evaluate(() => (window as any).__pageEventProbe())).toEqual(['/api/social/events']);
    await page.getByRole('button', { name: '退出', exact: true }).click();
    await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible();
    await expect.poll(() => page.evaluate(() => (window as any).__pageEventProbe())).toEqual([]);
    expect(failures.filter(error => /INSUFFICIENT_RESOURCES|TIMED_OUT/.test(error))).toEqual([]);
    expect(modelCalls).toEqual([]);
  } finally {
    const states = await Promise.all(tabs.map(tab => tab.evaluate(() => ({ state: document.visibilityState, streams: (window as any).__pageEventProbe?.(), images: [...document.images].filter(i => i.src.includes('/backgrounds/')).map(i => ({ file: i.src.split('/').at(-1), complete: i.complete, width: i.naturalWidth })) })).catch(() => ({ unavailable: true }))));
    await writeFile(info.outputPath('multiple-tabs.safe.json'), JSON.stringify({ states, failures, modelCalls }, null, 2));
    for (const tab of tabs.slice(1)) await tab.close();
  }
});
