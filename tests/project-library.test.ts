import { it, expect, vi } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { Engine } from "../apps/server/src/engine.js";
import { Auth } from "../apps/server/src/auth.js";
import { Collab } from "../apps/server/src/collab.js";
import { createApp } from "../apps/server/src/app.js";
import { ProjectLibraryManager } from "../apps/server/src/project-library.js";
import { projectManagement, assertProjectActive } from "../apps/server/src/project-state.js";
import { Store, id } from "../apps/server/src/store.js";
import { MockRuntime } from "../apps/worker/src/mock.js";
import { backup, restore } from "../scripts/backup.js";
import { savedBackground, validBackground } from "../apps/web/src/appearance.js";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "relay-project-library-")), engine = new Engine(root, () => new MockRuntime(), true), auth = new Auth(engine.store);
  const owner = auth.bootstrap(auth.prepareBootstrap()!, "管理主人", "test-password"), collab = new Collab(engine, auth);
  const project = collab.createProject(owner.user.id, {name:"测试工程"}), member = collab.acceptInvite(collab.createInvite(project.id, owner.user.id).token, undefined, "管理队友", "test-password");
  const manager = new ProjectLibraryManager(collab), app = await createApp(engine);
  const call = (url: string, body?: any, actor: {token?:string;csrf?:string} = owner) => app.inject({url, method: body === undefined ? "GET" : "POST", headers:{host:"127.0.0.1:4317",cookie:`relay_session=${actor.token}`,"x-relay-csrf":actor.csrf},payload:body});
  const taskInput = (title: string) => ({title,goal:"保留固定成果",criteria:"不调用模型",developer:"codex",reviewer:"hermes"});
  return {root,engine,auth,collab,owner,member,project,manager,app,call,taskInput,close:async()=>{await app.close();await engine.shutdown();}};
}

it("项目归档/回收站：负责人、冲突、保留原始成果、访问及邀请撤销", async () => {
  const f = await fixture();
  try {
    const task = f.engine.createTask(f.taskInput("固定工作"), f.project.id, f.owner.user.id), source = f.collab.createSource(f.project.id, f.owner.user.id, {name:"说明.md",content:"不调用AI的资料"});
    const original = JSON.stringify({task,source}), requestId = id();
    f.engine.store.put("execution_request", {id:requestId,projectId:f.project.id,taskId:task.id,state:"pending"});
    expect((await f.call(`/api/projects/${f.project.id}/manage`, {revision:0,action:"delete"}, f.member)).statusCode).toBe(403);
    const archived = await f.call(`/api/projects/${f.project.id}/manage`, {revision:0,action:"archive"});
    expect(archived.statusCode).toBe(200);
    expect(f.collab.projects(f.owner.user.id).some(p=>p.id===f.project.id)).toBe(false);
    expect(f.engine.store.get<any>("execution_request",requestId).state).toBe("cancelled");
    expect((await f.call(`/api/projects/${f.project.id}/messages`, {text:"不能继续写"})).statusCode).toBe(409);
    expect((await f.call(`/api/projects/${f.project.id}/messages`)).statusCode).toBe(200);
    expect(()=>f.collab.sendMessage(f.project.id,f.owner.user.id,{clientId:id(),text:"归档后不允许追加"})).toThrow("项目已归档");
    expect(()=>f.collab.createSource(f.project.id,f.owner.user.id,{name:"new.md",content:"不能保存"})).toThrow("项目已归档");
    expect(()=>f.engine.createTask(f.taskInput("不能创建"),f.project.id,f.owner.user.id)).toThrow("项目已归档");
    expect((await f.call(`/api/projects/${f.project.id}/manage`, {revision:0,action:"unarchive"})).statusCode).toBe(409);
    f.manager.manage(f.project.id,f.owner.user.id,{revision:1,action:"unarchive"});
    const invite = f.collab.createProject(f.owner.user.id,{name:"未接受邀请工程"}), pending = f.collab.createInvite(invite.id,f.owner.user.id);
    f.manager.manage(invite.id,f.owner.user.id,{revision:0,action:"archive"});
    expect(()=>f.collab.invitePreview(pending.token)).toThrow();
    f.manager.manage(f.project.id,f.owner.user.id,{revision:2,action:"delete"});
    expect(f.collab.isMember(f.project.id,f.owner.user.id)).toBe(false);
    expect(f.collab.isMember(f.project.id,f.member.user.id)).toBe(false);
    for (const path of [`/api/projects/${f.project.id}/messages`,`/api/projects/${f.project.id}/sources`,`/api/tasks/${task.id}`,`/api/%74asks/${task.id}`,`/api/projects/${f.project.id}/events`]) expect((await f.call(path,undefined,f.member)).statusCode).toBe(404);
    const memberCatalog = f.manager.snapshot(f.member.user.id);
    expect(memberCatalog.projects.some(p=>p.project.id===f.project.id)).toBe(false);
    expect(memberCatalog.library.uncategorized).not.toContain(f.project.id);
    expect(f.manager.snapshot(f.owner.user.id).projects.find(p=>p.project.id===f.project.id)?.management.deleted).toBe(true);
    f.manager.manage(f.project.id,f.owner.user.id,{revision:3,action:"restore"});
    expect(f.collab.isMember(f.project.id,f.member.user.id)).toBe(true);
    expect(f.engine.store.get<any>("execution_request",requestId).state).toBe("cancelled");
    expect(JSON.stringify({task:f.engine.store.get("task",task.id),source:f.engine.store.get("source",source.id)})).toBe(original);
    expect(f.engine.store.all("run")).toHaveLength(0);
  } finally {await f.close();}
});

