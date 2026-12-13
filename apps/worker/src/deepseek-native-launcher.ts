import { createHash, randomBytes } from 'node:crypto';
import { execFile as execFileCallback, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Writable } from 'node:stream';
import { parse, stringify } from 'yaml';
import { inspectDeepSeekNativeInstallation } from './deepseek-native-installation.js';
import { deepSeekControlledHostSource, deepSeekControlledHostFromChild } from './deepseek-acp-host.js';
import { deepSeekControlledAcpProfile, assertDeepSeekControlledAcpEntries, deepSeekControlledGuardPluginSource } from './deepseek-acp-profile.js';
import { deepSeekControlledTransportPluginSource } from './deepseek-acp-transport.js';
import { deepSeekModelSelectionSchema, deepSeekSelectionFingerprint, deepSeekSelectedProviderSource,
  encodeDeepSeekSelectedCredential, type DeepSeekModelSelection } from './deepseek-selected-provider.js';
import type { DeepSeekControlledHostFactory, DeepSeekRuntimeBinding } from './deepseek-acp-runtime.js';

const appRoot=resolve(fileURLToPath(new URL('../../../',import.meta.url)));
const execFile=promisify(execFileCallback);
type Installation=Awaited<ReturnType<typeof inspectDeepSeekNativeInstallation>>;
type SelectedCredential={id:string;provider:DeepSeekModelSelection['provider'];secret:string};
const hash=(bytes:string|Buffer)=>createHash('sha256').update(bytes).digest('hex');
const fixedSources=['deepseek-native-installation.ts','deepseek-native-launcher.ts','deepseek-selected-provider.ts',
 'deepseek-acp-host.ts','deepseek-acp-profile.ts','deepseek-acp-runtime.ts','deepseek-acp-transport.ts'];
const denied=()=>Error('DSH受控启动配置或程序发生变化；未重试，请检查原连接');
function exactPath(path:string){if(!isAbsolute(path)||resolve(path)!==path||/[\u0000-\u001f\u007f]/.test(path))throw denied();}
async function directory(path:string,privateRoot=false){
 exactPath(path);const stat=await lstat(path);
 if(!stat.isDirectory()||stat.isSymbolicLink()||await realpath(path)!==path||stat.mode&0o022||
  privateRoot&&(stat.uid!==process.getuid?.()||stat.mode&0o077))throw denied();
 return stat;
}
async function bytes(path:string){
 const stat=await lstat(path);
 if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>2*1024*1024||stat.mode&0o022||await realpath(path)!==path)throw denied();
 const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
 const same=(s:typeof stat)=>['dev','ino','size','mtimeMs','ctimeMs','mode','nlink'].every(k=>stat[k as keyof typeof stat]===s[k as keyof typeof stat]);
 try{if(!same(await file.stat()))throw denied();const result=await file.readFile();
  if(result.length!==stat.size||!same(await file.stat())||!same(await lstat(path)))throw denied();return result;
 }finally{await file.close();}
}
async function sources(){
 const records=[];
 for(const name of fixedSources){const path=join(appRoot,'apps/worker/src',name);records.push([name,hash(await bytes(path))]);}
 return records;
}
const sameInstallation=(a:Installation,b:Installation)=>a.fingerprint===b.fingerprint&&a.executable===b.executable&&
 a.runtimeRoot===b.runtimeRoot&&a.archiveHash===b.archiveHash;
function overlaps(a:string,b:string){const r=relative(a,b);return r===''||r!=='..'&&!r.startsWith('../')&&!isAbsolute(r);}

/** Only the native driver/acceptance code may construct this launcher. Paths,
 * model metadata and the one-credential resolver are trusted server inputs; no
 * HTTP/task caller can supply a command, environment or a plugin path.
 * Preparation verifies installation but does not read credentials or spawn.
 * Launch reads exactly one explicit credential after the profile is verified.
 * Returned binding still requires the normal Engine approval/acceptance gates.
 */
