import { useEffect, useRef, useState } from 'react';
import { Copy, Download, ExternalLink, KeyRound, Monitor } from 'lucide-react';
import { api } from './main.js';
import { DevicesPanel } from './devices.js';
import { agentName } from '../../../packages/contracts/src/index.js';
import { assertCurrentConnectTicket, connectionAgentPrompt, connectionSkillMarkdown } from '../../../packages/contracts/src/connection-onboarding.js';
import type { ConnectAgent, ConnectionOnboardingView, DeviceConnectTicket } from '../../../packages/contracts/src/connection-onboarding.js';
import './agent-onboarding.css';

function downloadText(value: string, filename: string, type: string) {
  const url = URL.createObjectURL(new Blob([value], { type }));
  const anchor = document.createElement('a');
  anchor.href = url; anchor.download = filename; anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
const platformName = (platform: string) => ({ darwin: 'Mac', win32: 'Windows', linux: 'Linux', other: '其他系统' }[platform] ?? platform);

export function AgentOnboarding({ view: initialView, openApi, onChanged }: {
  view?: ConnectionOnboardingView; openApi: () => void; onChanged: () => Promise<void>;
}) {
  const [view, setView] = useState(initialView);
  const preparedWindow = view?.serviceMode === 'local' && view.preparedDeviceConnectAvailable === true;
  const [kind, setKind] = useState<'agent' | 'api'>('agent');
  const [targetPlatform, setTargetPlatform] = useState<'darwin' | 'win32'>('win32');
  const [agent, setAgent] = useState<ConnectAgent>();
  const [name, setName] = useState('');
  const [ticket, setTicket] = useState<DeviceConnectTicket>();
  const [expired, setExpired] = useState(false);
  const [busy, setBusy] = useState(false), [notice, setNotice] = useState(''), [error, setError] = useState('');
  const alive = useRef(false), pending = useRef(false);
  useEffect(() => {
    alive.current = true;
    if (initialView) setView(initialView);
    else void api<ConnectionOnboardingView>('/connection-onboarding').then(result => { if (alive.current) setView(result); }).catch(e => { if (alive.current) setError(e.message); });
    return () => { alive.current = false; };
  }, []);
  useEffect(() => { if (initialView) { setView(initialView); setError(''); } }, [initialView]);
  useEffect(() => {
    if (!view) return;
    if (view.serviceMode === 'local' && (view.platform === 'darwin' || view.platform === 'win32')) setTargetPlatform(view.platform);
  }, [view]);
  const targetAgents = view?.supportedDeviceAgents.filter(item => (view.serviceMode === 'friends' ? targetPlatform : view.platform) !== 'win32' || item === 'codex') ?? [];
  useEffect(() => {
    const first = targetAgents[0];
    if (!agent || !targetAgents.includes(agent)) { setAgent(first); setName(first ? `我的 ${agentName(first)}` : ''); }
  }, [view, targetPlatform]);
  useEffect(() => {
    if (!ticket) return;
    const check = () => {
      if (Date.parse(ticket.expiresAt) <= Date.now()) { setTicket(undefined); setExpired(true); setNotice(preparedWindow ? '本次接入票已过期。已有设备身份请先在准备窗口点“查看接入状态”；尚未领取身份时可重新生成票，不自动重新配对。' : '本次接入票已过期。请先在原接入设备的准备窗口点“查看接入状态”，或让 Agent 使用已定位安装的受控入口查状态；尚未领取身份时可重新生成票，不自动重新配对。'); }
    };
    check();
    const timer = window.setInterval(check, 1000);
    return () => window.clearInterval(timer);
  }, [ticket?.pairingId, preparedWindow]);
  const link = view ? `${view.serviceOrigin}/#connections/add` : '';
  const prompt = view && agent ? connectionAgentPrompt({ ...view, platform: view.serviceMode === 'friends' ? targetPlatform : view.platform, agent }) : '';
  const npmEntry = (view?.serviceMode === 'friends' ? targetPlatform : view?.platform) === 'win32' ? 'npm.cmd' : 'npm';
  async function copy(value: string, message: string) {
    try { await navigator.clipboard.writeText(value); setNotice(message); }
    catch { setError('复制失败，请在下方选中文字手动复制。'); }
  }
  async function prepare() {
    if (!agent || !name.trim() || pending.current) return;
    pending.current = true; setBusy(true); setError(''); setNotice(''); setExpired(false);
    try {
      const next = assertCurrentConnectTicket(await api('/connection-onboarding/ticket', { agent, name: name.trim() }));
      if (!alive.current) return;
      setTicket(next);
      setNotice(preparedWindow ? '接入票已生成；下载后在原准备窗口点“选择接入票并登记”。仍需你在网页亲自核对设备码。' : '接入票已生成；下载到你自己的电脑后交给 Agent。仍需人工核对设备码。');
    } catch (e: any) { if (alive.current) setError(e.message); }
    finally { pending.current = false; if (alive.current) setBusy(false); }
  }
  async function cancel() {
    if (!ticket || pending.current) return;
    pending.current = true; setBusy(true); setError('');
    try {
      await api(`/devices/pairings/${ticket.pairingId}/cancel`, {});
      setTicket(undefined); setNotice('已取消本次接入。下载的旧接入票已失效。');
    } catch (e: any) { setError(e.message); }
    finally { pending.current = false; setBusy(false); }
  }
  function downloadTicket() {
    if (!ticket) return;
    try { downloadText(JSON.stringify(assertCurrentConnectTicket(ticket), null, 2), 'tongzhou-connect.json', 'application/json'); }
    catch { setTicket(undefined); setExpired(true); setNotice(preparedWindow ? '本次接入票已过期。先在准备窗口点“查看接入状态”，不自动重新配对。' : '本次接入票已过期。请先在原接入设备的准备窗口点“查看接入状态”，或让 Agent 使用已定位安装的受控入口查状态，不自动重新配对。'); }
  }
  async function refreshConnections() {
    if (pending.current) return;
    pending.current = true; setBusy(true); setError('');
    try { await onChanged(); if (alive.current) setNotice('已刷新我的连接。已登记的入口会显示在左侧；接入检查和执行许可仍需单独完成。'); }
    catch (e: any) { if (alive.current) setError(e.message); }
    finally { pending.current = false; if (alive.current) setBusy(false); }
  }
  return <section className="agent-onboarding" aria-label="添加连接">
    <header className="onboarding-heading"><p className="eyebrow">从你的 AI 开始</p><h2>添加连接</h2><p>选择你已有的 Agent，或使用自己的模型 API。先登记入口，再单独检查与授权。</p></header>
    {error && <p className="tool-notice" role="alert">{error}</p>}
    {notice && <p className="tool-notice" role="status">{notice}</p>}
    {!view ? <div className="onboarding-loading"><p>正在读取接入方式…</p><button onClick={() => { setError(''); void api<ConnectionOnboardingView>('/connection-onboarding').then(setView).catch(e => setError(e.message)); }}>重新读取</button></div> : <>
      <div className="onboarding-types" role="group" aria-label="连接类型">
        <button className={kind === 'agent' ? 'selected' : ''} aria-pressed={kind === 'agent'} disabled={!!ticket || busy} onClick={() => setKind('agent')}><Monitor size={21} aria-hidden="true" /><strong>本机 Agent</strong><span>使用你自己的官方 CLI 与登录</span></button>
        <button className={kind === 'api' ? 'selected' : ''} aria-pressed={kind === 'api'} disabled={!!ticket || busy || !view.modelApiAvailable} onClick={() => setKind('api')}><KeyRound size={21} aria-hidden="true" /><strong>模型 API</strong><span>填写服务商地址、Key 与模型</span></button>
      </div>
      {kind === 'api' ? <div className="onboarding-api"><p>使用自己的服务商密钥。保存与检查目录不代表真实生成验收，每次任务仍需预览确认。</p><button className="primary" onClick={openApi}>填写模型 API</button></div> : <>
        <div className="onboarding-environment"><strong>服务运行环境：{platformName(view.platform)} · {view.arch}</strong><span>{view.serviceMode === 'friends' ? 'HTTPS 共享服务' : '本机服务'} · 支持方式由后台实际环境提供</span></div>
        <p className="muted">{preparedWindow ? '本机准备窗口已提供接入入口，会使用当前准确版本和自己的运行环境；无需查找安装目录或配置全局 Node。Windows 当前仅准备 Codex。' : '这是平台服务的环境，与打开网页的电脑可能不同。同舟和 Agent 应在你要接入的设备上运行。Windows 当前仅准备 Codex。'}</p>
        {view.serviceMode === 'friends' && <label>Agent 所在电脑<select disabled={busy || !!ticket} value={targetPlatform} onChange={e => setTargetPlatform(e.target.value as 'darwin' | 'win32')}><option value="win32">Windows · Codex</option><option value="darwin">Mac · Codex、Hermes、Qoder CN、ZCode</option></select></label>}
        {!targetAgents.length ? <div className="onboarding-unavailable"><h3>此环境暂未开放原生 Agent 接入</h3><p>可以添加模型 API；设备原生执行需要受支持系统及独立验收。</p></div> : <>
          <fieldset className="onboarding-product" disabled={busy || !!ticket}><legend><span className="onboarding-step">1</span> 选择 Agent</legend>
            <div className="onboarding-agents" role="group" aria-label="选择本机 Agent">{targetAgents.map(item => <button key={item} type="button" className={agent === item ? 'selected' : ''} aria-pressed={agent === item} onClick={() => { setAgent(item); setName(`我的 ${agentName(item)}`); }}><strong>{agentName(item)}</strong><small>{item === 'codex' ? '官方 Codex CLI' : item === 'zcode' ? '独立 Host' : item === 'qoder-cn' ? 'CN 官方 CLI' : '本机运行环境'}</small></button>)}</div>
            <label>连接昵称<input value={name} onChange={e => setName(e.target.value)} maxLength={60} autoComplete="off" placeholder="例如：我的 Codex" /></label>
          </fieldset>
          {(view.serviceMode === 'friends' ? targetPlatform : view.platform) === 'win32' && <div className="onboarding-platform-note"><strong>Codex 桌面版与 Codex CLI 是两个入口</strong><p>只有桌面版也可先登记设备身份。实际检查和执行前，需要准备官方 Codex CLI；这里不会自动安装或代为登录。Windows 真实执行需逐项确认真机样本，当前尚无本轮 Windows 真机通过证明。</p></div>}
          <section className="onboarding-handoff"><h3><span className="onboarding-step">2</span> {preparedWindow ? '在准备窗口登记' : '让 Agent 帮你登记'}</h3><p>{preparedWindow ? '可直接下载接入票，回到打开网站的“同舟准备与启动”窗口，点击“选择接入票并登记”。也可将下面的提示词或 Skill 交给有终端工具的本人 Agent，让它定位已准备版本、检查状态并登记；窗口或 Agent 显示 8 位设备码后，回来亲自确认。' : '先把下面的提示词或 Skill 发给有终端工具的本人 Agent，让它定位既有同舟安装并核对状态；无需先寻找源码文件夹。它准备就绪后，再生成接入票并提供下载文件的路径。工具不足时仍可使用完整准备包窗口。'}</p>
            {preparedWindow && <p className="muted">本机准备窗口和 Agent 都只登记身份；不安装 CLI，也不会调用模型。使用窗口时，不用保持 Codex 的聊天窗口打开。</p>}
            <details><summary>Agent 可以自动完成什么</summary><p>定位当前账号的既有安装、核对准确版本与依赖、单次申请身份。首次设备码仍由你在网页亲自核对。新版准备入口支持 Agent 在当前会话只读等待确认；来源、Agent 和安装版本全部匹配后自动完成登记，无需你再回聊天输入确认口令。</p><p>等待有时限，绑定变化、旧版记录或网络结果不明会停止并说明原因，不自动重复配对或登记。工具不足、安装未就绪或旧版缺少绑定时，仍用本人准备窗口完成。它不会搜索私人文件夹或代读账号密钥。</p><p>先准备环境，再生成 5 分钟票。服务运行在云端不代表你的 Agent 在服务器上；回环地址只指当前电脑，跨设备需要可达的 HTTPS 和受信证书。</p></details>
            <div className="tool-actions"><button disabled={!prompt} onClick={() => void copy(prompt, '已复制接入提示词；其中不含身份票或登录凭据。')}><Copy size={15} aria-hidden="true" />复制给 Agent 的接入提示词</button><button disabled={!view || !agent} onClick={() => agent && downloadText(connectionSkillMarkdown({...view, platform: view.serviceMode === 'friends' ? targetPlatform : view.platform, agent, preparedDeviceConnectAvailable: preparedWindow}), 'SKILL.md', 'text/markdown;charset=utf-8')}><Download size={15} aria-hidden="true" />下载 SKILL.md</button></div>
            <details><summary>查看接入提示词</summary><pre className="onboarding-prompt" tabIndex={0}>{prompt}</pre></details>
            <div className="onboarding-ticket">
              {ticket ? <><div><strong>接入票已准备</strong><small>一次使用 · 截止 {new Date(ticket.expiresAt).toLocaleTimeString()}</small></div><p>只用于登记设备身份，有效期 5 分钟。不会自动授予模型、项目或任务执行权。{preparedWindow ? '只在本人的准备窗口选择，或将文件路径交给自己的 Agent；不要把文件正文贴进聊天。' : '下载文件含短时身份票，请只交给你自己的 Agent。'}</p><div className="tool-actions"><button className="primary" disabled={busy} onClick={downloadTicket}><Download size={15} aria-hidden="true" />下载接入票 JSON</button><button disabled={busy} onClick={() => void cancel()}>取消本次接入</button></div></> : <><p>{expired ? (preparedWindow ? '旧接入票已过期。先在准备窗口点“查看接入状态”；只有尚未领取身份时才重新生成，不重复配对。' : '旧接入票已过期。若 Agent 已领取设备身份，先在原设备运行 connect-status；尚未领取身份时可重新生成票。不要自动重新配对。') : preparedWindow ? '准备窗口保持打开后，再生成短时接入票。你只需下载、选择文件并核对设备码。' : '先让 Agent 完成安装定位与状态检查，再生成短时接入票。登记不会自动安装或调用你的 Agent。'}</p><button className="primary" disabled={busy || !agent || !name.trim()} onClick={() => void prepare()}>{busy ? '正在生成…' : expired ? '重新生成接入票' : '生成 5 分钟接入票'}</button></>}
            </div>
          </section>
          <div className="onboarding-confirm"><h3><span className="onboarding-step">3</span> 亲自核对设备</h3><p>{preparedWindow ? '准备窗口或 Agent 返回设备码后，刷新下方列表，亲自核对电脑名称与 8 位码。使用新版提示词时，Agent 可核实网页确认结果并自动登记；用窗口操作时，仍点击“网页确认后完成登记”。最后刷新我的连接。' : 'Agent 返回设备码后，刷新下方列表，亲自核对电脑名称与 8 位码。新版准备入口可让 Agent 核实确认结果并自动登记；旧版或工具不足时按本人窗口提示继续。后续检查和许可另行完成。'}</p><DevicesPanel pairing={ticket} hideCreate onPairingCleared={() => { setTicket(undefined); setNotice('设备身份已确认。新版 Agent 接入会话可核实绑定后自动登记，无需回传确认口令；窗口操作请点“网页确认后完成登记”。完成后刷新我的连接，连接仍待检查和授权。'); }} onChanged={onChanged} />
            <div className="tool-actions"><button disabled={busy} onClick={() => void refreshConnections()}>{preparedWindow ? '登记后刷新我的连接' : 'Agent 登记后刷新我的连接'}</button></div>
            <details><summary>接入超时、断网或登记失败</summary><p>{preparedWindow ? '先在原准备窗口点“查看接入状态”，按固定诊断码和中文说明处理；保留退出码。旧版已有身份需要核实，不自动迁移或另建身份。' : '先在原接入设备的同舟准备窗口点“查看接入状态”，或让 Agent 使用已定位安装的受控 connect-status 入口核对实际阶段。无需查找源码目录或安装全局 Node；不要在云服务器上检查另一台电脑的接入身份。保留固定诊断码、中文说明与退出码。'}不自动重试、删除身份或重新配对，以免覆盖已经完成的登记。</p>{!preparedWindow && <details><summary>仅旧源码安装：状态检查命令</summary><p>确认原来就是从源码安装时，才在原接入设备的原同舟源码目录运行 <code>{npmEntry} run device -- connect-status</code>。新准备包使用上面的窗口或受控入口。</p></details>}<p>仅过期或已取消、尚未在网页确认的配对，可由本人核实后使用 <code>connect-reconcile</code> 归档失败接入。已确认、已撤销或状态未知的设备须另行维护核查，不能用此入口清除身份或绕过核实。</p></details>
          </div>
        </>}
      </>}
      <div className="onboarding-link"><strong>无凭据平台连接链接</strong><code>{link}</code><div className="tool-actions"><a href={link} target="_blank" rel="noopener noreferrer"><ExternalLink size={15} aria-hidden="true" />打开连接页面</a><button onClick={() => void copy(link, '已复制平台连接链接；不含接入票、登录或执行授权。')}><Copy size={15} aria-hidden="true" />复制连接链接</button></div><small>链接只打开页面。回环地址仅能在同一台电脑使用，跨设备连接需要可达的 HTTPS 服务。</small></div>
    </>}
  </section>;
}
