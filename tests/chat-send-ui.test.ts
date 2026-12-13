import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PendingChatSend } from '../apps/web/src/pending-chat-send.js';
import { z } from 'zod';
import { PendingSendStore, pendingSendKey, validSendId, validSendText, validSendStrings, restoreChatScroll } from '../apps/web/src/chat-send-state.js';

// Execute actual production handlers without booting the application, browser, database or models.
function source(file: string, predicate: (node: ts.Node) => boolean) {
  const text = fs.readFileSync(path.resolve(`apps/web/src/${file}`), 'utf8'), tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let found: ts.Node | undefined;
  function walk(node: ts.Node) { if (!found && predicate(node)) found = node; if (!found) ts.forEachChild(node, walk); }
  walk(tree); if (!found) throw Error(`Source node missing: ${file}`); return found.getText(tree);
}
const declaration = (file: string, name: string) => source(file, node => ts.isFunctionDeclaration(node) && node.name?.text === name);
function compile(file: string, names: string[], context: Record<string, any>) {
  const body = names.map(name => declaration(file, name)).join('\n');
  const js = ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
  return new Function(...Object.keys(context), `${js};return {${names.join(',')}};`)(...Object.values(context));
}
function memory() { const data = new Map<string, string>(); return { data, getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value); }, removeItem: (key: string) => { data.delete(key); } }; }
const shared = { PendingSendStore, pendingSendKey, validSendId, validSendText, validSendStrings, crypto };
const always = (_value: unknown): _value is any => true;
const gate = () => { let release!: (value?: any) => void; const promise = new Promise<any>(resolve => { release = resolve; }); return { promise, release }; };

function projectContext(api: (...args: any[]) => any) {
  const storage = memory(), state = { text: '原消息', error: '', busy: false }, activeProjectId = { current: 'A' };
  const context: Record<string, any> = { ...shared, api, projectId: 'A', user: { id: 'owner' }, message: state.text, busy: false, replyTo: undefined, replyPending: false,
    chatOutbox: { current: new PendingSendStore(always, storage) }, chatSending: { current: false }, chatMounted: { current: true }, activeProjectId, pinnedToBottom: { current: false },
    setBusy: (value: boolean) => { state.busy = value; }, setError: (value: string) => { state.error = value; }, setMessage: (value: string) => { state.text = value; }, setReplyTo: vi.fn(), setNotice: vi.fn(), updateChatOutbox: vi.fn(), refresh: vi.fn(async () => {}),
    CHAT_DRAFT_PREFIX: 'relay-chat-draft:', storage: { set: (key: string, value: string) => value ? storage.setItem(key, value) : storage.removeItem(key) } };
  const handlers = () => compile('collab.tsx', ['queueProjectMessage', 'deliverProjectMessage'], context);
  return { storage, state, context, handlers, activeProjectId };
}

