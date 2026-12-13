/** External collaboration is separate from an executable native Agent connection. */
export const AGENT_GATEWAY_PROTOCOL = "1" as const;
export const AGENT_GATEWAY_SCOPES = ["project.read", "task.claim", "result.submit", "progress.write"] as const;
export type AgentGatewayScope = typeof AGENT_GATEWAY_SCOPES[number];
/** Availability is not a grant to browse project contents. Missing fields retain legacy grants. */
export type AgentProjectScope = 'selected' | 'all-accessible';
export type AgentDataAccess = 'project' | 'task';
export interface AgentWorkPolicy {
  projectScope?: AgentProjectScope;
  dataAccess?: AgentDataAccess;
}
export const AGENT_CONFIGURATION_TARGETS = ['codex','hermes','qoder','qoder-cn','zcode','claude-code','gemini-cli','opencode','deepseek-harness'] as const;
export type AgentConfigurationTarget = typeof AGENT_CONFIGURATION_TARGETS[number];
export interface AgentConfigurationReport {
  target: AgentConfigurationTarget;
  state: 'needs-reload' | 'missing' | 'overwritten' | 'blocked' | 'rolled-back' | 'unchanged';
  diagnosticCode?: string;
  reportedAt: string;
  source: 'external-client-report';
}
export interface GatewayPrincipal { connectionId: string; ownerId: string; /** OAuth binds the approval revision; stdio uses the owner's current grant. */ authorizationRevision?: number }
export interface AgentGatewayConnection extends AgentWorkPolicy {
  id: string;
  ownerId: string;
  type: "external-collaboration";
  protocolVersion: typeof AGENT_GATEWAY_PROTOCOL;
  name: string;
  agentLabel: string;
  clientId: string;
  platform: "darwin" | "win32" | "linux" | "other";
  state: "active" | "revoked";
  projectIds: string[];
  scopes: AgentGatewayScope[];
  capabilities: { projectRead: boolean; documentTasks: boolean; backgroundExecution: false; taskContextRead?: boolean; readTasks?: boolean };
  createdAt: string;
  lastSeenAt?: string;
  revokedAt?: string;
  reason?: string;
  configuration?: AgentConfigurationReport;
  /** Legacy records have revision zero. Safe API responses always include it. */
  authorizationRevision?: number;
  authorizationChangedAt?: string;
}
export interface AgentGatewayAuthorizationInput extends AgentWorkPolicy {
  projectIds: string[];
  scopes: AgentGatewayScope[];
  expectedRevision: number;
  expectedPendingJobIds: string[];
  requestId: string;
}
export interface AgentGatewayAuthorizationResult {
  connection: AgentGatewayConnection;
  changed: boolean;
  cancelledJobIds: string[];
}
export interface AgentGatewayPrepareInput extends AgentWorkPolicy {
  name: string;
  agentLabel: string;
  projectIds: string[];
  scopes: AgentGatewayScope[];
  configurationTarget?: AgentConfigurationTarget;
}
export interface AgentGatewayEnrollment extends AgentWorkPolicy {
  enrollmentId: string;
  token: string;
  expiresAt: string;
  projectIds: string[];
  scopes: AgentGatewayScope[];
}
export interface AgentGatewayClaimInput {
  enrollmentId: string;
  token: string;
  clientId: string;
  /** Generated and privately stored by the client; never returned by the server. */
  clientSecret: string;
  name?: string;
  platform: AgentGatewayConnection["platform"];
}
export interface AgentGatewayTask {
  id: string;
  projectId: string;
  title: string;
  kind: "document";
  latestVersion?: { id: string; hash: string };
  inputHash?: string;
  sources?: { id: string; name: string; hash: string }[];
}
export interface AgentGatewayJob {
  id: string;
  taskId: string;
  projectId: string;
  connectionId: string;
  instruction: string;
  parentVersionId?: string;
  parentHash?: string;
  state: "pending" | "claimed" | "submitted" | "imported" | "unknown" | "cancelled" | "completed";
  operation?: 'document' | 'read';
  readReport?: {summary:string; source:'external-agent'};
  createdAt: string;
  updatedAt: string;
  reason?: string;
  /** Grant used for this assignment; legacy jobs were assigned under revision zero. */
  authorizationRevision?: number;
}
export interface AgentGatewayJobInput {
  taskId: string;
  title: string;
  goal: string;
  criteria: string;
  instruction: string;
  operation?: 'document' | 'read';
  parentVersionId?: string;
  parentHash?: string;
  parentContent?: string;
  sources: { id: string; name: string; content: string; hash: string }[];
}
export interface AgentGatewayAssignmentInput {
  taskInputHash?: string;
  connectionId: string;
  taskId: string;
  parentVersionId?: string;
  parentHash?: string;
  instruction: string;
  requestId: string;
  operation?: 'document' | 'read';
}
export interface AgentGatewaySubmissionInput {
  leaseId: string;
  submissionId: string;
  content: string;
  summary: string;
  reportedModel?: string;
  reportedChecks?: string[];
}
export interface AgentGatewayProposal {
  id: string;
  jobId: string;
  taskId: string;
  projectId: string;
  connectionId: string;
  parentVersionId?: string;
  parentHash?: string;
  content: string;
  summary: string;
  reportedModel?: string;
  reportedChecks?: string[];
  source: "external-agent";
  state: "pending" | "imported";
  versionId?: string;
  createdAt: string;
}
export interface AgentGatewayOverview {
  protocolVersion: typeof AGENT_GATEWAY_PROTOCOL;
  projects: { id: string; name: string; canWrite: boolean }[];
  connections: AgentGatewayConnection[];
  tasks: AgentGatewayTask[];
  jobs: AgentGatewayJob[];
  proposals: AgentGatewayProposal[];
}
