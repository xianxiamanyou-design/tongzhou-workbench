import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { Engine } from "../apps/server/src/engine.js";
import { Auth } from "../apps/server/src/auth.js";
import { Collab } from "../apps/server/src/collab.js";
import { AgentGateway } from "../apps/server/src/agent-gateway.js";
import { id, now } from "../apps/server/src/store.js";
import * as files from "../apps/server/src/files.js";
import { AGENT_GATEWAY_SCOPES, type AgentGatewayScope } from "../packages/contracts/src/agent-gateway.js";
import type { CodeVersion, User } from "../packages/contracts/src/index.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const dispose of cleanup.splice(0)) await dispose(); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "tongzhou-gateway-"));
  const engine = new Engine(root, () => { throw Error("网关测试禁止模型调用"); }, true);
  const auth = new Auth(engine.store);
  auth.bootstrap(auth.prepareBootstrap()!, "连接所有者", "gateway-fixture-password-2026");
  const collab = new Collab(engine, auth);
  let time = Date.now();
  const clock = () => time;
  const gateway = new AgentGateway(engine, collab, clock);
  const project = collab.createProject("local-owner", { name: "已授权文稿", visibility: "shared" });
  const task = engine.createTask({ title: "外部文稿", goal: "整理三段介绍", criteria: "准确保存成果", kind: "document", developer: "codex", reviewer: "hermes" }, project.id);
  cleanup.push(async () => { await engine.shutdown(); await rm(root, { recursive: true, force: true }); });
  const enroll = (actor = "local-owner", scopes: AgentGatewayScope[] = [...AGENT_GATEWAY_SCOPES], projectIds = [project.id]) => {
    const ticket = gateway.prepare(actor, { name: "我的测试 Agent", agentLabel: "模拟客户端（零模型）", projectIds, scopes });
    const claim = { enrollmentId: ticket.enrollmentId, token: ticket.token, clientId: id(), clientSecret: randomBytes(32).toString("hex"), platform: "darwin" as const };
    const identity = gateway.claim(claim);
    return { ticket, claim, identity, principal: gateway.authenticate(claim.clientSecret) };
  };
  const assign = (connectionId: string, parent?: CodeVersion) => gateway.assign("local-owner", { connectionId, taskId: task.id, instruction: "请按资料修改文稿", requestId: id(), ...(parent ? { parentVersionId: parent.id, parentHash: parent.hash } : {}) });
  const started = (connectionId: string, principal: ReturnType<AgentGateway["authenticate"]>, parent?: CodeVersion) => {
    const job = assign(connectionId, parent);
    return gateway.claimJob(principal, job.id, { requestId: id() });
  };
  return { root, engine, auth, collab, gateway, project, task, enroll, assign, started, clock, advance: (ms: number) => { time += ms; } };
}
const result = (leaseId: string, content = "# 外部文稿\n这是一份模拟客户端提交的文稿。") => ({ leaseId, submissionId: id(), content, summary: "合成客户端提交；未调用模型", reportedModel: "fixture-model", reportedChecks: ["客户端自报：检查通过（不是平台证据）"] });

