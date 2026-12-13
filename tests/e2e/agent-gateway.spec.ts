import { test, expect, type Page, type APIRequestContext } from '@playwright/test';
import { randomBytes, randomUUID } from 'node:crypto';

async function login(page: Page, path = '/agent') {
  await page.goto(path);
  await expect(page.getByLabel('用户名')).toBeVisible();
  const setup = await page.getByRole('heading', { name: '建立你的账号' }).isVisible();
  if (setup) await page.getByLabel('一次性凭证').fill('E2E-ONLY-BOOTSTRAP-TOKEN-32-CHARS');
  await page.getByLabel('用户名').fill('小明');
  await page.getByLabel('密码').fill('ab12cd');
  await page.getByRole('button', { name: setup ? '创建账号' : '登录', exact: true }).click();
  await expect(page.getByRole('navigation', { name: '工作区导航' })).toBeVisible();
}
async function get(page: Page, path: string) {
  const result = await page.request.get(`/api${path}`);
  expect(result.ok(), await result.text()).toBe(true);
  return result.json();
}
async function post(page: Page, path: string, data: unknown) {
  const session = await get(page, '/session');
  const result = await page.request.post(`/api${path}`, { headers: { 'x-relay-csrf': session.csrf }, data });
  expect(result.ok(), await result.text()).toBe(true);
  return result.json();
}
async function machine(request: APIRequestContext, path: string, data: unknown, secret?: string) {
  const result = await request.post(`/api/agent/v1${path}`, { headers: secret ? { authorization: `Bearer ${secret}` } : {}, data });
  expect(result.ok(), await result.text()).toBe(true);
  return result.json();
}

