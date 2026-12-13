/** Native setup supervisor. No npm dependency is required to prepare a release. */
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline/promises';
import {randomUUID} from 'node:crypto';
import {lstat, mkdir, open, readFile, readdir, rename, unlink, chmod} from 'node:fs/promises';
import {dirname, isAbsolute, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {verifyPackage, verifyPreparedRelease, preparedDependencyBinding, relocatePreparedDependencyLinks, verifyPinnedRuntime, verifyPinnedNpm, sha256, releaseRegularFile} from './manifest.mjs';
import {verifyWebArtifact, copyWebArtifact} from './web-artifact.mjs';
import {assertStableServiceAdoptionReady, inspectStableServiceAdoptionOperation, planStableServiceAdoption, stableServiceAdoptionBlockedReason} from './stable-service-adoption.mjs';

const emit = frame => process.stdout.write(JSON.stringify(frame) + '\n');
const absolute = value => { if (!isAbsolute(value ?? '') || value.includes('\0')) throw Error('安装路径无效'); return resolve(value); };
function startPort(value) {
  if (!Number.isInteger(value) || value < 1024 || value > 65535) throw Error('启动端口无效，请使用1024至65535的整数');
  return value;
}
function decimalStartPort(value) {
  if (typeof value !== 'string' || !/^[1-9][0-9]{3,4}$/.test(value)) throw Error('启动端口无效，请使用1024至65535的整数');
  return startPort(Number(value));
}
async function plainParents(path) {
  for (let at = path;; at = dirname(at)) {
    const s = await lstat(at);
    if (!s.isDirectory() || s.isSymbolicLink()) throw Error('安装路径不能经过链接');
    if (dirname(at) === at) break;
  }
}
async function privateRoot(root) {
  await mkdir(root, {recursive:true, mode:0o700}); await plainParents(root);
  if (process.platform !== 'win32') {
    const s = await lstat(root);
    if (s.uid !== process.getuid() || (s.mode & 0o077)) throw Error('安装目录须仅本人可访问');
  }
}
function environment(runtime,source) {
  const env = {PATH: dirname(runtime), NODE_NO_WARNINGS:'1', npm_config_registry:'https://registry.npmjs.org', npm_config_ignore_scripts:'true'};
  for (const key of ['HOME','USERPROFILE','LOCALAPPDATA','APPDATA','SystemRoot','WINDIR','TEMP','TMP','TMPDIR',
    'HTTP_PROXY','HTTPS_PROXY','NO_PROXY','http_proxy','https_proxy','no_proxy']) if (process.env[key]) env[key] = process.env[key];
  // Build tools may use fixed OS tools, never a user's custom/global Agent PATH.
  env.PATH += process.platform === 'win32' ? `;${join(env.SystemRoot ?? 'C:\\Windows','System32')}` : ':/usr/bin:/bin:/usr/sbin:/sbin';
  // Never discover TypeScript configuration from an unrelated parent or task
  // directory. Each caller supplies its already verified release source root.
  if(source)env.TSX_TSCONFIG_PATH=join(source,'tsconfig.json');
  return env;
}
async function runtimeCheck(runtime, verifyRuntime=verifyPinnedRuntime, target=`${process.platform}-${process.arch}`) {
  runtime = absolute(runtime);
  const s = await lstat(runtime);
  if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1 || resolve(process.execPath) !== runtime || process.versions.node !== '24.16.0') throw Error('请使用准备窗口提供的固定运行环境');
  await verifyRuntime(runtime,target);
  return runtime;
}
function dependencyDiagnostic() {
  // Observe only complete, bounded npm log lines. Never retain or expose raw
  // paths, URLs, headers, credentials or an unbounded subprocess stderr tail.
  let pending='',discard=false;
  const seen=new Set();
  const inspect=line=>{
    const code=/^npm error code (EINTEGRITY|ENOSPC|EACCES|EPERM|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ECONNREFUSED)\s*$/.exec(line);
    if(code)seen.add(code[1]);
    const fetch=/^npm http fetch [^\r\n]*\battempt [0-9]+ failed with (ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ECONNREFUSED)\s*$/.exec(line);
    if(fetch)seen.add(fetch[1]);
    if(line==='npm error Exit handler never called!')seen.add('NPM_EXIT');
  };
  return {
    write(chunk,final=false) {
      for(const piece of chunk.toString().split(/(?<=\n)/)) {
        const ends=piece.endsWith('\n');
        if(!discard) {
          if(pending.length+piece.length>2048){pending='';discard=true;}
          else pending+=piece;
        }
        if(ends){if(!discard)inspect(pending.replace(/\r?\n$/,''));pending='';discard=false;}
      }
      if(final){if(!discard)inspect(pending);pending='';discard=false;}
    },
    message() {
      const retained='旧版本和数据已保留；没有自动重试。';
      if(seen.has('EINTEGRITY'))return '依赖资源校验未通过（TZ_SETUP_INTEGRITY）；保留本次记录，不要跳过校验。'+retained;
      if(seen.has('ENOSPC'))return '依赖准备时存储空间不足（TZ_SETUP_SPACE）；请核对所选目录的可用空间。'+retained;
      if(seen.has('EACCES')||seen.has('EPERM'))return '依赖准备遇到文件权限限制（TZ_SETUP_PERMISSION）；请核对所选目录，不会绕过系统保护。'+retained;
      if([...seen].some(code=>['ECONNRESET','ETIMEDOUT','EAI_AGAIN','ENOTFOUND','ECONNREFUSED'].includes(code)))return '依赖准备未完成，下载期间出现连接中断或网络不可用（TZ_SETUP_NETWORK）；请核对网络后再手动继续。'+retained;
      if(seen.has('NPM_EXIT'))return '依赖程序未完成正常退出（TZ_SETUP_NPM_EXIT）；请保留本次准备记录进行核对。'+retained;
      return '依赖准备未通过（TZ_SETUP_DEPENDENCIES）；请保留本次记录，核对网络、空间及目录权限。'+retained;
    },
  };
}
function run(runtime, args, cwd, env = environment(runtime,cwd), limit = 65536, jsonError = false, dependencyInstall = false) {
  return new Promise((accept,reject) => {
    const child = spawn(runtime,args,{cwd,env,stdio:['ignore','pipe','pipe'],shell:false,windowsHide:true});
    const diagnostic=dependencyInstall?dependencyDiagnostic():undefined;
    let output='', bytes=0;
    child.stdout.on('data',chunk=>{bytes+=chunk.length; if(bytes<=limit) output+=chunk.toString();});
    child.stderr.on('data',chunk=>{diagnostic?.write(chunk);});
    child.on('error',()=>reject(Error('准备程序无法启动，请检查系统允许的程序运行权限')));
    child.on('close',code=>{
      diagnostic?.write('',true);
      if(code===0 && bytes<=limit)return accept(output);
      // A recovered HTTP retry cannot turn an otherwise successful npm exit
      // into failure. An output overflow also never proves a network failure.
      if(dependencyInstall && code!==0)return reject(Error(diagnostic.message()));
      if(jsonError && bytes<=limit){try{const frame=JSON.parse(output.trim());if(frame.state==='error' && typeof frame.message==='string' && frame.message.length<=500 && /^[\u4e00-\u9fff]/.test(frame.message))return reject(Error(frame.message));}catch{}}
      reject(Error('准备步骤未通过；旧版本和数据已保留，请查看网络和磁盘空间后重试'));
    });
  });
}
/** Internal subprocess boundary, also used by the offline regression harness. */
export {run as runDistributionCommand};
const exactKeys = (value,required,optional=[]) => value && typeof value==='object' && !Array.isArray(value) && required.every(key=>Object.hasOwn(value,key)) && Object.keys(value).every(key=>[...required,...optional].includes(key));
const uuid = value => typeof value==='string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
async function privateExisting(path,directory=false) {
  await plainParents(directory?path:dirname(path));
  const info=await lstat(path);
  if(!(directory?info.isDirectory():info.isFile()) || info.isSymbolicLink() || !directory&&info.nlink!==1 ||
    process.platform!=='win32' && (info.uid!==process.getuid() || info.mode & 0o077)) throw Error('当前版本状态或数据目录权限无效');
}
const connectCommands=['connect-join','connect-status','connect-finish'];