export async function prepareDeepSeekNativeLauncher(options:{
 privateRoot:string;selection:DeepSeekModelSelection;
 resolveCredential:(id:string)=>Promise<SelectedCredential>;
},dependencies:{
 inspectInstallation?:typeof inspectDeepSeekNativeInstallation;
 spawn?:typeof spawn;execFile?:typeof execFile;
}={}):Promise<{binding:Readonly<DeepSeekRuntimeBinding>;connect:DeepSeekControlledHostFactory}> {
 const selection=Object.freeze(deepSeekModelSelectionSchema.parse(options.selection));
 const data=options.privateRoot,rootStat=await directory(data,true);
 const inspect=dependencies.inspectInstallation??inspectDeepSeekNativeInstallation;
 const installation=await inspect(),inputSources=await sources();
 const binding=Object.freeze({provider:selection.provider,model:selection.model,
  fingerprint:hash(JSON.stringify({installation:installation.fingerprint,selection:deepSeekSelectionFingerprint(selection),sources:inputSources}))});
 let used=false;
 const connect:DeepSeekControlledHostFactory=async request=>{
  if(used)throw Error('本次DSH启动已使用，不自动重复');used=true;
  if(request.binding.fingerprint!==binding.fingerprint||request.binding.provider!==binding.provider||request.binding.model!==binding.model)
   throw denied();
  const workStat=await directory(request.cwd);
  if(overlaps(data,request.cwd)||overlaps(request.cwd,data))throw Error('DSH会话与任务工作副本必须分开');
  const currentRoot=await directory(data,true);
  if(currentRoot.dev!==rootStat.dev||currentRoot.ino!==rootStat.ino)throw denied();
  if(!sameInstallation(installation,await inspect())||JSON.stringify(inputSources)!==JSON.stringify(await sources()))throw denied();
  const launch=await mkdtemp(join(data,'launch-')),home=join(launch,'home'),profileName='tongzhou-controlled-'+randomBytes(8).toString('hex');
  const dshHome=join(home,'dsh'),profile=join(dshHome,'profiles',profileName),sessions=join(launch,'sessions');
  for(const path of [home,dshHome,dirname(profile),profile,sessions])await mkdir(path,{mode:0o700});
  const files=new Map<string,string>();
  const put=async(path:string,value:string)=>{await writeFile(path,value,{mode:0o600,flag:'wx'});files.set(path,hash(value));};
  const guard=join(launch,'guard.mjs'),transport=join(launch,'transport.mjs'),provider=join(launch,'provider.mjs'),host=join(launch,'host.mjs');
  await put(guard,deepSeekControlledGuardPluginSource());
  await put(transport,deepSeekControlledTransportPluginSource(join(appRoot,'node_modules/@modelcontextprotocol/sdk/dist/esm'),
   join(installation.runtimeRoot,'dsh-mcp-client/lib/index.js')));
  await put(provider,deepSeekSelectedProviderSource(installation.runtimeRoot,selection));
  await put(host,deepSeekControlledHostSource(installation.runtimeRoot));
  const p={persistenceRoot:sessions,workingDirectory:request.cwd,guardPluginPath:guard,transportPluginPath:transport,providerPluginPath:provider,
   provider:selection.provider,model:selection.model,mcpCommand:process.execPath,
   mcpArgs:['--import',join(appRoot,'node_modules/tsx/dist/loader.mjs'),join(appRoot,'apps/worker/src/mcp-stdio.ts')],
   mcpEnv:{RELAY_BRIDGE_SOCKET:request.bridge.path,RELAY_BRIDGE_TOKEN:request.bridge.token,TSX_TSCONFIG_PATH:join(appRoot,'tsconfig.json')}};
  const generated=deepSeekControlledAcpProfile(p);
  await put(join(profile,'package.json'),JSON.stringify(generated.manifest));
  await put(join(profile,'cordis.patch.yml'),stringify([{insert:generated.entries}]));
  const environment={HOME:home,PATH:'/usr/bin:/bin',DSH_HOME:dshHome,DSH_TELEMETRY_DISABLED:'1',ELECTRON_RUN_AS_NODE:'1',NODE_NO_WARNINGS:'1'};
  // --dump-config composes configuration without booting plugins or a model.
  // Diagnostic output is never returned to a web caller or written to logs.
  let dump:string|Buffer;
  try{({stdout:dump}=await(dependencies.execFile??execFile)(installation.executable,
   ['--expose-internals',join(installation.runtimeRoot,'dsh/lib/bin.js'),'--profile',profileName,'--dump-config'],
   {cwd:launch,env:environment,timeout:10000,maxBuffer:2*1024*1024,encoding:'utf8'}));}
  catch{throw Error('DSH实际启动配置检查失败；未读取模型凭据或启动任务');}
  assertDeepSeekControlledAcpEntries(parse(dump.toString()),p);
  const verify=async()=>{
   const r=await directory(data,true);if(r.dev!==rootStat.dev||r.ino!==rootStat.ino)throw denied();
   const work=await directory(request.cwd);
   if(['dev','ino','uid','mode'].some(k=>work[k as keyof typeof work]!==workStat[k as keyof typeof workStat]))throw denied();
   if(!sameInstallation(installation,await inspect())||JSON.stringify(inputSources)!==JSON.stringify(await sources()))throw denied();
   for(const [path,sha] of files)if(hash(await bytes(path))!==sha)throw denied();
   return {...binding,version:installation.version,cwd:request.cwd};
  };
  await verify();
  const selected=await options.resolveCredential(selection.credentialId);
  if(selected.id!==selection.credentialId||selected.provider!==selection.provider)throw Error('DSH凭据不属于所选入口，未切换账号');
  const payload=encodeDeepSeekSelectedCredential(selection,selected.secret);
  try{
   await verify();
   const child=(dependencies.spawn??spawn)(installation.executable,['--expose-internals',host,profileName],
    {cwd:request.cwd,env:environment,stdio:['pipe','pipe','pipe','ipc','pipe']});
   // Spawn can return a ChildProcess with no pid and emit ENOENT later. Observe
   // it before constructing the host wrapper so this failure cannot escape or
   // leave an owned child without a shutdown observer.
   const exited=new Promise<void>(yes=>child.once('close',()=>yes()));
   child.on('error',()=>{});
   child.stdin?.on('error',()=>{});
   (child.stdio[4] as Writable|null)?.on('error',()=>{});
   child.stderr?.on('data',()=>{});
   let controlled;
   try{controlled=deepSeekControlledHostFromChild(child,verify,10000);}
   catch{
    child.stdin?.end();
    (child.stdio[4] as Writable|null)?.end();
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{await Promise.race([exited,new Promise<never>((_yes,no)=>{
     timer=setTimeout(()=>no(Error('DSH启动失败，专属宿主退出仍待核实；不会重试')),10000);
    })]);}finally{clearTimeout(timer);}
    if(child.pid)throw Error('DSH启动失败，没有完整宿主退出证据；不会重试');
    throw Error('DSH进程未能启动，未发送任务；不会重试');
   }
   try{
    await new Promise<void>((yes,no)=>{
     const pipe=child.stdio[4] as Writable|null;if(!pipe){no(denied());return;}
     const failed=()=>no(denied());pipe.on('error',failed);
     pipe.end(payload,yes);
    });
    return controlled;
   }catch{try{await controlled.close();}catch{throw Error('DSH启动失败，专属宿主退出仍待核实；不会重试');}throw denied();}
  }finally{payload.fill(0);}
 };
 return {binding,connect};
}
