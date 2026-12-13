import {constants,openSync,closeSync,fstatSync,lstatSync,readFileSync,writeFileSync,fsyncSync,renameSync,unlinkSync,mkdirSync,readdirSync,existsSync} from 'node:fs';
import {join,relative,dirname,parse} from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {z} from 'zod';
import {createTwoFilesPatch} from 'diff';
import {PreservedFileError} from '../../../packages/local-files/src/preserve-file.mjs';
import {localWorkspaceBindingSchema,localWorkspaceCopySchema,localWorkspaceProposalSchema,localWorkspaceFileSchema,localWorkspaceToolSchema,localWorkspaceAdoptionSchema,localWorkspaceRevisionSchema,type LocalWorkspaceRevision,type LocalWorkspaceAdoption,type LocalWorkspaceBinding,type LocalWorkspaceCopy,type LocalWorkspaceProposal,type LocalWorkspaceManifestEntry} from '../../../packages/contracts/src/local-workspace.js';
import {ensureDevicePrivateDirectory,assertDevicePrivateDirectory,assertDevicePrivateFile} from './device-private-storage.js';
import {workspaceHash,workspacePath,auditDirectory,assertLocalWorkspaceOwner,assertDirectoryIdentity,contained,safeWorkspaceFile,readWorkspaceText,atomicWorkspaceText,preserveWorkspaceText,inspectWorkspacePreservation,recoverWorkspacePreservation,workspaceRecoveryDirectory,UncertainWorkspacePreservation,safeWorkspaceText,syncDirectory} from './local-workspace-paths.js';

const identitySchema=z.object({ownerId:z.string().min(1).max(100),deviceId:z.guid()}).strict();
const bindingRecordSchema=z.object({version:z.literal(1),binding:localWorkspaceBindingSchema,originalDirectory:z.string(),originalIdentity:z.string(),copyRoot:z.string(),copyRootIdentity:z.string()}).strict();
const contentEntrySchema=z.object({path:z.string(),content:z.string().nullable(),mode:z.number().int()}).strict();
const executionSchema=z.object({runId:z.guid(),taskId:z.guid(),documentPath:z.string()}).strict();
const copyRecordSchema=z.object({version:z.literal(1),copy:localWorkspaceCopySchema,directory:z.string(),directoryIdentity:z.string().optional(),worktreeDirectory:z.string().optional(),base:z.array(contentEntrySchema),execution:executionSchema.optional(),revision:localWorkspaceRevisionSchema.optional(),discarded:z.object({at:z.string().datetime(),runState:z.enum(['succeeded','failed','stopped']).optional()}).strict().optional(),adoption:localWorkspaceAdoptionSchema.optional(),proposal:localWorkspaceProposalSchema.optional(),receipt:z.object({copyId:z.guid(),proposalHash:z.string(),state:z.literal('applied')}).strict().optional()}).strict();
const intentFields={copyId:z.guid(),proposalHash:z.string(),before:z.array(contentEntrySchema),changes:localWorkspaceProposalSchema.shape.changes,phase:z.enum(['prepared','applying','applied','rolled_back','recovery_required'])};
const preservationOperationSchema=z.object({path:z.string(),applyId:z.guid(),parentIdentity:z.string().optional(),rollbackIds:z.array(z.guid())}).strict();
const recoveryAttemptSchema=z.object({id:z.guid(),sourceId:z.guid(),path:z.string(),beforeHash:z.string().regex(/^[a-f0-9]{64}$/).nullable(),afterHash:z.string().regex(/^[a-f0-9]{64}$/).nullable(),mode:z.number().int().min(0).max(0o777),stage:z.enum(['prepared','complete','unknown']),contextSha256:z.string().regex(/^[a-f0-9]{64}$/).optional()}).strict();
// Old intents remain readable. New writes record every preservation operation
// before it starts; an interrupted helper is inspected, never replayed.
const intentSchema=z.discriminatedUnion('version',[
 z.object({version:z.literal(1),...intentFields}).strict(),
 z.object({version:z.literal(2),...intentFields,operations:z.array(preservationOperationSchema)}).strict(),
 z.object({version:z.literal(3),...intentFields,operations:z.array(preservationOperationSchema),begunOperationIds:z.array(z.guid()),recoveries:z.array(recoveryAttemptSchema)}).strict()
]);
type BindingRecord=z.infer<typeof bindingRecordSchema>;
type CopyRecord=z.infer<typeof copyRecordSchema>;
type Intent=z.infer<typeof intentSchema>;
const terminal=new Set<LocalWorkspaceCopy['state']>(['applied','rolled_back']);

/** Test/fault-injection signal models process loss: leave the durable intent for explicit recovery. */
export class InterruptedWorkspaceWriteback extends Error {}
export interface LocalWorkspaceOptions {
 /** Local trust boundary: construct from the authenticated local device identity. Never from a remote packet. */
 ownerId:string;deviceId:string;
 /** A fixed, local test implementation only. No command supplied by a cloud task. */
 test?:(directory:string)=>unknown;
 fault?:(point:'intent-persisted'|'file-binding'|'file-prepared'|'file-applied'|'rollback-prepared'|'receipt-persisted',path?:string)=>void;
}

