import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { ConversationEntry, RunEvent } from "../../../packages/contracts/src/index.js";
export const id = () => randomUUID();
export const now = () => new Date().toISOString();
export class Store {
  db: DatabaseSync;
  private transactionDepth = 0;
  constructor(public root: string) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(root, "workbench.sqlite"));
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS objects(kind TEXT NOT NULL,id TEXT PRIMARY KEY,body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT,run_id TEXT NOT NULL,kind TEXT NOT NULL,text TEXT NOT NULL,at TEXT NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS request_ids ON objects(json_extract(body,'$.requestId')) WHERE kind='run';
    `);
    const version = (
      this.db.prepare("PRAGMA user_version").get() as { user_version: number }
    ).user_version;
    if (version > 23) throw Error("数据版本高于当前程序，已拒绝启动");
    if (version < 3) {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const update = this.db.prepare(
          "UPDATE objects SET body=? WHERE kind=? AND id=?",
        );
        for (const kind of ["project", "task", "run"]) {
          const records = this.db
            .prepare("SELECT id,body FROM objects WHERE kind=?")
            .all(kind) as { id: string; body: string }[];
          for (const record of records) {
            const value = JSON.parse(record.body);
            if (kind === "project") value.visibility ??= "private";
            if (kind === "task") {
              value.kind ??= "code";
              value.sourceIds ??= [];
              value.messageIds ??= [];
              if (value.adoptedVersionId)
                value.adoptedById ??= value.ownerId ?? "local-owner";
            }
            if (kind === "run") {
              value.requestedById ??= "local-owner";
              value.confirmedById ??= "local-owner";
            }
            update.run(JSON.stringify(value), kind, record.id);
          }
        }
        this.db.exec("PRAGMA user_version=3");
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }
    if (version < 4)
      this.transaction(() => {
        const projects = this.all<any>("project");
        const memberships = this.all<any>("membership");
        for (const c of this.all<any>("agent_connection"))
          this.put("agent_connection", {
            ...c,
            name: `我的 Mac ${c.agent === "codex" ? "Codex" : "Hermes"}`,
            deviceId: "local-mac",
            state: "enabled",
            configVersion: 1,
            health: "unchecked",
            models: [],
            projectIds: projects
              .filter(
                (p) =>
                  p.ownerId === c.ownerId ||
                  memberships.some(
                    (m) => m.projectId === p.id && m.userId === c.ownerId,
                  ),
              )
              .map((p) => p.id),
          });
        for (const t of this.all<any>("task"))
          this.put("task", {
            ...t,
            developerConnectionId: `agent-connection-${t.developer}`,
            reviewerConnectionId: `agent-connection-${t.reviewer}`,
          });
        for (const r of this.all<any>("run"))
          this.put("run", {
            ...r,
            connectionId: `agent-connection-${r.agent}`,
          });
        for (const r of this.all<any>("execution_request"))
          if (r.state === "pending")
            this.put("execution_request", {
              ...r,
              state: "expired",
              closeReason: "连接升级，请重新预览",
            });
        this.db.exec("PRAGMA user_version=4");
      });
    if (version < 5)
      this.transaction(() => {
        for (const request of this.all<any>("execution_request"))
          if (request.state === "pending")
            this.put("execution_request", {
              ...request,
              state: "expired",
              closeReason: "工程上下文升级，请重新预览",
            });
        for (const task of this.all<any>("task"))
          this.put("task", {
            ...task,
            contextVersionId: task.contextVersionId,
          });
        this.db.exec("PRAGMA user_version=5");
      });
    if (version < 6)
      this.transaction(() => {
        const staleConnectionIds = new Set<string>();
        for (const connection of this.all<any>("agent_connection"))
          if (
            connection.agent === "codex" &&
            connection.info &&
            connection.info.inheritedInstructionSnapshots === undefined
          ) {
            staleConnectionIds.add(connection.id);
            this.put("agent_connection", {
              ...connection,
              health: "unchecked",
              checkedAt: undefined,
              configVersion: (connection.configVersion ?? 1) + 1,
            });
          }
        for (const binding of this.all<any>("session_binding"))
          if (staleConnectionIds.has(binding.connectionId))
            this.put("session_binding", {
              ...binding,
              status: "needs_recheck",
              failureReason: "继承说明文件校验升级，请重新检查连接",
              updatedAt: now(),
            });
        for (const request of this.all<any>("execution_request"))
          if (
            request.state === "pending" &&
            staleConnectionIds.has(request.connectionId)
          )
            this.put("execution_request", {
              ...request,
              state: "expired",
              closeReason: "继承说明文件校验升级，请重新预览",
            });
        this.db.exec("PRAGMA user_version=6");
      });
    if (version < 7)
      this.transaction(() => {
        this.db.exec(`CREATE TABLE IF NOT EXISTS conversation_entries(
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          id TEXT NOT NULL UNIQUE,
          project_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          object_id TEXT NOT NULL,
          created_at TEXT NOT NULL,
          UNIQUE(project_id, kind, object_id)
        );
        CREATE INDEX IF NOT EXISTS conversation_project_seq
          ON conversation_entries(project_id, seq);`);
        const messages = this.all<any>("message").map((m) => ({
          projectId: m.projectId, kind: "message" as const,
          objectId: m.id, createdAt: m.createdAt ?? "1970-01-01T00:00:00.000Z",
        }));
        const tasks = this.all<any>("task")
          .filter((t) => !t.comparisonId)
          .map((t) => ({ projectId: t.projectId,
            kind: t.kind === "discussion" ? "question" as const : "task" as const,
            objectId: t.id, createdAt: t.createdAt ?? "1970-01-01T00:00:00.000Z" }));
        for (const item of [...messages, ...tasks].sort((a, b) =>
          a.createdAt.localeCompare(b.createdAt) || a.objectId.localeCompare(b.objectId)))
          this.timelineAdd(item);
        this.db.exec("PRAGMA user_version=7");
      });
    if (version < 8)
      this.transaction(() => {
        for (const connection of this.all<any>("agent_connection"))
          this.put("agent_connection", {
            ...connection,
            productId: connection.agent,
            executionKind: "native-agent",
            health: "unchecked",
            checkedAt: undefined,
            capabilityReport: {
              installation: "unknown", authentication: "unknown",
              modelCatalog: "unknown", controlledTools: "unknown",
              start: "unknown", events: "unknown", stop: "unknown",
              reconcile: "unknown",
            },
          });
        for (const request of this.all<any>("execution_request"))
          if (request.state === "pending")
            this.put("execution_request", {
              ...request, state: "expired",
              closeReason: "Agent 适配器升级，请重新检查并预览",
            });
        for (const binding of this.all<any>("session_binding"))
          this.put("session_binding", {
            ...binding, status: "needs_recheck",
            failureReason: "Agent 适配器升级，请重新检查会话",
            updatedAt: now(),
          });
        this.db.exec("PRAGMA user_version=8");
      });
    if (version < 9)
      this.transaction(() => {
        for (const c of this.all<any>("agent_connection"))
          this.put("agent_connection", { ...c, releaseState: c.agent === "qoder-cn" ? "verification_only" : "ready" });
        this.db.exec("PRAGMA user_version=9");
      });
    if (version < 10)
      this.transaction(() => {
        for (const suite of this.all<any>("qoder_acceptance")) {
          for (const [step, raw] of Object.entries(suite.steps)) {
            const ref = raw as any;
            const request = this.get<any>("execution_request", ref.requestId);
            const attemptId = id();
            this.put("qoder_attempt", { id: attemptId, suiteId: suite.id, step,
              taskId: ref.taskId, requestId: ref.requestId, clientRequestId: ref.clientRequestId,
              createdAt: request.createdAt ?? suite.createdAt });
            ref.attemptId = attemptId;
          }
          this.put("qoder_acceptance", suite);
        }
        this.db.exec("PRAGMA user_version=10");
      });
    if (version < 11) this.transaction(() => {
      // New authorization code invalidates the source-bound Qoder proof, not its
      // historical acceptance records. Never label the new build as real-tested.
      const changed = new Set<string>();
      for (const c of this.all<any>("agent_connection").filter(c=>c.agent==="qoder-cn")) {
        changed.add(c.id);
        this.put("agent_connection", {...c, health:"unchecked", releaseState:"verification_only",realTaskVerified:false,
          configVersion:(c.configVersion??1)+1, checkedAt:undefined});
      }
      for (const r of this.all<any>("execution_request").filter(r=>r.state==="pending" && changed.has(r.connectionId)))
        this.put("execution_request", {...r,state:"expired",closeReason:"持续授权与文件策略升级；旧 Qoder 真实记录保留，需核对新配置后重新预览"});
      for (const report of this.all<any>("product_inspection").filter(r=>r.id==="qoder-cn"))
        this.put("product_inspection", {...report,executable:false,realTaskVerified:false,nextStep:"持续授权代码已升级，重新检查后按新指纹验收；旧四步验收保留在历史中"});
      // New immutable records are separate kinds. Never rewrite historical inputs or artifacts.
      for (const q of this.all<any>("pending_question").filter(q=>q.state==="pending")) this.put("pending_question",{...q,state:"expired"});
      this.db.exec("PRAGMA user_version=11");
    });
    if (version < 12) this.transaction(() => { this.db.exec("PRAGMA user_version=12"); });
    if (version < 13) this.transaction(() => {
      // Browser tools change the process boundary. Keep history but require a new
      // source-bound check for affected Qoder connections; never transfer proof.
      const affected=new Set<string>();
      for(const c of this.all<any>("agent_connection").filter(c=>c.agent==="qoder-cn")) {
        affected.add(c.id);this.put("agent_connection",{...c,health:"unchecked",releaseState:"verification_only",realTaskVerified:false,checkedAt:undefined,configVersion:(c.configVersion??1)+1});
      }
      for(const r of this.all<any>("execution_request").filter(r=>r.state==="pending"&&affected.has(r.connectionId)))
        this.put("execution_request",{...r,state:"expired",closeReason:"浏览器工具与受控执行源码升级，Qoder 需重新核验；历史成果不变"});
      for(const report of this.all<any>("product_inspection").filter(r=>r.id==="qoder-cn"))
        this.put("product_inspection",{...report,executable:false,realTaskVerified:false,nextStep:"项目推进与执行边界代码已更新；旧验收保留，重新检查并按当前指纹验收后开放"});
      this.db.exec("PRAGMA user_version=13");
    });
    if (version < 14) this.transaction(() => {
      // AI-work posting is opt-in for members. No historical objects are relabelled.
      for (const c of this.all<any>("agent_connection").filter(c => c.agent === "qoder-cn")) {
        this.put("agent_connection", {...c,health:"unchecked",releaseState:"verification_only",realTaskVerified:false,checkedAt:undefined,configVersion:(c.configVersion??1)+1});
        for (const r of this.all<any>("execution_request").filter(r => r.connectionId === c.id && r.state === "pending"))
          this.put("execution_request", {...r,state:"expired",closeReason:"AI 工作授权策略升级，需按当前指纹重新检查；历史成果保留"});
      }
      for (const report of this.all<any>("product_inspection").filter(r => r.id === "qoder-cn"))
        this.put("product_inspection", {...report, executable:false, realTaskVerified:false, nextStep:"AI 工作授权策略已升级；请按当前指纹重新检查与验收，旧成果保留"});
      this.db.exec("PRAGMA user_version=14");
    });
    if (version < 15) this.transaction(() => {
      this.db.prepare("DELETE FROM objects WHERE kind='browser_environment'").run();
      const requests = new Set(this.all<any>("browser_verification")
        .filter(b => b.state === "prepared").map(b => b.requestId));
      const connections = new Set<string>();
      for (const c of this.all<any>("agent_connection").filter(c => c.agent === "qoder-cn")) {
        connections.add(c.id);
        this.put("agent_connection", { ...c, health: "unchecked", releaseState: "verification_only",
          realTaskVerified: false, checkedAt: undefined, configVersion: (c.configVersion ?? 1) + 1 });
      }
      for (const r of this.all<any>("execution_request"))
        if (r.state === "pending" && (requests.has(r.id) || connections.has(r.connectionId)))
          this.put("execution_request", { ...r, state: "expired", closeReason: "隔离执行与停止策略升级，请重新检查并预览；历史成果不变" });
      for (const p of this.all<any>("product_inspection").filter(p => p.id === "qoder-cn"))
        this.put("product_inspection", { ...p, executable: false, realTaskVerified: false,
          nextStep: "执行与停止策略已升级，请重新检查当前指纹；历史验收不改写" });
      this.db.exec("PRAGMA user_version=15");
    });
    if (version < 16) this.transaction(() => {
      // Additive device identity records. Do not invalidate unrelated Agent checks.
      this.db.exec("CREATE INDEX IF NOT EXISTS devices_by_owner ON objects(json_extract(body,'$.ownerId')) WHERE kind='execution_device'");
      this.db.exec("PRAGMA user_version=16");
    });
    if (version < 17) this.transaction(() => {
      // Project lifecycle and account-local categories are additive records.
      // Do not rewrite historical projects, artifacts, or Agent checks.
      this.db.exec("CREATE INDEX IF NOT EXISTS project_management_project ON objects(json_extract(body,'$.projectId')) WHERE kind='project_management'");
      this.db.exec("PRAGMA user_version=17");
    });
    if (version < 18) this.transaction(() => {
      // Personal reminder preferences only; do not revoke Agent evidence.
      this.db.exec("CREATE INDEX IF NOT EXISTS pending_dismissal_owner ON objects(json_extract(body,'$.ownerId')) WHERE kind='pending_dismissal'");
      this.db.exec("PRAGMA user_version=18");
    });
    if (version < 19) this.transaction(() => {
      // Older programs must not ignore runtime selections or candidate-only authorization.
      this.db.exec("CREATE INDEX IF NOT EXISTS runtime_release_connection ON objects(json_extract(body,'$.connectionId')) WHERE kind='runtime_release'");
      this.db.exec("PRAGMA user_version=19");
    });
    if (version < 20) this.transaction(() => {
      // Social identities and receipts are independent of projects and Agent grants.
      this.db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS social_profile_user ON objects(json_extract(body,'$.userId')) WHERE kind='social_profile';
        CREATE UNIQUE INDEX IF NOT EXISTS social_profile_number ON objects(json_extract(body,'$.tongzhouId')) WHERE kind='social_profile';
        CREATE UNIQUE INDEX IF NOT EXISTS social_direct_pair ON objects(json_extract(body,'$.userIds')) WHERE kind='social_conversation' AND json_extract(body,'$.kind')='direct';
        CREATE UNIQUE INDEX IF NOT EXISTS social_message_client ON objects(json_extract(body,'$.conversationId'),json_extract(body,'$.authorId'),json_extract(body,'$.clientId')) WHERE kind='social_message';
        CREATE UNIQUE INDEX IF NOT EXISTS social_message_sequence ON objects(json_extract(body,'$.conversationId'),json_extract(body,'$.seq')) WHERE kind='social_message';
        CREATE UNIQUE INDEX IF NOT EXISTS social_active_member ON objects(json_extract(body,'$.conversationId'),json_extract(body,'$.userId')) WHERE kind='social_membership' AND json_extract(body,'$.leftAt') IS NULL;
        CREATE INDEX IF NOT EXISTS social_attachment_message ON objects(json_extract(body,'$.messageId')) WHERE kind='social_attachment';
        PRAGMA user_version=20;
      `);
    });
    if (version < 21) this.transaction(() => {
      // External collaboration credentials must not be restored by older code
      // that cannot revoke them. Existing native connections and proofs remain intact.
      this.db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS agent_gateway_client ON objects(json_extract(body,'$.clientId')) WHERE kind='agent_gateway_connection';
        CREATE UNIQUE INDEX IF NOT EXISTS agent_gateway_assignment ON objects(json_extract(body,'$.ownerId'),json_extract(body,'$.requestId')) WHERE kind='agent_gateway_job';
        CREATE UNIQUE INDEX IF NOT EXISTS agent_gateway_proposal_job ON objects(json_extract(body,'$.jobId')) WHERE kind='agent_gateway_proposal';
        CREATE UNIQUE INDEX IF NOT EXISTS agent_gateway_progress_request ON objects(json_extract(body,'$.jobId'),json_extract(body,'$.requestId')) WHERE kind='agent_gateway_progress';
        PRAGMA user_version=21;
      `);
    });
    if (version < 22) this.transaction(() => {
      // Additive collaboration records. No native connection or historical
      // proof is rewritten merely because a page or draft is added.
      this.db.exec(`
        CREATE INDEX IF NOT EXISTS execution_delegation_project ON objects(json_extract(body,'$.projectId')) WHERE kind='execution_delegation';
        CREATE INDEX IF NOT EXISTS shared_draft_task ON objects(json_extract(body,'$.taskId')) WHERE kind='shared_draft_checkpoint';
        PRAGMA user_version=22;
      `);
    });
    // Task-scoped gateway grants must never be interpreted by the older
    // project-browsing gateway. Old records stay unchanged; old programs refuse.
    if (version < 23) this.transaction(() => this.db.exec("PRAGMA user_version=23"));
    // This performance index was added while C42 was still a candidate. Also
    // install it on candidate databases already opened at schema 22.
    this.db.exec(`CREATE INDEX IF NOT EXISTS shared_draft_update_task ON objects(json_extract(body,'$.taskId'),json_extract(body,'$.revision')) WHERE kind='shared_draft_update'`);
  }
  timelineAdd(input: { projectId: string; kind: ConversationEntry["kind"]; objectId: string; createdAt: string }): ConversationEntry {
    const entryId = id();
    this.db.prepare(`INSERT OR IGNORE INTO conversation_entries
      (id,project_id,kind,object_id,created_at) VALUES(?,?,?,?,?)`)
      .run(entryId, input.projectId, input.kind, input.objectId, input.createdAt);
    const row = this.db.prepare(`SELECT seq,id,project_id AS projectId,kind,
      object_id AS objectId,created_at AS createdAt FROM conversation_entries
      WHERE project_id=? AND kind=? AND object_id=?`)
      .get(input.projectId, input.kind, input.objectId);
    return row as unknown as ConversationEntry;
  }
  timelineEntry(entryId: string): ConversationEntry | undefined {
    return this.db.prepare(`SELECT seq,id,project_id AS projectId,kind,
      object_id AS objectId,created_at AS createdAt FROM conversation_entries
      WHERE id=?`).get(entryId) as ConversationEntry | undefined;
  }
  timeline(projectId: string, before?: number, limit = 50): ConversationEntry[] {
    const rows = this.db.prepare(`SELECT seq,id,project_id AS projectId,kind,
      object_id AS objectId,created_at AS createdAt FROM conversation_entries
      WHERE project_id=? AND seq<? ORDER BY seq DESC LIMIT ?`)
      .all(projectId, before ?? Number.MAX_SAFE_INTEGER, limit) as unknown as ConversationEntry[];
    return rows.reverse();
  }
  put<T extends { id: string }>(kind: string, value: T): T {
    const result = this.db
      .prepare(
        "INSERT INTO objects(kind,id,body) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body WHERE objects.kind=excluded.kind",
      )
      .run(kind, value.id, JSON.stringify(value));
    if (!result.changes) throw Error("记录标识与其他类型冲突，拒绝覆盖");
    return value;
  }
  get<T>(kind: string, key: string): T {
    const row = this.db
      .prepare("SELECT body FROM objects WHERE kind=? AND id=?")
      .get(kind, key) as { body: string } | undefined;
    if (!row) throw Object.assign(Error("记录不存在"), { statusCode: 404 });
    return JSON.parse(row.body);
  }
  delete(kind: string, key: string) {
    this.db.prepare("DELETE FROM objects WHERE kind=? AND id=?").run(kind, key);
  }
  transaction<T>(action: () => T): T {
    const depth=this.transactionDepth++, savepoint=`store_transaction_${depth}`;
    try { this.db.exec(depth===0?"BEGIN IMMEDIATE":`SAVEPOINT ${savepoint}`); }
    catch(error) {this.transactionDepth--;throw error;}
    try {
      const result = action();
      this.db.exec(depth===0?"COMMIT":`RELEASE SAVEPOINT ${savepoint}`);
      return result;
    } catch (error) {
      this.db.exec(depth===0?"ROLLBACK":`ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}`);
      throw error;
    } finally {this.transactionDepth--;}
  }
  all<T>(kind: string): T[] {
    return (
      this.db
        .prepare("SELECT body FROM objects WHERE kind=? ORDER BY rowid")
        .all(kind) as { body: string }[]
    ).map((x) => JSON.parse(x.body));
  }
  event(runId: string, kind: string, text: string): RunEvent {
    const at = now();
    const result = this.db
      .prepare("INSERT INTO events(run_id,kind,text,at) VALUES(?,?,?,?)")
      .run(runId, kind, text, at);
    return { seq: Number(result.lastInsertRowid), runId, kind, text, at };
  }
  events(after = 0): RunEvent[] {
    return this.db
      .prepare(
        "SELECT seq,run_id AS runId,kind,text,at FROM events WHERE seq>? ORDER BY seq LIMIT 5000",
      )
      .all(after) as unknown as RunEvent[];
  }
  eventsForRuns(runIds: string[]): RunEvent[] {
    if (!runIds.length) return [];
    return this.db
      .prepare(
        `SELECT seq,run_id AS runId,kind,text,at FROM events WHERE run_id IN (${runIds.map(() => "?").join(",")}) ORDER BY seq`,
      )
      .all(...runIds) as unknown as RunEvent[];
  }
  close() {
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    this.db.close();
  }
}
