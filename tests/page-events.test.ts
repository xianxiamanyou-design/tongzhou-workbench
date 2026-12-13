import { describe, expect, it, vi } from 'vitest';
import { createPageEventSubscriptions, type PageEventCallbacks } from '../apps/web/src/page-events.js';

class TrackedTarget extends EventTarget {
  readonly listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
  override addEventListener(type: string, callback: EventListenerOrEventListenerObject | null) {
    if (callback) {
      const listeners = this.listeners.get(type) ?? new Set();
      listeners.add(callback); this.listeners.set(type, listeners);
    }
    super.addEventListener(type, callback);
  }
  override removeEventListener(type: string, callback: EventListenerOrEventListenerObject | null) {
    if (callback) this.listeners.get(type)?.delete(callback);
    super.removeEventListener(type, callback);
  }
  get listenerCount() { return [...this.listeners.values()].reduce((sum, listeners) => sum + listeners.size, 0); }
  send(type: string) { this.dispatchEvent(new Event(type)); }
  queued(type: string) {
    const listeners = [...(this.listeners.get(type) ?? [])];
    return () => {
      const event = new Event(type);
      for (const listener of listeners) {
        if (typeof listener === 'function') listener.call(this, event);
        else listener.handleEvent(event);
      }
    };
  }
}
class FakeSource extends TrackedTarget {
  readonly close = vi.fn();
  constructor(readonly url: string) { super(); }
}
function fixture(visibilityState = 'visible') {
  const document = Object.assign(new TrackedTarget(), { visibilityState });
  const window = new TrackedTarget();
  const sources: FakeSource[] = [];
  const createEventSource = vi.fn((url: string) => { const source = new FakeSource(url); sources.push(source); return source; });
  const subscribe = createPageEventSubscriptions({ document, window, createEventSource });
  const visibility = (value: string) => { document.visibilityState = value; document.send('visibilitychange'); };
  return { document, window, sources, createEventSource, subscribe, visibility };
}
const callbacks = (): Required<PageEventCallbacks> => ({ onOpen: vi.fn(), onError: vi.fn(), onMessage: vi.fn(), onRefresh: vi.fn() });