describe('生产聊天发送处理器', () => {
  it('成功后删除本地记录失败，刷新后重试原ID仍由实际服务端方法返回原消息', async () => {
    const method = source('../../server/src/collab.ts', node => ts.isMethodDeclaration(node) && node.name.getText() === 'sendMessage');
    const js = ts.transpileModule(`const invoke = ({${method}}).sendMessage;`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    const invoke = new Function('z', 'assertProjectActive', 'id', 'now', 'denied', `${js};return invoke;`)(z, () => {}, () => crypto.randomUUID(), () => new Date().toISOString(), () => Error('denied'));
    const messages: any[] = [], server = { project: () => ({}), store: { all: () => messages, transaction: (run: () => unknown) => run(), put: (_kind: string, message: any) => { messages.push(message); return message; }, timelineAdd: () => {} }, engine: { bus: { emit: () => {} } } };
    const requests: any[] = [];
    const f = projectContext(async (_url, body) => { requests.push(body); return invoke.call(server, 'A', 'owner', body); });
    const originalRemove = f.storage.removeItem;
    f.storage.removeItem = key => { if (key.startsWith('tongzhou-pending-send:')) throw Error('synthetic remove failure'); originalRemove(key); };
    await f.handlers().queueProjectMessage('note');
    const recovered = new PendingSendStore(always, f.storage).read(pendingSendKey('project', 'owner', 'A'))[0];
    expect(messages).toHaveLength(1); expect(recovered.clientId).toBe(messages[0].clientId);
    f.context.chatOutbox.current = new PendingSendStore(always, f.storage); f.state.text = '另外的新草稿'; f.storage.removeItem = originalRemove;
    await f.handlers().deliverProjectMessage(recovered);
    expect(messages).toHaveLength(1); expect(requests[1]).toEqual(requests[0]); expect(f.state.text).toBe('另外的新草稿'); expect(new PendingSendStore(always, f.storage).read(pendingSendKey('project', 'owner', 'A'))).toEqual([]);
  });
  it('丢回执后新草稿不替代原请求，明确重试正文和编号完全相同且新稿不清空', async () => {
    const requests: any[] = [], server = new Map<string, any>();
    const f = projectContext(async (_url, body) => { requests.push(body); server.set(body.clientId, server.get(body.clientId) ?? body); if (requests.length === 1) throw Error('response lost after commit'); return {}; });
    await f.handlers().queueProjectMessage('note');
    f.state.text = '编辑后的新草稿'; f.context.message = f.state.text;
    await f.handlers().queueProjectMessage('note');
    expect(requests).toHaveLength(1); expect(f.state.text).toBe('编辑后的新草稿');
    const pending = f.context.chatOutbox.current.read(pendingSendKey('project', 'owner', 'A'))[0];
    await f.handlers().deliverProjectMessage(pending);
    expect(requests[1]).toEqual(requests[0]); expect(server.size).toBe(1); expect(f.state.text).toBe('编辑后的新草稿');
    expect(f.context.chatOutbox.current.read(pendingSendKey('project', 'owner', 'A'))).toEqual([]);
  });
  it.each(['personal', 'mention'])('%s刷新恢复保持原AI选择和引用，不自动调用', async kind => {
    const api = vi.fn(async (_url: string, _body: unknown) => { throw Error('offline'); }), f = projectContext(api);
    f.context.replyTo = { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' };
    await f.handlers().queueProjectMessage(kind, kind === 'personal' ? { connectionId: 'AI-A', model: 'model-original', effort: 'low' } : { connectionIds: ['AI-A', 'AI-B'] });
    const recovered = new PendingSendStore(always, f.storage).read(pendingSendKey('project', 'owner', 'A'));
    expect(recovered).toHaveLength(1); expect(api).toHaveBeenCalledTimes(1);
    expect(recovered[0].replyToEntryId).toBe(f.context.replyTo.id);
    f.context.api = vi.fn(async () => ({ requests: [] }));
    await f.handlers().deliverProjectMessage(recovered[0]);
    expect(f.context.api.mock.calls[0][1]).toEqual(api.mock.calls[0][1]);
  });
  it('发送A期间切换B，迟到成功不清B草稿或弹A提示；快速重复点击仅一请求', async () => {
    const deferred = gate(), api = vi.fn(() => deferred.promise), f = projectContext(api);
    const request = f.handlers().queueProjectMessage('note');
    await f.handlers().queueProjectMessage('note');
    f.activeProjectId.current = 'B'; f.state.text = 'B自己的草稿'; deferred.release({}); await request;
    expect(api).toHaveBeenCalledTimes(1); expect(f.state.text).toBe('B自己的草稿'); expect(f.context.refresh).not.toHaveBeenCalled(); expect(f.context.setNotice).not.toHaveBeenCalled();
  });
  it('存储失败不清正文、不发请求', async () => {
    const api = vi.fn(), f = projectContext(api);
    f.context.chatOutbox.current = new PendingSendStore(always, { getItem: () => null, setItem: () => { throw Error('quota'); }, removeItem: () => {} });
    await f.handlers().queueProjectMessage('note'); expect(api).not.toHaveBeenCalled(); expect(f.state.text).toBe('原消息');
  });
});

function socialContext(api: (...args: any[]) => any, storage = memory()) {
  const state = { text: '离线正文', error: '', failed: [] as any[] }, key = pendingSendKey('social', 'owner', 'A'), store = new PendingSendStore(always, storage);
  const context: Record<string, any> = { ...shared, api, busy: false, sending: { current: false }, conversation: { canSend: true }, replyPending: false, draft: state.text,
    reply: { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }, uploads: [], selected: 'A', selectedRef: { current: 'A' }, user: { id: 'owner' }, sessionEpoch: { current: 1 }, outgoingStore: { current: store },
    DRAFT: 'tongzhou-social-draft:', REPLY: 'tongzhou-social-reply:', socialPath: (id: string) => `/social/conversations/${id}`, setBusy: vi.fn(), setError: (value: string) => { state.error = value; },
    setFailedByConversation: vi.fn(), setFailed: (update: (items: any[]) => any[]) => { const before = store.read(key), next = update(before); for (const item of before) if (!next.includes(item)) store.forget(key, item.clientId); state.failed = next; },
    store: (key: string, value: string) => value ? storage.setItem(key, value) : storage.removeItem(key), setUploads: vi.fn(), setDraft: (value: string) => { state.text = value; }, setReply: vi.fn(), socialError: (e: Error) => e.message,
    refreshList: vi.fn(async () => {}), refreshConversation: vi.fn(async () => {}), followBottom: { current: false }, requestAnimationFrame: (fn: () => void) => fn(), feed: { current: null }, input: { current: null } };
  return { storage, store, key, state, context, handler: () => compile('social-ui.tsx', ['send'], context).send };
}
describe('生产私聊与群聊失败发送恢复', () => {
  it('请求未到达服务器就失败，刷新仍恢复正文和引用，人工重试原ID且不清新稿', async () => {
    const requests: any[] = [], f = socialContext(async (_url, body) => { requests.push(body); throw Error('offline before delivery'); });
    await f.handler()();
    const recovered = new PendingSendStore(always, f.storage).read(f.key);
    expect(recovered).toHaveLength(1); expect(recovered[0].text).toBe('离线正文'); expect(recovered[0].replyToId).toBe(f.context.reply.id);
    expect(requests).toHaveLength(1);
    const reloaded = socialContext(async (_url, body) => { requests.push(body); return {}; }, f.storage);
    reloaded.state.text = '新稿'; await reloaded.handler()(recovered[0]);
    expect(requests[1]).toEqual(requests[0]); expect(reloaded.state.text).toBe('新稿'); expect(new PendingSendStore(always, f.storage).read(f.key)).toEqual([]);
    expect(new PendingSendStore(always, f.storage).read(pendingSendKey('social', 'another-user', 'A'))).toEqual([]);
  });
  it('附件ID和文件提示随失败正文恢复，不需要重新上传', async () => {
    const f = socialContext(async () => { throw Error('offline'); });
    f.context.uploads = [{ state: 'ready', attachment: { id: 'attachment', name: '说明.pdf' } }];
    await f.handler()(); const recovered = new PendingSendStore(always, f.storage).read(f.key)[0];
    expect(recovered.attachmentIds).toEqual(['attachment']); expect(recovered.files[0].name).toBe('说明.pdf');
  });
  it('退出后迟到响应不改下一账号状态；成功后的刷新失败不重新标记发送失败', async () => {
    const deferred = gate(), f = socialContext(() => deferred.promise), pending = f.handler()();
    f.context.sessionEpoch.current++; f.state.text = '新账号草稿'; deferred.release({}); await pending;
    expect(f.state.text).toBe('新账号草稿'); expect(f.context.refreshList).not.toHaveBeenCalled();
    const confirmed = socialContext(async () => ({})); confirmed.context.refreshConversation = async () => { throw Error('refresh failed'); };
    await confirmed.handler()(); expect(confirmed.store.read(confirmed.key)).toEqual([]); expect(confirmed.state.error).toContain('消息已保存');
  });
});

describe('生产AI工作处理器与阅读位置', () => {
  it.each(['loadOlderConversation', 'locateEntry'])('%s的迟到页面数据不会进入另一个项目', async name => {
    const deferred = gate(), context: Record<string, any> = { projectId: 'A', conversationItems: [{ seq: 5 }], activeProjectId: { current: 'A' }, api: () => deferred.promise, setConversationItems: vi.fn(), setError: vi.fn() };
    const expression = source('collab.tsx', node => ts.isVariableDeclaration(node) && node.name.getText() === name).replace(new RegExp(`^${name}\\s*=\\s*`), '');
    const js = ts.transpileModule(`const run = ${expression};`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    const run = new Function(...Object.keys(context), `${js};return run;`)(...Object.values(context));
    const pending = run('entry-A'); context.activeProjectId.current = 'B'; deferred.release({ items: [{ id: 'old-A' }] }); await pending;
    expect(context.setConversationItems).not.toHaveBeenCalled(); expect(context.setError).not.toHaveBeenCalled();
  });
  it('AI工作失败后的新稿不替换原选择，刷新后明确重试原版本及请求编号', async () => {
    const storage = memory(), requests: any[] = [], state = { text: '原工作' };
    const context: Record<string, any> = { ...shared, conversationId: 'A', project: { id: 'project' }, userId: 'owner', selection: { connectionId: 'AI-A', model: 'model-A', effort: 'low' }, staleRevision: false,
      text: state.text, mode: 'review', skills: [], quotes: [], followDefault: true, revisionBase: { versionId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' }, latest: undefined, tests: true, workOutbox: { current: new PendingSendStore(always, storage) },
      mounted: { current: true }, current: { current: 'project:A' }, api: async (_url: string, body: any) => { requests.push(body); throw Error('response lost'); }, setText: (value: string) => { state.text = value; }, saveDraft: vi.fn(), setRevisionBase: vi.fn(), setQuotes: vi.fn(), updateWorkOutbox: vi.fn(), load: vi.fn(async () => {}), onConfirm: vi.fn(), setNotice: vi.fn() };
    let handlers = compile('work-chat.tsx', ['send', 'deliverWorkMessage'], context);
    await expect(handlers.send()).rejects.toThrow('response lost');
    context.text = '新稿'; state.text = context.text; context.selection = { connectionId: 'AI-B', model: 'model-B' };
    handlers = compile('work-chat.tsx', ['send', 'deliverWorkMessage'], context);
    await expect(handlers.send()).rejects.toThrow('先核对'); expect(requests).toHaveLength(1);
    context.workOutbox.current = new PendingSendStore(always, storage);
    const recovered = context.workOutbox.current.read(pendingSendKey('work', 'owner', 'project:A'))[0];
    context.api = async (url: string, body: any) => { if (url.endsWith('/requests')) return []; requests.push(body); return { requestId: 'request-A' }; };
    handlers = compile('work-chat.tsx', ['send', 'deliverWorkMessage'], context); await handlers.deliverWorkMessage(recovered);
    expect(requests[1]).toEqual(requests[0]); expect(requests[1].selection.model).toBe('model-A'); expect(requests[1].versionId).toBe('cccccccc-cccc-4ccc-8ccc-cccccccccccc'); expect(state.text).toBe('新稿');
  });
  it('同项目切到另一工作会话后，迟到成功不清新稿、不弹原请求确认', async () => {
    const deferred = gate(), storage = memory(), state = { text: 'A任务' }, scope = { current: 'project:A' };
    const context: Record<string, any> = { ...shared, conversationId: 'A', project: { id: 'project' }, userId: 'owner', selection: { connectionId: 'AI-A', model: 'model-A' }, staleRevision: false,
      text: state.text, mode: 'execute', skills: [], quotes: [], followDefault: true, revisionBase: undefined, latest: undefined, tests: false, workOutbox: { current: new PendingSendStore(always, storage) },
      mounted: { current: true }, current: scope, api: vi.fn(() => deferred.promise), setText: (value: string) => { state.text = value; }, saveDraft: vi.fn(), setRevisionBase: vi.fn(), setQuotes: vi.fn(), updateWorkOutbox: vi.fn(), load: vi.fn(async () => {}), onConfirm: vi.fn(), setNotice: vi.fn() };
    const handlers = compile('work-chat.tsx', ['send', 'deliverWorkMessage'], context), promise = handlers.send();
    const original = new PendingSendStore(always, storage).read(pendingSendKey('work', 'owner', 'project:A'))[0];
    expect(original.selection).toEqual(context.selection); scope.current = 'project:B'; state.text = 'B任务草稿'; deferred.release({ requestId: 'request-A' }); await promise;
    expect(state.text).toBe('B任务草稿'); expect(context.load).not.toHaveBeenCalled(); expect(context.onConfirm).not.toHaveBeenCalled();
  });
  it('目标项目消息加载后恢复一次阅读位置，新增消息不把读者拉到底部', () => {
    const effect = source('collab.tsx', node => ts.isCallExpression(node) && node.expression.getText() === 'useLayoutEffect' && !!node.arguments[0]?.getText().includes('restoredChatScope.current !== scope'));
    const node = { scrollTop: 0, scrollHeight: 2000, clientHeight: 500 }, stored = vi.fn(() => '120');
    const context: Record<string, any> = { tab: 'chat', centerMode: 'chat', projectId: 'A', conversationLoadedFor: '', messageList: { current: node }, user: { id: 'owner' }, restoredChatScope: { current: '' }, previousMessages: { current: { projectId: '', count: 0 } }, pinnedToBottom: { current: true }, conversationItems: [{ seq: 1 }], storage: { get: stored }, CHAT_SCROLL_PREFIX: 'relay-chat-scroll:', restoreChatScroll, setNewMessageCount: vi.fn() };
    const run = () => new Function('useLayoutEffect', ...Object.keys(context), ts.transpileModule(effect, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText)((fn: () => void) => fn(), ...Object.values(context));
    run(); expect(stored).not.toHaveBeenCalled(); context.conversationLoadedFor = 'A'; run(); expect(node.scrollTop).toBe(120); expect(stored).toHaveBeenCalledTimes(1);
    context.conversationItems.push({ seq: 2 }); run(); expect(node.scrollTop).toBe(120); expect(context.setNewMessageCount).toHaveBeenCalled();
    context.projectId = 'B'; context.conversationLoadedFor = 'B'; run(); context.projectId = 'A'; context.conversationLoadedFor = 'A'; run(); expect(node.scrollTop).toBe(120); expect(stored).toHaveBeenCalledTimes(3);
  });
});

it('待核对区初次显示不会触发请求或丢弃，长消息可展开且正文转义', () => {
  const retry = vi.fn(), discard = vi.fn();
  const html = renderToStaticMarkup(createElement(PendingChatSend, { text: '<script>原文</script>', busy: false, onRetry: retry, onDiscard: discard }));
  expect(html).toContain('待核对聊天消息'); expect(html).toContain('<details>'); expect(html).toContain('&lt;script&gt;'); expect(html).not.toContain('<script>'); expect(retry).not.toHaveBeenCalled(); expect(discard).not.toHaveBeenCalled();
});
