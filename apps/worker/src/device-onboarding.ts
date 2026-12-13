import {spawnSync} from 'node:child_process';
import {constants,closeSync,fstatSync,fsyncSync,lstatSync,openSync,readSync,readdirSync,renameSync,unlinkSync,writeFileSync,type Stats} from 'node:fs';
import {dirname,isAbsolute,join,resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {assertCurrentConnectTicket,connectInstallationSchema,connectRegistrationIntentSchema,connectResumeContextSchema,
 sameConnectInstallation,type ConnectInstallation,type ConnectResumeContext,type DeviceConnectTicket} from '../../../packages/contracts/src/connection-onboarding.js';
import {deviceConnectionRegistrationReplySchema} from '../../../packages/contracts/src/device-connection.js';
import {DeviceClient,deviceCredentialSchema,deviceServiceOrigin,type DeviceCredential} from './device-client.js';
import {DeviceCredentialFile} from './device-credentials.js';
import {DeviceConnectionFile} from './device-connection-file.js';
import {assertDevicePrivateFile,windowsDevicePrivacyRequest} from './device-private-storage.js';
import {windowsPowerShell51Context,windowsPowerShell51ModulePrelude} from './windows-powershell.js';
import {deviceConfirmationFilename, readDeviceConfirmationReceipt} from './device-confirmation-cache.js';

const ticketLimit=16*1024;
const intentSchema=z.object({version:z.literal(1),origin:z.string(),deviceId:z.guid(),pairingId:z.guid(),
 agent:z.enum(['codex','hermes','qoder-cn','zcode']),name:z.string().trim().min(1).max(60).refine(v=>!/[\p{Cc}\p{Cf}]/u.test(v)),
 installation:connectInstallationSchema.optional(),
}).strict();
const attemptSchema=z.object({version:z.literal(1),pairingId:z.guid(),pid:z.number().int().positive(),createdAt:z.string().datetime()}).strict();
const diagnostics={
 storage:'本机设备目录预检未通过（TZ_CONNECT_STORAGE）；本次未读取接入票或发送配对申请。请核对本机NTFS私有存储与系统PowerShell；保留已有记录，未自动重试或启动AI。',
 local:'本机接入准备未完成（TZ_CONNECT_LOCAL）；本次未发送配对申请。保留现场并核对已有接入记录，未自动重试、清除身份或启动AI。',
 ticket:'接入票未通过文件、格式或有效期检查；请人类从网页重新下载，未发送配对申请。',
 unsupported:'本机系统、架构或所选Agent暂不支持接入；未发送配对申请。',
 existing:'已有设备身份，未重复配对或覆盖。请运行 npm --silent run device -- connect-status；确认后运行 connect-finish，已失效的待确认接入由人类核对并取消旧票后运行 connect-reconcile。',
 pending:'上次接入结果尚未核实，未重复发送配对申请。请人类在网页核对并取消旧票，退出原接入进程后运行 npm --silent run device -- connect-reconcile。',
 join:'接入申请未完成或结果待核实；请人类在网页核对原设备。已有身份先运行 connect-status；没有身份须核对并取消旧票，再运行 connect-reconcile。未自动重试或启动AI。',
 finish:'连接登记未完成；请人类先在网页确认设备码，并运行 connect-status 核对本机接入状态。未启动AI或授予执行许可。',
 status:'接入状态无法核实；请人类核对服务与网络。未修改本机身份、重新配对或启动AI。',
 reconcile:'接入结果尚未核实，未清除阻止。须退出原接入进程，核对并取消网页旧票；有已确认、已撤销身份或登记/执行痕迹时须另行维护核实。',
 recovery:'此身份不能通过接入恢复归档。仅允许新接入意图对应、服务端已失效的待确认身份，且本机没有登记、许可、任务或未知记录。已确认或已撤销身份须另行维护核实。',
 context:'接入来源、Agent或准确安装版本不一致（TZ_CONNECT_CONTEXT）；未登记或沿用其他身份。请保留原记录并核实所选平台和版本。',
 manual_required:'旧接入记录没有当前准确安装绑定（TZ_CONNECT_MANUAL_REQUIRED）；不能自动完成。请本人核实原设备、平台和Agent后使用准备窗口的完成登记入口。',
 registration_pending:'上次连接登记结果尚未核实（TZ_CONNECT_REGISTRATION_PENDING）；未重复发送登记请求。请保留记录并查看原平台连接，不能删除记录后重试。',
} as const;
export class DeviceOnboardingError extends Error {
 constructor(readonly code:keyof typeof diagnostics){super(diagnostics[code]);}
}
export function deviceOnboardingDiagnostic(error:unknown,mode:'join'|'connect-finish'|'connect-status'|'connect-reconcile'){
 return error instanceof DeviceOnboardingError?error.message:diagnostics[mode==='join'?'join':mode==='connect-finish'?'finish':mode==='connect-status'?'status':'reconcile'];
}

// The downloaded ticket may inherit a normal Downloads ACL. It must still be
// an ordinary local file with no reparse point anywhere in its path.
export const windowsConnectTicketFileProgram=String.raw`
${windowsPowerShell51ModulePrelude}
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
try {
 $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
 $path = [System.IO.Path]::GetFullPath([string]$request.path)
 $cursor = $path
 while ($cursor) {
  $item = Get-Item -LiteralPath $cursor -Force
  if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'reparse' }
  $parent = [System.IO.Directory]::GetParent($cursor)
  if ($null -eq $parent) { break }
  $cursor = $parent.FullName
 }
 $file = Get-Item -LiteralPath $path -Force
 if ($file.PSIsContainer -or $file.Length -gt 16384) { throw 'file' }
 [Console]::Out.WriteLine('{"ordinary":true,"reparse":false}')
} catch { [Console]::Out.WriteLine('{"error":"ticket-file-check-failed"}'); exit 1 }
`;
export function validateWindowsConnectTicketFile(raw:unknown){
 return z.object({ordinary:z.literal(true),reparse:z.literal(false)}).strict().parse(raw);
}
function auditWindowsTicket(path:string){
 const input=windowsDevicePrivacyRequest(path,'audit-file');
 const {binary,env}=windowsPowerShell51Context();
 const result=spawnSync(binary,['-NoLogo','-NoProfile','-NonInteractive','-Command',windowsConnectTicketFileProgram],
  {env,input,encoding:'utf8',timeout:10000,maxBuffer:4096,windowsHide:true});
 if(result.error||result.status!==0)throw new DeviceOnboardingError('ticket');
 validateWindowsConnectTicketFile(JSON.parse(result.stdout.replace(/^\uFEFF/,'')));
}
function ordinaryPath(path:string){
 for(let cursor=path;;cursor=dirname(cursor)){
  const st=lstatSync(cursor);
  if(st.isSymbolicLink()||(cursor!==path&&!st.isDirectory()))throw new DeviceOnboardingError('ticket');
  if(dirname(cursor)===cursor)break;
 }
 if(process.platform==='win32')auditWindowsTicket(path);
}
function ordinaryFile(stat:Stats){
 if(!stat.isFile()||stat.nlink!==1||stat.size<1||stat.size>ticketLimit)throw new DeviceOnboardingError('ticket');
}
function boundedUtf8(fd:number,maxBytes:number){
 const buffer=Buffer.alloc(maxBytes+1);let size=0;
 while(size<buffer.length){const count=readSync(fd,buffer,size,buffer.length-size,null);if(!count)break;size+=count;}
 if(size>maxBytes)throw new DeviceOnboardingError('ticket');
 return new TextDecoder('utf-8',{fatal:true}).decode(buffer.subarray(0,size));
}
export function readDeviceConnectTicket(path:string,clock:()=>number=Date.now):DeviceConnectTicket {
 let fd:number|undefined;
 try{
  if(!isAbsolute(path)||path.includes('\0')||path.length>4096)throw new DeviceOnboardingError('ticket');
  const resolved=resolve(path);ordinaryPath(resolved);
  fd=openSync(resolved,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  const before=fstatSync(fd);ordinaryFile(before);
  const raw=JSON.parse(boundedUtf8(fd,ticketLimit)),after=fstatSync(fd),actual=lstatSync(resolved);
  ordinaryFile(after);ordinaryPath(resolved);
  if(before.dev!==after.dev||before.ino!==after.ino||before.size!==after.size||before.mtimeMs!==after.mtimeMs||
   actual.dev!==after.dev||actual.ino!==after.ino)throw new DeviceOnboardingError('ticket');
  return assertCurrentConnectTicket(raw,clock);
 }catch{throw new DeviceOnboardingError('ticket');}
 finally{if(fd!==undefined)closeSync(fd);}
}
function existsWithoutFollowing(path:string){
 try{lstatSync(path);return true;}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return false;throw error;}
}
function supportedAgent(agent:DeviceConnectTicket['agent'],platform:string,arch:string){
 if(!['arm64','x64'].includes(arch)||(platform!=='darwin'&&(platform!=='win32'||agent!=='codex')))throw new DeviceOnboardingError('unsupported');
}
function savePrivateJson(path:string,value:unknown){
 const fd=openSync(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
 try{assertDevicePrivateFile(path,fstatSync(fd),4096);writeFileSync(fd,JSON.stringify(value));fsyncSync(fd);}finally{closeSync(fd);}
}
function readIntent(directory:string,credential:DeviceCredential){
 const path=join(directory,'device-connect-intent.json'),fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{
  assertDevicePrivateFile(path,fstatSync(fd),4096);
  const intent=intentSchema.parse(JSON.parse(boundedUtf8(fd,4096)));
  if(deviceServiceOrigin(intent.origin)!==credential.origin||intent.deviceId!==credential.deviceId)throw new DeviceOnboardingError('finish');
  return intent;
 }finally{closeSync(fd);}
}
type DeviceOnboardingOptions={transport?:typeof fetch;clock?:()=>number;platform?:NodeJS.Platform;arch?:string;
 /** Supplied by the verified dispatcher, never a ticket or web command. */
 installation?:ConnectInstallation;
 /** A non-secret expectation for automatic completion; no authority by itself. */
 expectedContext?:ConnectResumeContext};
export const deviceConnectFinishAttemptFilename='device-connect-finish-attempt.json';
/** One claim only. Authentication and task execution are separate human steps. */
export async function joinDeviceFromTicket(path:string,directory:string,options:DeviceOnboardingOptions={}){
 let phase:'storage'|'local'|'join'='storage';
 try{
  const file=new DeviceCredentialFile(directory);
  phase='local';
  if(existsWithoutFollowing(join(directory,'device-identity.json')))throw new DeviceOnboardingError('existing');
  if(existsWithoutFollowing(join(directory,'device-connect-intent.json')))throw new DeviceOnboardingError('pending');
  if(existsWithoutFollowing(join(directory,deviceConnectFinishAttemptFilename)))throw new DeviceOnboardingError('registration_pending');
  const ticket=readDeviceConnectTicket(path,options.clock),platform=options.platform??process.platform,arch=options.arch??process.arch;
  const installation=options.installation===undefined?undefined:connectInstallationSchema.parse(options.installation);
  if(installation&&installation.target!==`${platform}-${arch}`)throw new DeviceOnboardingError('context');
  if(options.expectedContext!==undefined){
   const expected=connectResumeContextSchema.parse(options.expectedContext);
   if(!installation||!sameConnectInstallation(expected.installation,installation)||expected.serviceOrigin!==ticket.serviceOrigin||expected.agent!==ticket.agent)
    throw new DeviceOnboardingError('context');
  }
  supportedAgent(ticket.agent,platform,arch);
  const attempt=join(directory,'device-connect-attempt.json');
  assertCurrentConnectTicket(ticket,options.clock);
  try{savePrivateJson(attempt,attemptSchema.parse({version:1,pairingId:ticket.pairingId,pid:process.pid,createdAt:new Date().toISOString()}));}
  catch(error){if((error as NodeJS.ErrnoException).code==='EEXIST')throw new DeviceOnboardingError('pending');throw error;}
  // Keep the marker after any ambiguous failure so a second invocation cannot
  // repeat a claim whose HTTP reply or private-file write was lost.
  const client=new DeviceClient(ticket.serviceOrigin,undefined,options.transport);
  phase='join';
  const result=await client.claim(ticket.pairingToken,{name:ticket.name,platform:platform as 'darwin'|'win32',arch:arch as 'arm64'|'x64',clientVersion:'0.1.0',protocolVersion:1});
  const credential=client.credentialForLocalStorage();
  savePrivateJson(join(directory,'device-connect-intent.json'),intentSchema.parse({version:1,origin:credential.origin,deviceId:credential.deviceId,
   pairingId:ticket.pairingId,agent:ticket.agent,name:ticket.name,...(installation?{installation}:{})}));
  file.saveNew(credential);
  unlinkSync(attempt);
  return {confirmationCode:result.confirmationCode};
 }catch(error){if(error instanceof DeviceOnboardingError)throw error;throw new DeviceOnboardingError(phase);}
}
function processAlive(pid:number){
 try{process.kill(pid,0);return true;}catch(error){return (error as NodeJS.ErrnoException).code!=='ESRCH';}
}
export function hasDeviceConnectIdentity(directory:string){return existsWithoutFollowing(join(directory,'device-identity.json'));}
/** Read-only; this endpoint never makes identity(), registration or tasks valid. */
export async function deviceConnectStatus(directory:string,options:DeviceOnboardingOptions={}){
 try{
  const credential=new DeviceCredentialFile(directory).load();
  return await new DeviceClient(credential.origin,credential,options.transport).onboardingStatus();
 }catch{throw new DeviceOnboardingError('status');}
}

type RegistrationView={registrationIntent?:z.infer<typeof connectRegistrationIntentSchema>;canAutoFinish:boolean;registered:boolean;
 reason?:'manual_required'|'context'|'registration_pending'};
/** Public, read-only registration context; credentials, private paths and IDs stay local. */
export async function inspectDeviceConnectRegistration(directory:string,options:DeviceOnboardingOptions={}):Promise<RegistrationView>{
 let phase:'context'|'status'='context';
 try{
  const credential=new DeviceCredentialFile(directory).load();
  const installation=options.installation===undefined?undefined:connectInstallationSchema.parse(options.installation);
  if(installation&&installation.target!==`${options.platform??process.platform}-${options.arch??process.arch}`)throw new DeviceOnboardingError('context');
  if(!existsWithoutFollowing(join(directory,'device-connect-intent.json')))
   return {canAutoFinish:false,registered:false,reason:'manual_required' as const};
  const intent=readIntent(directory,credential);
  const registrationIntent=connectRegistrationIntentSchema.parse({serviceOrigin:credential.origin,agent:intent.agent,
   ...(intent.installation?{installation:intent.installation}:{})});
  const common={registrationIntent,canAutoFinish:false,registered:false};
  if(!installation||!intent.installation)return {...common,reason:'manual_required' as const};
  if(!sameConnectInstallation(installation,intent.installation))return {...common,reason:'context' as const};
  const draftPath=join(directory,`connection-${intent.agent}.json`),receiptPath=draftPath+'.receipt';
  if(existsWithoutFollowing(receiptPath)){
   const records=new DeviceConnectionFile(directory,credential.origin,credential.deviceId),draft=records.load(intent.agent);
   const receipt=deviceConnectionRegistrationReplySchema.parse(readPrivateJson(receiptPath));
   if(draft.name!==intent.name||receipt.deviceId!==credential.deviceId||receipt.localConnectionId!==draft.localConnectionId)
    throw new DeviceOnboardingError('context');
   phase='status';
   const metadata=await new DeviceClient(credential.origin,credential,options.transport).connectionMetadata(receipt.connectionId);
   if(metadata.connectionId!==receipt.connectionId||metadata.agent!==intent.agent)throw new DeviceOnboardingError('context');
   if(metadata.state==='archived')return {...common,reason:'manual_required' as const};
   return {...common,registered:true,reason:undefined};
  }
  // A claim can have saved identity/intent before failing to remove its attempt
  // marker. Server approval does not resolve that interrupted local operation.
  if(existsWithoutFollowing(draftPath)||existsWithoutFollowing(join(directory,'device-connect-attempt.json'))||
     existsWithoutFollowing(join(directory,deviceConnectFinishAttemptFilename)))
   return {...common,reason:'registration_pending' as const};
  return {...common,canAutoFinish:true,reason:undefined};
 }catch(error){if(error instanceof DeviceOnboardingError)throw error;throw new DeviceOnboardingError(phase);}
}
function readPrivateJson(path:string){
 const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{assertDevicePrivateFile(path,fstatSync(fd),4096);const raw=JSON.parse(boundedUtf8(fd,4096));assertDevicePrivateFile(path,fstatSync(fd),4096);return raw;}
 finally{closeSync(fd);}
}
const archivedMetadata=/^(device-identity|device-connect-intent|device-connect-attempt|device-confirmation-code)\.json\.reconciled-([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/;
function assertNoDeviceUse(directory:string,credential:DeviceCredential,isProcessAlive:(pid:number)=>boolean){
 const entries=readdirSync(directory);
 if(entries.length>128)throw new DeviceOnboardingError('recovery');
 const current=new Set(['device-identity.json','device-connect-intent.json','device-connect-attempt.json',deviceConfirmationFilename]);
 for(const name of entries){
  if(current.has(name))continue;
  const match=archivedMetadata.exec(name);if(!match)throw new DeviceOnboardingError('recovery');
  if(match[1]==='device-confirmation-code'){
   const identity=deviceCredentialSchema.parse(readPrivateJson(join(directory,'device-identity.json.reconciled-'+match[2])));
   deviceServiceOrigin(identity.origin);
   if(!readDeviceConfirmationReceipt(join(directory,name),identity))throw new DeviceOnboardingError('recovery');
   continue;
  }
  const raw=readPrivateJson(join(directory,name));
  if(match[1]==='device-identity'){const archived=deviceCredentialSchema.parse(raw);deviceServiceOrigin(archived.origin);}
  else if(match[1]==='device-connect-intent'){const archived=intentSchema.parse(raw);deviceServiceOrigin(archived.origin);}
  else attemptSchema.parse(raw);
 }
 const attempt=join(directory,'device-connect-attempt.json');
 if(existsWithoutFollowing(attempt)&&isProcessAlive(attemptSchema.parse(readPrivateJson(attempt)).pid))throw new DeviceOnboardingError('recovery');
 return readDeviceConfirmationReceipt(join(directory,deviceConfirmationFilename),credential);
}
type DeviceRecoveryOptions=DeviceOnboardingOptions&{isProcessAlive?:(pid:number)=>boolean};
/** A terminal pending ticket is recoverable only before any local registration. */
async function recoverySnapshot(directory:string,options:DeviceRecoveryOptions={}){
 try{
  const credential=new DeviceCredentialFile(directory).load(),intent=readIntent(directory,credential),alive=options.isProcessAlive??processAlive;
  const cache=assertNoDeviceUse(directory,credential,alive);
  const attemptPath=join(directory,'device-connect-attempt.json');
  if(existsWithoutFollowing(attemptPath)&&attemptSchema.parse(readPrivateJson(attemptPath)).pairingId!==intent.pairingId)throw new DeviceOnboardingError('recovery');
  const status=await new DeviceClient(credential.origin,credential,options.transport).onboardingStatus();
  if(status.state!=='awaiting_approval'||status.canConfirm)throw new DeviceOnboardingError('recovery');
  if(cache&&cache.receipt.expiresAt!==status.expiresAt)throw new DeviceOnboardingError('recovery');
  const checked=assertNoDeviceUse(directory,credential,alive);
  if(Boolean(cache)!==Boolean(checked)||cache&&checked&&!cache.bytes.equals(checked.bytes))throw new DeviceOnboardingError('recovery');
  return {credential,intent,cache};
 }catch{throw new DeviceOnboardingError('recovery');}
}
export async function inspectDeviceConnectRecovery(directory:string,options:DeviceRecoveryOptions={}){
 await recoverySnapshot(directory,options);return {canArchive:true as const};
}
/** Archive only this unused onboarding identity after explicit human consent. */
export async function reconcileUnregisteredDeviceConnect(directory:string,confirmed:boolean,options:DeviceRecoveryOptions={}){
 if(!confirmed)throw new DeviceOnboardingError('recovery');
 try{
  const {credential,intent,cache}=await recoverySnapshot(directory,options);
  const current=new DeviceCredentialFile(directory).load(),currentIntent=readIntent(directory,current);
  if(JSON.stringify(current)!==JSON.stringify(credential)||JSON.stringify(currentIntent)!==JSON.stringify(intent))throw new DeviceOnboardingError('recovery');
  const checked=await recoverySnapshot(directory,options);
  if(JSON.stringify(checked.credential)!==JSON.stringify(credential)||JSON.stringify(checked.intent)!==JSON.stringify(intent)||
   Boolean(cache)!==Boolean(checked.cache)||cache&&checked.cache&&!cache.bytes.equals(checked.cache.bytes))throw new DeviceOnboardingError('recovery');
  const suffix=`.reconciled-${randomUUID()}`,intentPath=join(directory,'device-connect-intent.json'),identityPath=join(directory,'device-identity.json');
  // All current metadata moves together under one suffix. Keep the identity
  // until the cache bytes have been rechecked after its atomic move; restore
  // earlier moves on any failure instead of leaving a new partial recovery.
  const moved:Array<{from:string;to:string}>=[];
  const archive=(path:string)=>{const to=path+suffix;renameSync(path,to);moved.push({from:path,to});return to;};
  try{
   archive(intentPath);
   if(cache){
    const archived=archive(join(directory,deviceConfirmationFilename));
    const actual=readDeviceConfirmationReceipt(archived,credential);
    if(!actual||!cache.bytes.equals(actual.bytes))throw new DeviceOnboardingError('recovery');
   }
   archive(identityPath);
   const attemptPath=join(directory,'device-connect-attempt.json');
   if(existsWithoutFollowing(attemptPath))archive(attemptPath);
  }catch(error){
   for(const entry of moved.reverse()){
    if(!existsWithoutFollowing(entry.from)&&existsWithoutFollowing(entry.to))renameSync(entry.to,entry.from);
   }
   throw error;
  }
 }catch{throw new DeviceOnboardingError('recovery');}
}
/** Human reconciliation archives local metadata; it never claims or executes. */
export function reconcileDeviceConnectAttempt(directory:string,confirmed:boolean,isProcessAlive:(pid:number)=>boolean=processAlive){
 try{
  new DeviceCredentialFile(directory);
  if(!confirmed||existsWithoutFollowing(join(directory,'device-identity.json'))||existsWithoutFollowing(join(directory,deviceConfirmationFilename)))throw new DeviceOnboardingError('reconcile');
  const path=join(directory,'device-connect-attempt.json'),fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);let attempt:z.infer<typeof attemptSchema>;
  try{assertDevicePrivateFile(path,fstatSync(fd),4096);attempt=attemptSchema.parse(JSON.parse(boundedUtf8(fd,4096)));}finally{closeSync(fd);}
  if(isProcessAlive(attempt.pid))throw new DeviceOnboardingError('reconcile');
  const suffix=`.reconciled-${randomUUID()}`,intent=join(directory,'device-connect-intent.json');
  if(existsWithoutFollowing(intent)){
   const intentFd=openSync(intent,constants.O_RDONLY|constants.O_NOFOLLOW);
   try{assertDevicePrivateFile(intent,fstatSync(intentFd),4096);const saved=intentSchema.parse(JSON.parse(boundedUtf8(intentFd,4096)));if(saved.pairingId!==attempt.pairingId)throw new DeviceOnboardingError('reconcile');}
   finally{closeSync(intentFd);}
   renameSync(intent,intent+suffix);
  }
  renameSync(path,path+suffix);
 }catch(error){if(error instanceof DeviceOnboardingError)throw error;throw new DeviceOnboardingError('reconcile');}
}
/** Uses only locally fixed ticket intent after the owner confirms the device. */
export async function finishDeviceConnect(directory:string,options:DeviceOnboardingOptions={}){
 let registrationStarted=false;
 try{
  const credential=new DeviceCredentialFile(directory).load(),intent=readIntent(directory,credential);
  supportedAgent(intent.agent,options.platform??process.platform,options.arch??process.arch);
  const automatic=options.expectedContext!==undefined,finishAttempt=join(directory,deviceConnectFinishAttemptFilename);
  if(!automatic&&existsWithoutFollowing(finishAttempt)){
   // Returning to the original window cannot retry an ambiguous Agent request.
   // An exact saved receipt may be recovered with GET; no receipt means stop.
   const registration=await inspectDeviceConnectRegistration(directory,options);
   if(registration.registered)return {state:'registered' as const};
   throw new DeviceOnboardingError('registration_pending');
  }
  if(automatic){
   let expected:ConnectResumeContext;
   try{expected=connectResumeContextSchema.parse(options.expectedContext);}catch{throw new DeviceOnboardingError('context');}
   const installation=options.installation===undefined?undefined:connectInstallationSchema.parse(options.installation);
   // Check every local binding before sending even a read-only credential request.
   if(expected.serviceOrigin!==credential.origin||expected.agent!==intent.agent||!installation||!intent.installation||
      !sameConnectInstallation(expected.installation,installation)||!sameConnectInstallation(installation,intent.installation))
    throw new DeviceOnboardingError('context');
   const registration=await inspectDeviceConnectRegistration(directory,options);
   if(registration.registered)return {state:'registered' as const}; // read-only recovery, never a second POST
   if(!registration.canAutoFinish)throw new DeviceOnboardingError(registration.reason??'manual_required');
  }
  const client=new DeviceClient(credential.origin,credential,options.transport);
  await client.identity(); // The service rejects devices awaiting human approval.
  if(automatic){
   // Retain this marker after a lost response. Concurrent or subsequent Agent
   // invocations cannot silently repeat a registration whose result is unknown.
   try{savePrivateJson(finishAttempt,{version:1,pid:process.pid,createdAt:new Date().toISOString()});}
   catch(error){if((error as NodeJS.ErrnoException).code==='EEXIST')throw new DeviceOnboardingError('registration_pending');throw error;}
   registrationStarted=true;
   const current=new DeviceCredentialFile(directory).load(),currentIntent=readIntent(directory,current);
   if(JSON.stringify(current)!==JSON.stringify(credential)||JSON.stringify(currentIntent)!==JSON.stringify(intent))throw new DeviceOnboardingError('context');
  }
  const records=new DeviceConnectionFile(directory,credential.origin,credential.deviceId),draft=records.prepare(intent.agent,intent.name);
  if(draft.agent!==intent.agent||draft.name!==intent.name)throw new DeviceOnboardingError('finish');
  const receipt=await client.registerConnection(draft);records.record(intent.agent,receipt);
  const metadata=await client.connectionMetadata(receipt.connectionId);
  if(metadata.connectionId!==receipt.connectionId||metadata.agent!==intent.agent)throw new DeviceOnboardingError('finish');
  if(automatic)unlinkSync(finishAttempt);
  return {state:metadata.state};
 }catch(error){if(error instanceof DeviceOnboardingError)throw error;throw new DeviceOnboardingError(registrationStarted?'registration_pending':'finish');}
}
