/** Same-install continuity is deliberately separate from portable backup/restore.
 * It copies only platform-owned credentials and pinned Qoder files, never a HOME,
 * arbitrary runtime tree, pending execution permission, or a running ZCode Host.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { assertDevicePrivateDirectory, assertDevicePrivateFile, ensureDevicePrivateDirectory } from '../../apps/worker/src/device-private-storage.js';
import { readApiSecret } from '../../apps/worker/src/api-secrets.js';
import { readDeepSeekAccountSecret } from '../../apps/worker/src/deepseek-account-secrets.js';
import { windowsPowerShell51Context, windowsPowerShell51ModulePrelude } from '../../apps/worker/src/windows-powershell.js';
import { qoderRelease, qoderBinaryHash } from '../../apps/worker/src/qoder-process.js';
import { migrateZCodeHost, inspectZCodePreparedTargetContinuity, type ZCodeHostMigrationPreflight } from './zcode-host-migration.js';
import { readZCodeDeploymentRegistration } from '../../apps/worker/src/zcode-deployment.js';
import { fingerprintMaintenanceZCodeSource } from './legacy-zcode-deployment.js';
import { compatibleNativeDigest } from '../../apps/worker/src/native-proof-compatibility.js';
import { preserveZCodeUsageClient } from './zcode-usage-continuity.js';
import { inspectZCodePublisherSource, parseZCodePublisherSourceReference } from '../../apps/worker/src/zcode-publisher.js';
import { withZCodeRescueRegistrationProof, assertZCodeRescueRegistrationProof, type ZCodeRescueRegistrationProof } from './zcode-rescue-registration.js';

const exec = promisify(execFile), hash = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
export const ephemeralOAuthKinds = ['agent_oauth_client','agent_oauth_request','agent_oauth_code','agent_oauth_access','agent_oauth_refresh','agent_oauth_used_refresh'];
export interface UpgradeContinuity { mode: 'same-machine' | 'recheck'; preservedConnections: number; needsRecheck: string[]; detail: string }
export interface SameMachineHostRoots {sourceRoot:string;targetRoot:string;mode?:'legacy-migrate'|'sealed-candidate'|'source-only';rescueRegistrationProof?:ZCodeRescueRegistrationProof}
/** Inspection metadata only. No branch authorizes a registration write or use
 * of the original runtime/acceptance; data-primary still needs a live proof. */
export type SameSourceZCodeRescueInput={status:'not-required'}|{status:'missing'}|{
  status:'source-prepared'|'data-primary';registrationHash:string;sourceDeploymentFingerprint:string;fingerprintMode:'current'|'c41-historical'};

/** No hostname/environment fallback: an unavailable machine identity is unknown.
 * Bind the OS user AND this physical install path. Only a hash leaves this call.
 */
export async function installationMachineBinding(root: string): Promise<string | undefined> {
  try {
    let identity: string;
    if (process.platform === 'darwin') {
      const out = await exec('/usr/sbin/ioreg', ['-rd1','-c','IOPlatformExpertDevice'], { timeout: 5000, maxBuffer: 32768, env: { PATH:'/usr/bin:/bin' } });
      const uuid = /"IOPlatformUUID"\s*=\s*"([A-Fa-f0-9-]{36})"/.exec(out.stdout)?.[1];
      if (!uuid || !Number.isSafeInteger(process.getuid?.())) return;
      identity = `${uuid.toLowerCase()}:${process.getuid!()}`;
    } else if (process.platform === 'win32') {
      const {binary,env} = windowsPowerShell51Context();
      const out = await exec(binary, ['-NoLogo','-NoProfile','-NonInteractive','-Command', `${windowsPowerShell51ModulePrelude}\n$ErrorActionPreference='Stop'; [Console]::OutputEncoding=New-Object System.Text.UTF8Encoding($false); @{machine=(Get-ItemPropertyValue -LiteralPath 'HKLM:\\SOFTWARE\\Microsoft\\Cryptography' -Name MachineGuid); user=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value} | ConvertTo-Json -Compress`], { env, timeout: 10000, maxBuffer:4096, windowsHide:true });
      const v = JSON.parse(out.stdout.replace(/^\uFEFF/,''));
      if (typeof v.machine !== 'string' || !/^[a-f0-9-]{36}$/i.test(v.machine) || typeof v.user !== 'string' || !/^S-1-\d+(?:-\d+)+$/.test(v.user)) return;
      identity = `${v.machine.toLowerCase()}:${v.user}`;
    } else return;
    return hash(JSON.stringify(['tongzhou-install-owner-v1', process.platform, process.arch, identity, await realpath(root)]));
  } catch { return; }
}

type Row = {kind:string; id:string; body:string};
const currentConnectionKinds = ['agent_connection','runtime_selection','agent_gateway_connection','agent_gateway_enrollment','execution_device','device_pairing',...ephemeralOAuthKinds];
const oauthTokenKinds = ['agent_oauth_access','agent_oauth_refresh','agent_oauth_used_refresh'];
const maxFile = 32 * 1024 * 1024, maxFiles = 2048, maxProfileBytes = 64 * 1024 * 1024;

