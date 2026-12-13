import {afterEach,expect,it} from 'vitest';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Engine} from '../apps/server/src/engine.js';
import {Collab} from '../apps/server/src/collab.js';
import {Auth} from '../apps/server/src/auth.js';
import {ArtifactEditing} from '../apps/server/src/artifact-editing.js';
import {example,fileHash,saveSnapshot,hash} from '../apps/server/src/files.js';
import {id,now} from '../apps/server/src/store.js';
import type {CodeVersion} from '../packages/contracts/src/index.js';
const cleanup:(()=>Promise<void>)[]=[];
afterEach(async()=>{for(const f of cleanup.splice(0))await f();});
async function fixture(){
 const root=await mkdtemp(join(tmpdir(),'tongzhou-file-edit-')),engine=new Engine(root,()=>{throw Error('编辑禁止调用模型');},true),auth=new Auth(engine.store);
 auth.bootstrap(auth.prepareBootstrap()!,'编辑者','safe-fixture-password-2026');
 const collab=new Collab(engine,auth),editing=new ArtifactEditing(engine,collab),task=engine.createTask({title:'固定文件',goal:'改进代码',criteria:'保存准确版本',developer:'codex',reviewer:'hermes'});
 const version:CodeVersion={id:id(),taskId:task.id,authorId:'local-owner',files:example.map(f=>({...f})),hash:fileHash(example),diff:'',summary:'合成编辑测试输入',test:{command:'fixture-only',cwd:'',exitCode:0,output:'合成旧版证据，不是本次真实测试',at:now(),status:'passed',source:'platform'},createdAt:now(),partial:false,conflict:false};
 await saveSnapshot(join(root,'artifacts'),version.id,version.files);engine.store.put('version',version);
 cleanup.push(async()=>{await engine.shutdown();await rm(root,{recursive:true,force:true});});
 return {root,engine,auth,editing,task,version,input:{parentId:version.id,parentHash:version.hash,path:'README.md',content:'# 人工修改\n新说明'}};
}
it('文件编辑保存新版本、保留其他文件和旧证据，新版必须重新验证，零模型',async()=>{
 const f=await fixture(),events:any[]=[];f.engine.bus.on('project-event',event=>events.push(event));const saved=await f.editing.save(f.task.id,'local-owner',f.input);
 expect(saved.parentId).toBe(f.version.id);expect(saved.authorId).toBe('local-owner');expect(saved.test.status).toBe('not_run');expect(saved.test.exitCode).toBeNull();
 expect(saved.files.find(x=>x.path==='src/todo.mjs')).toEqual(f.version.files.find(x=>x.path==='src/todo.mjs'));
 expect(saved.files.find(x=>x.path==='README.md')?.hash).toBe(hash(f.input.content));
 expect(await readFile(join(f.root,'artifacts',saved.id,'README.md'),'utf8')).toBe(f.input.content);
 expect(f.engine.store.get<CodeVersion>('version',f.version.id)).toEqual(f.version);expect(f.engine.store.all('run')).toHaveLength(0);
 expect(events).toEqual([{projectId:f.task.projectId,type:'artifact'}]);
});
it('共享项目只读成员不能人工保存，撤回写权限后旧页面提交失效',async()=>{
 const f=await fixture(),collab=new Collab(f.engine,f.auth),project=collab.createProject('local-owner',{name:'共享固定文件'});
 const member=collab.acceptInvite(collab.createInvite(project.id,'local-owner').token,undefined,'共享读者','shared-safe-password-2026');
 f.engine.store.put('task',{...f.task,projectId:project.id});const membership=f.engine.store.all<any>('membership').find(m=>m.projectId===project.id&&m.userId===member.user.id)!;
 await expect(f.editing.save(f.task.id,member.user.id,f.input)).rejects.toThrow('已获授权');
 const access={id:`work-access:${project.id}`,projectId:project.id,revision:1,writers:[{userId:member.user.id,membershipId:membership.id}],updatedAt:now()};
 f.engine.store.put('work_access',access);await f.editing.save(f.task.id,member.user.id,f.input);
 f.engine.store.put('work_access',{...access,revision:2,writers:[]});
 await expect(f.editing.save(f.task.id,member.user.id,{...f.input,content:'# 旧页面提交'})).rejects.toThrow('已获授权');
 expect(f.engine.store.all('version')).toHaveLength(2);expect(f.engine.store.all('run')).toHaveLength(0);
});
it('拒绝越权、越界、新路径、伪造基础哈希和凭据；旧版编辑产生明确分支',async()=>{
 const f=await fixture(),other=f.auth.registerInvited('其他账号','other-safe-password-2026').id;
 await expect(f.editing.save(f.task.id,other,f.input)).rejects.toThrow();
 for(const path of ['../secret','.env','src/new.mjs'])await expect(f.editing.save(f.task.id,'local-owner',{...f.input,path})).rejects.toThrow('已有的文件');
 await expect(f.editing.save(f.task.id,'local-owner',{...f.input,parentHash:'a'.repeat(64)})).rejects.toThrow('基础版本');
 await expect(f.editing.save(f.task.id,'local-owner',{...f.input,content:'Authorization: Bearer secret'})).rejects.toThrow('疑似凭据');
 const first=await f.editing.save(f.task.id,'local-owner',f.input),branch=await f.editing.save(f.task.id,'local-owner',{...f.input,content:'# 另一个分支'});
 expect(branch.conflict).toBe(true);expect(branch.parentId).toBe(f.version.id);expect(f.engine.store.get<CodeVersion>('version',first.id).hash).toBe(first.hash);
});