/** Native setup creates this marker only in its separate private child. It is
 * an installation boundary, not a licence to migrate daily account/device data. */
async function independentTrial(root) {
  const path=join(root,'independent-trial.json');
  try { await privateExisting(path); }
  catch(error) { if(error.code==='ENOENT')return false;throw error; }
  let marker;try {marker=JSON.parse((await releaseRegularFile(path,1024)).toString('utf8'));}catch{throw Error('独立试用记录无效；原版本和资料均已保留');}
  if(!exactKeys(marker,['format','schemaVersion','port']) || marker.format!=='tongzhou-independent-trial' || marker.schemaVersion!==1 || marker.port!==4382)
    throw Error('独立试用记录无效；原版本和资料均已保留');
  return true;
}

/** Only fixed diagnostics leave the dispatcher. childStarted refers to the
 * device onboarding child, not the read-only lifecycle preflight process. */
export class ConnectControlError extends Error {
  constructor(command,childStarted=false,reason='local') {
    const started=childStarted===true;
    const diagnosticCode=reason==='context'?'TZ_CONNECT_CONTEXT':started?
      command==='connect-join'?'TZ_CONNECT_JOIN':command==='connect-finish'?'TZ_CONNECT_REGISTRATION_PENDING':'TZ_CONNECT_STATUS':
      reason==='arguments'?'TZ_CONNECT_ARGUMENTS':'TZ_CONNECT_LOCAL';
    const message=started?
      reason==='context'?`接入来源、Agent 或安装版本已变化（${diagnosticCode}）；设备接入子进程已启动，该次结果待核实。保留原记录并只读查看状态，不自动重复申请或登记。`:
      command==='connect-status'?`设备接入子进程已启动，但状态结果未通过核对（${diagnosticCode}）；本次查询结果待核实。保留身份和记录，不自动申请或登记。`:
      `设备接入子进程已启动，但返回结果未通过核对（${diagnosticCode}）；该次申请或登记结果待核实。保留身份和记录，先只读查看状态，不自动重复申请或登记。`:
      reason==='arguments'?`接入入口参数未通过检查（${diagnosticCode}）；设备接入子进程未启动。保留原记录，不自动重试。`:
      reason==='context'?`接入来源、Agent 或安装版本已变化（${diagnosticCode}）；设备接入子进程未启动。保留原记录，未自动继续。`:
      reason==='busy'?`另一个安装、启动或回退正在进行（${diagnosticCode}）；设备接入子进程未启动。保留原窗口，不重复接入。`:
      `本机接入预检未通过（${diagnosticCode}）；请核对固定运行环境、安装及当前版本记录。设备接入子进程未启动，不表示设备尚未登记。保留原记录，不自动重试。`;
    super(message);this.name='ConnectControlError';
    this.frame=Object.freeze({state:'error',stage:started?'unverified':'preflight',diagnosticCode,childStarted:started,exitCode:1,message});
  }
}

/** Internal bindings for controlled contract fixtures; public APIs and the CLI
 * use the strict host/runtime policy below. No environment or CLI selects this. */
