import { test, expect, type Page, type Browser } from '@playwright/test';
import { createHash } from 'node:crypto';

async function call<T = any>(page: Page, path: string, body?: unknown): Promise<T> {
  return page.evaluate(async ({ path, body }) => {
    const session = await (await fetch('/api/session')).json();
    const response = await fetch('/api' + path, { method: body === undefined ? 'GET' : 'POST', headers: body === undefined ? {} : { 'Content-Type': 'application/json', 'X-Relay-CSRF': session.csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
    const value = await response.json();
    if (!response.ok) throw Error(`${response.status}: ${value.error}`);
    return value;
  }, { path, body });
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
async function joinAccount(owner: Page, browser: Browser, name: string) {
  const invite = await call<{ linkPath: string }>(owner, '/account-invitations', { label: name });
  const context = await browser.newContext(); const page = await context.newPage();
  await page.goto(invite.linkPath);
  await expect(page.getByRole('heading', { name: '受邀加入同舟' })).toBeVisible();
  await expect(page.getByLabel('一次性凭证')).toHaveCount(0);
  await expect(page.getByText('使用你已建立的用户名和密码登录。', { exact: true })).toHaveCount(0);
  await page.getByLabel('用户名').fill(name); await page.getByLabel('密码').fill('social12');
  await page.getByRole('button', { name: '创建账号并加入同舟', exact: true }).click();
  await expect(page.getByRole('navigation', { name: '工作区导航' })).toBeVisible();
  return { page, context, profile: await call(page, '/social/profile') };
}
async function friend(owner: Page, peer: Page, tongzhouId: string) {
  await owner.getByRole('navigation').getByRole('button', { name: '好友', exact: true }).click();
  await owner.getByLabel('搜索准确同舟号').fill(tongzhouId);
  await owner.getByRole('button', { name: '搜索同舟号' }).click();
  const card = owner.getByRole('dialog', { name: '同舟名片', exact: true });
  await expect(card).toBeVisible(); await card.getByRole('button', { name: '添加好友', exact: true }).click();
  await expect(card.getByRole('button', { name: '取消已发申请' })).toBeVisible();
  await card.getByRole('button', { name: '关闭同舟名片', exact: true }).click();
  await peer.getByRole('navigation').getByRole('button', { name: '好友', exact: true }).click();
  await peer.locator('.social-request').filter({ hasText: '小明' }).getByRole('button', { name: '接受', exact: true }).click();
  await expect(owner.locator('.social-list-scroller').getByRole('button', { name: new RegExp(tongzhouId) })).toBeVisible();
}
async function text(page: Page, value: string) {
  await page.getByLabel('社交聊天消息').fill(value);
  await page.locator('.social-composer').getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.social-message-text').filter({ hasText: value })).toBeVisible();
}

test('三账号：名片与好友、私聊草稿、引用、中文输入、群历史批准和撤回、文件权限及无邀请码共同工作', async ({ page, browser }) => {
  test.setTimeout(180000);
  page.setDefaultTimeout(10000);
  const errors: string[] = [], aiCalls: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (request.method() === 'POST' && /\/runs$|\/requests\/[^/]+\/confirm$/.test(new URL(request.url()).pathname)) aiCalls.push(request.url()); });
  await ownerLogin(page);
  const suffix = Date.now().toString().slice(-7);
  const b = await joinAccount(page, browser, '社交乙' + suffix), c = await joinAccount(page, browser, '社交丙' + suffix);
  b.page.setDefaultTimeout(10000); c.page.setDefaultTimeout(10000);
  b.page.on('pageerror', error => errors.push(error.message)); c.page.on('pageerror', error => errors.push(error.message));
  try {
    await page.getByRole('navigation').getByRole('button', { name: '好友', exact: true }).click();
    await page.getByRole('button', { name: '查看我的名片' }).click();
    await expect(page.getByRole('img', { name: '同舟个人名片二维码' })).toBeVisible();
    const self = await call(page, '/social/profile');
    await expect(page.getByRole('dialog', { name: '我的同舟名片' }).getByRole('textbox')).toHaveValue(new RegExp(`#people/${self.tongzhouId}$`));
    const selfCard = page.getByRole('dialog', { name: '我的同舟名片', exact: true });
    await selfCard.getByRole('button', { name: '修改昵称', exact: true }).click();
    await selfCard.getByLabel('聊天昵称', { exact: true }).fill('舟友昵称' + suffix);
    await selfCard.getByRole('button', { name: '保存昵称', exact: true }).click();
    await expect(selfCard.getByRole('heading', { name: '舟友昵称' + suffix })).toBeVisible();
    const renamed = await call(page, '/social/profile');
    expect({ id: renamed.id, userId: renamed.userId, tongzhouId: renamed.tongzhouId, createdAt: renamed.createdAt }).toEqual({ id: self.id, userId: self.userId, tongzhouId: self.tongzhouId, createdAt: self.createdAt });
    expect((await call(page, '/session')).user.username).toBe('小明');
    await selfCard.getByRole('button', { name: '修改昵称', exact: true }).click();
    await selfCard.getByLabel('聊天昵称', { exact: true }).fill('舟'.repeat(33));
    await selfCard.getByRole('button', { name: '保存昵称', exact: true }).click();
    await expect(selfCard.getByRole('alert')).toContainText('32');
    await selfCard.getByLabel('聊天昵称', { exact: true }).fill('小明');
    await selfCard.getByRole('button', { name: '保存昵称', exact: true }).click();
    await expect(selfCard.getByRole('heading', { name: '小明', exact: true })).toBeVisible();
    await page.getByRole('button', { name: '关闭我的同舟名片' }).click();
    await page.getByLabel('搜索准确同舟号').fill(b.profile.nickname);
    await page.getByRole('button', { name: '搜索同舟号', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('昵称和登录用户名不能用于搜索');
    await expect(page.getByRole('dialog', { name: '同舟名片', exact: true })).toHaveCount(0);
    await friend(page, b.page, b.profile.tongzhouId); await friend(page, c.page, c.profile.tongzhouId);
    await page.locator('.social-person-row').filter({ hasText: b.profile.tongzhouId }).click();
    await page.getByRole('dialog', { name: '同舟名片', exact: true }).getByRole('button', { name: '开始聊天', exact: true }).click();
    await text(page, '只给乙的私聊内容');
    await b.page.getByRole('navigation').getByRole('button', { name: '消息', exact: true }).click();
    await b.page.locator('.social-conversation-row').filter({ hasText: '小明' }).click();
    await expect(b.page.locator('.social-message-text')).toContainText('只给乙的私聊内容');
    expect(await call<any[]>(c.page, '/social/conversations')).toEqual([]);
    const direct = (await call<any[]>(page, '/social/conversations')).find(conversation => conversation.kind === 'direct' && conversation.members.some((member: any) => member.userId === b.profile.userId));
    expect(await c.page.evaluate(async id => (await fetch(`/api/social/conversations/${id}/messages`)).status, direct.id)).toBe(404);
    await page.getByLabel('社交聊天消息').fill('保留这份未发送的草稿');
    await page.getByRole('navigation').getByRole('button', { name: '星织处', exact: true }).click();
    await page.getByRole('navigation').getByRole('button', { name: '消息', exact: true }).click();
    await expect(page.getByLabel('社交聊天消息')).toHaveValue('保留这份未发送的草稿');
    await page.getByRole('navigation').getByRole('button', { name: '好友', exact: true }).click();
    await page.locator('.social-person-row').filter({ hasText: c.profile.tongzhouId }).click();
    await page.getByRole('dialog', { name: '同舟名片', exact: true }).getByRole('button', { name: '开始聊天', exact: true }).click();
    await expect(page.getByLabel('社交聊天消息')).toHaveValue('');
    await page.getByLabel('社交聊天消息').fill('仅丙会话的草稿');
    await page.locator('.social-conversation-row').filter({ hasText: b.profile.nickname }).click();
    await expect(page.getByLabel('社交聊天消息')).toHaveValue('保留这份未发送的草稿');
    await page.locator('.social-conversation-row').filter({ hasText: c.profile.nickname }).click();
    await expect(page.getByLabel('社交聊天消息')).toHaveValue('仅丙会话的草稿');
    await page.locator('.social-conversation-row').filter({ hasText: b.profile.nickname }).click();
    await page.getByLabel('社交聊天消息').fill('中文选字不能误发');
    await page.getByLabel('社交聊天消息').evaluate(element => { element.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })); element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, isComposing: true, bubbles: true })); element.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })); });
    expect((await call<any>(page, `/social/conversations/${direct.id}/messages`)).items).toHaveLength(1);
    await page.getByLabel('社交聊天消息').fill('');
    const sentIds: string[] = [];
    const sendUrl = `**/api/social/conversations/${direct.id}/messages`;
    await page.route(sendUrl, async route => {
      if (route.request().method() !== 'POST') { await route.continue(); return; }
      sentIds.push(route.request().postDataJSON().clientId);
      if (sentIds.length === 1) { await route.fetch(); await route.abort('failed'); }
      else await route.continue();
    });
    await page.getByLabel('社交聊天消息').fill('响应丢失后的安全重试');
    await page.locator('.social-composer').getByRole('button', { name: '发送', exact: true }).click();
    const failed = page.locator('.social-failed-message').filter({ hasText: '响应丢失后的安全重试' });
    await expect(failed).toBeVisible();
    await failed.getByRole('button', { name: '重新发送', exact: true }).click();
    await expect(failed).toHaveCount(0);
    expect(sentIds).toHaveLength(2); expect(sentIds[1]).toBe(sentIds[0]);
    expect((await call<any>(page, `/social/conversations/${direct.id}/messages`)).items.filter((message: any) => message.text === '响应丢失后的安全重试')).toHaveLength(1);
    await page.unroute(sendUrl);
    for (let index = 0; index < 32; index++) await call(b.page, `/social/conversations/${direct.id}/messages`, { clientId: crypto.randomUUID(), text: `用于阅读位置验证的消息 ${index}`, attachmentIds: [] });
    await expect(page.locator('.social-message-text').filter({ hasText: '用于阅读位置验证的消息 31' })).toBeVisible();
    const feed = page.locator('.social-message-feed');
    await feed.evaluate(element => { element.scrollTop = 120; element.dispatchEvent(new Event('scroll')); });
    await expect.poll(() => feed.evaluate(element => element.scrollTop)).toBe(120);
    await call(b.page, `/social/conversations/${direct.id}/messages`, { clientId: crypto.randomUUID(), text: '读旧消息时的新消息', attachmentIds: [] });
    await expect(page.locator('.social-message-text').filter({ hasText: '读旧消息时的新消息' })).toBeVisible();
    await expect.poll(() => feed.evaluate(element => element.scrollTop)).toBe(120);
    await page.getByRole('navigation').getByRole('button', { name: '星织处', exact: true }).click();
    await page.getByRole('navigation').getByRole('button', { name: '消息', exact: true }).click();
    await expect(page.getByLabel('社交聊天消息')).toBeEnabled();
    await expect.poll(() => feed.evaluate(element => element.scrollTop)).toBe(120);
    await b.page.locator('.social-message').filter({ hasText: '只给乙的私聊内容' }).getByRole('button', { name: '引用回复' }).click();
    await text(b.page, '收到，我用引用回复');
    await expect(page.locator('.social-reply')).toContainText('只给乙的私聊内容');
    await page.getByRole('button', { name: '展开会话详情' }).click();
    await page.getByLabel('会话免打扰').check();
    await expect(page.getByLabel('会话免打扰')).toBeChecked();
    await page.getByRole('button', { name: '收起会话详情', exact: true }).last().click();
    await page.getByRole('button', { name: '新建群聊', exact: true }).click();
    const groupDialog = page.getByRole('dialog', { name: '新建群聊', exact: true });
    await groupDialog.getByLabel('群聊名称').fill('社交历史验收' + suffix);
    await groupDialog.getByLabel(b.profile.nickname, { exact: true }).check();
    await groupDialog.getByLabel(c.profile.nickname, { exact: true }).check();
    await groupDialog.getByRole('button', { name: '创建并发送邀请' }).click();
    await expect(page.locator('.social-chat-header')).toContainText('社交历史验收' + suffix);
    // The new header can appear before the creation action finishes refreshing.
    // Respect the same readiness gate as the visible file chooser button.
    await expect(page.getByRole('button', { name: '添加聊天文件', exact: true })).toBeEnabled();
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    let uploadAttempts = 0;
    const uploadUrl = '**/api/social/conversations/*/attachments';
    await page.route(uploadUrl, async route => { uploadAttempts++; if (uploadAttempts === 1) await route.abort('failed'); else await route.continue(); });
    await page.locator('.social-hidden-file').setInputFiles([{ name: '失败后待移除.png', mimeType: 'image/png', buffer: png }]);
    const upload = page.locator('.social-upload').filter({ hasText: '失败后待移除.png' });
    await expect(upload).toContainText('网络中断');
    expect(uploadAttempts).toBe(1);
    await upload.getByRole('button', { name: '重试', exact: true }).click();
    await expect(upload).toContainText('待发送，仅你可见');
    expect(uploadAttempts).toBe(2);
    await expect(upload.getByRole('img', { name: '失败后待移除.png' })).toBeVisible();
    const previewUrl = await upload.getByRole('img', { name: '失败后待移除.png', exact: true }).getAttribute('src');
    await upload.getByRole('button', { name: '移除失败后待移除.png', exact: true }).click();
    await expect(upload).toHaveCount(0);
    await expect.poll(async () => page.evaluate(async url => (await fetch(url!)).status, previewUrl)).toBe(404);
    await page.unroute(uploadUrl);
    await page.locator('.social-hidden-file').setInputFiles([{ name: '加入前图片.png', mimeType: 'image/png', buffer: png }]);
    await expect(page.locator('.social-upload')).toContainText('待发送，仅你可见');
    await text(page, '加入前的旧消息');
    const group = (await call<any[]>(page, '/social/conversations')).find(conversation => conversation.title === '社交历史验收' + suffix);
    const oldMessage = (await call<any>(page, `/social/conversations/${group.id}/messages`)).items[0];
    await b.page.locator('.social-request').filter({ hasText: '社交历史验收' + suffix }).getByRole('button', { name: '接受邀请', exact: true }).click();
    await expect(b.page.locator('.social-chat-header')).toContainText('社交历史验收' + suffix);
    await expect(b.page.locator('.social-message-feed')).not.toContainText('加入前的旧消息');
    expect(await b.page.evaluate(async url => (await fetch(url)).status, oldMessage.attachments[0].downloadUrl)).toBe(404);
    await text(page, '加入后的新消息');
    await expect(b.page.locator('.social-message-text')).toContainText('加入后的新消息');
    await b.page.getByRole('button', { name: '展开会话详情' }).click();
    await b.page.getByRole('button', { name: '申请查看全部历史', exact: true }).click();
    await page.getByRole('button', { name: '展开会话详情' }).click();
    const member = page.locator('.social-member').filter({ hasText: b.profile.nickname });
    await member.getByRole('button', { name: '批准历史申请', exact: true }).click();
    await expect(b.page.locator('.social-message-text').filter({ hasText: '加入前的旧消息' })).toBeVisible();
    await expect(b.page.locator('.social-file.image img')).toBeVisible();
    expect(await b.page.evaluate(async url => (await fetch(url)).status, oldMessage.attachments[0].downloadUrl)).toBe(200);
    const oldRow = b.page.locator('.social-message').filter({ hasText: '加入前的旧消息' });
    await oldRow.getByRole('button', { name: '引用回复', exact: true }).click();
    await oldRow.getByRole('checkbox').check();
    await b.page.getByLabel('搜索当前对话', { exact: true }).fill('加入前的旧消息');
    await b.page.locator('.social-chat-search').getByRole('button', { name: '搜索', exact: true }).click();
    await expect(b.page.locator('.social-message-feed')).toContainText('找到 1 条消息');
    let releaseSearch!: () => void, capturedSearch!: () => void, completedSearch!: () => void;
    const heldSearch = new Promise<void>(resolve => { releaseSearch = resolve; });
    const searchCaptured = new Promise<void>(resolve => { capturedSearch = resolve; });
    const searchCompleted = new Promise<void>(resolve => { completedSearch = resolve; });
    const searchUrl = `**/api/social/conversations/${group.id}/messages?q=*`;
    await b.page.route(searchUrl, async route => { const response = await route.fetch(); capturedSearch(); await heldSearch; await route.fulfill({ response }); completedSearch(); });
    await b.page.locator('.social-chat-search').getByRole('button', { name: '搜索', exact: true }).click();
    await searchCaptured;
    await member.getByRole('button', { name: '收回历史权限', exact: true }).click();
    await expect(b.page.locator('.social-message-feed')).not.toContainText('加入前的旧消息');
    await expect(b.page.locator('.social-file.image img')).toHaveCount(0);
    await expect(b.page.locator('.social-composer-reply')).toHaveCount(0);
    await expect(b.page.locator('.social-selection-bar')).toHaveCount(0);
    await expect(b.page.getByLabel('搜索当前对话', { exact: true })).toHaveValue('');
    releaseSearch();
    await searchCompleted;
    await b.page.unroute(searchUrl);
    await expect(b.page.locator('.social-message-feed')).not.toContainText('加入前的旧消息');
    expect(await b.page.evaluate(async url => (await fetch(url)).status, oldMessage.attachments[0].downloadUrl)).toBe(404);
    await c.page.getByRole('navigation').getByRole('button', { name: '消息', exact: true }).click();
    await c.page.locator('.social-request').filter({ hasText: '社交历史验收' + suffix }).getByRole('button', { name: '接受邀请', exact: true }).click();
    await expect(c.page.locator('.social-message-feed')).not.toContainText('加入后的新消息');
    await call(b.page, `/social/conversations/${group.id}/leave`, {});
    await expect(b.page.getByRole('heading', { name: '暂时无法打开对话', exact: true })).toBeVisible();
    await expect(b.page.locator('.social-message-feed')).toHaveCount(0);
    await expect(b.page.getByLabel('社交聊天消息')).toHaveCount(0);
    await expect(b.page.locator('.social-conversation-row').filter({ hasText: group.title })).toHaveCount(0);
    await expect(call(b.page, `/social/conversations/${group.id}/messages`)).rejects.toThrow('404');
    expect(await b.page.evaluate(async url => (await fetch(url)).status, oldMessage.attachments[0].downloadUrl)).toBe(404);
    await page.getByRole('button', { name: '收起会话详情', exact: true }).last().click();
    await page.getByRole('button', { name: '一起工作', exact: true }).click();
    const work = page.getByRole('dialog', { name: '一起工作', exact: true });
    await expect(work).toBeVisible(); await work.getByLabel('项目名称', { exact: true }).fill('好友共同项目' + suffix);
    await work.getByLabel(b.profile.nickname, { exact: true }).check();
    await work.getByRole('button', { name: '预览', exact: false }).click();
    await expect(work).toContainText('AI 所有者确认');
    await work.getByRole('button', { name: '确认', exact: false }).click();
    await expect(work).toContainText('份站内邀请');
    await work.getByRole('button', { name: '关闭一起工作' }).click();
    await b.page.getByRole('navigation').getByRole('button', { name: '好友', exact: true }).click();
    await b.page.locator('.social-request').filter({ hasText: '好友共同项目' + suffix }).getByRole('button', { name: '接受并打开项目', exact: true }).click();
    await expect(b.page.locator('.project-tree')).toContainText('好友共同项目' + suffix);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('navigation').getByRole('button', { name: '消息', exact: true }).click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.getByRole('button', { name: '返回消息列表' }).click();
    await expect(page.getByRole('button', { name: '新建群聊', exact: true })).toBeVisible();
    await page.setViewportSize({ width: 1280, height: 800 });
    expect(aiCalls).toEqual([]); expect(errors).toEqual([]);
    await page.getByRole('navigation').getByRole('button', { name: '退出', exact: true }).click();
    await expect(page.getByRole('heading', { name: '欢迎回来', exact: true })).toBeVisible();
    expect(await page.evaluate(() => Object.keys(sessionStorage).filter(key => key.startsWith('tongzhou-social-')))).toEqual([]);
    await page.getByLabel('用户名', { exact: true }).fill(b.profile.nickname);
    await page.getByLabel('密码', { exact: true }).fill('social12');
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.getByRole('navigation').getByRole('button', { name: '消息', exact: true }).click();
    await page.locator('.social-conversation-row').filter({ hasText: '小明' }).click();
    await expect(page.getByLabel('社交聊天消息')).toHaveValue('');
    await page.getByRole('navigation').getByRole('button', { name: '退出', exact: true }).click();
    await expect(page.getByRole('heading', { name: '欢迎回来', exact: true })).toBeVisible();
  } finally { await b.context.close(); await c.context.close(); }
});

