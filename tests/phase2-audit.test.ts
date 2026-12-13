import { createMockHostEngine } from './mock-host-engine.js';
import { describe, it, expect } from "vitest";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request as httpRequest } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { Engine } from "../apps/server/src/engine.js";
import { Auth } from "../apps/server/src/auth.js";
import { Collab } from "../apps/server/src/collab.js";
import { createApp } from "../apps/server/src/app.js";
import { MockRuntime } from "../apps/worker/src/mock.js";
import { Store, id } from "../apps/server/src/store.js";
import { backup, restore } from "../scripts/backup.js";

async function fixture(runtime?: any) {
  const root = await mkdtemp(join(tmpdir(), "relay-phase2-audit-"));
  const engine = createMockHostEngine(root, runtime ?? (() => new MockRuntime()));
  const auth = new Auth(engine.store);
  const owner = auth.bootstrap(auth.prepareBootstrap()!, "审计负责人", "test-only-password");
  const collab = new Collab(engine, auth);
  const project = collab.createProject(owner.user.id, { name: "隔离验收" });
  for (const c of engine.store.all<any>("agent_connection")) engine.store.put("agent_connection", { ...c, projectIds: [...c.projectIds, project.id] });
  const invite = collab.createInvite(project.id, owner.user.id);
  const member = collab.acceptInvite(invite.token, undefined, "审计成员", "test-only-password");
  const app = await createApp(engine);
  const call = (url: string, actor: any = owner, payload?: any) => app.inject({
    url, method: payload === undefined ? "GET" : "POST",
    headers: { host: "127.0.0.1:4317", cookie: `relay_session=${actor.token}`, "x-relay-csrf": actor.csrf }, payload,
  });
  const task = engine.createTask({ title: "审计文稿", goal: "写测试稿", criteria: "保留事实", developer: "codex", reviewer: "hermes", kind: "document" }, project.id, owner.user.id);
  return { root, engine, auth, collab, project, owner, member, app, call, task,
    close: async () => { await app.close(); await engine.shutdown(); } };
}
async function until(fn: () => boolean) {
  const end = Date.now() + 4000;
  while (!fn()) { if (Date.now() > end) throw Error("等待测试状态超时"); await new Promise(r => setTimeout(r, 10)); }
}

