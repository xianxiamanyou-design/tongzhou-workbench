import {afterEach,expect,it,vi} from 'vitest';
import {chmod,mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {writeFileSync} from 'node:fs';
import type {ZCodeHostStartupRecord} from '../apps/worker/src/zcode-host-process.js';
import {agentPolicyDependencies,AGENT_POLICY_CONTRACT} from '../apps/worker/src/agent-policy-dependencies.js';
import {deploymentFileAllowed,fingerprintDeployment,type ZCodeDeployment,zcodeExecutionSources} from '../apps/worker/src/zcode-deployment.js';
import {inspectRegisteredZCodeHost,stopRegisteredZCodeHost,hostObservationEnvironment} from '../scripts/distribution/zcode-host-stop.js';

// All PIDs and process metadata below are synthetic. No Host, Agent or model
// program is started, and the signal seam cannot reach a real process.
const observation=vi.hoisted(()=>({run:undefined as undefined|((command:string,args:string[],options:unknown)=>Promise<{stdout:string;stderr:string}>)}));
vi.mock('node:child_process',async original=>{
  const actual=await original<typeof import('node:child_process')>(),execFile=vi.fn(()=>{throw Error('Only the bounded synthetic promisified observer may run');});
  Object.defineProperty(execFile,Symbol.for('nodejs.util.promisify.custom'),{value:(command:string,args:string[],options:unknown)=>{
    if(!observation.run)throw Error('No synthetic observation was configured');return observation.run(command,args,options);
  }});
  return {...actual,execFile};
});
const roots:string[]=[];
afterEach(async()=>{vi.restoreAllMocks();observation.run=undefined;for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
const childPid=44040,parentPid=44030;
async function fixture(version:1|2=2) {
  const base=await realpath(await mkdtemp(join(tmpdir(),'tongzhou-host-registration-')));roots.push(base);
  const sourceRoot=join(base,'新版 中文 source'),dataRoot=join(base,'independent data'),workspace=join(base,'empty workspace');
  for(const path of [sourceRoot,dataRoot,workspace])await mkdir(path,{mode:0o700});
  const actual=fileURLToPath(new URL('../',import.meta.url)),hostDirectory='zcode-host-stable-1234abcd-recovery',host=join(sourceRoot,'.local',hostDirectory);
  const required=['zcode-managed-runtime','zcode-runtime','zcode-prepared-session','zcode-host-guard','zcode-policy','zcode-tool-session',
    'zcode-runtime-home','zcode-startup-guard','tool-bridge','mcp-stdio','connectors','native-file-guard','windows-tool-pipe','windows-powershell'].map(n=>`apps/worker/src/${n}.ts`);
  const inputs=new Set([...required,'packages/contracts/src/index.ts',...(version===2?[
    ...(await agentPolicyDependencies(actual,'zcode')).files.map(([path])=>path),...zcodeExecutionSources,'package-lock.json','tsconfig.json',
    'scripts/zcode-host-transport-entry.ts','apps/worker/src/zcode-transport.ts','apps/worker/src/zcode-binary.ts']:[])]);
  for(const path of inputs){await mkdir(dirname(join(sourceRoot,path)),{recursive:true,mode:0o700});await writeFile(join(sourceRoot,path),version===1?'synthetic unexecuted source':await readFile(join(actual,path)),{mode:0o600});}
  const assets=['start-host.mjs','packages/server/dist/entry-http.js',...(version===2?['relay-host-client.mjs','runtime/zcode.cjs','runtime/zcode-builtin.json']:[])];
  for(const path of assets){await mkdir(dirname(join(host,path)),{recursive:true,mode:0o700});await writeFile(join(host,path),'synthetic unexecuted Host asset',{mode:0o600});}
  const manifest:ZCodeDeployment={version,hostDirectory,files:[...inputs,...assets.map(path=>`.local/${hostDirectory}/${path}`)].filter(path=>deploymentFileAllowed(path,hostDirectory)).map(path=>({path,hash:'0'.repeat(64)}))};
  if(version===2){manifest.policyContract=AGENT_POLICY_CONTRACT;manifest.policyHash=(await agentPolicyDependencies(sourceRoot,'zcode')).policyHash;}
  manifest.files=(await fingerprintDeployment(sourceRoot,manifest)).entries;
  const manifestPath=join(version===2?join(sourceRoot,'.local'):dataRoot,'zcode-host-deployment.json'),bytes=Buffer.from(JSON.stringify(manifest));
  await writeFile(manifestPath,bytes,{mode:0o600});
  await writeFile(join(host,'host-process.json'),JSON.stringify({pid:childPid,port:4329}),{mode:0o600});
  await writeFile(join(host,'host-workspace.json'),JSON.stringify({workspacePath:workspace}),{mode:0o600});
  await mkdir(join(dataRoot,'data'),{mode:0o700});const database=join(dataRoot,'data/workbench.sqlite'),db=new DatabaseSync(database);
  db.exec('CREATE TABLE objects(kind TEXT,id TEXT,body TEXT)');db.close();await chmod(database,0o600);
  const state={terminated:false,startReads:0,childUid:process.getuid!(),childCommand:'',ports:[childPid],changeBirth:false,onPort:undefined as undefined|(()=>Promise<void>),onStop:undefined as undefined|(()=>void)};
  const node=await realpath(process.execPath),commands=new Map([[childPid,`${node} ${join(host,'packages/server/dist/entry-http.js')}`],[parentPid,`${node} ${join(host,'start-host.mjs')}`]]);
  observation.run=async(command,args,options)=>{
    expect(options).toMatchObject({env:hostObservationEnvironment});
    const missing=()=>{throw Object.assign(Error('synthetic process absent'),{code:1,stdout:''});};
    if(command==='/usr/sbin/lsof'&&args.includes('-iTCP:4329')){
      await state.onPort?.();if(state.terminated||!state.ports.length)return missing();return {stdout:state.ports.map(pid=>'p'+pid).join('\n'),stderr:''};
    }
    const pid=Number(args[args.indexOf('-p')+1]);if(state.terminated)return missing();
    if(![childPid,parentPid].includes(pid))throw Error('Unexpected synthetic PID');
    if(command==='/usr/sbin/lsof'&&args.includes('cwd'))return {stdout:'p'+pid+'\nn'+(pid===childPid?workspace:host)+'\n',stderr:''};
    if(command!=='/bin/ps')throw Error('Unexpected synthetic program');
    const field=args.at(-1);
    if(field==='ppid=,uid=')return {stdout:`${pid===childPid?parentPid:1} ${pid===childPid?state.childUid:process.getuid!()}`,stderr:''};
    if(field==='command=')return {stdout:pid===childPid&&state.childCommand?state.childCommand:commands.get(pid)!,stderr:''};
    if(field==='lstart='){if(pid===childPid)state.startReads++;return {stdout:`synthetic-${pid}-birth${state.changeBirth&&state.startReads>1?'-changed':''}`,stderr:''};}
    throw Error('Unexpected synthetic ps field');
  };
  const kill=vi.spyOn(process,'kill').mockImplementation((pid,signal)=>{
    if(pid===parentPid&&signal==='SIGTERM'){state.terminated=true;state.onStop?.();return true;}
    if([parentPid,childPid].includes(pid)&&signal===0&&state.terminated)throw Object.assign(Error('synthetic process absent'),{code:'ESRCH'});
    throw Error('The synthetic signal guard forbids any real/unknown signal');
  });
  return {sourceRoot,dataRoot,workspace,host,manifest,manifestPath,bytes,database,state,kill,primary:join(dataRoot,'zcode-host-deployment.json')};
}
it.skipIf(process.platform!=='darwin')('inspect and normal stop share source-v2 discovery without copying its registration into data',async()=>{
  const f=await fixture(),database=await readFile(f.database);
  expect(await inspectRegisteredZCodeHost(f)).toMatchObject({state:'running',childPid,parentPid,signalSent:false,credentialRead:false,modelCalled:false});expect(f.kill).not.toHaveBeenCalled();
  expect(await stopRegisteredZCodeHost(f)).toMatchObject({state:'stopped',childPid,parentPid,signalSent:true});
  expect(f.kill.mock.calls.filter(([,signal])=>signal==='SIGTERM')).toEqual([[parentPid,'SIGTERM']]);
  await expect(readFile(f.primary)).rejects.toMatchObject({code:'ENOENT'});expect(await readFile(f.manifestPath)).toEqual(f.bytes);expect(await readFile(f.database)).toEqual(database);
});
function startupRecord(phase:ZCodeHostStartupRecord['phase']='ready'):ZCodeHostStartupRecord {
  return {format:1,id:'12345678-1234-4123-8123-123456789abc',phase,supervisorPid:44020,launcherPid:parentPid,childPid,
    parentStarted:`synthetic-${parentPid}-birth`,childStarted:`synthetic-${childPid}-birth`,exitCode:phase==='closed'?0:null,exitSignal:null,requestedSignal:phase==='closed'?'SIGTERM':null};
}
it.skipIf(process.platform!=='darwin').each(['ready','unknown'] as const)('a %s startup may report stopped only after the same process instance records its actual close',async phase=>{
  const f=await fixture(1),path=join(f.host,'host-startup.json'),record=startupRecord(phase);await writeFile(path,JSON.stringify(record),{mode:0o600});
  f.state.onStop=()=>writeFileSync(path,JSON.stringify({...record,phase:'closed',requestedSignal:'SIGTERM',exitCode:0}),{mode:0o600});
  expect(await stopRegisteredZCodeHost(f)).toMatchObject({state:'stopped',signalSent:true,exitCode:0,exitSignal:null});expect(JSON.parse(await readFile(path,'utf8'))).toMatchObject({id:record.id,phase:'closed'});
});
it.skipIf(process.platform!=='darwin')('an interrupted starting-to-unknown Host with registered HTTP PIDs can normally stop while retaining honest null pre-ready births',async()=>{
  const f=await fixture(1),path=join(f.host,'host-startup.json'),starting={...startupRecord('starting'),parentStarted:null,childStarted:null};
  await writeFile(path,JSON.stringify(starting),{mode:0o600});const unknown={...starting,phase:'unknown' as const};await writeFile(path,JSON.stringify(unknown));
  expect(await inspectRegisteredZCodeHost(f)).toMatchObject({state:'running',signalSent:false});
  f.state.onStop=()=>writeFileSync(path,JSON.stringify({...unknown,phase:'closed',requestedSignal:'SIGTERM',exitCode:0}),{mode:0o600});
  expect(await stopRegisteredZCodeHost(f)).toMatchObject({state:'stopped',exitCode:0,exitSignal:null});
  expect(JSON.parse(await readFile(path,'utf8'))).toMatchObject({id:unknown.id,phase:'closed',parentStarted:null,childStarted:null});
});
it.skipIf(process.platform!=='darwin')('reports the actual matching HTTP SIGTERM close without normalizing it to exit zero',async()=>{
  const f=await fixture(1),path=join(f.host,'host-startup.json'),record=startupRecord();await writeFile(path,JSON.stringify(record),{mode:0o600});
  f.state.onStop=()=>writeFileSync(path,JSON.stringify({...record,phase:'closed',requestedSignal:'SIGTERM',exitCode:null,exitSignal:'SIGTERM'}),{mode:0o600});
  expect(await stopRegisteredZCodeHost(f)).toMatchObject({state:'stopped',signalSent:true,exitCode:null,exitSignal:'SIGTERM'});
});
it.skipIf(process.platform!=='darwin').each([{exitCode:7,exitSignal:null},{exitCode:null,exitSignal:'SIGKILL'},{exitCode:0,exitSignal:'SIGTERM'}])('keeps an actual abnormal HTTP close %j distinct from normal stop success',async exit=>{
  const f=await fixture(1),path=join(f.host,'host-startup.json'),record=startupRecord();await writeFile(path,JSON.stringify(record),{mode:0o600});
  const closed={...record,phase:'closed',requestedSignal:'SIGTERM',...exit};f.state.onStop=()=>writeFileSync(path,JSON.stringify(closed),{mode:0o600});
  await expect(stopRegisteredZCodeHost(f)).rejects.toMatchObject({code:'ERR_ZCODE_HOST_ABNORMAL_EXIT',signalSent:true,...exit});
  expect(f.kill.mock.calls.filter(([,signal])=>signal==='SIGTERM')).toEqual([[parentPid,'SIGTERM']]);expect(JSON.parse(await readFile(path,'utf8'))).toEqual(closed);
});
it.skipIf(process.platform!=='darwin').each(['missing close','different operation','different birth','unrequested exit'] as const)('an absent PID with %s does not mint a successful closed result or clear the startup record',async mode=>{
  const f=await fixture(1),path=join(f.host,'host-startup.json'),record=startupRecord();await writeFile(path,JSON.stringify(record),{mode:0o600});
  if(mode!=='missing close')f.state.onStop=()=>writeFileSync(path,JSON.stringify({...record,phase:'closed',requestedSignal:mode==='unrequested exit'?null:'SIGTERM',exitCode:0,
    ...(mode==='different operation'?{id:'87654321-1234-4123-8123-123456789abc'}:{}),...(mode==='different birth'?{childStarted:'a-new-process-birth'}:{})}),{mode:0o600});
  await expect(stopRegisteredZCodeHost(f)).rejects.toThrow('准确关闭回执仍待核实');expect(f.kill.mock.calls.filter(([,signal])=>signal==='SIGTERM')).toEqual([[parentPid,'SIGTERM']]);
  expect(JSON.parse(await readFile(path,'utf8')).phase).toBe(mode==='missing close'?'ready':'closed');
});
it.skipIf(process.platform!=='darwin').each(['starting','ready','unknown'] as const)('a dead process with a %s startup remains unknown and is not cleared or automatically retried',async phase=>{
  const f=await fixture(1),path=join(f.host,'host-startup.json'),bytes=JSON.stringify(startupRecord(phase));await writeFile(path,bytes,{mode:0o600});f.state.terminated=true;
  await expect(inspectRegisteredZCodeHost(f)).rejects.toThrow('仍待核实');await expect(stopRegisteredZCodeHost(f)).rejects.toThrow('仍待核实');
  expect(f.kill).not.toHaveBeenCalled();expect(await readFile(path,'utf8')).toBe(bytes);
});
it.skipIf(process.platform!=='darwin')('a stable closed receipt is only not-running after both exact old PIDs and the listener are absent',async()=>{
  const f=await fixture(1),path=join(f.host,'host-startup.json'),bytes=JSON.stringify(startupRecord('closed'));await writeFile(path,bytes,{mode:0o600});
  await expect(stopRegisteredZCodeHost(f)).rejects.toThrow('实际进程不符');expect(f.kill).not.toHaveBeenCalled();f.state.terminated=true;
  expect(await stopRegisteredZCodeHost(f)).toMatchObject({state:'not-running',signalSent:false});expect(await readFile(path,'utf8')).toBe(bytes);
});
it.skipIf(process.platform!=='darwin').each(['damaged','busy','changed'] as const)('a %s startup receipt never falls back to the legacy no-receipt path',async mode=>{
  const f=await fixture(1),path=join(f.host,'host-startup.json'),record=startupRecord();await writeFile(path,mode==='damaged'?'invalid startup':JSON.stringify(record),{mode:0o600});
  if(mode==='busy')await writeFile(join(f.host,'host-startup.lock'),'synthetic interrupted writer',{mode:0o600});
  if(mode==='changed')f.state.onPort=async()=>{f.state.onPort=undefined;await writeFile(path,JSON.stringify({...record,id:'87654321-1234-4123-8123-123456789abc'}),{mode:0o600});};
  await expect(stopRegisteredZCodeHost(f)).rejects.toThrow();expect(f.kill).not.toHaveBeenCalled();expect(await readFile(path,'utf8')).toBe(mode==='damaged'?'invalid startup':JSON.stringify(mode==='changed'?{...record,id:'87654321-1234-4123-8123-123456789abc'}:record));
});
it.skipIf(process.platform!=='darwin')('keeps legacy primary deployment inspection and exact normal stop available',async()=>{
  const f=await fixture(1);expect(await stopRegisteredZCodeHost(f)).toMatchObject({state:'stopped',signalSent:true});expect(await readFile(f.manifestPath)).toEqual(f.bytes);
});
it.skipIf(process.platform!=='darwin').each(['primary invalid','primary appears','source changes','owner','command','birth','unregistered listener'] as const)('source discovery never downgrades %s into permission to signal a process',async mode=>{
  const f=await fixture();
  if(mode==='primary invalid')await writeFile(f.primary,'invalid primary',{mode:0o600});
  if(mode==='owner')f.state.childUid++;
  if(mode==='command')f.state.childCommand='/unregistered/node /unregistered/entry-http.js';
  if(mode==='birth')f.state.changeBirth=true;
  if(mode==='unregistered listener')f.state.ports.push(45000);
  if(mode==='primary appears'||mode==='source changes')f.state.onPort=async()=>{
    f.state.onPort=undefined;await writeFile(mode==='primary appears'?f.primary:f.manifestPath,mode==='primary appears'?f.bytes:Buffer.from(JSON.stringify({...f.manifest,hostDirectory:'zcode-host-stable-abcd-recovery'})),{mode:0o600});
  };
  const before=await readFile(f.database);await expect(stopRegisteredZCodeHost(f)).rejects.toThrow();expect(f.kill).not.toHaveBeenCalled();expect(await readFile(f.database)).toEqual(before);
});
it.skipIf(process.platform!=='darwin')('source-v2 maintenance remains globally idle while read-only inspection preserves an exact other-Agent unknown',async()=>{
  const f=await fixture(),db=new DatabaseSync(f.database),put=db.prepare('INSERT INTO objects VALUES(?,?,?)');
  put.run('agent_connection','other',JSON.stringify({id:'other',agent:'codex',ownerId:'synthetic-owner'}));put.run('run','unknown-run',JSON.stringify({id:'unknown-run',state:'unknown',agent:'codex',connectionId:'other'}));db.close();
  const before=await readFile(f.database);expect(await inspectRegisteredZCodeHost(f)).toMatchObject({state:'running',signalSent:false});
  await expect(stopRegisteredZCodeHost(f)).rejects.toThrow('阻止旧 Host 维护');expect(f.kill).not.toHaveBeenCalled();expect(await readFile(f.database)).toEqual(before);
});
