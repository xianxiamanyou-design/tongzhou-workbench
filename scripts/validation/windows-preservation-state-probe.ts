/** Explicit zero-model NTFS check of read-only operation reconciliation.
 * A new private synthetic batch only; never replays a prior test or writes
 * vendor settings, original user folders, permissions or cloud state. */
import {spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {openSync,closeSync,writeFileSync,readFileSync,mkdirSync,lstatSync,readdirSync,existsSync,fsyncSync,renameSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {windowsPreservationPins,validateWindowsPreservationResponse,WindowsPreservationError,type WindowsPreservationRequest,type WindowsPreservationVerification} from '../../packages/local-files/src/windows-preservation.mjs';
import {auditWindowsDevicePrivateStorageAsync,windowsUserDataFoldersAsync} from '../../packages/local-files/src/windows-private-storage.mjs';
import {windowsPowerShell51Context,windowsPowerShell51ModulePrelude} from '../../packages/local-files/src/windows-powershell.mjs';

const sha=(value:Buffer|string)=>createHash('sha256').update(value).digest('hex');
function assert(value:unknown,reason:string):asserts value{if(!value)throw Error(reason);}
const old='合成原稿\r\n',next='合成修订稿\r\n';
type Child={pid:number|null;closed:boolean;code:number|null;signal:NodeJS.Signals|null;kind:string};
const children:Child[]=[];
function launch(args:string[],kind:string){
 const selected:NodeJS.ProcessEnv={};for(const key of ['SYSTEMROOT','WINDIR','TEMP','TMP']){const found=Object.entries(process.env).find(([name])=>name.toUpperCase()===key);if(found)selected[key]=found[1];}
 const context=windowsPowerShell51Context(selected);
 context.env.PATH=dirname(context.binary)+';'+join(selected.SYSTEMROOT??selected.WINDIR!,'System32');
 const child=spawn(context.binary,['-NoLogo','-NoProfile','-NonInteractive',...args],{env:context.env,shell:false,windowsHide:true,stdio:['pipe','pipe','pipe']});
 const record:Child={pid:child.pid??null,closed:false,code:null,signal:null,kind};children.push(record);
 let failed=false,overflow=false,out='',err='';
 child.on('error',()=>{failed=true;});child.stdin.on('error',()=>{failed=true;});
 child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
 child.stdout.on('data',chunk=>{if(Buffer.byteLength(out)+Buffer.byteLength(chunk)>1024*1024){overflow=true;out='';}else if(!overflow)out+=chunk;});
 child.stderr.on('data',chunk=>{if(Buffer.byteLength(err)+Buffer.byteLength(chunk)>32768){overflow=true;err='';}else if(!overflow)err+=chunk;});
 const closed=new Promise<Child>(resolve=>child.once('close',(code,signal)=>{Object.assign(record,{closed:true,code,signal});resolve(record);}));
 return {child,closed,record,output:()=>({failed,overflow,out,err})};
}
function tree(path:string):unknown{
 return readdirSync(path,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name)).map(item=>{
  const file=join(path,item.name),st=lstatSync(file,{bigint:true});assert(!st.isSymbolicLink(),'synthetic-tree-link');
  return item.isDirectory()?{name:item.name,directory:tree(file)}:{name:item.name,dev:String(st.dev),ino:String(st.ino),bytes:String(st.size),sha256:sha(readFileSync(file))};
 });
}
async function main(){
 assert(process.platform==='win32'&&process.arch==='x64'&&process.versions.node==='24.16.0','fixed-windows-node-required');
 const medium=dirname(fileURLToPath(import.meta.url)),manifest=JSON.parse(readFileSync(join(medium,'manifest.json'),'utf8'));
 assert(manifest.format==='tongzhou-windows-preservation-state-probe'&&/^tz-c61-state-20261019-\d{2}$/.test(manifest.batch),'fixed-state-manifest-required');
 for(const pin of Object.values(windowsPreservationPins)){const bytes=readFileSync(join(medium,pin.name));assert(bytes.length===pin.bytes&&sha(bytes)===pin.sha256,'fixed-component-changed');}
 const folders=await windowsUserDataFoldersAsync(),root=join(folders.local,manifest.batch);
 assert(!existsSync(root),'batch-already-exists-no-replay');await auditWindowsDevicePrivateStorageAsync(root,'ensure-directory');
 const fd=openSync(join(root,'probe.lock'),'wx');writeFileSync(fd,JSON.stringify({pid:process.pid,batch:manifest.batch}));fsyncSync(fd);
 const cases:Array<{name:string;state:'passed'}>=[];let phase='setup';
 const progress=(next:string)=>{phase=next;writeFileSync(join(root,'progress.safe.json'),JSON.stringify({phase,batch:manifest.batch,modelCalls:0}));console.log(JSON.stringify({phase,modelCalls:0}));};
 const call=async(request:WindowsPreservationRequest,expectedRejection?:string)=>{
  const run=launch(['-File',join(medium,'file-preservation.ps1')],request.action);
  run.child.stdin.end(JSON.stringify(request));const closed=await run.closed;const result=run.output();
  assert(!result.failed&&!result.overflow&&closed.signal===null,'native-process-unverified');
  const raw=JSON.parse(result.out.replace(/^\uFEFF/,''));
  if(expectedRejection){
   assert(closed.code===1&&raw.state==='rejected'&&raw.code===expectedRejection&&raw.originalMutationAttempted===false,'expected-native-rejection-missing');
   let refused=false;try{validateWindowsPreservationResponse(raw,request);}catch(error){refused=error instanceof WindowsPreservationError;}
   assert(refused,'rejected-state-accepted');return raw;
  }
  assert(closed.code===0&&result.err.trim()==='','native-call-failed');
  return validateWindowsPreservationResponse(raw,request);
 };
 const fixture=(name:string)=>{
  const path=join(root,name);mkdirSync(path);const st=lstatSync(path,{bigint:true});
  return {schemaVersion:1 as const,parentPath:path,expectedParent:{dev:String(st.dev),ino:String(st.ino)},basename:"合成 '中文 稿.txt"};
 };
 const verify=async(base:ReturnType<typeof fixture>,id:string)=>{
  const before=JSON.stringify(tree(base.parentPath)),result=await call({...base,action:'verify',operationId:id});
  assert(result.format==='tongzhou-windows-preservation-verification','verification-format-missing');
  assert(before===JSON.stringify(tree(base.parentPath)),'read-only-verification-mutated-files');
  return result as WindowsPreservationVerification;
 };
 const preserve=async(base:ReturnType<typeof fixture>,id:string)=>{
  const snapshot=await call({...base,action:'snapshot'});assert(snapshot.format==='tongzhou-windows-preservation-snapshot'&&snapshot.source?.sha256===sha(old),'source-snapshot-missing');
  const applied=await call({...base,action:'preserve',operationId:id,expectedSha256:sha(old),expectedAclSha256:snapshot.source.aclSha256,desiredAclPolicy:'preserve-source',draft:{base64:Buffer.from(next).toString('base64'),sha256:sha(next),bytes:Buffer.byteLength(next)}});
  assert(applied.format==='tongzhou-windows-preserved-file'&&applied.state==='applied','synthetic-preserve-failed');
  return snapshot.source;
 };
 try{
  progress('absent-does-not-create-operation');const a=fixture('普通 中文 空格'),id=randomUUID(),path=join(a.parentPath,a.basename);
  assert((await verify(a,id)).state==='absent'&&readdirSync(a.parentPath).length===0,'absent-operation-not-read-only');
  cases.push({name:'absent-operation-read-only',state:'passed'});
  writeFileSync(path,old);await preserve(a,id);progress('complete-and-legacy-inspection');
  const first=await verify(a,id);assert(first.terminal&&first.state==='applied'&&!first.capturedChanged&&!first.targetChanged,'complete-graph-not-verified');
  const observed=await call({...a,action:'inspect',operationId:id});assert(observed.format==='tongzhou-windows-preservation-inspection'&&observed.terminal===false,'legacy-inspection-promoted');
  const again=await verify(a,id);assert(JSON.stringify(first.phaseHashes)===JSON.stringify(again.phaseHashes),'repeated-verification-changed-checkpoints');
  cases.push({name:'complete-inactive-graph-and-legacy-observation',state:'passed'});
  progress('identical-text-replacement');const replacement=join(a.parentPath,'外部保存.tmp');writeFileSync(replacement,next);renameSync(replacement,path);
  const replaced=await verify(a,id);assert(replaced.terminal&&replaced.targetChanged&&replaced.reason==='target-changed'&&readFileSync(path,'utf8')===next,'replacement-identity-not-detected');
  cases.push({name:'same-text-new-file-identity-detected',state:'passed'});
  progress('late-original-save');writeFileSync(join(a.parentPath,'.tongzhou-preserve-'+id,'captured'),'合成迟到保存');
  const late=await verify(a,id);assert(!late.terminal&&late.capturedChanged&&late.state==='incomplete','late-original-save-promoted');
  cases.push({name:'changed-retained-original-stays-incomplete',state:'passed'});
  progress('verify-explicit-recovery');const b=fixture('恢复 中文 空格'),sourceId=randomUUID(),recoveryId=randomUUID(),bpath=join(b.parentPath,b.basename);writeFileSync(bpath,old);
  const source=await preserve(b,sourceId);
  const restored=await call({...b,action:'recover',operationId:sourceId,recoveryOperationId:recoveryId,expectedBeforeSha256:sha(old),expectedBeforeAclSha256:source.aclSha256,expectedAfterSha256:sha(next)});
  assert(restored.format==='tongzhou-windows-recovered-file'&&restored.state==='recovered'&&readFileSync(bpath,'utf8')===old,'explicit-recovery-failed');
  const retired=await verify(b,sourceId),child=await verify(b,recoveryId);
  assert(retired.retired&&!retired.terminal&&retired.contextRole==='source'&&child.terminal&&child.state==='applied'&&child.contextRole==='recovery'&&retired.contextSha256===child.contextSha256,'recovery-binding-not-verified');
  cases.push({name:'sealed-original-and-complete-recovery-bound',state:'passed'});
  progress('reject-unpaired-recovery-context');const originPath=join(b.parentPath,'.tongzhou-preserve-'+recoveryId,'recovery.origin.json'),origin=JSON.parse(readFileSync(originPath,'utf8'));origin.expectedAfterSha256=sha('synthetic-tamper');writeFileSync(originPath,JSON.stringify(origin));
  const beforeTamperCheck=JSON.stringify(tree(b.parentPath));await call({...b,action:'verify',operationId:sourceId},'verification-recovery-binding-mismatch');assert(beforeTamperCheck===JSON.stringify(tree(b.parentPath))&&readFileSync(bpath,'utf8')===old,'rejected-verification-mutated-files');
  cases.push({name:'unpaired-recovery-context-rejected-read-only',state:'passed'});
  progress('verify-pre-lock-recovery');const c=fixture('预锁恢复 中文'),cpath=join(c.parentPath,c.basename),unstarted=randomUUID(),repair=randomUUID();writeFileSync(cpath,old);
  const cs=await call({...c,action:'snapshot'});assert(cs.format==='tongzhou-windows-preservation-snapshot'&&cs.source,'pre-lock-snapshot-missing');
  await call({...c,action:'recover',operationId:unstarted,recoveryOperationId:repair,expectedBeforeSha256:sha(old),expectedBeforeAclSha256:cs.source.aclSha256,expectedAfterSha256:sha(next)});
  const sealed=await verify(c,unstarted),finished=await verify(c,repair);assert(sealed.retired&&!sealed.terminal&&Object.keys(sealed.phases).length===0&&finished.terminal&&finished.contextRole==='recovery','pre-lock-recovery-not-bound');
  cases.push({name:'pre-lock-original-remains-sealed-after-recovery',state:'passed'});
  progress('verify-restored-absence');const absent=fixture('恢复空白 中文'),absentPath=join(absent.parentPath,absent.basename),createdId=randomUUID(),removedId=randomUUID();
  await call({...absent,action:'preserve',operationId:createdId,expectedSha256:null,expectedAclSha256:null,desiredAclPolicy:'private-current-user',draft:{base64:Buffer.from(next).toString('base64'),sha256:sha(next),bytes:Buffer.byteLength(next)}});
  await call({...absent,action:'recover',operationId:createdId,recoveryOperationId:removedId,expectedBeforeSha256:null,expectedBeforeAclSha256:null,expectedAfterSha256:sha(next)});
  const absentSource=await verify(absent,createdId),absentChild=await verify(absent,removedId);
  assert(absentSource.retired&&!absentSource.terminal&&absentChild.terminal&&absentChild.receipt?.code==='deleted'&&absentChild.contextRole==='recovery'&&!existsSync(absentPath),'restored-absence-not-verified');
  cases.push({name:'originally-absent-file-recovery-bound',state:'passed'});
  progress('actual-live-activity-lock');const d=fixture('活动记录 中文'),liveId=randomUUID(),bucket=join(d.parentPath,'.tongzhou-preserve-'+liveId);mkdirSync(bucket);const lockPath=join(bucket,'active.lock');writeFileSync(lockPath,liveId);
  const quote="'"+lockPath.replaceAll("'","''")+"'";
  const program=windowsPowerShell51ModulePrelude+"\n$ErrorActionPreference='Stop';$held=[IO.File]::Open("+quote+",[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::None);try{[Console]::Out.WriteLine('TZ_STATE_LOCK_HELD');[void][Console]::In.ReadLine()}finally{$held.Dispose()}";
  const liveBefore=JSON.stringify(tree(d.parentPath));
  const holder=launch(['-Command',program],'synthetic-exclusive-read-lock');
  const ready=new Promise<void>((resolve,reject)=>{
   let text='';holder.child.stdout.on('data',part=>{text+=part;if(text.includes('TZ_STATE_LOCK_HELD'))resolve();});
   void holder.closed.then(()=>reject(Error('exclusive-lock-not-confirmed')));
  });
  try{await ready;const live=await call({...d,action:'verify',operationId:liveId});assert(live.format==='tongzhou-windows-preservation-verification'&&live.active&&!live.terminal&&live.state==='active','live-operation-promoted');}
  finally{holder.child.stdin.end();const closed=await holder.closed;assert(closed.code===0&&closed.signal===null&&!holder.output().failed,'lock-holder-close-unverified');}
  assert(liveBefore===JSON.stringify(tree(d.parentPath)),'live-verification-mutated-files');
  const incomplete=await verify(d,liveId);assert(!incomplete.active&&!incomplete.terminal&&incomplete.state==='incomplete'&&incomplete.reason==='no-terminal-checkpoint','released-incomplete-operation-promoted');
  cases.push({name:'actual-live-lock-and-incomplete-release-not-terminal',state:'passed'});
  assert(children.every(c=>c.closed&&c.code!==null&&c.signal===null),'child-process-not-closed');
  const result={state:'passed',batch:manifest.batch,sourceCommit:manifest.sourceCommit,node:process.version,cases,children,modelCalls:0,automaticRetries:0,signalsSent:0,publicWindowsWritebackEnabled:false,actualVendorAgentTask:false};
  writeFileSync(join(root,'result.safe.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result));
 }catch(error){
  const result={state:'failed',batch:manifest.batch,phase,reason:error instanceof Error&&/^[a-z0-9-]+$/.test(error.message)?error.message:'state-probe-result-unverified',cases,children,modelCalls:0,automaticRetries:0,signalsSent:0,publicWindowsWritebackEnabled:false};
  writeFileSync(join(root,'result.safe.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result));process.exitCode=1;
 }finally{closeSync(fd);}
}
main().catch(()=>{console.error(JSON.stringify({state:'blocked',reason:'state-probe-preflight-unverified',modelCalls:0,publicWindowsWritebackEnabled:false}));process.exitCode=1;});
