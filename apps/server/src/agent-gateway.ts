import { randomBytes, timingSafeEqual } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { Continuations, UNSETTLED_EXTERNAL_JOB_STATES } from './continuity.js';
import type { CodeVersion, Membership, Run, SourceSnapshot, Task, User } from "../../../packages/contracts/src/index.js";
import { AGENT_GATEWAY_PROTOCOL, AGENT_GATEWAY_SCOPES, type AgentGatewayConnection, type AgentGatewayEnrollment, type AgentGatewayJob, type AgentGatewayJobInput, type AgentGatewayOverview, type AgentGatewayProposal, type AgentGatewayScope, type AgentGatewayAuthorizationResult, type AgentWorkPolicy, type GatewayPrincipal } from "../../../packages/contracts/src/agent-gateway.js";
import type { Engine } from "./engine.js";
import type { Collab } from "./collab.js";
import { diffFiles, fileHash, hash, redact, saveSnapshot } from "./files.js";
import { id } from "./store.js";
import { assertProjectActive } from "./project-state.js";
import { assertDocumentVersionWriter, assertWorkWriter, canWriteWork } from "./work-access.js";
import { AGENT_CONFIGURATION_TARGETS, type AgentConfigurationReport } from '../../../packages/contracts/src/agent-gateway.js';

export type { GatewayPrincipal } from "../../../packages/contracts/src/agent-gateway.js";
const deny = () => Object.assign(Error("接入凭据无效、已撤销或账号不可用"), { statusCode: 401 });
const forbidden = () => Object.assign(Error("此连接未获授权，或项目权限已经变化"), { statusCode: 403 });
const conflict = (message: string) => Object.assign(Error(message), { statusCode: 409 });
const equalHash = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const label = z.string().trim().min(1).max(100).refine(v => !/[\x00-\x1f\x7f]/.test(v), "名称不能包含控制字符");
const secret = z.string().regex(/^[a-f0-9]{64}$/, "接入凭据格式不正确");
const objectId = z.string().min(1).max(150);
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/);
const sortedUnique = <T extends string>(values:T[]) => [...new Set(values)].sort();
const authorizationConflict = (code:string,message:string) => Object.assign(conflict(message),{diagnosticCode:`TZ_AGENT_AUTHORIZATION_${code}`});
const authorizationRevision = (c:AgentGatewayConnection) => {
  const revision=c.authorizationRevision??0;
  if(!Number.isSafeInteger(revision)||revision<0)throw deny();
  return revision;
};
export const agentWorkPolicyShape = {
  projectScope: z.enum(['selected', 'all-accessible']).optional(),
  dataAccess: z.enum(['project', 'task']).optional(),
};
export function validateAgentWorkPolicy(value: AgentWorkPolicy & {projectIds: string[]}, context: z.RefinementCtx) {
  if (value.projectScope === 'all-accessible') {
    if (value.dataAccess !== 'task' || value.projectIds.length) context.addIssue({code: 'custom', message: '全部可用项目必须按本次工作读取资料，不能同时指定项目清单'});
  } else if (!value.projectIds.length || value.projectIds.length > 20) {
    context.addIssue({code: 'custom', message: '请选择1至20个项目'});
  }
}
const policy = (value: AgentWorkPolicy) => ({projectScope: value.projectScope ?? 'selected', dataAccess: value.dataAccess ?? 'project'});
const capabilities = (value: AgentWorkPolicy & {scopes: AgentGatewayScope[]}) => ({
  projectRead: policy(value).dataAccess === 'project',
  documentTasks: value.scopes.includes('task.claim') && value.scopes.includes('result.submit'),
  taskContextRead: policy(value).dataAccess === 'task',
  readTasks: value.scopes.includes('project.read') && value.scopes.includes('task.claim'),
  backgroundExecution: false as const,
});
export const agentGatewayPrepareSchema = z.object({ name: label, agentLabel: label, projectIds: z.array(objectId).max(20), scopes: z.array(z.enum(AGENT_GATEWAY_SCOPES)).min(1).max(4), configurationTarget:z.enum(AGENT_CONFIGURATION_TARGETS).optional(), ...agentWorkPolicyShape }).strict().superRefine(validateAgentWorkPolicy);
export const agentGatewayAuthorizationSchema=z.object({projectIds:z.array(objectId).max(100),scopes:z.array(z.enum(AGENT_GATEWAY_SCOPES)).min(1).max(32),expectedRevision:z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),expectedPendingJobIds:z.array(z.guid()).max(10000).refine(v=>new Set(v).size===v.length,'待派发任务不能重复'),requestId:z.guid(),...agentWorkPolicyShape}).strict().transform(v=>({...v,projectIds:sortedUnique(v.projectIds),scopes:sortedUnique(v.scopes),expectedPendingJobIds:[...v.expectedPendingJobIds].sort()})).superRefine(validateAgentWorkPolicy);
const configurationReportSchema=z.object({target:z.enum(AGENT_CONFIGURATION_TARGETS),state:z.enum(['needs-reload','missing','overwritten','blocked','rolled-back','unchanged']),diagnosticCode:z.string().regex(/^TZ_CONFIG_[A-Z_]{1,60}$/).optional()}).strict();
export const agentGatewayClaimSchema = z.object({ enrollmentId: z.guid(), token: secret, clientId: z.guid(), clientSecret: secret, name: label.optional(), platform: z.enum(["darwin", "win32", "linux", "other"]) }).strict();
export const agentGatewayAssignSchema = z.object({ taskInputHash: fingerprint.optional(), connectionId: z.guid(), taskId: z.guid(), parentVersionId: z.guid().optional(), parentHash: fingerprint.optional(), instruction: z.string().trim().min(1).max(8000), requestId: z.guid(), operation: z.enum(["document", "read"]).optional() }).strict().refine(v => Boolean(v.parentVersionId) === Boolean(v.parentHash), "基础版本与摘要必须一起指定");
export const agentGatewayClaimJobSchema = z.object({ requestId: z.guid() }).strict();
export const agentGatewayReadCompletionSchema = z.object({ leaseId:z.guid(), requestId:z.guid(), summary:z.string().trim().min(1).max(4000) }).strict();
export const agentGatewayProgressSchema = z.object({ leaseId: z.guid(), requestId: z.guid(), message: z.string().trim().min(1).max(4000) }).strict();
export const agentGatewaySubmitSchema = z.object({ leaseId: z.guid(), submissionId: z.guid(), content: z.string().max(200000), summary: z.string().trim().min(1).max(4000), reportedModel: label.optional(), reportedChecks: z.array(z.string().max(1000)).max(20).optional() }).strict();
const ACTIVE = new Set<AgentGatewayJob["state"]>(UNSETTLED_EXTERNAL_JOB_STATES);
const ENROLLMENT_MS = 15 * 60_000;
const LEASE_MS = 15 * 60_000;
interface GrantProject { id: string; membershipId?: string; owned: boolean }
interface EnrollmentRecord extends AgentWorkPolicy {
  id: string; ownerId: string; name: string; agentLabel: string; projectIds: string[];
  scopes: AgentGatewayScope[]; projects: GrantProject[]; tokenHash: string; ownerCredentialHash: string;
  createdAt: string; expiresAt: string; state: "pending" | "claimed" | "revoked";
  connectionId?: string;
}
interface ConnectionRecord extends AgentGatewayConnection { credentialHash: string; ownerCredentialHash: string; projects: GrantProject[]; enrollmentId: string }
interface JobRecord extends AgentGatewayJob {
  ownerId: string; requestId: string; assignmentHash: string; input: AgentGatewayJobInput;
  leaseId?: string; leaseExpiresAt?: string; claimRequestId?: string; proposalId?: string;
  projectGrant?: GrantProject; workAccessRevision?: number; readReceipt?: {requestId: string; hash: string; summary: string};
}
interface ProposalRecord extends AgentGatewayProposal { ownerId: string; submissionId: string; submissionHash: string; contentHash: string }
interface ProgressRecord { id: string; jobId: string; requestId: string; message: string; leaseId: string; createdAt: string }
interface AuthorizationGrant extends AgentWorkPolicy { authorizationRevision:number; projectIds:string[]; scopes:AgentGatewayScope[]; projects:GrantProject[] }
interface AuthorizationRecord { id:string; ownerId:string; connectionId:string; requestId:string; requestHash:string; input:z.infer<typeof agentGatewayAuthorizationSchema>; before:AuthorizationGrant; after:AuthorizationGrant; changed:boolean; cancelledJobIds:string[]; appliedRevision:number; createdAt:string }

