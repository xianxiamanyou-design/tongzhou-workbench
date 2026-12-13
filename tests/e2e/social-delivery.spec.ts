import { test, expect, type Page } from '@playwright/test';
import { createHash } from 'node:crypto';
async function post(page:Page, path:string, body:unknown) {
  const session = await (await page.request.get('/api/session')).json();
  const r = await page.request.post('/api'+path,{headers:{'x-relay-csrf':session.csrf},data:body});
  expect(r.ok(), await r.text()).toBe(true); return r.json();
}
async function get(page:Page,path:string) { const r=await page.request.get('/api'+path); expect(r.ok(),await r.text()).toBe(true); return r.json(); }
test('好友共同工作：固定成果卡片打开准确版本，双方交付包一致，撤权后旧地址失效',async({page,browser})=>{
  test.setTimeout(90000);
  await page.goto('/'); const setup=await page.getByRole('heading',{name:'建立你的账号'}).isVisible();
  if(setup) await page.getByLabel('一次性凭证').fill('E2E-ONLY-BOOTSTRAP-TOKEN-32-CHARS');
  await page.getByLabel('用户名').fill('小明'); await page.getByLabel('密码').fill('ab12cd');
  await page.getByRole('button',{name:setup?'创建账号':'登录',exact:true}).click();
  await expect(page.getByRole('navigation',{name:'工作区导航'})).toBeVisible();
  const context=await browser.newContext(), peer=await context.newPage();
  try {
    const invite=await post(page,'/account-invitations',{label:'交付协作者'});
    await peer.goto(invite.linkPath); await peer.getByLabel('用户名').fill('交付乙'+Date.now().toString().slice(-7));
    await peer.getByLabel('密码').fill('social12'); await peer.getByRole('button',{name:'创建账号并加入同舟',exact:true}).click();
    await expect(peer.getByRole('navigation',{name:'工作区导航'})).toBeVisible();
    const p=await get(peer,'/social/profile');
    const friend=await post(page,'/social/friend-requests',{targetUserId:p.userId,clientId:crypto.randomUUID()});
    await post(peer,`/social/friend-requests/${friend.id}/accept`,{});
    const dm=await post(page,'/social/conversations',{kind:'direct',userId:p.userId,clientId:crypto.randomUUID()});
    const preview=await post(page,'/social/work/preview',{mode:'new',name:'好友固定成果交付',userIds:[p.userId],conversationId:dm.id,shareCard:true});
    const work=await post(page,`/social/work/previews/${preview.id}/confirm`,{confirmed:true});
    await post(peer,`/social/project-invitations/${work.invitations[0].id}/accept`,{});
    const body={projectId:work.project.id,kind:'document',title:'共同文稿',goal:'说明好友协作',criteria:'准确保留父版本',developer:'codex',reviewer:'codex'};
    // A newly invited friend can read but cannot initiate AI work through legacy endpoints.
    const s=await get(peer,'/session');
    expect((await peer.request.post('/api/tasks',{headers:{'x-relay-csrf':s.csrf},data:body})).status()).toBe(403);
    const task=await post(page,'/tasks',body);
    const first=await post(page,`/tasks/${task.id}/manual-version`,{content:'# 好友协作\n这是固定的原稿。'});
    await post(page,'/connections/agent-connection-codex/update',{projectIds:[work.project.id]});
    await post(page,'/connections/agent-connection-codex/check',{});
    const request=await post(page,`/tasks/${task.id}/requests`,{requestId:crypto.randomUUID(),role:'revise',versionId:first.id,connectionId:'agent-connection-codex',model:'simulated-a',feedback:'补充协作说明',useSkill:false});
    await post(page,`/requests/${request.id}/confirm`,{});
    await expect.poll(async()=> (await get(page,`/tasks/${task.id}`)).versions.length).toBe(2);
    const detail=await get(page,`/tasks/${task.id}`), second=detail.versions[1];
    expect(second.parentId).toBe(first.id); expect(detail.runs[0].simulated).toBe(true);
    await post(page,`/tasks/${task.id}/adopt`,{versionId:second.id,expectedAdoptedVersionId:null});
    const exported=await post(page,`/tasks/${task.id}/export`,{});
    // Deliberately share v1 while v2 is latest and adopted: opening must retain v1.
    await post(page,`/social/conversations/${dm.id}/messages`,{clientId:crypto.randomUUID(),text:'请看原稿',workCard:{kind:'version',projectId:work.project.id,taskId:task.id,versionId:first.id,title:'原稿'}});
    await peer.getByRole('navigation').getByRole('button',{name:'消息',exact:true}).click();
    await peer.locator('.social-conversation-row').filter({hasText:'小明'}).click();
    await peer.getByRole('button',{name:/^固定成果 /}).click();
    await expect(peer.getByLabel('查看文稿版本')).toHaveValue(first.id);
    const a=await page.request.get(exported.downloadUrl),b=await peer.request.get(exported.downloadUrl);
    expect(a.ok()).toBe(true);expect(b.ok()).toBe(true);
    expect(createHash('sha256').update(await a.body()).digest('hex')).toBe(createHash('sha256').update(await b.body()).digest('hex'));
    await post(page,`/projects/${work.project.id}/members/${p.userId}/remove`,{});
    expect((await peer.request.get(exported.downloadUrl)).status()).toBe(404);
    expect((await peer.request.get(`/api/tasks/${task.id}`)).status()).toBe(404);
  } finally { await context.close(); }
});