async function maybeStat(path:string) {
  try { return await lstat(path); } catch (e:any) { if(e.code==='ENOENT')return; throw e; }
}
async function preparedRegistrationExists(root:string) {
  if(await realpath(root)!==root)throw Error('ZCode 源码目录必须准确且不可为链接');
  const local=join(root,'.local'),stat=await maybeStat(local);
  if(!stat)return false;
  assertDevicePrivateDirectory(local);
  if(!stat.isDirectory()||stat.isSymbolicLink()||await realpath(local)!==local)throw Error('ZCode 源码登记父目录无效');
  return !!await maybeStat(join(local,'zcode-host-deployment.json'));
}
async function existingZCodeRegistration(sourceRoot:string,dataRoot:string) {
  // Probe only registration locations, never infer absence from a later read,
  // parse, permission or fingerprint failure of a registration that existed.
  if(!await maybeStat(join(dataRoot,'zcode-host-deployment.json'))&&!await preparedRegistrationExists(sourceRoot))return;
  return readZCodeDeploymentRegistration(sourceRoot,dataRoot);
}
async function assertZCodeRegistrationUnchanged(sourceRoot:string,dataRoot:string,before:Awaited<ReturnType<typeof existingZCodeRegistration>>) {
  const after=await existingZCodeRegistration(sourceRoot,dataRoot);
  if(!before&&!after)return;
  if(!before||!after||before.path!==after.path||before.prepared!==after.prepared||!before.bytes.equals(after.bytes))
    throw Error('ZCode 原登记在接续期间改变；未接续旧许可');
}
function selectedLocalZCode(c:{agent?:unknown;ownerId?:unknown;runtimeAcceptanceId?:unknown;deviceLocalConnectionId?:unknown;deviceId?:unknown;state?:unknown},owners:Set<string>) {
  return c.agent==='zcode'&&typeof c.ownerId==='string'&&owners.has(c.ownerId)&&!c.runtimeAcceptanceId&&
    !c.deviceLocalConnectionId&&c.deviceId==='local-mac'&&c.state==='enabled';
}
const sameDatabaseFile=(a:Stats,b:Stats)=>['dev','ino','size','uid','gid','mode','nlink','mtimeMs','ctimeMs']
  .every(key=>a[key as keyof Stats]===b[key as keyof Stats]);
async function databaseDigest(path:string,pin:Stats) {
  const fd=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
  try {
    if(!sameDatabaseFile(pin,await fd.stat()))throw Error('ZCode 救援预检数据库已替换');
    const sum=createHash('sha256');let size=0;
    for await(const bytes of fd.createReadStream({autoClose:false})){size+=bytes.length;if(size>pin.size)throw Error('ZCode 救援预检数据库在读取期间增长');sum.update(bytes);}
    if(size!==pin.size||!sameDatabaseFile(pin,await fd.stat())||!sameDatabaseFile(pin,await lstat(path)))
      throw Error('ZCode 救援预检数据库在读取期间变化');
    return sum.digest('hex');
  }finally{await fd.close();}
}
/** Read-only classification for a same-source rescue. Portable restore excludes
 * data registrations; this neither installs one nor proves offline/runtime
 * authority. The coordinator must still hold its quiescence/fence/lease. */
