import type { ExecutionRequest } from '../../../packages/contracts/src/index.js';
import type { ContinuationSnapshot } from '../../../packages/contracts/src/continuity.js';

function ReferenceList({ label, ids, empty = '未单独选择' }: { label: string; ids: readonly string[] | undefined; empty?: string }) {
  return <div>
    <dt>{label}</dt>
    <dd>{ids === undefined ? '未单独列出，请核对发送全文' : ids.length === 0 ? empty :
      <details><summary>{ids.length} 项 · 查看编号</summary>
        <ul>{ids.map((id, index) => <li key={`${index}:${id}`}><code>{id}</code></li>)}</ul>
      </details>}
    </dd>
  </div>;
}

/** Render only the immutable request; current task defaults may have changed. */
export function RequestContextEvidence({ request }: { request: ExecutionRequest }) {
  if (!request.input) return <p className="muted">本次发送内容不可查看，无法核对资料范围。</p>;
  return <section className="context-evidence" aria-label="本次资料核对">
    <h3>本次资料核对</h3>
    <p className="muted">这里只列出这次请求保存的选择与引用，实际带入内容以发送全文为准。未列出的部分不代表没有资料，也不代表已包含全部聊天。</p>
    <dl className="request-confirm-meta">
      <div><dt>成果起点</dt><dd>{request.data.versionId ? <code>{request.data.versionId}</code> : '未单独标注，请核对全文中的成果起点'}</dd></div>
      <ReferenceList label="项目资料" ids={request.data.sourceIds} />
      <ReferenceList label="项目聊天原话" ids={request.data.messageIds} />
      <ReferenceList label="批注" ids={request.data.noteIds} />
      <ReferenceList label="已选回答" ids={request.data.answerIds} />
    </dl>
    <details>
      <summary>查看接力依据与请求编号</summary>
      <dl className="context-evidence-records">
        <div><dt>请求编号</dt><dd><code>{request.id}</code></dd></div>
        <div><dt>准备时间</dt><dd>{new Date(request.createdAt).toLocaleString('zh-CN')}</dd></div>
        <div><dt>发送正文摘要</dt><dd><code>{request.inputHash}</code></dd></div>
        {([
          ['计划版本', request.data.planVersionId], ['上下文版本', request.contextVersionId],
          ['交接包', request.handoffId], ['交班记录', request.continuationId], ['持续目标', request.goalId],
        ] as const).filter(([, id]) => id).map(([label, id]) =>
          <div key={label}><dt>{label}</dt><dd><code>{id}</code></dd></div>)}
        <ReferenceList label="Skill 版本" ids={request.data.skillVersionIds} />
      </dl>
      <p className="muted">编号用于追溯原记录；保存或读取资料不等于 Agent 已理解，也不代表已经通过验收。</p>
    </details>
  </section>;
}

export function ContinuationEvidence({ snapshot, userId }: { snapshot: ContinuationSnapshot; userId: string }) {
  return <div className="context-evidence">
    <p>记录归属：{snapshot.authorId === userId ? '我' : '成员'} · <code>{snapshot.authorId}</code></p>
    <p className="muted">按保存时的成员编号识别归属；成员原话或 Agent 自述不会自动成为共同决定。</p>
    <dl className="context-evidence-records">
      <div><dt>交班记录</dt><dd><code>{snapshot.id}</code></dd></div>
      <div><dt>记录摘要</dt><dd><code>{snapshot.hash}</code></dd></div>
      {snapshot.version && <div><dt>准确成果</dt><dd><code>{snapshot.version.id}</code><br /><code>{snapshot.version.hash}</code></dd></div>}
      {snapshot.contextVersionId && <div><dt>上下文版本</dt><dd><code>{snapshot.contextVersionId}</code></dd></div>}
      {snapshot.handoffId && <div><dt>交接包</dt><dd><code>{snapshot.handoffId}</code></dd></div>}
      {snapshot.goalId && <div><dt>持续目标</dt><dd><code>{snapshot.goalId}</code></dd></div>}
      <ReferenceList label="关联平台运行" ids={snapshot.runIds} empty="没有关联记录" />
      <ReferenceList label="关联外部工作" ids={snapshot.jobIds} empty="没有关联记录" />
    </dl>
    <p>已记录的项目资料：{snapshot.sources.length} 项</p>
    {snapshot.sources.length > 0 && <ul>{snapshot.sources.map(source =>
      <li key={source.id}><code>{source.id}</code> · <code>{source.hash}</code></li>)}</ul>}
    <p className="muted">这份索引没有逐条列出聊天原话，不能据此判断下一位已获得全部前文。下一步仍须核对实际发送内容和当前权限。</p>
  </div>;
}