it.each(["queued","running","waiting_approval","stopping","unknown"])("%s运行阻止归档和删除，不关闭原授权",async state=>{
  const f = await fixture();
  try {
    const t=f.engine.createTask(f.taskInput("不可中断工作"),f.project.id,f.owner.user.id);
    f.engine.store.put("run",{id:id(),taskId:t.id,state});
    for(const action of ["archive","delete"]) expect(()=>f.manager.manage(f.project.id,f.owner.user.id,{revision:0,action})).toThrow("待核实运行");
    expect(projectManagement(f.engine.store,f.project.id).revision).toBe(0);
    // Synthetic run is not an external process; remove before shutdown.
    for(const r of f.engine.store.all<any>("run"))f.engine.store.delete("run",r.id);
  } finally {await f.close();}
});

it("项目归档使Goal授权失效，预览和晚到发布仍检查项目状态",async()=>{
  const f=await fixture();
  try {
    const task=f.engine.createTask(f.taskInput("Goal资料"),f.project.id,f.owner.user.id),goalId=id(),grantId=id();
    f.engine.store.put("work_goal",{id:goalId,projectId:f.project.id,taskId:task.id,state:"running"});
    f.engine.store.put("goal_grant",{id:grantId,goalId});
    expect(()=>f.manager.manage(f.project.id,f.owner.user.id,{revision:0,action:"archive"})).toThrow("暂停");
    f.engine.store.put("work_goal",{id:goalId,projectId:f.project.id,taskId:task.id,state:"paused"});
    f.manager.manage(f.project.id,f.owner.user.id,{revision:0,action:"archive"});
    expect(f.engine.store.get<any>("goal_grant",grantId).revokedAt).toBeTruthy();
    expect(()=>f.engine.preview(task.id,{requestId:id(),role:"develop",noteIds:[],allowTests:false,useSkill:false,feedback:""})).toThrow("归档");
    expect(()=>assertProjectActive(f.engine.store,f.project.id)).toThrow();
    const run:any={id:id(),taskId:task.id,state:"succeeded"};f.engine.store.put("run",run);
    expect(f.engine.publishAllowed!(run)).toBe(false);
    f.engine.store.delete("work_goal",goalId);f.engine.store.delete("goal_grant",grantId);
  }finally{await f.close();}
});

