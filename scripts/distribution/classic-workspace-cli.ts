/** Classic local workspace entry. Inspection is read-only; interactive dispatch
 * is limited to the selected program's fixed workspace action enum.
 * It neither acquires a maintenance lease nor pairs/migrates a device. */
import {constants} from 'node:fs';
import {lstat,open,realpath} from 'node:fs/promises';
import type {Stats} from 'node:fs';
import {createHash} from 'node:crypto';
import {dirname,isAbsolute,join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {previewStableService} from '../resolve-stable-service.mjs';
import {inspectStableServiceLease} from '../stable-service-lease.mjs';
import {verifyPinnedRuntime} from './manifest.mjs';

const sha=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const digest=/^[a-f0-9]{64}$/;
const safePath=(value:string)=>isAbsolute(value)&&resolve(value)===value&&!/[\x00-\x1f\x7f]/.test(value);
const same=(a:Stats,b:Stats)=>['dev','ino','uid','gid','mode','nlink','size','mtimeMs','ctimeMs'].every(key=>a[key as keyof Stats]===b[key as keyof Stats]);
const identity=(s:Stats)=>({dev:s.dev,ino:s.ino,uid:s.uid,gid:s.gid,mode:s.mode,nlink:s.nlink,size:s.size,birthtimeMs:s.birthtimeMs,mtimeMs:s.mtimeMs,ctimeMs:s.ctimeMs});
class ClassicWorkspaceEntryError extends Error {}
function refuse(message='当前日常程序、运行租约或本机身份无法准确核对；未打开登记或创建身份'):never { throw new ClassicWorkspaceEntryError(message); }
export type ClassicWorkspaceAction='register'|'receive'|'writeback';
const actions:readonly ClassicWorkspaceAction[]=Object.freeze(['register','receive','writeback']);
async function revisionProtocol(source:string){
  const path=join(source,'scripts/local-workspace.ts');let before:Stats;
  try{before=await lstat(path);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return false;throw error;}
  if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1||before.uid!==process.getuid?.()||before.mode&0o022||before.size>1024*1024||await realpath(path)!==path)refuse();
  const fd=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{
    if(!same(before,await fd.stat()))refuse();const body=await fd.readFile('utf8');
    if(!same(before,await fd.stat())||!same(before,await lstat(path)))refuse();
    // A frozen source must explicitly declare the new interaction contract.
    // Never import a predecessor merely to probe it, or accept its usage exit0.
    return /^export const localWorkspaceRevisionProtocol\s*=\s*1\s*;\s*$/m.test(body);
  }finally{await fd.close();}
}
async function directory(path:string,privatePath=false){
  if(!safePath(path)||await realpath(path)!==path)refuse();
  const s=await lstat(path);
  if(!s.isDirectory()||s.isSymbolicLink()||s.uid!==process.getuid?.()||s.mode&(privatePath?0o077:0o022))refuse();
  return s;
}
async function file(path:string,max:number,read=false){
  if(await realpath(path)!==path)refuse();const s=await lstat(path);
  if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1||s.uid!==process.getuid?.()||s.mode&0o077||s.size>max)refuse();
  const fd=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{
    if(!same(s,await fd.stat()))refuse();const bytes=read?await fd.readFile():undefined;
    if(!same(s,await fd.stat())||!same(s,await lstat(path)))refuse();
    return {identity:identity(s),bytes};
  }finally{await fd.close();}
}
export interface ClassicWorkspaceInspection {
  format:'tongzhou-classic-workspace-entry';schemaVersion:1;state:'ready'|'needs-device';
  projectRoot:string;sourceDirectory:string;dataDirectory:string;executorParent:string;executorDirectory:string;
  selectorHash:string;leaseHash:string;bindingHash:string;launchAuthorized:false;message:string;
  availableActions:readonly ClassicWorkspaceAction[];
}
/** Only the historic classic project-local executor is eligible. Looking in
 * managed installations, new data copies or other versions would change identity. */
