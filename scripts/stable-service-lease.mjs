/** One source lease spans fresh resolution, actual startup and service exit.
 * Persistent unknown owners are never stolen or treated as a stopped service. */
import {constants} from 'node:fs';
import {lstat,mkdir,open,realpath,rename,rmdir,unlink} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import {dirname,isAbsolute,join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {spawn} from 'node:child_process';
import {userInfo} from 'node:os';

const name='.local/stable-service-upgrade.lock',marker='.local/stable-service-handoff.json',recoveryName='.local/stable-service-lease-recovery.lock';
// No JSON record, copied method, or disk receipt can mint this process-local
// authority. Child authority is minted only after this module's private IPC go.
const launchAuthorities=new WeakMap(),maintenanceAuthorities=new WeakMap();
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const uuid=value=>typeof value==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
const digest=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const pid=value=>Number.isSafeInteger(value)&&value>0&&value<=2147483647;
const absolute=value=>typeof value==='string'&&isAbsolute(value)&&resolve(value)===value&&!/[\x00-\x1f\x7f]/.test(value);
const exact=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
const same=(a,b)=>['dev','ino','size','mode','nlink','uid','gid','mtimeMs','ctimeMs'].every(key=>a[key]===b[key]);
export const stableServiceLeaseFailure='日常启动或维护租约未安全释放；请查看准确租约，不重复启动、接续或清理未知进程';
const fail=()=>{throw Error(stableServiceLeaseFailure);};
export async function assertStableServiceLaunchLease(projectRoot,lease) {
  const check=launchAuthorities.get(lease);if(!check)fail();await check(projectRoot);
}
/** An observation of our actual held maintenance lease, never a saved permit. */
export async function assertStableServiceMaintenanceLease(projectRoot,lease,expectedOperationId) {
  const authority=maintenanceAuthorities.get(lease);if(!authority)fail();await authority.check(projectRoot,expectedOperationId);
}
/** Internal scoped exclusion. It shares the lease's synchronous mutation gate;
 * a concurrent release/update is refused in either order, never queued. */
export async function withStableServiceMaintenanceLease(projectRoot,lease,expectedOperationId,action) {
  const authority=maintenanceAuthorities.get(lease);if(!authority||typeof action!=='function')fail();
  return authority.run(projectRoot,expectedOperationId,action);
}
const hostSettings=['RELAY_SERVICE_MODE','RELAY_PUBLIC_ORIGIN','RELAY_TRUSTED_PROXY_IPS','RELAY_LOCAL_COOKIE_SCOPE',
  'RELAY_MAX_ACCOUNTS','RELAY_MAX_PROJECT_MEMBERS','RELAY_MAX_GROUP_MEMBERS','RELAY_CODEX_BIN','RELAY_HERMES_BIN','RELAY_ZCODE_PINNED_PROVIDER','TONGZHOU_BACKUP_RECEIPTS_CONFIG',
  'HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY','http_proxy','https_proxy','all_proxy','no_proxy'];
/** Known classic host settings only; values stay in memory, never a receipt or
 * log. This describes the checked C41/current startup contract, not future apps. */
export function stableServiceEnvironment(selection,runtime,inherited=process.env,account=userInfo()) {
  if(!absolute(runtime)||!absolute(selection.sourceDirectory)||!absolute(selection.dataDirectory))fail();
  for(const key of Object.keys(inherited))if(key.startsWith('RELAY_')&&!hostSettings.includes(key)&&!(key==='RELAY_TEST_MODE'&&inherited[key]==='0'))fail();
  const temporary=join(selection.dataDirectory,'tmp'),env={HOME:account.homedir,USER:account.username,LOGNAME:account.username,
    PATH:[dirname(runtime),'/usr/bin','/bin','/usr/sbin','/sbin','/opt/homebrew/bin','/usr/local/bin',join(account.homedir,'.local/bin')].join(':'),
    TMPDIR:temporary,TMP:temporary,TEMP:temporary,LANG:'en_US.UTF-8',NODE_NO_WARNINGS:'1',
    TSX_TSCONFIG_PATH:join(selection.sourceDirectory,'tsconfig.json'),RELAY_DATA_DIR:selection.dataDirectory,RELAY_TEST_MODE:'0',PORT:'4317'};
  for(const key of hostSettings)if(inherited[key]!==undefined) {
    const value=inherited[key];if(typeof value!=='string'||value.length>8192||/[\x00-\x1f\x7f]/.test(value))fail();
    env[key]=value;
  }
  return env;
}
async function rootPath(root,allowMissingLocal=false,permissionAudit) {
  if(!absolute(root)||process.platform==='win32'&&!permissionAudit)fail();
  for(let path=root;;path=dirname(path)) {
    const stat=await lstat(path);
    if(!stat.isDirectory()||stat.isSymbolicLink()||await realpath(path)!==path)fail();
    if(path===root&&!permissionAudit&&(stat.uid!==process.getuid?.()||stat.mode&0o022))fail();
    if(dirname(path)===path)break;
  }
  if(permissionAudit)await permissionAudit(root,false);
  const local=join(root,'.local');let info;
  try{info=await lstat(local);}catch(error){if(allowMissingLocal&&error.code==='ENOENT')return root;throw error;}
  if(!info.isDirectory()||info.isSymbolicLink()||!permissionAudit&&(info.uid!==process.getuid?.()||info.mode&0o022)||await realpath(local)!==local)fail();
  if(permissionAudit)await permissionAudit(local,false);
  return root;
}
async function sync(path){const fd=await open(path,constants.O_RDONLY);try{await fd.sync();}finally{await fd.close();}}
async function read(root,optional=false,permissionAudit) {
  const path=join(root,name);let info;
  try{info=await lstat(path);}catch(error){if(optional&&error.code==='ENOENT')return;throw error;}
  if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1||info.size>8192||!permissionAudit&&(info.uid!==process.getuid?.()||info.mode&0o077))fail();
  if(permissionAudit)await permissionAudit(path,true);
  const fd=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
  try {
    if(!same(info,await fd.stat()))fail();const bytes=await fd.readFile();
    if(bytes.length>8192||!same(info,await fd.stat())||!same(info,await lstat(path)))fail();
    let value;try{value=JSON.parse(bytes.toString('utf8'));}catch{value=null;}
    return {value,hash:hash(bytes),stat:info};
  }finally{await fd.close();}
}
function record(value) {
  if(!exact(value,['format','schemaVersion','leaseId','operationId','purpose','projectRoot','ownerPid','ownerUid','phase','childPid','selectionHash','dataDirectory','createdAt'])||
    value.format!=='tongzhou-stable-service-lease'||value.schemaVersion!==1||!uuid(value.leaseId)||!uuid(value.operationId)||
    !['launch','adopt','switch'].includes(value.purpose)||!absolute(value.projectRoot)||!pid(value.ownerPid)||value.ownerUid!==(process.getuid?.()??0)||
    !['held','child-registered','running','child-exited'].includes(value.phase)||!(value.childPid===null||pid(value.childPid))||
    !(value.selectionHash===null||digest(value.selectionHash))||!(value.dataDirectory===null||absolute(value.dataDirectory))||
    typeof value.createdAt!=='string'||!Number.isFinite(Date.parse(value.createdAt)))fail();
  if(value.purpose!=='launch'&&(value.phase!=='held'||value.childPid!==null||value.selectionHash!==null||value.dataDirectory!==null))fail();
  if(value.purpose==='launch'&&((value.phase==='held')!==(value.childPid===null)||value.childPid!==null&&(!value.selectionHash||!value.dataDirectory)||value.phase==='held'&&(value.selectionHash!==null||value.dataDirectory!==null)))fail();
  return value;
}
async function publish(root,value,expected,permissionAudit) {
  const path=join(root,name),temporary=join(root,'.local',`.stable-lease-${randomUUID()}.tmp`);
  const output=await open(expected?temporary:path,'wx',0o600);
  try{await output.writeFile(JSON.stringify(value)+'\n');await output.sync();}finally{await output.close();}
  try {
    if(expected) {
      const current=await read(root,false,permissionAudit);
      if(current.hash!==expected.hash||!same(current.stat,expected.stat))fail();
      await rename(temporary,path);
    }
    if(process.platform!=='win32')await sync(join(root,'.local'));return await read(root,false,permissionAudit);
  }finally{if(expected)try{await unlink(temporary);}catch(error){if(error.code!=='ENOENT')throw error;}}
}
async function absentMarker(root) {
  try{await lstat(join(root,marker));fail();}catch(error){if(error.code!=='ENOENT')throw error;}
}
async function absentRecovery(root) {
  try{await lstat(join(root,recoveryName));fail();}catch(error){if(error.code!=='ENOENT')throw error;}
}
function stateOf(processId) {
  if(processId===null)return 'absent';
  try{process.kill(processId,0);return 'present';}catch(error){return error.code==='ESRCH'?'exited':'unknown';}
}
export async function inspectStableServiceLease(projectRoot) {
  await rootPath(projectRoot);
  try{await lstat(join(projectRoot,recoveryName));return {state:'unknown',reason:'recovery-in-progress'};}catch(error){if(error.code!=='ENOENT')throw error;}
  const file=await read(projectRoot,true);if(!file)return {state:'none'};
  let value;try{value=record(file.value);if(value.projectRoot!==projectRoot)fail();}catch{return {state:'unknown',leaseHash:file.hash,reason:'unrecognized-record'};}
  const ownerState=stateOf(value.ownerPid),childState=stateOf(value.childPid);
  return {state:ownerState==='present'?'held':'unknown',leaseHash:file.hash,lease:value,ownerState,childState};
}
/** No automatic stale-lock recovery, including for the same operation. */
export async function acquireStableServiceLease(projectRoot,{purpose,operationId=randomUUID()}={},permissionAudit) {
  // The optional existing resolver ACL contract is an internal Windows fixture
  // seam. No shipped CLI/environment or native adoption selects it.
  if(permissionAudit!==undefined&&(typeof permissionAudit!=='function'||purpose!=='switch'))fail();
  if(purpose==='launch') {
    await rootPath(projectRoot,true);
    try{await mkdir(join(projectRoot,'.local'),{mode:0o700});}catch(error){if(error.code!=='EEXIST')throw error;}
  }
  await rootPath(projectRoot,false,permissionAudit);
  if(!['launch','adopt','switch'].includes(purpose)||!uuid(operationId))fail();
  await absentRecovery(projectRoot);
  if(purpose==='launch'||purpose==='switch')await absentMarker(projectRoot);
  let value=record({format:'tongzhou-stable-service-lease',schemaVersion:1,leaseId:randomUUID(),operationId,purpose,projectRoot,
    ownerPid:process.pid,ownerUid:process.getuid?.()??0,phase:'held',childPid:null,selectionHash:null,dataDirectory:null,createdAt:new Date().toISOString()});
  const current=await publish(projectRoot,value,undefined,permissionAudit);
  try{await absentRecovery(projectRoot);}catch(error){
    const latest=await read(projectRoot,false,permissionAudit);if(latest.hash!==current.hash||!same(latest.stat,current.stat))fail();
    await unlink(join(projectRoot,name));if(process.platform!=='win32')await sync(join(projectRoot,'.local'));throw error;
  }
  return mintOwnedLease(projectRoot,current,permissionAudit);
}
// Acquire and explicit recovery mint the same private authority from an exact
// current disk snapshot. No receipt or copied method enters this constructor.
function mintOwnedLease(projectRoot,initial,permissionAudit) {
  let current=initial,value=record(initial.value),released=false,inflight=false,maintenanceActive=false;
  const purpose=value.purpose;
  const assertOwned=async()=>{
    await rootPath(projectRoot,false,permissionAudit);const file=await read(projectRoot,false,permissionAudit);
    if(released||file.hash!==current.hash||!same(file.stat,current.stat)||JSON.stringify(record(file.value))!==JSON.stringify(value)||value.ownerPid!==process.pid)fail();
    return file;
  };
  const mutate=async action=>{
    // Set synchronously before the first await. Two release/update calls may
    // never both pass a read check and later unlink a replacement lease.
    if(inflight||released)fail();inflight=true;try{return await action();}finally{inflight=false;}
  };
  const update=async changes=>{await assertOwned();const next=record({...value,...changes}),published=await publish(projectRoot,next,current,permissionAudit);value=next;current=published;};
  const lease=Object.freeze({
    get lease(){return Object.freeze({...value});},get leaseHash(){return current.hash;},async assertOwned(){if(inflight&&!maintenanceActive)fail();return assertOwned();},
    registerChild(childPid,selection){return mutate(async()=>{if(purpose!=='launch'||value.phase!=='held'||!pid(childPid))fail();await update({phase:'child-registered',childPid,selectionHash:hash(JSON.stringify(selection)),dataDirectory:selection.dataDirectory});});},
    running(){return mutate(async()=>{if(value.phase!=='child-registered')fail();await update({phase:'running'});});},
    childExited(){return mutate(async()=>{if(!['child-registered','running'].includes(value.phase))fail();await update({phase:'child-exited'});});},
    release(){return mutate(async()=>{await assertOwned();if(value.childPid!==null&&value.phase!=='child-exited')fail();await unlink(join(projectRoot,name));released=true;if(process.platform!=='win32')await sync(join(projectRoot,'.local'));});},
  });
  if(purpose==='launch')launchAuthorities.set(lease,async root=>{
    if(root!==projectRoot||inflight||released||value.phase!=='held')fail();
    await assertOwned();await absentRecovery(root);await absentMarker(root);
    if(inflight||released||value.phase!=='held')fail();
  });
  else {
    const checkHeld=async(root,operationId)=>{
      if(root!==projectRoot||!uuid(operationId)||operationId!==value.operationId||released||value.purpose!==purpose||value.phase!=='held'||value.childPid!==null)fail();
      await assertOwned();await absentRecovery(root);
      if(released||value.phase!=='held'||value.operationId!==operationId)fail();
    };
    maintenanceAuthorities.set(lease,{
      async check(root,operationId){if(inflight&&!maintenanceActive||released)fail();await checkHeld(root,operationId);if(inflight&&!maintenanceActive||released)fail();},
      run(root,operationId,action){return mutate(async()=>{
        let active=true;maintenanceActive=true;
        const check=async()=>{if(!active)fail();await checkHeld(root,operationId);if(!active)fail();};
        try{await check();return await action(check);}finally{active=false;maintenanceActive=false;}
      });},
    });
  }
  return lease;
}
async function offline(data) {
  if(data===null)return;
  for(const [relative,wal] of [['server.lock',false],['data/workbench.sqlite-wal',true]]) {
    try {const info=await lstat(join(data,relative));if(!wal||!info.isFile()||info.isSymbolicLink()||info.size>0)fail();}
    catch(error){if(error.code!=='ENOENT')throw error;}
  }
}
/** Explicit exact-CAS cleanup only. It sends no signal and never starts work. */
async function lockLeaseRecovery(projectRoot,leaseId,expectedLeaseHash) {
  const guard=join(projectRoot,recoveryName);await mkdir(guard,{mode:0o700});
  const before=await lstat(guard);if(!before.isDirectory()||before.isSymbolicLink()||before.mode&0o077||before.uid!==process.getuid?.()||await realpath(guard)!==guard)fail();
  const recoveryId=randomUUID(),receipt=join(guard,'owner.json'),bytes=Buffer.from(JSON.stringify({format:'tongzhou-stable-lease-recovery',schemaVersion:1,recoveryId,leaseId,expectedLeaseHash,ownerPid:process.pid,ownerUid:process.getuid?.(),projectRoot})+'\n');
  const output=await open(receipt,'wx',0o600);try{await output.writeFile(bytes);await output.sync();}finally{await output.close();}
  await sync(guard);await sync(join(projectRoot,'.local'));
  return async()=>{
    const current=await lstat(guard);if(!current.isDirectory()||current.isSymbolicLink()||current.ino!==before.ino||current.dev!==before.dev||current.uid!==before.uid||current.mode!==before.mode)fail();
    const input=await open(receipt,constants.O_RDONLY|constants.O_NOFOLLOW);
    try{const info=await input.stat();if(!info.isFile()||info.nlink!==1||info.mode&0o077||!Buffer.from(await input.readFile()).equals(bytes))fail();}finally{await input.close();}
    await unlink(receipt);await rmdir(guard);await sync(join(projectRoot,'.local'));
  };
}
export async function recoverStableServiceLease(projectRoot,leaseId,expectedLeaseHash) {
  await rootPath(projectRoot);if(!uuid(leaseId)||!digest(expectedLeaseHash))fail();
  const releaseGuard=await lockLeaseRecovery(projectRoot,leaseId,expectedLeaseHash);
  try {
    // The independent recovery mutex is held before the FIRST lease read, not
    // just the final hash check. A second recovery cannot carry an old read
    // across this unlink and delete a newly acquired launch lease (ABA).
    const file=await read(projectRoot),value=record(file.value);
    if(value.projectRoot!==projectRoot||value.leaseId!==leaseId||file.hash!==expectedLeaseHash||stateOf(value.ownerPid)!=='exited'||
      !['absent','exited'].includes(stateOf(value.childPid)))fail();
    await offline(value.dataDirectory);
    const current=await read(projectRoot);if(current.hash!==file.hash||!same(current.stat,file.stat))fail();
    await unlink(join(projectRoot,name));await sync(join(projectRoot,'.local'));
    return {state:'released',leaseId};
  }finally {await releaseGuard();}
}
/** Explicit handoff, never stale-lock stealing: the exact dead adopt owner is
 * replaced while the persistent recovery mutex excludes all modern entrants.
 * A failed publication/cleanup stays unknown; no lease is deleted or replayed. */
