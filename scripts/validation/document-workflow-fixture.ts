import {randomBytes,randomUUID,createHash} from 'node:crypto';
import {mkdir,realpath,readFile,writeFile} from 'node:fs/promises';
import {dirname,isAbsolute,join,relative,resolve,sep} from 'node:path';
import {Engine,startSchema} from '../../apps/server/src/engine.js';
import {Auth} from '../../apps/server/src/auth.js';
import {Collab} from '../../apps/server/src/collab.js';
import {readExportPackage} from '../../apps/server/src/export-download.js';
import type {AgentConnection,Run,CodeVersion} from '../../packages/contracts/src/index.js';
import {cliArgs,isMain,sha256} from './cross-device-http.js';

/** Offline deterministic adapter over production requests, tools and versions.
 * Never a native Agent or model acceptance, and never opens existing data. */
export async function runSyntheticDocumentWorkflow(directory:string){
 const root=resolve(directory),official=resolve('.local'),within=relative(official,root);
 if(!within||(within!=='..'&&!within.startsWith('..'+sep)&&!isAbsolute(within)))throw Error('synthetic-workflow-independent-directory');
 if(await realpath(dirname(root))!==dirname(root))throw Error('synthetic-workflow-ordinary-parent');
 await mkdir(root,{mode:0o700});
 let starts=0,reviewWriteRefused=false,documentTestRefused=false;
 let engine=new Engine(root,()=>({start:async ctx=>{
  starts++;ctx.event('activity','【模拟文稿流程】固定测试适配器，未调用模型。');
  if(ctx.role==='review'){
   const read=await ctx.tool({action:'read',path:'document.md'});
   if(!read.content.includes('第二版修订'))throw Error('synthetic-review-version');
   try{await ctx.tool({action:'write',path:'document.md',content:'不应写入'});}catch{reviewWriteRefused=true;}
   return {output:'【模拟审阅】已读取准确第二版；本报告仅验证流程，未调用真实 Agent。',stopped:false};
  }
  if(ctx.role==='revise'){
   const prior=await ctx.tool({action:'read',path:'document.md'});
   if(!prior.content.includes('第一版'))throw Error('synthetic-revision-parent');
  }
  try{await ctx.tool({action:'test'});}catch{documentTestRefused=true;}
  await ctx.tool({action:'write',path:'document.md',content:ctx.role==='develop'
   ?'# 合成第一版\n\n固定测试文稿，未调用模型。\n'
   :'# 合成第二版修订\n\n基于第一版修订，保留生成、父版本和模拟标识。\n'});
  return {output:'【模拟文稿】固定测试适配器保存成果，未调用模型。',stopped:false};
 },cancel:async()=>{},close(){}}),true,'local','darwin','arm64');
 // hostPlatform is deliberately synthetic so this fixture can run on Windows
 // without implying that Windows has a native Codex/Hermes installation.
 try{
  const auth=new Auth(engine.store),password=randomBytes(20).toString('hex');
  const owner=auth.bootstrap(auth.prepareBootstrap()!,'合成文稿负责人',password),collab=new Collab(engine,auth);
  const project=collab.createProject(owner.user.id,{name:'合成生成修订交付流程'});
  const member=collab.acceptInvite(collab.createInvite(project.id,owner.user.id).token,undefined,'合成文稿成员',password);
  for(const connection of engine.store.all<AgentConnection>('agent_connection'))engine.store.put('agent_connection',{
   ...connection,ownerId:owner.user.id,projectIds:[project.id],name:'【模拟】'+connection.agent,
  });
  const task=engine.createTask({title:'合成文稿完整流程',goal:'生成、修订、固定审阅、采纳和导出',criteria:'版本和哈希一致',
   kind:'document',developer:'codex',reviewer:'hermes'},project.id,owner.user.id);
  const terminal=async(runId:string)=>{
   const deadline=Date.now()+10000;
   while(Date.now()<deadline){const run=engine.store.get<Run>('run',runId);
    if(['succeeded','failed','unknown','stopped'].includes(run.state)){if(run.state!=='succeeded')throw Error('synthetic-workflow-run-failed');return run;}
    await new Promise(yes=>setTimeout(yes,10));
   }throw Error('synthetic-workflow-timeout');
  };
  let ownerOnly=true,previewNoExecution=true,idempotentConfirmation=true;
  const step=async(role:'develop'|'revise'|'review',versionId?:string)=>{
   const before=starts,data=startSchema.parse({requestId:randomUUID(),role,...(versionId?{versionId}:{})});
   engine.preview(task.id,data);
   const request=collab.createRequest(task.id,member.user.id,data);
   previewNoExecution&&=starts===before&&request.state==='pending';
   let refused=false;try{collab.confirmRequest(request.id,member.user.id);}catch{refused=true;}ownerOnly&&=refused;
   const run=collab.confirmRequest(request.id,owner.user.id);
   idempotentConfirmation&&=collab.confirmRequest(request.id,owner.user.id).id===run.id;
   return await terminal(run.id);
  };
  const firstRun=await step('develop'),first=engine.store.get<CodeVersion>('version',firstRun.outputVersionId!);
  const revisedRun=await step('revise',first.id),revised=engine.store.get<CodeVersion>('version',revisedRun.outputVersionId!);
  const reviewRun=await step('review',revised.id),detail=engine.detail(task.id);
  const reviewed=detail.reviews.some(review=>review.runId===reviewRun.id&&review.versionId===revised.id);
  engine.adopt(task.id,revised.id,owner.user.id,null);
  const exported=await engine.export(task.id),bytes=await readExportPackage(engine,collab,exported.exportId,owner.user.id);
  const contentHash=createHash('sha256').update(await readFile(join(exported.path,'document.md'))).digest('hex');
  const report={format:'tongzhou-synthetic-document-workflow',synthetic:true,actualPlatform:process.platform,modelCalls:0,
   simulatedStarts:starts,runRecords:detail.runs.length,documentTests:'not_run',nativeAgentAcceptance:false,
   versions:[first,revised].map(version=>({id:version.id,parentId:version.parentId??null,hash:version.hash,fileHash:version.files[0].hash})),
   review:{runId:reviewRun.id,versionId:reviewRun.inputVersionId,simulated:reviewRun.simulated===true},
   export:{id:exported.exportId,versionId:revised.id,archiveHash:sha256(bytes),documentHash:contentHash},
   checks:{previewNoExecution,ownerOnly,idempotentConfirmation,exactRevisionParent:revised.parentId===first.id,exactReviewVersion:reviewed,
    reviewWriteRefused,documentTestRefused,documentTestNotRun:detail.versions.every(version=>version.test.status==='not_run'),
    allRunsSimulated:detail.runs.every(run=>run.simulated===true),adoptedLatest:engine.detail(task.id).task.adoptedVersionId===revised.id,
    exportFileMatches:contentHash===revised.files[0].hash,exportAfterReopenMatches:false}};
  await engine.shutdown();
  engine=new Engine(root,()=>{throw Error('synthetic-reopen-must-not-execute');},true);
  const restoredAuth=new Auth(engine.store),restoredCollab=new Collab(engine,restoredAuth);
  const reopened=await readExportPackage(engine,restoredCollab,exported.exportId,owner.user.id);
  report.checks.exportAfterReopenMatches=sha256(reopened)===report.export.archiveHash&&
   engine.detail(task.id).task.adoptedVersionId===revised.id&&engine.detail(task.id).runs.length===3;
  if(!Object.values(report.checks).every(Boolean)||starts!==3)throw Error('synthetic-workflow-check-failed: '+Object.entries(report.checks).filter(([,passed])=>!passed).map(([name])=>name).join(','));
  await writeFile(join(root,'safe-workflow-report.json'),JSON.stringify(report,null,2)+'\n',{flag:'wx',mode:0o600});
  return report;
 }finally{await engine.shutdown();}
}
if(isMain(import.meta.url)){
 try{const args=cliArgs();if(args.size!==1||!args.get('--directory'))throw Error('synthetic-workflow-args');
  process.stdout.write(JSON.stringify(await runSyntheticDocumentWorkflow(args.get('--directory')!))+'\n');
 }catch{process.stderr.write('synthetic-document-workflow-failed\n');process.exitCode=1;}
}
