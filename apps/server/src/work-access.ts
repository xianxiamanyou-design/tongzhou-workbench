import type { Store } from "./store.js";
import { projectActive, assertProjectActive } from "./project-state.js";
import type {
  Membership,
  Project,
  Task,
  User,
} from "../../../packages/contracts/src/index.js";
import type { WorkAccess } from "../../../packages/contracts/src/work-conversations.js";
export const workAccessId = (projectId: string) => `work-access:${projectId}`;
export function workAccess(store: Store, projectId: string): WorkAccess {
  return (
    store
      .all<WorkAccess>("work_access")
      .find((a) => a.projectId === projectId) ?? {
      id: workAccessId(projectId),
      projectId,
      revision: 0,
      writers: [],
      updatedAt: "",
    }
  );
}
export function canWriteWork(store: Store, projectId: string, actor: string) {
  if (!projectActive(store, projectId)) return false;
  if (!store.all<User>("user").some((u) => u.id === actor && !u.disabledAt))
    return false;
  const project = store.get<Project>("project", projectId);
  if (project.ownerId === actor) return true;
  if (project.visibility === "private") return false;
  const membership = store
    .all<Membership>("membership")
    .find((m) => m.projectId === projectId && m.userId === actor);
  return (
    !!membership &&
    workAccess(store, projectId).writers.some(
      (w) => w.userId === actor && w.membershipId === membership.id,
    )
  );
}
export function assertWorkWriter(
  store: Store,
  projectId: string,
  actor: string,
) {
  if (!canWriteWork(store, projectId, actor))
    throw Object.assign(
      Error("只有项目负责人或已获授权的成员可以在 AI 工作中发送消息"),
      { statusCode: 403 },
    );
}
/** Existing invitation-code members retain their historical behavior. Social
 * invitations never grant AI work merely by establishing friendship. */
export function requiresWorkGrant(
  store: Store,
  projectId: string,
  actor: string,
): boolean {
  const project = store.get<Project>("project", projectId);
  if (project.ownerId === actor) return false;
  return store
    .all<Membership>("membership")
    .some(
      (m) =>
        m.projectId === projectId &&
        m.userId === actor &&
        m.joinedVia === "social",
    );
}
export function assertProjectAIWriter(
  store: Store,
  projectId: string,
  actor: string,
) {
  if (requiresWorkGrant(store, projectId, actor))
    assertWorkWriter(store, projectId, actor);
}
export function assertWorkTaskWriter(store: Store, task: Task, actor: string) {
  if (
    task.workConversationId ||
    requiresWorkGrant(store, task.projectId, actor)
  )
    assertWorkWriter(store, task.projectId, actor);
}

/** Manual document saves preserve legacy collaboration, while social members
 * and work conversations use the existing explicit writing permission. Check
 * membership again at publication: materializing a snapshot is asynchronous. */
export function assertDocumentVersionWriter(store: Store, task: Task, actor: string) {
  assertProjectActive(store, task.projectId);
  const project = store.get<Project>("project", task.projectId);
  const member = project.ownerId === actor || (project.visibility !== "private" &&
    store.all<Membership>("membership").some(m => m.projectId === project.id && m.userId === actor));
  if (!member || !store.all<User>("user").some(u => u.id === actor && !u.disabledAt))
    throw Object.assign(Error("记录不存在或无权访问"), { statusCode: 404 });
  if (store.all<{ taskId: string; deleted?: boolean }>("task_management").some(m => m.taskId === task.id && m.deleted))
    throw Object.assign(Error("此对话已移入回收站，请先恢复"), { statusCode: 409 });
  try { assertWorkTaskWriter(store, task, actor); }
  catch (error: any) {
    if (error.statusCode === 403)
      throw Object.assign(Error("保存新文稿版本需要项目负责人授予写入许可；原稿已保留"), { statusCode: 403 });
    throw error;
  }
}

export function canSaveDocumentVersion(store: Store, task: Task, actor: string) {
  if (task.kind !== "document") return false;
  try { assertDocumentVersionWriter(store, task, actor); return true; }
  catch { return false; }
}
