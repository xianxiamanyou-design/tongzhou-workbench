import type { WorkItem } from "../../../packages/contracts/src/project-work.js";

const categories = new Set(["main", "blocker", "efficiency", "quality", "later"]);
const fail = (message: string): never => { throw Object.assign(Error(message), { statusCode: 409 }); };

/** The same graph validation is used before a write and during backup/restore.
 * Relations organize work; they never confer model or file authority. */
export function validateWorkRelations(items: readonly WorkItem[]) {
  const byId = new Map(items.map(item => [item.id, item]));
  if (byId.size !== items.length) fail("工作项标识重复");
  const remaining = new Map<string, number>(), dependents = new Map<string, string[]>();
  for (const item of items) {
    if (item.category !== undefined && !categories.has(item.category)) fail("工作项分类不受支持");
    for (const links of [item.prerequisiteIds, item.relatedIds]) {
      if (links === undefined) continue;
      if (!Array.isArray(links) || links.length > 20 || new Set(links).size !== links.length ||
        links.some(key => typeof key !== "string" || key === item.id || !byId.has(key) || byId.get(key)!.projectId !== item.projectId))
        fail("工作项关系不能重复、指向自身或跨项目");
    }
    remaining.set(item.id, item.prerequisiteIds?.length ?? 0);
    for (const key of item.prerequisiteIds ?? []) {
      const next = dependents.get(key) ?? [];
      next.push(item.id); dependents.set(key, next);
    }
  }
  const ready = [...remaining].filter(([, count]) => count === 0).map(([key]) => key);
  let visited = 0;
  while (ready.length) {
    visited++;
    for (const key of dependents.get(ready.pop()!) ?? []) {
      const count = remaining.get(key)! - 1; remaining.set(key, count);
      if (!count) ready.push(key);
    }
  }
  if (visited !== items.length) fail("前置关系形成循环，请调整后再保存");
}

export function unfinishedPrerequisites(item: WorkItem, items: readonly WorkItem[]) {
  const byId = new Map(items.map(value => [value.id, value]));
  return (item.prerequisiteIds ?? []).filter(key => byId.get(key)?.state !== "done")
    .map(key => byId.get(key)?.title ?? "事项已不可取得");
}
