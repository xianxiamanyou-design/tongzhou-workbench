import { z } from "zod";
import type { Collab } from "./collab.js";
import type { Project, Task } from "../../../packages/contracts/src/index.js";
import { projectLibraryCommand, type ProjectLibrary, type ProjectLibrarySnapshot } from "../../../packages/contracts/src/project-library.js";
import { projectManagement } from "./project-state.js";
import { id, now } from "./store.js";

const conflict = (message: string) => Object.assign(Error(message), {statusCode: 409});
const lifecycleCommand = z.object({revision: z.number().int().nonnegative(), action: z.enum(["rename", "archive", "unarchive", "delete", "restore"]), name: z.string().trim().min(1).max(100).optional()}).strict();
export class ProjectLibraryManager {
  constructor(private collab: Collab) {}
  private get store() { return this.collab.store; }
  private library(actor: string): ProjectLibrary {
    try { return structuredClone(this.store.get<ProjectLibrary>("project_library", `project-library:${actor}`)); }
    catch (e: any) { if (e.statusCode !== 404) throw e; }
    return {id: `project-library:${actor}`, userId: actor, revision: 0, categories: [], uncategorized: [], uncategorizedCollapsed: false};
  }
  snapshot(actor: string): ProjectLibrarySnapshot {
    const projects = this.store.all<Project>("project")
      .filter(p => this.collab.isMember(p.id, actor) || p.ownerId === actor)
      .sort((a,b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .map(project => ({project, management: projectManagement(this.store, project.id), canManage: project.ownerId === actor}));
    const visible = new Set(projects.map(p => p.project.id)), library = this.library(actor);
    library.categories.forEach(c => c.projectIds = c.projectIds.filter(p => visible.has(p)));
    const categorized = new Set(library.categories.flatMap(c => c.projectIds));
    library.uncategorized = library.uncategorized.filter(p => visible.has(p) && !categorized.has(p));
    const assigned = new Set([...library.uncategorized, ...library.categories.flatMap(c => c.projectIds)]);
    library.uncategorized.push(...projects.map(p => p.project.id).filter(p => !assigned.has(p)));
    return {library, projects};
  }
  update(actor: string, raw: unknown) {
    const data = projectLibraryCommand.parse(raw);
    return this.store.transaction(() => {
      const current = this.library(actor);
      if (current.revision !== data.revision) throw conflict("分类或排序已变化，请刷新后重试");
      // Only this account's accessible projects are materialized; a revoked
      // membership cannot leave IDs in a response or be used to move a project.
      const {library, projects} = this.snapshot(actor);
      const visible = new Set(projects.map(p => p.project.id));
      const category = data.categoryId ? library.categories.find(c => c.id === data.categoryId) : undefined;
      if (data.categoryId && !category) throw conflict("分类已不存在，请刷新");
      const uniqueName = () => {
        if (!data.name) throw Error("请输入分类名称");
        if (library.categories.some(c => c.id !== (data.action === "rename_category" ? data.categoryId : undefined) && c.name.toLocaleLowerCase() === data.name!.toLocaleLowerCase())) throw conflict("已有同名分类");
      };
      const group = () => category?.projectIds ?? library.uncategorized;
      const selectedProjects = (ids: string[] = []) => {
        if (new Set(ids).size !== ids.length || ids.some(p => !visible.has(p))) throw Object.assign(Error("项目不存在或无权整理"), {statusCode: 404});
        return ids;
      };
      switch (data.action) {
        case "create_category":
          uniqueName(); if (library.categories.length >= 50) throw Error("最多创建50个分类");
          library.categories.push({id: id(), name: data.name!, collapsed: false, projectIds: selectedProjects(data.projectIds)}); break;
        case "rename_category":
          if (!category) throw Error("请选择分类"); uniqueName(); category.name = data.name!;
          if (data.projectIds) category.projectIds = selectedProjects(data.projectIds); break;
        case "delete_category":
          if (!category) throw Error("请选择分类");
          library.categories = library.categories.filter(c => c.id !== category.id);
          library.uncategorized.push(...category.projectIds.filter(p=>!library.categories.some(c=>c.projectIds.includes(p)) && !library.uncategorized.includes(p))); break;
        case "assign": {
          if (!data.projectIds?.length) throw Error("请选择项目");
          selectedProjects(data.projectIds);
          const selected = new Set(data.projectIds);
          // Add to one category; do not remove membership in other categories.
          if (!category) library.categories.forEach(c => c.projectIds = c.projectIds.filter(p => !selected.has(p)));
          else category.projectIds = category.projectIds.filter(p => !selected.has(p));
          library.uncategorized = library.uncategorized.filter(p => !selected.has(p));
          const target = group();
          if (data.beforeId && !target.includes(data.beforeId)) throw conflict("目标项目不在此分类中");
          target.splice(data.beforeId ? target.indexOf(data.beforeId) : target.length, 0, ...data.projectIds); break;
        }
        case "remove_from_category":
          if (!category || !data.projectId) throw Error("请选择分类与项目");
          selectedProjects([data.projectId]); category.projectIds = category.projectIds.filter(p => p !== data.projectId); break;
        case "set_categories": {
          if (!data.projectId || !data.categoryIds) throw Error("请选择项目与分类");
          selectedProjects([data.projectId]);
          if (new Set(data.categoryIds).size !== data.categoryIds.length || data.categoryIds.some(c => !library.categories.some(x => x.id === c))) throw conflict("分类已变化，请刷新");
          for (const c of library.categories) {
            if (data.categoryIds.includes(c.id)) { if (!c.projectIds.includes(data.projectId)) c.projectIds.push(data.projectId); }
            else c.projectIds = c.projectIds.filter(p => p !== data.projectId);
          } break;
        }
        case "order_project": {
          const target = group(), index = data.projectId ? target.indexOf(data.projectId) : -1;
          if (index < 0) throw conflict("项目不在此分类中");
          if (data.direction) {
            const next = index + (data.direction === "up" ? -1 : 1);
            if (next >= 0 && next < target.length) [target[index], target[next]] = [target[next], target[index]];
          } else {
            if (data.beforeId === data.projectId) break;
            if (data.beforeId && !target.includes(data.beforeId)) throw conflict("排序目标不在此分类中");
            const [entry] = target.splice(index, 1); target.splice(data.beforeId ? target.indexOf(data.beforeId) : target.length, 0, entry);
          } break;
        }
        case "order_category": {
          if (!category || !data.direction) throw Error("请选择分类与排序方向");
          const index = library.categories.indexOf(category), next = index + (data.direction === "up" ? -1 : 1);
          if (next >= 0 && next < library.categories.length) [library.categories[index], library.categories[next]] = [library.categories[next], library.categories[index]]; break;
        }
        case "collapse":
          if (data.collapsed === undefined) throw Error("请选择展开状态");
          if (category) category.collapsed = data.collapsed; else library.uncategorizedCollapsed = data.collapsed; break;
      }
      const assigned = new Set(library.categories.flatMap(c => c.projectIds));
      library.uncategorized = library.uncategorized.filter(p => !assigned.has(p));
      library.uncategorized.push(...projects.map(p => p.project.id).filter(p => !assigned.has(p) && !library.uncategorized.includes(p)));
      library.revision++;
      this.store.put("project_library", library);
      this.collab.engine.bus.emit("project-event", {userId: actor, type: "project-library"});
      return this.snapshot(actor);
    });
  }
  manage(projectId: string, actor: string, raw: unknown) {
    const data = lifecycleCommand.parse(raw), project = this.store.get<Project>("project", projectId);
    if (project.ownerId !== actor) throw Object.assign(Error("仅项目负责人可以归档、删除或恢复项目"), {statusCode: 403});
    const result = this.store.transaction(() => {
      const state = projectManagement(this.store, projectId);
      if (state.revision !== data.revision) throw conflict("项目状态已变化，请刷新后重试");
      if (state.deleted && data.action !== "restore") throw conflict("请先从回收站恢复项目");
      if (["archive", "delete"].includes(data.action)) {
        const tasks = new Set(this.store.all<Task>("task").filter(t => t.projectId === projectId).map(t => t.id));
        if (this.store.all<any>("run").some(r => tasks.has(r.taskId) && ["queued", "running", "waiting_approval", "stopping", "unknown"].includes(r.state))) throw conflict("项目有执行中或待核实运行，请先停止或核实");
        if (this.store.all<any>("work_goal").some(g => g.projectId === projectId && g.state === "running")) throw conflict("请先暂停项目的持续目标");
        for (const r of this.store.all<any>("execution_request").filter(r => r.projectId === projectId && r.state === "pending")) this.store.put("execution_request", {...r, state: "cancelled", closeReason: "项目已归档或移入回收站"});
        for (const invite of this.store.all<any>("invitation").filter(i => i.projectId === projectId && i.state === "pending")) this.store.put("invitation", {...invite, state: "revoked"});
        const goals = new Set(this.store.all<any>("work_goal").filter(g => tasks.has(g.taskId)).map(g => g.id));
        for (const grant of this.store.all<any>("goal_grant").filter(g => goals.has(g.goalId) && !g.revokedAt)) this.store.put("goal_grant", {...grant, revokedAt: now()});
      }
      if (data.action === "rename") {
        if (!data.name) throw Error("请输入项目名称");
        this.store.put("project", {...project, name: data.name});
      }
      const next = {...state, revision: state.revision + 1, updatedAt: now(), updatedBy: actor,
        ...(data.action === "archive" ? {archived: true} : data.action === "unarchive" ? {archived: false} : data.action === "delete" ? {deleted: true} : data.action === "restore" ? {deleted: false, archived: false} : {}),
      };
      this.store.put("project_management", next);
      return next;
    });
    this.collab.engine.bus.emit("authorization-changed");
    this.collab.engine.bus.emit("project-event", {projectId, type: "project-management"});
    return result;
  }
}
