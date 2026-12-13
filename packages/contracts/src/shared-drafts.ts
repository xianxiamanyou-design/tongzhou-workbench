/** Shared drafts are mutable; every AI input and published version uses an immutable snapshot. */
export const SHARED_DRAFT_LIMIT = 200_000;
export const SHARED_DRAFT_WS_PATH = "/api/shared-drafts/ws";
export interface SharedDraftExpected {
  revision: number;
  stateVector: string;
}
export interface SharedDraftState extends SharedDraftExpected {
  taskId: string;
  epoch: string;
  content: string;
  hash: string;
  parentVersionId?: string;
  updatedAt: string;
  canWrite: boolean;
}
export interface SharedDraftTicket {
  token: string;
  expiresAt: string;
  documentName: string;
  state: SharedDraftState;
  user: { id: string; name: string; color: string; colorLight: string };
}
export interface SharedDraftSnapshot extends SharedDraftExpected {
  id: string;
  taskId: string;
  projectId: string;
  epoch: string;
  content: string;
  hash: string;
  parentVersionId?: string;
  createdById: string;
  createdAt: string;
}
export interface SharedDraftSaved extends SharedDraftExpected {
  type: "persisted";
  hash: string;
  updatedAt: string;
}
