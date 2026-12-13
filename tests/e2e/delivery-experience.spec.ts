import { test, expect, type Page } from "@playwright/test";
import { grantTestConnections } from "./connection-fixture.js";

async function post(page:Page,url:string,data:unknown) {
  const s=await(await page.request.get("/api/session")).json();
  const r=await page.request.post(url,{headers:{"x-relay-csrf":s.csrf},data});
  expect(r.ok(),await r.text()).toBe(true);return r.json();
}
async function login(page:Page) {
  await page.setViewportSize({width:1440,height:900});await page.goto("/");
  const setup=await page.getByRole("heading",{name:"建立你的账号"}).isVisible();
  if(setup)await page.getByLabel("一次性凭证").fill("E2E-ONLY-BOOTSTRAP-TOKEN-32-CHARS");
  await page.getByLabel("用户名").fill("小明");await page.getByLabel("密码").fill("ab12cd");
  await page.getByRole("button",{name:setup?"创建账号":"登录",exact:true}).click();
  await expect(page.getByRole("button",{name:"我的 AI",exact:true})).toBeVisible();
}
async function work(page:Page,name:string) {
  await page.getByRole("button",{name:"新建或加入项目"}).click();
  await page.getByLabel("新项目名称").fill(name);
  await page.getByRole("button",{name:"创建共享项目",exact:true}).click();
  await expect(page.getByRole("heading",{name,exact:true})).toBeVisible();
  await grantTestConnections(page,name);
  await post(page,"/api/connections/agent-connection-codex/check",{});
  const project=(await(await page.request.get("/api/projects")).json()).find((p:any)=>p.name===name);
  const access=await(await page.request.get(`/api/projects/${project.id}/work-access`)).json();
  await post(page,`/api/projects/${project.id}/work-access`,{revision:access.revision,defaultSelection:{connectionId:"agent-connection-codex",model:"simulated-a"}});
  const c=await post(page,`/api/projects/${project.id}/work-conversations`,{clientId:crypto.randomUUID(),title:`${name}文稿`,kind:"document"});
  const v=await post(page,`/api/tasks/${c.taskId}/manual-version`,{content:"# 固定原稿\n普通消息不调用 AI。"});
  await page.reload();await page.getByRole("navigation",{name:"项目会话列表"}).getByRole("button",{name:c.title,exact:true}).click();
  await expect(page.getByLabel("AI 工作消息")).toBeVisible();return {project,c,v};
}
const ai=(page:Page)=>page.getByRole("region",{name:"AI 工作对话",exact:true});
const result=(page:Page)=>page.getByRole("region",{name:"成果",exact:true});
const comments=(page:Page)=>page.locator("details.project-work-panel").filter({has:page.locator("summary",{hasText:/^批注与修改意见/})});
async function showComments(page:Page) {
  await ai(page).getByRole("button",{name:"查看成果",exact:true}).click();
  await page.locator(".result-extra-tools > summary").click();
  await comments(page).locator(":scope > summary").click();
}
async function prepareComment(page:Page,text:string) {
  await showComments(page);
  await comments(page).getByLabel("成果批注",{exact:true}).fill(text);
  await comments(page).getByRole("button",{name:"添加批注",exact:true}).click();
  await comments(page).getByRole("checkbox",{name:text,exact:true}).check();
  await comments(page).getByRole("button",{name:"用选中意见准备修订",exact:true}).click();
}
const runs=async(page:Page)=>(await(await page.request.get("/api/home")).json()).usage.runs;

