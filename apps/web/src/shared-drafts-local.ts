import { SHARED_DRAFT_LIMIT } from "../../../packages/contracts/src/shared-drafts.js";
export interface SharedLocalDraft {
  content: string;
  epoch: string;
  at: string;
}
type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
export const sharedDraftLocalKey = (
  origin: string,
  taskId: string,
  userId: string,
) => `relay:shared-draft:${origin}:${userId}:${taskId}`;
export function readSharedLocalDraft(
  key: string,
  storage: DraftStorage = localStorage,
): SharedLocalDraft | undefined {
  try {
    const value = JSON.parse(storage.getItem(key) ?? "null");
    if (
      value &&
      typeof value.content === "string" &&
      new TextEncoder().encode(value.content).length <= SHARED_DRAFT_LIMIT &&
      typeof value.epoch === "string" &&
      typeof value.at === "string"
    )
      return value;
  } catch {
    /* Browser storage can be unavailable. */
  }
}
/** Preserve recovered content separately before a fresh server session starts. */
export function prepareSharedLocalDraft(
  key: string,
  storage: DraftStorage = localStorage,
) {
  const pending =
    readSharedLocalDraft(key, storage) ??
    readSharedLocalDraft(`${key}:recovery`, storage);
  if (pending && !readSharedLocalDraft(`${key}:recovery`, storage))
    storage.setItem(`${key}:recovery`, JSON.stringify(pending));
  return pending;
}
export function reconcileSharedLocalDraft(
  key: string,
  serverContent: string,
  storage: DraftStorage = localStorage,
) {
  const pending = readSharedLocalDraft(key, storage),
    recovery = readSharedLocalDraft(`${key}:recovery`, storage);
  if (recovery?.content === serverContent)
    storage.removeItem(`${key}:recovery`);
  return pending && pending.content !== serverContent
    ? pending
    : recovery && recovery.content !== serverContent
      ? recovery
      : undefined;
}
export function writeSharedLocalDraft(
  key: string,
  draft: SharedLocalDraft,
  storage: DraftStorage = localStorage,
) {
  if (new TextEncoder().encode(draft.content).length > SHARED_DRAFT_LIMIT)
    throw Error("本地草稿超过限制");
  storage.setItem(key, JSON.stringify(draft));
}
export function dismissSharedLocalDraft(
  key: string,
  draft: SharedLocalDraft,
  storage: DraftStorage = localStorage,
) {
  for (const item of [key, `${key}:recovery`])
    if (readSharedLocalDraft(item, storage)?.content === draft.content)
      storage.removeItem(item);
}