test('统一接入：登录返回、一次授权、固定父版本任务与外部草稿导入（Mac页面合成，零模型）', async ({ page, context, request }, testInfo) => {
  test.setTimeout(60000);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await login(page);
  await expect(page).toHaveURL(/\/agent$/);
  await expect(page.getByRole('heading', { name: '添加 Agent', exact: true })).toBeVisible();
  const project = await post(page, '/projects', { name: '统一接入页面验收', visibility: 'private' });
  const task = await post(page, '/tasks', { projectId: project.id, kind: 'document', title: '外部协作文稿', goal: '说明统一接入', criteria: '准确保留父版本', developer: 'codex', reviewer: 'codex' });
  const original = await post(page, `/tasks/${task.id}/manual-version`, { content: '# 原稿\n同舟接入说明。' });
  const runsBefore = (await get(page, `/tasks/${task.id}`)).runs.length;
  await page.getByRole('button', { name: '刷新接入状态', exact: true }).click();
  await page.getByRole('checkbox', { name: '统一接入页面验收', exact: true }).check();
  await page.getByLabel('连接昵称', { exact: true }).fill('页面合成外部 Agent');
  const prepared = page.waitForResponse(response => response.url().endsWith('/api/agent-access/enrollments') && response.request().method() === 'POST');
  await page.getByRole('button', { name: '授权并复制接入提示词', exact: true }).click();
  const enrollment = await (await prepared).json();
  await expect(page.getByLabel('专属接入提示词')).toHaveValue(enrollment.prompt);
  await page.getByRole('button', { name: '复制接入提示词', exact: true }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(enrollment.prompt);
  expect(Date.parse(enrollment.expiresAt) - Date.now()).toBeLessThanOrEqual(15 * 60_000);
  expect(enrollment.projectIds).toEqual([project.id]);
  expect(await page.evaluate(() => JSON.stringify({ local: localStorage, session: sessionStorage }))).not.toContain(enrollment.token);
  expect(page.url()).not.toContain(enrollment.token);
  const secret = randomBytes(32).toString('hex');
  const identity = await machine(request, '/enrollments/claim', { enrollmentId: enrollment.enrollmentId, token: enrollment.token, clientId: randomUUID(), clientSecret: secret, platform: 'darwin' });
  await page.getByRole('button', { name: '清除页面中的提示词', exact: true }).click();
  await expect(page.getByLabel('专属接入提示词')).toHaveCount(0);
  await page.getByRole('button', { name: '刷新接入状态', exact: true }).click();
  const connection = page.locator('.gateway-connection').filter({ hasText: '页面合成外部 Agent' });
  await expect(connection).toContainText('外部协作已连接');
  await expect(connection).toContainText('同舟主动调用：未支持');
  await connection.getByRole('button', { name: '交给它一个文稿任务', exact: true }).click();
  await page.getByLabel('选择文稿任务').selectOption(task.id);
  await page.getByLabel('本次要求', { exact: true }).fill('在原稿后补充简单易懂的使用步骤。');
  await page.getByRole('button', { name: '预览交付任务', exact: true }).click();
  const preview = page.getByRole('group', { name: '确认交付文稿任务', exact: true });
  await expect(preview).toContainText(original.id);
  expect((await get(page, '/agent-access/overview')).jobs.filter((job: any) => job.taskId === task.id)).toHaveLength(0);
  await preview.getByRole('button', { name: '返回修改', exact: true }).click();
  expect((await get(page, '/agent-access/overview')).jobs.filter((job: any) => job.taskId === task.id)).toHaveLength(0);
  await page.getByRole('button', { name: '预览交付任务', exact: true }).click();
  await preview.getByRole('button', { name: '确认交付，等待 Agent 领取', exact: true }).click();
  await expect(page.getByRole('region', { name: '外部任务进度' })).toContainText('等待 Agent 领取');
  const jobs = (await get(page, '/agent-access/overview')).jobs.filter((job: any) => job.taskId === task.id);
  expect(jobs).toHaveLength(1);
  expect(jobs[0]).toMatchObject({ connectionId: identity.connection.id, parentVersionId: original.id, parentHash: original.hash });
  const claimed = await machine(request, `/tasks/${jobs[0].id}/claim`, { requestId: randomUUID() }, secret);
  const submission = { leaseId: claimed.leaseId, submissionId: randomUUID(), content: '# 修订稿\n同舟接入说明。\n先选择项目，再把提示词交给 Agent。', summary: '补充使用步骤', reportedModel: '页面合成客户端', reportedChecks: ['自述：已检查中文'] };
  await machine(request, `/tasks/${jobs[0].id}/submit`, submission, secret);
  await machine(request, `/tasks/${jobs[0].id}/submit`, submission, secret);
  await page.getByRole('button', { name: '刷新接入状态', exact: true }).click();
  const proposals = page.getByRole('region', { name: '收到的外部成果' });
  await expect(proposals.locator('article')).toHaveCount(1);
  await expect(proposals).toContainText('同舟未据此判定测试通过');
  await proposals.getByText('查看提交正文', { exact: true }).click();
  await expect(proposals).toContainText('先选择项目，再把提示词交给 Agent。');
  await proposals.getByRole('button', { name: '导入为固定版本（不采纳）', exact: true }).click();
  await expect(proposals).toContainText('已导入固定版本');
  const detail = await get(page, `/tasks/${task.id}`);
  expect(detail.versions).toHaveLength(2);
  expect(detail.versions[1].parentId).toBe(original.id);
  expect(detail.versions[1].test.status).toBe('not_run');
  expect(detail.task.adoptedVersionId).toBeFalsy();
  expect(detail.runs).toHaveLength(runsBefore);
  await page.screenshot({ path: testInfo.outputPath('agent-gateway-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('agent-gateway-narrow.png'), fullPage: true });
  await connection.getByRole('button', { name: '撤销此连接', exact: true }).click();
  await page.getByRole('group', { name: '确认撤销连接' }).getByRole('button', { name: '确认撤销', exact: true }).click();
  await expect(connection).toContainText('已撤销');
  const denied = await request.get('/api/agent/v1/identity', { headers: { authorization: `Bearer ${secret}` } });
  expect(denied.status()).toBe(401);
  expect(errors).toEqual([]);
});

test('统一接入提示词在刷新、离开和退出后清除；OAuth登录返回保留准确申请（页面合成）', async ({ page }) => {
  await login(page);
  const project = await post(page, '/projects', { name: '临时接入提示词隔离', visibility: 'private' });
  await page.getByRole('button', { name: '刷新接入状态', exact: true }).click();
  await page.getByRole('checkbox', { name: project.name, exact: true }).check();
  await page.getByRole('button', { name: '授权并复制接入提示词', exact: true }).click();
  await expect(page.getByLabel('专属接入提示词')).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: '添加 Agent', exact: true })).toBeVisible();
  await expect(page.getByLabel('专属接入提示词')).toHaveCount(0);
  await page.getByRole('checkbox', { name: project.name, exact: true }).check();
  await page.getByRole('button', { name: '授权并复制接入提示词', exact: true }).click();
  await expect(page.getByLabel('专属接入提示词')).toBeVisible();
  await page.getByRole('button', { name: '准备本机执行', exact: true }).click();
  await expect(page).toHaveURL(/#connections\/add$/);
  await page.getByRole('button', { name: '返回上一个界面', exact: true }).click();
  await expect(page).toHaveURL(/\/agent$/);
  await expect(page.getByLabel('专属接入提示词')).toHaveCount(0);
  await page.getByRole('checkbox', { name: project.name, exact: true }).check();
  await page.getByRole('button', { name: '授权并复制接入提示词', exact: true }).click();
  await expect(page.getByLabel('专属接入提示词')).toBeVisible();
  await page.getByRole('button', { name: '退出', exact: true }).click();
  await expect(page.getByLabel('专属接入提示词')).toHaveCount(0);
  const oauthId = randomUUID();
  await page.route(`**/api/agent-access/oauth/${oauthId}`, route => route.fulfill({ json: { clientName: '合成 MCP 客户端', redirectOrigin: 'https://client.example.test', requestedScopes: ['project.read'], expiresAt: new Date(Date.now() + 300_000).toISOString() } }));
  await login(page, `/agent?oauth_request=${oauthId}`);
  await expect(page).toHaveURL(new RegExp(`/agent\\?oauth_request=${oauthId}$`));
  await expect(page.getByRole('heading', { name: '授权 MCP 客户端', exact: true })).toBeVisible();
  await expect(page.getByText('合成 MCP 客户端', { exact: true })).toBeVisible();
  await expect(page.getByRole('checkbox', { name: /提交成果草稿/ })).toHaveCount(0);
  await page.getByRole('checkbox', { name: project.name, exact: true }).check();
  await expect(page.getByRole('button', { name: '确认授权并返回客户端', exact: true })).toBeEnabled();
});

test('待领取任务与待核实提示必须由本人确认停止后取消（待核实显示合成，取消走真实接口）', async ({ page, request }) => {
  await login(page);
  const project = await post(page, '/projects', { name: '外部任务核实取消', visibility: 'private' });
  const task = await post(page, '/tasks', { projectId: project.id, kind: 'document', title: '核实后可重新交付', goal: '测试停止确认', criteria: '不会声称远程停止', developer: 'codex', reviewer: 'codex' });
  const enrollment = await post(page, '/agent-access/enrollments', { name: '停止核实合成 Agent', agentLabel: '合成客户端', projectIds: [project.id], scopes: ['project.read', 'task.claim', 'progress.write', 'result.submit'] });
  const identity = await machine(request, '/enrollments/claim', { enrollmentId: enrollment.enrollmentId, token: enrollment.token, clientId: randomUUID(), clientSecret: randomBytes(32).toString('hex'), platform: 'darwin' });
  const assign = () => post(page, '/agent-access/jobs', { connectionId: identity.connection.id, taskId: task.id, instruction: '合成核实任务，不运行模型', requestId: randomUUID() });
  const first = await assign();
  await page.getByRole('button', { name: '刷新接入状态', exact: true }).click();
  const jobCard = page.locator('.gateway-jobs article').filter({ hasText: task.title });
  await jobCard.getByRole('button', { name: '核实并取消此任务', exact: true }).click();
  const confirmation = page.getByRole('group', { name: '核实外部任务已停止', exact: true });
  await expect(confirmation).toContainText('同舟无法远程停止这个外部 Agent');
  await expect(confirmation.getByRole('button', { name: '确认已停止，取消原任务', exact: true })).toBeDisabled();
  await confirmation.getByRole('button', { name: '暂不取消', exact: true }).click();
  expect((await get(page, '/agent-access/overview')).jobs.find((job: any) => job.id === first.id).state).toBe('pending');
  await jobCard.getByRole('button', { name: '核实并取消此任务', exact: true }).click();
  await confirmation.getByRole('checkbox').check();
  await confirmation.getByRole('button', { name: '确认已停止，取消原任务', exact: true }).click();
  await expect(jobCard).toContainText('已取消');
  const second = await assign();
  // The core tests exercise actual lease expiry. This route changes only the
  // presentation so the same confirmation can be checked without a 15m wait.
  await page.route('**/api/agent-access/overview', async route => {
    const value = await (await route.fetch()).json();
    value.jobs = value.jobs.map((job: any) => job.id === second.id && job.state === 'pending' ? { ...job, state: 'unknown', reason: '合成：中断后须先核实原任务' } : job);
    await route.fulfill({ json: value });
  });
  await page.getByRole('button', { name: '刷新接入状态', exact: true }).click();
  const unknown = jobCard.filter({ hasText: '结果待核实' });
  await unknown.getByRole('button', { name: '核实并取消此任务', exact: true }).click();
  await expect(confirmation.getByRole('checkbox')).not.toBeChecked();
  await expect(confirmation.getByRole('button', { name: '确认已停止，取消原任务', exact: true })).toBeDisabled();
  await confirmation.getByRole('checkbox').check();
  await confirmation.getByRole('button', { name: '确认已停止，取消原任务', exact: true }).click();
  await expect(unknown).toHaveCount(0);
  const result = await get(page, '/agent-access/overview');
  expect(result.jobs.find((job: any) => job.id === second.id).state).toBe('cancelled');
  expect(result.jobs.find((job: any) => job.id === first.id).state).toBe('cancelled');
  expect((await get(page, `/tasks/${task.id}`)).runs).toHaveLength(0);
});

async function authorizationFixture(page: Page, request: APIRequestContext, prefix: string, pendingJob = false) {
  await login(page);
  const original = await post(page, '/projects', { name: `${prefix}原项目`, visibility: 'private' });
  const added = await post(page, '/projects', { name: `${prefix}新项目`, visibility: 'private' });
  const scopes = ['project.read', 'task.claim', 'progress.write', 'result.submit'];
  const enrollment = await post(page, '/agent-access/enrollments', { name: `${prefix}原连接`, agentLabel: '合成客户端', projectIds: [original.id], scopes });
  const secret = randomBytes(32).toString('hex');
  const identity = await machine(request, '/enrollments/claim', { enrollmentId: enrollment.enrollmentId, token: enrollment.token, clientId: randomUUID(), clientSecret: secret, platform: 'darwin' });
  const task = await post(page, '/tasks', { projectId: original.id, kind: 'document', title: `${prefix}未领取任务`, goal: '合成授权变更检查', criteria: '不调用模型', developer: 'codex', reviewer: 'codex' });
  const assign = () => post(page, '/agent-access/jobs', { connectionId: identity.connection.id, taskId: task.id, instruction: '仅检查授权，不运行模型', requestId: randomUUID() });
  const job = pendingJob ? await assign() : undefined;
  await page.getByRole('button', { name: '刷新接入状态', exact: true }).click();
  const card = page.locator('.gateway-connection').filter({ hasText: `${prefix}原连接` });
  await expect(card).toBeVisible();
  return { original, added, scopes, identity, secret, task, job, assign, card, endpoint: `/api/agent-access/connections/${identity.connection.id}/authorization` };
}

test('原连接调整授权：编辑取消零请求，预览后准确取消待领取任务且身份保留（零模型）', async ({ page, request }, testInfo) => {
  const fixture = await authorizationFixture(page, request, '授权确认', true);
  const requests: unknown[] = [];
  page.on('request', value => { if (value.url().endsWith(fixture.endpoint) && value.method() === 'POST') requests.push(value.postDataJSON()); });
  const opener = fixture.card.getByRole('button', { name: '调整授权', exact: true });
  await opener.click();
  const editor = page.getByRole('region', { name: '调整连接授权', exact: true });
  await expect(editor.getByRole('heading', { name: '调整“授权确认原连接”的授权' })).toBeFocused();
  await editor.getByRole('checkbox', { name: fixture.original.name, exact: true }).uncheck();
  await editor.getByRole('checkbox', { name: fixture.added.name, exact: true }).check();
  await editor.getByRole('button', { name: '刷新授权范围', exact: true }).click();
  await expect(editor.getByRole('checkbox', { name: fixture.added.name, exact: true })).toBeChecked();
  await editor.getByRole('button', { name: '预览授权调整', exact: true }).click();
  const preview = editor.getByRole('group', { name: '预览授权调整', exact: true });
  await expect(preview).toContainText(fixture.original.name);
  await expect(preview).toContainText(fixture.added.name);
  await expect(preview).toContainText('将取消的待领取任务（1）');
  await expect(preview).toContainText(fixture.task.title);
  await preview.getByRole('button', { name: '返回修改', exact: true }).click();
  await expect(editor.getByRole('checkbox', { name: fixture.added.name, exact: true })).toBeChecked();
  await editor.getByRole('button', { name: '取消调整', exact: true }).click();
  await expect(opener).toBeFocused();
  expect(requests).toHaveLength(0);
  expect((await get(page, '/agent-access/overview')).jobs.find((job: any) => job.id === fixture.job.id).state).toBe('pending');
  await opener.click();
  await editor.getByRole('checkbox', { name: fixture.original.name, exact: true }).uncheck();
  await editor.getByRole('checkbox', { name: fixture.added.name, exact: true }).check();
  await editor.getByRole('button', { name: '预览授权调整', exact: true }).click();
  await expect(preview.getByRole('heading', { name: '核对原范围与新范围' })).toBeFocused();
  await page.screenshot({ path: testInfo.outputPath('agent-authorization-preview.png'), fullPage: true });
  await preview.getByRole('button', { name: '确认调整授权', exact: true }).evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
  await expect(editor).toHaveCount(0);
  await expect(opener).toBeFocused();
  expect(requests).toHaveLength(1);
  const overview = await get(page, '/agent-access/overview');
  expect(overview.connections.find((item: any) => item.id === fixture.identity.connection.id)).toMatchObject({ projectIds: [fixture.added.id], authorizationRevision: 1, state: 'active' });
  expect(overview.jobs.find((job: any) => job.id === fixture.job.id).state).toBe('cancelled');
  const identity = await request.get('/api/agent/v1/identity', { headers: { authorization: `Bearer ${fixture.secret}` } });
  expect(identity.status()).toBe(200);
  expect((await identity.json()).connection.id).toBe(fixture.identity.connection.id);
  expect((await get(page, `/tasks/${fixture.task.id}`)).runs).toHaveLength(0);
});

test('旧授权版本与待领取清单变化均拒绝原预览，编辑保留且需刷新重预览', async ({ page, request }) => {
  const fixture = await authorizationFixture(page, request, '授权过期');
  await fixture.card.getByRole('button', { name: '调整授权', exact: true }).click();
  const editor = page.getByRole('region', { name: '调整连接授权', exact: true });
  await editor.getByRole('checkbox', { name: fixture.original.name, exact: true }).uncheck();
  await editor.getByRole('checkbox', { name: fixture.added.name, exact: true }).check();
  await editor.getByRole('button', { name: '预览授权调整', exact: true }).click();
  await post(page, fixture.endpoint.slice(4), { projectIds: [fixture.original.id, fixture.added.id], scopes: fixture.scopes, expectedRevision: 0, expectedPendingJobIds: [], requestId: randomUUID() });
  await editor.getByRole('button', { name: '确认调整授权', exact: true }).click();
  await expect(editor.getByRole('alert')).toContainText('请刷新授权范围');
  await expect(editor.getByRole('checkbox', { name: fixture.added.name, exact: true })).toBeChecked();
  await editor.getByRole('button', { name: '刷新授权范围', exact: true }).click();
  await editor.getByRole('button', { name: '预览授权调整', exact: true }).click();
  const job = await fixture.assign();
  await editor.getByRole('button', { name: '确认调整授权', exact: true }).click();
  await expect(editor.getByRole('alert')).toContainText('请刷新授权范围');
  const overview = await get(page, '/agent-access/overview');
  expect(overview.connections.find((item: any) => item.id === fixture.identity.connection.id).authorizationRevision).toBe(1);
  expect(overview.jobs.find((item: any) => item.id === job.id).state).toBe('pending');
  expect((await get(page, `/tasks/${fixture.task.id}`)).runs).toHaveLength(0);
});

test('调整授权响应丢失仅由用户明确核对原请求，保留准确requestId和预览正文', async ({ page, request }) => {
  const fixture = await authorizationFixture(page, request, '授权丢响应');
  const bodies: any[] = [];
  await page.route(`**${fixture.endpoint}`, async route => {
    bodies.push(route.request().postDataJSON());
    const result = await route.fetch();
    expect(result.ok()).toBe(true);
    if (bodies.length === 1) await route.abort('failed');
    else await route.fulfill({ response: result });
  });
  await fixture.card.getByRole('button', { name: '调整授权', exact: true }).click();
  const editor = page.getByRole('region', { name: '调整连接授权', exact: true });
  await editor.getByRole('checkbox', { name: fixture.added.name, exact: true }).check();
  await editor.getByRole('button', { name: '预览授权调整', exact: true }).click();
  await editor.getByRole('button', { name: '确认调整授权', exact: true }).click();
  await expect(editor.getByRole('alert')).toContainText('未自动重发');
  await expect(editor.getByRole('button', { name: '返回修改', exact: true })).toBeDisabled();
  await expect(editor.getByRole('button', { name: '取消调整', exact: true })).toBeDisabled();
  expect(bodies).toHaveLength(1);
  await editor.getByRole('button', { name: '用同一请求核对结果', exact: true }).click();
  await expect(editor).toHaveCount(0);
  expect(bodies).toHaveLength(2);
  expect(bodies[1]).toEqual(bodies[0]);
  expect((await get(page, '/agent-access/overview')).connections.find((item: any) => item.id === fixture.identity.connection.id)).toMatchObject({ authorizationRevision: 1, state: 'active' });
});

test('调整授权的活动任务阻止、只读项目限制及窄屏键盘操作（状态展示合成）', async ({ page, request }, testInfo) => {
  const fixture = await authorizationFixture(page, request, '授权边界', true);
  let displayedState = 'claimed';
  // Only presentation is synthetic; backend authorization/race checks are also
  // exercised through real HTTP above and the dedicated backend tests.
  await page.route('**/api/agent-access/overview', async route => {
    const value = await (await route.fetch()).json();
    value.projects = value.projects.map((project: any) => project.id === fixture.added.id ? { ...project, canWrite: false } : project);
    value.jobs = value.jobs.map((job: any) => job.id === fixture.job.id ? { ...job, state: displayedState } : job);
    await route.fulfill({ json: value });
  });
  const refresh = page.getByRole('button', { name: '刷新接入状态', exact: true });
  for (const state of ['claimed', 'unknown', 'submitted']) {
    displayedState = state; await refresh.click();
    await expect(fixture.card.getByRole('button', { name: '调整授权', exact: true })).toBeDisabled();
    await expect(fixture.card).toContainText('请先处理这些任务');
  }
  displayedState = 'pending'; await refresh.click();
  await fixture.card.getByRole('button', { name: '调整授权', exact: true }).click();
  const editor = page.getByRole('region', { name: '调整连接授权', exact: true });
  const readOnlyProject = editor.getByRole('checkbox', { name: new RegExp(fixture.added.name) });
  await expect(readOnlyProject).toBeDisabled();
  for (const name of ['领取你交给它的任务', '回传工作进度', '提交成果草稿']) await editor.getByRole('checkbox', { name: new RegExp(`^${name}`) }).uncheck();
  await expect(readOnlyProject).toBeEnabled();
  await readOnlyProject.check();
  const projectRead = editor.getByRole('checkbox', { name: /^读取指定项目/ });
  await projectRead.uncheck();
  await expect(editor.getByRole('button', { name: '预览授权调整', exact: true })).toBeDisabled();
  await projectRead.check();
  await editor.getByRole('checkbox', { name: fixture.original.name, exact: true }).uncheck();
  await readOnlyProject.uncheck();
  await expect(editor.getByRole('button', { name: '预览授权调整', exact: true })).toBeDisabled();
  await readOnlyProject.check();
  await page.setViewportSize({ width: 390, height: 844 });
  await editor.getByRole('button', { name: '预览授权调整', exact: true }).focus();
  await page.keyboard.press('Enter');
  const preview = editor.getByRole('group', { name: '预览授权调整', exact: true });
  await expect(preview.getByRole('heading', { name: '核对原范围与新范围' })).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('agent-authorization-narrow.png'), fullPage: true });
  await preview.getByRole('button', { name: '返回修改', exact: true }).click();
  await expect(readOnlyProject).toBeChecked();
});

