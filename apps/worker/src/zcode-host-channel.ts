import type { ZCodeRunHost } from './zcode-runtime.js';
import { ZCodeProviderNotReadyError } from './zcode-host-errors.js';

/** Bounds official Host RPC promises, which otherwise may remain pending after disconnect.
 * Authentication/socket construction remain server-owned; no URL or token is accepted from tasks.
 */
export function createZCodeHostChannel(remote: ZCodeRunHost, disconnect: () => void, timeoutMs = 30000) {
  const pending = new Set<(error: Error) => void>();
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    for (const reject of [...pending]) reject(Error('ZCode Host 通信中断；状态待核实'));
    try { disconnect(); } catch { /* The transport is already unusable. */ }
  }
  const call = (method: keyof ZCodeRunHost, params: any): Promise<any> => {
    if (closed) return Promise.reject(Error('ZCode Host 已关闭；不自动重连'));
    return new Promise((resolve, reject) => {
      let finished = false;
      const settle = (error?: Error, value?: unknown) => {
        if (finished) return;
        finished = true; clearTimeout(timer); pending.delete(fail);
        if (error) reject(error); else resolve(value);
      };
      const fail = (error: Error) => settle(error);
      const timer = setTimeout(close, timeoutMs);
      pending.add(fail);
      // Catch synchronous failures too; never expose upstream URLs/credential-bearing diagnostics.
      Promise.resolve().then(() => {
        if (closed) throw Error('closed');
        return remote[method](params);
      }).then(value => settle(undefined, value), error => settle(
        method === 'createSession' && error instanceof ZCodeProviderNotReadyError
          ? new ZCodeProviderNotReadyError() : Error('ZCode Host 请求失败；未自动重试')));
    });
  };
  const api: ZCodeRunHost = {
    createSession: p => call('createSession', p), setModel: p => call('setModel', p),
    setThoughtLevel: p => call('setThoughtLevel', p), readSession: p => call('readSession', p),
    sendPrompt: p => call('sendPrompt', p), disposeWorkspace: p => call('disposeWorkspace', p),
    readSessionEvents: p => call('readSessionEvents', p),
  };
  return { api, close, get closed() { return closed; } };
}