export function createDistributionControl({target=()=>`${process.platform}-${process.arch}`,verifyRuntime=verifyPinnedRuntime,verifyNpm=verifyPinnedNpm}={}) {
  const checkRuntime=runtime=>runtimeCheck(runtime,verifyRuntime,target());
  const verifiedPrepared=async(directory,runtime)=>{
    // Always authenticate actual source, dependencies, build and receipt bytes.
    const verified=await verifyPreparedRelease(directory);
    if(verified.manifest.target!==target())throw Error('安装包与当前电脑系统或架构不一致');
    await verifyRuntime(runtime,verified.manifest.target);
    return verified;
  };
  const independentSessionContract=async(current,runtime)=>{
    const path='source/scripts/distribution/local-session-contract.json';
    const directory=dirname(current.sourceDirectory);
    const verified=await verifiedPrepared(directory,runtime);
    const entry=verified.manifest.files.find(file=>file.path===path);
    const incompatible=()=>Error('当前版本不支持独立试用的登录隔离；请先准备新版，原版本和数据已保留');
    if(!entry)throw incompatible();
    let bytes, declaration;
    try {
      bytes=await releaseRegularFile(join(directory,path),1024);
      declaration=JSON.parse(bytes.toString('utf8'));
    }catch{throw incompatible();}
    if(bytes.length!==entry.size || sha256(bytes)!==entry.sha256 ||
      !exactKeys(declaration,['format','schemaVersion']) ||
      declaration.format!=='tongzhou-local-session-contract' || declaration.schemaVersion!==1)throw incompatible();
  };
/** Authenticate the entire activation tuple before importing any installed code. */
async function activeTuple(root,runtime) {
  root=absolute(root);await privateExisting(root,true);
  await assertStableServiceAdoptionReady(root);
  let raw;
  try {await privateExisting(join(root,'current.json'));raw=JSON.parse((await releaseRegularFile(join(root,'current.json'),1024)).toString());}
  catch(e) {if(e.code==='ENOENT') return null; throw e;}
  if (!exactKeys(raw,['schemaVersion','releaseId','activationId','dataId']) || raw.schemaVersion!==1 || !/^[a-z0-9][a-z0-9.-]{0,99}$/.test(raw.releaseId) || !uuid(raw.activationId) || raw.dataId!==raw.activationId) throw Error('当前版本记录无效');
  for(const name of ['releases','activations','data'])await privateExisting(join(root,name),true);
  const recordPath=join(root,'activations',`${raw.activationId}.json`);await privateExisting(recordPath);
  const record=JSON.parse((await releaseRegularFile(recordPath,1024*1024)).toString());
  if(!exactKeys(record,['schemaVersion','releaseId','activationId','dataId','version','target','sourceHash','createdAt','action','report'],['previousActivationId','restoredFromActivationId','backupId','previousBackupId','preparedHash','runtimeHash']) || record.schemaVersion!==1 ||
    record.activationId!==raw.activationId || record.dataId!==raw.dataId || record.releaseId!==raw.releaseId || !['install','upgrade','rollback'].includes(record.action) ||
    typeof record.createdAt!=='string' || !Number.isFinite(Date.parse(record.createdAt)) ||
    ['previousActivationId','restoredFromActivationId','backupId','previousBackupId'].some(key=>record[key]!==undefined&&!uuid(record[key])) ||
    !exactKeys(record.report,['schemaVersion','users','projects','tasks','versions','runs']) || Object.values(record.report).some(value=>!Number.isSafeInteger(value)||value<0))throw Error('当前版本指针与完整激活记录不一致');
  if(!record.preparedHash || !record.runtimeHash)throw Error('旧启用记录缺少完整执行保护；请保留旧版本并准备新版安装包');
  const release=join(root,'releases',raw.releaseId);await plainParents(release);
  const verified=await verifiedPrepared(release,runtime);
  if(record.version!==verified.manifest.version || record.target!==verified.manifest.target || record.sourceHash!==verified.manifest.sourceHash ||
    record.preparedHash!==verified.receiptHash || record.runtimeHash!==verified.receipt.runtime.sha256)throw Error('当前版本源码、依赖或固定 Node 与激活记录不一致');
  const dataDirectory=join(root,'data',raw.dataId);await privateExisting(dataDirectory,true);
  return {...record,sourceDirectory:verified.sourceDirectory,dataDirectory};
}
async function lifecycle(runtime,source,command,root,extra=[],expectedCandidate) {
  const verified=await verifiedPrepared(dirname(source),runtime);
  if(expectedCandidate && (verified.manifest.releaseId!==expectedCandidate.releaseId||verified.manifest.sourceHash!==expectedCandidate.sourceHash||
    verified.receiptHash!==expectedCandidate.preparedHash||verified.receipt.runtime.sha256!==expectedCandidate.runtimeHash))
    throw Error('接续候选程序已变化；未执行恢复程序，请保留原作业');
  const output=await run(runtime,['--import',pathToFileURL(join(source,'node_modules/tsx/dist/loader.mjs')).href,join(source,'scripts/distribution/lifecycle.ts'),command,'--root',root,...extra],source,environment(runtime,source),65536,true);
  const result=JSON.parse(output.trim());
  if(result.state==='error') throw Error(result.message);
  return result;
}
async function status(root,runtime) {
  await checkRuntime(runtime);
  try{await lstat(root);}catch(error){if(error.code==='ENOENT')return {schemaVersion:1,current:null,history:[]};throw error;}
  const current=await activeTuple(root,runtime);
  return current ? lifecycle(runtime,current.sourceDirectory,'status',root) : {schemaVersion:1,current:null,history:[]};
}
// These metadata-only routes never load the installed current program. They
// remain available when a cross-root handoff has an unverified publication.
async function adoptionPlan(root,runtime,projectRoot) {
  await checkRuntime(runtime);
  return planStableServiceAdoption(absolute(root),absolute(projectRoot));
}
async function adoptionStatus(root,runtime) {
  await checkRuntime(runtime);
  return inspectStableServiceAdoptionOperation(absolute(root));
}
async function recoverAdoption(root,runtime,{operationId,expectedIntentHash,decision}={}) {
  await checkRuntime(runtime);root=absolute(root);
  if(!uuid(operationId)||typeof expectedIntentHash!=='string'||!/^[a-f0-9]{64}$/.test(expectedIntentHash)||!['cancel','finish'].includes(decision))
    throw Error('接续恢复参数无效；没有重复执行原导入');
  const state=await inspectStableServiceAdoptionOperation(root);
  if(state.state==='none'||state.operationId!==operationId||state.intentHash!==expectedIntentHash)
    throw Error('接续作业已变化；请重新查看原作业，不重复导入');
  const source=join(root,'releases',state.intent.releaseId,'source');
  const result=await lifecycle(runtime,source,'adoption-recover',root,['--operation',operationId,'--expected-intent',expectedIntentHash,'--decision',decision],
    {releaseId:state.intent.releaseId,sourceHash:state.intent.candidateSourceHash,preparedHash:state.intent.candidatePreparedHash,runtimeHash:state.intent.candidateRuntimeHash});
  return {...result,message:result.state==='cancelled'?'未提交的接续已撤销；原工作台和已有副本保留':'原接续作业已核对完成；没有重新导入或调用 Agent'};
}
async function builtFiles(root) {
  const result=[];
  async function walk(relative) {
    const path=join(root,relative), s=await lstat(path);
    if(s.isSymbolicLink()) throw Error('构建文件不能是链接');
    if(s.isDirectory()) {for(const name of await readdir(path)) await walk(`${relative}/${name}`);}
    else {const bytes=await releaseRegularFile(path);result.push({path:relative,size:bytes.length,sha256:sha256(bytes)});}
  }
  await walk('source/apps/web/dist');
  return result.sort((a,b)=>a.path.localeCompare(b.path));
}
async function fixedSource(directory,manifest) {
  for(const file of manifest.files) {
    const path=join(directory,file.path);await plainParents(dirname(path));
    const bytes=await releaseRegularFile(path);
    if(bytes.length!==file.size||sha256(bytes)!==file.sha256)throw Error('安装包固定源码在依赖准备期间变化；未执行构建，旧版本保持可用');
  }
}
async function attachmentDependencyCheck(candidate,manifest,runtime,env,prepareRun,onFrame) {
  const source=join(candidate,'source');
  const packageFile='source/package.json',checkFile='source/scripts/distribution/native-dependency-check.mjs';
  const declaration=JSON.parse((await releaseRegularFile(join(candidate,packageFile))).toString());
  // Earlier releases and deliberately minimal offline contract fixtures do not
  // declare attachments. They get no claim of a native dependency check.
  if (!declaration.dependencies?.sharp && !declaration.dependencies?.['@fastify/multipart']) return;
  if(declaration.dependencies?.sharp!=='0.35.5'||declaration.dependencies?.['@fastify/multipart']!=='10.1.2'||
    !manifest.files.some(file=>file.path===checkFile))throw Error('附件依赖或原生检查脚本未固定在安装包清单中');
  await fixedSource(candidate,manifest);
  await verifyRuntime(runtime,manifest.target);
  onFrame({state:'progress',message:'正在检查图片解码与附件依赖'});
  let checked;
  try { checked=JSON.parse((await prepareRun(runtime,[join(source,'scripts/distribution/native-dependency-check.mjs')],source,env,1024)).trim()); }
  catch { throw Error('图片原生依赖检查未通过；旧版本和数据已保留，请重新准备匹配这台电脑的安装包'); }
  if(!exactKeys(checked,['state','check','sharpVersion','multipartVersion'])||checked.state!=='checked'||checked.check!=='png-webp-native'||
    checked.sharpVersion!=='0.35.5'||checked.multipartVersion!=='10.1.2')throw Error('图片原生依赖检查未通过；未启用候选版本');
}
async function prepare(packageRoot,root,runtime,legacyData,{run:prepareRun=run,onFrame=emit,stableServiceAdoption}={}) {
  await checkRuntime(runtime);
  if(stableServiceAdoption!==undefined && (legacyData!==undefined||
    !exactKeys(stableServiceAdoption,['projectRoot','expectedSelectorHash','expectedTargetActivationId'])||
    typeof stableServiceAdoption.expectedSelectorHash!=='string'||!/^[a-f0-9]{64}$/.test(stableServiceAdoption.expectedSelectorHash)||
    !(stableServiceAdoption.expectedTargetActivationId===null||uuid(stableServiceAdoption.expectedTargetActivationId))))
    throw Error('旧工作台接续参数无效；不能同时导入数据或省略准确版本');
  const {manifest}=await verifyPackage(packageRoot);
  if(manifest.target!==target()) throw Error('请选择与这台电脑匹配的安装包');
  // New releases require their publisher-built web artifact before any local
  // preparation is allocated. A missing artifact must never trigger a build.
  const webArtifact=await verifyWebArtifact(packageRoot,manifest);
  if(stableServiceAdoption!==undefined) {
    const preview=await planStableServiceAdoption(absolute(root),absolute(stableServiceAdoption.projectRoot));
    if(preview.expectedSelectorHash!==stableServiceAdoption.expectedSelectorHash||preview.expectedTargetActivationId!==stableServiceAdoption.expectedTargetActivationId)
      throw Error('旧工作台或目标版本已变化；请重新预览，未开始导入');
    if(preview.executionReady!==true)throw Error(stableServiceAdoptionBlockedReason);
  }
  await privateRoot(root);
  if(await independentTrial(root) && (legacyData!==undefined||stableServiceAdoption!==undefined))throw Error('独立试用不导入日常账号或设备资料；请在试用网页建立独立测试账号');
  await assertStableServiceAdoptionReady(root);
  const releasePreparation=await lock(root,'preparation.lock');
  try {
  await mkdir(join(root,'releases'),{recursive:true,mode:0o700});
  await plainParents(join(root,'releases'));
  const final=join(root,'releases',manifest.releaseId);
  try {
    await lstat(final); const existing=await verifiedPrepared(final,runtime);
    if(existing.manifest.sourceHash!==manifest.sourceHash||existing.manifest.version!==manifest.version||existing.manifest.target!==manifest.target)
      throw Error('同名已准备版本与本次安装包内容不同；旧版本保持可用，请使用新的版本标识');
    await attachmentDependencyCheck(final,manifest,runtime,environment(runtime,join(final,'source')),prepareRun,onFrame);
    await verifiedPrepared(final,runtime);
    onFrame({state:'progress',message:'此版本已经准备好，正在检查数据'});
  } catch(error) {
    if(error.code!=='ENOENT') throw error;
    const candidate=join(root,`candidate-${randomUUID()}`);
    await mkdir(candidate,{mode:0o700});
    onFrame({state:'progress',message:'正在核对并复制新版本；现有版本保持可用'});
    for(const file of manifest.files) {
      const bytes=await releaseRegularFile(join(packageRoot,file.path));
      if(sha256(bytes)!==file.sha256) throw Error('安装包在准备过程中变化');
      const destination=join(candidate,file.path);
      await mkdir(dirname(destination),{recursive:true,mode:0o700});
      const handle=await open(destination,'wx',file.mode);
      try{await handle.writeFile(bytes);}finally{await handle.close();}
      if(process.platform!=='win32') await chmod(destination,file.mode);
    }
    const handle=await open(join(candidate,'release-manifest.json'),'wx',0o600);
    try{await handle.writeFile(JSON.stringify(manifest));}finally{await handle.close();}
    await verifyPackage(candidate);
    const source=join(candidate,'source');
    const npm=await verifyNpm(runtime,manifest.target);
    await mkdir(join(root,'npm-cache'),{recursive:true,mode:0o700});
    await plainParents(join(root,'npm-cache'));
    const config=join(candidate,'npm-empty-user-config'), globalConfig=join(candidate,'npm-empty-global-config');
    for(const path of [config,globalConfig]){const empty=await open(path,'wx',0o600); await empty.close();}
    const env={...environment(runtime,source),npm_config_cache:join(root,'npm-cache'),npm_config_userconfig:config,npm_config_globalconfig:globalConfig};
    onFrame({state:'progress',message:'正在准备同舟依赖，首次使用需要联网'});
    // cwd alone does not confine npm: its workspace discovery still walks
    // ancestors and reads unrelated package.json files outside the chosen root.
    // Only an explicit CLI prefix bypasses that discovery in our pinned npm.
    const installArgs=[npm,'--prefix',source,'ci','--ignore-scripts','--include=dev','--include=optional','--no-audit','--no-fund','--loglevel=http','--color=false'];
    // Keep the existing five-argument offline adapter contract. Only the real,
    // authenticated npm process receives this internal diagnostic role.
    if(prepareRun===run)await run(runtime,installArgs,source,env,1024*1024,false,true);
    else await prepareRun(runtime,installArgs,source,env,1024*1024);
    await fixedSource(candidate,manifest);
    // Vite bundles its already verified config into this temporary directory and
    // deletes the file before exit. Bind the fixed empty directory in advance;
    // no cache content or any other post-build dependency change is exempted.
    if(!webArtifact){
      const configTemporary=join(source,'node_modules/.vite-temp');
      try{await mkdir(configTemporary,{mode:0o700});}catch(e){if(e.code!=='EEXIST')throw e;}
      const configStat=await lstat(configTemporary);
      if(!configStat.isDirectory()||configStat.isSymbolicLink()||(await readdir(configTemporary)).length)throw Error('构建临时目录须为空的普通目录；旧版本保持可用');
    }
    const dependencies=await preparedDependencyBinding(candidate,manifest);
    await attachmentDependencyCheck(candidate,manifest,runtime,env,prepareRun,onFrame);
    await fixedSource(candidate,manifest);
    if(JSON.stringify(dependencies)!==JSON.stringify(await preparedDependencyBinding(candidate,manifest)))throw Error('原生检查期间完整执行依赖发生变化；未执行构建，旧版本保持可用');
    if(webArtifact){
      onFrame({state:'progress',message:'正在核对发行版网页，无需在本机编译'});
      if(!await copyWebArtifact(candidate,manifest))throw Error('发行版网页证明在准备期间丢失；没有改为本机编译');
    }else{
      onFrame({state:'progress',message:'正在构建旧版网页并检查程序'});
      await verifyNpm(runtime,manifest.target);
      await prepareRun(runtime,[npm,'--prefix',source,'run','build'],source,env,1024*1024);
    }
    await unlink(config);
    await unlink(globalConfig);
    if(JSON.stringify(dependencies)!==JSON.stringify(await preparedDependencyBinding(candidate,manifest)))throw Error('构建期间完整执行依赖发生变化；旧版本保持可用');
    const receipt={format:'tongzhou-prepared-release',schemaVersion:2,releaseId:manifest.releaseId,sourceHash:manifest.sourceHash,target:manifest.target,nodeVersion:manifest.node.version,builtFiles:await builtFiles(candidate),dependencies,runtime:await verifyRuntime(runtime,manifest.target)};
    const file=await open(join(candidate,'prepared.json'),'wx',0o600);
    try{await file.writeFile(JSON.stringify(receipt));}finally{await file.close();}
    await verifiedPrepared(candidate,runtime);
    await rename(candidate,final);
    await relocatePreparedDependencyLinks(final,candidate);
    await verifiedPrepared(final,runtime);
  }
  onFrame({state:'progress',message:'正在备份并检查独立数据副本，完成后切换版本'});
  const result=stableServiceAdoption===undefined?
    await lifecycle(runtime,join(final,'source'),'activate',root,['--release',manifest.releaseId,...(legacyData?['--legacy-data',absolute(legacyData)]:[])]):
    await lifecycle(runtime,join(final,'source'),'adopt-stable-service',root,['--release',manifest.releaseId,
      '--legacy-project',absolute(stableServiceAdoption.projectRoot),'--expected-legacy-selector',stableServiceAdoption.expectedSelectorHash,
      '--expected-current',stableServiceAdoption.expectedTargetActivationId??'none']);
  return {state:'finished',message:'准备完成，可以启动网页',current:result.current};
  } finally { await releasePreparation(); }
}
async function lock(root,name='lifecycle.lock') {
  const path=join(root,name), operationId=randomUUID();
  let handle;
  try{handle=await open(path,'wx',0o600);}catch(e){
    if(e.code!=='EEXIST') throw e;
    const old=JSON.parse((await releaseRegularFile(path,1024)).toString());
    if(old.schemaVersion!==1 || !Number.isSafeInteger(old.pid) || old.pid<1 || !/^[0-9a-f-]{36}$/.test(old.operationId)) throw Error('版本维护锁无效');
    try{process.kill(old.pid,0);throw Error('另一个安装、启动或回退正在进行');}catch(probe){if(probe.code!=='ESRCH')throw probe;}
    const still=JSON.parse((await releaseRegularFile(path,1024)).toString());
    if(still.operationId!==old.operationId)throw Error('版本维护状态已经变化');
    await unlink(path);handle=await open(path,'wx',0o600);
  }
  await handle.writeFile(JSON.stringify({schemaVersion:1,pid:process.pid,operationId}));await handle.sync();
  return async()=>{await handle.close();const raw=JSON.parse((await releaseRegularFile(path,1024)).toString());if(raw.operationId===operationId)await unlink(path);};
}
async function start(root,runtime,{port=4317,input=process.stdin,onFrame=emit,serverEnvironment={}}={}) {
  // Reject an invalid selection before examining a runtime, installation or lock.
  startPort(port);
  await checkRuntime(runtime);await privateExisting(absolute(root),true);
  await assertStableServiceAdoptionReady(absolute(root));
  if(await independentTrial(root) && port!==4382)throw Error('独立试用只使用4382端口，不占用日常4317网页');
  const releaseLock=await lock(root);
  let child, stopping=false, bootstrapToken, released=false;
  const unlock=async()=>{if(!released){released=true;await releaseLock();}};
  try {
    // A legacy release must be refused before importing any installed code.
    const current=await activeTuple(root,runtime);
    if(!current)throw Error('请先点击准备并启动');
    if(port!==4317)await independentSessionContract(current,runtime);
    try {
      const serviceLock=join(current.dataDirectory,'server.lock');
      const bytes=await releaseRegularFile(serviceLock,1024);
      // Reuse the existing private-file audit with the candidate's fixed Node;
      // Windows must check its NTFS ACL instead of trusting POSIX mode bits.
      const audit=`import {lstatSync} from 'node:fs'; const module=await import(process.argv[1]); module.assertDevicePrivateFile(process.argv[2],lstatSync(process.argv[2]),1024);`;
      const source=current.sourceDirectory;
      await run(runtime,['--import',pathToFileURL(join(source,'node_modules/tsx/dist/loader.mjs')).href,'--input-type=module','--eval',audit,
        pathToFileURL(join(source,'apps/worker/src/device-private-storage.ts')).href,serviceLock],source);
      const record=JSON.parse(bytes.toString('utf8'));
      if(!record || typeof record!=='object' || Array.isArray(record) || Object.keys(record).length!==1 ||
        !Object.hasOwn(record,'pid') || !Number.isSafeInteger(record.pid) || record.pid<=0) throw Error('服务锁记录无效，保留数据供检查');
      try {process.kill(record.pid,0);throw Error('此版本正在运行，请在原启动窗口正常停止后再操作');}
      catch(probe) {if(probe.code!=='ESRCH')throw probe;}
      // An explicit Start can proceed only after a confirmed dead PID. Keep the
      // lock itself: fixed main.ts rechecks it and applies its existing recovery
      // protocol. This does not reconcile or retry any unknown AI operation.
    } catch(e) {if(e.code!=='ENOENT')throw e;}
    // Refuse to attach to an unrelated service or assume it uses this release.
    const {createServer}=await import('node:net');
    await new Promise((accept,reject)=>{const probe=createServer();probe.once('error',()=>reject(Error('网页端口已被使用，请在原启动窗口停止服务')));probe.listen(port,'127.0.0.1',()=>probe.close(accept));});
    const nonce=randomUUID();
    const checkedAgain=await activeTuple(root,runtime);
    if(!checkedAgain||checkedAgain.activationId!==current.activationId)throw Error('启动期间当前版本已变化；未启动旧的预览版本');
    if(port!==4317)await independentSessionContract(checkedAgain,runtime);
    const env={...environment(runtime,current.sourceDirectory),PORT:String(port),RELAY_DATA_DIR:current.dataDirectory,RELAY_SERVICE_MODE:'local',RELAY_PREPARED_DEVICE_CONNECT:'1',RELAY_LAUNCH_CONTROL:'stdio-v1',RELAY_LAUNCH_NONCE:nonce,...serverEnvironment,
      TSX_TSCONFIG_PATH:join(current.sourceDirectory,'tsconfig.json'),
      RELAY_LOCAL_COOKIE_SCOPE:port===4317?undefined:`port-${port}`};
    const source=current.sourceDirectory;
    child=spawn(runtime,['--import',pathToFileURL(join(source,'node_modules/tsx/dist/loader.mjs')).href,join(source,'apps/server/src/main.ts')],{cwd:source,env,stdio:['pipe','pipe','pipe'],shell:false,windowsHide:true});
    const exited=new Promise((accept,reject)=>{child.once('error',()=>reject(Error('服务无法启动')));child.once('close',code=>accept(code));});
    let output='', childReady=false, incompatibleReady=false;
    child.stdout.on('data',chunk=>{
      output=(output+chunk.toString()).slice(-32768);
      const found=output.match(/首次初始化凭证（只在本机终端显示）：([^\r\n]+)/);
      if(found)bootstrapToken=found[1].trim();
      for(const line of output.split('\n')) {
        let frame;try{frame=JSON.parse(line);}catch{continue;}
        if(frame?.managedReady!==nonce)continue;
        if(port!==4317 && frame.sessionCookieName!==`relay_session_${port}`)incompatibleReady=true;
        else childReady=true;
      }
    });
    child.stderr.on('data',()=>{});
    const stop=()=>{if(stopping)return;stopping=true;onFrame({state:'stopping',message:'正在正常停止服务并保存数据'});if(child.stdin.writable)child.stdin.end('stop\n');};
    let line='';input.setEncoding('utf8');
    const dataListener=chunk=>{line+=chunk;if(line.length>1024 || line.split('\n').slice(0,-1).some(x=>x.trim()==='stop'))stop();line=line.slice(line.lastIndexOf('\n')+1);};
    input.on('data',dataListener);input.once('end',stop);
    const signal=()=>stop();process.on('SIGTERM',signal);process.on('SIGINT',signal);
    try {
      let ready=false;
      for(let n=0;n<100 && !stopping;n++){
        const result=await Promise.race([exited.then(code=>({exit:code})),new Promise(r=>setTimeout(()=>r({wait:true}),100))]);
        if(incompatibleReady)break;
        if('exit' in result)throw Error('服务启动未完成；程序和数据均保留，请重新查看状态');
        if(childReady){ready=true;break;}
      }
      if(incompatibleReady){
        stop();const code=await exited;
        if(code!==0)throw Error('服务异常退出，数据和旧版均已保留；请重新查看状态');
        throw Error('当前版本未提供独立登录隔离确认，已正常停止；请准备新版后再独立试用');
      }
      if(!ready && !stopping){stop();await exited;throw Error('网页启动超时，已正常停止，请检查后重试');}
      await unlock();
      if(ready && !stopping)onFrame({state:'ready',message:'网页已启动，请在浏览器中使用同舟',url:`http://127.0.0.1:${port}`,current,...(bootstrapToken?{bootstrapToken}:{})});
      const code=await exited;
      if(code!==0)throw Error('服务异常退出，数据和旧版均已保留；请重新查看状态');
      onFrame({state:'stopped',message:'服务已正常停止，数据已保存'});
    }finally{
      input.off('data',dataListener);input.off('end',stop);process.off('SIGTERM',signal);process.off('SIGINT',signal);
    }
  }finally{await unlock();if(child?.stdin.writable)child.stdin.end('stop\n');}
}

const connectStages=['awaiting_confirmation','confirmed','registered','not_joined','unverified','revoked'];
const connectDiagnostics=['TZ_CONNECT_ARGUMENTS','TZ_CONNECT_STORAGE','TZ_CONNECT_LOCAL','TZ_CONNECT_TICKET','TZ_CONNECT_UNSUPPORTED','TZ_CONNECT_EXISTING','TZ_CONNECT_PENDING','TZ_CONNECT_JOIN','TZ_CONNECT_FINISH','TZ_CONNECT_STATUS','TZ_CONNECT_LEGACY_IDENTITY','TZ_CONNECT_CONFIRMATION_CACHE','TZ_CONNECT_CONTEXT','TZ_CONNECT_MANUAL_REQUIRED','TZ_CONNECT_REGISTRATION_PENDING'];
const installationKeys=['releaseId','version','target','sourceHash','activationId'];
function connectInstallation(raw) {
  if(!exactKeys(raw,installationKeys)||typeof raw.releaseId!=='string'||!/^[a-z0-9][a-z0-9.-]{0,99}$/.test(raw.releaseId)||
    typeof raw.version!=='string'||raw.version.length>100||!/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9][a-zA-Z0-9.-]*)?$/.test(raw.version)||
    !['darwin-arm64','darwin-x64','win32-x64'].includes(raw.target)||typeof raw.sourceHash!=='string'||!/^[a-f0-9]{64}$/.test(raw.sourceHash)||!uuid(raw.activationId))
    throw Error('接入安装绑定未通过核对；请保留记录，不自动登记');
  return Object.fromEntries(installationKeys.map(key=>[key,raw[key]]));
}
const sameInstallation=(left,right)=>installationKeys.every(key=>left[key]===right[key]);
function registrationIntent(raw,requiredInstallation=false) {
  if(!exactKeys(raw,['serviceOrigin','agent'],['installation'])||!['codex','hermes','qoder-cn','zcode'].includes(raw.agent)||typeof raw.serviceOrigin!=='string'||raw.serviceOrigin.length>300)
    throw Error('接入来源或 Agent 绑定无效；未自动登记');
  let url;try{url=new URL(raw.serviceOrigin);}catch{throw Error('接入来源绑定无效；未自动登记');}
  if(url.origin!==raw.serviceOrigin||url.username||url.password||url.search||url.hash||url.pathname!=='/'||
    !(url.protocol==='https:'||url.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(url.hostname)))throw Error('接入来源绑定无效；未自动登记');
  if(requiredInstallation&&raw.installation===undefined)throw Error('自动登记缺少准确安装绑定；请本人核实现有设备');
  return {serviceOrigin:raw.serviceOrigin,agent:raw.agent,...(raw.installation===undefined?{}:{installation:connectInstallation(raw.installation)})};
}
function connectFrame(raw,code) {
  if(!exactKeys(raw,['state','stage','message','exitCode'],['confirmationCode','diagnosticCode','installation','registrationIntent','canAutoFinish']) || raw.state!=='connect' || !connectStages.includes(raw.stage) ||
    typeof raw.message!=='string' || !raw.message.length || raw.message.length>500 || /[\p{Cc}\p{Cf}]/u.test(raw.message) ||
    !Number.isInteger(raw.exitCode) || raw.exitCode<0 || raw.exitCode>255 || raw.exitCode!==code ||
    raw.confirmationCode!==undefined&&(!/^[A-F0-9]{8}$/.test(raw.confirmationCode)||raw.stage!=='awaiting_confirmation') ||
    raw.diagnosticCode!==undefined&&!connectDiagnostics.includes(raw.diagnosticCode))throw Error('接入结果未通过核对；请保留设备记录并查看状态，没有自动重试');
  if(raw.installation!==undefined)connectInstallation(raw.installation);
  if(raw.registrationIntent!==undefined)registrationIntent(raw.registrationIntent);
  if(raw.canAutoFinish!==undefined&&typeof raw.canAutoFinish!=='boolean'||raw.canAutoFinish&&
    (raw.stage!=='confirmed'||raw.exitCode!==0||!raw.installation||!raw.registrationIntent?.installation||!sameInstallation(raw.installation,raw.registrationIntent.installation)))
    throw Error('自动登记条件未通过核对；请保留身份并查看状态');
  return raw;
}
/** Fixed onboarding dispatcher. This never starts an Agent or accepts a command/path supplied by a web page. */
async function connect(root,runtime,command,{ticket,expectedContext,onFrame=emit}={}) {
  let childStarted=false,preflightReason='arguments';
  try {
  if(!connectCommands.includes(command) || (command==='connect-join'? !ticket : ticket!==undefined)||expectedContext!==undefined&&command==='connect-status')throw Error('接入入口参数无效');
  const expected=expectedContext===undefined?undefined:registrationIntent(expectedContext,true);
  preflightReason='local';
  await checkRuntime(runtime);root=absolute(root);await privateExisting(root,true);
  preflightReason='busy';
  const unlock=command==='connect-status'?async()=>{}:await lock(root);
  try {
    preflightReason='local';
    const current=await activeTuple(root,runtime);if(!current)throw Error('请先准备并启动同舟网页，再登记设备');
    const installation=connectInstallation(Object.fromEntries(installationKeys.map(key=>[key,current[key]])));
    if(expected&&!sameInstallation(expected.installation,installation))throw new ConnectControlError(command,false,'context');
    const history=await lifecycle(runtime,current.sourceDirectory,'status',root);
    const isolated=await independentTrial(root);
    const legacy=new Set(isolated?[]:[join(current.sourceDirectory,'.local','executor-device'),join(process.cwd(),'source','.local','executor-device')]);
    if(!isolated)for(const item of history.history)legacy.add(join(root,'releases',item.releaseId,'source','.local','executor-device'));
    if(!isolated&&process.platform==='win32'&&process.env.LOCALAPPDATA)legacy.add(join(absolute(process.env.LOCALAPPDATA),'Tongzhou','executor','executor-device'));
    if(legacy.size>64)throw Error('旧版设备身份位置过多；请保留记录并先核实已有配对');
    const source=current.sourceDirectory,entry=join(source,'scripts/device-connect-native.ts');
    await releaseRegularFile(entry);
    const again=await activeTuple(root,runtime);if(!again||again.activationId!==current.activationId)throw new ConnectControlError(command,false,'context');
    const args=['--import',pathToFileURL(join(source,'node_modules/tsx/dist/loader.mjs')).href,entry,command,...(ticket?['--ticket',absolute(ticket)]:[]),...(expected?['--expected-context',JSON.stringify(expected)]:[])];
    const env={...environment(runtime,source),RELAY_DEVICE_DATA_DIR:join(root,'executor'),RELAY_DEVICE_LEGACY_DIRS:JSON.stringify([...legacy]),RELAY_PREPARED_CONNECT_INSTALLATION:JSON.stringify(installation),
      ...(isolated?{RELAY_PREPARED_CONNECT_ISOLATED:'1'}:{})};
    const result=await new Promise((accept,reject)=>{
      const child=spawn(runtime,args,{cwd:source,env,shell:false,windowsHide:true,stdio:['ignore','pipe','pipe']});
      let output='',bytes=0,streamFailure=false;
      child.once('spawn',()=>{childStarted=true;});
      child.on('error',()=>reject(Error('设备登记程序无法启动；请保留记录并查看接入状态')));
      child.once('close',code=>{
        try {if(streamFailure||bytes>65536||!Number.isInteger(code))throw Error();accept(connectFrame(JSON.parse(output.trim()),code));}
        catch{reject(Error('接入结果未通过核对；请保留设备记录并查看状态，没有自动重试'));}
      });
      // A failed spawn may have no pipes. Observe lifecycle events first, then
      // drain available streams; missing output never proves the child did not run.
      const listen=(name,onData)=>{
        try {
          const stream=child[name];if(!stream||typeof stream.on!=='function'){streamFailure=true;return;}
          stream.on('error',()=>{streamFailure=true;});stream.on('data',onData);
        }catch{streamFailure=true;}
      };
      listen('stdout',chunk=>{bytes+=chunk.length;if(bytes<=65536)output+=chunk.toString();});listen('stderr',()=>{});
    });
    const still=await activeTuple(root,runtime);if(!still||still.activationId!==current.activationId)throw new ConnectControlError(command,childStarted,'context');
    if(result.installation&&!sameInstallation(result.installation,installation))throw new ConnectControlError(command,childStarted,'context');
    if(expected&&result.registrationIntent&&(result.registrationIntent.serviceOrigin!==expected.serviceOrigin||result.registrationIntent.agent!==expected.agent))throw new ConnectControlError(command,childStarted,'context');
    const bound={...result,installation};onFrame(bound);return bound;
  } finally {await unlock();}
  } catch(error) {
    if(error instanceof ConnectControlError)throw error;
    throw new ConnectControlError(command,childStarted,preflightReason);
  }
}

