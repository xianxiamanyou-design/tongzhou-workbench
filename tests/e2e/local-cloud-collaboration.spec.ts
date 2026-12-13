import {test, expect, type Locator, type Page} from '@playwright/test';
import {randomUUID} from 'node:crypto';

type Session={user:{id:string;username:string};csrf:string};
type Draft={content:string;revision:number;stateVector:string;canWrite:boolean};
type Version={id:string;files:{path:string;content:string}[]};
async function get<T>(page:Page,path:string):Promise<T>{
  const response=await page.request.get('/api'+path);expect(response.ok(),await response.text()).toBe(true);return response.json();
}
async function post<T=any>(page:Page,path:string,data:unknown):Promise<T>{
  const session=await get<Session>(page,'/session');
  const response=await page.request.post('/api'+path,{headers:{'x-relay-csrf':session.csrf},data});
  expect(response.ok(),await response.text()).toBe(true);return response.json();
}
async function ownerLogin(page:Page){
  await page.goto('/');await expect(page.getByLabel('用户名')).toBeVisible();
  const first=await page.getByRole('heading',{name:'建立你的账号',exact:true}).isVisible();
  if(first)await page.getByLabel('一次性凭证').fill('E2E-ONLY-BOOTSTRAP-TOKEN-32-CHARS');
  await page.getByLabel('用户名').fill('小明');await page.getByLabel('密码').fill('ab12cd');
  await page.getByRole('button',{name:first?'创建账号':'登录',exact:true}).click();
  await expect(page.getByRole('navigation',{name:'工作区导航'})).toBeVisible();
}
const shared=(page:Page)=>page.getByRole('region',{name:'多人共同文稿',exact:true});
const editor=(page:Page)=>shared(page).locator('.shared-draft-editor .cm-content');
async function openDraft(page:Page,projectName:string,title:string,navigate=true){
  if(navigate)await page.goto('/');
  const tree=page.getByRole('navigation',{name:'项目会话列表'});
  await tree.locator('.tree-project').filter({hasText:projectName}).click();
  await tree.getByRole('button',{name:title,exact:true}).click();
  await expect(page.getByLabel('AI 工作消息',{exact:true})).toBeVisible();
  if(!await shared(page).isVisible())await page.getByRole('button',{name:'共同编辑',exact:true}).click();
  await expect(shared(page)).toBeVisible();
  await expect(shared(page).getByRole('status')).toContainText('已保存到共享服务');
}
async function append(page:Page,text:string){
  const field=editor(page);await expect(field).toHaveAttribute('contenteditable','true');
  await field.click();await field.press('ControlOrMeta+End');await page.keyboard.insertText('\n'+text);
}
const fixedText=(version:Version)=>version.files.find(file=>file.path==='document.md')!.content;
async function containsAll(field:Locator,values:string[]){for(const value of values)await expect(field).toContainText(value);}

