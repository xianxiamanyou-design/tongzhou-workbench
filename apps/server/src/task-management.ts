import { z } from "zod";
import type { Collab } from "./collab.js";
import type { Task } from "../../../packages/contracts/src/index.js";
import { now } from "./store.js";

export type TaskManagement = {
  id: string; taskId: string; revision: number; archived: boolean; deleted: boolean;
  updatedAt?: string; updatedBy?: string;
};
const input = z.object({revision:z.number().int().nonnegative(), action:z.enum(["rename","archive","unarchive","delete","restore","pin","unpin","unread","read"]), title:z.string().trim().min(1).max(200).optional()}).strict();
const conflict = (text:string) => Object.assign(Error(text),{statusCode:409});
export class TaskManager {
  constructor(private collab:Collab) {}
  private get store(){return this.collab.store;}
  state(taskId:string):TaskManagement {
    return this.store.all<TaskManagement>("task_management").find(s=>s.taskId===taskId) ?? {id:`task-management:${taskId}`,taskId,revision:0,archived:false,deleted:false};
  }
  list(actor:string) {
    return this.store.all<Task>("task").filter(t=>this.collab.isMember(t.projectId,actor)).map(t=>({
      ...this.state(t.id),
      preference:this.store.all<any>("task_preference").find(p=>p.taskId===t.id&&p.userId===actor) ?? {pinned:false,unread:false},
    }));
  }
  update(taskId:string, actor:string, raw:unknown) {
    const data=input.parse(raw), task=this.store.get<Task>("task",taskId);
    const project=this.collab.project(task.projectId,actor);
    const personal=["pin","unpin","unread","read"].includes(data.action);
    if(!personal&&task.ownerId!==actor&&project.ownerId!==actor)throw Object.assign(Error("仅创建者或项目负责人可管理此对话"),{statusCode:403});
    return this.store.transaction(()=>{
      const state=this.state(taskId);
      if(state.revision!==data.revision)throw conflict("对话已变化，请刷新后重试");
      if(personal){
        const key=`task-preference:${actor}:${taskId}`;
        const previous=this.store.all<any>("task_preference").find(p=>p.id===key)??{id:key,userId:actor,taskId,pinned:false,unread:false};
        this.store.put("task_preference",{...previous,...(["pin","unpin"].includes(data.action)?{pinned:data.action==="pin"}:{unread:data.action==="unread"})});
        return state;
      }
      if(state.deleted&&data.action!=="restore")throw conflict("此对话在回收站中，请先恢复");
      if(["delete","archive"].includes(data.action)){
        if(this.store.all<any>("run").some(r=>r.taskId===taskId&&["queued","running","waiting_approval","stopping","unknown"].includes(r.state)))throw conflict("有执行中或待核实运行，不能归档或删除");
        if(this.store.all<any>("work_goal").some(g=>g.taskId===taskId&&g.state==="running"))throw conflict("请先暂停此任务的持续目标");
      }
      if(data.action==="rename"){
        if(!data.title)throw conflict("请输入对话名称");
        this.store.put("task",{...task,title:data.title});
        if(task.workConversationId){const c=this.store.get<any>("work_conversation",task.workConversationId);this.store.put("work_conversation",{...c,title:data.title});}
      }
      if(data.action==="delete"){
        for(const r of this.store.all<any>("execution_request").filter(r=>r.taskId===taskId&&r.state==="pending"))this.store.put("execution_request",{...r,state:"cancelled",closeReason:"对话移入回收站"});
        const goals=new Set(this.store.all<any>("work_goal").filter(g=>g.taskId===taskId).map(g=>g.id));
        for(const grant of this.store.all<any>("goal_grant").filter(g=>goals.has(g.goalId)&&!g.revokedAt))this.store.put("goal_grant",{...grant,revokedAt:now()});
      }
      const next={...state,revision:state.revision+1,updatedAt:now(),updatedBy:actor,
        ...(data.action==="archive"?{archived:true}:data.action==="unarchive"?{archived:false}:data.action==="delete"?{deleted:true}:data.action==="restore"?{deleted:false}:{}),
      };
      this.store.put("task_management",next);
      this.collab.engine.bus.emit("project-event",{projectId:task.projectId});
      return next;
    });
  }
}
