import {describe,expect,it} from 'vitest';
import {pathToFileURL} from 'node:url';
import {TOOL_SCHEMA} from '../packages/contracts/src/index.js';
import {deepSeekControlledAcpProfile,assertDeepSeekControlledAcpEntries,deepSeekControlledGuardPluginSource,deepSeekPublicAcpText,DEEPSEEK_SAFE_FAILURE_CODES} from '../apps/worker/src/deepseek-acp-profile.js';

const options = {
  persistenceRoot:'/private/同舟 数据/会话',workingDirectory:'/private/同舟 数据/副本',
  guardPluginPath:'/private/同舟 数据/guard.mjs',transportPluginPath:'/private/同舟 数据/transport.mjs',
  providerPluginPath:'/private/同舟 数据/provider.mjs',provider:'synthetic',model:'exact-model',
  mcpCommand:'/fixed/node',mcpArgs:['--import','/fixed/loader.mjs','/fixed/apps/worker/src/mcp-stdio.ts'],
  mcpEnv:{RELAY_BRIDGE_SOCKET:'/tmp/relay-mcp-Test/bridge.sock',RELAY_BRIDGE_TOKEN:'a'.repeat(64),TSX_TSCONFIG_PATH:'/fixed/tsconfig.json'},
};

async function fixture() {
  const plugin=await import(/* @vite-ignore */ 'data:text/javascript;base64,'+Buffer.from(deepSeekControlledGuardPluginSource()).toString('base64'));
  const events=new Map<string,Function[]>(),guards:Function[]=[],effects:Function[]=[],services=new Map<string,any>();
  let connected=true,disconnect:Function|undefined;
  const definitions=new Map<string,any>([['mcp__tongzhou__workbench_tool',{name:'mcp__tongzhou__workbench_tool',parameters:TOOL_SCHEMA,execute:()=>{},output:{}}]]);
  const schemas=()=>[...definitions.values()].map(({name,parameters})=>({name,parameters}));
  const agents:any[]=[];
  services.set('tools',{schemas,get:(name:string)=>definitions.get(name),wireSchemas:()=>({schemas:schemas(),knownNames:[...definitions.keys()]}),guard:(fn:Function)=>{guards.push(fn);return ()=>guards.splice(guards.indexOf(fn),1);}});
  services.set('agents',{list:()=>agents});
  services.set('tongzhouControlledTransport',{isConnected:()=>connected,onDisconnect:(fn:Function)=>{disconnect=fn;return ()=>{disconnect=undefined;};}});
  const ctx={get:(n:string)=>services.get(n),provide:(n:string,v:unknown)=>services.set(n,v),
    on:(name:string,fn:Function)=>{const list=events.get(name)??[];list.push(fn);events.set(name,list);return ()=>list.splice(list.indexOf(fn),1);},
    effect:(fn:Function)=>effects.push(fn()),
  };
  await plugin.apply(ctx,{workingDirectory:options.workingDirectory,provider:options.provider,model:options.model});
  const guard=services.get('tongzhouControlledAcp');
  const emit=async(name:string,...args:any[])=>{for(const fn of [...events.get(name)??[]])await fn(...args);};
  const admit=async(overrides:any={})=>{const agent={session:{header:{cwd:options.workingDirectory}},...overrides};agents.push(agent);await emit('agent/created',{agent,source:'startup'});return agent;};
  return {ctx,services,guard,guards,definitions,agents,emit,admit,dispose:()=>effects.forEach(fn=>fn()),disconnect:()=>{connected=false;disconnect?.();}};
}

