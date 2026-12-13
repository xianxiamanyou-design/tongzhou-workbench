export type RevisionDraft = {
  serial: number;
  taskId: string;
  versionId: string;
  versionHash: string;
  text: string;
};

export type RevisionBase = Pick<RevisionDraft, "versionId" | "versionHash">;

/** Preparing a revision never overwrites a draft or follows a newer version. */
export function appendRevisionDraft(text: string, revision: RevisionDraft) {
  const combined = text.trim() ? `${text}\n\n${revision.text}` : revision.text;
  if (combined.length > 8000)
    throw Error("原草稿与选中意见超过 8000 字，请先缩短草稿或减少意见；原输入已保留。");
  return combined;
}

export function revisionMatches(base: RevisionBase, version?: { id: string; hash: string }) {
  return Boolean(version && base.versionId === version.id && base.versionHash === version.hash);
}
