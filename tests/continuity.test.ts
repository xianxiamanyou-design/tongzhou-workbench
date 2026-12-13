import { afterEach, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMockHostEngine } from './mock-host-engine.js';
import { Auth } from '../apps/server/src/auth.js';
import { Collab } from '../apps/server/src/collab.js';
import { createApp } from '../apps/server/src/app.js';
import { Continuations, continuationHash } from '../apps/server/src/continuity.js';
import { fileHash, hash, saveSnapshot } from '../apps/server/src/files.js';
import { id, now, Store } from '../apps/server/src/store.js';
import { backup, restore } from '../scripts/backup.js';
import type { CodeVersion } from '../packages/contracts/src/index.js';

const cleanups:(()=>Promise<void>)[]=[];
afterEach(async()=>{for(const close of cleanups.splice(0).reverse())await close();});
async function fixture(){
  const root=await mkdtemp(join(tmpdir(),'tongzhou-continuity-'));
  const engine=createMockHostEngine(root),auth=new Auth(engine.store);
  const owner=auth.bootstrap(auth.prepareBootstrap()!,'交班负责人','test-only-password');
  const collab=new Collab(engine,auth),project=collab.createProject(owner.user.id,{name:'准确续接'});
  const member=collab.acceptInvite(collab.createInvite(project.id,owner.user.id).token,undefined,'交班同伴','test-only-password');
  const task=engine.createTask({title:'原任务',goal:'保持准确边界',criteria:'先核对再继续',kind:'document',developer:'codex',reviewer:'hermes'},project.id,owner.user.id);
  const service=new Continuations(collab);let stopped=false,versionNumber=0;
  const stop=async()=>{if(!stopped){stopped=true;await engine.shutdown();}};
  cleanups.push(async()=>{await stop();await rm(root,{recursive:true,force:true});});
  const version=async(content='合成文稿，无模型调用')=>{
    const files=[{path:'document.md',content,hash:hash(content)}],stamp=new Date(Date.now()+(++versionNumber)*10).toISOString();
    const value:CodeVersion={id:id(),taskId:task.id,authorId:owner.user.id,files,hash:fileHash(files),diff:'',summary:'合成验证稿',
      createdAt:stamp,partial:false,conflict:false,test:{command:'',cwd:'',exitCode:null,output:'未运行测试',at:stamp,status:'not_run',source:'platform'}};
    await saveSnapshot(join(root,'artifacts'),value.id,files,'document');engine.store.put('version',value);return value;
  };
  return {root,engine,auth,collab,project,owner,member,task,service,version,stop};
}

it('saves an immutable exact-version note; response-loss retry returns the original record with zero model calls',async()=>{
  const f=await fixture(),version=await f.version(),input={requestId:id(),versionId:version.id,completed:'定向检查通过',remaining:'完整回归未运行',nextStep:'核对后审阅'};
  const saved=f.service.capture(f.task.id,f.owner.user.id,input);
  expect(saved.snapshot).toMatchObject({source:'user',version:{id:version.id,hash:version.hash},sequence:1});
  expect(f.service.capture(f.task.id,f.owner.user.id,input)).toEqual(saved);
  expect(()=>f.service.capture(f.task.id,f.owner.user.id,{...input,nextStep:'改成另一个任务'})).toThrow('内容不同');
  expect(f.engine.store.all('continuation_snapshot')).toHaveLength(1);
  expect(f.engine.store.get<CodeVersion>('version',version.id).test.status).toBe('not_run');
  expect(f.engine.store.all('run')).toHaveLength(0);
});

