import { EventEmitter } from 'node:events';
import { describe,it,expect,vi } from 'vitest';
import { zcodeChildChannel } from '../apps/worker/src/zcode-transport.js';
import { ZCodeProviderNotReadyError, isZCodeProviderRejection, zcodeProviderRejection } from '../apps/worker/src/zcode-host-errors.js';
import { zcodeCheckFailure } from '../apps/worker/src/zcode-driver.js';
import { UncertainRunError } from '../apps/worker/src/connectors.js';
import {fork} from 'node:child_process';
import {mkdir,mkdtemp,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';

function fixture(autoExit=true,timeoutMs=5000) {
  const child = Object.assign(new EventEmitter(), {pid:900001,connected:true,send:vi.fn(),disconnect:vi.fn(),kill:vi.fn()});
  child.disconnect.mockImplementation(()=>{child.connected=false;});
  child.kill.mockImplementation(()=>{if(autoExit)queueMicrotask(()=>{child.emit('exit',0,null);child.emit('close',0,null);});return true;});
  const channel = zcodeChildChannel(child as any,timeoutMs);
  return {child,channel};
}
describe('ZCode private process transport',()=>{
  it('correlates replies and does not expose upstream diagnostics',async()=>{
    const {child,channel}=fixture();
    const p=channel.api.readSession({sessionId:'one'});
    await Promise.resolve();
    const message=child.send.mock.calls[0][0];
    expect(message.method).toBe('readSession');
    child.emit('message',{id:message.id,ok:true,value:{session:'one'}});
    expect(await p).toEqual({session:'one'});
    channel.close(); expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  });
  it('disconnect rejects outstanding requests, without reconnect or retry',async()=>{
    const {child,channel}=fixture();
    const p=channel.api.sendPrompt({content:'hello'});
    const failure=expect(p).rejects.toThrow();
    await Promise.resolve(); child.emit('disconnect'); await failure;
    await expect(channel.api.readSession({})).rejects.toThrow();
    expect(child.send).toHaveBeenCalledTimes(1); channel.close();
  });
  it('rejects unsolicited, duplicate and oversized messages',async()=>{
    for(const value of [{id:9,ok:true,value:{}},{id:1,ok:true,value:'x'.repeat(2097152)}]) {
      const {child,channel}=fixture();
      child.emit('message',value);
      expect(child.kill).toHaveBeenCalled(); channel.close();
    }
  });
  it('does not send oversized request bodies',async()=>{
    const {child,channel}=fixture();
    await expect(channel.api.sendPrompt({content:'x'.repeat(2097152)})).rejects.toThrow();
    expect(child.send).not.toHaveBeenCalled(); channel.close();
  });
  it('passes only the exact pre-session provider rejection, without upstream details or retry',async()=>{
    const upstream=Object.assign(new Error('private diagnostic with account and path'),{
      code:'ZCODE_AGENT_PROVIDER_NOT_READY',data:{reason:'provider_not_ready',workspacePath:'/private',token:'not-forwarded'},
    });
    expect(isZCodeProviderRejection('createSession',upstream)).toBe(true);
    const {child,channel}=fixture(),pending=channel.api.createSession({workspacePath:'/empty'});
    const failure=expect(pending).rejects.toBeInstanceOf(ZCodeProviderNotReadyError);
    await Promise.resolve();const request=child.send.mock.calls[0][0];
    const response={id:request.id,ok:false,rejection:zcodeProviderRejection};
    expect(JSON.stringify(response)).not.toContain('private');expect(JSON.stringify(response)).not.toContain('token');
    child.emit('message',response);await failure;
    const error=await pending.catch(e=>e);
    expect(zcodeCheckFailure(false,error)).toBe(error);
    expect(error.message).toContain('登录、订阅或模型配置');
    expect(error.message).not.toContain('private');expect(child.send).toHaveBeenCalledTimes(1);
    expect(child.kill).not.toHaveBeenCalled();channel.close();
  });
  it('keeps generic rejection and transport loss uncertain before session creation',async()=>{
    for(const transportLost of [false,true]){
      const {child,channel}=fixture(),pending=channel.api.createSession({});
      const failure=expect(pending).rejects.toThrow();await Promise.resolve();
      if(transportLost)child.emit('disconnect');
      else child.emit('message',{id:child.send.mock.calls[0][0].id,ok:false});
      await failure;const error=await pending.catch(e=>e);
      expect(zcodeCheckFailure(false,error)).toBeInstanceOf(UncertainRunError);
      expect(zcodeCheckFailure(true,error)).toBe(error);
      expect(child.send).toHaveBeenCalledTimes(1);channel.close();
    }
  });
  it('refuses a rejection attached to success, prompt execution, unknown code or value',async()=>{
    for(const change of ['success','prompt','unknown','value']){
      const {child,channel}=fixture();const pending=change==='prompt'?channel.api.sendPrompt({content:'example'}):channel.api.createSession({});
      const failure=expect(pending).rejects.toThrow();await Promise.resolve();
      child.emit('message',{id:child.send.mock.calls[0][0].id,ok:change==='success',
        rejection:change==='unknown'?'other-error':zcodeProviderRejection,...(change==='value'?{value:{}}:{})});
      await failure;expect(child.kill).toHaveBeenCalledWith('SIGTERM');
      expect(zcodeCheckFailure(false,await pending.catch(e=>e))).toBeInstanceOf(UncertainRunError);channel.close();
    }
  });
  it('does not classify messages, unstructured objects or execution failures as provider rejection',()=>{
    const error=Object.assign(new Error('same wording'),{code:'ZCODE_AGENT_PROVIDER_NOT_READY',data:{reason:'provider_not_ready'}});
    expect(isZCodeProviderRejection('sendPrompt',error)).toBe(false);
    expect(isZCodeProviderRejection('createSession',new Error('当前没有可用的模型供应商和模型，请先登录或配置 API Key。'))).toBe(false);
    expect(isZCodeProviderRejection('createSession',{code:error.code,data:error.data})).toBe(false);
    expect(isZCodeProviderRejection('createSession',Object.assign(new Error(),{code:error.code,data:{reason:'other'}}))).toBe(false);
    expect(isZCodeProviderRejection('createSession',new Error('WebSocket closed'))).toBe(false);
  });
  it('requires this exact child close after exit and returns the same shutdown promise without another signal',async()=>{
    const {child,channel}=fixture(false),closing=channel.close();let settled=false;void closing.then(()=>{settled=true;});
    expect(channel.closed).toBe(true);expect(child.kill).toHaveBeenCalledOnce();expect(child.disconnect).not.toHaveBeenCalled();expect(channel.close()).toBe(closing);
    child.emit('exit',0,null);await Promise.resolve();expect(settled).toBe(false);
    child.emit('close',0,null);await closing;expect(settled).toBe(true);expect(child.kill).toHaveBeenCalledOnce();
    await expect(channel.api.createSession({})).rejects.toThrow('不自动重连');
  });
  it('keeps a bounded missing close unknown even after a late close; it never retries or escalates',async()=>{
    vi.useFakeTimers();
    try{
      const {child,channel}=fixture(false,10),closing=channel.close(),failure=expect(closing).rejects.toBeInstanceOf(UncertainRunError);
      await vi.advanceTimersByTimeAsync(10);await failure;expect(child.kill.mock.calls).toEqual([['SIGTERM']]);
      child.emit('exit',0,null);child.emit('close',0,null);
      expect(channel.close()).toBe(closing);await expect(channel.close()).rejects.toThrow('待核实');
      expect(child.kill).toHaveBeenCalledOnce();expect(child.send).not.toHaveBeenCalled();
    }finally{vi.useRealTimers();}
  });
  it('waits for an actual synthetic IPC child to close, without starting a Host or network',async()=>{
    const base=resolve('.local/validation-c47-20261015/zcode-transport');await mkdir(base,{recursive:true,mode:0o700});
    const root=await mkdtemp(join(base,'synthetic-')),entry=join(root,'client.mjs');
    await writeFile(entry,`process.on('SIGTERM',()=>process.exit(0));process.on('disconnect',()=>process.exit(0));process.on('message',()=>{});console.log('ready');`,{mode:0o600});
    const child=fork(entry,[],{cwd:root,execArgv:[],stdio:['ignore','pipe','ignore','ipc'],env:{PATH:'/usr/bin:/bin'}});
    let closeObserved=false,exitObserved=false;child.once('close',()=>{closeObserved=true;});child.once('exit',()=>{exitObserved=true;});
    // Production also attaches the transport immediately after fork. Readiness
    // belongs to this fixture's drained stdout, not the Host RPC protocol.
    const kill=vi.spyOn(child,'kill'),channel=zcodeChildChannel(child);
    const ready=new Promise<void>((yes,no)=>{const timer=setTimeout(()=>no(Error('Synthetic IPC startup unverified; no retry')),5000);child.stdout!.on('data',bytes=>{if(String(bytes).trim()==='ready'){clearTimeout(timer);yes();}});child.once('error',no);});
    await writeFile(join(root,'intent.safe.json'),JSON.stringify({syntheticPid:child.pid,listenersAttached:true,hostStarted:false,modelCalls:0,networkStarted:false}),{mode:0o600});
    try{
      await ready;const closing=channel.close();await closing;expect(closeObserved).toBe(true);
      expect(child.exitCode).toBe(0);expect(child.signalCode).toBeNull();expect(kill.mock.calls).toEqual([['SIGTERM']]);expect(channel.close()).toBe(closing);
    }finally{
      await writeFile(join(root,'result.safe.json'),JSON.stringify({syntheticPid:child.pid,exitCode:child.exitCode,signal:child.signalCode,closeObserved,exitObserved,hostStarted:false,modelCalls:0,networkStarted:false}),{mode:0o600});
    }
  });
});