/** The API and MCP adapters share this authorization and publication boundary.
 * No method invokes a model, executes a supplied command or reads host paths. */
export class AgentGateway {
  private importing = new Map<string, Promise<CodeVersion>>();
  constructor(private engine: Engine, private collab: Collab, private clock = Date.now) {
    // A restarted coordinator cannot infer whether the remote Agent is still working.
    for (const job of this.store.all<JobRecord>("agent_gateway_job"))
      if (job.state === "claimed") this.store.put<JobRecord>("agent_gateway_job", { ...job, state: "unknown", reason: "服务重启，外部任务状态待核实；不会自动重新派发", updatedAt: this.now() });
  }
  private get store() { return this.engine.store; }
  private now() { return new Date(this.clock()).toISOString(); }
  private activeUser(actor: string) {
    if (!this.store.all<User>("user").some(u => u.id === actor && !u.disabledAt)) throw deny();
  }
  private ownerCredentialHash(actor: string) {
    this.activeUser(actor);
    const user = this.store.get<User>("user", actor);
    return hash(`${user.passwordHash}:${user.salt}`);
  }
  private grants(actor: string, projectIds: string[], scopes: AgentGatewayScope[]) {
    this.activeUser(actor);
    return projectIds.map(projectId => {
      const project = this.collab.project(projectId, actor);
      assertProjectActive(this.store, projectId);
      if (scopes.some(scope => scope !== "project.read")) assertWorkWriter(this.store, projectId, actor);
      const membership = this.store.all<Membership>("membership").find(m => m.projectId === projectId && m.userId === actor);
      return { id: projectId, owned: project.ownerId === actor, ...(project.ownerId !== actor ? { membershipId: membership!.id } : {}) };
    });
  }
  private safeConnection(c: ConnectionRecord): AgentGatewayConnection {
    return { id: c.id, ownerId: c.ownerId, type: c.type, protocolVersion: c.protocolVersion, name: c.name, agentLabel: c.agentLabel, clientId: c.clientId, platform: c.platform, state: c.state, projectIds: [...c.projectIds], ...policy(c), scopes: [...c.scopes], capabilities: capabilities(c), createdAt: c.createdAt, lastSeenAt: c.lastSeenAt, revokedAt: c.revokedAt, reason: c.reason, configuration:c.configuration, authorizationRevision:authorizationRevision(c),authorizationChangedAt:c.authorizationChangedAt };
  }
  private safeJob(j: JobRecord): AgentGatewayJob {
    return { id: j.id, taskId: j.taskId, projectId: j.projectId, connectionId: j.connectionId, instruction: j.instruction, parentVersionId: j.parentVersionId, parentHash: j.parentHash, state: j.state, ...(j.operation ? {operation:j.operation} : {}), createdAt: j.createdAt, updatedAt: j.updatedAt, reason: j.reason, ...(j.readReceipt ? {readReport: {summary:j.readReceipt.summary,source:'external-agent' as const}} : {}),authorizationRevision:j.authorizationRevision??0 };
  }
  private safeProposal(p: ProposalRecord): AgentGatewayProposal {
    return { id: p.id, jobId: p.jobId, taskId: p.taskId, projectId: p.projectId, connectionId: p.connectionId, parentVersionId: p.parentVersionId, parentHash: p.parentHash, content: p.content, summary: p.summary, reportedModel: p.reportedModel, reportedChecks: p.reportedChecks, source: p.source, state: p.state, versionId: p.versionId, createdAt: p.createdAt };
  }
  private current(principal: GatewayPrincipal) {
    let connection: ConnectionRecord;
    try { connection = this.store.get<ConnectionRecord>("agent_gateway_connection", principal.connectionId); } catch { throw deny(); }
    this.activeUser(connection.ownerId);
    if (connection.ownerId !== principal.ownerId || connection.state !== "active" || connection.protocolVersion !== AGENT_GATEWAY_PROTOCOL || connection.ownerCredentialHash !== this.ownerCredentialHash(connection.ownerId)) throw deny();
    if(principal.authorizationRevision!==undefined&&principal.authorizationRevision!==authorizationRevision(connection))throw deny();
    return connection;
  }
  private allowedProject(connection: ConnectionRecord, projectId: string, scope: AgentGatewayScope) {
    if (!connection.scopes.includes(scope) || (policy(connection).projectScope === "selected" && !connection.projectIds.includes(projectId))) throw forbidden();
    const project = this.collab.project(projectId, connection.ownerId);
    assertProjectActive(this.store, projectId);
    if (policy(connection).projectScope === "selected") {
      const grant = connection.projects.find(p => p.id === projectId);
      if (!grant || !this.matchesProjectGrant(connection.ownerId, grant)) throw forbidden();
    }
    if (scope !== "project.read") assertWorkWriter(this.store, projectId, connection.ownerId);
    return project;
  }
  private matchesProjectGrant(actor: string, grant: GrantProject) {
    const project = this.collab.project(grant.id, actor);
    return grant.owned ? project.ownerId === actor : this.store.all<Membership>('membership').some(m => m.id === grant.membershipId && m.projectId === grant.id && m.userId === actor);
  }
  private workRevision(projectId: string) {
    return this.store.all<{id:string;projectId:string;revision:number}>('work_access').find(a => a.projectId === projectId)?.revision ?? 0;
  }
  private projectGrants(actor: string, value: AgentWorkPolicy & {projectIds: string[]; scopes: AgentGatewayScope[]}) {
    return value.projectScope === 'all-accessible' ? [] : this.grants(actor, value.projectIds, value.dataAccess === 'task' ? ['project.read'] : value.scopes);
  }
  private assertProjectBrowsing(c: ConnectionRecord) {
    if (policy(c).dataAccess === 'task') throw Object.assign(forbidden(), {message: '此连接只读取本次工作的固定资料；请领取已指派任务并使用工作上下文，不支持全项目或任意版本读取', diagnosticCode: 'TZ_AGENT_TASK_CONTEXT_REQUIRED'});
  }
  private task(connection: ConnectionRecord, taskId: string, scope: AgentGatewayScope) {
    const task = this.collab.task(taskId, connection.ownerId);
    this.allowedProject(connection, task.projectId, scope);
    if (task.kind !== "document") throw conflict("外部协作首版只支持文稿任务");
    return task;
  }
  private requireText(content: string, maximum = 200000) {
    if (Buffer.byteLength(content, "utf8") > maximum || content.includes("\0") || redact(content) !== content) throw Object.assign(Error("内容超限或包含疑似凭据"), { statusCode: 400 });
  }
  private fixedVersion(task: Task, versionId?: string, expectedHash?: string) {
    const versions = this.engine.detail(task.id).versions;
    if (!versionId) {
      if (versions.length) throw conflict("请明确选择基础版本，不能静默使用最新版本");
      return undefined;
    }
    const version = versions.find(v => v.id === versionId);
    if (!version || version.partial || version.hash !== expectedHash || version.files.length !== 1 || version.files[0].path !== "document.md" || version.files.some(f => hash(f.content) !== f.hash) || fileHash(version.files) !== version.hash) throw conflict("基础版本或摘要不匹配，请重新选择准确版本");
    this.requireText(version.files[0].content);
    return version;
  }
  private expireJobs() {
    for (const job of this.store.all<JobRecord>("agent_gateway_job"))
      if (job.state === "claimed" && (!job.leaseExpiresAt || Date.parse(job.leaseExpiresAt) <= this.clock()))
        this.store.put<JobRecord>("agent_gateway_job", { ...job, state: "unknown", reason: "连接心跳超时，外部任务状态待核实；不会自动重新派发", updatedAt: this.now() });
  }
  private workMaterial(task: Task) {
    const sources = (task.sourceIds ?? []).map(sourceId => {
      const source = this.store.get<SourceSnapshot>('source', sourceId);
      if (source.projectId !== task.projectId || hash(source.content) !== source.hash) throw conflict('任务资料不属于当前项目或摘要不匹配');
      this.requireText(source.content, 200 * 1024);
      return {id:source.id, name:source.name, content:source.content, hash:source.hash};
    });
    const summary = sources.map(({id,name,hash})=>({id,name,hash}));
    return {sources, summary, inputHash:hash(JSON.stringify({taskId:task.id,title:task.title,goal:task.goal,criteria:task.criteria,sources:summary}))};
  }
  overview(actor: string): AgentGatewayOverview {
    this.activeUser(actor); this.expireJobs();
    const projects = this.collab.projects(actor).map(p => ({ id: p.id, name: p.name, canWrite: canWriteWork(this.store, p.id, actor) }));
    const accessible = new Set(projects.map(p => p.id));
    const tasks = this.store.all<Task>("task").filter(t => t.kind === "document" && accessible.has(t.projectId)).filter(t => { try { this.collab.task(t.id, actor); return true; } catch { return false; } }).map(t => {
      const latest = this.engine.detail(t.id).versions.filter(v => !v.partial).at(-1);
      const material = this.workMaterial(t);
      return { inputHash:material.inputHash, sources:material.summary, id: t.id, projectId: t.projectId, title: t.title, kind: "document" as const, ...(latest ? { latestVersion: { id: latest.id, hash: latest.hash } } : {}) };
    });
    const taskIds = new Set(tasks.map(t => t.id));
    return { protocolVersion: AGENT_GATEWAY_PROTOCOL, projects, connections: this.store.all<ConnectionRecord>("agent_gateway_connection").filter(c => c.ownerId === actor).map(c => this.safeConnection(c)), tasks, jobs: this.store.all<JobRecord>("agent_gateway_job").filter(j => j.ownerId === actor && taskIds.has(j.taskId)).map(j => this.safeJob(j)), proposals: this.store.all<ProposalRecord>("agent_gateway_proposal").filter(p => p.ownerId === actor && taskIds.has(p.taskId)).map(p => this.safeProposal(p)) };
  }
  prepare(actor: string, raw: unknown): AgentGatewayEnrollment {
    const input = agentGatewayPrepareSchema.parse(raw), projectIds = [...new Set(input.projectIds)], scopes = [...new Set(input.scopes)].sort();
    if (!scopes.includes("project.read")) throw Object.assign(Error("接入必须包含选定项目的读取许可"), { statusCode: 400 });
    const token = randomBytes(32).toString("hex");
    return this.store.transaction(() => {
      const projects = this.projectGrants(actor, {...input, projectIds, scopes});
      if (this.store.all<EnrollmentRecord>("agent_gateway_enrollment").filter(e => e.ownerId === actor && e.state === "pending" && Date.parse(e.expiresAt) > this.clock()).length >= 20) throw conflict("待接入申请过多，请先处理已有申请或等待过期");
      const enrollment: EnrollmentRecord = { id: id(), ownerId: actor, name: input.name, agentLabel: input.agentLabel, projectIds, ...policy(input), scopes, projects, tokenHash: hash(token), ownerCredentialHash: this.ownerCredentialHash(actor), createdAt: this.now(), expiresAt: new Date(this.clock() + ENROLLMENT_MS).toISOString(), state: "pending" };
      this.store.put("agent_gateway_enrollment", enrollment);
      return { enrollmentId: enrollment.id, token, expiresAt: enrollment.expiresAt, projectIds, ...policy(enrollment), scopes };
    });
  }
  claim(raw: unknown) {
    const data = agentGatewayClaimSchema.parse(raw);
    return this.store.transaction(() => {
      let enrollment: EnrollmentRecord;
      try { enrollment = this.store.get<EnrollmentRecord>("agent_gateway_enrollment", data.enrollmentId); } catch { throw deny(); }
      if (!equalHash(enrollment.tokenHash, hash(data.token)) || enrollment.state === "revoked") throw deny();
      this.activeUser(enrollment.ownerId);
      if (enrollment.ownerCredentialHash !== this.ownerCredentialHash(enrollment.ownerId)) throw deny();
      if (enrollment.state === "claimed") {
        const existing = this.store.get<ConnectionRecord>("agent_gateway_connection", enrollment.connectionId!);
        if (existing.clientId !== data.clientId || !equalHash(existing.credentialHash, hash(data.clientSecret))) throw conflict("此接入申请已经由另一身份领取；请在网页生成新的申请");
        return this.identity(this.principalForConnection(existing.id));
      }
      if (Date.parse(enrollment.expiresAt) <= this.clock()) throw Object.assign(Error("接入申请已过期，请在网页重新生成"), { statusCode: 410 });
      const projects = this.projectGrants(enrollment.ownerId, enrollment);
      if (JSON.stringify(projects) !== JSON.stringify(enrollment.projects)) throw forbidden();
      if (this.store.all<ConnectionRecord>("agent_gateway_connection").some(c => c.clientId === data.clientId || equalHash(c.credentialHash, hash(data.clientSecret)))) throw conflict("此本机身份已有连接；请恢复原连接或使用独立身份，不会自动覆盖授权");
      const c: ConnectionRecord = { id: id(), ownerId: enrollment.ownerId, type: "external-collaboration", protocolVersion: AGENT_GATEWAY_PROTOCOL, name: data.name ?? enrollment.name, agentLabel: enrollment.agentLabel, clientId: data.clientId, platform: data.platform, state: "active", projectIds: [...enrollment.projectIds], ...policy(enrollment), scopes: [...enrollment.scopes], capabilities: capabilities(enrollment), createdAt: this.now(), lastSeenAt: this.now(), credentialHash: hash(data.clientSecret), ownerCredentialHash: enrollment.ownerCredentialHash, projects, enrollmentId: enrollment.id };
      this.store.put("agent_gateway_connection", c);
      this.store.put<EnrollmentRecord>("agent_gateway_enrollment", { ...enrollment, state: "claimed", connectionId: c.id });
      return this.identity({ connectionId: c.id, ownerId: c.ownerId });
    });
  }
  authenticate(bearer: string): GatewayPrincipal {
    if (!secret.safeParse(bearer).success) throw deny();
    const digest = hash(bearer), c = this.store.all<ConnectionRecord>("agent_gateway_connection").find(c => equalHash(c.credentialHash, digest));
    if (!c) throw deny();
    return this.principalForConnection(c.id);
  }
  /** Only call after an HTTP adapter has verified its own OAuth token binding. */
  principalForConnection(connectionId: string): GatewayPrincipal {
    let c: ConnectionRecord;
    try { c = this.store.get<ConnectionRecord>("agent_gateway_connection", connectionId); } catch { throw deny(); }
    const principal = { connectionId: c.id, ownerId: c.ownerId };
    this.current(principal);
    return principal;
  }
  reportConfiguration(principal:GatewayPrincipal,raw:unknown) {
    const c=this.current(principal),data=configurationReportSchema.parse(raw);
    const configuration:AgentConfigurationReport={...data,reportedAt:this.now(),source:'external-client-report'};
    this.store.put<ConnectionRecord>('agent_gateway_connection',{...c,configuration});
    return {configuration};
  }
  identity(principal: GatewayPrincipal) {
    const c = this.current(principal);
    return { protocolVersion: AGENT_GATEWAY_PROTOCOL, connection: this.safeConnection(c), projects: this.projects(principal), features:{taskContinuity:policy(c).dataAccess === 'project' ? 1 : 0, projectAvailability:1 as const, taskContext:1 as const, readTasks:1 as const} };
  }
  continuations(principal:GatewayPrincipal,taskId:string,after=0) {
    const connection=this.current(principal);
    this.assertProjectBrowsing(connection);
    this.task(connection,taskId,'project.read');
    return new Continuations(this.collab).list(taskId,connection.ownerId,after);
  }
  projects(principal: GatewayPrincipal) {
    const c = this.current(principal);
    const projectIds = policy(c).projectScope === "all-accessible" ? this.collab.projects(c.ownerId).map(p => p.id) : c.projectIds;
    return projectIds.flatMap(projectId => {
      try { const p = this.allowedProject(c, projectId, "project.read"); return [{ id: p.id, name: p.name, canWrite: c.scopes.some(s => s !== "project.read") && canWriteWork(this.store, p.id, c.ownerId) }]; } catch { return []; }
    });
  }
  readProject(principal: GatewayPrincipal, projectId: string) {
    const c = this.current(principal); this.assertProjectBrowsing(c);
    const project = this.allowedProject(c, projectId, "project.read");
    const sources = this.collab.sources(projectId, c.ownerId).map(s => {
      if (hash(s.content) !== s.hash) throw conflict("项目资料摘要不匹配");
      this.requireText(s.content, 200 * 1024);
      return { id: s.id, name: s.name, content: s.content, hash: s.hash };
    });
    const tasks = this.overview(c.ownerId).tasks.filter(t => t.projectId === projectId);
    return { project: { id: project.id, name: project.name, description: project.description }, sources, tasks };
  }
  readVersion(principal: GatewayPrincipal, taskId: string, versionId: string) {
    const c = this.current(principal); this.assertProjectBrowsing(c);
    const task = this.task(c, taskId, "project.read");
    const v = this.engine.detail(taskId).versions.find(v => v.id === versionId);
    if (!v) throw Object.assign(Error("版本不存在或无权访问"), { statusCode: 404 });
    const checked = this.fixedVersion(task, v.id, v.hash)!;
    return { id: checked.id, taskId, hash: checked.hash, parentId: checked.parentId, content: checked.files[0].content, summary: checked.summary, createdAt: checked.createdAt };
  }
  /** The owner explicitly replaces the grant, retaining the same client credential.
   * A durable request receipt is diagnostic/idempotence metadata, never an authorization. */
  authorizeConnection(actor:string,connectionId:string,raw:unknown):AgentGatewayAuthorizationResult {
    const input=agentGatewayAuthorizationSchema.parse(raw);
    if(!input.scopes.includes('project.read'))throw Object.assign(Error('接入必须包含选定项目的读取许可'),{statusCode:400});
    return this.store.transaction(()=>{
      this.activeUser(actor);
      let found:ConnectionRecord;try{found=this.store.get<ConnectionRecord>('agent_gateway_connection',connectionId);}catch{throw Object.assign(Error('原连接不存在'),{statusCode:404});}
      if(found.ownerId!==actor)throw forbidden();
      const connection=this.current({connectionId,ownerId:actor}),revision=authorizationRevision(connection);
      const receiptId=`agent-gateway-authorization-${hash(JSON.stringify([actor,input.requestId]))}`;
      const requestHash=hash(JSON.stringify({connectionId,...input}));
      const previous=this.store.all<AuthorizationRecord>('agent_gateway_authorization').find(r=>r.id===receiptId);
      if(previous){
        if(previous.ownerId!==actor||previous.connectionId!==connectionId||previous.requestHash!==requestHash)throw authorizationConflict('REQUEST_CHANGED','同一授权确认标识的内容不同；请刷新并重新预览');
        return {connection:this.safeConnection(connection),changed:previous.changed,cancelledJobIds:[...previous.cancelledJobIds]};
      }
      if(revision!==input.expectedRevision)throw authorizationConflict('REVISION','连接授权已经变化；请刷新并重新预览');
      const projects=this.projectGrants(actor,input);
      const normalizedGrants=(values:GrantProject[])=>values.map(p=>({id:p.id,owned:p.owned,membershipId:p.membershipId??null})).sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
      const changed=JSON.stringify(policy(connection))!==JSON.stringify(policy(input))||JSON.stringify(sortedUnique(connection.projectIds))!==JSON.stringify(input.projectIds)||JSON.stringify(sortedUnique(connection.scopes))!==JSON.stringify(input.scopes)||JSON.stringify(normalizedGrants(connection.projects))!==JSON.stringify(normalizedGrants(projects));
      const jobs=this.store.all<JobRecord>('agent_gateway_job').filter(j=>j.connectionId===connectionId);
      const pending=jobs.filter(j=>j.state==='pending').sort((a,b)=>a.id.localeCompare(b.id));
      if(JSON.stringify(pending.map(j=>j.id))!==JSON.stringify(input.expectedPendingJobIds))throw authorizationConflict('PENDING_CHANGED','待派发任务已经变化；请刷新并重新预览');
      let saved=connection;const cancelledJobIds:string[]=[];
      if(changed){
        if(revision===Number.MAX_SAFE_INTEGER)throw authorizationConflict('REVISION','授权版本已达上限；请联系维护');
        if(jobs.some(j=>j.ownerId!==actor||['claimed','unknown','submitted'].includes(j.state)))throw authorizationConflict('ACTIVE_JOBS','此连接有已领取、待核实或待保存的任务；先核实处理后再调整授权');
        const at=this.now();
        for(const job of pending){this.store.put<JobRecord>('agent_gateway_job',{...job,state:'cancelled',reason:'所有者明确调整连接授权，取消尚未领取的任务；未自动重新派发',updatedAt:at});cancelledJobIds.push(job.id);}
        saved=this.store.put<ConnectionRecord>('agent_gateway_connection',{...connection,projectIds:input.projectIds,...policy(input),scopes:input.scopes,projects,capabilities:capabilities(input),authorizationRevision:revision+1,authorizationChangedAt:at});
      }
      const snapshot=(c:ConnectionRecord):AuthorizationGrant=>({authorizationRevision:authorizationRevision(c),...policy(c),projectIds:sortedUnique(c.projectIds),scopes:sortedUnique(c.scopes),projects:c.projects.map(p=>({...p}))});
      this.store.put<AuthorizationRecord>('agent_gateway_authorization',{id:receiptId,ownerId:actor,connectionId,requestId:input.requestId,requestHash,input,before:snapshot(connection),after:snapshot(saved),changed,cancelledJobIds,appliedRevision:authorizationRevision(saved),createdAt:this.now()});
      return {connection:this.safeConnection(saved),changed,cancelledJobIds};
    });
  }
  revoke(actor: string, connectionId: string) {
    this.activeUser(actor);
    return this.store.transaction(() => {
      const c = this.store.get<ConnectionRecord>("agent_gateway_connection", connectionId);
      if (c.ownerId !== actor) throw forbidden();
      if (c.state === "revoked") return this.safeConnection(c);
      const saved = this.store.put<ConnectionRecord>("agent_gateway_connection", { ...c, state: "revoked", revokedAt: this.now(), reason: "所有者已撤销此连接" });
      for (const j of this.store.all<JobRecord>("agent_gateway_job").filter(j => j.connectionId === c.id && ["pending", "claimed"].includes(j.state)))
        this.store.put<JobRecord>("agent_gateway_job", { ...j, state: j.state === "pending" ? "cancelled" : "unknown", reason: "连接已撤销；已领取任务的远端状态仍需人工核实", updatedAt: this.now() });
      return this.safeConnection(saved);
    });
  }
  assign(actor: string, raw: unknown) {
    const input = agentGatewayAssignSchema.parse(raw);
    this.requireText(input.instruction, 32000); this.expireJobs();
    return this.store.transaction(() => {
      const c = this.current(this.principalForConnection(input.connectionId));
      if (c.ownerId !== actor) throw forbidden();
      if (!c.scopes.includes("task.claim")) throw forbidden();
      const task = this.task(c, input.taskId, input.operation === "read" ? "project.read" : "task.claim");
      if (input.operation !== "read") this.allowedProject(c, task.projectId, "result.submit");
      const previous = this.store.all<JobRecord>("agent_gateway_job").find(j => j.ownerId === actor && j.requestId === input.requestId);
      const assignmentHash = hash(JSON.stringify(input));
      if (previous) {
        if (previous.assignmentHash !== assignmentHash) throw conflict("同一确认标识对应的任务内容不同，请重新预览");
        return this.safeJob(previous);
      }
      if (this.store.all<JobRecord>("agent_gateway_job").some(j => j.taskId === task.id && ACTIVE.has(j.state))) throw conflict("此任务已有待处理或待核实的外部工作，不能重复派发");
      if (this.store.all<Run>("run").some(r => r.taskId === task.id && ["queued", "running", "waiting_approval", "stopping", "unknown"].includes(r.state))) throw conflict("此任务已有未结束或待核实的原生运行");
      const parent = this.fixedVersion(task, input.parentVersionId, input.parentHash);
      const material = this.workMaterial(task), sources = material.sources;
      if ((policy(c).dataAccess === 'task' || input.taskInputHash) && input.taskInputHash !== material.inputHash) throw conflict('任务目标或所选资料已变化，请重新预览交付');
      const taskInput: AgentGatewayJobInput = { ...(input.operation ? {operation: input.operation} : {}), taskId: task.id, title: task.title, goal: task.goal, criteria: task.criteria, instruction: input.instruction, parentVersionId: parent?.id, parentHash: parent?.hash, parentContent: parent?.files[0].content, sources };
      this.requireText(task.goal, 32000); this.requireText(task.criteria, 16000);
      const job: JobRecord = { id: id(), ownerId: actor, taskId: task.id, projectId: task.projectId, connectionId: c.id, authorizationRevision:authorizationRevision(c),instruction: input.instruction, parentVersionId: parent?.id, parentHash: parent?.hash, state: "pending", createdAt: this.now(), updatedAt: this.now(), requestId: input.requestId, assignmentHash, input: taskInput, ...(input.operation ? {operation:input.operation} : {}), ...(policy(c).dataAccess === "task" ? {projectGrant:this.grants(actor,[task.projectId],["project.read"])[0], workAccessRevision:this.workRevision(task.projectId)} : {}) };
      this.store.put("agent_gateway_job", job);
      return this.safeJob(job);
    });
  }
  jobs(principal: GatewayPrincipal) {
    const c = this.current(principal); this.expireJobs();
    return this.store.all<JobRecord>("agent_gateway_job").filter(j => j.connectionId === c.id).flatMap(j => {
      try { this.ownedJob(principal, j.id, "task.claim"); return [this.safeJob(j)]; } catch { return []; }
    });
  }
  private ownedJob(principal: GatewayPrincipal, jobId: string, scope: AgentGatewayScope) {
    const c = this.current(principal), job = this.store.get<JobRecord>("agent_gateway_job", jobId);
    if (job.connectionId !== c.id || job.ownerId !== c.ownerId) throw forbidden();
    if (!c.scopes.includes(scope) || (job.operation === 'read' && scope === 'result.submit')) throw forbidden();
    this.task(c, job.taskId, job.operation === 'read' ? 'project.read' : scope);
    if (policy(c).dataAccess === 'task' && (!job.projectGrant || !this.matchesProjectGrant(c.ownerId,job.projectGrant) || job.authorizationRevision !== authorizationRevision(c) || (job.operation !== 'read' && job.workAccessRevision !== this.workRevision(job.projectId)))) throw forbidden();
    return job;
  }
  job(principal: GatewayPrincipal, jobId: string) {
    this.expireJobs();
    const job = this.ownedJob(principal, jobId, "task.claim");
    return { job: this.safeJob(job), progress: this.store.all<ProgressRecord>("agent_gateway_progress").filter(p => p.jobId === job.id).map(p => ({ message: p.message, createdAt: p.createdAt, source: "external-agent" as const })) };
  }
  readContext(principal: GatewayPrincipal, jobId: string, leaseId: string) {
    z.guid().parse(leaseId); this.expireJobs();
    const job = this.ownedJob(principal, jobId, 'task.claim');
    if (job.state !== 'claimed' || job.leaseId !== leaseId) throw conflict('工作未领取、已结束或状态待核实；不能继续读取资料');
    return {job:this.safeJob(job), input:job.input};
  }
  completeReading(principal: GatewayPrincipal, jobId: string, raw: unknown) {
    const input=agentGatewayReadCompletionSchema.parse(raw);this.requireText(input.summary,16000);this.expireJobs();
    return this.store.transaction(()=>{
      const job=this.ownedJob(principal,jobId,'task.claim'),receiptHash=hash(JSON.stringify(input));
      if(job.operation!=='read')throw conflict('只有只读工作可使用阅读结束接口');
      if(job.readReceipt){
        if(job.readReceipt.requestId!==input.requestId||job.readReceipt.hash!==receiptHash)throw conflict('此阅读工作已报告另一份结果');
        return {job:this.safeJob(job),summary:job.readReceipt.summary,source:'external-agent' as const};
      }
      if(job.state!=='claimed'||job.leaseId!==input.leaseId)throw conflict('工作状态待核实或领取凭据不匹配');
      const saved=this.store.put<JobRecord>('agent_gateway_job',{...job,state:'completed',updatedAt:this.now(),readReceipt:{requestId:input.requestId,hash:receiptHash,summary:input.summary}});
      return {job:this.safeJob(saved),summary:input.summary,source:'external-agent' as const};
    });
  }
  claimJob(principal: GatewayPrincipal, jobId: string, raw: unknown) {
    const { requestId } = agentGatewayClaimJobSchema.parse(raw); this.expireJobs();
    return this.store.transaction(() => {
      let job = this.ownedJob(principal, jobId, "task.claim");
      if (job.state === "claimed") {
        if (job.claimRequestId !== requestId) throw conflict("此任务已经领取，不能重复启动");
      } else {
        if (job.state !== "pending") throw conflict("任务当前不能领取；待核实任务不会自动重试");
        const task = this.task(this.current(principal), job.taskId, job.operation === "read" ? "project.read" : "task.claim");
        this.fixedVersion(task, job.parentVersionId, job.parentHash);
        job = this.store.put<JobRecord>("agent_gateway_job", { ...job, state: "claimed", claimRequestId: requestId, leaseId: id(), leaseExpiresAt: new Date(this.clock() + LEASE_MS).toISOString(), updatedAt: this.now() });
      }
      const c = this.current(principal); this.store.put<ConnectionRecord>("agent_gateway_connection", { ...c, lastSeenAt: this.now() });
      return { job: this.safeJob(job), leaseId: job.leaseId!, leaseExpiresAt: job.leaseExpiresAt!, input: job.input };
    });
  }
  progress(principal: GatewayPrincipal, jobId: string, raw: unknown) {
    const input = agentGatewayProgressSchema.parse(raw); this.requireText(input.message, 16000); this.expireJobs();
    return this.store.transaction(() => {
      const job = this.ownedJob(principal, jobId, "progress.write");
      const previous = this.store.all<ProgressRecord>("agent_gateway_progress").find(p => p.jobId === job.id && p.requestId === input.requestId);
      if (previous) {
        if (previous.message !== input.message || previous.leaseId !== input.leaseId) throw conflict("重复进度标识的内容不同");
        return { job: this.safeJob(job), message: previous.message, source: "external-agent" as const, leaseExpiresAt: job.leaseExpiresAt };
      }
      if (job.state !== "claimed" || job.leaseId !== input.leaseId) throw conflict("任务状态待核实或领取凭据不匹配");
      if (this.store.all<ProgressRecord>("agent_gateway_progress").filter(p => p.jobId === job.id).length >= 1000) throw conflict("此任务进度记录已达上限，请提交结果或核实任务");
      this.store.put<ProgressRecord>("agent_gateway_progress", { id: id(), jobId: job.id, requestId: input.requestId, message: input.message, leaseId: input.leaseId, createdAt: this.now() });
      const saved = this.store.put<JobRecord>("agent_gateway_job", { ...job, leaseExpiresAt: new Date(this.clock() + LEASE_MS).toISOString(), updatedAt: this.now() });
      return { job: this.safeJob(saved), message: input.message, source: "external-agent" as const, leaseExpiresAt: saved.leaseExpiresAt };
    });
  }
  submit(principal: GatewayPrincipal, jobId: string, raw: unknown) {
    const input = agentGatewaySubmitSchema.parse(raw); this.requireText(input.content); this.requireText(input.summary, 16000);
    for (const check of input.reportedChecks ?? []) this.requireText(check, 4000);
    this.expireJobs();
    return this.store.transaction(() => {
      const job = this.ownedJob(principal, jobId, "result.submit"), submissionHash = hash(JSON.stringify(input));
      if (job.proposalId) {
        const p = this.store.get<ProposalRecord>("agent_gateway_proposal", job.proposalId);
        if (p.submissionId !== input.submissionId || p.submissionHash !== submissionHash) throw conflict("任务已经提交了另一份结果，不能覆盖");
        return this.safeProposal(p);
      }
      if (job.state !== "claimed" || job.leaseId !== input.leaseId) throw conflict("任务状态待核实或领取凭据不匹配，不能自动提交");
      const task = this.task(this.current(principal), job.taskId, "result.submit");
      this.fixedVersion(task, job.parentVersionId, job.parentHash);
      const proposal: ProposalRecord = { id: id(), ownerId: job.ownerId, jobId: job.id, taskId: job.taskId, projectId: job.projectId, connectionId: job.connectionId, parentVersionId: job.parentVersionId, parentHash: job.parentHash, content: input.content, contentHash: hash(input.content), summary: input.summary, reportedModel: input.reportedModel, reportedChecks: input.reportedChecks, source: "external-agent", state: "pending", createdAt: this.now(), submissionId: input.submissionId, submissionHash };
      this.store.put("agent_gateway_proposal", proposal);
      this.store.put<JobRecord>("agent_gateway_job", { ...job, state: "submitted", proposalId: proposal.id, updatedAt: this.now() });
      return this.safeProposal(proposal);
    });
  }
  /** Owner confirms the remote process has stopped; this never claims to stop it. */
  resolveJob(actor: string, jobId: string, raw: unknown) {
    z.object({ confirmedStopped: z.literal(true) }).strict().parse(raw); this.activeUser(actor);
    const job = this.store.get<JobRecord>("agent_gateway_job", jobId);
    if (job.ownerId !== actor) throw forbidden();
    this.collab.task(job.taskId, actor); assertProjectActive(this.store, job.projectId);
    // Cancelling one's own unstarted or confirmed-stopped work does not grant
    // writing permission. Keep cleanup available to readers and revoked writers.
    if (!["unknown", "pending"].includes(job.state)) throw conflict("仅未领取或已核实停止的待核实任务可以取消");
    return this.safeJob(this.store.put<JobRecord>("agent_gateway_job", { ...job, state: "cancelled", reason: "所有者已确认外部任务停止；未自动重新派发", updatedAt: this.now() }));
  }
  acceptProposal(actor: string, proposalId: string): Promise<CodeVersion> {
    // Validate before sharing a concurrent promise, including cross-account calls.
    this.proposalForImport(actor, proposalId);
    const existing = this.importing.get(proposalId); if (existing) return existing;
    const work = this.importProposal(actor, proposalId).finally(() => { this.importing.delete(proposalId); });
    this.importing.set(proposalId, work); return work;
  }
  private proposalForImport(actor: string, proposalId: string) {
    this.activeUser(actor);
    const p = this.store.get<ProposalRecord>("agent_gateway_proposal", proposalId);
    if (p.ownerId !== actor) throw forbidden();
    const task = this.collab.task(p.taskId, actor);
    assertWorkWriter(this.store, task.projectId, actor); assertDocumentVersionWriter(this.store, task, actor);
    if (hash(p.content) !== p.contentHash || task.projectId !== p.projectId) throw conflict("外部成果摘要不匹配");
    this.requireText(p.content);
    // Recovered drafts remain the owner's data after the remote credential is
    // revoked. Saving still requires current write permission and exact lineage.
    const parent = p.state === "imported" && !p.parentVersionId ? undefined : this.fixedVersion(task, p.parentVersionId, p.parentHash);
    return { proposal: p, task, parent };
  }
  private async importProposal(actor: string, proposalId: string): Promise<CodeVersion> {
    const { proposal, task, parent } = this.proposalForImport(actor, proposalId);
    if (proposal.state === "imported") return this.store.get<CodeVersion>("version", proposal.versionId!);
    const files = [{ path: "document.md", content: proposal.content, hash: hash(proposal.content) }];
    const version: CodeVersion = { id: id(), taskId: task.id, parentId: parent?.id, authorId: actor, files, hash: fileHash(files), diff: diffFiles(parent?.files ?? [{ path: "document.md", content: "", hash: hash("") }], files), summary: `外部 Agent 提交，由所有者确认保存；尚未采纳。\n${proposal.summary}`, test: { command: "", cwd: "", exitCode: null, output: "外部 Agent 自报结果不作为平台测试；此文稿版本尚未验证", at: this.now(), source: "platform", status: "not_run" }, createdAt: this.now(), partial: false, conflict: false };
    await saveSnapshot(join(this.engine.root, "artifacts"), version.id, files, "document");
    let saved: CodeVersion;
    try {
      saved = this.store.transaction(() => {
        const current = this.proposalForImport(actor, proposalId);
        if (current.proposal.state === "imported") return this.store.get<CodeVersion>("version", current.proposal.versionId!);
        version.conflict = Boolean(this.engine.detail(task.id).versions.length && this.engine.detail(task.id).versions.at(-1)?.id !== parent?.id);
        this.store.put("version", version);
        this.store.put<ProposalRecord>("agent_gateway_proposal", { ...current.proposal, state: "imported", versionId: version.id });
        const job = this.store.get<JobRecord>("agent_gateway_job", proposal.jobId);
        this.store.put<JobRecord>("agent_gateway_job", { ...job, state: "imported", updatedAt: this.now() });
        return version;
      });
    } catch (error) {
      await rm(join(this.engine.root, "artifacts", version.id), { recursive: true, force: true });
      throw error;
    }
    if (saved.id !== version.id) await rm(join(this.engine.root, "artifacts", version.id), { recursive: true, force: true });
    this.engine.bus.emit("project-event", { projectId: task.projectId, type: "artifact" });
    return saved;
  }
}