export async function inspectSameSourceZCodeRescueInput(sourceDataRoot:string,sourceRoot:string):Promise<SameSourceZCodeRescueInput> {
  const directoryPins:{path:string;pin:Stats}[]=[];
  const assertDirectory=async(path:string,pin?:Stats)=>{
    assertDevicePrivateDirectory(path);
    const current=await lstat(path);
    if(!current.isDirectory()||current.isSymbolicLink()||await realpath(path)!==path||pin&&
        ['dev','ino','birthtimeMs','uid','gid','mode'].some(key=>pin[key as keyof Stats]!==current[key as keyof Stats]))
      throw Error('ZCode 救援预检资料父目录身份变化或不安全');
    return current;
  };
  for(const path of [sourceDataRoot,join(sourceDataRoot,'data')])directoryPins.push({path,pin:await assertDirectory(path)});
  const assertDirectoriesUnchanged=async()=>{for(const entry of directoryPins)await assertDirectory(entry.path,entry.pin);};
  const path=join(sourceDataRoot,'data/workbench.sqlite'),before=await lstat(path);
  if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1||await realpath(path)!==path)
    throw Error('ZCode 救援预检数据库身份无效');
  assertDevicePrivateFile(path,before,Number.MAX_SAFE_INTEGER);
  const auxiliarySnapshot=async()=>{
    if(await maybeStat(path+'-journal'))throw Object.assign(Error('ZCode 救援预检不能忽略数据库日志；保留现场，不清理'),{code:'ERR_ZCODE_RESCUE_DATABASE_BUSY'});
    const records:({pin:Stats;digest:string}|undefined)[]=[];
    for(const suffix of ['-wal','-shm']) {
      const file=path+suffix,pin=await maybeStat(file);
      if(!pin){records.push(undefined);continue;}
      assertDevicePrivateFile(file,pin,32768);
      if(await realpath(file)!==file||(suffix==='-wal'?pin.size!==0:pin.size!==32768))
        throw Object.assign(Error('ZCode 救援预检不能忽略非空 WAL 或不明确的辅助文件；保留现场，不清理'),{code:'ERR_ZCODE_RESCUE_DATABASE_BUSY'});
      records.push({pin,digest:await databaseDigest(file,pin)});
    }
    return records;
  };
  // SQLite readOnly alone creates WAL/SHM files for a WAL-mode database.
  // immutable observes only an unchanged main file with no WAL frames. An
  // existing private 32KiB SHM index must remain byte-for-byte unchanged.
  const auxiliaries=await auxiliarySnapshot(),digest=await databaseDigest(path,before);
  const assertAuxiliariesUnchanged=async()=>{
    const fresh=await auxiliarySnapshot();
    if(auxiliaries.some((old,index)=>{const next=fresh[index];return !!old!==!!next||!!old&&!!next&&(!sameDatabaseFile(old.pin,next.pin)||old.digest!==next.digest);}))
      throw Error('ZCode 救援预检辅助文件在核对期间变化；保留现场，不清理');
  };
  await assertDirectoriesUnchanged();
  const db=new DatabaseSync(pathToFileURL(path).href+'?immutable=1&mode=ro',{readOnly:true});let selected=false;
  try {
    const users=db.prepare("SELECT id,json_extract(body,'$.disabledAt') AS disabledAt FROM objects WHERE kind='user'").all() as {id:string;disabledAt:unknown}[];
    const owners=new Set(users.filter(user=>!user.disabledAt).map(user=>user.id));
    // Only connection routing metadata, never credential fields or task text.
    const connections=db.prepare(`SELECT json_extract(body,'$.agent') AS agent,json_extract(body,'$.ownerId') AS ownerId,
      json_extract(body,'$.runtimeAcceptanceId') AS runtimeAcceptanceId,json_extract(body,'$.deviceLocalConnectionId') AS deviceLocalConnectionId,
      json_extract(body,'$.deviceId') AS deviceId,json_extract(body,'$.state') AS state FROM objects WHERE kind='agent_connection'`).all();
    selected=connections.some(c=>selectedLocalZCode(c,owners));
  }finally{db.close();}
  await assertAuxiliariesUnchanged();
  if(await databaseDigest(path,before)!==digest)
    throw Error('ZCode 救援预检数据库在读取期间变化');
  await assertAuxiliariesUnchanged();
  if(!selected){await assertDirectoriesUnchanged();return {status:'not-required'};}
  const registration=await existingZCodeRegistration(sourceRoot,sourceDataRoot);
  let input:SameSourceZCodeRescueInput={status:'missing'};
  if(registration) {
    const fingerprint=await fingerprintMaintenanceZCodeSource(sourceRoot,registration.manifest);
    if(!fingerprint.matches)throw Error('ZCode 原程序输入已改变；未接续救援副本');
    input={status:registration.prepared?'source-prepared':'data-primary',registrationHash:hash(registration.bytes),
      sourceDeploymentFingerprint:fingerprint.fingerprint,fingerprintMode:fingerprint.mode};
  }
  await assertDirectoriesUnchanged();
  await assertZCodeRegistrationUnchanged(sourceRoot,sourceDataRoot,registration);
  if(await databaseDigest(path,before)!==digest)throw Error('ZCode 救援预检数据库在核对期间变化');
  await assertAuxiliariesUnchanged();
  await assertDirectoriesUnchanged();
  return input;
}
function dataOnlyRescueUnsupported():never {
  throw Object.assign(Error('旧 ZCode 程序登记只在数据目录，救援副本无法准确接续；保留原版，需维护迁移'),{code:'ERR_ZCODE_DATA_ONLY_RESCUE_UNSUPPORTED'});
}
/** The ordinary two-argument precondition remains strict. Inspection metadata,
 * persisted receipts and an available helper cannot replace a live proof. */
export async function assertSameSourceZCodeRescueAvailable(sourceDataRoot:string,sourceRoot:string):Promise<void> {
  if((await inspectSameSourceZCodeRescueInput(sourceDataRoot,sourceRoot)).status==='data-primary')dataOnlyRescueUnsupported();
}
async function privateParents(root:string,path:string,executable=false) {
  for(let at=dirname(path);at!==dirname(root);at=dirname(at)) {
    if(executable&&at!==root&&process.platform!=='win32') {
      const st=await lstat(at);if(!st.isDirectory()||st.isSymbolicLink()||st.uid!==process.getuid!()||(st.mode&0o022))throw Error('升级运行时目录不安全');
    } else assertDevicePrivateDirectory(at);
    if(at===root)return;
  }
  throw Error('升级配置路径不在本机私有目录内');
}
async function copyPrivateFile(fromRoot:string,toRoot:string,relative:string,max:number,expectedHash?:string,executable=false) {
  const src=join(fromRoot,relative),dst=join(toRoot,relative),before=await lstat(src);
  await privateParents(fromRoot,src,executable);
  if(executable) {
    if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1||before.size>max||(process.platform!=='win32'&&(before.uid!==process.getuid!()||(before.mode&0o022))))throw Error('升级运行时文件不安全');
    if(process.platform==='win32')assertDevicePrivateFile(src,before,max);
  } else assertDevicePrivateFile(src,before,max);
  const input=await open(src,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
  let output;
  try {
    const actual=await input.stat();
    if(actual.ino!==before.ino||actual.dev!==before.dev||actual.size!==before.size)throw Error('升级配置在复制时改变');
    await ensureDevicePrivateDirectory(dirname(dst));
    output=await open(dst,'wx',executable?0o700:0o600);
    const sum=createHash('sha256'); let size=0;
    for await(const chunk of input.createReadStream({autoClose:false})) {
      size+=chunk.length;if(size>max)throw Error('升级配置超过复制上限');sum.update(chunk);await output.writeFile(chunk);
    }
    const after=await input.stat();
    if(size!==actual.size||after.size!==actual.size||after.mtimeMs!==actual.mtimeMs||after.ctimeMs!==actual.ctimeMs)throw Error('升级配置在复制时改变');
    if(expectedHash&&sum.digest('hex')!==expectedHash)throw Error('升级运行时与固定版本不一致');
    await output.sync();
    return size;
  } finally { await output?.close(); await input.close(); }
}