/** Human-only terminal command. Uses the same pinned installation and lock as
 * onboarding; no command, original directory or Agent is chosen by a cloud task. */
async function chooseWorkspace(root,runtime) {
  if(!process.stdin.isTTY||!process.stdout.isTTY)throw Error('本机工作副本须由本人在交互终端选择和确认');
  await checkRuntime(runtime);root=absolute(root);await privateExisting(root,true);const unlock=await lock(root);
  try {
    const current=await activeTuple(root,runtime);if(!current)throw Error('请先准备并启动同舟，再选择本机工作副本');
    const source=current.sourceDirectory,entry=join(source,'scripts/device.ts');await releaseRegularFile(entry);
    await releaseRegularFile(join(source,'scripts/local-workspace.ts'));
    const again=await activeTuple(root,runtime);if(!again||again.activationId!==current.activationId)throw Error('本机安装版本已变化，请核对后再选择工作副本');
    const env={...environment(runtime,source),RELAY_DEVICE_DATA_DIR:join(root,'executor')};
    const code=await new Promise((accept,reject)=>{
      const child=spawn(runtime,['--import',pathToFileURL(join(source,'node_modules/tsx/dist/loader.mjs')).href,entry,'workspace','choose'],{cwd:source,env,shell:false,windowsHide:false,stdio:'inherit'});
      child.once('error',()=>reject(Error('本机工作副本终端未能启动；没有重试或调用AI')));child.once('close',code=>accept(code));
    });
    if(code!==0)throw Error('本机工作副本未完成；请查看上方诊断，原件未自动写回');
  }finally{await unlock();}
}

  return {activeTuple,status,prepare,start,connect,chooseWorkspace,adoptionPlan,adoptionStatus,recoverAdoption};
}