test('搜索到当前页之外的旧消息后，选择转存仍保留准确内容；分页不会丢失前文', async ({ page }, testInfo) => {
  test.setTimeout(90000);
  await page.addInitScript(() => {
    const NativeEventSource = window.EventSource;
    const state = window as unknown as { socialRefreshEvents: number };
    state.socialRefreshEvents = 0;
    window.EventSource = class extends NativeEventSource {
      constructor(url: string | URL, options?: EventSourceInit) {
        super(url, options);
        if (new URL(String(url), location.href).pathname === '/api/social/events')
          this.addEventListener('refresh', () => { state.socialRefreshEvents++; });
      }
    };
  });
  await ownerLogin(page);
  const title = '旧消息转存' + Date.now().toString().slice(-7);
  const group = await call(page, '/social/conversations', { kind: 'group', title, inviteeIds: [], clientId: crypto.randomUUID() });
  for (let index = 0; index < 55; index++) await call(page, `/social/conversations/${group.id}/messages`, { clientId: crypto.randomUUID(), text: index === 0 ? '需要转存的远处旧消息' : `分页消息 ${index}`, attachmentIds: [] });
  await page.getByRole('navigation').getByRole('button', { name: '消息', exact: true }).click();
  await page.locator('.social-conversation-row').filter({ hasText: title }).click();
  await expect(page.getByLabel('社交聊天消息')).toBeEnabled();
  await expect(page.locator('.social-message-feed')).not.toContainText('需要转存的远处旧消息');
  let release = () => {}, captured!: () => void, completed!: () => void, released = false, searchRequests = 0, membershipReadsAfterRelease = 0;
  const received = new Promise<void>(resolve => { captured = resolve; });
  const delivered = new Promise<void>(resolve => { completed = resolve; });
  const held = new Promise<void>(resolve => { release = () => { released = true; resolve(); }; });
  const searchUrl = `**/api/social/conversations/${group.id}/messages?q=*`;
  page.on('request', request => { if (released && request.method() === 'GET' && new URL(request.url()).pathname === `/api/social/conversations/${group.id}`) membershipReadsAfterRelease++; });
  await page.route(searchUrl, async route => {
    searchRequests++;
    try { const response = await route.fetch(); captured(); await held; await route.fulfill({ response }); }
    finally { completed(); }
  });
  try {
    await page.getByLabel('搜索当前对话', { exact: true }).fill('需要转存的远处旧消息');
    await page.locator('.social-chat-search').getByRole('button', { name: '搜索', exact: true }).click();
    await received;
    const eventsBefore = await page.evaluate(() => (window as unknown as { socialRefreshEvents: number }).socialRefreshEvents);
    const refreshFinished = page.waitForResponse(response => response.request().method() === 'GET' && new URL(response.url()).pathname === `/api/social/conversations/${group.id}/messages` && new URL(response.url()).search === '?limit=50');
    await call(page, `/social/conversations/${group.id}/read`, { seq: 55 });
    await expect.poll(() => page.evaluate(() => (window as unknown as { socialRefreshEvents: number }).socialRefreshEvents)).toBeGreaterThan(eventsBefore);
    await refreshFinished;
    await expect(page.locator('.social-chat-search').getByRole('button', { name: '搜索', exact: true })).toBeDisabled();
    release();
    const row = page.locator('.social-message').filter({ hasText: '需要转存的远处旧消息' });
    await expect(row).toBeVisible(); await row.getByRole('checkbox').check();
    await page.getByRole('button', { name: '整理到工作项目', exact: true }).click();
    const work = page.getByRole('dialog', { name: '一起工作', exact: true });
    await expect(work.getByRole('checkbox', { name: '小明：需要转存的远处旧消息', exact: true })).toBeChecked();
    await work.getByRole('button', { name: '查看预览', exact: true }).click();
    await expect(work.locator('.social-work-source')).toContainText('需要转存的远处旧消息');
    await expect(work.locator('.social-work-source')).not.toContainText('分页消息');
    await work.getByRole('button', { name: '关闭一起工作', exact: true }).click();
    await page.getByRole('button', { name: '取消选择', exact: true }).click();
    await page.getByRole('button', { name: '返回对话', exact: true }).click();
    await page.getByRole('button', { name: '查看更早消息', exact: true }).click();
    await expect(page.locator('.social-message-feed')).toContainText('需要转存的远处旧消息');
    await expect(page.getByRole('button', { name: '查看更早消息', exact: true })).toHaveCount(0);
    expect(searchRequests).toBe(1); expect(membershipReadsAfterRelease).toBeGreaterThan(0);
    await testInfo.attach('search-read-refresh-proof', { body: JSON.stringify({ searchRequests, realRefreshWhileHeld: true, membershipReadsAfterRelease, exactOldMessagePreserved: true }), contentType: 'application/json' });
  } finally { release(); if (searchRequests) await delivered; await page.unroute(searchUrl); }
});

