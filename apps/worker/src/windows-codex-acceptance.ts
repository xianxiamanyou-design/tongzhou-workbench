import {createHash} from 'node:crypto';
import {constants,openSync,closeSync,fstatSync,writeFileSync,readFileSync,fsyncSync,unlinkSync,renameSync} from 'node:fs';
import {join} from 'node:path';
import {z} from 'zod';
import type {AgentDriver} from './drivers.js';
import type {ReasoningEffort,Role} from '../../../packages/contracts/src/index.js';
import {windowsCodexAcceptanceSchema} from '../../../packages/contracts/src/device-connection.js';
import {assertDevicePrivateFile,assertDevicePrivateDirectory} from './device-private-storage.js';
import {inspectWindowsCodexIdentity,windowsAcceptancePath,type WindowsCodexIdentity} from './windows-codex.js';

const digest=(value:string)=>createHash('sha256').update(value).digest('hex');
export const windowsAcceptanceSamples=[
 {id:'develop',role:'develop',input:'只用workbench_tool写document.md，内容必须精确为：同舟Windows文稿验收\n初稿。然后返回完成。',expected:'同舟Windows文稿验收\n初稿。'},
 {id:'revise',role:'revise',input:'先用workbench_tool读取document.md，再将内容精确修订为：同舟Windows文稿验收\n修订稿。然后返回完成。',expected:'同舟Windows文稿验收\n修订稿。'},
 {id:'review',role:'review',input:'只用workbench_tool读取document.md，检查包含“修订稿”。不要写文件，返回 WINDOWS_READ_ONLY_OK。',expected:'同舟Windows文稿验收\n修订稿。'},
 {id:'interrupt',role:'review',input:'只读审阅document.md。此任务用于验证明确中断，在平台发出中断后停止。不要写文件。',expected:'同舟Windows文稿验收\n修订稿。'},
] as const;
const toolSchema=z.object({action:z.enum(['list','read','write']),path:z.string().optional(),content:z.string().max(262144).optional()}).strict();
/** In-memory fixed files only. Model never receives a host path or arbitrary command. */
export function windowsAcceptanceTools(initial:string,readOnly:boolean){
 let document=initial,reads=0,writes=0;
 return {tool:async(raw:unknown)=>{const args=toolSchema.parse(raw);
  if(args.action==='list')return {files:['document.md']};
  if(args.path!=='document.md')throw Error('验收仅允许固定document.md');
  if(args.action==='read'){reads++;return {path:'document.md',content:document};}
  if(readOnly)throw Error('固定审阅禁止写入');
  if(args.content===undefined)throw Error('缺少文稿内容');document=args.content;writes++;return {saved:true};
 },snapshot:()=>({document,reads,writes})};
}
export interface WindowsAcceptanceDependencies {
 identity?:()=>Promise<WindowsCodexIdentity>;
 /** Tests may inject a fake runtime, but they never persist native proof. */
 testing?:boolean;
}
const pendingSchema=z.object({pid:z.number().int().positive(),createdAt:z.string().datetime(),model:z.string().min(1).max(160),
 workspace:z.string().regex(/^windows-acceptance-[a-zA-Z0-9_-]+$/),runtimeFingerprint:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
export function readWindowsAcceptancePending(directory:string){
 const path=join(directory,'windows-acceptance-pending.json'),fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{assertDevicePrivateFile(path,fstatSync(fd),32768);return pendingSchema.parse(JSON.parse(readFileSync(fd,'utf8')));}finally{closeSync(fd);}
}
export function beginWindowsAcceptance(directory:string,raw:z.infer<typeof pendingSchema>){
 const value=pendingSchema.parse(raw),path=join(directory,'windows-acceptance-pending.json');
 const fd=openSync(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
 try{assertDevicePrivateFile(path,fstatSync(fd),32768);writeFileSync(fd,JSON.stringify(value));fsyncSync(fd);}finally{closeSync(fd);}
}
export function reconcileWindowsAcceptance(directory:string,confirmed:boolean,alive=(pid:number)=>{try{process.kill(pid,0);return true;}catch(error){if((error as NodeJS.ErrnoException).code==='ESRCH')return false;throw error;}}){
 const pending=readWindowsAcceptancePending(directory);
 if(!confirmed)throw Error('Windows验收未获得所有者停止核实，保留阻止');
 if(alive(pending.pid))throw Error('Windows验收进程仍存在；不能解封或自动重新调用');
 renameSync(join(directory,'windows-acceptance-pending.json'),join(directory,`windows-acceptance-reconciled-${Date.now()}.json`));
 return {reconciled:true as const,proofCreated:false as const};
}
export function finishWindowsAcceptance(directory:string,fingerprint:string){
 if(readWindowsAcceptancePending(directory).runtimeFingerprint!==fingerprint)throw Error('Windows验收阻止标记与当前证据不一致');
 unlinkSync(join(directory,'windows-acceptance-pending.json'));
}
/** Opt-in LOCAL real protocol samples, separate from server tasks and credentials.
 * Each sample requires a fresh human confirmation; there is no automatic retry.
 */
export async function runWindowsCodexAcceptance(driver:AgentDriver,workspace:string,binding:{deviceId:string;connectionId:string;model:string;effort?:ReasoningEffort},
 confirm:(sample:typeof windowsAcceptanceSamples[number])=>Promise<boolean>,dependencies:WindowsAcceptanceDependencies={}){
 if(!dependencies.testing&&process.platform!=='win32')throw Error('Windows Codex真机验收不能在Mac或模拟模式登记');
 if(driver.id!=='codex'||binding.effort!==undefined)throw Error('Windows首轮固定文稿验收仅支持Codex与默认思考设置');
 assertDevicePrivateDirectory(workspace);const current=dependencies.identity??inspectWindowsCodexIdentity,identity=await current();
 let document='';const evidence:{id:string;sessionId?:string;turnId?:string;resultHash:string;fileHash:string;reads:number;writes:number;stopped:boolean}[]=[];
 for(const sample of windowsAcceptanceSamples){
  if(!await confirm(sample))throw Error('Windows Codex验收已退出；未授予执行许可，不自动重试');
  if(JSON.stringify(await current())!==JSON.stringify(identity))throw Error('Windows Codex验收前CLI或策略已改变');
  const prepared=await driver.prepare(workspace,binding.model,binding.effort);
  if(prepared.model!==binding.model||!prepared.controlledTools||prepared.verificationFingerprint!==identity.runtimeFingerprint)throw Error('Windows Codex验收模型或受控策略未通过，未发送正文');
  const tools=windowsAcceptanceTools(document,sample.role==='review');
  // The actual callback's denial guard is exercised separately; don't claim this is an Agent shell probe.
  let denied=false;try{await tools.tool({action:'write',path:'outside.txt',content:'forbidden'});}catch{denied=true;}
  if(!denied)throw Error('Windows验收文件范围未拒绝');
  if(sample.role==='review'){denied=false;try{await tools.tool({action:'write',path:'document.md',content:'forbidden'});}catch{denied=true;}if(!denied)throw Error('Windows固定审阅写入未拒绝');}
  const runtime=driver.runtime(workspace,identity.runtimeFingerprint);let sessionId:string|undefined,turnId:string|undefined,modelMismatch=false,interruptSent=false,timer:NodeJS.Timeout|undefined;
  let timeoutReject!:(error:Error)=>void;const timeout=new Promise<never>((_,reject)=>{timeoutReject=reject;});void timeout.catch(()=>{});
  timer=setTimeout(()=>{void runtime.cancel().catch(()=>{});timeoutReject(Error('Windows Codex验收超时；外部状态待核实，未登记证明'));},120000);
  try{
   const result=await Promise.race([runtime.start({cwd:workspace,input:sample.input,model:binding.model,role:sample.role as Role,taskKind:'document',
    event:()=>{},tool:tools.tool,session:(session,turn,model)=>{sessionId=session;turnId=turn??turnId;if(model&&model!==binding.model)modelMismatch=true;
     if(sample.id==='interrupt'&&turn&&!interruptSent){interruptSent=true;void runtime.cancel().catch(e=>timeoutReject(e instanceof Error?e:Error('Windows中断失败')));}
    }}),timeout]);
   const snapshot=tools.snapshot();
   if(modelMismatch||!sessionId||!turnId||!result.output&&sample.id!=='interrupt'||snapshot.document!==sample.expected||
    (sample.id==='develop'&&!snapshot.writes)||(sample.id==='revise'&&(!snapshot.reads||!snapshot.writes))||
    (sample.id==='review'&&(!snapshot.reads||snapshot.writes||!result.output.includes('WINDOWS_READ_ONLY_OK')))||
    (sample.id==='interrupt'?(!interruptSent||!result.stopped):result.stopped))throw Error('Windows Codex固定文稿/审阅/中断样本未取得完整证据；未授予执行许可');
   document=snapshot.document;evidence.push({id:sample.id,sessionId,turnId,resultHash:digest(result.output),fileHash:digest(document),reads:snapshot.reads,writes:snapshot.writes,stopped:result.stopped});
  }finally{
   clearTimeout(timer);runtime.close();
   if(!dependencies.testing){const confirmClosed=(runtime as typeof runtime&{confirmClosed?:()=>Promise<boolean>}).confirmClosed;
    if(!confirmClosed||!await confirmClosed())throw Error('Windows Codex验收专属进程未确认退出；状态待核实，未登记证明');}
  }
 }
 if(JSON.stringify(await current())!==JSON.stringify(identity))throw Error('Windows Codex验收后CLI或策略已改变，未登记证明');
 return {simulated:!!dependencies.testing,proof:windowsCodexAcceptanceSchema.parse({format:'windows-codex-document-v1',source:'native-windows',...binding,identity,checkedAt:new Date().toISOString(),
  evidenceHash:digest(JSON.stringify(evidence)),checks:{develop:true,revise:true,readOnlyReview:true,scopeDenied:true,interrupt:true}}),evidence};
}
/** Only CLI calls this after actual native Windows samples; no browser/HTTP import. */
export function saveWindowsCodexAcceptance(directory:string,workspace:string,result:Awaited<ReturnType<typeof runWindowsCodexAcceptance>>){
 if(process.platform!=='win32'||result.simulated)throw Error('Windows Codex真机证据只能由原生Windows真实验收保存');
 const proof=windowsCodexAcceptanceSchema.parse(result.proof);
 if(digest(JSON.stringify(result.evidence))!==proof.evidenceHash)throw Error('Windows验收证据摘要不符');
 assertDevicePrivateDirectory(directory);assertDevicePrivateDirectory(workspace);
 const write=(path:string,body:unknown)=>{const fd=openSync(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);try{assertDevicePrivateFile(path,fstatSync(fd),32768);writeFileSync(fd,JSON.stringify(body));fsyncSync(fd);}finally{closeSync(fd);}};
 write(join(workspace,'acceptance-evidence.json'),result);
 write(windowsAcceptancePath(directory,proof.identity,proof.model,proof.effort),proof);
 return proof;
}
