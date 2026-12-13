import {describe,it,expect} from 'vitest';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,existsSync,symlinkSync,realpathSync,readdirSync,chmodSync,linkSync,lstatSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {LocalWorkspaceStore,InterruptedWorkspaceWriteback,type LocalWorkspaceOptions} from '../apps/worker/src/local-workspace.js';
import {workspacePath,validateLocalDirectoryPath} from '../apps/worker/src/local-workspace-paths.js';
import {localWorkspaceCopySchema,localWorkspaceBindingSchema} from '../packages/contracts/src/local-workspace.js';
import {macWorkspaceDialog,windowsWorkspaceDialog} from '../scripts/local-workspace-dialog.js';

function fixture(options:Partial<LocalWorkspaceOptions>={}){
 const root=realpathSync(mkdtempSync(join(tmpdir(),'relay-本机 空格-'))),original=join(root,'原目录 空格'),copies=join(root,'选定 副本根'),privateDirectory=join(root,'私有登记');for(const path of [original,copies,privateDirectory])mkdirSync(path,{mode:0o700});
 mkdirSync(join(original,'资料 子目录'));writeFileSync(join(original,'资料 子目录','说明 文稿.md'),'原始正文');writeFileSync(join(original,'保留.md'),'只读原值');
 const identity={ownerId:'owner',deviceId:randomUUID()},store=new LocalWorkspaceStore(privateDirectory,{...identity,...options});
 const files=[{path:'保留.md',writable:false},{path:'资料 子目录/说明 文稿.md',writable:true},{path:'新增 文稿.md',writable:true}];
 const register=()=>store.register({originalDirectory:original,copyRoot:copies,files});
 return {root,original,copies,privateDirectory,store,identity,files,register,close:()=>rmSync(root,{recursive:true,force:true})};
}
function change(f:ReturnType<typeof fixture>){const binding=f.register(),copy=f.store.createCopy(binding.bindingId),tool=f.store.tools(copy.copyId,f.identity.ownerId,{baseManifestHash:copy.baseManifestHash,files:copy.files});tool({action:'write',path:'资料 子目录/说明 文稿.md',content:'修改正文'});tool({action:'write',path:'新增 文稿.md',content:'新增正文'});return {binding,copy,tool};}
const originalText=(f:ReturnType<typeof fixture>)=>readFileSync(join(f.original,'资料 子目录/说明 文稿.md'),'utf8');

