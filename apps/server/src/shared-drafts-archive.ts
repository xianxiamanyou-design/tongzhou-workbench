import { createHash } from "node:crypto";
import * as Y from "yjs";
import { SHARED_DRAFT_LIMIT } from "../../../packages/contracts/src/shared-drafts.js";

export type SharedDraftArchiveRecords = Map<
  string,
  { kind: string; value: any }
>;
const CHECKPOINT = "shared_draft_checkpoint",
  UPDATE = "shared_draft_update",
  SNAPSHOT = "shared_draft_snapshot";
const invalid = (): never => {
  throw Error("共享文稿备份记录、内容或引用不完整");
};
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const text = (value: unknown): value is string => typeof value === "string";
const integer = (value: unknown, min = 0): value is number =>
  Number.isSafeInteger(value) && (value as number) >= min;
const date = (value: unknown) =>
  text(value) && Number.isFinite(Date.parse(value));
const uuid = (value: unknown) =>
  text(value) &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(
    value,
  );
const binary = (value: unknown, limit: number) => {
  if (
    !text(value) ||
    value.length > Math.ceil(limit / 3) * 4 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
      value,
    )
  )
    return invalid();
  const decoded = Buffer.from(value, "base64");
  if (
    !decoded.length ||
    decoded.length > limit ||
    decoded.toString("base64") !== value
  )
    return invalid();
  return decoded;
};
function decode(state: unknown) {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, binary(state, 2 * 1024 * 1024));
    doc.getText("content");
    if (
      doc.store.pendingStructs ||
      doc.store.pendingDs ||
      doc.share.size !== 1 ||
      !(doc.share.get("content") instanceof Y.Text) ||
      Buffer.byteLength(doc.getText("content").toString(), "utf8") >
        SHARED_DRAFT_LIMIT
    )
      invalid();
    return doc;
  } catch {
    doc.destroy();
    return invalid();
  }
}

/** Validates the durable Yjs checkpoint and its bounded log. Historical authors
 * remain valid after membership revocation; current grants are never restored
 * from a draft, and ephemeral tickets/sessions are not part of these records. */
export function validateSharedDraftArchive(
  records: SharedDraftArchiveRecords,
): void {
  const checkpoints = new Map<string, any>(),
    updates = new Map<string, any[]>();
  const get = (kind: string, id: unknown): any => {
    if (!text(id)) return invalid();
    const record = records.get(id);
    if (!record || record.kind !== kind || record.value?.id !== id)
      return invalid();
    return record.value;
  };
  const ancestry = (value: any) => {
    const task = get("task", value.taskId);
    get("project", value.projectId);
    if (task.kind !== "document" || task.projectId !== value.projectId)
      invalid();
    return task;
  };
  const parent = (value: any) => {
    if (value.parentVersionId !== undefined) {
      const fixed = get("version", value.parentVersionId);
      if (
        fixed.taskId !== value.taskId ||
        fixed.partial ||
        !Array.isArray(fixed.files) ||
        !fixed.files.some(
          (f: any) => f.path === "document.md" && text(f.content),
        )
      )
        invalid();
    }
  };
  for (const [key, record] of records) {
    if (![CHECKPOINT, UPDATE, SNAPSHOT].includes(record.kind)) continue;
    const value = record.value;
    if (
      !value ||
      typeof value !== "object" ||
      value.id !== key ||
      !text(value.taskId) ||
      !text(value.projectId) ||
      !uuid(value.epoch) ||
      !integer(value.revision)
    )
      invalid();
    ancestry(value);
    if (record.kind !== CHECKPOINT) continue;
    if (
      key !== `shared-draft:${value.taskId}` ||
      checkpoints.has(value.taskId) ||
      !date(value.updatedAt)
    )
      invalid();
    parent(value);
    const doc = decode(value.state);
    try {
      if (
        hash(doc.getText("content").toString()) !== value.hash ||
        Buffer.from(Y.encodeStateVector(doc)).toString("base64") !==
          value.stateVector
      )
        invalid();
      binary(value.stateVector, 100_000);
      checkpoints.set(value.taskId, value);
    } finally {
      doc.destroy();
    }
  }
  for (const [key, record] of records) {
    if (record.kind !== UPDATE && record.kind !== SNAPSHOT) continue;
    const value = record.value,
      checkpoint = checkpoints.get(value.taskId);
    if (
      !checkpoint ||
      value.epoch !== checkpoint.epoch ||
      value.projectId !== checkpoint.projectId ||
      value.revision > checkpoint.revision ||
      !date(value.createdAt)
    )
      invalid();
    get("user", value.createdById);
    if (record.kind === UPDATE) {
      if (
        !integer(value.revision, 1) ||
        key !== `shared-draft-update:${value.taskId}:${value.revision}` ||
        value.revision <= checkpoint.revision - 32
      )
        invalid();
      const doc = decode(checkpoint.state);
      try {
        const before = Buffer.from(Y.encodeStateAsUpdate(doc));
        Y.applyUpdate(doc, binary(value.update, 1024 * 1024));
        if (
          doc.store.pendingStructs ||
          doc.store.pendingDs ||
          !Buffer.from(Y.encodeStateAsUpdate(doc)).equals(before)
        )
          invalid();
      } catch {
        invalid();
      } finally {
        doc.destroy();
      }
      const list = updates.get(value.taskId) ?? [];
      list.push(value);
      updates.set(value.taskId, list);
    } else {
      if (
        !uuid(value.id) ||
        !text(value.content) ||
        Buffer.byteLength(value.content, "utf8") > SHARED_DRAFT_LIMIT ||
        hash(value.content) !== value.hash ||
        value.parentVersionId !== checkpoint.parentVersionId
      )
        invalid();
      parent(value);
      try {
        const snapshotVector = Y.decodeStateVector(
            binary(value.stateVector, 100_000),
          ),
          currentVector = Y.decodeStateVector(
            binary(checkpoint.stateVector, 100_000),
          );
        for (const [client, clock] of snapshotVector)
          if (!integer(clock) || clock > (currentVector.get(client) ?? 0))
            invalid();
      } catch {
        invalid();
      }
    }
  }
  for (const [taskId, checkpoint] of checkpoints) {
    const list = (updates.get(taskId) ?? []).sort(
        (a, b) => a.revision - b.revision,
      ),
      expected = Math.min(checkpoint.revision, 32);
    if (
      list.length !== expected ||
      list.some(
        (row, index) =>
          row.revision !== checkpoint.revision - expected + index + 1,
      )
    )
      invalid();
  }
}