const secretReference=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
type SecretPin={relative:string;stat:Stats;digest:string;max:number};
type SelectedSecret={files:SecretPin[];validate:(root:string)=>Promise<unknown>};
function selectedLocalDSH(c:any,owners:Set<string>) {
  return c.agent==='deepseek-harness'&&owners.has(c.ownerId)&&c.executionKind==='native-agent'&&
    c.state==='enabled'&&c.deviceId==='local-mac'&&!c.deviceLocalConnectionId&&!c.runtimeAcceptanceId&&!c.runtimeCandidateFor;
}
/** Only selected ciphertexts are inspected. No directory listing, pending
 * authorization, desktop profile, account discovery or model call is needed. */
async function pinSecretFile(root:string,relative:string,max:number):Promise<SecretPin|undefined> {
  const path=join(root,relative),stat=await maybeStat(path);if(!stat)return;
  await privateParents(root,path);assertDevicePrivateFile(path,stat,max);
  const input=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
  try {
    if(!sameDatabaseFile(stat,await input.stat()))throw Error('升级凭据在核对时改变');
    const bytes=await input.readFile();
    try {
      if(bytes.length!==stat.size||bytes.length>max||!sameDatabaseFile(stat,await input.stat())||!sameDatabaseFile(stat,await lstat(path)))
        throw Error('升级凭据在核对时改变');
      return {relative,stat,digest:hash(bytes),max};
    }finally{bytes.fill(0);}
  }finally{await input.close();}
}
async function selectSecret(source:string,directory:'api-secrets'|'dsh-account-secrets',ref:string,
  validate:SelectedSecret['validate']):Promise<SelectedSecret|undefined> {
  if(!secretReference.test(ref))throw Error('原连接的凭据引用无效；未迁移或更换账号');
  const dir=join(source,directory),present=await maybeStat(dir);
  if(!present)return;
  assertDevicePrivateDirectory(dir);
  if(await realpath(dir)!==dir)throw Error('升级凭据目录不能是链接');
  const master=await pinSecretFile(source,`${directory}/master.key`,32);
  const ciphertext=await pinSecretFile(source,`${directory}/${ref}`,directory==='dsh-account-secrets'?16384:32768);
  if(!master||!ciphertext)return;
  // Authentication also verifies DSH's owner/original connection/vendor account
  // binding. Its returned token is neither retained nor logged.
  await validate(source);
  return {files:[master,ciphertext],validate};
}
async function copySelectedSecrets(source:string,target:string,secrets:SelectedSecret[]) {
  const files=new Map<string,SecretPin>();
  for(const secret of secrets)for(const pin of secret.files) {
    const previous=files.get(pin.relative);
    if(previous&&(!sameDatabaseFile(previous.stat,pin.stat)||previous.digest!==pin.digest))throw Error('升级凭据在选择期间改变');
    files.set(pin.relative,pin);
  }
  // Reject every destination collision before copying even the first secret.
  for(const pin of files.values()) {
    const dir=dirname(join(target,pin.relative));
    if(await maybeStat(dir)) {assertDevicePrivateDirectory(dir);if(await realpath(dir)!==dir)throw Error('目标凭据目录不能是链接');}
    if(await maybeStat(join(target,pin.relative)))throw Error('目标已有凭据，未覆盖；保留原版本和当前选择');
  }
  for(const pin of files.values())await copyPrivateFile(source,target,pin.relative,pin.max,pin.digest);
  for(const secret of secrets)await secret.validate(target);
  return async()=>{
    for(const pin of files.values()) {
      const current=await pinSecretFile(source,pin.relative,pin.max);
      if(!current||!sameDatabaseFile(pin.stat,current.stat)||pin.digest!==current.digest)throw Error('原凭据在升级期间改变；未切换版本');
      const copied=await pinSecretFile(target,pin.relative,pin.max);
      if(!copied||pin.digest!==copied.digest)throw Error('目标凭据在升级期间改变；未切换版本');
    }
    for(const secret of secrets)await secret.validate(target);
  };
}

/** A location only, never a source-verification receipt or in-progress mount.
 * Missing/offline image files do not cause login loss during an upgrade: the
 * next explicit preparation validates that image again before trusting it. */
