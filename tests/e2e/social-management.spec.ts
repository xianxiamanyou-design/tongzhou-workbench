import { test, expect, type Page, type Browser, type APIRequestContext } from '@playwright/test';
import { randomUUID, createHash } from 'node:crypto';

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
  await page.getByLabel('用户名').fill('小明'); await page.getByLabel('密码').fill('ab12cd');
  await page.getByRole('button', { name: setup ? '创建账号' : '登录', exact: true }).click();
  await expect(page.getByRole('navigation', { name: '工作区导航' })).toBeVisible();
}
async function invited(owner: Page, browser: Browser, name: string) {
  const invitation = await api(owner.request, '/account-invitations', { label: name });
  const context = await browser.newContext();
  const response = await context.request.post('/api/account-invitations/accept', { data: { token: invitation.token, username: name, password: 'management-only-test-password' } });
  expect(response.ok(), await response.text()).toBe(true);
  const profile = await api(context.request, '/social/profile');
  const request = await api(owner.request, '/social/friend-requests', { targetUserId: profile.userId, clientId: randomUUID() });
  await api(context.request, `/social/friend-requests/${request.id}/accept`, {});
  const page = await context.newPage(); await page.goto('/');
  await expect(page.getByRole('navigation', { name: '工作区导航' })).toBeVisible();
  return { context, page, profile };
}
async function openGroup(page: Page, title: string) {
  await page.getByRole('navigation').getByRole('button', { name: '消息', exact: true }).click();
  await page.locator('.social-conversation-row').filter({ hasText: title }).click();
  await expect(page.getByLabel('社交聊天消息')).toBeEnabled();
}
async function message(page: Page, text: string) {
  await page.getByLabel('社交聊天消息').fill(text);
  await page.locator('.social-composer').getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.social-message-text').filter({ hasText: text })).toBeVisible();
}
function watchAI(page: Page) {
  const calls: string[] = [], errors: string[] = [];
  page.on('request', request => { if (request.method() === 'POST' && /\/runs$|\/requests\/[^/]+\/confirm$/.test(new URL(request.url()).pathname)) calls.push(new URL(request.url()).pathname); });
  page.on('pageerror', error => errors.push(error.message));
  return { calls, errors };
}