test('加载更早消息后切换会话，重新读取准确消息并恢复原阅读位置', async ({ page }, testInfo) => {
  test.setTimeout(120000);
  const errors: string[] = [], ai: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (request.method() === 'POST' && /\/runs$|\/requests\/[^/]+\/confirm$/.test(new URL(request.url()).pathname)) ai.push(request.url()); });
  await ownerLogin(page);
  const suffix = Date.now().toString().slice(-7);
  const group = await call(page, '/social/conversations', { kind: 'group', title: '阅读位置原会话' + suffix, inviteeIds: [], clientId: crypto.randomUUID() });
  const other = await call(page, '/social/conversations', { kind: 'group', title: '阅读位置另一会话' + suffix, inviteeIds: [], clientId: crypto.randomUUID() });
  let anchorId = '';
  for (let index = 0; index < 125; index++) {
    const message = await call(page, `/social/conversations/${group.id}/messages`, { clientId: crypto.randomUUID(), text: `需要保留位置的前文 ${index}\n这段内容属于原会话。`, attachmentIds: [] });
    if (index === 34) anchorId = message.id;
  }
  await call(page, `/social/conversations/${other.id}/messages`, { clientId: crypto.randomUUID(), text: '另一段独立对话', attachmentIds: [] });
  await page.getByRole('navigation').getByRole('button', { name: '消息', exact: true }).click();
  await page.locator('.social-conversation-row').filter({ hasText: group.title }).click();
  const feed = page.locator('.social-message-feed'), anchor = page.locator(`[data-message-id="${anchorId}"]`);
  await expect(page.getByLabel('社交聊天消息')).toBeEnabled();
  await expect(anchor).toHaveCount(0);
  await page.getByRole('button', { name: '查看更早消息', exact: true }).click();
  await expect(anchor).toBeAttached();
  await page.getByRole('button', { name: '查看更早消息', exact: true }).click();
  await expect(page.getByRole('button', { name: '查看更早消息', exact: true })).toHaveCount(0);
  await anchor.evaluate(element => {
    const parent = element.closest('.social-message-feed')!;
    parent.scrollTop += element.getBoundingClientRect().top - parent.getBoundingClientRect().top + 20;
    parent.dispatchEvent(new Event('scroll'));
  });
  const offset = () => anchor.evaluate(element => element.getBoundingClientRect().top - element.closest('.social-message-feed')!.getBoundingClientRect().top);
  await expect.poll(offset).toBeCloseTo(-20, 0);
  const initialOffset = await offset();
  await page.getByLabel('社交聊天消息').fill('原会话未发送的草稿');
  await page.locator('.social-conversation-row').filter({ hasText: other.title }).click();
  await expect(feed).toContainText('另一段独立对话');
  await expect(feed).not.toContainText('需要保留位置的前文');
  const storedPosition = await page.evaluate(id => {
    const key = Object.keys(sessionStorage).find(key => key.startsWith('tongzhou-social-scroll:') && key.endsWith(':' + id));
    return key ? JSON.parse(sessionStorage.getItem(key)!) : null;
  }, group.id);
  expect(storedPosition.messageId).toBe(anchorId);
  expect(Object.keys(storedPosition).sort()).toEqual(['messageId', 'offset', 'scope', 'seq', 'top']);
  await call(page, `/social/conversations/${group.id}/messages`, { clientId: crypto.randomUUID(), text: '离开会话后收到的新消息', attachmentIds: [] });
  const olderReads: string[] = [];
  page.on('request', request => { if (request.method() === 'GET' && request.url().includes(`/social/conversations/${group.id}/messages?before=`)) olderReads.push(request.url()); });
  await page.locator('.social-conversation-row').filter({ hasText: group.title }).click();
  await expect(page.getByLabel('社交聊天消息')).toBeEnabled();
  await expect(anchor).toBeAttached();
  await expect.poll(async () => Math.abs(await offset() - initialOffset)).toBeLessThan(2);
  await expect(feed).toContainText('离开会话后收到的新消息');
  await expect(page.getByLabel('社交聊天消息')).toHaveValue('原会话未发送的草稿');
  expect(olderReads.length).toBeGreaterThan(0);
  await testInfo.attach('reading-position-proof', { body: JSON.stringify({ anchorId, seq: storedPosition.seq, initialOffset, restoredOffset: await offset(), olderPagesRead: olderReads.length, latestMessagePresent: true, readingPositionStoresBody: false, aiPosts: ai.length }), contentType: 'application/json' });
  expect(errors).toEqual([]); expect(ai).toEqual([]);
});


