/** Fixed local classic-maintenance commands. No command/helper path dispatch,
 * automatic service stop, retry, or raw exception/record output. */
import {isAbsolute,join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {inspectStableServicePredecessor,inspectStableServiceSource} from '../resolve-stable-service.mjs';

type Command='preview'|'status'|'upgrade'|'recover';
type Frame=Record<string,unknown>;
export interface ClassicUpgradeCliResult {exitCode:0|1|2;frame:Frame;}
const digest=/^[a-f0-9]{64}$/,commit=/^[a-f0-9]{40}$/;
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const source=/^\.local\/stable-services\/[A-Za-z0-9][A-Za-z0-9._-]{0,100}\/source$/;
const options={
  preview:['--root','--source','--source-ref'],
  status:['--root','--operation-id'],
  upgrade:['--root','--source','--source-ref','--expected-selector-hash','--expected-source-hash','--confirm-upgrade'],
  recover:['--root','--operation-id','--expected-journal-hash','--expected-lease-hash','--expected-selector-hash','--confirm-recovery'],
} as const;
class ArgumentsError extends Error {}
const invalid=():never=>{throw new ArgumentsError();};
function parse(argv:readonly string[]){
  if(!Array.isArray(argv)||!argv.length||argv.length>32||argv.some(value=>typeof value!=='string'||!value||value.length>4096||/[\x00-\x1f\x7f]/.test(value)))invalid();
  const command=argv[0] as Command;if(!Object.hasOwn(options,command))invalid();
  const allowed:readonly string[]=options[command],values=new Map<string,string>();
  for(let at=1;at<argv.length;at++){
    const key=argv[at]!;if(!allowed.includes(key)||values.has(key))invalid();
    if(key==='--confirm-upgrade'||key==='--confirm-recovery')values.set(key,'true');
    else{const value=argv[++at];if(!value||value.startsWith('--'))invalid();values.set(key,value);}
  }
  if(allowed.some(key=>!values.has(key)))invalid();
  const get=(key:string)=>values.get(key)!;
  const projectRoot=get('--root');if(!isAbsolute(projectRoot)||resolve(projectRoot)!==projectRoot)invalid();
  for(const key of allowed){const value=get(key);
    if(key.endsWith('-hash')&&!digest.test(value))invalid();
    if(key==='--source'&&!source.test(value))invalid();
    if(key==='--source-ref'&&!commit.test(value))invalid();
    if(key==='--operation-id'&&!uuid.test(value))invalid();
  }
  return Object.freeze({command,projectRoot,sourceDirectory:get('--source'),sourceRef:get('--source-ref'),
    operationId:get('--operation-id'),expectedSelectorHash:get('--expected-selector-hash'),
    expectedSourceHash:get('--expected-source-hash'),expectedJournalHash:get('--expected-journal-hash'),expectedLeaseHash:get('--expected-lease-hash')});
}
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const error=(command:Command|undefined,code:string,message:string):ClassicUpgradeCliResult=>({exitCode:1,frame:{state:'error',...(command?{command}:{}),code,message}});

/** Returns one safe frame; the module import itself never runs a command. */
export async function runClassicUpgradeCli(argv:readonly string[]):Promise<ClassicUpgradeCliResult>{
  let command:Command|undefined,projectRoot:string|undefined;
  let failureClass:typeof import('./classic-upgrade.js').ClassicUpgradeError|undefined;
  try{
    const request=parse(argv);command=request.command;projectRoot=request.projectRoot;
    if(process.platform!=='darwin')return error(command,'TZ_CLASSIC_PLATFORM','经典本机更新入口仅支持 Mac；未修改原资料或作业。');
    if(command==='preview'){
      const prior=await inspectStableServicePredecessor(request.projectRoot),candidate=await inspectStableServiceSource(request.projectRoot,request.sourceDirectory);
      return {exitCode:0,frame:{state:'preview',command,launchAuthorized:false,executionReady:false,
        projectRoot:request.projectRoot,sourceDirectory:request.sourceDirectory,sourceRef:request.sourceRef,
        expectedSelectorHash:prior.selectorHash,expectedSourceHash:candidate.sourceHash,expectedDependencyHash:hash(candidate.dependencies),
        prior:{sourceDirectory:prior.sourceDirectory,dataDirectory:prior.dataDirectory,sourceRef:prior.sourceRef,sourceHash:prior.sourceHash},
        message:'只读预览完成；尚未停服、备份或切换。执行升级仍须准确摘要、明确确认及正式停稳核对。'}};
    }
    if(command==='status'){
      const core=await import('./classic-upgrade.js');failureClass=core.ClassicUpgradeError;
      const status=await core.inspectClassicUpgrade(request.projectRoot,request.operationId);
      return {exitCode:0,frame:{state:'status',command,phase:status.state,operationId:status.operationId,
        journalHash:status.journalHash,currentSelectorHash:status.currentSelectorHash,
        currentLeaseHash:status.currentLeaseHash,leaseState:status.leaseState,leaseBelongsToOperation:status.leaseBelongsToOperation,
        manifestHash:status.record.manifestHash,rescueProofHash:status.record.rescueProofHash,
        candidateProofHash:status.record.candidateProofHash,publishedSelectorHash:status.record.publishedSelectorHash,
        launchAuthorized:false,message:'仅查看已有作业；阶段记录不表示可以启动，也不会恢复租约、重放任务或重新迁移。'}};
    }
    const core=await import('./classic-upgrade.js');failureClass=core.ClassicUpgradeError;
    if(command==='recover'){
      const result=await core.recoverClassicUpgrade({projectRoot:request.projectRoot,operationId:request.operationId,
        expectedJournalHash:request.expectedJournalHash,expectedLeaseHash:request.expectedLeaseHash,expectedSelectorHash:request.expectedSelectorHash});
      if(!['published','recovered','rescued','cancelled'].includes(result.state))throw Error();
      return {exitCode:result.state==='published'?0:2,frame:{state:result.state,command,operationId:result.operationId,journalPath:result.journalPath,
        launchAuthorized:false,message:result.state==='published'?'已核对先前发布的新版结果；没有重复发布、迁移候选或启动程序。':
          result.state==='cancelled'?'原作业已取消；没有升级、启动程序或重放任务。':
          '原版本救援副本已核对；未升级，没有重新迁移候选、启动程序或重放任务。'}};
    }
    const result=await core.upgradeClassicService({projectRoot:request.projectRoot,sourceDirectory:request.sourceDirectory,sourceRef:request.sourceRef,
      expectedSelectorHash:request.expectedSelectorHash,expectedSourceHash:request.expectedSourceHash});
    if(result.state==='rescued')return {exitCode:2,frame:{state:'rescued',command,operationId:result.operationId,journalPath:result.journalPath,
      launchAuthorized:false,message:'升级未完成，已选择原版本救援副本；没有启动程序或重放任务。'}};
    if(result.state!=='published')throw Error();
    return {exitCode:0,frame:{state:'published',command,operationId:result.operationId,journalPath:result.journalPath,
      sourceDirectory:request.sourceDirectory,sourceRef:request.sourceRef,sourceHash:request.expectedSourceHash,
      launchAuthorized:false,message:'新版选择已发布；原资料、备份和救援副本保留，没有启动程序或调用 Agent。'}};
  }catch(cause){
    if(cause instanceof ArgumentsError)return error(command,'TZ_CLASSIC_ARGUMENTS','参数未通过检查；请使用固定命令，并提供准确摘要和所需的明确确认参数。');
    const result=error(command,'TZ_CLASSIC_UNVERIFIED','本机经典工作台操作未完成；请保留原资料与作业，只读查看状态，不重复执行。');
    if(failureClass&&cause instanceof failureClass&&projectRoot&&cause.operationId&&uuid.test(cause.operationId)&&
      cause.journalPath===join(projectRoot,'.local/classic-upgrades',cause.operationId,'intent.json')){
      result.frame.operationId=cause.operationId;result.frame.journalPath=cause.journalPath;
    }
    return result;
  }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  const result=await runClassicUpgradeCli(process.argv.slice(2));
  process.stdout.write(JSON.stringify(result.frame)+'\n');process.exitCode=result.exitCode;
}