test('群管理真实页面：任命管理员、自有好友邀请、转让群主、移除和解散保留可读历史', async ({ page, browser }, testInfo) => {
  test.setTimeout(90000); page.setDefaultTimeout(10000);
  await ownerLogin(page);
  const suffix = Date.now().toString().slice(-7);
  const manager = await invited(page, browser, '管理舟友' + suffix), member = await invited(page, browser, '普通舟友' + suffix);
  const ownerWatch = watchAI(page), managerWatch = watchAI(manager.page), memberWatch = watchAI(member.page);
  try {
    const friendRequest = await api(manager.context.request, '/social/friend-requests', { targetUserId: member.profile.userId, clientId: randomUUID() });
    await api(member.context.request, `/social/friend-requests/${friendRequest.id}/accept`, {});
    const group = await api(page.request, '/social/conversations', { kind: 'group', title: '真实群管理' + suffix, inviteeIds: [manager.profile.userId], clientId: randomUUID() });
    await manager.page.getByRole('navigation').getByRole('button', { name: '消息', exact: true }).click();
    await manager.page.locator('.social-request').filter({ hasText: group.title }).getByRole('button', { name: '接受邀请', exact: true }).click();
    await expect(manager.page.getByLabel('社交聊天消息')).toBeEnabled();
    await openGroup(page, group.title);
    await page.getByRole('button', { name: '展开会话详情' }).click();
    const managerRow = page.locator('.social-member').filter({ hasText: manager.profile.nickname });
    await managerRow.getByRole('button', { name: '设为管理员', exact: true }).click();
    await expect(managerRow.getByRole('button', { name: '取消管理员', exact: true })).toBeEnabled();
    await manager.page.getByRole('button', { name: '展开会话详情' }).click();
    await expect(manager.page.getByRole('button', { name: '邀请好友入群', exact: true })).toBeVisible();
    await manager.page.getByRole('button', { name: '邀请好友入群', exact: true }).click();
    const dialog = manager.page.getByRole('dialog', { name: '邀请好友入群', exact: true });
    await expect(dialog.getByRole('checkbox')).toHaveCount(1);
    await dialog.getByLabel(member.profile.nickname, { exact: true }).check();
    await dialog.getByRole('button', { name: '发送群聊邀请', exact: true }).click();
    await expect(dialog).toBeHidden();
    await member.page.getByRole('navigation').getByRole('button', { name: '消息', exact: true }).click();
    await member.page.locator('.social-request').filter({ hasText: group.title }).getByRole('button', { name: '接受邀请', exact: true }).click();
    await expect(member.page.getByLabel('社交聊天消息')).toBeEnabled();
    await message(page, '移除和解散前的共同记录');
    await expect(manager.page.locator('.social-message-text')).toContainText('移除和解散前的共同记录');
    await expect(member.page.locator('.social-message-text')).toContainText('移除和解散前的共同记录');
    await managerRow.getByRole('button', { name: '转让群主', exact: true }).click();
    const transferDialog = page.getByRole('dialog', { name: '转让群主', exact: true });
    await expect(transferDialog).toBeVisible();
    await transferDialog.getByRole('button', { name: '取消', exact: true }).click();
    await expect(transferDialog).toBeHidden();
    const cancelledTransfer = await api(page.request, `/social/conversations/${group.id}`);
    expect(cancelledTransfer.ownerId).toBe('local-owner');
    expect(cancelledTransfer.members.find((m: any) => m.userId === 'local-owner').role).toBe('owner');
    expect(cancelledTransfer.members.find((m: any) => m.userId === manager.profile.userId).role).toBe('admin');
    await managerRow.getByRole('button', { name: '转让群主', exact: true }).click();
    await expect(transferDialog).toBeVisible();
    await transferDialog.getByRole('button', { name: '确认转让群主', exact: true }).click();
    await expect(transferDialog).toBeHidden();
    await expect(manager.page.getByRole('button', { name: '解散群聊', exact: true })).toBeEnabled();
    await expect(page.getByRole('button', { name: '解散群聊', exact: true })).toHaveCount(0);
    const transferred = await api(page.request, `/social/conversations/${group.id}`);
    expect(transferred.ownerId).toBe(manager.profile.userId);
    expect(transferred.members.find((m: any) => m.userId === 'local-owner').role).toBe('admin');
    await manager.page.locator('.social-member').filter({ hasText: member.profile.nickname }).getByRole('button', { name: '移出群聊', exact: true }).click();
    const removeDialog = manager.page.getByRole('dialog', { name: '移出群聊', exact: true });
    await expect(removeDialog).toBeVisible();
    await removeDialog.getByRole('button', { name: '确认移出群聊', exact: true }).click();
    await expect(removeDialog).toBeHidden();
    await expect(manager.page.locator('.social-member')).toHaveCount(2);
    expect((await member.context.request.get(`/api/social/conversations/${group.id}/messages`)).status()).toBe(404);
    await manager.page.getByRole('button', { name: '解散群聊', exact: true }).click();
    const dissolveDialog = manager.page.getByRole('dialog', { name: '解散群聊', exact: true });
    await expect(dissolveDialog).toBeVisible();
    await dissolveDialog.getByRole('button', { name: '确认解散群聊', exact: true }).click();
    await expect(dissolveDialog).toBeHidden();
    await expect(manager.page.getByLabel('社交聊天消息')).toBeDisabled();
    await expect(page.getByLabel('社交聊天消息')).toBeDisabled();
    expect((await api(page.request, `/social/conversations/${group.id}/messages`)).items.map((m: any) => m.text)).toContain('移除和解散前的共同记录');
    expect((await api(manager.context.request, `/social/conversations/${group.id}/messages`)).items.map((m: any) => m.text)).toContain('移除和解散前的共同记录');
    expect((await member.context.request.get(`/api/social/conversations/${group.id}`)).status()).toBe(404);
    const finalGroup = await api(page.request, `/social/conversations/${group.id}`);
    expect(finalGroup.dissolvedAt).toBeTruthy();
    expect([...ownerWatch.calls, ...managerWatch.calls, ...memberWatch.calls]).toEqual([]);
    expect([...ownerWatch.errors, ...managerWatch.errors, ...memberWatch.errors]).toEqual([]);
    await testInfo.attach('group-management-final-state', { body: JSON.stringify({ ownerId: finalGroup.ownerId, members: finalGroup.members.map((m: any) => ({ userId: m.userId, role: m.role })), dissolved: !!finalGroup.dissolvedAt, removedMemberStatus: 404, retainedText: true, aiPosts: 0 }, null, 2), contentType: 'application/json' });
  } finally { await manager.context.close(); await member.context.close(); }
});