test('持有更早分页时收到真实已读刷新，同一次点击仍显示老页且不重复', async ({ page }, testInfo) => {
  test.setTimeout(120000);
  await page.addInitScript(() => {
    const NativeEventSource = window.EventSource;
    const state = window as unknown as { socialRefreshEvents: number };
    state.socialRefreshEvents = 0;
    window.EventSource = class extends NativeEventSource {
      constructor(url: string | URL, options?: EventSourceInit) {
        super(url, options);
        if (new URL(String(url), location.href).pathname === '/api/social/events')
          this.addEventListener('refresh', () => { state.socialRefreshEvents++; });
      }
    };
  });
  const errors: string[] = [], ai: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (request.method() === 'POST' && /\/runs$|\/requests\/[^/]+\/confirm$/.test(new URL(request.url()).pathname)) ai.push(request.url()); });
  await ownerLogin(page);
  const suffix = Date.now().toString().slice(-7);
  const group = await call(page, '/social/conversations', { kind: 'group', title: '分页与已读刷新' + suffix, inviteeIds: [], clientId: crypto.randomUUID() });
  let anchorId = '';
  for (let index = 0; index < 80; index++) {
    const message = await call(page, `/social/conversations/${group.id}/messages`, { clientId: crypto.randomUUID(), text: `分页刷新消息 ${index}`, attachmentIds: [] });
    if (index === 19) anchorId = message.id;
  }
  await page.getByRole('navigation').getByRole('button', { name: '消息', exact: true }).click();
  await page.locator('.social-conversation-row').filter({ hasText: group.title }).click();
  await expect(page.getByLabel('社交聊天消息')).toBeEnabled();
  const anchor = page.locator(`[data-message-id="${anchorId}"]`), feed = page.locator('.social-message-feed');
  await expect(anchor).toHaveCount(0);
  let release = () => {}, captured!: () => void, released = false, olderRequests = 0, membershipReadsAfterRelease = 0;
  const received = new Promise<void>(resolve => { captured = resolve; });
  const held = new Promise<void>(resolve => { release = () => { released = true; resolve(); }; });
  const pageUrl = `**/api/social/conversations/${group.id}/messages?before=*&limit=50`;
  page.on('request', request => { if (released && request.method() === 'GET' && new URL(request.url()).pathname === `/api/social/conversations/${group.id}`) membershipReadsAfterRelease++; });
  await page.route(pageUrl, async route => {
    olderRequests++;
    const response = await route.fetch(); captured(); await held; await route.fulfill({ response });
  });
  try {
    await page.getByRole('button', { name: '查看更早消息', exact: true }).click();
    await received;
    const eventsBefore = await page.evaluate(() => (window as unknown as { socialRefreshEvents: number }).socialRefreshEvents);
    const refreshFinished = page.waitForResponse(response => response.request().method() === 'GET' && new URL(response.url()).pathname === `/api/social/conversations/${group.id}/messages` && new URL(response.url()).search === '?limit=50');
    await call(page, `/social/conversations/${group.id}/read`, { seq: 80 });
    await expect.poll(() => page.evaluate(() => (window as unknown as { socialRefreshEvents: number }).socialRefreshEvents)).toBeGreaterThan(eventsBefore);
    await refreshFinished;
    await expect(anchor).toHaveCount(0);
    release();
    await expect(anchor).toBeAttached();
    await expect(feed.locator('[data-message-id]')).toHaveCount(80);
    await expect(page.getByRole('button', { name: '查看更早消息', exact: true })).toHaveCount(0);
    const ids = await feed.locator('[data-message-id]').evaluateAll(elements => elements.map(element => (element as HTMLElement).dataset.messageId));
    expect(new Set(ids).size).toBe(ids.length);
    expect(olderRequests).toBe(1);
    expect(membershipReadsAfterRelease).toBeGreaterThan(0);
    await testInfo.attach('paging-read-refresh-proof', { body: JSON.stringify({ anchorId, olderRequests, realRefreshWhileHeld: true, membershipReadsAfterRelease, renderedMessages: ids.length, duplicateIds: ids.length - new Set(ids).size, aiPosts: ai.length }), contentType: 'application/json' });
    expect(errors).toEqual([]); expect(ai).toEqual([]);
  } finally { release(); await page.unroute(pageUrl); }
});