describe('local-only workspace selection and immutable manifest',()=>{
 it('copies only selected files with Chinese names/spaces, without initializing a non-Git folder or writing originals',()=>{const f=fixture();try{
  mkdirSync(join(f.original,'node_modules'));writeFileSync(join(f.original,'node_modules','secret'),'sk-nevercopythiscredential');writeFileSync(join(f.original,'.env'),'SECRET=hidden');
  const {binding,copy,tool}=change(f),directory=f.store.localDirectory(copy.copyId);expect(copy.kind).toBe('copy');expect(existsSync(join(directory,'.git'))).toBe(false);expect(existsSync(join(directory,'node_modules'))).toBe(false);expect(existsSync(join(directory,'.env'))).toBe(false);expect(originalText(f)).toBe('原始正文');expect(existsSync(join(f.original,'新增 文稿.md'))).toBe(false);
  expect(JSON.stringify(binding)).not.toContain(f.root);expect(JSON.stringify(copy)).not.toContain(f.root);expect(localWorkspaceCopySchema.safeParse({...copy,directory:f.original}).success).toBe(false);expect(localWorkspaceBindingSchema.safeParse({...binding,originalDirectory:f.original}).success).toBe(false);
  const read=tool({action:'read',path:'资料 子目录/说明 文稿.md'}) as any;expect(read.result.content).toBe('修改正文');expect(read.manifest.find((e:any)=>e.path==='资料 子目录/说明 文稿.md').hash).not.toBe(copy.manifest.find(e=>e.path==='资料 子目录/说明 文稿.md')!.hash);
  expect(()=>f.store.createCopy(binding.bindingId)).toThrow('非终态');expect(()=>f.register()).toThrow('已有本机登记');
 }finally{f.close();}});
 it('creates a real detached worktree from an existing Git repository and preserves dirty selected originals',()=>{const f=fixture();try{
  const git=(args:string[])=>{const result=spawnSync('git',['-C',f.original,...args],{encoding:'utf8'});expect(result.status,result.stderr).toBe(0);return result.stdout.trim();};git(['init','-q']);git(['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','add','.']);git(['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','fixture']);
  writeFileSync(join(f.original,'资料 子目录/说明 文稿.md'),'未提交原值');writeFileSync(join(f.original,'.env'),'secret-not-selected');
  const binding=f.register(),copy=f.store.createCopy(binding.bindingId),directory=f.store.localDirectory(copy.copyId);expect(copy.kind).toBe('git-worktree');expect(existsSync(join(directory,'.git'))).toBe(true);expect(readFileSync(join(directory,'资料 子目录/说明 文稿.md'),'utf8')).toBe('未提交原值');expect(existsSync(join(directory,'.env'))).toBe(false);if(process.platform!=='win32')expect(lstatSync(directory).mode&0o777).toBe(0o700);expect(spawnSync('git',['-C',directory,'rev-parse','HEAD'],{encoding:'utf8'}).stdout.trim()).toBe(git(['rev-parse','HEAD']));expect(git(['worktree','list','--porcelain'])).toContain(directory);
 }finally{f.close();}});
 it('supports selecting an existing Git subdirectory and an unborn repository fails without initializing or writing originals',()=>{const f=fixture();try{
  spawnSync('git',['-C',f.original,'init','-q']);spawnSync('git',['-C',f.original,'add','.']);spawnSync('git',['-C',f.original,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','fixture']);
  const nested=f.store.register({originalDirectory:join(f.original,'资料 子目录'),copyRoot:f.copies,files:[{path:'说明 文稿.md',writable:true}]});const copy=f.store.createCopy(nested.bindingId);expect(copy.kind).toBe('git-worktree');expect(readFileSync(join(f.store.localDirectory(copy.copyId),'说明 文稿.md'),'utf8')).toBe('原始正文');
  const other=join(f.root,'未提交Git');mkdirSync(other);writeFileSync(join(other,'稿.md'),'原稿');spawnSync('git',['-C',other,'init','-q']);const binding=f.store.register({originalDirectory:other,copyRoot:f.copies,files:[{path:'稿.md',writable:true}]});expect(()=>f.store.createCopy(binding.bindingId)).toThrow('Git操作');expect(readFileSync(join(other,'稿.md'),'utf8')).toBe('原稿');
 }finally{f.close();}});
 it('binds the private store to both owner and device and rejects foreign task scope',()=>{const f=fixture();try{
  const binding=f.register(),copy=f.store.createCopy(binding.bindingId);expect(()=>new LocalWorkspaceStore(f.privateDirectory,{...f.identity,ownerId:'other'})).toThrow('另一账号');expect(()=>LocalWorkspaceStore.openExisting(f.privateDirectory,randomUUID())).toThrow('另一设备');
  expect(()=>f.store.publicBinding(binding.bindingId,'other')).toThrow('所有者');expect(()=>f.store.tools(copy.copyId,'other',{baseManifestHash:copy.baseManifestHash,files:copy.files})).toThrow('所有者');expect(()=>f.store.tools(copy.copyId,'owner',{baseManifestHash:'0'.repeat(64),files:copy.files})).toThrow('基线');expect(()=>f.store.tools(copy.copyId,'owner',{baseManifestHash:copy.baseManifestHash,files:[{path:'else.md',writable:true}]})).toThrow('白名单');
 }finally{f.close();}});
});

describe('explicit writeback, conflicts and durable recovery',()=>{
 it('requires exact proposal plus owner confirmation, preserves originals until confirmation, and repeated completion is idempotent across restart',()=>{const f=fixture();try{
  const {copy,tool}=change(f),proposal=f.store.propose(copy.copyId);expect(originalText(f)).toBe('原始正文');expect(()=>tool({action:'read',path:'保留.md'})).toThrow('状态');expect(f.store.diff(copy.copyId).map(e=>e.patch).join('\n')).toContain('修改正文');
  const input={copyId:copy.copyId,proposalHash:proposal.proposalHash,ownerId:'owner',confirmation:'WRITE_BACK' as const};expect(()=>f.store.confirmWriteback({...input,ownerId:'other'})).toThrow('所有者');expect(()=>f.store.confirmWriteback({...input,confirmation:'yes' as 'WRITE_BACK'})).toThrow('明确确认');expect(()=>f.store.confirmWriteback({...input,proposalHash:'a'.repeat(64)})).toThrow('成果');
  expect(f.store.confirmWriteback(input)).toMatchObject({state:'applied',duplicate:false});expect(originalText(f)).toBe('修改正文');expect(readFileSync(join(f.original,'新增 文稿.md'),'utf8')).toBe('新增正文');expect(readFileSync(join(f.original,'保留.md'),'utf8')).toBe('只读原值');
  const reopened=LocalWorkspaceStore.openExisting(f.privateDirectory,f.identity.deviceId);expect(reopened.confirmWriteback(input)).toMatchObject({state:'applied',duplicate:true});expect(readdirSync(f.privateDirectory).some(name=>name.startsWith('intent-'))).toBe(true);
 }finally{f.close();}});
 it('rejects an external change to any original before writing and preserves it during conflict recovery',()=>{const f=fixture();try{
  const {copy}=change(f),proposal=f.store.propose(copy.copyId);writeFileSync(join(f.original,'保留.md'),'外部修改');expect(()=>f.store.confirmWriteback({copyId:copy.copyId,proposalHash:proposal.proposalHash,ownerId:'owner',confirmation:'WRITE_BACK'})).toThrow('外部修改');expect(originalText(f)).toBe('原始正文');expect(existsSync(join(f.original,'新增 文稿.md'))).toBe(false);expect(()=>f.store.createCopy(copy.bindingId)).toThrow('非终态');expect(f.store.recover(copy.copyId).state).toBe('rolled_back');expect(readFileSync(join(f.original,'保留.md'),'utf8')).toBe('外部修改');
 }finally{f.close();}});
 it('keeps the durable original backup after interruption and explicitly recovers both replaced and newly created files',()=>{let writes=0;const f=fixture({fault:point=>{if(point==='file-applied'&&++writes===2)throw new InterruptedWorkspaceWriteback('模拟中断');}});try{
  const {copy}=change(f),proposal=f.store.propose(copy.copyId);expect(()=>f.store.confirmWriteback({copyId:copy.copyId,proposalHash:proposal.proposalHash,ownerId:'owner',confirmation:'WRITE_BACK'})).toThrow('模拟中断');expect(f.store.publicCopy(copy.copyId).state).toBe('recovery_required');expect(originalText(f)).toBe('修改正文');expect(existsSync(join(f.original,'新增 文稿.md'))).toBe(true);
  const reopened=LocalWorkspaceStore.openExisting(f.privateDirectory,f.identity.deviceId);expect(reopened.recover(copy.copyId).state).toBe('rolled_back');expect(originalText(f)).toBe('原始正文');expect(existsSync(join(f.original,'新增 文稿.md'))).toBe(false);expect(reopened.recover(copy.copyId).state).toBe('rolled_back');
 }finally{f.close();}});
 it('recovers after a real child process exits mid-write and stale lock, using persisted intent instead of retrying',()=>{const f=fixture();try{
  const {copy}=change(f),proposal=f.store.propose(copy.copyId),script=join(f.root,'crash.mjs');
  writeFileSync(script,`import {LocalWorkspaceStore} from ${JSON.stringify(pathToFileURL(resolve('apps/worker/src/local-workspace.ts')).href)};
const [directory,ownerId,deviceId,copyId,proposalHash]=process.argv.slice(2);
const store=new LocalWorkspaceStore(directory,{ownerId,deviceId,fault:point=>{if(point==='file-applied')process.exit(73);}});
store.confirmWriteback({copyId,proposalHash,ownerId,confirmation:'WRITE_BACK'});`);
  const child=spawnSync(process.execPath,['--import','tsx',script,f.privateDirectory,f.identity.ownerId,f.identity.deviceId,copy.copyId,proposal.proposalHash],{encoding:'utf8',timeout:10000});expect(child.status,child.stderr).toBe(73);expect(readdirSync(f.privateDirectory).some(name=>name.startsWith('lock-'))).toBe(true);expect(f.store.publicCopy(copy.copyId).state).toBe('applying');
  expect(f.store.recover(copy.copyId).state).toBe('rolled_back');expect(originalText(f)).toBe('原始正文');expect(existsSync(join(f.original,'新增 文稿.md'))).toBe(false);expect(readdirSync(f.privateDirectory).some(name=>name.startsWith('lock-'))).toBe(false);
 }finally{f.close();}});
 it('a second process cannot write back while the original owner process holds the same directory lock',()=>{
  let competing:ReturnType<typeof spawnSync>|undefined;
  let input:{copyId:string;proposalHash:string;ownerId:string;confirmation:'WRITE_BACK'};
  const f=fixture({fault:point=>{if(point!=='intent-persisted')return;
   const script=join(f.root,'competing-writeback.mjs');
   writeFileSync(script,`import {LocalWorkspaceStore} from ${JSON.stringify(pathToFileURL(resolve('apps/worker/src/local-workspace.ts')).href)};\nconst [directory,ownerId,deviceId,copyId,proposalHash]=process.argv.slice(2);\nconst store=new LocalWorkspaceStore(directory,{ownerId,deviceId});\ntry {store.confirmWriteback({copyId,proposalHash,ownerId,confirmation:'WRITE_BACK'});process.exitCode=74;}catch(error){if(!error.message.includes('非终态操作'))throw error;process.exitCode=73;}`);
   competing=spawnSync(process.execPath,['--import','tsx',script,f.privateDirectory,f.identity.ownerId,f.identity.deviceId,input.copyId,input.proposalHash],{encoding:'utf8',timeout:10000});
   expect(competing.status,competing.stderr?.toString()).toBe(73);
   expect(originalText(f)).toBe('原始正文');expect(existsSync(join(f.original,'新增 文稿.md'))).toBe(false);
  }});
  try{const {copy}=change(f),proposal=f.store.propose(copy.copyId);input={copyId:copy.copyId,proposalHash:proposal.proposalHash,ownerId:'owner',confirmation:'WRITE_BACK'};
   expect(f.store.confirmWriteback(input)).toMatchObject({state:'applied',duplicate:false});expect(competing).toBeTruthy();expect(originalText(f)).toBe('修改正文');
   expect(f.store.confirmWriteback(input)).toMatchObject({state:'applied',duplicate:true});
  }finally{f.close();}
 });
 it('automatically rolls back a normal failure, while an external edit after interruption blocks recovery without overwriting it',()=>{
  const f=fixture({fault:point=>{if(point==='file-applied')throw Error('磁盘异常');}});try{const {copy}=change(f),proposal=f.store.propose(copy.copyId);expect(()=>f.store.confirmWriteback({copyId:copy.copyId,proposalHash:proposal.proposalHash,ownerId:'owner',confirmation:'WRITE_BACK'})).toThrow('磁盘异常');expect(f.store.publicCopy(copy.copyId).state).toBe('rolled_back');expect(originalText(f)).toBe('原始正文');}finally{f.close();}
  const g=fixture({fault:point=>{if(point==='file-applied')throw new InterruptedWorkspaceWriteback('模拟中断');}});try{const {copy}=change(g),proposal=g.store.propose(copy.copyId);expect(()=>g.store.confirmWriteback({copyId:copy.copyId,proposalHash:proposal.proposalHash,ownerId:'owner',confirmation:'WRITE_BACK'})).toThrow('模拟中断');writeFileSync(join(g.original,'新增 文稿.md'),'外部新写');expect(()=>g.store.recover(copy.copyId)).toThrow('外部修改');expect(readFileSync(join(g.original,'新增 文稿.md'),'utf8')).toBe('外部新写');expect(g.store.publicCopy(copy.copyId).state).toBe('recovery_required');}finally{g.close();}
 });
 it('recovers the gap after intent persistence and rejects altered frozen copy content',()=>{const f=fixture({fault:point=>{if(point==='intent-persisted')throw new InterruptedWorkspaceWriteback('意图后中断');}});try{
  const {copy}=change(f),proposal=f.store.propose(copy.copyId);expect(()=>f.store.confirmWriteback({copyId:copy.copyId,proposalHash:proposal.proposalHash,ownerId:'owner',confirmation:'WRITE_BACK'})).toThrow('意图后');expect(originalText(f)).toBe('原始正文');expect(f.store.recover(copy.copyId).state).toBe('rolled_back');
 }finally{f.close();}
 const g=fixture();try{const {copy}=change(g),proposal=g.store.propose(copy.copyId);writeFileSync(join(g.store.localDirectory(copy.copyId),'新增 文稿.md'),'确认后改动');expect(()=>g.store.confirmWriteback({copyId:copy.copyId,proposalHash:proposal.proposalHash,ownerId:'owner',confirmation:'WRITE_BACK'})).toThrow('成果已变化');expect(originalText(g)).toBe('原始正文');}finally{g.close();}});
});

describe('path and runtime boundaries',()=>{
 it('rejects traversal, hidden credentials, caches, Windows aliases/ADS and preserves Unicode/space names and custom local drives',()=>{
  for(const path of ['../escape.md','a/../../x','/absolute.md','C:\\escape.md','a\\b.md','.env','a/.git/config','node_modules/index.js','src/id_rsa','src/token.pem','vendor/a.ts','a/CON.md','a/file.md:stream','a/trailing.','a/line\n.md'])expect(()=>workspacePath(path),path).toThrow();
  expect(workspacePath('资料 空格/页面 文稿.md')).toBe('资料 空格/页面 文稿.md');expect(validateLocalDirectoryPath('E:\\我的工程 空格\\项目','win32')).toBe('E:\\我的工程 空格\\项目');for(const path of ['E:\\','\\\\server\\share','E:\\x:stream','E:\\x\\..\\y','E:\\x\\NUL'])expect(()=>validateLocalDirectoryPath(path,'win32')).toThrow();
 });
 it('rejects source/copy roots overlap, source symlinks, hard links, and symlink replacements inside the work copy',()=>{const f=fixture();try{
  expect(()=>f.store.register({originalDirectory:f.original,copyRoot:join(f.original,'资料 子目录'),files:f.files})).toThrow('分开');symlinkSync(join(f.original,'资料 子目录'),join(f.original,'链接'),'dir');expect(()=>f.store.register({originalDirectory:join(f.original,'链接'),copyRoot:f.copies,files:[{path:'说明 文稿.md',writable:true}]})).toThrow('符号链接');
  linkSync(join(f.original,'保留.md'),join(f.original,'硬链接.md'));expect(()=>f.store.register({originalDirectory:f.original,copyRoot:f.copies,files:[{path:'硬链接.md',writable:true}]})).toThrow('链接');rmSync(join(f.original,'硬链接.md'));
  const {copy,tool}=change(f),directory=f.store.localDirectory(copy.copyId);rmSync(join(directory,'资料 子目录'),{recursive:true});symlinkSync(join(f.original,'资料 子目录'),join(directory,'资料 子目录'),'dir');expect(()=>tool({action:'write',path:'资料 子目录/说明 文稿.md',content:'逃逸'})).toThrow('符号链接');expect(originalText(f)).toBe('原始正文');
 }finally{f.close();}});
 it('rejects writes outside the fixed whitelist, read-only changes, binary/secrets, and document test commands',()=>{const f=fixture();try{
  const binding=f.register(),copy=f.store.createCopy(binding.bindingId),tool=f.store.tools(copy.copyId,'owner',{baseManifestHash:copy.baseManifestHash,files:copy.files});for(const args of [{action:'write',path:'other.md',content:'bad'},{action:'write',path:'保留.md',content:'bad'},{action:'write',path:'新增 文稿.md',content:'abc\0def'},{action:'write',path:'新增 文稿.md',content:'sk-1234567890secretvalue'},{action:'test'},{action:'read',path:'../outside'},{action:'write',path:'新增 文稿.md',content:'x',directory:f.original}])expect(()=>tool(args)).toThrow();
  writeFileSync(join(f.store.localDirectory(copy.copyId),'保留.md'),'外部篡改');expect(()=>f.store.propose(copy.copyId)).toThrow('只读文件');expect(readFileSync(join(f.original,'保留.md'),'utf8')).toBe('只读原值');
 }finally{f.close();}});
 it('refuses insecure private storage and never invokes native dialogs during tests',()=>{const f=fixture();try{if(process.platform!=='win32'){chmodSync(f.privateDirectory,0o755);expect(()=>LocalWorkspaceStore.openExisting(f.privateDirectory,f.identity.deviceId)).toThrow('仅当前系统用户');chmodSync(f.privateDirectory,0o700);}expect(macWorkspaceDialog).toContain('choose folder');expect(windowsWorkspaceDialog).toContain('FolderBrowserDialog');}finally{f.close();}});
});

it.runIf(process.platform!=='win32')('an external permission change is a writeback conflict and is never silently reset',()=>{const f=fixture();try{
 const {copy}=change(f),proposal=f.store.propose(copy.copyId),path=join(f.original,'资料 子目录/说明 文稿.md');chmodSync(path,0o444);expect(()=>f.store.confirmWriteback({copyId:copy.copyId,proposalHash:proposal.proposalHash,ownerId:'owner',confirmation:'WRITE_BACK'})).toThrow('外部修改');expect(originalText(f)).toBe('原始正文');expect(existsSync(join(f.original,'新增 文稿.md'))).toBe(false);
 }finally{f.close();}});

it.runIf(process.platform!=='win32')('writeback preserves the exact original mode despite the process umask',()=>{const f=fixture();try{
 const path=join(f.original,'资料 子目录/说明 文稿.md');chmodSync(path,0o664);const {copy}=change(f),proposal=f.store.propose(copy.copyId);f.store.confirmWriteback({copyId:copy.copyId,proposalHash:proposal.proposalHash,ownerId:'owner',confirmation:'WRITE_BACK'});expect(lstatSync(path).mode&0o777).toBe(0o664);
 }finally{f.close();}});