test('旧群无权访问和迟到阅读失败不串到新对话，当前无权访问仍显示', async ({ page, browser }) => {
  test.setTimeout(90000); page.setDefaultTimeout(10000);
  await ownerLogin(page);
  const suffix = Date.now().toString().slice(-7);
  const peer = await invited(page, browser, '提示舟友' + suffix);
  let releaseRead = () => {};
  try {
    const ownerProfile = await api(page.request, '/social/profile');
    const group = await api(page.request, '/social/conversations', { kind: 'group', title: '提示原群' + suffix, inviteeIds: [peer.profile.userId], clientId: randomUUID() });
    const invitation = (await api(peer.context.request, '/social/invitations')).find((item: any) => item.conversationId === group.id);
    await api(peer.context.request, `/social/invitations/${invitation.id}/accept`, {});
    const direct = await api(page.request, '/social/conversations', { kind: 'direct', userId: peer.profile.userId, clientId: randomUUID() });
    await api(page.request, `/social/conversations/${direct.id}/messages`, { clientId: randomUUID(), text: '迟到回执验证', attachmentIds: [] });
    const other = await api(peer.context.request, '/social/conversations', { kind: 'group', title: '提示新群' + suffix, inviteeIds: [], clientId: randomUUID() });
    await openGroup(peer.page, group.title);
    await api(page.request, `/social/conversations/${group.id}/members/${peer.profile.userId}/remove`, {});
    await expect(peer.page.getByRole('alert').filter({ hasText: '记录不存在或无权访问' })).toBeVisible();
    await expect(peer.page.getByRole('heading', { name: '暂时无法打开对话' })).toBeVisible();
    // Selecting the same failed conversation must not erase the real failure.
    await peer.page.getByRole('button', { name: '重新打开对话', exact: true }).click();
    await expect(peer.page.getByRole('alert').filter({ hasText: '记录不存在或无权访问' })).toBeVisible();
    let arrived!: () => void;
    const readArrived = new Promise<void>(resolve => { arrived = resolve; });
    const release = new Promise<void>(resolve => { releaseRead = resolve; });
    await peer.page.route(`**/api/social/conversations/${direct.id}/read`, async route => {
      arrived(); await release;
      await route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: '原对话回执已失效' }) });
    });
    await peer.page.locator('.social-conversation-row').filter({ hasText: ownerProfile.nickname }).click();
    await expect(peer.page.getByLabel('社交聊天消息')).toBeEnabled();
    await expect(peer.page.getByRole('alert')).toHaveCount(0);
    await readArrived;
    await openGroup(peer.page, other.title);
    const late = peer.page.waitForResponse(response => new URL(response.url()).pathname === `/api/social/conversations/${direct.id}/read` && response.status() === 404);
    releaseRead(); await late;
    // Flush the released request and React's resulting frame before inspecting.
    await peer.page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(peer.page.getByRole('alert')).toHaveCount(0);
    await expect(peer.page.getByLabel('社交聊天消息')).toBeEnabled();
  } finally { releaseRead(); await peer.context.close(); }
});

