import { afterEach, describe, expect, it, vi } from 'vitest';
import { SocialAttention, socialAttentionUnread, type SocialAttentionState } from '../apps/web/src/social-attention.js';
import type { SocialConversationView } from '../packages/contracts/src/social.js';

const view = (id: string, unread: number, muted = false, userId = 'a') => ({ id, unread, muted, membership: { userId } } as SocialConversationView);
const deferred = <T,>() => { let resolve!: (value: T) => void; let reject!: (error: Error) => void; const promise = new Promise<T>((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
afterEach(() => vi.useRealTimers());

describe('只读社交提醒', () => {
  it('静音保留源未读但不计提醒；账号错配、重复会话和未知计数拒绝', () => {
    const records = [view('quiet', 7, true), view('normal', 3), view('read', 0)];
    expect(socialAttentionUnread('a', records)).toBe(3); expect(records[0].unread).toBe(7);
    expect(() => socialAttentionUnread('a', [view('wrong', 8, false, 'b')])).toThrow();
    expect(() => socialAttentionUnread('a', [view('repeat', 1), view('repeat', 1)])).toThrow();
    for (const count of [-1, NaN, Infinity, 0.5]) expect(() => socialAttentionUnread('a', [view('bad', count)])).toThrow();
  });
  it('事件突发只有一个在途和一个有限尾随读取，旧响应不覆盖撤权后的数字', async () => {
    vi.useFakeTimers(); const first = deferred<SocialConversationView[]>(), second = deferred<SocialConversationView[]>();
    const load = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise), states: SocialAttentionState[] = [];
    const attention = new SocialAttention('a', load, state => states.push(state));
    attention.refresh(); await vi.advanceTimersByTimeAsync(0); expect(load).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 100; i++) attention.refresh();
    first.resolve([view('revoked', 80)]); await vi.advanceTimersByTimeAsync(999);
    expect(load).toHaveBeenCalledTimes(1); expect(states.at(-1)?.unread).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1); expect(load).toHaveBeenCalledTimes(2);
    second.resolve([]); await vi.advanceTimersByTimeAsync(0);
    expect(states.at(-1)).toEqual({ actorId: 'a', status: 'ready', unread: 0 });
    attention.stop();
  });
  it('连续事件不延后读取截止时间；只有未静音计数进入结果', async () => {
    vi.useFakeTimers(); const load = vi.fn().mockResolvedValue([view('quiet', 4, true), view('normal', 2)]), states: SocialAttentionState[] = [];
    const attention = new SocialAttention('a', load, state => states.push(state));
    attention.refresh(); await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 9; i++) { attention.refresh(); await vi.advanceTimersByTimeAsync(100); }
    expect(load).toHaveBeenCalledTimes(1); await vi.advanceTimersByTimeAsync(100); expect(load).toHaveBeenCalledTimes(2);
    expect(states.at(-1)?.unread).toBe(2); attention.stop();
  });
  it('读取失败清除未知计数并暂停事件重试；只在明确重试后恢复', async () => {
    vi.useFakeTimers(); const failed = deferred<SocialConversationView[]>();
    const load = vi.fn().mockReturnValueOnce(failed.promise).mockResolvedValueOnce([view('normal', 5)]), states: SocialAttentionState[] = [];
    const attention = new SocialAttention('a', load, state => states.push(state));
    attention.refresh(); await vi.advanceTimersByTimeAsync(0);
    // Events during a hanging read must not turn its timeout into an automatic trailing retry.
    attention.refresh(); attention.refresh(); failed.reject(Error('offline')); await vi.advanceTimersByTimeAsync(0);
    expect(states.at(-1)).toEqual({ actorId: 'a', status: 'failed' });
    for (let i = 0; i < 30; i++) attention.refresh(); await vi.advanceTimersByTimeAsync(60000); expect(load).toHaveBeenCalledTimes(1);
    attention.retry(); await vi.advanceTimersByTimeAsync(0); expect(states.at(-1)).toEqual({ actorId: 'a', status: 'ready', unread: 5 }); attention.stop();
  });
  it('退出停止待定计时器和迟到读取，即使相同账号再次登录也不能复活旧数字', async () => {
    vi.useFakeTimers(); const response = deferred<SocialConversationView[]>(), states: SocialAttentionState[] = [], load = vi.fn(() => response.promise), abort = new AbortController();
    const old = new SocialAttention('a', load, state => states.push(state), 1000, () => abort.abort()); old.refresh(); await vi.advanceTimersByTimeAsync(0); old.refresh(); old.stop();
    expect(abort.signal.aborted).toBe(true);
    const current = new SocialAttention('a', async () => [], state => states.push(state)); current.refresh(); await vi.advanceTimersByTimeAsync(0);
    response.resolve([view('old', 99)]); await vi.advanceTimersByTimeAsync(60000);
    expect(states.at(-1)).toEqual({ actorId: 'a', status: 'ready', unread: 0 }); expect(load).toHaveBeenCalledTimes(1); current.stop();
  });
  it('SSE断开清除数字，迟到成功不可冒充已恢复；连接恢复只做读取', async () => {
    vi.useFakeTimers(); const old = deferred<SocialConversationView[]>(), load = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValueOnce([view('new', 1)]), states: SocialAttentionState[] = [];
    const attention = new SocialAttention('a', load, state => states.push(state)); attention.refresh(); await vi.advanceTimersByTimeAsync(0); attention.disconnected();
    old.resolve([view('old', 20)]); await vi.advanceTimersByTimeAsync(1000); expect(states.at(-1)).toEqual({ actorId: 'a', status: 'offline' });
    attention.reconnected(); await vi.advanceTimersByTimeAsync(0); expect(states.at(-1)).toEqual({ actorId: 'a', status: 'ready', unread: 1 }); attention.stop();
  });
});
