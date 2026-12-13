import {test,expect,type Page} from '@playwright/test';

async function login(page:Page){
  await page.setViewportSize({width:1440,height:900});await page.goto('/');
  const setup=await page.getByRole('heading',{name:'建立你的账号'}).isVisible();
  if(setup)await page.getByLabel('一次性凭证').fill('E2E-ONLY-BOOTSTRAP-TOKEN-32-CHARS');
  await page.getByLabel('用户名').fill('小明');await page.getByLabel('密码').fill('ab12cd');
  await page.getByRole('button',{name:setup?'创建账号':'登录',exact:true}).click();
  await expect(page.getByRole('navigation',{name:'工作区导航'})).toBeVisible();
}
async function api(page:Page,path:string,payload?:unknown){
  const session=await(await page.request.get('/api/session')).json();
  const response=payload===undefined?await page.request.get('/api'+path):await page.request.post('/api'+path,{headers:{'x-relay-csrf':session.csrf},data:payload});
  expect(response.ok(),await response.text()).toBe(true);return response.json();
}
async function project(page:Page,title:string){
  await page.getByRole('button',{name:'新建或加入项目'}).click();await page.getByLabel('新项目名称').fill(title);
  await page.getByRole('button',{name:'创建共享项目',exact:true}).click();
  await expect(page.getByRole('heading',{name:title,exact:true})).toBeVisible();
  return (await api(page,'/home')).projects.find((p:any)=>p.name===title);
}
async function tool(page:Page,title:string){
  await page.locator('.center-tools-menu > summary').click();await page.getByRole('button',{name:title,exact:true}).click();
}

test('工作关系可勾选、刷新保留，相关事项不冒充阻塞且不会调用模型',async({page},info)=>{
  await login(page);const p=await project(page,'C61关系页面');const before=await api(page,'/home');
  await tool(page,'项目推进');const panel=page.getByRole('region',{name:'项目工作项',exact:true});
  for(const title of ['C61核对事实','C61主线文稿','C61排版建议']){
    await panel.getByLabel('工作项标题').fill(title);await panel.getByRole('button',{name:'加入清单',exact:true}).click();
    await expect(panel.locator('.work-card > strong').filter({hasText:title})).toBeVisible();
  }
  const card=(title:string)=>panel.locator('article.work-card').filter({has:page.locator('strong',{hasText:title})});
  await card('C61主线文稿').getByText('详情与调整',{exact:true}).click();
  await card('C61主线文稿').getByLabel('C61主线文稿等待C61核对事实').check();
  await card('C61主线文稿').getByLabel('C61主线文稿关联C61排版建议').check();
  await card('C61主线文稿').getByRole('button',{name:'保存调整',exact:true}).click();
  await expect(card('C61主线文稿')).toContainText('等待前置：C61核对事实');
  await expect(card('C61主线文稿')).toContainText('相关事项：C61排版建议');
  const saved=await api(page,`/projects/${p.id}/work-items`);
  const first=saved.find((w:any)=>w.title==='C61核对事实');
  expect(saved.find((w:any)=>w.title==='C61主线文稿').prerequisiteIds).toEqual([first.id]);
  await card('C61核对事实').getByLabel('C61核对事实进度').selectOption('done');
  await expect(card('C61主线文稿')).toContainText('前置已完成：C61核对事实');
  const overview=await api(page,`/projects/${p.id}/work-overview`);expect(overview.blocked).toHaveLength(0);
  expect((await api(page,'/home')).usage.runs).toBe(before.usage.runs);
  await page.setViewportSize({width:390,height:844});
  await expect(card('C61主线文稿').locator('strong')).toBeVisible();
  await page.screenshot({path:info.outputPath('work-relations-390.png')});
});

test('交班响应丢失后同请求重取一次，中文草稿刷新保留并在退出时清理',async({page},info)=>{
  test.setTimeout(60000);await login(page);const p=await project(page,'C61交班页面');const before=await api(page,'/home');
  await tool(page,'任务设置');await page.getByLabel('任务标题',{exact:true}).fill('C61准确交班');
  await page.getByLabel('任务目标',{exact:true}).fill('保留约束和未知操作');await page.getByLabel('完成标准',{exact:true}).fill('不能把计划当作已验证');
  await page.getByRole('button',{name:'创建任务',exact:true}).click();
  await expect(page.getByRole('heading',{name:'C61准确交班',exact:true})).toBeVisible();
  const task=(await api(page,'/home')).tasks.find((t:any)=>t.projectId===p.id&&t.title==='C61准确交班');expect(task).toBeTruthy();
  await tool(page,'计划与目标');
  await page.getByRole('region',{name:'计划与持续协作',exact:true}).getByRole('button',{name:'接力记录',exact:true}).click();
  const panel=page.getByRole('region',{name:'接力记录',exact:true});
  await panel.getByLabel('还有什么没完成').fill('只跑了相关检查，完整回归未运行');
  await panel.getByLabel('下一位要做什么').fill('请保留原父版本，先核对待核实操作。');
  let dropped=false;
  await page.route(`**/api/tasks/${task.id}/continuations`,async route=>{
    if(route.request().method()==='POST'&&!dropped){const response=await route.fetch();expect(response.ok()).toBe(true);dropped=true;await route.abort('internetdisconnected');}
    else await route.continue();
  });
  await panel.getByRole('button',{name:'保存交班记录',exact:true}).click();await expect(panel.getByRole('alert')).toBeVisible();
  await expect(panel.getByLabel('下一位要做什么')).toHaveValue('请保留原父版本，先核对待核实操作。');
  const first=await api(page,`/tasks/${task.id}/continuations`);expect(first.items).toHaveLength(1);
  await panel.getByRole('button',{name:'保存交班记录',exact:true}).click();await expect(panel).toContainText('第 1 次交班');
  expect((await api(page,`/tasks/${task.id}/continuations`)).items[0].snapshot.id).toBe(first.items[0].snapshot.id);
  expect((await api(page,'/home')).usage.runs).toBe(before.usage.runs);
  await page.reload();await expect(page.getByRole('navigation',{name:'工作区导航'})).toBeVisible();
  const expand=page.getByRole('button',{name:'展开项目栏',exact:true});if(await expand.isVisible())await expand.click();
  await page.getByRole('button',{name:/^C61准确交班(?:\s|$)/}).first().click();
  await tool(page,'计划与目标');await page.getByRole('region',{name:'计划与持续协作',exact:true}).getByRole('button',{name:'接力记录',exact:true}).click();
  await expect(panel.getByLabel('还有什么没完成')).toHaveValue('只跑了相关检查，完整回归未运行');
  await panel.getByRole('button',{name:'保存交班记录',exact:true}).click();
  expect((await api(page,`/tasks/${task.id}/continuations`)).items).toHaveLength(1);
  await page.setViewportSize({width:390,height:844});await expect(panel.getByRole('button',{name:'保存交班记录',exact:true})).toBeVisible();
  await page.screenshot({path:info.outputPath('continuity-390.png')});
  await page.setViewportSize({width:1440,height:900});await page.getByRole('button',{name:'退出',exact:true}).click();
  await expect(page.getByLabel('用户名',{exact:true})).toBeVisible();
  expect(await page.evaluate(()=>Object.keys(sessionStorage).filter(k=>k.startsWith('relay-continuation-draft:')))).toEqual([]);
});