export async function recoverStableServiceMaintenanceLease(projectRoot,options) {
  if(!exact(options,['leaseId','expectedLeaseHash','operationId'])||!uuid(options.leaseId)||!digest(options.expectedLeaseHash)||!uuid(options.operationId))fail();
  const {leaseId,expectedLeaseHash,operationId}=options;
  await rootPath(projectRoot);
  const releaseGuard=await lockLeaseRecovery(projectRoot,leaseId,expectedLeaseHash);let publicationStarted=false;
  try {
    const file=await read(projectRoot),value=record(file.value);
    if(value.projectRoot!==projectRoot||value.leaseId!==leaseId||file.hash!==expectedLeaseHash||value.operationId!==operationId||
      value.purpose!=='adopt'||value.phase!=='held'||value.childPid!==null||value.selectionHash!==null||value.dataDirectory!==null||stateOf(value.ownerPid)!=='exited')fail();
    const next=record({...value,leaseId:randomUUID(),ownerPid:process.pid,createdAt:new Date().toISOString()});
    const current=await read(projectRoot);if(current.hash!==file.hash||!same(current.stat,file.stat)||stateOf(value.ownerPid)!=='exited')fail();
    publicationStarted=true;
    const published=await publish(projectRoot,next,current);
    // Removing this exact mutex is part of durable handoff. Once publication
    // starts any failure retains its uncertainty rather than a false permit.
    await releaseGuard();
    const latest=await read(projectRoot);if(latest.hash!==published.hash||!same(latest.stat,published.stat)||JSON.stringify(record(latest.value))!==JSON.stringify(next))fail();
    return mintOwnedLease(projectRoot,latest);
  }finally{if(!publicationStarted)await releaseGuard();}
}