export async function inspectClassicWorkspaceEntry(projectRoot:string):Promise<ClassicWorkspaceInspection>{
  if(process.platform!=='darwin'||process.getuid?.()!==process.geteuid?.())refuse('本机经典工作副本入口仅支持当前 Mac 用户');
  await directory(projectRoot);const local=join(projectRoot,'.local');await directory(local,true);
  const before=await file(join(local,'stable-service.json'),2*1024*1024,true);
  const {state:_preview,launchAuthorized:_notAuthority,...selection}=await previewStableService(projectRoot);
  if(!selection.stable||selection.projectDirectory!==projectRoot)refuse('请先正常启动当前已固定的日常版本；此入口不会启动服务');
  const lease=await inspectStableServiceLease(projectRoot);
  if(lease.state!=='held'||lease.ownerState!=='present'||lease.childState!=='present'||lease.lease.purpose!=='launch'||
    lease.lease.phase!=='running'||lease.lease.selectionHash!==sha(selection)||lease.lease.dataDirectory!==selection.dataDirectory)refuse();
  await directory(selection.sourceDirectory);await directory(selection.dataDirectory,true);
  const availableActions:readonly ClassicWorkspaceAction[]=await revisionProtocol(selection.sourceDirectory)?actions:['register'];
  const server=await file(join(selection.dataDirectory,'server.lock'),4096,true);
  let lock:unknown;try{lock=JSON.parse(server.bytes!.toString('utf8'));}catch{refuse();}
  if(!lock||typeof lock!=='object'||Object.keys(lock).join(',')!=='pid'||(lock as {pid:unknown}).pid!==lease.lease.childPid)refuse();
  const executorParent=local,executorDirectory=join(local,'executor-device');
  let device:unknown=null;
  try{
    const parent=await directory(executorDirectory,true);
    // The identity body/token is deliberately not read by inspection.
    device={parent:identity(parent),file:(await file(join(executorDirectory,'device-identity.json'),4096)).identity};
  }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  const after=await file(join(local,'stable-service.json'),2*1024*1024,true),lastLease=await inspectStableServiceLease(projectRoot);
  if(!sameIdentity(before.identity,after.identity)||!before.bytes!.equals(after.bytes!)||lastLease.state!=='held'||lastLease.leaseHash!==lease.leaseHash||
      lastLease.ownerState!=='present'||lastLease.childState!=='present')refuse();
  const selectorHash=createHash('sha256').update(before.bytes!).digest('hex');
  const binding={projectRoot,selection,selectorHash,leaseHash:lease.leaseHash,executorParent,executorDirectory,device,server:server.identity,availableActions};
  return {format:'tongzhou-classic-workspace-entry',schemaVersion:1,state:device?'ready':'needs-device',projectRoot,
    sourceDirectory:selection.sourceDirectory,dataDirectory:selection.dataDirectory,executorParent,executorDirectory,
    selectorHash,leaseHash:lease.leaseHash,bindingHash:sha(binding),launchAuthorized:false,availableActions,
    message:device?'已核对当前日常程序及原本机身份位置与权限；登记和上传仍须本人逐项确认，不启动 Agent。':'尚无此经典安装的本机设备身份；请先在我的 AI 添加本机设备。未自动配对、创建身份或借用其他安装。'};
}
function sameIdentity(a:ReturnType<typeof identity>,b:ReturnType<typeof identity>){return JSON.stringify(a)===JSON.stringify(b);}
function parse(argv:readonly string[]){
  if(![3,5,7].includes(argv.length))refuse('参数仅支持 --inspect 或 --run 及准确 --root/--expected-binding-hash/--action');
  const [mode,key,root,expectedKey,expected,actionKey,selectedAction]=argv;
  if(!['--inspect','--run'].includes(mode!)||key!=='--root'||!root||!safePath(root)||
    (mode==='--inspect'?argv.length!==3:![5,7].includes(argv.length)||expectedKey!=='--expected-binding-hash'||!digest.test(expected!))||
    (argv.length===7&&(actionKey!=='--action'||!actions.includes(selectedAction as ClassicWorkspaceAction))))refuse('本机工作副本参数无效；未执行其他命令');
  return {mode,root,expected,action:(selectedAction??'register') as ClassicWorkspaceAction};
}
export async function runClassicWorkspaceCli(argv:readonly string[]):Promise<number>{
  const request=parse(argv);
  if(request.mode==='--run'&&(!process.stdin.isTTY||!process.stdout.isTTY))refuse('本机工作副本须由本人在交互窗确认');
  await verifyPinnedRuntime(process.execPath,`darwin-${process.arch}` as 'darwin-arm64'|'darwin-x64');
  const inspected=await inspectClassicWorkspaceEntry(request.root);
  if(request.mode==='--inspect'){process.stdout.write(JSON.stringify(inspected)+'\n');return inspected.state==='ready'?0:2;}
  if(inspected.state!=='ready')refuse(inspected.message);
  if(inspected.bindingHash!==request.expected)refuse('日常选择、运行状态或本机身份已改变；请重新打开工作副本入口');
  if(!inspected.availableActions.includes(request.action))refuse('当前日常版本尚不支持取回已采纳文稿或写回选择；请先正常更新日常版。未执行旧版命令或自动重试。');
  const entry=join(inspected.sourceDirectory,'scripts/device.ts'),hook=join(inspected.sourceDirectory,'scripts/distribution/classic-typescript-runtime.mjs');
  for(const path of [entry,hook]){
    const s=await lstat(path);if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1||s.uid!==process.getuid?.()||s.mode&0o022||await realpath(path)!==path)refuse();
  }
  // This process is already visible inside the protected classic project and
  // stays inside its selected source throughout the interactive operation.
  // A new maintenance capture therefore cannot mistake it for an idle source.
  const current=await inspectClassicWorkspaceEntry(request.root);if(current.bindingHash!==inspected.bindingHash)refuse();
  const env={HOME:process.env.HOME??'',USER:process.env.USER??'',LOGNAME:process.env.LOGNAME??'',
    PATH:[dirname(process.execPath),'/usr/bin','/bin','/usr/sbin','/sbin'].join(':'),LANG:'zh_CN.UTF-8',NODE_NO_WARNINGS:'1',
    RELAY_DEVICE_DATA_DIR:inspected.executorParent};
  for(const key of Object.keys(process.env))delete process.env[key];Object.assign(process.env,env);
  process.chdir(inspected.sourceDirectory);
  await import(pathToFileURL(hook).href);
  process.argv=[process.execPath,entry,'workspace',request.action];
  await import(pathToFileURL(entry).href);
  return 0; // device.ts owns its async main/TTY lifetime and actual exit status.
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  void runClassicWorkspaceCli(process.argv.slice(2)).then(code=>{if(code)process.exitCode=code;}).catch(error=>{
    process.stderr.write((error instanceof ClassicWorkspaceEntryError?error.message:'本机工作副本未完成；请核对当前日常服务、本机设备和交互提示。未自动配对、重试或启动 Agent。')+'\n');process.exitCode=1;
  });
}