it('requires an explicit complete version and keeps old notes after human edits instead of selecting the latest silently',async()=>{
  const f=await fixture(),first=await f.version('第一稿');
  expect(()=>f.service.capture(f.task.id,f.owner.user.id,{requestId:id()})).toThrow('明确选择');
  const input={requestId:id(),versionId:first.id,nextStep:'从第一稿继续'};
  const saved=f.service.capture(f.task.id,f.owner.user.id,input);await f.version('本人后来另改的稿件');
  const reread=f.service.capture(f.task.id,f.owner.user.id,input);
  expect(reread.snapshot).toEqual(saved.snapshot);
  expect(reread.current).toMatchObject({scopeMatches:true,latestVersionMatches:false,canPrepareNextStep:false});
  f.engine.store.put('task',{...f.task,goal:'新的范围'});
  expect(f.service.get(saved.snapshot.id,f.owner.user.id).current.scopeMatches).toBe(false);
});

it('reads live unknown native and external operations rather than trusting a saved claim of success',async()=>{
  const f=await fixture(),saved=f.service.capture(f.task.id,f.owner.user.id,{requestId:id(),completed:'所有事情都结束了'});
  const runId=id(),jobId=id();
  f.engine.store.put('run',{id:runId,taskId:f.task.id,state:'unknown'});
  f.engine.store.put('agent_gateway_job',{id:jobId,taskId:f.task.id,state:'unknown'});
  const current=f.service.get(saved.snapshot.id,f.owner.user.id).current;
  expect(current).toMatchObject({canPrepareNextStep:false,unresolvedRuns:[{id:runId,state:'unknown'}],unresolvedJobs:[{id:jobId,state:'unknown'}]});
  expect(f.engine.store.get<any>('run',runId).state).toBe('unknown');
});

it('rechecks access for reads, listings and idempotent retries after membership removal',async()=>{
  const f=await fixture(),saved=f.service.capture(f.task.id,f.owner.user.id,{requestId:id(),nextStep:'项目私有记录'});
  expect(f.service.get(saved.snapshot.id,f.member.user.id).snapshot.id).toBe(saved.snapshot.id);
  await f.collab.removeMember(f.project.id,f.member.user.id,f.owner.user.id);
  expect(()=>f.service.get(saved.snapshot.id,f.member.user.id)).toThrow();
  expect(()=>f.service.list(f.task.id,f.member.user.id)).toThrow();
  expect(()=>f.service.capture(f.task.id,f.member.user.id,{requestId:id()})).toThrow();
});

it('rejects tampered body or foreign sources even when an attacker recomputes the note hash',async()=>{
  const f=await fixture(),saved=f.service.capture(f.task.id,f.owner.user.id,{requestId:id(),nextStep:'原记录'}).snapshot;
  f.engine.store.put('continuation_snapshot',{...saved,nextStep:'被改写'});
  expect(()=>f.service.get(saved.id,f.owner.user.id)).toThrow('摘要');
  const foreign=f.collab.createProject(f.member.user.id,{name:'私有来源',visibility:'private'});
  const source={id:id(),projectId:foreign.id,content:'其他项目的资料',hash:hash('其他项目的资料')};f.engine.store.put('source',source);
  const {hash:old,...body}=saved,altered={...body,sources:[{id:source.id,hash:source.hash}]};
  f.engine.store.put('continuation_snapshot',{...altered,hash:continuationHash(altered)});
  expect(()=>f.service.get(saved.id,f.owner.user.id)).toThrow('来源');
});

it('provides bounded ordered reads and refuses client impersonation of platform evidence',async()=>{
  const f=await fixture();
  for(let n=0;n<51;n++)f.service.capture(f.task.id,f.owner.user.id,{requestId:id(),nextStep:`记录 ${n}`});
  const first=f.service.list(f.task.id,f.owner.user.id),second=f.service.list(f.task.id,f.owner.user.id,first.nextAfter);
  expect(first.items).toHaveLength(50);expect(first).toMatchObject({nextAfter:50,more:true});
  expect(second.items.map(v=>v.snapshot.sequence)).toEqual([51]);expect(second.more).toBe(false);
  expect(()=>f.service.capture(f.task.id,f.owner.user.id,{requestId:id(),source:'platform'})).toThrow();
  expect(()=>f.service.list(f.task.id,f.owner.user.id,-1)).toThrow();
});