/** The only shipped startup command: no cached selection or arbitrary command. */
export async function startStableService(projectRoot) {
  await (await import('./distribution/manifest.mjs')).verifyPinnedRuntime(process.execPath,`${process.platform}-${process.arch}`);
  const lease=await acquireStableServiceLease(projectRoot,{purpose:'launch'});let child,exited=false;
  try {
    const {resolveLeasedStableService}=await import('./resolve-stable-service.mjs');
    const selection=await resolveLeasedStableService(projectRoot,lease);await lease.assertOwned();await absentMarker(projectRoot);
    await offline(selection.dataDirectory);
    const env=stableServiceEnvironment(selection,process.execPath),temporary=env.TMPDIR;
    try{await mkdir(temporary,{mode:0o700});}catch(error){if(error.code!=='EEXIST')throw error;}
    const temp=await lstat(temporary);if(!temp.isDirectory()||temp.isSymbolicLink()||temp.uid!==process.getuid?.()||temp.mode&0o077||await realpath(temporary)!==temporary)fail();
    child=spawn(process.execPath,[fileURLToPath(import.meta.url),'child','--root',projectRoot,'--lease',lease.lease.leaseId],
      {cwd:selection.sourceDirectory,env,shell:false,detached:true,stdio:['inherit','inherit','inherit','ipc']});
    const completion=new Promise((accept,reject)=>{child.once('error',reject);child.once('exit',(code,signal)=>{exited=true;accept({code,signal});});});
    if(!pid(child.pid))await completion;
    await lease.registerChild(child.pid,selection);
    let stopping=false;
    const stop=signal=>{if(!exited&&!stopping){stopping=true;child.kill(signal);}};
    const interrupt=()=>stop('SIGINT'),terminate=()=>stop('SIGTERM');
    process.on('SIGINT',interrupt);process.on('SIGTERM',terminate);
    try {
      // No lease rename may race the child's strict bounded read after go.
      await lease.running();await lease.assertOwned();await absentMarker(projectRoot);
      await new Promise((accept,reject)=>child.send({start:lease.lease.leaseId},error=>error?reject(error):accept()));
      const result=await completion;await lease.childExited();
      const code=result.code??(result.signal==='SIGINT'?130:143);
      if(code!==0){process.stderr.write(stableServiceLeaseFailure+'\n');return code;}
      await offline(selection.dataDirectory);await lease.release();return 0;
    }finally{process.off('SIGINT',interrupt);process.off('SIGTERM',terminate);}
  }catch(error) {
    // Before IPC go, disconnect makes the bootstrap exit without importing the
    // selected program. After go, retain unknown until exact process recovery.
    if(child?.connected)child.disconnect();
    if(!child)await lease.release();
    throw error;
  }
}
async function childMain(projectRoot,leaseId) {
  if(!process.send||!process.connected||!uuid(leaseId))fail();
  process.channel?.ref();
  let authorized=false;
  process.on('disconnect',()=>{if(!authorized)process.exit(1);});
  await new Promise((accept,reject)=>{
    const expire=setTimeout(()=>reject(Error(stableServiceLeaseFailure)),30_000);expire.unref();
    process.once('message',value=>{clearTimeout(expire);if(!exact(value,['start'])||value.start!==leaseId)reject(Error(stableServiceLeaseFailure));else accept();});
  });
  await rootPath(projectRoot);const file=await read(projectRoot),value=record(file.value);
  if(value.projectRoot!==projectRoot||value.leaseId!==leaseId||value.purpose!=='launch'||value.ownerPid!==process.ppid||value.childPid!==process.pid||value.phase!=='running')fail();
  await absentMarker(projectRoot);
  await (await import('./distribution/manifest.mjs')).verifyPinnedRuntime(process.execPath,`${process.platform}-${process.arch}`);
  const authority=Object.freeze(Object.create(null));
  launchAuthorities.set(authority,async root=>{
    if(root!==projectRoot||!process.connected||process.ppid!==value.ownerPid)fail();
    await rootPath(root);await absentRecovery(root);
    const current=await read(root);
    if(current.hash!==file.hash||!same(current.stat,file.stat)||JSON.stringify(record(current.value))!==JSON.stringify(value)||value.phase!=='running'||value.childPid!==process.pid)fail();
    await absentMarker(root);
  });
  let selection;
  try{selection=await (await import('./resolve-stable-service.mjs')).resolveLeasedStableService(projectRoot,authority);}
  finally{launchAuthorities.delete(authority);}
  if(hash(JSON.stringify(selection))!==value.selectionHash)fail();
  const fresh=record((await read(projectRoot)).value);
  if(fresh.leaseId!==value.leaseId||fresh.ownerPid!==value.ownerPid||fresh.childPid!==process.pid||fresh.selectionHash!==value.selectionHash||fresh.phase!=='running')fail();
  await absentMarker(projectRoot);
  authorized=true;
  // Import no predecessor loader/application before the durable child receipt
  // and private IPC gate have both been checked inside the shared lease.
  try {
    await import(pathToFileURL(join(selection.sourceDirectory,'node_modules/tsx/dist/loader.mjs')).href);
    await import(pathToFileURL(join(selection.sourceDirectory,'apps/server/src/main.ts')).href);
  }finally{process.channel?.unref();}
}
async function runCli() {
    const [action,...args]=process.argv.slice(2);
    if(action==='start'&&args.length===2&&args[0]==='--root')process.exitCode=await startStableService(args[1]);
    else if(action==='child'&&args.length===4&&args[0]==='--root'&&args[2]==='--lease')await childMain(args[1],args[3]);
    else if(action==='inspect'&&args.length===2&&args[0]==='--root')console.log(JSON.stringify(await inspectStableServiceLease(args[1])));
    else if(action==='recover'&&args.length===6&&args[0]==='--root'&&args[2]==='--lease'&&args[4]==='--expected-lease')console.log(JSON.stringify(await recoverStableServiceLease(args[1],args[3],args[5])));
    else fail();
}
// Finish module evaluation before resolver imports our authority checker. The
// CLI work remains awaited inside runCli, including child lifetime and signals.
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))void runCli().catch(()=>{if(process.connected)process.disconnect();process.stderr.write(stableServiceLeaseFailure+'\n');process.exitCode=1;});
