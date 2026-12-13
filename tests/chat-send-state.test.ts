import { describe, expect, it } from 'vitest';
import { PendingSendStore, pendingSendKey, restoreChatScroll, clearPendingSends } from '../apps/web/src/chat-send-state.js';
import { vi } from 'vitest';

const id = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
type Send = { clientId: string; text: string; selection: { model: string }; replyToId: string };
const valid = (value: unknown): value is Send => !!value && typeof value === 'object' && typeof (value as Send).clientId === 'string' && typeof (value as Send).text === 'string';
function memory() {
  const data = new Map<string, string>();
  return { data, getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value); }, removeItem: (key: string) => { data.delete(key); } };
}
const send = (): Send => ({ clientId: id, text: '未确认原文', selection: { model: 'original-model' }, replyToId: 'original-reference' });

describe('待核对聊天消息与可编辑草稿隔离', () => {
  it('刷新恢复原正文、模型、引用和请求编号，冻结后不跟随编辑对象改变', () => {
    const storage = memory(), key = pendingSendKey('project', 'owner', 'project'), store = new PendingSendStore(valid, storage), original = send();
    expect(store.remember(key, original)).toBe(true);
    original.text = '新草稿'; original.selection.model = 'changed-model';
    expect(new PendingSendStore(valid, storage).read(key)).toEqual([send()]);
  });
  it('同一编号不能被不同内容覆盖，明确核对成功只移除原编号', () => {
    const storage = memory(), store = new PendingSendStore(valid, storage), key = pendingSendKey('social', 'owner', 'conversation');
    store.remember(key, send());
    expect(() => store.remember(key, { ...send(), text: '改过的正文' })).toThrow('不能改变');
    store.remember(key, { ...send(), clientId: 'other', text: '另一条明确新消息' });
    store.forget(key, id);
    expect(new PendingSendStore(valid, storage).read(key).map(item => item.text)).toEqual(['另一条明确新消息']);
  });
  it('账号、入口、项目会话相互隔离，不把旧身份内容恢复到新账号', () => {
    const storage = memory(), store = new PendingSendStore(valid, storage);
    store.remember(pendingSendKey('project', 'one', 'same'), send());
    for (const key of [pendingSendKey('project', 'two', 'same'), pendingSendKey('work', 'one', 'same'), pendingSendKey('project', 'one', 'other')]) expect(store.read(key)).toEqual([]);
  });
  it('同步去重阻止连续点击，完成后可以按原编号显式重试', () => {
    const store = new PendingSendStore(valid, memory()), key = pendingSendKey('work', 'owner', 'conversation');
    expect(store.acquire(key, id)).toBe(true); expect(store.acquire(key, id)).toBe(false);
    store.release(key, id); expect(store.acquire(key, id)).toBe(true);
  });
  it('存储失败明确返回失败，调用方可保留草稿并不发出请求', () => {
    const store = new PendingSendStore(valid, { getItem: () => null, setItem: () => { throw Error('quota'); }, removeItem: () => {} });
    expect(store.remember('key', send())).toBe(false);
  });
  it('连续真实写入失败不会将内存当成已存，存储恢复后才允许记住', () => {
    const storage = memory(), persisted = storage.setItem;
    let blocked = true, attempts = 0;
    storage.setItem = (key, value) => { attempts++; if (blocked) throw Error('quota'); persisted(key, value); };
    const store = new PendingSendStore(valid, storage), key = pendingSendKey('project', 'owner', 'project');
    expect(store.remember(key, send())).toBe(false); expect(store.read(key)).toEqual([]); expect(storage.data.has(key)).toBe(false);
    expect(store.remember(key, send())).toBe(false); expect(store.read(key)).toEqual([]); expect(attempts).toBe(2);
    blocked = false;
    expect(store.remember(key, send())).toBe(true); expect(attempts).toBe(3);
    expect(new PendingSendStore(valid, storage).read(key)).toEqual([send()]);
  });
  it('新增写入失败仍保留此前已存请求，不把失败的新请求混入刷新结果', () => {
    const storage = memory(), store = new PendingSendStore(valid, storage), key = pendingSendKey('social', 'owner', 'conversation');
    store.remember(key, send()); storage.setItem = () => { throw Error('quota'); };
    const unsaved = { ...send(), clientId: 'not-persisted', text: '不能发送的新稿' };
    expect(store.remember(key, unsaved)).toBe(false); expect(store.remember(key, unsaved)).toBe(false);
    expect(store.read(key)).toEqual([send()]); expect(new PendingSendStore(valid, storage).read(key)).toEqual([send()]);
  });
  it('读取结果的数组与嵌套正文选择不可被修改，恢复后的快照也不可修改', () => {
    const storage = memory(), store = new PendingSendStore(valid, storage), key = pendingSendKey('work', 'owner', 'conversation');
    store.remember(key, send());
    for (const current of [store, new PendingSendStore(valid, storage)]) {
      const items = current.read(key);
      expect(() => { items[0].text = 'changed'; }).toThrow(TypeError);
      expect(() => { items[0].selection.model = 'changed'; }).toThrow(TypeError);
      expect(() => { items.push({ ...send(), clientId: 'changed' }); }).toThrow(TypeError);
      expect(current.read(key)).toEqual([send()]);
    }
  });
  it('删除持久记录失败保持原编号与原文，恢复后可再次删除', () => {
    const storage = memory(), persistedRemove = storage.removeItem, store = new PendingSendStore(valid, storage), key = pendingSendKey('social', 'owner', 'conversation');
    store.remember(key, send()); storage.removeItem = () => { throw Error('remove blocked'); };
    expect(store.forget(key, id)).toBe(false); expect(store.read(key)).toEqual([send()]); expect(new PendingSendStore(valid, storage).read(key)).toEqual([send()]);
    storage.removeItem = persistedRemove;
    expect(store.forget(key, id)).toBe(true); expect(store.read(key)).toEqual([]); expect(new PendingSendStore(valid, storage).read(key)).toEqual([]);
  });
  it('原请求已保存后，重试不因临时写满重新写库或删除原正文', () => {
    const storage = memory(), store = new PendingSendStore(valid, storage), key = pendingSendKey('social', 'owner', 'conversation');
    store.remember(key, send()); storage.setItem = () => { throw Error('quota after first save'); };
    expect(store.remember(key, send())).toBe(true); expect(new PendingSendStore(valid, storage).read(key)).toEqual([send()]);
  });
  it('退出按入口清理待核对正文与身份，不影响其他存储', () => {
    const storage = memory();
    for (const kind of ['project', 'work', 'social'] as const) storage.setItem(pendingSendKey(kind, 'owner', 'scope'), JSON.stringify([send()]));
    storage.setItem('unrelated', 'keep');
    vi.stubGlobal('sessionStorage', { ...storage, get length() { return storage.data.size; }, key: (index: number) => [...storage.data.keys()][index] ?? null });
    try { clearPendingSends(['project', 'work']); expect(storage.data.size).toBe(2); clearPendingSends(['social']); expect([...storage.data]).toEqual([['unrelated', 'keep']]); }
    finally { vi.unstubAllGlobals(); }
  });
  it('读取损坏或过大的持久内容不使页面崩溃', () => {
    const storage = memory(), store = new PendingSendStore(valid, storage);
    for (const [key, value] of [['broken', '{'], ['not-an-array', '{}'], ['invalid-item', '[null]']]) { storage.setItem(key, value); expect(store.read(key)).toEqual([]); }
  });
});

describe('聊天阅读位置恢复', () => {
  it.each([['120', 120, false], ['0', 0, false], ['', 2000, true], ['invalid', 2000, true], ['9999', 1500, true]])('已存%s恢复到%s', (saved, expected, pinned) => {
    const node = { scrollTop: 600, scrollHeight: 2000, clientHeight: 500 };
    expect(restoreChatScroll(node, saved)).toBe(pinned); expect(node.scrollTop).toBe(expected);
  });
});
