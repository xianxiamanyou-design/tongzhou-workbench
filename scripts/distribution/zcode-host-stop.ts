/** Offline same-machine maintenance. Never find/kill an Agent by name or port. */
import { lstat, open, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { nativeFileGuard } from '../../apps/worker/src/native-file-guard.js';
import { readZCodeDeploymentRegistration } from '../../apps/worker/src/zcode-deployment.js';
import { fingerprintMaintenanceZCodeSource } from './legacy-zcode-deployment.js';
import { observeZCodeHostProcess as observe, listZCodeHostListenerPids as listeners,
  validateRegisteredHostProcesses, readZCodeHostStartup, assertZCodeHostStartupMatches } from '../../apps/worker/src/zcode-host-process.js';
export { hostObservationEnvironment, validateRegisteredHostProcesses } from '../../apps/worker/src/zcode-host-process.js';
export type { HostProcess } from '../../apps/worker/src/zcode-host-process.js';

const guard=nativeFileGuard();
const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
async function privateFile(path:string,maximum:number) {
  const before=await lstat(path);
  if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1||before.size>maximum||await realpath(path)!==path)
    throw Error('Host 维护记录不是准确私有普通文件');
  await guard.permissions(path,true);
  const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try {
    const actual=await file.stat(),bytes=await file.readFile(),after=await file.stat(),atPath=await lstat(path);
    if(bytes.length>maximum||before.ino!==actual.ino||before.dev!==actual.dev||before.size!==actual.size||
        actual.ino!==atPath.ino||actual.dev!==atPath.dev||actual.size!==after.size||actual.mtimeMs!==after.mtimeMs||
        actual.ctimeMs!==after.ctimeMs||atPath.mtimeMs!==actual.mtimeMs||atPath.ctimeMs!==actual.ctimeMs)
      throw Error('Host 维护记录核对期间变化');
    return bytes;
  }finally{await file.close();}
}
async function assertZCodeHostOffline(data:string,mode:'maintenance'|'boundary-preflight') {
  await guard.permissions(data,true);
  await guard.permissions(join(data,'data'),true);
  try {await lstat(join(data,'server.lock'));throw Error('请先正常停止旧工作台；Host 维护不接管旧服务');}
  catch(error:any){if(error.code!=='ENOENT')throw error;}
  const file=join(data,'data/workbench.sqlite');
  const stat=await lstat(file);
  if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||await realpath(file)!==file)
    throw Error('旧数据库身份不明确；未停止 Host');
  await guard.permissions(file,true);
  const db=new DatabaseSync(file,{readOnly:true});
  try {
    const rows=db.prepare(`SELECT kind,id,json_extract(body,'$.id') AS objectId,
      json_extract(body,'$.state') AS state,json_extract(body,'$.agent') AS agent,
      json_extract(body,'$.connectionId') AS connectionId FROM objects WHERE
      (kind='run' AND coalesce(json_extract(body,'$.state'),'__unknown') NOT IN ('succeeded','failed','stopped')) OR
      (kind='execution_request' AND json_extract(body,'$.state')='pending')`).all() as
      {kind:string;id:string;objectId:unknown;state:unknown;agent:unknown;connectionId:unknown}[];
    for(const row of rows) {
      // The only relaxed observation is a read-only rebuild preflight. A known
      // other Agent's unresolved run stays untouched; it cannot authorize work
      // on ZCode, copying a Host or stopping any process.
      if(mode==='boundary-preflight'&&row.kind==='run') {
        if(row.objectId===row.id&&row.state==='unknown'&&typeof row.agent==='string'&&['codex','hermes','qoder-cn'].includes(row.agent)&&
            typeof row.connectionId==='string'&&row.connectionId.length>0) {
          const connections=db.prepare(`SELECT id,json_extract(body,'$.id') AS objectId,
            json_extract(body,'$.agent') AS agent,json_extract(body,'$.ownerId') AS ownerId
            FROM objects WHERE kind='agent_connection' AND id=?`).all(row.connectionId) as
            {id:string;objectId:unknown;agent:unknown;ownerId:unknown}[];
          if(connections.length===1) {
            const connection=connections[0];
            if(connection.objectId===connection.id&&connection.agent===row.agent&&
                typeof connection.ownerId==='string'&&connection.ownerId.length>0)continue;
          }
        }
      }
      throw Error('在途、待核实运行或未确认请求阻止旧 Host 维护');
    }
  }finally{db.close();}
}
export async function assertZCodeHostMaintenanceIdle(data:string) {
  await assertZCodeHostOffline(data,'maintenance');
}
/** Observe the complete registered process identity without writing files or
 * sending signals. Both preflight and shutdown use this exact check. */
