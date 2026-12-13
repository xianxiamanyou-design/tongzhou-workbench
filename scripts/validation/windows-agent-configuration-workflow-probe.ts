/** Candidate shared-workflow / real NTFS check. All profiles and identities
 * are new synthetic fixtures. No installed Agent, MCP handshake, real account,
 * network endpoint, model or public Windows write gate is exercised. */
import {spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {existsSync,readFileSync,writeFileSync,openSync,closeSync,fsyncSync,lstatSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parse as parseToml} from '@iarna/toml';
import {configureAgent} from '../../apps/server/src/agent-config-adapters.mjs';
import {createWindowsConfigurationBackend} from '../../apps/server/src/agent-config-windows-backend.mjs';
import {createWindowsPreservationClient,windowsPreservationPins,WindowsPreservationError,type WindowsPreservationRequest,type WindowsPreservationResult} from '../../packages/local-files/src/windows-preservation.mjs';
import {auditWindowsDevicePrivateStorageAsync,windowsUserDataFoldersAsync} from '../../packages/local-files/src/windows-private-storage.mjs';

const sha=(v:Buffer|string)=>createHash('sha256').update(v).digest('hex');
function assert(value:unknown,reason:string):asserts value{if(!value)throw Error(reason);}
const original='# 合成配置，不是真实Agent账号\r\nmodel="SYNTHETIC-ORIGINAL-MODEL"\r\n[mcp_servers.other]\r\ncommand="SYNTHETIC-KEEP-OTHER"\r\n';
const phases=['lost-response','reopen-and-vendor-save','rollback','rolled-back-reopen','verification-failure'] as const;
type Phase=typeof phases[number];
type Closed={phase:Phase;pid:number|null;closed:boolean;exitCode:number|null;signal:NodeJS.Signals|null;diagnostic?:string};
const children:Closed[]=[];
function saveNew(path:string,value:unknown){const fd=openSync(path,'wx',0o600);try{writeFileSync(fd,JSON.stringify(value));fsyncSync(fd);}finally{closeSync(fd);}}
function safeReason(error:unknown){const value=(error as {reason?:unknown;diagnosticCode?:unknown})?.reason??(error as {diagnosticCode?:unknown})?.diagnosticCode??(error instanceof Error?error.message:'');return typeof value==='string'&&/^[a-zA-Z0-9_-]{1,100}$/.test(value)?value.toLowerCase().replaceAll('_','-'):'configuration-workflow-unverified';}
async function worker(medium:string,phase:Phase){
 const env:NodeJS.ProcessEnv={PSModulePath:'E:\\SYNTHETIC-PS7',WinPSModulePath:'E:\\SYNTHETIC-SAVED-PS7'};
 for(const key of ['SYSTEMROOT','WINDIR','TEMP','TMP']){const entry=Object.entries(process.env).find(([k])=>k.toUpperCase()===key);if(entry)env[key]=entry[1];}
 const child=spawn(process.execPath,['--max-old-space-size=256',join(medium,'probe.mjs'),'--worker',phase],{env,stdio:['ignore','pipe','pipe'],shell:false,windowsHide:true});
 const closed:Closed={phase,pid:child.pid??null,closed:false,exitCode:null,signal:null};children.push(closed);let failed=false,overflow=false,out='',err='';
 child.on('error',()=>{failed=true;});child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
 child.stdout.on('data',part=>{if(Buffer.byteLength(out)+Buffer.byteLength(part)>1048576){overflow=true;out='';}else if(!overflow)out+=part;});
 child.stderr.on('data',part=>{if(Buffer.byteLength(err)+Buffer.byteLength(part)>32768){overflow=true;err='';}else if(!overflow)err+=part;});
 await new Promise<void>(resolve=>child.once('close',(exitCode,signal)=>{Object.assign(closed,{closed:true,exitCode,signal});resolve();}));
 if(closed.exitCode!==0){try{const value=JSON.parse(err);if(value.state==='blocked')closed.diagnostic=safeReason({reason:value.reason});}catch{/* Retain failure and stop; never retry a worker. */}}
 assert(!failed&&!overflow&&closed.exitCode===0&&closed.signal===null&&err.trim()==='',closed.diagnostic?'worker-'+phase+'-'+closed.diagnostic:'worker-close-unverified');
 const result=JSON.parse(out);assert(result.phase===phase&&result.state==='passed'&&result.modelCalls===0&&result.mcpHandshakePerformed===false&&result.publicWindowsConfigurationEnabled===false,'worker-result-unverified');return result;
}
async function main(){
 assert(process.platform==='win32'&&process.arch==='x64'&&process.versions.node==='24.16.0','fixed-windows-runtime-required');
 const medium=dirname(fileURLToPath(import.meta.url)),manifest=JSON.parse(readFileSync(join(medium,'manifest.json'),'utf8'));
 assert(manifest.format==='tongzhou-windows-config-workflow-probe'&&/^tz-c61-config-workflow-20261019-\d{2}$/.test(manifest.batch)&&/^[a-f0-9]{40}$/.test(manifest.sourceCommit),'probe-manifest-invalid');
 for(const pin of Object.values(windowsPreservationPins)){const bytes=readFileSync(join(medium,pin.name));assert(bytes.length===pin.bytes&&sha(bytes)===pin.sha256,'fixed-component-changed');}
 const {local}=await windowsUserDataFoldersAsync(),root=join(local,manifest.batch),components=join(root,'固定 组件'),workerPhase=process.argv[2]==='--worker'?process.argv[3]:undefined;
 const privacy=async(path:string,directory:boolean)=>{await auditWindowsDevicePrivateStorageAsync(path,directory?'audit-directory':'audit-file');};
 const nativeCalls:Array<{action:string;operationId?:string;closedWithValidatedResult:boolean}>=[];
 if(workerPhase!==undefined){
  assert(phases.includes(workerPhase as Phase)&&process.argv.length===4,'worker-phase-invalid');await privacy(root,true);await privacy(join(root,'fixture.safe.json'),false);
  assert(lstatSync(join(root,'fixture.safe.json')).size<16384,'fixture-too-large');const fixture=JSON.parse(readFileSync(join(root,'fixture.safe.json'),'utf8')) as {clientId:string;identitySha256:string};
  const failed=workerPhase==='verification-failure',journalRoot=join(root,failed?'失败 私有记录':'私有 记录'),configRoot=join(root,failed?'失败 中文 配置':"配置 中文 '空格"),configPath=join(configRoot,'config.toml');
  const origin='http://127.0.0.1:1',entryName='tongzhou_'+sha(JSON.stringify([origin,fixture.clientId])).slice(0,16),identityPath=join(root,'SYNTHETIC-IDENTITY.json');
  saveNew(join(root,`worker-${workerPhase}.started.safe.json`),{phase:workerPhase,pid:process.pid});
  const actual=createWindowsPreservationClient({componentDirectory:components,checkPrivateStorage:privacy});let lost=false,checks=0;
  const client={execute:async(request:WindowsPreservationRequest):Promise<WindowsPreservationResult>=>{const record={action:request.action,...('operationId'in request?{operationId:request.operationId}:{}),closedWithValidatedResult:false};nativeCalls.push(record);const value=await actual.execute(request);record.closedWithValidatedResult=true;if(workerPhase==='lost-response'&&request.action==='preserve'&&!lost){lost=true;throw new WindowsPreservationError('component-result-unverified',true,request);}return value;}};
  const backend=createWindowsConfigurationBackend({configPath,journalRoot,scope:{clientId:fixture.clientId,target:'codex',entryName},privacyCheck:privacy,client});
  const contents=()=>parseToml(readFileSync(configPath,'utf8')) as any;
  const verify=async()=>{checks++;const value=contents();assert(value.mcp_servers?.[entryName]?.args?.[1]==='--mcp'&&value.mcp_servers?.other?.command==='SYNTHETIC-KEEP-OTHER','owned-entry-not-visible');await new Promise<void>(r=>setImmediate(r));};
  const run=(extra:Record<string,unknown>={})=>configureAgent({target:'codex',origin,clientId:fixture.clientId,identityPath,clientPath:join(root,'SYNTHETIC-NEVER-EXECUTED.mjs'),journalRoot,home:root,env:{CODEX_HOME:configRoot},platform:'win32',privacyCheck:privacy,windowsBackend:backend,verify,...extra});
  const journal=()=>JSON.parse(readFileSync(join(journalRoot,'config-codex.json'),'utf8'));
  if(workerPhase==='lost-response'){
   let rejected=false;try{await run();}catch(error){rejected=(error as any).diagnosticCode==='TZ_CONFIG_PRESERVATION_UNKNOWN';}
   assert(rejected&&lost&&journal().state==='needs-reconciliation'&&journal().operation.stage==='uncertain','lost-response-not-retained');assert(contents().mcp_servers?.[entryName]&&checks===0,'lost-response-was-retried');
  }else if(workerPhase==='reopen-and-vendor-save'){
   assert((await run({action:'inspect'})).state==='needs-reconciliation','pending-state-not-visible');
   assert((await run()).state==='configured'&&journal().state==='configured','reopen-not-reconciled');
   assert((await run({verify:async()=>{await verify();writeFileSync(configPath,readFileSync(configPath,'utf8').replace('SYNTHETIC-ORIGINAL-MODEL','SYNTHETIC-CONCURRENT-MODEL'));}})).state==='configured','concurrent-vendor-save-not-preserved');
   assert(contents().model==='SYNTHETIC-CONCURRENT-MODEL'&&(await run({action:'inspect'})).state==='configured','concurrent-save-state-invalid');
  }else if(workerPhase==='rollback'){
   assert((await run({action:'rollback'})).state==='rolled-back'&&journal().state==='rolled-back','rollback-not-recorded');
   assert(contents().model==='SYNTHETIC-CONCURRENT-MODEL'&&!contents().mcp_servers?.[entryName]&&contents().mcp_servers?.other?.command==='SYNTHETIC-KEEP-OTHER','rollback-changed-unrelated-settings');
  }else if(workerPhase==='rolled-back-reopen'){
   assert((await run({action:'inspect'})).state==='missing'&&journal().state==='rolled-back','rolled-back-state-invalid');let stopped=false;
   try{await run({action:'rollback'});}catch(error){stopped=(error as any).diagnosticCode==='TZ_CONFIG_CHANGED';}assert(stopped,'old-rollback-was-replayed');
  }else{
   let rejected=false;try{await run({verify:async()=>{await verify();throw Error('SYNTHETIC-VERIFY-FAILED');}});}catch(error){rejected=(error as any).diagnosticCode==='TZ_CONFIG_VERIFICATION_FAILED';}
   assert(rejected&&journal().state==='rolled-back'&&!contents().mcp_servers?.[entryName]&&contents().model==='SYNTHETIC-ORIGINAL-MODEL'&&contents().mcp_servers?.other?.command==='SYNTHETIC-KEEP-OTHER','failed-verification-not-restored');
  }
  const expectedWrites=workerPhase==='lost-response'||workerPhase==='rollback'?1:workerPhase==='verification-failure'?2:0;
  assert(nativeCalls.filter(c=>c.action==='preserve').length===expectedWrites&&nativeCalls.every(c=>c.action!=='recover'&&c.closedWithValidatedResult),'native-write-count-or-closure-invalid');
  assert(sha(readFileSync(identityPath))===fixture.identitySha256,'synthetic-identity-replaced');
  const result={state:'passed',phase:workerPhase,pid:process.pid,nativeCalls,checks,modelCalls:0,mcpHandshakePerformed:false,actualVendorAgentTask:false,publicWindowsConfigurationEnabled:false,publicWindowsWritebackEnabled:false};saveNew(join(root,`worker-${workerPhase}.result.safe.json`),result);console.log(JSON.stringify(result));return;
 }
 assert(process.argv.length===2&&!existsSync(root),'existing-batch-no-replay');await auditWindowsDevicePrivateStorageAsync(root,'ensure-directory');
 const lock=openSync(join(root,'probe.lock'),'wx');writeFileSync(lock,JSON.stringify({pid:process.pid,batch:manifest.batch}));fsyncSync(lock);let phase='prepare';const results:unknown[]=[];
 try{
  for(const name of ['固定 组件','私有 记录',"配置 中文 '空格",'失败 私有记录','失败 中文 配置'])await auditWindowsDevicePrivateStorageAsync(join(root,name),'ensure-directory');
  for(const pin of Object.values(windowsPreservationPins))writeFileSync(join(components,pin.name),readFileSync(join(medium,pin.name)),{flag:'wx'});
  for(const name of ["配置 中文 '空格",'失败 中文 配置'])writeFileSync(join(root,name,'config.toml'),original,{flag:'wx'});
  const identity=JSON.stringify({format:'SYNTHETIC-NONCREDENTIAL-IDENTITY',clientId:randomUUID()});writeFileSync(join(root,'SYNTHETIC-IDENTITY.json'),identity,{flag:'wx'});saveNew(join(root,'fixture.safe.json'),{clientId:JSON.parse(identity).clientId,identitySha256:sha(identity)});
  for(const step of phases){phase=step;writeFileSync(join(root,'progress.safe.json'),JSON.stringify({phase,batch:manifest.batch,modelCalls:0}));console.log(JSON.stringify({phase,modelCalls:0}));results.push(await worker(medium,step));}
  assert(children.length===5&&children.every(c=>c.closed&&c.exitCode===0&&c.signal===null),'worker-closure-missing');saveNew(join(root,'result.safe.json'),{state:'passed',batch:manifest.batch,sourceCommit:manifest.sourceCommit,node:process.version,results,children,modelCalls:0,automaticRetries:0,signalsSent:0,mcpHandshakePerformed:false,publicWindowsConfigurationEnabled:false,actualVendorAgentTask:false});console.log(JSON.stringify({state:'passed',children,modelCalls:0}));
 }catch(error){const result={state:'failed',batch:manifest.batch,phase,reason:safeReason(error),results,children,modelCalls:0,automaticRetries:0,signalsSent:0,publicWindowsConfigurationEnabled:false};saveNew(join(root,'result.safe.json'),result);console.log(JSON.stringify(result));process.exitCode=1;}finally{closeSync(lock);}
}
main().catch(error=>{console.error(JSON.stringify({state:'blocked',reason:safeReason(error),modelCalls:0,publicWindowsConfigurationEnabled:false}));process.exitCode=1;});
