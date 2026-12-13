import {
  mkdir,
  lstat,
  readdir,
  readFile,
  copyFile,
  writeFile,
  open,
  realpath,
} from "node:fs/promises";
import {
  resolve,
  join,
  dirname,
  relative,
  isAbsolute,
} from "node:path";
import { constants, type Stats } from "node:fs";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { projectLibrarySchema, projectManagementSchema } from "../packages/contracts/src/project-library.js";
import { pendingDismissalSchema } from "../packages/contracts/src/pending-inbox.js";
import {runtimeReleaseSchema,runtimeEvidenceSchema,runtimeReferenceSchema,runtimeIdentitySchema} from '../packages/contracts/src/plugins.js';
import {upstreamCacheSchema} from '../packages/contracts/src/upstream-updates.js';
import {runtimeAcceptanceSchema,CANDIDATE_DOCUMENT_GOAL,CANDIDATE_DOCUMENT_CRITERIA} from '../apps/server/src/runtime-acceptance.js';
import {OFFICIAL_UPSTREAM_SOURCES,isOfficialObservationLink} from '../apps/worker/src/upstream-updates.js';
import {fileHash} from '../apps/server/src/files.js';
import { socialAttachmentRecordSchema, SOCIAL_FILE_LIMITS } from '../packages/contracts/src/social-files.js';
import { ensureDevicePrivateDirectory } from '../apps/worker/src/device-private-storage.js';
import { AGENT_GATEWAY_SCOPES } from '../packages/contracts/src/agent-gateway.js';
import {validateSharedDraftArchive} from '../apps/server/src/shared-drafts-archive.js';
import { validateWorkRelations } from '../apps/server/src/work-relations.js';
import { validateContinuationArchive } from '../apps/server/src/continuity.js';
import {assertMacSourceQuiescencePermit,type MacSourceQuiescencePermit} from './distribution/mac-process-quiescence.mjs';
import type {StableServiceLease} from './stable-service-lease.mjs';
const digest = (data: Buffer) =>
  createHash("sha256").update(data).digest("hex");
const updatesQueuePath='data/upstream-updates.json';
const oauthKinds = ['agent_oauth_client', 'agent_oauth_request', 'agent_oauth_code', 'agent_oauth_access', 'agent_oauth_refresh', 'agent_oauth_used_refresh'];
async function validateUpdatesQueue(path:string){
  const stat=await lstat(path);
  if(!stat.isFile()||stat.isSymbolicLink()||stat.size>5*1024*1024)throw Error('功能评估队列类型或大小不符合要求');
  const bytes=await readFile(path);
  if(bytes.length>5*1024*1024)throw Error('功能评估队列超出大小限制');
  let raw:unknown;try{raw=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}catch{throw Error('功能评估队列格式不符合要求');}
  const parsed=upstreamCacheSchema.safeParse(raw);
  if(!parsed.success)throw Error('功能评估队列格式不符合要求');
  const cache=parsed.data;
  if(cache.observations.length!==OFFICIAL_UPSTREAM_SOURCES.length||
    new Set(cache.observations.map(item=>item.id)).size!==OFFICIAL_UPSTREAM_SOURCES.length||
    cache.observations.some(item=>{
      const official=OFFICIAL_UPSTREAM_SOURCES.find(source=>source.id===item.id);
      return !official||item.name!==official.name||item.officialUrl!==official.officialUrl||item.adaptation!==official.adaptation||
        (item.release&&!isOfficialObservationLink(item.id,item.release.url));
    })||cache.features.some(feature=>!isOfficialObservationLink(feature.source.upstreamId,feature.source.url)))
    throw Error('功能评估队列来源不属于固定官方目录');
}
async function fresh(path: string) {
  path = resolve(path);
  try {
    // lstat also rejects an already existing broken link without following it.
    await lstat(path);
    throw Error("目标必须是不存在的新目录，禁止覆盖");
  } catch (e: any) {
    if (e.code !== "ENOENT") throw e;
  }
  // Remember each new directory and its first existing parent. A successfully
  // synced archive is not durable if its own entry can still vanish from that
  // parent after a crash. Do not sync unrelated ancestors up to the disk root.
  const created = [path];
  let parent = dirname(path);
  for (;;) {
    try {
      const stat = await lstat(parent);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error("备份或恢复的父目录必须是普通目录");
      break;
    } catch (e: any) {
      if (e.code !== "ENOENT") throw e;
      created.push(parent);
      parent = dirname(parent);
    }
  }
  // POSIX mode bits do not establish NTFS privacy. Create only this new target
  // through the existing native ACL entry; existing directories are not repaired.
  if (process.platform === "win32") ensureDevicePrivateDirectory(path);
  else for (const directory of [...created].reverse()) await mkdir(directory, { mode: 0o700 });
  return [...created, parent];
}
/** Complete a copy before a caller may publish a phase or version pointer.
 * Windows keeps file sync; POSIX also syncs the bounded new directory chain. */
async function persistCopiedFiles(root: string, files: Iterable<string>, newDirectories: string[]) {
  const directories = new Set<string>(newDirectories);
  for (const path of files) {
    const file = await open(join(root, path), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try { await file.sync(); } finally { await file.close(); }
    for (let at = dirname(join(root, path));; at = dirname(at)) {
      directories.add(at); if (at === root) break;
    }
  }
  if (process.platform !== "win32") for (const directory of [...directories].sort((a,b)=>b.length-a.length)) {
    const file = await open(directory, constants.O_RDONLY);
    try { await file.sync(); } finally { await file.close(); }
  }
}
async function offline(root: string) {
  try {
    await lstat(join(root, "server.lock"));
    throw Error("请先停止服务，再备份或恢复");
  } catch (e: any) {
    if (e.code !== "ENOENT") throw e;
  }
  await databaseClosed(root);
}
async function databaseClosed(root:string) {
  // A closed SQLite database can legitimately leave a non-empty shared-memory
  // file behind. Only the WAL can contain committed data that is not yet in the
  // main database, so a non-empty WAL is the unsafe state we must reject.
  try {
    const wal = await lstat(join(root, "data/workbench.sqlite-wal"));
    if (!wal.isFile() || wal.isSymbolicLink() || wal.nlink !== 1 || wal.size > 0)
      throw Error("数据库未干净关闭；请正常启动并停止服务后再备份");
  } catch (e: any) {
    if (e.code !== "ENOENT") throw e;
  }
}
async function paths(root: string) {
  const files: string[] = [];
  async function walk(dir: string, prefix: string) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) throw Error("备份不接受符号链接");
      const key = prefix + entry.name;
      if (entry.isDirectory()) await walk(join(dir, entry.name), key + "/");
      else if (
        key !== "data/workbench.sqlite-wal" &&
        key !== "data/workbench.sqlite-shm"
      )
        files.push(key);
    }
  }
  await walk(join(root, "data"), "data/");
  try {
    await walk(join(root, "artifacts"), "artifacts/");
  } catch (e: any) {
    if (e.code !== "ENOENT") throw e;
  }
  try {
    await walk(join(root, "exports"), "exports/");
  } catch (e: any) {
    if (e.code !== "ENOENT") throw e;
  }
  try {
    await walk(join(root, "imports"), "imports/");
  } catch (e: any) {
    if (e.code !== "ENOENT") throw e;
  }
  for (const folder of ["handoffs", "browser-evidence"]) {
    try { await walk(join(root, folder), `${folder}/`); }
    catch(e:any) { if(e.code!=="ENOENT")throw e; }
  }
  const database = new DatabaseSync(join(root, "data/workbench.sqlite"), { readOnly: true });
  try {
    const records = database.prepare("SELECT body FROM objects WHERE kind='social_attachment'").all() as { body: string }[];
    for (const row of records) {
      const attachment = socialAttachmentRecordSchema.parse(JSON.parse(row.body));
      if (attachment.state !== "bound") continue;
      for (const component of ["social-attachments", `social-attachments/${attachment.id}`]) {
        const st = await lstat(join(root, component)); if (!st.isDirectory() || st.isSymbolicLink()) throw Error("社交附件目录不安全");
      }
      for (const [file, size, hash] of [["original", attachment.size, attachment.hash], ...(attachment.previewHash ? [["preview", attachment.previewSize!, attachment.previewHash]] : [])] as [string, number, string][]) {
        const key = `social-attachments/${attachment.id}/${file}`, path = join(root, key), st = await lstat(path);
        if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || st.size !== size || digest(await readFile(path)) !== hash) throw Error("社交附件与数据库引用不一致");
        files.push(key);
      }
    }
  } finally { database.close(); }
  return files;
}
const importedRelative = (path: string) =>
  path.length > 0 && path.length <= 400 &&
  path.split("/").every((part) => part && part !== "." && part !== ".." &&
    !part.startsWith(".") && !/[\x00-\x1f\x7f\\]/.test(part));
const allowed = (path: string) =>
  /^social-attachments\/[0-9a-f-]{36}\/(?:original|preview)$/.test(path) ||
  /^exports\/(?:todo|document)-[A-Za-z0-9-]+\/delivery\/(?:evidence\.json|evidence\/[0-9a-f-]{36}\.png)$/.test(path) ||
  /^handoffs\/[0-9a-f-]{36}\/task\.md$/.test(path) ||
  /^browser-evidence\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.png$/.test(path) ||
  path === "data/workbench.sqlite" ||
  path === updatesQueuePath ||
  /^artifacts\/[0-9a-f-]{36}\/(?:document\.md|README\.md|package\.json|(?:src|tests)\/[a-zA-Z0-9_./-]+\.(?:js|mjs|json|md))$/.test(
    path,
  ) ||
  /^exports\/(?:todo|document)-[A-Za-z0-9-]+\/(?:delivery\/summary\.md|document\.md|README\.md|package\.json|(?:src|tests)\/[a-zA-Z0-9_./-]+\.(?:js|mjs|json|md))$/.test(
    path,
  ) ||
  (() => {
    const match = /^(?:imports|artifacts)\/([0-9a-f-]{36})\/(.+)$/.exec(path);
    if (match) return importedRelative(match[2]);
    const exported = /^exports\/project-[A-Za-z0-9-]+\/(.+)$/.exec(path);
    return Boolean(exported && (exported[1] === "delivery/summary.md" || importedRelative(exported[1])));
  })();

/** Historical export records contain a source-host path, never a destination
 * supplied to the restoring host. Parse its path flavor before selecting one
 * exact archive folder; do not normalize traversal or resolve the old path. */
