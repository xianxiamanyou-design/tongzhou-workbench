import { PassThrough, Writable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import type { DeepSeekControlledHostFactory, DeepSeekRuntimeBinding } from '../../apps/worker/src/deepseek-acp-runtime.js';
import { callToolBridge } from '../../apps/worker/src/tool-bridge.js';

/** In-process wire/guard fixture. Never starts vendor code, accesses an account,
 * or sends a model request. Used to exercise the real ACP and Engine contracts. */
export function syntheticDeepSeekHost(binding: DeepSeekRuntimeBinding) {
  const state = { prompts: 0, sessions: 0, closes: 0, role: 'develop',
    mode: 'ok', beforeSession: undefined as (() => void | Promise<void>) | undefined };
  const connect: DeepSeekControlledHostFactory = async options => {
    const input = new PassThrough(), sessionId = randomUUID();
    const guard: any = { ready: true, reason: 'ready', toolCount: 1, candidate: true,
      taskVerified: false, modelAuthentication: 'unknown', observedTurn: null };
    const send = (data: unknown) => input.write(JSON.stringify({jsonrpc:'2.0',...data as any})+'\n');
    const handle = async (m: any) => {
      if(m.method === 'initialize') send({id:m.id,result:{protocolVersion:1,agentInfo:{name:'deepseek-harness-acp',version:'0.0.1'}}});
      if(m.method === 'session/new') {
        state.sessions++; await state.beforeSession?.();
        guard.sessionId=sessionId;send({id:m.id,result:{sessionId}});
      }
      if(m.method === 'session/prompt') {
        state.prompts++;
        if(state.mode === 'disconnect') { input.end(); return; }
        let calls=0;
        if(state.mode === 'tool-error') await callToolBridge(options.bridge.path,options.bridge.token,{action:'write',path:'../escape.txt',content:'blocked'});
        else if(state.role === 'review') {await callToolBridge(options.bridge.path,options.bridge.token,{action:'read',path:'document.md'});calls++;}
        else if(state.role !== 'no-tool') {
          await callToolBridge(options.bridge.path,options.bridge.token,{action:'write',path:'document.md',
            content:'同舟候选运行时文稿验收\n版本冻结验证'+(state.role==='revise'?'\n候选修订验证完成':'')});calls++;
        }
        Object.assign(guard,{ready:false,reason:'turn-ended',toolCount:0,
          observedTurn:{number:0,terminal:'completed',toolCalls:calls,toolErrors:0}});
        send({method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'合成协议结果；零真实模型'}}}});
        send({id:m.id,result:{stopReason:'end_turn'}});
      }
    };
    const output=new Writable({write(bytes,_enc,done){done();void handle(JSON.parse(bytes.toString())).catch(error=>input.destroy(error));}});
    return {input,output,inspect:async()=>structuredClone({identity:{...binding,cwd:options.cwd,version:'0.2.1-rc.2'},state:guard}),
      close:async()=>{state.closes++;input.end();output.end();if(state.mode==='close-failure')throw Error('Synthetic host shutdown not confirmed');}};
  };
  return {state,connect};
}
