import {LocalWorkspaceStore} from '../apps/worker/src/local-workspace.js';
import {runLocalWorkspaceCli} from './local-workspace.js';
import {createInterface} from 'node:readline/promises';
import {Writable} from 'node:stream';
import {realpathSync,existsSync,constants,openSync,closeSync,fstatSync,unlinkSync} from 'node:fs';
import {resolve,join,isAbsolute} from 'node:path';
import {randomUUID} from 'node:crypto';
import {ensureDevicePrivateDirectory,assertDevicePrivateFile} from '../apps/worker/src/device-private-storage.js';
import {DeviceClient,deviceServiceOrigin} from '../apps/worker/src/device-client.js';
import {DeviceCredentialFile} from '../apps/worker/src/device-credentials.js';
import {DeviceConnectionFile} from '../apps/worker/src/device-connection-file.js';
import {joinDeviceFromTicket,finishDeviceConnect,reconcileDeviceConnectAttempt,hasDeviceConnectIdentity,deviceConnectStatus,inspectDeviceConnectRecovery,reconcileUnregisteredDeviceConnect,deviceOnboardingDiagnostic,DeviceOnboardingError} from '../apps/worker/src/device-onboarding.js';
import {mkdtemp,rm} from 'node:fs/promises';
import {agentDrivers} from '../apps/worker/src/drivers.js';
import {macDeviceDriver} from '../apps/worker/src/mac-device-driver.js';
import {inspectDeviceConnection} from '../apps/worker/src/device-inspection.js';
import {DeviceApprovalStore} from '../apps/worker/src/device-approval-store.js';
import {DeviceBindingResolver} from '../apps/worker/src/device-binding.js';
import {DeviceDocumentRunner} from '../apps/worker/src/device-document-runner.js';
import {openDeviceJournal} from '../apps/worker/src/device-journal-file.js';
import {reconcileDeviceRun} from '../apps/worker/src/device-reconciliation.js';
import {configureLocalRuntime} from '../apps/worker/src/local-runtime-defaults.js';
import {windowsUserDataFolders} from '../apps/worker/src/windows-powershell.js';
import {inspectWindowsCodexIdentity,windowsCodexDriver,loadWindowsCodexAcceptance} from '../apps/worker/src/windows-codex.js';
import {runWindowsCodexAcceptance,saveWindowsCodexAcceptance,readWindowsAcceptancePending,beginWindowsAcceptance,reconcileWindowsAcceptance,finishWindowsAcceptance} from '../apps/worker/src/windows-codex-acceptance.js';
import type {DeviceBinding} from '../apps/worker/src/device-binding.js';
import {deviceGoalPolicySchema,type DeviceGoalPolicy} from '../packages/contracts/src/device-connection.js';
// Ticket onboarding has no reason to probe native runtime or account paths.
if(!['join','connect-finish','connect-status','connect-reconcile','workspace'].includes(process.argv[2]))configureLocalRuntime();

const deviceDriver=(agent:string,directory:string,deviceId:string,connectionId:string,accepted=false)=>process.platform==='win32'
 ?windowsCodexDriver(agentDrivers.get(agent),directory,deviceId,connectionId,accepted):macDeviceDriver(agentDrivers.get(agent),directory,deviceId,connectionId);