const nativeControl=createDistributionControl();
export const {activeTuple,status,prepare,start,connect,chooseWorkspace,adoptionPlan,adoptionStatus,recoverAdoption}=nativeControl;

if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  const [command,...args]=process.argv.slice(2);
  let connectPreflightReason='arguments';
  try{
    const fields=new Map();
    if(!['prepare','status','history','start','rollback','workspace-choose','adoption-plan','adoption-status','adoption-recover',...connectCommands].includes(command)||args.length%2)throw Error('准备程序参数无效');
    for(let i=0;i<args.length;i+=2){if(!['--package','--root','--runtime','--legacy-data','--legacy-project','--expected-legacy-selector','--expected-current','--operation','--expected-intent','--decision','--activation','--ticket','--expected-context','--port'].includes(args[i])||fields.has(args[i]))throw Error('准备程序参数无效');fields.set(args[i],args[i+1]);}
    const allowed=command==='prepare'?['--package','--root','--runtime','--legacy-data','--legacy-project','--expected-legacy-selector','--expected-current']:
      command==='adoption-plan'?['--root','--runtime','--legacy-project']:command==='adoption-recover'?['--root','--runtime','--operation','--expected-intent','--decision']:
      command==='rollback'?['--root','--runtime','--activation']:command==='connect-join'?['--root','--runtime','--ticket','--expected-context']:command==='connect-finish'?['--root','--runtime','--expected-context']:command==='start'?['--root','--runtime','--port']:['--root','--runtime'];
    if([...fields.keys()].some(x=>!allowed.includes(x)) || !fields.has('--root') || !fields.has('--runtime') || command==='prepare'&&!fields.has('--package') || command==='rollback'&&!fields.has('--activation') || command==='connect-join'&&!fields.has('--ticket'))throw Error('准备程序参数无效');
    const adoptionFields=['--legacy-project','--expected-legacy-selector','--expected-current'];
    if(command==='prepare' && adoptionFields.some(key=>fields.has(key)) && (fields.has('--legacy-data')||!adoptionFields.every(key=>fields.has(key))) ||
      command==='adoption-plan'&&!fields.has('--legacy-project') || command==='adoption-recover'&&!['--operation','--expected-intent','--decision'].every(key=>fields.has(key)))throw Error('准备程序参数无效');
    const stableServiceAdoption=command==='prepare'&&fields.has('--legacy-project')?{
      projectRoot:absolute(fields.get('--legacy-project')),expectedSelectorHash:fields.get('--expected-legacy-selector'),
      expectedTargetActivationId:fields.get('--expected-current')==='none'?null:fields.get('--expected-current')}:undefined;
    const port=command==='start'&&fields.has('--port')?decimalStartPort(fields.get('--port')):4317;
    const root=absolute(fields.get('--root'));
    connectPreflightReason='local';
    const runtime=await runtimeCheck(fields.get('--runtime'));
    if(command==='prepare')emit(await prepare(absolute(fields.get('--package')),root,runtime,fields.get('--legacy-data'),{stableServiceAdoption}));
    else if(command==='adoption-plan')emit(await adoptionPlan(root,runtime,absolute(fields.get('--legacy-project'))));
    else if(command==='adoption-status')emit(await adoptionStatus(root,runtime));
    else if(command==='adoption-recover')emit(await recoverAdoption(root,runtime,{operationId:fields.get('--operation'),expectedIntentHash:fields.get('--expected-intent'),decision:fields.get('--decision')}));
    else if(command==='status'||command==='history')emit(await status(root,runtime));
    else if(command==='start')await start(root,runtime,{port});
    else if(command==='workspace-choose')await chooseWorkspace(root,runtime);
    else if(connectCommands.includes(command)){
      const context=fields.get('--expected-context');connectPreflightReason='arguments';if(context!==undefined&&context.length>4096)throw Error('自动接入绑定过长；未自动继续');
      const expectedContext=context===undefined?undefined:JSON.parse(context);
      const result=await connect(root,runtime,command,{ticket:fields.get('--ticket'),expectedContext});process.exitCode=result.exitCode;
    }
    else {const current=await activeTuple(root,runtime);if(!current)throw Error('尚无已安装版本');const r=await lifecycle(runtime,current.sourceDirectory,'rollback',root,['--activation',fields.get('--activation')]);emit({state:'finished',message:'已回到所选版本保存的状态；较新的工作保留在原数据副本',current:r.current});}
  }catch(error){
    emit(connectCommands.includes(command)?error instanceof ConnectControlError?error.frame:new ConnectControlError(command,false,connectPreflightReason).frame:
      {state:'error',message:error instanceof Error && /^[\u4e00-\u9fff]/.test(error.message)?error.message:'准备未完成；原程序和数据已保留，请检查安装包或运行权限'});
    process.exitCode=1;
  }
  if(command==='workspace-choose'&&process.stdin.isTTY&&process.stdout.isTTY){const terminal=createInterface({input:process.stdin,output:process.stdout});try{await terminal.question('按回车关闭这个本机工作副本窗口。');}finally{terminal.close();}}
}
