import {createHash} from 'node:crypto';
import {constants,openSync,closeSync,fstatSync,readFileSync,lstatSync,realpathSync} from 'node:fs';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {homedir,release} from 'node:os';
import {join,win32} from 'node:path';
import {fileURLToPath} from 'node:url';
import {z} from 'zod';
import {codexPath,windowsCodexCandidates} from './codex-path.js';
import {windowsCodexIdentitySchema,windowsCodexAcceptanceSchema} from '../../../packages/contracts/src/device-connection.js';
import {assertDevicePrivateFile} from './device-private-storage.js';
import type {AgentDriver} from './drivers.js';
import {Rpc} from './rpc.js';
import type {ChildProcess} from 'node:child_process';
import {agentPolicyDependenciesSync,AGENT_POLICY_CONTRACT} from './agent-policy-dependencies.js';
import {snapshotInstructionSources,verifyInstructionSources} from './connectors.js';

export type WindowsCodexIdentity=z.infer<typeof windowsCodexIdentitySchema>;
export type WindowsCodexAcceptance=z.infer<typeof windowsCodexAcceptanceSchema>;
export const windowsCodexPolicyVersion='windows-codex-document-v2';
const digest=(value:Buffer|string)=>createHash('sha256').update(value).digest('hex');
export function windowsCodexRuntimeFingerprint(identity:Omit<WindowsCodexIdentity,'runtimeFingerprint'>){
 const {platform,arch,osRelease,cliVersion,cliSha256,policyFingerprint}=identity;
 return digest(JSON.stringify({platform,arch,osRelease,cliVersion,cliSha256,policyFingerprint}));
}
// Bind proof to every adapter/transport/local-authority component used here.
export const windowsCodexPolicySources=['apps/worker/src/windows-codex.ts','apps/worker/src/windows-codex-acceptance.ts','apps/worker/src/codex-path.ts',
 'apps/worker/src/connectors.ts','apps/worker/src/rpc.ts','apps/worker/src/drivers.ts','apps/worker/src/device-inspection.ts',
 'apps/worker/src/device-binding.ts','apps/worker/src/device-document-runner.ts','apps/worker/src/device-private-storage.ts','apps/worker/src/windows-powershell.ts',
 'apps/worker/src/device-approval-store.ts','apps/worker/src/device-journal-file.ts','apps/worker/src/device-run-journal.ts',
 'packages/contracts/src/device-connection.ts','packages/contracts/src/device-task.ts','packages/contracts/src/index.ts',
 'apps/server/src/device-access.ts','apps/server/src/device-connections.ts',
 'apps/server/src/engine.ts','apps/server/src/collab.ts','apps/server/src/work-access.ts','apps/server/src/work-conversations.ts',
 'apps/server/src/connections.ts','apps/server/src/auth.ts','apps/server/src/service-profile.ts',
 'apps/server/src/files.ts','apps/server/src/project-state.ts','apps/server/src/skills.ts',
 'apps/server/src/devices.ts','apps/server/src/device-routes.ts','apps/server/src/device-coordinator.ts',
 'apps/server/src/device-execution.ts','apps/server/src/device-dispatch.ts','apps/server/src/device-runtime.ts',
 'apps/worker/src/device-client.ts','packages/contracts/src/device-command.ts','packages/contracts/src/devices.ts',
 'scripts/device.ts','apps/worker/src/device-onboarding.ts','apps/worker/src/device-confirmation-cache.ts','packages/contracts/src/connection-onboarding.ts',
 'apps/server/src/connection-onboarding.ts',
 // Runtime selection, candidate authority and publisher verification participate in execution.
 // A changed source digest requires new Windows evidence, including for unchanged CLI bytes.
 'packages/contracts/src/plugins.ts','packages/contracts/src/upstream-updates.ts',
 'apps/worker/src/plugins.ts','apps/worker/src/runtime-identity.ts','apps/worker/src/local-runtime-defaults.ts',
 'apps/worker/src/upstream-updates.ts','apps/server/src/upstream-updates.ts',
 'apps/server/src/runtime-integration.ts','apps/server/src/runtime-acceptance.ts',
 'apps/server/src/runtime-releases.ts',
 'apps/server/src/app.ts','apps/server/src/store.ts','apps/server/src/artifact-editing.ts'];
