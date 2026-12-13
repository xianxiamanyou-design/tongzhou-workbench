import {describe,it,expect,onTestFinished} from 'vitest';
import {mkdirSync,mkdtempSync,realpathSync,writeFileSync,readFileSync,openSync,closeSync,writeSync,ftruncateSync,rmSync,readdirSync,existsSync,renameSync,symlinkSync,unlinkSync,chmodSync,lstatSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {LocalWorkspaceStore,InterruptedWorkspaceWriteback,type LocalWorkspaceOptions} from '../apps/worker/src/local-workspace.js';
import {inspectWorkspacePreservation} from '../apps/worker/src/local-workspace-paths.js';

function fixture(options:Partial<LocalWorkspaceOptions>={},documentPath='中文 稿.md'){
 const root=realpathSync(mkdtempSync(join(tmpdir(),'tongzhou-c54-原件 空格-')));
 for(let at=root;;at=dirname(at)){if(existsSync(join(at,'.git')))throw Error('non-Git fixture required');if(dirname(at)===at)break;}
 const original=join(root,'原件'),copies=join(root,'副本'),privateRoot=join(root,'登记');
 for(const path of [original,copies,privateRoot])mkdirSync(path,{mode:0o700});
 const file=join(original,documentPath);if(dirname(file)!==original)mkdirSync(dirname(file),{recursive:true,mode:0o700});writeFileSync(file,'A 原件',{mode:0o600});
 onTestFinished(context=>{if(context.task.result?.state==='pass'){
  // Only this disposable fixture: production recovery buckets stay sealed.
  const unseal=(path:string)=>{for(const name of readdirSync(path)){const next=join(path,name),st=lstatSync(next);if(st.isDirectory()&&!st.isSymbolicLink()){if(name.startsWith('.tongzhou-preserve-'))chmodSync(next,0o700);unseal(next);}}};unseal(root);rmSync(root,{recursive:true});
 }});
 const ownerId='synthetic-owner',deviceId=randomUUID();
 const store=new LocalWorkspaceStore(privateRoot,{ownerId,deviceId,...options});
 const binding=store.register({originalDirectory:original,copyRoot:copies,files:[{path:documentPath,writable:true}]}),copy=store.createCopy(binding.bindingId);
 store.tools(copy.copyId,ownerId,{files:copy.files,baseManifestHash:copy.baseManifestHash})({action:'write',path:documentPath,content:'B 同舟成果'});
 const proposal=store.propose(copy.copyId),input={copyId:copy.copyId,proposalHash:proposal.proposalHash,ownerId,confirmation:'WRITE_BACK' as const};
 const captured=()=>store.recoveryLocations(copy.copyId).filter(item=>existsSync(join(item.directory,'captured'))).map(item=>readFileSync(join(item.directory,'captured'),'utf8'));
 return {root,original,file,privateRoot,ownerId,deviceId,store,copy,proposal,input,captured,text:()=>readFileSync(file,'utf8')};
}

describe.runIf(process.platform==='darwin')('original preservation under unrelated editor saves (actual native helper)',()=>{
 it('captures and restores a save made after the final preliminary read, and refuses to report applied',()=>{
  let file='';const f=fixture({fault:point=>{if(point==='file-prepared')writeFileSync(file,'C 外部刚保存');}});file=f.file;
  expect(()=>f.store.confirmWriteback(f.input)).toThrow('外部修改');expect(f.text()).toBe('C 外部刚保存');
  expect(f.store.publicCopy(f.copy.copyId).state).toBe('recovery_required');
  expect(()=>f.store.confirmWriteback(f.input)).toThrow('非终态');
  expect(()=>f.store.recover(f.copy.copyId)).toThrow('外部修改');expect(f.text()).toBe('C 外部刚保存');
  expect(f.store.listCopies()).toHaveLength(1);
 });
 it('refuses a substituted original root between the final read and binding the parent descriptor',()=>{
  let original='',moved='';const f=fixture({fault:point=>{if(point==='file-binding'){renameSync(original,moved);mkdirSync(original,{mode:0o700});writeFileSync(join(original,'中文 稿.md'),'A 原件',{mode:0o600});}}});
  original=f.original;moved=join(f.root,'移走的真正原目录');
  expect(()=>f.store.confirmWriteback(f.input)).toThrow('身份已变化');
  expect(readFileSync(join(moved,'中文 稿.md'),'utf8')).toBe('A 原件');expect(f.text()).toBe('A 原件');
  expect(readdirSync(original).some(name=>name.startsWith('.tongzhou-preserve-'))).toBe(false);
  expect(f.store.publicCopy(f.copy.copyId).state).toBe('recovery_required');
 });
 it('retains the original inode for a late save through an editor descriptor after publication',()=>{
  let fd=-1;const f=fixture({fault:point=>{if(point==='file-applied'){ftruncateSync(fd,0);writeSync(fd,'C 旧窗口迟到保存',0,'utf8');}}});
  fd=openSync(f.file,'r+');try{expect(f.store.confirmWriteback(f.input)).toMatchObject({state:'applied',duplicate:false});}finally{closeSync(fd);}
  expect(f.text()).toBe('B 同舟成果');expect(f.captured()).toContain('C 旧窗口迟到保存');
  expect(f.store.confirmWriteback(f.input)).toMatchObject({duplicate:true});expect(f.captured()).toContain('C 旧窗口迟到保存');
 });
 it('retains unknown state when a nested parent is moved after binding, rather than accepting replacement A as rolled back',()=>{
  let parent='',moved='';const f=fixture({fault:point=>{if(point==='file-prepared'){renameSync(parent,moved);mkdirSync(parent,{mode:0o700});writeFileSync(join(parent,'中文 稿.md'),'A 原件',{mode:0o600});}}},'子目录/中文 稿.md');
  parent=dirname(f.file);moved=join(f.original,'移走的子目录');
  expect(()=>f.store.confirmWriteback(f.input)).toThrow('父目录');expect(f.text()).toBe('A 原件');expect(readFileSync(join(moved,'中文 稿.md'),'utf8')).toBe('B 同舟成果');
  expect(f.store.publicCopy(f.copy.copyId).state).toBe('recovery_required');expect(()=>f.store.recover(f.copy.copyId)).toThrow('身份已变化');
  expect(()=>f.store.recoveryLocations(f.copy.copyId)).toThrow('身份已变化');
  expect(f.store.publicCopy(f.copy.copyId).state).toBe('recovery_required');expect(readFileSync(join(moved,'中文 稿.md'),'utf8')).toBe('B 同舟成果');
 });
 it('allows read-only inspection of captured originals when an unrelated symlink occupies the target',()=>{
  const f=fixture({fault:point=>{if(point==='file-applied')throw new InterruptedWorkspaceWriteback('合成中断');}});expect(()=>f.store.confirmWriteback(f.input)).toThrow();
  const location=f.store.recoveryLocations(f.copy.copyId)[0],outside=join(f.root,'未授权原件.md');writeFileSync(outside,'C 未授权文件',{mode:0o600});unlinkSync(f.file);symlinkSync(outside,f.file);
  expect(f.store.recoveryLocations(f.copy.copyId)[0]).toEqual(location);
  const observed=inspectWorkspacePreservation(f.original,'中文 稿.md',location.operationId);expect(observed.targetFile).toEqual({unsafe:true});
  expect(observed.capturedFile&&!observed.capturedFile.unsafe&&observed.capturedFile.content.toString('utf8')).toBe('A 原件');
  expect(()=>f.store.recover(f.copy.copyId)).toThrow('链接');expect(readFileSync(outside,'utf8')).toBe('C 未授权文件');
 });
 it('explicitly cancels a synthetic missing terminal checkpoint with a new durable recovery identity',()=>{
  const f=fixture({fault:point=>{if(point==='file-applied')throw new InterruptedWorkspaceWriteback('合成中断');}});expect(()=>f.store.confirmWriteback(f.input)).toThrow();
  const location=f.store.recoveryLocations(f.copy.copyId)[0];unlinkSync(join(location.directory,'complete.json'));
  // Synthetic checkpoint removal exercises integration only; the separate
  // native tests must supply actual syscall-interruption evidence.
  expect(f.store.recover(f.copy.copyId)).toMatchObject({state:'rolled_back'});expect(f.text()).toBe('A 原件');
  const intent=JSON.parse(readFileSync(join(f.privateRoot,`intent-${f.copy.copyId}.json`),'utf8'));expect(intent.operations[0].rollbackIds).toEqual([]);
  expect(intent.recoveries).toHaveLength(1);expect(intent.recoveries[0]).toMatchObject({sourceId:location.operationId,stage:'complete'});
  expect(f.store.recoveryLocations(f.copy.copyId)).toHaveLength(2);
  expect(f.store.recover(f.copy.copyId)).toMatchObject({state:'rolled_back'});expect(f.store.recoveryLocations(f.copy.copyId)).toHaveLength(2);
 });
 it('uses the same no-overwrite protection for explicit rollback when an editor saves at its last-read gap',()=>{
  const f=fixture({fault:point=>{if(point==='file-applied')throw new InterruptedWorkspaceWriteback('合成中断');}});
  expect(()=>f.store.confirmWriteback(f.input)).toThrow('合成中断');expect(f.text()).toBe('B 同舟成果');
  const reopened=new LocalWorkspaceStore(f.privateRoot,{ownerId:f.ownerId,deviceId:f.deviceId,fault:point=>{if(point==='rollback-prepared')writeFileSync(f.file,'C 恢复时新保存');}});
  expect(()=>reopened.recover(f.copy.copyId)).toThrow('外部修改');expect(f.text()).toBe('C 恢复时新保存');
  expect(reopened.publicCopy(f.copy.copyId).state).toBe('recovery_required');expect(f.captured()).toContain('A 原件');
 });
 it('restores a historical v1 intent through preservation without replaying an old replace algorithm',()=>{
  const f=fixture({fault:point=>{if(point==='file-applied')throw new InterruptedWorkspaceWriteback('合成中断');}});
  expect(()=>f.store.confirmWriteback(f.input)).toThrow('合成中断');
  const path=join(f.privateRoot,`intent-${f.copy.copyId}.json`),intent=JSON.parse(readFileSync(path,'utf8'));
  intent.version=1;delete intent.operations;delete intent.begunOperationIds;delete intent.recoveries;writeFileSync(path,JSON.stringify(intent),{mode:0o600});
  expect(LocalWorkspaceStore.openExisting(f.privateRoot,f.deviceId).recover(f.copy.copyId)).toMatchObject({state:'rolled_back'});
  expect(f.text()).toBe('A 原件');expect(JSON.parse(readFileSync(path,'utf8')).version).toBe(3);
  expect(f.captured()).toContain('B 同舟成果');
 });
 it('persists exact operation IDs before touching originals and never reuses them on rollback',()=>{
  const f=fixture({fault:point=>{if(point==='file-applied')throw new InterruptedWorkspaceWriteback('合成中断');}});
  expect(()=>f.store.confirmWriteback(f.input)).toThrow();const path=join(f.privateRoot,`intent-${f.copy.copyId}.json`),before=JSON.parse(readFileSync(path,'utf8'));
  expect(before.version).toBe(3);expect(before.operations).toHaveLength(1);expect(before.operations[0].parentIdentity).toMatch(/^\d+:\d+$/);
  expect(f.store.recover(f.copy.copyId)).toMatchObject({state:'rolled_back'});const after=JSON.parse(readFileSync(path,'utf8'));
  expect(after.operations[0].applyId).toBe(before.operations[0].applyId);expect(after.operations[0].rollbackIds).toHaveLength(1);
  expect(after.operations[0].rollbackIds[0]).not.toBe(after.operations[0].applyId);expect(f.captured()).toEqual(expect.arrayContaining(['A 原件','B 同舟成果']));
  expect(readdirSync(f.privateRoot).filter(name=>name.startsWith('writeback-draft-'))).toEqual([]);
 });
 it('retires a begun operation even when its helper has not created a bucket yet',()=>{
  const f=fixture({fault:point=>{if(point==='file-prepared')throw new InterruptedWorkspaceWriteback('启动前中断');}});
  expect(()=>f.store.confirmWriteback(f.input)).toThrow('启动前中断');expect(f.text()).toBe('A 原件');expect(f.store.recoveryLocations(f.copy.copyId)).toEqual([]);
  const path=join(f.privateRoot,`intent-${f.copy.copyId}.json`),before=JSON.parse(readFileSync(path,'utf8'));
  expect(before.begunOperationIds).toEqual([before.operations[0].applyId]);
  expect(f.store.recover(f.copy.copyId)).toMatchObject({state:'rolled_back'});expect(f.text()).toBe('A 原件');
  const source=inspectWorkspacePreservation(f.original,'中文 稿.md',before.operations[0].applyId);
  expect(source).toMatchObject({retired:true,terminal:false,inactive:true});expect(source.recoveryContext?.recoveryOperationId).toBe(JSON.parse(readFileSync(path,'utf8')).recoveries[0].id);
 });
 it('conservatively migrates a v2 begun-but-absent operation during explicit recovery',()=>{
  const f=fixture({fault:point=>{if(point==='file-prepared')throw new InterruptedWorkspaceWriteback('启动前中断');}});expect(()=>f.store.confirmWriteback(f.input)).toThrow();
  const path=join(f.privateRoot,`intent-${f.copy.copyId}.json`),intent=JSON.parse(readFileSync(path,'utf8'));intent.version=2;delete intent.begunOperationIds;delete intent.recoveries;writeFileSync(path,JSON.stringify(intent),{mode:0o600});
  expect(f.store.recover(f.copy.copyId)).toMatchObject({state:'rolled_back'});expect(f.text()).toBe('A 原件');
  const migrated=JSON.parse(readFileSync(path,'utf8'));expect(migrated.version).toBe(3);expect(migrated.recoveries).toHaveLength(1);
 });
 it.each([false,true])('can explicitly retire an early bucket with lock-created=%s before the first checkpoint',lockCreated=>{
  const f=fixture({fault:point=>{if(point==='file-prepared')throw new InterruptedWorkspaceWriteback('启动前中断');}});expect(()=>f.store.confirmWriteback(f.input)).toThrow();
  const intentPath=join(f.privateRoot,`intent-${f.copy.copyId}.json`),intent=JSON.parse(readFileSync(intentPath,'utf8')),id=intent.operations[0].applyId;
  const bucket=join(f.original,`.tongzhou-preserve-${id}`);mkdirSync(bucket,{mode:0o700});if(lockCreated)writeFileSync(join(bucket,'operation.lock'),'',{mode:0o600});
  // This is an early-state integration fixture; real delayed C54 processes
  // before/after lock creation are separately exercised by native tests.
  expect(f.store.recover(f.copy.copyId)).toMatchObject({state:'rolled_back'});expect(f.text()).toBe('A 原件');
  expect(inspectWorkspacePreservation(f.original,'中文 稿.md',id)).toMatchObject({retired:true,inactive:true});
 });
 it('does not infer recovery from matching original bytes after a restoration itself was recorded but not completed',()=>{
  const f=fixture({fault:point=>{if(point==='file-prepared')throw new InterruptedWorkspaceWriteback('启动前中断');}});expect(()=>f.store.confirmWriteback(f.input)).toThrow();
  const path=join(f.privateRoot,`intent-${f.copy.copyId}.json`),intent=JSON.parse(readFileSync(path,'utf8'));
  intent.recoveries=[{id:randomUUID(),sourceId:intent.operations[0].applyId,path:'中文 稿.md',beforeHash:intent.changes[0].beforeHash,afterHash:intent.changes[0].afterHash,mode:0o600,stage:'unknown'}];writeFileSync(path,JSON.stringify(intent),{mode:0o600});
  expect(()=>f.store.recover(f.copy.copyId)).toThrow('恢复操作本身待核实');expect(f.text()).toBe('A 原件');expect(f.store.recoveryLocations(f.copy.copyId)).toEqual([]);
  expect(f.store.publicCopy(f.copy.copyId).state).toBe('recovery_required');expect(JSON.parse(readFileSync(path,'utf8'))).toEqual(intent);
 });
 it('preserves a late old-descriptor edit and refuses to recover that changed captured inode',()=>{
  const f=fixture({fault:point=>{if(point==='file-applied')throw new InterruptedWorkspaceWriteback('中断');}}),fd=openSync(f.file,'r+');
  try{expect(()=>f.store.confirmWriteback(f.input)).toThrow();ftruncateSync(fd,0);writeSync(fd,'C 中断后旧窗口保存',0,'utf8');}finally{closeSync(fd);}
  expect(()=>f.store.recover(f.copy.copyId)).toThrow('状态待核实');expect(f.text()).toBe('B 同舟成果');expect(f.captured()).toContain('C 中断后旧窗口保存');
  expect(f.store.recoveryLocations(f.copy.copyId)).toHaveLength(1);
 });
});

it.runIf(process.platform!=='darwin')('keeps originals and copies when this OS lacks the verified native writeback primitive',()=>{
 const f=fixture();expect(()=>f.store.confirmWriteback(f.input)).toThrow('此系统');expect(f.text()).toBe('A 原件');
 expect(f.store.publicCopy(f.copy.copyId).state).toBe('proposed');expect(existsSync(join(f.privateRoot,`intent-${f.copy.copyId}.json`))).toBe(false);
});
