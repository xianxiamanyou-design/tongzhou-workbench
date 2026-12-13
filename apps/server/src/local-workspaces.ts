import { z } from 'zod';
import { localWorkspaceBindingSchema,localWorkspaceRevisionSchema,localWorkspaceRevisionChoiceSchema } from '../../../packages/contracts/src/local-workspace.js';
import type { LocalWorkspaceBinding } from '../../../packages/contracts/src/local-workspace.js';
import type { Engine } from './engine.js';
import type { Collab } from './collab.js';
import type { Devices } from './devices.js';
import type { Task, AgentConnection, FileEntry, Run, CodeVersion } from '../../../packages/contracts/src/index.js';
import { hash, redact, fileHash } from './files.js';

const input=z.object({binding:localWorkspaceBindingSchema,snapshot:z.array(z.object({path:z.string().max(400),content:z.string().max(262144),hash:z.string().regex(/^[a-f0-9]{64}$/)}).strict()).min(1).max(30)}).strict();
type Registration={id:string;ownerId:string;deviceId:string;binding:LocalWorkspaceBinding;snapshot:FileEntry[];baseManifestHash:string;createdAt:string};
const conflict=(message:string)=>Object.assign(Error(message),{statusCode:409});
/** A valid older branch is ineligible for this list, not a corrupt document.
 * Keep this distinction local; a status-code catch would hide damaged records. */
class OutsideWorkspaceBaseline extends Error {
  readonly statusCode=409;
  constructor(){super('采纳文稿不属于本机导入的准确基础版本');}
}
function completeDocument(version:CodeVersion,taskId:string){
  const document=Array.isArray(version.files)?version.files[0]:undefined;
  if(version.partial||version.taskId!==taskId||version.files?.length!==1||document?.path!=='document.md'||
    typeof document.content!=='string'||typeof document.hash!=='string'||version.hash!==fileHash(version.files)||
    document.hash!==hash(document.content)||redact(document.content)!==document.content||document.content.includes('\0')||Buffer.byteLength(document.content)>200000)
    throw conflict('固定文稿或父版本内容校验失败');
  return document;
}

/** Only explicitly selected file contents cross the device boundary. Absolute
 * original/copy directories never enter the platform database or browser. */
