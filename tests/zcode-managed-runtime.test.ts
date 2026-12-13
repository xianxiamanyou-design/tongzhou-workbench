import { expect, it, vi } from 'vitest';
import { ZCodeManagedRuntime } from '../apps/worker/src/zcode-managed-runtime.js';
import { UncertainRunError } from '../apps/worker/src/connectors.js';
import {lstat,rmdir} from 'node:fs/promises';
const context = () => ({cwd:'/private/project-not-for-agent',model:'m',input:'synthetic',role:'develop' as const,taskKind:'discussion' as const,tool:vi.fn(),event:vi.fn(),session:vi.fn()});
function fixture() {
  let inputId='';
  const snapshot={session:{sessionId:'s'},settings:{model:{current:{providerId:'p',modelId:'m'},available:[{ref:{providerId:'p',modelId:'m'}}]}}};
  const api={createSession:vi.fn(async (_p:any)=>snapshot),setModel:vi.fn(async()=>{}),setThoughtLevel:vi.fn(async()=>{}),readSession:vi.fn(async()=>snapshot),
    sendPrompt:vi.fn(async(p:any)=>{inputId=p.inputId;return {accepted:true,sessionId:'s'};}),disposeWorkspace:vi.fn(async()=>{}),
    readSessionEvents:vi.fn(async()=>[
      {eventId:'1',seq:1,sessionId:'s',turnId:'t',type:'turn.started',payload:{inputId}},
      {eventId:'2',seq:2,sessionId:'s',turnId:'t',type:'turn.completed',payload:{inputId,resultType:'success',response:'ok'}},
    ])};
  const close=vi.fn();const connect=vi.fn(async()=>({api,close}));
  return {api,close,connect};
}
it('uses isolated control workspace, closes transport, refuses duplicate start',async()=>{
  const f=fixture(), ctx=context(), r=new ZCodeManagedRuntime(f.connect,'p');
  expect(await r.start(ctx)).toEqual({output:'ok',stopped:false});
  expect(f.api.createSession.mock.calls[0][0].workspacePath).not.toBe(ctx.cwd);
  expect(f.close).toHaveBeenCalledOnce();expect(f.api.disposeWorkspace).toHaveBeenCalledOnce();
  await expect(r.start(ctx)).rejects.toThrow('重复');
});
it('unsupported modes and pre-cancel never connect',async()=>{
  for(const change of [{resume:{sessionId:'s'}},{role:'plan' as const},{browserTool:vi.fn()}]){
    const f=fixture();await expect(new ZCodeManagedRuntime(f.connect,'p').start({...context(),...change})).rejects.toThrow('尚未验证');expect(f.connect).not.toHaveBeenCalled();
  }
  const f=fixture(), r=new ZCodeManagedRuntime(f.connect,'p');await r.cancel();expect((await r.start(context())).stopped).toBe(true);expect(f.connect).not.toHaveBeenCalled();
});
it('cancellation during connection does not start a session',async()=>{
  const f=fixture();let release!:(v:any)=>void;
  const connected=new Promise<any>(resolve=>{release=resolve;});
  const connect=vi.fn(()=>connected),r=new ZCodeManagedRuntime(connect,'p');const result=r.start(context());
  await vi.waitFor(()=>expect(connect).toHaveBeenCalledOnce());await r.cancel();release({api:f.api,close:f.close});
  expect((await result).stopped).toBe(true);expect(f.api.createSession).not.toHaveBeenCalled();expect(f.close).toHaveBeenCalledOnce();
});
it('unknown preparation remains unknown and closes the transport',async()=>{
  const f=fixture();f.api.createSession.mockRejectedValue(Error('lost'));
  await expect(new ZCodeManagedRuntime(f.connect,'p').start(context())).rejects.toBeInstanceOf(UncertainRunError);
  expect(f.close).toHaveBeenCalledOnce();expect(f.api.sendPrompt).not.toHaveBeenCalled();
});
it('does not resolve a terminal result or remove its workspace until transport closure is confirmed',async()=>{
  const f=fixture();let release!:()=>void;const closed=new Promise<void>(yes=>release=yes);
  f.close.mockImplementation(()=>closed);const runtime=new ZCodeManagedRuntime(f.connect,'p');let settled=false;
  const running=runtime.start(context()).then(value=>{settled=true;return value;});
  await vi.waitFor(()=>expect(f.close).toHaveBeenCalledOnce());const workspace=f.api.createSession.mock.calls[0][0].workspacePath;
  expect(settled).toBe(false);expect((await lstat(workspace)).isDirectory()).toBe(true);
  release();expect(await running).toEqual({output:'ok',stopped:false});await expect(lstat(workspace)).rejects.toMatchObject({code:'ENOENT'});
  runtime.close();await Promise.resolve();expect(f.close).toHaveBeenCalledOnce();
});
it('an unconfirmed transport exit makes the run unknown, preserves the empty workspace, and cannot be retried',async()=>{
  const f=fixture();f.close.mockImplementation(()=>Promise.reject(Error('synthetic close lost')));const runtime=new ZCodeManagedRuntime(f.connect,'p');
  await expect(runtime.start(context())).rejects.toBeInstanceOf(UncertainRunError);
  const workspace=f.api.createSession.mock.calls[0][0].workspacePath;expect((await lstat(workspace)).isDirectory()).toBe(true);
  await expect(runtime.start(context())).rejects.toThrow('重复启动');runtime.close();await Promise.resolve();
  expect(f.connect).toHaveBeenCalledOnce();expect(f.api.sendPrompt).toHaveBeenCalledOnce();expect(f.close).toHaveBeenCalledOnce();
  // The fixture owns this empty directory. Product cleanup deliberately kept it.
  await rmdir(workspace);
});
