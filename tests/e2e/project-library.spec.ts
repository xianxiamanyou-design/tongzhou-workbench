import { test, expect, type Page } from "@playwright/test";

async function login(page: Page) {
  await page.setViewportSize({width:1440,height:900}); await page.goto("/");
  const bootstrap = await page.getByRole("heading",{name:"建立你的账号"}).isVisible();
  if(bootstrap)await page.getByLabel("一次性凭证").fill("E2E-ONLY-BOOTSTRAP-TOKEN-32-CHARS");
  await page.getByLabel("用户名",{exact:false}).fill("小明");await page.getByLabel("密码",{exact:false}).fill("ab12cd");
  await page.getByRole("button",{name:bootstrap?"创建账号":"登录",exact:true}).click();
  await expect(page.getByRole("button",{name:"我的 AI",exact:true})).toBeVisible();
  await page.getByRole("button",{name:"星织处",exact:true}).click();
}
async function post(page:Page,url:string,data:unknown) {
  const session=await(await page.request.get("/api/session")).json();
  const r=await page.request.post(url,{headers:{"x-relay-csrf":session.csrf},data});expect(r.ok(),await r.text()).toBe(true);return r.json();
}
const tree=(page:Page)=>page.getByRole("navigation",{name:"项目会话列表"});
async function menu(page:Page,project:{id:string;name:string}){await tree(page).getByRole("button",{name:`管理项目：${project.name} · ${project.id.slice(0,6)}`,exact:true}).click();}

test("项目分类：批量归类、折叠持久化、键盘排序、拖动、重命名与移除",async({page})=>{
  await login(page);
  const a=await post(page,"/api/projects",{name:"分类验收 · 页面"}),b=await post(page,"/api/projects",{name:"分类验收 · 文稿"});
  await page.reload();await expect(tree(page).getByRole("button",{name:a.name,exact:true})).toBeVisible();
  await tree(page).getByRole("button",{name:"创建分类",exact:true}).click();
  await page.getByLabel("分类名称",{exact:true}).fill("真实项目");await page.getByRole("button",{name:"保存分类",exact:true}).click();
  await expect(page.getByRole("dialog",{name:"创建分类",exact:true})).toHaveCount(0);
  await expect(tree(page).getByRole("button",{name:"收起分类：真实项目"})).toBeVisible();
  await tree(page).getByRole("button",{name:"批量整理项目"}).click();
  const dialog=page.getByRole("dialog",{name:"批量整理项目"});
  await dialog.getByLabel("目标分类",{exact:true}).selectOption({label:"真实项目"});
  await dialog.locator("label").filter({hasText:a.name}).getByRole("checkbox").check();
  await dialog.locator("label").filter({hasText:b.name}).getByRole("checkbox").check();
  await dialog.getByRole("button",{name:"添加2个项目",exact:true}).click();
  const group=tree(page).locator(".library-group").filter({has:page.getByRole("button",{name:"收起分类：真实项目",exact:true})});
  await expect(group.locator(".tree-project")).toHaveText([a.name,b.name]);
  await menu(page,b);await page.getByRole("button",{name:"上移项目",exact:true}).click();
  await expect(group.locator(".tree-project")).toHaveText([b.name,a.name]);
  await group.getByRole("button",{name:"收起分类：真实项目"}).click();
  await expect(group.locator(".tree-project")).toHaveCount(0);await page.reload();
  await expect(tree(page).getByRole("button",{name:"展开分类：真实项目"})).toBeVisible();
  await tree(page).getByRole("button",{name:"展开分类：真实项目"}).click();
  await tree(page).getByRole("button",{name:"创建分类",exact:true}).click();
  await page.getByLabel("分类名称",{exact:true}).fill("测试项目");await page.getByRole("button",{name:"保存分类",exact:true}).click();
  const target=tree(page).locator(".library-group").filter({has:page.getByRole("button",{name:"收起分类：测试项目",exact:true})});
  await tree(page).locator(`[data-project-id="${a.id}"] .project-tree-heading`).dragTo(target.locator(".library-group-heading"));
  await expect(target.locator(".tree-project")).toHaveText([a.name]);
  await expect(group.getByRole("button",{name:a.name,exact:true})).toBeVisible();
  await tree(page).getByRole("button",{name:"管理分类：测试项目",exact:true}).click();await page.getByRole("button",{name:"编辑分类",exact:true}).click();
  await page.getByLabel("分类名称",{exact:true}).fill("样本");await page.getByRole("button",{name:"保存分类",exact:true}).click();
  await tree(page).getByRole("button",{name:"管理分类：样本",exact:true}).click();await page.getByRole("button",{name:"移除分类",exact:true}).click();
  await expect(page.getByRole("dialog",{name:"移除分类",exact:true})).toContainText("项目、子对话和成果都保留");
  await page.getByRole("button",{name:"确认移除分类",exact:true}).click();
  await expect(group.getByRole("button",{name:a.name,exact:true})).toBeVisible();
  const detail=await(await page.request.get(`/api/projects/${a.id}/requests`)).json();expect(detail).toHaveLength(0);
});

