import { afterEach, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { Engine } from "../apps/server/src/engine.js";
import { Auth } from "../apps/server/src/auth.js";
import { Collab } from "../apps/server/src/collab.js";
import { AgentGateway } from "../apps/server/src/agent-gateway.js";
import { Store, id } from "../apps/server/src/store.js";
import { backup, restore } from "../scripts/backup.js";
import { AGENT_GATEWAY_SCOPES } from "../packages/contracts/src/agent-gateway.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose(); });
const oauthKinds = ["agent_oauth_client", "agent_oauth_request", "agent_oauth_code", "agent_oauth_access", "agent_oauth_refresh", "agent_oauth_used_refresh"];
async function fixture() {
  const area = await mkdtemp(join(tmpdir(), "tongzhou-gateway-restore-")), root = join(area, "source");
  const engine = new Engine(root, () => { throw Error("恢复测试不调用模型"); }, true), auth = new Auth(engine.store);
  auth.bootstrap(auth.prepareBootstrap()!, "备份所有者", "restore-fixture-password");
  const collab = new Collab(engine, auth), gateway = new AgentGateway(engine, collab);
  const project = collab.createProject("local-owner", { name: "外部协作备份", visibility: "private" });
  const source = collab.createSource(project.id, "local-owner", { name: "固定资料.md", content: "准确保存资料和成果" });
  const prepare = () => gateway.prepare("local-owner", { name: "待迁移客户端", agentLabel: "模拟客户端", projectIds: [project.id], scopes: [...AGENT_GATEWAY_SCOPES] });
  const enrollment = prepare(), secret = randomBytes(32).toString("hex");
  const claimed = gateway.claim({ enrollmentId: enrollment.enrollmentId, token: enrollment.token, clientId: id(), clientSecret: secret, platform: "darwin" });
  const principal = gateway.authenticate(secret);
  const create = () => {
    const task = engine.createTask({ title: "备份文稿", goal: "明确保存草稿", criteria: "恢复后内容一致", kind: "document", developer: "codex", reviewer: "hermes", sourceIds: [source.id] }, project.id);
    const job = gateway.assign("local-owner", { connectionId: claimed.connection.id, taskId: task.id, requestId: id(), instruction: "根据固定资料创建文稿" });
    return { task, job };
  };
  const pending = create(), running = create(), delivered = create(), imported = create();
  gateway.claimJob(principal, running.job.id, { requestId: id() });
  const deliver = (jobId: string) => {
    const lease = gateway.claimJob(principal, jobId, { requestId: id() });
    gateway.progress(principal, jobId, { leaseId: lease.leaseId, requestId: id(), message: "模拟外部进度" });
    return gateway.submit(principal, jobId, { leaseId: lease.leaseId, submissionId: id(), content: `# 固定文稿\n${jobId}`, summary: "合成提案，零模型", reportedChecks: ["外部自报（非平台验证）"] });
  };
  const pendingProposal = deliver(delivered.job.id), savedProposal = deliver(imported.job.id);
  const saved = await gateway.acceptProposal("local-owner", savedProposal.id);
  const pendingEnrollment = prepare();
  for (const kind of oauthKinds) engine.store.put(kind, { id: id(), fixture: true });
  const originalConnections = engine.store.all("agent_gateway_connection"), originalEnrollments = engine.store.all("agent_gateway_enrollment");
  await engine.shutdown();
  cleanup.push(() => rm(area, { recursive: true, force: true }));
  return { area, root, backupRoot: join(area, "backup"), recoveredRoot: join(area, "recovered"), pending, running, delivered, imported, pendingProposal, savedProposal, saved, pendingEnrollment, connectionId: claimed.connection.id, secret, originalConnections, originalEnrollments };
}
async function rewriteDatabase(directory: string, mutate: (db: DatabaseSync) => void) {
  const db = new DatabaseSync(join(directory, "data/workbench.sqlite"));
  try { mutate(db); } finally { db.close(); }
  const manifestPath = join(directory, "manifest.json"), manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.files.find((f: any) => f.path === "data/workbench.sqlite").hash = createHash("sha256").update(await readFile(join(directory, "data/workbench.sqlite"))).digest("hex");
  await writeFile(manifestPath, JSON.stringify(manifest));
}
it("备份副本与恢复都撤销连接和OAuth许可，原数据库保持，草稿仍能人工保存", async () => {
  const f = await fixture();
  await backup(f.root, f.backupRoot);
  expect(JSON.parse(await readFile(join(f.backupRoot, "manifest.json"), "utf8")).version).toBe(15);
  const original = new DatabaseSync(join(f.root, "data/workbench.sqlite"), { readOnly: true });
  const all = (db: DatabaseSync, kind: string) => (db.prepare("SELECT body FROM objects WHERE kind=? ORDER BY rowid").all(kind) as {body: string}[]).map(r => JSON.parse(r.body));
  try {
    expect(all(original, "agent_gateway_connection")).toEqual(f.originalConnections);
    expect(all(original, "agent_gateway_enrollment")).toEqual(f.originalEnrollments);
    for (const kind of oauthKinds) expect(all(original, kind)).toHaveLength(1);
  } finally { original.close(); }
  const copied = new DatabaseSync(join(f.backupRoot, "data/workbench.sqlite"), { readOnly: true });
  try {
    for (const kind of oauthKinds) expect(all(copied, kind)).toHaveLength(0);
    expect(all(copied, "agent_gateway_connection").find(c => c.id === f.connectionId)).toMatchObject({ state: "revoked", credentialHash: "", ownerCredentialHash: "" });
    expect(all(copied, "agent_gateway_enrollment").find(e => e.id === f.pendingEnrollment.enrollmentId)).toMatchObject({ state: "revoked", tokenHash: "" });
  } finally { copied.close(); }
  await restore(f.backupRoot, f.recoveredRoot);
  const engine = new Engine(f.recoveredRoot, () => { throw Error("恢复禁止模型"); }, true), gateway = new AgentGateway(engine, new Collab(engine, new Auth(engine.store)));
  try {
    for (const kind of oauthKinds) expect(engine.store.all(kind)).toHaveLength(0);
    expect(() => gateway.authenticate(f.secret)).toThrow();
    expect(() => gateway.principalForConnection(f.connectionId)).toThrow();
    expect(engine.store.get<any>("agent_gateway_job", f.pending.job.id).state).toBe("cancelled");
    expect(engine.store.get<any>("agent_gateway_job", f.running.job.id).state).toBe("unknown");
    expect(engine.store.get<any>("agent_gateway_job", f.delivered.job.id).state).toBe("submitted");
    expect(engine.store.get<any>("agent_gateway_job", f.imported.job.id).state).toBe("imported");
    expect(engine.store.get<any>("version", f.saved.id)).toEqual(f.saved);
    const saved = await gateway.acceptProposal("local-owner", f.pendingProposal.id);
    expect(saved.files[0].content).toBe(f.pendingProposal.content);
    expect(engine.detail(saved.taskId).task.adoptedVersionId).toBeUndefined();
    expect(engine.store.all("run")).toHaveLength(0);
    expect(() => gateway.claim({ enrollmentId: f.pendingEnrollment.enrollmentId, token: f.pendingEnrollment.token, clientId: id(), clientSecret: randomBytes(32).toString("hex"), platform: "win32" })).toThrow();
  } finally { await engine.shutdown(); }
});
it.each(["owner", "parent", "content", "source", "connection", "version"])("恢复拒绝摘要已重算但外部 %s 引用被篡改的备份", async target => {
  const f = await fixture(); await backup(f.root, f.backupRoot);
  await rewriteDatabase(f.backupRoot, db => {
    const kind = target === "source" ? "agent_gateway_job" : "agent_gateway_proposal";
    const recordId = target === "source" ? f.delivered.job.id : target === "version" ? f.savedProposal.id : f.pendingProposal.id;
    const row = db.prepare("SELECT body FROM objects WHERE kind=? AND id=?").get(kind, recordId) as { body: string };
    const value = JSON.parse(row.body);
    if (target === "owner") value.ownerId = "missing-owner";
    if (target === "parent") { value.parentVersionId = f.saved.id; value.parentHash = f.saved.hash; }
    if (target === "content") value.content = "篡改草稿正文";
    if (target === "source") value.input.sources[0].content = "篡改准确输入";
    if (target === "connection") value.connectionId = id();
    if (target === "version") value.versionId = id();
    db.prepare("UPDATE objects SET body=? WHERE kind=? AND id=?").run(JSON.stringify(value), kind, recordId);
  });
  await expect(restore(f.backupRoot, f.recoveredRoot)).rejects.toThrow("外部 Agent");
});
it("备份前也检查成果引用，损坏提案不产生成功清单", async () => {
  const f = await fixture();
  const store = new Store(join(f.root, "data"));
  try { const p = store.get<any>("agent_gateway_proposal", f.pendingProposal.id); store.put("agent_gateway_proposal", { ...p, jobId: id() }); } finally { store.close(); }
  await expect(backup(f.root, f.backupRoot)).rejects.toThrow("外部 Agent");
  await expect(readFile(join(f.backupRoot, "manifest.json"))).rejects.toMatchObject({ code: "ENOENT" });
});
it("21版迁移不改已有连接记录和运行证明", async () => {
  const area = await mkdtemp(join(tmpdir(), "tongzhou-gateway-schema-")); cleanup.push(() => rm(area, { recursive: true, force: true }));
  let store = new Store(join(area, "data"));
  const connection = { id: "preserved-native", agent: "zcode", ownerId: "local-owner", health: "ready", verificationFingerprint: "a".repeat(64), runtimeIdentity: { retained: true }, configVersion: 7 };
  const evidence = { id: id(), connectionId: connection.id, state: "passed", preserved: true };
  store.put("agent_connection", connection); store.put("runtime_evidence", evidence);
  store.db.exec("PRAGMA user_version=20"); store.close();
  store = new Store(join(area, "data"));
  try {
    expect(store.db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 23 });
    expect(store.get("agent_connection", connection.id)).toEqual(connection);
    expect(store.get("runtime_evidence", evidence.id)).toEqual(evidence);
  } finally { store.close(); }
});

