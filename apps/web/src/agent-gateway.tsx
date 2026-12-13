import { useEffect, useRef, useState } from 'react';
import { ArrowRight, Check, Copy, ExternalLink, Link2, Monitor, RefreshCw, ShieldCheck } from 'lucide-react';
import { api, getCsrf } from './main.js';
import type { AgentGatewayScope as Scope, AgentGatewayConnection as ExternalConnection, AgentGatewayTask as DocumentTask, AgentGatewayJob, AgentGatewayOverview } from '../../../packages/contracts/src/agent-gateway.js';
import type { AgentConfigurationTarget, AgentWorkPolicy } from '../../../packages/contracts/src/agent-gateway.js';
import './agent-gateway.css';
import { AgentAuthorizationBatch } from './agent-authorization-batch.js';

const scopeOptions: { id: Scope; name: string; detail: string }[] = [
  { id: 'project.read', name: '读取工作资料', detail: '只向 Agent 提供你本次交付的资料和准确版本'  },
  { id: 'task.claim', name: '领取你交给它的任务', detail: '只领取你在同舟中确认交付给此连接的任务' },
  { id: 'progress.write', name: '回传工作进度', detail: '在同舟中显示 Agent 报告的进度' },
  { id: 'result.submit', name: '提交成果草稿', detail: '供你检查、导入固定版本；不会自动采纳' },
];
type Overview = AgentGatewayOverview & { serviceOrigin?: string };
type Enrollment = { enrollmentId: string; expiresAt: string; prompt: string; projectIds: string[]; scopes: Scope[]; urls?: { skill: string; guide: string; mcp: string } };
type OAuthRequest = { clientName: string; redirectOrigin: string; requestedScopes: Scope[]; expiresAt: string };
type AuthorizationDraft = AgentWorkPolicy & { connectionId: string; projectIds: string[]; scopes: Scope[] };
type AuthorizationBody = Readonly<AgentWorkPolicy & { projectIds: readonly string[]; scopes: readonly Scope[]; expectedRevision: number; expectedPendingJobIds: readonly string[]; requestId: string }>;
type AuthorizationPreview = { connection: ExternalConnection; body: AuthorizationBody; pendingJobs: AgentGatewayJob[]; originalProjects: string[]; nextProjects: string[] };
class AuthorizationError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}
const sameItems = (a: readonly string[], b: readonly string[]) => a.length === b.length && [...a].sort().every((value, index) => value === [...b].sort()[index]);
const jobLabels: Record<AgentGatewayJob['state'], string> = { pending: '等待 Agent 领取', claimed: 'Agent 已领取', submitted: '成果待你检查', imported: '已导入固定版本', unknown: '结果待核实', cancelled: '已取消', completed: '只读报告已收到' };
const time = (value?: string) => value ? new Date(value).toLocaleString() : '尚无记录';
const platformName = (platform: ExternalConnection['platform']) => ({ darwin: 'Mac', win32: 'Windows', linux: 'Linux', other: '其他系统' })[platform];
const configurationOptions:{id:AgentConfigurationTarget;label:string}[]=[{id:'codex',label:'Codex'},{id:'hermes',label:'Hermes'},{id:'qoder',label:'Qoder'},{id:'qoder-cn',label:'Qoder CN'},{id:'zcode',label:'ZCode CLI（桌面不同格式会停止）'},{id:'claude-code',label:'Claude Code'},{id:'gemini-cli',label:'Gemini CLI'},{id:'opencode',label:'OpenCode'},{id:'deepseek-harness',label:'DeepSeek Harness（候选：客户端待验）'}];
const configurationLabels={ 'needs-reload':'同舟配置及工具检查通过，等待客户端加载',missing:'同舟配置项缺失',overwritten:'同舟配置被覆盖',blocked:'自动配置需要处理', 'rolled-back':'配置已恢复原值',unchanged:'配置保持原样' };
const configReasons:Record<string,string>={TZ_CONFIG_PLUGIN_UNVERIFIED:'尚不能核对当前 dsh 安装来源或插件布局；请让 dsh 确认当前安装，不猜选或安装其他版本。',TZ_CONFIG_PLUGIN_MISSING:'当前 dsh 安装缺少所需官方插件文件，未修改设置；原连接身份保留。',TZ_CONFIG_RUNTIME_CHANGED:'dsh 程序或插件已变化；请用原连接的修复入口重新检查。',TZ_CONFIG_PROFILE_REQUIRED:'请让 dsh 确认当前会话的工作配置目录，再继续同一接入。',TZ_CONFIG_PROFILE_CHANGED:'原连接已绑定另一工作配置目录；请继续原目录，不会自动切换。',TZ_CONFIG_CONFLICT:'同名设置发生冲突，未覆盖原配置。',TZ_CONFIG_OVERWRITTEN:'其他程序改动了同舟这一项，现有身份保留。',TZ_CONFIG_NOT_INSTALLED:'未找到此 Agent 的配置目录，请先打开已安装的客户端。',TZ_CONFIG_RUNTIME_VARIANT:'桌面版配置与当前 CLI 格式不同，使用客户端 MCP 添加入口。ZCode 无订阅时仍不能执行任务。',TZ_CONFIG_SYNTAX:'配置语法或重复字段需要处理，原文件保留。',TZ_CONFIG_VERIFICATION_FAILED:'服务或工具检查未完成，本次配置已尝试恢复。',TZ_CONFIG_BUSY:'上次配置还未收尾，请查询原操作，不要删除重建。'};

