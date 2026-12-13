import {afterEach,describe,it,expect} from 'vitest';
import {mkdtemp,mkdir,readFile,writeFile,rm,lstat,symlink,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import fs from 'node:fs';
import cp from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {configurationAdapters,editAgentConfiguration,configureAgent,resolveAgentConfiguration} from '../apps/server/src/agent-config-adapters.mjs';
import {syntheticDeepSeekRuntime,syntheticDeepSeekProfile} from './fixtures/deepseek-runtime.js';
const folders:string[]=[];
const native=it.runIf(process.platform==='darwin');
// Recovery intentionally retires the synthetic old bucket as 0500. Only this
// test's exact temporary tree is made removable after its assertions finish.
async function removable(path:string){for(const name of await fs.promises.readdir(path)){const entry=join(path,name),st=await lstat(entry);if(st.isDirectory()&&!st.isSymbolicLink()){await fs.promises.chmod(entry,0o700);await removable(entry);}}}
afterEach(async()=>{for(const p of folders.splice(0)){await removable(p);await rm(p,{recursive:true,force:true});}});
async function fixture(target:string,text?:string){
 const home=await realpath(await mkdtemp(join(tmpdir(),'同舟 配置恢复-')));folders.push(home);
 const a=configurationAdapters.find(v=>v.id===target)!;const file=join(home,...a.path),journalRoot=join(home,'同舟 私有记录');
 await mkdir(dirname(file),{recursive:true});await mkdir(journalRoot,{mode:0o700});
 if(text!==undefined)await writeFile(file,text,{mode:0o600});
 if(a.profileRequired)syntheticDeepSeekProfile(home);
 const options={target,origin:'http://127.0.0.1:4319',clientId:randomUUID(),identityPath:join(home,'身份.json'),clientPath:join(home,'同舟 客户端.mjs'),journalRoot,home,env:{},...(a.profileRequired?{profilePath:home,runtimeManifestPath:syntheticDeepSeekRuntime(join(home,'安装 程序'))}:{})};
 return {home,file,journalRoot,options,run:(rest:any={})=>configureAgent({...options,...rest})};
}
describe('owned Agent configuration adapters',()=>{
 it('does not accept a Windows backend supplied as ordinary configuration data',async()=>{
  const f=await fixture('codex','model="SYNTHETIC-KEEP"\n');
  await expect(f.run({windowsBackend:{kind:'windows',write:()=>{throw Error('SYNTHETIC-MUST-NOT-RUN');}}})).rejects.toMatchObject({diagnosticCode:'TZ_CONFIG_ID'});
  expect(await readFile(f.file,'utf8')).toBe('model="SYNTHETIC-KEEP"\n');expect(fs.readdirSync(f.journalRoot)).toEqual([]);
 });
 it('rejects malformed UTF-8 before treating a vendor configuration as editable text',async()=>{
  const f=await fixture('codex'),bytes=Buffer.concat([Buffer.from('model="SYNTHETIC-'),Buffer.from([0xff]),Buffer.from('"\n')]);
  await writeFile(f.file,bytes);
  await expect(f.run({action:'inspect'})).rejects.toMatchObject({diagnosticCode:'TZ_CONFIG_SYNTAX'});
  expect(await readFile(f.file)).toEqual(bytes);expect(fs.readdirSync(f.journalRoot)).toEqual([]);
 });
 it('rejects a vendor save made during the actual configuration read, retaining the newer bytes',async()=>{
  const old='model="SYNTHETIC-A"\n',next='model="SYNTHETIC-B"\n',f=await fixture('codex',old);
  const open=fs.openSync,read=fs.readSync,readFile=fs.readFileSync;let selected:number|undefined,changed=false;
  const mutate=(fd:unknown)=>{if(fd===selected&&!changed){changed=true;fs.writeFileSync(f.file,next);}};
  fs.openSync=((path:any,...args:any[])=>{const fd=(open as any)(path,...args);if(String(path)===f.file)selected=fd;return fd;}) as typeof fs.openSync;
  fs.readSync=((fd:any,...args:any[])=>{const result=(read as any)(fd,...args);mutate(fd);return result;}) as typeof fs.readSync;
  fs.readFileSync=((fd:any,...args:any[])=>{const result=(readFile as any)(fd,...args);mutate(fd);return result;}) as typeof fs.readFileSync;
  syncBuiltinESMExports();
  try{await expect(f.run({action:'inspect'})).rejects.toMatchObject({diagnosticCode:'TZ_CONFIG_CHANGED'});}
  finally{fs.openSync=open;fs.readSync=read;fs.readFileSync=readFile;syncBuiltinESMExports();}
  expect(changed).toBe(true);expect(await readFile(f.file,'utf8')).toBe(next);expect(fs.readdirSync(f.journalRoot)).toEqual([]);
 });
 it('does not equate adjacent uint64 file identities rounded to the same JavaScript number',async()=>{
  const f=await fixture('codex','model="SYNTHETIC-KEEP"\n'),open=fs.openSync,lstat=fs.lstatSync,fstat=fs.fstatSync,lstatDescriptor=Object.getOwnPropertyDescriptor(fs,'lstatSync')!;let selected:number|undefined;
  const withInode=(st:any,ino:bigint)=>Object.assign(Object.create(Object.getPrototypeOf(st)),st,{ino:typeof st.ino==='bigint'?ino:Number(ino)});
  fs.openSync=((path:any,...args:any[])=>{const fd=(open as any)(path,...args);if(String(path)===f.file)selected=fd;return fd;}) as typeof fs.openSync;
  Object.defineProperty(fs,'lstatSync',{...lstatDescriptor,value:(path:any,...args:any[])=>{const st=(lstat as any)(path,...args);return String(path)===f.file?withInode(st,9007199254740992n):st;}});
  fs.fstatSync=((fd:any,...args:any[])=>{const st=(fstat as any)(fd,...args);return fd===selected?withInode(st,9007199254740993n):st;}) as typeof fs.fstatSync;
  syncBuiltinESMExports();
  try{await expect(f.run({action:'inspect'})).rejects.toMatchObject({diagnosticCode:'TZ_CONFIG_CHANGED'});}
  finally{fs.openSync=open;Object.defineProperty(fs,'lstatSync',lstatDescriptor);fs.fstatSync=fstat;syncBuiltinESMExports();}
  expect(await readFile(f.file,'utf8')).toBe('model="SYNTHETIC-KEEP"\n');expect(fs.readdirSync(f.journalRoot)).toEqual([]);
 });
 it('awaits private-storage approval before reading settings or creating a configuration lock',async()=>{
  const text='model="SYNTHETIC-KEEP"\n',f=await fixture('codex',text);
  let rejectCheck!:(error:Error)=>void,entered=false;
  const gate=new Promise<void>((_,reject)=>{rejectCheck=reject;});
  const promise=f.run({action:'inspect',privacyCheck:async(path:string,directory:boolean)=>{expect(path).toBe(f.journalRoot);expect(directory).toBe(true);entered=true;await gate;}});
  let ended=false;const observed=promise.then(()=>{ended=true;},error=>{ended=true;throw error;});
  await new Promise<void>(resolve=>setImmediate(resolve));expect(entered).toBe(true);expect(ended).toBe(false);
  expect(fs.readdirSync(f.journalRoot)).toEqual([]);expect(await readFile(f.file,'utf8')).toBe(text);
  rejectCheck(Object.assign(Error('SYNTHETIC-STORAGE-DENIED'),{diagnosticCode:'TZ_WINDOWS_STORAGE_PERMISSION_REJECTED'}));
  await expect(observed).rejects.toMatchObject({diagnosticCode:'TZ_WINDOWS_STORAGE_PERMISSION_REJECTED'});
  expect(fs.readdirSync(f.journalRoot)).toEqual([]);expect(await readFile(f.file,'utf8')).toBe(text);
 });
 it('waits for an existing journal audit and closes its own lock when that audit refuses',async()=>{
  const f=await fixture('codex','model="SYNTHETIC-KEEP"\n'),journalPath=join(f.journalRoot,'config-codex.json');
  await writeFile(journalPath,'SYNTHETIC-UNREADABLE-JOURNAL',{mode:0o600});
  let rejectCheck!:(error:Error)=>void,entered=false;
  const gate=new Promise<void>((_,reject)=>{rejectCheck=reject;});
  const promise=f.run({action:'inspect',privacyCheck:async(path:string)=>{if(path===journalPath){entered=true;await gate;}}});
  const observed=promise.catch((error:unknown)=>{throw error;});
  await new Promise<void>(resolve=>setImmediate(resolve));expect(entered).toBe(true);
  expect(fs.existsSync(journalPath+'.lock')).toBe(true);
  rejectCheck(Object.assign(Error('SYNTHETIC-JOURNAL-DENIED'),{diagnosticCode:'TZ_WINDOWS_STORAGE_PERMISSION_REJECTED'}));
  await expect(observed).rejects.toMatchObject({diagnosticCode:'TZ_WINDOWS_STORAGE_PERMISSION_REJECTED'});
  expect(fs.existsSync(journalPath+'.lock')).toBe(false);expect(await readFile(journalPath,'utf8')).toBe('SYNTHETIC-UNREADABLE-JOURNAL');
 });
 native('uses the declared Qoder CN profile in a Chinese/spaced path, preserving the default profile and original settings',async()=>{
  const f=await fixture('qoder-cn','{"model":"default-profile"}'),profile=join(f.home,'自定义 中文 配置'),file=join(profile,'settings.json');
  await mkdir(profile,{mode:0o700});await writeFile(file,'{"model":"custom-profile","theme":"preserved"}',{mode:0o600});
  const env={QODERCN_CONFIG_DIR:profile};expect(resolveAgentConfiguration('qoder-cn',{home:f.home,env}).configPath).toBe(file);
  const first=await f.run({env});expect(first.state).toBe('configured');expect(await readFile(file,'utf8')).toContain(first.entryName);
  expect(await readFile(f.file,'utf8')).toBe('{"model":"default-profile"}');expect((await f.run({env})).unchanged).toBe(true);
  await f.run({env,action:'rollback'});const reverted=await readFile(file,'utf8');expect(reverted).toContain('custom-profile');expect(reverted).toContain('preserved');expect(reverted).not.toContain(first.entryName);
 });
 it('rejects an invalid Qoder CN profile override instead of changing the default profile',async()=>{
  const f=await fixture('qoder-cn','{"model":"keep"}');await expect(f.run({env:{QODERCN_CONFIG_DIR:'../other-profile'}})).rejects.toThrow('自定义配置目录无效');
  expect(await readFile(f.file,'utf8')).toBe('{"model":"keep"}');expect(await import('node:fs/promises').then(fs=>fs.readdir(f.journalRoot))).toEqual([]);
 });
 native.each(configurationAdapters.map(a=>a.id))('%s: one definition maps, repeated configuration preserves identity and unrelated fields',async target=>{
  const text=target==='deepseek-harness'?'# 保留注释\n- id: user-model\n  name: original-model\n  config: {mode: ask}\n':target==='codex'?'# 保留注释\nmodel = "original-model"\n[permissions]\nmode = "ask"\n':target==='hermes'?'# 保留注释\nmodel: original-model\npermissions:\n  mode: ask\n':target==='zcode'?'{"model":"original-model", "mcp":{"other":"preserved","servers":{"other":{"command":"original"}}}}':'{\n // 保留注释\n "model":"original-model", "permissions":{"mode":"ask"},\n}';
  const f=await fixture(target,text),first=await f.run(),content=await readFile(f.file,'utf8');
  expect(content).toContain('original-model');expect(first.state).toBe('configured');
  expect((await f.run()).unchanged).toBe(true);expect(await readFile(f.file,'utf8')).toBe(content);
  expect((await f.run({action:'inspect'})).state).toBe('configured');
  const journal=JSON.parse(await readFile(join(f.journalRoot,`config-${target}.json`),'utf8'));
  expect(JSON.stringify(journal)).not.toContain('original-model');expect(JSON.stringify(journal)).not.toContain('permissions');
  expect(journal.clientId).toBe(f.options.clientId);
 });
 native('failed check restores only owned entry and preserves a concurrent user change',async()=>{
  const f=await fixture('hermes','# 用户设置\nmodel: original\n');
  await expect(f.run({verify:async()=>{const value=await readFile(f.file,'utf8');await writeFile(f.file,value.replace('model: original','model: user-selected'));throw Error('offline');}})).rejects.toThrow('原连接身份保留');
  const after=await readFile(f.file,'utf8');expect(after).toContain('model: user-selected');expect(after).toContain('# 用户设置');expect(after).not.toContain('command:');
  expect(JSON.parse(await readFile(join(f.journalRoot,'config-hermes.json'),'utf8')).state).toBe('rolled-back');
  const operations=fs.readdirSync(f.journalRoot).filter(name=>/^config-operation-[a-f0-9-]+\.json$/.test(name)).map(name=>JSON.parse(fs.readFileSync(join(f.journalRoot,name),'utf8')));
  expect(operations).toHaveLength(2);expect(operations.map(value=>value.operation.kind).sort()).toEqual(['configure','rollback']);
  for(const value of operations){expect(value.operation.recoveryDirectory).toBe(`.tongzhou-preserve-${value.operation.id}`);expect(JSON.stringify(value)).not.toContain('model:');expect(JSON.stringify(value)).not.toContain('user-selected');}
  expect((await f.run()).state).toBe('configured');
 });
 native('does not overwrite a colliding name it did not create',async()=>{
  const f=await fixture('codex','model = "kept"\n'),configured=await f.run();
  await rm(join(f.journalRoot,'config-codex.json'));
  const bytes=await readFile(f.file,'utf8');expect(bytes).toContain(configured.entryName);
  await expect(f.run()).rejects.toThrow('没有同舟管理记录');expect(await readFile(f.file,'utf8')).toBe(bytes);
 });
 native('detects external overwrites; explicit repair and rollback retain surrounding settings',async()=>{
  const f=await fixture('qoder','{"theme":"mine"}');await f.run();
  const bytes=(await readFile(f.file,'utf8')).replace(process.execPath,'user-command');await writeFile(f.file,bytes);
  expect((await f.run({action:'inspect'})).state).toBe('overwritten');
  await expect(f.run()).rejects.toThrow('配置被覆盖');
  await f.run({repair:true});await f.run({action:'rollback'});
  expect(await readFile(f.file,'utf8')).toContain('user-command');expect(await readFile(f.file,'utf8')).toContain('mine');
 });
 it.each(['{"mcpServers":{},"mcpServers":{}}','{"mcpServers":[]}','{"broken":'])('conflict or malformed JSONC stops without changing bytes: %s',async text=>{
  const f=await fixture('qoder',text);await expect(f.run()).rejects.toThrow();expect(await readFile(f.file,'utf8')).toBe(text);
 });
 native('does not replace a configuration changed after writing while a check fails',async()=>{
  const f=await fixture('qoder','{"theme":"keep"}');
  await expect(f.run({verify:async()=>{await writeFile(f.file,'{"theme":"new","mcpServers":{}}');throw Error('offline');}})).rejects.toThrow();
  expect(await readFile(f.file,'utf8')).toBe('{"theme":"new","mcpServers":{}}');
  expect(JSON.parse(await readFile(join(f.journalRoot,'config-qoder.json'),'utf8')).state).toBe('needs-reconciliation');
 });
 native('a failed first configuration removes its new file but keeps existing directories',async()=>{
  const f=await fixture('codex');await expect(f.run({verify:async()=>{throw Error('offline');}})).rejects.toThrow();
  await expect(lstat(f.file)).rejects.toMatchObject({code:'ENOENT'});expect((await lstat(dirname(f.file))).isDirectory()).toBe(true);
 });
 native('reconciles only a dead same-identity lock after close/reopen; a live operation still blocks',async()=>{
  const f=await fixture('codex','model="keep"\n');await f.run();
  const lock=join(f.journalRoot,'config-codex.json.lock');
  await writeFile(lock,JSON.stringify({pid:process.pid,clientId:f.options.clientId}),{mode:0o600});
  await expect(f.run()).rejects.toThrow('仍在运行');
  await writeFile(lock,JSON.stringify({pid:2147483647,clientId:f.options.clientId}));
  expect((await f.run()).unchanged).toBe(true);expect(await readFile(f.file,'utf8')).toContain('keep');
 });
 it('rejects symlinks and unknown runtime layout; does not create another product folder',async()=>{
  const f=await fixture('qoder','{}');await rm(f.file);await symlink(join(f.home,'unrelated'),f.file);
  await expect(f.run()).rejects.toThrow('符号链接');
  expect(()=>resolveAgentConfiguration('unknown',{home:f.home,env:{}})).toThrow('尚无');
  const z=await fixture('zcode','{}');await writeFile(join(dirname(z.file),'setting.json'),'{}');await expect(z.run()).rejects.toThrow('另一版');
 });
 it('formats Windows drive/spaces as argument data; never builds a shell command',()=>{
  const a=configurationAdapters.find(v=>v.id==='qoder')!,entry={command:'D:\\同舟 环境\\node.exe',args:['E:\\下载\\同舟 客户端.mjs','--mcp','E:\\私有目录\\身份.json']};
  const rendered=editAgentConfiguration('// keep\n{}',a,'tongzhou_0123456789abcdef',entry);
  expect(rendered.text).toContain('// keep');expect(rendered.text).toContain('D:\\\\同舟 环境');expect(rendered.text).not.toContain('cmd.exe');
 });
});

/** A real competing save is injected after the final owned journal rename,
 * immediately before the native capture. No native result is mocked. */
async function atCapture(f:Awaited<ReturnType<typeof fixture>>,kind:string,mutate:()=>void,action:()=>Promise<unknown>){
 const rename=fs.renameSync;let injected=false;
 fs.renameSync=((from:any,to:any)=>{
  let candidate:any;if(String(to)===join(f.journalRoot,`config-${f.options.target}.json`))candidate=JSON.parse(fs.readFileSync(from,'utf8'));
  const result=rename(from,to);
  if(!injected&&candidate?.operation?.stage==='started'&&candidate.operation.kind===kind){injected=true;mutate();}
  return result;
 }) as typeof fs.renameSync;syncBuiltinESMExports();
 try{await action();}finally{fs.renameSync=rename;syncBuiltinESMExports();}
 expect(injected).toBe(true);
}

describe.runIf(process.platform==='darwin')('actual preservation helper with synthetic vendor configuration',()=>{
 it('explicit rollback cancels a published but unacknowledged apply without replaying its draft or exposing other settings',async()=>{
  const original='{"model":"SYNTHETIC-PRIVATE-MODEL","token":"SYNTHETIC-NOT-A-CREDENTIAL"}\n',f=await fixture('qoder',original);await f.run();
  const path=join(f.journalRoot,'config-qoder.json'),journal=JSON.parse(await readFile(path,'utf8')),id=journal.operation.id,bucket=join(dirname(f.file),`.tongzhou-preserve-${id}`);
  await rm(join(bucket,'complete.json'));journal.state='prepared';journal.operation.stage='started';delete journal.operation.result;await writeFile(path,JSON.stringify(journal));
  expect((await f.run({action:'inspect'})).state).toBe('needs-reconciliation');await expect(f.run()).rejects.toMatchObject({diagnosticCode:'TZ_CONFIG_PRESERVATION_UNKNOWN'});
  expect(await f.run({action:'rollback'})).toMatchObject({state:'rolled-back',recovered:true});expect(await readFile(f.file,'utf8')).toBe(original);
  const final=JSON.parse(await readFile(path,'utf8'));expect(final.operation.id).toBe(id);expect(final.recovery).toMatchObject({sourceOperationId:id,decision:'rollback',stage:'complete'});
  expect((await lstat(bucket)).mode&0o777).toBe(0o500);expect(await readFile(join(bucket,'captured'),'utf8')).toBe(original);
  const sidecar=await readFile(join(f.journalRoot,`config-recovery-${final.recovery.id}.json`),'utf8');expect(sidecar).not.toContain('SYNTHETIC-PRIVATE-MODEL');expect(sidecar).not.toContain('SYNTHETIC-NOT-A-CREDENTIAL');
  expect(fs.existsSync(join(f.journalRoot,`config-operation-${id}.json`))).toBe(true);expect((await f.run({action:'inspect'})).state).toBe('missing');
 });
 it('explicit repair performs a fresh protected configuration only after cancelling the incomplete operation',async()=>{
  const f=await fixture('qoder','// preserved comment\n{"theme":"SYNTHETIC-ORIGINAL"}');await f.run();
  const path=join(f.journalRoot,'config-qoder.json'),journal=JSON.parse(await readFile(path,'utf8')),id=journal.operation.id;await rm(join(dirname(f.file),`.tongzhou-preserve-${id}`,'complete.json'));
  journal.state='prepared';journal.operation.stage='uncertain';delete journal.operation.result;await writeFile(path,JSON.stringify(journal));let checks=0;
  expect(await f.run({repair:true,verify:async()=>{checks++;}})).toMatchObject({state:'configured'});expect(checks).toBe(1);
  const final=JSON.parse(await readFile(path,'utf8'));expect(final.operation.id).not.toBe(id);expect(final.recovery).toBeUndefined();expect(final.clientId).toBe(journal.clientId);
  expect(await readFile(f.file,'utf8')).toContain('// preserved comment');expect(await readFile(f.file,'utf8')).toContain('SYNTHETIC-ORIGINAL');
  expect(fs.readdirSync(f.journalRoot).filter(name=>name.startsWith('config-recovery-'))).toHaveLength(1);
 });
 it('cancelling an interrupted rollback returns to B, then a new protected rollback reaches the original owned value',async()=>{
  const f=await fixture('qoder','{"theme":"SYNTHETIC-A"}');await expect(f.run({verify:async()=>{throw Error('synthetic offline');}})).rejects.toThrow('原连接身份保留');
  const path=join(f.journalRoot,'config-qoder.json'),journal=JSON.parse(await readFile(path,'utf8')),id=journal.operation.id;expect(journal.operation.kind).toBe('rollback');
  await rm(join(dirname(f.file),`.tongzhou-preserve-${id}`,'complete.json'));journal.state='needs-reconciliation';journal.operation.stage='uncertain';delete journal.operation.result;await writeFile(path,JSON.stringify(journal));
  expect(await f.run({action:'rollback'})).toMatchObject({state:'rolled-back'});const final=JSON.parse(await readFile(path,'utf8'));
  expect(final.operation.kind).toBe('rollback');expect(final.operation.id).not.toBe(id);expect(await readFile(f.file,'utf8')).not.toContain(journal.entryName);expect(await readFile(f.file,'utf8')).toContain('SYNTHETIC-A');
  expect(fs.readdirSync(f.journalRoot).filter(name=>name.startsWith('config-operation-'))).toHaveLength(3);
 });
 it('a completed recovery with a lost response is acknowledged read-only under its persisted UUID',async()=>{
  const f=await fixture('qoder','{"theme":"SYNTHETIC-A"}');await f.run();const path=join(f.journalRoot,'config-qoder.json'),journal=JSON.parse(await readFile(path,'utf8'));
  await rm(join(dirname(f.file),journal.operation.result.recoveryDirectory,'complete.json'));journal.state='prepared';journal.operation.stage='started';delete journal.operation.result;await writeFile(path,JSON.stringify(journal));
  const spawn=cp.spawnSync;let dispatches=0;
  cp.spawnSync=((binary:any,args:any,options:any)=>{const answer=spawn(binary,args,options);if(args?.[0]==='recover'){dispatches++;return {...answer,error:Error('synthetic response loss')};}return answer;}) as typeof cp.spawnSync;
  try{
   await expect(f.run({action:'rollback'})).rejects.toMatchObject({diagnosticCode:'TZ_CONFIG_PRESERVATION_UNKNOWN'});
   const pending=JSON.parse(await readFile(path,'utf8'));expect(pending.recovery.stage).toBe('uncertain');expect((await f.run({action:'inspect'})).state).toBe('needs-reconciliation');
   await expect(f.run()).rejects.toMatchObject({diagnosticCode:'TZ_CONFIG_PRESERVATION_UNKNOWN'});
   expect(await f.run({action:'rollback'})).toMatchObject({state:'rolled-back',recovered:true});expect(JSON.parse(await readFile(path,'utf8')).recovery.id).toBe(pending.recovery.id);expect(dispatches).toBe(1);
  }finally{cp.spawnSync=spawn;}
 });
 it('an interrupted recovery is retained and never reversed or redispatched even for explicit repair',async()=>{
  const f=await fixture('qoder','{"theme":"SYNTHETIC-A"}');await f.run();const path=join(f.journalRoot,'config-qoder.json'),journal=JSON.parse(await readFile(path,'utf8'));
  await rm(join(dirname(f.file),journal.operation.result.recoveryDirectory,'complete.json'));journal.state='prepared';journal.operation.stage='started';delete journal.operation.result;await writeFile(path,JSON.stringify(journal));
  const spawn=cp.spawnSync;let dispatches=0;
  cp.spawnSync=((binary:any,args:any,options:any)=>{const answer=spawn(binary,args,options);if(args?.[0]==='recover'&&answer.status===0){dispatches++;fs.unlinkSync(join(dirname(f.file),`.tongzhou-preserve-${args[3]}`,'complete.json'));}return answer;}) as typeof cp.spawnSync;
  try{await expect(f.run({action:'rollback'})).rejects.toMatchObject({diagnosticCode:'TZ_CONFIG_PRESERVATION_UNKNOWN'});const before=await readFile(f.file,'utf8');await expect(f.run({repair:true})).rejects.toMatchObject({diagnosticCode:'TZ_CONFIG_PRESERVATION_UNKNOWN'});expect(await readFile(f.file,'utf8')).toBe(before);expect(dispatches).toBe(1);}finally{cp.spawnSync=spawn;}
 });
 it('legacy v2 permission evidence is required, while a strict native prepared checkpoint supplies the original 0644 mode',async()=>{
  const f=await fixture('qoder','{"theme":"SYNTHETIC-A"}');await fs.promises.chmod(f.file,0o644);await f.run();const path=join(f.journalRoot,'config-qoder.json'),journal=JSON.parse(await readFile(path,'utf8'));
  await rm(join(dirname(f.file),journal.operation.result.recoveryDirectory,'complete.json'));journal.state='prepared';journal.operation.stage='started';delete journal.operation.result;delete journal.operation.expectedMode;await writeFile(path,JSON.stringify(journal));
  expect(await f.run({action:'rollback'})).toMatchObject({state:'rolled-back'});expect((await lstat(f.file)).mode&0o777).toBe(0o644);
  const g=await fixture('qoder','{"theme":"SYNTHETIC-A"}');await g.run();const gp=join(g.journalRoot,'config-qoder.json'),gj=JSON.parse(await readFile(gp,'utf8'));
  gj.operation.id=randomUUID();gj.operation.stage='started';delete gj.operation.result;delete gj.operation.expectedMode;gj.state='prepared';await writeFile(gp,JSON.stringify(gj));
  await expect(g.run({action:'rollback'})).rejects.toMatchObject({diagnosticCode:'TZ_CONFIG_PRESERVATION_UNKNOWN'});expect(fs.readdirSync(g.journalRoot).filter(name=>name.startsWith('config-recovery-'))).toHaveLength(0);
 });
 it('a new started attempt records its mode before dispatch and can explicitly retire an absent operation',async()=>{
  const original='{"theme":"SYNTHETIC-A"}',f=await fixture('qoder',original);await f.run();const path=join(f.journalRoot,'config-qoder.json'),journal=JSON.parse(await readFile(path,'utf8'));
  const mode=journal.operation.expectedMode;expect(mode).toBe(0o600);journal.operation.id=randomUUID();journal.operation.stage='started';journal.operation.expectedSha256=createHash('sha256').update(original).digest('hex');delete journal.operation.result;journal.state='prepared';await writeFile(f.file,original);await writeFile(path,JSON.stringify(journal));
  expect(await f.run({action:'rollback'})).toMatchObject({state:'rolled-back',recovered:true});expect(await readFile(f.file,'utf8')).toBe(original);
  expect((await lstat(join(dirname(f.file),`.tongzhou-preserve-${journal.operation.id}`))).mode&0o777).toBe(0o500);
 });
 it('a replacement parent after recovery remains unknown and never receives a subsequent repair',async()=>{
  const f=await fixture('qoder','{"theme":"SYNTHETIC-A"}');await f.run();const path=join(f.journalRoot,'config-qoder.json'),journal=JSON.parse(await readFile(path,'utf8')),parent=dirname(f.file),retired=parent+'-retired';
  await rm(join(parent,journal.operation.result.recoveryDirectory,'complete.json'));journal.state='prepared';journal.operation.stage='started';delete journal.operation.result;await writeFile(path,JSON.stringify(journal));
  const spawn=cp.spawnSync;let changed=false;cp.spawnSync=((binary:any,args:any,options:any)=>{const answer=spawn(binary,args,options);if(!changed&&args?.[0]==='recover'&&answer.status===0){changed=true;fs.renameSync(parent,retired);fs.mkdirSync(parent,{mode:0o700});fs.writeFileSync(f.file,'{"theme":"SYNTHETIC-REPLACEMENT-PARENT"}',{mode:0o600});}return answer;}) as typeof cp.spawnSync;
  try{await expect(f.run({repair:true})).rejects.toMatchObject({diagnosticCode:'TZ_CONFIG_PRESERVATION_UNKNOWN'});expect(changed).toBe(true);await expect(f.run({repair:true})).rejects.toThrow();expect(await readFile(f.file,'utf8')).toBe('{"theme":"SYNTHETIC-REPLACEMENT-PARENT"}');expect(await readFile(join(retired,'settings.json'),'utf8')).toBe('{"theme":"SYNTHETIC-A"}');}finally{cp.spawnSync=spawn;}
 });
 it('C53 final-read race: captures the external save and reports conflict without verification or success',async()=>{
  const f=await fixture('qoder','{"model":"SYNTHETIC-A","theme":"original"}\n');
  const external='{"model":"SYNTHETIC-C-CONCURRENT-SAVE","theme":"new"}\n';let checks=0;
  await atCapture(f,'configure',()=>fs.writeFileSync(f.file,external),async()=>{
   await expect(f.run({verify:async()=>{checks++;}})).rejects.toMatchObject({diagnosticCode:'TZ_CONFIG_CHANGED'});
  });
  expect(await readFile(f.file,'utf8')).toBe(external);expect(checks).toBe(0);
  expect((await f.run({action:'inspect'})).state).toBe('needs-reconciliation');
  const journal=JSON.parse(await readFile(join(f.journalRoot,'config-qoder.json'),'utf8'));
  expect(journal).toMatchObject({version:2,state:'needs-reconciliation',operation:{stage:'complete',result:{state:'conflict',published:false,restored:true}}});
  expect(JSON.stringify(journal)).not.toContain('SYNTHETIC-C-CONCURRENT-SAVE');
  // A subsequent explicit call starts a fresh capture using C, never replays
  // the previous draft or discards the concurrently saved surrounding fields.
  expect((await f.run()).state).toBe('configured');expect(await readFile(f.file,'utf8')).toContain('SYNTHETIC-C-CONCURRENT-SAVE');
 });
 it('automatic rollback has the same capture boundary and does not overwrite a second external save',async()=>{
  const f=await fixture('qoder','{"model":"SYNTHETIC-A"}');let external='';
  await atCapture(f,'rollback',()=>{external=fs.readFileSync(f.file,'utf8').replace('SYNTHETIC-A','SYNTHETIC-D-ROLLBACK-SAVE');fs.writeFileSync(f.file,external);},async()=>{
   await expect(f.run({verify:async()=>{throw Error('synthetic offline');}})).rejects.toMatchObject({diagnosticCode:'TZ_CONFIG_CHANGED'});
  });
  expect(await readFile(f.file,'utf8')).toBe(external);expect((await f.run({action:'inspect'})).state).toBe('needs-reconciliation');
 });
 it('an old writable fd remains recoverable in the private captured inode and blocks false configured status',async()=>{
  const f=await fixture('qoder','{"model":"SYNTHETIC-A"}'),fd=fs.openSync(f.file,'r+');
  try{await f.run();fs.ftruncateSync(fd,0);fs.writeSync(fd,'{"model":"SYNTHETIC-LATE-OLD-FD"}',0,'utf8');fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  const journal=JSON.parse(await readFile(join(f.journalRoot,'config-qoder.json'),'utf8'));
  const capture=join(dirname(f.file),journal.operation.result.recoveryDirectory,'captured');
  expect(await readFile(capture,'utf8')).toBe('{"model":"SYNTHETIC-LATE-OLD-FD"}');
  expect(await readFile(f.file,'utf8')).toContain(journal.entryName);
  expect((await f.run({action:'inspect'})).state).toBe('needs-reconciliation');
  await expect(f.run({action:'rollback'})).rejects.toMatchObject({diagnosticCode:'TZ_CONFIG_PRESERVATION_UNKNOWN'});
  expect(await readFile(capture,'utf8')).toBe('{"model":"SYNTHETIC-LATE-OLD-FD"}');
 });
 it('an incomplete native checkpoint cannot become success merely because the current file equals desired',async()=>{
  const f=await fixture('qoder','{"model":"SYNTHETIC-A"}');await f.run();
  const path=join(f.journalRoot,'config-qoder.json'),journal=JSON.parse(await readFile(path,'utf8'));
  await rm(join(dirname(f.file),journal.operation.result.recoveryDirectory,'complete.json'));
  journal.state='prepared';journal.operation.stage='started';delete journal.operation.result;await writeFile(path,JSON.stringify(journal));
  const before=await readFile(f.file,'utf8');let checks=0;
  expect((await f.run({action:'inspect'})).state).toBe('needs-reconciliation');
  await expect(f.run({verify:async()=>{checks++;}})).rejects.toMatchObject({diagnosticCode:'TZ_CONFIG_PRESERVATION_UNKNOWN'});
  expect(checks).toBe(0);expect(await readFile(f.file,'utf8')).toBe(before);
 });
 it('a legacy v1 prepared record verifies its existing write and then rolls back via the new primitive',async()=>{
  const f=await fixture('codex','model="SYNTHETIC-A"\n');await f.run();
  const path=join(f.journalRoot,'config-codex.json'),journal=JSON.parse(await readFile(path,'utf8'));
  delete journal.operation;journal.version=1;journal.state='prepared';await writeFile(path,JSON.stringify(journal));
  expect(await f.run()).toMatchObject({state:'configured',recovered:true});
  expect((await f.run({action:'rollback'})).state).toBe('rolled-back');
  expect(await readFile(f.file,'utf8')).toContain('SYNTHETIC-A');expect(await readFile(f.file,'utf8')).not.toContain(journal.entryName);
  expect(JSON.parse(await readFile(path,'utf8'))).toMatchObject({version:2,state:'rolled-back',operation:{kind:'rollback',result:{state:'applied'}}});
 });
 it('parent replacement after a completed syscall is unknown and never rolls back the new pathname',async()=>{
  const f=await fixture('qoder','{"model":"SYNTHETIC-A"}'),parent=dirname(f.file),retired=parent+'-retired';
  const spawn=cp.spawnSync;let changed=false,checks=0;
  cp.spawnSync=((binary:any,args:any,options:any)=>{const answer=spawn(binary,args,options);if(!changed&&args?.[0]==='settings.json'&&answer.status===0){changed=true;fs.renameSync(parent,retired);fs.mkdirSync(parent,{mode:0o700});fs.writeFileSync(f.file,'{"model":"SYNTHETIC-NEW-PARENT"}',{mode:0o600});}return answer;}) as typeof cp.spawnSync;
  try{await expect(f.run({verify:async()=>{checks++;}})).rejects.toMatchObject({diagnosticCode:'TZ_CONFIG_PRESERVATION_UNKNOWN'});}finally{cp.spawnSync=spawn;}
  expect(changed).toBe(true);expect(checks).toBe(0);expect(await readFile(f.file,'utf8')).toBe('{"model":"SYNTHETIC-NEW-PARENT"}');
  expect(await readFile(join(retired,'settings.json'),'utf8')).toContain('tongzhou_');
  expect((await f.run({action:'inspect'})).state).toBe('needs-reconciliation');
  await expect(f.run({action:'rollback'})).rejects.toThrow();expect(await readFile(f.file,'utf8')).toBe('{"model":"SYNTHETIC-NEW-PARENT"}');
 });
 it('pins the parent observed by readConfig before opening the mutation fd',async()=>{
  const f=await fixture('qoder','{"model":"SYNTHETIC-A"}'),parent=dirname(f.file),retired=parent+'-retired',open=fs.openSync;let changed=false;
  fs.openSync=((path:any,flags:any,...rest:any[])=>{if(!changed&&String(path)===parent&&typeof flags==='number'&&(flags&fs.constants.O_DIRECTORY)){changed=true;fs.renameSync(parent,retired);fs.mkdirSync(parent,{mode:0o700});fs.writeFileSync(f.file,'{"model":"SYNTHETIC-NEW-PARENT"}',{mode:0o600});}return (open as any)(path,flags,...rest);}) as typeof fs.openSync;syncBuiltinESMExports();
  try{await expect(f.run()).rejects.toMatchObject({diagnosticCode:'TZ_CONFIG_PRESERVATION_UNAVAILABLE'});}finally{fs.openSync=open;syncBuiltinESMExports();}
  expect(changed).toBe(true);expect(await readFile(f.file,'utf8')).toBe('{"model":"SYNTHETIC-NEW-PARENT"}');expect(await readFile(join(retired,'settings.json'),'utf8')).toBe('{"model":"SYNTHETIC-A"}');
  expect(fs.readdirSync(parent).some(name=>name.startsWith('.tongzhou-preserve-'))).toBe(false);
 });
 it('a parent replaced during awaited verification remains unknown even when the new path has exactly old A',async()=>{
  const original='{"model":"SYNTHETIC-A"}',f=await fixture('qoder',original),parent=dirname(f.file),retired=parent+'-retired';
  await expect(f.run({verify:async()=>{fs.renameSync(parent,retired);fs.mkdirSync(parent,{mode:0o700});fs.writeFileSync(f.file,original,{mode:0o600});}})).rejects.toMatchObject({diagnosticCode:'TZ_CONFIG_PRESERVATION_UNKNOWN'});
  expect(await readFile(f.file,'utf8')).toBe(original);expect(await readFile(join(retired,'settings.json'),'utf8')).toContain('tongzhou_');
  expect(JSON.parse(await readFile(join(f.journalRoot,'config-qoder.json'),'utf8'))).toMatchObject({state:'needs-reconciliation',operation:{stage:'uncertain'}});
 });
 it('reconciles a complete native write after response loss without republishing or minting a new operation',async()=>{
  const f=await fixture('qoder','{"model":"SYNTHETIC-A"}');await f.run();
  const path=join(f.journalRoot,'config-qoder.json'),journal=JSON.parse(await readFile(path,'utf8')),operationId=journal.operation.id;
  journal.state='prepared';journal.operation.stage='started';delete journal.operation.result;await writeFile(path,JSON.stringify(journal));
  const before=await readFile(f.file,'utf8'),buckets=fs.readdirSync(dirname(f.file)).filter(name=>name.startsWith('.tongzhou-preserve-'));
  expect(await f.run()).toMatchObject({state:'configured',recovered:true});
  expect(await readFile(f.file,'utf8')).toBe(before);expect(fs.readdirSync(dirname(f.file)).filter(name=>name.startsWith('.tongzhou-preserve-'))).toEqual(buckets);
  expect(JSON.parse(await readFile(path,'utf8')).operation.id).toBe(operationId);
 });
});

it.runIf(process.platform!=='darwin')('unsupported native platforms preserve identity/settings and never fall back to an overwrite',async()=>{
 const f=await fixture('qoder','{"model":"SYNTHETIC-A"}');await expect(f.run()).rejects.toMatchObject({diagnosticCode:'TZ_CONFIG_PRESERVATION_UNSUPPORTED'});
 expect(await readFile(f.file,'utf8')).toBe('{"model":"SYNTHETIC-A"}');
});
