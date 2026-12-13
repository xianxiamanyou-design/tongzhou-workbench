import { SidebarContent } from './workspace-shell.js';
import { useEffect, useRef, useState } from "react";
import { ConnectionSetupPanel } from './connection-setup.js';
import {PluginsPanel,RuntimeVersionsPanel} from './plugins-ui.js';
import {UpdatesPanel} from './updates-ui.js';
import type {UpstreamUpdatesView} from '../../../packages/contracts/src/upstream-updates.js';
import { AgentOnboarding } from './agent-onboarding.js';
import { connectionDisplay } from './connection-display.js';
import { DeepSeekConnectionForm } from './deepseek-connections.js';
import { deepSeekConfigurationAvailable } from '../../../packages/contracts/src/deepseek-connections.js';
import { ModalPanel } from './layers.js';
import { DevicesPanel } from './devices.js';
import { Plus } from 'lucide-react';
import type { ConnectionOnboardingView } from '../../../packages/contracts/src/connection-onboarding.js';
import type {
  AgentConnection,
  AgentProductStatus,
  Project,
  ReasoningEffort,
} from "../../../packages/contracts/src/index.js";
import { api } from "./main.js";
import { agentName } from "../../../packages/contracts/src/index.js";
import { QoderAcceptancePanel } from "./qoder-acceptance.js";
import type { ZCodeDeploymentStatus } from "../../../packages/contracts/src/zcode-deployment.js";
import { UsagePanel } from "./usage-ui.js";
import { SkillsPanel } from "./skills-ui.js";
import { ApiConnectionForm, ApiCheckNotice, apiProtocolName } from "./api-connections.js";
import type { ManagedApiConnection } from "../../../packages/contracts/src/api-management.js";
import { connectionStatus, type RemovedConnectionSummary } from "../../../packages/contracts/src/connection-management.js";
import { ConnectionRow, ConnectionEditor, RemoveConnectionDialog } from "./connection-controls.js";
import "./workflow.css";
import "./workspace-tools.css";
export type ConnectionSelection = { connectionId: string; model: string; effort?: ReasoningEffort };
export function ConnectionChoice({
  connections,
  value,
  onChange,
  label,
}: {
  connections: AgentConnection[];
  value: ConnectionSelection;
  onChange: (value: ConnectionSelection) => void;
  label: string;
}) {
  const selected = connections.find((c) => c.id === value.connectionId);
  const selectedModel = selected?.models?.find((item) => item.id === value.model);
  return (
    <fieldset className="connection-choice">
      <legend>{label}</legend>
      <label>
        执行入口
        <select
          aria-label={`${label}执行入口`}
          value={value.connectionId}
          onChange={(e) => {
            const c = connections.find((c) => c.id === e.target.value);
            onChange({
              connectionId: c?.id ?? "",
              model: c?.defaultModel ?? c?.models?.[0]?.id ?? "",
              effort: undefined,
            });
          }}
        >
          <option value="">选择已授权连接</option>
          {connections.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name ?? c.agent} · {c.deviceExecutionScope?(c.deviceExecutionScope.goalPolicy?'文稿／两步接力许可':'仅文稿'):c.health === "ready" ? "已检查" : "待检查"}
            </option>
          ))}
        </select>
      </label>
      <label>
        本次模型
        <select
          aria-label={`${label}模型`}
          value={value.model}
          onChange={(e) => onChange({ ...value, model: e.target.value, effort: undefined })}
        >
          <option value="">选择模型</option>
          {selected?.models?.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        本次思考强度
        <select
          aria-label={`${label}思考强度`}
          value={value.effort ?? ""}
          onChange={(e) => onChange({ ...value, effort: (e.target.value || undefined) as ReasoningEffort | undefined })}
          disabled={!selectedModel?.supportedReasoningEfforts?.length}
        >
          <option value="">{selected?.deviceExecutionScope?`设备许可（${selected.deviceExecutionScope.effort??'运行时默认'}）`:`运行时默认${selectedModel?.defaultReasoningEffort ? `（${selectedModel.defaultReasoningEffort}）` : ""}`}</option>
          {selectedModel?.supportedReasoningEfforts?.map((effort) => <option key={effort} value={effort}>{effort}</option>)}
        </select>
      </label>
      {selected?.deviceExecutionScope?<small>文稿／只读审阅{selected.deviceExecutionScope.goalPolicy?'及有界两步接力许可':''}；本次使用已固定的设备模型和思考许可，不能在网页扩大范围。真实任务能力另行验证。</small>:!selectedModel?.supportedReasoningEfforts?.length && value.model && <small>此目录尚无思考强度信息；连接所有者可到“我的 AI”检查并刷新模型。</small>}
      {selected && <UsagePanel connectionId={selected.id} compact />}
    </fieldset>
  );
}
export function ConnectionsPage({ selection: selectedId, onSelect, onOpenGateway }: { selection: string; onSelect: (id: string, replace?: boolean) => void; onOpenGateway: () => void }) {
  const [connections, setConnections] = useState<AgentConnection[]>([]);
  const [updates,setUpdates]=useState<UpstreamUpdatesView>();
  const [environment, setEnvironment] = useState<ConnectionOnboardingView>();
  const environmentRef = useRef<ConnectionOnboardingView | undefined>(undefined);
  const [removed, setRemoved] = useState<RemovedConnectionSummary[]>([]);
  const [editing, setEditing] = useState<AgentConnection>();
  const [deepseekEditing, setDeepseekEditing] = useState<AgentConnection>();
  const [deepseekBusy, setDeepseekBusy] = useState(false);
  const [removing, setRemoving] = useState<AgentConnection>();
  const [catalog, setCatalog] = useState<{
    canCheckZcode: boolean;
    canCheckQoderCN: boolean;
    qoderCN: AgentProductStatus | null;
    zcode: AgentProductStatus | null;
    zcodeDeployment?: ZCodeDeploymentStatus | null;
    candidates: { id: string; name: string; state: string; guide: string | null }[];
  } | null>(null);
  const setSelectedId = (id: string) => onSelect(id);
  const selection = useRef({ selectedId, onSelect });
  selection.current = { selectedId, onSelect };
  const [inspectionModel, setInspectionModel] = useState("");
  const [projects, setProjects] = useState<Project[]>([]);
  const [busy, setBusy] = useState(false),
    [notice, setNotice] = useState("");
  const qoderConnection = connections.find(c => c.agent === "qoder-cn"&&c.deviceId==='local-mac');
  const qoderDailyReady = qoderConnection?.releaseState === "ready" && qoderConnection.health === "ready" && qoderConnection.state === "enabled";
  const zcodeConnection = connections.find(c => c.agent === "zcode"&&c.deviceId==='local-mac');
  const deepseekConnection = connections.find(c => c.agent === 'deepseek-harness' && c.deviceId === 'local-mac');
  const zcodeDailyReady = zcodeConnection?.releaseState === "ready" && zcodeConnection.health === "ready" && zcodeConnection.state === "enabled";
  async function refresh() {
    const env = environmentRef.current ?? await api<ConnectionOnboardingView>('/connection-onboarding');
    environmentRef.current = env;
    const [c, p, products, deleted] = await Promise.all([
      api<AgentConnection[]>("/connections"),
      api<Project[]>("/projects"),
      env.nativeHostAvailable ? api<typeof catalog>("/agent-products") : Promise.resolve(null),
      api<RemovedConnectionSummary[]>("/connections/removed"),
    ]);
    setConnections(c);
    setEnvironment(env);
    const current = selection.current.selectedId;
    if ((!current.startsWith("product:") && current !== "personal-skills" && !c.some(item => item.id === current)) ||
      (env.platform !== 'darwin' && ['product:qoder-cn', 'product:zcode'].includes(current)) || (!env.modelApiAvailable && current === 'product:api'))
      selection.current.onSelect('product:add', true);
    setProjects(p);
    setCatalog(products);
    setRemoved(deleted);
  }
  const unsupportedIds = environment && environment.platform !== 'darwin' ? connections.filter(c => c.deviceId === 'local-mac' && !c.api && !c.deviceLocalConnectionId).map(c => c.id) : [];
  // A failed check does not delete a connection. Keep its identity visible so the
  // owner can repair it instead of mistaking a preparation card for lost setup.
  const visibleConnections = connections;
  useEffect(() => {
    void refresh().catch((e) => setNotice(e.message));
  }, []);
  useEffect(() => { window.scrollTo({ top: 0, behavior: 'auto' }); }, [selectedId]);
  useEffect(()=>{if(selectedId!=='product:updates')return;let live=true;void api<UpstreamUpdatesView>('/upstream-updates').then(v=>{if(live)setUpdates(v);}).catch(e=>{if(live)setNotice(e.message);});return()=>{live=false;};},[selectedId]);
  async function act(
    fn: () => Promise<unknown>,
    progress = "正在保存，请稍候…",
  ) {
    setBusy(true);
    setNotice(progress);
    try {
      await fn();
      await refresh();
      setNotice("已更新。尚未启动任何模型任务。");
    } catch (e: any) {
      setNotice(e.message);
      try { await refresh(); } catch { /* Keep the original diagnostic and the explicit reload action. */ }
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="tools-page">
      <header>
        <p className="eyebrow">连接与模型</p>
        <h1>我的 AI</h1>
        <p>
          添加和管理你自己的 Agent 与模型 API。登记身份、接入检查和任务授权分别进行；每次模型任务都需确认。
        </p>
      </header>
      {notice && (
        <p role="status" className="tool-notice">
          {notice}
        </p>
      )}
      {!environment && <div className="tool-actions"><button disabled={busy} onClick={() => void act(refresh, '正在重新读取连接…')}>重新读取连接</button></div>}
      {environment && !visibleConnections.length && (
        <p>
          还没有自己的连接。从“添加连接”选择已有 Agent 或模型 API；共享项目只能请求所有者已授权的 AI。
        </p>
      )}
      <div className="connection-center">
        <SidebarContent><nav className="connection-list" aria-label="我的 AI 连接">
          <button className="add-connection" onClick={onOpenGateway}><Plus size={16} aria-hidden="true" /><strong>添加 Agent · 统一接入</strong></button>
          <button className={`add-connection${selectedId === 'product:add' ? ' selected' : ''}`} onClick={() => setSelectedId('product:add')}><Plus size={16} aria-hidden="true" /><strong>添加连接</strong></button>
          <h2>我的连接</h2>
          {!environment && <p className="connection-empty">正在读取连接…</p>}
          {environment && !visibleConnections.length && <p className="connection-empty">你添加的连接会显示在这里。候选 Agent 不代表已接通。</p>}
          {visibleConnections.map((c) => <ConnectionRow key={c.id} c={c} selected={selectedId === c.id} busy={busy} unsupported={unsupportedIds.includes(c.id)}
            onSelect={() => setSelectedId(c.id)} onEdit={() => { setSelectedId(c.id); setEditing(c); }} onRemove={() => setRemoving(c)} />)}
          {!!removed.length && <details className="removed-connections"><summary>已删除的连接（{removed.length}）</summary>
            <small>恢复后须重新启用、检查与授权。</small>
            {removed.map(c => <div key={c.id}><span><strong title={c.name ?? c.agent}>{c.name ?? agentName(c.agent)}</strong><small>{c.defaultModel ?? "未选择模型"}</small></span>
              <button disabled={busy} onClick={() => void act(() => api(`/connections/${c.id}/restore`, { removalId: c.removal.id }))}>恢复</button>
            </div>)}
          </details>}
          <h2>外部助手</h2>
          <button onClick={onOpenGateway}><strong>外部 Agent 协作</strong><span>查看接入、交付文稿和收取成果</span></button>
          <button className={selectedId === "product:doubao" ? "selected" : ""} onClick={() => setSelectedId("product:doubao")}><strong>豆包 · 人工交接</strong><span>不自动调用 · 用量未知</span></button>
          <h2>接入准备</h2>
          <button className={selectedId === 'product:deepseek-harness' ? 'selected' : ''} onClick={() => setSelectedId('product:deepseek-harness')}><strong>DeepSeek Harness · dsh</strong><span>在 Agent 中协作 · 原生调用候选</span></button>
          <button className={selectedId === 'product:plugins' ? 'selected' : ''} onClick={() => setSelectedId('product:plugins')}><strong>插件与能力</strong><span>内置接入 · 系统范围 · 待适配候选</span></button>
          <button className={selectedId === 'product:updates' ? 'selected' : ''} onClick={() => setSelectedId('product:updates')}><strong>更新与新功能</strong><span>官方版本 · 候选评估 · 验证后切换</span></button>
          <button className={selectedId === 'product:devices' ? 'selected' : ''} onClick={() => setSelectedId('product:devices')}><strong>我的设备</strong><span>配对 · 人工核对 · 在线与撤销</span></button>
          <button className={selectedId === "product:setup" ? "selected" : ""} onClick={() => setSelectedId("product:setup")}><strong>连接自助与换机</strong><span>重启检查 · 配置引导 · 偏好迁移</span></button>
          {environment?.modelApiAvailable && <button className={selectedId === "product:api" ? "selected" : ""} onClick={() => setSelectedId("product:api")}><strong>添加模型 API</strong><span>DeepSeek · 兼容 API · 中转站</span></button>}
          <button className={selectedId === "personal-skills" ? "selected" : ""} onClick={() => setSelectedId("personal-skills")}><strong>个人 Skill</strong><span>导入、版本与主动分享</span></button>
          {environment?.platform === 'darwin' && <button className={selectedId === "product:qoder-cn" ? "selected" : ""} onClick={() => setSelectedId("product:qoder-cn")}>
            <strong>Qoder CN</strong>
            <span>{qoderConnection ? connectionDisplay(qoderConnection).label : catalog?.qoderCN?.authenticated === true ? "已登录 · 权限核验中" : "查看安装与登录状态"}</span>
            <small>{qoderDailyReady ? "日常使用已开放" : "暂不可执行任务"}</small>
          </button>}
          <button className={selectedId === "product:guide" ? "selected" : ""} onClick={() => setSelectedId("product:guide")}>
            <strong>其他接入指引</strong>
            <span>Kimi、Claude Code 等</span>
          </button>
          {environment?.platform === 'darwin' && <button className={selectedId === "product:zcode" ? "selected" : ""} onClick={() => setSelectedId("product:zcode")}>
            <strong>ZCode</strong><span>{zcodeConnection ? connectionDisplay(zcodeConnection).label : "独立 Host · 尚未建立连接"}</span>
          </button>}
        </nav></SidebarContent>
        {connections.filter((c) => c.id === selectedId).map((c) => <div key={c.id}><ConnectionCard
          key={`${c.id}:${c.name}:${(c as ManagedApiConnection).apiManagement?.revision}:${c.checkedAt}:${c.state}:${c.defaultModel}:${c.projectIds?.join(",")}`}
          c={c} projects={projects} busy={busy} act={act} unsupported={unsupportedIds.includes(c.id)} onAdd={() => setSelectedId('product:add')} onEdit={() => setEditing(c)} onConfigureDeepseek={deepSeekConfigurationAvailable(environment)?()=>setDeepseekEditing(c):undefined} /><RuntimeVersionsPanel connection={c} onChanged={refresh}/></div>)}
      {!selectedId && !environment && <section className="tool-card"><h2>添加连接</h2><p>正在读取当前环境支持的接入方式…</p></section>}
      {selectedId === "personal-skills" && <section className="tool-card"><SkillsPanel /></section>}
      <section className="tool-card" hidden={!selectedId.startsWith("product:")}>
        {selectedId === 'product:plugins' && <PluginsPanel/>}
        {selectedId === 'product:deepseek-harness' && <>
          <h2>DeepSeek Harness · dsh</h2>
          <h3>在 Agent 中协作</h3><p>在统一接入页选定项目权限，复制提示词给 dsh，配置同舟工具。配置成功只代表协作入口接通，不等于同舟可以后台启动 dsh。</p>
          <button onClick={onOpenGateway}>打开统一接入</button>
          <h3>由同舟调用（候选）</h3><p>先保存准确配置，再检查安装与空会话，最后逐步确认真实任务验收。未完成验收不会出现在普通任务的可用列表中。</p>
          {deepseekConnection ? <><p>已保留你的 dsh 连接，优先在原连接查看和修复。</p><button onClick={()=>setSelectedId(deepseekConnection.id)}>打开原 dsh 连接</button></>
            : deepSeekConfigurationAvailable(environment) ? <DeepSeekConnectionForm onSaved={async key=>{await refresh();setSelectedId(key);}}/>
            : <p>原生配置候选当前仅开放 Apple 芯片 Mac 本机服务。Windows、Intel Mac 和云端设备调用尚待适配与验收；可以先查看上方的外部协作入口。</p>}
        </>}
        {selectedId === 'product:updates' && (updates?<UpdatesPanel view={updates} onRefresh={async input=>setUpdates(await api('/upstream-updates/refresh',input))} onAssess={async (id,input)=>setUpdates(await api(`/upstream-updates/features/${id}/assessment`,input))}/>:<p>正在读取更新记录…</p>)}
        {selectedId === 'product:add' && (environment ? <AgentOnboarding view={environment} openApi={() => setSelectedId('product:api')} onChanged={refresh} /> : <><h2>添加连接</h2><p>正在读取当前环境支持的接入方式…</p></>)}
        {selectedId === 'product:devices' && <DevicesPanel onChanged={refresh} />}
        {selectedId === "product:setup" && <ConnectionSetupPanel openConnection={setSelectedId} onChanged={refresh} unsupportedIds={unsupportedIds}/>}
        {selectedId === "product:doubao" && <><h2>豆包 · 外部助手</h2><p>采用人工任务包交接，不是已接通的 Agent；不在 @AI 或自动执行选项中。</p><ol><li>在项目中选择文稿或小网页任务，打开右栏“成果”。</li><li>展开“豆包 · 人工交接”，选择资料，预览后保存任务包。</li><li>复制或下载任务包，在自己的豆包中完成工作。</li><li>回到此任务粘贴文稿或上传约定网页文件，预检差异后保存新版本。</li><li>用平台已有 AI 审阅、修订，最后由负责人采纳。</li></ol><p>本机安装和用户提供的会员信息不证明 API 资格。平台不读取私人聊天、Cookie、密码、余额或内部工具日志。</p><a href="https://lf9-cdn-tos.draftstatic.com/obj/ies-hotsoon-draft/grace_legal/doubao_member_copywrite_for_ai.html" target="_blank" rel="noreferrer">官方会员功能说明</a></>}
        {selectedId === "product:api" && <ApiConnectionForm projects={projects} onSaved={async key=>{await refresh();setSelectedId(key);}}/>}
        <div hidden={selectedId !== "product:guide"}>
        <h2>添加或了解接入</h2>
        <p>
          从“添加连接”查看当前环境支持的 Agent。已有连接可直接管理；候选指引不代表已连接。
        </p>
        <ol>
          <li>在原应用完成安装与登录。</li>
          <li>
            点击“检查连接”：检查安装、协议、独立空会话和受控工具，并查询模型目录；可能联系官方认证服务，不发送任务正文。
          </li>
          <li>选择默认模型；自己可在有权工作的项目中选用。允许队友请求此连接时，再单独勾选共享项目。</li>
          <li>进入项目提交任务，预览具体内容后再确认执行。</li>
        </ol>
        </div>
        <div className="connection-guide" hidden={selectedId !== "product:qoder-cn"}>
        <h2>Qoder CN 接入准备</h2>
        <p>检查安装；对已核验的官方版本检查协议与独立空会话，可能联系官方认证服务。不发送任务正文、不复制个人凭据；检查结果不是可执行连接。</p>
        {catalog?.qoderCN?.modelOptions?.length ? <label>检查此模型的会话与思考档位
          <select aria-label="Qoder 检查模型" value={inspectionModel} disabled={busy} onChange={e => setInspectionModel(e.target.value)}>
            <option value="">检查运行时默认模型</option>
            {catalog.qoderCN.modelOptions.map(m => <option key={m.id} value={m.id}>{m.name} · {m.id}</option>)}
          </select>
        </label> : null}
        {catalog?.canCheckQoderCN && <button disabled={busy} onClick={() => void act(
          () => api("/agent-products/qoder-cn/check", inspectionModel ? { model: inspectionModel } : {}), "正在检查 Qoder CN 安装与协议，不发送任务正文…",
        )}>检查 Qoder CN 安装</button>}
        {catalog?.qoderCN && <div aria-label="Qoder CN 接入状态">
          <p>安装文件：{catalog.qoderCN.installed ? (catalog.qoderCN.version ?? "已找到，身份与版本待核实") : "未找到"} · 可执行任务：{qoderDailyReady ? "已开放" : "未开放"} · 真实验收：{qoderConnection?.realTaskVerified ? "已完成（以当前检查为准）" : "未完成"}</p>
          <p>协议：{catalog.qoderCN.protocolChecked ? "已检查" : "未通过／未检查"} · 认证：{catalog.qoderCN.authenticated === true ? "已登录（空会话通过）" : catalog.qoderCN.authenticated === false ? "需要登录" : "尚未核实"} · 模型目录：{catalog.qoderCN.modelCatalogChecked ? `${catalog.qoderCN.models.length} 项` : "尚未核实"}</p>
          {catalog.qoderCN.modelCatalogChecked && <p>目录快照：{catalog.qoderCN.models.join("、")}。Auto 不代表固定底层模型；此处不证明额度或思考强度。</p>}
          {catalog.qoderCN.extensionChecks && <ul>{Object.entries(catalog.qoderCN.extensionChecks).map(([kind, state]) =>
            <li key={kind}>{kind}：{state === "empty" ? "发现清单为空（不代表运行权限）" : state === "not_empty" ? "发现清单非空（不代表已启用）" : "未核实／超时"}</li>)}</ul>}
          {catalog.qoderCN.sessionModel && <p>会话报告的配置：{catalog.qoderCN.sessionModel}；生成时实际模型：尚无真实生成证据。</p>}
          {catalog.qoderCN.modelOptions?.filter(m => m.id === catalog.qoderCN?.sessionModel).map(m => <p key={m.id}>
            {m.name} 的思考档位：{m.supportedReasoningEfforts?.join(" / ") ?? "未知，使用运行时默认"}。不推广到其他模型。</p>)}
          {catalog.qoderCN.isolation && <details><summary>要求禁用与实际验证结果</summary>
            <p>启动配置要求：{catalog.qoderCN.isolation.requested.join("；")}</p>
            <p>运行时证据：{catalog.qoderCN.isolation.runtime === "verified" ? "已核验" : "未通过完整核验"}。{catalog.qoderCN.isolation.detail}</p>
            <p>适配器：{catalog.qoderCN.adapterVersion}；工具策略：{catalog.qoderCN.toolPolicyVersion}</p>
          </details>}
          <p>{catalog.qoderCN.detail}</p><p>下一步：{catalog.qoderCN.nextStep}</p>
          <small>检查于 {new Date(catalog.qoderCN.checkedAt!).toLocaleString()}；仅代表当时的安装文件快照。</small>
        </div>}
        <ol>
          <li>确认自己的 CN 账号权益覆盖 CLI，不自动兑换学生优惠或购买订阅。</li>
          <li>按官方说明安装；国际版 Qoder 与 CN 版不能混用。</li>
          <li>在项目终端运行 <code>npm run qoder:login</code>，自行完成官方登录；使用平台专用配置，不复制原应用凭据。之后重新检查，待模型和工具隔离核验通过再开放任务。</li>
        </ol>
        <a href="https://docs.qoder.cn/cli/installation" target="_blank" rel="noopener noreferrer">Qoder CN 官方安装说明</a>
        {qoderConnection && selectedId === "product:qoder-cn" && <UsagePanel connectionId={qoderConnection.id} />}
        {catalog?.canCheckQoderCN && <QoderAcceptancePanel checkedAt={catalog.qoderCN?.checkedAt} />}
        </div>
        <div hidden={selectedId !== "product:zcode"}>
        <h3>ZCode 本机检查</h3>
        {catalog?.zcodeDeployment && <div aria-label="ZCode Host 部署检查">
          <p>独立 Host 部署：{{missing:"未登记或文件缺失",verified:"文件校验通过",changed:"文件已改变",invalid:"登记无效",simulated:"模拟环境"}[catalog.zcodeDeployment.state]}</p>
          <p>{catalog.zcodeDeployment.detail}</p>
          <p>下一步：{catalog.zcodeDeployment.nextStep}</p>
          <details><summary>部署检查记录</summary><p>检查时间：{new Date(catalog.zcodeDeployment.checkedAt).toLocaleString()}</p>
            {catalog.zcodeDeployment.fingerprint && <p>文件：{catalog.zcodeDeployment.fileCount} 项 · 指纹：{catalog.zcodeDeployment.fingerprint.slice(0,16)}</p>}
            <p>不读取登录凭据，不启动模型；实验验收不自动转为正式可用。</p></details>
        </div>}
        <p>检查独立 Host、登录和实际模型目录，不发送任务正文。四步正式验收通过并核验导出后，才开放日常任务。</p>
        {catalog?.canCheckZcode && <button disabled={busy} onClick={() => void act(
          () => api("/agent-products/zcode/check", {}), "正在检查 ZCode 安装与协议；不会调用模型…",
        )}>检查 ZCode</button>}
        {catalog?.zcode ? <div className="product-check" aria-label="ZCode 接入状态">
          <p>内置 CLI：{catalog.zcode.installed ? `已安装（${catalog.zcode.version ?? "版本未知"}）` : "未找到"}</p>
          <p>协议：{catalog.zcode.protocolChecked ? "已检查" : "未通过"} · 模型目录：{catalog.zcode.modelCatalogChecked ? "已检查" : "未核实"}</p>
          <p>可执行任务：{catalog.zcode.executable ? "可以" : "不可用"} · 真实任务验收：{catalog.zcode.realTaskVerified ? "完成" : "未完成"}</p>
          <p>{catalog.zcode.detail}</p><p>下一步：{catalog.zcode.nextStep}</p>
          <small>检查于 {catalog.zcode.checkedAt ? new Date(catalog.zcode.checkedAt).toLocaleString() : "未知时间"}；这是检查快照，不代表当前认证仍有效。</small>
        </div> : <p>尚未检查本机 ZCode；它不会出现在可执行连接列表中。</p>}
        {catalog?.canCheckZcode && <QoderAcceptancePanel product="zcode" checkedAt={catalog.zcode?.checkedAt} />}
        </div>
        <div hidden={selectedId !== "product:guide"}>
        <h3>后续候选</h3>
        <ul>{catalog?.candidates.map((item) => <li key={item.id}>
          {item.name}：{item.state}。{item.guide && <a href={item.guide} target="_blank" rel="noopener noreferrer">查看官方接入说明</a>}
        </li>)}</ul>
        <p>模型 API 可从“添加模型 API”配置；设备登记不代表任务执行已验收，候选产品不等于已连接。</p>
        </div>
      </section>
      </div>
      {editing && <ConnectionEditor key={editing.id} c={editing} projects={projects} onClose={() => setEditing(undefined)} onSaved={async () => {
        await refresh(); setEditing(undefined); setNotice("连接设置已保存，历史任务未改变；没有启动模型调用。");
      }} />}
      {deepseekEditing && <ModalPanel label="配置原有 dsh 连接" className="connection-modal" onClose={()=>{if(!deepseekBusy)setDeepseekEditing(undefined);}}>
        <DeepSeekConnectionForm key={deepseekEditing.id} connection={deepseekEditing} onBusyChange={setDeepseekBusy} onCancel={()=>setDeepseekEditing(undefined)} onSaved={async key=>{
          await refresh();setSelectedId(key);setDeepseekEditing(undefined);setNotice('原 dsh 配置已保存，未启动检查或模型任务。');
        }}/>
      </ModalPanel>}
      {removing && <RemoveConnectionDialog key={removing.id} c={removing} onClose={() => setRemoving(undefined)} onRemoved={async () => {
        await refresh(); setRemoving(undefined); setNotice("连接已从列表删除，历史任务和成果保留；可在“已删除的连接”恢复。");
      }} />}
    </main>
  );
}
export function TaskModelPicker({
  projectId,
  connectionId,
  model,
  effort,
  disabled,
  onChange,
}: {
  projectId: string;
  connectionId: string;
  model: string;
  effort?: ReasoningEffort;
  disabled: boolean;
  onChange: (v: ConnectionSelection) => void;
}) {
  const [connections, setConnections] = useState<AgentConnection[]>([]);
  useEffect(() => {
    let alive = true;
    void api<AgentConnection[]>(`/connections?projectId=${projectId}`)
      .then((c) => {
        if (alive) setConnections(c);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [projectId]);
  return (
    <fieldset disabled={disabled}>
      <ConnectionChoice
        label="本次任务"
        connections={connections}
        value={{ connectionId, model, effort }}
        onChange={onChange}
      />
    </fieldset>
  );
}
function ConnectionCard({
  c,
  projects,
  busy,
  act,
  onEdit,
  unsupported = false,
  onAdd,
  onConfigureDeepseek,
}: {
  c: ManagedApiConnection;
  projects: Project[];
  busy: boolean;
  act: (fn: () => Promise<unknown>, progress?: string) => Promise<void>;
  onEdit: () => void;
  unsupported?: boolean;
  onAdd: () => void;
  onConfigureDeepseek?: () => void;
}) {
  const apiPanel = useRef<HTMLElement>(null);
  useEffect(() => {
    if (c.api) apiPanel.current?.scrollIntoView({block:"start"});
  }, [c.id]);
  const disabled = busy || c.state === "archived";
  const model = c.defaultModel;
  const remote=!!c.deviceLocalConnectionId;
  const dsh=c.agent==='deepseek-harness';
  const status = connectionStatus(c);
  const display = connectionDisplay(c);
  if (unsupported) return <section className="tool-card"><h2>{c.name ?? agentName(c.agent)}</h2><p className="connection-legacy-note"><strong>未适配此系统 · 历史 Mac 连接</strong></p><p>保留原连接与历史记录。原 Mac 的检查、登录及验收证据不能用于当前系统；此记录不能检查或重新启用执行。</p><p>Windows 请通过“添加连接”登记自己的设备与官方 Codex CLI。登记身份不授权任务，也不会安装软件或调用模型。</p><div className="tool-actions"><button onClick={onAdd}>添加当前设备的连接</button><button disabled={disabled} onClick={onEdit}>编辑保留的连接设置</button></div></section>;
  return (
    <section ref={apiPanel} className={`tool-card ${c.api ? "api-managed-card" : ""}`}>
      <h2>
        {agentName(c.agent)}{" "}
        <small>
          {c.state === "enabled"
            ? "启用"
            : c.state === "disabled"
              ? "停用"
              : "归档"}
        </small>
      </h2>
      <p>
        {c.deviceId} ·{" "}
        {display.label}
      </p>
      <p className="muted">{display.detail}</p>
      <p>
        最近检查：
        {c.checkedAt ? new Date(c.checkedAt).toLocaleString() : "未检查"}
      </p>
      <p>{remote?'所属设备报告与本地许可；仅独立文稿及只读审阅，不继承服务器的真实验收。':c.agent === "model-api" ? "模型 API：本地配置／目录检查，不代表已通过真实生成及工具验收" : `安装／协议：${c.health === "ready" ? "已检查" : "待检查"} · 可执行任务：${c.health === "ready" ? "已通过受控工具检查" : "不可用"}`} · 真实任务：{c.realTaskVerified ? "已有完成记录" : "尚未核实"}</p>
      {(c.nativeContinuity?.kind === 'audited-source-continuity' || c.nativeContinuity?.kind === 'audited-source-continuity-v2') &&
        c.runtimeIdentity?.runtimeFingerprint === c.nativeContinuity.currentIdentity.runtimeFingerprint &&
        <p className="muted">本次升级已核对程序与执行边界，保留原连接和选择。{c.nativeContinuity.historicalTaskVerified ? '旧版真实任务验收保留为历史；' : ''}{c.realTaskVerified ? '当前版本也已有任务完成记录。' : '当前版本的真实任务仍需单独验证。'}</p>}
      {c.api && <div className="api-connection-summary">
        <p><strong>{c.name}</strong> · #{c.id.slice(0,8)}</p>
        <p>{c.api.baseUrl} · {apiProtocolName(c.api.protocol)}</p>
        <button disabled={disabled} onClick={onEdit}>编辑连接 · 密钥与模型</button>
        <ApiCheckNotice result={c.apiManagement?.lastCheck}/>
        <small>已选用 {c.models?.length ?? 0} 个模型；编辑可更换 Key、检查连接、搜索并选择模型。停用与归档不会删除历史任务。</small>
      </div>}
      {!c.api && <div className="connection-detail-heading"><strong>{c.name ?? agentName(c.agent)}</strong><button disabled={disabled} onClick={onEdit}>编辑连接设置</button></div>}
      {dsh&&<div><p>只开放准确模型的受控文稿候选；账号、调用、停止和成果须分别验收。余额未知，安装检查不会验证模型资格。</p>
        {onConfigureDeepseek&&<button disabled={disabled} onClick={onConfigureDeepseek}>配置 dsh 模型与凭据方式</button>}
        <p>{c.deepseek?.provider==='deepseek-official'?'当前明确选择官方 API 计费，与桌面订阅不同。':'桌面账号来源保留，不会自动切换为 API 计费。'}</p></div>}
      {remote&&<details><summary>所属设备许可与操作</summary>
        <p>许可模型：{c.deviceGrant?.model??'未授权'} · 思考：{c.deviceGrant?.effort??'运行时默认'} · 到期：{c.deviceGrant?new Date(c.deviceGrant.expiresAt).toLocaleString():'无'}</p>
        <p>在所属设备停用后运行 <code>npm run device -- check</code> 和 <code>npm run device -- authorize</code>；运行 <code>npm run device -- execute</code> 保持在线并领取已确认任务。配对、检查和网页编辑不会自行调用模型。</p>
        {c.deviceExecutionScope?.goalPolicy
          ? <p>已许可同设备开发→只读审阅两步 Goal：累计最多 {c.deviceExecutionScope.goalPolicy.maxMinutes} 分钟，每步最多 {c.deviceExecutionScope.goalPolicy.maxStepDurationMs / 1000} 秒；还需网页按准确项目与模型授权，不包含自动修订、测试或采纳。</p>
          : <p>当前没有两步 Goal 许可。如需接力，请在所属设备重新检查，并在 authorize 中明确选择“两步接力”；已有单次文稿许可不会自动扩大。</p>}
        <small>余额暂未知；代码、Plan、浏览器及会话续接尚未开放。真实任务需另行验证，文稿试用许可不是全面接入证明。</small>
      </details>}
      <UsagePanel connectionId={c.id} />
      {!remote&&!dsh&&<details>
        <summary>计划、持续协作与 Skill 的适配范围</summary>
        <p>本平台的计划只允许读取选定资料；Goal 使用已批准的步骤和限额，不开启 Agent 自己的循环。Skill 仅支持已固定的说明与文本参考资料，不执行脚本。</p>
        <p>{c.agent === "codex" ? "Codex 已接入原生 Plan 请求字段与澄清回调，并由平台强制只读；这套新增流程仍待真实模型验收。" : "当前使用平台受控的只读计划，不宣称已适配本产品全部原生 Plan / Goal 功能。"}</p>
        <small>连接原有真实任务记录不代表本次新增的 Plan、Goal、Skill 已完成真实验收。没有来源的上下文与用量信息显示未知。</small>
      </details>}
      <div className="connection-default-model"><small>默认模型</small><strong>{c.models?.find(m => m.id === model)?.name ?? model ?? "未选择模型"}</strong>{model && <small>{model}</small>}</div>
      <small>{c.modelSource ?? "模型目录尚未读取"}</small>
      {c.agent === "hermes" && !remote&&<p className="muted">找不到 GPT-6 Luna / Sol？列表是上次检查保存的快照。点击“检查并刷新模型目录”读取当前 Hermes；不会发送任务正文。</p>}
      {model && <p className="muted">该模型思考强度：{dsh?`${c.deepseek?.thinking ?? '未配置'} / ${c.deepseek?.reasoningEffort ?? '未知'}（本人选择，模型支持情况仍需验收）`:c.models?.find((item) => item.id === model)?.supportedReasoningEfforts?.join(" / ") ?? (c.api ? "使用服务商默认；尚未适配独立档位，不需要反复刷新目录" : "尚未读取，请刷新目录")}</p>}
      {!!c.info?.inheritedInstructionSnapshots?.length && (
        <details className="connection-inheritance">
          <summary>
            运行时必须继承的说明文件（
            {c.info.inheritedInstructionSnapshots.length}）
          </summary>
          <p>
            平台无法关闭这些文件；检查时已记录内容校验值。路径或内容变化后，旧请求和续接绑定不会继续使用。
          </p>
          <ul>
            {c.info.inheritedInstructionSnapshots.map((item) => (
              <li key={item.path}>
                <code>{item.path}</code>
                <small>SHA-256 {item.hash.slice(0, 12)}</small>
              </li>
            ))}
          </ul>
        </details>
      )}
      <div><strong>允许队友请求此 Agent 的项目</strong><p>{projects.filter(p => p.visibility === "shared" && c.projectIds?.includes(p.id)).map(p => p.name).join("、") || "尚未授权共享项目"}</p><small>{dsh?'完整候选验收通过并启用后，才可用于个人任务或授权共享项目。':'自己可在有权工作的个人或共享项目中选用；此处只控制队友的请求资格。点左侧铅笔修改。'}</small></div>
      <div className="tool-actions">
        {!remote&&<button
          disabled={busy || c.state !== "enabled"}
          onClick={() =>
            void act(
              () => api(`/connections/${c.id}/check`, {}),
              dsh?'正在检查 dsh 安装、固定模型配置与空会话；不调用模型，也不证明账号已认证。':"正在检查安装、协议与模型目录，不发送任务正文。可能需要等待网络响应，请勿重复操作。",
            )
          }
        >
          {dsh?'检查安装与空会话（不调用模型）':'检查并刷新模型目录'}
        </button>}
        <button
          disabled={disabled||(remote&&c.state!=='enabled')}
          onClick={() => {
            if (
              c.state === "enabled" &&
              !confirm("停用会取消待确认请求，并请求停止此连接的在途任务。")
            )
              return;
            void act(() =>
              api(`/connections/${c.id}/update`, {
                state: c.state === "enabled" ? "disabled" : "enabled",
              }),
            );
          }}
        >
          {c.state === "enabled" ? "停用" : "重新启用"}
        </button>
        {c.state === "disabled" && (
          <button
            disabled={busy}
            onClick={() => {
              if (confirm("归档后只保留历史，不再启用此连接。"))
                void act(() =>
                  api(`/connections/${c.id}/update`, { state: "archived" }),
                );
            }}
          >
            归档
          </button>
        )}
      </div>
      <small>
        独立会话 · 受控文件工具 · 停止请求。检查通过不等于已完成真实任务验收。
      </small>
    </section>
  );
}