test("创建分类即可选项目；多分类不复制项目，可只移除一个分类",async({page}, testInfo)=>{
  await login(page);const project=await post(page,"/api/projects",{name:"多分类同时选择"});await page.reload();
  for(const name of ["开发中","待检查"]){
    await tree(page).getByRole("button",{name:"创建分类",exact:true}).click();
    const d=page.getByRole("dialog",{name:"创建分类",exact:true});
    await d.getByLabel("分类名称",{exact:true}).fill(name);
    await d.getByLabel("搜索可选项目").fill(project.name);
    await d.locator("label").filter({hasText:project.name}).getByRole("checkbox").check();
    await expect(d).toContainText("已选 1 个");
    const bounds=await d.boundingBox();expect(bounds!.width).toBeLessThanOrEqual(600);expect(bounds!.height).toBeLessThan(900);
    if(name==="开发中")await page.screenshot({path:testInfo.outputPath("category-v18-e2e.png")});
    await d.getByRole("button",{name:"保存分类",exact:true}).click();
  }
  const group=(name:string)=>tree(page).locator(".library-group").filter({has:page.getByRole("button",{name:`收起分类：${name}`,exact:true})});
  for(const name of ["开发中","待检查"])await expect(group(name).getByRole("button",{name:project.name,exact:true})).toBeVisible();
  await group("待检查").getByRole("button",{name:`管理项目：${project.name} · ${project.id.slice(0,6)}`,exact:true}).click();
  await page.getByRole("button",{name:"从此分类移除",exact:true}).click();
  await expect(group("待检查").getByRole("button",{name:project.name,exact:true})).toHaveCount(0);
  await expect(group("开发中").getByRole("button",{name:project.name,exact:true})).toBeVisible();
  await group("开发中").getByRole("button",{name:`管理项目：${project.name} · ${project.id.slice(0,6)}`,exact:true}).click();
  await page.getByRole("button",{name:"管理所属分类",exact:true}).click();
  const edit=page.getByRole("dialog",{name:"管理所属分类",exact:true});
  await edit.getByRole("checkbox",{name:"待检查",exact:true}).check();await edit.getByRole("button",{name:"保存所属分类",exact:true}).click();
  await page.reload();for(const name of ["开发中","待检查"])await expect(group(name).getByRole("button",{name:project.name,exact:true})).toBeVisible();
  expect((await(await page.request.get("/api/projects")).json()).filter((p:any)=>p.id===project.id)).toHaveLength(1);
});

