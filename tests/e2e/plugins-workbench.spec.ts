import {test,expect,type Page} from '@playwright/test';
async function login(page:Page){
 await page.goto('/');const setup=await page.getByRole('heading',{name:'建立你的账号'}).isVisible();
 if(setup)await page.getByLabel('一次性凭证').fill('E2E-ONLY-BOOTSTRAP-TOKEN-32-CHARS');
 await page.getByLabel('用户名').fill('小明');await page.getByLabel('密码').fill('ab12cd');
 await page.getByRole('button',{name:setup?'创建账号':'登录',exact:true}).click();
 await expect(page.getByRole('navigation',{name:'工作区导航'})).toBeVisible();
}
async function post(page:Page,path:string,data:unknown){const s=await(await page.request.get('/api/session')).json();const r=await page.request.post(`/api${path}`,{headers:{'x-relay-csrf':s.csrf},data});expect(r.ok(),await r.text()).toBe(true);return r.json();}
test('插件、更新和连接候选清晰可见；只读入口不联网、不调用模型',async({page},info)=>{
 await login(page);const before=(await(await page.request.get('/api/home')).json()).usage.runs;const reads:string[]=[];
 page.on('request',r=>{if(!r.url().startsWith('http://127.0.0.1:4318'))reads.push(r.url());});
 await page.getByRole('button',{name:'我的 AI',exact:true}).click();
 const nav=page.getByRole('navigation',{name:'我的 AI 连接'});
 await nav.getByRole('button',{name:/插件与能力/}).click();
 await expect(page.getByRole('heading',{name:'插件与能力目录'})).toBeVisible();
 const deepseek=page.locator('.plugin-card').filter({has:page.getByRole('heading',{name:'DeepSeek Harness',exact:true})});
 await expect(deepseek.locator('.plugin-badge')).toHaveText('已内置');
 const documentCapability=deepseek.getByRole('listitem').filter({hasText:'文稿开发与修订'});
 await expect(documentCapability).toContainText('待设备验证');
 const modelCatalog=deepseek.getByRole('listitem').filter({hasText:'模型目录'});
 await expect(modelCatalog).toContainText('待适配');
 await expect(deepseek.getByRole('link',{name:'官方来源'})).toHaveAttribute('href','https://github.com/deepseek-ai/deepseek-harness');
 expect((await(await page.request.get('/api/plugins')).json()).plugins.length).toBe(9);
 await nav.getByRole('button',{name:/更新与新功能/}).click();
 await expect(page.getByRole('heading',{name:'更新发现与功能评估'})).toBeVisible();await expect(page.locator('.updates-version')).toContainText('发行签名待配置');
 await page.setViewportSize({width:390,height:844});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
 await page.screenshot({path:info.outputPath('updates-mobile.png'),fullPage:true});
 expect((await(await page.request.get('/api/home')).json()).usage.runs).toBe(before);expect(reads).toEqual([]);
});
test('固定代码文件编辑创建新版，修订回到中央草稿且不自动执行',async({page},info)=>{
 test.setTimeout(90000);await page.setViewportSize({width:1440,height:900});await login(page);
 const name='文件编辑与准确版本';
 const project=await post(page,'/projects',{name,visibility:'private',description:'代码文件页面验证'});
 await post(page,'/connections/agent-connection-codex/check',{});
 const access=await(await page.request.get(`/api/projects/${project.id}/work-access`)).json();
 await post(page,`/projects/${project.id}/work-access`,{revision:access.revision,defaultSelection:{connectionId:'agent-connection-codex',model:'simulated-a'}});
 await page.getByRole('button',{name:'独思间',exact:true}).click();
 await page.getByRole('button',{name,exact:true}).click();
 await expect(page.getByRole('heading',{name,exact:true})).toBeVisible();
 const conversation=await post(page,`/projects/${project.id}/work-conversations`,{clientId:crypto.randomUUID(),title:'固定代码文件',kind:'code'});
 const request=await post(page,`/tasks/${conversation.taskId}/requests`,{requestId:crypto.randomUUID(),role:'develop',connectionId:'agent-connection-codex',model:'simulated-a',allowTests:true});
 await post(page,`/requests/${request.id}/confirm`,{});
 await expect.poll(async()=>(await(await page.request.get(`/api/tasks/${conversation.taskId}`)).json()).versions.length).toBe(1);
 await page.reload();await page.getByRole('button',{name:'独思间',exact:true}).click();await page.getByRole('button',{name,exact:true}).click();await page.getByRole('navigation',{name:'项目会话列表'}).getByRole('button',{name:conversation.title,exact:true}).click();
 await page.getByLabel('AI 工作消息').fill('保留我还没有发送的输入。');await page.getByRole('region',{name:'AI 工作对话',exact:true}).getByRole('button',{name:'查看成果',exact:true}).click();
 const files=page.getByRole('region',{name:'固定版本文件'});await expect(files).toBeVisible();await files.getByLabel('查看成果文件').selectOption('README.md');
 const before=(await(await page.request.get(`/api/tasks/${conversation.taskId}`)).json()).versions[0];
 await files.getByRole('button',{name:'编辑此文件',exact:true}).click();await files.getByLabel('编辑成果文件').fill('# 页面人工修改\n保留准确父版本。');await files.getByRole('button',{name:'保存为新版本',exact:true}).click();
 await expect.poll(async()=>(await(await page.request.get(`/api/tasks/${conversation.taskId}`)).json()).versions.length).toBe(2);
 const after=(await(await page.request.get(`/api/tasks/${conversation.taskId}`)).json());expect(after.versions[1].parentId).toBe(before.id);expect(after.versions[1].test.status).toBe('not_run');expect(after.versions[0].hash).toBe(before.hash);expect(after.runs.length).toBe(1);
 await files.getByLabel('查看成果文件').selectOption('README.md');await files.getByLabel('文件修订要求').fill('整理这个文件的标题。');await files.getByRole('button',{name:'基于此文件准备修订'}).click();
 await page.getByRole('button',{name:'加入当前草稿',exact:true}).click();expect(await page.getByLabel('AI 工作消息').inputValue()).toContain('保留我还没有发送的输入。');
 expect(await page.getByLabel('AI 工作消息').inputValue()).toContain(after.versions[1].id);
 expect((await(await page.request.get(`/api/tasks/${conversation.taskId}`)).json()).runs.length).toBe(1);
 await page.screenshot({path:info.outputPath('fixed-file-revision.png')});
});
