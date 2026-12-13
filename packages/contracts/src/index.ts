import type { RuntimeReference, RuntimeIdentity } from './plugins.js';
export type { PluginManifest, RuntimeRelease, RuntimeReference, CapabilityRecord } from './plugins.js';
export const AGENT_IDS = ["codex", "hermes", "qoder-cn", "zcode", "model-api", "deepseek-harness"] as const;
export type AgentId = typeof AGENT_IDS[number];
export const agentName = (id: AgentId) => ({ codex: "Codex", hermes: "Hermes", "qoder-cn": "Qoder CN", zcode: "ZCode", "model-api": "模型 API", "deepseek-harness": "DeepSeek Harness" })[id];
/** Public route metadata only. The selected credential lives in private storage,
 * is never returned to a browser and does not grant permission to run a task. */
export interface DeepSeekNativeConfig {
  provider: "deepseek-account" | "deepseek-official";
  model: string;
  credentialId: string;
  maxOutputTokens: number;
  thinking: "enabled" | "disabled";
  reasoningEffort: "off" | "low" | "high" | "max";
  streamIdleTimeoutMs: number;
}
export type ApiProtocol = "openai-chat" | "openai-responses" | "anthropic-messages";
export interface ModelApiConfig {
  provider: "deepseek" | "compatible";
  protocol: ApiProtocol;
  baseUrl: string;
  credentialRef: string;
  maxRounds: number;
  maxOutputTokens: number;
  manualModels: string[];
  catalogSource?: "remote" | "manual";
}
export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra";
export interface ModelOption {
  id: string;
  name: string;
  supportedReasoningEfforts?: ReasoningEffort[];
  defaultReasoningEffort?: ReasoningEffort;
}
export type RunState =
  | "queued"
  | "running"
  | "waiting_approval"
  | "stopping"
  | "succeeded"
  | "failed"
  | "stopped"
  | "unknown";