async function checkedRegisteredZCodeHost(options:{sourceRoot:string;dataRoot:string},mode:'maintenance'|'boundary-preflight') {
  guard.assertHost();
  if(process.platform!=='darwin')throw Error('旧 Host 维护只限已经验证的 Mac 同机更新');
  const sourceRoot=resolve(options.sourceRoot),dataRoot=resolve(options.dataRoot);
  if(await realpath(sourceRoot)!==sourceRoot||await realpath(dataRoot)!==dataRoot||/[\r\n]/.test(sourceRoot+dataRoot))
    throw Error('旧 Host 维护必须使用准确同机目录');
  await assertZCodeHostOffline(dataRoot,mode);
  const registration=await readZCodeDeploymentRegistration(sourceRoot,dataRoot),{manifest}=registration;
  if(!(await fingerprintMaintenanceZCodeSource(sourceRoot,manifest)).matches)throw Error('旧 Host 登记或程序已改变；未停止');
  async function assertRegistrationUnchanged() {
    await assertZCodeHostOffline(dataRoot,mode);
    const current=await readZCodeDeploymentRegistration(sourceRoot,dataRoot);
    if(current.path!==registration.path||current.prepared!==registration.prepared||sha(current.bytes)!==sha(registration.bytes)||
        !(await fingerprintMaintenanceZCodeSource(sourceRoot,manifest)).matches)
      throw Error('旧 Host 登记在核对期间变化；未发送停止信号');
  }
  const host=join(sourceRoot,'.local',manifest.hostDirectory),recordPath=join(host,'host-process.json');
  if(await realpath(host)!==host)throw Error('旧 Host 目录不能是链接');
  const startup=await readZCodeHostStartup(host);
  async function assertStartupUnchanged() {
    if(JSON.stringify(await readZCodeHostStartup(host))!==JSON.stringify(startup))
      throw Error('Host 启动记录在维护核对期间变化；未发送停止信号');
  }
  async function checkedNotRunning() {
    if(startup) {
      if(startup.phase!=='closed')throw Error('Host 进程未见，但启动结果仍待核实；保留记录，不自动清理或重试');
      for(const pid of [startup.launcherPid,startup.childPid])if(pid!==null&&await observe(pid))
        throw Error('Host 关闭记录对应的进程仍存在；未停止其他程序');
    }
    await assertRegistrationUnchanged();await assertStartupUnchanged();
    return {...base,state:'not-running' as const,startup,processIdentity:undefined};
  }
  const base={hostDirectory:manifest.hostDirectory,signalSent:false,exitCode:null,credentialRead:false,modelCalled:false};
  let recordBytes:Buffer;
  try{recordBytes=await privateFile(recordPath,1024);}
  catch(error:any){if(error.code==='ENOENT'&&(await listeners()).length===0)return checkedNotRunning();throw error;}
  let record:any;
  try{record=JSON.parse(recordBytes.toString('utf8'));}catch{throw Error('旧 Host 进程登记无效；未停止');}
  if(!record||Object.keys(record).some(key=>!['pid','port'].includes(key))||!Number.isSafeInteger(record.pid)||record.pid<2||record.port!==4329)
    throw Error('旧 Host 进程登记无效；未停止');
  const child=await observe(record.pid),ports=await listeners();
  if(!child){if(ports.length)throw Error('4329 存在未登记进程；未停止');return checkedNotRunning();}
  const parent=await observe(child.ppid);
  if(!parent)throw Error('旧 Host 父进程无法核对；未停止');
  const workspacePath=join(host,'host-workspace.json'),workspaceBytes=await privateFile(workspacePath,4096);
  const workspaceRecord=JSON.parse(workspaceBytes.toString('utf8'));
  if(!workspaceRecord||Object.keys(workspaceRecord).some(key=>key!=='workspacePath')||typeof workspaceRecord.workspacePath!=='string'||
      await realpath(workspaceRecord.workspacePath)!==workspaceRecord.workspacePath)throw Error('旧 Host 工作目录登记无效；未停止');
  await guard.permissions(workspaceRecord.workspacePath,true);
  const expected={pid:record.pid,uid:process.getuid!(),node:await realpath(process.execPath),host,workspace:workspaceRecord.workspacePath};
  validateRegisteredHostProcesses(child,parent,expected);
  if(startup)assertZCodeHostStartupMatches(startup,{parent,child,purpose:'maintenance-stop'});
  if(ports.some(pid=>pid!==child.pid))throw Error('4329 存在其他进程；未停止');
  await assertRegistrationUnchanged();
  await assertStartupUnchanged();
  if(sha(await privateFile(recordPath,1024))!==sha(recordBytes)||
      sha(await privateFile(workspacePath,4096))!==sha(workspaceBytes)||
      JSON.stringify(await observe(child.pid))!==JSON.stringify(child)||JSON.stringify(await observe(parent.pid))!==JSON.stringify(parent))
    throw Error('旧 Host 核对期间变化；未发送停止信号');
  return {...base,state:'running' as const,parentPid:parent.pid,childPid:child.pid,startup,
    processIdentity:{host}};
}
export async function inspectRegisteredZCodeHost(options:{sourceRoot:string;dataRoot:string}) {
  const {startup,processIdentity,...inspected}=await checkedRegisteredZCodeHost(options,'boundary-preflight');
  return inspected;
}
export async function stopRegisteredZCodeHost(options:{sourceRoot:string;dataRoot:string}) {
  const {startup,processIdentity,...inspected}=await checkedRegisteredZCodeHost(options,'maintenance');
  if(inspected.state==='not-running')return inspected;
  if(!processIdentity)throw Error('Host 维护进程身份缺失；未发送停止信号');
  const {parentPid,childPid,...base}=inspected;
  process.kill(parentPid,'SIGTERM'); // Its verified wrapper forwards normal shutdown to its own child.
  const present=(pid:number)=>{try{process.kill(pid,0);return true;}catch(error:any){if(error.code==='ESRCH')return false;throw error;}};
  for(let n=0;n<60&&(present(parentPid)||present(childPid));n++)await delay(250);
  if(present(parentPid)||present(childPid))throw Error('旧 Host 正常退出尚未核实；没有强杀或再次发送信号');
  if((await listeners()).length)throw Error('旧 Host 已结束，但端口仍有其他占用；没有停止其他程序');
  const closed=await readZCodeHostStartup(processIdentity.host);
  if(startup) {
    if(!closed||closed.phase!=='closed'||closed.id!==startup.id||closed.supervisorPid!==startup.supervisorPid||
        closed.launcherPid!==parentPid||closed.childPid!==childPid||closed.parentStarted!==startup.parentStarted||
        closed.childStarted!==startup.childStarted||closed.requestedSignal!=='SIGTERM')
      throw Error('已发送正常停止请求且进程未见，但准确关闭回执仍待核实；不清理或重试');
    // Null births in an interrupted pre-ready record stay null. Its exact
    // PIDs/commands/cwds/owners were observed twice before this same-id request;
    // any recorded birth was also checked against those observations.
    if(!((closed.exitCode===0&&closed.exitSignal===null)||(closed.exitCode===null&&closed.exitSignal==='SIGTERM')))
      throw Object.assign(Error('Host 实际关闭已核实，但不是本次正常停止结果；保留回执，不清理或重试'),
        {code:'ERR_ZCODE_HOST_ABNORMAL_EXIT',signalSent:true,exitCode:closed.exitCode,exitSignal:closed.exitSignal});
  } else if(closed)throw Error('已发送正常停止请求，但启动登记已改变；不清理或重试');
  return {...base,state:'stopped' as const,signalSent:true,parentPid,childPid,...(closed?{exitCode:closed.exitCode,exitSignal:closed.exitSignal}:{})};
}