test('TXT和CSV仅明确预览确认后转成固定资料，取消不创建；Tab和Esc恢复焦点且零AI', async ({ page }, testInfo) => {
  test.setTimeout(90000); page.setDefaultTimeout(10000);
  await ownerLogin(page);
  const watch = watchAI(page), suffix = Date.now().toString().slice(-7);
  const group = await api(page.request, '/social/conversations', { kind: 'group', title: '纯文本固定资料' + suffix, inviteeIds: [], clientId: randomUUID() });
  await openGroup(page, group.title);
  const textContent = '中文文本的明确内容：只转存我选中的资料。\n';
  const csvContent = '姓名,事项\n小明,页面验收\n';
  await page.locator('.social-hidden-file').setInputFiles([
    { name: '中文资料.txt', mimeType: 'text/plain', buffer: Buffer.from(textContent) },
    { name: '事项清单.csv', mimeType: 'text/csv', buffer: Buffer.from(csvContent) },
  ]);
  await expect(page.locator('.social-upload').filter({ hasText: '待发送，仅你可见' })).toHaveCount(2);
  await message(page, '需要确认转存的消息');
  const row = page.locator('.social-message').filter({ hasText: '需要确认转存的消息' });
  await row.getByRole('checkbox').check();
  const opener = page.getByRole('button', { name: '整理到工作项目', exact: true });
  const beforeIds = (await api(page.request, '/projects')).map((p: any) => p.id).sort();
  const projectName = '文件转存项目' + suffix;
  async function selectForPreview() {
    await opener.focus(); await page.keyboard.press('Enter');
    const panel = page.getByRole('dialog', { name: '一起工作', exact: true });
    await expect(panel).toBeVisible();
    await panel.getByLabel('项目名称', { exact: true }).fill(projectName);
    await panel.getByRole('checkbox', { name: '中文资料.txt（纯文本）', exact: true }).check();
    await panel.getByRole('checkbox', { name: '事项清单.csv（纯文本）', exact: true }).check();
    return panel;
  }
  let panel = await selectForPreview();
  const focused = new Set<string>();
  const focusStates: { dialog: string | null; body: boolean; documentFocused: boolean; target: string }[] = [];
  for (let index = 0; index < 18; index++) {
    await page.keyboard.press('Tab');
    const state = await page.evaluate(() => {
      const element = document.activeElement as HTMLElement;
      return { dialog: element.closest('dialog')?.getAttribute('aria-label') ?? null, body: element === document.body, documentFocused: document.hasFocus(), target: element.tagName + ':' + (element.getAttribute('aria-label') ?? element.getAttribute('type') ?? '') };
    });
    focusStates.push(state); if (state.dialog) focused.add(state.target);
  }
  await testInfo.attach('native-modal-tab-focus', { body: JSON.stringify(focusStates, null, 2), contentType: 'application/json' });
  // Native Chrome may move keyboard focus to browser chrome at the cycle edge.
  // No focus may reach an interactive background element in the application.
  expect(focusStates.every(state => state.dialog === '一起工作' || (state.body && !state.documentFocused))).toBe(true);
  expect(focused.size).toBeGreaterThan(1);
  await panel.getByRole('button', { name: '查看预览', exact: true }).click();
  await expect(panel.locator('.social-work-source')).toContainText(textContent.trim());
  await expect(panel.locator('.social-work-source')).toContainText(csvContent.trim());
  await expect(panel.locator('.social-work-source')).toContainText('需要确认转存的消息');
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(opener).toBeFocused();
  expect((await api(page.request, '/projects')).map((p: any) => p.id).sort()).toEqual(beforeIds);
  expect((await api(page.request, `/social/conversations/${group.id}/messages`)).items).toHaveLength(1);
  panel = await selectForPreview();
  await panel.getByRole('button', { name: '查看预览', exact: true }).click();
  const previewContent = await panel.locator('.social-work-source').textContent();
  expect(previewContent).toBeTruthy();
  await panel.getByRole('button', { name: '确认创建或邀请', exact: true }).click();
  await expect(panel).toContainText('项目已准备好');
  await expect(panel).toContainText('选中的聊天内容已保存为固定项目资料');
  const project = (await api(page.request, '/projects')).find((p: any) => p.name === projectName);
  expect(project.visibility).toBe('shared');
  const sources = await api(page.request, `/projects/${project.id}/sources`);
  expect(sources).toHaveLength(1);
  expect(sources[0].content).toBe(previewContent);
  expect(sources[0].hash).toBe(createHash('sha256').update(previewContent!).digest('hex'));
  expect(watch.calls).toEqual([]); expect(watch.errors).toEqual([]);
  await testInfo.attach('fixed-text-source-and-keyboard', { body: JSON.stringify({ projectId: project.id, sourceId: sources[0].id, hash: sources[0].hash, previewMatched: true, cancelCreatedProjects: 0, tabFocusInsideDialog: true, distinctFocusTargets: focused.size, escapeRestoredOpener: true, aiPosts: watch.calls.length }, null, 2), contentType: 'application/json' });
});

