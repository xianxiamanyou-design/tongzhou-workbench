import type { AgentConnection } from '../../../packages/contracts/src/index.js';
import { connectionStatus } from '../../../packages/contracts/src/connection-management.js';
import { ZCodeProviderNotReadyError } from '../../worker/src/zcode-host-errors.js';
import { deepSeekNativeAccepted } from '../../../packages/contracts/src/deepseek-connections.js';

/** UI summaries are explanations, never evidence that grants execution. */
export function connectionDisplay(c: AgentConnection): { label: string; detail: string; tone: 'ready' | 'unavailable' | 'unchecked' } {
  const base = connectionStatus(c);
  if (c.state === 'archived' || c.state === 'disabled') return { ...base, detail: '连接和历史记录仍保留。需要使用时，在原连接检查并启用。' };
  const missingModel=c.agent==='zcode'&&c.health==='unavailable'&&c.info?.detail===new ZCodeProviderNotReadyError().message;
  if(missingModel&&(!c.recheckReason||Date.parse(c.info?.checkedAt??'')>=Date.parse(c.recheckReason.checkedAt)))
    return {tone:'unavailable',label:'ZCode 当前没有可用模型',detail:`${c.info!.detail}${c.recheckReason?' 程序或权限变化仍需核对，旧许可不会自动恢复。':''}`};
  if (c.recheckReason) return {
    tone: 'unchecked',
    label: c.recheckReason.code === 'policy-changed' ? '执行权限规则已变化，待检查' : c.recheckReason.code === 'runtime-changed' ? 'Agent 程序已更新，待检查' : '当前程序身份待核实',
    detail: `${c.recheckReason.detail} 请在这个原连接检查准确程序与权限，无需删除后重新添加。`,
  };
  if (c.deviceLocalConnectionId || c.deviceExecutionScope) return { ...base, detail: '使用范围取决于所属设备的许可和实际在线状态；这里不会把旧检查当作设备仍在线。' };
  if (c.capabilityReport?.authentication === 'unsupported') return { tone: 'unavailable', label: '账号登录未通过检查', detail: '请在对应 Agent 的官方入口核对登录，再回来检查这个连接。原任务与成果保留。' };
  if (c.health !== 'ready') return { ...base, label: c.health === 'unavailable' ? '接入检查未通过' : '连接保留，等待检查', detail: c.info?.detail || '先检查此连接的安装、登录和受控工具。尚无证据说明账号已退出。' };
  if (c.agent === 'deepseek-harness' && !deepSeekNativeAccepted(c)) return {tone:'unchecked',label:'安装与空会话已检查，账号和任务待验收',detail:'这里只检查准确安装和受控协议，尚未证明账号可调用模型。请在候选版本中查看验收步骤；无需删除原连接。'};
  if ((c.agent === 'qoder-cn' || c.agent === 'zcode') && c.releaseState !== 'ready') return { tone: 'unchecked', label: '接入检查通过，日常任务待验证', detail: '已有连接无需重建。请打开该 Agent 的任务验收页面，查看尚未完成的步骤。' };
  if (base.tone !== 'ready') return { ...base, detail: '补齐这个连接的设置后再提交任务，不需要重新添加。' };
  return { tone: 'ready', label: c.realTaskVerified ? '可日常使用' : '连接已检查，可提交请求', detail: c.realTaskVerified ? '已有准确运行时的任务完成记录；新的任务仍需按当前权限确认。' : '检查不代表所有任务能力都已真实验证；新的任务仍需预览确认。' };
}
