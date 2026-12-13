import { parsePatch } from 'diff';
export type DiffCell = { number: number; text: string; change: 'same' | 'add' | 'remove' };
export type DiffRow = { left?: DiffCell; right?: DiffCell; heading?: string };
export type DiffFile = { oldName: string; newName: string; rows: DiffRow[] };

/** Parse only this version's persisted diff; never invent a missing parent document. */
export function artifactDiff(raw: string): { files: DiffFile[]; fallback: boolean } {
  if (!raw.trim()) return { files: [], fallback: false };
  if (raw.length > 500_000) return { files: [], fallback: true };
  try {
    const patches = parsePatch(raw);
    if (!patches.length || patches.some(p => !p.hunks.length)) return { files: [], fallback: true };
    const files = patches.map(p => {
      const rows: DiffRow[] = [];
      for (const h of p.hunks) {
        rows.push({ heading: `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@` });
        let old = h.oldStart, next = h.newStart, removed: DiffCell[] = [], added: DiffCell[] = [];
        const flush = () => {
          for (let i = 0; i < Math.max(removed.length, added.length); i++) rows.push({ left: removed[i], right: added[i] });
          removed = []; added = [];
        };
        for (const line of h.lines) {
          if (line.startsWith('-')) { if (added.length) flush(); removed.push({ number: old++, text: line.slice(1), change: 'remove' }); }
          else if (line.startsWith('+')) added.push({ number: next++, text: line.slice(1), change: 'add' });
          else if (line.startsWith(' ')) { flush(); const text = line.slice(1); rows.push({ left: { number: old++, text, change: 'same' }, right: { number: next++, text, change: 'same' } }); }
          else if (line.startsWith('\\')) { flush(); rows.push({ heading: line }); }
          else throw Error('Unsupported diff line');
        }
        flush();
      }
      return { oldName: p.oldFileName ?? '原文件', newName: p.newFileName ?? '新文件', rows };
    });
    if (files.reduce((n, f) => n + f.rows.length, 0) > 10_000) return { files: [], fallback: true };
    return { files, fallback: false };
  } catch { return { files: [], fallback: true }; }
}
