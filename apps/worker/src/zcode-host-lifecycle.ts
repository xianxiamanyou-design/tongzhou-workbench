import {spawn,type ChildProcess} from 'node:child_process';
import {constants} from 'node:fs';
import {lstat,open,realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {observeZCodeHostProcess,listZCodeHostListenerPids,validateRegisteredHostProcesses,
 readZCodeHostStartup,reserveZCodeHostStartup,markZCodeHostStartupReady,markZCodeHostStartupUnknown,
 assertZCodeHostStartupMatches,type HostProcess,type ZCodeHostStartupRecord} from './zcode-host-process.js';

async function privateRecord(directory:string,name:string,max:number) {
 const path=join(directory,name),before=await lstat(path);
 if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1||before.uid!==process.getuid?.()||before.mode&0o077||before.size>max||await realpath(path)!==path)throw Error('Host 运行记录无效');
 const fd=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{const same=(a:typeof before,b:typeof before)=>['dev','ino','size','mode','uid','gid','nlink','mtimeMs','ctimeMs'].every(k=>a[k as keyof typeof a]===b[k as keyof typeof b]);
  if(!same(before,await fd.stat()))throw Error('Host 运行记录变化');const bytes=await fd.readFile();if(bytes.length>max||!same(before,await fd.stat())||!same(before,await lstat(path)))throw Error('Host 运行记录变化');return bytes.toString('utf8');
 }finally{await fd.close();}
}
type Dependencies={observe?:typeof observeZCodeHostProcess;listeners?:typeof listZCodeHostListenerPids;spawn?:typeof spawn;pause?:(ms:number)=>Promise<unknown>};
/** Trusted in-process seams for protocol fixtures; never task/web/env options. */
export function createZCodeHostLifecycle(deps:Dependencies={}) {
 const observe=deps.observe??observeZCodeHostProcess,listeners=deps.listeners??listZCodeHostListenerPids,start=deps.spawn??spawn,pause=deps.pause??delay;
 const preparing=new Map<string,Promise<void>>();
 async function pair(directory:string):Promise<{parent:HostProcess;child:HostProcess}|undefined> {
  let raw:string;try{raw=await privateRecord(directory,'host-process.json',1024);}catch(error:any){if(error.code==='ENOENT')return;throw error;}
  const record=JSON.parse(raw);if(!record||Object.keys(record).length!==2||!Number.isSafeInteger(record.pid)||record.pid<2||record.port!==4329)throw Error('Host 进程记录无效');
  const child=await observe(record.pid),ports=await listeners();
  if(!child){if(ports.length)throw Error('4329 存在其他进程；未接管');return;}
  const parent=await observe(child.ppid);if(!parent)throw Error('Host 父进程身份不明');
  const workspaceRaw=await privateRecord(directory,'host-workspace.json',4096),workspace=JSON.parse(workspaceRaw);
  if(!workspace||Object.keys(workspace).length!==1||typeof workspace.workspacePath!=='string'||await realpath(workspace.workspacePath)!==workspace.workspacePath)throw Error('Host 工作目录记录无效');
  const w=await lstat(workspace.workspacePath);if(!w.isDirectory()||w.isSymbolicLink()||w.uid!==process.getuid?.()||w.mode&0o077)throw Error('Host 工作目录不是本人私有目录');
  validateRegisteredHostProcesses(child,parent,{pid:record.pid,uid:process.getuid!(),node:await realpath(process.execPath),host:directory,workspace:workspace.workspacePath});
  if(ports.length!==1||ports[0]!==child.pid||JSON.stringify(await observe(child.pid))!==JSON.stringify(child)||JSON.stringify(await observe(parent.pid))!==JSON.stringify(parent)||
    await privateRecord(directory,'host-process.json',1024)!==raw||await privateRecord(directory,'host-workspace.json',4096)!==workspaceRaw||JSON.stringify(await listeners())!==JSON.stringify([child.pid]))throw Error('Host 启动核对期间进程、端口或记录变化');
  return {parent,child};
 }
 async function closedAbsent(directory:string,record:ZCodeHostStartupRecord) {
  for(const pid of [record.launcherPid,record.childPid])if(pid!==null&&await observe(pid))throw Error('Host 关闭记录仍有进程；不会重启');
  if((await listeners()).length)throw Error('4329 已被占用；未启动');
  const processRecord=JSON.parse(await privateRecord(directory,'host-process.json',1024));
  if(!processRecord||Object.keys(processRecord).length!==2||processRecord.pid!==record.childPid||processRecord.port!==4329)throw Error('Host 当前进程记录与准确关闭记录不一致；不会覆盖或重启');
  if(JSON.stringify(await readZCodeHostStartup(directory))!==JSON.stringify(record))throw Error('Host 关闭记录在核对时变化');
 }
 async function ensure(directory:string) {
  if(await realpath(directory)!==directory)throw Error('Host 目录不能是链接');const root=await lstat(directory);if(!root.isDirectory()||root.uid!==process.getuid?.()||root.mode&0o077)throw Error('Host 目录不是本人私有目录');
  let record=await readZCodeHostStartup(directory);
  if(record?.phase==='starting'||record?.phase==='unknown')throw Error('Host 启动或停止状态待核实；不自动重试，请在本机维护中核实');
  if(record?.phase==='ready') {
   try{const found=await pair(directory);if(!found)throw Error('Host 已意外退出');assertZCodeHostStartupMatches(record,{...found,purpose:'reuse'});if(JSON.stringify(await readZCodeHostStartup(directory))!==JSON.stringify(record))throw Error('Host 启动记录变化');return;}
   catch(error){await markZCodeHostStartupUnknown(directory,record.id);throw error;}
  }
  if(record)await closedAbsent(directory,record);
  else {
   const found=await pair(directory);if(found)return; // Strictly identified legacy running Host only.
   try{await lstat(join(directory,'host-process.json'));throw Error('旧 Host 已退出但缺少准确关闭记录；先进行本机维护核实');}catch(error:any){if(error.code!=='ENOENT')throw error;}
   for(const name of ['host-workspace.json','host-access-token','host.log'])try{await lstat(join(directory,name));throw Error('Host 已有运行文件但没有准确关闭记录；先核实原状态');}catch(error:any){if(error.code!=='ENOENT')throw error;}
   if((await listeners()).length)throw Error('4329 已被其他进程占用；未修改其状态');
  }
  record=await reserveZCodeHostStartup(directory,record);
  let child:ChildProcess|undefined,exited=false,failed=false;
  try{
   child=start(process.execPath,[join(directory,'start-host.mjs')],{cwd:directory,detached:true,stdio:'ignore',env:{PATH:'/usr/bin:/bin',LANG:'zh_CN.UTF-8',RELAY_ZCODE_STARTUP_ID:record.id}});
   child.once('error',()=>{failed=true;});child.once('exit',()=>{exited=true;});child.unref();
   for(let n=0;n<40;n++) {
    if(failed||exited)throw Error('独立 Host 启动失败；未自动重试');
    let current:ZCodeHostStartupRecord|undefined;
    try{current=await readZCodeHostStartup(directory);}catch(error:any){if(error.code==='ERR_ZCODE_HOST_STARTUP_BUSY'){await pause(250);continue;}throw error;}
    if(!current||current.id!==record.id||current.phase!=='starting')throw Error('Host 启动围栏已变化；未接管');
    if(current.launcherPid!==null&&current.launcherPid!==child.pid)throw Error('Host 启动记录不属于本次子进程');
    if(current.childPid!==null) {
     const ports=await listeners();if(ports.some(pid=>pid!==current.childPid))throw Error('4329 属于其他进程；未接管');
     if(!ports.length){await pause(250);continue;}
     const found=await pair(directory);
     if(found) {
      if(found.parent.pid!==child.pid||current.launcherPid!==found.parent.pid||current.childPid!==found.child.pid)throw Error('Host 端口不属于本次启动');
      const ready=await markZCodeHostStartupReady(directory,record.id,found.parent,found.child);
      if(failed||exited||JSON.stringify(await readZCodeHostStartup(directory))!==JSON.stringify(ready))throw Error('Host 就绪时已经结束或状态变化');
      return;
     }
    }
    await pause(250);
   }
   throw Error('独立 Host 启动超时；保留待核实状态，不自动重启或强杀');
  }catch(error){await markZCodeHostStartupUnknown(directory,record.id);throw error;}
 }
 return {ensureZCodeHost(directory:string){let pending=preparing.get(directory);if(pending)return pending;pending=ensure(directory).finally(()=>preparing.delete(directory));preparing.set(directory,pending);return pending;}};
}
/** Caller first verifies this exact deployment; no arbitrary command accepted. */
export const ensureZCodeHost=createZCodeHostLifecycle().ensureZCodeHost;
