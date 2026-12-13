import { z } from "zod";
import type { PlanVersion } from "../../../packages/contracts/src/index.js";
import type { Collab } from "./collab.js";
import { id, now } from "./store.js";
import { hash, redact } from "./files.js";

export class Plans {
  constructor(public collab: Collab) {}
  list(taskId: string, actor: string) {
    this.collab.task(taskId, actor);
    return this.collab.store
      .all<PlanVersion>("plan_version")
      .filter((v) => v.taskId === taskId)
      .map((v) => ({
        ...v,
        approval: this.collab.store
          .all<any>("plan_approval")
          .find((a) => a.planVersionId === v.id),
      }));
  }
  save(taskId: string, actor: string, raw: unknown) {
    const task = this.collab.task(taskId, actor);
    const d = z
      .object({
        content: z.string().trim().min(1).max(30000),
        baseVersionId: z.guid().optional(),
      })
      .strict()
      .parse(raw);
    if (redact(d.content) !== d.content) throw Error("计划包含疑似凭据");
    const versions = this.list(taskId, actor);
    if (versions.at(-1)?.id !== d.baseVersionId)
      throw Error("计划已有新版本，请重新查看后保存");
    return this.collab.store.put<PlanVersion>("plan_version", {
      id: id(),
      projectId: task.projectId,
      taskId,
      authorId: actor,
      parentId: d.baseVersionId,
      content: d.content,
      hash: hash(d.content),
      createdAt: now(),
    });
  }
  approve(key: string, actor: string) {
    const v = this.collab.store.get<PlanVersion>("plan_version", key);
    this.collab.project(v.projectId, actor, true);
    if (hash(v.content) !== v.hash) throw Error("计划校验失败");
    if (this.list(v.taskId, actor).at(-1)?.id !== key)
      throw Error("只能批准最新计划，旧版本继续保留");
    return this.collab.store.put("plan_approval", {
      id: `plan-approval:${key}`,
      planVersionId: key,
      ownerId: actor,
      hash: v.hash,
      createdAt: now(),
    });
  }
}
