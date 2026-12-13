import {afterEach,expect,it as test,vi} from 'vitest';
import {mkdtemp,mkdir,writeFile,readFile,rm,realpath,chmod,symlink,link} from 'node:fs/promises';
import {renameSync,writeFileSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {spawn,type ChildProcess} from 'node:child_process';
import {EventEmitter} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {createZCodeHostLifecycle} from '../apps/worker/src/zcode-host-lifecycle.js';
import {readZCodeHostStartup,reserveZCodeHostStartup,markZCodeHostStartupReady,markZCodeHostStartupUnknown,
 parseZCodeHostStartup,assertZCodeHostStartupMatches,type HostProcess} from '../apps/worker/src/zcode-host-process.js';
import {zcodeMigratedLauncher} from '../scripts/distribution/zcode-host-migration.js';

// The official independent Host and this Unix metadata contract are Mac-only.
const it=test.skipIf(process.platform!=='darwin');
const roots:string[]=[],children:ChildProcess[]=[];
afterEach(async()=>{vi.restoreAllMocks();for(const child of children.splice(0))if(child.exitCode===null&&child.signalCode===null){child.kill('SIGTERM');await new Promise<void>(r=>child.once('close',()=>r()));}for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
async function fixture() {
 const base=await realpath(await mkdtemp(join(process.cwd(),'.local','zcode-lifecycle-test-')));roots.push(base);
 const host=join(base,'Host 中文 空格'),workspace=join(base,'workspace');await mkdir(host,{mode:0o700});await mkdir(workspace,{mode:0o700});
 const node=await realpath(process.execPath),parent:HostProcess={pid:21001,ppid:process.pid,uid:process.getuid!(),started:'Mon Oct 12 11:00:00 2026',command:`${node} ${join(host,'start-host.mjs')}`,cwd:host};
 const child:HostProcess={pid:21002,ppid:parent.pid,uid:process.getuid!(),started:'Mon Oct 12 11:00:01 2026',command:`${node} ${join(host,'packages/server/dist/entry-http.js')}`,cwd:workspace};
 async function records(){await writeFile(join(host,'host-process.json'),JSON.stringify({pid:child.pid,port:4329}),{mode:0o600});await writeFile(join(host,'host-workspace.json'),JSON.stringify({workspacePath:workspace}),{mode:0o600});}
 return {base,host,workspace,parent,child,records};
}
async function putStartup(f:Awaited<ReturnType<typeof fixture>>,phase:'starting'|'ready'|'unknown'|'closed') {
 const r=await reserveZCodeHostStartup(f.host),record={...r,phase,launcherPid:f.parent.pid,childPid:f.child.pid,parentStarted:f.parent.started,childStarted:f.child.started,...(phase==='closed'?{exitCode:0}:{})};
 await writeFile(join(f.host,'host-startup.json'),JSON.stringify(record),{mode:0o600});return record;
}
it('strictly distinguishes missing, ready, unknown and actual closed identities',async()=>{
 const f=await fixture();expect(await readZCodeHostStartup(f.host)).toBeUndefined();const r=await putStartup(f,'ready');
 expect(await readZCodeHostStartup(f.host)).toEqual(r);expect(()=>parseZCodeHostStartup({...r,extra:true})).toThrow();
 expect(()=>parseZCodeHostStartup({...r,phase:'closed',exitCode:null})).toThrow('关闭');expect(()=>parseZCodeHostStartup({...r,phase:'ready',childStarted:null})).toThrow();
 expect(()=>assertZCodeHostStartupMatches(r,{parent:f.parent,child:{...f.child,started:'different'},purpose:'reuse'})).toThrow();
 const u=await markZCodeHostStartupUnknown(f.host,r.id);expect(u.phase).toBe('unknown');expect(()=>assertZCodeHostStartupMatches(u,{parent:f.parent,child:f.child,purpose:'reuse'})).toThrow();
 expect(()=>assertZCodeHostStartupMatches(u,{parent:f.parent,child:f.child,purpose:'maintenance-stop'})).not.toThrow();
});
it.each(['symlink','hardlink','public','invalid','oversize','lock'] as const)('refuses unsafe or unverified %s startup storage',async mode=>{
 const f=await fixture(),r=await putStartup(f,'starting'),file=join(f.host,'host-startup.json');
 if(mode==='symlink'){await rm(file);await writeFile(join(f.base,'other'),JSON.stringify(r),{mode:0o600});await symlink(join(f.base,'other'),file);}
 if(mode==='hardlink')await link(file,join(f.base,'linked'));
 if(mode==='public')await chmod(file,0o644);
 if(mode==='invalid')await writeFile(file,'broken');
 if(mode==='oversize')await writeFile(file,'x'.repeat(4097));
 if(mode==='lock')await writeFile(join(f.host,'host-startup.lock'),'unverified',{mode:0o600});
 await expect(readZCodeHostStartup(f.host)).rejects.toThrow();
});
it('refuses an ordinary private replacement between snapshot and write without truncating it',async()=>{
 const f=await fixture(),r=await putStartup(f,'starting'),path=join(f.host,'host-startup.json');let changed=false;
 const parent={...f.parent,get pid(){if(!changed){changed=true;renameSync(path,path+'.original');writeFileSync(path,'KEEP PRIVATE REPLACEMENT',{mode:0o600});}return f.parent.pid;}};
 await expect(markZCodeHostStartupReady(f.host,r.id,parent,f.child)).rejects.toThrow('替换');expect(await readFile(path,'utf8')).toBe('KEEP PRIVATE REPLACEMENT');
});
it('refuses a replaced Host root before writing or unlinking another root lock',async()=>{
 const f=await fixture(),r=await putStartup(f,'starting'),original=f.host+' old';let changed=false;
 const parent={...f.parent,get pid(){if(!changed){changed=true;renameSync(f.host,original);requireDirectory();}return f.parent.pid;}};
 function requireDirectory(){mkdirSync(f.host,{mode:0o700});writeFileSync(join(f.host,'host-startup.json'),'KEEP OTHER ROOT',{mode:0o600});writeFileSync(join(f.host,'host-startup.lock'),'OTHER LOCK',{mode:0o600});}
 await expect(markZCodeHostStartupReady(f.host,r.id,parent,f.child)).rejects.toThrow();expect(await readFile(join(f.host,'host-startup.json'),'utf8')).toBe('KEEP OTHER ROOT');expect(await readFile(join(f.host,'host-startup.lock'),'utf8')).toBe('OTHER LOCK');
});
it('reuses only exact running legacy metadata and its one actual listener, never kill-zero liveness',async()=>{
 const f=await fixture();await f.records();const kill=vi.spyOn(process,'kill'),start=vi.fn();
 const lifecycle=createZCodeHostLifecycle({observe:async pid=>pid===f.child.pid?f.child:pid===f.parent.pid?f.parent:undefined,listeners:async()=>[f.child.pid],spawn:start as any});
 await lifecycle.ensureZCodeHost(f.host);expect(start).not.toHaveBeenCalled();expect(kill).not.toHaveBeenCalled();
});
it.each(['command','parent','port','birth'] as const)('rejects the %s mismatch instead of reusing or starting a Host',async mode=>{
 const f=await fixture();await f.records();let reads=0;const start=vi.fn(),kill=vi.spyOn(process,'kill');
 const lifecycle=createZCodeHostLifecycle({observe:async pid=>{if(pid===f.child.pid){reads++;return {...f.child,...(mode==='command'?{command:'unrelated'}:mode==='birth'&&reads>1?{started:'different'}:{})};}return mode==='parent'?undefined:f.parent;},listeners:async()=>[mode==='port'?29999:f.child.pid],spawn:start as any});
 await expect(lifecycle.ensureZCodeHost(f.host)).rejects.toThrow();expect(start).not.toHaveBeenCalled();expect(kill).not.toHaveBeenCalled();
});
it('records timeout durably and a fresh platform process cannot auto-start it again',async()=>{
 const f=await fixture(),start=vi.fn(()=>Object.assign(new EventEmitter(),{pid:21001,unref:vi.fn()}));const deps={observe:async()=>undefined,listeners:async()=>[],spawn:start as any,pause:async()=>{}};
 await expect(createZCodeHostLifecycle(deps).ensureZCodeHost(f.host)).rejects.toThrow('超时');expect((await readZCodeHostStartup(f.host))?.phase).toBe('unknown');
 await expect(createZCodeHostLifecycle(deps).ensureZCodeHost(f.host)).rejects.toThrow('待核实');expect(start).toHaveBeenCalledOnce();
});
it('serializes the same directory without sharing an unrelated Host directory promise',async()=>{
 const a=await fixture(),b=await fixture(),start=vi.fn(()=>Object.assign(new EventEmitter(),{pid:21001,unref:vi.fn()}));
 const lifecycle=createZCodeHostLifecycle({observe:async()=>undefined,listeners:async()=>[],spawn:start as any,pause:async()=>{}});
 const first=lifecycle.ensureZCodeHost(a.host),same=lifecycle.ensureZCodeHost(a.host),other=lifecycle.ensureZCodeHost(b.host);expect(first).toBe(same);expect(first).not.toBe(other);
 await Promise.allSettled([first,other]);expect(start).toHaveBeenCalledTimes(2);
});
it('requires closed evidence, both old processes absent and port empty before a new reservation',async()=>{
 const f=await fixture(),r=await putStartup(f,'closed'),start=vi.fn();await f.records();
 await expect(createZCodeHostLifecycle({observe:async pid=>pid===f.parent.pid?f.parent:undefined,listeners:async()=>[],spawn:start as any}).ensureZCodeHost(f.host)).rejects.toThrow('仍有进程');expect(await readZCodeHostStartup(f.host)).toEqual(r);expect(start).not.toHaveBeenCalled();
 await expect(createZCodeHostLifecycle({observe:async()=>undefined,listeners:async()=>[9999],spawn:start as any}).ensureZCodeHost(f.host)).rejects.toThrow('占用');expect(start).not.toHaveBeenCalled();
});
it.each(['missing','replaced'] as const)('a closed fence cannot overwrite a %s process record on reopen',async mode=>{
 const f=await fixture();await putStartup(f,'closed');if(mode==='replaced')await writeFile(join(f.host,'host-process.json'),JSON.stringify({pid:29999,port:4329}),{mode:0o600});
 const start=vi.fn(),lifecycle=createZCodeHostLifecycle({observe:async()=>undefined,listeners:async()=>[],spawn:start as any});await expect(lifecycle.ensureZCodeHost(f.host)).rejects.toThrow();expect(start).not.toHaveBeenCalled();
 if(mode==='replaced')expect(JSON.parse(await readFile(join(f.host,'host-process.json'),'utf8')).pid).toBe(29999);
});
it('old runtime files without any startup identity do not authorize a fresh Host',async()=>{
 const f=await fixture();await writeFile(join(f.host,'host-access-token'),'synthetic-owned-token',{mode:0o600});const start=vi.fn();await expect(createZCodeHostLifecycle({observe:async()=>undefined,listeners:async()=>[],spawn:start as any}).ensureZCodeHost(f.host)).rejects.toThrow('已有运行文件');expect(start).not.toHaveBeenCalled();
});
it('new readiness binds its owned launcher, exact HTTP child/listener and both observed births',async()=>{
 const f=await fixture();let published=false,publication:Promise<void>=Promise.resolve();const start=vi.fn((_n,_args,options:any)=>{
  publication=(async()=>{const row=JSON.parse(await readFile(join(f.host,'host-startup.json'),'utf8'));expect(options.env).toEqual({PATH:'/usr/bin:/bin',LANG:'zh_CN.UTF-8',RELAY_ZCODE_STARTUP_ID:row.id});await f.records();await writeFile(join(f.host,'host-startup.json'),JSON.stringify({...row,launcherPid:f.parent.pid,childPid:f.child.pid}),{mode:0o600});published=true;})();
  return Object.assign(new EventEmitter(),{pid:f.parent.pid,unref:vi.fn()});});
 const lifecycle=createZCodeHostLifecycle({observe:async pid=>pid===f.child.pid?f.child:f.parent,listeners:async()=>published?[f.child.pid]:[],spawn:start as any,pause:async()=>{await publication;}});
 await lifecycle.ensureZCodeHost(f.host);expect(await readZCodeHostStartup(f.host)).toMatchObject({phase:'ready',launcherPid:f.parent.pid,childPid:f.child.pid,parentStarted:f.parent.started,childStarted:f.child.started});await lifecycle.ensureZCodeHost(f.host);expect(start).toHaveBeenCalledOnce();
});

// Real children below execute only a tiny synthetic Node file. No Host SDK,
// Agent, network listener, profile contents, or model is started.
async function generatedFixture(entry:string,reserve=true,prepare?:(host:string,base:string)=>Promise<void>) {
 const f=await fixture(),profile=join(f.base,'account','isolated-profile');await mkdir(profile,{recursive:true,mode:0o700});await mkdir(join(f.host,'packages/server/dist'),{recursive:true,mode:0o700});
 await writeFile(join(f.host,'packages/server/dist/entry-http.js'),entry,{mode:0o600});await writeFile(join(f.host,'start-host.mjs'),zcodeMigratedLauncher(f.base,profile),{mode:0o600});
 const record=reserve?await reserveZCodeHostStartup(f.host):undefined;
 await prepare?.(f.host,f.base);
 const child=spawn(process.execPath,[join(f.host,'start-host.mjs')],{cwd:f.host,env:{PATH:'/usr/bin:/bin',LANG:'C',TMPDIR:f.base+'/',...(record?{RELAY_ZCODE_STARTUP_ID:record.id}:{})},stdio:['ignore','pipe','pipe']});children.push(child);child.stdout?.resume();child.stderr?.resume();
 const closed=new Promise<{code:number|null;signal:NodeJS.Signals|null}>(resolve=>child.once('close',(code,signal)=>resolve({code,signal})));
 return {...f,child,closed};
}
it('the generated launcher returns zero only after its normal signal and actual synthetic HTTP close',async()=>{
 const f=await generatedFixture('setInterval(()=>{},1000);');
 for(let n=0;n<100;n++){const row=await readZCodeHostStartup(f.host).catch(()=>undefined);if(row?.childPid)break;await delay(20);}
 expect((await readZCodeHostStartup(f.host))?.childPid).toBeGreaterThan(1);f.child.kill('SIGTERM');expect(await f.closed).toEqual({code:0,signal:null});
 expect(await readZCodeHostStartup(f.host)).toMatchObject({phase:'closed',launcherPid:f.child.pid,exitCode:null,exitSignal:'SIGTERM',requestedSignal:'SIGTERM'});
});
it('the generated launcher preserves a real child failure rather than calling it normal shutdown',async()=>{
 const f=await generatedFixture('setTimeout(()=>process.exit(7),100);');expect(await f.closed).toEqual({code:7,signal:null});expect(await readZCodeHostStartup(f.host)).toMatchObject({phase:'closed',exitCode:7,exitSignal:null,requestedSignal:null});
});
it('the generated launcher refuses an unsupervised invocation before any HTTP child or token exists',async()=>{
 const f=await generatedFixture('process.exit(0);',false);expect(await f.closed).toEqual({code:1,signal:null});await expect(readFile(join(f.host,'host-process.json'))).rejects.toMatchObject({code:'ENOENT'});await expect(readFile(join(f.host,'host-access-token'))).rejects.toMatchObject({code:'ENOENT'});
});
it('the generated launcher does not follow a runtime-token link or overwrite its target',async()=>{
 const f=await generatedFixture('process.exit(0);',true,async(host,base)=>{await writeFile(join(base,'keep'),'KEEP SYNTHETIC DATA',{mode:0o600});await symlink(join(base,'keep'),join(host,'host-access-token'));});
 expect(await f.closed).toEqual({code:1,signal:null});expect(await readFile(join(f.base,'keep'),'utf8')).toBe('KEEP SYNTHETIC DATA');await expect(readFile(join(f.host,'host-process.json'))).rejects.toMatchObject({code:'ENOENT'});
});
