import {afterEach,expect,it,vi} from 'vitest';
import {mkdtemp,mkdir,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import type {ChildProcess} from 'node:child_process';
import {execFile} from 'node:child_process';
import {detect} from '../apps/worker/src/connectors.js';

const transport=vi.hoisted(()=>({program:'',children:[] as ChildProcess[],launches:[] as {command:string;args:string[];env:NodeJS.ProcessEnv}[]}));
vi.mock('node:child_process',async importOriginal=>({...(await importOriginal<typeof import('node:child_process')>()),execFile:vi.fn(()=>{throw Error('Synthetic detect forbids any official version/bootstrap command');})}));
vi.mock('../apps/worker/src/rpc.js',async importOriginal=>{
  const actual=await importOriginal<typeof import('../apps/worker/src/rpc.js')>();
  return {...actual,Rpc:class extends actual.Rpc{
    constructor(command:string,args:string[],cwd:string,env:NodeJS.ProcessEnv){
      // Existing Rpc still exercises actual stdin/stdout and child close. Only
      // this synthetic test substitutes the Python transport with fixed Node.
      super(process.execPath,[transport.program],cwd,env);
      transport.launches.push({command,args,env});transport.children.push(this.child);
    }
  }};
});
const roots:string[]=[],previous=process.env.RELAY_HERMES_BIN;
async function closed(child:ChildProcess){
  if(child.exitCode!==null||child.signalCode!==null)return {code:child.exitCode,signal:child.signalCode};
  return new Promise<{code:number|null;signal:NodeJS.Signals|null}>((accept,reject)=>{const timer=setTimeout(()=>reject(Error('Synthetic transport did not close; no signal or retry')),5000);child.once('close',(code,signal)=>{clearTimeout(timer);accept({code,signal});});});
}
afterEach(async()=>{
  for(const child of transport.children){child.stdin?.end();await closed(child);}
  transport.children=[];transport.launches=[];vi.clearAllMocks();
  if(previous===undefined)delete process.env.RELAY_HERMES_BIN;else process.env.RELAY_HERMES_BIN=previous;
  for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});
});
async function fixture(reply:unknown,crash=false){
  const root=await realpath(await mkdtemp(join(tmpdir(),'tongzhou-hermes-detect-')));roots.push(root);
  const launcher=join(root,'official/.hermes/bin/hermes'),log=join(root,'methods.jsonl');await mkdir(join(root,'official/.hermes/bin'),{recursive:true});
  await writeFile(launcher,'SYNTHETIC OFFICIAL ENTRY: must never be executed');process.env.RELAY_HERMES_BIN=launcher;
  transport.program=join(root,'transport.mjs');
  await writeFile(transport.program,`import {createInterface} from 'node:readline';import {appendFileSync} from 'node:fs';
createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);appendFileSync(${JSON.stringify(log)},JSON.stringify(m)+'\\n');
if(${JSON.stringify(crash)}){process.exit(5);return;}if(m.method!=='initialize')throw Error('Synthetic detect must only initialize');
process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:${JSON.stringify(reply)}})+'\\n');});`);
  return {root,log};
}
it('gets Hermes version from the actual bridge initialize reply and never invokes official --version/bootstrap',async()=>{
  const f=await fixture({protocolVersion:1,agentInfo:{name:'hermes-agent',version:'2026.fixture'}});
  expect(await detect('hermes',f.root)).toMatchObject({available:true,protocol:true,version:'2026.fixture'});
  expect(execFile).not.toHaveBeenCalled();expect(transport.launches).toHaveLength(1);
  expect(transport.launches[0]).toMatchObject({command:join(f.root,'official/venv/bin/python3'),args:['-B',expect.stringMatching(/hermes_bridge\.py$/)],env:{RELAY_HERMES_ROOT:join(f.root,'official'),RELAY_SESSION_DB:'',HERMES_ACP_SKIP_CONFIGURED_MCP:'1'}});
  expect((await readFile(f.log,'utf8')).trim().split('\n').map(line=>JSON.parse(line).method)).toEqual(['initialize']);
  expect(await closed(transport.children[0])).toEqual({code:0,signal:null});
});
it.each([
  null,{}, {protocolVersion:2,agentInfo:{name:'hermes-agent',version:'1'}},
  {protocolVersion:1,agentInfo:{name:'another-agent',version:'1'}},
  {protocolVersion:1,agentInfo:{name:'hermes-agent'}},
  {protocolVersion:1,agentInfo:{name:'hermes-agent',version:''}},
  {protocolVersion:1,agentInfo:{name:'hermes-agent',version:'x'.repeat(151)}},
  {protocolVersion:1,agentInfo:{name:'hermes-agent',version:'1\nforged'}},
])('refuses malformed/wrong live handshake identity %j without a version fallback',async reply=>{
  const f=await fixture(reply),info=await detect('hermes',f.root);expect(info).toMatchObject({available:false,protocol:false,version:'未知'});
  expect(info.detail).toContain('身份未确认');expect(execFile).not.toHaveBeenCalled();expect(await closed(transport.children[0])).toEqual({code:0,signal:null});
  expect(await readFile(f.log,'utf8')).not.toMatch(/session\/prompt|turn\/start|authenticate/);
});
it('keeps a disconnected bridge unready without repairing or substituting another entry',async()=>{
  const f=await fixture({},true);expect(await detect('hermes',f.root)).toMatchObject({protocol:false,available:false});expect(execFile).not.toHaveBeenCalled();
  expect(await closed(transport.children[0])).toEqual({code:5,signal:null});
});