async function preserveZCodePublisherReference(source:string,target:string) {
  const checkRoot=join(source,'proofs/zcode-publisher-check');
  const checkIdle=async()=>{
    if(await maybeStat(checkRoot)) {
      const status=await inspectZCodePublisherSource(source);
      if(status.cleanupRequired)throw Error('旧版 ZCode 来源检查正在进行或待清理；先核对原结果，未重复检查或迁移其状态');
    }
  };
  await checkIdle(); // A missing registration cannot erase an uncertain mount.
  const relative='proofs/zcode-publisher-source.json',path=join(source,relative),before=await maybeStat(path);
  if(!before)return;
  await privateParents(source,path);assertDevicePrivateFile(path,before,16384);
  const input=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
  let bytes:Buffer;
  try {
    const actual=await input.stat();
    if(actual.ino!==before.ino||actual.dev!==before.dev||actual.size!==before.size)throw Error('ZCode 来源位置在核对期间改变');
    bytes=await input.readFile();const after=await input.stat();
    if(bytes.length>16384||after.size!==actual.size||after.mtimeMs!==actual.mtimeMs||after.ctimeMs!==actual.ctimeMs)
      throw Error('ZCode 来源位置在核对期间改变');
    parseZCodePublisherSourceReference(bytes);
    await copyPrivateFile(source,target,relative,16384,hash(bytes));
    await checkIdle();
    await privateParents(source,path);
    const final=await lstat(path),opened=await input.stat();
    if(['dev','ino','size','mode','nlink','uid','gid','mtimeMs','ctimeMs'].some(key=>
      before[key as keyof typeof before]!==final[key as keyof typeof final]||before[key as keyof typeof before]!==opened[key as keyof typeof opened]))
      throw Error('ZCode 来源位置在升级期间改变；本次升级未提交');
    const fresh=Buffer.alloc(16385),read=await input.read(fresh,0,fresh.length,0);
    if(read.bytesRead!==bytes.length||!fresh.subarray(0,read.bytesRead).equals(bytes))throw Error('ZCode 来源位置内容在升级期间改变');
    const closed=await input.stat(),current=await lstat(path);
    if(['dev','ino','size','mode','nlink','uid','gid','mtimeMs','ctimeMs'].some(key=>
      before[key as keyof typeof before]!==closed[key as keyof typeof closed]||before[key as keyof typeof before]!==current[key as keyof typeof current]))
      throw Error('ZCode 来源位置在复核期间改变；本次升级未提交');
  }finally{await input.close();}
}

/** Small bounded private config tree only; sockets, links and live WAL refuse
 * the activation rather than silently producing a partly copied login profile. */
async function copyPrivateTree(fromRoot:string,toRoot:string,relative:string) {
  const source=join(fromRoot,relative);if(!await maybeStat(source))return false;
  let count=0,bytes=0;
  async function walk(rel:string) {
    const here=join(fromRoot,rel);assertDevicePrivateDirectory(here);
    const before=await lstat(here);await ensureDevicePrivateDirectory(join(toRoot,rel));
    for(const name of (await readdir(here)).sort()) {
      if(++count>maxFiles)throw Error('升级配置超过复制上限');
      const child=join(rel,name),info=await lstat(join(fromRoot,child));
      if(info.isSymbolicLink())throw Error('升级配置不接受链接');
      if(info.isDirectory())await walk(child);
      else {
        if((name.endsWith('-wal')&&info.size>0)||name.endsWith('.lock'))throw Error('升级配置仍在使用，请先正常关闭对应 Agent');
        if(bytes+info.size>maxProfileBytes)throw Error('升级配置超过复制上限');
        bytes+=await copyPrivateFile(fromRoot,toRoot,child,maxFile);
      }
    }
    const after=await lstat(here);if(before.mtimeMs!==after.mtimeMs||before.ino!==after.ino)throw Error('升级配置在复制时改变');
  }
  await walk(relative);return true;
}

/** The source is already offline and its portable backup verified. The target
 * is an unpublished restored copy. Every caller must prove same-install owner.
 * Native identities remain the OLD exact identities; startupCheck and execution
 * re-read current bytes/policy before the service can expose native operations.
 */
