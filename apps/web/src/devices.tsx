import { useEffect, useRef, useState } from 'react';
import { api } from './main.js';
import type { DeviceView } from '../../../packages/contracts/src/devices.js';

type BackupStatus={configured:boolean;counts:{generated:number;received:number;restored:number;confirmed:number};bytes:{total:number|null};last:{generatedAt:string|null;receivedAt:string|null;restoredAt:string|null}};
function BackupStatusPanel(){
  const [state,setState]=useState<BackupStatus>(),[busy,setBusy]=useState(false),[error,setError]=useState('');
  const showTime=(value:string|null)=>value?new Date(value).toLocaleString():'尚无确认记录';
  return <details className="device-manual-guide"><summary>备份与Mac收件状态</summary>
    <p>收到文件后，还需认证并验证能够恢复，才算安全备份。这里显示服务器收到的可信回执，不把“已经生成”算作“已经恢复成功”。</p>
    <button disabled={busy} onClick={async()=>{setBusy(true);setError('');try{setState(await api<BackupStatus>('/backups/status'));}catch(e:any){setError(e.message||'状态暂不可用');}finally{setBusy(false);}}}>查询备份状态</button>
    {error&&<p role="alert">{error}</p>}
    {state&&!state.configured&&<p>此服务尚未配置正式收件和恢复确认。不会自动开启备份日程。</p>}
    {state?.configured&&<><p>已生成 {state.counts.generated} 份；Mac已收到并认证 {state.counts.received} 份；已验证可恢复 {state.counts.restored} 份。</p>
      <p>最近生成：{showTime(state.last.generatedAt)}<br/>最近收件：{showTime(state.last.receivedAt)}<br/>最近恢复成功：{showTime(state.last.restoredAt)}</p>
      <p>服务器登记密文占用：{state.bytes.total===null?'未知':`${(state.bytes.total/1024/1024).toFixed(1)} MiB`}。不包括未登记文件及Mac本地占用。</p></>}
  </details>;
}

export type PairingTicket = { pairingId: string; pairingToken: string; expiresAt: string };