it('uses authenticated and CSRF-protected HTTP for saves and denies an unauthorized reader',async()=>{
  const f=await fixture(),app=await createApp(f.engine);cleanups.push(()=>app.close());
  const headers={host:'127.0.0.1:4317',cookie:`relay_session=${f.owner.token}`,'x-relay-csrf':f.owner.csrf};
  const saved=await app.inject({method:'POST',url:`/api/tasks/${f.task.id}/continuations`,headers,payload:{requestId:id(),remaining:'尚未真实验收'}});
  expect(saved.statusCode,saved.body).toBe(200);
  const noCsrf=await app.inject({method:'POST',url:`/api/tasks/${f.task.id}/continuations`,headers:{host:headers.host,cookie:headers.cookie},payload:{requestId:id()}});
  expect(noCsrf.statusCode).toBe(403);
  const noLogin=await app.inject({url:`/api/continuations/${saved.json().snapshot.id}`,headers:{host:headers.host}});
  expect(noLogin.statusCode).toBe(401);expect(noLogin.body).not.toContain('尚未真实验收');
});

it('preserves nonempty notes and exact artifact hashes through offline backup and independent restore',async()=>{
  const f=await fixture(),version=await f.version(),saved=f.service.capture(f.task.id,f.owner.user.id,{requestId:id(),versionId:version.id,remaining:'真实模型尚未验收'}).snapshot;
  await f.stop();await backup(f.root,join(f.root,'archive'));await restore(join(f.root,'archive'),join(f.root,'restored'));
  const store=new Store(join(f.root,'restored/data'));
  try {expect(store.get('continuation_snapshot',saved.id)).toEqual(saved);expect(store.get<CodeVersion>('version',version.id).hash).toBe(version.hash);}finally{store.close();}
});

it('reads bounded handoff pages without loading platform-wide raw histories and still sees a late unknown operation',async()=>{
  const f=await fixture(),note=f.service.capture(f.task.id,f.owner.user.id,{requestId:id()});
  for(let n=0;n<210;n++)f.engine.store.put('run',{id:id(),taskId:f.task.id,state:'succeeded',input:'大段历史正文不应进入交班列表查询'});
  for(let n=0;n<210;n++)f.engine.store.put('agent_gateway_job',{id:id(),taskId:f.task.id,state:'imported',input:'已经保存的外部历史不应进入未完成查询'});
  const late={id:id(),taskId:f.task.id,state:'unknown'};f.engine.store.put('run',late);
  const draft={id:id(),taskId:f.task.id,state:'submitted'};f.engine.store.put('agent_gateway_job',draft);
  const all=f.engine.store.all.bind(f.engine.store);
  f.engine.store.all=((kind:string)=>{if(['run','version','agent_gateway_job','continuation_snapshot'].includes(kind))throw Error('不得遍历全平台原文');return all(kind);}) as typeof all;
  const read=f.service.list(f.task.id,f.owner.user.id);
  expect(read.items).toHaveLength(1);expect(read.items[0].current.unresolvedRuns).toEqual([{id:late.id,state:'unknown'}]);
  expect(read.items[0].current.unresolvedJobs).toEqual([{id:draft.id,state:'submitted'}]);
  expect(read.items[0].snapshot.id).toBe(note.snapshot.id);expect(read.items[0].current.canPrepareNextStep).toBe(false);
  expect(read.items[0].current.reason).toContain('待核实');
  f.engine.store.delete('run',late.id);
  const awaiting=f.service.list(f.task.id,f.owner.user.id).items[0];
  expect(awaiting.current).toMatchObject({canPrepareNextStep:false,unresolvedRuns:[],unresolvedJobs:[{id:draft.id,state:'submitted'}]});
  expect(awaiting.current.reason).toContain('待保存');expect(awaiting.snapshot).toEqual(note.snapshot);
  f.engine.store.all=all;
});
