import { it, expect } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Engine } from "../apps/server/src/engine.js";
import { Auth } from "../apps/server/src/auth.js";
import { Collab } from "../apps/server/src/collab.js";
import { ProjectWork } from "../apps/server/src/project-work.js";
import { createApp } from "../apps/server/src/app.js";
import { MockRuntime } from "../apps/worker/src/mock.js";
import { backup, restore } from "../scripts/backup.js";
import { Store, id } from "../apps/server/src/store.js";
import { PendingInbox } from "../apps/server/src/pending-inbox.js";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(),"relay-pending-dismiss-")), engine = new Engine(root,()=>new MockRuntime(),true), auth = new Auth(engine.store);
  const owner = auth.bootstrap(auth.prepareBootstrap()!,"待办主人","test-password"), collab = new Collab(engine,auth);
  const p = collab.createProject(owner.user.id,{name:"待办保护"});
  const member = collab.acceptInvite(collab.createInvite(p.id,owner.user.id).token,undefined,"待办队友","test-password");
  const work = new ProjectWork(collab), item = work.create(p.id, owner.user.id, {title:"不要删除原工作",assigneeId:owner.user.id,clientId:id()});
  const app = await createApp(engine);
  const call = (path:string,body?:any,actor:{token?:string;csrf?:string}=owner)=>app.inject({url:`/api${path}`,method:body === undefined?"GET":"POST",headers:{host:"127.0.0.1:4317",cookie:`relay_session=${actor.token}`,"x-relay-csrf":actor.csrf},payload:body});
  const current = async()=> (await call("/pending-actions")).json();
  const close = async()=>{await app.close();await engine.shutdown();};
  return {root,engine,collab,p,owner,member,item,call,current,close};
}
it("删除待办只影响自己，重复操作和撤销不删除原工作或调用模型",async()=>{
  const f=await fixture();try {
    const before=f.engine.store.get("work_item",f.item.id), row=(await f.current()).reminders.find((r:any)=>r.id===`work:${f.item.id}`);
    const cmd={itemId:row.id,fingerprint:row.fingerprint};
    expect((await f.call("/pending-actions/dismiss",cmd,f.member)).statusCode).toBe(404);
    expect((await f.call("/pending-actions/dismiss",{...cmd,ownerId:f.member.user.id})).statusCode).toBe(400);
    for(let n=0;n<2;n++)expect((await f.call("/pending-actions/dismiss",cmd)).statusCode).toBe(200);
    expect((await f.current()).work).toEqual([]);expect((await f.current()).removed.map((r:any)=>r.id)).toContain(row.id);
    expect(f.engine.store.get("work_item",f.item.id)).toEqual(before);
    expect((await f.call("/pending-actions/restore",cmd)).statusCode).toBe(200);
    expect((await f.current()).work.map((r:any)=>r.id)).toContain(row.id);
    expect(f.engine.store.all("run")).toHaveLength(0);
  }finally{await f.close();}
});
it("内容更新重新提醒；旧页面和撤权后不能覆盖或读取待办",async()=>{
  const f=await fixture();try {
    const row=(await f.current()).reminders.find((r:any)=>r.id===`work:${f.item.id}`),cmd={itemId:row.id,fingerprint:row.fingerprint};
    await f.call("/pending-actions/dismiss",cmd);
    f.engine.store.put("work_item",{...f.item,title:"已经更新的工作",revision:1});
    expect((await f.current()).work).toHaveLength(1);
    expect((await f.call("/pending-actions/dismiss",cmd)).statusCode).toBe(409);
    expect((await f.call("/pending-actions/restore",cmd)).statusCode).toBe(409);
    f.engine.store.put("work_item",{...f.item,state:"done",revision:2});
    expect((await f.call("/pending-actions/restore",cmd)).statusCode).toBe(404);
    expect((await f.current()).removed).toHaveLength(0);
    await f.collab.removeMember(f.p.id,f.member.user.id,f.owner.user.id);
    expect(JSON.stringify((await f.call("/pending-actions",undefined,f.member)).json())).not.toContain(f.p.id);
  }finally{await f.close();}
});
it("个人待办移除可备份恢复；不复活或完成原工作",async()=>{
  const f=await fixture(), row=(await f.current()).reminders.find((r:any)=>r.id===`work:${f.item.id}`);
  await f.call("/pending-actions/dismiss",{itemId:row.id,fingerprint:row.fingerprint});await f.close();
  await backup(f.root,join(f.root,"saved"));await restore(join(f.root,"saved"),join(f.root,"recovered"));
  const s=new Store(join(f.root,"recovered/data"));try {
    expect(s.all<any>("pending_dismissal")[0]).toMatchObject({ownerId:f.owner.user.id,itemId:row.id});
    expect(s.get<any>("work_item",f.item.id).state).toBe("todo");expect(s.all("run")).toHaveLength(0);
  }finally{s.close();}
});
it("隐藏审批和澄清只保存个人偏好，不产生同意、答案或工具授权",async()=>{
  const f=await fixture();try{
    const approval={id:id(),projectId:f.p.id,runId:id(),action:"写入文件",state:"pending"},question={id:id(),projectId:f.p.id,runId:id(),state:"pending",questions:[{id:"q",question:"选哪个方案？"}]};
    f.engine.store.put("approval",approval);f.engine.store.put("question",question);
    const inbox=new PendingInbox(f.engine.store,actor=>({approvals:actor===f.owner.user.id?[approval]:[],questions:actor===f.owner.user.id?[question]:[],paused:[],grants:[],work:[],activeGoals:[]}));
    for(const r of inbox.view(f.owner.user.id).reminders)inbox.change(f.owner.user.id,{itemId:r.id,fingerprint:r.fingerprint});
    expect(inbox.view(f.owner.user.id).removed).toHaveLength(2);
    expect(f.engine.store.get("approval",approval.id)).toEqual(approval);expect(f.engine.store.get("question",question.id)).toEqual(question);
    expect(f.engine.store.all("run")).toHaveLength(0);
    const r=inbox.view(f.owner.user.id).removed[0];expect(()=>inbox.change(f.member.user.id,{itemId:r.id,fingerprint:r.fingerprint})).toThrow("无权");
    f.engine.store.delete("approval",approval.id);f.engine.store.delete("question",question.id);
  }finally{await f.close();}
});