test('授权请求20秒无响应转待核实，保留原预览且不自动重发（浏览器时钟）', async ({ page, request }) => {
  const fixture = await authorizationFixture(page, request, '授权超时');
  await page.clock.install();
  const bodies: any[] = [];
  let arrived!: () => void, release!: () => void;
  const intercepted = new Promise<void>(resolve => { arrived = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const pattern = `**${fixture.endpoint}`;
  await page.route(pattern, async route => {
    bodies.push(route.request().postDataJSON()); arrived();
    // Deliberately provide no response. The production AbortController must
    // settle the browser fetch; the test does not reproduce its timeout logic.
    await held;
  });
  try {
    await fixture.card.getByRole('button', { name: '调整授权', exact: true }).click();
    const editor = page.getByRole('region', { name: '调整连接授权', exact: true });
    await editor.getByRole('checkbox', { name: fixture.added.name, exact: true }).check();
    await editor.getByRole('button', { name: '预览授权调整', exact: true }).click();
    await editor.getByRole('button', { name: '确认调整授权', exact: true }).click();
    await intercepted;
    await page.clock.fastForward(20_001);
    await expect(editor.getByRole('alert')).toContainText('未自动重发');
    await expect(editor.getByRole('button', { name: '用同一请求核对结果', exact: true })).toBeEnabled();
    await expect(editor.getByRole('button', { name: '返回修改', exact: true })).toBeDisabled();
    await expect(editor.getByRole('button', { name: '取消调整', exact: true })).toBeDisabled();
    await expect(fixture.card.getByRole('button', { name: '调整授权', exact: true })).toBeDisabled();
    expect(bodies).toHaveLength(1);
    expect(bodies[0].projectIds).toContain(fixture.added.id);
  } finally {
    release(); await page.unroute(pattern);
  }
});