export async function preserveSameMachineConnections(source:string,target:string, rawHostRoots?:SameMachineHostRoots):Promise<UpgradeContinuity> {
  // The authority wrapper and every later branch must use the same routing
  // inputs, even if the caller changes its object while a proof check awaits.
  const hostRoots=rawHostRoots===undefined?undefined:Object.freeze({...rawHostRoots});
  const proof=hostRoots?.rescueRegistrationProof;
  if(proof!==undefined) {
    if(hostRoots?.mode!=='source-only')throw Error('ZCode 救援登记证明只用于同源救援接续');
    return withZCodeRescueRegistrationProof(proof,{sourceRoot:hostRoots.sourceRoot,sourceDataRoot:source,targetDataRoot:target},
      ()=>preserveSameMachineConnectionsImpl(source,target,hostRoots));
  }
  return preserveSameMachineConnectionsImpl(source,target,hostRoots);
}
async function preserveSameMachineConnectionsImpl(source:string,target:string, hostRoots?:SameMachineHostRoots):Promise<UpgradeContinuity> {
  if(hostRoots?.mode==='source-only'&&(hostRoots.sourceRoot!==hostRoots.targetRoot||
      await realpath(hostRoots.sourceRoot)!==hostRoots.sourceRoot||await realpath(target)!==target||await realpath(source)===target))
    throw Error('ZCode 救援接续只保留同一准确源码和独立恢复资料；不迁移 Host');
  const rescueInput=hostRoots?.mode==='source-only'?await inspectSameSourceZCodeRescueInput(source,hostRoots.sourceRoot):undefined;
  const assertRescueRegistration=async()=>{
    if(!rescueInput||!hostRoots)return;
    if(rescueInput.status==='data-primary') {
      if(!hostRoots.rescueRegistrationProof)dataOnlyRescueUnsupported();
      await assertZCodeRescueRegistrationProof(hostRoots.rescueRegistrationProof,{sourceRoot:hostRoots.sourceRoot,sourceDataRoot:source,targetDataRoot:target,
        registrationHash:rescueInput.registrationHash,sourceDeploymentFingerprint:rescueInput.sourceDeploymentFingerprint});
    } else {
      if(hostRoots.rescueRegistrationProof!==undefined)throw Error('ZCode 救援登记证明与当前原登记来源不一致');
      if(rescueInput.status!=='not-required') {
        const registration=await existingZCodeRegistration(hostRoots.sourceRoot,source);
        if(rescueInput.status==='missing'?!!registration:!registration||!registration.prepared||hash(registration.bytes)!==rescueInput.registrationHash)
          throw Error('ZCode 原登记来源在救援接续期间改变；未接续旧许可');
      }
      if(await maybeStat(join(target,'zcode-host-deployment.json')))throw Error('ZCode 同源救援已有程序登记；未覆盖或忽略该登记');
    }
  };
  await assertRescueRegistration();
  const srcFile=join(source,'data','workbench.sqlite'),dstFile=join(target,'data','workbench.sqlite');
  for(const file of [srcFile,dstFile]){const s=await lstat(file);if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1)throw Error('升级数据库文件无效');}
  const src=new DatabaseSync(srcFile,{readOnly:true}),dst=new DatabaseSync(dstFile);
  const needsRecheck=new Set<string>();let preservedConnections=0;
  try {
    const rows=currentConnectionKinds.flatMap(kind=>src.prepare('SELECT kind,id,body FROM objects WHERE kind=?').all(kind) as Row[]);
    const objects=rows.map(r=>({...r,value:JSON.parse(r.body)}));
    const native=objects.filter(r=>r.kind==='agent_connection');
    const activeOwners=new Set((src.prepare("SELECT id,body FROM objects WHERE kind='user'").all() as Row[]).filter(r=>!JSON.parse(r.body).disabledAt).map(r=>r.id));
    const qoder=native.some(r=>r.value.agent==='qoder-cn');
    const zcode=native.find(r=>selectedLocalZCode(r.value,activeOwners));
    let zcodeFingerprint:string|undefined,zcodePreflight:ZCodeHostMigrationPreflight|undefined;
    let zcodeReadOnly:{detail:string;predecessor?:string;accountMatched:boolean}|undefined;
    if(zcode&&process.platform==='darwin')await preserveZCodePublisherReference(source,target);
    if(zcode && hostRoots && process.platform==='darwin') {
      const mode=hostRoots.mode??'legacy-migrate';
      if(!['legacy-migrate','sealed-candidate','source-only'].includes(mode))throw Error('ZCode 接续模式无效');
      if(mode==='source-only') {
        if(rescueInput?.status==='not-required')throw Error('ZCode 救援连接选择在接续期间改变');
        const registration=await existingZCodeRegistration(hostRoots.sourceRoot,source);
        if(registration) {
          const fingerprint=await fingerprintMaintenanceZCodeSource(hostRoots.sourceRoot,registration.manifest);
          if(!fingerprint.matches||rescueInput&&'sourceDeploymentFingerprint'in rescueInput&&fingerprint.fingerprint!==rescueInput.sourceDeploymentFingerprint)
            throw Error('ZCode 原程序输入已改变；未接续救援副本');
        }
        await assertZCodeRegistrationUnchanged(hostRoots.sourceRoot,source,registration);
        await assertRescueRegistration();
        zcodeReadOnly={accountMatched:false,detail:registration?
          '原连接、旧程序输入和账号位置引用保留作历史；救援副本仍需重新检查部署与账号，不继承旧执行或真实任务许可':
          '原连接已保留；旧 Host 登记缺席，需在本机重新确认部署与账号引用，未继承旧许可'};
      } else {
        const registration=await existingZCodeRegistration(hostRoots.sourceRoot,source);
        const sealed=await preparedRegistrationExists(hostRoots.targetRoot);
        if(mode==='sealed-candidate'&&!sealed) {
          if(registration&&!(await fingerprintMaintenanceZCodeSource(hostRoots.sourceRoot,registration.manifest)).matches)
            throw Error('ZCode 原程序输入已改变；未接续候选');
          zcodeReadOnly={accountMatched:false,detail:'原连接与历史已保留；候选尚未封存独立 Host，需要本机准备并检查部署与账号引用，不向候选源码追加 Host'};
        } else if(sealed||registration&&zcode.value.runtimeIdentity) {
          // Sealed inputs are read-only. Only the original legacy path may
          // copy/stop; unknown safety and partial-copy errors still abort.
          const locations={sourceRoot:hostRoots.sourceRoot,sourceDataRoot:source,targetRoot:hostRoots.targetRoot,targetDataRoot:target};
          const migrated=sealed?await inspectZCodePreparedTargetContinuity(locations):await migrateZCodeHost({...locations,
            hostDirectory:`zcode-host-stable-${randomUUID().replaceAll('-','').slice(0,12)}-recovery`});
          if(!!registration!==(migrated.sourceDeploymentFingerprint!==undefined)||
              registration&&registration.prepared!==migrated.sourcePrepared)
            throw Error('ZCode 原登记来源在接续期间改变；未接续旧许可');
          // Only the old data registration may carry its reviewed alias. A
          // new target fingerprint never becomes an old acceptance identity.
          if(migrated.status==='prepared-target') {
            const predecessor=migrated.sourceDeploymentFingerprint===undefined?undefined:migrated.sourcePrepared?
              migrated.sourceDeploymentFingerprint:await compatibleNativeDigest(source,'zcode',migrated.sourceDeploymentFingerprint);
            zcodeReadOnly={detail:migrated.detail,predecessor,accountMatched:migrated.accountReference==='matched'};
          } else {
            const predecessor=migrated.sourcePrepared?migrated.sourceDeploymentFingerprint:
              await compatibleNativeDigest(source,'zcode',migrated.sourceDeploymentFingerprint);
            if(predecessor!==zcode.value.verificationFingerprint)throw Error('ZCode 原连接与旧部署身份不一致；未转移日常许可');
            if(migrated.status==='requires-rebuild')zcodePreflight=migrated;
            else {
              zcodeFingerprint=predecessor;
              await preserveZCodeUsageClient(locations);
            }
          }
        }
        await assertZCodeRegistrationUnchanged(hostRoots.sourceRoot,source,registration);
      }
    }
    const secrets:SelectedSecret[]=[],secretReady=new Set<string>();
    for(const row of native) {
      const c=row.value;
      if(selectedLocalDSH(c,activeOwners)) {
        if(c.id!==row.id||!secretReference.test(c.id)||!secretReference.test(c.deepseek?.credentialId??''))
          throw Error('DSH 原连接或凭据引用无效；未更换账号');
        let secret:SelectedSecret|undefined;
        if(c.deepseek.provider==='deepseek-account') {
          if(c.deepseekAccount?.connectionId!==c.id||typeof c.deepseekAccount?.accountId!=='string'||!c.deepseekAccount.accountId)
            throw Error('DSH 原连接与独立账号绑定不一致；未更换账号');
          secret=await selectSecret(source,'dsh-account-secrets',c.deepseek.credentialId,root=>readDeepSeekAccountSecret(root,c.deepseek.credentialId,
            {ownerId:c.ownerId,connectionId:c.id,accountId:c.deepseekAccount.accountId}));
        } else if(c.deepseek.provider==='deepseek-official') {
          secret=await selectSecret(source,'api-secrets',c.deepseek.credentialId,root=>readApiSecret(root,c.deepseek.credentialId));
        } else throw Error('DSH 原连接账号来源未知；未切换计费方式');
        if(secret){secrets.push(secret);secretReady.add(c.id);}
      } else if(c.agent==='model-api'&&activeOwners.has(c.ownerId)&&c.state==='enabled'&&(c.deviceId===undefined||c.deviceId==='local-mac')&&
          !c.runtimeAcceptanceId&&!c.runtimeCandidateFor&&!c.deviceLocalConnectionId&&secretReference.test(c.api?.credentialRef??'')) {
        // The shared API store may also contain unconsumed DSH grants. Copying
        // the whole directory would defeat the original-connection selection.
        const secret=await selectSecret(source,'api-secrets',c.api.credentialRef,root=>readApiSecret(root,c.api.credentialRef));
        if(secret){secrets.push(secret);secretReady.add(c.id);}
      }
    }
    const assertSecretsUnchanged=await copySelectedSecrets(source,target,secrets);
    let qoderReady=false;
    if(qoder) {
      const binary=`tools/qoder-cn-${qoderRelease}/qoderclicn`;
      if(await maybeStat(join(source,binary))) {
        await copyPrivateFile(source,target,binary,256*1024*1024,qoderBinaryHash,true);
        // The official CLI stores login identity in this fixed private subtree.
        // Its surrounding profile also accumulates logs, caches, executable
        // extensions and convenience links; none confer login or permission.
        qoderReady=await copyPrivateTree(source,target,'agent-profiles/qoder-cn/.auth');
        for(const file of ['qoder-offline-policy.json','qoder-cn-local-maintenance.json']) {
          const relative=`proofs/${file}`;
          if(await maybeStat(join(source,relative)))await copyPrivateFile(source,target,relative,32768);
        }
      }
    }
    const keptNative=new Set<string>(),keptExternal=new Set<string>(),keptDevices=new Set<string>();
    const changes:Row[]=[];
    const save=(kind:string,value:any)=>changes.push({kind,id:value.id,body:JSON.stringify(value)});
    for(const row of native) {
      const c=row.value;
      if(!activeOwners.has(c.ownerId)||c.runtimeAcceptanceId||c.deviceLocalConnectionId)continue;
      if(c.agent==='deepseek-harness'&&!selectedLocalDSH(c,activeOwners))continue;
      if(c.agent==='zcode'&&zcodeReadOnly) {
        const restored=dst.prepare("SELECT body FROM objects WHERE kind='agent_connection' AND id=?").get(c.id) as {body:string}|undefined;
        if(restored) {
          const {deviceGrant:_grant,verificationFingerprint:_fingerprint,checkedAt:_checked,...same}=JSON.parse(restored.body);
          const linked=!!c.runtimeIdentity&&zcodeReadOnly.accountMatched&&!!zcodeReadOnly.predecessor&&c.verificationFingerprint===zcodeReadOnly.predecessor;
          save('agent_connection',{...same,health:'unchecked',releaseState:'verification_only',realTaskVerified:false,
            capabilityReport:{installation:'unknown',authentication:'unknown',modelCatalog:'unknown',controlledTools:'unknown',start:'unknown',events:'unknown',stop:'unknown',reconcile:'unknown'},
            recheckReason:{code:linked?'policy-changed':'identity-unavailable',detail:linked?zcodeReadOnly.detail:
              `${zcodeReadOnly.detail}；未证明原连接与当前部署及账号的准确关联，需要本机检查`,checkedAt:new Date().toISOString()}});
        }
        needsRecheck.add('zcode');continue; // Never restore an active runtime selection.
      }
      const apiReady=!['model-api','deepseek-harness'].includes(c.agent)||secretReady.has(c.id);
      const available=!!c.runtimeIdentity&&['codex','hermes','model-api','qoder-cn','zcode','deepseek-harness'].includes(c.agent)&&(c.agent!=='qoder-cn'||qoderReady)&&(c.agent!=='zcode'||!!zcodeFingerprint&&c.verificationFingerprint===zcodeFingerprint)&&apiReady;
      if(!available) {
        const restored=dst.prepare("SELECT body FROM objects WHERE kind='agent_connection' AND id=?").get(c.id) as {body:string}|undefined;
        if(restored) {
          const value=JSON.parse(restored.body);
          if(c.agent==='deepseek-harness') {
            delete value.deviceGrant;delete value.checkedAt;
            Object.assign(value,{health:'unchecked',releaseState:'verification_only',
              capabilityReport:{...value.capabilityReport,authentication:'unknown',start:'unknown'}});
          }
          save('agent_connection',{...value,realTaskVerified:false,recheckReason:{code:'identity-unavailable',detail:c.agent==='deepseek-harness'?
            (secretReady.has(c.id)?'DSH 原连接和账号授权已保留；准确运行时尚需重新检查，未补写任务通过':
              'DSH 原连接、模型和历史已保留；缺少原连接的本机授权，请在原连接重新授权，未切换账号或计费方式'):
            c.agent==='zcode'?(zcodePreflight?.detail??'连接与历史已保留；独立 Host 未跨发行目录迁移，需要核对当前部署后使用'):
              '连接与历史已保留；尚不能核对准确运行时和专用配置，请检查此入口',checkedAt:new Date().toISOString()}});
        }
        needsRecheck.add(c.agent);continue;
      }
      const {deviceGrant:_grant,...same}=c;save(row.kind,same);keptNative.add(c.id);preservedConnections++;
    }
    for(const row of objects) {
      const c=row.value;
      if(row.kind==='agent_gateway_connection'&&c.state==='active'&&activeOwners.has(c.ownerId)) {save(row.kind,c);keptExternal.add(c.id);preservedConnections++;}
      if(row.kind==='execution_device'&&c.state==='active'&&activeOwners.has(c.ownerId)) {const {seenEpoch:_epoch,...device}=c;save(row.kind,device);keptDevices.add(c.id);}
    }
    for(const row of objects) {
      const c=row.value;
      if(row.kind==='runtime_selection'&&keptNative.has(c.connectionId))save(row.kind,c);
      if(row.kind==='agent_gateway_enrollment'&&c.state==='claimed'&&keptExternal.has(c.connectionId))save(row.kind,c);
      // Completed device identities survive, pending pairing invitations do not.
      if(row.kind==='device_pairing'&&keptDevices.has(c.deviceId))save(row.kind,{...c,closed:true,epoch:''});
      if(oauthTokenKinds.includes(row.kind)&&keptExternal.has(c.connectionId))save(row.kind,c);
      if(row.kind==='agent_oauth_client'&&objects.some(r=>oauthTokenKinds.includes(r.kind)&&r.value.clientId===c.id&&keptExternal.has(r.value.connectionId)))save(row.kind,c);
    }
    await assertSecretsUnchanged();
    dst.exec('BEGIN IMMEDIATE');
    try {
      const put=dst.prepare('INSERT INTO objects(kind,id,body) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body');
      for(const row of changes)put.run(row.kind,row.id,row.body);
      dst.exec('COMMIT');
    }catch(e){dst.exec('ROLLBACK');throw e;}
    await assertRescueRegistration();
    return {mode:'same-machine',preservedConnections,needsRecheck:[...needsRecheck].sort(),detail:`已核对同一电脑、系统用户和安装目录；保留原连接及准确身份。当前程序与权限仍在启动和执行前复核，旧预览和在途任务不会自动重试。${zcodeReadOnly?.detail??(zcodeFingerprint?'ZCode 固定 Host 已独立迁移，仍须核对新版兼容证据。':zcodePreflight?.detail??'ZCode 独立 Host 需另行核对部署。')}`};
  }finally{src.close();dst.close();}
}
