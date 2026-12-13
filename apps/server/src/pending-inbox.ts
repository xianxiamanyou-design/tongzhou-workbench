import type { Store } from "./store.js";
import { now } from "./store.js";
import { hash } from "./files.js";
import { pendingReminderCommand, type PendingDismissal, type PendingReminder } from "../../../packages/contracts/src/pending-inbox.js";

type PendingSnapshot = {questions: any[]; approvals: any[]; paused: any[]; grants: any[]; work: any[]; activeGoals: any[]};
/** Personal reminders only. The authoritative question, approval and outcome
 * are never changed by dismissal. Visibility is recomputed on every request. */
export class PendingInbox {
  constructor(private store: Store, private collect: (actor: string) => PendingSnapshot) {}
  private rows(actor: string) {
    const snapshot = this.collect(actor), reminders: PendingReminder[] = [];
    const specs = [["work", "work"], ["questions", "question"], ["approvals", "approval"], ["paused", "paused"], ["grants", "grant"]] as const;
    for (const [key, kind] of specs) for (const row of snapshot[key]) {
      const id = kind === "work" ? row.id : `${kind}:${row.id}`;
      const {read: _read, ...stable} = row;
      let source: unknown = stable;
      if (kind === "work") {
        const [prefix, target] = row.id.split(":");
        const sourceKind = prefix === "comment" ? "artifact_comment" : prefix === "handoff" ? "external_handoff" : "work_item";
        source = this.store.get(sourceKind, target);
      }
      reminders.push({id, projectId: row.projectId, kind,
        title: row.title ?? (kind === "question" ? "AI 澄清问题" : kind === "approval" ? `工具授权：${row.action}` : "持续目标暂停"),
        fingerprint: hash(JSON.stringify([stable, source]))});
    }
    return {snapshot, reminders, specs};
  }
  private recordId(actor: string, item: string) { return `pending-dismissal:${hash(`${actor}:${item}`)}`; }
  view(actor: string) {
    const {snapshot, reminders, specs} = this.rows(actor), removed: PendingReminder[] = [];
    for (const reminder of reminders) {
      try {
        const record = this.store.get<PendingDismissal>("pending_dismissal", this.recordId(actor, reminder.id));
        if (record.ownerId === actor && record.fingerprint === reminder.fingerprint) removed.push(reminder);
      } catch (e: any) {if (e.statusCode !== 404) throw e;}
    }
    const hidden = new Set(removed.map(r => r.id));
    for (const [key, kind] of specs) snapshot[key] = snapshot[key].filter(r => !hidden.has(kind === "work" ? r.id : `${kind}:${r.id}`));
    return {...snapshot, reminders: reminders.filter(r => !hidden.has(r.id)), removed};
  }
  change(actor: string, raw: unknown, restore = false) {
    const data = pendingReminderCommand.parse(raw);
    return this.store.transaction(() => {
      const row = this.rows(actor).reminders.find(r => r.id === data.itemId);
      if (!row) throw Object.assign(Error("待办已结束或你已无权查看"), {statusCode: 404});
      if (row.fingerprint !== data.fingerprint) throw Object.assign(Error("待办内容已变化，请刷新后重新处理"), {statusCode: 409});
      const id = this.recordId(actor, row.id);
      if (restore) this.store.delete("pending_dismissal", id);
      else this.store.put("pending_dismissal", {id, ownerId: actor, projectId: row.projectId, itemId: row.id,
        fingerprint: row.fingerprint, dismissedAt: now()});
      return {restored: restore, removed: !restore};
    });
  }
}
