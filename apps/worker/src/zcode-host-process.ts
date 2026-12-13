/** Exact local Host metadata and its small persistent startup fence. No account
 * files, sockets carrying credentials, environment, or arbitrary commands. */
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {constants} from 'node:fs';
import {lstat,open,realpath,unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';

const execute=promisify(execFile);
export const hostObservationEnvironment={PATH:'/usr/bin:/bin',LANG:'en_US.UTF-8',LC_TIME:'C'};
export interface HostProcess {pid:number;ppid:number;uid:number;started:string;command:string;cwd:string}
const pid=(value:unknown):value is number=>Number.isSafeInteger(value)&&(value as number)>1&&(value as number)<=2147483647;
export function validateRegisteredHostProcesses(child:HostProcess,parent:HostProcess,expected:{pid:number;uid:number;node:string;host:string;workspace:string}) {
 if(!pid(expected.pid)||child.pid!==expected.pid||!pid(parent.pid)||child.ppid!==parent.pid||child.uid!==expected.uid||parent.uid!==expected.uid||
   !child.started||!parent.started||child.command!==`${expected.node} ${join(expected.host,'packages/server/dist/entry-http.js')}`||
   parent.command!==`${expected.node} ${join(expected.host,'start-host.mjs')}`||parent.cwd!==expected.host||child.cwd!==expected.workspace)
  throw Error('Host 进程身份无法核对；未发送停止信号');
}
export async function observeZCodeHostProcess(value:number):Promise<HostProcess|undefined> {
 if(!pid(value))throw Error('Host 进程标识无效');
 const options={env:hostObservationEnvironment,timeout:3000,maxBuffer:16384};let metadata:string;
 try{metadata=(await execute('/bin/ps',['-p',String(value),'-o','ppid=,uid='],options)).stdout.trim();}
 catch(error:any){if(error.code===1&&!error.stdout?.trim())return;throw Error('Host 进程观察失败；不重试停止');}
 const match=/^(\d+)\s+(\d+)$/.exec(metadata);if(!match)throw Error('Host 进程元数据无法核对');
 const [command,started,directory]=await Promise.all([
  execute('/bin/ps',['-ww','-p',String(value),'-o','command='],options),
  execute('/bin/ps',['-p',String(value),'-o','lstart='],options),
  execute('/usr/sbin/lsof',['-a','-p',String(value),'-d','cwd','-Fn'],options),
 ]);
 const names=directory.stdout.split('\n').filter(line=>line.startsWith('n')).map(line=>line.slice(1));
 if(names.length!==1)throw Error('Host 工作目录无法核对');
 return {pid:value,ppid:Number(match[1]),uid:Number(match[2]),command:command.stdout.trim(),started:started.stdout.trim(),cwd:names[0]};
}
export async function listZCodeHostListenerPids() {
 try{const reply=await execute('/usr/sbin/lsof',['-nP','-iTCP:4329','-sTCP:LISTEN','-Fp'],{env:hostObservationEnvironment,timeout:3000,maxBuffer:8192});
  return [...new Set(reply.stdout.split('\n').filter(line=>/^p\d+$/.test(line)).map(line=>Number(line.slice(1))))];
 }catch(error:any){if(error.code===1&&!error.stdout?.trim())return [];throw Error('Host 端口观察失败；未停止任何进程');}
}

export interface ZCodeHostStartupRecord {
 format:1;id:string;phase:'starting'|'ready'|'unknown'|'closed';supervisorPid:number;
 launcherPid:number|null;childPid:number|null;parentStarted:string|null;childStarted:string|null;
 exitCode:number|null;exitSignal:string|null;requestedSignal:'SIGINT'|'SIGTERM'|null;
}
const startupKeys=['format','id','phase','supervisorPid','launcherPid','childPid','parentStarted','childStarted','exitCode','exitSignal','requestedSignal'];
export function parseZCodeHostStartup(value:unknown):ZCodeHostStartupRecord {
 const v=value as ZCodeHostStartupRecord;
 if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).length!==startupKeys.length||startupKeys.some(k=>!Object.hasOwn(v,k))||v.format!==1||
  typeof v.id!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v.id)||!['starting','ready','unknown','closed'].includes(v.phase)||!pid(v.supervisorPid)||
  [v.launcherPid,v.childPid].some(p=>p!==null&&!pid(p))||[v.parentStarted,v.childStarted].some(t=>t!==null&&(typeof t!=='string'||!t||t.length>150||/[\x00-\x1f\x7f]/.test(t)))||
  v.exitCode!==null&&(!Number.isSafeInteger(v.exitCode)||v.exitCode<0||v.exitCode>255)||v.exitSignal!==null&&(typeof v.exitSignal!=='string'||!/^SIG[A-Z0-9]{1,15}$/.test(v.exitSignal))||
  v.requestedSignal!==null&&!['SIGINT','SIGTERM'].includes(v.requestedSignal)||v.phase==='ready'&&(!v.launcherPid||!v.childPid||!v.parentStarted||!v.childStarted))
  throw Error('Host 启动围栏无效；保留现场，不自动重试');
 if(v.phase==='closed'&&(!v.launcherPid||!v.childPid||v.exitCode===null&&v.exitSignal===null))throw Error('Host 关闭记录缺少实际退出身份');
 return v;
}
const same=(a:Awaited<ReturnType<typeof lstat>>,b:Awaited<ReturnType<typeof lstat>>)=>['dev','ino','size','uid','gid','mode','nlink','ctimeMs','mtimeMs'].every(k=>a[k as keyof typeof a]===b[k as keyof typeof b]);
const sameRoot=(a:Awaited<ReturnType<typeof lstat>>,b:Awaited<ReturnType<typeof lstat>>)=>['dev','ino','birthtimeMs','uid','gid','mode'].every(k=>a[k as keyof typeof a]===b[k as keyof typeof b]);
async function directory(root:string) {const st=await lstat(root);if(!st.isDirectory()||st.isSymbolicLink()||st.uid!==process.getuid?.()||st.mode&0o077||await realpath(root)!==root)throw Error('Host 启动需要准确私有目录');return st;}
async function readUnlocked(root:string) {
 const path=join(root,'host-startup.json');let before;try{before=await lstat(path);}catch(error:any){if(error.code==='ENOENT')return;throw error;}
 if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1||before.uid!==process.getuid?.()||before.mode&0o077||before.size>4096||await realpath(path)!==path)throw Error('Host 启动围栏不是安全私有文件');
 const fd=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);try{if(!same(before,await fd.stat()))throw Error('Host 启动围栏已变化');const bytes=await fd.readFile();if(bytes.length>4096||!same(before,await fd.stat())||!same(before,await lstat(path)))throw Error('Host 启动围栏读取时变化');return {record:parseZCodeHostStartup(JSON.parse(bytes.toString('utf8'))),pin:before};}finally{await fd.close();}
}
export async function readZCodeHostStartup(root:string) {
 const before=await directory(root),unlocked=async()=>{try{await lstat(join(root,'host-startup.lock'));throw Object.assign(Error('Host 启动记录正在修改或待核实；不会接管'),{code:'ERR_ZCODE_HOST_STARTUP_BUSY'});}catch(error:any){if(error.code!=='ENOENT')throw error;}};
 await unlocked();const value=await readUnlocked(root);await unlocked();if(!sameRoot(before,await directory(root)))throw Error('Host 启动目录在读取时变化');return value?.record;
}
async function mutate(root:string,action:(current:ZCodeHostStartupRecord|undefined)=>ZCodeHostStartupRecord) {
 const parent=await directory(root),path=join(root,'host-startup.json'),lockPath=join(root,'host-startup.lock');let lock;
 for(let n=0;n<20;n++){try{lock=await open(lockPath,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);break;}catch(error:any){if(error.code!=='EEXIST'||n===19)throw Error('Host 启动记录排他状态待核实；不会重放');await delay(25);}}
 if(!lock)throw Error('Host 启动记录不可用');const lockIdentity=await lock.stat();let completed=false,dirty=false;
 try{
  await lock.writeFile(JSON.stringify({ownerPid:process.pid}));await lock.sync();
  const previous=await readUnlocked(root),next=parseZCodeHostStartup(action(previous?.record));const bytes=Buffer.from(JSON.stringify(next));if(bytes.length>4096)throw Error('Host 启动围栏过大');
  if(!sameRoot(parent,await directory(root)))throw Error('Host 目录在启动时变化');
  if(previous&&!same(previous.pin,await lstat(path)))throw Error('Host 启动围栏在写前被替换');
  const fd=await open(path,constants.O_WRONLY|constants.O_NOFOLLOW|(previous?0:constants.O_CREAT|constants.O_EXCL),0o600);
  try{const st=await fd.stat();if(!st.isFile()||st.nlink!==1||st.uid!==process.getuid?.()||st.mode&0o077||previous&&!same(previous.pin,st)||!same(st,await lstat(path))||!sameRoot(parent,await directory(root)))throw Error('Host 启动围栏写入不安全或已替换');dirty=true;await fd.truncate(0);await fd.writeFile(bytes);await fd.sync();const after=await fd.stat(),at=await lstat(path);if(after.dev!==st.dev||after.ino!==st.ino||!same(after,at)||!sameRoot(parent,await directory(root)))throw Error('Host 启动围栏写入期间变化');}finally{await fd.close();}
  completed=true;return next;
 }finally{
  await lock.close();
  if(completed||!dirty){const actual=await lstat(lockPath);if(actual.dev!==lockIdentity.dev||actual.ino!==lockIdentity.ino||actual.nlink!==1||actual.uid!==process.getuid?.()||!sameRoot(parent,await directory(root)))throw Error('Host 启动锁或父目录身份变化；保留现场');await unlink(lockPath);const dir=await open(root,constants.O_RDONLY);try{if(!sameRoot(parent,await dir.stat()))throw Error('Host 父目录在同步前变化');await dir.sync();}finally{await dir.close();}}
 }
}
/** Trusted local supervisor entry; not a task/web-selected command or permit. */
export async function reserveZCodeHostStartup(root:string,previous?:ZCodeHostStartupRecord) {
 return mutate(root,current=>{if(previous?JSON.stringify(current)!==JSON.stringify(previous)||current?.phase!=='closed':current!==undefined)throw Error('Host 已有启动状态；未覆盖或重试');return {format:1,id:randomUUID(),phase:'starting',supervisorPid:process.pid,launcherPid:null,childPid:null,parentStarted:null,childStarted:null,exitCode:null,exitSignal:null,requestedSignal:null};});
}
export async function markZCodeHostStartupReady(root:string,id:string,parent:HostProcess,child:HostProcess) {
 return mutate(root,current=>{if(!current||current.id!==id||current.phase!=='starting'||current.launcherPid!==parent.pid||current.childPid!==child.pid)throw Error('Host 就绪与本次启动身份不符');return {...current,phase:'ready',parentStarted:parent.started,childStarted:child.started};});
}
export async function markZCodeHostStartupUnknown(root:string,id:string) {
 return mutate(root,current=>{if(!current||current.id!==id)throw Error('Host 启动身份已变化');return current.phase==='closed'?current:{...current,phase:'unknown'};});
}
export function assertZCodeHostStartupMatches(record:ZCodeHostStartupRecord,expected:{parent:HostProcess;child:HostProcess;purpose:'reuse'|'maintenance-stop'}) {
 parseZCodeHostStartup(record);
 if(record.phase==='closed'||expected.purpose==='reuse'&&record.phase!=='ready'||record.launcherPid!==expected.parent.pid||record.childPid!==expected.child.pid||
  record.parentStarted!==null&&record.parentStarted!==expected.parent.started||record.childStarted!==null&&record.childStarted!==expected.child.started)
  throw Error('Host 启动围栏与实际进程不符；未接管或重试');
}
