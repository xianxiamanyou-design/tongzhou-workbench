import { expect, it, vi } from 'vitest';
import { ZCodeRuntime } from '../apps/worker/src/zcode-runtime.js';
function fixture() {
  let inputId = '';
  const current = { providerId: 'p', modelId: 'm' };
  const snapshot = { session: { sessionId: 's' }, settings: { model: { current, available: [{ ref: current }] } } };
  const host = { createSession: vi.fn(async () => snapshot), readSession: vi.fn(async () => snapshot),
    setModel: vi.fn(async () => snapshot), setThoughtLevel: vi.fn(async () => snapshot),
    sendPrompt: vi.fn(async (p: any) => { inputId = p.inputId; return { accepted: true, sessionId: 's' }; }),
    disposeWorkspace: vi.fn(async () => {}), readSessionEvents: vi.fn(async () => [
      { eventId: '1', seq: 1, sessionId: 's', turnId: 't', type: 'turn.started', payload: { inputId } },
      { eventId: '2', seq: 2, sessionId: 's', turnId: 't', type: 'turn.completed', payload: { inputId, resultType: 'success', response: 'done' } },
    ]) };
  const ctx = { cwd: '/not-passed-to-host', model: 'm', input: 'synthetic', role: 'develop' as const,
    taskKind: 'discussion' as const, tool: vi.fn(), session: vi.fn(), event: vi.fn() };
  return { host, ctx };
}
it('uses independent workspace and reports only matching terminal results', async () => {
  const { host, ctx } = fixture();
  const runtime = new ZCodeRuntime(host, '/empty', 'p', 1, 100);
  expect(await runtime.start(ctx)).toEqual({ output: 'done', stopped: false });
  expect(host.createSession.mock.calls[0]).toBeDefined();
  expect(host.sendPrompt).toHaveBeenCalledOnce();
  expect(host.disposeWorkspace).toHaveBeenCalledOnce();
  expect(ctx.tool).not.toHaveBeenCalled();
  await expect(runtime.start(ctx)).rejects.toThrow();
});
it('ACK without terminal times out as unknown, without retry', async () => {
  const { host, ctx } = fixture(); host.readSessionEvents.mockResolvedValue([]);
  await expect(new ZCodeRuntime(host, '/empty', 'p', 1, 5).start(ctx)).rejects.toThrow('终态');
  expect(host.sendPrompt).toHaveBeenCalledOnce();
  expect(host.disposeWorkspace).toHaveBeenCalledOnce();
  expect(ctx.event).toHaveBeenCalledWith('effective_model','m');
  expect(ctx.event.mock.calls.some(([kind])=>kind==='text')).toBe(false);
  expect(ctx.session.mock.calls.every(args=>args[2]===undefined)).toBe(true);
});
it.each(['accepted','rejected','cancelled'] as const)('ZCode %s platform session ACK gates sendPrompt and cannot restart the instance',async outcome=>{
  const {host,ctx}=fixture(),runtime=new ZCodeRuntime(host,'/empty','p',1,100);
  let entered!:()=>void,release!:()=>void,reject!:(error:Error)=>void;
  const began=new Promise<void>(resolve=>entered=resolve),gate=new Promise<void>((yes,no)=>{release=yes;reject=no;});
  const cause=Error('synthetic platform persistence refused');let reports=0;
  ctx.session.mockImplementation(async()=>{if(++reports===1){entered();await gate;}});
  const running=runtime.start(ctx).catch(error=>error);
  try{
    await began;expect(host.sendPrompt).not.toHaveBeenCalled();
    if(outcome==='rejected')reject(cause);
    else {if(outcome==='cancelled')await runtime.cancel();release();}
    const result=await running;
    if(outcome==='accepted'){expect(result).toEqual({output:'done',stopped:false});expect(host.sendPrompt).toHaveBeenCalledOnce();}
    else {if(outcome==='rejected')expect(result).toBe(cause);else expect(result).toEqual({output:'',stopped:true});expect(host.sendPrompt).not.toHaveBeenCalled();}
    await expect(runtime.start(ctx)).rejects.toThrow('重复启动');
    expect(host.sendPrompt).toHaveBeenCalledTimes(outcome==='accepted'?1:0);
  }finally{release();await running;runtime.close();}
});