describe("统一 Agent 外部协作核心", () => {
  it("一次授权领取可安全重试、不生成原生连接、不返回长期凭据", async () => {
    const f = await fixture(), nativeBefore = f.engine.store.all("agent_connection"), c = f.enroll();
    expect(f.gateway.claim(c.claim).connection.id).toBe(c.identity.connection.id);
    expect(f.engine.store.all("agent_gateway_connection")).toHaveLength(1);
    expect(f.engine.store.all("agent_connection")).toEqual(nativeBefore);
    expect(f.gateway.identity(c.principal).connection.capabilities.backgroundExecution).toBe(false);
    const serialized = JSON.stringify([c.identity, f.gateway.overview("local-owner")]);
    for (const secret of [c.claim.clientSecret, c.ticket.token, "credentialHash", "tokenHash", "passwordHash", "ownerCredentialHash"]) expect(serialized).not.toContain(secret);
    expect(JSON.stringify(f.engine.store.all("agent_gateway_connection"))).not.toContain(c.claim.clientSecret);
    expect(JSON.stringify(f.engine.store.all("agent_gateway_enrollment"))).not.toContain(c.ticket.token);
    expect(() => f.gateway.claim({ ...c.claim, clientSecret: randomBytes(32).toString("hex") })).toThrow("另一身份");
    expect(() => f.gateway.claim({ ...c.claim, clientId: id() })).toThrow("另一身份");
    expect(f.engine.store.all("run")).toHaveLength(0);
  });
  it("过期申请不能领取；已领取原身份响应丢失后可用相同凭据恢复", async () => {
    const f = await fixture(), c = f.enroll();
    const ticket = f.gateway.prepare("local-owner", { name: "短时接入", agentLabel: "fixture", projectIds: [f.project.id], scopes: ["project.read"] });
    f.advance(15 * 60_000);
    expect(() => f.gateway.claim({ enrollmentId: ticket.enrollmentId, token: ticket.token, clientId: id(), clientSecret: randomBytes(32).toString("hex"), platform: "win32" })).toThrow("过期");
    expect(f.gateway.claim(c.claim).connection.id).toBe(c.identity.connection.id);
    expect(f.engine.store.all("agent_gateway_connection")).toHaveLength(1);
  });
  it("同一本机身份不会被第二份申请覆盖或扩大权限", async () => {
    const f = await fixture(), c = f.enroll();
    const next = f.gateway.prepare("local-owner", { name: "第二份接入", agentLabel: "fixture", projectIds: [f.project.id], scopes: ["project.read"] });
    expect(() => f.gateway.claim({ ...c.claim, enrollmentId: next.enrollmentId, token: next.token })).toThrow("已有连接");
    expect(f.gateway.identity(c.principal).connection.scopes).toHaveLength(4);
  });
  it("跨账号、未获授权项目和项目中的私聊信息均不暴露", async () => {
    const f = await fixture(), c = f.enroll(), other = f.auth.registerInvited("另一用户", "other-fixture-password");
    const privateProject = f.collab.createProject("local-owner", { name: "未授权私人项目", visibility: "private" });
    f.collab.createSource(f.project.id, "local-owner", { name: "资料.md", content: "允许读取的资料", origin: "/private/host/path" });
    f.engine.store.put("social_message", { id: id(), authorId: "local-owner", text: "PRIVATE_CHAT_SENTINEL" });
    f.engine.store.put("session", { id: id(), secret: "PRIVATE_SESSION_SENTINEL" });
    expect(() => f.gateway.prepare(other.id, { name: "越权", agentLabel: "fixture", projectIds: [f.project.id], scopes: ["project.read"] })).toThrow();
    expect(() => f.gateway.readProject(c.principal, privateProject.id)).toThrow();
    expect(() => f.gateway.revoke(other.id, c.identity.connection.id)).toThrow();
    expect(() => f.gateway.assign(other.id, { connectionId: c.identity.connection.id, taskId: f.task.id, instruction: "跨账号派发", requestId: id() })).toThrow();
    const read = JSON.stringify(f.gateway.readProject(c.principal, f.project.id));
    expect(read).toContain("允许读取的资料");
    for (const value of ["PRIVATE_CHAT_SENTINEL", "PRIVATE_SESSION_SENTINEL", "/private/host/path", "passwordHash"]) expect(read).not.toContain(value);
    expect(f.gateway.overview(other.id).connections).toHaveLength(0);
    expect(() => f.gateway.identity({ ...c.principal, ownerId: other.id })).toThrow();
  });
  it("只读成员只能授权读取；写许可撤回后旧凭据不能领取或提交", async () => {
    const f = await fixture();
    const member = f.collab.acceptInvite(f.collab.createInvite(f.project.id, "local-owner").token, undefined, "只读成员", "reader-fixture-password").user;
    expect(() => f.enroll(member.id)).toThrow("已获授权");
    const c = f.enroll(member.id, ["project.read"]);
    expect(f.gateway.readProject(c.principal, f.project.id).project.id).toBe(f.project.id);
    expect(() => f.gateway.assign(member.id, { connectionId: c.identity.connection.id, taskId: f.task.id, instruction: "越权写入", requestId: id() })).toThrow();
    const membership = f.engine.store.all<any>("membership").find(m => m.userId === member.id)!;
    const access = { id: `work-access:${f.project.id}`, projectId: f.project.id, revision: 1, writers: [{ userId: member.id, membershipId: membership.id }], updatedAt: now() };
    f.engine.store.put("work_access", access);
    const writer = f.enroll(member.id), j = f.gateway.assign(member.id, { connectionId: writer.identity.connection.id, taskId: f.task.id, instruction: "明确授权写入", requestId: id() });
    const lease = f.gateway.claimJob(writer.principal, j.id, { requestId: id() });
    f.engine.store.put("work_access", { ...access, revision: 2, writers: [] });
    expect(() => f.gateway.submit(writer.principal, j.id, result(lease.leaseId))).toThrow("已获授权");
    expect(f.gateway.jobs(writer.principal)).toEqual([]);
    expect(f.engine.store.all("version")).toHaveLength(0);
  });
  it("退出再加入不继承旧接入项目许可，旧网页看不到已失去的草稿", async () => {
    const f = await fixture(), member = f.collab.acceptInvite(f.collab.createInvite(f.project.id, "local-owner").token, undefined, "项目成员", "member-fixture-password").user;
    const c = f.enroll(member.id, ["project.read"]), membership = f.engine.store.all<any>("membership").find(m => m.userId === member.id)!;
    f.engine.store.delete("membership", membership.id);
    expect(f.gateway.projects(c.principal)).toEqual([]);
    expect(() => f.gateway.readProject(c.principal, f.project.id)).toThrow();
    f.engine.store.put("membership", { ...membership, id: id() });
    expect(f.gateway.projects(c.principal)).toEqual([]);
    expect(() => f.gateway.readProject(c.principal, f.project.id)).toThrow();
  });
  it("申请后权限变化不能借旧票领取新增授权", async () => {
    const f = await fixture(), member = f.collab.acceptInvite(f.collab.createInvite(f.project.id, "local-owner").token, undefined, "申请成员", "member-fixture-password").user;
    const membership = f.engine.store.all<any>("membership").find(m => m.userId === member.id)!;
    const ticket = f.gateway.prepare(member.id, { name: "待加入", agentLabel: "fixture", projectIds: [f.project.id], scopes: ["project.read"] });
    f.engine.store.delete("membership", membership.id);
    f.engine.store.put("membership", { ...membership, id: id() });
    expect(() => f.gateway.claim({ enrollmentId: ticket.enrollmentId, token: ticket.token, clientId: id(), clientSecret: randomBytes(32).toString("hex"), platform: "win32" })).toThrow("权限已经变化");
    expect(f.engine.store.all("agent_gateway_connection")).toHaveLength(0);
  });
  it("撤销与停用即时阻止旧凭据和已认证请求", async () => {
    const f = await fixture(), c = f.enroll(), second = f.enroll();
    f.gateway.revoke("local-owner", c.identity.connection.id);
    expect(() => f.gateway.authenticate(c.claim.clientSecret)).toThrow();
    expect(() => f.gateway.readProject(c.principal, f.project.id)).toThrow();
    expect(() => f.gateway.claim(c.claim)).toThrow();
    const owner = f.engine.store.get<User>("user", "local-owner"); f.engine.store.put("user", { ...owner, disabledAt: now() });
    expect(() => f.gateway.principalForConnection(second.identity.connection.id)).toThrow();
    expect(() => f.gateway.authenticate(second.claim.clientSecret)).toThrow();
  });
  it("密码重置同时使短票、本机凭据与 OAuth 绑定失效", async () => {
    const f = await fixture(), c = f.enroll(), pending = f.gateway.prepare("local-owner", { name: "未领取", agentLabel: "fixture", projectIds: [f.project.id], scopes: ["project.read"] });
    f.auth.resetPassword("local-owner", "new-password-after-reset");
    expect(() => f.gateway.authenticate(c.claim.clientSecret)).toThrow();
    expect(() => f.gateway.principalForConnection(c.identity.connection.id)).toThrow();
    expect(() => f.gateway.claim({ ...c.claim, enrollmentId: pending.enrollmentId, token: pending.token, clientId: id() })).toThrow();
  });
  it("重复确认、领取、进度和结果各自幂等，变更内容不能覆盖", async () => {
    const f = await fixture(), c = f.enroll();
    const assignment = { connectionId: c.identity.connection.id, taskId: f.task.id, instruction: "写一个介绍", requestId: id() };
    const job = f.gateway.assign("local-owner", assignment);
    expect(f.gateway.assign("local-owner", assignment).id).toBe(job.id);
    expect(() => f.gateway.assign("local-owner", { ...assignment, instruction: "不同正文" })).toThrow("确认标识");
    expect(() => f.assign(c.identity.connection.id)).toThrow("重复派发");
    const request = { requestId: id() }, lease = f.gateway.claimJob(c.principal, job.id, request);
    expect(f.gateway.claimJob(c.principal, job.id, request).leaseId).toBe(lease.leaseId);
    expect(() => f.gateway.claimJob(c.principal, job.id, { requestId: id() })).toThrow("不能重复启动");
    const progress = { leaseId: lease.leaseId, requestId: id(), message: "合成进度" };
    f.gateway.progress(c.principal, job.id, progress); f.gateway.progress(c.principal, job.id, progress);
    expect(f.gateway.job(c.principal, job.id).progress).toHaveLength(1);
    expect(() => f.gateway.progress(c.principal, job.id, { ...progress, message: "另一个进度" })).toThrow("内容不同");
    const submission = result(lease.leaseId), proposal = f.gateway.submit(c.principal, job.id, submission);
    expect(f.gateway.submit(c.principal, job.id, submission).id).toBe(proposal.id);
    expect(() => f.gateway.submit(c.principal, job.id, { ...submission, content: "覆盖正文" })).toThrow("不能覆盖");
    expect(f.engine.store.all("agent_gateway_job")).toHaveLength(1);
    expect(f.engine.store.all("agent_gateway_proposal")).toHaveLength(1);
  });
  it("另一设备不能读、领取或提交此连接的任务", async () => {
    const f = await fixture(), a = f.enroll(), b = f.enroll(), lease = f.started(a.identity.connection.id, a.principal);
    expect(f.gateway.jobs(b.principal)).toEqual([]);
    expect(() => f.gateway.job(b.principal, lease.job.id)).toThrow();
    expect(() => f.gateway.claimJob(b.principal, lease.job.id, { requestId: id() })).toThrow();
    expect(() => f.gateway.submit(b.principal, lease.job.id, result(lease.leaseId))).toThrow();
  });
  it("心跳过期标为待核实，不能自动再次领取或派发", async () => {
    const f = await fixture(), c = f.enroll(), lease = f.started(c.identity.connection.id, c.principal);
    f.advance(15 * 60_000);
    expect(f.gateway.jobs(c.principal)[0].state).toBe("unknown");
    expect(() => f.gateway.claimJob(c.principal, lease.job.id, { requestId: id() })).toThrow("待核实");
    expect(() => f.gateway.submit(c.principal, lease.job.id, result(lease.leaseId))).toThrow("待核实");
    expect(() => f.assign(c.identity.connection.id)).toThrow("待核实");
    expect(() => f.gateway.resolveJob("local-owner", lease.job.id, { confirmedStopped: false })).toThrow();
    expect(f.gateway.resolveJob("local-owner", lease.job.id, { confirmedStopped: true }).state).toBe("cancelled");
    expect(f.assign(c.identity.connection.id).state).toBe("pending");
  });
  it("服务重启保留连接，将已领取任务标为待核实而不重发", async () => {
    const f = await fixture(), c = f.enroll(), lease = f.started(c.identity.connection.id, c.principal);
    const reopened = new AgentGateway(f.engine, f.collab, f.clock);
    expect(reopened.authenticate(c.claim.clientSecret)).toEqual(c.principal);
    expect(reopened.job(c.principal, lease.job.id).job.state).toBe("unknown");
    expect(() => reopened.claimJob(c.principal, lease.job.id, { requestId: id() })).toThrow();
    expect(f.engine.store.all("run")).toHaveLength(0);
  });
  it("准确旧版修订创建新分支，不继承测试、不自动采纳或伪造原生运行", async () => {
    const f = await fixture(), c = f.enroll();
    const parent = await f.engine.manualVersion(f.task.id, "# v1\n原稿", "local-owner");
    const lease = f.started(c.identity.connection.id, c.principal, parent);
    const latest = await f.engine.manualVersion(f.task.id, "# v2\n并发人工改稿", "local-owner", parent.id);
    f.engine.adopt(f.task.id, latest.id);
    const proposal = f.gateway.submit(c.principal, lease.job.id, result(lease.leaseId));
    expect(f.engine.store.all("version")).toHaveLength(2);
    const saved = await f.gateway.acceptProposal("local-owner", proposal.id);
    expect(saved.parentId).toBe(parent.id); expect(saved.conflict).toBe(true);
    expect(saved.test.status).toBe("not_run"); expect(saved.runId).toBeUndefined();
    expect(saved.summary).toContain("外部 Agent"); expect(saved.summary).not.toContain("平台测试通过");
    expect(f.engine.detail(f.task.id).task.adoptedVersionId).toBe(latest.id);
    expect(await readFile(join(f.root, "artifacts", saved.id, "document.md"), "utf8")).toBe(proposal.content);
    expect(f.engine.store.all("run")).toHaveLength(0);
    expect(f.gateway.readVersion(c.principal, f.task.id, saved.id).hash).toBe(saved.hash);
    expect((await f.gateway.acceptProposal("local-owner", proposal.id)).id).toBe(saved.id);
  });
  it("首次生成并发导入与重试只产生一个文稿版本", async () => {
    const f = await fixture(), c = f.enroll(), lease = f.started(c.identity.connection.id, c.principal);
    const proposal = f.gateway.submit(c.principal, lease.job.id, result(lease.leaseId));
    const saved = await Promise.all([f.gateway.acceptProposal("local-owner", proposal.id), f.gateway.acceptProposal("local-owner", proposal.id)]);
    expect(saved[0].id).toBe(saved[1].id);
    expect((await f.gateway.acceptProposal("local-owner", proposal.id)).id).toBe(saved[0].id);
    expect(f.engine.store.all("version")).toHaveLength(1);
  });
  it("外部连接被撤销后原owner仍可明确保存已有草稿，其他人不能保存", async () => {
    const f = await fixture(), c = f.enroll(), lease = f.started(c.identity.connection.id, c.principal), other = f.auth.registerInvited("外部用户", "another-safe-password");
    const p = f.gateway.submit(c.principal, lease.job.id, result(lease.leaseId));
    f.gateway.revoke("local-owner", c.identity.connection.id);
    expect(() => f.gateway.acceptProposal(other.id, p.id)).toThrow();
    expect((await f.gateway.acceptProposal("local-owner", p.id)).files[0].content).toBe(p.content);
    expect(f.engine.detail(f.task.id).task.adoptedVersionId).toBeUndefined();
  });
  it("基础版本、其他任务版本与被篡改内容均被拒绝", async () => {
    const f = await fixture(), c = f.enroll(), parent = await f.engine.manualVersion(f.task.id, "原稿", "local-owner");
    const base = { connectionId: c.identity.connection.id, taskId: f.task.id, instruction: "修订", requestId: id(), parentVersionId: parent.id, parentHash: parent.hash };
    expect(() => f.gateway.assign("local-owner", { ...base, parentHash: "a".repeat(64) })).toThrow("基础版本");
    expect(() => f.gateway.assign("local-owner", { ...base, parentVersionId: id() })).toThrow("基础版本");
    expect(() => f.gateway.assign("local-owner", { ...base, parentVersionId: undefined, parentHash: undefined })).toThrow("明确选择");
    const lease = f.started(c.identity.connection.id, c.principal, parent);
    f.engine.store.put("version", { ...parent, files: [{ ...parent.files[0], content: "篡改父稿" }] });
    expect(() => f.gateway.submit(c.principal, lease.job.id, result(lease.leaseId))).toThrow("基础版本");
    expect(() => f.gateway.readVersion(c.principal, f.task.id, parent.id)).toThrow("基础版本");
  });
  it("不接受原生命令、代码任务、疑似凭据、超限或不匹配的领取凭据", async () => {
    const f = await fixture(), c = f.enroll();
    const code = f.engine.createTask({ title: "代码任务", goal: "不属于首版", criteria: "拒绝", kind: "code", developer: "codex", reviewer: "hermes" }, f.project.id);
    expect(() => f.gateway.assign("local-owner", { connectionId: c.identity.connection.id, taskId: code.id, instruction: "写代码", requestId: id() })).toThrow("只支持文稿");
    const lease = f.started(c.identity.connection.id, c.principal);
    expect(() => f.gateway.submit(c.principal, lease.job.id, { ...result(lease.leaseId), command: "sh arbitrary" })).toThrow();
    expect(() => f.gateway.submit(c.principal, lease.job.id, result(id()))).toThrow("领取凭据");
    expect(() => f.gateway.submit(c.principal, lease.job.id, result(lease.leaseId, "Authorization: Bearer confidential"))).toThrow("疑似凭据");
    expect(() => f.gateway.submit(c.principal, lease.job.id, result(lease.leaseId, "中".repeat(100000)))).toThrow("超限");
    expect(f.engine.store.all("agent_gateway_proposal")).toHaveLength(0);
  });
  it("异步保存途中失去账号权限会撤回新快照，不发布成果", async () => {
    const f = await fixture(), c = f.enroll(), lease = f.started(c.identity.connection.id, c.principal);
    const p = f.gateway.submit(c.principal, lease.job.id, result(lease.leaseId));
    const original = files.saveSnapshot;
    vi.spyOn(files, "saveSnapshot").mockImplementationOnce(async (...args) => {
      await original(...args);
      const owner = f.engine.store.get<User>("user", "local-owner");
      f.engine.store.put("user", { ...owner, disabledAt: now() });
    });
    await expect(f.gateway.acceptProposal("local-owner", p.id)).rejects.toThrow();
    expect(f.engine.store.all("version")).toHaveLength(0);
    expect(await readdir(join(f.root, "artifacts"))).toEqual([]);
    expect(f.engine.store.get<any>("agent_gateway_proposal", p.id).state).toBe("pending");
  });
});