export type Role = "develop" | "review" | "revise" | "answer" | "plan";
export interface SubscriptionUsage {
  plan?: string;
  id: string;
  checkedAt: string;
  ordinaryUsageAllowed: boolean | null;
  detail: string;
  windows: {
    label: string;
    remainingPercent: number;
    resetsAt?: number | null;
  }[];
}
export interface AgentInfo {
  id: AgentId;
  name: string;
  version: string;
  model: string;
  provider: string;
  available: boolean;
  protocol: boolean;
  detail: string;
  quotaGroup: string;
  capabilities: { cancel: boolean; reconcile: boolean; tools: boolean };
  checkedAt?: string;
  inheritedInstructions?: string[];
  inheritedInstructionSnapshots?: { path: string; hash: string }[];
}
export interface ConnectionRecheckReason {
  code: "runtime-changed" | "policy-changed" | "device-changed" | "baseline-missing" | "identity-unavailable" | "version-selection-mismatch";
  detail: string;
  checkedAt: string;
  changedFields?: ("deviceId" | "platform" | "arch" | "upstreamVersion" | "binaryHash" | "policyHash" | "runtimeFingerprint")[];
  /** Deduplicates an already blocked observation; never authorizes execution. */
  observationHash?: string;
}
export interface AgentConnection {
  runtimeRef?: RuntimeReference;
  runtimeIdentity?: RuntimeIdentity;
  nativeContinuity?: {
    kind: 'audited-source-continuity' | 'audited-source-continuity-v2';
    transition: 'c38-onboarding-bootstrap-20261014' | 'c38-agent-diagnostics-20261014' | 'c61.1-to-c62-dsh-continuity-20261023'; reviewHash: string;
    previousIdentity: RuntimeIdentity; currentIdentity: RuntimeIdentity; osRelease: string;
    historicalTaskVerified: boolean; currentTaskVerified: false; realModelCalls: 0;
  };
  /** Exact runtime protection diagnosis; does not infer login or online status. */
  recheckReason?: ConnectionRecheckReason;
  id: string;
  agent: AgentId;
  productId?: string;
  executionKind?: "native-agent" | "model-api";
  api?: ModelApiConfig;
  deepseek?: DeepSeekNativeConfig;
  /** Public account identifier and immutable original binding; never a token. */
  deepseekAccount?: {accountId:string; connectionId:string};
  deepseekRevision?: number;
  capabilityReport?: Record<"installation" | "authentication" | "modelCatalog" | "controlledTools" | "start" | "events" | "stop" | "reconcile", "supported" | "unsupported" | "unknown">;
  realTaskVerified?: boolean;
  releaseState?: "verification_only" | "ready";
  verificationFingerprint?: string;
  ownerId: string;
  quotaGroup: string;
  /** Owner-declared common subscription. Does not share credentials, quota snapshots or grants. */
  sharedSubscriptionGroupId?: string;
  createdAt: string;
  name?: string;
  deviceId?: string;
  deviceLocalConnectionId?: string;
  deviceInspection?: import('zod').infer<typeof import('./device-connection.js').deviceInspectionSchema> & {receivedAt:string;source:'authenticated-device'};
  deviceGrant?: import('zod').infer<typeof import('./device-connection.js').deviceConnectionGrantSchema>;
  /** Public scope summary, not a token or authorization. Rechecked by server. */
  deviceExecutionScope?: {kind:'document';model:string;effort?:ReasoningEffort;expiresAt:string;
    goalPolicy?:import('./device-connection.js').DeviceGoalPolicy};
  state?: "enabled" | "disabled" | "archived";
  configVersion?: number;
  defaultModel?: string;
  projectIds?: string[];
  checkedAt?: string;
  health?: "unchecked" | "ready" | "unavailable";
  models?: ModelOption[];
  modelSource?: string;
  info?: AgentInfo;
}
export interface AgentProductStatus {
  id: string;
  name: string;
  installed: boolean;
  version?: string;
  binaryFingerprint?: string;
  extensionChecks?: Partial<Record<"skills" | "plugins" | "agents" | "mcp", "empty" | "not_empty" | "unknown">>;
  adapterVersion?: string;
  toolPolicyVersion?: string;
  modelOptions?: ModelOption[];
  sessionModel?: string;
  isolation?: { requested: string[]; runtime: "verified" | "unknown" | "failed"; detail: string;
    evidence?: { kind: "local-offline-policy" | "local-host-deployment"; digest: string; checkedAt: string } };
  cleanupConfirmed?: boolean;
  simulated?: boolean;
  protocolChecked: boolean;
  authenticated: boolean | null;
  modelCatalogChecked: boolean;
  models: string[];
  executable: boolean;
  realTaskVerified: boolean;
  checkedAt?: string;
  detail: string;
  nextStep: string;
}
export type QoderAcceptanceStep = "answer" | "document" | "code" | "review";
export interface QoderAttempt {
  id: string;
  suiteId: string;
  step: QoderAcceptanceStep;
  taskId: string;
  requestId: string;
  clientRequestId: string;
  createdAt: string;
  previousAttemptId?: string;
}
export interface QoderAcceptance {
  id: string;
  ownerId: string;
  projectId: string;
  connectionId: string;
  fingerprint: string;
  createdAt: string;
  simulated: boolean;
  steps: Partial<Record<"answer" | "document" | "code" | "review", {
    taskId: string; requestId: string; clientRequestId: string; attemptId?: string;
  }>>;
  exportCheck?: { exportId: string; versionId: string; hash: string; test: TestResult };
  functionalCheck?: { versionId: string; hash: string; test: TestResult; policy: string };
  releasedAt?: string;
}
export interface Project {
  id: string;
  ownerId: string;
  name: string;
  description: string;
  createdAt: string;
  visibility?: "private" | "shared";
  currentContextVersionId?: string;
  importSnapshotId?: string;
}
export interface PersonalChatPreference {
  id: string;
  projectId: string;
  userId: string;
  connectionId: string;
  model: string;
  effort?: ReasoningEffort;
  updatedAt: string;
}
export interface ImportedFile {
  path: string;
  hash: string;
  size: number;
  kind: "text" | "asset";
}
export interface ImportedSnapshot {
  id: string;
  projectId: string;
  ownerId: string;
  createdAt: string;
  rootHash: string;
  files: ImportedFile[];
  profiles: ("node_test" | "static")[];
}
export interface ContextSections {
  goal: string;
  constraints: string;
  decisions: string;
  openQuestions: string;
  workingAgreement: string;
}
export interface ContextProposal {
  id: string;
  projectId: string;
  authorId: string;
  requestId: string;
  baseVersionId?: string;
  sections: ContextSections;
  sourceIds: string[];
  messageIds: string[];
  state: "pending" | "published" | "returned" | "rejected";
  createdAt: string;
  decidedAt?: string;
  decidedById?: string;
  decisionNote?: string;
  publishedVersionId?: string;
}
export interface ContextVersion {
  id: string;
  projectId: string;
  revision: number;
  proposalId: string;
  authorId: string;
  confirmedById: string;
  sections: ContextSections;
  sourceIds: string[];
  messageIds: string[];
  hash: string;
  createdAt: string;
  usable: boolean;
  retiredAt?: string;
  retiredById?: string;
  retireReason?: string;
}
export interface HandoffSnapshot {
  id: string;
  projectId: string;
  taskId: string;
  createdById: string;
  requestId: string;
  kind: "code" | "document";
  baseTaskId: string;
  baseVersionId: string;
  baseHash: string;
  contextVersionId?: string;
  sourceIds: string[];
  messageIds: string[];
  completed: string;
  reasons: string;
  todos: string;
  request: string;
  input: string;
  hash: string;
  createdAt: string;
}
export interface SessionBinding {
  runtimeRef?: RuntimeReference;
  id: string;
  projectId: string;
  taskId: string;
  ownerId: string;
  connectionId: string;
  configVersion: number;
  model: string;
  effort?: ReasoningEffort;
  agent: AgentId;
  status: "new" | "ready" | "needs_recheck" | "failed";
  externalSessionId?: string;
  externalTurnId?: string;
  lastRunId?: string;
  lastVersionId?: string;
  toolPolicyHash: string;
  contextVersionId?: string;
  failureReason?: string;
  createdAt: string;
  updatedAt: string;
}
export interface SessionExperimentReport {
  id: string;
  projectId: string;
  taskId: string;
  bindingId: string;
  agent: AgentId;
  stage: "process" | "restart";
  status: "pending" | "passed" | "failed" | "blocked";
  detail: string;
  firstRunId?: string;
  resumedRunId?: string;
  createdAt: string;
  completedAt?: string;
}
export interface Task {
  localWorkspace?: {bindingId:string;deviceId:string;documentPath:string;baseManifestHash:string;initialVersionId?:string};
  workConversationId?: string;
  validationStep?: "answer" | "document" | "code";
  id: string;
  ownerId: string;
  deviceId: string;
  projectId: string;
  title: string;
  goal: string;
  criteria: string;
  developer: AgentId;
  reviewer: AgentId;
  createdAt: string;
  adoptedVersionId?: string;
  adoptedById?: string;
  kind?: "code" | "document" | "discussion";
  sourceIds?: string[];
  messageIds?: string[];
  answerIds?: string[];
  questionTargets?: { connectionId: string; model: string; effort?: ReasoningEffort; requestId: string }[];
  questionClientId?: string;
  questionRequestHash?: string;
  conversationMode?: "grounded" | "chat";
  chatMessageId?: string;
  developerConnectionId?: string;
  reviewerConnectionId?: string;
  defaultModel?: string;
  defaultEffort?: ReasoningEffort;
  comparisonId?: string;
  baselineFiles?: FileEntry[];
  fixedInput?: string;
  sourceVersionIds?: string[];
  predecessorTaskId?: string;
  baseVersionId?: string;
  contextVersionId?: string;
  handoffId?: string;
  sessionExperiment?: boolean;
  sessionBindingId?: string;
  importSnapshotId?: string;
  fileScope?: string[];
}
export interface Note {
  id: string;
  taskId: string;
  text: string;
  createdAt: string;
}
export interface TestResult {
  codeHash?: string;
  afterCodeHash?: string;
  command: string;
  cwd: string;
  exitCode: number | null;
  output: string;
  at: string;
  source: "platform";
  status: "passed" | "failed" | "not_run";
}
export interface FileEntry {
  path: string;
  content: string;
  hash: string;
}
export interface CodeVersion {
  id: string;
  taskId: string;
  runId?: string;
  parentId?: string;
  hash: string;
  files: FileEntry[];
  diff: string;
  /** Computed for comparison views; never overwrites the original run diff. */
  baselineDiff?: string;
  summary: string;
  test: TestResult;
  testHistory?: TestResult[];
  platformAcceptance?: { policy: string; test: TestResult };
  createdAt: string;
  partial: boolean;
  authorId?: string;
  conflict?: boolean;
}
export interface Run {
  /** Immutable handoff consumed by this exact request; not an execution permit. */
  continuationId?: string;
  /** The actual caller remains confirmedById; ownership is recorded separately. */
  delegationGrantId?: string;
  executionOwnerId?: string;
  controlRevision?: number;
  maxDurationMs?: number;
  runtimeRef?: RuntimeReference;
  runtimeIdentity?: RuntimeIdentity;
  executionRequestId?: string;
  browserVerificationId?: string;
  apiDestination?: { baseUrl: string; protocol: ApiProtocol; maxRounds: number; maxOutputTokens: number };
  usageEvidence?: { source: string; scope: "run" | "session"; totalTokens?: number; inputTokens?: number; outputTokens?: number; contextWindow?: number; lastInputTokens?: number };
  planVersionId?: string;
  skillVersionIds?: string[];
  goalId?: string;
  effectiveModel?: string;
  verificationFingerprint?: string;
  id: string;
  taskId: string;
  role: Role;
  agent: AgentId;
  state: RunState;
  requestId: string;
  inputVersionId?: string;
  outputVersionId?: string;
  noteIds: string[];
  sourceIds?: string[];
  messageIds?: string[];
  input: string;
  skillHash?: string;
  model: string;
  provider: string;
  quotaGroup: string;
  createdAt: string;
  endedAt?: string;
  externalSessionId?: string;
  externalTurnId?: string;
  output: string;
  error?: string;
  simulated: boolean;
  requestedById?: string;
  confirmedById?: string;
  connectionId?: string;
  connectionConfigVersion?: number;
  requestedModel?: string;
  requestedEffort?: ReasoningEffort;
  effectiveEffort?: ReasoningEffort;
  actualModel?: string;
  connectionName?: string;
  publicationRevoked?: boolean;
  contextVersionId?: string;
  handoffId?: string;
  sessionBindingId?: string;
  sessionMode?: "new" | "resume";
  inheritedInstructionSnapshots?: { path: string; hash: string }[];
}
export interface Approval {
  id: string;
  runId: string;
  action: string;
  detail: string;
  state: "pending" | "allowed" | "denied" | "expired";
  createdAt: string;
  decidedAt?: string;
}
export interface Review {
  id: string;
  taskId: string;
  runId: string;
  versionId: string;
  text: string;
  createdAt: string;
}
export interface RunEvent {
  seq: number;
  runId: string;
  kind: string;
  text: string;
  at: string;
}
export interface TaskDetail {
  /** Current actor permission; omitted by older servers and internal snapshots. */
  canSaveManualVersion?: boolean;
  task: Task;
  notes: Note[];
  runs: Run[];
  versions: CodeVersion[];
  reviews: Review[];
  approvals: Approval[];
  events: RunEvent[];
}

