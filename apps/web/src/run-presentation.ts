export type RunTone = 'waiting' | 'active' | 'warning' | 'danger' | 'complete' | 'neutral';
export function runPresentation(state: string, context: 'work' | 'chat' = 'work'): { label: string; hint: string; tone: RunTone } {
  switch (state) {
    case 'pending': return { label: '等待 AI 所有者确认', hint: '查看发送内容后再确认；当前尚未启动调用。', tone: 'waiting' };
    case 'prepared': case 'started': case 'queued': return { label: '准备中', hint: '沿用本次请求，等待设备和运行时就绪。', tone: 'waiting' };
    case 'running': return { label: '工作中', hint: '进度来自已有执行记录。', tone: 'active' };
    case 'waiting_approval': return { label: '等待工具授权', hint: '运行需要处理现有授权请求。', tone: 'waiting' };
    case 'stopping': return { label: '停止中', hint: '已提出停止请求，尚未确认停止。', tone: 'warning' };
    case 'unknown': return { label: '状态待核实', hint: '先核对原任务和设备；不要重复发起调用。', tone: 'warning' };
    case 'succeeded': return { label: context === 'chat' ? '回答已结束' : '执行结束 · 待人工验收', hint: '运行结束不代表测试通过或成果已采纳。', tone: 'complete' };
    case 'failed': return { label: '执行失败', hint: '展开原因，核对已有结果后再决定下一步。', tone: 'danger' };
    case 'stopped': return { label: '已停止', hint: '保留本次已有记录和部分成果。', tone: 'neutral' };
    case 'cancelled': return { label: '已撤销', hint: '本次请求已撤销。', tone: 'neutral' };
    case 'expired': return { label: '已过期', hint: '本次确认资格已过期。', tone: 'neutral' };
    case 'rejected': return { label: '已拒绝', hint: '本次请求未获批准。', tone: 'neutral' };
    default: return { label: '状态尚未识别', hint: '查看原请求记录后核对，不能据此认定执行成功。', tone: 'warning' };
  }
}