async function authorizationHistoryFixture() {
  const area=await mkdtemp(join(tmpdir(),'tongzhou-authorization-history-')),root=join(area,'source'),backupRoot=join(area,'backup'),recoveredRoot=join(area,'recovered');
  cleanup.push(()=>rm(area,{recursive:true,force:true}));
  const engine=new Engine(root,()=>{throw Error('历史授权测试禁止模型');},true),auth=new Auth(engine.store);auth.bootstrap(auth.prepareBootstrap()!,'历史授权者','history-authorization-password');
  const collab=new Collab(engine,auth),gateway=new AgentGateway(engine,collab),oldProject=collab.createProject('local-owner',{name:'已移除原项目',visibility:'private'}),nextProject=collab.createProject('local-owner',{name:'当前授权项目',visibility:'private'});
  const ticket=gateway.prepare('local-owner',{name:'保留原客户端',agentLabel:'合成客户端',projectIds:[oldProject.id],scopes:[...AGENT_GATEWAY_SCOPES]}),secret=randomBytes(32).toString('hex'),c=gateway.claim({enrollmentId:ticket.enrollmentId,token:ticket.token,clientId:id(),clientSecret:secret,platform:'darwin'}).connection,p=gateway.authenticate(secret);
  const assign=(projectId:string)=>{const task=engine.createTask({title:'历史文稿',kind:'document',goal:'保留旧成果',criteria:'不调用模型',developer:'codex',reviewer:'hermes'},projectId);return gateway.assign('local-owner',{connectionId:c.id,taskId:task.id,instruction:'明确原版任务',requestId:id()});};
  const importedJob=assign(oldProject.id),claim=gateway.claimJob(p,importedJob.id,{requestId:id()}),proposal=gateway.submit(p,importedJob.id,{leaseId:claim.leaseId,submissionId:id(),content:'原授权版本成果',summary:'合成无模型'}),version=await gateway.acceptProposal('local-owner',proposal.id),oldPending=assign(oldProject.id);
  gateway.authorizeConnection('local-owner',c.id,{projectIds:[nextProject.id],scopes:[...AGENT_GATEWAY_SCOPES],expectedRevision:0,expectedPendingJobIds:[oldPending.id],requestId:id()});
  const nextPending=assign(nextProject.id);
  gateway.authorizeConnection('local-owner',c.id,{projectIds:[nextProject.id],scopes:['project.read'],expectedRevision:1,expectedPendingJobIds:[nextPending.id],requestId:id()});
  const noOp={projectIds:[nextProject.id],scopes:['project.read'],expectedRevision:2,expectedPendingJobIds:[],requestId:id()};gateway.authorizeConnection('local-owner',c.id,noOp);
  const history=engine.store.all('agent_gateway_authorization'),enrollment=engine.store.get<any>('agent_gateway_enrollment',ticket.enrollmentId);
  await engine.shutdown();return {root,backupRoot,recoveredRoot,connectionId:c.id,oldProject,nextProject,oldPending,nextPending,importedJob,version,history,enrollment,noOp};
}
it('授权移除项目后已取消/已保存历史仍按当时grant备份，恢复保留链而不恢复许可',async()=>{
  const f=await authorizationHistoryFixture();await backup(f.root,f.backupRoot);await restore(f.backupRoot,f.recoveredRoot);
  const engine=new Engine(f.recoveredRoot,()=>{throw Error('禁止模型');},true),gateway=new AgentGateway(engine,new Collab(engine,new Auth(engine.store)));
  try{
    expect(engine.store.all('agent_gateway_authorization')).toEqual(f.history);
    expect(engine.store.get<any>('agent_gateway_enrollment',f.enrollment.id).projectIds).toEqual([f.oldProject.id]);
    expect(engine.store.get<any>('agent_gateway_connection',f.connectionId)).toMatchObject({state:'revoked',authorizationRevision:2,projectIds:[f.nextProject.id],scopes:['project.read']});
    expect(engine.store.get<any>('agent_gateway_job',f.oldPending.id)).toMatchObject({state:'cancelled',authorizationRevision:0});
    expect(engine.store.get<any>('agent_gateway_job',f.nextPending.id)).toMatchObject({state:'cancelled',authorizationRevision:1});
    expect(engine.store.get<any>('agent_gateway_job',f.importedJob.id)).toMatchObject({state:'imported',authorizationRevision:0});
    expect(engine.store.get('version',f.version.id)).toEqual(f.version);
    expect(()=>gateway.authorizeConnection('local-owner',f.connectionId,f.noOp)).toThrow();expect(engine.store.all('run')).toHaveLength(0);
  }finally{await engine.shutdown();}
});
it.each(['chain-gap','before-grant','duplicate-revision','job-revision','unknown-kind'])('备份摘要重算也拒绝授权历史%s',async target=>{
  const f=await authorizationHistoryFixture();await backup(f.root,f.backupRoot);
  await rewriteDatabase(f.backupRoot,db=>{
    const row=db.prepare("SELECT id,body FROM objects WHERE kind='agent_gateway_authorization' AND json_extract(body,'$.changed')=1 AND json_extract(body,'$.appliedRevision')=1").get() as {id:string;body:string},value=JSON.parse(row.body);
    if(target==='chain-gap')db.prepare('DELETE FROM objects WHERE id=?').run(row.id);
    if(target==='before-grant'){value.before.scopes=['project.read'];db.prepare('UPDATE objects SET body=? WHERE id=?').run(JSON.stringify(value),row.id);}
    if(target==='duplicate-revision'){
      value.requestId=id();value.input.requestId=value.requestId;value.id=`agent-gateway-authorization-${createHash('sha256').update(JSON.stringify([value.ownerId,value.requestId])).digest('hex')}`;
      value.requestHash=createHash('sha256').update(JSON.stringify({connectionId:value.connectionId,...value.input})).digest('hex');
      db.prepare('INSERT INTO objects(kind,id,body) VALUES(?,?,?)').run('agent_gateway_authorization',value.id,JSON.stringify(value));
    }
    if(target==='job-revision'){const job=JSON.parse((db.prepare('SELECT body FROM objects WHERE id=?').get(f.importedJob.id) as {body:string}).body);job.authorizationRevision=1;db.prepare('UPDATE objects SET body=? WHERE id=?').run(JSON.stringify(job),job.id);}
    if(target==='unknown-kind'){const value={id:id(),ownerId:'local-owner'};db.prepare('INSERT INTO objects(kind,id,body) VALUES(?,?,?)').run('agent_gateway_unrecognized_authorization',value.id,JSON.stringify(value));}
  });
  await expect(restore(f.backupRoot,f.recoveredRoot)).rejects.toThrow('外部 Agent');
});