export function windowsCodexPolicyFingerprint(root=fileURLToPath(new URL('../../../',import.meta.url))){
 const policy=agentPolicyDependenciesSync(root,'codex',windowsCodexPolicySources);
 return digest(JSON.stringify({version:windowsCodexPolicyVersion,contract:AGENT_POLICY_CONTRACT,policyHash:policy.policyHash}));
}
function readRegular(path:string,maxBytes:number){
 const before=lstatSync(path);if(!before.isFile()||before.isSymbolicLink()||before.size>maxBytes||before.nlink!==1)throw Error('Windows Codex安装文件类型或大小不符合要求');
 const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{const actual=fstatSync(fd);if(!actual.isFile()||actual.ino!==before.ino||actual.dev!==before.dev)throw Error('Windows Codex安装文件已改变');return readFileSync(fd);}finally{closeSync(fd);}
}
const packageSchema=z.object({name:z.literal('@openai/codex'),version:z.string().regex(/^\d+\.\d+\.\d+(?:-win32-(?:x64|arm64))?$/)}).passthrough();
export function validateWindowsCodexPackage(main:unknown,native:unknown,cliVersion:string,arch:'x64'|'arm64'){
 const a=packageSchema.parse(main),b=packageSchema.parse(native);
 if(a.version!==cliVersion||![a.version,`${a.version}-win32-${arch}`].includes(b.version))throw Error('Windows Codex CLI版本与官方npm安装元数据不一致');
 return a.version;
}
function noLinkParents(path:string){
 for(let at=path;;at=win32.dirname(at)){
  const st=lstatSync(at);if(st.isSymbolicLink())throw Error('Windows Codex安装路径不能经过链接或重解析别名');
  if(win32.dirname(at)===at)break;
 }
 if(win32.normalize(realpathSync(path)).toLowerCase()!==win32.normalize(path).toLowerCase())throw Error('Windows Codex安装路径不能经过链接或重解析别名');
}
/** Version-only invocation, no login files or task prompt are read by this module. */
export async function inspectWindowsCodexIdentity():Promise<WindowsCodexIdentity>{
 if(process.platform!=='win32')throw Error('Windows Codex真机证据只能在Windows原生系统生成');
 const binary=codexPath(),candidate=windowsCodexCandidates(homedir()).find(c=>c.binary.toLowerCase()===binary.toLowerCase());
 if(!candidate)throw Error('Windows Codex不是固定官方安装位置');
 noLinkParents(binary);const bytes=readRegular(binary,256*1024*1024);
 if(bytes.length<64||bytes.toString('ascii',0,2)!=='MZ')throw Error('Windows Codex不是原生可执行文件');
 const offset=bytes.readUInt32LE(0x3c);
 if(offset+6>bytes.length||bytes.toString('ascii',offset,offset+4)!=='PE\u0000\u0000'||bytes.readUInt16LE(offset+4)!==(candidate.arch==='x64'?0x8664:0xaa64))throw Error('Windows Codex可执行文件架构不一致');
 const versionReply=await promisify(execFile)(binary,['--version'],{timeout:15000,maxBuffer:4096,windowsHide:true});
 const match=/^codex-cli (\d+\.\d+\.\d+)\s*$/.exec(versionReply.stdout.trim());
 if(!match)throw Error('Windows Codex版本返回格式未验证');
 validateWindowsCodexPackage(JSON.parse(readRegular(win32.join(candidate.mainPackageRoot,'package.json'),32768).toString('utf8')),
  JSON.parse(readRegular(win32.join(candidate.packageRoot,'package.json'),32768).toString('utf8')),match[1],candidate.arch);
 // Recheck the actual bytes after the version process, never silently follow updates.
 if(digest(readRegular(binary,256*1024*1024))!==digest(bytes))throw Error('Windows Codex检查期间CLI已改变');
 const partial={platform:'win32' as const,arch:candidate.arch,osRelease:release(),cliVersion:match[1],cliSha256:digest(bytes),policyFingerprint:windowsCodexPolicyFingerprint()};
 return windowsCodexIdentitySchema.parse({...partial,runtimeFingerprint:windowsCodexRuntimeFingerprint(partial)});
}
export function windowsAcceptancePath(directory:string,identity:WindowsCodexIdentity,model:string,effort?:string){
 return join(directory,`windows-codex-acceptance-${digest(JSON.stringify({runtime:identity.runtimeFingerprint,model,effort}))}.json`);
}
export function assertWindowsCodexAcceptance(raw:unknown,identity:WindowsCodexIdentity,deviceId:string,connectionId:string,model:string,effort?:string){
 const proof=windowsCodexAcceptanceSchema.parse(raw);
 if(JSON.stringify(proof.identity)!==JSON.stringify(windowsCodexIdentitySchema.parse(identity))||proof.deviceId!==deviceId||proof.connectionId!==connectionId||proof.model!==model||proof.effort!==effort||Date.parse(proof.checkedAt)>Date.now()+60000)throw Error('Windows Codex真机验收与当前设备、系统、CLI、策略或模型不一致');
 return proof;
}
export function loadWindowsCodexAcceptance(directory:string,identity:WindowsCodexIdentity,deviceId:string,connectionId:string,model:string,effort?:string){
 const path=windowsAcceptancePath(directory,identity,model,effort);
 let fd:number;try{fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')throw Error('Windows Codex尚无准确版本的真机文稿验收；请运行acceptance，不会直接授予执行许可');throw error;}
 try{assertDevicePrivateFile(path,fstatSync(fd),32768);return assertWindowsCodexAcceptance(JSON.parse(readFileSync(fd,'utf8')),identity,deviceId,connectionId,model,effort);}finally{closeSync(fd);}
}
const controlledConfig={
 'features.shell_tool':false,'features.apply_patch_freeform':false,'features.apps':false,'features.multi_agent':false,
 web_search:'disabled',user_instructions:'',approval_policy:'on-request',approvals_reviewer:'user',forced_login_method:'chatgpt',
};
export function assertWindowsCodexControlledConfig(raw:unknown){
 const observed=z.object({config:z.object({features:z.object({shell_tool:z.literal(false),apply_patch_freeform:z.literal(false),apps:z.literal(false),multi_agent:z.literal(false)}).passthrough(),
  web_search:z.literal('disabled'),approval_policy:z.literal('on-request'),approvals_reviewer:z.literal('user'),forced_login_method:z.literal('chatgpt')}).passthrough()}).passthrough().safeParse(raw);
 if(!observed.success)throw Error('Windows Codex受控配置未逐项确认；没有发送任务正文');
}
async function inspectControlledPolicy(cwd:string){
 const rpc=new Rpc(codexPath(),['app-server','--stdio',...Object.entries(controlledConfig).flatMap(([key,value])=>['-c',`${key}=${JSON.stringify(value)}`])],cwd);
 try{await rpc.request('initialize',{clientInfo:{name:'relay_windows_document_policy',version:'0.1.0'},capabilities:{experimentalApi:true}});
  assertWindowsCodexControlledConfig(await rpc.request('config/read',{includeLayers:false}));
 }finally{rpc.close();}
}
export async function confirmWindowsCodexExit(child:ChildProcess|undefined,closeRequested:boolean,timeoutMs=5000){
 if(!closeRequested||!child?.pid)return false;
 if(child.exitCode!==null||child.signalCode!==null)return true;
 return new Promise<boolean>(resolve=>{const exited=()=>{clearTimeout(timer);resolve(true);};
  const timer=setTimeout(()=>{child.off('exit',exited);resolve(false);},timeoutMs);child.once('exit',exited);
 });
}
/** Revalidate CLI/source identity before every no-prompt check and task start. */
export function windowsCodexDriver(driver:AgentDriver,directory:string,deviceId:string,connectionId:string,requireAcceptance:boolean,
 // Trusted in-process fixtures only; never read from HTTP, environment or CLI.
 dependencies:{identityReader?:()=>Promise<WindowsCodexIdentity>;controlledPolicyReader?:(cwd:string)=>Promise<void>}={}):AgentDriver{
 if(driver.id!=='codex')throw Error('Windows当前仅准备Codex文稿，不开放其他原生Agent');
 const checked=dependencies.identityReader??inspectWindowsCodexIdentity,controlled=dependencies.controlledPolicyReader??inspectControlledPolicy;
 let prepared:{identity:WindowsCodexIdentity;instructions:Awaited<ReturnType<typeof snapshotInstructionSources>>;model?:string;effort?:string}|undefined;
 return {...driver,
  inspect:async cwd=>{const identity=await checked(),info=await driver.inspect(cwd);if(info.available&&info.version!==`codex-cli ${identity.cliVersion}`)throw Error('Windows Codex协议检查版本已变化');return info;},
  models:async cwd=>{await checked();return driver.models(cwd);},
  prepare:async(cwd,model,effort)=>{
   prepared=undefined;
   const identity=await checked();if(requireAcceptance){if(!model)throw Error('Windows Codex须明确选择已验收模型');loadWindowsCodexAcceptance(directory,identity,deviceId,connectionId,model,effort);}
   await controlled(cwd);
   const result=await driver.prepare(cwd,model,effort);
   const instructions=await snapshotInstructionSources(result.loadedInstructions??[]);
   if(JSON.stringify(await checked())!==JSON.stringify(identity))throw Error('Windows Codex协议检查期间CLI或策略已改变');
   prepared={identity,instructions,model:result.model,effort};
   return {...result,verificationFingerprint:identity.runtimeFingerprint};
  },
  runtime:(root,fingerprint)=>{
   if(!prepared||prepared.identity.runtimeFingerprint!==fingerprint)throw Error('Windows Codex尚未完成当前无正文准备，请重新检查和授权');
   const executionPrepared=structuredClone(prepared);
   const runtime=driver.runtime(root,fingerprint);
   const checkInstructions=()=>verifyInstructionSources(executionPrepared.instructions.map(row=>row.path),executionPrepared.instructions);
   let closeRequested=false;
   return {start:async ctx=>{const identity=await checked();if(identity.runtimeFingerprint!==fingerprint||ctx.model!==executionPrepared.model||ctx.effort!==executionPrepared.effort||ctx.taskKind!=='document'||!['develop','revise','review'].includes(ctx.role)||ctx.resume||ctx.browserTool)throw Error('Windows Codex文稿运行配置或保护证据不一致');
    if(requireAcceptance)loadWindowsCodexAcceptance(directory,identity,deviceId,connectionId,ctx.model!,ctx.effort);
    await controlled(ctx.cwd);await checkInstructions();
    if(JSON.stringify(await checked())!==JSON.stringify(identity))throw Error('Windows Codex发送正文前CLI或策略已改变，未继续任务');
    const result=await runtime.start({...ctx,inheritedInstructionSnapshots:structuredClone(executionPrepared.instructions),tool:async args=>{
     await checkInstructions();const value=await ctx.tool(args);await checkInstructions();return value;
    }});
    await checkInstructions();if(JSON.stringify(await checked())!==JSON.stringify(identity))throw Error('Windows Codex执行期间CLI或策略已改变，结果待核实');return result;
   },cancel:()=>runtime.cancel(),close:()=>{closeRequested=true;runtime.close();},
    confirmClosed:()=>confirmWindowsCodexExit((runtime as typeof runtime&{rpc?:Rpc}).rpc?.child,closeRequested),
   };
  },
 };
}