export interface UsageSnapshot {
  id: string; ownerId: string; quotaGroup: string; connectionId: string;
  source: string; checkedAt: string; attemptedAt: string; stale: boolean;
  status: "available" | "exhausted" | "unknown";
  plan?: string; expiresAt?: string; detail: string; simulated: boolean;
  buckets: { label: string; remaining?: number; total?: number; unit: string; resetsAt?: string }[];
}
export interface SkillVersion {
  id: string; skillId: string; ownerId: string; projectId?: string; name: string;
  category: string; sourceAgent: string; deviceId: string; license: string;
  files: FileEntry[]; hash: string; createdAt: string;
  compatibility: "compatible" | "partial" | "unsupported"; warnings: string[];
}
export interface ManagedSkill {
  id: string; ownerId: string; projectId?: string; name: string; currentVersionId: string;
  state: "active" | "disabled"; publishedVersionId?: string; createdAt: string;
}
export interface PlanVersion {
  id: string; taskId: string; projectId: string; authorId: string; parentId?: string;
  runId?: string; content: string; hash: string; createdAt: string;
}
export interface PendingQuestion {
  id: string; runId: string; projectId: string; ownerId: string; createdAt: string;
  expiresAt: string; state: "pending" | "answered" | "expired";
  questions: { id: string; header: string; question: string; options?: { label: string; description: string }[] }[];
  answers?: Record<string, { answers: string[] }>;
}
export interface GoalAssignment {
  runtimeRef?: RuntimeReference;
  /** Present only after the device explicitly grants the V3 two-step policy. */
  deviceScope?: {protocolVersion:3;deviceId:string;approvalId:string};
  connectionId: string; ownerId: string; configVersion: number; model: string;
  effort?: ReasoningEffort;
}
export interface WorkGoal {
  /** Absent on historical Goals. Included in scope so old programs cannot authorize it. */
  continuityVersion?: 1;
  creationHash?: string;
  continuationIds?: string[];
  workRelationHash?: string;
  id: string; projectId: string; taskId: string; ownerId: string; clientId: string;
  planVersionId: string; skillVersionIds: string[]; developer: GoalAssignment; reviewer?: GoalAssignment;
  baseVersionId?: string; maxSteps: number; maxMinutes: number; allowTests: boolean;
  allowRevision: boolean; scopeHash: string; createdAt: string; startedAt?: string;
  deadline?: string; state: "draft" | "running" | "paused" | "ready" | "exhausted";
  reason: string; runIds: string[]; latestVersionId?: string; nextRole: "develop" | "review" | "revise";
  feedback: string; pauseRequested?: boolean;
}
export interface GoalGrant {
  id: string; goalId: string; ownerId: string; scopeHash: string; createdAt: string;
  expiresAt: string; revokedAt?: string;
}
export interface User {
  id: string;
  username: string;
  salt: string;
  passwordHash: string;
  createdAt: string;
  disabledAt?: string;
  workspaceNames?: WorkspaceNames;
}
export interface WorkspaceNames {
  personal: string;
  shared: string;
}
export const DEFAULT_WORKSPACE_NAMES: WorkspaceNames = {
  personal: "独思间",
  shared: "星织处",
};
export interface Membership {
  /** New social invitations join with read/chat rights until a WorkAccess grant. */
  joinedVia?: "social";
  id: string;
  projectId: string;
  userId: string;
  joinedAt: string;
}
export interface Invitation {
  id: string;
  projectId: string;
  tokenHash: string;
  createdById: string;
  createdAt: string;
  expiresAt: string;
  state: "pending" | "used" | "revoked";
  usedById?: string;
}
export interface Message {
  id: string;
  projectId: string;
  authorId: string;
  clientId: string;
  text: string;
  createdAt: string;
  replyToEntryId?: string;
}
export interface DiscussionAnswer {
  id: string;
  projectId: string;
  taskId: string;
  runId: string;
  text: string;
  connectionId: string;
  connectionName: string;
  requestedModel: string;
  requestedEffort?: ReasoningEffort;
  actualModel?: string;
  requestedById: string;
  confirmedById: string;
  simulated: boolean;
  createdAt: string;
}
export interface ConversationEntry {
  id: string;
  seq: number;
  projectId: string;
  kind: "message" | "question" | "answer" | "task";
  objectId: string;
  createdAt: string;
}
export interface ConversationItem extends ConversationEntry {
  message?: Message;
  answer?: DiscussionAnswer;
  task?: Task;
  reply?: { id: string; author: string; text: string };
  requests?: { id: string; ownerId: string; requestedById: string; connectionName: string; model: string; effort?: ReasoningEffort; state: string; runState?: RunState }[];
}
export interface SourceSnapshot {
  id: string;
  projectId: string;
  authorId: string;
  name: string;
  content: string;
  hash: string;
  createdAt: string;
  origin?: string;
}
export interface ExecutionRequest {
  continuationId?: string;
  runtimeRef?: RuntimeReference;
  runtimeIdentity?: RuntimeIdentity;
  apiDestination?: { baseUrl: string; protocol: ApiProtocol; maxRounds: number; maxOutputTokens: number };
  id: string;
  projectId: string;
  taskId: string;
  requestedById: string;
  ownerId: string;
  agent: AgentId;
  connectionId?: string;
  configVersion?: number;
  closeReason?: string;
  modelAtRequest?: string;
  effortAtRequest?: ReasoningEffort;
  agentCheckedAt?: string;
  quotaGroup?: string;
  role: Role;
  goalId?: string;
  inputHash: string;
  input: string;
  data: {
    planVersionId?: string;
    skillVersionIds?: string[];
    connectionId?: string;
    model?: string;
    effort?: ReasoningEffort;
    requestId: string;
    role: Role;
    versionId?: string;
    noteIds: string[];
    sourceIds?: string[];
    messageIds?: string[];
    answerIds?: string[];
    feedback: string;
    useSkill: boolean;
    allowTests: boolean;
  };
  createdAt: string;
  expiresAt: string;
  state: "pending" | "rejected" | "cancelled" | "started" | "expired";
  runId?: string;
  contextVersionId?: string;
  handoffId?: string;
  sessionBindingId?: string;
}
export interface ExportManifest {
  id: string;
  taskId: string;
  versionId: string;
  path: string;
  createdAt: string;
  files?: { path: string; hash: string }[];
  available?: boolean;
  originalPath?: string;
  contextVersionId?: string;
  handoffId?: string;
}
export const DEFAULT_GOAL =
  "增加按完成状态筛选待办事项的功能，保留现有添加、列出和完成行为，并补充测试与使用说明。";
export const DEFAULT_CRITERIA =
  "支持 all、completed、pending 三种筛选；不改变原有 API 行为；原测试与新增测试通过；README 有用法示例。";
export const TOOL_SCHEMA = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["list", "read", "write", "test"] },
    path: { type: "string" },
    content: { type: "string" },
  },
  required: ["action"],
  additionalProperties: false,
};