it("分类个人独立、批量移动、组内排序、折叠、同名/非法输入与过期页面",async()=>{
  const f=await fixture();
  try {
    const b=f.collab.createProject(f.owner.user.id,{name:"正式工程"}),c=f.collab.createProject(f.owner.user.id,{name:"另一个工程"});
    let snap=f.manager.update(f.owner.user.id,{revision:0,action:"create_category",name:"测试项目"}),cat=snap.library.categories[0].id;
    expect(()=>f.manager.update(f.owner.user.id,{revision:0,action:"create_category",name:"旧页面"})).toThrow("已变化");
    expect(()=>f.manager.update(f.owner.user.id,{revision:1,action:"create_category",name:"测试项目"})).toThrow("同名");
    snap=f.manager.update(f.owner.user.id,{revision:1,action:"assign",categoryId:cat,projectIds:[f.project.id,b.id,c.id]});
    expect(snap.library.categories[0].projectIds).toEqual([f.project.id,b.id,c.id]);
    snap=f.manager.update(f.owner.user.id,{revision:2,action:"order_project",categoryId:cat,projectId:c.id,beforeId:b.id});
    expect(snap.library.categories[0].projectIds).toEqual([f.project.id,c.id,b.id]);
    snap=f.manager.update(f.owner.user.id,{revision:3,action:"collapse",categoryId:cat,collapsed:true});
    expect(snap.library.categories[0].collapsed).toBe(true);
    expect(f.manager.snapshot(f.member.user.id).library.categories).toEqual([]);
    expect((await f.call("/api/project-library",{revision:0,action:"assign",projectIds:[b.id]},f.member)).statusCode).toBe(404);
    expect((await f.call("/api/project-library",{revision:4,action:"assign",projectIds:[f.project.id,f.project.id]})).statusCode).toBe(404);
    expect((await f.call("/api/project-library",{revision:4,action:"create_category",name:" ",userId:f.member.user.id})).statusCode).toBe(400);
    snap=f.manager.update(f.owner.user.id,{revision:4,action:"rename_category",categoryId:cat,name:"验证样本"});
    snap=f.manager.update(f.owner.user.id,{revision:5,action:"delete_category",categoryId:cat});
    expect(snap.library.categories).toEqual([]);
    expect(snap.library.uncategorized.slice(-3)).toEqual([f.project.id,c.id,b.id]);
    expect(f.collab.projects(f.owner.user.id).some(p=>p.id===b.id)).toBe(true);
    expect(f.engine.store.all("run")).toHaveLength(0);
  }finally{await f.close();}
});

it("被移除成员的分类不能泄漏项目ID或再移动项目",async()=>{
  const f=await fixture();
  try {
    f.manager.update(f.member.user.id,{revision:0,action:"assign",projectIds:[f.project.id]});
    await f.collab.removeMember(f.project.id,f.member.user.id,f.owner.user.id);
    expect(JSON.stringify(f.manager.snapshot(f.member.user.id))).not.toContain(f.project.id);
    expect(()=>f.manager.update(f.member.user.id,{revision:1,action:"assign",projectIds:[f.project.id]})).toThrow("无权");
  }finally{await f.close();}
});

it("创建/编辑分类可同时选择项目，同一项目多分类独立移除并备份",async()=>{
  const f=await fixture();
  let record:any;
  try {
    let s=f.manager.update(f.owner.user.id,{revision:0,action:"create_category",name:"开发",projectIds:[f.project.id]});
    const first=s.library.categories[0].id;
    s=f.manager.update(f.owner.user.id,{revision:1,action:"create_category",name:"测试",projectIds:[f.project.id]});
    const second=s.library.categories[1].id;
    expect(s.library.categories.every(c=>c.projectIds.includes(f.project.id))).toBe(true);
    expect(s.library.uncategorized).not.toContain(f.project.id);
    expect(()=>f.manager.update(f.owner.user.id,{revision:2,action:"create_category",name:"越权",projectIds:[id()]})).toThrow("无权");
    expect(f.manager.snapshot(f.owner.user.id).library.revision).toBe(2);
    s=f.manager.update(f.owner.user.id,{revision:2,action:"remove_from_category",categoryId:first,projectId:f.project.id});
    expect(s.library.categories[0].projectIds).toEqual([]);expect(s.library.categories[1].projectIds).toEqual([f.project.id]);
    s=f.manager.update(f.owner.user.id,{revision:3,action:"set_categories",projectId:f.project.id,categoryIds:[first,second]});
    record=s.library;
    expect(f.engine.store.all("run")).toHaveLength(0);
  }finally{await f.close();}
  await backup(f.root,join(f.root,"multi-saved"));await restore(join(f.root,"multi-saved"),join(f.root,"multi-recovered"));
  const store=new Store(join(f.root,"multi-recovered/data"));try{expect(store.get("project_library",record.id)).toEqual(record);}finally{store.close();}
});

