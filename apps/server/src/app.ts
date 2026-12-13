import Fastify from "fastify";
import cookie from "@fastify/cookie";
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import serveStatic from "@fastify/static";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { z } from "zod";
import { Engine, startSchema, controlledSkill } from "./engine.js";
import { hash } from "./files.js";
import { collect, fileHash } from "./files.js";
import { join } from "node:path";
import { Auth } from "./auth.js";
import { preparePrivateBootstrap } from "./friends-bootstrap.js";
import { Collab } from "./collab.js";
import { Social } from './social.js';
import { socialRoutes } from './social-routes.js';
import { SocialAttachments, registerSocialAttachmentRoutes } from './social-attachments.js';
import { SocialWork, socialWorkRoutes } from './social-work.js';
import { AccountInvitations, registerAccountInvitationRoutes } from './account-invitations.js';
import { registerAgentGatewayRoutes } from './agent-gateway-routes.js';
import { DEFAULT_SOCIAL_LIMITS, type SocialLimits } from './social-limits.js';
import { Connections } from "./connections.js";
import { configureRuntimeIntegration } from './runtime-integration.js';
import {createRuntimeAcceptance,type RuntimeAcceptance} from './runtime-acceptance.js';
import { UpstreamUpdates } from './upstream-updates.js';
import {scheduleUpstreamChecks} from './upstream-schedule.js';
import { ConnectionSetup } from "./connection-setup.js";
import { ConnectionOnboarding } from './connection-onboarding.js';
import { Devices } from './devices.js';
import { registerDeviceRoutes } from './device-routes.js';
import {DeviceConnections} from './device-connections.js';
import {createDeviceCoordinator} from './device-coordinator.js';
import { ApiConnections } from "./api-connections.js";
import { DeepSeekConnections } from './deepseek-connections.js';
import { DeepSeekAccountConnections, type DeepSeekAccountServices } from './deepseek-account-connections.js';
import { ConnectionRemoval } from "./connection-removal.js";
import type { ManagedConnection } from "../../../packages/contracts/src/connection-management.js";
import { QoderAcceptance } from "./qoder-acceptance.js";
import { checkZCodeConnection } from './zcode-connections.js';
import type { Run } from "../../../packages/contracts/src/index.js";
import { Comparisons } from "./comparisons.js";
import { Engineering } from "./engineering.js";
import {ArtifactEditing} from './artifact-editing.js';
import { Discussion } from "./discussion.js";
import { ImportedProjects } from "./imported-projects.js";
import { Skills } from "./skills.js";
import { Plans } from "./plans.js";
import { Goals } from "./goals.js";
import { Usage } from "./usage.js";
import { ProjectLibraryManager } from "./project-library.js";
import { PendingInbox } from "./pending-inbox.js";
import { SharedDrafts, registerSharedDraftRoutes } from './shared-drafts.js';
import { LocalWorkspaces } from './local-workspaces.js';
import type { ExecutionControl, ExecutionDelegation } from '../../../packages/contracts/src/execution-control.js';
import {registerBackupReceiptRoutes} from './backup-receipt-routes.js';
import type {BackupReceipts} from './backup-receipts.js';
import { assertProjectActive } from "./project-state.js";
import { projectWorkRoutes } from "./project-work-routes.js";
import { workConversationRoutes } from "./work-conversation-routes.js";
import { assertWorkTaskWriter, assertProjectAIWriter, canSaveDocumentVersion } from "./work-access.js";
import { inspectZCode } from "../../worker/src/zcode-inspection.js";
import { inspectZCodeDeployment } from "../../worker/src/zcode-deployment.js";
import { fileURLToPath } from "node:url";
import { inspectQoderCN } from "../../worker/src/qoder-inspection.js";
import { checkQoderCN } from "../../worker/src/qoder-process.js";
import { BoundedRateLimiter, friendsHostRoute, localServiceProfile, loginAccountKey, validateServiceRequest, type ServiceProfile } from "./service-profile.js";
import { registerExportDownloadRoute } from "./export-download.js";
import type {
  AgentProductStatus,
  Project,
  Task,
  SubscriptionUsage,
} from "../../../packages/contracts/src/index.js";
const apiLikeUrl = (raw: string) => {
  try {
    return decodeURIComponent(raw.split("?", 1)[0]).startsWith("/api/");
  } catch {
    return true;
  }
};
export async function createApp(
  engine: Engine,
  port = 4317,
  testBootstrapToken?: string,
  webRoot?: string,
  profile: ServiceProfile = localServiceProfile(port),
  limits: SocialLimits = DEFAULT_SOCIAL_LIMITS,
  services: {backups?:BackupReceipts;deepseekAccounts?:DeepSeekAccountServices} = {},
) {
  if (profile.mode !== engine.serviceMode) throw Error("服务模式与执行器模式不一致，已拒绝启动");
  const dist = engine.simulated && webRoot ? resolve(webRoot) : resolve("apps/web/dist");
  if (profile.mode === "friends" && existsSync(dist)) {
    const tokenRelative = relative(realpathSync(dist), join(realpathSync(engine.root), "bootstrap-token"));
    if (tokenRelative !== ".." && !tokenRelative.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) && !isAbsolute(tokenRelative))
      throw Error("网站文件目录不能包含云端私有初始化凭证，已拒绝启动");
  }
  const app = Fastify({
    logger: false,
    bodyLimit: 300000,
    forceCloseConnections: true,
  });
  const styleNonces=new WeakMap<object,string>();
  app.addHook('onSend',async(req,reply,payload)=>{
    const nonce=styleNonces.get(req);
    if(!nonce||apiLikeUrl(req.url)||!String(reply.getHeader('content-type')??'').includes('text/html'))return payload;
    reply.removeHeader('content-length');
    const inject=(html:string)=>html.replace(/<head(?:\s[^>]*)?>/i,match=>`${match}<meta name="tongzhou-style-nonce" content="${nonce}">`);
    if(typeof payload==='string')return inject(payload);
    if(Buffer.isBuffer(payload))return Buffer.from(inject(payload.toString('utf8')));
    if(payload&&typeof (payload as any)[Symbol.asyncIterator]==='function')return Readable.from((async function*(){
      let prefix=Buffer.alloc(0),injected=false;
      for await(const chunk of payload as any){
        if(injected){yield chunk;continue;}
        prefix=Buffer.concat([prefix,Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk)]);
        if(/<head(?:\s[^>]*)?>/i.test(prefix.toString('utf8'))||prefix.length>=16384){yield Buffer.from(inject(prefix.toString('utf8')));prefix=Buffer.alloc(0);injected=true;}
      }
      if(prefix.length)yield Buffer.from(inject(prefix.toString('utf8')));
    })());
    return payload;
  });
  await app.register(cookie);
  const auth = new Auth(engine.store, Date.now, 10000, limits.maxAccounts);
  const collab = new Collab(engine, auth, limits.maxProjectMembers);
  const controlTimer=setInterval(()=>collab.controls.sweep(),1000);
  controlTimer.unref();
  app.addHook('onClose',async()=>clearInterval(controlTimer));
  const social = new Social(engine.store, auth, engine.bus, limits);
  const socialAttachments = new SocialAttachments(engine.store, social);
  social.attachments = socialAttachments;
  const socialWork = new SocialWork(collab, social, socialAttachments);
  social.workCards = {validate: socialWork.card.bind(socialWork), view: socialWork.cardView.bind(socialWork)};
  const accountInvitations = new AccountInvitations(auth, limits);
  const projectLibrary = new ProjectLibraryManager(collab);
  const connections = new Connections(engine, collab);
  const runtimeReleases = configureRuntimeIntegration(engine, connections);
  await runtimeReleases.startupCheck();
  const runtimeAcceptance = createRuntimeAcceptance(engine,connections,runtimeReleases);
  const checkConnection = connections.check.bind(connections);
  connections.check = async (id,actor) => {
    const checked=await checkConnection(id,actor);
    if(!engine.simulated)await runtimeReleases.recordChecked(actor,id);
    return engine.simulated?checked:connections.get(id,actor);
  };
  const updates = new UpstreamUpdates({
    isOwner: actor => actor === 'local-owner' && engine.store.all<{id:string;disabledAt?:string}>('user').some(u => u.id === actor&&!u.disabledAt),
    currentVersion: () => {
      for(const location of ['../../../release-manifest.json','../../../../release-manifest.json'])try {
        const value = JSON.parse(readFileSync(fileURLToPath(new URL(location, import.meta.url)), 'utf8'));
        if (value.format === 'tongzhou-platform-release' && typeof value.version === 'string' && /^[a-f0-9]{64}$/.test(value.sourceHash))
          return {version:value.version,sourceDigest:value.sourceHash,provenance:'active-release' as const,platform:engine.hostPlatform as 'darwin'|'win32'|'linux',arch:process.arch};
      } catch { /* Development source has no release receipt. */ }
      return {version:null,sourceDigest:null,provenance:'development-source' as const,platform:['darwin','win32','linux'].includes(engine.hostPlatform)?engine.hostPlatform as 'darwin'|'win32'|'linux':'other' as const,arch:process.arch};
    },
    cacheFile: engine.simulated ? undefined : join(engine.root,'data','upstream-updates.json'),
  });
  const stopUpstreamChecks=scheduleUpstreamChecks(()=>updates.refresh('local-owner',{}),!engine.simulated);
  app.addHook('onClose',async()=>stopUpstreamChecks());
  const apiConnections = new ApiConnections(connections);
  const deepseekConnections = new DeepSeekConnections(connections);
  const deepseekAccounts = new DeepSeekAccountConnections(deepseekConnections,services.deepseekAccounts);
  app.addHook('onClose',async()=>deepseekAccounts.close());
  const connectionRemoval = new ConnectionRemoval(connections);
  const qoderAcceptance = new QoderAcceptance(connections);
  const zcodeAcceptance = new QoderAcceptance(connections,'zcode');
  const engineering = new Engineering(engine, collab);
  const artifactEditing = new ArtifactEditing(engine,collab);
  const comparisons = new Comparisons(engine, collab, engineering);
  const discussion = new Discussion(engine, collab, connections, engineering);
  const imported = new ImportedProjects(engine, collab);
  const skills = new Skills(collab), plans = new Plans(collab), goals = new Goals(collab), usage = new Usage(collab);
  app.addHook("onClose", async () => { usage.close(); goals.close(); });
  const privateBootstrap = profile.mode === "friends"
    ? preparePrivateBootstrap(auth, engine.root, engine.simulated ? testBootstrapToken : undefined)
    : undefined;
  if (privateBootstrap?.tokenFilePath) {
    console.log(`首次建号凭证已保存到服务器私有文件：${privateBootstrap.tokenFilePath}`);
  } else if (profile.mode === "local") {
    const bootstrapToken = auth.prepareBootstrap(engine.simulated ? testBootstrapToken : undefined);
    if (bootstrapToken) console.log(`首次初始化凭证（只在本机终端显示）：${bootstrapToken}`);
  }
  const { hosts, origins } = profile;
  const sessionCookieName = profile.sessionCookieName ?? "relay_session";
  const publicLimiter = new BoundedRateLimiter();
  const clientIp = (req: any): string => validateServiceRequest(profile, req);
  const identity = (req: any) => auth.session(req.cookies[sessionCookieName]);
  const userId = (req: any) => {
    const session = identity(req);
    if (!session) throw Object.assign(Error("请先登录"), { statusCode: 401 });
    return session.user.id;
  };
  const publicRoutes = new Set([
    "/api/bootstrap-status",
    "/api/bootstrap",
    "/api/login",
    "/api/invitations/preview",
    "/api/invitations/accept",
    "/api/account-invitations/preview",
    "/api/account-invitations/accept",
  ]);
  const setSession = (reply: any, token: string) =>
    reply.setCookie(sessionCookieName, token, {
      httpOnly: true,
      secure: profile.mode === "friends",
      sameSite: "strict",
      path: "/",
      maxAge: 86400,
    });
  const detailFor = (taskId: string, actor: string) => {
    collab.task(taskId, actor);
    const detail = { ...engine.detail(taskId), canSaveManualVersion: canSaveDocumentVersion(engine.store, collab.task(taskId, actor), actor) };
    return actor === "local-owner"
      ? detail
      : {
          ...detail,
          runs: detail.runs.map(
            ({ externalSessionId, externalTurnId, ...run }) => run,
          ),
          events: detail.events.map((event, index) => ({
            ...event,
            seq: index + 1,
          })),
        };
  };
  app.addHook("onRequest", async (req, reply) => {
    const nonce=randomBytes(18).toString('base64');styleNonces.set(req,nonce);
    reply
      .header("X-Content-Type-Options", "nosniff")
      .header("X-Frame-Options", "DENY")
      .header("Referrer-Policy", "no-referrer")
      .header("Cache-Control", "no-store");
    reply.header(
      "Content-Security-Policy",
      `default-src 'self'; script-src 'self'; style-src 'self' 'nonce-${nonce}'; style-src-attr 'unsafe-inline'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; object-src 'none'`,
    );
    validateServiceRequest(profile, req);
    if (profile.mode === "friends") reply.header("Strict-Transport-Security", "max-age=86400");
    // The router can decode an encoded path before matching a route. Use its
    // matched route, not the raw URL, for the authentication boundary.
    const apiRoute = req.routeOptions.url?.startsWith("/api/") ?? false;
    if (apiRoute) {
      // Only explicitly registered machine endpoints use their own short-lived
      // enrollment / bearer checks. Browser owner routes retain cookie + CSRF.
      if (req.routeOptions.config.agentMachine) return;
      if (publicRoutes.has(req.routeOptions.url ?? "")) {
        if (profile.mode === "friends" && !publicLimiter.take(`public:${clientIp(req)}`, 120, 60_000))
          return reply.code(429).header("Retry-After", "60").send({ error: "请求过多，请稍后重试" });
        if (profile.mode === "friends" && req.method === "POST" && !publicLimiter.take(`public-write:${clientIp(req)}`, 30, 15 * 60_000))
          return reply.code(429).header("Retry-After", "900").send({ error: "尝试过多，请稍后再试" });
        return;
      }
      const current = identity(req);
      if (!current) return reply.code(401).send({ error: "请先登录" });
      if (
        !["GET", "HEAD", "OPTIONS"].includes(req.method) &&
        !auth.csrfValid(current.record, req.headers["x-relay-csrf"])
      )
        return reply.code(403).send({ error: "请求校验失败" });
    }
  });
  app.setErrorHandler((e: any, _req, reply) => {
    if (profile.mode === "friends" && (typeof e.code === "string" || e instanceof TypeError || (e.statusCode ?? 0) >= 500)) {
      const status = Number.isInteger(e.statusCode) && e.statusCode >= 400 && e.statusCode <= 499 ? e.statusCode : 500;
      return reply.code(status).send({ error: status === 413 ? "输入超过允许大小" : status >= 500 ? "服务暂不可用，请稍后重试" : "输入不符合要求" });
    }
    reply
      .code(e instanceof z.ZodError ? 400 : (e.statusCode ?? 400))
      .send({ error: e instanceof z.ZodError ? "输入不符合要求" : e.message });
  });
  app.addHook("preHandler", async req => {
    const route = req.routeOptions.url ?? "";
    if(req.method==='POST'&&(route.startsWith('/api/connections/')||route.startsWith('/api/model-api/connections/'))){
      const id=(req.params as any)?.id;
      if(typeof id==='string'&&engine.store.all<any>('agent_connection').some(c=>c.id===id&&c.runtimeAcceptanceId))throw Object.assign(Error('候选入口只用于专用验收，不能从普通连接接口修改或检查'),{statusCode:403});
    }
    if (route === '/api/agents/check' ||
        route.startsWith('/api/agent-products/') || route.startsWith('/api/qoder-acceptance') || route.startsWith('/api/zcode-acceptance'))
      engine.assertNativeHost();
    if (profile.mode === "friends") {
      if (friendsHostRoute(route)) throw Object.assign(Error("内测服务关闭主机接入与本机维护；请使用已配对的执行设备"), { statusCode: 403 });
      const connectionId = (req.params as any)?.id ?? (req.body as any)?.id ?? (req.body as any)?.connectionId;
      if ((route.startsWith("/api/connections/") || route === "/api/connection-setup/check" || route === "/api/connection-setup/apply") && typeof connectionId === "string") {
        const connection = engine.store.all<any>("agent_connection").find(c => c.id === connectionId);
        if (connection && (!connection.deviceLocalConnectionId || !connection.deviceId || connection.deviceId === "local-mac"))
          throw Object.assign(Error("内测服务不管理或查询服务器主机 AI"), { statusCode: 403 });
      }
      if (route === "/api/login" && typeof (req.body as any)?.username === "string" &&
          !publicLimiter.take(`login-account:${loginAccountKey((req.body as any).username)}`, 10, 15 * 60_000))
        throw Object.assign(Error("尝试过多，请稍后再试"), { statusCode: 429 });
    }
    // A targeted invitation is explicitly accessible before project membership.
    // Its own handler validates sender, recipient, current friendship and capacity.
    if (req.method === "GET" || !route.startsWith("/api/") || !identity(req) || route === "/api/project-library" || route === "/api/projects/:id/manage" || route.startsWith('/api/social/project-invitations/:id/')) return;
    // Resolve server-owned resource ancestry rather than trusting a browser's
    // project ID. Encoded URLs use the router's decoded params as well.
    const params = req.params as Record<string, string>, body = req.body as Record<string, unknown> | undefined;
    const findProject = (key: string, seen = new Set<string>()): string | undefined => {
      if (seen.has(key)) return; seen.add(key);
      const row = engine.store.db.prepare("SELECT kind,body FROM objects WHERE id=?").get(key) as {kind: string; body: string} | undefined;
      if (!row) return;
      if (row.kind === "project") return key;
      const value = JSON.parse(row.body);
      if (typeof value.projectId === "string") return value.projectId;
      for (const ref of [value.taskId, value.runId, value.goalId, value.conversationId]) if (typeof ref === "string") {
        const project = findProject(ref, seen); if (project) return project;
      }
    };
    const keys = [...Object.values(params ?? {}), ...(typeof body?.projectId === "string" ? [body.projectId] : [])];
    for (const key of keys) { const project = findProject(key); if (project) { collab.project(project, userId(req)); assertProjectActive(engine.store, project); } }
  });
  registerExportDownloadRoute(app, engine, collab, userId);
  registerAgentGatewayRoutes(app, engine, collab, userId, profile, port);
  if(services.backups)await registerBackupReceiptRoutes(app,services.backups,{hosts,origins,authorize:async(req,scope)=>{
    if(scope==='backup:confirm'&&!req.headers.cookie)return services.backups!.authorizeSignedConfirm(req);
    const current=identity(req);if(!current)throw Object.assign(Error('请先登录'),{statusCode:401});
    if(scope==='backup:confirm'&&!auth.csrfValid(current.record,req.headers['x-relay-csrf']))throw Object.assign(Error('请求校验失败'),{statusCode:403});
    return {userId:current.user.id,csrf:current.record.csrf};
  }});
  app.get('/api/backups/status',req=>services.backups?services.backups.status(userId(req)):{configured:false,items:[],counts:{generated:0,received:0,restored:0,confirmed:0},bytes:{total:null,pending:null,confirmed:null},last:{generatedAt:null,receivedAt:null,restoredAt:null}});
  const sharedDrafts=new SharedDrafts({store:engine.store,auth,collab,profile,seedDocument:taskId=>{
    const detail=engine.detail(taskId);
    const version=detail.versions.find(v=>v.id===detail.task.adoptedVersionId)??detail.versions.filter(v=>!v.partial).at(-1);
    const content=version?.files.find(f=>f.path==='document.md')?.content??'';
    return {content,parentVersionId:version?.id,hash:hash(content)};
  }});
  sharedDrafts.attach(app.server);
  registerSharedDraftRoutes(app,sharedDrafts,{userId,sessionToken:req=>req.cookies[sessionCookieName]??''});
  const checkDraftAccess=()=>sharedDrafts.revalidate();
  engine.bus.on('authorization-changed',checkDraftAccess);
  // Fastify waits for upgraded sockets before onClose. Drain them first so
  // normal shutdown can reach onClose and release the collaboration runtime.
  app.addHook('preClose',async()=>{await sharedDrafts.freezeAndFlush();});
  app.addHook('onClose',async()=>{engine.bus.off('authorization-changed',checkDraftAccess);await sharedDrafts.close();});
  app.post('/api/tasks/:id/shared-draft/publish',async req=>{
    const taskId=(req.params as any).id,actor=userId(req);
    const expected=z.object({revision:z.number().int().nonnegative(),stateVector:z.string().max(65536)}).strict().parse(req.body);
    const snapshot=sharedDrafts.snapshot(taskId,actor,expected);
    // Fixed manual version is the only AI input; shared edits keep moving independently.
    const version=await engine.manualVersion(taskId,snapshot.content,actor,snapshot.parentVersionId);
    return {snapshotId:snapshot.id,version};
  });
  registerAccountInvitationRoutes(app, accountInvitations, {userId,identity,setSession});
  socialRoutes(app, social, userId, req => identity(req)?.user.id);
  socialWorkRoutes(app, socialWork, userId);
  await registerSocialAttachmentRoutes(app, socialAttachments, userId);
  app.get("/api/project-library", async req => projectLibrary.snapshot(userId(req)));
  app.post("/api/project-library", async req => projectLibrary.update(userId(req), req.body));
  app.post("/api/projects/:id/manage", async req => projectLibrary.manage((req.params as any).id, userId(req), req.body));
  const projectWork = projectWorkRoutes(app, collab, userId);
  const devices=new Devices(engine.store,Date.now,()=>engine.bus.emit('authorization-changed'));
  const localWorkspaces=new LocalWorkspaces(engine,collab,devices);
  const deviceCoordinator=createDeviceCoordinator(engine,devices,localWorkspaces);
  app.addHook('onClose',async()=>deviceCoordinator.close());
  await registerDeviceRoutes(app,devices,{hosts,origins,clientIp,session:req=>{
    const current=identity(req);return current?{userId:current.user.id,csrf:current.record.csrf}:undefined;
  }},deviceCoordinator.dispatch,new DeviceConnections(engine.store,devices,id=>engine.acknowledgeStopped(id)),new ConnectionOnboarding(engine,devices,profile),localWorkspaces);
  app.get('/api/local-workspaces',req=>localWorkspaces.list(userId(req)));
  app.post('/api/tasks/:id/local-workspace',req=>localWorkspaces.bind((req.params as any).id,userId(req),req.body));
  const setup = new ConnectionSetup(connections);
  app.get('/api/connection-setup',async req=>setup.list(userId(req)));
  app.get('/api/connection-setup/preferences',async req=>setup.export(userId(req)));
  app.post('/api/connection-setup/check',async req=>setup.check(z.object({id:z.string().max(150)}).strict().parse(req.body).id,userId(req)));
  app.post('/api/connection-setup/preview',{bodyLimit:32768},async req=>setup.preview(userId(req),req.body));
  app.post('/api/connection-setup/apply',async req=>setup.apply(userId(req),req.body));
  workConversationRoutes(app, collab, connections, userId);
  app.get("/api/bootstrap-status", async () => ({
    needed: auth.bootstrapNeeded(),
  }));
  app.post("/api/bootstrap", async (req, reply) => {
    const d = z
      .object({
        token: z.string().max(100),
        username: z.string(),
        password: z.string(),
      })
      .parse(req.body);
    const result = auth.bootstrap(d.token, d.username, d.password);
    try { privateBootstrap?.consume(); }
    catch { console.warn("首个账号已创建；私有初始化凭证文件清理待核实，请检查服务器。原凭证已失效。"); }
    setSession(reply, result.token);
    return { user: result.user, csrf: result.csrf };
  });
  app.post("/api/login", async (req, reply) => {
    const d = z
      .object({ username: z.string().max(100), password: z.string().max(256) })
      .parse(req.body);
    const result = auth.login(d.username, d.password, clientIp(req));
    setSession(reply, result.token);
    return { user: result.user, csrf: result.csrf };
  });
  app.get("/api/session", async (req) => {
    const current = identity(req)!;
    return {
      user: auth.selfUser(current.user),
      csrf: current.record.csrf,
      simulated: engine.simulated,
      serviceMode: profile.mode,
    };
  });
  app.post("/api/account/workspace-names", async (req) => ({
    user: auth.updateWorkspaceNames(userId(req), req.body),
  }));
  app.post("/api/logout", async (req, reply) => {
    auth.revoke(req.cookies[sessionCookieName]);
    checkDraftAccess();
    reply.clearCookie(sessionCookieName, { path: "/", secure: profile.mode === "friends", httpOnly: true, sameSite: "strict" });
    return { done: true };
  });
  app.get("/api/home", async (req) => ({
    projects: collab.projects(userId(req)),
    tasks: engine.store
      .all<Task>("task")
      .filter((t) => collab.isMember(t.projectId, userId(req)))
      .reverse(),
    agents: profile.mode === "friends" || engine.hostPlatform === 'win32' ? [] :
      userId(req) === "local-owner"
        ? [engine.agentInfo("codex"), engine.agentInfo("hermes")]
        : [engine.agentInfo("codex"), engine.agentInfo("hermes")].map(
            ({ id, name, model, protocol, quotaGroup }) => ({
              id,
              name,
              model,
              protocol,
              quotaGroup,
            }),
          ),
    simulated: engine.simulated,
    usage: {
      runs: engine.store
        .all<any>("run")
        .filter((r) =>
          collab.isMember(collab.projectForTask(r.taskId).id, userId(req)),
        ).length,
      remaining: null,
      group: "gpt-subscription",
      subscription:
        profile.mode === "local" && engine.hostPlatform !== 'win32' && userId(req) === "local-owner"
          ? (engine.store.all<SubscriptionUsage>("usage")[0] ?? null)
          : null,
    },
    skill: { text: controlledSkill, hash: hash(controlledSkill) },
  }));
  app.post("/api/agents/check", async (req) => {
    if (userId(req) !== "local-owner")
      throw Object.assign(Error("无权检查执行入口"), { statusCode: 403 });
    for (const c of connections.list(userId(req)))
      if (c.state === "enabled") await connections.check(c.id, userId(req));
    return [engine.agentInfo("codex"), engine.agentInfo("hermes")];
  });
  app.post("/api/tasks", async (req) => {
    const data = z
      .object({
        projectId: z.string().optional(),
        kind: z.enum(["code", "document"]).optional(),
        sourceIds: z.array(z.string()).optional(),
        messageIds: z.array(z.string()).optional(),
        contextVersionId: z.guid().nullable().optional(),
        fileScope: z.array(z.string()).max(30).optional(),
      })
      .passthrough()
      .parse(req.body);
    const projectId = data.projectId ?? "todo-example";
    const project = collab.project(projectId, userId(req));
    assertProjectAIWriter(engine.store, projectId, userId(req));
    if (data.chatMessageId || data.conversationMode)
      throw Error("聊天问答请使用对应的对话入口");
    if (
      data.kind !== "document" &&
      (!project.importSnapshotId && (project.visibility === "shared" || userId(req) !== "local-owner"))
    )
      throw Error("共享项目仅开放文稿任务");
    if (data.kind === "document" || project.importSnapshotId)
      collab.validateTaskSources(
        projectId,
        data.sourceIds ?? [],
        data.messageIds ?? [],
      );
    const context = engineering.resolve(projectId, data.contextVersionId);
    const source = project.importSnapshotId ? imported.snapshot(projectId, userId(req)) : undefined;
    if (source && (data.kind ?? "code") !== "code") throw Error("导入工程目前只创建代码任务");
    if (!source && data.fileScope?.length) throw Error("此项目不是导入工程");
    const selected = source ? await imported.scope(source, data.fileScope ?? []) : undefined;
    collab.project(projectId, userId(req));
    assertProjectAIWriter(engine.store, projectId, userId(req));
    const task = engine.createTask(
      {
        ...data,
        contextVersionId: context?.id,
        fixedInput: context ? engineering.contextText(context) : undefined,
      },
      projectId,
      userId(req),
    );
    return source ? engine.store.put<Task>("task", {
      ...task, importSnapshotId: source.id, fileScope: selected!.map((f) => f.path), baselineFiles: selected,
    }) : task;
  });
  app.get("/api/tasks/:id", async (req) =>
    detailFor((req.params as any).id, userId(req)),
  );
  app.post("/api/tasks/:id/notes", async (req) => {
    collab.task((req.params as any).id, userId(req));
    return engine.addNote(
      (req.params as any).id,
      z.object({ text: z.string() }).parse(req.body).text,
    );
  });
  app.post("/api/tasks/:id/preview", async (req) => {
    assertWorkTaskWriter(engine.store, collab.task((req.params as any).id, userId(req)), userId(req));
    const p = engine.preview(
      (req.params as any).id,
      startSchema.parse(req.body), userId(req),
    );
    return {
      agent: p.agent,
      connectionId: p.connection.id,
      configVersion: p.connection.configVersion,
      input: p.input,
      model: p.model,
      skillHash: p.skillHash,
    };
  });
  app.post("/api/tasks/:id/runs", async (req) => {
    const t = collab.task((req.params as any).id, userId(req));
    assertWorkTaskWriter(engine.store,t,userId(req));
    const control = engine.store.all<ExecutionControl>('execution_control').find(item => item.projectId === t.projectId);
    if (control && control.controllerId !== userId(req))
      throw Object.assign(Error('请先收回项目操作权，再确认新的调用'), { statusCode: 409 });
    if(engine.store.all<RuntimeAcceptance>('runtime_acceptance').some(s=>s.taskId===t.id))throw Object.assign(Error('候选验收样本必须从专用请求预览并由所有者确认'),{statusCode:403});
    if (t.workConversationId) throw Error("AI 工作必须通过工作对话准备请求并由连接所有者确认");
    if (t.kind === "discussion") throw Error("问答请从项目聊天提交请求，由 AI 所有者确认");
    if (t.validationStep) throw Error("验收样本只能通过专用请求逐次确认，不接受直接启动");
    if (t.comparisonId) throw Error("对比任务请提交 AI 请求并单独确认启动");
    const p = engine.preview(t.id, startSchema.parse(req.body), userId(req));
    if (p.connection.ownerId !== userId(req))
      throw Object.assign(Error("请先提交 AI 请求，由所有者确认"), {
        statusCode: 403,
      });
    if (connections.checking) throw Error("接入检查中，请稍后启动");
    return engine.start(t.id, req.body, {
      requestedById: userId(req),
      confirmedById: userId(req),
    });
  });
  app.post("/api/runs/:id/stop", async (req) => {
    const run = engine.store.get<any>("run", (req.params as any).id);
    const project = collab.projectForTask(run.taskId);
    collab.project(project.id, userId(req));
    const connection = engine.store.get<any>(
      "agent_connection",
      run.connectionId ?? `agent-connection-${run.agent}`,
    );
    if (
      ![project.ownerId, run.requestedById, connection.ownerId].includes(
        userId(req),
      )
    )
      throw Object.assign(Error("无权停止"), { statusCode: 403 });
    await engine.stop((req.params as any).id);
    return { requested: true };
  });
  app.post("/api/runs/:id/acknowledge-stopped", async (req) => {
    const run = engine.store.get<any>("run", (req.params as any).id);
    const connection=engine.store.get<any>('agent_connection',run.connectionId);
    if(connection.deviceLocalConnectionId){
      if(connection.ownerId!==userId(req)||(run.executionOwnerId??run.confirmedById)!==userId(req))throw Object.assign(Error('由执行设备所有者核实停止'),{statusCode:403});
    }else collab.task(run.taskId, userId(req), true);
    const data = z.object({ confirmed: z.literal(true) }).parse(req.body);
    engine.acknowledgeStopped((req.params as any).id);
    return data;
  });
  app.post("/api/approvals/:id", async (req) => {
    const approval = engine.store.get<any>("approval", (req.params as any).id);
    const run = engine.store.get<any>("run", approval.runId);
    collab.task(run.taskId, userId(req));
    const connection = engine.store.get<any>(
      "agent_connection",
      run.connectionId ?? `agent-connection-${run.agent}`,
    );
    if (userId(req) !== connection.ownerId)
      throw Object.assign(Error("仅 AI 所有者可答复授权"), { statusCode: 403 });
    engine.decide(
      (req.params as any).id,
      z.object({ allow: z.boolean() }).parse(req.body).allow,
    );
    return { decided: true };
  });
  app.post("/api/tasks/:id/adopt", async (req) => {
    const actor = userId(req);
    const task = collab.task((req.params as any).id, actor);
    // Preserve the owner-only operation's visibility for ordinary members. Only
    // an explicit adoption grant exposes its current authorization outcome.
    const hasAdoptionGrant = engine.store.all<ExecutionDelegation>('execution_delegation').some(grant =>
      grant.projectId === task.projectId && grant.memberId === actor && grant.canAdopt &&
      (!grant.taskId || grant.taskId === task.id));
    if (!hasAdoptionGrant) collab.task(task.id, actor, true);
    if (!collab.controls.canAdopt(task,actor)) throw Object.assign(Error('没有采纳此成果的许可'),{statusCode:403});
    if (task.comparisonId) throw Error("请在对比页面采纳正式成果");
    const d = z
      .object({
        versionId: z.guid(),
        expectedAdoptedVersionId: z.guid().nullable().optional(),
      })
      .parse(req.body);
    if (task.kind === "document" && d.expectedAdoptedVersionId === undefined)
      throw Object.assign(Error("采纳文稿时必须提交当前采纳状态"), {
        statusCode: 409,
      });
    return engine.adopt(
      (req.params as any).id,
      d.versionId,
      userId(req),
      d.expectedAdoptedVersionId,
    );
  });
  app.post("/api/tasks/:id/export", async (req) => {
    collab.task((req.params as any).id, userId(req));
    const result = await engine.export((req.params as any).id);
    if (profile.mode === "friends") { const { path, ...download } = result; return download; }
    return result;
  });
  app.post("/api/tasks/:id/manual-version", async (req) => {
    collab.task((req.params as any).id, userId(req));
    const d = z
      .object({ content: z.string(), parentId: z.guid().optional() })
      .parse(req.body);
    return engine.manualVersion(
      (req.params as any).id,
      d.content,
      userId(req),
      d.parentId,
    );
  });
  app.post('/api/tasks/:id/file-version', async req=>artifactEditing.save((req.params as any).id,userId(req),req.body));
  app.post("/api/tasks/:id/versions/:versionId/test", async (req) => {
    const params = z
      .object({ id: z.guid(), versionId: z.guid() })
      .parse(req.params);
    collab.task(params.id, userId(req));
    return engine.testVersion(params.id, params.versionId);
  });
  app.get("/api/projects", async (req) => collab.projects(userId(req)));
  app.post("/api/projects", async (req) =>
    collab.createProject(userId(req), req.body),
  );
  app.post("/api/imports/preview", { bodyLimit: 32 * 1024 * 1024 }, async (req) => {
    userId(req);
    return imported.preview(req.body);
  });
  app.post("/api/imports/confirm", { bodyLimit: 32 * 1024 * 1024 }, async (req) =>
    imported.confirm(userId(req), req.body));
  app.get("/api/projects/:id/import", async (req) =>
    imported.snapshot((req.params as any).id, userId(req)));
  app.get("/api/projects/:id/import/file", async (req) => {
    const snapshot = imported.snapshot((req.params as any).id, userId(req));
    const path = z.object({ path: z.string() }).parse(req.query).path;
    const { meta, bytes } = await imported.file(snapshot, path);
    return { ...meta, content: meta.kind === "text" ? bytes.toString("utf8") : undefined };
  });
  app.get("/api/projects/:id/import/verifications", async (req) =>
    imported.verifications((req.params as any).id, userId(req)));
  app.post("/api/projects/:id/import/verify", async (req) =>
    imported.verify((req.params as any).id, userId(req)));
  app.get("/api/projects/:id/import/preview", async (req, reply) => {
    const preview = await imported.staticPreview((req.params as any).id, userId(req));
    reply.removeHeader("X-Frame-Options");
    reply.header("Content-Security-Policy", "sandbox; default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; navigate-to 'none'; base-uri 'none'; frame-ancestors 'self'");
    reply.type("text/html; charset=utf-8");
    return preview.html;
  });
  app.post("/api/projects/:id/share", async (req) => {
    z.object({ confirmed: z.literal(true) }).strict().parse(req.body);
    return collab.shareProject((req.params as any).id, userId(req));
  });
  app.post("/api/projects/:id/privatize", async (req) => {
    z.object({ confirmed: z.literal(true) }).strict().parse(req.body);
    return collab.privatizeProject((req.params as any).id, userId(req));
  });
  app.get("/api/projects/:id/members", async (req) =>
    collab.members((req.params as any).id, userId(req)),
  );
  app.post("/api/projects/:id/invitations", async (req) =>
    collab.createInvite((req.params as any).id, userId(req)),
  );
  app.post("/api/projects/:id/invitations/:inviteId/revoke", async (req) => {
    collab.revokeInvite(
      (req.params as any).id,
      (req.params as any).inviteId,
      userId(req),
    );
    return { done: true };
  });
  app.post("/api/invitations/preview", async (req) =>
    collab.invitePreview(
      z.object({ token: z.string().max(100) }).parse(req.body).token,
    ),
  );
  app.post("/api/invitations/accept", async (req, reply) => {
    const d = z
      .object({
        token: z.string().max(100),
        username: z.string().optional(),
        password: z.string().optional(),
      })
      .parse(req.body);
    const current = identity(req);
    if (current && !auth.csrfValid(current.record, req.headers["x-relay-csrf"]))
      throw Object.assign(Error("请求校验失败"), { statusCode: 403 });
    const result = collab.acceptInvite(
      d.token,
      current?.user.id,
      d.username,
      d.password,
    );
    if ("token" in result && typeof result.token === "string")
      setSession(reply, result.token);
    return {
      projectId: result.projectId,
      user: result.user,
      csrf: "csrf" in result ? result.csrf : current?.record.csrf,
    };
  });
  app.post("/api/projects/:id/members/:userId/remove", async (req) => {
    await collab.removeMember(
      (req.params as any).id,
      (req.params as any).userId,
      userId(req),
    );
    return { done: true };
  });
  app.get("/api/projects/:id/engineering", async (req) =>
    engineering.overview((req.params as any).id, userId(req)),
  );
  app.post("/api/projects/:id/context-proposals", async (req) =>
    engineering.propose((req.params as any).id, userId(req), req.body),
  );
  app.post("/api/context-proposals/:id/review", async (req) =>
    engineering.review((req.params as any).id, userId(req), req.body),
  );
  app.post("/api/context-versions/:id/retire", async (req) =>
    engineering.retire((req.params as any).id, userId(req), req.body),
  );
  app.post("/api/projects/:id/continuations", async (req) =>
    engineering.continueFrom((req.params as any).id, userId(req), req.body),
  );
  app.get("/api/handoffs/:id", async (req) =>
    engineering.handoff((req.params as any).id, userId(req)),
  );
  app.post("/api/projects/:id/session-experiments", async (req) =>
    engineering.createSessionExperiment(
      (req.params as any).id,
      userId(req),
      req.body,
    ),
  );
  app.get("/api/projects/:id/messages", async (req) =>
    collab.messages((req.params as any).id, userId(req)),
  );
  app.get("/api/projects/:id/conversation", async (req) => {
    const query = z.object({
      before: z.coerce.number().int().positive().optional(),
      around: z.guid().optional(),
    }).parse(req.query);
    return discussion.list((req.params as any).id, userId(req), query.before, query.around);
  });
  app.get("/api/projects/:id/conversation/search", async (req) => {
    const query = z.object({
      query: z.string(), before: z.coerce.number().int().positive().optional(),
      type: z.enum(["all", "member", "ai"]).default("all"),
    }).parse(req.query);
    return discussion.search((req.params as any).id, userId(req), query.query, query.before, query.type);
  });
  app.post("/api/projects/:id/questions/preview", async (req) =>
    discussion.preview((req.params as any).id, userId(req), req.body));
  app.post("/api/projects/:id/questions", async (req) =>
    discussion.create((req.params as any).id, userId(req), req.body));
  app.get("/api/projects/:id/personal-chat/preference", async (req) =>
    discussion.preference((req.params as any).id, userId(req)) ?? null);
  app.post("/api/projects/:id/personal-chat/preference", async (req) =>
    discussion.setPreference((req.params as any).id, userId(req), req.body));
  app.post("/api/projects/:id/personal-chat", async (req) =>
    discussion.personalChat((req.params as any).id, userId(req), req.body));
  app.post("/api/projects/:id/shared-mention", async (req) =>
    discussion.sharedMention((req.params as any).id, userId(req), req.body));
  app.post("/api/projects/:id/messages", async (req) =>
    collab.sendMessage((req.params as any).id, userId(req), req.body),
  );
  app.get("/api/projects/:id/sources", async (req) =>
    collab.sources((req.params as any).id, userId(req)),
  );
  app.post("/api/projects/:id/sources", async (req) =>
    collab.createSource(
      (req.params as any).id,
      userId(req),
      z
        .object({ name: z.string(), content: z.string() })
        .strict()
        .parse(req.body),
    ),
  );
  app.post("/api/projects/:id/copy", async (req) =>
    collab.copyPrivate((req.params as any).id, userId(req), req.body),
  );
  app.get("/api/projects/:id/requests", async (req) =>
    collab.requests((req.params as any).id, userId(req)),
  );
  app.post("/api/tasks/:id/requests", async (req) =>
    collab.createRequest((req.params as any).id, userId(req), req.body),
  );
  app.post("/api/requests/:id/cancel", async (req) =>
    collab.cancelRequest((req.params as any).id, userId(req)),
  );
  app.post("/api/requests/:id/confirm", async (req) => {
    if (connections.checking) throw Error("接入检查中，请稍后启动");
    const body=z.union([z.object({}).strict(),z.object({delegationGrantId:z.guid(),controlRevision:z.number().int().nonnegative()}).strict()]).default({}).parse(req.body);
    const delegation='delegationGrantId' in body?{delegationGrantId:body.delegationGrantId,controlRevision:body.controlRevision}:undefined;
    return collab.confirmRequest((req.params as any).id, userId(req),undefined,delegation);
  });
  app.get('/api/projects/:id/execution-control',req=>collab.controls.list((req.params as any).id,userId(req)));
  app.post('/api/projects/:id/execution-delegations',req=>collab.controls.create((req.params as any).id,userId(req),req.body));
  app.post('/api/projects/:id/execution-control/take',req=>{
    const body=z.object({expectedRevision:z.number().int().nonnegative()}).strict().parse(req.body);
    return collab.controls.take((req.params as any).id,userId(req),body.expectedRevision);
  });
  app.post('/api/execution-delegations/:id/revoke',req=>collab.controls.revoke((req.params as any).id,userId(req)));
  app.get("/api/connections", async (req) =>
    connections.list(userId(req), (req.query as any).projectId).filter(c => !(c as ManagedConnection).removal),
  );
  app.get('/api/plugins', async req => runtimeReleases.catalog(userId(req)));
  app.get('/api/connections/:id/runtime-releases', async req => {
    const query=z.object({model:z.string().trim().min(1).max(200).optional()}).strict().parse(req.query);
    return runtimeReleases.catalog(userId(req),(req.params as any).id,query.model);
  });
  app.post('/api/connections/:id/runtime-releases/prepare', async req => runtimeReleases.prepare(userId(req),(req.params as any).id,req.body));
  for (const action of ['inspect','activate','rollback'] as const) app.post(`/api/connections/:id/runtime-releases/:releaseId/${action}`, async req => {
    z.object({}).strict().parse(req.body??{});
    return runtimeReleases[action](userId(req),(req.params as any).id,(req.params as any).releaseId);
  });
  app.post('/api/connections/:id/runtime-releases/:releaseId/verify', async req => runtimeReleases.verify(userId(req),(req.params as any).id,(req.params as any).releaseId,req.body));
  app.post('/api/connections/:id/runtime-releases/:releaseId/acceptance', async req=>{
    const result=await runtimeAcceptance.prepare(userId(req),(req.params as any).id,(req.params as any).releaseId,req.body);
    return {...result,preview:{...result.preview,simulated:engine.simulated}};
  });
  app.get('/api/connections/:id/runtime-acceptances', async req=>{
    const actor=userId(req),connection=connections.get((req.params as any).id,actor);
    return engine.store.all<RuntimeAcceptance>('runtime_acceptance').filter(s=>s.connectionId===connection.id&&s.ownerId===actor).map(s=>runtimeAcceptance.status(actor,s.id));
  });
  app.get('/api/runtime-acceptances/:id', async req=>runtimeAcceptance.status(userId(req),(req.params as any).id));
  app.post('/api/runtime-acceptances/:id/steps', async req=>{
    const result=runtimeAcceptance.next(userId(req),(req.params as any).id,req.body);
    return {...result,preview:{...result.preview,simulated:engine.simulated}};
  });
  app.get('/api/upstream-updates', async req => updates.view(userId(req)));
  app.post('/api/upstream-updates/refresh', async req => updates.refresh(userId(req),req.body as {force?:boolean}));
  app.post('/api/upstream-updates/features/:id/assessment', async req => updates.assess(userId(req),(req.params as any).id,req.body));
  app.get("/api/connections/removed", async req => connectionRemoval.list(userId(req)));
  app.post("/api/connections/:id/remove", async req => connectionRemoval.remove((req.params as any).id, userId(req), req.body));
  app.post("/api/connections/:id/restore", async req => connectionRemoval.restore((req.params as any).id, userId(req), req.body));
  app.get("/api/agent-products", async (req) => {
    const canCheckHost = userId(req) === "local-owner" && engine.hostPlatform !== 'win32';
    return ({
    zcodeDeployment: canCheckHost
      ? engine.simulated ? {state:"simulated",checkedAt:new Date().toISOString(),executable:false,detail:"模拟环境不读取真实 Host 部署。",nextStep:"正式部署需单独核验。"}
        : await inspectZCodeDeployment(fileURLToPath(new URL("../../../", import.meta.url)), engine.root)
      : null,
    canCheckQoderCN: canCheckHost,
    qoderCN: canCheckHost
      ? engine.store.all<AgentProductStatus>("product_inspection").find((item) => item.id === "qoder-cn") ?? null
      : null,
    canCheckZcode: canCheckHost,
    zcode: canCheckHost
      ? engine.store.all<AgentProductStatus>("product_inspection").find((item) => item.id === "zcode") ?? null
      : null,
    candidates: [
      { id: "deepseek-harness", name: "DeepSeek Harness · 桌面与 ACP", state: "外部协作配置候选 · 原生驱动已接入验收流程，真实任务与日常入口仍待验", guide: "https://github.com/deepseek-ai/deepseek-harness" },
      { id: "qoder", name: "Qoder CLI", state: "待适配", guide: "https://docs.qoder.com/cli/acp" },
      { id: "kimi", name: "Kimi Code CLI", state: "待适配", guide: "https://moonshotai.github.io/kimi-code/en/reference/kimi-acp" },
      { id: "claude", name: "Claude Code", state: "待评估", guide: "https://docs.anthropic.com/en/docs/claude-code/cli-usage" },
      { id: "trae", name: "Mac TraeCode CLI", state: "未接入。官方 CLI 2.0 当前注明仅企业旗舰版可用；须先确认账号资格，安装另行许可，不自动购买", guide: "https://docs.trae.cn/cli_about-trae-code-cli-2" },
    ],
    });
  });
  app.post("/api/agent-products/qoder-cn/check", async (req) => {
    if (userId(req) !== "local-owner")
      throw Object.assign(Error("只有本机 AI 所有者可检查 Qoder CN"), { statusCode: 403 });
    if (connections.checking || engine.store.all<Run>("run").some(r => ["queued", "running", "waiting_approval", "stopping", "unknown"].includes(r.state)))
      throw Error("有检查或执行进行中，请稍后再试");
    connections.checking = true;
    try {
      const body = z.object({ model: z.string().max(100).optional() }).strict().parse(req.body ?? {});
      if (body.model && !engine.store.all<AgentProductStatus>("product_inspection").find(r => r.id === "qoder-cn")?.modelOptions?.some(m => m.id === body.model))
        throw Error("请选择已检查目录中的模型，不接受任意调用标识");
      const report = engine.simulated
        ? { ...(await inspectQoderCN("")), detail: "模拟环境：未检查真实安装，也未调用模型。" }
        : await checkQoderCN(engine.root, body.model);
      connections.applyQoderCheck(report);
      if(!engine.simulated)for(const c of connections.list('local-owner').filter(c=>c.agent==='qoder-cn'&&!connections.get(c.id,'local-owner').deviceLocalConnectionId))await runtimeReleases.recordChecked('local-owner',c.id);
      return report;
    } finally { connections.checking = false; }
  });
  app.get("/api/qoder-acceptance", async req => qoderAcceptance.status(userId(req)));
  app.post("/api/qoder-acceptance/prepare", async req => qoderAcceptance.prepare(userId(req), req.body));
  app.post("/api/qoder-acceptance/retry", async req => qoderAcceptance.retry(userId(req), req.body));
  app.post("/api/qoder-acceptance/verify-code", async req => qoderAcceptance.verifyCode(userId(req)));
  app.post("/api/qoder-acceptance/verify-export", async req => qoderAcceptance.verifyExport(userId(req)));
  app.post("/api/qoder-acceptance/release", async req => qoderAcceptance.release(userId(req)));
  app.get('/api/zcode-acceptance',async req=>zcodeAcceptance.status(userId(req)));
  app.post('/api/zcode-acceptance/prepare',async req=>zcodeAcceptance.prepare(userId(req),req.body));
  app.post('/api/zcode-acceptance/retry',async req=>zcodeAcceptance.retry(userId(req),req.body));
  app.post('/api/zcode-acceptance/verify-code',async req=>zcodeAcceptance.verifyCode(userId(req)));
  app.post('/api/zcode-acceptance/verify-export',async req=>zcodeAcceptance.verifyExport(userId(req)));
  app.post('/api/zcode-acceptance/release',async req=>zcodeAcceptance.release(userId(req)));
  app.post("/api/agent-products/zcode/check", async (req) => {
    if (userId(req) !== "local-owner")
      throw Object.assign(Error("只有本机 AI 所有者可检查 ZCode"), { statusCode: 403 });
    z.object({}).strict().parse(req.body ?? {});
    if (connections.checking || engine.active || engine.store.all<Run>("run").some(r => ["queued", "running", "waiting_approval", "stopping", "unknown"].includes(r.state)))
      throw Error("有检查或执行进行中，请稍后再试");
    connections.checking = true;
    try {
      const checked = engine.simulated
        ? undefined : await checkZCodeConnection(connections);
      const report = !checked
        ? { id: "zcode", name: "ZCode", installed: false, protocolChecked: false,
            authenticated: null, modelCatalogChecked: false, models: [], executable: false,
            realTaskVerified: false, checkedAt: new Date().toISOString(),
            detail: "模拟测试环境不检查真实 ZCode", nextStep: "请在正式环境单独检查。" }
        : checked.report;
      engine.store.put("product_inspection", report);
      if(checked)await runtimeReleases.recordChecked('local-owner',checked.connection.id);
      return report;
    } finally {
      connections.checking = false;
    }
  });
  app.post("/api/connections/:id/update", async (req) =>
    connections.update((req.params as any).id, userId(req), req.body),
  );
  app.post("/api/model-api/connections", async req => apiConnections.save(userId(req), req.body));
  app.post('/api/deepseek/connections', async req => deepseekConnections.save(userId(req), req.body));
  app.post('/api/deepseek/connections/:id', async req => deepseekConnections.save(userId(req), req.body, (req.params as any).id));
  app.post('/api/deepseek/account-authorizations', async req => deepseekAccounts.begin(userId(req),req.body));
  app.get('/api/deepseek/account-authorizations', async req => deepseekAccounts.latest(userId(req),(req.query as {target?:string}).target));
  app.get('/api/deepseek/account-authorizations/:id', async req => deepseekAccounts.status(userId(req),(req.params as {id:string}).id));
  app.post('/api/deepseek/account-authorizations/:id/cancel', async req => deepseekAccounts.cancel(userId(req),(req.params as {id:string}).id));
  app.post('/api/deepseek/account-connections', async req => deepseekAccounts.save(userId(req),req.body));
  app.post('/api/deepseek/account-connections/:id', async req => deepseekAccounts.save(userId(req),req.body,(req.params as {id:string}).id));
  app.post("/api/model-api/connections/:id", async req => apiConnections.save(userId(req), req.body, (req.params as any).id));
  app.post("/api/model-api/check", async req => apiConnections.preview(userId(req), req.body));
  app.post("/api/model-api/connections/:id/check-draft", async req => apiConnections.preview(userId(req), req.body, (req.params as any).id));
  app.post("/api/connections/:id/check", async (req) =>
    connections.check((req.params as any).id, userId(req)),
  );
  app.get("/api/projects/:id/comparisons", async (req) =>
    comparisons.list((req.params as any).id, userId(req)),
  );
  app.post("/api/projects/:id/comparisons", async (req) =>
    comparisons.create((req.params as any).id, userId(req), req.body),
  );
  app.get("/api/comparisons/:id", async (req) =>
    comparisons.detail((req.params as any).id, userId(req)),
  );
  app.get("/api/comparisons/:id/diff", async (req) => {
    const q = z.object({ a: z.string(), b: z.string() }).parse(req.query);
    return comparisons.diff((req.params as any).id, userId(req), q.a, q.b);
  });
  app.post("/api/comparisons/:id/comments", async (req) =>
    comparisons.comment((req.params as any).id, userId(req), req.body),
  );
  app.post("/api/comparisons/:id/integrations", async (req) =>
    comparisons.integrate((req.params as any).id, userId(req), req.body),
  );
  app.post("/api/comparisons/:id/adopt", async (req) =>
    comparisons.adopt((req.params as any).id, userId(req), req.body),
  );
  app.post("/api/comparisons/:id/export", async (req) => {
    const c = comparisons.get((req.params as any).id, userId(req));
    if (!c.adoptedVersionId) throw Error("请先采纳正式成果");
    const v = comparisons.fixedVersion(c, c.adoptedVersionId);
    const result = await engine.export(v.taskId);
    if (profile.mode === "friends") { const { path, ...download } = result; return download; }
    return result;
  });
  app.get("/api/tasks/:id/versions/:versionId/download", async (req, reply) => {
    const p = z
      .object({ id: z.guid(), versionId: z.guid() })
      .parse(req.params);
    const detail = engine.detail(collab.task(p.id, userId(req)).id);
    if (detail.task.kind !== "document") throw Error("代码任务请使用正式导出");
    const version = detail.versions.find((v) => v.id === p.versionId);
    if (!version) throw Object.assign(Error("成果不存在"), { statusCode: 404 });
    const files = await collect(
      join(engine.root, "artifacts", version.id),
      false,
      detail.task.kind === "document" ? "document" : "code",
    );
    if (fileHash(files) !== version.hash) throw Error("成果校验失败");
    reply
      .header(
        "Content-Disposition",
        `attachment; filename="document-${version.id}.md"`,
      )
      .type("text/markdown; charset=utf-8");
    return files[0].content;
  });
  app.get("/api/events", async (req, reply) => {
    const actor = userId(req);
    if (actor !== "local-owner")
      throw Object.assign(Error("请使用项目事件订阅"), { statusCode: 403 });
    const after = z.coerce
      .number()
      .int()
      .min(0)
      .parse((req.query as any).after ?? req.headers["last-event-id"] ?? 0);
    reply.hijack();
    for (const [name, value] of Object.entries(reply.getHeaders())) if (value !== undefined) reply.raw.setHeader(name, value);
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    const canRead = (event: any) => {
      try {
        const run = engine.store.get<any>("run", event.runId);
        return collab.isMember(collab.projectForTask(run.taskId).id, actor);
      } catch {
        return false;
      }
    };
    const send = (event: any) => {
      if (!identity(req)) {
        reply.raw.end();
        return;
      }
      if (canRead(event))
        reply.raw.write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`);
    };
    let cursor = after;
    for (;;) {
      const batch = engine.store.events(cursor);
      for (const event of batch) {
        send(event);
        cursor = event.seq;
      }
      if (batch.length < 5000) break;
    }
    engine.bus.on("event", send);
    const heartbeat = () => {
      if (!identity(req)) {
        reply.raw.end();
        return;
      }
      reply.raw.write(": heartbeat\n\n");
    };
    const timer = setInterval(heartbeat, 15000);
    const accessChanged = (event: any) => {
      if (event.userId === actor) reply.raw.end();
    };
    engine.bus.on("access-changed", accessChanged);
    req.raw.on("close", () => {
      clearInterval(timer);
      engine.bus.off("event", send);
      engine.bus.off("access-changed", accessChanged);
    });
  });
  app.get("/api/projects/:id/events", async (req, reply) => {
    // The built-in private project predates UUID project identifiers. It still
    // needs live work-item/chat updates; membership is checked below as usual.
    const projectId = z
      .union([z.guid(), z.literal("todo-example")])
      .parse((req.params as any).id);
    const actor = userId(req);
    collab.project(projectId, actor);
    reply.hijack();
    for (const [name, value] of Object.entries(reply.getHeaders())) if (value !== undefined) reply.raw.setHeader(name, value);
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    const alive = () =>
      Boolean(
        identity(req) &&
        collab.isMember(projectId, actor),
      );
    const send = () => {
      if (!alive()) {
        reply.raw.end();
        return;
      }
      reply.raw.write(`event: refresh\ndata: {}\n\n`);
    };
    const projectEvent = (event: any) => {
      if (event.projectId === projectId) send();
    };
    const runEvent = (event: any) => {
      try {
        if (
          collab.projectForTask(
            engine.store.get<any>("run", event.runId).taskId,
          ).id === projectId
        )
          send();
      } catch {
        /* stale event */
      }
    };
    const accessChanged = (event: any) => {
      if (event.projectId === projectId && event.userId === actor)
        reply.raw.end();
    };
    engine.bus.on("project-event", projectEvent);
    engine.bus.on("event", runEvent);
    engine.bus.on("access-changed", accessChanged);
    const timer = setInterval(() => {
      if (!alive()) reply.raw.end();
      else reply.raw.write(": heartbeat\n\n");
    }, 15000);
    req.raw.on("close", () => {
      clearInterval(timer);
      engine.bus.off("project-event", projectEvent);
      engine.bus.off("event", runEvent);
      engine.bus.off("access-changed", accessChanged);
    });
  });
  app.get("/api/connections/:id/usage", async req => usage.view((req.params as any).id,userId(req)));
  app.post("/api/connections/:id/usage/refresh", async req => {const key=(req.params as any).id;await usage.refresh(key,userId(req));return usage.view(key,userId(req));});
  app.get("/api/skills", async req => skills.list(userId(req),(req.query as any).projectId));
  app.post("/api/skills", async req => {const d=z.object({projectId:z.string().optional(),skillId:z.string().optional(),skill:z.unknown()}).strict().parse(req.body);return skills.import(userId(req),d.skill,d.projectId,d.skillId);});
  app.post("/api/skills/:id/publish", async req => skills.publish((req.params as any).id,userId(req)));
  app.post("/api/skills/:id/share", async req => skills.share((req.params as any).id,z.object({projectId:z.string()}).strict().parse(req.body).projectId,userId(req)));
  app.post("/api/skills/:id/state", async req => skills.disable((req.params as any).id,userId(req),z.object({disabled:z.boolean()}).strict().parse(req.body).disabled));
  app.get("/api/tasks/:id/plans", async req => plans.list((req.params as any).id,userId(req)));
  app.post("/api/tasks/:id/plans", async req => plans.save((req.params as any).id,userId(req),req.body));
  app.post("/api/plans/:id/approve", async req => plans.approve((req.params as any).id,userId(req)));
  app.get("/api/tasks/:id/goals", async req => goals.list((req.params as any).id,userId(req)));
  app.post("/api/tasks/:id/goals", async req => goals.create((req.params as any).id,userId(req),req.body));
  app.post("/api/goals/:id/authorize", async req => goals.authorize((req.params as any).id,userId(req)));
  app.post("/api/goals/:id/start", async req => goals.start((req.params as any).id,userId(req)));
  app.post("/api/goals/:id/retry", async req => { z.object({confirmed:z.literal(true)}).strict().parse(req.body);return goals.retryEndedStep((req.params as any).id,userId(req)); });
  app.post("/api/goals/:id/control", async req => goals.control((req.params as any).id,userId(req),z.object({action:z.enum(["pause","stop","close"])}).strict().parse(req.body).action));
  app.post("/api/goals/:id/limits", async req => goals.extend((req.params as any).id,userId(req),req.body));
  const collectPending = (actor: string) => {
    const questions=engine.store.all<any>("pending_question").filter(q=>q.state==="pending" && q.ownerId===actor && collab.isMember(q.projectId,actor));
    const approvals=engine.store.all<any>("approval").filter(a=>{
      if(a.state!=="pending")return false;
      const r=engine.store.get<Run>("run",a.runId), p=collab.projectForTask(r.taskId);
      return r.confirmedById===actor && collab.isMember(p.id,actor);
    }).map(a=>({...a,projectId:collab.projectForTask(engine.store.get<Run>("run",a.runId).taskId).id}));
    const paused=engine.store.all<any>("work_goal").filter(g=>g.state==="paused" && [g.ownerId,g.developer.ownerId,g.reviewer?.ownerId].includes(actor) && collab.isMember(g.projectId,actor));
    const activeGoals=engine.store.all<any>("work_goal").filter(g=>g.state==="running" && [g.ownerId,g.developer.ownerId,g.reviewer?.ownerId].includes(actor) && collab.isMember(g.projectId,actor))
      .map(g=>({id:g.id,runCount:g.runIds.length,maxSteps:g.maxSteps,title:engine.store.get<Task>("task",g.taskId).title}));
    const grants=engine.store.all<any>("work_goal").filter(g=>["draft","paused"].includes(g.state) && [g.developer.ownerId,g.reviewer?.ownerId].includes(actor) && collab.isMember(g.projectId,actor) && !engine.store.all<any>("goal_grant").some(a=>a.goalId===g.id && a.ownerId===actor && !a.revokedAt && a.scopeHash===g.scopeHash && a.expiresAt>new Date().toISOString()))
      .map(g=>({id:g.id,projectId:g.projectId,title:engine.store.get<Task>("task",g.taskId).title,scopeHash:g.scopeHash}));
    return {questions,approvals,paused,activeGoals,grants,work:projectWork.work.inbox(actor)};
  };
  const pendingInbox = new PendingInbox(engine.store, collectPending);
  app.get("/api/pending-actions", async req => {goals.reconcile();return pendingInbox.view(userId(req));});
  app.post("/api/pending-actions/dismiss", async req => pendingInbox.change(userId(req), req.body));
  app.post("/api/pending-actions/restore", async req => pendingInbox.change(userId(req), req.body, true));
  app.post("/api/questions/:id/answer", async req => engine.answerQuestion((req.params as any).id,userId(req),req.body));
  if (existsSync(dist)) await app.register(serveStatic, { root: dist });
  app.setNotFoundHandler(async (req, reply) =>
    apiLikeUrl(req.url)
      ? reply.code(404).send({ error: "接口不存在" })
      : existsSync(dist)
        ? (reply as any).sendFile("index.html")
        : reply.code(503).send("请先运行 npm run build"),
  );
  return app;
}