/** Local filesystem service. Never mount these mutating methods on a cloud-facing HTTP route. */
export class LocalWorkspaceStore {
 private root:string;private identity:{ownerId:string;deviceId:string};
 static openExisting(privateDirectory:string,deviceId:string){
  const root=ensureDevicePrivateDirectory(privateDirectory),path=join(root,'identity.json');const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);let saved:{version:1;ownerId:string;deviceId:string};
  try{assertDevicePrivateFile(path,fstatSync(fd),4096);saved=z.object({version:z.literal(1),...identitySchema.shape}).strict().parse(JSON.parse(readFileSync(fd,'utf8')));}finally{closeSync(fd);}
  if(saved.deviceId!==deviceId)throw Error('工作副本私有登记属于另一设备');return new LocalWorkspaceStore(root,{ownerId:saved.ownerId,deviceId});
 }
 constructor(privateDirectory:string,private options:LocalWorkspaceOptions){
  this.identity=identitySchema.parse({ownerId:options.ownerId,deviceId:options.deviceId});
  this.root=ensureDevicePrivateDirectory(privateDirectory);auditDirectory(this.root);
  const path=join(this.root,'identity.json');
  if(!existsSync(path))this.writeNew(path,{version:1,...this.identity});
  const saved=z.object({version:z.literal(1),...identitySchema.shape}).strict().parse(this.read(path));
  if(saved.ownerId!==this.identity.ownerId||saved.deviceId!==this.identity.deviceId)throw Error('工作副本私有登记属于另一账号或设备');
 }
 private authorize(ownerId:string){if(ownerId!==this.identity.ownerId)throw Error('仅本机目录所有者可以操作工作副本');assertDevicePrivateDirectory(this.root);}
 private file(kind:'binding'|'copy'|'intent',id:string){z.guid().parse(id);return join(this.root,`${kind}-${id}.json`);}
 private read(path:string){const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);try{assertDevicePrivateFile(path,fstatSync(fd),4*1024*1024);return JSON.parse(readFileSync(fd,'utf8'));}finally{closeSync(fd);}}
 private writeNew(path:string,value:unknown){const fd=openSync(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);try{assertDevicePrivateFile(path,fstatSync(fd),4*1024*1024);writeFileSync(fd,JSON.stringify(value));fsyncSync(fd);}finally{closeSync(fd);}syncDirectory(this.root);}
 private save(path:string,value:unknown){
  if(existsSync(path)){const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);try{assertDevicePrivateFile(path,fstatSync(fd),4*1024*1024);}finally{closeSync(fd);}}
  const temporary=join(this.root,`pending-${randomUUID()}.json`);this.writeNew(temporary,value);renameSync(temporary,path);syncDirectory(this.root);
 }
 private binding(id:string){const record=bindingRecordSchema.parse(this.read(this.file('binding',id)));if(record.binding.bindingId!==id||record.binding.ownerId!==this.identity.ownerId||record.binding.deviceId!==this.identity.deviceId)throw Error('工作副本登记身份不一致');return record;}
 private copy(id:string){const record=copyRecordSchema.parse(this.read(this.file('copy',id)));if(record.copy.copyId!==id||record.copy.ownerId!==this.identity.ownerId||record.copy.deviceId!==this.identity.deviceId)throw Error('工作副本身份不一致');return record;}
 private saveCopy(record:CopyRecord){this.save(this.file('copy',record.copy.copyId),copyRecordSchema.parse(record));}
 private auditBinding(record:BindingRecord){assertDirectoryIdentity(record.originalDirectory,record.originalIdentity);assertDirectoryIdentity(record.copyRoot,record.copyRootIdentity);assertLocalWorkspaceOwner(record.originalDirectory);assertLocalWorkspaceOwner(record.copyRoot);}
 private auditCopy(record:CopyRecord){const binding=this.binding(record.copy.bindingId);if(JSON.stringify(binding.binding.files)!==JSON.stringify(record.copy.files))throw Error('工作副本本机白名单许可已变化');this.auditBinding(binding);if(!record.directoryIdentity)throw Error('工作副本尚未完成创建');assertDirectoryIdentity(record.directory,record.directoryIdentity);if(!contained(binding.copyRoot,record.directory))throw Error('工作副本已越过本机登记目录');return binding;}
 private withLock<T>(bindingId:string,operation:()=>T,recover=false):T{
  const digest=workspaceHash(this.binding(z.guid().parse(bindingId)).originalIdentity);
  const lockId=`${digest.slice(0,8)}-${digest.slice(8,12)}-4${digest.slice(13,16)}-8${digest.slice(17,20)}-${digest.slice(20,32)}`;
  const path=join(this.root,`lock-${lockId}.json`);
  if(recover&&existsSync(path)){
   const prior=z.object({pid:z.number().int().positive()}).strict().parse(this.read(path));let alive=true;
   try{process.kill(prior.pid,0);}catch(e){if((e as NodeJS.ErrnoException).code==='ESRCH')alive=false;}
   if(alive)throw Error('工作副本仍有本机操作，不能恢复或重复执行');unlinkSync(path);syncDirectory(this.root);
  }
  try{this.writeNew(path,{pid:process.pid});}catch(e){if((e as NodeJS.ErrnoException).code==='EEXIST')throw Error('工作副本已有非终态操作，不能重复执行');throw e;}
  try{return operation();}finally{unlinkSync(path);syncDirectory(this.root);}
 }
 list(ownerId=this.identity.ownerId){this.authorize(ownerId);return readdirSync(this.root).filter(name=>/^binding-[a-f0-9-]+\.json$/.test(name)).map(name=>this.binding(name.slice(8,-5)).binding);}
 listCopies(ownerId=this.identity.ownerId){this.authorize(ownerId);return readdirSync(this.root).filter(name=>/^copy-[a-f0-9-]+\.json$/.test(name)).map(name=>this.copy(name.slice(5,-5)).copy);}
 /** Selected text is read locally; caller must obtain explicit upload confirmation before sending. */
 registrationSnapshot(bindingId:string,ownerId=this.identity.ownerId){
  this.authorize(ownerId);const record=this.binding(bindingId);this.auditBinding(record);let bytes=0;
  const snapshot=record.binding.files.map(file=>{const content=readWorkspaceText(record.originalDirectory,file.path);if(content===null)throw Error('工作副本上传要求白名单文件已存在；不会用空文稿代替缺失原件');bytes+=Buffer.byteLength(content);return {path:file.path,content,hash:workspaceHash(content)};});
  if(bytes>262144)throw Error('工作副本选定正文总量超过256KiB');
  const manifest=record.binding.files.map(file=>{const entry=snapshot.find(entry=>entry.path===file.path)!;return {...file,hash:entry.hash,bytes:Buffer.byteLength(entry.content)};});
  return {binding:record.binding,snapshot,baseManifestHash:workspaceHash(JSON.stringify(manifest))};
 }
 setRun(copyId:string,raw:{runId:string;taskId:string;documentPath:string},ownerId=this.identity.ownerId){
  this.authorize(ownerId);const record=this.copy(copyId);this.auditCopy(record);const execution=executionSchema.parse(raw);workspacePath(execution.documentPath);
  if(record.revision||record.copy.state!=='ready'||!record.copy.files.some(file=>file.path===execution.documentPath&&file.writable))throw Error('工作副本运行关联超出本机白名单或属于固定人工成果');
  if(record.execution&&JSON.stringify(record.execution)!==JSON.stringify(execution))throw Error('工作副本已绑定另一固定运行');record.execution=execution;this.saveCopy(record);return execution;
 }
 execution(copyId:string,ownerId=this.identity.ownerId){this.authorize(ownerId);return this.copy(copyId).execution;}
 revision(copyId:string,ownerId=this.identity.ownerId){this.authorize(ownerId);return this.copy(copyId).revision;}
 /** Local user-selected pull only: never choose an absolute directory from a
  * server packet, and never turn a human revision into a successful AI run. */
 receiveRevision(raw:unknown,ownerId=this.identity.ownerId){
  this.authorize(ownerId);const revision=localWorkspaceRevisionSchema.parse(raw);safeWorkspaceText(revision.content);
  if(revision.ownerId!==ownerId||revision.deviceId!==this.identity.deviceId||Buffer.byteLength(revision.content)>200000||
    workspaceHash(revision.content)!==revision.documentHash||workspaceHash(JSON.stringify([{path:'document.md',hash:revision.documentHash}]))!==revision.versionHash)
    throw Error('工作副本文稿身份或内容摘要不一致');
  const binding=this.binding(revision.bindingId),writable=binding.binding.files.filter(file=>file.writable);
  if(writable.length!==1||writable[0].path!==revision.documentPath||!/\.(md|txt)$/i.test(revision.documentPath))throw Error('工作副本文稿超出本机可写白名单');
  return this.createCopy(revision.bindingId,ownerId,revision);
 }
 publicBinding(bindingId:string,ownerId=this.identity.ownerId){this.authorize(ownerId);return this.binding(bindingId).binding;}
 publicCopy(copyId:string,ownerId=this.identity.ownerId){this.authorize(ownerId);return this.copy(copyId).copy;}
 /** Explicit local selection. Does not send anything to the cloud or read unselected files. */
 register(input:{originalDirectory:string;copyRoot:string;files:{path:string;writable:boolean}[]},ownerId=this.identity.ownerId):LocalWorkspaceBinding{
  this.authorize(ownerId);const original=auditDirectory(input.originalDirectory),destination=auditDirectory(input.copyRoot);assertLocalWorkspaceOwner(original.directory);assertLocalWorkspaceOwner(destination.directory);
  if(contained(original.directory,destination.directory)||contained(destination.directory,original.directory)||contained(original.directory,this.root)||contained(destination.directory,this.root)||contained(this.root,original.directory)||contained(this.root,destination.directory))throw Error('原目录、工作副本根及私有登记目录必须分开');
  for(const previous of this.list(ownerId)){const saved=this.binding(previous.bindingId);if(saved.originalDirectory===original.directory&&this.listCopies(ownerId).some(copy=>copy.bindingId===previous.bindingId&&!terminal.has(copy.state)))throw Error('该原目录已有本机登记和非终态副本，请先完成写回或恢复');}
  const files=z.array(localWorkspaceFileSchema).min(1).max(30).parse(input.files).sort((a,b)=>a.path.localeCompare(b.path));
  const folded=new Set<string>();let bytes=0;
  for(const file of files){workspacePath(file.path);if(folded.has(file.path.toLocaleLowerCase('en-US')))throw Error('工作副本白名单存在重复或大小写冲突');folded.add(file.path.toLocaleLowerCase('en-US'));const content=readWorkspaceText(original.directory,file.path);if(content===null&&!file.writable)throw Error('只读白名单文件不存在');bytes+=Buffer.byteLength(content??'');}
  if(bytes>262144)throw Error('工作副本选定文件总量超过256KiB');
  const binding=localWorkspaceBindingSchema.parse({protocolVersion:1,bindingId:randomUUID(),...this.identity,files});
  this.writeNew(this.file('binding',binding.bindingId),bindingRecordSchema.parse({version:1,binding,originalDirectory:original.directory,originalIdentity:original.identity,copyRoot:destination.directory,copyRootIdentity:destination.identity}));return binding;
 }
 private hasGitMetadata(directory:string){
  for(let cursor=directory;;cursor=dirname(cursor)){
   const marker=join(cursor,'.git');try{const st=lstatSync(marker);if(st.isSymbolicLink())throw Error('工作副本Git元数据不能经过符号链接');return true;}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
   if(cursor===parse(cursor).root)break;
  }return false;
 }
 private git(directory:string,args:string[],allowFailure=false){
  const env={...process.env};for(const key of Object.keys(env))if(key.startsWith('GIT_'))delete env[key];env.GIT_TERMINAL_PROMPT='0';
  const result=spawnSync('git',['-c',`core.hooksPath=${join(this.root,'disabled-hooks')}`,'-c','core.fsmonitor=false','-C',directory,...args],{env,encoding:'utf8',timeout:15000,maxBuffer:262144,windowsHide:true});
  if(result.error||result.status!==0){if(allowFailure)return null;throw Error('工作副本Git操作未完成；原目录未写回');}return result.stdout.replace(/\r?\n$/,'');
 }
 /** Permit the next human revision only when the current originals exactly
  * match a completed, durable application of this same registered branch.
  * Never infer a new base from mutable copy files or an in-flight intent. */
 private appliedRevisionBase(revision:LocalWorkspaceRevision,currentHash:string){
  for(const copy of this.listCopies()){
   const prior=this.copy(copy.copyId),source=prior.revision,proposal=prior.proposal,receipt=prior.receipt;
   if(!source||prior.copy.state!=='applied'||!proposal||!receipt||source.bindingId!==revision.bindingId||source.taskId!==revision.taskId||
      source.initialVersionId!==revision.initialVersionId||source.baseManifestHash!==revision.baseManifestHash)continue;
   const intent=intentSchema.parse(this.read(this.file('intent',copy.copyId)));
   const unsigned={copyId:copy.copyId,baseManifestHash:copy.baseManifestHash,changes:proposal.changes};
   if(intent.phase!=='applied'||intent.copyId!==copy.copyId||intent.proposalHash!==proposal.proposalHash||receipt.proposalHash!==proposal.proposalHash||
      workspaceHash(JSON.stringify(unsigned))!==proposal.proposalHash||JSON.stringify(intent.changes)!==JSON.stringify(proposal.changes)||
      proposal.changes.some(change=>change.path!==source.documentPath||change.content!==source.content||change.afterHash!==source.documentHash))
      throw Error('工作副本历史写回回执无法准确核实');
   const applied=copy.manifest.map(file=>{
    const change=proposal.changes.find(value=>value.path===file.path);
    return change?{...file,hash:change.afterHash,bytes:Buffer.byteLength(change.content??'')}:file;
   });
   if(workspaceHash(JSON.stringify(applied))===currentHash)return true;
  }
  return false;
 }
 createCopy(bindingId:string,ownerId=this.identity.ownerId,revision?:LocalWorkspaceRevision):LocalWorkspaceCopy{
  this.authorize(ownerId);return this.withLock(bindingId,()=>{
   const binding=this.binding(bindingId);this.auditBinding(binding);
   if(revision){
    revision=localWorkspaceRevisionSchema.parse(revision);
    if(revision.bindingId!==bindingId||revision.ownerId!==ownerId||revision.deviceId!==this.identity.deviceId)throw Error('工作副本文稿与本机登记不一致');
    for(const previous of this.listCopies(ownerId)){
     const saved=this.copy(previous.copyId);
     if(saved.revision?.bindingId===bindingId&&saved.revision.taskId===revision.taskId&&saved.revision.versionId===revision.versionId){
      if(JSON.stringify(saved.revision)!==JSON.stringify(revision))throw Error('同一固定文稿的内容或登记已变化');
      if(!saved.directoryIdentity&&['creating','recovery_required','rolled_back'].includes(saved.copy.state))return saved.copy;
      this.auditCopy(saved);return saved.copy; // A retry reports the original copy, including an interrupted/terminal state.
     }
    }
   }
   for(const name of readdirSync(this.root).filter(n=>/^copy-[a-f0-9-]+\.json$/.test(n))){const previous=this.copy(name.slice(5,-5));if(this.binding(previous.copy.bindingId).originalDirectory===binding.originalDirectory&&!terminal.has(previous.copy.state))throw Error('该目录已有非终态工作副本，先完成写回或恢复');}
   const base=binding.binding.files.map(file=>({path:file.path,content:readWorkspaceText(binding.originalDirectory,file.path),mode:existsSync(safeWorkspaceFile(binding.originalDirectory,file.path))?lstatSync(safeWorkspaceFile(binding.originalDirectory,file.path)).mode&0o777:0o600}));
   if(base.reduce((sum,e)=>sum+Buffer.byteLength(e.content??''),0)>262144)throw Error('工作副本选定文件总量超过256KiB');
   const manifest=base.map(entry=>({...binding.binding.files.find(f=>f.path===entry.path)!,hash:entry.content===null?null:workspaceHash(entry.content),bytes:Buffer.byteLength(entry.content??'')}));
   const manifestHash=workspaceHash(JSON.stringify(manifest));
   if(revision&&manifestHash!==revision.baseManifestHash&&!this.appliedRevisionBase(revision,manifestHash))throw Error('原件与共享时的基础版本或已确认写回不同，未取回覆盖；请先核对外部修改');
   const copyId=randomUUID(),worktreeDirectory=join(binding.copyRoot,`tongzhou-${copyId}`);
   const gitRoot=this.hasGitMetadata(binding.originalDirectory)?this.git(binding.originalDirectory,['rev-parse','--show-toplevel']):null;const prefix=gitRoot?relative(auditDirectory(gitRoot).directory,binding.originalDirectory):'';
   const record:CopyRecord={version:1,copy:{...binding.binding,copyId,kind:gitRoot?'git-worktree':'copy',baseManifestHash:workspaceHash(JSON.stringify(manifest)),manifest,state:'creating'},directory:join(worktreeDirectory,prefix),...(gitRoot?{worktreeDirectory}:{}),base,...(revision?{revision}:{})};this.writeNew(this.file('copy',copyId),record);
   try{
    if(existsSync(worktreeDirectory))throw Error('工作副本目标已存在，不会覆盖');ensureDevicePrivateDirectory(worktreeDirectory);
    if(gitRoot)this.git(binding.originalDirectory,['worktree','add','--detach','--no-checkout',worktreeDirectory,'HEAD']);
    if(prefix)mkdirSync(record.directory,{recursive:true,mode:0o700});
    for(const entry of base)if(entry.content!==null)atomicWorkspaceText(record.directory,entry.path,entry.content,entry.mode);
    this.auditBinding(binding);for(const entry of base)if(readWorkspaceText(binding.originalDirectory,entry.path)!==entry.content)throw Error('创建工作副本时原件已变化');
    record.directoryIdentity=auditDirectory(record.directory).identity;
    if(revision){
     safeWorkspaceText(revision.content);const selected=manifest.find(file=>file.path===revision!.documentPath);
     if(!selected?.writable||workspaceHash(revision.content)!==revision.documentHash||workspaceHash(JSON.stringify([{path:'document.md',hash:revision.documentHash}]))!==revision.versionHash||
       manifest.filter(file=>file.path!==selected.path).reduce((sum,file)=>sum+file.bytes,0)+Buffer.byteLength(revision.content)>262144)
       throw Error('工作副本固定人工文稿与白名单或总量不一致');
     atomicWorkspaceText(record.directory,revision.documentPath,revision.content,base.find(file=>file.path===revision!.documentPath)!.mode);
    }
    record.copy.state='ready';this.saveCopy(record);return record.copy;
   }catch(error){record.copy.state='recovery_required';this.saveCopy(record);throw error;}
  });
 }
 private currentManifest(record:CopyRecord):LocalWorkspaceManifestEntry[]{
  let bytes=0;return record.copy.files.map(file=>{const content=readWorkspaceText(record.directory,file.path),size=Buffer.byteLength(content??'');bytes+=size;if(bytes>262144)throw Error('工作副本总量超过256KiB');return {...file,hash:content===null?null:workspaceHash(content),bytes:size};});
 }
 /** Local-only lookup for runtime cwd. Do not serialize this return value to server events. */
 localDirectory(copyId:string,ownerId=this.identity.ownerId){this.authorize(ownerId);const record=this.copy(copyId);this.auditCopy(record);return record.directory;}
 tools(copyId:string,ownerId:string,fixed:{baseManifestHash:string;files:{path:string;writable:boolean}[]},documentOnly=true){
  this.authorize(ownerId);const initial=this.copy(copyId);this.auditCopy(initial);if(initial.revision||initial.copy.state!=='ready')throw Error('工作副本尚未准备好、已有非终态写回或属于固定人工成果');
  if(initial.copy.baseManifestHash!==fixed.baseManifestHash||JSON.stringify(initial.copy.files)!==JSON.stringify(fixed.files))throw Error('工作副本任务与本机白名单或基线不一致');
  const snapshot=JSON.stringify(initial.copy);
  return (raw:unknown):unknown=>{try{return this.withLock(initial.copy.bindingId,()=>{
   this.authorize(ownerId);const record=this.copy(copyId);this.auditCopy(record);
   if(record.copy.state!=='ready'||JSON.stringify(record.copy)!==snapshot)throw Error('工作副本许可或状态已变化');
   const args=localWorkspaceToolSchema.parse(raw);const file=record.copy.files.find(f=>f.path===args.path);
   if(args.action!=='list'&&args.action!=='test'&&(!file||(['write','delete'].includes(args.action)&&!file.writable)))throw Error('工作副本文件不在固定白名单或不可写');
   let result:unknown;
   if(args.action==='list')result={files:this.currentManifest(record)};
   else if(args.action==='test'){if(documentOnly||!this.options.test)throw Error('当前工作副本未许可本机测试');result=this.options.test(record.directory);if(result&&typeof (result as Promise<unknown>).then==='function')throw Error('本机测试接口须为同步受控实现');}
   else if(args.action==='read')result={path:args.path!,content:readWorkspaceText(record.directory,args.path!)};
   else {if(args.action==='write'&&args.content===undefined)throw Error('工作副本写入缺少正文');if(args.content!==undefined)safeWorkspaceText(args.content);
    const remaining=this.currentManifest(record).filter(e=>e.path!==args.path).reduce((sum,e)=>sum+e.bytes,0);if(remaining+Buffer.byteLength(args.content??'')>262144)throw Error('工作副本总量超过256KiB');
    atomicWorkspaceText(record.directory,args.path!,args.action==='delete'?null:args.content!);result={saved:true,path:args.path!};}
   this.auditCopy(record);if(JSON.stringify(this.copy(copyId).copy)!==snapshot)throw Error('工作副本许可或状态已变化');
   return {result,copyId,baseManifestHash:record.copy.baseManifestHash,manifest:this.currentManifest(record)};
  });}catch(error){if(error instanceof Error&&/^(工作副本|当前工作副本|本机目录|仅本机目录所有者)/.test(error.message))throw error;throw Error('工作副本本机文件检查未完成；未返回本机路径');}};
 }
 propose(copyId:string,ownerId=this.identity.ownerId):LocalWorkspaceProposal{
  this.authorize(ownerId);const initial=this.copy(copyId);return this.withLock(initial.copy.bindingId,()=>{
   const record=this.copy(copyId);this.auditCopy(record);if(existsSync(this.file('intent',copyId)))throw Error('工作副本存在写回意图，请先本机恢复');if(record.copy.state==='proposed'&&record.proposal)return record.proposal;if(record.copy.state!=='ready')throw Error('工作副本尚未准备好或已有非终态写回');
   this.currentManifest(record);const changes=record.base.flatMap(base=>{const content=readWorkspaceText(record.directory,base.path);if(content===base.content)return [];if(!record.copy.files.find(f=>f.path===base.path)?.writable)throw Error('工作副本只读文件被外部修改');return [{path:base.path,beforeHash:base.content===null?null:workspaceHash(base.content),afterHash:content===null?null:workspaceHash(content),content}];});
   const unsigned={copyId,baseManifestHash:record.copy.baseManifestHash,changes};const proposal=localWorkspaceProposalSchema.parse({...unsigned,proposalHash:workspaceHash(JSON.stringify(unsigned))});record.proposal=proposal;record.copy.state='proposed';this.saveCopy(record);return proposal;
  });
 }
 diff(copyId:string,ownerId=this.identity.ownerId){this.authorize(ownerId);const record=this.copy(copyId);if(!record.proposal)throw Error('工作副本尚未固定成果差异');return record.proposal.changes.map(change=>({path:change.path,patch:createTwoFilesPatch(change.path,change.path,record.base.find(e=>e.path===change.path)?.content??'',change.content??'')}));}
 confirmWriteback(input:{copyId:string;proposalHash:string;ownerId:string;confirmation:'WRITE_BACK';adoption?:LocalWorkspaceAdoption;revision?:LocalWorkspaceRevision}){
  this.authorize(input.ownerId);if(input.confirmation!=='WRITE_BACK')throw Error('工作副本写回须由本人明确确认');const initial=this.copy(input.copyId);
  return this.withLock(initial.copy.bindingId,()=>{
   const record=this.copy(input.copyId);
   if(record.receipt){if(record.receipt.proposalHash!==input.proposalHash)throw Error('工作副本写回回执与本次成果不一致');return {...record.receipt,duplicate:true};}
   const binding=this.auditCopy(record);
   if(record.copy.state!=='proposed'||record.proposal?.proposalHash!==input.proposalHash)throw Error('工作副本成果已变化或存在非终态写回');
   if(record.revision){
    if(record.execution||!input.revision)throw Error('工作副本来自已采纳人工文稿，须重新核对当前采纳版本');
    const current=localWorkspaceRevisionSchema.parse(input.revision),content=readWorkspaceText(record.directory,record.revision.documentPath);
    if(JSON.stringify(current)!==JSON.stringify(record.revision)||content!==current.content||record.proposal.changes.some(change=>change.path!==current.documentPath))
      throw Error('工作副本与当前已采纳人工文稿不一致，未写回原件');
   }
   if(record.execution){
    if(!input.adoption)throw Error('工作副本来自云端运行，须先采纳该运行的准确成果版本');const adoption=localWorkspaceAdoptionSchema.parse(input.adoption),content=readWorkspaceText(record.directory,record.execution.documentPath);
    if(adoption.runId!==record.execution.runId||adoption.taskId!==record.execution.taskId||content===null||workspaceHash(content)!==adoption.documentHash)throw Error('工作副本与当前已采纳云版本不一致，未写回原件');record.adoption=adoption;this.saveCopy(record);
   }
   for(const file of record.base)if(readWorkspaceText(binding.originalDirectory,file.path)!==file.content||!this.originalModeMatches(binding.originalDirectory,file)){record.copy.state='conflicted';this.saveCopy(record);throw Error('原件已被外部修改，未写回任何文件');}
   for(const change of record.proposal.changes)if(readWorkspaceText(record.directory,change.path)!==change.content)throw Error('确认后工作副本成果已变化，请保留并重新核对');
   if(process.platform!=='darwin')throw Error('工作副本原件保护写回尚未完成此系统的验证；副本与原件保持，请等待对应版本');
   const intent:Intent={version:3,copyId:input.copyId,proposalHash:input.proposalHash,before:record.base.filter(e=>record.proposal!.changes.some(c=>c.path===e.path)),changes:record.proposal.changes,phase:'prepared',operations:record.proposal.changes.map(change=>({path:change.path,applyId:randomUUID(),rollbackIds:[]})),begunOperationIds:[],recoveries:[]};
   this.writeNew(this.file('intent',input.copyId),intent);record.copy.state='applying';this.saveCopy(record);
   try{
    this.options.fault?.('intent-persisted');intent.phase='applying';this.save(this.file('intent',input.copyId),intent);
    for(const change of intent.changes){
     this.auditBinding(binding);const before=intent.before.find(e=>e.path===change.path)!,operation=intent.operations.find(value=>value.path===change.path)!;
     if(readWorkspaceText(binding.originalDirectory,change.path)!==before.content||!this.originalModeMatches(binding.originalDirectory,before))throw Error('写回期间原件发生外部修改');
     this.options.fault?.('file-binding',change.path);
     preserveWorkspaceText({root:binding.originalDirectory,path:change.path,privateRoot:this.root,operationId:operation.applyId,expectedContent:before.content,content:change.content,mode:before.mode,
      onBound:identity=>{this.auditBinding(binding);operation.parentIdentity=identity;intent.begunOperationIds.push(operation.applyId);this.save(this.file('intent',input.copyId),intent);},beforeCapture:()=>this.options.fault?.('file-prepared',change.path)});
     try{this.auditBinding(binding);}catch{throw new UncertainWorkspacePreservation('工作副本原目录在保护写回期间变化，保留原件及恢复副本，未确认完成');}
     this.options.fault?.('file-applied',change.path);
    }
    intent.phase='applied';this.save(this.file('intent',input.copyId),intent);record.receipt={copyId:input.copyId,proposalHash:input.proposalHash,state:'applied'};record.copy.state='applied';this.saveCopy(record);this.options.fault?.('receipt-persisted');return {...record.receipt,duplicate:false};
   }catch(error){
    if(record.copy.state==='applied')throw error;
    record.copy.state='recovery_required';intent.phase='recovery_required';this.save(this.file('intent',input.copyId),intent);this.saveCopy(record);
    if(!(error instanceof InterruptedWorkspaceWriteback)&&!(error instanceof UncertainWorkspacePreservation)&&!(error instanceof PreservedFileError&&error.unknown)){
     try{this.rollback(record,binding,intent);}catch{/* Durable intent and captured inodes remain for explicit local recovery. */}
    }
    throw error;
   }
  });
 }
 private originalModeMatches(directory:string,entry:{path:string;content:string|null;mode:number}){
  return entry.content===null||((lstatSync(safeWorkspaceFile(directory,entry.path)).mode&0o777)===entry.mode);
 }
 private inspectWritebackOperations(binding:BindingRecord,intent:Intent,copyId:string,explicitRecovery=false):Intent{
  if(intent.version===1)return intent;
  if(intent.operations.length!==intent.changes.length||new Set(intent.operations.map(value=>value.path)).size!==intent.changes.length)throw Error('工作副本保护操作与固定文件清单不一致');
  const allIds=intent.operations.flatMap(value=>[value.applyId,...value.rollbackIds]),operationIds=new Set(allIds),ids=new Set(allIds);
  if(ids.size!==allIds.length)throw Error('工作副本保护操作标识重复');
  if(intent.version===3){
   if(new Set(intent.begunOperationIds).size!==intent.begunOperationIds.length||intent.begunOperationIds.some(id=>!ids.has(id)))throw Error('工作副本已启动操作记录不一致');
   const sources=new Set<string>();for(const attempt of intent.recoveries){
    if(!operationIds.has(attempt.sourceId)||!intent.begunOperationIds.includes(attempt.sourceId)||ids.has(attempt.id)||sources.has(attempt.sourceId))throw Error('工作副本恢复操作标识重复或来源不一致');
    ids.add(attempt.id);sources.add(attempt.sourceId);
   }
  }
  for(const operation of intent.operations){
   const change=intent.changes.find(value=>value.path===operation.path),before=intent.before.find(value=>value.path===operation.path);
   if(!change||!before)throw Error('工作副本保护操作越过固定文件清单');
   for(const [index,operationId] of [operation.applyId,...operation.rollbackIds].entries()){
    if(intent.version===3&&!intent.begunOperationIds.includes(operationId))continue;
    // Inspect even when the current name happens to contain the old text. A
    // replaced parent or an active helper cannot be certified by those bytes.
    let observed:ReturnType<typeof inspectWorkspacePreservation>|undefined;
    try{observed=inspectWorkspacePreservation(binding.originalDirectory,operation.path,operationId,operation.parentIdentity);}
    catch(error){
     // mkdir/lock can precede the first complete checkpoint. Read-only inspect
     // cannot certify that gap; explicit cancellation delegates the exact lock
     // and log checks to the native primitive. Other errors still stop here.
     if(!explicitRecovery||!operation.parentIdentity||!(error instanceof PreservedFileError)||!['native-result-unproven','inspection-phases-invalid'].includes(error.reason))throw error;
    }
    if(observed&&!observed.exists&&!operation.parentIdentity)continue;
    const expected=index===0?change.beforeHash:change.afterHash,draft=index===0?change.afterHash:(before.content===null?null:workspaceHash(before.content));
    const prior=intent.version===3?intent.recoveries.find(value=>value.sourceId===operationId):undefined;
    if(!observed?.terminal||prior){
     if(!explicitRecovery||!operation.parentIdentity||observed?.active||observed?.capturedChanged)throw Error('工作副本原生保存状态待核实；已保留现场，未重新执行或恢复');
     // C54 persisted parent identity before invoking the helper. An absent
     // bucket can therefore still have a delayed child; retire it explicitly.
     if(intent.version===2){intent={...intent,version:3,begunOperationIds:intent.operations.filter(value=>value.parentIdentity).flatMap(value=>[value.applyId,...value.rollbackIds]),recoveries:[]};this.save(this.file('intent',copyId),intent);}
     let attempt=intent.recoveries.find(value=>value.sourceId===operationId);
     if(attempt){
      if(attempt.path!==operation.path||attempt.beforeHash!==expected||attempt.afterHash!==draft||attempt.mode!==before.mode)throw Error('工作副本恢复目标与固定成果不一致');
      // A recorded restoration can itself have a late child. Only collect an
      // already completed pair; never dispatch it again or reverse its goal.
      const recovered=inspectWorkspacePreservation(binding.originalDirectory,operation.path,attempt.id,operation.parentIdentity);
      if(!observed?.retired||!recovered.terminal||!recovered.inactive||recovered.capturedChanged||!observed.contextSha256||observed.contextSha256!==recovered.contextSha256)throw Error('工作副本恢复操作本身待核实；保留两份现场，不自动重试或反向恢复');
     }else{
      attempt={id:randomUUID(),sourceId:operationId,path:operation.path,beforeHash:expected,afterHash:draft,mode:before.mode,stage:'prepared'};
      intent.recoveries.push(attempt);this.save(this.file('intent',copyId),intent);
     }
     try{
      const result=recoverWorkspacePreservation({root:binding.originalDirectory,path:operation.path,operationId,recoveryOperationId:attempt.id,
       expectedBeforeSha256:expected,expectedAfterSha256:draft,expectedMode:before.mode,parentIdentity:operation.parentIdentity,onBound:()=>this.auditBinding(binding)});
      this.auditBinding(binding);attempt.contextSha256=result.contextSha256;attempt.stage='complete';this.save(this.file('intent',copyId),intent);
      if(result.state!=='recovered')throw Error('工作副本恢复发现外部修改；原件和冲突副本已保留，等待本人处理');
     }catch(error){if(attempt.stage!=='complete'){attempt.stage='unknown';this.save(this.file('intent',copyId),intent);}throw error;}
     continue;
    }
    if(!operation.parentIdentity||!observed.inactive)throw Error('工作副本原生保存状态待核实；已保留现场，未重新执行或恢复');
    const proof=observed.receipt;
    if(!proof||proof.expectedSha256!==expected||proof.draftSha256!==draft||proof.desiredMode!==before.mode||proof.expectedMode!==(expected===null?null:before.mode))throw Error('工作副本原生保存记录与本次固定成果不一致');
   }
  }
  return intent;
 }
 private rollback(record:CopyRecord,binding:BindingRecord,intent:Intent,explicitRecovery=false){
  this.auditBinding(binding);
  intent=this.inspectWritebackOperations(binding,intent,record.copy.copyId,explicitRecovery);
  // Preflight the whole recovery. Never overwrite an external edit made after interruption.
  for(const change of intent.changes){const current=readWorkspaceText(binding.originalDirectory,change.path),before=intent.before.find(e=>e.path===change.path)!;if((current!==before.content&&current!==change.content)||(current!==null&&!this.originalModeMatches(binding.originalDirectory,{...before,content:current})))throw Error('恢复发现原件外部修改，保留备份并等待本人处理');}
  for(const change of [...intent.changes].reverse()){
   const before=intent.before.find(e=>e.path===change.path)!;this.auditBinding(binding);const current=readWorkspaceText(binding.originalDirectory,change.path);
   if((current!==before.content&&current!==change.content)||(current!==null&&!this.originalModeMatches(binding.originalDirectory,{...before,content:current})))throw Error('恢复期间原件已变化');
   if(current!==before.content){
    // A v1 rollback is upgraded in its own durable record first; never use its
    // old read-then-replace algorithm, even for a historical interrupted run.
    if(intent.version===1){intent={...intent,version:3,operations:intent.changes.map(value=>({path:value.path,applyId:randomUUID(),rollbackIds:[]})),begunOperationIds:[],recoveries:[]};this.save(this.file('intent',record.copy.copyId),intent);}
    const operation=intent.operations.find(value=>value.path===change.path)!;const operationId=randomUUID();operation.rollbackIds.push(operationId);this.save(this.file('intent',record.copy.copyId),intent);
    preserveWorkspaceText({root:binding.originalDirectory,path:change.path,privateRoot:this.root,operationId,expectedContent:current,content:before.content,mode:before.mode,parentIdentity:operation.parentIdentity,
     onBound:identity=>{this.auditBinding(binding);operation.parentIdentity??=identity;if(intent.version===3)intent.begunOperationIds.push(operationId);this.save(this.file('intent',record.copy.copyId),intent);},beforeCapture:()=>this.options.fault?.('rollback-prepared',change.path)});
    try{this.auditBinding(binding);}catch{throw new UncertainWorkspacePreservation('工作副本恢复期间原目录身份变化，保留全部恢复资料');}
   }
  }
  intent.phase='rolled_back';this.save(this.file('intent',record.copy.copyId),intent);record.copy.state='rolled_back';this.saveCopy(record);return {copyId:record.copy.copyId,state:'rolled_back' as const};
 }
 /** Explicitly local recovery locations, excluded from the public copy packet.
  * They may contain private originals and are deliberately never auto-deleted. */
 recoveryLocations(copyId:string,ownerId=this.identity.ownerId){
  this.authorize(ownerId);const record=this.copy(copyId),binding=this.binding(record.copy.bindingId);this.auditBinding(binding);
  if(!existsSync(this.file('intent',copyId)))return [];
  const intent=intentSchema.parse(this.read(this.file('intent',copyId)));if(intent.version===1)return [];
  return intent.operations.flatMap(operation=>[operation.applyId,...operation.rollbackIds,...(intent.version===3?intent.recoveries.filter(value=>value.path===operation.path).map(value=>value.id):[])].map(operationId=>{
   const directory=workspaceRecoveryDirectory(binding.originalDirectory,operation.path,operationId);
   if(operation.parentIdentity&&auditDirectory(dirname(directory)).identity!==operation.parentIdentity)throw Error('工作副本恢复父目录身份已变化；请保留被移动的旧目录');
   return {path:operation.path,operationId,directory};
  })).filter(value=>existsSync(value.directory));
 }
 /** Explicit owner action for an unused/finished copy. Keep all copy files;
  * an unresolved model run or a writeback intent cannot be discarded. */
 discard(input:{copyId:string;ownerId:string;confirmation:'DISCARD_COPY';run?:{runId:string;state:string}}){
  this.authorize(input.ownerId);if(input.confirmation!=='DISCARD_COPY')throw Error('工作副本放弃须由本人明确确认');const initial=this.copy(input.copyId);
  return this.withLock(initial.copy.bindingId,()=>{
   const record=this.copy(input.copyId);this.auditCopy(record);
   if(record.discarded)return {copyId:input.copyId,state:'rolled_back' as const,discarded:true,duplicate:true};
   if(!['ready','proposed','conflicted'].includes(record.copy.state)||existsSync(this.file('intent',input.copyId)))throw Error('工作副本已有写回意图或终态，不能放弃；中断写回须先恢复');
   let runState:'succeeded'|'failed'|'stopped'|undefined;
   if(record.execution){if(!input.run||input.run.runId!==record.execution.runId||!['succeeded','failed','stopped'].includes(input.run.state))throw Error('工作副本原运行尚未确认结束，请先核实停止，不能放弃');runState=input.run.state as typeof runState;}
   record.discarded={at:new Date().toISOString(),...(runState?{runState}:{})};record.copy.state='rolled_back';this.saveCopy(record);
   return {copyId:input.copyId,state:'rolled_back' as const,discarded:true,duplicate:false};
  });
 }
 /** Explicit local recovery restores original values from the durable intent, never reruns AI. */
 recover(copyId:string,ownerId=this.identity.ownerId){
  this.authorize(ownerId);const initial=this.copy(copyId);return this.withLock(initial.copy.bindingId,()=>{
   const record=this.copy(copyId);
   if(record.receipt)return record.receipt;
   const binding=this.binding(record.copy.bindingId);this.auditBinding(binding);
   if(record.copy.state==='rolled_back')return {copyId,state:'rolled_back' as const};
   if(!['creating','applying','recovery_required','conflicted'].includes(record.copy.state)&&!(record.copy.state==='proposed'&&existsSync(this.file('intent',copyId))))throw Error('工作副本没有待恢复的中断');
   if(!existsSync(this.file('intent',copyId))){record.copy.state='rolled_back';this.saveCopy(record);return {copyId,state:'rolled_back' as const};}
   const intent=intentSchema.parse(this.read(this.file('intent',copyId)));if(intent.copyId!==copyId||intent.proposalHash!==record.proposal?.proposalHash||JSON.stringify(intent.changes)!==JSON.stringify(record.proposal.changes)||JSON.stringify(intent.before)!==JSON.stringify(record.base.filter(e=>intent.changes.some(c=>c.path===e.path))))throw Error('工作副本恢复意图与成果不一致');
   // A crash after all writes but before receipt is intentionally rolled back.
   return this.rollback(record,binding,intent,true);
  },true);
 }
}