test("批注进入中央固定草稿，确认前零调用，采纳与完整交付包可见",async({page},info)=>{
  test.setTimeout(90000);const errors:string[]=[];page.on("pageerror",e=>errors.push(e.message));
  await login(page);const f=await work(page,"交付摘要与中央修订");const before=await runs(page);
  await page.getByLabel("AI 工作消息").fill("保留原有段落和我的未发送要求。");
  await prepareComment(page,"补充需要由所有者逐次确认。");
  await expect(ai(page).getByRole("region",{name:"准备批注修订"})).toContainText(f.v.id.slice(0,8));
  await expect(page.getByLabel("AI 工作消息")).toHaveValue("保留原有段落和我的未发送要求。");
  await ai(page).getByRole("button",{name:"加入当前草稿",exact:true}).click();
  const draft=await page.getByLabel("AI 工作消息").inputValue();
  expect(draft).toContain("保留原有段落");expect(draft).toContain(f.v.hash);expect(draft).toContain("补充需要由所有者");
  expect(await runs(page)).toBe(before);
  await ai(page).getByRole("button",{name:"发送并预览",exact:true}).click();
  const dialog=page.getByRole("dialog",{name:"确认这一次 AI 调用",exact:true});
  await expect(dialog).toContainText(f.v.id);await expect(dialog).toContainText("保留原有段落");
  await page.getByRole("button",{name:"关闭调用确认",exact:true}).click();expect(await runs(page)).toBe(before);
  await ai(page).getByRole("button",{name:"查看并确认这一步",exact:true}).click();
  await dialog.getByRole("button",{name:"确认并执行这一步",exact:true}).click();
  await expect.poll(async()=> (await(await page.request.get(`/api/tasks/${f.c.taskId}`)).json()).versions.length).toBe(2);
  await expect(result(page).getByRole("region",{name:"交付摘要"})).toContainText("模拟 AI");
  const d=await(await page.request.get(`/api/tasks/${f.c.taskId}`)).json();
  expect(d.versions[1].parentId).toBe(f.v.id);expect(d.versions[0].hash).toBe(f.v.hash);
  await result(page).getByRole("button",{name:"采纳此版本",exact:true}).click();
  await expect(result(page).getByRole("button",{name:"已采纳此版本",exact:true})).toBeDisabled();
  await result(page).getByRole("button",{name:"导出已采纳副本",exact:true}).click();
  const download=result(page).getByRole("link",{name:"下载完整交付包",exact:true});await expect(download).toHaveAttribute("href",/\/api\/exports\/[^/]+\/download$/);
  const r=await page.request.get((await download.getAttribute("href"))!);expect(r.ok()).toBe(true);expect(r.headers()["content-type"]).toContain("zip");
  expect(await runs(page)).toBe(before+1);
  await page.setViewportSize({width:390,height:844});
  await expect(page.locator("#workspace-sidebar")).toBeHidden();
  const expand=page.getByRole("button",{name:"展开工作栏",exact:true});await expect(expand).toBeVisible();await expand.click();
  await result(page).getByRole("region",{name:"交付摘要"}).scrollIntoViewIfNeeded();
  await expect(result(page).getByRole("region",{name:"交付摘要"})).toBeInViewport();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await page.screenshot({path:info.outputPath("delivery-mobile.png")});expect(errors).toEqual([]);
});

test("准备后出现新版，原草稿保留，旧版意见走独立接续而不自动执行",async({page})=>{
  test.setTimeout(60000);await login(page);const f=await work(page,"旧版批注与固定起点");const before=await runs(page);
  await page.getByLabel("AI 工作消息").fill("不要丢失这段未发送的输入。");
  await prepareComment(page,"修订原固定版本的标题。");await ai(page).getByRole("button",{name:"加入当前草稿",exact:true}).click();
  const original=await page.getByLabel("AI 工作消息").inputValue();
  const newer=await post(page,`/api/tasks/${f.c.taskId}/manual-version`,{content:"# 另一人发布了新版",parentId:f.v.id});
  await expect(ai(page).getByRole("region",{name:"固定修订起点"})).toContainText("不会静默换版");
  await expect(ai(page).getByRole("button",{name:"发送并预览",exact:true})).toBeDisabled();
  await expect(page.getByLabel("AI 工作消息")).toHaveValue(original);
  await ai(page).getByRole("button",{name:"从原固定版本准备接续",exact:true}).click();
  const timeline=result(page).locator("details.project-work-panel").filter({has:page.locator("summary",{hasText:/^版本时间线与从此继续$/})});
  await expect(timeline).toHaveCount(1);
  await expect(timeline).toHaveAttribute("open","");await expect(timeline.getByLabel("接下来要做什么")).toHaveValue(original);
  await timeline.getByLabel("接续开发执行入口",{exact:true}).selectOption("agent-connection-codex");
  await timeline.getByRole("button",{name:"创建接续任务（不调用 AI）",exact:true}).click();
  const home=await(await page.request.get("/api/home")).json();const continued=home.tasks.find((t:any)=>t.predecessorTaskId===f.c.taskId);
  expect(continued.baseVersionId).toBe(f.v.id);expect(continued.goal).toBe(original);
  const current=await(await page.request.get(`/api/tasks/${f.c.taskId}`)).json();expect(current.versions.map((v:any)=>v.id)).toEqual([f.v.id,newer.id]);expect(await runs(page)).toBe(before);
});