test("待我处理直接删除、撤销与恢复；原工作保留且没有 AI 调用",async({page})=>{
  await login(page);const project=await post(page,"/api/projects",{name:"待办个人移除页面验收"});
  const session=await(await page.request.get("/api/session")).json();
  const item=await post(page,`/api/projects/${project.id}/work-items`,{title:"只移除提醒不要删除工作",assigneeId:session.user.id,clientId:crypto.randomUUID()});
  await page.reload();await tree(page).getByRole("button",{name:project.name,exact:true}).click();
  await page.getByRole("button",{name:/待我处理/}).click();
  const panel=page.getByRole("region",{name:"待我处理",exact:true});
  const card=panel.locator(".pending-card").filter({hasText:item.title});
  await card.getByRole("button",{name:"删除待办",exact:true}).click();await expect(card).toHaveCount(0);
  await panel.getByRole("button",{name:"撤销",exact:true}).click();await expect(card).toBeVisible();
  await card.getByRole("button",{name:"删除待办",exact:true}).click();
  await page.reload();await page.getByRole("button",{name:/待我处理/}).click();
  await panel.getByText(/已删除的待办/).click();
  const removed=panel.locator(".pending-removed > div").filter({hasText:item.title});
  await removed.getByRole("button",{name:"恢复待办",exact:true}).click();await expect(card).toBeVisible();
  const work=await(await page.request.get(`/api/projects/${project.id}/work-items`)).json();
  expect(work.find((x:any)=>x.id===item.id).state).toBe("todo");
  expect(await(await page.request.get(`/api/projects/${project.id}/requests`)).json()).toEqual([]);
});

test("项目归档与回收站恢复：完整路径、无模型调用、中心选择回收",async({page})=>{
  await login(page);const project=await post(page,"/api/projects",{name:"项目生命周期验收"});await page.reload();
  await tree(page).getByRole("button",{name:project.name,exact:true}).click();
  await menu(page,project);await page.getByRole("button",{name:"归档项目",exact:true}).click();
  await expect(page.getByRole("dialog",{name:"归档项目",exact:true})).toContainText("历史记录完整保留");
  await page.getByRole("button",{name:"确认归档项目",exact:true}).click();
  await expect(tree(page).getByRole("button",{name:project.name,exact:true})).toHaveCount(0);
  await page.getByLabel("项目列表范围").selectOption("archived");await menu(page,project);
  await page.getByRole("button",{name:"恢复归档项目",exact:true}).click();await page.getByLabel("项目列表范围").selectOption("active");
  await expect(tree(page).getByRole("button",{name:project.name,exact:true})).toBeVisible();
  await menu(page,project);await page.getByRole("button",{name:"删除项目到回收站",exact:true}).click();
  await page.getByRole("button",{name:"确认删除项目",exact:true}).click();
  await page.getByLabel("项目列表范围").selectOption("trash");await menu(page,project);
  await page.getByRole("button",{name:"恢复项目",exact:true}).click();await page.getByLabel("项目列表范围").selectOption("active");
  await expect(tree(page).getByRole("button",{name:project.name,exact:true})).toBeVisible();
  await page.reload();await expect(tree(page).getByRole("button",{name:project.name,exact:true})).toBeVisible();
  expect(await(await page.request.get(`/api/projects/${project.id}/requests`)).json()).toEqual([]);
});

test("自选背景、主题与减少动效；CSP不放宽，设置恢复且移动界面不溢出",async({page})=>{
  const errors:string[]=[];page.on("console",m=>{if(m.type()==="error")errors.push(m.text());});
  await login(page);await page.getByLabel("界面主题").selectOption("dark");
  await page.getByRole("button",{name:"外观与背景",exact:true}).click();
  await page.getByRole("button",{name:"背景：雾蓝",exact:true}).click();
  await expect(page.getByRole("button",{name:"背景：雾蓝",exact:true})).toHaveAttribute("aria-pressed","true");
  await page.getByLabel("自选背景颜色").fill("#AABBCC");
  await page.keyboard.press("Escape");await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-custom-background","true");
  expect(await page.evaluate(()=>getComputedStyle(document.documentElement).getPropertyValue("--workspace-tint").trim().toLowerCase())).toBe("#aabbcc");
  expect(errors.filter(e=>e.includes("Content Security Policy"))).toEqual([]);
  await page.emulateMedia({reducedMotion:"reduce"});
  await page.getByRole("button",{name:"外观与背景",exact:true}).click();
  expect(parseFloat(await page.getByRole("region",{name:"工作区外观",exact:true}).evaluate(el=>getComputedStyle(el).animationDuration))).toBeLessThanOrEqual(.00002);
  await page.getByRole("button",{name:"恢复默认背景",exact:true}).click();await page.keyboard.press("Escape");
  await expect(page.locator("html")).not.toHaveAttribute("data-custom-background","true");
  await page.setViewportSize({width:390,height:844});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
});
