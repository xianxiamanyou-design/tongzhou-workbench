import {expect,it} from 'vitest';
import {mkdtemp,rm,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {Store} from '../apps/server/src/store.js';
import {backup,restore} from '../scripts/backup.js';
import {runtimeReference} from '../apps/server/src/runtime-releases.js';
import type {RuntimeRelease} from '../packages/contracts/src/plugins.js';
import {CANDIDATE_DOCUMENT_GOAL,CANDIDATE_DOCUMENT_CRITERIA} from '../apps/server/src/runtime-acceptance.js';
import {saveSnapshot,hash,fileHash} from '../apps/server/src/files.js';
import {emptyObservations,featuresFor} from '../apps/worker/src/upstream-updates.js';
import {UpstreamUpdates} from '../apps/server/src/upstream-updates.js';
const at=()=>new Date().toISOString();
async function fixture(){
 const dir=await mkdtemp(join(tmpdir(),'tongzhou-runtime-restore-')),root=join(dir,'source'),store=new Store(join(root,'data')),connectionId=randomUUID();
 store.put('user',{id:'owner',username:'fixture'});store.put('agent_connection',{id:connectionId,agent:'codex',ownerId:'owner',deviceId:'local-mac',state:'enabled',health:'ready',configVersion:1});
 const release:RuntimeRelease={id:randomUUID(),ownerId:'owner',connectionId,pluginId:'agent-codex',pluginVersion:'0.1.0',contractVersion:'1',upstreamVersion:'fixture-only',digest:'a'.repeat(64),identity:{deviceId:'local-mac',platform:'darwin',arch:'arm64',upstreamVersion:'fixture-only',binaryHash:'b'.repeat(64),runtimeFingerprint:'c'.repeat(64),policyHash:'d'.repeat(64)},source:{url:'https://github.com/openai/codex',publisherId:'openai'},license:{spdx:'NOASSERTION',sourceUrl:'https://github.com/openai/codex'},changeKind:'permissions',validationRequirement:'acceptance',createdAt:new Date().toISOString()};
 store.put('runtime_release',release);store.put('runtime_selection',{id:`runtime-selection:${connectionId}`,connectionId,ownerId:'owner',stable:runtimeReference(release),history:[],generation:1,selectedAt:new Date().toISOString(),state:'active'});
 store.put('agent_connection',{...store.get<any>('agent_connection',connectionId),runtimeRef:runtimeReference(release),runtimeIdentity:release.identity});
 return {dir,root,store,release,connectionId};
}
it('恢复准确发行历史但不恢复稳定运行许可，v20防止旧平台忽略新权限',async()=>{
 const f=await fixture();let recovered:Store|undefined;
 try{f.store.close();await backup(f.root,join(f.dir,'backup'));await restore(join(f.dir,'backup'),join(f.dir,'recovered'));recovered=new Store(join(f.dir,'recovered','data'));
  expect(recovered.get('runtime_release',f.release.id)).toEqual(f.release);
  expect(recovered.get<any>('runtime_selection',`runtime-selection:${f.connectionId}`).state).toBe('needs-recheck');
  const c=recovered.get<any>('agent_connection',f.connectionId);expect(c.runtimeRef).toEqual(runtimeReference(f.release));expect(c.health).toBe('unchecked');
  expect(recovered.db.prepare('PRAGMA user_version').get()).toEqual({user_version:23});expect(recovered.all('run')).toHaveLength(0);
 }finally{recovered?.close();await rm(f.dir,{recursive:true,force:true});}
});
// These are fabricated metadata and file records only. No Agent, authentication
// file, formal database or model is accessed; simulated evidence stays simulated.
async function scopedFixture(){
 const f=await fixture(),projectId=randomUUID(),taskId=randomUUID(),candidateId=randomUUID(),suiteId=randomUUID(),model='fixture-model';
 const steps:any={},runs:any[]=[],versions:any[]=[];
 f.store.put('project',{id:projectId,ownerId:'owner',visibility:'private',name:'合成候选记录'});
 f.store.put('task',{id:taskId,ownerId:'owner',projectId,kind:'document',goal:CANDIDATE_DOCUMENT_GOAL,criteria:CANDIDATE_DOCUMENT_CRITERIA,
  developer:'codex',reviewer:'codex',developerConnectionId:candidateId,reviewerConnectionId:candidateId});
 f.store.put('agent_connection',{...f.store.get<any>('agent_connection',f.connectionId),id:candidateId,runtimeAcceptanceId:suiteId,
  runtimeCandidateFor:f.connectionId,runtimeRef:runtimeReference(f.release),runtimeIdentity:f.release.identity,defaultModel:model,models:[{id:model,name:'合成模型'}]});
 for(const role of ['develop','revise','review']){
  const requestId=randomUUID(),clientRequestId=randomUUID(),runId=randomUUID(),inputVersionId=versions.at(-1)?.id;
  steps[role]={clientRequestId,requestId,...(role==='develop'?{}:{inputVersionId})};
  const data={requestId:clientRequestId,role,connectionId:candidateId,model,versionId:role==='develop'?undefined:inputVersionId,
   noteIds:[],sourceIds:[],messageIds:[],feedback:role==='develop'?'':'固定合成修订或审阅要求',useSkill:false,allowTests:false};
  const input='合成保存的固定输入：'+role;
  f.store.put('execution_request',{id:requestId,taskId,projectId,ownerId:'owner',requestedById:'owner',agent:'codex',connectionId:candidateId,
   role,modelAtRequest:model,runtimeRef:runtimeReference(f.release),input,inputHash:hash(input),data,state:'started',runId,createdAt:at(),expiresAt:at()});
  const run:any={id:runId,taskId,role,agent:'codex',connectionId:candidateId,executionRequestId:requestId,requestId:clientRequestId,model,
   runtimeRef:runtimeReference(f.release),input,requestedById:'owner',confirmedById:'owner',state:'succeeded',simulated:true,noteIds:[],
   ...(role==='develop'?{}:{inputVersionId})};
  if(role!=='review'){
   const content=role==='develop'?'同舟候选运行时文稿验收\n版本冻结验证\n':'同舟候选运行时文稿验收\n版本冻结验证\n候选修订验证完成\n';
   const files=[{path:'document.md',content,hash:hash(content)}];
   const version={id:randomUUID(),taskId,runId,files,hash:fileHash(files),parentId:role==='develop'?undefined:inputVersionId,partial:false,test:{status:'not_run'}};
   await saveSnapshot(join(f.root,'artifacts'),version.id,files,'document');f.store.put('version',version);versions.push(version);run.outputVersionId=version.id;
  }
  f.store.put('run',run);runs.push(run);
 }
 const suite={id:suiteId,ownerId:'owner',connectionId:f.connectionId,releaseId:f.release.id,candidateConnectionId:candidateId,projectId,taskId,model,
  baseConfigVersion:1,createdAt:at(),expiresAt:new Date(Date.now()+60000).toISOString(),steps,state:'active'};
 f.store.put('runtime_acceptance',suite);
 const probe={id:randomUUID(),connectionId:f.connectionId,releaseId:f.release.id,identity:f.release.identity,models:[{id:model,name:'合成模型'}],createdAt:at()};
 f.store.put('runtime_candidate_probe',probe);
 const evidence={id:randomUUID(),connectionId:f.connectionId,releaseId:f.release.id,identity:f.release.identity,kind:'acceptance',model,state:'passed',simulated:true,
  checks:[{id:'task.document',provider:'native',status:'supported',detail:'合成记录，仅测恢复关系'}],
  records:runs.map((run,i)=>({kind:'run',id:run.id,hash:versions[Math.min(i,1)].hash})),detail:'合成元数据，不证明真实执行',checkedAt:at()};
 f.store.put('runtime_evidence',evidence);
 return {...f,suite,probe,evidence,runs,versions,candidateId,projectId,taskId,model};
}
const change=(f:Awaited<ReturnType<typeof scopedFixture>>,kind:string,key:string,update:(value:any)=>any)=>
 f.store.put(kind,update(f.store.get<any>(kind,key)));
it('候选完整模拟记录恢复保留版本与证据，关闭suite、停用alias、使probe失效',async()=>{
 const f=await scopedFixture();let recovered:Store|undefined;
 try{f.store.close();await backup(f.root,join(f.dir,'backup'));await restore(join(f.dir,'backup'),join(f.dir,'recovered'));
  recovered=new Store(join(f.dir,'recovered','data'));
  expect(recovered.get<any>('runtime_acceptance',f.suite.id).state).toBe('closed');
  expect(recovered.get<any>('agent_connection',f.candidateId).state).toBe('disabled');
  expect(recovered.get<any>('runtime_candidate_probe',f.probe.id).invalidatedAt).toEqual(expect.any(String));
  expect(recovered.get('runtime_evidence',f.evidence.id)).toEqual(f.evidence);
  for(const version of f.versions)expect(recovered.get('version',version.id)).toEqual(version);
  expect(recovered.all('run')).toHaveLength(3);
 }finally{recovered?.close();await rm(f.dir,{recursive:true,force:true});}
});
const corruptions:Array<[string,(f:Awaited<ReturnType<typeof scopedFixture>>)=>void]>=[
 ['引用借用同所有者的另一连接',f=>{const otherId=randomUUID();f.store.put('agent_connection',{...f.store.get<any>('agent_connection',f.connectionId),id:otherId});change(f,'run',f.runs[0].id,v=>({...v,connectionId:otherId}));}],
 ['引用借用另一所有者',f=>{change(f,'agent_connection',f.connectionId,v=>({...v,ownerId:'another-owner'}));}],
 ['suite正文ID不等于数据库ID',f=>{f.store.db.prepare('UPDATE objects SET body=? WHERE kind=? AND id=?').run(JSON.stringify({...f.suite,id:randomUUID()}),'runtime_acceptance',f.suite.id);}],
 ['suite增加未知步骤',f=>change(f,'runtime_acceptance',f.suite.id,v=>({...v,steps:{...v.steps,other:{clientRequestId:randomUUID()}}}))],
 ['suite任务改为其他项目',f=>change(f,'task',f.taskId,v=>({...v,projectId:randomUUID()}))],
 ['suite固定目标被替换',f=>change(f,'task',f.taskId,v=>({...v,goal:'另一个模型任务'}))],
 ['候选模型目录增加未知模型',f=>change(f,'agent_connection',f.candidateId,v=>({...v,models:[...v.models,{id:'other-model',name:'其他模型'}]}))],
 ['候选引用换成另一个准确发行',f=>{const other={...f.release,id:randomUUID(),digest:'e'.repeat(64)};f.store.put('runtime_release',other);change(f,'agent_connection',f.candidateId,v=>({...v,runtimeRef:runtimeReference(other)}));}],
 ['候选别名丢失验收引用',f=>change(f,'agent_connection',f.candidateId,v=>({...v,runtimeAcceptanceId:undefined}))],
 ['候选别名丢失原连接引用',f=>change(f,'agent_connection',f.candidateId,v=>({...v,runtimeCandidateFor:undefined}))],
 ['请求指向其他任务',f=>change(f,'execution_request',f.suite.steps.develop.requestId,v=>({...v,taskId:randomUUID()}))],
 ['请求客户端ID与步骤不一致',f=>change(f,'execution_request',f.suite.steps.develop.requestId,v=>({...v,data:{...v.data,requestId:randomUUID()}}))],
 ['请求模型与登记模型不一致',f=>change(f,'execution_request',f.suite.steps.develop.requestId,v=>({...v,data:{...v.data,model:'other-model'}}))],
 ['请求扩大测试权限',f=>change(f,'execution_request',f.suite.steps.develop.requestId,v=>({...v,data:{...v.data,allowTests:true}}))],
 ['请求加入其他资料',f=>change(f,'execution_request',f.suite.steps.develop.requestId,v=>({...v,data:{...v.data,sourceIds:[randomUUID()]}}))],
 ['运行没有准确主人确认',f=>change(f,'run',f.runs[0].id,v=>({...v,confirmedById:'another-owner'}))],
 ['运行缺少请求账本关系',f=>change(f,'run',f.runs[0].id,v=>({...v,executionRequestId:randomUUID()}))],
 ['运行正文与确认预览不同',f=>change(f,'run',f.runs[0].id,v=>({...v,input:'不同正文'}))],
 ['修订父版本不属于前一步',f=>change(f,'runtime_acceptance',f.suite.id,v=>({...v,steps:{...v.steps,revise:{...v.steps.revise,inputVersionId:f.versions[1].id}}}))],
 ['审阅运行借用首版',f=>change(f,'run',f.runs[2].id,v=>({...v,inputVersionId:f.versions[0].id}))],
 ['审阅证据借用首版哈希',f=>change(f,'runtime_evidence',f.evidence.id,v=>({...v,records:v.records.map((r:any,i:number)=>i===2?{...r,hash:f.versions[0].hash}:r)}))],
 ['验收借用另一个模型',f=>change(f,'runtime_evidence',f.evidence.id,v=>({...v,model:'other-model'}))],
 ['模拟记录被提升为真实通过',f=>change(f,'runtime_evidence',f.evidence.id,v=>({...v,simulated:false}))],
 ['probe身份与发行不一致',f=>change(f,'runtime_candidate_probe',f.probe.id,v=>({...v,identity:{...v.identity,policyHash:'f'.repeat(64)}}))],
];
it.each(corruptions)('恢复拒绝%s，即使数据库文件哈希由备份重新计算',async(_label,corrupt)=>{
 const f=await scopedFixture();try{corrupt(f);f.store.close();await backup(f.root,join(f.dir,'backup'));
  await expect(restore(join(f.dir,'backup'),join(f.dir,'bad'))).rejects.toThrow(/候选|运行时/);
 }finally{await rm(f.dir,{recursive:true,force:true});}
});
function queueFixture(){
 const observations=emptyObservations();observations[0]={...observations[0],status:'available',checkedAt:at(),
  release:{version:'v-fixture',title:'合成协议改进',publishedAt:at(),url:'https://github.com/openai/codex/releases/tag/v-fixture',notes:'protocol capability update',digest:hash('合成发行说明')},stale:false};
 const features=featuresFor(observations[0],Date.now()).map(feature=>({...feature,state:'planned' as const,userValue:'减少文稿修订步骤',impact:'独立候选兼容检查',cost:'small' as const,validation:'固定样本与版本哈希',assessedAt:at()}));
 return {format:1,checkedAt:at(),observations,features};
}
it('精确备份并恢复人工功能评估JSON字节；重开保留评估但不授予发行许可',async()=>{
 const f=await fixture();let recovered:Store|undefined;
 try{const queue=queueFixture(),bytes=JSON.stringify(queue,null,2)+'\n';expect(queue.features.length).toBeGreaterThan(0);
  await writeFile(join(f.root,'data','upstream-updates.json'),bytes);f.store.close();await backup(f.root,join(f.dir,'backup'));
  const manifest=JSON.parse(await readFile(join(f.dir,'backup','manifest.json'),'utf8'));
  expect(manifest.version).toBe(15);expect(manifest.files.filter((entry:any)=>entry.path==='data/upstream-updates.json')).toHaveLength(1);
  await restore(join(f.dir,'backup'),join(f.dir,'recovered'));
  expect(await readFile(join(f.dir,'recovered','data','upstream-updates.json'),'utf8')).toBe(bytes);
  const updates=new UpstreamUpdates({cacheFile:join(f.dir,'recovered','data','upstream-updates.json'),isOwner:actor=>actor==='owner',
   currentVersion:()=>({version:null,sourceDigest:null,provenance:'development-source',platform:'darwin',arch:'arm64'})});
  expect(updates.view('owner').features).toEqual(queue.features);expect(updates.view('owner').catalog.metadataVerified).toBe(false);
  recovered=new Store(join(f.dir,'recovered','data'));expect(recovered.get<any>('runtime_selection',`runtime-selection:${f.connectionId}`).state).toBe('needs-recheck');
 }finally{recovered?.close();await rm(f.dir,{recursive:true,force:true});}
});
it('队列只允许准确文件名、结构和固定官方来源，不扩大data路径白名单',async()=>{
 for(const mode of ['other-path','wrong-source','invalid-schema']){
  const f=await fixture();try{const queue=queueFixture();
   if(mode==='wrong-source')queue.features[0].source.url='https://example.invalid/releases/tag/fixture';
   await writeFile(join(f.root,'data',mode==='other-path'?'unreviewed.json':'upstream-updates.json'),JSON.stringify(mode==='invalid-schema'?{...queue,permission:true}:queue));
   f.store.close();await expect(backup(f.root,join(f.dir,'backup'))).rejects.toThrow(/超出备份范围|功能评估队列/);
  }finally{await rm(f.dir,{recursive:true,force:true});}
 }
});
it('恢复拒绝被篡改的运行时引用，不用文件哈希代替发行者许可',async()=>{
 const f=await fixture();try{f.store.put('agent_connection',{...f.store.get<any>('agent_connection',f.connectionId),runtimeRef:{...runtimeReference(f.release),pluginVersion:'9.0.0'}});f.store.close();await backup(f.root,join(f.dir,'backup'));await expect(restore(join(f.dir,'backup'),join(f.dir,'bad'))).rejects.toThrow('准确运行时引用');}finally{await rm(f.dir,{recursive:true,force:true});}
});