test("待办直接定位工作项、旧版批注和交接，跨入口及过期旧卡片保持零执行",async({page})=>{
  test.setTimeout(90000);await login(page);const f=await work(page,"待办精确定位");const s=await(await page.request.get("/api/session")).json();
  const item=await post(page,`/api/projects/${f.project.id}/work-items`,{title:"需要直接验收的工作",assigneeId:s.user.id,clientId:crypto.randomUUID()});
  const comment=await post(page,`/api/versions/${f.v.id}/comments`,{text:"只属于旧固定版本的意见",clientId:crypto.randomUUID()});
  await post(page,`/api/tasks/${f.c.taskId}/manual-version`,{content:"# 最新版本",parentId:f.v.id});
  const p=await post(page,"/api/external-handoffs/preview",{taskId:f.c.taskId,baseVersionId:f.v.id});
  const h=await post(page,"/api/external-handoffs",{clientId:crypto.randomUUID(),previewHash:p.inputHash,input:p.data});
  await post(page,`/api/external-handoffs/${h.id}/state`,{revision:h.revision,state:"awaiting_return"});
  const privateProject=await post(page,"/api/projects",{name:"跨入口定位起点",visibility:"private"});
  await page.reload();await page.getByRole("button",{name:"独思间",exact:true}).click();
  await page.getByRole("navigation",{name:"项目会话列表"}).getByRole("button",{name:privateProject.name,exact:true}).click();
  const before=await runs(page),pending=page.getByRole("region",{name:"待我处理",exact:true});
  const openCard=async(title:string)=>{await page.getByRole("button",{name:/^待我处理/}).click();await pending.locator(".pending-card").filter({hasText:title}).getByRole("button",{name:"打开此事项",exact:true}).click();};
  await openCard(item.title);await expect(page.locator(`#work-item-${item.id}`)).toHaveAttribute("data-pending-focus","true");
  await expect(page.getByRole("heading",{name:f.project.name,exact:true})).toBeVisible();
  await openCard(comment.text);await expect(page.getByLabel("查看文稿版本")).toHaveValue(f.v.id);await expect(page.locator(`#artifact-comment-${comment.id}`)).toHaveAttribute("data-pending-focus","true");
  await openCard("豆包成果待导回");const handoff=page.locator("details.project-work-panel").filter({has:page.locator("summary",{hasText:/^豆包 · 人工交接$/})});await expect(handoff).toHaveAttribute("open","");await expect(handoff.getByLabel("豆包返回文稿")).toBeVisible();
  await page.getByRole("button",{name:/^待我处理/}).click();const stale=pending.locator(".pending-card").filter({hasText:item.title});
  const current=(await(await page.request.get(`/api/projects/${f.project.id}/work-items`)).json()).find((w:any)=>w.id===item.id);
  await post(page,`/api/work-items/${item.id}`,{revision:current.revision,state:"done"});await stale.getByRole("button",{name:"打开此事项",exact:true}).click();
  await expect(page.getByRole("alert").filter({hasText:"此事项已结束"})).toBeVisible();expect(await runs(page)).toBe(before);
});