test('私人项目一起工作先说明历史开放，取消保留私人状态，确认并接受后读取原固定资料', async ({ page, browser }, testInfo) => {
  test.setTimeout(90000); page.setDefaultTimeout(10000);
  await ownerLogin(page);
  const suffix = Date.now().toString().slice(-7), peer = await invited(page, browser, '项目好友' + suffix);
  const ownerWatch = watchAI(page), peerWatch = watchAI(peer.page);
  try {
    const project = await api(page.request, '/projects', { name: '私人转共享' + suffix, visibility: 'private' });
    const source = await api(page.request, `/projects/${project.id}/sources`, { name: '原私人固定资料.md', content: '这份原有资料将在明确确认、朋友接受后开放。' });
    const task = await api(page.request, '/tasks', { projectId: project.id, kind: 'document', title: '原私人文稿' + suffix, goal: '保留固定原稿', criteria: '准确权限和父版本', developer: 'codex', reviewer: 'codex' });
    const firstVersion = await api(page.request, `/tasks/${task.id}/manual-version`, { content: '# 原私人文稿\n未调用AI的原稿。' });
    const group = await api(page.request, '/social/conversations', { kind: 'group', title: '项目协商' + suffix, inviteeIds: [peer.profile.userId], clientId: randomUUID() });
    const invitation = (await api(peer.context.request, '/social/invitations')).find((i: any) => i.conversationId === group.id);
    await api(peer.context.request, `/social/invitations/${invitation.id}/accept`, {});
    await openGroup(page, group.title);
    const opener = page.locator('.social-chat-header').getByRole('button', { name: '一起工作', exact: true });
    async function preparePrivate() {
      await opener.focus(); await page.keyboard.press('Enter');
      const panel = page.getByRole('dialog', { name: '一起工作', exact: true });
      await panel.getByRole('combobox', { name: '工作项目', exact: true }).selectOption('existing');
      await panel.getByRole('combobox', { name: '选择项目', exact: true }).selectOption(project.id);
      await expect(panel.getByRole('checkbox', { name: peer.profile.nickname, exact: true })).toBeChecked();
      await panel.getByRole('button', { name: '查看预览', exact: true }).click();
      await expect(panel.locator('.social-work-disclosure')).toContainText('原有项目聊天、任务、资料和成果会向接受邀请的成员开放');
      await expect(panel.getByRole('button', { name: '确认转共享并邀请', exact: true })).toBeVisible();
      return panel;
    }
    let panel = await preparePrivate();
    await page.keyboard.press('Escape');
    await expect(panel).toBeHidden(); await expect(opener).toBeFocused();
    expect((await api(page.request, '/projects')).find((p: any) => p.id === project.id).visibility).toBe('private');
    expect((await api(page.request, '/social/project-invitations')).filter((i: any) => i.projectId === project.id)).toEqual([]);
    expect((await peer.context.request.get(`/api/projects/${project.id}/sources`)).status()).toBe(404);
    panel = await preparePrivate();
    await panel.getByRole('button', { name: '确认转共享并邀请', exact: true }).click();
    await expect(panel).toContainText('项目已准备好');
    await expect(panel).toContainText('已发送 1 份站内邀请');
    expect((await api(page.request, '/projects')).find((p: any) => p.id === project.id).visibility).toBe('shared');
    expect((await peer.context.request.get(`/api/projects/${project.id}/sources`)).status()).toBe(404);
    await peer.page.getByRole('navigation').getByRole('button', { name: '好友', exact: true }).click();
    await peer.page.locator('.social-request').filter({ hasText: project.name }).getByRole('button', { name: '接受并打开项目', exact: true }).click();
    await expect(peer.page.locator('.project-tree')).toContainText(project.name);
    const visibleSources = await api(peer.context.request, `/projects/${project.id}/sources`);
    expect(visibleSources).toHaveLength(1);
    expect({ id: visibleSources[0].id, hash: visibleSources[0].hash, content: visibleSources[0].content }).toEqual({ id: source.id, hash: source.hash, content: source.content });
    const members = await api(page.request, `/projects/${project.id}/members`);
    expect(members.map((m: any) => m.id).sort()).toEqual(['local-owner', peer.profile.userId].sort());
    async function openManualEditor() {
      const sharedName = (await api(peer.context.request, '/session')).user.workspaceNames?.shared ?? '星织处';
      await peer.page.getByRole('navigation').getByRole('button', { name: sharedName, exact: true }).click();
      const block = peer.page.locator(`[data-project-id="${project.id}"]`);
      await block.getByRole('button', { name: project.name, exact: true }).click();
      const toggle = block.locator('.tree-toggle');
      if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
      await block.locator('.tree-task-row').filter({ hasText: task.title }).locator('.tree-child').click();
      await peer.page.locator('#workspace-work').getByRole('button', { name: '成果', exact: true }).click();
      const fold = peer.page.locator('.edit-fold');
      if (!(await fold.evaluate(element => element.hasAttribute('open')))) await fold.locator('summary').click();
      await expect(peer.page.getByLabel('文稿草稿')).toBeVisible();
      return fold;
    }
    let edit = await openManualEditor();
    await expect(edit.getByRole('button', { name: '保存新版本', exact: true })).toBeDisabled();
    await expect(peer.page.getByLabel('文稿草稿')).toHaveAttribute('readonly', '');
    await expect(edit.getByRole('status')).toContainText('授予写入许可');
    expect((await api(peer.context.request, `/tasks/${task.id}`)).canSaveManualVersion).toBe(false);
    const grant = await api(page.request, `/projects/${project.id}/work-access`);
    await api(page.request, `/projects/${project.id}/work-access`, { revision: grant.revision, writerIds: [peer.profile.userId] });
    // Reload intentionally checks the current authoritative permission. This
    // case does not claim that every already-open tab refreshes automatically.
    await peer.page.reload(); edit = await openManualEditor();
    await expect(edit.getByRole('button', { name: '保存新版本', exact: true })).toBeEnabled();
    await expect(peer.page.getByLabel('文稿草稿')).not.toHaveAttribute('readonly', '');
    expect((await api(peer.context.request, `/tasks/${task.id}`)).canSaveManualVersion).toBe(true);
    await edit.getByRole('button', { name: '以所选版本开始编辑', exact: true }).click();
    await peer.page.getByLabel('文稿草稿').fill('# 好友明确获许可后修订\n保留原稿并准确续接。');
    await edit.getByRole('button', { name: '保存新版本', exact: true }).click();
    await expect.poll(async () => (await api(peer.context.request, `/tasks/${task.id}`)).versions.length).toBe(2);
    const revised = await api(peer.context.request, `/tasks/${task.id}`);
    expect(revised.versions[0].id).toBe(firstVersion.id);
    expect(revised.versions[0].hash).toBe(firstVersion.hash);
    expect(revised.versions[1].parentId).toBe(firstVersion.id);
    expect(revised.versions[1].authorId).toBe(peer.profile.userId);
    const currentGrant = await api(page.request, `/projects/${project.id}/work-access`);
    await api(page.request, `/projects/${project.id}/work-access`, { revision: currentGrant.revision, writerIds: [] });
    await peer.page.reload(); edit = await openManualEditor();
    await expect(edit.getByRole('button', { name: '保存新版本', exact: true })).toBeDisabled();
    await expect(peer.page.getByLabel('文稿草稿')).toHaveAttribute('readonly', '');
    const finalDetail = await api(peer.context.request, `/tasks/${task.id}`);
    expect(finalDetail.canSaveManualVersion).toBe(false);
    expect(finalDetail.versions).toHaveLength(2);
    expect([...ownerWatch.calls, ...peerWatch.calls]).toEqual([]);
    expect([...ownerWatch.errors, ...peerWatch.errors]).toEqual([]);
    await testInfo.attach('private-project-explicit-sharing', { body: JSON.stringify({ projectId: project.id, originalSourceId: source.id, originalHash: source.hash, originalBytesPreserved: true, previewCancelledWithoutGrant: true, accessBeforeAccept: 404, acceptedMembers: members.length, manualReadOnlyInitially: true, explicitGrantSavedVersion: revised.versions[1].id, accurateParentId: firstVersion.id, revokedEditingAfterReload: true, preservedVersions: finalDetail.versions.length, aiPosts: 0 }, null, 2), contentType: 'application/json' });
  } finally { await peer.context.close(); }
});
