import { describe, expect, it } from 'vitest';
import { createTwoFilesPatch } from 'diff';
import { artifactDiff } from '../apps/web/src/artifact-diff.js';
import { shouldSendChatMessage } from '../apps/web/src/chat-input.js';
import { runPresentation } from '../apps/web/src/run-presentation.js';

describe('shared input preserves the send boundary', () => {
  it('never sends IME confirmation or 229 events; normal Enter and multiline remain distinct', () => {
    const event = { key: 'Enter', shiftKey: false, nativeEvent: { isComposing: false }, keyCode: 13 };
    expect(shouldSendChatMessage(event, false)).toBe(true);
    expect(shouldSendChatMessage({ ...event, keyCode: 229 }, false)).toBe(false);
    expect(shouldSendChatMessage({ ...event, nativeEvent: { isComposing: true } }, false)).toBe(false);
    expect(shouldSendChatMessage(event, true)).toBe(false);
    expect(shouldSendChatMessage({ ...event, shiftKey: true }, false)).toBe(false);
  });
});

describe('presentation cannot manufacture execution evidence', () => {
  it('keeps requested stop, verified stop and uncertain state distinct', () => {
    expect(runPresentation('stopping').label).toBe('停止中');
    expect(runPresentation('stopping').hint).toContain('尚未确认停止');
    expect(runPresentation('stopped').label).toBe('已停止');
    expect(runPresentation('unknown').hint).toContain('不要重复发起');
  });
  it('separates execution end from acceptance and never assumes an unknown status succeeded', () => {
    expect(runPresentation('succeeded').label).toContain('待人工验收');
    expect(runPresentation('succeeded').hint).toContain('不代表测试通过');
    expect(runPresentation('succeeded', 'chat').label).toBe('回答已结束');
    expect(runPresentation('vendor_says_done').tone).toBe('warning');
    expect(runPresentation('vendor_says_done').hint).toContain('不能据此认定执行成功');
  });
  it('distinguishes owner confirmation from runtime tool approval', () => {
    expect(runPresentation('pending').label).toContain('所有者');
    expect(runPresentation('waiting_approval').label).toContain('工具');
  });
});

describe('accurate saved diff display', () => {
  it('aligns unequal Chinese replacements without losing lines or line numbers', () => {
    const raw = createTwoFilesPatch('文稿.md', '文稿.md', '标题\n旧一\n旧二\n结尾\n', '标题\n新一\n结尾\n');
    const result = artifactDiff(raw); expect(result.fallback).toBe(false);
    const rows = result.files[0].rows.filter(row => !row.heading);
    expect(rows.flatMap(row => row.left ? [row.left.text] : [])).toEqual(['标题', '旧一', '旧二', '结尾']);
    expect(rows.flatMap(row => row.right ? [row.right.text] : [])).toEqual(['标题', '新一', '结尾']);
    expect(rows.find(row => row.left?.text === '旧二')?.right).toBeUndefined();
    expect(rows.at(-1)?.right?.number).toBe(3);
  });
  it('represents added and deleted files without fabricating an opposite document', () => {
    const add = artifactDiff(createTwoFilesPatch('/dev/null', '新文件.txt', '', '新正文\n')).files[0];
    expect(add.oldName).toBe('/dev/null'); expect(add.rows.filter(r => !r.heading).every(r => !r.left)).toBe(true);
    const remove = artifactDiff(createTwoFilesPatch('旧文件.txt', '/dev/null', '旧正文\n', '')).files[0];
    expect(remove.newName).toBe('/dev/null'); expect(remove.rows.filter(r => !r.heading).every(r => !r.right)).toBe(true);
  });
  it('retains multiple files, hunk offsets, long lines and literal HTML', () => {
    const text = '<script>not executed</script>' + '长'.repeat(4000);
    const raw = createTwoFilesPatch('a.md', 'a.md', 'a\n', text + '\n') + createTwoFilesPatch('b.md', 'b.md', 'b\n', 'c\n');
    const result = artifactDiff(raw); expect(result.files).toHaveLength(2);
    expect(result.files[0].rows.find(r => r.right?.change === 'add')?.right?.text).toBe(text);
    const hunk = artifactDiff('--- a\n+++ a\n@@ -21,1 +41,1 @@\n-old\n+new\n');
    expect(hunk.files[0].rows[1].left?.number).toBe(21);
    expect(hunk.files[0].rows[1].right?.number).toBe(41);
  });
  it('keeps no-newline notices and renders malformed or unsupported data via original text fallback', () => {
    expect(artifactDiff(createTwoFilesPatch('a', 'a', 'old', 'new')).fallback).toBe(false);
    expect(artifactDiff('--- a\n+++ a\n@@ -1,2 +1,1 @@\n-old\n+new\n').fallback).toBe(true);
    expect(artifactDiff('Binary files a and b differ')).toEqual({ files: [], fallback: true });
    expect(artifactDiff('x'.repeat(500001)).fallback).toBe(true);
    expect(artifactDiff('')).toEqual({ files: [], fallback: false });
  });
});