export class LocalWorkspaces {
  constructor(private engine:Engine,private collab:Collab,private devices:Devices){}
  register(deviceId:string,token:string,raw:unknown){
    const identity=this.devices.authenticate(deviceId,token),data=input.parse(raw),binding=data.binding;
    if(binding.ownerId!==identity.ownerId||binding.deviceId!==deviceId)throw Object.assign(Error('目录不属于当前设备'),{statusCode:403});
    if(new Set(binding.files.map(f=>f.path.toLocaleLowerCase('en-US'))).size!==binding.files.length||data.snapshot.length!==binding.files.length)throw Error('文件清单重复或不完整');
    const manifest=binding.files.map(f=>{
      const file=data.snapshot.find(s=>s.path===f.path);
      if(!file||hash(file.content)!==file.hash||redact(file.content)!==file.content||file.content.includes('\0')||Buffer.byteLength(file.content)>262144)throw Error('选定文件内容或摘要不符合要求');
      return {...f,hash:file.hash,bytes:Buffer.byteLength(file.content)};
    });
    if(data.snapshot.reduce((n,f)=>n+Buffer.byteLength(f.content),0)>1024*1024)throw Error('选定资料总量超过1MiB');
    const record:Registration={id:binding.bindingId,ownerId:identity.ownerId,deviceId,binding,snapshot:data.snapshot,baseManifestHash:hash(JSON.stringify(manifest)),createdAt:new Date().toISOString()};
    const prior=this.engine.store.all<Registration>('local_workspace').find(r=>r.id===record.id);
    if(prior){if(prior.ownerId!==record.ownerId||prior.deviceId!==record.deviceId||JSON.stringify(prior.binding)!==JSON.stringify(binding)||prior.baseManifestHash!==record.baseManifestHash)throw conflict('同一目录登记内容已变化，请本人重新登记');return this.view(prior);}
    this.engine.store.put('local_workspace',record);return this.view(record);
  }
  private view(r:Registration){return {id:r.id,ownerId:r.ownerId,deviceId:r.deviceId,files:r.binding.files,baseManifestHash:r.baseManifestHash,createdAt:r.createdAt};}
  list(actor:string){return this.engine.store.all<Registration>('local_workspace').filter(r=>r.ownerId===actor).map(r=>this.view(r));}
  adoption(deviceId:string,token:string,runId:string){
    const actor=this.devices.authenticate(deviceId,token).ownerId,run=this.engine.store.get<Run>('run',runId);
    const task=this.engine.store.get<Task>('task',run.taskId),connection=this.engine.store.get<AgentConnection>('agent_connection',run.connectionId!);
    if(connection.ownerId!==actor||connection.deviceId!==deviceId||(run.executionOwnerId??run.confirmedById)!==actor)throw Object.assign(Error('成果不属于本机所有者'),{statusCode:403});
    this.collab.task(task.id,actor);
    if(run.state!=='succeeded'||!task.adoptedVersionId||task.adoptedVersionId!==run.outputVersionId)throw conflict('请先在工作台采纳这次运行的准确成果');
    const v=this.engine.store.get<CodeVersion>('version',task.adoptedVersionId),document=v.files.find(f=>f.path==='document.md');
    if(v.partial||v.taskId!==task.id||v.runId!==run.id||v.hash!==fileHash(v.files)||v.files.some(f=>f.hash!==hash(f.content))||!document)throw conflict('固定成果校验失败');
    return {runId,taskId:task.id,versionId:v.id,versionHash:v.hash,documentHash:document.hash};
  }
  /** Device-owner download only. A friend's adoption does not grant that
   * friend access to local paths or permission to write the owner's originals. */
  revision(deviceId:string,token:string,bindingId:string,taskId:string,versionId:string){
    const actor=this.devices.authenticate(deviceId,token).ownerId,r=this.engine.store.get<Registration>('local_workspace',bindingId);
    if(r.ownerId!==actor||r.deviceId!==deviceId)throw Object.assign(Error('文稿目录不属于当前设备所有者'),{statusCode:403});
    const task=this.collab.task(taskId,actor),b=task.localWorkspace;
    if(task.kind!=='document'||task.sessionBindingId||task.comparisonId||!b||b.bindingId!==bindingId||b.deviceId!==deviceId||b.baseManifestHash!==r.baseManifestHash)
      throw conflict('任务与本机目录登记不一致');
    if(!task.adoptedVersionId||task.adoptedVersionId!==versionId)throw conflict('采纳版本已改变，请重新取回当前已采纳文稿');
    if(this.engine.store.all<Run>('run').some(run=>run.taskId===taskId&&['queued','running','waiting_approval','stopping','unknown'].includes(run.state)))
      throw conflict('此任务仍有在途或待核实运行，先核实原结果再取回文稿');
    const writable=r.binding.files.filter(f=>f.writable);
    if(writable.length!==1||writable[0].path!==b.documentPath||!/\.(md|txt)$/i.test(b.documentPath))throw conflict('本机可写文稿范围已变化');
    const v=this.engine.store.get<CodeVersion>('version',versionId);
    if(v.runId!==undefined)
      throw conflict('只能取回当前已采纳且完整的人工文稿版本；AI运行成果沿原采纳流程处理');
    if(!b.initialVersionId)throw conflict('本机导入的基础版本缺失');
    const document=completeDocument(v,taskId),baseline=this.engine.store.get<CodeVersion>('version',b.initialVersionId),initial=completeDocument(baseline,taskId);
    const imported=r.snapshot.find(file=>file.path===b.documentPath);
    if(baseline.runId!==undefined||!imported||initial.hash!==imported.hash||initial.content!==imported.content)
      throw conflict('本机导入的基础版本校验失败');
    // The adopted branch must still descend from this exact imported local
    // baseline. An unrelated cloud branch cannot silently change its binding.
    let cursor=v;const seen=new Set<string>();
    while(cursor.id!==b.initialVersionId){
      if(seen.has(cursor.id))throw conflict('文稿父版本存在循环');
      if(!cursor.parentId)throw new OutsideWorkspaceBaseline();
      seen.add(cursor.id);cursor=this.engine.store.get<CodeVersion>('version',cursor.parentId);
      completeDocument(cursor,taskId);
    }
    return localWorkspaceRevisionSchema.parse({protocolVersion:1,kind:'manual-document',ownerId:actor,deviceId,bindingId,
      baseManifestHash:r.baseManifestHash,taskId,initialVersionId:b.initialVersionId,versionId:v.id,versionHash:v.hash,
      documentPath:b.documentPath,documentHash:document.hash,content:document.content});
  }
  revisions(deviceId:string,token:string,bindingId:string){
    const actor=this.devices.authenticate(deviceId,token).ownerId,r=this.engine.store.get<Registration>('local_workspace',bindingId);
    if(r.ownerId!==actor||r.deviceId!==deviceId)throw Object.assign(Error('文稿目录不属于当前设备所有者'),{statusCode:403});
    return this.engine.store.all<Task>('task').filter(t=>t.localWorkspace?.bindingId===bindingId&&t.adoptedVersionId).flatMap(task=>{
      // Membership and project lifecycle must be checked even for list rows.
      try{this.collab.task(task.id,actor);}catch(error:any){if([403,404,409].includes(error.statusCode))return [];throw error;}
      if(this.engine.store.all<Run>('run').some(run=>run.taskId===task.id&&['queued','running','waiting_approval','stopping','unknown'].includes(run.state)))return [];
      const version=this.engine.store.get<CodeVersion>('version',task.adoptedVersionId!);if(version.runId!==undefined)return [];
      let fixed;
      try{fixed=this.revision(deviceId,token,bindingId,task.id,version.id);}
      catch(error){if(error instanceof OutsideWorkspaceBaseline)return [];throw error;}
      return [localWorkspaceRevisionChoiceSchema.parse({taskId:task.id,title:task.title,versionId:fixed.versionId,versionHash:fixed.versionHash,documentPath:fixed.documentPath})];
    });
  }
  async bind(taskId:string,actor:string,raw:unknown){
    const task=this.collab.task(taskId,actor,true),body=z.object({bindingId:z.guid(),documentPath:z.string().max(400)}).strict().parse(raw);
    const r=this.engine.store.get<Registration>('local_workspace',body.bindingId);
    if(r.ownerId!==actor||task.kind!=='document'||task.sessionBindingId||task.comparisonId)throw Object.assign(Error('只能绑定本人独立文稿任务'),{statusCode:403});
    const writable=r.binding.files.filter(f=>f.writable);
    if(writable.length!==1||writable[0].path!==body.documentPath||!/\.(md|txt)$/i.test(body.documentPath))throw conflict('文稿入口必须明确选择一个可写TXT或Markdown文件');
    if(Buffer.byteLength(r.snapshot.find(f=>f.path===body.documentPath)!.content)>200000)throw conflict('这份文稿超过200,000字节，请缩小选定内容');
    if(!this.devices.list(actor).some(d=>d.id===r.deviceId&&d.state==='active'))throw conflict('所属设备已撤销或尚未确认');
    const c=this.engine.store.get<AgentConnection>('agent_connection',task.developerConnectionId??`agent-connection-${task.developer}`);
    if(c.ownerId!==actor||c.deviceId!==r.deviceId||!c.deviceLocalConnectionId)throw conflict('先为任务选择这个设备上已登记的Agent');
    if(task.localWorkspace?.bindingId===r.id)return {binding:task.localWorkspace,versionId:task.localWorkspace.initialVersionId};
    if(this.engine.store.all<any>('run').some(run=>['queued','running','waiting_approval','stopping','unknown'].includes(run.state)))throw conflict('有在途或待核实运行，不能更换目录');
    const previous=this.engine.detail(taskId).versions.filter(v=>!v.partial).at(-1);
    const version=await this.engine.manualVersion(taskId,r.snapshot.find(f=>f.path===body.documentPath)!.content,actor,previous?.id);
    const binding={bindingId:r.id,deviceId:r.deviceId,documentPath:body.documentPath,baseManifestHash:r.baseManifestHash,initialVersionId:version.id};
    this.engine.store.transaction(()=>{
      const current=this.collab.task(taskId,actor,true);
      if(JSON.stringify(current.localWorkspace)!==JSON.stringify(task.localWorkspace)||this.engine.store.all<any>('run').some(run=>['queued','running','waiting_approval','stopping','unknown'].includes(run.state)))throw conflict('保存期间目录或运行状态已改变，请重新核对；已保存文稿保留');
      this.engine.store.put<Task>('task',{...current,baselineFiles:version.files,localWorkspace:binding});
    });
    return {binding,versionId:version.id};
  }
  assertTask(task:Task,c:AgentConnection){
    if(!task.localWorkspace)return;
    const b=task.localWorkspace,r=this.engine.store.get<Registration>('local_workspace',b.bindingId);
    if(c.ownerId!==r.ownerId||c.deviceId!==b.deviceId||r.deviceId!==b.deviceId||r.baseManifestHash!==b.baseManifestHash||!r.binding.files.some(f=>f.path===b.documentPath&&f.writable))throw conflict('本机文件登记或执行设备与任务不一致');
  }
}
