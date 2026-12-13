import {afterEach,describe,expect,it} from 'vitest';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {deepSeekControlledTransportPluginSource} from '../apps/worker/src/deepseek-acp-transport.js';
import {TOOL_SCHEMA} from '../packages/contracts/src/index.js';

const cleanup:Array<()=>Promise<void>>=[];
afterEach(async()=>{for(const fn of cleanup.splice(0).reverse())await fn();});
async function fixture(mode='normal'){
  const dir=mkdtempSync(join(tmpdir(),'同舟 DSH 工具 ')),report=join(dir,'requests.json');
  cleanup.push(async()=>rmSync(dir,{force:true,recursive:true}));
  const definition=join(dir,'definition.mjs');
  // Only DSH's result formatting is synthetic here. The SDK, child process and
  // connection lifecycle are real; the installed DSH formatting has a separate probe.
  writeFileSync(definition,'export function createMcpToolDefinition(_ctx,o){return {...o,execute:(args,exec)=>o.call(args,exec)};}');
  const server=join(dir,'server.mjs');
  writeFileSync(server,`
import {createInterface} from 'node:readline';
import {writeFileSync,renameSync} from 'node:fs';
const mode=${JSON.stringify(mode)}, report=${JSON.stringify(report)}, schema=${JSON.stringify(TOOL_SCHEMA)};
let calls=0,initializations=0;
// The parent observes a complete fixture snapshot, never a partially written file.
const save=()=>{writeFileSync(report+'.next',JSON.stringify({calls,initializations}));renameSync(report+'.next',report);};save();
const send=o=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...o})+'\\n');
createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);if(m.id===undefined)return;
 let result;
 if(m.method==='initialize'){initializations++;save();result={protocolVersion:'2025-06-18',serverInfo:{name:mode==='wrong-server'?'other':'relay-controlled',version:'1.0.0'},capabilities:{tools:{}}};}
 else if(m.method==='tools/list'){result={tools:[{name:'workbench_tool',inputSchema:mode==='wrong-schema'?{type:'object'}:schema}]};if(mode==='extra-tool')result.tools.push({name:'shell',inputSchema:{type:'object'}});}
 else if(m.method==='tools/call'){
  calls++;save();if(mode==='waiting')return;
  result={content:[{type:'text',text:'synthetic result'}],...(mode==='tool-error'?{isError:true}:{})};
 } else result={};
 send({id:m.id,result});
 if(m.method==='tools/call'&&mode==='catalog-change')send({method:'notifications/tools/list_changed'});
});
process.stdin.on('end',()=>process.exit(0));
`);
  const module=join(dir,'transport.mjs');
  writeFileSync(module,deepSeekControlledTransportPluginSource(resolve('node_modules/@modelcontextprotocol/sdk/dist/esm'),definition));
  const plugin=await import(/* @vite-ignore */ pathToFileURL(module).href);
  let tool:any,service:any;const effects:Array<()=>Promise<void>>=[];
  const ctx={tools:{register:(definition:any)=>{tool=definition;return ()=>{tool=undefined;};}},
    provide:(_name:string,value:any)=>{service=value;},effect:(fn:Function)=>effects.push(fn())};
  cleanup.push(async()=>{for(const fn of effects.reverse())await fn();});
  const start=()=>plugin.apply(ctx,{command:process.execPath,args:[server],cwd:dir,
    env:{RELAY_BRIDGE_SOCKET:'/tmp/relay-mcp-Fixture/bridge.sock',RELAY_BRIDGE_TOKEN:'a'.repeat(64),TSX_TSCONFIG_PATH:resolve('tsconfig.json')}});
  return {start,get tool(){return tool;},get service(){return service;},read:()=>JSON.parse(readFileSync(report,'utf8'))};
}
const wait=async(fn:()=>boolean)=>{const until=Date.now()+1500;while(!fn()){if(Date.now()>until)throw Error('observation timeout');await new Promise(r=>setTimeout(r,10));}};

describe('DSH owned MCP lifecycle via public SDK',()=>{
  it('registers exactly one checked tool and closes idempotently',async()=>{
    const f=await fixture();await f.start();expect(f.tool.name).toBe('mcp__tongzhou__workbench_tool');
    expect(f.service.isConnected()).toBe(true);
    await f.tool.execute({action:'read',path:'document.md'},{signal:new AbortController().signal});
    expect(f.read()).toEqual({calls:1,initializations:1});
    let closed=0;const off=f.service.onDisconnect(()=>closed++);
    await f.service.close();await f.service.close();off();
    expect(f.service.isConnected()).toBe(false);expect(closed).toBeGreaterThan(0);expect(f.tool).toBeUndefined();
  });
  it.each(['wrong-server','wrong-schema','extra-tool'])('rejects %s before registration',async mode=>{
    const f=await fixture(mode);await expect(f.start()).rejects.toThrow('未开始模型任务');
    expect(f.service).toBeUndefined();expect(f.tool).toBeUndefined();expect(f.read().calls).toBe(0);
  });
  it('locks after an error response without dispatching another request',async()=>{
    const f=await fixture('tool-error');await f.start();const tool=f.tool;
    await expect(tool.execute({action:'read'},{signal:new AbortController().signal})).rejects.toThrow('不自动重试');
    await expect(tool.execute({action:'read'},{signal:new AbortController().signal})).rejects.toThrow();
    expect(f.service.isConnected()).toBe(false);expect(f.read()).toEqual({calls:1,initializations:1});
  });
  it('detects actual child exit despite the retained tool definition',async()=>{
    const f=await fixture();await f.start();const tool=f.tool;
    process.kill(f.service.snapshot().pid,'SIGTERM');await wait(()=>!f.service.isConnected());
    await expect(tool.execute({action:'read'},{signal:new AbortController().signal})).rejects.toThrow();
    expect(f.read()).toEqual({calls:0,initializations:1});
  });
  it('does not refresh or accept a changed tool catalog',async()=>{
    const f=await fixture('catalog-change');await f.start();
    await f.tool.execute({action:'read'},{signal:new AbortController().signal}).catch(()=>{});
    await wait(()=>!f.service.isConnected());expect(f.read()).toEqual({calls:1,initializations:1});
  });
  it('pre-abort sends zero tool requests and latches the connection',async()=>{
    const f=await fixture();await f.start();const abort=new AbortController();abort.abort();
    await expect(f.tool.execute({action:'read'},{signal:abort.signal})).rejects.toThrow();
    expect(f.read().calls).toBe(0);expect(f.service.isConnected()).toBe(false);
  });
  it('inflight abort settles once without a retry or a claim that remote work stopped',async()=>{
    const f=await fixture('waiting');await f.start();const abort=new AbortController(),tool=f.tool;
    const pending=tool.execute({action:'read'},{signal:abort.signal});
    const denied=expect(pending).rejects.toThrow('核对原任务');
    await wait(()=>f.read().calls===1);abort.abort();await denied;
    expect(f.read()).toEqual({calls:1,initializations:1});expect(f.service.isConnected()).toBe(false);
    expect(f.service.snapshot()).not.toHaveProperty('stopped');
  });
});
