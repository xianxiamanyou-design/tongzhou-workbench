/** Offline same-machine maintenance only. The caller proves machine/install
 * continuity and stops the old platform first. We copy only a registered small
 * Host runtime; never its login profile, tokens, workspace, sockets or logs.
 */
import { constants } from 'node:fs';
import type { Stats } from 'node:fs';
import { copyFile, lstat, mkdir, realpath, symlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import ts from 'typescript';
import { createZCodeAssetVerifier } from '../../apps/worker/src/zcode-host-assets.js';
import { checkedZCodeBinary } from '../../apps/worker/src/zcode-binary.js';
import { nativeFileGuard } from '../../apps/worker/src/native-file-guard.js';
import { deploymentSchema, fingerprintDeployment, readZCodeDeploymentRegistration, zcodeExecutionSources } from '../../apps/worker/src/zcode-deployment.js';
import { agentPolicyDependencies, agentPolicySource } from '../../apps/worker/src/agent-policy-dependencies.js';
import { assertZCodeHostMaintenanceIdle, inspectRegisteredZCodeHost, stopRegisteredZCodeHost } from './zcode-host-stop.js';
import { rebuildZCodeTransport, reviewedZCodeTransportDelta } from './zcode-transport-rebuild.js';
import { fingerprintMaintenanceZCodeSource } from './legacy-zcode-deployment.js';
import { inspectPreparedZCodeDeployment } from './zcode-prepared-deployment.js';

const sha=(v:Buffer|string)=>createHash('sha256').update(v).digest('hex');
const boundarySources=['scripts/zcode-host-transport-entry.ts',
  ...['zcode-host-guard','zcode-policy','zcode-tool-session','zcode-startup-guard','zcode-runtime-home','zcode-managed-runtime']
    .map(n=>`apps/worker/src/${n}.ts`)];
const guard=nativeFileGuard(),assets=createZCodeAssetVerifier();
export interface ZCodeHostMigration {
  version:1; status:'migrated'; hostDirectory:string; sourcePrepared:boolean; sourceDeploymentFingerprint:string; targetDeploymentFingerprint:string;
  assetCount:number; logicalBytes:number; clonedFiles:number; copiedFiles:number; profileCopied:false;
  executable:false; deploymentFile:string;
  transportRebuild?:Awaited<ReturnType<typeof rebuildZCodeTransport>>;
  previousHostStop:Awaited<ReturnType<typeof stopRegisteredZCodeHost>>;
}
export interface ZCodeHostMigrationPreflight {
  version:1; status:'requires-rebuild'; phase:'preflight'; code:'builtin-boundary-rebuild-required';
  sourcePrepared:boolean; sourceDeploymentFingerprint:string; changedBoundaries:string[];
  profileCopied:false; executable:false; targetWritten:false; previousHostStopped:false;
  previousHost:Awaited<ReturnType<typeof inspectRegisteredZCodeHost>>;
  detail:string;
}
export interface ZCodePreparedTargetContinuity {
  version:1; status:'prepared-target'; sourcePrepared?:boolean; sourceDeploymentFingerprint?:string;
  targetPrepared:true; hostDirectory:string; targetDeploymentFingerprint:string;
  targetWritten:false; profileCopied:false; executable:false; previousHostStopped:false;
  requiresCheck:true; accountReference:'matched'|'source-unavailable'; detail:string;
}
export type ZCodeHostMigrationResult=ZCodeHostMigration|ZCodeHostMigrationPreflight|ZCodePreparedTargetContinuity;
type Registration=Awaited<ReturnType<typeof readZCodeDeploymentRegistration>>;
type RegistrationSnapshot=Registration&{identity:Stats};
const sameFile=(a:Stats,b:Stats)=>['dev','ino','uid','gid','mode','nlink','size','mtimeMs','ctimeMs'].every(key=>a[key as keyof Stats]===b[key as keyof Stats]);
const sameDirectory=(a:Stats,b:Stats)=>['dev','ino','uid','gid','mode','birthtimeMs'].every(key=>a[key as keyof Stats]===b[key as keyof Stats]);
async function canonicalRoot(path:string){
  const absolute=resolve(path);
  if(!isAbsolute(path)||absolute!==path||await realpath(path)!==path)throw Error('ZCode 迁移路径不能是链接或相对路径');
  const info=await lstat(path);
  if(!info.isDirectory()||info.isSymbolicLink())throw Error('ZCode 迁移根目录不可用');
  return {path,identity:info};
}
async function rootUnchanged(root:{path:string;identity:Stats}){
  if(await realpath(root.path)!==root.path||!sameDirectory(root.identity,await lstat(root.path)))throw Error('ZCode 维护根目录在核对期间发生变化');
}
async function exists(path:string){try{return await lstat(path);}catch(error:any){if(error.code==='ENOENT')return undefined;throw error;}}
/** Absence is observed separately from parsing: an existing damaged primary,
 * or one disappearing during discovery, must never select a fallback. */
async function registrationSnapshot(sourceRoot:string,dataRoot:string):Promise<RegistrationSnapshot|undefined>{
  const primary=join(dataRoot,'zcode-host-deployment.json'),primaryInfo=await exists(primary);
  let path=primary,prepared=false,identity=primaryInfo;
  if(!identity){
    const local=join(sourceRoot,'.local'),localInfo=await exists(local);
    if(localInfo){
      if(!localInfo.isDirectory()||localInfo.isSymbolicLink()||await realpath(local)!==local)throw Error('ZCode 来源登记父目录不可用');
      await guard.permissions(local,true);
    }
    path=join(local,'zcode-host-deployment.json');identity=await exists(path);prepared=true;
    if(!identity){if(await exists(primary))throw Error('ZCode 资料登记在发现期间出现');return undefined;}
  }
  const registration=await readZCodeDeploymentRegistration(sourceRoot,dataRoot);
  if(registration.path!==path||registration.prepared!==prepared||!sameFile(identity,await lstat(path)))throw Error('ZCode 登记来源在读取期间发生变化');
  return {...registration,identity};
}
async function registrationBytesUnchanged(root:string,dataRoot:string,initial:RegistrationSnapshot|undefined){
  const current=await registrationSnapshot(root,dataRoot);
  if(!initial){if(current)throw Error('ZCode 登记在维护核对期间出现');return;}
  if(!current||current.path!==initial.path||current.prepared!==initial.prepared||!sameFile(current.identity,initial.identity)||sha(current.bytes)!==sha(initial.bytes))
    throw Error('ZCode 旧登记在维护核对期间发生变化');
}
async function registrationUnchanged(root:string,dataRoot:string,initial:RegistrationSnapshot|undefined){
  await registrationBytesUnchanged(root,dataRoot,initial);
  if(!initial)return;
  const checked=initial.prepared?await fingerprintDeployment(root,initial.manifest):await fingerprintMaintenanceZCodeSource(root,initial.manifest);
  if(!checked.matches)throw Error('ZCode 旧部署已变化，不能接续旧引用');
  return checked;
}
async function accountReference(host:string){
  const path=zcodeProfileReference((await assets.readAsset(join(host,'start-host.mjs'),32768)).toString('utf8'));
  if(await realpath(path)!==path)throw Error('ZCode 隔离账号引用不能是链接');
  await guard.permissions(path,true);
  const identity=await lstat(path);
  if(!identity.isDirectory()||identity.isSymbolicLink())throw Error('ZCode 隔离账号目录不可用');
  return {path,identity};
}
/** Exact sealed-program continuity only. This neither inspects/stops a Host nor
 * grants execution; a classic transaction holds its own branded source fence.
 * No account contents, usage client or target tree are copied or changed. */
export async function inspectZCodePreparedTargetContinuity(options:{sourceRoot:string;sourceDataRoot:string;targetRoot:string;targetDataRoot:string}):Promise<ZCodePreparedTargetContinuity>{
  guard.assertHost();
  if(process.platform!=='darwin')throw Error('ZCode Host 接续当前仅限已核实的 Mac 同机更新');
  const roots=await Promise.all([options.sourceRoot,options.sourceDataRoot,options.targetRoot,options.targetDataRoot].map(canonicalRoot));
  const [sourceRoot,sourceDataRoot,targetRoot,targetDataRoot]=roots.map(root=>root.path);
  if(sourceRoot===targetRoot||sourceDataRoot===targetDataRoot)throw Error('ZCode 接续必须保留独立旧部署与旧资料');
  await guard.permissions(sourceDataRoot,true);await guard.permissions(targetDataRoot,true);
  const target=await inspectPreparedZCodeDeployment(targetRoot);
  if(!target)throw Error('候选缺少已封存的 ZCode Host；不能回退为写入迁移');
  const targetRegistration=await registrationSnapshot(targetRoot,targetDataRoot);
  if(!targetRegistration||sha(targetRegistration.bytes)!==target.manifestHash)throw Error('候选资料登记与已封存的 Host 不一致');
  const targetProfile=await accountReference(join(targetRoot,'.local',target.manifest.hostDirectory));
  const source=await registrationSnapshot(sourceRoot,sourceDataRoot);
  let sourceFingerprint:Awaited<ReturnType<typeof fingerprintDeployment>>|undefined,sourceProfile:Awaited<ReturnType<typeof accountReference>>|undefined;
  if(source){
    sourceFingerprint=source.prepared?await fingerprintDeployment(sourceRoot,source.manifest):await fingerprintMaintenanceZCodeSource(sourceRoot,source.manifest);
    if(!sourceFingerprint.matches)throw Error('ZCode 旧部署已变化，不能接续旧引用');
    sourceProfile=await accountReference(join(sourceRoot,'.local',source.manifest.hostDirectory));
    if(sourceProfile.path!==targetProfile.path||!sameDirectory(sourceProfile.identity,targetProfile.identity))throw Error('候选 ZCode Host 的隔离账号引用与原部署不一致');
  }
  // Re-read the guarded discovery, including primary precedence and the exact
  // current source/dependency fingerprint. JSON never becomes an execution pass.
  const finalSource=await registrationUnchanged(sourceRoot,sourceDataRoot,source);
  if(sourceFingerprint&&finalSource?.fingerprint!==sourceFingerprint.fingerprint)throw Error('ZCode 旧部署指纹在接续期间发生变化');
  const finalTarget=await inspectPreparedZCodeDeployment(targetRoot);
  if(!finalTarget||finalTarget.manifestHash!==target.manifestHash||finalTarget.fingerprint!==target.fingerprint)throw Error('候选 ZCode Host 在接续期间发生变化');
  // finalTarget already rechecked the complete exact policy, Host and dependency
  // fingerprint. Only re-read the precedence/identity snapshot here, rather
  // than parsing that same graph for a third time.
  await registrationBytesUnchanged(targetRoot,targetDataRoot,targetRegistration);
  for(const profile of [targetProfile,...(sourceProfile?[sourceProfile]:[])]){
    if(await realpath(profile.path)!==profile.path||!sameDirectory(profile.identity,await lstat(profile.path)))throw Error('ZCode 隔离账号引用在接续期间发生变化');
    await guard.permissions(profile.path,true);
  }
  for(const root of roots)await rootUnchanged(root);
  return {version:1,status:'prepared-target',...(source?{sourcePrepared:source.prepared,sourceDeploymentFingerprint:sourceFingerprint!.fingerprint}:{}),
    targetPrepared:true,hostDirectory:target.manifest.hostDirectory,targetDeploymentFingerprint:target.fingerprint,
    targetWritten:false,profileCopied:false,executable:false,previousHostStopped:false,requiresCheck:true,
    accountReference:source?'matched':'source-unavailable',
    detail:source?'候选 Host 与原隔离账号引用已只读核对；原连接保留但必须重新检查，不继承执行许可。':'原部署没有可核对的 Host 登记；仅保留原连接与历史身份，候选 Host 尚未证明账号接续，必须重新检查。'};
}
export function zcodeProfileReference(source:string) {
  const file=ts.createSourceFile('start-host.mjs',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
  const paths:string[]=[];
  for(const statement of file.statements) if(ts.isVariableStatement(statement)&&
      (statement.declarationList.flags&ts.NodeFlags.Const)) {
    for(const declaration of statement.declarationList.declarations)
      if(ts.isIdentifier(declaration.name)&&declaration.name.text==='accountHostRoot'&&
        declaration.initializer&&ts.isStringLiteral(declaration.initializer)) paths.push(declaration.initializer.text);
  }
  if(paths.length!==1||!isAbsolute(paths[0]))throw Error('ZCode 旧启动器没有唯一固定的隔离账号引用');
  return join(resolve(paths[0]),'isolated-profile');
}
/** Generated from fixed reviewed code. Paths are JSON string literals, not
 * interpolated shell arguments; the account directory is referenced, not read.
 */
export function zcodeMigratedLauncher(platformRoot:string,accountProfile:string) {
  if(!isAbsolute(platformRoot)||!isAbsolute(accountProfile))throw Error('ZCode 迁移必须使用准确绝对路径');
  return `import { open, writeFile, readFile, unlink, mkdtemp, realpath, lstat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
process.umask(0o077);
const root=import.meta.dirname;
const platformRoot=${JSON.stringify(platformRoot)};
const accountHostRoot=${JSON.stringify(dirname(accountProfile))};
const startupId=process.env.RELAY_ZCODE_STARTUP_ID;
if(!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(startupId??''))throw Error('Host needs a supervised startup reservation');
const startupPath=join(root,'host-startup.json'),lockPath=join(root,'host-startup.lock');
const same=(a,b)=>['dev','ino','size','uid','gid','mode','nlink','ctimeMs','mtimeMs'].every(k=>a[k]===b[k]);
const sameRoot=(a,b)=>['dev','ino','birthtimeMs','uid','gid','mode'].every(k=>a[k]===b[k]);
const rootPin=await lstat(root);
if(!rootPin.isDirectory()||rootPin.isSymbolicLink()||rootPin.uid!==process.getuid()||(rootPin.mode&0o077)||await realpath(root)!==root)throw Error('Host startup root unavailable');
async function rootUnchanged(){if(!sameRoot(rootPin,await lstat(root))||await realpath(root)!==root)throw Error('Host startup root changed');}
async function readState(){
 await rootUnchanged();
 const a=await lstat(startupPath);
 if(!a.isFile()||a.isSymbolicLink()||a.nlink!==1||a.uid!==process.getuid()||(a.mode&0o077)||a.size>4096||await realpath(startupPath)!==startupPath)throw Error('Host startup fence unavailable');
 const fd=await open(startupPath,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{if(!same(a,await fd.stat()))throw Error('Host startup fence changed');const data=await fd.readFile();if(data.length>4096||!same(a,await fd.stat())||!same(a,await lstat(startupPath)))throw Error('Host startup fence changed');const row=JSON.parse(data.toString('utf8'));
  const keys=['format','id','phase','supervisorPid','launcherPid','childPid','parentStarted','childStarted','exitCode','exitSignal','requestedSignal'];
  if(!row||Object.keys(row).length!==keys.length||keys.some(k=>!Object.hasOwn(row,k))||row.format!==1||row.id!==startupId||!['starting','ready','unknown','closed'].includes(row.phase)||!Number.isSafeInteger(row.supervisorPid)||row.supervisorPid<2)throw Error('Host startup identity unavailable');await rootUnchanged();return {row,pin:a};
 }finally{await fd.close();}
}
async function changeState(change){
 let lock;for(let n=0;n<20;n++){try{lock=await open(lockPath,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);break;}catch(error){if(error.code!=='EEXIST'||n===19)throw Error('Host startup fence busy');await delay(25);}}
 if(!lock)throw Error('Host startup fence busy');const lockPin=await lock.stat();let dirty=false,complete=false;
 try{await lock.writeFile(JSON.stringify({ownerPid:process.pid}));await lock.sync();const current=await readState(),next=change(current.row);await rootUnchanged();const before=await lstat(startupPath);if(!same(current.pin,before))throw Error('Host startup fence replaced');const fd=await open(startupPath,constants.O_WRONLY|constants.O_NOFOLLOW);
  try{if(!same(before,await fd.stat())||!same(before,await lstat(startupPath))||before.nlink!==1||before.uid!==process.getuid()||(before.mode&0o077))throw Error('Host startup fence changed');await rootUnchanged();dirty=true;await fd.truncate(0);await fd.writeFile(JSON.stringify(next));await fd.sync();const after=await fd.stat();if(after.dev!==before.dev||after.ino!==before.ino||!same(after,await lstat(startupPath)))throw Error('Host startup fence changed after write');await rootUnchanged();}finally{await fd.close();}complete=true;
 }finally{await lock.close();if(complete||!dirty){await rootUnchanged();const at=await lstat(lockPath);if(at.dev!==lockPin.dev||at.ino!==lockPin.ino||at.nlink!==1||at.uid!==process.getuid())throw Error('Host startup lock changed');await unlink(lockPath);const fd=await open(root,constants.O_RDONLY);try{if(!sameRoot(rootPin,await fd.stat()))throw Error('Host startup root changed before sync');await fd.sync();}finally{await fd.close();}}}
}
await changeState(row=>{if(row.phase!=='starting'||row.supervisorPid!==process.ppid||row.launcherPid!==null||row.childPid!==null)throw Error('Host startup reservation mismatch');return {...row,launcherPid:process.pid};});
async function runtimeFile(name,append=false){
 await rootUnchanged();const path=join(root,name);let before;
 try{before=await lstat(path);if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1||before.uid!==process.getuid()||(before.mode&0o077)||await realpath(path)!==path)throw Error('Host runtime file unsafe');}catch(error){if(error.code!=='ENOENT')throw error;}
 const fd=await open(path,constants.O_WRONLY|constants.O_NOFOLLOW|(append?constants.O_APPEND:0)|(before?0:constants.O_CREAT|constants.O_EXCL),0o600);
 try{const actual=await fd.stat();if(!actual.isFile()||actual.nlink!==1||actual.uid!==process.getuid()||(actual.mode&0o077)||before&&!same(before,actual)||!same(actual,await lstat(path)))throw Error('Host runtime file replaced');await rootUnchanged();return fd;}catch(error){await fd.close();throw error;}
}
async function runtimeWrite(name,bytes){const fd=await runtimeFile(name);try{await fd.truncate(0);await fd.writeFile(bytes);await fd.sync();}finally{await fd.close();}await rootUnchanged();}
const profile=join(accountHostRoot,'isolated-profile');
const profileStat=await lstat(profile);
if(!profileStat.isDirectory()||profileStat.isSymbolicLink()||(profileStat.mode&0o077)||profileStat.uid!==process.getuid?.()||await realpath(profile)!==profile)throw Error('Host isolated profile unavailable');
const workspace=await realpath(await mkdtemp(join(tmpdir(),'relay-zcode-host-empty-')));
await runtimeWrite('host-workspace.json',JSON.stringify({workspacePath:workspace}));
const token=randomBytes(32).toString('hex');
await runtimeWrite('host-access-token',token);
const log=await runtimeFile('host.log',true);
const child=spawn(process.execPath,[join(root,'packages/server/dist/entry-http.js')],{
  cwd:workspace,env:{HOME:profile,ZCODE_DATA_BASE_DIR:profile,ZCODE_HOME:join(profile,'.zcode'),
    PATH:'/usr/local/bin:/usr/bin:/bin',LANG:'zh_CN.UTF-8',NODE_ENV:'production',ZCODE_ENV:'production',OTEL_SDK_DISABLED:'true',
    RELAY_ZCODE_ISOLATED_RUNTIME:'1',RELAY_ZCODE_PLATFORM_ROOT:platformRoot,
    RELAY_ZCODE_PINNED_PROVIDER:join(root,'runtime/zcode-builtin.json'),
    ZCODE_SERVER_HOST:'127.0.0.1',PORT:'4329',ZCODE_SERVER_AUTH_TOKEN:token,ZCODE_SERVER_WORKSPACE:workspace,
    ZCODE_WEB_STATIC_ROOT:join(root,'packages/web/dist'),ZCODE_AGENT_SERVER_COMMAND:process.execPath,
    ZCODE_AGENT_SERVER_ARGS_JSON:JSON.stringify([join(root,'runtime/zcode.cjs'),'app-server','--stdio'])},
  stdio:['ignore',log.fd,log.fd]});
let requestedSignal=null,spawnFailed=false;
child.once('error',()=>{spawnFailed=true;process.exitCode=1;});
const recorded=(async()=>{if(!Number.isSafeInteger(child.pid))throw Error('Host child did not start');await runtimeWrite('host-process.json',JSON.stringify({pid:child.pid,port:4329}));await changeState(row=>{if(row.launcherPid!==process.pid||row.phase!=='starting')throw Error('Host startup reservation changed');return {...row,childPid:child.pid};});})();
void recorded.catch(()=>{process.exitCode=1;});
child.once('close',(code,signal)=>{void (async()=>{
 try{await recorded;await changeState(row=>{if(row.launcherPid!==process.pid||row.childPid!==child.pid||row.phase==='closed')throw Error('Host close identity mismatch');return {...row,phase:'closed',exitCode:Number.isInteger(code)&&code>=0&&code<=255?code:null,exitSignal:signal??null,requestedSignal};});
  process.exitCode=!spawnFailed&&(code===0||requestedSignal!==null&&signal===requestedSignal)?0:(Number.isInteger(code)&&code>0&&code<=255?code:1);
 }catch{process.exitCode=1;}finally{await log.close();}
 })();});
for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>{if(requestedSignal!==null)return;requestedSignal=signal;if(child.exitCode===null&&child.signalCode===null&&!spawnFailed)child.kill(signal);});
`;
}
export async function migrateZCodeHost(options:{sourceRoot:string;sourceDataRoot:string;targetRoot:string;targetDataRoot:string;hostDirectory:string;resume?:true}):Promise<ZCodeHostMigrationResult> {
  guard.assertHost();
  if(process.platform!=='darwin')throw Error('ZCode Host 迁移当前仅限已核实的 Mac 同机更新');
  const {hostDirectory}=options;
  if(!/^zcode-host-[A-Za-z0-9-]+$/.test(hostDirectory))throw Error('ZCode 新 Host 名称无效');
  const [sourceRoot,sourceDataRoot,targetRoot,targetDataRoot]=await Promise.all(
    [options.sourceRoot,options.sourceDataRoot,options.targetRoot,options.targetDataRoot].map(async path=>{
      const absolute=resolve(path);if(!isAbsolute(path)||await realpath(absolute)!==absolute)throw Error('ZCode 迁移路径不能是链接或相对路径');
      return absolute;
    }));
  if(sourceRoot===targetRoot||sourceDataRoot===targetDataRoot)throw Error('ZCode 迁移必须保留独立旧部署与旧资料');
  await guard.permissions(sourceDataRoot,true);await guard.permissions(targetDataRoot,true);
  // A prepared program is immutable. Even an old caller must take the read-only
  // path rather than copying another Host or changing sealed source inventory.
  if(await inspectPreparedZCodeDeployment(targetRoot))return inspectZCodePreparedTargetContinuity({sourceRoot,sourceDataRoot,targetRoot,targetDataRoot});
  const source=await registrationSnapshot(sourceRoot,sourceDataRoot);
  if(!source)throw Error('ZCode 旧部署登记缺失，不能迁移旧 Host');
  const sourceManifest=source.manifest;
  const oldFingerprint=source.prepared?await fingerprintDeployment(sourceRoot,sourceManifest):await fingerprintMaintenanceZCodeSource(sourceRoot,sourceManifest);
  if(!oldFingerprint.matches)throw Error('ZCode 旧部署已变化，不能迁移旧验收');
  const oldHost=join(sourceRoot,'.local',sourceManifest.hostDirectory);
  if(await realpath(oldHost)!==oldHost)throw Error('ZCode 旧 Host 根目录不能是链接');
  const dependencyAudit=await assets.verifyZCodeDependencyInventory(oldHost);
  await checkedZCodeBinary(oldHost);
  // Bundled upstream guards may only be reused when their actual reviewed
  // platform inputs are semantically unchanged. No stale bundle silently wins.
  let rebuild=false;
  const changedBoundaries:string[]=[];
  for(const path of boundarySources) {
    const old=agentPolicySource(path,(await assets.readAsset(join(sourceRoot,path),2*1024*1024)).toString('utf8')).text;
    const current=agentPolicySource(path,(await assets.readAsset(join(targetRoot,path),2*1024*1024)).toString('utf8')).text;
    if(old!==current) {
      if(path!=='scripts/zcode-host-transport-entry.ts'||!reviewedZCodeTransportDelta(
          (await assets.readAsset(join(sourceRoot,path),2*1024*1024)).toString('utf8'),
          (await assets.readAsset(join(targetRoot,path),2*1024*1024)).toString('utf8'),
          (await assets.readAsset(join(targetRoot,'apps/worker/src/zcode-host-errors.ts'),32768)).toString('utf8')))
        changedBoundaries.push(path);
      else rebuild=true;
    }
  }
  const accountProfile=zcodeProfileReference((await assets.readAsset(join(oldHost,'start-host.mjs'),32768)).toString('utf8'));
  if(await realpath(accountProfile)!==accountProfile)throw Error('ZCode 隔离账号引用不能是链接');
  await guard.permissions(accountProfile,true);
  const profileStat=await lstat(accountProfile);
  if(!profileStat.isDirectory()||profileStat.isSymbolicLink())throw Error('ZCode 隔离账号目录不可用');
  const newHost=join(targetRoot,'.local',hostDirectory),prefix=`.local/${hostDirectory}`;
  if(changedBoundaries.length) {
    // A recognized build incompatibility is the only non-fatal outcome. Still
    // validate process ownership and recheck registered bytes before returning;
    // malformed files, unsafe profiles and unknown processes remain errors.
    for(const path of [newHost,join(targetDataRoot,'zcode-host-deployment.json')]) {
      try{await lstat(path);throw Error('候选已有 Host 文件或登记；不能作为未写入预检继续');}
      catch(error:any){if(error.code!=='ENOENT')throw error;}
    }
    const previousHost=await inspectRegisteredZCodeHost({sourceRoot,dataRoot:sourceDataRoot});
    if((await registrationUnchanged(sourceRoot,sourceDataRoot,source))?.fingerprint!==oldFingerprint.fingerprint)
      throw Error('ZCode 旧登记在预检期间发生变化');
    return {version:1,status:'requires-rebuild',phase:'preflight',code:'builtin-boundary-rebuild-required',
      sourcePrepared:source.prepared,sourceDeploymentFingerprint:oldFingerprint.fingerprint,changedBoundaries,
      profileCopied:false,executable:false,targetWritten:false,previousHostStopped:false,previousHost,
      detail:'ZCode Host 内置边界或通信入口已变化，需要重新构建后核对；原连接和隔离账号引用保留，当前不可执行'};
  }
  // Copying/stopping the Host retains the global strict idle requirement. Only
  // the zero-write, zero-stop incompatibility result uses product-scoped reads.
  await assertZCodeHostMaintenanceIdle(sourceDataRoot);
  await mkdir(join(targetRoot,'.local'),{recursive:true,mode:0o700});
  if(await realpath(join(targetRoot,'.local'))!==join(targetRoot,'.local'))throw Error('ZCode 新 Host 父目录不能是链接');
  await guard.permissions(join(targetRoot,'.local'),true);
  try{await mkdir(newHost,{mode:0o700});}
  catch(error:any){
    if(error.code!=='EEXIST'||options.resume!==true)throw error;
    if(await realpath(newHost)!==newHost)throw Error('不接管其他候选目录');
    await guard.permissions(newHost,true);
    for(const path of [join(targetDataRoot,'zcode-host-deployment.json'),
        ...['host-process.json','host-workspace.json','host-access-token','host.log','host-startup.json','host-startup.lock','isolated-profile'].map(name=>join(newHost,name))]) {
      try{await lstat(path);throw Error('候选已有登记或运行状态，先查看原结果；不重复维护');}
      catch(error:any){if(error.code!=='ENOENT')throw error;}
    }
  }
  let clonedFiles=0,copiedFiles=0,logicalBytes=0,assetCount=0;
  async function copy(relative:string,expected?:string,max=20*1024*1024) {
    const source=join(oldHost,relative),target=join(newHost,relative);
    const bytes=await assets.readAsset(source,max);
    if(expected&&sha(bytes)!==expected)throw Error('ZCode 迁移源资产与登记不一致');
    await mkdir(dirname(target),{recursive:true,mode:0o700});
    if(options.resume===true) {
      try {
        await lstat(target);
        if(relative==='relay-host-client.mjs'&&rebuild) {
          const st=await lstat(target);if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||await realpath(target)!==target)throw Error('候选桥接冲突，未接管');
          await guard.permissions(target,false);
        }else if(sha(await assets.readAsset(target,max))!==sha(bytes))throw Error('候选已有不同文件，未覆盖');
        logicalBytes+=bytes.length;assetCount++;return;
      }catch(error:any){if(error.code!=='ENOENT')throw error;}
    }
    try {
      await copyFile(source,target,constants.COPYFILE_EXCL|constants.COPYFILE_FICLONE_FORCE);clonedFiles++;
    }catch(error:any) {
      if(!['ENOTSUP','EOPNOTSUPP','EINVAL','ENOSYS','EXDEV'].includes(error.code))throw error;
      await copyFile(source,target,constants.COPYFILE_EXCL);copiedFiles++;
    }
    if(sha(await assets.readAsset(target,max))!==sha(bytes))throw Error('ZCode 迁移副本字节不一致');
    logicalBytes+=bytes.length;assetCount++;
  }
  const registeredHostFiles=sourceManifest.files.filter(f=>f.path.startsWith(`.local/${sourceManifest.hostDirectory}/`)&&!f.path.endsWith('/start-host.mjs')).map(f=>({
    relative:f.path.slice(`.local/${sourceManifest.hostDirectory}/`.length),hash:f.hash}));
  for(const file of registeredHostFiles) {
    if(file.relative==='dependency-files.json')continue;
    await copy(file.relative,file.hash);
  }
  for(const file of dependencyAudit.inventory.files) {
    if('hash' in file)await copy(file.path,file.hash);
    else {
      await mkdir(dirname(join(newHost,file.path)),{recursive:true,mode:0o700});
      try{await symlink(file.link,join(newHost,file.path));}
      catch(error:any){if(error.code!=='EEXIST'||options.resume!==true||await (await import('node:fs/promises')).readlink(join(newHost,file.path))!==file.link)throw error;}
      assetCount++;
    }
  }
  // Notice material is public and keeps upstream attribution with the runtime.
  for(const file of ['LICENSE','NOTICE.md','THIRD-PARTY-NOTICES.md','dependency-files.json'])
    await copy(file,file==='dependency-files.json'?dependencyAudit.inventoryHash:undefined,2*1024*1024);
  const launcher=zcodeMigratedLauncher(targetRoot,accountProfile),launcherPath=join(newHost,'start-host.mjs');
  try{await writeFile(launcherPath,launcher,{flag:'wx',mode:0o600});}
  catch(error:any){if(error.code!=='EEXIST'||options.resume!==true||sha(await assets.readAsset(launcherPath,32768))!==sha(launcher))throw error;}
  const transportRebuild=rebuild?await rebuildZCodeTransport({platformRoot:targetRoot,hostRoot:newHost,
    publicSdkRoot:dirname(accountProfile)}):undefined;
  await assets.verifyZCodeDependencyInventory(newHost);await checkedZCodeBinary(newHost);
  if((await registrationUnchanged(sourceRoot,sourceDataRoot,source))?.fingerprint!==oldFingerprint.fingerprint)
    throw Error('ZCode 旧登记在迁移期间发生变化');
  const sourceInputs=new Set(sourceManifest.files.filter(f=>!f.path.startsWith('.local/')&&f.path!=='scripts/backup.ts').map(f=>f.path));
  for(const path of [...zcodeExecutionSources,'apps/worker/src/native-proof-compatibility.ts','apps/worker/src/zcode-host-assets.ts',
      ...(rebuild?['apps/worker/src/zcode-host-errors.ts']:[]),...boundarySources])sourceInputs.add(path);
  const policy=await agentPolicyDependencies(targetRoot,'zcode');
  const newManifest=deploymentSchema.parse({version:2,policyContract:policy.contract,policyHash:policy.policyHash,hostDirectory,
    files:[...registeredHostFiles.map(f=>`${prefix}/${f.relative}`),`${prefix}/start-host.mjs`,`${prefix}/dependency-files.json`,...sourceInputs]
      .filter((path,index,list)=>list.indexOf(path)===index).map(path=>({path,hash:'0'.repeat(64)}))});
  const registration=await fingerprintDeployment(targetRoot,newManifest);
  const deploymentFile=join(targetDataRoot,'zcode-host-deployment.json');
  const previousHostStop=await stopRegisteredZCodeHost({sourceRoot,dataRoot:sourceDataRoot});
  await writeFile(deploymentFile,JSON.stringify({...newManifest,files:registration.entries},null,2),{flag:'wx',mode:0o600});
  return {version:1,status:'migrated',hostDirectory,sourcePrepared:source.prepared,sourceDeploymentFingerprint:oldFingerprint.fingerprint,targetDeploymentFingerprint:registration.fingerprint,
    assetCount,logicalBytes,clonedFiles,copiedFiles,profileCopied:false,executable:false,deploymentFile,previousHostStop,
    ...(transportRebuild?{transportRebuild}:{})};
}
