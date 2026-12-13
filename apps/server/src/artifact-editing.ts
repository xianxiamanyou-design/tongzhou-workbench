import {z} from 'zod';
import {join} from 'node:path';
import type {CodeVersion} from '../../../packages/contracts/src/index.js';
import {Engine} from './engine.js';
import {Collab} from './collab.js';
import {hash,fileHash,diffFiles,saveSnapshot,redact} from './files.js';
import {id,now} from './store.js';
import {assertWorkWriter} from './work-access.js';
const input=z.object({parentId:z.guid(),parentHash:z.string().regex(/^[a-f0-9]{64}$/),path:z.string().min(1).max(400),content:z.string().max(200000)}).strict();
/** Fixed-version text edits create a new artifact; no host files or tests execute. */
export class ArtifactEditing {
 constructor(private engine:Engine,private collab:Collab){}
 async save(taskId:string,actor:string,raw:unknown){
  const data=input.parse(raw),task=this.collab.task(taskId,actor);
  assertWorkWriter(this.engine.store,task.projectId,actor);
  if(task.kind!=='code')throw Error('代码文件编辑只用于代码任务');
  const before=this.engine.detail(taskId),parent=before.versions.find(v=>v.id===data.parentId);
  if(!parent||parent.hash!==data.parentHash||parent.partial)throw Error('基础版本已失效或不完整，请重新选择准确版本');
  if(!parent.files.some(f=>f.path===data.path))throw Error('只能修改此固定版本已有的文件');
  if(Buffer.byteLength(data.content,'utf8')>200000||data.content.includes('\0')||redact(data.content)!==data.content)throw Error('内容超限或包含疑似凭据');
  const files=parent.files.map(f=>f.path===data.path?{path:f.path,content:data.content,hash:hash(data.content)}:{...f});
  if(files.every((f,i)=>f.hash===parent.files[i].hash))throw Error('内容没有变化，无需创建版本');
  const version:CodeVersion={id:id(),taskId,parentId:parent.id,authorId:actor,files,hash:fileHash(files),diff:diffFiles(parent.files,files),summary:`人工修改 ${data.path}`,
   test:{command:'',cwd:'',exitCode:null,output:'人工保存后的新版本尚未测试；旧版测试不沿用',at:now(),source:'platform',status:'not_run'},createdAt:now(),partial:false,conflict:false};
  await saveSnapshot(join(this.engine.root,'artifacts'),version.id,files,task.importSnapshotId?'imported':'code',parent.files.map(f=>f.path));
  const saved=this.engine.store.transaction(()=>{
   assertWorkWriter(this.engine.store,this.collab.task(taskId,actor).projectId,actor);
   version.conflict=this.engine.detail(taskId).versions.at(-1)?.id!==parent.id;
   return this.engine.store.put('version',version);
  });
  this.engine.bus.emit('project-event',{projectId:task.projectId,type:'artifact'});
  return saved;
 }
}
