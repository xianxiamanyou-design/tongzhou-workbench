import { fork, type ChildProcess } from 'node:child_process';
import { createZCodeHostChannel } from './zcode-host-channel.js';
import type { ZCodeRunHost } from './zcode-runtime.js';
import { ZCodeProviderNotReadyError, zcodeProviderRejection } from './zcode-host-errors.js';
import { UncertainRunError } from './connectors.js';

export const zcodeHostMethods = ['createSession', 'setModel', 'setThoughtLevel', 'readSession', 'sendPrompt', 'disposeWorkspace', 'readSessionEvents'] as const;
const limit = 2 * 1024 * 1024;

/** Local-only IPC. Official client's WebSocket global stays in a dedicated process. */
export function zcodeChildChannel(child: ChildProcess, closeTimeoutMs = 5000) {
  // Internal fixture seam only; no task, web, or environment selects this bound.
  if(!Number.isSafeInteger(closeTimeoutMs)||closeTimeoutMs<1||closeTimeoutMs>5000)throw Error('Invalid ZCode close bound');
  let serial = 0;
  let closed = false, exited = false, childClosed = false;
  let timer:ReturnType<typeof setTimeout>|undefined;
  let confirmExit!:()=>void, refuseExit!:(error:Error)=>void;
  const stopped=new Promise<void>((resolve,reject)=>{confirmExit=resolve;refuseExit=reject;});
  // Event-driven shutdown can occur before a caller reaches finally. Observe
  // its rejection without changing what a later awaited close will receive.
  void stopped.catch(()=>{});
  const pending = new Map<number, {method: string; resolve(value: any): void; reject(error: Error): void}>();
  const shutdown = () => {
    if (closed) return;
    closed = true;
    for (const p of pending.values()) p.reject(Error('ZCode 传输已关闭'));
    pending.clear();
    if(childClosed)return;
    timer=setTimeout(()=>refuseExit(new UncertainRunError('ZCode 传输子进程退出状态待核实；未重启或重试')),closeTimeoutMs);
    timer.unref();
    // Do not actively disconnect: fixed Node accounts the IPC resource close
    // through its natural EOF path. Manual disconnect can skip that accounting
    // and leave ChildProcess 'close' missing even after the process exits.
    // Only this fork's own handle is signalled, at most once. Never signal by
    // port/PID lookup or escalate to SIGKILL if the bounded wait is uncertain.
    try{if(!exited&&Number.isSafeInteger(child.pid)&&(child.pid??0)>0)child.kill('SIGTERM');}catch{/* No inferred exit. */}
  };
  child.on('error',shutdown).on('exit',()=>{exited=true;shutdown();}).on('disconnect',shutdown);
  child.once('close',()=>{childClosed=true;exited=true;clearTimeout(timer);shutdown();confirmExit();});
  child.on('message', (raw: any) => {
    if (closed) return;
    let size:number;try{size=Buffer.byteLength(JSON.stringify(raw));}catch{return shutdown();}
    if (!raw || size > limit ||
        !Number.isSafeInteger(raw.id) || typeof raw.ok !== 'boolean' ||
        Object.keys(raw).some(k => !['id','ok','value','rejection'].includes(k))) return shutdown();
    const p = pending.get(raw.id);
    if (!p) return shutdown(); // unsolicited/duplicate response never crosses runs
    if (Object.hasOwn(raw,'rejection') && (raw.ok || Object.hasOwn(raw,'value') ||
        raw.rejection !== zcodeProviderRejection || p.method !== 'createSession')) return shutdown();
    pending.delete(raw.id);
    raw.ok ? p.resolve(raw.value) : p.reject(raw.rejection === zcodeProviderRejection
      ? new ZCodeProviderNotReadyError() : Error('ZCode Host 请求失败'));
  });
  const api = Object.fromEntries(zcodeHostMethods.map(method => [method, (params: any) => new Promise((resolve,reject) => {
    if (closed || !child.connected) return reject(Error('ZCode 传输不可用'));
    const id = ++serial;
    const message = {id,method,params};
    if (Buffer.byteLength(JSON.stringify(message)) > limit) return reject(Error('ZCode 消息超过限制'));
    pending.set(id,{method,resolve,reject});
    try{child.send(message, error => {if(error)shutdown();});}catch{shutdown();}
  })])) as unknown as ZCodeRunHost;
  const channel=createZCodeHostChannel(api,shutdown);
  return {api:channel.api,close(){channel.close();return stopped;},get closed(){return closed||channel.closed;}};
}

/** bundle and cwd must come from verified local deployment, never HTTP input. */
export function openZCodeTransport(bundle: string, cwd: string) {
  const child = fork(bundle, [], {
    cwd, execArgv: [], stdio: ['ignore','ignore','ignore','ipc'],
    env: {PATH:'/usr/bin:/bin',LANG:'en_US.UTF-8',NODE_ENV:'production'},
  });
  return zcodeChildChannel(child);
}