test('已读刷新失败后迟到分页只恢复最新授权页，保留错误并等待人工再次分页', async ({ page }, testInfo) => {
  test.setTimeout(120000);
  await page.addInitScript(() => {
    const NativeEventSource = window.EventSource;
    const state = window as unknown as { socialRefreshEvents: number };
    state.socialRefreshEvents = 0;
    window.EventSource = class extends NativeEventSource {
      constructor(url: string | URL, options?: EventSourceInit) {
        super(url, options);
        if (new URL(String(url), location.href).pathname === '/api/social/events')
          this.addEventListener('refresh', () => { state.socialRefreshEvents++; });
      }
    };
  });
  const errors: string[] = [], ai: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (request.method() === 'POST' && /\/runs$|\/requests\/[^/]+\/confirm$/.test(new URL(request.url()).pathname)) ai.push(request.url()); });
  await ownerLogin(page);
  const suffix = Date.now().toString().slice(-7);
  const group = await call(page, '/social/conversations', { kind: 'group', title: '分页失败后恢复' + suffix, inviteeIds: [], clientId: crypto.randomUUID() });
  const allIds: string[] = [];
  for (let index = 0; index < 80; index++) {
    const message = await call(page, `/social/conversations/${group.id}/messages`, { clientId: crypto.randomUUID(), text: `分页恢复消息 ${index}`, attachmentIds: [] });
    allIds.push(message.id);
  }
  await page.getByRole('navigation').getByRole('button', { name: '消息', exact: true }).click();
  await page.locator('.social-conversation-row').filter({ hasText: group.title }).click();
  await expect(page.getByLabel('社交聊天消息')).toBeEnabled();
  const feed = page.locator('.social-message-feed'), articles = feed.locator('[data-message-id]');
  const anchorId = allIds[19], anchor = feed.locator(`[data-message-id="${anchorId}"]`);
  const ids = () => articles.evaluateAll(elements => elements.map(element => (element as HTMLElement).dataset.messageId));
  const isLatest = (url: string) => {
    const parsed = new URL(url);
    return parsed.pathname === `/api/social/conversations/${group.id}/messages` && parsed.search === '?limit=50';
  };
  await expect.poll(ids).toEqual(allIds.slice(30));
  // Finish a real read-refresh cycle before arming the single latest-page failure.
  const warmEvents = await page.evaluate(() => (window as unknown as { socialRefreshEvents: number }).socialRefreshEvents);
  const warmRefresh = page.waitForResponse(response => response.request().method() === 'GET' && isLatest(response.url()));
  await call(page, `/social/conversations/${group.id}/read`, { seq: 80 });
  await expect.poll(() => page.evaluate(() => (window as unknown as { socialRefreshEvents: number }).socialRefreshEvents)).toBeGreaterThan(warmEvents);
  await warmRefresh;
  await expect.poll(ids).toEqual(allIds.slice(30));
  await expect(anchor).toHaveCount(0);
  let release = () => {}, captured!: () => void, failCaptured!: () => void;
  let released = false, olderRequests = 0, latestFailed = 0, latestReadsAfterRelease = 0, failureArmed = false;
  const received = new Promise<void>(resolve => { captured = resolve; });
  const failedLatest = new Promise<void>(resolve => { failCaptured = resolve; });
  const held = new Promise<void>(resolve => { release = () => { released = true; resolve(); }; });
  const olderUrl = `**/api/social/conversations/${group.id}/messages?before=*&limit=50`;
  const latestUrl = `**/api/social/conversations/${group.id}/messages?limit=50`;
  page.on('request', request => { if (released && request.method() === 'GET' && isLatest(request.url())) latestReadsAfterRelease++; });
  await page.route(olderUrl, async route => {
    olderRequests++;
    if (olderRequests !== 1) { await route.continue(); return; }
    const response = await route.fetch();
    captured(); await held; await route.fulfill({ response });
  });
  await page.route(latestUrl, async route => {
    if (failureArmed && latestFailed === 0) {
      latestFailed++;
      await route.abort('failed');
      failCaptured();
      return;
    }
    await route.continue();
  });
  await page.evaluate(anchorId => {
    const state = window as unknown as { prematureAnchorVisible: boolean; pagingRecoveryObserver?: MutationObserver };
    state.prematureAnchorVisible = false;
    const feed = document.querySelector('.social-message-feed')!;
    const check = () => { if (feed.querySelector(`[data-message-id="${anchorId}"]`)) state.prematureAnchorVisible = true; };
    state.pagingRecoveryObserver = new MutationObserver(check);
    state.pagingRecoveryObserver.observe(feed, { childList: true, subtree: true });
    check();
  }, anchorId);
  try {
    await page.getByRole('button', { name: '查看更早消息', exact: true }).click();
    await received;
    const eventsBefore = await page.evaluate(() => (window as unknown as { socialRefreshEvents: number }).socialRefreshEvents);
    failureArmed = true;
    await call(page, `/social/conversations/${group.id}/read`, { seq: 80 });
    await expect.poll(() => page.evaluate(() => (window as unknown as { socialRefreshEvents: number }).socialRefreshEvents)).toBeGreaterThan(eventsBefore);
    await failedLatest;
    await expect(articles).toHaveCount(0);
    await expect(page.locator('.social-chat-banner[role="alert"]')).toContainText('连接暂时未完成，请稍后重试。');
    release();
    // Recovery must fetch the current authorized latest page, never publish the held older-only range.
    await expect.poll(ids).toEqual(allIds.slice(30));
    await expect(page.getByLabel('社交聊天消息')).toBeEnabled();
    await expect(page.getByRole('button', { name: '查看更早消息', exact: true })).toBeEnabled();
    await expect(anchor).toHaveCount(0);
    await expect(page.locator('.social-chat-banner[role="alert"]')).toContainText('连接暂时未完成，请稍后重试。');
    expect(await page.evaluate(() => (window as unknown as { prematureAnchorVisible: boolean }).prematureAnchorVisible)).toBe(false);
    expect(olderRequests).toBe(1);
    expect(latestFailed).toBe(1);
    expect(latestReadsAfterRelease).toBeGreaterThan(0);
    const recoveredIds = await ids();
    expect(new Set(recoveredIds).size).toBe(recoveredIds.length);
    await page.evaluate(() => (window as unknown as { pagingRecoveryObserver?: MutationObserver }).pagingRecoveryObserver?.disconnect());
    // The next older request is a separate explicit user action.
    await page.getByRole('button', { name: '查看更早消息', exact: true }).click();
    await expect.poll(ids).toEqual(allIds);
    await expect(anchor).toBeAttached();
    expect(olderRequests).toBe(2);
    await testInfo.attach('paging-refresh-failure-recovery-proof', { body: JSON.stringify({ anchorId, latestFailed, realReadRefreshWhileHeld: true, recoveredMessages: recoveredIds.length, recoveredOnlyLatest: true, prematureAnchorVisible: false, errorRemainedVisible: true, automaticOlderRetries: 0, olderRequests, latestReadsAfterRelease, finalMessages: allIds.length, duplicateIds: recoveredIds.length - new Set(recoveredIds).size, aiPosts: ai.length }), contentType: 'application/json' });
    expect(errors).toEqual([]); expect(ai).toEqual([]);
  } finally {
    release();
    await page.evaluate(() => (window as unknown as { pagingRecoveryObserver?: MutationObserver }).pagingRecoveryObserver?.disconnect());
    await page.unroute(olderUrl);
    await page.unroute(latestUrl);
  }
});

