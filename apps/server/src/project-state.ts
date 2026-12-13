import type { Store } from "./store.js";
import type { ProjectManagement } from "../../../packages/contracts/src/project-library.js";

export function projectManagement(store: Store, projectId: string): ProjectManagement {
  try { return store.get<ProjectManagement>("project_management", `project-management:${projectId}`); }
  catch (e: any) { if (e.statusCode !== 404) throw e; }
  return {id: `project-management:${projectId}`, projectId, revision: 0, archived: false, deleted: false};
}
export function projectActive(store: Store, projectId: string) {
  const state = projectManagement(store, projectId);
  return !state.archived && !state.deleted;
}
export function assertProjectActive(store: Store, projectId: string) {
  if (!projectActive(store, projectId)) throw Object.assign(Error("项目已归档或移入回收站，请先恢复后再工作"), {statusCode: 409});
}
