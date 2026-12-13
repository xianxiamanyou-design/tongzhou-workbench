import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';

// Execute the actual exported helper without mounting main.tsx or replacing its implementation.
const main = ts.createSourceFile('main.tsx', readFileSync(new URL('../apps/web/src/main.tsx', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const declaration = main.statements.find((node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === 'api');
if (!declaration) throw Error('API helper missing');
const executable = ts.transpileModule(declaration.getText(main), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
function fixture(reply = { ok: true, json: async () => ({ value: 'result' }) }) {
  const fetch = vi.fn(async () => reply), exports: { api?: (path: string, body?: unknown, signal?: AbortSignal) => Promise<any> } = {};
  runInNewContext(executable, { exports, fetch, csrf: 'compatibility-fixture-csrf' });
  return { api: exports.api!, fetch };
}
describe('浏览器API可选取消信号兼容', () => {
  it('省略和显式undefined正文均保持GET、无正文和无CSRF，提醒可传原AbortSignal', async () => {
    const f = fixture(), abort = new AbortController();
    expect(await f.api('/example')).toEqual({ value: 'result' });
    await f.api('/example', undefined); await f.api('/example', undefined, abort.signal);
    for (const [, options] of f.fetch.mock.calls as unknown as [string, RequestInit][]) {
      expect(options.method).toBe('GET'); expect(options.headers).toEqual({}); expect(options.body).toBeUndefined();
    }
    expect((f.fetch.mock.calls[2] as unknown as [string, RequestInit])[0]).toBe('/api/example');
    expect((f.fetch.mock.calls[2] as unknown as [string, RequestInit])[1].signal).toBe(abort.signal);
  });
  it('旧POST保留JSON、CSRF及null正文，原服务错误文字和回退文字保持一致', async () => {
    const f = fixture(); await f.api('/example', { muted: true }); await f.api('/example', null);
    const calls = f.fetch.mock.calls as unknown as [string, RequestInit][];
    expect(calls[0][1]).toMatchObject({ method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Relay-CSRF': 'compatibility-fixture-csrf' }, body: '{"muted":true}' });
    expect(calls[1][1].body).toBe('null');
    await expect(fixture({ ok: false, json: async () => ({ error: '原服务错误说明' }) } as any).api('/example')).rejects.toThrow('原服务错误说明');
    await expect(fixture({ ok: false, json: async () => ({}) } as any).api('/example')).rejects.toThrow('请求失败');
  });
});