describe('DSH exact controlled profile candidate',()=>{
  it('does not include default bundles, account discovery, shell, or retry plugins',()=>{
    const p=deepSeekControlledAcpProfile(options);
    expect(p.manifest.dsh.profile.bundles).toEqual([]);
    expect(p.entries.some(e=>/dsh-base|dsh-fs|dsh-bash|retry|credential|dsh-acp-app/.test(e.name))).toBe(false);
    expect(p.entries.find(e=>e.id==='acp')).toMatchObject({config:{provider:'synthetic',model:'exact-model'}});
    expect(p.entries.find(e=>e.id==='tongzhou-controlled-guard')?.name).toBe(pathToFileURL(options.guardPluginPath).href);
    const wrong=p.entries.map(e=>e.id==='tongzhou-controlled-guard'?{...e,name:e.name+'?override=true'}:e);
    expect(()=>assertDeepSeekControlledAcpEntries(wrong,options)).toThrow();
    expect(assertDeepSeekControlledAcpEntries(p.entries,options)).toMatch(/^[a-f0-9]{64}$/);
    expect(()=>assertDeepSeekControlledAcpEntries([...p.entries,{id:'extra',disabled:true}],options)).toThrow();
  });
  it.each(['workingDirectory','persistenceRoot','guardPluginPath','transportPluginPath','providerPluginPath','mcpCommand'])('rejects unowned/relative %s',key=>{
    expect(()=>deepSeekControlledAcpProfile({...options,[key]:'../private'})).toThrow();
  });
  it('rejects overlapping persistence, arbitrary command entry and extra credential env',()=>{
    expect(()=>deepSeekControlledAcpProfile({...options,persistenceRoot:options.workingDirectory+'/sessions'})).toThrow();
    expect(()=>deepSeekControlledAcpProfile({...options,mcpArgs:['-e','arbitrary']})).toThrow();
    expect(()=>deepSeekControlledAcpProfile({...options,mcpEnv:{...options.mcpEnv,API_KEY:'do-not-read'} as any})).toThrow();
    expect(()=>deepSeekControlledAcpProfile({...options,model:''})).toThrow();
  });
  it('admits one fresh agent and only the exact direct tool',async()=>{
    const f=await fixture(),a=await f.admit();
    expect(f.guard.snapshot()).toMatchObject({ready:true,taskVerified:false,modelAuthentication:'unknown'});
    expect(f.guards[0]({name:'mcp__tongzhou__workbench_tool',agent:a})).toBeUndefined();
    expect(f.guards[0]({name:'shell',agent:a})).toBeTypeOf('string');
    expect(f.guards[0]({name:'mcp__tongzhou__workbench_tool',agent:a,parent:{}})).toBeTypeOf('string');
    f.dispose();expect(f.guard.snapshot().ready).toBe(false);
  });
  it('locks after an actual transport disconnect even if tool definitions remain',async()=>{
    const f=await fixture();await f.admit();f.disconnect();
    expect(f.guard.snapshot()).toMatchObject({ready:false,reason:'transport-disconnected'});
    expect(()=>f.guard.assertReady()).toThrow();expect(f.definitions.size).toBe(1);
  });
  it('rejects a second agent or a changed cwd without replacing the first identity',async()=>{
    const f=await fixture();await f.admit();await expect(f.admit()).rejects.toThrow();
    const g=await fixture();await expect(g.admit({session:{header:{cwd:'/another'}}})).rejects.toThrow();
  });
  it('detects overwritten executors even when names and schemas stay identical',async()=>{
    const f=await fixture();const a=await f.admit();
    f.definitions.get('mcp__tongzhou__workbench_tool').execute=()=>{};
    expect(f.guards[0]({name:'mcp__tongzhou__workbench_tool',agent:a})).toBeTypeOf('string');
    expect(f.guard.snapshot().reason).toBe('tool-catalog-changed');
  });
  it('stops after dynamic catalog changes and does not grant new tool access',async()=>{
    const f=await fixture();await f.admit();await f.emit('tools/change');
    expect(f.guard.snapshot()).toMatchObject({ready:false,reason:'tool-catalog-changed'});
  });
  it('prevents changed model routes and calls after tool failure',async()=>{
    const f=await fixture();await f.admit();
    await f.emit('agent/request',{},async()=>({provider:options.provider,model:options.model}));
    await expect(f.emit('agent/request',{},async()=>({provider:'another',model:options.model}))).rejects.toThrow();
    const g=await fixture();await g.admit();await g.emit('tools/post-execute',{}, {isError:true},async()=>{});
    await expect(g.emit('agent/request',{},async()=>({provider:options.provider,model:options.model}))).rejects.toThrow();
  });
  it.each(['completed','aborted','blocked','error'])('preserves official %s evidence without declaring a verified task',async kind=>{
    const f=await fixture(),a=await f.admit();
    await f.emit('session/event',a.session,{seq:1,type:'turn/start',data:{turn:1}});
    await f.emit('session/event',a.session,{seq:2,type:'tool/call',data:{turn:1}});
    await f.emit('session/event',a.session,{seq:3,type:'tool/result',data:{turn:1,message:{isError:kind!=='completed'}}});
    await f.emit('session/event',a.session,{seq:4,type:'turn/end',data:{turn:1,reason:{kind}}});
    expect(f.guard.snapshot()).toMatchObject({ready:false,taskVerified:false,observedTurn:{number:1,terminal:kind,toolCalls:1,toolErrors:kind==='completed'?0:1}});
    expect(()=>f.guard.assertReady()).toThrow();
  });
  it('ignores foreign session evidence and rejects out-of-order local events',async()=>{
    const f=await fixture(),a=await f.admit();
    await f.emit('session/event',{}, {seq:1,type:'turn/end',data:{turn:1,reason:{kind:'completed'}}});
    expect(f.guard.snapshot().observedTurn).toBeNull();
    await f.emit('session/event',a.session,{seq:2,type:'turn/start',data:{turn:1}});
    await f.emit('session/event',a.session,{seq:1,type:'turn/end',data:{turn:1,reason:{kind:'completed'}}});
    expect(f.guard.snapshot()).toMatchObject({ready:false,reason:'session-event-order-invalid',observedTurn:{terminal:null}});
  });
  it.each(DEEPSEEK_SAFE_FAILURE_CODES)('exposes only allowlisted %s from the exact failed turn',async code=>{
    const f=await fixture(),a=await f.admit();
    await f.emit('session/event',a.session,{seq:1,type:'turn/start',data:{turn:2}});
    await f.emit('session/event',a.session,{seq:2,type:'turn/end',data:{turn:2,reason:{kind:'error',error:{code,message:'vendor-private-message',cause:{token:'private'}}}}});
    expect(f.guard.snapshot().observedTurn).toEqual({number:2,terminal:'error',toolCalls:0,toolErrors:0,failureCode:code});
    expect(JSON.stringify(f.guard.snapshot())).not.toMatch(/vendor-private|token|cause/);
  });
  it.each(['unknown-code','completed','foreign','old-turn'])('does not attribute %s diagnostics to this failure',async mode=>{
    const f=await fixture(),a=await f.admit();
    await f.emit('session/event',a.session,{seq:1,type:'turn/start',data:{turn:2}});
    await f.emit('session/event',mode==='foreign'?{}:a.session,{seq:2,type:'turn/end',data:{turn:mode==='old-turn'?1:2,
      reason:{kind:mode==='completed'?'completed':'error',error:{code:mode==='unknown-code'?'vendor-private-code':'ACCOUNT_TOKEN_INVALID',message:'private'}}}});
    expect(f.guard.snapshot().observedTurn.failureCode).toBeUndefined();
    expect(JSON.stringify(f.guard.snapshot())).not.toContain('private');
  });
  it('only exposes public text from the exact session',()=>{
    const update={sessionId:'same',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'可见'}}};
    expect(deepSeekPublicAcpText(update,'same')).toBe('可见');
    expect(deepSeekPublicAcpText(update,'other')).toBeUndefined();
    expect(deepSeekPublicAcpText({...update,update:{...update.update,sessionUpdate:'agent_thought_chunk'}},'same')).toBeUndefined();
    expect(deepSeekPublicAcpText({...update,update:{...update.update,content:{type:'text',text:'x'.repeat(65537)}}},'same')).toBeUndefined();
  });
});