async function main(){
 const mode=process.argv[2];
 const joining=mode==='join';
 if((joining&&(process.argv.length!==5||process.argv[3]!=='--ticket'))||(!joining&&(!['doctor','pair','connect-finish','connect-status','connect-reconcile','register','check','acceptance','acceptance-reconcile','authorize','approvals','execute','reconcile','run','workspace'].includes(mode)||(mode!=='workspace'&&process.argv.length>3))))throw Error('用法：npm --silent run device -- join --ticket <下载的接入票JSON绝对路径> / connect-finish / connect-status / connect-reconcile / doctor / pair / register / check / acceptance / acceptance-reconcile / authorize / approvals / execute / reconcile / run；不要把凭证写在命令参数里');
 // Windows identity storage is separate from the shared project/source folder.
 // Native task execution stays closed until this OS/Agent has real evidence.
 let local:string,directory:string,file:DeviceCredentialFile;
 try{
  const preparedDirectory=process.env.RELAY_DEVICE_DATA_DIR;
  if(preparedDirectory && (!isAbsolute(preparedDirectory)||preparedDirectory.includes('\0')))throw Error('设备目录须为固定绝对私有路径');
  local=preparedDirectory?resolve(preparedDirectory):process.platform==='win32'?join(windowsUserDataFolders().local,'Tongzhou','executor'):resolve('.local');
  ensureDevicePrivateDirectory(local);
  directory=join(realpathSync(local),'executor-device');file=new DeviceCredentialFile(directory);
 }catch(error){if(joining)throw new DeviceOnboardingError('storage');throw error;}
 if(mode==='workspace'){await runLocalWorkspaceCli(directory,file.load(),process.argv.slice(3));
 }else if(mode==='join'){
  const result=await joinDeviceFromTicket(process.argv[4],directory);
  console.log(`系统：${process.platform} / ${process.arch}\n设备码：${result.confirmationCode}\n请人类回到“我的 AI → 我的设备”核对电脑并输入此设备码确认；确认后运行 npm run device -- connect-finish。当前仅申请配对，没有启动Agent或授予执行许可。`);
 }else if(mode==='connect-finish'){
  const result=await finishDeviceConnect(directory);
  console.log(result.state==='disabled'?'登记完成；连接仍禁用、待检查。':'此连接已登记；请人类在网页核对当前连接状态。');
  console.log(`下一步由人类确认官方CLI与登录，再运行 check${process.platform==='win32'?'、逐次确认 acceptance，再 check':''}、authorize。登记不启动Agent或授予执行许可。`);
 }else if(mode==='connect-status'){
  const status=await deviceConnectStatus(directory);
  console.log(`接入状态：${status.state==='awaiting_approval'?(status.canConfirm?'待人类确认':'待确认接入已失效'):status.state==='active'?'已确认':'已撤销'}。`);
  console.log(status.state==='awaiting_approval'?(status.canConfirm?'请人类在网页核对设备码；确认后运行 connect-finish。':'请人类核对并取消旧票，再在本机终端运行 connect-reconcile。'):
   status.state==='active'?'请在网页核对现有连接；此命令不检查、登记或授予执行许可。':'已撤销身份须另行维护核实；不通过接入恢复自动归档。');
 }else if(mode==='connect-reconcile'){
  if(!process.stdin.isTTY||!process.stdout.isTTY)throw Error('请在本机终端交互核实接入结果');
  const withIdentity=hasDeviceConnectIdentity(directory);
  if(withIdentity)await inspectDeviceConnectRecovery(directory);
  const rl=createInterface({input:process.stdin,output:process.stdout});
  try{
   console.log(withIdentity?'已核实这是服务端失效的待确认身份，本机没有登记或执行痕迹。先在网页核对并取消旧票；本次仅私密归档旧接入身份与意图，不重新配对。':
    '先退出原 join 进程，在网页核对并取消旧接入票。核实只归档本机接入阻止，不重新配对，不恢复身份或启动AI。');
   if((await rl.question('确认上述核对完成后输入“已核实旧接入票取消”，其他内容退出：')).trim()!=='已核实旧接入票取消')return;
   if(withIdentity)await reconcileUnregisteredDeviceConnect(directory,true);
   else reconcileDeviceConnectAttempt(directory,true);
   console.log('旧接入记录已私密归档；请人类重新下载接入票并明确运行 join。没有自动重试或发送配对申请。');
  }finally{rl.close();}
 }else if(mode==='doctor'){
  const probe=join(directory,`privacy-probe-${randomUUID()}`);let fd:number|undefined;
  try{fd=openSync(probe,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);assertDevicePrivateFile(probe,fstatSync(fd),0);}
  finally{if(fd!==undefined){closeSync(fd);unlinkSync(probe);}}
  console.log(`系统：${process.platform} / ${process.arch}\nNode：${process.versions.node}\n私有目录及文件权限检查通过（${process.platform==='win32'?'NTFS ACL':'POSIX'}）。没有读取账号、保存配对凭证或调用AI。\n${process.platform==='win32'?'Windows Codex可进行无正文check；文稿执行须准确真机验收，不继承Mac证明。':'新设备的原生任务与跨机连接仍需单独验收。'}`);
  if(process.platform==='win32'){try{const identity=await inspectWindowsCodexIdentity();console.log(`官方npm原生Codex：${identity.cliVersion} · ${identity.arch}\nCLI SHA-256：${identity.cliSha256}\n仅版本/字节检查，没有登录或模型检查。`);}catch{console.log('固定官方npm原生Codex尚未检测通过；可能仅有桌面App或安装布局不支持。不会自动安装，不搜索任务PATH。');}}
 }else if(mode==='pair'){
  if(existsSync(join(directory,'device-identity.json')))throw Error('已有设备身份，请先运行 run。若已撤销，请在设备管理中核对后保留旧目录并重新配置，不会自动覆盖。');
  if(!process.stdin.isTTY||!process.stdout.isTTY)throw Error('请在本机终端交互配对；不接受管道中的凭证');
  let hidden=false;
  const output=new Writable({write(chunk,_encoding,done){if(!hidden)process.stdout.write(chunk);done();}});
  const rl=createInterface({input:process.stdin,output,terminal:true});
  try{
   const origin=deviceServiceOrigin((await rl.question('协作服务地址（远程必须HTTPS）：')).trim());
   const name=(await rl.question('这台设备的名称：')).trim();
   process.stdout.write('粘贴一次性配对凭证（输入不显示）：');hidden=true;
   const token=(await rl.question('')).trim();hidden=false;process.stdout.write('\n');
   if(!['arm64','x64'].includes(process.arch)||!['darwin','linux','win32'].includes(process.platform))throw Error('本机系统或架构尚未支持');
   const client=new DeviceClient(origin),result=await client.claim(token,{name,platform:process.platform as 'darwin'|'linux'|'win32',arch:process.arch as 'arm64'|'x64',clientVersion:'0.1.0',protocolVersion:1});
   file.saveNew(client.credentialForLocalStorage());
   console.log(`设备码：${result.confirmationCode}\n回到“我的 AI → 连接自助与换机 → 设备管理与配对”，刷新并输入此设备码确认。\n${process.platform==='win32'?'Windows确认后register、check准备Codex；acceptance每个真实固定样本单独确认，准确通过后再次check、authorize。run仅保持在线。':'确认后依次运行register、check、authorize，再运行execute；run仅保持身份在线。'}`);
  }finally{hidden=false;rl.close();}
 }else if(mode==='acceptance-reconcile'){
  if(process.platform!=='win32'||!process.stdin.isTTY||!process.stdout.isTTY)throw Error('Windows验收核实须在本机终端完成');
  const pending=readWindowsAcceptancePending(directory),rl=createInterface({input:process.stdin,output:process.stdout});
  try{console.log(`固定文稿验收未完整结束：${pending.createdAt??'未知时间'}。先核对本机Codex及原会话已经停止；核实不代表没有消耗额度。`);
   if((await rl.question('确认外部进程已结束后输入“已核实验收停止”，其他内容退出：')).trim()==='已核实验收停止'){reconcileWindowsAcceptance(directory,true);console.log('验收阻止已核实解除；原验收没有被补写成功，不自动重新调用。');}
  }finally{rl.close();}
 }else if(mode==='acceptance'){
  if(process.platform!=='win32'||!process.stdin.isTTY||!process.stdout.isTTY)throw Error('Windows Codex真机验收须在原生Windows本机终端完成');
  if(existsSync(join(directory,'windows-acceptance-pending.json')))throw Error('Windows Codex有未完整结束的验收，请先核实原Agent停止并运行acceptance-reconcile');
  const credential=file.load(),client=new DeviceClient(credential.origin,credential);await client.identity();
  const records=new DeviceConnectionFile(directory,credential.origin,credential.deviceId),registration=records.load('codex'),connection=await client.registerConnection(registration);
  const meta=await client.connectionMetadata(connection.connectionId);if(meta.state!=='disabled')throw Error('请先在网页停用Codex连接再验收');
  const rl=createInterface({input:process.stdin,output:process.stdout}),workspace=await mkdtemp(join(directory,'windows-acceptance-'));
  try{
   const driver=deviceDriver('codex',directory,credential.deviceId,connection.connectionId),identity=await inspectWindowsCodexIdentity(),catalog=await driver.models(workspace);
   console.log(catalog.models.map(m=>`${m.id} · ${m.name}`).join('\n'));const model=(await rl.question('验收模型标识（沿用本人ChatGPT账号；默认思考设置）：')).trim();
   if(!catalog.models.some(m=>m.id===model))throw Error('请选择所属设备模型目录中的模型');
   try{loadWindowsCodexAcceptance(directory,identity,credential.deviceId,connection.connectionId,model);console.log('准确当前版本已有本机固定文稿验收；没有重复模型调用。请重新check后authorize。');return;}catch{/* No matching proof: explicit samples below. */}
   let pending=false;
   const result=await runWindowsCodexAcceptance(driver,workspace,{deviceId:credential.deviceId,connectionId:connection.connectionId,model},async sample=>{
    console.log(`固定样本 ${sample.id} · 模型 ${model} · 最长120秒\n${sample.input}\n这是一次真实模型调用，可能消耗与Mac共享的账号额度；只提供内存中的非敏感document.md。`);
    if((await rl.question('输入“确认本次验收调用”，其他内容退出：')).trim()!=='确认本次验收调用')return false;
    if(!pending){beginWindowsAcceptance(directory,{pid:process.pid,createdAt:new Date().toISOString(),workspace:workspace.split(/[\\/]/).at(-1)!,model,runtimeFingerprint:identity.runtimeFingerprint});pending=true;}return true;
   });
   saveWindowsCodexAcceptance(directory,workspace,result);finishWindowsAcceptance(directory,identity.runtimeFingerprint);
   console.log('Windows本机固定文稿、修订、只读审阅和明确中断取得记录；未证明跨机交接。重新运行check、authorize后，网页仍逐次确认文稿任务。');
  }finally{rl.close();/* Preserve separate acceptance evidence/failure directory. */}
 }else if(mode==='authorize'){
  if(!process.stdin.isTTY||!process.stdout.isTTY)throw Error('请在本机终端确认执行许可');
  const credential=file.load(),client=new DeviceClient(credential.origin,credential),identity=await client.identity();
  const records=new DeviceConnectionFile(directory,credential.origin,credential.deviceId);
  const store=new DeviceApprovalStore(directory,credential.origin,credential.deviceId,identity.ownerId),rl=createInterface({input:process.stdin,output:process.stdout});let workspace:string|undefined;
  try{
   const agent=(await rl.question('已检查且停用的产品（codex / hermes / qoder-cn / zcode）：')).trim();
   const registration=records.load(agent),c=await client.registerConnection(registration),meta=await client.connectionMetadata(c.connectionId);
   if(meta.state!=='disabled'||!meta.inspection)throw Error('请先在网页停用并运行 check，再授权');
   const inspection=meta.inspection;workspace=await mkdtemp(join(realpathSync(local),'device-authorize-'));
   let selected='',localInstructions:NonNullable<DeviceBinding['inheritedInstructionSnapshots']>=[];
   const report=await inspectDeviceConnection(deviceDriver(agent,directory,credential.deviceId,c.connectionId,true),workspace,inspection,async models=>{
    console.log(models.map(m=>`${m.id} · ${m.name}`).join('\n'));selected=(await rl.question('允许使用的模型标识：')).trim();return selected;
   },{directory,deviceId:credential.deviceId},process.platform,snapshots=>{localInstructions=snapshots;});
   if(report.policyFingerprint!==inspection.policyFingerprint||report.runtimeFingerprint!==inspection.runtimeFingerprint)throw Error('检查配置已变化，请先重新运行 check');
   const model=report.models.find(m=>m.id===selected)!;
   const effort=process.platform==='win32'?undefined:(await rl.question(`思考强度（${model.supportedReasoningEfforts?.join(' / ')||'无已确认档位'}；回车使用默认）：`)).trim()||undefined;
   if(process.platform==='win32')loadWindowsCodexAcceptance(directory,report.windowsCodex!.identity,credential.deviceId,c.connectionId,selected,effort);
   if(effort&&!model.supportedReasoningEfforts?.includes(effort as any))throw Error('思考强度未通过检查');
   let goalPolicy:DeviceGoalPolicy|undefined;
   const consent=(await rl.question('许可模式：回车仅逐次确认文稿；输入“两步接力”另允许网页先授权的开发→只读审阅：')).trim();
   if(consent&&consent!=='两步接力')return;
   if(consent==='两步接力'){
    if(inspection.goalProtocolVersion!==3||report.goalProtocolVersion!==3)throw Error('请先用新版设备端重新check，旧检查不能开放两步接力');
    const minutes=(await rl.question('每个Goal累计分钟上限（1–30；回车6）：')).trim()||'6';
    const seconds=(await rl.question('每步秒数上限（1–600；回车180）：')).trim()||'180';
    goalPolicy=deviceGoalPolicySchema.parse({protocolVersion:3,maxSteps:2,maxMinutes:Number(minutes),maxStepDurationMs:Number(seconds)*1000});
   }
   console.log(`设备：${credential.deviceId}\n服务：${credential.origin}\n产品：${agent} · 模型：${selected} · 思考：${effort??'默认'}\n许可24小时，仅独立文稿及只读审阅；共享项目由网页授权。\n${goalPolicy?`另允许网页先按准确范围授权的同设备两步接力：开发→只读审阅，累计最多${goalPolicy.maxMinutes}分钟、每步最多${goalPolicy.maxStepDurationMs/1000}秒；不自动修订、测试或采纳成果。`:'每次模型任务仍由你在网页确认，不允许自动接力。'}\n说明文件的校验记录只存本机；变化后须重新检查和授权。`);
   const confirmation=goalPolicy?'允许文稿及两步接力':'允许文稿执行';
   if((await rl.question(`输入“${confirmation}”确认，其他内容退出：`)).trim()!==confirmation)return;
   const old=store.list().find(p=>p.connectionId===c.connectionId);
   const saved=store.grant({connectionId:c.connectionId,deviceId:credential.deviceId,ownerId:identity.ownerId,agent:registration.agent,configVersion:meta.configVersion,runtimeRef:meta.runtimeRef,model:selected,effort:effort as any,policyFingerprint:report.policyFingerprint,inspectionVersion:report.version,runtimeFingerprint:report.runtimeFingerprint,inheritedInstructionSnapshots:localInstructions,...(goalPolicy?{goalPolicy}:{}),expiresAt:new Date(Date.now()+86400000-1000).toISOString()},old?.revision??0);
   const {approvalId,configVersion,policyFingerprint,expiresAt}=saved.binding;
   try{await client.grantConnection({connectionId:c.connectionId,approvalId,configVersion,runtimeRef:saved.binding.runtimeRef,policyFingerprint,expiresAt,model:selected,effort,...(goalPolicy?{goalPolicy}:{})});}
   catch(e){store.revoke(c.connectionId,saved.revision);throw e;}
   console.log(`文稿许可已保存；运行 npm run device -- execute 接收你在网页${goalPolicy?'逐次确认或按两步Goal范围先授权':'确认'}的任务。真实运行记录另行验证。`);
  }finally{rl.close();store.close();if(workspace)await rm(workspace,{recursive:true,force:true});}
 }else if(mode==='execute'){
  const credential=file.load(),client=new DeviceClient(credential.origin,credential),identity=await client.identity();
  const localJournal=openDeviceJournal(directory);let store:DeviceApprovalStore;
  try{store=new DeviceApprovalStore(directory,credential.origin,credential.deviceId,identity.ownerId);}catch(e){localJournal.close();throw e;}
  if(process.platform==='win32'&&existsSync(join(directory,'windows-acceptance-pending.json'))){localJournal.close();store.close();throw Error('Windows Codex有待核实验收，请先acceptance-reconcile，不启动任务');}
  let binding:DeviceBinding|undefined;
  const resolver=new DeviceBindingResolver(realpathSync(local),id=>{binding=store.read(id);return binding;},id=>deviceDriver(id,directory,credential.deviceId,binding!.connectionId,true),existsSync(join(directory,'local-workspaces','identity.json'))?LocalWorkspaceStore.openExisting(join(directory,'local-workspaces'),credential.deviceId):undefined);
  const runner=new DeviceDocumentRunner(client,localJournal.journal,p=>resolver.resolve(p));
  let stopped=false,heartbeatBusy=false,heartbeatError:unknown;
  const stop=()=>{stopped=true;runner.stop();};process.once('SIGINT',stop);process.once('SIGTERM',stop);
  let heartbeatTimer:NodeJS.Timeout|undefined;
  try{
   console.log('设备文稿执行端启动；仅接收网页已确认、与本地许可匹配的任务。Ctrl+C停止。');
   if(localJournal.journal.hasUnresolved())throw Error('本设备存在待核实运行，请先核实外部进程；不会重新执行');
   await client.heartbeat();
   heartbeatTimer=setInterval(()=>{if(stopped||heartbeatBusy)return;heartbeatBusy=true;
    void client.heartbeat().catch(e=>{heartbeatError=e;stop();}).finally(()=>{heartbeatBusy=false;});
   },30000);
   while(!stopped){
    const task=await client.pollTask();
    if(task){const result=await runner.run(task.packet);console.log(`任务 ${task.packet.runId} · ${result.state}`);if('localWorkspace'in result&&result.localWorkspace)console.log(`本机工作副本 ${result.localWorkspace.copyId} 已保留；propose核对差异后，再由本人writeback确认写回。`);}
    if(!stopped)await new Promise(r=>setTimeout(r,2000));
   }
   if(heartbeatError)throw heartbeatError;
  }finally{clearInterval(heartbeatTimer);runner.stop();localJournal.close();store.close();process.removeListener('SIGINT',stop);process.removeListener('SIGTERM',stop);}
 }else if(mode==='reconcile'){
  if(!process.stdin.isTTY||!process.stdout.isTTY)throw Error('请在本机终端核实停止');
  const credential=file.load(),client=new DeviceClient(credential.origin,credential);await client.identity();
  const localJournal=openDeviceJournal(directory),rl=createInterface({input:process.stdin,output:process.stdout});
  try{
   const entries=localJournal.journal.unresolved();
   if(!entries.length){console.log('没有本地未知运行；不会启动任务。');return;}
   entries.forEach((entry,index)=>console.log(`${index+1}. ${entry.run_id} · 状态待核实`));
   const answer=(await rl.question('核实哪个运行？输入序号，回车退出：')).trim();if(!answer)return;
   if(!/^[1-9][0-9]*$/.test(answer)||!entries[Number(answer)-1])throw Error('运行序号无效');
   const entry=entries[Number(answer)-1];
   const result=await reconcileDeviceRun({runId:entry.run_id,client,journal:localJournal.journal,
    confirmStopped:async()=>(await rl.question('检查本机及原Agent已结束后输入“已核实停止”，其他内容退出：')).trim()==='已核实停止'});
   if(result.reconciled)console.log('已保留原运行并核实停止；原任务不会再启动，不证明外部调用没有消耗额度。');
  }finally{rl.close();localJournal.close();}
 }else if(mode==='approvals'){
  if(!process.stdin.isTTY||!process.stdout.isTTY)throw Error('请在本机终端查看或撤销执行许可');
  const credential=file.load();
  // Local revocation must remain possible while the service or network is down.
  const store=new DeviceApprovalStore(directory,credential.origin,credential.deviceId);
  const rl=createInterface({input:process.stdin,output:process.stdout});
  try{
   const entries=store.list();
   if(!entries.length){console.log('没有本地执行许可。设备在线或检查通过不会自动授权AI调用。');return;}
   entries.forEach((entry,index)=>console.log(`${index+1}. ${entry.binding.agent} · ${entry.binding.model} · ${entry.revoked?'已撤销':Date.parse(entry.binding.expiresAt)<=Date.now()?'已过期':'有效'} · ${entry.binding.goalPolicy?`另允许两步接力，累计${entry.binding.goalPolicy.maxMinutes}分钟／每步${entry.binding.goalPolicy.maxStepDurationMs/1000}秒`:'仅逐次确认'} · 到期 ${entry.binding.expiresAt}`));
   const answer=(await rl.question('输入要撤销的序号，直接回车退出：')).trim();if(!answer)return;
   if(!/^[1-9][0-9]*$/.test(answer)||!entries[Number(answer)-1])throw Error('许可序号无效');
   const entry=entries[Number(answer)-1];store.revoke(entry.connectionId,entry.revision);
   console.log('本地许可已撤销；后续本地授权检查将拒绝执行。此操作不代表外部进程已停止。');
  }finally{rl.close();store.close();}
 }else if(mode==='register'){
  if(!process.stdin.isTTY||!process.stdout.isTTY)throw Error('请在本机终端交互登记连接');
  const credential=file.load(),client=new DeviceClient(credential.origin,credential);
  await client.identity();
  const rl=createInterface({input:process.stdin,output:process.stdout});
  try{
   console.log(`登记已有原生Agent，不安装软件、不登录、不调用模型。可选：${process.platform==='win32'?'codex':'codex / hermes / qoder-cn / zcode'}`);
   const agent=(await rl.question('产品标识：')).trim(),name=(await rl.question('AI昵称：')).trim();
   if(process.platform==='win32'&&agent!=='codex')throw Error('Windows当前仅准备Codex文稿，不开放其他原生Agent');
   const records=new DeviceConnectionFile(directory,credential.origin,credential.deviceId),draft=records.prepare(agent,name);
   const result=await client.registerConnection(draft);records.record(agent,result);
   console.log(`已登记：${draft.name}。连接编号：${result.connectionId}\n仍处于禁用、待检查状态，不可执行任务。重复登记复用原编号；改名请在“我的 AI”操作。`);
  }finally{rl.close();}
 }else if(mode==='check'){
  if(!process.stdin.isTTY||!process.stdout.isTTY)throw Error('请在本机终端交互检查连接');
  const credential=file.load(),client=new DeviceClient(credential.origin,credential);
  const records=new DeviceConnectionFile(directory,credential.origin,credential.deviceId);
  const rl=createInterface({input:process.stdin,output:process.stdout});let workspace:string|undefined;
  try{
   console.log('检查不发送任务正文，可能访问官方认证/模型目录服务。请先在网页停用该连接。');
   const agent=(await rl.question('已登记产品（codex / hermes / qoder-cn / zcode）：')).trim();
   const registration=records.load(agent),connection=await client.registerConnection(registration);records.record(agent,connection);
   const challenge=await client.beginInspection(connection.connectionId,connection.configVersion);
   workspace=await mkdtemp(join(realpathSync(local),'device-check-'));
   const report=await inspectDeviceConnection(deviceDriver(agent,directory,credential.deviceId,connection.connectionId),workspace,{inspectionId:challenge.inspectionId,connectionId:connection.connectionId,configVersion:connection.configVersion},async models=>{
    console.log(models.map(m=>`${m.id} · ${m.name}`).join('\n'));
    return (await rl.question('选择用于空会话检查的模型标识：')).trim();
   },{directory,deviceId:credential.deviceId});
   await client.reportInspection(report);
   console.log(`检查报告已回传，模型目录 ${report.models.length} 项；受控工具：${report.checks.controlledTools?'检查返回支持':'尚未确认'}。\n连接仍待平台验收，不会自动启用或执行任务。`);
  }finally{rl.close();if(workspace)await rm(workspace,{recursive:true,force:true});}
 }else{
  const credential=file.load(),client=new DeviceClient(credential.origin,credential);let stopped=false;
  const stop=()=>{stopped=true;};process.once('SIGINT',stop);process.once('SIGTERM',stop);
  try{
   console.log('设备身份服务启动；Ctrl+C停止。不会启动Agent或接收任务。');
   while(!stopped){await client.heartbeat();if(stopped)break;console.log(`设备在线 · ${new Date().toLocaleTimeString()}`);
    for(let i=0;i<30&&!stopped;i++)await new Promise(r=>setTimeout(r,1000));}
  }finally{process.removeListener('SIGINT',stop);process.removeListener('SIGTERM',stop);}
 }
}
main().catch(error=>{
 const mode=process.argv[2];
 if(['join','connect-finish','connect-status','connect-reconcile'].includes(mode)){
  console.error(deviceOnboardingDiagnostic(error,mode as 'join'|'connect-finish'|'connect-status'|'connect-reconcile'));process.exitCode=1;return;
 }
 const message=error instanceof Error?error.message:'';
 // Only our own fixed diagnostics, never raw OS paths, validation bodies or credentials.
 const safe=/^(用法：|Windows Codex|Windows验收|Windows当前|Windows原生Agent执行|Windows私有存储|Windows设备目录|Windows设备存储|已有设备身份|没有本地执行许可|请在本机终端|工作副本|原件已|该原目录|该目录|仅本机目录所有者|当前工作副本|本机目录|本机系统|设备通信失败|设备请求未通过|远程设备连接必须|设备服务地址只能|本设备存在待核实运行|运行尚未结束|运行序号无效|许可序号无效|请先在网页停用|检查配置已变化|思考强度未通过检查)/.test(message);
 console.error(safe?message:'设备端未完成操作。请检查配对确认、服务地址及私有凭证文件；不会自动重试或启动AI。');process.exitCode=1;
});