describe("第二阶段补充验收：独立临时数据，无真实模型", () => {
  it("文稿模拟撰写、固定版本审阅、手动触发修订保持准确父版本", async () => {
    const f=await fixture();
    try {
      const develop=f.collab.createRequest(f.task.id,f.member.user.id,{requestId:id(),role:"develop"});
      f.collab.confirmRequest(develop.id,f.owner.user.id);
      await until(()=>f.engine.detail(f.task.id).runs[0]?.state==="succeeded");
      const v1=f.engine.detail(f.task.id).versions[0];
      const review=f.collab.createRequest(f.task.id,f.member.user.id,{requestId:id(),role:"review",versionId:v1.id});
      f.collab.confirmRequest(review.id,f.owner.user.id);
      await until(()=>f.engine.detail(f.task.id).reviews.length===1);
      expect(f.engine.detail(f.task.id).reviews[0].versionId).toBe(v1.id);
      expect(f.engine.detail(f.task.id).versions).toHaveLength(1);
      const revise=f.collab.createRequest(f.task.id,f.member.user.id,{requestId:id(),role:"revise",versionId:v1.id,feedback:"补充小结"});
      expect(f.engine.detail(f.task.id).runs).toHaveLength(2);
      f.collab.confirmRequest(revise.id,f.owner.user.id);
      await until(()=>f.engine.detail(f.task.id).versions.length===2);
      expect(f.engine.detail(f.task.id).versions[1].parentId).toBe(v1.id);
      expect(f.engine.detail(f.task.id).versions[0].hash).toBe(v1.hash);
    } finally {await f.close();}
  });

  it("项目负责人移除AI所有者时，也应停止其正在执行的任务并隔离晚到结果",async()=>{
    let release:(()=>void)|undefined,started=false,cancelled=false;
    const f=await fixture(()=>({start:async()=>{started=true;await new Promise<void>(r=>{release=r;});return {output:"late",stopped:false};},cancel:async()=>{cancelled=true;},close(){}}));
    try {
      const project=f.collab.createProject(f.member.user.id,{name:"成员创建的项目"});
      const invitation=f.collab.createInvite(project.id,f.member.user.id);
      f.collab.acceptInvite(invitation.token,f.owner.user.id);
      for (const c of f.engine.store.all<any>("agent_connection")) f.engine.store.put("agent_connection", { ...c, projectIds: [...c.projectIds, project.id] });
      const task=f.engine.createTask({title:"移除入口所有者",goal:"写稿",criteria:"完整",developer:"codex",reviewer:"hermes",kind:"document"},project.id,f.member.user.id);
      const req=f.collab.createRequest(task.id,f.member.user.id,{requestId:id(),role:"develop"});
      f.collab.confirmRequest(req.id,f.owner.user.id);await until(()=>started);
      await f.collab.removeMember(project.id,f.owner.user.id,f.member.user.id);
      release!();await until(()=>!["running","stopping","queued"].includes(f.engine.detail(task.id).runs[0].state));
      expect({cancelled,versions:f.engine.detail(task.id).versions.length}).toEqual({cancelled:true,versions:0});
    } finally {release?.();await f.close();}
  });
  it("已建立的事件连接在移除成员后关闭，退出登录后不再发送内容", async () => {
    const f=await fixture();
    await f.app.listen({host:"127.0.0.1",port:0});
    const port=(f.app.server.address() as any).port;
    const streams:any[]=[];
    const connect=async(actor:any)=>{
      let req:any;
      const ready=new Promise<any>((resolve,reject)=>{
        req=httpRequest({host:"127.0.0.1",port,path:`/api/projects/${f.project.id}/events`,headers:{host:"127.0.0.1:4317",cookie:`relay_session=${actor.token}`}},resolve);
        req.on("error",reject);req.end();streams.push(req);
      });
      await until(()=>f.engine.bus.listenerCount("project-event")>0);
      f.collab.sendMessage(f.project.id,f.owner.user.id,{clientId:id(),text:"启动事件验证"});
      const res=await ready;
      const chunks:string[]=[];res.on("data",(b:Buffer)=>chunks.push(b.toString()));
      let ended=false;res.on("end",()=>{ended=true;});
      await until(()=>chunks.length>0);
      return {chunks,ended:()=>ended};
    };
    try {
      const memberStream=await connect(f.member);
      await f.collab.removeMember(f.project.id,f.member.user.id,f.owner.user.id);
      await until(memberStream.ended);
      expect((await f.call(`/api/projects/${f.project.id}/events`,f.member)).statusCode).toBe(404);
      await until(()=>f.engine.bus.listenerCount("project-event")===0);
      const ownerStream=await connect(f.owner);
      const count=ownerStream.chunks.length;
      f.auth.revoke(f.owner.token);
      f.collab.sendMessage(f.project.id,f.owner.user.id,{clientId:id(),text:"退出之后"});
      await until(ownerStream.ended);
      expect(ownerStream.chunks).toHaveLength(count);
    } finally {streams.forEach(s=>s.destroy());await f.close();}
  });

  it("旧数据库迁移保留标识及原数据；畸形旧数据迁移失败不会提交半成品", async () => {
    const root=await mkdtemp(join(tmpdir(),"relay-migration-audit-"));
    const db=new DatabaseSync(join(root,"workbench.sqlite"));
    db.exec("CREATE TABLE objects(kind TEXT NOT NULL,id TEXT PRIMARY KEY,body TEXT NOT NULL)");
    const task={id:id(),projectId:"todo-example",goal:"原始目标",ownerId:"local-owner"};
    db.prepare("INSERT INTO objects VALUES(?,?,?)").run("task",task.id,JSON.stringify(task));db.close();
    const migrated=new Store(root);
    expect(migrated.get<any>("task",task.id)).toMatchObject({...task,kind:"code"});migrated.close();
    const broken=await mkdtemp(join(tmpdir(),"relay-broken-migration-"));
    const raw=new DatabaseSync(join(broken,"workbench.sqlite"));
    raw.exec("CREATE TABLE objects(kind TEXT NOT NULL,id TEXT PRIMARY KEY,body TEXT NOT NULL)");
    raw.prepare("INSERT INTO objects VALUES(?,?,?)").run("task",task.id,"invalid-json");raw.close();
    expect(()=>new Store(broken)).toThrow();
    const check=new DatabaseSync(join(broken,"workbench.sqlite"),{readOnly:true});
    expect((check.prepare("PRAGMA user_version").get() as any).user_version).toBe(0);
    expect((check.prepare("SELECT body FROM objects").get() as any).body).toBe("invalid-json");check.close();
  });
  it("成员不能读取私人详情、编码路径、下载、预览、补测及事件", async () => {
    const f = await fixture();
    try {
      const privateTask = f.engine.createTask({ title: "私人", goal: "private", criteria: "private", developer: "codex", reviewer: "hermes", kind: "document" });
      const v = await f.engine.manualVersion(privateTask.id, "# private", f.owner.user.id);
      for (const url of [`/api/tasks/${privateTask.id}`, `/%61pi/tasks/${privateTask.id}`, `/api/tasks/${privateTask.id}/versions/${v.id}/download`])
        expect((await f.call(url, f.member)).statusCode).toBe(404);
      for (const [suffix, payload] of [["preview", {requestId:id(), role:"develop"}], [`versions/${v.id}/test`, {}], ["adopt", {versionId:v.id, expectedAdoptedVersionId:null}], ["export", {}]] as const)
        expect((await f.call(`/api/tasks/${privateTask.id}/${suffix}`, f.member, payload)).statusCode).toBe(404);
      expect((await f.call("/api/events", f.member)).statusCode).toBe(403);
      const other = f.collab.createProject(f.owner.user.id, {name:"未邀请项目"});
      expect((await f.call(`/api/projects/${other.id}/events`, f.member)).statusCode).toBe(404);
      expect((await f.call(`/api/projects/${f.project.id}/invitations`, f.member, {})).statusCode).toBe(404);
    } finally { await f.close(); }
  });

  it("退出登录、过期、重置密码和禁用均使会话失效；连续错误登录被限制", async () => {
    const f = await fixture();
    try {
      await f.call("/api/logout", f.member, {});
      expect((await f.call("/api/home", f.member)).statusCode).toBe(401);
      const s = f.auth.login("审计成员", "test-only-password");
      f.auth.resetPassword(f.member.user.id, "replacement-test-password");
      expect(f.auth.session(s.token)).toBeUndefined();
      const active = f.auth.login("审计成员", "replacement-test-password");
      const record = f.auth.session(active.token)!.record;
      f.engine.store.put("session", {...record, expiresAt:"2000-01-01"});
      expect(f.auth.session(active.token)).toBeUndefined();
      const fresh = f.auth.login("审计成员", "replacement-test-password");
      const user = f.auth.findUserByUsername("审计成员")!;
      f.engine.store.put("user", {...user, disabledAt:new Date().toISOString()});
      expect(f.auth.session(fresh.token)).toBeUndefined();
      for (let i=0;i<5;i++) expect(()=>f.auth.login("审计负责人", "incorrect")).toThrow();
      expect(()=>f.auth.login("审计负责人", "test-only-password")).toThrow("尝试过多");
    } finally { await f.close(); }
  });

  it("资料数量、总字节、跨项目引用、非法格式与疑似凭据被拦截；分享为独立快照", async () => {
    const f = await fixture();
    try {
      expect(()=>f.collab.createSource(f.project.id,f.owner.user.id,{name:"x.md",content:"a".repeat(200*1024+1)})).toThrow();
      for (const input of [{name:"x.html",content:"ok"},{name:"x.md",content:"a\0b"},{name:"x.md",content:"sk-SYNTHETICONLY1234567890"}])
        expect(()=>f.collab.createSource(f.project.id,f.owner.user.id,input)).toThrow();
      const sources = Array.from({length:6},()=>f.collab.createSource(f.project.id,f.owner.user.id,{name:"x.md",content:"x"}));
      expect(()=>f.collab.validateTaskSources(f.project.id,sources.map(s=>s.id),[])).toThrow();
      const large = [1,2].map(()=>f.collab.createSource(f.project.id,f.owner.user.id,{name:"large.md",content:"a".repeat(140*1024)}));
      expect(()=>f.collab.validateTaskSources(f.project.id,large.map(s=>s.id),[])).toThrow("256 KiB");
      const other=f.collab.createProject(f.owner.user.id,{name:"other"});
      expect(()=>f.collab.validateTaskSources(other.id,[sources[0].id],[])).toThrow();
      const note=f.engine.addNote(f.task.id,"原始说明");
      const copied=f.collab.copyPrivate(f.project.id,f.owner.user.id,{kind:"note",id:note.id});
      f.engine.store.put("note",{...note,text:"后来变更"});
      expect(f.engine.store.get<any>("source",copied.id).content).toBe("原始说明");
      expect(f.engine.detail(f.task.id).runs).toHaveLength(0);
    } finally { await f.close(); }
  });

  it("过期、取消、模型变化和输入篡改的请求不能确认，重试不重复创建请求", async () => {
    const f=await fixture();
    try {
      const make=()=>f.collab.createRequest(f.task.id,f.member.user.id,{requestId:id(),role:"develop"});
      const expired=make(); f.engine.store.put("execution_request",{...expired,expiresAt:"2000-01-01"});
      expect(()=>f.collab.confirmRequest(expired.id,f.owner.user.id)).toThrow("过期");
      const cancelled=make(); f.collab.cancelRequest(cancelled.id,f.member.user.id);
      expect(()=>f.collab.confirmRequest(cancelled.id,f.owner.user.id)).toThrow("关闭");
      const changed=make(); f.engine.store.put("execution_request",{...changed,data:{...changed.data,feedback:"篡改输入"}});
      expect(()=>f.collab.confirmRequest(changed.id,f.owner.user.id)).toThrow("资料已变化");
      const model=make(); f.engine.store.put("execution_request",{...model,modelAtRequest:"changed-model"});
      expect(()=>f.collab.confirmRequest(model.id,f.owner.user.id)).toThrow("模型信息已变化");
      const repeat=make();
      expect(f.collab.createRequest(f.task.id,f.member.user.id,repeat.data).id).toBe(repeat.id);
      expect(f.engine.detail(f.task.id).runs).toHaveLength(0);
    } finally { await f.close(); }
  });

  it("忙碌时请求保留，移除运行中的请求人后晚到成果不发布", async () => {
    let release: (()=>void)|undefined, started=false;
    const f=await fixture(()=>({start:async(ctx:any)=>{started=true;await new Promise<void>(r=>{release=r;});return {output:"late result",stopped:false};},cancel:async()=>{},close(){}}));
    try {
      const first=f.collab.createRequest(f.task.id,f.member.user.id,{requestId:id(),role:"develop"});
      f.collab.confirmRequest(first.id,f.owner.user.id);
      await until(()=>started);
      const next=f.collab.createRequest(f.task.id,f.member.user.id,{requestId:id(),role:"develop"});
      expect(()=>f.collab.confirmRequest(next.id,f.owner.user.id)).toThrow();
      expect(f.engine.store.get<any>("execution_request",next.id).state).toBe("pending");
      await f.collab.removeMember(f.project.id,f.member.user.id,f.owner.user.id);
      release!();
      await until(()=>!["running","stopping","queued"].includes(f.engine.detail(f.task.id).runs[0].state));
      expect(f.engine.detail(f.task.id).versions).toHaveLength(0);
      expect((await f.call(`/api/tasks/${f.task.id}`,f.member)).statusCode).toBe(404);
      expect(f.engine.store.get<any>("execution_request",next.id).state).toBe("cancelled");
    } finally { release?.(); await f.close(); }
  });

  it("同时编辑保留两稿，旧采纳决定被拒绝，导出不覆盖且与采纳文件一致", async () => {
    const f=await fixture();
    try {
      const base=await f.engine.manualVersion(f.task.id,"# 基础",f.owner.user.id);
      const versions=await Promise.all([f.engine.manualVersion(f.task.id,"# 甲稿",f.owner.user.id,base.id),f.engine.manualVersion(f.task.id,"# 乙稿",f.member.user.id,base.id)]);
      expect(f.engine.detail(f.task.id).versions).toHaveLength(3);
      f.engine.adopt(f.task.id,versions[0].id,f.owner.user.id,null);
      expect(()=>f.engine.adopt(f.task.id,versions[1].id,f.owner.user.id,null)).toThrow("采纳状态已变化");
      const one=await f.engine.export(f.task.id), two=await f.engine.export(f.task.id);
      expect(one.path).not.toBe(two.path);
      expect(await readFile(join(one.path,"document.md"),"utf8")).toBe("# 甲稿");
      expect(await readFile(join(two.path,"document.md"),"utf8")).toBe("# 甲稿");
      // At least one concurrent save must disclose its stale base.
      expect(versions.some(v=>v.conflict)).toBe(true);
    } finally { await f.close(); }
  });

  it("恢复保留账号和成果，使邀请、会话、请求、授权失效，在途任务待核实", async () => {
    const f=await fixture();
    const v=await f.engine.manualVersion(f.task.id,"# 恢复稿",f.owner.user.id);
    const request=f.collab.createRequest(f.task.id,f.member.user.id,{requestId:id(),role:"develop"});
    const other=f.collab.createProject(f.owner.user.id,{name:"待加入"});
    const invitation=f.collab.createInvite(other.id,f.owner.user.id);
    f.engine.store.put("run",{id:id(),taskId:f.task.id,state:"running",requestId:id(),role:"develop",agent:"codex"});
    f.engine.store.put("approval",{id:id(),state:"pending"});
    await f.close();
    const dir=await mkdtemp(join(tmpdir(),"relay-restore-audit-"));
    await backup(f.root,join(dir,"backup"));
    await restore(join(dir,"backup"),join(dir,"restored"));
    const store=new Store(join(dir,"restored/data"));
    try {
      const auth=new Auth(store);
      expect(auth.session(f.owner.token)).toBeUndefined();
      expect(auth.login("审计负责人","test-only-password").user.id).toBe(f.owner.user.id);
      expect(store.get<any>("invitation",invitation.id).state).toBe("revoked");
      expect(store.get<any>("execution_request",request.id).state).toBe("expired");
      expect(store.all<any>("run")[0].state).toBe("unknown");
      expect(store.all<any>("approval")[0].state).toBe("expired");
      expect(store.get<any>("version",v.id).hash).toBe(v.hash);
    } finally {store.close();}
    await writeFile(join(dir,`backup/artifacts/${v.id}/document.md`),"tampered");
    await expect(restore(join(dir,"backup"),join(dir,"corrupt"))).rejects.toThrow();
  });
});
