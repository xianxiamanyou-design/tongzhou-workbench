/** Human project work is independent of model runs and formal adoption. */
export type WorkState = "todo" | "doing" | "acceptance" | "done";
export type WorkCategory = "main" | "blocker" | "efficiency" | "quality" | "later";
export interface WorkSource {
  kind: "message" | "plan" | "review" | "comment" | "browser" | "task";
  id: string;
}
export interface WorkItem {
  id: string;
  projectId: string;
  title: string;
  description: string;
  criteria: string;
  authorId: string;
  assigneeId?: string;
  priority: "normal" | "high" | "low";
  /** Optional for historical records. These relations do not grant execution. */
  category?: WorkCategory;
  prerequisiteIds?: string[];
  relatedIds?: string[];
  state: WorkState;
  blocker: string;
  source?: WorkSource;
  taskIds: string[];
  revision: number;
  clientId: string;
  createdAt: string;
  updatedAt: string;
  completedById?: string;
}
export interface ArtifactComment {
  id: string;
  projectId: string;
  taskId: string;
  versionId: string;
  versionHash: string;
  authorId: string;
  text: string;
  file?: string;
  startLine?: number;
  endLine?: number;
  screenshotId?: string;
  state: "open" | "resolved";
  revision: number;
  clientId: string;
  createdAt: string;
  resolvedById?: string;
  resolvedAt?: string;
}
export interface ExternalHandoff {
  id: string;
  projectId: string;
  taskId: string;
  workItemId?: string;
  authorId: string;
  assistant: "doubao";
  state: "prepared" | "awaiting_return" | "returned" | "cancelled";
  baseVersionId?: string;
  baseHash: string;
  allowedFiles: string[];
  input: string;
  inputHash: string;
  sourceIds: string[];
  skillVersionIds: string[];
  revision: number;
  clientId: string;
  createdAt: string;
  updatedAt: string;
  returnedVersionId?: string;
  reportedModel?: string;
}
export interface BrowserActionRecord {
  number: number;
  action: string;
  at: string;
  result: string;
  passed?: boolean;
  input?: {
    action: string;
    ref?: string;
    value?: string;
    direction?: "up" | "down";
    size?: "desktop" | "tablet" | "mobile";
    text?: string;
    present?: boolean;
    count?: number;
    target?: "buttons" | "links" | "inputs" | "selects" | "textareas";
  };
}
export interface BrowserPreflight {
  entries: string[];
  files: { path: string; bytes: number; hash: string }[];
  totalBytes: number;
  issues: {
    kind: "external" | "missing" | "unsupported";
    file: string;
    value: string;
  }[];
  note: string;
}
export interface BrowserEvidence {
  id: string;
  verificationId: string;
  projectId: string;
  versionId: string;
  hash: string;
  bytes: number;
  createdAt: string;
}
export interface BrowserVerification {
  id: string;
  projectId: string;
  taskId: string;
  versionId: string;
  versionHash: string;
  resourceHash: string;
  resources: { path: string; hash: string }[];
  entry: string;
  goal: string;
  ownerId: string;
  connectionId: string;
  requestId: string;
  requestToken: string;
  clientId: string;
  state:
    | "prepared"
    | "running"
    | "stopping"
    | "succeeded"
    | "failed"
    | "stopped"
    | "unknown";
  runId?: string;
  createdAt: string;
  endedAt?: string;
  actions: BrowserActionRecord[];
  screenshots: BrowserEvidence[];
  errors: string[];
  blocked: string[];
  observations?: string;
  failure?: string;
  simulated: boolean;
  maxActions: number;
  policy: string;
  visualStatus: "transport_only" | "real_verified";
  environment?: {
    image: string;
    fingerprint: string;
    checkedAt: string;
    cliVersion: string;
    policy: string;
  };
  routeMode?: "files" | "spa";
  viewport?: "desktop" | "tablet" | "mobile";
  previousVerificationId?: string;
  replay?: { completed: number; remaining: number; reason: string };
  instanceId?: string;
}
export interface WorkInboxItem {
  id: string;
  projectId: string;
  title: string;
  kind: "work" | "acceptance" | "comment" | "handoff";
  targetId: string;
  /** Navigation hints only; every destination still checks project access. */
  taskId?: string;
  commentId?: string;
  read: boolean;
}
