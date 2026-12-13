import type { ReasoningEffort } from "./index.js";
export type WorkSelection = {
  connectionId: string;
  model: string;
  effort?: ReasoningEffort;
};
export type WorkAccess = {
  id: string;
  projectId: string;
  revision: number;
  writers: { userId: string; membershipId: string }[];
  defaultSelection?: WorkSelection;
  updatedAt: string;
};
export type WorkConversation = {
  id: string;
  projectId: string;
  taskId: string;
  title: string;
  createdById: string;
  clientId: string;
  inputHash?: string;
  createdAt: string;
};
export type WorkTurn = {
  id: string;
  projectId: string;
  conversationId: string;
  taskId: string;
  authorId: string;
  clientId: string;
  inputHash: string;
  text: string;
  mode: "execute" | "plan" | "review";
  requestId: string;
  selection: WorkSelection;
  connectionName?: string;
  skillVersionIds: string[];
  quoteIds: string[];
  createdAt: string;
};
export type RecordSource = {
  kind: "message" | "answer" | "work-turn";
  id: string;
};
export type WorkQuote = {
  id: string;
  projectId: string;
  conversationId: string;
  source: RecordSource;
  sourceProjectId: string;
  sourceLabel: string;
  text: string;
  hash: string;
  copiedById: string;
  clientId: string;
  createdAt: string;
};
export type ModelOrder = {
  id: string;
  projectId: string;
  userId: string;
  revision: number;
  mode: "added" | "usage" | "custom";
  keys: string[];
};