export function DevicesPanel({ pairing, onPairingCleared, onChanged, hideCreate = false }: {
  pairing?: PairingTicket; onPairingCleared?: () => void; onChanged?: () => Promise<void>; hideCreate?: boolean;
} = {}) {
  const [devices, setDevices] = useState<DeviceView[]>();
  const [ownTicket, setOwnTicket] = useState<PairingTicket>();
  const [busy, setBusy] = useState(false), [notice, setNotice] = useState('');
  const [codes, setCodes] = useState<Record<string, string>>({});
  const [now, setNow] = useState(Date.now());
  const ownedTicket = useRef<PairingTicket | undefined>(undefined);
  const mounted = useRef(false);
  const ticket = pairing ?? ownTicket;
  const expired = !!ticket && Date.parse(ticket.expiresAt) <= now;
  const load = async () => { const result = await api<DeviceView[]>('/devices'); if (mounted.current) setDevices(result); };
  useEffect(() => {
    mounted.current = true;
    void load().catch(() => { if (mounted.current) setNotice('读取设备失败，请点击刷新。'); });
    return () => {
      mounted.current = false;
      ownedTicket.current = undefined;
    };
  }, []);
  useEffect(() => {
    if (!ticket) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [ticket?.pairingId]);
  useEffect(() => { if (pairing) void load().catch(() => setNotice('读取设备失败，请点击刷新。')); }, [pairing?.pairingId]);
  function clearTicket() {
    ownedTicket.current = undefined;
    setOwnTicket(undefined);
    onPairingCleared?.();
  }
  async function act(work: () => Promise<void>) {
    setBusy(true); setNotice('');
    try { await work(); await load(); }
    catch (e: any) { if (mounted.current) setNotice(e.message); }
    finally { if (mounted.current) setBusy(false); }
  }
  return <section className="devices-panel" aria-label="我的设备">
    <h3>我的设备</h3>
    <p>配对只确认设备身份。核对设备端的 8 位码后才激活身份；模型检查、真机验收和执行许可仍需在该设备单独完成。</p>
    <div className="tool-actions">
      {!hideCreate && <button disabled={busy || (!!ticket && !expired)} onClick={() => void act(async () => {
        const next = await api<PairingTicket>('/devices/pairings', {});
        if (!mounted.current) return;
        ownedTicket.current = next; setOwnTicket(next); setNow(Date.now());
      })}>配对新设备</button>}
      <button disabled={busy} onClick={() => void act(async () => {})}>刷新设备状态</button>
    </div>
    {notice && <p role="status" className="tool-notice">{notice}</p>}
    {ownTicket && <div className="device-pairing-ticket">
      {expired ? <p role="status">本次配对凭证已过期。已有设备身份请先在原设备运行 connect-status 核对，不自动重新配对。</p> : <>
        <p>一次使用，5 分钟有效。仅在你自己的设备端输入；截止 {new Date(ownTicket.expiresAt).toLocaleTimeString()}。</p>
        <label>一次性设备配对凭证<input readOnly type="password" autoComplete="off" value={ownTicket.pairingToken} /></label>
        <button disabled={busy} onClick={() => void navigator.clipboard.writeText(ownTicket.pairingToken).then(() => setNotice('已复制；请粘贴到本地设备端，使用后清理剪贴板。')).catch(() => setNotice('复制失败，请手动选择凭证复制。'))}>复制配对凭证</button>
        <p>在设备端运行 <code>npm run device -- pair</code>，按提示输入本页服务地址及凭证。然后刷新本页，核对设备端显示的设备码。</p>
      </>}
      <button disabled={busy} onClick={() => void act(async () => { await api(`/devices/pairings/${ownTicket.pairingId}/cancel`, {}); clearTicket(); setNotice('已取消本次配对。'); })}>取消本次配对</button>
    </div>}
    {!devices && <p role="status">正在读取设备…</p>}
    {devices?.length === 0 && <p className="muted">尚未配对设备。完成接入票或手动配对后，这里会显示待核对的设备。</p>}
    {devices?.map(d => <div key={d.id} className="device-row">
      <div><strong>{d.name}</strong><span> · {d.state === 'revoked' ? '已撤销' : d.state === 'awaiting_approval' ? '等待核对' : d.online ? '在线' : '离线'}</span></div>
      <small>{d.platform} / {d.arch}（设备自报）</small>
      {d.canApprove && <div className="device-confirmation">
        <label>输入设备端显示的8位设备码<input autoComplete="off" maxLength={8} value={codes[d.id] ?? ''} onChange={e => setCodes({ ...codes, [d.id]: e.target.value.toUpperCase() })} /></label>
        <button disabled={busy || !/^[A-F0-9]{8}$/.test(codes[d.id] ?? '')} onClick={() => void act(async () => {
          await api(`/devices/${d.id}/approve`, { code: codes[d.id] });
          clearTicket(); setCodes(current => { const next = { ...current }; delete next[d.id]; return next; });
          await onChanged?.(); setNotice('已确认设备身份，尚未授予任务执行权。');
        })}>确认是我的设备</button>
      </div>}
      {d.state === 'awaiting_approval' && !d.canApprove && <p>配对已过期或取消。先在原设备运行 connect-status 核对；尚未在网页确认的失败配对可由本人核实后归档，不自动重新配对。</p>}
      {d.lastSeenAt && <p>最近在线：{new Date(d.lastSeenAt).toLocaleString()}</p>}
      {d.state !== 'revoked' && <button disabled={busy} onClick={() => {
        if (window.confirm(`撤销“${d.name}”的设备身份？之后需要重新配对。`)) void act(async () => { await api(`/devices/${d.id}/revoke`, {}); await onChanged?.(); });
      }}>撤销设备</button>}
    </div>)}
    <details className="device-manual-guide"><summary>手动设备流程与重启</summary><ol>
      <li>在目标设备的同舟源码目录运行 <code>npm run device -- pair</code>，回到这里核对 8 位设备码。</li>
      <li>依次运行 <code>npm run device -- register</code>、<code>npm run device -- check</code>，登记自己的原生 Agent 并选择模型。</li>
      <li>按该设备要求完成独立验收后，运行 <code>npm run device -- authorize</code> 明确授予最多 24 小时文稿许可。</li>
      <li>运行 <code>npm run device -- execute</code> 保持在线，只领取网页中逐次确认的文稿／只读审阅。</li>
    </ol><p>重启沿用仍有效的设备身份和许可，不重新登录或配对。许可过期或配置实质变化需停用、检查并重新授权；恢复业务备份后重新配对。</p>
      <p>Windows 使用源码包中的“设备端-Windows.cmd”。桌面版 Codex 已登录不代表官方 Codex CLI 已安装或登录。登记身份不要求已安装 CLI；实际检查及执行前需由你准备官方 CLI。</p>
      <p><code>check</code> 仅检查安装、登录和独立空会话，不发送任务正文，但可能连接官方认证服务。Windows 的 <code>acceptance</code> 会运行真实文稿、修订和只读审阅样本，消耗模型额度；各样本需单独确认，通过后再检查和授权。不复用 Mac 验收证明。</p>
      <p>当前服务仅监听回环，跨电脑须单独准备和验收 HTTPS 共享服务。不要映射当前服务端口。</p>
      <p>异常停止：确认原 Agent 已结束后，在设备端运行 <code>npm run device -- reconcile</code> 并明确核实。设备身份撤销时，由原所有者登录平台核实；重新配对不能绕过未知状态。</p>
    </details>
    <BackupStatusPanel/>
  </section>;
}
