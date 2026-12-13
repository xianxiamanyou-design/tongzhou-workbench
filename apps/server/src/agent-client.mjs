import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {homedir} from 'node:os';
import {join, dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {openSync, readFileSync, writeFileSync, closeSync, lstatSync, mkdirSync, readdirSync, fstatSync, constants, fsyncSync} from 'node:fs';
import {configureAgent,configurationAdapters,resolveAgentConfiguration} from './agent-config-adapters.mjs';
import {inspectDeepSeekConfigurationRuntime} from './deepseek-config-runtime.mjs';
import {createStandaloneWindowsConfigurationBackend} from './agent-config-windows-backend.mjs';
import {startAgentMcp,checkAgentMcp} from './agent-client-mcp.mjs';
import {auditWindowsDevicePrivateStorageAsync,windowsUserDataFoldersAsync} from '../../../packages/local-files/src/windows-private-storage.mjs';
import {prepareWindowsPreservationComponents} from '../../../packages/local-files/src/windows-preservation.mjs';

const hex = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const uuid = s => typeof s === 'string' && /^[a-f0-9-]{36}$/.test(s);
let stage='input';
async function privacy(path,directory,create=false) {
  if(process.platform==='win32') {
    await auditWindowsDevicePrivateStorageAsync(path,create?'ensure-directory':directory?'audit-directory':'audit-file');
  } else {
    for(let p=path;;p=dirname(p)) {try{if(lstatSync(p).isSymbolicLink())throw Error('私有存储不能经过符号链接');}catch(e){if(e.code!=='ENOENT')throw e;}if(dirname(p)===p)break;}
    if(create)mkdirSync(path,{recursive:true,mode:0o700});
    const s=lstatSync(path);if(s.uid!==process.getuid()||(s.mode&0o077)||s.isSymbolicLink()||s.isDirectory()!==directory||(!directory&&(s.nlink!==1||s.size>32768)))throw Error('私有存储必须仅本人可访问');
  }
}
const sameFile=(a,b)=>['dev','ino','size','nlink','birthtimeNs','ctimeNs','mtimeNs'].every(key=>a[key]===b[key]);
async function load(path) {
  const st=lstatSync(path,{bigint:true});if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1n||st.size>32768n)throw Error('身份文件类型或大小异常');
  await privacy(path,false);const fd=openSync(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
  try{
    if(!sameFile(st,fstatSync(fd,{bigint:true})))throw Error('身份文件已变化');
    const text=readFileSync(fd,'utf8');
    if(!sameFile(st,fstatSync(fd,{bigint:true}))||!sameFile(st,lstatSync(path,{bigint:true})))throw Error('身份文件已变化');
    return JSON.parse(text);
  }finally{closeSync(fd);}
}
async function saveNew(path,value) {const fd=openSync(path,'wx',0o600);let saved;try{writeFileSync(fd,JSON.stringify(value));fsyncSync(fd);saved=fstatSync(fd,{bigint:true});}finally{closeSync(fd);}await privacy(path,false);if(!sameFile(saved,lstatSync(path,{bigint:true})))throw Error('新保存的身份记录已变化；保留现场，不登记其他身份');if(process.platform!=='win32'){const parent=openSync(dirname(path),constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);try{fsyncSync(parent);}finally{closeSync(parent);}}}
// Configuration preferences contain no secret and never rewrite the identity
// loaded before an awaited MCP check. Each target is an immutable owned slot.
function targetRecord(record,target){return {version:1,origin:record.origin,enrollmentId:record.enrollmentId,clientId:record.clientId,target};}
async function readTarget(path,record,target){const value=await load(path),expected=targetRecord(record,target);if(JSON.stringify(Object.keys(value).sort())!==JSON.stringify(Object.keys(expected).sort())||Object.keys(expected).some(key=>value[key]!==expected[key]))throw Error('原连接的配置记录需要核实；身份和配置保留');return target;}
async function rememberedTarget(directory,record){
  let files;try{lstatSync(directory);await privacy(directory,true);files=readdirSync(directory);}catch(error){if(error.code==='ENOENT')return record.configurationTarget;throw error;}
  const known=new Set(configurationAdapters.map(adapter=>adapter.id));
  const targets=[];for(const name of files.filter(name=>name.startsWith('target-')&&name.endsWith('.json'))){const target=name.slice(7,-5);if(!known.has(target))throw Error('原连接的配置记录需要核实');targets.push(await readTarget(join(directory,name),record,target));}
  if(targets.length>1)throw Error('原连接配置了多个Agent；请明确选择需要检查的原Agent，不会自动更换配置');
  return targets[0]??record.configurationTarget;
}
async function assertSameIdentity(record,identityPath){
  const live=await load(identityPath);
  if(['protocolVersion','origin','enrollmentId','clientId','clientSecret','clientLabel'].some(key=>live[key]!==record[key]))throw Error('配置期间原连接身份已变化；未改写身份，请核实原连接');
}
async function rememberTarget(directory,record,target,identityPath){
  await assertSameIdentity(record,identityPath);
  const path=join(directory,`target-${target}.json`);
  try{await saveNew(path,targetRecord(record,target));}catch(error){if(error.code!=='EEXIST')throw error;await readTarget(path,record,target);}
}
// The selected DSH profile stays on this device, bound to the same identity.
// A later status/repair can recover it without asking the user to choose again.
async function selectedProfile(directory,record,target,args,identityPath){
  const adapter=configurationAdapters.find(value=>value.id===target);
  const requested=args.configurationProfile,requestedRuntime=args.configurationRuntime,remember=args.action!=='status'&&args.action!=='rollback';
  if(!adapter?.profileRequired){if(requested!==undefined||requestedRuntime!==undefined)throw Object.assign(Error('此 Agent 不使用工作配置目录参数。'),{diagnosticCode:'TZ_CONFIG_PATH'});return {};}
  const path=join(directory,`profile-${target}.json`),base=targetRecord(record,target);let saved;
  try{saved=await load(path);}catch(error){if(error.code!=='ENOENT')throw error;}
  if(saved&&(JSON.stringify(Object.keys(saved).sort())!==JSON.stringify([...Object.keys(base),'profilePath','runtimeManifestPath','runtimeFingerprint'].sort())||Object.keys(base).some(key=>saved[key]!==base[key])||typeof saved.profilePath!=='string'||typeof saved.runtimeManifestPath!=='string'||!hex(saved.runtimeFingerprint)))throw Object.assign(Error('原工作配置目录记录需要核实，保留身份和设置。'),{diagnosticCode:'TZ_CONFIG_JOURNAL'});
  if(saved&&requested!==undefined&&requested!==saved.profilePath)throw Object.assign(Error('这条连接已绑定另一工作配置目录；不会静默切换，请继续使用原目录。'),{diagnosticCode:'TZ_CONFIG_PROFILE_CHANGED'});
  if(saved&&requestedRuntime!==undefined&&requestedRuntime!==saved.runtimeManifestPath)throw Object.assign(Error('这条连接已绑定另一 dsh 安装来源；不会静默切换，请核对原安装。'),{diagnosticCode:'TZ_CONFIG_RUNTIME_CHANGED'});
  const profilePath=saved?.profilePath??requested,runtimeManifestPath=saved?.runtimeManifestPath??requestedRuntime;
  resolveAgentConfiguration(target,{profilePath});
  // Rollback only restores our exact recorded row, even if DSH was removed.
  if(args.action==='rollback')return {profilePath,runtimeManifestPath};
  const runtime=inspectDeepSeekConfigurationRuntime({profilePath,runtimeManifestPath});
  const runtimeFingerprint=createHash('sha256').update(JSON.stringify(runtime)).digest('hex');
  const receipt={...base,profilePath,runtimeManifestPath,runtimeFingerprint},receiptPath=join(directory,`runtime-${target}-${runtimeFingerprint}.json`);
  if(saved&&saved.runtimeFingerprint!==runtimeFingerprint&&args.repair!==true){
    let previous;try{previous=await load(receiptPath);}catch(error){if(error.code!=='ENOENT')throw error;}
    if(JSON.stringify(previous)!==JSON.stringify(receipt))throw Object.assign(Error('dsh 程序或插件已更新，原连接保留；请使用原连接的修复入口重新检查。'),{diagnosticCode:'TZ_CONFIG_RUNTIME_CHANGED'});
  }
  if(remember&&!saved){
    await assertSameIdentity(record,identityPath);
    try{await saveNew(path,receipt);}
    catch(error){if(error.code!=='EEXIST')throw error;const actual=await load(path);if(JSON.stringify(actual)!==JSON.stringify(receipt))throw Object.assign(Error('工作配置目录选择发生冲突，未修改 Agent 设置。'),{diagnosticCode:'TZ_CONFIG_PROFILE_CHANGED'});}
  }
  const checkRuntime=()=>{
    if(runtimeFingerprint!==createHash('sha256').update(JSON.stringify(inspectDeepSeekConfigurationRuntime({profilePath,runtimeManifestPath}))).digest('hex'))throw Object.assign(Error('dsh 安装在检查期间变化；原连接保留，请重新核对。'),{diagnosticCode:'TZ_CONFIG_RUNTIME_CHANGED'});
  };
  return {profilePath,runtimeManifestPath,checkRuntime,rememberRuntime:async()=>{
    await assertSameIdentity(record,identityPath);checkRuntime();
    try{await saveNew(receiptPath,receipt);}catch(error){if(error.code!=='EEXIST')throw error;if(JSON.stringify(await load(receiptPath))!==JSON.stringify(receipt))throw Object.assign(Error('原 dsh 安装检查记录不一致；保留现场。'),{diagnosticCode:'TZ_CONFIG_JOURNAL'});}
  }};
}
function checkedOrigin(value){const url=new URL(value);if(url.username||url.password||url.search||url.hash||url.pathname!=='/'||!(url.protocol==='https:'||(url.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(url.hostname)))||value!==url.origin)throw Error('服务地址需要HTTPS或本机回环地址');return url.origin;}
async function authorizedRequest(record,endpoint,body,anonymous=false){const origin=checkedOrigin(record.origin);const r=await fetch(`${origin}${endpoint}`,{method:body===undefined?'GET':'POST',headers:{...(body===undefined?{}:{'content-type':'application/json'}),...(anonymous?{}:{authorization:`Bearer ${record.clientSecret}`})},body:body===undefined?undefined:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(20000)});if(!r.ok)throw Object.assign(Error(`同舟返回 ${r.status}；原身份保留，可查询状态后重试。`),{status:r.status});const text=await r.text();if(Buffer.byteLength(text)>2*1024*1024)throw Error('服务响应过大');return JSON.parse(text);}
async function main() {
  // Local candidate preparation is deliberately separate from enrollment and
  // product configuration. It accepts no token, command, model or remote URL.
  if(process.argv[2]==='--prepare-windows-components'){
    stage='windows-component-preparation';
    if(process.argv.length!==4||process.platform!=='win32'||resolve(process.argv[3])!==process.argv[3])throw Error('Windows组件准备需要本机已有私有目录的准确路径');
    const [major,minor]=process.versions.node.split('.').map(Number);if(major<22||(major===22&&minor<13))throw Error('组件准备需要Node.js 22.13或以上');
    const prepared=await prepareWindowsPreservationComponents({storageRoot:process.argv[3],checkPrivateStorage:privacy});
    console.log(JSON.stringify({status:'prepared',...prepared,modelCalls:0,backgroundExecution:false,configurationChanged:false}));return;
  }
  if(process.argv[2]==='--mcp'){
    stage='existing-identity';const path=process.argv[3];if(!path||resolve(path)!==path||process.argv.length!==4)throw Error('MCP须使用准确私有身份路径');
    const record=await load(path);if(!uuid(record.clientId)||!hex(record.clientSecret))throw Error('身份格式错误');
    await startAgentMcp((endpoint,body)=>authorizedRequest(record,endpoint,body));return;
  }
  let input='';for await(const c of process.stdin){input+=c;if(Buffer.byteLength(input)>250000)throw Error('输入过大');}
  let args;try{args=JSON.parse(input);}catch{throw Error('输入格式不正确；请保留原申请，用完整JSON重试');}
  if(!['connect','status','request','configure','rollback'].includes(args.action))throw Error('只支持接入、状态检查、配置恢复或已授权请求');
  stage='environment';
  const [major,minor]=process.versions.node.split('.').map(Number);if(major<22||(major===22&&minor<13))throw Error('请先完成同舟环境准备，需要Node.js 22.13或以上');
  stage='address';
  const origin=checkedOrigin(args.origin);
  stage='private-storage';
  let folder=args.storageRoot;
  if(folder!==undefined&&(typeof folder!=='string'||resolve(folder)!==folder))throw Error('存储目录须为完整绝对路径');
  if(!folder)folder=process.platform==='win32'?join((await windowsUserDataFoldersAsync()).local,'Tongzhou Agent'):join(homedir(),'.tongzhou-agent');
  await privacy(folder,true,args.action==='connect');
  const namespace=join(folder,createHash('sha256').update(origin).digest('hex').slice(0,20));await privacy(namespace,true,args.action==='connect');
  if(!uuid(args.enrollmentId))throw Error('申请编号不正确');
  stage='existing-identity';
  let path=join(namespace,`${args.enrollmentId}.json`);
  if(args.clientLabel!==undefined&&(typeof args.clientLabel!=='string'||!args.clientLabel.trim()||args.clientLabel.length>100))throw Error('Agent名称不正确');
  if(args.clientLabel&&args.action!=='status') {
    const files=readdirSync(namespace).filter(f=>/^[a-f0-9-]{36}\.json$/.test(f));if(files.length>200)throw Error('本机身份过多，请先查看现有连接');
    const previous=[];for(const name of files){const savedPath=join(namespace,name),savedRecord=await load(savedPath);if(savedRecord.clientLabel===args.clientLabel)previous.push({path:savedPath,record:savedRecord});}
    if(previous.length>1)throw Error('存在多个同名本机身份，请明确选择原连接');
    if(previous.length===1)path=previous[0].path;
  }
  let record;try{record=await load(path);}catch(e){if(e.code!=='ENOENT')throw e;if(args.action!=='connect')throw Error('此申请尚无本机身份；状态查询没有创建新连接');record={protocolVersion:'1',origin,enrollmentId:args.enrollmentId,clientLabel:args.clientLabel,clientId:randomUUID(),clientSecret:randomBytes(32).toString('hex')};try{await saveNew(path,record);}catch(e){if(e.code!=='EEXIST')throw e;record=await load(path);}}
  if(record.origin!==origin||!uuid(record.enrollmentId)||!uuid(record.clientId)||!hex(record.clientSecret))throw Error('本机身份记录需要核实，请勿删除后重连');
  const request=(endpoint,body,anonymous=false)=>authorizedRequest(record,endpoint,body,anonymous);
  if(['connect','status','configure','rollback'].includes(args.action)) {
    let identity;
    stage='identity-check';
    try{identity=await request('/api/agent/v1/identity');}catch(e){if(args.action==='status'||e.status!==401||record.enrollmentId!==args.enrollmentId)throw e;if(!hex(args.token))throw Error('需要当前短时接入凭据；不会自动创建新申请');stage='registration';await request('/api/agent/v1/enrollments/claim',{enrollmentId:args.enrollmentId,token:args.token,clientId:record.clientId,clientSecret:record.clientSecret,platform:['darwin','win32','linux'].includes(process.platform)?process.platform:'other'},true);stage='identity-check';identity=await request('/api/agent/v1/identity');}
    stage='permissions';
    for(const key of ['projectIds','scopes'])if(args[key]&&JSON.stringify([...args[key]].sort())!==JSON.stringify([...identity.connection[key]].sort()))throw Error('已找到原连接，但此次权限不同；原授权保留，需要在网页明确调整，未新建身份');
    for(const [key,legacy] of [['projectScope','selected'],['dataAccess','project']])if(args[key]!==undefined&&args[key]!== (identity.connection[key]??legacy))throw Error('原连接的资料范围不同；请先在网页调整原连接，不能通过重新接入扩大权限');
    let configuration;
    const configurationRoot=join(namespace,record.enrollmentId+'-configuration');
    const target=args.configurationTarget??await rememberedTarget(configurationRoot,record);
    if(target){
      stage='configuration';const journalRoot=join(namespace,record.enrollmentId+'-configuration');await privacy(journalRoot,true,true);
      try{
        // Persist the selected, known Agent before its first configuration
        // attempt. A failure or lost response must remain discoverable under
        // this identity when a later status request omits the original target.
        // This slot contains no credential and grants no execution permission.
        if(args.action!=='status'&&args.action!=='rollback'&&configurationAdapters.some(adapter=>adapter.id===target))await rememberTarget(journalRoot,record,target,path);
        const selected=await selectedProfile(journalRoot,record,target,args,path),{profilePath,runtimeManifestPath}=selected;
        let windowsBackend;
        // This is a build-time switch for a separately labelled local test
        // artifact, never an enrollment JSON value or environment variable.
        // Source-tree execution and the ordinary download keep it disabled.
        if(process.platform==='win32'&&typeof __TZ_WINDOWS_CONFIGURATION_CANDIDATE__!=='undefined'&&__TZ_WINDOWS_CONFIGURATION_CANDIDATE__===true){
          await assertSameIdentity(record,path);
          const {configPath}=resolveAgentConfiguration(target,{profilePath}),entryName='tongzhou_'+createHash('sha256').update(JSON.stringify([origin,record.clientId])).digest('hex').slice(0,16);
          windowsBackend=await createStandaloneWindowsConfigurationBackend({configPath,journalRoot,scope:{target,clientId:record.clientId,entryName},privacyCheck:privacy,prepareComponents:args.action!=='status'&&args.action!=='rollback'});
          await assertSameIdentity(record,path);
        }
        configuration=await configureAgent({target,origin,clientId:record.clientId,identityPath:path,clientPath:fileURLToPath(import.meta.url),journalRoot,privacyCheck:privacy,profilePath,runtimeManifestPath,
          action:args.action==='status'?'inspect':args.action==='rollback'?'rollback':'configure',repair:args.repair===true,windowsBackend,
          // Keep the identity check inside the reversible configuration
          // transaction as well as after it. A concurrent account change
          // must restore our own MCP entry without replacing the new record.
          verify:async()=>{await assertSameIdentity(record,path);await checkAgentMcp(fileURLToPath(import.meta.url),path);await assertSameIdentity(record,path);selected.checkRuntime?.();}});
        if(configuration.state==='configured')await selected.rememberRuntime?.();
        if(args.action!=='status'&&args.action!=='rollback')await assertSameIdentity(record,path);
      }catch(e){configuration={state:'blocked',target,diagnosticCode:e.diagnosticCode??'TZ_CONFIG_FAILED',message:e.message,recovery:'保留原身份和私有保留件。保存结果未知时，请明确选择回滚或修复；不会自动重发原配置操作。'};}
      try{await request('/api/agent/v1/configuration',{target,state:configuration.state==='configured'?'needs-reload':configuration.state,diagnosticCode:configuration.diagnosticCode});}catch{configuration.reportPending=true;}
    }
    console.log(JSON.stringify({status:'connected',identity,configuration,enrollmentId:record.enrollmentId,privateIdentityPath:path,modelCalls:0,backgroundExecution:false}));return;
  }
  const endpoint=args.endpoint;
  stage='request';
  const continuation=typeof endpoint==='string'&&/^\/api\/agent\/v1\/document-tasks\/([a-f0-9-]{36})\/continuations(?:\?after=(0|[1-9][0-9]{0,15}))?$/.exec(endpoint);
  const readContinuation=continuation&&uuid(continuation[1])&&Number.isSafeInteger(Number(continuation[2]??0));
  if(typeof endpoint!=='string'||(!/^\/api\/agent\/v1\/(?:identity|capabilities|projects(?:\/[^/?#]+)?|tasks(?:\/[^/?#]+(?:\/(?:claim|progress|submit|context|complete-reading))?)?|versions\/[^/?#]+\/[^/?#]+)$/.test(endpoint)&&!readContinuation)||endpoint.includes('%')||endpoint.includes('..'))throw Error('该操作不在同舟协作接口范围内');
  if(readContinuation&&args.body!==undefined)throw Error('交班记录只支持读取；不会发送写入请求');
  console.log(JSON.stringify(await request(endpoint,args.body)));
}
main().catch(e=>{
  const messages={input:'输入格式不完整，请让Agent使用完整JSON重试。',environment:'请使用同舟准备包完成Node环境准备。',address:'服务地址需要HTTPS或本机回环地址。','private-storage':'私有目录检查未通过；Windows需本机NTFS和系统PowerShell，Mac需本人私有目录。不要放宽权限。','windows-component-preparation':'Windows固定组件准备未完成；需要已有的本人私有NTFS目录。原配置和身份未改动，已有或不完整文件保留，不自动覆盖。','existing-identity':'本机身份缺失、重复或文件异常；请查看现有连接，不要删除后重新创建。','identity-check':'无法确认原连接；检查服务是否在线或授权是否已撤销。',registration:'接入申请未确认；可能已过期或服务不可达。用同一申请查询/重试。',permissions:'找到原连接但此次权限不同；保留原授权，请在网页明确调整。',request:'本次协作请求未确认，请查询原任务并使用同一提交标识重试。'};
  console.error(JSON.stringify({status:'incomplete',diagnosticCode:e.diagnosticCode??'TZ_AGENT_'+stage.toUpperCase().replaceAll('-','_'),message:messages[stage]??'配置未完成；原身份保留，请查询状态后继续。',...(Number.isInteger(e?.status)?{httpStatus:e.status}:{}),identityPreserved:true}));process.exitCode=1;
});