it("v16顺序迁移不改历史和连接配置；分类/回收站备份恢复",async()=>{
  const f=await fixture();
  const before=JSON.stringify(f.engine.store.all("agent_connection"));
  f.manager.update(f.owner.user.id,{revision:0,action:"create_category",name:"备份分类"});
  f.manager.manage(f.project.id,f.owner.user.id,{revision:0,action:"delete"});
  const original=f.engine.store.get("project",f.project.id);
  await f.close();
  const old=new DatabaseSync(join(f.root,"data/workbench.sqlite"));old.exec("PRAGMA user_version=16");old.close();
  const migrated=new Store(join(f.root,"data"));
  expect(migrated.db.prepare("PRAGMA user_version").get()).toEqual({user_version:23});
  expect(migrated.get("project",f.project.id)).toEqual(original);
  expect(JSON.stringify(migrated.all("agent_connection"))).toBe(before);migrated.close();
  const target=join(f.root,"saved"),restored=join(f.root,"recovered");
  await backup(f.root,target);await restore(target,restored);
  const store=new Store(join(restored,"data"));
  try {
    expect(store.get<any>("project_library",`project-library:${f.owner.user.id}`).categories[0].name).toBe("备份分类");
    expect(projectManagement(store,f.project.id).deleted).toBe(true);
    expect(store.get("project",f.project.id)).toEqual(original);
    expect(store.all("run")).toHaveLength(0);
    expect(store.all("session")).toHaveLength(0);
  }finally{store.close();}
});

it("删除项目立即结束成员已有事件订阅，不等待心跳或发送晚到事件",async()=>{
  const f=await fixture();
  try {
    const response=f.call(`/api/projects/${f.project.id}/events`,undefined,f.member);
    await vi.waitFor(()=>expect(f.engine.bus.listenerCount("project-event")).toBeGreaterThan(0));
    f.manager.manage(f.project.id,f.owner.user.id,{revision:0,action:"delete"});
    const ended=await response;
    expect(ended.statusCode).toBe(200);
    expect(ended.payload).not.toContain("event: refresh");
    expect((await f.call(`/api/projects/${f.project.id}/events`,undefined,f.member)).statusCode).toBe(404);
  } finally {await f.close();}
});

it.each(["missing-project","duplicate-name"])("恢复拒绝损坏分类引用：%s",async problem=>{
  const f=await fixture();
  const snap=f.manager.update(f.owner.user.id,{revision:0,action:"create_category",name:"验证分类"});
  if(problem === "missing-project")snap.library.categories[0].projectIds=[id()];
  else snap.library.categories.push({...snap.library.categories[0],id:id()});
  f.engine.store.put("project_library",snap.library);
  await f.close();
  const saved=join(f.root,"bad-backup");await backup(f.root,saved);
  await expect(restore(saved,join(f.root,"rejected-restore"))).rejects.toThrow("项目分类记录或引用不完整");
});

it("背景只接受六位颜色，损坏或CSS注入设置不生效",()=>{
  for(const bad of ["red","#fff","url(https://bad.invalid)","#123456; color:red",null])expect(validBackground(bad)).toBe(false);
  expect(savedBackground({getItem:()=>"#AABBCC"})).toBe("#aabbcc");
  expect(savedBackground({getItem:()=>{throw Error("storage unavailable");}})).toBeUndefined();
  expect(savedBackground({getItem:()=>"#abcdef;background:url(http://x)"})).toBeUndefined();
});