test('更早分页响应被持有且事件中断，收回历史后迟到老页仍不能显示', async ({ page, browser }, testInfo) => {
  test.setTimeout(120000);
  const errors: string[] = [], ai: string[] = [];
  await ownerLogin(page);
  const suffix = Date.now().toString().slice(-7);
  const b = await joinAccount(page, browser, '分页撤权乙' + suffix);
  for (const target of [page, b.page]) {
    target.on('pageerror', error => errors.push(error.message));
    target.on('request', request => { if (request.method() === 'POST' && /\/runs$|\/requests\/[^/]+\/confirm$/.test(new URL(request.url()).pathname)) ai.push(request.url()); });
  }
  await b.page.route('**/api/social/events', route => route.abort('failed'));
  let release = () => {};
  try {
    await friend(page, b.page, b.profile.tongzhouId);
    const group = await call(page, '/social/conversations', { kind: 'group', title: '直接分页撤权群' + suffix, inviteeIds: [b.profile.userId], clientId: crypto.randomUUID() });
    let anchorId = '';
    for (let index = 0; index < 80; index++) {
      const message = await call(page, `/social/conversations/${group.id}/messages`, { clientId: crypto.randomUUID(), text: `旧分页许可内容 ${index}。`, attachmentIds: [] });
      if (index === 19) anchorId = message.id;
    }
    const invitation = (await call<any[]>(b.page, '/social/invitations')).find(item => item.conversationId === group.id);
    await call(b.page, `/social/invitations/${invitation.id}/accept`, {});
    await call(page, `/social/conversations/${group.id}/messages`, { clientId: crypto.randomUUID(), text: '分页撤权后仍有权查看的本次消息', attachmentIds: [] });
    await call(page, `/social/conversations/${group.id}/members/${b.profile.userId}/history/grant`, {});
    await b.page.reload();
    await b.page.getByRole('navigation').getByRole('button', { name: '消息', exact: true }).click();
    await b.page.locator('.social-conversation-row').filter({ hasText: group.title }).click();
    await expect(b.page.getByLabel('社交聊天消息')).toBeEnabled();
    const anchor = b.page.locator(`[data-message-id="${anchorId}"]`), feed = b.page.locator('.social-message-feed');
    await expect(anchor).toHaveCount(0);
    let captured!: () => void, olderRequests = 0;
    const received = new Promise<void>(resolve => { captured = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    const pageUrl = `**/api/social/conversations/${group.id}/messages?before=*&limit=50`;
    await b.page.route(pageUrl, async route => {
      olderRequests++;
      const response = await route.fetch(); captured(); await held; await route.fulfill({ response });
    });
    await b.page.evaluate(() => {
      const state = window as unknown as { delayedOldPageShown: boolean; delayedOldPageObserver: MutationObserver };
      state.delayedOldPageShown = false;
      state.delayedOldPageObserver = new MutationObserver(() => {
        if (document.querySelector('.social-message-feed')?.textContent?.includes('旧分页许可内容 19。')) state.delayedOldPageShown = true;
      });
      state.delayedOldPageObserver.observe(document.querySelector('.social-chat-pane')!, { childList: true, subtree: true, characterData: true });
    });
    await b.page.getByRole('button', { name: '查看更早消息', exact: true }).click();
    await received;
    await call(page, `/social/conversations/${group.id}/members/${b.profile.userId}/history/revoke`, {});
    release();
    await expect(feed).toContainText('分页撤权后仍有权查看的本次消息');
    await expect(feed).not.toContainText('旧分页许可内容');
    await expect(anchor).toHaveCount(0);
    await expect(feed.locator('[data-message-id]')).toHaveCount(1);
    expect(await b.page.evaluate(() => (window as unknown as { delayedOldPageShown: boolean }).delayedOldPageShown)).toBe(false);
    expect(olderRequests).toBe(1);
    await testInfo.attach('paging-history-revocation-proof', { body: JSON.stringify({ anchorId, delayedPages: olderRequests, eventConnectionInterrupted: true, hiddenBodyReappeared: false, retainedMessages: 1, aiPosts: ai.length }), contentType: 'application/json' });
    expect(errors).toEqual([]); expect(ai).toEqual([]);
  } finally { release(); await b.context.close(); }
});

test('事件中断且搜索先为空，收回历史后迟到授权搜索不能重现旧正文、引用或附件', async ({ page, browser }, testInfo) => {
  test.setTimeout(120000);
  const errors: string[] = [], ai: string[] = [];
  await ownerLogin(page);
  const suffix = Date.now().toString().slice(-7);
  const b = await joinAccount(page, browser, '搜索撤权乙' + suffix);
  for (const target of [page, b.page]) {
    target.on('pageerror', error => errors.push(error.message));
    target.on('request', request => { if (request.method() === 'POST' && /\/runs$|\/requests\/[^/]+\/confirm$/.test(new URL(request.url()).pathname)) ai.push(request.url()); });
  }
  let blockedEventRequests = 0, release = () => {};
  let searchUrl = '';
  await b.page.route('**/api/social/events', route => { blockedEventRequests++; return route.abort('failed'); });
  try {
    await friend(page, b.page, b.profile.tongzhouId);
    const keyword = '搜索撤权标记' + suffix;
    const oldText = '入群前不可再显示的旧正文 ' + keyword;
    const newText = '入群后仍可查看的消息 ' + keyword;
    const attachmentName = '搜索撤权旧图片' + suffix + '.png';
    const group = await call(page, '/social/conversations', { kind: 'group', title: '搜索迟到撤权群' + suffix, inviteeIds: [b.profile.userId], clientId: crypto.randomUUID() });
    await page.getByRole('navigation').getByRole('button', { name: '消息', exact: true }).click();
    await page.locator('.social-conversation-row').filter({ hasText: group.title }).click();
    await expect(page.locator('.social-chat-header h2')).toHaveText(group.title);
    await expect(page.getByRole('button', { name: '添加聊天文件', exact: true })).toBeEnabled();
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    await page.locator('.social-hidden-file').setInputFiles([{ name: attachmentName, mimeType: 'image/png', buffer: png }]);
    await expect(page.locator('.social-upload').filter({ hasText: attachmentName })).toContainText('待发送，仅你可见');
    await text(page, oldText);
    const oldMessage = (await call<any>(page, `/social/conversations/${group.id}/messages`)).items.find((message: any) => message.text === oldText);
    expect(oldMessage.attachments).toHaveLength(1);
    const attachment = oldMessage.attachments[0];
    expect(attachment.name).toBe(attachmentName); expect(attachment.thumbnailUrl).toBeTruthy();
    const invitation = (await call<any[]>(b.page, '/social/invitations')).find(item => item.conversationId === group.id);
    await call(b.page, `/social/invitations/${invitation.id}/accept`, {});
    const newMessage = await call(page, `/social/conversations/${group.id}/messages`, { clientId: crypto.randomUUID(), text: newText, replyToId: oldMessage.id, attachmentIds: [] });
    await call(page, `/social/conversations/${group.id}/members/${b.profile.userId}/history/grant`, {});
    // Reload closes any earlier stream; every new event connection is truly aborted.
    await b.page.reload();
    await expect.poll(() => blockedEventRequests).toBeGreaterThan(0);
    await b.page.getByRole('navigation').getByRole('button', { name: '消息', exact: true }).click();
    await b.page.locator('.social-conversation-row').filter({ hasText: group.title }).click();
    const feed = b.page.locator('.social-message-feed');
    await expect(feed).toContainText(oldText);
    await expect(feed.getByRole('img', { name: attachmentName, exact: true })).toBeVisible();
    await b.page.getByLabel('搜索当前对话', { exact: true }).fill('完全没有匹配的词' + suffix);
    await b.page.locator('.social-chat-search').getByRole('button', { name: '搜索', exact: true }).click();
    await expect(feed).toContainText('找到 0 条消息');
    await expect(feed.locator('[data-message-id]')).toHaveCount(0);
    await b.page.evaluate(({ oldText, attachmentName, oldId, downloadUrl, thumbnailUrl }) => {
      const state = window as unknown as { searchHiddenContentShown: boolean; searchHiddenContentObserver: MutationObserver };
      state.searchHiddenContentShown = false;
      const forbiddenText = (value: string | null) => Boolean(value && (value.includes(oldText) || value.includes(attachmentName) || value === downloadUrl || value === thumbnailUrl || value === oldId));
      const forbiddenNode = (node: Node) => {
        if (forbiddenText(node.textContent)) return true;
        const elements = node instanceof Element ? [node, ...node.querySelectorAll('*')] : [];
        return elements.some(element => element.getAttribute('data-message-id') === oldId || ['href', 'src'].some(key => forbiddenText(element.getAttribute(key))));
      };
      const pane = document.querySelector('.social-chat-pane')!;
      state.searchHiddenContentShown = forbiddenNode(pane);
      state.searchHiddenContentObserver = new MutationObserver(records => {
        // Also inspect removed nodes and prior text/attribute values: a brief insert
        // followed by removal in the same batch must not escape the assertion.
        if (forbiddenNode(pane) || records.some(record => forbiddenText(record.oldValue) || forbiddenNode(record.target) || [...record.addedNodes, ...record.removedNodes].some(forbiddenNode))) state.searchHiddenContentShown = true;
      });
      state.searchHiddenContentObserver.observe(pane, { childList: true, subtree: true, characterData: true, characterDataOldValue: true, attributes: true, attributeOldValue: true, attributeFilter: ['href', 'src', 'data-message-id'] });
    }, { oldText, attachmentName, oldId: oldMessage.id, downloadUrl: attachment.downloadUrl, thumbnailUrl: attachment.thumbnailUrl });
    let captured!: () => void, completed!: () => void, capturedAt = 0, fulfilledAt = 0, released = false;
    let capturedSearches = 0, membershipReadsAfterRelease = 0, capturedBytes = 0, capturedSha256 = '';
    const received = new Promise<void>(resolve => { captured = resolve; });
    const held = new Promise<void>(resolve => { release = () => { released = true; resolve(); }; });
    const finished = new Promise<void>(resolve => { completed = resolve; });
    b.page.on('request', request => { if (released && request.method() === 'GET' && new URL(request.url()).pathname === `/api/social/conversations/${group.id}`) membershipReadsAfterRelease++; });
    searchUrl = `**/api/social/conversations/${group.id}/messages?q=*`;
    await b.page.route(searchUrl, async route => {
      capturedSearches++;
      const response = await route.fetch(); expect(response.status()).toBe(200);
      const bytes = await response.body(), authorized = JSON.parse(bytes.toString('utf8'));
      expect(authorized.items.map((message: any) => message.id).sort()).toEqual([oldMessage.id, newMessage.id].sort());
      expect(authorized.items.find((message: any) => message.id === oldMessage.id).attachments[0].id).toBe(attachment.id);
      expect(authorized.items.find((message: any) => message.id === newMessage.id).reply).toMatchObject({ hidden: false, text: oldText });
      capturedBytes = bytes.length; capturedSha256 = createHash('sha256').update(bytes).digest('hex'); capturedAt = Date.now();
      captured(); await held;
      // Release the actual authorized response bytes, without rewriting its JSON.
      await route.fulfill({ response, body: bytes }); fulfilledAt = Date.now(); completed();
    });
    await b.page.getByLabel('搜索当前对话', { exact: true }).fill(keyword);
    await b.page.locator('.social-chat-search').getByRole('button', { name: '搜索', exact: true }).click();
    await received;
    await expect(feed).toContainText('找到 0 条消息');
    await call(page, `/social/conversations/${group.id}/members/${b.profile.userId}/history/revoke`, {});
    release(); await finished;
    // This bounds only the fixture's response hold; social search has no fixed 15s deadline.
    expect(fulfilledAt - capturedAt).toBeLessThan(15000);
    await expect.poll(() => membershipReadsAfterRelease).toBeGreaterThan(0);
    await expect(feed).toContainText(newText);
    await expect(feed.locator('[data-message-id]')).toHaveCount(1);
    await expect(feed.locator(`[data-message-id="${newMessage.id}"]`)).toBeVisible();
    await expect(feed.locator('.social-reply')).toHaveText('引用的消息当前不可查看');
    await expect(feed).not.toContainText(oldText);
    await expect(feed).not.toContainText(attachmentName);
    await expect(feed.locator('.social-message-files')).toHaveCount(0);
    await expect(b.page.getByLabel('搜索当前对话', { exact: true })).toHaveValue('');
    const latest = await call<any>(b.page, `/social/conversations/${group.id}/messages`);
    expect(latest.items.map((message: any) => message.id)).toEqual([newMessage.id]);
    expect(latest.items[0].reply.hidden).toBe(true);
    for (const url of [attachment.downloadUrl, attachment.thumbnailUrl]) expect(await b.page.evaluate(async url => (await fetch(url)).status, url)).toBe(404);
    expect(await b.page.evaluate(() => (window as unknown as { searchHiddenContentShown: boolean }).searchHiddenContentShown)).toBe(false);
    expect(capturedSearches).toBe(1); expect(capturedBytes).toBeGreaterThan(0);
    await testInfo.attach('search-history-revocation-proof', { body: JSON.stringify({ delayedAuthorizedResponses: capturedSearches, capturedStatus: 200, capturedBytes, capturedSha256, releasedOriginalBytes: true, releaseDelayMs: fulfilledAt - capturedAt, blockedEventRequests, membershipReadsAfterRelease, hiddenContentReappeared: false, retainedMessages: 1, replyHidden: true, attachmentDownloadAndThumbnailStatus: 404, aiPosts: ai.length }), contentType: 'application/json' });
    expect(errors).toEqual([]); expect(ai).toEqual([]);
  } finally {
    release();
    if (searchUrl) await b.page.unroute(searchUrl);
    await b.page.evaluate(() => (window as unknown as { searchHiddenContentObserver?: MutationObserver }).searchHiddenContentObserver?.disconnect()).catch(() => {});
    await b.context.close();
  }
});

test('恢复旧阅读位置期间收回历史，迟到分页不能重现旧正文；退出清除位置', async ({ page, browser }, testInfo) => {
  test.setTimeout(120000);
  const errors: string[] = [], ai: string[] = [];
  await ownerLogin(page);
  const suffix = Date.now().toString().slice(-7), peerName = '阅读撤权乙' + suffix;
  const b = await joinAccount(page, browser, peerName);
  for (const target of [page, b.page]) {
    target.on('pageerror', error => errors.push(error.message));
    target.on('request', request => { if (request.method() === 'POST' && /\/runs$|\/requests\/[^/]+\/confirm$/.test(new URL(request.url()).pathname)) ai.push(request.url()); });
  }
  // Simulate an interrupted event connection: restoration must recheck rights without an event.
  await b.page.route('**/api/social/events', route => route.abort('failed'));
  let release = () => {};
  try {
    await friend(page, b.page, b.profile.tongzhouId);
    const group = await call(page, '/social/conversations', { kind: 'group', title: '阅读位置历史群' + suffix, inviteeIds: [b.profile.userId], clientId: crypto.randomUUID() });
    let anchorId = '';
    for (let index = 0; index < 125; index++) {
      const message = await call(page, `/social/conversations/${group.id}/messages`, { clientId: crypto.randomUUID(), text: `授权前旧消息 ${index}`, attachmentIds: [] });
      if (index === 34) anchorId = message.id;
    }
    const invitation = (await call<any[]>(b.page, '/social/invitations')).find(item => item.conversationId === group.id);
    await call(b.page, `/social/invitations/${invitation.id}/accept`, {});
    await call(page, `/social/conversations/${group.id}/messages`, { clientId: crypto.randomUUID(), text: '本次加入后仍然可看的消息', attachmentIds: [] });
    await call(page, `/social/conversations/${group.id}/members/${b.profile.userId}/history/grant`, {});
    const other = await call(b.page, '/social/conversations', { kind: 'group', title: '撤权时的另一会话' + suffix, inviteeIds: [], clientId: crypto.randomUUID() });
    await call(b.page, `/social/conversations/${other.id}/messages`, { clientId: crypto.randomUUID(), text: '另一会话不含原群历史', attachmentIds: [] });
    await b.page.reload();
    await b.page.getByRole('navigation').getByRole('button', { name: '消息', exact: true }).click();
    await b.page.locator('.social-conversation-row').filter({ hasText: group.title }).click();
    await expect(b.page.getByLabel('社交聊天消息')).toBeEnabled();
    await b.page.getByRole('button', { name: '查看更早消息', exact: true }).click();
    const anchor = b.page.locator(`[data-message-id="${anchorId}"]`);
    await expect(anchor).toBeAttached();
    await anchor.evaluate(element => {
      const parent = element.closest('.social-message-feed')!;
      parent.scrollTop += element.getBoundingClientRect().top - parent.getBoundingClientRect().top + 20;
      parent.dispatchEvent(new Event('scroll'));
    });
    await b.page.locator('.social-conversation-row').filter({ hasText: other.title }).click();
    await expect(b.page.locator('.social-message-feed')).toContainText('另一会话不含原群历史');
    let captured!: () => void;
    const received = new Promise<void>(resolve => { captured = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    let restoredPages = 0;
    const pageUrl = `**/api/social/conversations/${group.id}/messages?before=*&limit=100`;
    await b.page.route(pageUrl, async route => {
      restoredPages++;
      const response = await route.fetch(); captured(); await held; await route.fulfill({ response });
    });
    await b.page.evaluate(() => {
      const state = window as unknown as { restoredHiddenHistory: boolean; restoredHistoryObserver: MutationObserver };
      state.restoredHiddenHistory = false;
      state.restoredHistoryObserver = new MutationObserver(() => {
        if (document.querySelector('.social-message-feed')?.textContent?.includes('授权前旧消息')) state.restoredHiddenHistory = true;
      });
      state.restoredHistoryObserver.observe(document.querySelector('.social-chat-pane')!, { childList: true, subtree: true, characterData: true });
    });
    await b.page.locator('.social-conversation-row').filter({ hasText: group.title }).click();
    await received;
    await call(page, `/social/conversations/${group.id}/members/${b.profile.userId}/history/revoke`, {});
    release();
    await expect(b.page.getByLabel('社交聊天消息')).toBeEnabled();
    await expect(b.page.locator('.social-message-feed')).toContainText('本次加入后仍然可看的消息');
    await expect(b.page.locator('.social-message-feed')).not.toContainText('授权前旧消息');
    await expect(anchor).toHaveCount(0);
    expect(await b.page.evaluate(() => (window as unknown as { restoredHiddenHistory: boolean }).restoredHiddenHistory)).toBe(false);
    expect(restoredPages).toBe(1);
    expect((await call<any>(b.page, `/social/conversations/${group.id}/messages`)).items.map((message: any) => message.text)).toEqual(['本次加入后仍然可看的消息']);
    await b.page.unroute(pageUrl);
    await b.page.getByRole('navigation').getByRole('button', { name: '退出', exact: true }).click();
    await expect(b.page.getByRole('heading', { name: '欢迎回来', exact: true })).toBeVisible();
    expect(await b.page.evaluate(() => Object.keys(sessionStorage).filter(key => key.startsWith('tongzhou-social-')))).toEqual([]);
    await b.page.getByLabel('用户名', { exact: true }).fill(peerName);
    await b.page.getByLabel('密码', { exact: true }).fill('social12');
    await b.page.getByRole('button', { name: '登录', exact: true }).click();
    await b.page.getByRole('navigation').getByRole('button', { name: '消息', exact: true }).click();
    await b.page.locator('.social-conversation-row').filter({ hasText: group.title }).click();
    await expect(b.page.locator('.social-message-feed')).toContainText('本次加入后仍然可看的消息');
    await expect(b.page.locator('.social-message-feed')).not.toContainText('授权前旧消息');
    await testInfo.attach('reading-history-revocation-proof', { body: JSON.stringify({ anchorId, delayedPages: restoredPages, eventConnectionInterrupted: true, recheckedMembership: true, hiddenBodyReappeared: false, logoutStorageCleared: true, aiPosts: ai.length }), contentType: 'application/json' });
    expect(errors).toEqual([]); expect(ai).toEqual([]);
  } finally { release(); await b.context.close(); }
});

test('删除、重加与拉黑：旧私聊不丢失，关系提示及时失效，共同群和项目保持独立', async ({ page, browser }, testInfo) => {
  test.setTimeout(120000);
  await ownerLogin(page);
  const suffix = Date.now().toString().slice(-7);
  const b = await joinAccount(page, browser, '关系乙' + suffix), c = await joinAccount(page, browser, '关系丙' + suffix);
  const card = page.getByRole('dialog', { name: '同舟名片', exact: true });
  const own = await call(page, '/social/profile');
  const openCard = async () => {
    await page.getByRole('navigation', { name: '工作区导航' }).getByRole('button', { name: '好友', exact: true }).click();
    await page.getByLabel('搜索准确同舟号').fill(b.profile.tongzhouId);
    await page.getByRole('button', { name: '搜索同舟号', exact: true }).click();
    await expect(card).toBeVisible();
  };
  const mutualState = async (canSend: boolean, count: number) => {
    const a = await call<any[]>(page, '/social/conversations');
    const pair = a.filter(x => x.kind === 'direct' && x.userIds.includes(b.profile.userId));
    expect(pair).toHaveLength(1);
    const peer = await call(b.page, `/social/conversations/${pair[0].id}`);
    expect(pair[0].canSend).toBe(canSend); expect(peer.canSend).toBe(canSend);
    const old = await call(page, `/social/conversations/${pair[0].id}/messages`);
    expect(old.items).toHaveLength(count);
    return pair[0].id;
  };
  let releaseFirstList = () => {};
  try {
    let mutationCompleted = false, readsAfterMutation = 0;
    let firstCaptured!: () => void, secondDelivered!: () => void, firstDelivered!: () => void;
    const captured = new Promise<void>(resolve => { firstCaptured = resolve; });
    const newer = new Promise<void>(resolve => { secondDelivered = resolve; });
    const older = new Promise<void>(resolve => { firstDelivered = resolve; });
    const held = new Promise<void>(resolve => { releaseFirstList = resolve; });
    const requestsUrl = '**/api/social/friend-requests', friendsUrl = '**/api/social/friends';
    await page.route(requestsUrl, async route => {
      if (route.request().method() !== 'POST') { await route.continue(); return; }
      const response = await route.fetch(); mutationCompleted = true;
      await route.fulfill({ response });
    });
    await page.route(friendsUrl, async route => {
      if (!mutationCompleted) { await route.continue(); return; }
      const order = ++readsAfterMutation, response = await route.fetch();
      if (order === 1) { firstCaptured(); await held; await route.fulfill({ response }); firstDelivered(); }
      else { await route.fulfill({ response }); secondDelivered(); }
    });
    await openCard(); await card.getByRole('button', { name: '添加好友', exact: true }).click();
    await captured; await newer;
    await expect(page.locator('.social-request').filter({ hasText: b.profile.nickname })).toContainText('等待对方接受');
    // Prove the action is still awaiting the held read, rather than holding an
    // unrelated event read after an already completed action.
    await expect(card.getByRole('button', { name: '取消已发申请', exact: true })).toBeDisabled();
    await expect(page.getByText('好友申请已发出。', { exact: true })).toHaveCount(0);
    releaseFirstList(); await older;
    await expect(page.getByText('好友申请已发出。', { exact: true })).toBeVisible();
    await page.unroute(requestsUrl); await page.unroute(friendsUrl);
    await testInfo.attach('overlapping-friend-refresh', { body: JSON.stringify({ readsAfterMutation, actionPendingBeforeOlderRelease: true, olderResponseReleasedAfterNewer: true, successNoticeVisible: true, realMutation: true }), contentType: 'application/json' });
    await b.page.getByRole('navigation', { name: '工作区导航' }).getByRole('button', { name: '好友', exact: true }).click();
    await b.page.locator('.social-request').filter({ hasText: own.nickname }).getByRole('button', { name: '接受', exact: true }).click();
    await expect(b.page.getByText('已成为好友，可以开始聊天。', { exact: true })).toBeVisible();
    await expect(page.getByText('好友申请已发出。', { exact: true })).toHaveCount(0);
    await card.getByRole('button', { name: '关闭同舟名片', exact: true }).click();
    await openCard(); await card.getByRole('button', { name: '开始聊天', exact: true }).click();
    await text(page, '【关系回归】删除好友后仍应保留这句旧消息');
    const cid = await mutualState(true, 1);
    // Explicit HTTP setup of common spaces, separate from the UI lifecycle under test.
    const group = await call(page, '/social/conversations', { kind: 'group', title: '共同群' + suffix, inviteeIds: [b.profile.userId], clientId: crypto.randomUUID() });
    const invite = (await call<any[]>(b.page, '/social/invitations')).find(x => x.conversationId === group.id);
    await call(b.page, `/social/invitations/${invite.id}/accept`, {});
    const project = await call(page, '/projects', { name: '共同项目' + suffix, visibility: 'shared' });
    const pi = await call(page, `/projects/${project.id}/user-invitations`, { targetUserId: b.profile.userId, clientId: crypto.randomUUID() });
    await call(b.page, `/social/project-invitations/${pi.id}/accept`, {});
    const members = await call(page, `/projects/${project.id}/members`);
    await openCard(); await card.getByRole('button', { name: '删除好友', exact: true }).click();
    await page.getByRole('dialog', { name: '删除好友', exact: true }).getByRole('button', { name: '取消', exact: true }).click();
    expect(await mutualState(true, 1)).toBe(cid);
    await card.getByRole('button', { name: '删除好友', exact: true }).click();
    await page.getByRole('dialog', { name: '删除好友', exact: true }).getByRole('button', { name: '确认删除好友', exact: true }).click();
    await expect(card.getByRole('button', { name: '添加好友', exact: true })).toBeVisible();
    expect(await mutualState(false, 1)).toBe(cid);
    await expect(b.page.getByText('已成为好友，可以开始聊天。', { exact: true })).toHaveCount(0);
    await card.getByRole('button', { name: '添加好友', exact: true }).click();
    await expect(page.getByText('好友申请已发出。', { exact: true })).toBeVisible();
    await card.getByRole('button', { name: '关闭同舟名片', exact: true }).click();
    await b.page.getByRole('navigation', { name: '工作区导航' }).getByRole('button', { name: '好友', exact: true }).click();
    await b.page.locator('.social-request').filter({ hasText: own.nickname }).getByRole('button', { name: '接受', exact: true }).click();
    await expect(b.page.getByText('已成为好友，可以开始聊天。', { exact: true })).toBeVisible();
    await expect(page.getByText('好友申请已发出。', { exact: true })).toHaveCount(0);
    await openCard(); await card.getByRole('button', { name: '开始聊天', exact: true }).click();
    await expect(page.locator('.social-message-feed').getByText('【关系回归】删除好友后仍应保留这句旧消息', { exact: true })).toBeVisible();
    await text(page, '【关系回归】重新加好友后接着聊天');
    expect(await mutualState(true, 2)).toBe(cid);
    await openCard(); await card.getByRole('button', { name: '拉黑', exact: true }).click();
    await page.getByRole('dialog', { name: '拉黑', exact: true }).getByRole('button', { name: '取消', exact: true }).click();
    expect(await mutualState(true, 2)).toBe(cid);
    await card.getByRole('button', { name: '拉黑', exact: true }).click();
    await page.getByRole('dialog', { name: '拉黑', exact: true }).getByRole('button', { name: '确认拉黑', exact: true }).click();
    await expect(card.getByRole('button', { name: '解除拉黑', exact: true })).toBeVisible();
    expect(await mutualState(false, 2)).toBe(cid);
    await expect(b.page.getByText('已成为好友，可以开始聊天。', { exact: true })).toHaveCount(0);
    for (const actor of [page, b.page]) {
      expect((await call(actor, `/social/conversations/${group.id}`)).canSend).toBe(true);
      expect(await call(actor, `/projects/${project.id}/members`)).toEqual(members);
      await expect(call(actor, `/social/conversations/${cid}/messages`, { clientId: crypto.randomUUID(), text: '禁止的私信', attachmentIds: [] })).rejects.toThrow('409');
      await expect(call(actor, '/social/friend-requests', { targetUserId: actor === page ? b.profile.userId : own.userId, clientId: crypto.randomUUID() })).rejects.toThrow('409');
    }
    await expect(call(c.page, `/social/conversations/${cid}/messages`)).rejects.toThrow('404');
    await card.getByRole('button', { name: '解除拉黑', exact: true }).click();
    await expect(card.getByRole('button', { name: '添加好友', exact: true })).toBeVisible();
    expect(await mutualState(false, 2)).toBe(cid);
    expect((await call(page, '/social/friends')).blocked).toEqual([]);
    expect((await call(b.page, '/social/friends')).friends).toEqual([]);
  } finally { releaseFirstList(); await b.context.close(); await c.context.close(); }
});