function restoredExportFolder(raw: unknown): string {
  const fail = () => { throw Error("导出记录路径不符合备份格式"); };
  if (typeof raw !== "string" || !raw || raw.length > 4096 || /[\x00-\x1f\x7f]/.test(raw)) return fail();
  let parts: string[];
  if (/^[A-Za-z]:[\\/]/.test(raw)) {
    // Ordinary Windows drive paths only. UNC, drive-relative and device paths
    // are not produced by the supported private installation/data roots.
    parts = raw.slice(3).split(/[\\/]/);
    if (parts.some(part => /[:<>"|?*]/.test(part) || /[. ]$/.test(part))) return fail();
  } else if (raw.startsWith("/") && !raw.startsWith("//")) {
    // On POSIX, a backslash in an ancestor name is literal. Do not reinterpret
    // it as a separator; forward-slash UNC roots remain unsupported.
    parts = raw.slice(1).split("/");
  } else if (/^\.local\/exports\/[^/\\]+$/.test(raw)) {
    parts = raw.split("/");
  } else return fail();
  if (parts.some(part => !part || part === "." || part === "..")) return fail();
  const folder = parts.at(-1)!;
  if (parts.at(-2) !== "exports" || !/^(?:document|todo|project)-[A-Za-z0-9-]+$/.test(folder)) return fail();
  return folder;
}

/** Social history permission is tied to a particular membership, never to a nickname. */
async function validateSocialArchive(root: string, files: Set<string>, records: Map<string, { kind: string; value: any }>, verifyFileBytes = true) {
  const fail = () => { throw Error("社交记录、成员身份或附件引用不完整"); };
  const get = (kind: string, key: unknown): any => {
    if (typeof key !== "string") return fail();
    const found = records.get(key); if (!found || found.kind !== kind || found.value.id !== key) return fail();
    return found.value;
  };
  const user = (key: unknown) => get("user", key);
  const integer = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  const activeMemberships = new Map<string, Set<string>>(), profileNames = new Set<string>(), profileUsers = new Set<string>(), pairs = new Set<string>();
  const expectedFiles = new Set<string>();
  for (const [key, { kind, value }] of records) {
    if (!kind.startsWith("social_") && !["friend_request", "friendship", "account_invitation", "project_user_invitation"].includes(kind)) continue;
    if (value.id !== key) fail();
    if (kind === "social_profile") {
      user(value.userId);
      if (typeof value.tongzhouId !== "string" || !/^TZ[0-9A-F]{12}$/.test(value.tongzhouId) || profileNames.has(value.tongzhouId) || profileUsers.has(value.userId)) fail();
      profileNames.add(value.tongzhouId); profileUsers.add(value.userId);
    } else if (kind === "friend_request") {
      user(value.fromUserId); user(value.toUserId);
      if (value.fromUserId === value.toUserId || !["pending", "accepted", "rejected", "cancelled"].includes(value.state)) fail();
    } else if (kind === "friendship") {
      if (!Array.isArray(value.userIds) || value.userIds.length !== 2 || value.userIds[0] === value.userIds[1]) fail();
      value.userIds.forEach(user);
      if (!value.removedAt) { const pair = [...value.userIds].sort().join("\0"); if (pairs.has(pair)) fail(); pairs.add(pair); }
    } else if (kind === "social_block") {
      user(value.userId); user(value.targetUserId); if (value.userId === value.targetUserId) fail();
    } else if (kind === "social_conversation") {
      user(value.ownerId); if (!["direct", "group"].includes(value.kind) || !integer(value.lastSeq)) fail();
      if (value.kind === "direct") {
        if (!Array.isArray(value.userIds) || value.userIds.length !== 2 || value.userIds[0] === value.userIds[1] || !value.userIds.includes(value.ownerId)) fail();
        value.userIds.forEach(user);
      }
    } else if (kind === "social_membership") {
      user(value.userId); const conversation = get("social_conversation", value.conversationId);
      if (!["owner", "admin", "member"].includes(value.role) || !integer(value.joinedSeq) || value.joinedSeq > conversation.lastSeq ||
          (conversation.kind === "direct" && (!conversation.userIds.includes(value.userId) || value.role !== "member"))) fail();
      if (!value.leftAt) { const users = activeMemberships.get(value.conversationId) ?? new Set<string>(); if (users.has(value.userId)) fail(); users.add(value.userId); activeMemberships.set(value.conversationId, users); }
    } else if (kind === "social_message") {
      user(value.authorId); const conversation = get("social_conversation", value.conversationId), membership = get("social_membership", value.membershipId);
      if (membership.conversationId !== conversation.id || membership.userId !== value.authorId || !integer(value.seq) || value.seq <= membership.joinedSeq || value.seq > conversation.lastSeq ||
          typeof value.text !== "string" || !Array.isArray(value.attachmentIds) || value.attachmentIds.length > SOCIAL_FILE_LIMITS.messageFiles || new Set(value.attachmentIds).size !== value.attachmentIds.length) fail();
      let size = 0;
      for (const attachmentId of value.attachmentIds) {
        const attachment = get("social_attachment", attachmentId);
        if (attachment.state !== "bound" || attachment.messageId !== value.id || attachment.conversationId !== value.conversationId || attachment.membershipId !== value.membershipId || attachment.uploaderId !== value.authorId) fail();
        size += attachment.size;
      }
      if (size > SOCIAL_FILE_LIMITS.messageBytes) fail();
      if (value.replyToId && get("social_message", value.replyToId).conversationId !== value.conversationId) fail();
      if (value.workCard) {
        const card = value.workCard; get("project", card.projectId);
        if (!["project", "task", "version"].includes(card.kind)) fail();
        if (card.kind !== "project" && get("task", card.taskId).projectId !== card.projectId) fail();
        if (card.kind === "version" && get("version", card.versionId).taskId !== card.taskId) fail();
      }
    } else if (kind === "social_history_grant" || kind === "social_history_request" || kind === "social_read") {
      user(value.userId); const membership = get("social_membership", value.membershipId), conversation = get("social_conversation", value.conversationId);
      if (membership.conversationId !== conversation.id || membership.userId !== value.userId) fail();
      if (kind === "social_history_grant") { user(value.grantedById); if (conversation.kind !== "group") fail(); }
      if (kind === "social_history_request" && (conversation.kind !== "group" || !["pending", "approved", "rejected", "cancelled"].includes(value.state))) fail();
      if (kind === "social_read" && (!integer(value.seq) || value.seq > conversation.lastSeq)) fail();
    } else if (kind === "social_preference") {
      user(value.userId); get("social_conversation", value.conversationId); if (typeof value.muted !== "boolean") fail();
    } else if (kind === "social_invitation") {
      user(value.fromUserId); user(value.toUserId);
      if (get("social_conversation", value.conversationId).kind !== "group" || !["pending", "accepted", "rejected", "cancelled"].includes(value.state)) fail();
    } else if (kind === "project_user_invitation") {
      user(value.fromUserId); user(value.toUserId); get("project", value.projectId);
      if (!["pending", "accepted", "rejected", "cancelled"].includes(value.state)) fail();
    } else if (kind === "account_invitation") {
      user(value.ownerId); if (!["pending", "used", "revoked"].includes(value.state)) fail(); if (value.usedById) user(value.usedById);
    } else if (kind === "social_attachment") {
      const parsed = socialAttachmentRecordSchema.safeParse(value); if (!parsed.success) fail();
      const attachment = parsed.data!; user(attachment.uploaderId);
      const membership = get("social_membership", attachment.membershipId);
      if (membership.conversationId !== attachment.conversationId || membership.userId !== attachment.uploaderId) fail();
      get("social_conversation", attachment.conversationId);
      if (attachment.state !== "bound") continue;
      const message = get("social_message", attachment.messageId);
      if (message.conversationId !== attachment.conversationId || message.membershipId !== attachment.membershipId || message.authorId !== attachment.uploaderId || !message.attachmentIds.includes(attachment.id)) fail();
      for (const [filename, size, hash] of [["original", attachment.size, attachment.hash], ...(attachment.previewHash ? [["preview", attachment.previewSize!, attachment.previewHash]] : [])] as [string, number, string][]) {
        const path = `social-attachments/${attachment.id}/${filename}`;
        if (!files.has(path) || expectedFiles.has(path)) fail(); expectedFiles.add(path);
        if (verifyFileBytes) { const bytes = await readFile(join(root, path)); if (bytes.length !== size || digest(bytes) !== hash) fail(); }
      }
    } else if (kind === "social_receipt") { user(value.actorId); if (!records.has(value.resultId)) fail(); }
  }
  for (const { kind, value } of records.values()) if (kind === "social_conversation") {
    const members = [...records.values()].filter(r => r.kind === "social_membership" && r.value.conversationId === value.id && !r.value.leftAt).map(r => r.value);
    if (value.kind === "direct" && (members.length !== 2 || value.userIds.some((id: string) => !members.some(m => m.userId === id)))) fail();
    if (value.kind === "group" && (members.filter(m => m.role === "owner").length !== 1 || !members.some(m => m.role === "owner" && m.userId === value.ownerId))) fail();
    const messages = [...records.values()].filter(r => r.kind === "social_message" && r.value.conversationId === value.id).map(r => r.value.seq);
    if (Math.max(0, ...messages) !== value.lastSeq || new Set(messages).size !== messages.length) fail();
  }
  for (const path of files) if (path.startsWith("social-attachments/") && !expectedFiles.has(path)) fail();
}
function validateAgentGatewayArchive(records: Map<string, { kind: string; value: any }>) {
  const fail = (): never => { throw Error("外部 Agent 连接、任务、准确成果或权限引用不完整"); };
  const get = (kind: string, key: unknown) => {
    if (typeof key !== "string") return fail();
    const r = records.get(key); if (!r || r.kind !== kind || r.value.id !== key) return fail();
    return r.value;
  };
  const isHash = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
  const sha = (v: string) => digest(Buffer.from(v));
  const validScope = (value: any) => {
    if (!Array.isArray(value.scopes) || !value.scopes.length || !value.scopes.includes("project.read") || new Set(value.scopes).size !== value.scopes.length || value.scopes.some((s: any) => !AGENT_GATEWAY_SCOPES.includes(s))) fail();
    if ((value.projectScope !== undefined && !["selected","all-accessible"].includes(value.projectScope)) || (value.dataAccess !== undefined && !["project","task"].includes(value.dataAccess))) fail();
    if (value.projectScope === "all-accessible" && (value.dataAccess !== "task" || value.projectIds?.length !== 0)) fail();
    if (!Array.isArray(value.projectIds) || (value.projectScope !== "all-accessible" && !value.projectIds.length) || new Set(value.projectIds).size !== value.projectIds.length || !Array.isArray(value.projects) || value.projects.length !== value.projectIds.length) fail();
    const grants = new Set<string>();
    for (const grant of value.projects) {
      get("project", grant.id);
      if (!value.projectIds.includes(grant.id) || grants.has(grant.id) || typeof grant.owned !== "boolean" || (!grant.owned && typeof grant.membershipId !== "string")) fail();
      grants.add(grant.id);
      // Membership rows may have been removed since the authorization was issued.
      // A surviving row must still refer to the recorded owner and project.
      if (grant.membershipId && records.has(grant.membershipId)) {
        const member = get("membership", grant.membershipId);
        if (member.projectId !== grant.id || member.userId !== value.ownerId) fail();
      }
    }
  };
  const revision=(value:any,legacy=true):number=>{
    const r=value.authorizationRevision===undefined&&legacy?0:value.authorizationRevision;
    if(!Number.isSafeInteger(r)||r<0)fail();return r;
  };
  const canonicalGrant=(value:any)=>JSON.stringify({projectScope:value.projectScope??'selected',dataAccess:value.dataAccess??'project',projectIds:[...value.projectIds].sort(),scopes:[...value.scopes].sort(),projects:value.projects.map((p:any)=>({id:p.id,owned:p.owned,membershipId:p.membershipId??null})).sort((a:any,b:any)=>a.id<b.id?-1:a.id>b.id?1:0)});
  const uuid=(v:any)=>typeof v==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(v);
  const canonicalIds=(v:any)=>Array.isArray(v)&&v.every(uuid)&&new Set(v).size===v.length&&JSON.stringify(v)===JSON.stringify([...v].sort());
  const histories=new Map<string,Map<number,any>>();
  const grantHistory=(connection:any):Map<number,any>=>{
    const cached=histories.get(connection.id);if(cached)return cached;
    const enrollment=get('agent_gateway_enrollment',connection.enrollmentId),currentRevision=revision(connection);
    validScope(enrollment);
    const history=new Map<number,any>([[0,{...enrollment,authorizationRevision:0}]]),changes=new Map<number,any>(),receipts:any[]=[];
    for(const {kind,value:a} of records.values())if(kind==='agent_gateway_authorization'&&a.connectionId===connection.id){
      if(a.ownerId!==connection.ownerId||!uuid(a.requestId)||a.id!==`agent-gateway-authorization-${sha(JSON.stringify([a.ownerId,a.requestId]))}`||!isHash(a.requestHash)||typeof a.changed!=='boolean'||!a.before||!a.after||!a.input)fail();
      for(const grant of [a.before,a.after]){
        if(!['authorizationRevision','projectIds','projects','scopes'].every(k=>Object.hasOwn(grant,k))||Object.keys(grant).some(k=>!['authorizationRevision','projectIds','projects','scopes','projectScope','dataAccess'].includes(k)))fail();
        revision(grant,false);validScope({...grant,ownerId:a.ownerId});
      }
      const input=a.input;
      if((!['expectedPendingJobIds','expectedRevision','projectIds','requestId','scopes'].every(k=>Object.hasOwn(input,k))||Object.keys(input).some(k=>!['expectedPendingJobIds','expectedRevision','projectIds','requestId','scopes','projectScope','dataAccess'].includes(k)))||input.requestId!==a.requestId||!Number.isSafeInteger(input.expectedRevision)||input.expectedRevision<0||!canonicalIds(input.expectedPendingJobIds)||!canonicalIds(a.cancelledJobIds))fail();
      validScope({...input,projects:a.after.projects,ownerId:a.ownerId});
      if((input.projectScope??'selected')!==(a.after.projectScope??'selected')||(input.dataAccess??'project')!==(a.after.dataAccess??'project'))fail();
      if(JSON.stringify(input.projectIds)!==JSON.stringify([...input.projectIds].sort())||JSON.stringify(input.scopes)!==JSON.stringify([...input.scopes].sort())||JSON.stringify(input.projectIds)!==JSON.stringify(a.after.projectIds)||JSON.stringify(input.scopes)!==JSON.stringify(a.after.scopes))fail();
      const normalizedInput={projectIds:input.projectIds,scopes:input.scopes,expectedRevision:input.expectedRevision,expectedPendingJobIds:input.expectedPendingJobIds,requestId:input.requestId,...(input.projectScope!==undefined?{projectScope:input.projectScope}:{}),...(input.dataAccess!==undefined?{dataAccess:input.dataAccess}:{})};
      if(a.requestHash!==sha(JSON.stringify({connectionId:connection.id,...normalizedInput}))||a.appliedRevision!==revision(a.after,false)||input.expectedRevision!==revision(a.before,false))fail();
      if(a.changed){
        if(revision(a.after,false)!==revision(a.before,false)+1||canonicalGrant(a.before)===canonicalGrant(a.after)||changes.has(a.appliedRevision)||JSON.stringify(a.cancelledJobIds)!==JSON.stringify(input.expectedPendingJobIds))fail();
        for(const jobId of a.cancelledJobIds){const job=get('agent_gateway_job',jobId);if(job.connectionId!==connection.id||job.ownerId!==connection.ownerId||job.state!=='cancelled'||revision(job)!==revision(a.before,false))fail();}
        changes.set(a.appliedRevision,a);
      }else if(a.cancelledJobIds.length||revision(a.after,false)!==revision(a.before,false)||canonicalGrant(a.before)!==canonicalGrant(a.after))fail();
      receipts.push(a);
    }
    if(changes.size!==currentRevision)fail();
    for(let r=1;r<=currentRevision;r++){
      const change=changes.get(r);if(!change||canonicalGrant(change.before)!==canonicalGrant(history.get(r-1)))fail();
      history.set(r,change.after);
    }
    for(const a of receipts){const original=history.get(revision(a.before,false)),after=history.get(revision(a.after,false));if(!original||!after||canonicalGrant(a.before)!==canonicalGrant(original)||canonicalGrant(a.after)!==canonicalGrant(after))fail();}
    if(canonicalGrant(connection)!==canonicalGrant(history.get(currentRevision)))fail();
    histories.set(connection.id,history);return history;
  };
  const parent = (value: any) => {
    if (Boolean(value.parentVersionId) !== Boolean(value.parentHash)) fail();
    if (value.parentVersionId) {
      const version = get("version", value.parentVersionId);
      if (version.taskId !== value.taskId || version.hash !== value.parentHash || version.partial || fileHash(version.files) !== version.hash || version.files.some((f: any) => typeof f.content !== "string" || sha(f.content) !== f.hash)) fail();
    }
  };
  const uniqueClients = new Set<string>(), uniqueAssignments = new Set<string>(), uniqueProposals = new Set<string>(), uniqueProgress = new Set<string>();
  for (const [key, { kind, value }] of records) {
    if (!kind.startsWith("agent_gateway_")) continue;
    if (value.id !== key) fail();
    if (kind !== "agent_gateway_progress") get("user", value.ownerId);
    if (kind === "agent_gateway_enrollment") {
      validScope(value);
      if (!["pending", "claimed", "revoked"].includes(value.state) || (value.state !== "revoked" && (!isHash(value.tokenHash) || !isHash(value.ownerCredentialHash)))) fail();
      if (value.connectionId) {
        const connection = get("agent_gateway_connection", value.connectionId);
        if (connection.enrollmentId !== key || connection.ownerId !== value.ownerId) fail();
      } else if (value.state === "claimed") fail();
    } else if (kind === "agent_gateway_connection") {
      validScope(value);
      const enrollment = get("agent_gateway_enrollment", value.enrollmentId);
      if (value.type !== "external-collaboration" || value.protocolVersion !== "1" || !["active", "revoked"].includes(value.state) || typeof value.clientId !== "string" || uniqueClients.has(value.clientId) || enrollment.ownerId !== value.ownerId || enrollment.connectionId !== key || (value.state === "active" && (!isHash(value.credentialHash) || !isHash(value.ownerCredentialHash)))) fail();
      grantHistory(value);
      uniqueClients.add(value.clientId);
    } else if(kind==='agent_gateway_authorization') {
      const connection=get('agent_gateway_connection',value.connectionId);
      if(connection.ownerId!==value.ownerId)fail();grantHistory(connection);
    } else if (kind === "agent_gateway_job") {
      const connection = get("agent_gateway_connection", value.connectionId), task = get("task", value.taskId), input = value.input;
      const grant=grantHistory(connection).get(revision(value));
      const unique = `${value.ownerId}:${value.requestId}`;
      if (connection.ownerId !== value.ownerId || task.projectId !== value.projectId || task.kind !== "document" || !grant||(grant.projectScope!=='all-accessible'&&!grant.projectIds.includes(value.projectId))||!grant.scopes.includes('task.claim')||(value.operation!=='read'&&!grant.scopes.includes('result.submit')) || !["pending", "claimed", "submitted", "imported", "unknown", "cancelled", "completed"].includes(value.state) || !isHash(value.assignmentHash) || typeof value.requestId !== "string" || uniqueAssignments.has(unique) || !input || input.taskId !== task.id || input.instruction !== value.instruction || input.parentVersionId !== value.parentVersionId || input.parentHash !== value.parentHash || !Array.isArray(input.sources)) fail();
      uniqueAssignments.add(unique); parent(value);
      if ((value.operation !== undefined && !['document','read'].includes(value.operation)) || value.operation !== input.operation) fail();
      if(grant.dataAccess==='task') {
        if(!value.projectGrant || value.projectGrant.id!==value.projectId || !Number.isSafeInteger(value.workAccessRevision)||value.workAccessRevision<0)fail();
        validScope({ownerId:value.ownerId,projectIds:[value.projectId],projects:[value.projectGrant],scopes:['project.read']});
      }
      if(value.readReceipt) {
        if(value.operation!=='read'||value.state!=='completed'||!uuid(value.readReceipt.requestId)||typeof value.readReceipt.summary!=='string'||value.readReceipt.hash!==sha(JSON.stringify({leaseId:value.leaseId,requestId:value.readReceipt.requestId,summary:value.readReceipt.summary})))fail();
      } else if(value.state==='completed')fail();
      if(value.operation==='read'&&(value.proposalId||['submitted','imported'].includes(value.state)))fail();
      if (value.parentVersionId && input.parentContent !== get("version", value.parentVersionId).files.find((f: any) => f.path === "document.md")?.content) fail();
      if (!value.parentVersionId && input.parentContent !== undefined) fail();
      for (const source of input.sources) {
        const original = get("source", source.id);
        if (original.projectId !== value.projectId || typeof source.content !== "string" || sha(source.content) !== source.hash || original.hash !== source.hash) fail();
      }
      if (value.proposalId) {
        const proposal = get("agent_gateway_proposal", value.proposalId);
        if (proposal.jobId !== key || proposal.connectionId !== connection.id) fail();
      } else if (["submitted", "imported"].includes(value.state)) fail();
    } else if (kind === "agent_gateway_proposal") {
      const job = get("agent_gateway_job", value.jobId);
      if (job.ownerId !== value.ownerId || job.proposalId !== key || job.taskId !== value.taskId || job.projectId !== value.projectId || job.connectionId !== value.connectionId || job.parentVersionId !== value.parentVersionId || job.parentHash !== value.parentHash || typeof value.content !== "string" || sha(value.content) !== value.contentHash || !isHash(value.submissionHash) || value.source !== "external-agent" || !["pending", "imported"].includes(value.state) || uniqueProposals.has(value.jobId)) fail();
      uniqueProposals.add(value.jobId); parent(value);
      if (value.state === "imported") {
        const version = get("version", value.versionId);
        if (version.taskId !== value.taskId || version.parentId !== value.parentVersionId || version.authorId !== value.ownerId || version.runId || version.files.length !== 1 || version.files[0].path !== "document.md" || version.files[0].content !== value.content || version.files[0].hash !== value.contentHash || fileHash(version.files) !== version.hash) fail();
      } else if (value.versionId) fail();
    } else if (kind === "agent_gateway_progress") {
      const job = get("agent_gateway_job", value.jobId), unique = `${value.jobId}:${value.requestId}`;
      if (typeof value.message !== "string" || typeof value.requestId !== "string" || value.leaseId !== job.leaseId || uniqueProgress.has(unique)) fail();
      uniqueProgress.add(unique);
    } else fail();
  }
}
function revokeGatewayCredentials(db: DatabaseSync) {
  for (const kind of oauthKinds) db.prepare("DELETE FROM objects WHERE kind=?").run(kind);
  for (const kind of ["agent_gateway_enrollment", "agent_gateway_connection"]) {
    for (const row of db.prepare("SELECT id,body FROM objects WHERE kind=?").all(kind) as {id: string; body: string}[]) {
      const value = JSON.parse(row.body);
      value.state = "revoked"; value.ownerCredentialHash = "";
      if (kind === "agent_gateway_enrollment") value.tokenHash = "";
      else { value.credentialHash = ""; value.revokedAt ??= new Date().toISOString(); value.reason = "从备份恢复需重新授权；历史任务和成果保留"; }
      db.prepare("UPDATE objects SET body=? WHERE kind=? AND id=?").run(JSON.stringify(value), kind, row.id);
    }
  }
}
async function validateBackupSocialRecords(root: string, files: Set<string>, verifyFileBytes: boolean) {
  const database = new DatabaseSync(join(root, "data/workbench.sqlite"), { readOnly: true });
  try {
    // One read transaction keeps all relationships from the same database view.
    database.exec("BEGIN");
    const rows = database.prepare("SELECT kind,id,body FROM objects").all() as { kind: string; id: string; body: string }[];
    const records = new Map(rows.map(row => [row.id, { kind: row.kind, value: JSON.parse(row.body) }]));
    await validateSocialArchive(root, files, records, verifyFileBytes);
    validateAgentGatewayArchive(records);
    validateSharedDraftArchive(records);
    validateWorkRelations([...records.values()].filter(row => row.kind === 'work_item').map(row => row.value));
    validateContinuationArchive(records);
  } finally { database.close(); }
}
export async function backup(root: string, target: string) {
  root=resolve(root);target=resolve(target);
  return copyOfflineBackup(root,target,()=>offline(root));
}
/** Internal classic-maintenance authority, never accepted by the backup CLI.
 * Only the native module can mint the process-local permit. A directory fence,
 * diagnostic summary, saved receipt, or a truthy skip flag is insufficient. */
export interface FencedSourceBackupAuthority {
  projectRoot:string;operationId:string;lease:StableServiceLease;permit:MacSourceQuiescencePermit;
}
export async function backupFencedSource(root:string,target:string,authority:FencedSourceBackupAuthority) {
  root=resolve(root);target=resolve(target);
  const check=async()=>{
    await assertMacSourceQuiescencePermit(authority?.permit,{projectRoot:authority?.projectRoot,
      sourceDataRoot:root,operationId:authority?.operationId,lease:authority?.lease});
    await databaseClosed(root);
  };
  return copyOfflineBackup(root,target,check);
}
async function copyOfflineBackup(root:string,target:string,assertSourceOffline:()=>Promise<void>) {
  await assertSourceOffline();
  const files = await paths(root);
  // paths() checks source bytes; copying still repeats its bounded no-follow
  // checks. Validate source relationships before creating any backup directory.
  await validateBackupSocialRecords(root, new Set(files), false);
  const durableDirectories = await fresh(target);
  // The attachment service requires its own NTFS root to have a protected ACL;
  // an ordinary child mkdir would only inherit the target's private rules.
  if (process.platform === "win32" && files.some(path => path.startsWith("social-attachments/")))
    ensureDevicePrivateDirectory(join(target, "social-attachments"));
  const manifest: {
    version: number;
    createdAt: string;
    files: { path: string; hash: string }[];
  } = { version: 15, createdAt: new Date().toISOString(), files: [] };
  const attachmentFiles = new Map<string, { hash: string; size: number }>();
  for (const path of files) {
    if (!allowed(path)) throw Error("存在超出备份范围的文件");
    const from = join(root, path),
      to = join(target, path);
    if(path===updatesQueuePath)await validateUpdatesQueue(from);
    await mkdir(dirname(to), { recursive: true, mode: 0o700 });
    if (path.startsWith("social-attachments/")) {
      const expected = attachmentFiles.get(path); if (!expected) throw Error("社交附件备份引用缺失");
      const before = await lstat(from);
      if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size !== expected.size) throw Error("社交附件备份类型不安全");
      const handle = await open(from, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      let bytes: Buffer;
      try {
        const opened = await handle.stat();
        if (!opened.isFile() || opened.nlink !== 1 || opened.size !== expected.size || opened.ino !== before.ino || opened.dev !== before.dev) throw Error("社交附件备份类型不安全");
        bytes = await handle.readFile();
      } finally { await handle.close(); }
      const after = await lstat(from);
      if (bytes.length !== expected.size || digest(bytes) !== expected.hash || after.ino !== before.ino || after.dev !== before.dev || after.isSymbolicLink() || after.nlink !== 1) throw Error("社交附件备份校验失败");
      for (const directory of [join(root, "social-attachments"), dirname(from)]) { const st = await lstat(directory); if (!st.isDirectory() || st.isSymbolicLink()) throw Error("社交附件备份目录不安全"); }
      await writeFile(to, bytes, { flag: "wx", mode: 0o600 });
    } else await copyFile(from, to, constants.COPYFILE_EXCL);
    if (path === "data/workbench.sqlite") {
      // Backup credentials cannot authenticate: remove temporary session/bootstrap rows
      // only in the isolated copy, before its manifest hash is computed.
      const copy = new DatabaseSync(to);
      try {
        copy.exec("PRAGMA journal_mode=DELETE; DELETE FROM objects WHERE kind IN ('session','bootstrap')");
        revokeGatewayCredentials(copy);
        for (const row of copy.prepare("SELECT body FROM objects WHERE kind='social_attachment'").all() as { body: string }[]) {
          const attachment = socialAttachmentRecordSchema.parse(JSON.parse(row.body)); if (attachment.state !== "bound") continue;
          attachmentFiles.set(`social-attachments/${attachment.id}/original`, { hash: attachment.hash, size: attachment.size });
          if (attachment.previewHash) attachmentFiles.set(`social-attachments/${attachment.id}/preview`, { hash: attachment.previewHash, size: attachment.previewSize! });
        }
      }
      finally { copy.close(); }
    }
    if (path.startsWith("social-attachments/")) {
      const st = await lstat(to); if (!st.isFile() || st.nlink !== 1 || st.isSymbolicLink()) throw Error("社交附件备份不安全");
    }
    if(path===updatesQueuePath)await validateUpdatesQueue(to);
    manifest.files.push({ path, hash: digest(await readFile(to)) });
  }
  // Validate the actual isolated copy after removing temporary credentials.
  // A failed copy remains partial and never receives a successful manifest.
  await validateBackupSocialRecords(target, new Set(manifest.files.map(file => file.path)), true);
  const databaseFile = manifest.files.find(file => file.path === "data/workbench.sqlite")!;
  if (digest(await readFile(join(target, databaseFile.path))) !== databaseFile.hash)
    throw Error("备份数据库在校验期间发生变化");
  // A phase checkpoint must never outrun the actual backup bytes. Sync copied
  // files and their directory entries before publishing the completion manifest.
  await persistCopiedFiles(target,manifest.files.map(file=>file.path),durableDirectories);
  // Ordinary backup still requires an absent lock. The separate fenced entry
  // repeats actual branded native/fence/lease checks, including clean WAL.
  await assertSourceOffline();
  const completion = await open(join(target, "manifest.json"), "wx", 0o600);
  try { await completion.writeFile(JSON.stringify(manifest, null, 2)); await completion.sync(); }
  finally { await completion.close(); }
  if (process.platform !== "win32") {
    const file = await open(target, constants.O_RDONLY);
    try { await file.sync(); } finally { await file.close(); }
  }
  return target;
}

export interface BackupIntegrity {
  format: "tongzhou-backup-integrity";
  schemaVersion: 1;
  manifestSha256: string;
  files: number;
  bytes: number;
}
const integritySame = (a: Stats,b: Stats) => (["dev","ino","size","mode","nlink","uid","gid","mtimeMs","ctimeMs"] as const).every(key=>a[key]===b[key]);
/** Read-only exact binding for newly created v14 archives. This proves byte
 * integrity, not a successful restore. It never imports data, starts an Engine,
 * clears locks or creates a replacement backup after interruption. */
export async function inspectBackupIntegrity(source: string, expectedManifestSha256: string): Promise<BackupIntegrity> {
  const fail = () => { throw Error("备份完整性证据不匹配；保留原副本，不重新备份或恢复"); };
  if (!/^[a-f0-9]{64}$/.test(expectedManifestSha256)) fail();
  const selected = resolve(source), selectedStat = await lstat(selected);
  if (!selectedStat.isDirectory() || selectedStat.isSymbolicLink()) fail();
  const root = await realpath(selected), observed = new Map<string, Stats>();
  const remember = async (path: string, directory: boolean) => {
    const stat = await lstat(path);
    if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) fail();
    const prior = observed.get(path); if (prior && !integritySame(prior,stat)) fail();
    observed.set(path,stat); return stat;
  };
  const hashFile = async (path: string, maximum = Number.MAX_SAFE_INTEGER,capture=false) => {
    const before = await remember(path,false); if (before.size > maximum) fail();
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      if (!integritySame(before,await handle.stat())) fail();
      const sum=createHash("sha256"), buffer=Buffer.allocUnsafe(64*1024),contents:Buffer[]=[]; let bytes=0;
      for (;;) {const result=await handle.read(buffer,0,buffer.length,null);if(!result.bytesRead)break;const chunk=buffer.subarray(0,result.bytesRead);sum.update(chunk);if(capture)contents.push(Buffer.from(chunk));bytes+=result.bytesRead;if(bytes>maximum)fail();}
      if(bytes!==before.size||!integritySame(before,await handle.stat())||!integritySame(before,await lstat(path)))fail();
      return {hash:sum.digest("hex"),bytes,body:capture?Buffer.concat(contents):undefined};
    } finally { await handle.close(); }
  };
  await remember(root,true);
  const manifestPath=join(root,"manifest.json"), checked=await hashFile(manifestPath,32*1024*1024,true);
  if(checked.hash!==expectedManifestSha256)fail();
  const manifestBytes=checked.body!;
  let manifest:any;try{manifest=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(manifestBytes));}catch{fail();}
  const exact=(value:any,keys:string[])=>value&&typeof value==="object"&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
  if(!exact(manifest,["version","createdAt","files"])||![14,15].includes(manifest.version)||typeof manifest.createdAt!=="string"||!Number.isFinite(Date.parse(manifest.createdAt))||!Array.isArray(manifest.files)||manifest.files.length>200_000)fail();
  const names=new Set<string>(["manifest.json"]), expectedDirectories=new Set<string>([root]);let bytes=0;
  for(const row of manifest.files) {
    if(!exact(row,["path","hash"])||typeof row.path!=="string"||row.path.length>4096||/[\\\x00-\x1f\x7f]/.test(row.path)||isAbsolute(row.path)||row.path.split("/").some((part:string)=>!part||part==="."||part==="..")||!allowed(row.path)||names.has(row.path)||typeof row.hash!=="string"||!/^[a-f0-9]{64}$/.test(row.hash))fail();
    names.add(row.path);let current=root;
    for(const part of row.path.split("/").slice(0,-1)){current=join(current,part);await remember(current,true);expectedDirectories.add(current);}
    const result=await hashFile(join(root,row.path));if(result.hash!==row.hash)fail();bytes+=result.bytes;if(!Number.isSafeInteger(bytes))fail();
  }
  if(!names.has("data/workbench.sqlite"))fail();
  const walk=async(directory:string,prefix="")=>{
    for(const entry of await readdir(directory,{withFileTypes:true})) {
      const relative=prefix+entry.name,path=join(directory,entry.name);
      if(entry.isSymbolicLink())fail();
      if(entry.isDirectory()){if(!expectedDirectories.has(path))fail();await remember(path,true);await walk(path,relative+"/");}
      else {if(!entry.isFile()||!names.has(relative))fail();await remember(path,false);}
    }
  };
  await walk(root);
  for(const [path,before] of observed)if(!integritySame(before,await lstat(path)))fail();
  if(!integritySame(selectedStat,await lstat(selected))||await realpath(selected)!==root)fail();
  return {format:"tongzhou-backup-integrity",schemaVersion:1,manifestSha256:checked.hash,files:manifest.files.length,bytes};
}
export async function restore(source: string, target: string) {
  source=resolve(source);target=resolve(target);
  const manifest = JSON.parse(
    await readFile(join(source, "manifest.json"), "utf8"),
  );
  if (
    ![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15].includes(manifest.version) ||
    !Array.isArray(manifest.files)
  )
    throw Error("不支持的备份格式");
  const names = new Set<string>();
  for (const f of manifest.files) {
    if (
      typeof f.path !== "string" ||
      isAbsolute(f.path) ||
      f.path.includes("\\") ||
      f.path.split("/").some((x: string) => !x || x === "." || x === "..") ||
      !allowed(f.path) ||
      names.has(f.path)
    )
      throw Error("非法备份路径");
    names.add(f.path);
    let current = source;
    for (const component of f.path.split("/")) {
      current = join(current, component);
      if ((await lstat(current)).isSymbolicLink())
        throw Error("备份包含符号链接");
    }
    if (f.path.startsWith("social-attachments/")) {
      const st = await lstat(current);
      if (!st.isFile() || st.nlink !== 1 || st.size > SOCIAL_FILE_LIMITS.file) throw Error("社交附件备份类型不安全");
    }
    if (digest(await readFile(current)) !== f.hash) throw Error("备份校验失败");
    if(f.path===updatesQueuePath)await validateUpdatesQueue(current);
  }
  if (!names.has("data/workbench.sqlite")) throw Error("备份缺少数据库");
  const durableDirectories = await fresh(target);
  if (process.platform === "win32" && [...names].some(path => path.startsWith("social-attachments/")))
    ensureDevicePrivateDirectory(join(target, "social-attachments"));
  for (const f of manifest.files) {
    const to = join(target, f.path);
    await mkdir(dirname(to), { recursive: true, mode: 0o700 });
    await copyFile(join(source, f.path), to, constants.COPYFILE_EXCL);
    // The archive may have changed after its initial validation. Verify the
    // actual copied bytes before opening the database or restoring authority.
    if(digest(await readFile(to))!==f.hash)throw Error("恢复副本与备份清单不一致");
  }
  const db = new DatabaseSync(join(target, "data/workbench.sqlite"));
  try {
    if (
      (db.prepare("PRAGMA integrity_check").get() as any).integrity_check !==
      "ok"
    )
      throw Error("数据库完整性检查失败");
    const rows = db
      .prepare("SELECT body FROM objects WHERE kind='version'")
      .all() as { body: string }[];
    for (const row of rows) {
      const v = JSON.parse(row.body);
      for (const f of v.files) {
        const key = `artifacts/${v.id}/${f.path}`;
        if (
          !names.has(key) ||
          digest(await readFile(join(target, key))) !== f.hash
        )
          throw Error("成果与数据库引用不一致");
      }
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      const allObjects = db
        .prepare("SELECT kind,id,body FROM objects")
        .all() as { kind: string; id: string; body: string }[];
      const records = new Map(
        allObjects.map((row) => [
          row.id,
          { kind: row.kind, value: JSON.parse(row.body) },
        ]),
      );
      await validateSocialArchive(target, names, records);
      validateAgentGatewayArchive(records);
      validateSharedDraftArchive(records);
      validateWorkRelations([...records.values()].filter(row => row.kind === 'work_item').map(row => row.value));
      validateContinuationArchive(records);
      const requestsByClientId = new Map(
        allObjects.filter((row) => row.kind === "execution_request")
          .map((row) => JSON.parse(row.body))
          .map((request) => [request.data?.requestId, request]),
      );
      const record=(kind:string,key:string,message:string)=>{
        const found=records.get(key);
        if(!found||found.kind!==kind||found.value.id!==key)throw Error(message);
        return found.value;
      };
      const sameReference=(raw:unknown,r:any)=>{
        const ref=runtimeReferenceSchema.safeParse(raw);
        return ref.success&&ref.data.releaseId===r.id&&ref.data.pluginId===r.pluginId&&ref.data.pluginVersion===r.pluginVersion&&
          ref.data.upstreamVersion===r.upstreamVersion&&ref.data.digest===r.digest&&
          ref.data.runtimeFingerprint===r.identity.runtimeFingerprint&&ref.data.policyHash===r.identity.policyHash;
      };
      // Historical suites may be closed or use an older config. Their immutable
      // owner/project/sample/reference relationships must still be exact.
      const suiteScope=(key:string)=>{
        const raw=record('runtime_acceptance',key,'候选验收记录身份不完整'),parsed=runtimeAcceptanceSchema.safeParse(raw);
        if(!parsed.success)throw Error('候选验收记录格式不完整');
        const suite=parsed.data,r=runtimeReleaseSchema.parse(record('runtime_release',suite.releaseId,'候选验收发行缺失')),
          c=record('agent_connection',suite.connectionId,'候选验收原连接缺失'),candidate=record('agent_connection',suite.candidateConnectionId,'候选验收入口缺失'),
          project=record('project',suite.projectId,'候选验收项目缺失'),task=record('task',suite.taskId,'候选验收任务缺失');
        if(r.connectionId!==c.id||r.ownerId!==suite.ownerId||c.ownerId!==suite.ownerId||candidate.ownerId!==suite.ownerId||
          c.agent!==candidate.agent||candidate.runtimeAcceptanceId!==suite.id||candidate.runtimeCandidateFor!==c.id||
          !sameReference(candidate.runtimeRef,r)||JSON.stringify(runtimeIdentitySchema.parse(candidate.runtimeIdentity))!==JSON.stringify(r.identity)||
          candidate.defaultModel!==suite.model||candidate.models?.length!==1||candidate.models[0]?.id!==suite.model||
          project.ownerId!==suite.ownerId||project.visibility!=='private'||task.projectId!==project.id||task.ownerId!==suite.ownerId||task.kind!=='document'||
          task.goal!==CANDIDATE_DOCUMENT_GOAL||task.criteria!==CANDIDATE_DOCUMENT_CRITERIA||
          task.developerConnectionId!==candidate.id||task.reviewerConnectionId!==candidate.id||
          task.developer!==c.agent||task.reviewer!==c.agent||task.importSnapshotId||task.sessionBindingId||task.comparisonId||task.workConversationId)
          throw Error('候选验收范围或归属不完整');
        record('user',suite.ownerId,'候选验收所有者缺失');
        return {suite,r,c,candidate,project,task};
      };
      const reference=(raw:unknown,connectionId:string,ownerId?:string,allowCandidate=false)=>{
        const ref=runtimeReferenceSchema.parse(raw),r=runtimeReleaseSchema.parse(record('runtime_release',ref.releaseId,'准确运行时发行缺失'));
        if(!sameReference(ref,r))throw Error('准确运行时引用缺失或被篡改');
        const c=record('agent_connection',connectionId,'准确运行时连接缺失');
        if(c.ownerId!==r.ownerId||(ownerId!==undefined&&ownerId!==r.ownerId))throw Error('准确运行时引用所有者不一致');
        if(r.connectionId!==c.id){
          if(!allowCandidate||!c.runtimeAcceptanceId)throw Error('准确运行时引用不属于此连接');
          const scoped=suiteScope(c.runtimeAcceptanceId);
          if(scoped.candidate.id!==c.id||scoped.r.id!==r.id)throw Error('准确运行时引用不属于此候选入口');
        }
        return {r,c};
      };
      const runVersion=(run:any,key:string)=>{
        const v=record('version',key,'运行时验收成果版本缺失');
        if(v.taskId!==run.taskId||!Array.isArray(v.files)||v.hash!==fileHash(v.files)||
          v.files.some((f:any)=>typeof f.content!=='string'||digest(Buffer.from(f.content))!==f.hash))
          throw Error('运行时验收成果版本或哈希不一致');
        return v;
      };
      const candidateRequest=(request:any,scoped:ReturnType<typeof suiteScope>)=>{
        const {suite,r,candidate}=scoped,entry=Object.entries(suite.steps).find(([,step])=>step?.requestId===request.id);
        if(!entry)throw Error('候选验收请求不属于登记步骤');
        const [role,step]=entry;
        if(request.taskId!==suite.taskId||request.projectId!==suite.projectId||request.ownerId!==suite.ownerId||request.requestedById!==suite.ownerId||
          request.connectionId!==candidate.id||request.agent!==candidate.agent||request.role!==role||request.modelAtRequest!==suite.model||
          !sameReference(request.runtimeRef,r)||request.data?.requestId!==step!.clientRequestId||request.data?.role!==role||
          request.data?.connectionId!==candidate.id||request.data?.model!==suite.model||request.data?.versionId!==step!.inputVersionId||
          request.data?.allowTests!==false||request.data?.useSkill!==false||request.goalId||request.contextVersionId||request.handoffId||request.sessionBindingId||
          request.data?.planVersionId||request.data?.skillVersionIds?.length||
          ['noteIds','sourceIds','messageIds','answerIds'].some(k=>request.data?.[k]!==undefined&&(!Array.isArray(request.data[k])||request.data[k].length))||
          typeof request.input!=='string'||digest(Buffer.from(request.input))!==request.inputHash||
          (step!.runId!==undefined&&step!.runId!==request.runId))
          throw Error('候选验收请求与准确步骤、模型或版本不一致');
        return {role,step:step!};
      };
      const candidateRun=(run:any,scoped:ReturnType<typeof suiteScope>)=>{
        const {suite,r,candidate}=scoped,step=suite.steps[run.role as keyof typeof suite.steps];
        if(!step?.requestId)throw Error('候选验收运行没有登记请求');
        const request=record('execution_request',step.requestId,'候选验收请求记录缺失');
        candidateRequest(request,scoped);
        if(request.runId!==run.id||request.state!=='started'||run.taskId!==suite.taskId||run.connectionId!==candidate.id||run.agent!==candidate.agent||
          run.requestId!==step.clientRequestId||run.confirmedById!==suite.ownerId||run.requestedById!==suite.ownerId||run.model!==suite.model||!sameReference(run.runtimeRef,r)||
          run.input!==request.input||run.executionRequestId!==request.id||
          run.inputVersionId!==step.inputVersionId||(run.executionRequestId!==undefined&&run.executionRequestId!==request.id)||
          run.goalId||run.browserVerificationId||run.skillVersionIds?.length||run.planVersionId||run.sessionBindingId)
          throw Error('候选验收运行与主人确认、请求或准确版本不一致');
        if(run.outputVersionId){const v=runVersion(run,run.outputVersionId);if(v.runId!==run.id||v.parentId!==run.inputVersionId)throw Error('候选验收成果与运行或父版本不一致');}
        return request;
      };
      for (const row of allObjects) {
        const value = JSON.parse(row.body);
        if (row.kind === "project_management") {
          const record = projectManagementSchema.parse(value);
          if (record.id !== `project-management:${record.projectId}` || records.get(record.projectId)?.kind !== "project" || (record.updatedBy && records.get(record.updatedBy)?.kind !== "user")) throw Error("项目管理记录引用不完整");
        }
        if (row.kind === "project_library") {
          const record = projectLibrarySchema.parse(value), categories = record.categories.map(c => c.id), projects = [...record.uncategorized, ...record.categories.flatMap(c => c.projectIds)];
          const assigned = new Set(record.categories.flatMap(c => c.projectIds));
          if (record.id !== `project-library:${record.userId}` || records.get(record.userId)?.kind !== "user" || new Set(categories).size !== categories.length || new Set(record.categories.map(c => c.name.toLocaleLowerCase())).size !== categories.length || new Set(record.uncategorized).size !== record.uncategorized.length || record.uncategorized.some(p=>assigned.has(p)) || record.categories.some(c=>new Set(c.projectIds).size!==c.projectIds.length) || projects.some(p => records.get(p)?.kind !== "project")) throw Error("项目分类记录或引用不完整");
        }
        if (row.kind === "pending_dismissal") {
          const record = pendingDismissalSchema.parse(value), [prefix, target] = record.itemId.split(":");
          const sourceKind = ({work:"work_item",acceptance:"work_item",comment:"artifact_comment",handoff:"external_handoff",question:"pending_question",approval:"approval",paused:"work_goal",grant:"work_goal"} as Record<string,string>)[prefix];
          const source = records.get(target);
          const sourceProject = prefix === "approval" ? records.get(records.get(source?.value.runId)?.value.taskId)?.value.projectId : source?.value.projectId;
          if (record.id !== `pending-dismissal:${digest(Buffer.from(`${record.ownerId}:${record.itemId}`))}` || records.get(record.ownerId)?.kind !== "user" || records.get(record.projectId)?.kind !== "project" || !sourceKind || source?.kind !== sourceKind || sourceProject !== record.projectId) throw Error("个人待办移除记录引用不完整");
        }
        if (["task_management", "task_preference"].includes(row.kind) && records.get(value.taskId)?.kind !== "task") throw Error("会话管理记录的任务引用不完整");
        if (row.kind === "task_preference" && records.get(value.userId)?.kind !== "user") throw Error("会话个人设置的账号引用不完整");
        if (["work_access","work_model_order","work_model_seen","work_conversation","work_turn","work_quote","record_copy"].includes(row.kind) && records.get(value.projectId)?.kind !== "project") throw Error("AI 工作记录项目引用不完整");
        if (row.kind === "work_conversation" && (records.get(value.taskId)?.kind !== "task" || records.get(value.taskId)?.value.projectId !== value.projectId || records.get(value.taskId)?.value.workConversationId !== value.id)) throw Error("AI 工作会话与任务引用不一致");
        if (["work_turn","work_quote"].includes(row.kind) && (records.get(value.conversationId)?.kind !== "work_conversation" || records.get(value.conversationId)?.value.projectId !== value.projectId)) throw Error("AI 工作内容与会话引用不一致");
        if (row.kind === "work_turn" && (records.get(value.requestId)?.kind !== "execution_request" || records.get(value.requestId)?.value.taskId !== value.taskId || records.get(value.conversationId)?.value.taskId !== value.taskId)) throw Error("AI 工作轮次的执行引用不一致");
        if (row.kind === "work_quote" && digest(Buffer.from(value.text)) !== value.hash) throw Error("AI 工作引用校验失败");
        if (["work_item","artifact_comment","external_handoff","browser_verification"].includes(row.kind)) {
          if(records.get(value.projectId)?.kind!=="project")throw Error("项目工作记录引用不完整");
          if(value.taskId && (records.get(value.taskId)?.kind!=="task" || records.get(value.taskId)?.value.projectId!==value.projectId))throw Error("项目工作任务引用错误");
        }
        if(row.kind==="work_item" && value.taskIds.some((key:string)=>records.get(key)?.kind!=="task" || records.get(key)?.value.projectId!==value.projectId))throw Error("工作项关联任务不完整");
        if(row.kind==="artifact_comment" || row.kind==="browser_verification") {
          const version=records.get(value.versionId);
          if(version?.kind!=="version"||version.value.taskId!==value.taskId||version.value.hash!==value.versionHash)throw Error("批注或浏览器报告与固定版本不一致");
        }
        if(row.kind==="external_handoff") {
          const path=`handoffs/${value.id}/task.md`;
          if(!names.has(path)||manifest.files.find((f:any)=>f.path===path)?.hash!==value.inputHash)throw Error("人工交接包引用或校验失败");
          if(value.returnedVersionId && records.get(value.returnedVersionId)?.value.taskId!==value.taskId)throw Error("人工回传版本归属错误");
        }
        if(row.kind==="browser_verification")for(const image of value.screenshots){
          const path=`browser-evidence/${value.id}/${image.id}.png`;
          if(!names.has(path)||manifest.files.find((f:any)=>f.path===path)?.hash!==image.hash)throw Error("浏览器图片证据不完整");
        }
        if (row.kind === "skill_version") {
          if (records.get(value.skillId)?.kind !== "skill" || !Array.isArray(value.files) ||
              value.files.some((f:any)=>digest(Buffer.from(f.content))!==f.hash) ||
              digest(Buffer.from(JSON.stringify(value.files.map((f:any)=>({path:f.path,hash:f.hash})))))!==value.hash) throw Error("Skill 版本或校验值不完整");
        }
        if(row.kind==='agent_connection'&&value.deviceLocalConnectionId){
          const device=records.get(value.deviceId);
          if(device?.kind!=='execution_device'||device.value.ownerId!==value.ownerId)throw Error('设备连接归属引用不完整');
        }
        if(row.kind==='runtime_release'){
          const r=runtimeReleaseSchema.parse(value),c=records.get(r.connectionId);
          if(c?.kind!=='agent_connection'||c.value.ownerId!==r.ownerId||r.id!==row.id)throw Error('运行时发行归属不完整');
        }
        if(row.kind==='runtime_evidence'){
          const e=runtimeEvidenceSchema.parse(value),r=records.get(e.releaseId);
          if(r?.kind!=='runtime_release'||r.value.connectionId!==e.connectionId||e.id!==row.id||JSON.stringify(r.value.identity)!==JSON.stringify(e.identity))throw Error('运行时验收与准确发行不一致');
          for(const rec of e.records.filter(rec=>rec.kind==='run')){
            const run=record('run',rec.id,'运行时验收运行记录缺失');
            if(!run.connectionId||!run.runtimeRef)throw Error('运行时验收缺少准确连接或版本');
            const scoped=reference(run.runtimeRef,run.connectionId,undefined,true);
            if(scoped.r.id!==e.releaseId||(run.model!==e.model&&run.actualModel!==e.model))throw Error('运行时验收运行的发行或模型不一致');
            if(scoped.c.runtimeAcceptanceId){
              const suite=suiteScope(scoped.c.runtimeAcceptanceId);
              if(suite.suite.connectionId!==e.connectionId||suite.suite.model!==e.model)throw Error('运行时验收不属于此候选样本');
              candidateRun(run,suite);
            }else if(run.connectionId!==e.connectionId)throw Error('运行时验收运行的连接不一致');
            if(e.kind==='acceptance'&&e.state==='passed'&&!e.simulated&&(run.simulated||!['succeeded','stopped'].includes(run.state)))throw Error('真实运行时验收不能引用模拟或未结束运行');
            const versionId=run.outputVersionId??(run.role==='review'?run.inputVersionId:undefined);
            if(versionId){const version=runVersion(run,versionId);if((rec.hash&&version.hash!==rec.hash)||(e.state==='passed'&&version.partial))throw Error('运行时验收记录成果哈希不一致');}
            else if(rec.hash)throw Error('运行时验收成果哈希缺少准确版本');
          }
        }
        if(row.kind==='runtime_selection'){
          const c=records.get(value.connectionId);
          if(value.id!==`runtime-selection:${value.connectionId}`||c?.kind!=='agent_connection'||c.value.ownerId!==value.ownerId||!['active','needs-recheck'].includes(value.state)||!Array.isArray(value.history))throw Error('稳定运行时选择归属不完整');
          for(const raw of [value.stable,...value.history]){
            const ref=runtimeReferenceSchema.parse(raw),r=records.get(ref.releaseId);
            if(r?.kind!=='runtime_release'||r.value.connectionId!==value.connectionId||r.value.digest!==ref.digest||r.value.pluginId!==ref.pluginId||r.value.pluginVersion!==ref.pluginVersion||r.value.upstreamVersion!==ref.upstreamVersion||r.value.identity.runtimeFingerprint!==ref.runtimeFingerprint||r.value.identity.policyHash!==ref.policyHash)throw Error('稳定运行时引用不完整');
          }
        }
        if(value.runtimeRef){
          const connectionId=row.kind==='agent_connection'?row.id:value.connectionId;
          const scoped=reference(value.runtimeRef,connectionId,value.ownerId,['agent_connection','run','execution_request'].includes(row.kind));
          if(scoped.c.runtimeAcceptanceId&&row.kind==='execution_request')candidateRequest(value,suiteScope(scoped.c.runtimeAcceptanceId));
          if(scoped.c.runtimeAcceptanceId&&row.kind==='run')candidateRun(value,suiteScope(scoped.c.runtimeAcceptanceId));
        }
        if(row.kind==='agent_connection'&&value.deviceGrant?.runtimeRef)reference(value.deviceGrant.runtimeRef,row.id,value.ownerId);
        if(row.kind==='agent_connection'&&(value.runtimeAcceptanceId||value.runtimeCandidateFor)){
          if(!value.runtimeAcceptanceId||!value.runtimeCandidateFor||suiteScope(value.runtimeAcceptanceId).candidate.id!==row.id)
            throw Error('候选连接别名缺少准确验收归属');
        }
        if(row.kind==='work_goal')for(const assignment of [value.developer,value.reviewer])if(assignment?.runtimeRef)reference(assignment.runtimeRef,assignment.connectionId,assignment.ownerId);
        if(row.kind==='runtime_candidate_probe'){
          const r=record('runtime_release',value.releaseId,'候选检查发行缺失'),c=record('agent_connection',value.connectionId,'候选检查连接缺失');
          if(value.id!==row.id||r.connectionId!==c.id||r.ownerId!==c.ownerId||JSON.stringify(runtimeIdentitySchema.parse(value.identity))!==JSON.stringify(r.identity)||
            !Array.isArray(value.models)||value.models.length>100||value.models.some((m:any)=>typeof m.id!=='string'||!m.id.trim())||
            new Set(value.models.map((m:any)=>m.id)).size!==value.models.length)
            throw Error('候选检查与准确发行、连接或模型目录不一致');
        }
        if(row.kind==='runtime_acceptance'){
          const scoped=suiteScope(row.id),suite=scoped.suite;
          const clientIds=Object.values(suite.steps).map(step=>step!.clientRequestId);
          if(new Set(clientIds).size!==clientIds.length)throw Error('候选验收步骤请求身份重复');
          for(const [role,step] of Object.entries(suite.steps)){
            if(role==='develop'&&step!.inputVersionId)throw Error('候选首步不能借用其他基础版本');
            if(role!=='develop'){
              const prior=suite.steps[role==='revise'?'develop':'revise'],priorRequest=prior?.requestId&&record('execution_request',prior.requestId,'候选验收父步骤请求缺失');
              const priorRun=priorRequest?.runId&&record('run',priorRequest.runId,'候选验收父步骤运行缺失');
              if(!priorRun||priorRun.state!=='succeeded'||!step!.inputVersionId||priorRun.outputVersionId!==step!.inputVersionId)throw Error('候选修订或审阅没有准确成功父步骤');
              runVersion(priorRun,step!.inputVersionId);
            }
            if(step!.requestId){const request=record('execution_request',step!.requestId,'候选验收请求记录缺失');candidateRequest(request,scoped);
              if(request.runId)candidateRun(record('run',request.runId,'候选验收运行记录缺失'),scoped);
            }else if(step!.runId)throw Error('候选验收运行缺少确认请求');
          }
        }
        if (row.kind === "device_pairing" || row.kind === "execution_device") {
          if (records.get(value.ownerId)?.kind !== "user") throw Error("设备所有者引用不完整");
          if (row.kind === "execution_device") {
            const pairing = records.get(value.pairingId);
            if (pairing?.kind !== "device_pairing" || pairing.value.ownerId !== value.ownerId || pairing.value.deviceId !== row.id)
              throw Error("设备配对引用不完整");
          } else if (value.deviceId) {
            const device = records.get(value.deviceId);
            if (device?.kind !== "execution_device" || device.value.ownerId !== value.ownerId || device.value.pairingId !== row.id)
              throw Error("配对设备引用不完整");
          }
        }
        if (row.kind === "plan_version" && (records.get(value.taskId)?.kind!=="task" || records.get(value.taskId)?.value.projectId!==value.projectId || digest(Buffer.from(value.content))!==value.hash)) throw Error("计划版本引用或校验值不完整");
        if (row.kind === "work_goal" && (records.get(value.taskId)?.kind!=="task" || records.get(value.planVersionId)?.kind!=="plan_version" ||
            records.get(value.planVersionId)?.value.taskId!==value.taskId || value.skillVersionIds.some((key:string)=>records.get(key)?.kind!=="skill_version") ||
            value.runIds.some((key:string)=>records.get(key)?.kind!=="run" || records.get(key)?.value.goalId!==value.id))) throw Error("Goal 交接引用不完整");
        if (row.kind === "goal_grant" && records.get(value.goalId)?.kind!=="work_goal") throw Error("持续授权引用不完整");
        if (row.kind === "comparison") {
          const taskIds = [...value.branchIds, ...value.integrationIds];
          if (
            value.branchIds.length !== 2 ||
            new Set(taskIds).size !== taskIds.length ||
            taskIds.some(
              (key: string) =>
                records.get(key)?.kind !== "task" ||
                records.get(key)?.value.projectId !== value.projectId ||
                records.get(key)?.value.comparisonId !== row.id,
            )
          )
            throw Error("对比分支引用不完整");
          if (
            value.adoptedVersionId &&
            !taskIds.includes(records.get(value.adoptedVersionId)?.value.taskId)
          )
            throw Error("对比采纳引用不完整");
        }
        if (row.kind === "task" && value.comparisonId) {
          if (records.get(value.comparisonId)?.kind !== "comparison")
            throw Error("任务对比引用不存在");
          for (const key of value.sourceVersionIds ?? [])
            if (records.get(key)?.kind !== "version")
              throw Error("整合来源引用不存在");
        }
        if (row.kind === "task" || row.kind === "comparison")
          for (const f of value.baselineFiles ?? []) {
            if (
              !allowed(`artifacts/${row.id}/${f.path}`) ||
              digest(Buffer.from(f.content)) !== f.hash
            )
              throw Error("公共起点文件校验失败");
          }
        if (row.kind === "comparison_comment") {
          const comparison = records.get(value.comparisonId)?.value;
          if (
            !comparison ||
            (value.versionIds ?? []).some(
              (key: string) =>
                ![
                  ...comparison.branchIds,
                  ...comparison.integrationIds,
                ].includes(records.get(key)?.value.taskId),
            )
          )
            throw Error("评论引用不完整");
        }
        if (["qoder_attempt","zcode_attempt"].includes(row.kind)) {
          const suite = records.get(value.suiteId), request = records.get(value.requestId), task = records.get(value.taskId);
          if (suite?.kind !== row.kind.replace('_attempt','_acceptance') || task?.kind !== "task" ||
            task.value.projectId !== suite.value.projectId || request?.kind !== "execution_request" ||
            request.value.taskId !== value.taskId || request.value.data.requestId !== value.clientRequestId ||
            !["answer","document","code","review"].includes(value.step))
            throw Error("Qoder 尝试引用不完整");
          if (value.previousAttemptId) {
            const previous = records.get(value.previousAttemptId);
            if (previous?.kind !== row.kind || previous.value.suiteId !== value.suiteId || previous.value.step !== value.step || previous.value.id === value.id)
              throw Error("Qoder 尝试历史引用不完整");
          }
        }
        if (["qoder_acceptance","zcode_acceptance"].includes(row.kind)) {
          const connection = records.get(value.connectionId), project = records.get(value.projectId);
          if (connection?.kind !== "agent_connection" || connection.value.agent !== (row.kind==='zcode_acceptance'?'zcode':'qoder-cn') ||
            connection.value.ownerId !== value.ownerId || project?.kind !== "project" || project.value.ownerId !== value.ownerId)
            throw Error("Qoder 验收归属引用不完整");
          for (const [stepName, step] of Object.entries(value.steps ?? {}) as [string, any][]) {
            const task = records.get(step.taskId), request = records.get(step.requestId);
            if (task?.kind !== "task" || task.value.projectId !== value.projectId || request?.kind !== "execution_request" ||
              request.value.taskId !== step.taskId || request.value.data.requestId !== step.clientRequestId)
              throw Error("Qoder 验收步骤引用不完整");
            if (step.attemptId) {
              const attempt = records.get(step.attemptId);
              if (attempt?.kind !== row.kind.replace('_acceptance','_attempt') || attempt.value.suiteId !== value.id || attempt.value.step !== stepName || attempt.value.requestId !== step.requestId || attempt.value.taskId !== step.taskId)
                throw Error("Qoder 当前尝试引用不完整");
            }
          }
          if (value.exportCheck) {
            const exported = records.get(value.exportCheck.exportId), version = records.get(value.exportCheck.versionId);
            if (exported?.kind !== "export" || exported.value.versionId !== value.exportCheck.versionId ||
              version?.kind !== "version" || version.value.hash !== value.exportCheck.hash)
              throw Error("Qoder 验收导出证据引用不完整");
          }
        }
        if (row.kind === "project" && value.currentContextVersionId) {
          const context = records.get(value.currentContextVersionId);
          if (
            context?.kind !== "context_version" ||
            context.value.projectId !== row.id
          )
            throw Error("项目正式上下文引用不完整");
        }
        if (row.kind === "project" && value.importSnapshotId) {
          const snapshot = records.get(value.importSnapshotId);
          if (snapshot?.kind !== "import_snapshot" || snapshot.value.projectId !== row.id)
            throw Error("导入工程归属引用不完整");
        }
        if (row.kind === "import_snapshot") {
          if (records.get(value.projectId)?.kind !== "project" ||
            records.get(value.projectId)?.value.importSnapshotId !== row.id)
            throw Error("导入快照项目引用不完整");
          const fileKeys = new Set<string>();
          for (const file of value.files ?? []) {
            if (!importedRelative(file.path) || fileKeys.has(file.path) ||
              !["text", "asset"].includes(file.kind) ||
              !names.has(`imports/${row.id}/${file.path}`) ||
              digest(await readFile(join(target, "imports", row.id, file.path))) !== file.hash)
              throw Error("导入快照文件校验失败");
            fileKeys.add(file.path);
          }
          if (digest(Buffer.from(JSON.stringify((value.files ?? []).map((f: any) => ({ path: f.path, hash: f.hash }))))) !== value.rootHash)
            throw Error("导入快照清单校验失败");
        }
        if (row.kind === "personal_chat_preference") {
          const project = records.get(value.projectId), connection = records.get(value.connectionId);
          if (project?.kind !== "project" || project.value.ownerId !== value.userId ||
            connection?.kind !== "agent_connection" || connection.value.ownerId !== value.userId)
            throw Error("个人默认 AI 引用不完整");
        }
        if (row.kind === "project_transition" && records.get(value.projectId)?.kind !== "project")
          throw Error("项目转换记录引用不完整");
        if (row.kind === "context_proposal") {
          if (records.get(value.projectId)?.kind !== "project")
            throw Error("上下文提议项目不存在");
          if (
            value.baseVersionId &&
            records.get(value.baseVersionId)?.kind !== "context_version"
          )
            throw Error("上下文提议基线不存在");
          if (
            value.publishedVersionId &&
            records.get(value.publishedVersionId)?.kind !== "context_version"
          )
            throw Error("上下文发布版本不存在");
        }
        if (row.kind === "context_version") {
          if (
            records.get(value.projectId)?.kind !== "project" ||
            records.get(value.proposalId)?.kind !== "context_proposal"
          )
            throw Error("正式上下文引用不完整");
        }
        if (row.kind === "handoff") {
          const task = records.get(value.taskId),
            baseTask = records.get(value.baseTaskId),
            version = records.get(value.baseVersionId);
          if (
            task?.kind !== "task" ||
            task.value.projectId !== value.projectId ||
            baseTask?.kind !== "task" ||
            baseTask.value.projectId !== value.projectId ||
            version?.kind !== "version" ||
            version.value.taskId !== value.baseTaskId ||
            version.value.hash !== value.baseHash
          )
            throw Error("交接包引用不完整");
        }
        if (row.kind === "session_binding") {
          const task = records.get(value.taskId),
            connection = records.get(value.connectionId);
          if (
            task?.kind !== "task" ||
            task.value.projectId !== value.projectId ||
            connection?.kind !== "agent_connection" ||
            connection.value.ownerId !== value.ownerId
          )
            throw Error("会话实验绑定引用不完整");
        }
        if (row.kind === "task") {
          if (value.chatMessageId) {
            const message = records.get(value.chatMessageId);
            if (message?.kind !== "message" || message.value.projectId !== value.projectId ||
              message.value.authorId !== value.ownerId || value.kind !== "discussion")
              throw Error("个人对话消息引用不完整");
          }
          if (value.importSnapshotId) {
            const snapshot = records.get(value.importSnapshotId);
            if (snapshot?.kind !== "import_snapshot" || snapshot.value.projectId !== value.projectId ||
              (value.fileScope ?? []).some((path: string) => !snapshot.value.files.some((f: any) => f.path === path && f.kind === "text")))
              throw Error("任务导入范围引用不完整");
          }
          if (
            value.contextVersionId &&
            records.get(value.contextVersionId)?.kind !== "context_version"
          )
            throw Error("任务上下文引用不存在");
          if (
            value.handoffId &&
            records.get(value.handoffId)?.kind !== "handoff"
          )
            throw Error("任务交接包引用不存在");
          if (
            value.sessionBindingId &&
            records.get(value.sessionBindingId)?.kind !== "session_binding"
          )
            throw Error("任务会话绑定引用不存在");
          if (value.kind === "discussion") {
            if ((value.questionTargets ?? []).some((target: { requestId: string; connectionId: string }) => {
              const request = requestsByClientId.get(target.requestId);
              const connection = records.get(target.connectionId);
              return !request || request.taskId !== row.id || request.connectionId !== target.connectionId ||
                connection?.kind !== "agent_connection";
            })) throw Error("讨论提问的执行请求引用不完整");
            if ((value.answerIds ?? []).some((id: string) => records.get(id)?.kind !== "discussion_answer" || records.get(id)?.value.projectId !== value.projectId))
              throw Error("讨论引用的 AI 回答不存在");
          }
        }
        if (row.kind === "discussion_answer") {
          const task = records.get(value.taskId), run = records.get(value.runId);
          if (task?.kind !== "task" || task.value.kind !== "discussion" ||
            task.value.projectId !== value.projectId || run?.kind !== "run" ||
            run.value.taskId !== value.taskId || run.value.state !== "succeeded")
            throw Error("AI 回答的任务或运行引用不完整");
        }
      }
      const hasTimeline = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_entries'").get();
      if (hasTimeline) {
        const entries = db.prepare("SELECT project_id,kind,object_id FROM conversation_entries").all() as {
          project_id: string; kind: string; object_id: string;
        }[];
        for (const entry of entries) {
          const object = records.get(entry.object_id);
          const expected = entry.kind === "message" ? "message" : entry.kind === "answer" ? "discussion_answer" : "task";
          if (!object || object.kind !== expected || object.value.projectId !== entry.project_id ||
            !["message", "question", "answer", "task"].includes(entry.kind))
            throw Error("聊天时间线引用不完整");
        }
      }
      db.prepare(
        "DELETE FROM objects WHERE kind IN ('session','bootstrap','product_inspection','browser_environment','social_work_preview','social_work_result','social_attachment_upload') OR (kind='social_attachment' AND json_extract(body,'$.state')!='bound')",
      ).run();
      revokeGatewayCredentials(db);
      for (const kind of [
        "invitation",
        "execution_request",
        "run",
        "approval",
        "export",
        "agent_connection",
        "runtime_selection", "runtime_acceptance", "runtime_candidate_probe",
        "session_binding",
        "device_pairing", "execution_device", "device_execution",
        "work_goal", "goal_grant", "pending_question", "usage_snapshot", "browser_verification",
        "friend_request", "social_invitation", "social_history_request", "account_invitation", "project_user_invitation",
        "agent_gateway_job", "execution_delegation", "execution_control", "deepseek_account_authorization",
      ]) {
        const objects = db
          .prepare("SELECT id,body FROM objects WHERE kind=?")
          .all(kind) as { id: string; body: string }[];
        for (const object of objects) {
          const value = JSON.parse(object.body);
          if (kind === 'deepseek_account_authorization') {
            if(value.state!=='saved')value.state='expired';
            delete value.credentialId;value.mayBeRunning=false;
          } else if (kind === 'execution_delegation') {
            value.revokedAt = new Date().toISOString();
          } else if (kind === 'execution_control') {
            value.controllerId = value.ownerId; value.revision += 1;
            value.updatedAt = new Date().toISOString();
          } else if (kind === "agent_gateway_job") {
            if (value.state === "pending") value.state = "cancelled";
            else if (value.state === "claimed") value.state = "unknown";
            else continue;
            value.updatedAt = new Date().toISOString();
            value.reason = "从备份恢复；外部授权已撤销，任务不会自动重试";
          } else if (["friend_request", "social_invitation", "social_history_request", "project_user_invitation"].includes(kind) && value.state === "pending") {
            value.state = "cancelled"; value.decidedAt = new Date().toISOString();
          } else if (kind === "account_invitation" && value.state === "pending") {
            value.state = "revoked"; value.tokenHash = "";
          } else if (kind === "device_execution") {
            value.state = value.state === "started" ? "unknown" : value.state === "offered" ? "closed" : value.state;
            value.epoch = "";
            value.expiresAt = 0;
          } else if (kind === "device_pairing") {
            value.closed = true;
            value.tokenHash = "";
            value.epoch = "";
          } else if (kind === "execution_device") {
            value.state = "revoked";
            value.tokenHash = "";
            delete value.seenEpoch;
          } else if (kind === "goal_grant") value.revokedAt = new Date().toISOString();
          else if (kind === "browser_verification") {
            if(["running","stopping"].includes(value.state)) {value.state="unknown";value.failure="从备份恢复；不重开浏览器或模型，需核实运行";}
            if(value.state==="prepared") {value.state="stopped";value.failure="从备份恢复，旧浏览器授权失效，请重新预览";}
          }
          else if (kind === "work_goal" && value.state !== "ready") { value.state="paused"; value.pauseRequested=true; value.reason="从备份恢复，须核实状态并重新授权"; }
          else if (kind === "pending_question" && value.state === "pending") value.state="expired";
          else if (kind === "usage_snapshot") value.stale=true;
          else if(kind==='runtime_selection') value.state='needs-recheck';
          else if(kind==='runtime_acceptance') value.state='closed';
          else if(kind==='runtime_candidate_probe') value.invalidatedAt=new Date().toISOString();
          else if (kind === "agent_connection") {
            value.health = "unchecked";
            if(value.runtimeAcceptanceId)value.state='disabled';
            delete value.checkedAt;
            delete value.deviceGrant;
            if (["qoder-cn","zcode"].includes(value.agent)) {
              value.releaseState = "verification_only";
              delete value.verificationFingerprint;
            }
          } else if (kind === "session_binding") {
            value.status = "needs_recheck";
            value.failureReason = "从备份恢复；会话缓存不随备份迁移";
            delete value.externalSessionId;
            delete value.externalTurnId;
          } else if (kind === "invitation" && value.state === "pending")
            value.state = "revoked";
          else if (kind === "execution_request" && value.state === "pending")
            value.state = "expired";
          else if (
            kind === "run" &&
            ["queued", "running", "waiting_approval", "stopping"].includes(
              value.state,
            )
          ) {
            value.state = "unknown";
            value.error = "从备份恢复；外部状态待核实，未自动重试";
          } else if (kind === "approval" && value.state === "pending")
            value.state = "expired";
          else if (kind === "export") {
            const folder = restoredExportFolder(value.path);
            const prefix = `exports/${folder}/`;
            const backedFiles = manifest.files.filter(
              (file: { path: string; hash: string }) =>
                file.path.startsWith(prefix),
            );
            value.originalPath ??= value.path;
            if (backedFiles.length) {
              value.path = join(target, "exports", folder);
              value.files = backedFiles.map(
                (file: { path: string; hash: string }) => ({
                  path: file.path.slice(prefix.length),
                  hash: file.hash,
                }),
              );
              value.available = true;
            } else value.available = false;
          } else continue;
          db.prepare("UPDATE objects SET body=? WHERE kind=? AND id=?").run(
            JSON.stringify(value),
            kind,
            object.id,
          );
        }
      }
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  } finally {
    db.close();
  }
  // COMMIT/close covers SQLite's own transaction, not copied documents or the
  // new directory entry. Do not let the activation checkpoint outrun them.
  await offline(target);
  await persistCopiedFiles(target,names,durableDirectories);
  return target;
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const root = resolve(process.env.RELAY_DATA_DIR ?? ".local");
  const mode = process.argv[2];
  if (mode === "backup") {
    const target = resolve(
      process.argv[3] ??
        join(root, "backups", new Date().toISOString().replace(/[:.]/g, "-")),
    );
    console.log("备份完成：" + (await backup(root, target)));
  } else if (mode === "restore") {
    if (!process.argv[3] || !process.argv[4])
      throw Error("用法：npm run restore -- <备份目录> <不存在的新数据目录>");
    console.log(
      "恢复完成：" +
        (await restore(resolve(process.argv[3]), resolve(process.argv[4]))),
    );
  } else throw Error("未知命令");
}
