import { useEffect, useMemo, useRef, useState } from 'react';
import type { CodeVersion } from '../../../packages/contracts/src/index.js';
import { artifactDiff, type DiffCell } from './artifact-diff.js';

export function ArtifactDiff({ version, parentAvailable }: { version: CodeVersion; parentAvailable: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(false), [preferred, setPreferred] = useState<'unified' | 'split'>('split');
  const result = useMemo(() => artifactDiff(version.diff), [version.diff]);
  const canSplit = wide && !result.fallback && parentAvailable;
  const mode = canSplit ? preferred : 'unified';
  useEffect(() => {
    if (!box.current) return;
    const observer = new ResizeObserver(entries => setWide((entries[0]?.contentRect.width ?? 0) >= 760));
    observer.observe(box.current); return () => observer.disconnect();
  }, []);
  const cell = (value: DiffCell | undefined, side: string) => <div className={`diff-cell ${value?.change ?? 'empty'}`}>
    <span className="diff-line-number" aria-label={value ? `${side}第${value.number}行` : undefined}>{value?.number}</span><code>{value ? `${value.change === 'add' ? '+' : value.change === 'remove' ? '−' : ' '} ${value.text}` : ''}</code>
  </div>;
  return <div ref={box} className={`artifact-diff-view mode-${mode}`} aria-label="准确版本修改对比" data-diff-mode={mode}>
    <header><strong>修改对比</strong><div role="group" aria-label="差异显示方式">
      <button type="button" aria-pressed={mode === 'unified'} onClick={() => setPreferred('unified')}>行内对比</button>
      <button type="button" aria-pressed={mode === 'split'} disabled={!canSplit} onClick={() => setPreferred('split')}>左右对比</button>
    </div></header>
    <small>当前 {version.id.slice(0, 8)} · 父版本 {version.parentId?.slice(0, 8) ?? '来源起点'} · 展示保存的差异片段</small>
    {version.parentId && !parentAvailable && <p className="diff-notice">父版本正文当前不可取得；以下仅展示此版本保存的差异，不把空白当作旧稿。</p>}
    {!wide && <small>成果区域达到760px时可切换左右对比。</small>}
    {!version.diff.trim() ? <p>此版本没有保存的修改差异。</p> : result.fallback ? <><p className="diff-notice">此差异以原始文本展示，内容保持完整。</p><pre className="diff-raw" tabIndex={0}>{version.diff}</pre></> : result.files.map((file, index) => <section className="diff-file" key={index}>
      <h4>{file.oldName === '/dev/null' ? `新增 ${file.newName}` : file.newName === '/dev/null' ? `删除 ${file.oldName}` : file.oldName === file.newName ? file.newName : `${file.oldName} → ${file.newName}`}</h4>
      {mode === 'split' && <div className="diff-columns-title"><span>修改前</span><span>修改后</span></div>}
      {file.rows.map((row, i) => row.heading ? <div className="diff-hunk" key={i}>{row.heading}</div> : mode === 'split' ? <div className="diff-row" key={i}>{cell(row.left, '原稿')}{cell(row.right, '新稿')}</div> : <div key={i}>
        {row.left?.change === 'remove' && cell(row.left, '原稿')}{row.right ? cell(row.right, '新稿') : row.left?.change !== 'remove' && cell(row.left, '原稿')}
      </div>)}
    </section>)}
  </div>;
}
