/** Native Windows candidate-controller check, using a new synthetic Codex
 * file only. Separate child processes exercise apply/reopen/recover/reopen;
 * no installed Agent, credential, model, cloud endpoint or public write gate. */
import {spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {existsSync,readFileSync,writeFileSync,openSync,closeSync,fsyncSync,lstatSync,readdirSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createWindowsConfigurationOperations,WindowsConfigurationOperationError,type WindowsConfigurationGoal} from '../../apps/server/src/agent-config-windows.mjs';
import {configurationAdapters,editAgentConfiguration} from '../../apps/server/src/agent-config-adapters.mjs';
import {createWindowsPreservationClient,windowsPreservationPins,WindowsPreservationError,type WindowsPreservationRequest,type WindowsPreservationResult} from '../../packages/local-files/src/windows-preservation.mjs';
import {auditWindowsDevicePrivateStorageAsync,windowsUserDataFoldersAsync} from '../../packages/local-files/src/windows-private-storage.mjs';

const sha=(v:Buffer|string)=>createHash('sha256').update(v).digest('hex');
function assert(value:unknown,reason:string):asserts value{if(!value)throw Error(reason);}
const original='# 合成配置，非真实Agent账号\r\nmodel="SYNTHETIC-ORIGINAL-MODEL"\r\n';
const phases=['apply','reopen','recover','recovered-reopen'] as const;
type Phase=typeof phases[number];
type Closed={phase:Phase;pid:number|null;closed:boolean;exitCode:number|null;signal:NodeJS.Signals|null;diagnostic?:string};
const children:Closed[]=[];
function saveNew(path:string,value:unknown){const fd=openSync(path,'wx',0o600);try{writeFileSync(fd,JSON.stringify(value));fsyncSync(fd);}finally{closeSync(fd);}}
function edited(root:string,entryName:string){return editAgentConfiguration(original,configurationAdapters.find(v=>v.id==='codex')!,entryName,{command:process.execPath,args:[join(root,'SYNTHETIC-NEVER-EXECUTED.mjs'),'--mcp']}).text;}
function safeReason(error:unknown){
 if(error instanceof WindowsConfigurationOperationError||error instanceof WindowsPreservationError)return /^[a-z0-9-]{1,100}$/.test(error.reason)?error.reason:'configuration-probe-unverified';
 const diagnostic=(error as {diagnosticCode?:unknown})?.diagnosticCode;
 if(typeof diagnostic==='string'&&/^TZ_WINDOWS_[A-Z_]{1,80}$/.test(diagnostic))return diagnostic.toLowerCase().replaceAll('_','-');
 return error instanceof Error&&/^[a-z0-9-]{1,100}$/.test(error.message)?error.message:'configuration-probe-unverified';
}
async function runWorker(medium:string,phase:Phase){
 const env:NodeJS.ProcessEnv={PSModulePath:'E:\\SYNTHETIC-PS7',WinPSModulePath:'E:\\SYNTHETIC-SAVED-PS7'};
 for(const key of ['SYSTEMROOT','WINDIR','TEMP','TMP']){const entry=Object.entries(process.env).find(([k])=>k.toUpperCase()===key);if(entry)env[key]=entry[1];}
 const child=spawn(process.execPath,['--max-old-space-size=256',join(medium,'probe.mjs'),'--worker',phase],{env,stdio:['ignore','pipe','pipe'],shell:false,windowsHide:true});
 const closed:Closed={phase,pid:child.pid??null,closed:false,exitCode:null,signal:null};children.push(closed);
 let failed=false,overflow=false,out='',err='';
 child.on('error',()=>{failed=true;});child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
 child.stdout.on('data',part=>{if(Buffer.byteLength(out)+Buffer.byteLength(part)>1024*1024){overflow=true;out='';}else if(!overflow)out+=part;});
 child.stderr.on('data',part=>{if(Buffer.byteLength(err)+Buffer.byteLength(part)>32768){overflow=true;err='';}else if(!overflow)err+=part;});
 await new Promise<void>(resolve=>child.once('close',(exitCode,signal)=>{Object.assign(closed,{closed:true,exitCode,signal});resolve();}));
 if(!failed&&!overflow&&closed.exitCode!==0&&closed.signal===null){try{const diagnostic=JSON.parse(err);if(diagnostic.state==='blocked'&&typeof diagnostic.reason==='string'&&/^[a-z0-9-]{1,100}$/.test(diagnostic.reason))closed.diagnostic=diagnostic.reason;}catch{/* Keep the original failed worker closed; never retry it. */}}
 assert(!failed&&!overflow&&closed.exitCode===0&&closed.signal===null&&err.trim()==='',closed.diagnostic?'worker-'+phase+'-'+closed.diagnostic:'worker-close-unverified');
 const result=JSON.parse(out);assert(result.phase===phase&&result.state==='passed'&&result.modelCalls===0&&result.publicWindowsConfigurationEnabled===false,'worker-result-unverified');return result;
}
async function main(){
 assert(process.platform==='win32'&&process.arch==='x64'&&process.versions.node==='24.16.0','fixed-windows-runtime-required');
 const medium=dirname(fileURLToPath(import.meta.url)),manifest=JSON.parse(readFileSync(join(medium,'manifest.json'),'utf8'));
 assert(manifest.format==='tongzhou-windows-config-operations-probe'&&/^tz-c61-config-operations-20261019-\d{2}$/.test(manifest.batch)&&/^[a-f0-9]{40}$/.test(manifest.sourceCommit),'probe-manifest-invalid');
 for(const pin of Object.values(windowsPreservationPins)){const bytes=readFileSync(join(medium,pin.name));assert(bytes.length===pin.bytes&&sha(bytes)===pin.sha256,'fixed-component-changed');}
 const {local}=await windowsUserDataFoldersAsync(),root=join(local,manifest.batch),journalRoot=join(root,'操作 中文 空格'),configRoot=join(root,"配置 中文 '空格"),components=join(root,'固定 组件'),configPath=join(configRoot,'config.toml');
 const worker=process.argv[2]==='--worker'?process.argv[3]:undefined;
 const checkPrivateStorage=async(path:string,directory:boolean)=>{await auditWindowsDevicePrivateStorageAsync(path,directory?'audit-directory':'audit-file');};
 const nativeCalls:Array<{action:string;operationId?:string;closedWithValidatedResult:boolean}>=[];
 const native=()=>{
  const actual=createWindowsPreservationClient({componentDirectory:components,checkPrivateStorage});
  return {execute:async(request:WindowsPreservationRequest):Promise<WindowsPreservationResult>=>{const record={action:request.action,...('operationId'in request?{operationId:request.operationId}:{}),closedWithValidatedResult:false};nativeCalls.push(record);const result=await actual.execute(request);record.closedWithValidatedResult=true;return result;}};
 };
 if(worker!==undefined){
  assert(phases.includes(worker as Phase)&&process.argv.length===4,'worker-phase-invalid');
  await checkPrivateStorage(root,true);await checkPrivateStorage(join(root,'fixture.safe.json'),false);
  assert(lstatSync(join(root,'fixture.safe.json')).size<16384,'fixture-too-large');
  const fixture=JSON.parse(readFileSync(join(root,'fixture.safe.json'),'utf8')) as {goal:WindowsConfigurationGoal;recoveryId:string};
  assert(fixture.goal.parentPath===configRoot&&fixture.goal.basename==='config.toml'&&fixture.goal.scope.target==='codex','fixture-binding-invalid');
  saveNew(join(root,`worker-${worker}.started.safe.json`),{phase:worker,pid:process.pid});
  const ops=await createWindowsConfigurationOperations({journalRoot,checkPrivateStorage,client:native()}),id=fixture.goal.operationId;
  if(worker==='apply'){
   await ops.prepare(fixture.goal);assert((await ops.apply(id,edited(root,fixture.goal.scope.entryName))).state==='applied','native-apply-not-verified');
   assert(readFileSync(configPath,'utf8')===edited(root,fixture.goal.scope.entryName),'native-config-content-changed');
   assert(nativeCalls.filter(c=>c.action==='preserve').length===1,'native-apply-count-invalid');
  }else if(worker==='reopen'){
   assert((await ops.inspect(id)).state==='applied','reopened-write-not-verified');
   let refused=false;try{await ops.apply(id,edited(root,fixture.goal.scope.entryName));}catch(error){refused=error instanceof WindowsConfigurationOperationError&&error.reason==='operation-already-begun';}
   assert(refused&&nativeCalls.every(c=>c.action!=='preserve'&&c.action!=='recover'),'duplicate-write-not-blocked');
  }else{
   assert((await ops.recover(id,fixture.recoveryId)).state==='recovered','native-recovery-not-verified');
   assert(readFileSync(configPath,'utf8')===original,'original-config-not-restored');
   assert(nativeCalls.filter(c=>c.action==='recover').length===(worker==='recover'?1:0)&&nativeCalls.every(c=>c.action!=='preserve'),'recovery-redispatched');
   assert(readFileSync(join(configRoot,'.tongzhou-preserve-'+id,'captured'),'utf8')===original,'retained-original-not-preserved');
  }
  for(const name of readdirSync(journalRoot)){assert(name.startsWith('windows-config-')&&name.endsWith('.json'),'unexpected-journal-file');assert(!readFileSync(join(journalRoot,name),'utf8').includes('SYNTHETIC-ORIGINAL-MODEL'),'vendor-text-entered-metadata-journal');}
  assert(nativeCalls.every(c=>c.closedWithValidatedResult),'native-call-not-closed');
  const result={state:'passed',phase:worker,pid:process.pid,nativeCalls,modelCalls:0,publicWindowsConfigurationEnabled:false,publicWindowsWritebackEnabled:false,actualVendorAgentTask:false};
  saveNew(join(root,`worker-${worker}.result.safe.json`),result);console.log(JSON.stringify(result));return;
 }
 assert(process.argv.length===2&&!existsSync(root),'existing-batch-no-replay');await auditWindowsDevicePrivateStorageAsync(root,'ensure-directory');
 const lock=openSync(join(root,'probe.lock'),'wx');writeFileSync(lock,JSON.stringify({pid:process.pid,batch:manifest.batch}));fsyncSync(lock);
 let phase='prepare';const results:unknown[]=[];
 const progress=(next:string)=>{phase=next;writeFileSync(join(root,'progress.safe.json'),JSON.stringify({phase,batch:manifest.batch,modelCalls:0}));console.log(JSON.stringify({phase,modelCalls:0}));};
 try{
  for(const directory of [journalRoot,configRoot,components])await auditWindowsDevicePrivateStorageAsync(directory,'ensure-directory');
  for(const pin of Object.values(windowsPreservationPins))writeFileSync(join(components,pin.name),readFileSync(join(medium,pin.name)),{flag:'wx'});
  writeFileSync(configPath,original,{flag:'wx'});
  const st=lstatSync(configRoot,{bigint:true}),base={schemaVersion:1 as const,parentPath:configRoot,expectedParent:{dev:String(st.dev),ino:String(st.ino)},basename:'config.toml'};
  progress('snapshot-original');const snapshot=await native().execute({...base,action:'snapshot'});
  assert(snapshot.format==='tongzhou-windows-preservation-snapshot'&&snapshot.source?.sha256===sha(original),'original-snapshot-unverified');
  const operationId=randomUUID(),entryName='tongzhou_'+sha(manifest.batch).slice(0,16),content=edited(root,entryName);
  const goal:WindowsConfigurationGoal={operationId,scope:{clientId:randomUUID(),target:'codex',entryName},parentPath:configRoot,expectedParent:base.expectedParent,basename:base.basename,before:snapshot.source,after:{sha256:sha(content),bytes:Buffer.byteLength(content)}};
  saveNew(join(root,'fixture.safe.json'),{goal,recoveryId:randomUUID()});
  for(const step of phases){progress(step);results.push(await runWorker(medium,step));}
  assert(children.length===4&&children.every(c=>c.closed&&c.exitCode===0&&c.signal===null),'worker-closure-missing');
  const result={state:'passed',batch:manifest.batch,sourceCommit:manifest.sourceCommit,node:process.version,results,children,nativeCalls,modelCalls:0,automaticRetries:0,signalsSent:0,publicWindowsConfigurationEnabled:false,publicWindowsWritebackEnabled:false,actualVendorAgentTask:false};
  saveNew(join(root,'result.safe.json'),result);console.log(JSON.stringify(result));
 }catch(error){const result={state:'failed',batch:manifest.batch,phase,reason:safeReason(error),results,children,nativeCalls,modelCalls:0,automaticRetries:0,signalsSent:0,publicWindowsConfigurationEnabled:false};saveNew(join(root,'result.safe.json'),result);console.log(JSON.stringify(result));process.exitCode=1;}
 finally{closeSync(lock);}
}
main().catch(error=>{console.error(JSON.stringify({state:'blocked',reason:safeReason(error),modelCalls:0,publicWindowsConfigurationEnabled:false}));process.exitCode=1;});
