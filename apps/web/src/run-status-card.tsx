import { Bot } from 'lucide-react';
import { runPresentation } from './run-presentation.js';

export function RunStatusCard({ state, connection, model, actualModel, simulated, context = 'work', summary }: {
  state: string; connection: string; model: string; actualModel?: string; simulated?: boolean;
  context?: 'work' | 'chat'; summary?: string;
}) {
  const view = runPresentation(state, context);
  return <section className={`run-status-card tone-${view.tone}`} aria-label={`${connection}工作状态`}>
    <header><span className="run-avatar"><Bot size={17} /></span><div><strong>{connection}</strong><small>{model}</small></div>
      <span className="run-status-label" role="status">{view.label}</span>{simulated && <span className="run-simulated">模拟</span>}</header>
    <p className="run-state-hint">{view.hint}</p>
    {summary && <small className="run-record-summary">{summary}</small>}
    {actualModel && <small>实际报告模型：{actualModel}</small>}
  </section>;
}