test('本地云端协作：三账号共同编辑、固定稿与AI草稿分开，离线稿本人确认后追加，撤权关闭旧连接',async({page,browser},testInfo)=>{
  test.setTimeout(90000);
  await page.setViewportSize({width:1440,height:1000});await ownerLogin(page);
  const origin=new URL(page.url()).origin,suffix=Date.now().toString().slice(-8);
  const projectName='三人共同文稿验收'+suffix,title='共同编写的计划'+suffix;
  const project=await post<{id:string}>(page,'/projects',{name:projectName,visibility:'shared'});
  const before=await get<{usage:{runs:number}}>(page,'/home');
  const contexts=await Promise.all([browser.newContext({baseURL:origin,viewport:{width:1440,height:1000}}),browser.newContext({baseURL:origin,viewport:{width:1440,height:1000}})]);
  const [beta,gamma]=await Promise.all(contexts.map(context=>context.newPage()));
  const pageErrors:string[]=[];for(const tab of [page,beta,gamma])tab.on('pageerror',error=>pageErrors.push(error.message));
  const sockets=new Map<Page,{closed:boolean}>();
  for(const tab of [page,beta,gamma])tab.on('websocket',socket=>{
    if(new URL(socket.url()).pathname!=='/api/shared-drafts/ws')return;
    const current={closed:false};sockets.set(tab,current);socket.on('close',()=>{current.closed=true;});
  });
  try{
    // Account creation and explicit work permission are fixture preparation.
    // Every document edit, save, recovery and read-only display below uses UI.
    const people:Session[]=[];
    for(const [index,tab]of [beta,gamma].entries()){
      const invite=await post<{token:string}>(page,`/projects/${project.id}/invitations`,{});
      const accepted=await tab.request.post('/api/invitations/accept',{data:{token:invite.token,username:(index?'协作丙':'协作乙')+suffix,password:'synthetic-collaboration-123'}});
      expect(accepted.ok(),await accepted.text()).toBe(true);people.push(await get<Session>(tab,'/session'));
    }
    const access=await get<{revision:number}>(page,`/projects/${project.id}/work-access`);
    await post(page,`/projects/${project.id}/work-access`,{revision:access.revision,writerIds:people.map(person=>person.user.id)});
    const work=await post<{id:string;taskId:string}>(page,`/projects/${project.id}/work-conversations`,{clientId:randomUUID(),title,kind:'document'});
    const seed='# 我们一起完成的计划\n原始资料保留，修改先看差异。';
    await post(page,`/tasks/${work.taskId}/manual-version`,{content:seed});
    await Promise.all([page,beta,gamma].map(tab=>openDraft(tab,projectName,title)));
    const owner=await get<Session>(page,'/session'),names=[owner.user.username,...people.map(person=>person.user.username)];
    for(const tab of [page,beta,gamma])await containsAll(shared(tab).locator('.shared-draft-presence'),names);
    const aiDraft='这是尚未发送的AI要求：先保留原文，再提出修订建议。';
    await page.getByLabel('AI 工作消息',{exact:true}).fill(aiDraft);
    const edits=['负责人补充：保留原文件。','协作乙补充：中文输入可以合并。','协作丙补充：成果先核对再采纳。'];
    await Promise.all([page,beta,gamma].map((tab,index)=>append(tab,edits[index]!)));
    for(const tab of [page,beta,gamma]){await containsAll(editor(tab),edits);await expect(shared(tab).getByRole('status')).toContainText('已保存到共享服务');}
    const merged=await get<Draft>(page,`/tasks/${work.taskId}/shared-draft`);
    for(const text of edits)expect(merged.content.split(text)).toHaveLength(2);
    expect(merged.content).toContain(seed);

    // Fixed output is made through the visible button. No model is requested.
    const savedResponse=page.waitForResponse(response=>new URL(response.url()).pathname===`/api/tasks/${work.taskId}/manual-version`&&response.request().method()==='POST');
    await shared(page).getByRole('button',{name:'保存固定版本',exact:true}).click();
    const saved=await savedResponse;expect(saved.ok(),await saved.text()).toBe(true);const fixed=await saved.json() as Version;
    expect(fixedText(fixed)).toBe(merged.content);await expect(page.getByLabel('AI 工作消息',{exact:true})).toHaveValue(aiDraft);
    const afterFixed='固定稿之后继续共同编辑，不能覆盖刚保存的成果。';await append(beta,afterFixed);
    await expect(editor(page)).toContainText(afterFixed);
    await page.reload();await openDraft(page,projectName,title,false);
    await containsAll(editor(page),[...edits,afterFixed]);await expect(page.getByLabel('AI 工作消息',{exact:true})).toHaveValue(aiDraft);
    let detail=await get<{versions:Version[];runs:unknown[]}>(page,`/tasks/${work.taskId}`);
    expect(fixedText(detail.versions.find(version=>version.id===fixed.id)!)).toBe(merged.content);
    expect(detail.runs).toHaveLength(0);

    // A real offline browser edit persists locally; a fresh connection never
    // replays it. The person must inspect and explicitly append the recovery.
    const offline='离线时只存在本人电脑的修改';
    await contexts[0]!.setOffline(true);
    await expect(shared(beta).getByRole('status')).toContainText('连接已断开');
    await append(beta,offline);await expect(editor(beta)).toContainText(offline);
    expect((await get<Draft>(page,`/tasks/${work.taskId}/shared-draft`)).content).not.toContain(offline);
    await contexts[0]!.setOffline(false);await beta.reload();await openDraft(beta,projectName,title,false);
    await expect(shared(beta)).toContainText('发现本人上次本地草稿，尚未加入共同文稿');
    await expect(editor(beta)).not.toContainText(offline);
    expect((await get<Draft>(page,`/tasks/${work.taskId}/shared-draft`)).content).not.toContain(offline);
    await shared(beta).getByRole('button',{name:'查看并处理',exact:true}).click();
    const recovered=shared(beta).getByLabel('待处理的本人本地草稿',{exact:true});await expect(recovered).toHaveValue(new RegExp(offline));
    const reviewed='本人已经检查，确认追加这条离线补充。';await recovered.fill(reviewed);
    expect((await get<Draft>(page,`/tasks/${work.taskId}/shared-draft`)).content).not.toContain(reviewed);
    await shared(beta).getByRole('button',{name:'复核权限并追加本地稿',exact:true}).click();
    await expect(editor(page)).toContainText(reviewed);await expect(shared(beta).getByRole('status')).toContainText('已保存到共享服务');
    await expect(shared(beta).getByLabel('待处理的本人本地草稿',{exact:true})).toHaveCount(0);

    // The current contract binds every socket to the project work-access
    // revision. Any permission edit closes all old sockets, including owners.
    // Keep that safety boundary: still-authorized people explicitly recheck.
    const oldSockets=[page,beta,gamma].map(tab=>sockets.get(tab));
    for(const socket of oldSockets)expect(socket).toEqual({closed:false});
    const latestAccess=await get<{revision:number}>(page,`/projects/${project.id}/work-access`);
    await post(page,`/projects/${project.id}/work-access`,{revision:latestAccess.revision,writerIds:[people[0]!.user.id]});
    await expect.poll(()=>oldSockets.every(socket=>socket!.closed)).toBe(true);
    for(const tab of [page,beta,gamma])await expect(shared(tab).getByRole('status')).toContainText('连接已断开');
    const denied='已撤权的旧页面不准发布这句话';await append(gamma,denied);
    await expect(editor(gamma)).toContainText(denied);await expect(shared(gamma).getByRole('button',{name:'保存固定版本',exact:true})).toBeDisabled();
    const beforeRecheck=await get<Draft>(page,`/tasks/${work.taskId}/shared-draft`);expect(beforeRecheck.content).not.toContain(denied);
    await Promise.all([page,beta].map(async tab=>{
      await shared(tab).getByRole('button',{name:'复核并重新连接',exact:true}).click();
      await expect(shared(tab).getByRole('status')).toContainText('已保存到共享服务');
      await expect(editor(tab)).toHaveAttribute('contenteditable','true');
      await expect(editor(tab)).not.toContainText(denied);
    }));
    expect((await get<Draft>(page,`/tasks/${work.taskId}/shared-draft`)).content).toBe(beforeRecheck.content);
    const boundary='撤权后的合法修改仍能保存。';await append(page,boundary);await expect(editor(beta)).toContainText(boundary);
    await expect(shared(page).getByRole('status')).toContainText('已保存到共享服务');
    expect((await get<Draft>(page,`/tasks/${work.taskId}/shared-draft`)).content).not.toContain(denied);
    await shared(gamma).getByRole('button',{name:'复核并重新连接',exact:true}).click();
    await expect(shared(gamma)).toContainText('当前只有阅读权限');await expect(editor(gamma)).toHaveAttribute('contenteditable','false');
    await expect(editor(gamma)).toContainText(boundary);await expect(editor(gamma)).not.toContainText(denied);
    detail=await get<{versions:Version[];runs:unknown[]}>(page,`/tasks/${work.taskId}`);
    expect(fixedText(detail.versions.find(version=>version.id===fixed.id)!)).toBe(merged.content);expect(detail.runs).toHaveLength(0);
    expect(await get<unknown[]>(page,`/projects/${project.id}/requests`)).toHaveLength(0);
    expect((await get<{usage:{runs:number}}>(page,'/home')).usage.runs).toBe(before.usage.runs);
    await expect(page.getByLabel('AI 工作消息',{exact:true})).toHaveValue(aiDraft);expect(pageErrors).toEqual([]);
    await testInfo.attach('三账号共同编辑及固定稿隔离',{body:await page.screenshot(),contentType:'image/png'});
  }finally{await Promise.all(contexts.map(context=>context.close()));}
});