describe('页面共享事件连接', () => {
  it('相同 URL 共用一个连接并分别传递打开、错误和完整消息事件', () => {
    const env = fixture(), first = callbacks(), second = callbacks();
    const stopFirst = env.subscribe('/api/social/events', first), stopSecond = env.subscribe('/api/social/events', second);
    expect(env.createEventSource).toHaveBeenCalledTimes(1);
    expect(env.document.listenerCount).toBe(1); expect(env.window.listenerCount).toBe(2);
    const source = env.sources[0], message = new MessageEvent('message', { data: 'ordinary-event' });
    const refresh = new MessageEvent('refresh', { data: 'permission-refresh' });
    source.send('open'); source.dispatchEvent(message); source.dispatchEvent(refresh); source.send('error');
    for (const observer of [first, second]) {
      expect(observer.onOpen).toHaveBeenCalledTimes(1); expect(observer.onError).toHaveBeenCalledTimes(1);
      expect(observer.onMessage).toHaveBeenCalledWith(message); expect(observer.onRefresh).toHaveBeenCalledWith(refresh);
    }
    stopFirst(); source.dispatchEvent(refresh);
    expect(first.onRefresh).toHaveBeenCalledTimes(1); expect(second.onRefresh).toHaveBeenCalledTimes(2);
    expect(source.close).not.toHaveBeenCalled();
    // A transient network failure remains on the native source for its own retry.
    source.send('open'); expect(env.createEventSource).toHaveBeenCalledTimes(1); expect(second.onOpen).toHaveBeenCalledTimes(2);
    stopSecond(); expect(source.close).toHaveBeenCalledTimes(1); expect(source.listenerCount).toBe(0);
    expect(env.document.listenerCount).toBe(0); expect(env.window.listenerCount).toBe(0);
  });

  it('不同 URL 各用一个连接；即使回调对象相同订阅也各自取消', () => {
    const env = fixture(), observer = callbacks();
    const a = env.subscribe('/api/social/events', observer), b = env.subscribe('/api/social/events', observer);
    const project = env.subscribe('/api/projects/p/events', callbacks());
    expect(env.sources.map(source => source.url)).toEqual(['/api/social/events', '/api/projects/p/events']);
    env.sources[0].send('open'); expect(observer.onOpen).toHaveBeenCalledTimes(2);
    a(); a(); env.sources[0].send('open'); expect(observer.onOpen).toHaveBeenCalledTimes(3);
    expect(env.sources[0].close).not.toHaveBeenCalled();
    b(); expect(env.sources[0].close).toHaveBeenCalledTimes(1); expect(env.sources[1].close).not.toHaveBeenCalled();
    expect(env.document.listenerCount).toBe(1);
    project(); expect(env.sources[1].close).toHaveBeenCalledTimes(1); expect(env.window.listenerCount).toBe(0);
  });

  it('后台页面不创建连接，恢复可见后重开并通知消费者补读', () => {
    const env = fixture('hidden'), first = callbacks(), second = callbacks();
    const a = env.subscribe('/api/social/events', first), b = env.subscribe('/api/social/events', second);
    expect(env.sources).toHaveLength(0);
    env.window.send('pageshow'); expect(env.sources).toHaveLength(0);
    env.visibility('visible'); expect(env.sources).toHaveLength(1);
    env.sources[0].send('open'); expect(first.onOpen).toHaveBeenCalledTimes(1); expect(second.onOpen).toHaveBeenCalledTimes(1);
    const oldRefresh = env.sources[0].queued('refresh'), oldError = env.sources[0].queued('error');
    env.visibility('hidden'); expect(env.sources[0].close).toHaveBeenCalledTimes(1); expect(env.sources[0].listenerCount).toBe(0);
    expect(first.onError).not.toHaveBeenCalled();
    env.visibility('hidden'); expect(env.sources[0].close).toHaveBeenCalledTimes(1);
    env.visibility('visible'); expect(env.sources).toHaveLength(2); env.sources[1].send('open');
    expect(first.onOpen).toHaveBeenCalledTimes(2); expect(second.onOpen).toHaveBeenCalledTimes(2);
    oldRefresh(); oldError(); expect(first.onRefresh).not.toHaveBeenCalled(); expect(first.onError).not.toHaveBeenCalled();
    env.window.send('pageshow'); env.visibility('visible'); expect(env.sources).toHaveLength(2);
    a(); b(); expect(env.sources[1].close).toHaveBeenCalledTimes(1);
  });

  it('三个页面只给可见页保留社交和项目两条连接，切换页面各自补读', () => {
    const pages = [fixture(), fixture('hidden'), fixture('hidden')], observers = pages.map(() => callbacks());
    const stops = pages.flatMap((page, index) => [
      page.subscribe('/api/social/events', observers[index]),
      page.subscribe(`/api/projects/p${index}/events`, observers[index]),
    ]);
    const connected = () => pages.flatMap(page => page.sources).filter(source => !source.close.mock.calls.length).length;
    expect(pages.map(page => page.sources.length)).toEqual([2, 0, 0]); expect(connected()).toBe(2);
    pages[0].visibility('hidden'); pages[1].visibility('visible');
    expect(connected()).toBe(2); expect(pages[0].sources.every(source => source.listenerCount === 0)).toBe(true);
    for (const source of pages[1].sources) source.send('open');
    expect(observers[1].onOpen).toHaveBeenCalledTimes(2);
    expect(observers[0].onOpen).not.toHaveBeenCalled(); expect(observers[2].onOpen).not.toHaveBeenCalled();
    pages[1].sources[0].send('refresh');
    expect(observers[1].onRefresh).toHaveBeenCalledTimes(1);
    expect(observers[0].onRefresh).not.toHaveBeenCalled(); expect(observers[2].onRefresh).not.toHaveBeenCalled();
    for (const stop of stops) stop(); expect(connected()).toBe(0);
  });

  it('pagehide 释放连接，pageshow 遵守当前可见状态且不重复连接', () => {
    const env = fixture(), observer = callbacks(), stop = env.subscribe('/api/events', observer);
    env.sources[0].send('open'); env.window.send('pagehide');
    expect(env.sources[0].close).toHaveBeenCalledTimes(1);
    env.visibility('visible'); expect(env.sources).toHaveLength(1);
    env.visibility('hidden'); env.window.send('pageshow'); expect(env.sources).toHaveLength(1);
    env.visibility('visible'); expect(env.sources).toHaveLength(2);
    env.sources[1].send('open'); expect(observer.onOpen).toHaveBeenCalledTimes(2);
    env.window.send('pageshow'); expect(env.sources).toHaveLength(2);
    stop();
  });

  it('最后取消释放全部资源，旧账号迟到事件不能触发退出或重新登录的回调', () => {
    const env = fixture(), old = callbacks(), current = callbacks();
    const stop = env.subscribe('/api/social/events', old), source = env.sources[0];
    const queued = ['open', 'error', 'refresh', 'message'].map(type => source.queued(type));
    stop(); stop(); expect(source.close).toHaveBeenCalledTimes(1);
    expect(env.document.listenerCount + env.window.listenerCount + source.listenerCount).toBe(0);
    const stopCurrent = env.subscribe('/api/social/events', current);
    for (const lateEvent of queued) lateEvent();
    for (const observer of [old, current]) for (const callback of Object.values(observer)) expect(callback).not.toHaveBeenCalled();
    env.sources[1].send('refresh'); expect(current.onRefresh).toHaveBeenCalledTimes(1); expect(old.onRefresh).not.toHaveBeenCalled();
    stopCurrent(); env.visibility('visible'); env.window.send('pageshow'); expect(env.sources).toHaveLength(2);
  });

  it('后台取消不会在恢复时重建连接；一次派发中取消的订阅也不再接收事件', () => {
    const env = fixture('hidden'), cancelled = callbacks();
    const stopCancelled = env.subscribe('/api/events', cancelled); stopCancelled(); env.visibility('visible');
    expect(env.sources).toHaveLength(0);
    let stopOther = () => {};
    const stopFirst = env.subscribe('/api/events', { onRefresh: () => stopOther() });
    stopOther = env.subscribe('/api/events', cancelled);
    env.sources[0].send('refresh'); expect(cancelled.onRefresh).not.toHaveBeenCalled();
    stopFirst(); expect(env.sources[0].listenerCount).toBe(0);
  });

  it('创建连接抛错时撤销订阅和生命周期监听，下一次可正常订阅', () => {
    const env = fixture(); env.createEventSource.mockImplementationOnce(() => { throw Error('source refused'); });
    expect(() => env.subscribe('/api/events', callbacks())).toThrow('source refused');
    expect(env.document.listenerCount + env.window.listenerCount).toBe(0);
    const observer = callbacks(), stop = env.subscribe('/api/events', observer);
    env.sources[0].send('open'); expect(observer.onOpen).toHaveBeenCalledTimes(1); stop();
  });
});