export function AgentGateway({ onNative, onOpenTask }: { onNative: () => void; onOpenTask: (projectId: string, taskId: string, versionId?: string) => void }) {
  const oauthId = new URLSearchParams(window.location.search).get('oauth_request') ?? '';
  const [overview, setOverview] = useState<Overview>();
  const [oauth, setOAuth] = useState<OAuthRequest>();
  const [name, setName] = useState('我的 Agent');
  const [agentLabel, setAgentLabel] = useState('Codex');
  const [configurationTarget,setConfigurationTarget]=useState<AgentConfigurationTarget|''>('codex');
  const [projectScope, setProjectScope] = useState<'all-accessible' | 'selected'>('all-accessible');
  const [operation, setOperation] = useState<'document' | 'read'>('document');
  const [projectIds, setProjectIds] = useState<string[]>([]);
  const [scopes, setScopes] = useState<Scope[]>(scopeOptions.map(item => item.id));
  const [enrollment, setEnrollment] = useState<Enrollment>();
  const [repairPrompt,setRepairPrompt]=useState('');
  const [expired, setExpired] = useState(false);
  const [operationBusy, setBusy] = useState(false);
  const [batchOpen, setBatchOpen] = useState(false);
  const busy = operationBusy || batchOpen;
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [dispatchConnection, setDispatchConnection] = useState('');
  const [dispatchTask, setDispatchTask] = useState('');
  const [instruction, setInstruction] = useState('');
  const [confirmJob, setConfirmJob] = useState<{ connection: ExternalConnection; task: DocumentTask; instruction: string; requestId: string; operation: 'document' | 'read' }>();
  const [revoke, setRevoke] = useState<ExternalConnection>();
  const [resolvingJob, setResolvingJob] = useState<AgentGatewayJob>();
  const [confirmedStopped, setConfirmedStopped] = useState(false);
  const [authorizationDraft, setAuthorizationDraft] = useState<AuthorizationDraft>();
  const [authorizationPreview, setAuthorizationPreview] = useState<AuthorizationPreview>();
  const [authorizationUncertain, setAuthorizationUncertain] = useState(false);
  const [authorizationNeedsRefresh, setAuthorizationNeedsRefresh] = useState(false);
  const [authorizationError, setAuthorizationError] = useState('');
  const authorizationHeading = useRef<HTMLHeadingElement>(null), authorizationPreviewHeading = useRef<HTMLHeadingElement>(null);
  const authorizationOpener = useRef<HTMLButtonElement | null>(null);
  const pending = useRef(false), alive = useRef(false), readRevision = useRef(0);

  async function refresh(signal?: AbortSignal) {
    const revision = ++readRevision.current;
    const value = await api<Overview>('/agent-access/overview', undefined, signal);
    if (alive.current && revision === readRevision.current) setOverview(value);
  }
  useEffect(() => {
    alive.current = true;
    const controller = new AbortController();
    void refresh(controller.signal).catch(e => { if (alive.current && e.name !== 'AbortError') setError(e.message); });
    if (oauthId) void api<OAuthRequest>(`/agent-access/oauth/${encodeURIComponent(oauthId)}`, undefined, controller.signal).then(value => {
      if (!alive.current) return;
      setOAuth(value); setScopes(scopeOptions.map(item => item.id).filter(id => value.requestedScopes.includes(id)));
    }).catch(e => { if (alive.current && e.name !== 'AbortError') setError(e.message); });
    return () => { alive.current = false; controller.abort(); };
  }, [oauthId]);
  useEffect(() => {
    if (!enrollment) return;
    const check = () => {
      if (Date.parse(enrollment.expiresAt) <= Date.now()) {
        setEnrollment(undefined); setExpired(true);
        setNotice('提示词已过期。如果 Agent 已完成接入，先刷新下方连接；尚未接入时再授权生成。');
      }
    };
    check(); const timer = window.setInterval(check, 1000);
    return () => window.clearInterval(timer);
  }, [enrollment?.enrollmentId]);
  useEffect(() => { if (authorizationDraft && !authorizationPreview) authorizationHeading.current?.focus(); }, [authorizationDraft?.connectionId, Boolean(authorizationPreview)]);
  useEffect(() => { if (authorizationPreview) authorizationPreviewHeading.current?.focus(); }, [authorizationPreview]);
  useEffect(() => {
    // React must commit the closed editor and re-enable its opening button
    // before focus can return, including after an asynchronous confirmation.
    if (authorizationDraft || busy) return;
    const opener = authorizationOpener.current;
    if (!opener) return;
    authorizationOpener.current = null;
    if (opener.isConnected && !opener.disabled) opener.focus();
  }, [authorizationDraft, busy]);
  useEffect(() => {
    if (!enrollment) return;
    const controller = new AbortController();
    const check = () => {
      if (document.visibilityState === 'visible') void refresh(controller.signal).catch(() => {});
    };
    const timer = window.setInterval(check, 5000);
    window.addEventListener('focus', check);
    return () => { controller.abort(); window.clearInterval(timer); window.removeEventListener('focus', check); };
  }, [enrollment?.enrollmentId]);

  async function act(fn: () => Promise<void>) {
    if (pending.current || batchOpen) return;
    pending.current = true; setBusy(true); setError(''); setNotice('');
    try { await fn(); }
    catch (e: any) { if (alive.current) setError(e.message); }
    finally { pending.current = false; if (alive.current) setBusy(false); }
  }
  async function copyPrompt() {
    if (!enrollment || Date.parse(enrollment.expiresAt) <= Date.now()) return;
    try { await navigator.clipboard.writeText(enrollment.prompt); setNotice('已复制。请只交给你要接入的 Agent；这个提示词包含一次性短时接入凭据。'); }
    catch { setError('浏览器没有完成复制。请在下方选中提示词手动复制。'); }
  }
  function changeScopes(next: Scope[]) {
    setScopes(next);

  }
  function chooseAgent(value:string){setAgentLabel(value);const key=value.trim().toLowerCase();const aliases:Record<string,AgentConfigurationTarget>={codex:'codex',hermes:'hermes',qoder:'qoder','qoder cn':'qoder-cn',zcode:'zcode','claude code':'claude-code','gemini cli':'gemini-cli',opencode:'opencode',dsh:'deepseek-harness','deepseek harness':'deepseek-harness'};setConfigurationTarget(aliases[key]??'');}
  function chooseConfiguration(value: AgentConfigurationTarget | '') {
    const names: Record<AgentConfigurationTarget, string> = { codex: 'Codex', hermes: 'Hermes', qoder: 'Qoder', 'qoder-cn': 'Qoder CN', zcode: 'ZCode', 'claude-code': 'Claude Code', 'gemini-cli': 'Gemini CLI', opencode: 'OpenCode', 'deepseek-harness': 'DeepSeek Harness' };
    const current = agentLabel.trim().toLowerCase();
    if (value && (Object.values(names).some(label => label.toLowerCase() === current) || current === 'dsh')) setAgentLabel(names[value]);
    setConfigurationTarget(value);
  }
  const authorizationJobs = (connectionId: string) => overview?.jobs.filter(job => job.connectionId === connectionId) ?? [];
  const hasAuthorizationWork = (connectionId: string) => authorizationJobs(connectionId).some(job => ['claimed', 'unknown', 'submitted'].includes(job.state));
  function openAuthorization(connection: ExternalConnection, opener: HTMLButtonElement) {
    if (busy || authorizationDraft || authorizationUncertain || hasAuthorizationWork(connection.id)) return;
    const writes = connection.dataAccess !== 'task' && connection.scopes.some(scope => scope !== 'project.read');
    authorizationOpener.current = opener;
    setAuthorizationDraft({ projectScope:connection.projectScope??'selected', dataAccess:connection.dataAccess??'project', connectionId: connection.id, scopes: [...connection.scopes], projectIds: connection.projectIds.filter(id => overview?.projects.some(project => project.id === id && (!writes || project.canWrite))) });
    setAuthorizationPreview(undefined); setAuthorizationError(''); setAuthorizationUncertain(false); setAuthorizationNeedsRefresh(false);
  }
  function closeAuthorization() {
    if (busy || authorizationUncertain) return;
    setAuthorizationDraft(undefined); setAuthorizationPreview(undefined); setAuthorizationError('');
  }
  function editAuthorization(next: AuthorizationDraft) {
    if (busy || authorizationUncertain) return;
    setAuthorizationDraft(next); setAuthorizationPreview(undefined); setAuthorizationError('');
  }
  function previewAuthorization() {
    if (!authorizationDraft || !overview || !validAuthorization || !changedAuthorization || authorizationUncertain) return;
    const connection = overview.connections.find(item => item.id === authorizationDraft.connectionId && item.state === 'active');
    if (!connection || hasAuthorizationWork(connection.id)) return;
    const projectName = (id: string) => overview.projects.find(project => project.id === id)?.name ?? '已无权查看的项目';
    setAuthorizationPreview({ connection, originalProjects: connection.projectScope==='all-accessible'?['现在及以后我可访问的所有项目']:connection.projectIds.map(projectName), nextProjects: authorizationDraft.projectScope==='all-accessible'?['现在及以后我可访问的所有项目']:authorizationDraft.projectIds.map(projectName),
      pendingJobs: authorizationJobs(connection.id).filter(job => job.state === 'pending'),
      body: Object.freeze({ projectScope:authorizationDraft.projectScope, dataAccess:authorizationDraft.dataAccess, projectIds: Object.freeze([...authorizationDraft.projectIds]), scopes: Object.freeze([...authorizationDraft.scopes]), expectedRevision: connection.authorizationRevision ?? 0,
        expectedPendingJobIds: Object.freeze(authorizationJobs(connection.id).filter(job => job.state === 'pending').map(job => job.id)), requestId: crypto.randomUUID() }) });
    setAuthorizationError('');
  }
  async function confirmAuthorization() {
    const preview = authorizationPreview;
    if (!preview) return;
    await act(async () => {
      setAuthorizationError('');
      const controller = new AbortController();
      const timeout = window.setTimeout(() => controller.abort(), 20_000);
      try {
        // Keep this exact preview and request ID until an explicit response. A
        // transport failure never creates a replacement request or retries it.
        const response = await fetch(`/api/agent-access/connections/${encodeURIComponent(preview.connection.id)}/authorization`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Relay-CSRF': getCsrf() }, body: JSON.stringify(preview.body), signal: controller.signal,
        });
        const result = await response.json();
        if (!response.ok) throw new AuthorizationError(result.error ?? '授权调整没有完成', response.status);
        if (result.connection?.id !== preview.connection.id || typeof result.changed !== 'boolean' || !Array.isArray(result.cancelledJobIds)) throw Error('服务没有返回完整调整结果');
        if (!alive.current) return;
        setOverview(current => current ? { ...current, connections: current.connections.map(connection => connection.id === result.connection.id ? result.connection : connection) } : current);
        setAuthorizationUncertain(false); setAuthorizationDraft(undefined); setAuthorizationPreview(undefined);
        setNotice(result.changed ? `已调整原连接授权，取消 ${result.cancelledJobIds.length} 项待领取任务。通过浏览器授权的客户端需要再次确认；已自动配置的本机 Agent 无需重新接入。没有授予后台调用权限。` : '授权范围保持原样；没有取消任务或重新创建连接。');
        try { await refresh(); } catch { if (alive.current) setError('调整结果已确认，但列表刷新未完成。请手动刷新接入状态。'); }
      } catch (error) {
        if (!alive.current) return;
        if (error instanceof AuthorizationError && [400, 401, 403, 404, 409].includes(error.status)) {
          setAuthorizationUncertain(false); setAuthorizationPreview(undefined); setAuthorizationNeedsRefresh(true);
          setAuthorizationError(error.status === 409 ? `${error.message}。请刷新授权范围，再重新预览；本次未自动重发。` : `${error.message}。请核对账号和项目权限后刷新；本次未自动重发。`);
        } else {
          setAuthorizationUncertain(true);
          setAuthorizationError('尚未取得这次提交的完整结果，未自动重发。请保留本页，点击“用同一请求核对结果”；它沿用原预览和请求编号，不重复创建身份。');
        }
      } finally { window.clearTimeout(timeout); }
    });
  }
  async function prepare() {
    await act(async () => {
      if (oauthId) {
        const result = await api<{ redirectUrl: string }>(`/agent-access/oauth/${encodeURIComponent(oauthId)}/approve`, { projectIds:projectScope==='all-accessible'?[]:projectIds, scopes, projectScope, dataAccess:'task' });
        if (alive.current) window.location.assign(result.redirectUrl);
      } else {
        const value = await api<Enrollment>('/agent-access/enrollments', { name: name.trim(), agentLabel: agentLabel.trim(), projectIds:projectScope==='all-accessible'?[]:projectIds, scopes, projectScope, dataAccess:'task',...(configurationTarget?{configurationTarget}:{}) });
        if (!alive.current) return;
        if (!value.prompt || !Number.isFinite(Date.parse(value.expiresAt))) throw Error('服务没有返回完整接入提示词。请刷新连接状态后再处理。');
        // Keep only display fields in memory. Never save credentials in browser storage or URLs.
        setEnrollment({ enrollmentId: value.enrollmentId, expiresAt: value.expiresAt, prompt: value.prompt, projectIds: value.projectIds, scopes: value.scopes, urls: value.urls });
        setExpired(false);
        try { await navigator.clipboard.writeText(value.prompt); if (alive.current) setNotice('已授权并复制。把提示词发给自己的 Agent，它会按本次范围配置连接。'); }
        catch { if (alive.current) setNotice('已授权。浏览器未允许自动复制，请点击“复制接入提示词”，或手动复制下方正文。'); }
      }
    });
  }

  const selectedConnection = overview?.connections.find(c => c.id === dispatchConnection && c.state === 'active');
  const eligibleTasks = overview?.tasks.filter(task => selectedConnection && (selectedConnection.projectScope==='all-accessible'||selectedConnection.projectIds.includes(task.projectId)) && overview.projects.some(p => p.id === task.projectId && (operation==='read'||p.canWrite))) ?? [];
  const selectedTask = eligibleTasks.find(task => task.id === dispatchTask);
  const origin = overview?.serviceOrigin ?? window.location.origin;
  const permissionChoices = oauth ? scopeOptions.filter(item => oauth.requestedScopes.includes(item.id)) : scopeOptions;
  const consentExpired = oauth && Date.parse(oauth.expiresAt) <= Date.now();
  const authorizationConnection = overview?.connections.find(connection => connection.id === authorizationDraft?.connectionId);
  const authorizationWrites = authorizationDraft?.dataAccess !== 'task' && authorizationDraft?.scopes.some(scope => scope !== 'project.read');
  const authorizationBlocked = !authorizationConnection || authorizationConnection.state !== 'active' || hasAuthorizationWork(authorizationConnection.id);
  const validAuthorization = !!authorizationDraft && (authorizationDraft.projectScope==='all-accessible'||!!authorizationDraft.projectIds.length) && authorizationDraft.scopes.includes('project.read') && authorizationDraft.projectIds.every(id => overview?.projects.some(project => project.id === id && (!authorizationWrites || project.canWrite))) && !authorizationBlocked && !authorizationNeedsRefresh;
  const changedAuthorization = !!authorizationDraft && !!authorizationConnection && (authorizationDraft.projectScope!==(authorizationConnection.projectScope??'selected') || authorizationDraft.dataAccess!==(authorizationConnection.dataAccess??'project') || !sameItems(authorizationDraft.projectIds, authorizationConnection.projectIds) || !sameItems(authorizationDraft.scopes, authorizationConnection.scopes));

  return <main className="agent-gateway" aria-label="统一 Agent 接入">
    <header className="gateway-heading"><p className="eyebrow">让你的 AI 来到同舟</p><h1>{oauthId ? '授权 MCP 客户端' : '添加 Agent'}</h1><p>连接一次，之后在你可访问的项目中选用它。每次只把这项工作所选资料交给 Agent，完成后把报告或成果草稿带回同舟。</p></header>
    <div className="gateway-service"><Link2 size={17} aria-hidden="true" /><span>正在连接的平台 <strong>{origin}</strong></span><small>{/^http:\/\/(localhost|127\.0\.0\.1)(:|$)/.test(origin) ? '本机地址：只适用于这台电脑上的 Agent' : '另一台电脑需要能够访问这个地址'}</small></div>
    <details className="gateway-resources"><summary>正式域名启用后怎么办？</summary><p>提示词由当前平台地址生成。正式入口启用后，在新地址重新授权并让 Agent 更新同舟配置；其他模型和账号设置保留。旧本机凭据不会转发到新域名，也不会自动授权另一台服务器。单纯换域名不需要重写各 Agent 的适配器。</p></details>
    {error && <p className="gateway-message error" role="alert">{error}</p>}
    {notice && <p className="gateway-message" role="status">{notice}</p>}
    {!overview ? <div className="gateway-panel"><p>正在读取你可以授权的项目和已有连接…</p><button disabled={busy} onClick={() => void act(() => refresh())}>重新读取</button></div> : <>
      <div className="gateway-layout">
        <section className="gateway-panel gateway-setup" aria-label="选择接入权限">
          <h2><span className="gateway-step">1</span> 选好接入范围</h2>
          {oauthId && <div className="gateway-callout">{oauth ? <><strong>{oauth.clientName}</strong><p>授权后返回：{oauth.redirectOrigin}</p><small>申请截止 {time(oauth.expiresAt)}。请核对这是你正在连接的客户端。</small></> : <p>正在核对客户端授权申请…</p>}</div>}
          <fieldset disabled={busy || !!enrollment || (Boolean(oauthId) && !oauth)}>
            {!oauthId && <><label>自动配置方式<select aria-label="自动配置方式" value={configurationTarget} onChange={e=>chooseConfiguration(e.target.value as AgentConfigurationTarget|'')}><option value="">只登记协作身份（通用接口）</option>{configurationOptions.map(item=><option key={item.id} value={item.id}>{item.label}</option>)}</select></label><p className="gateway-footnote">自动配置只管理同舟自己的 MCP 项，保留其他模型、账号和权限；保存原值，失败恢复。需要客户端信任确认时由本人处理。尚未实测的客户端会保留验证说明。</p>{configurationTarget==='deepseek-harness'&&<p className="gateway-footnote">dsh 需确认当前会话的工作配置目录及安装来源；仅添加同舟的 MCP 插件项。插件缺失或安装发生变化时给出具体提示。配置检查不代表客户端已加载，也不授予同舟后台调用权限。</p>}</>}
            {!oauthId && <div className="gateway-fields"><label>连接昵称<input maxLength={80} value={name} onChange={e => setName(e.target.value)} placeholder="例如：我的 Windows Codex" /></label><label>Agent 名称<input list="gateway-agents" value={agentLabel} maxLength={80} onChange={e => chooseAgent(e.target.value)} /><datalist id="gateway-agents"><option value="Codex" /><option value="Hermes" /><option value="Qoder" /><option value="ZCode" /><option value="DeepSeek Harness" /><option value="其他 Agent" /></datalist></label></div>}
            <fieldset className="gateway-permissions"><legend>允许哪些操作</legend>{permissionChoices.map(item => <label className="gateway-check" key={item.id}><input type="checkbox" checked={scopes.includes(item.id)} onChange={e => changeScopes(e.target.checked ? [...scopes, item.id] : scopes.filter(scope => scope !== item.id))} /><span><strong>{item.name}</strong><small>{item.detail}</small></span></label>)}</fieldset>
            <fieldset className="gateway-projects"><legend>在哪里可以选用它</legend>
              <label className="gateway-check"><input type="radio" name="project-scope" checked={projectScope==='all-accessible'} onChange={()=>setProjectScope('all-accessible')}/><span><strong>我可访问的所有项目（推荐）</strong><small>包含以后新建或加入的项目；退出项目后立即失去访问权。</small></span></label>
              <label className="gateway-check"><input type="radio" name="project-scope" checked={projectScope==='selected'} onChange={()=>setProjectScope('selected')}/><span>只在指定项目中选用</span></label>
              {projectScope==='selected'&&overview.projects.map(project=><label className="gateway-check" key={project.id}><input type="checkbox" checked={projectIds.includes(project.id)} onChange={e=>setProjectIds(e.target.checked?[...projectIds,project.id]:projectIds.filter(id=>id!==project.id))}/><span>{project.name}</span></label>)}
              <p>资料只按本次工作提供。Agent 不能浏览各项目全文；只读成员可以交付阅读工作，修订仍需项目写入权限。</p>
            </fieldset>
            <p className="gateway-boundary"><ShieldCheck size={18} aria-hidden="true" />不会授予采纳成果、删除项目、邀请成员或调用其他 Agent 的权限。</p>
            <div className="gateway-actions"><button className="primary" disabled={(projectScope==='selected'&&!projectIds.length) || !scopes.length || !scopes.includes('project.read') || (!oauthId && (!name.trim() || !agentLabel.trim())) || Boolean(consentExpired)} onClick={() => void prepare()}>{busy ? '正在处理…' : oauthId ? '确认授权并返回客户端' : expired ? '重新授权并复制提示词' : '授权并复制接入提示词'}</button>{oauthId && <button onClick={() => void act(async () => { const result = await api<{ redirectUrl: string }>(`/agent-access/oauth/${encodeURIComponent(oauthId)}/deny`, {}); if (alive.current) window.location.assign(result.redirectUrl); })}>拒绝授权</button>}</div>
            {!scopes.includes('project.read') && <small>协作需要读取指定项目。请勾选“读取工作资料”，或取消本次接入。</small>}
            {consentExpired && <p role="alert">此授权申请已过期，请回原客户端重新发起连接。</p>}
          </fieldset>
          {!oauthId && <small className="gateway-footnote">提示词只在当前页面临时显示，有效期 15 分钟。刷新、离开页面或退出账号后不再显示；已建立的连接可在下方撤销。</small>}
        </section>
        <aside className="gateway-panel gateway-next" aria-label="把提示词交给 Agent">
          <h2><span className="gateway-step">2</span> 交给你的 Agent</h2>
          {enrollment ? <><div className="gateway-ready"><Check size={20} aria-hidden="true" /><div><strong>接入提示词已准备</strong><small>一次使用 · 截止 {time(enrollment.expiresAt)}</small></div></div><button className="primary" onClick={() => void copyPrompt()}><Copy size={16} aria-hidden="true" />复制接入提示词</button><textarea className="gateway-prompt" aria-label="专属接入提示词" readOnly spellCheck={false} value={enrollment.prompt} /><p>只发给你要接入的 Agent。此页面会自动刷新接入结果；回来即可查看所属电脑和已开放能力，也可手动刷新。</p><button onClick={() => { setEnrollment(undefined); setNotice('已清除页面中的提示词；尚未使用的接入凭据将在原截止时间失效。已建立的连接可在下方撤销。'); }}>清除页面中的提示词</button></> : <><div className="gateway-empty-icon"><Link2 size={30} aria-hidden="true" /></div><p>授权后这里会显示专属提示词。粘贴到 Agent 对话中，让它按说明完成配置和接入检查。</p><p className="muted">Agent 的官方登录、客户端信任或系统授权可能需要你本人完成；页面会说明停在哪一步。</p></>}
          <div className="gateway-native"><Monitor size={20} aria-hidden="true" /><div><strong>希望从同舟主动调用 Agent？</strong><p>接下来准备本机执行入口。它需要设备在线，以及对应 Agent 的执行检查和许可。</p><button onClick={onNative}>准备本机执行 <ArrowRight size={15} aria-hidden="true" /></button></div></div>
          <details className="gateway-resources"><summary>Skill、MCP 与服务说明</summary><p>已有 MCP 支持的客户端可使用统一入口。Skill 是接入说明，本身不会授予权限。</p><a href="/agent/skill.md" target="_blank" rel="noopener noreferrer">查看 Skill <ExternalLink size={13} /></a><a href="/api/agent/v1/guide" target="_blank" rel="noopener noreferrer">查看服务说明 <ExternalLink size={13} /></a><label>MCP 服务地址<input readOnly value={`${origin}/api/mcp`} /></label></details>
        </aside>
      </div>
      <section className="gateway-panel" aria-label="已接入的外部 Agent"><header className="gateway-section-heading"><div><h2><span className="gateway-step">3</span> 我的外部协作连接</h2><p>在 Agent 中工作，成果回到同舟。连接在线状态与模型余额不由页面推测。</p></div><button disabled={busy} onClick={() => void act(async () => { await refresh(); if (alive.current) setNotice('已刷新接入状态。'); })}><RefreshCw size={16} aria-hidden="true" />刷新接入状态</button></header>
        {!oauthId && !!overview.connections.length && !batchOpen && <button disabled={busy || !!authorizationDraft || authorizationUncertain || !!revoke} onClick={() => setBatchOpen(true)}>批量调整原连接</button>}
        {batchOpen && <AgentAuthorizationBatch overview={overview} csrf={getCsrf} onApplied={next => setOverview(current => current ? {...current, connections:current.connections.map(c=>c.id===next.id?next:c)} : current)} onClose={() => {setBatchOpen(false); void refresh().catch(()=>setError('已关闭批量调整；列表刷新失败，请手动刷新。'));}}/>}
        {!overview.connections.length ? <p className="gateway-empty">还没有外部协作连接。让 Agent 完成上面的接入后，再刷新这里。</p> : <div className="gateway-connections">{overview.connections.map(connection => <article className="gateway-connection" key={connection.id}><header><div><h3>{connection.name}</h3><small>{connection.agentLabel} · {platformName(connection.platform)}（客户端报告）· #{connection.clientId.slice(0, 8)}</small></div><span className={`gateway-badge ${connection.state === 'revoked' ? 'muted' : ''}`}>{connection.state === 'active' ? '协作身份已登记' : '已撤销'}</span></header><p>{connection.projectScope==='all-accessible'?'现在及以后我可访问的所有项目':connection.projectIds.map(id => overview.projects.find(p => p.id === id)?.name ?? '已无权查看的项目').join('、')}</p><ul><li>项目资料：{connection.dataAccess==='task'?'只读取本次工作所选资料':connection.capabilities.projectRead ? '保留旧版项目读取授权' : '未开放'}</li><li>文稿任务：{connection.capabilities.documentTasks ? '已授权领取和提交，需在 Agent 会话中执行' : '未开放'}</li><li>同舟主动调用：未支持，需另行准备本机执行入口</li></ul><small>最近通信：{time(connection.lastSeenAt)} · 不代表客户端已加载或仍在线</small><p className="gateway-footnote">{overview.jobs.some(job=>job.connectionId===connection.id&&['submitted','imported','completed'].includes(job.state))?'已收到此连接提交的成果或报告；质量仍按对应版本检查。':overview.jobs.some(job=>job.connectionId===connection.id&&job.state==='claimed')?'此连接已领取工作，正在等待后续回报。':'尚无这条连接交回成果的记录。配置成功与完整工作验收分别记录。'}</p>{connection.configuration && <div className="gateway-configuration" role="status"><strong>{configurationLabels[connection.configuration.state]}</strong><p>{connection.configuration.diagnosticCode ? configReasons[connection.configuration.diagnosticCode] ?? "保留原身份，请让 Agent 查询配置状态后处理。" : "在对应 Agent 重载 MCP 或新开会话，然后读取一次同舟身份。配置检查不表示已支持后台调用。"}</p><small>客户端报告 · {time(connection.configuration.reportedAt)}</small></div>}{connection.state === 'active' && <div className="gateway-actions"><button disabled={busy || (!connection.capabilities.documentTasks&&!connection.capabilities.readTasks)} onClick={() => { setDispatchConnection(connection.id); setOperation(connection.capabilities.documentTasks?'document':'read'); setDispatchTask(''); setConfirmJob(undefined); }}>交给它一项工作</button>{connection.configuration&&<button disabled={busy} onClick={()=>void act(async()=>{const result=await api<{prompt:string}>(`/agent-access/connections/${connection.id}/repair-guide`,{target:connection.configuration!.target});if(alive.current){setRepairPrompt(result.prompt);try{await navigator.clipboard.writeText(result.prompt);setNotice("已复制修复提示词，请交给原来的 Agent。原身份和授权保持。");}catch{setNotice("修复提示词已准备，请从下方复制。");}}})}>复制原连接修复提示词</button>}<button disabled={busy || authorizationUncertain || hasAuthorizationWork(connection.id) || Boolean(authorizationDraft)} onClick={event => openAuthorization(connection, event.currentTarget)}>调整授权</button><button disabled={busy || authorizationUncertain} onClick={() => setRevoke(connection)}>撤销此连接</button></div>}{connection.state === 'active' && hasAuthorizationWork(connection.id) && <p className="gateway-footnote">此连接有已领取、待核实或成果待检查的任务；请先处理这些任务，再调整授权。</p>}</article>)}</div>}
        {authorizationDraft && <section className="gateway-authorization" aria-label="调整连接授权">
          <h3 ref={authorizationHeading} tabIndex={-1}>调整“{authorizationConnection?.name ?? '原连接'}”的授权</h3>
          <p>保留原连接身份。先编辑、再预览，最后确认才修改；不会授予同舟主动调用或后台执行权限。</p>
          {authorizationError && <p className="gateway-message error" role="alert">{authorizationError}</p>}
          {authorizationBlocked && <p role="alert">原连接已不可用，或有已领取、待核实、成果待检查的任务。请先处理，再刷新授权范围。</p>}
          {!authorizationPreview && <>
            <fieldset disabled={busy || authorizationBlocked}>
              <fieldset><legend>调整允许的操作</legend>{scopeOptions.map(item => <label className="gateway-check" key={item.id}><input type="checkbox" checked={authorizationDraft.scopes.includes(item.id)} onChange={event => {
                const next = event.target.checked ? [...authorizationDraft.scopes, item.id] : authorizationDraft.scopes.filter(scope => scope !== item.id);
                editAuthorization({ ...authorizationDraft, scopes: next, projectIds: authorizationDraft.dataAccess !== 'task' && next.some(scope => scope !== 'project.read') ? authorizationDraft.projectIds.filter(id => overview.projects.some(project => project.id === id && project.canWrite)) : authorizationDraft.projectIds });
              }} /><span><strong>{item.name}</strong><small>{item.detail}</small></span></label>)}</fieldset>
              <fieldset><legend>可用项目与资料范围</legend>
                <label className="gateway-check"><input type="checkbox" checked={authorizationDraft.projectScope==='all-accessible'} onChange={e=>editAuthorization({...authorizationDraft,projectScope:e.target.checked?'all-accessible':'selected',dataAccess:'task',projectIds:[]})}/><span>在现在及以后我可访问的所有项目中选用</span></label>
                <label className="gateway-check"><input type="checkbox" disabled={authorizationDraft.projectScope==='all-accessible'} checked={authorizationDraft.dataAccess==='task'} onChange={e=>editAuthorization({...authorizationDraft,dataAccess:e.target.checked?'task':'project'})}/><span>只读取本次工作资料（推荐）</span></label>
                {authorizationDraft.projectScope!=='all-accessible'&&overview.projects.map(project=><label className="gateway-check" key={project.id}><input type="checkbox" disabled={Boolean(authorizationWrites&&!project.canWrite)} checked={authorizationDraft.projectIds.includes(project.id)} onChange={e=>editAuthorization({...authorizationDraft,projectIds:e.target.checked?[...authorizationDraft.projectIds,project.id]:authorizationDraft.projectIds.filter(id=>id!==project.id)})}/><span>{project.name}</span></label>)}
                <p>已有授权不会自动扩大或删除。切换到按工作读取后，旧的全项目读取入口关闭，需重新交付固定工作资料。</p>
              </fieldset>
              {!authorizationDraft.scopes.includes('project.read') && <p>必须保留“读取工作资料”，才能预览。</p>}
              {authorizationDraft.projectScope!=='all-accessible'&&!authorizationDraft.projectIds.length && <p>请至少选择一个仍有权授权的项目。</p>}
              {!changedAuthorization && <p className="muted">项目与权限没有变化，无需提交。</p>}
              {authorizationNeedsRefresh && <p>当前预览已失效，请先刷新授权范围，再重新预览。</p>}
              <div className="gateway-actions"><button className="primary" disabled={!validAuthorization || !changedAuthorization} onClick={previewAuthorization}>预览授权调整</button><button onClick={closeAuthorization}>取消调整</button></div>
            </fieldset>
            <button disabled={busy} onClick={() => void act(async () => { await refresh(); if (alive.current) { setAuthorizationError(''); setAuthorizationNeedsRefresh(false); setNotice('已刷新当前授权和任务状态；你的编辑保留，请重新预览。'); } })}>刷新授权范围</button>
            {authorizationBlocked && <button disabled={busy} onClick={closeAuthorization}>关闭调整</button>}
          </>}
          {authorizationPreview && <div className="gateway-confirm" role="group" aria-label="预览授权调整">
            <h3 ref={authorizationPreviewHeading} tabIndex={-1}>核对原范围与新范围</h3>
            <div className="gateway-authorization-comparison"><div><h4>原授权</h4><p>资料：{authorizationPreview.connection.dataAccess==='task'?'本次工作':'所选项目'}</p><p>项目：{authorizationPreview.originalProjects.join('、')}</p><ul>{scopeOptions.filter(item => authorizationPreview.connection.scopes.includes(item.id)).map(item => <li key={item.id}>{item.name}</li>)}</ul></div><div><h4>调整后</h4><p>资料：{authorizationPreview.body.dataAccess==='task'?'本次工作':'所选项目'}</p><p>项目：{authorizationPreview.nextProjects.join('、')}</p><ul>{scopeOptions.filter(item => authorizationPreview.body.scopes.includes(item.id)).map(item => <li key={item.id}>{item.name}</li>)}</ul></div></div>
            <div><h4>将取消的待领取任务（{authorizationPreview.pendingJobs.length}）</h4>{authorizationPreview.pendingJobs.length ? <ul>{authorizationPreview.pendingJobs.map(job => <li key={job.id}>{overview.tasks.find(task => task.id === job.taskId)?.title ?? '文稿任务'} · #{job.id.slice(0, 8)}</li>)}</ul> : <p>没有待领取任务。</p>}</div>
            <p>已领取、待核实或成果待检查的任务不会强行取消；服务端会在提交时再次核对。</p>
            <p>原连接 ID 保持不变。通过浏览器授权的客户端需要再次确认；已自动配置的本机 Agent 无需重新接入。原成果和历史记录保留。</p>
            <div className="gateway-actions"><button disabled={busy || authorizationUncertain} onClick={() => { setAuthorizationPreview(undefined); setAuthorizationError(''); }}>返回修改</button><button className="primary" disabled={busy || (!authorizationUncertain && authorizationBlocked)} onClick={() => void confirmAuthorization()}>{busy ? '正在核对提交…' : authorizationUncertain ? '用同一请求核对结果' : '确认调整授权'}</button><button disabled={busy || authorizationUncertain} onClick={closeAuthorization}>取消调整</button></div>
          </div>}
        </section>}
        {revoke && <div className="gateway-confirm" role="group" aria-label="确认撤销连接"><h3>撤销“{revoke.name}”？</h3><p>这台 Agent 将不能继续读取项目或提交成果。已收到的成果和历史记录保留。</p><div className="gateway-actions"><button disabled={busy} onClick={() => setRevoke(undefined)}>返回</button><button className="danger" disabled={busy} onClick={() => void act(async () => { await api(`/agent-access/connections/${encodeURIComponent(revoke.id)}/revoke`, {}); if (alive.current) setRevoke(undefined); await refresh(); if (alive.current) setNotice('已撤销该连接。'); })}>确认撤销</button></div></div>}
      </section>
      {repairPrompt&&<section className="gateway-panel"><h2>原连接修复</h2><p>不创建新身份，不扩大权限。请交给原来的 Agent 处理，完成后刷新接入状态。</p><textarea className="gateway-prompt" aria-label="修复接入提示词" readOnly value={repairPrompt}/><button onClick={()=>setRepairPrompt('')}>收起修复提示词</button></section>}
      {selectedConnection && <section className="gateway-panel gateway-task" aria-label="交付文稿任务"><h2>交给“{selectedConnection.name}”</h2><p>先在工作区建立文稿任务，在这里确认指令和准确父版本，再让 Agent 领取。此操作不会启动 Agent 或调用模型。</p><fieldset disabled={busy}><label>工作方式<select aria-label="外部工作方式" value={operation} onChange={e=>{setOperation(e.target.value as 'document'|'read');setDispatchTask('');setConfirmJob(undefined);}}><option value="document" disabled={!selectedConnection.capabilities.documentTasks}>修订文稿，提交草稿</option><option value="read" disabled={!selectedConnection.capabilities.readTasks}>只读资料，返回报告</option></select></label><label>选择文稿任务<select value={dispatchTask} onChange={e => { setDispatchTask(e.target.value); setConfirmJob(undefined); }}><option value="">请选择</option>{eligibleTasks.map(task => <option key={task.id} value={task.id}>{overview.projects.find(p => p.id === task.projectId)?.name} · {task.title}</option>)}</select></label><label>本次要求<textarea value={instruction} maxLength={8000} onChange={e => { setInstruction(e.target.value); setConfirmJob(undefined); }} placeholder="例如：根据项目资料修订这份介绍，保留事实，语言更容易理解。" /></label><div className="gateway-actions"><button className="primary" disabled={!selectedTask || !instruction.trim()} onClick={() => selectedTask && setConfirmJob({ connection: selectedConnection, task: selectedTask, instruction: instruction.trim(), operation, requestId: crypto.randomUUID() })}>预览交付任务</button><button onClick={() => { setDispatchConnection(''); setConfirmJob(undefined); }}>收起</button></div></fieldset>
        {confirmJob && <div className="gateway-confirm" role="group" aria-label="确认交付文稿任务"><h3>{confirmJob.task.title}</h3><p>接收连接：{confirmJob.connection.name}</p><p>固定父版本：{confirmJob.task.latestVersion?.id ?? '尚无版本，提交首份文稿'}</p><p>本次资料：{confirmJob.task.sources?.length?confirmJob.task.sources.map(source=>source.name).join('、'):'没有附加资料'}。仅提供这些固定资料、任务目标与验收要求，以及上述父版本正文。</p><pre>{confirmJob.instruction}</pre><p>{confirmJob.operation==='read'?'只允许读取固定资料并回报，不写入文稿。报告由外部 Agent 提供，不等于平台验收通过。':'提交先保存为草稿，查看后才能导入；采纳仍在工作台单独确认。'}</p><div className="gateway-actions"><button disabled={busy} onClick={() => setConfirmJob(undefined)}>返回修改</button><button className="primary" disabled={busy} onClick={() => void act(async () => { await api('/agent-access/jobs', { connectionId: confirmJob.connection.id, taskId: confirmJob.task.id, parentVersionId: confirmJob.task.latestVersion?.id, parentHash: confirmJob.task.latestVersion?.hash, taskInputHash:confirmJob.task.inputHash, instruction: confirmJob.instruction, operation:confirmJob.operation, requestId: confirmJob.requestId }); if (alive.current) { setConfirmJob(undefined); setInstruction(''); } await refresh(); if (alive.current) setNotice('已交付，等待该 Agent 领取；没有启动模型。'); })}>确认交付，等待 Agent 领取</button></div></div>}
      </section>}
      {!!overview.jobs.length && <section className="gateway-panel" aria-label="外部任务进度"><h2>任务进度</h2><div className="gateway-jobs">{overview.jobs.map(job => <article key={job.id}><div><strong>{overview.tasks.find(task => task.id === job.taskId)?.title ?? '文稿任务'}</strong><small>{overview.connections.find(c => c.id === job.connectionId)?.name ?? '原连接'} · {time(job.updatedAt)}</small></div><span>{jobLabels[job.state]}</span>{job.reason && <p>{job.reason}</p>}{job.readReport&&<details><summary>查看外部只读报告</summary><pre>{job.readReport.summary}</pre></details>}<button onClick={() => onOpenTask(job.projectId, job.taskId, job.parentVersionId)}>打开对应任务</button>{(job.state === 'pending' || job.state === 'unknown') && <button disabled={busy} onClick={() => { setResolvingJob(job); setConfirmedStopped(false); }}>核实并取消此任务</button>}</article>)}</div>{resolvingJob && <div className="gateway-confirm" role="group" aria-label="核实外部任务已停止"><h3>先核实 Agent 是否还在工作</h3><p>请在“{overview.connections.find(c => c.id === resolvingJob.connectionId)?.name ?? '原 Agent'}”中确认这项工作已停止，或尚未开始执行。同舟无法远程停止这个外部 Agent。</p><p>取消后保留原任务记录，允许你重新交付；不要在原任务仍执行时重新派发。</p><label className="gateway-check"><input type="checkbox" checked={confirmedStopped} disabled={busy} onChange={event => setConfirmedStopped(event.target.checked)} /><span>我已在对应 Agent 确认此任务已停止或尚未执行</span></label><div className="gateway-actions"><button disabled={busy} onClick={() => { setResolvingJob(undefined); setConfirmedStopped(false); }}>暂不取消</button><button className="danger" disabled={busy || !confirmedStopped} onClick={() => void act(async () => { await api(`/agent-access/jobs/${encodeURIComponent(resolvingJob.id)}/resolve`, { confirmedStopped: true }); if (alive.current) { setResolvingJob(undefined); setConfirmedStopped(false); } await refresh(); if (alive.current) setNotice('已按你的核实结果取消原任务，历史记录保留。需要继续时请重新预览交付。'); })}>确认已停止，取消原任务</button></div></div>}</section>}
      {!!overview.proposals.length && <section className="gateway-panel" aria-label="收到的外部成果"><h2>收到的成果草稿</h2><p>下面的模型和检查结果来自外部 Agent 自述；同舟未据此判定测试通过。</p><div className="gateway-proposals">{overview.proposals.map(proposal => <article key={proposal.id}><header><h3>{overview.tasks.find(task => task.id === proposal.taskId)?.title ?? '文稿成果'}</h3><span className="gateway-badge">{proposal.state === 'imported' ? '已导入固定版本' : '等待检查'}</span></header><p>{proposal.summary}</p><small>基于版本：{proposal.parentVersionId ?? '首份文稿'} · 外部报告模型：{proposal.reportedModel ?? '未报告'}</small>{!!proposal.reportedChecks?.length && <details><summary>Agent 自述检查 · 未经平台验证</summary><ul>{proposal.reportedChecks.map((report, index) => <li key={index}>{report}</li>)}</ul></details>}<details><summary>查看提交正文</summary><pre tabIndex={0}>{proposal.content}</pre></details><div className="gateway-actions">{proposal.state === 'pending' && <button className="primary" disabled={busy} onClick={() => void act(async () => { await api(`/agent-access/proposals/${encodeURIComponent(proposal.id)}/import`, {}); await refresh(); if (alive.current) setNotice('已导入为新的固定版本。尚未采纳，也未标记测试通过。'); })}>导入为固定版本（不采纳）</button>}<button onClick={() => onOpenTask(proposal.projectId, proposal.taskId, proposal.versionId ?? proposal.parentVersionId)}>在工作台查看</button></div></article>)}</div></section>}
    </>}
  </main>;
}
