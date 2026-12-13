/** Real pinned product bin under explicit test-only DYLD syscall interruption.
 * No permission/return value/file content is mocked. Not a power-loss test. */
import {afterAll,afterEach,beforeAll,expect,it} from 'vitest';
import fs from 'node:fs';
import cp from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {join,resolve} from 'node:path';
import type {Readable,Writable} from 'node:stream';
import {preserveFileSync,inspectPreservedFileSync,recoverPreservedFileSync,filePreservationHelperPins} from '../packages/local-files/src/preserve-file.mjs';
const mac=it.skipIf(process.platform!=='darwin'),roots:string[]=[],fds:number[]=[],base=resolve('.local/validation-c55-20261016/native-recovery'),bin=resolve('scripts/distribution/mac/preserve-file.bin');
const hash=(x:string|Buffer)=>createHash('sha256').update(x).digest('hex');let faultRoot:string,library:string;
const faultSource=[
'#include <dlfcn.h>','#include <fcntl.h>','#include <unistd.h>','#include <stdlib.h>','#include <string.h>','#include <stdio.h>','#include <stdarg.h>','#include <sys/stat.h>','#include <sys/stdio.h>','#include <sys/file.h>',
'static int published=0,paused=0;',
'static int path_is(int fd,const char*tail){char path[4096],want[4096];const char*p=getenv("TZ_RECOVERY_TEST_PARENT"),*id=getenv("TZ_RECOVERY_TEST_UUID");if(!p||!id||fcntl(fd,F_GETPATH,path))return 0;if(tail)snprintf(want,sizeof(want),"%s/.tongzhou-preserve-%s",p,id);else snprintf(want,sizeof(want),"%s",p);return !strcmp(path,want);}',
'static int present(const char*name){char p[4096];struct stat s;snprintf(p,sizeof(p),"%s/.tongzhou-preserve-%s/%s",getenv("TZ_RECOVERY_TEST_PARENT"),getenv("TZ_RECOVERY_TEST_UUID"),name);return !lstat(p,&s);}',
'static int stage(const char*want){const char*s=getenv("TZ_RECOVERY_TEST_STAGE");return s&&!strcmp(s,want);}',
'static void pause_once(void){if(paused)return;paused=1;char c=0;if(write(5,"R",1)!=1)_exit(98);if(read(6,&c,1)!=1)_exit(99);}',
'static int wrapped_mkdirat(int fd,const char*path,mode_t mode){char want[80];snprintf(want,sizeof(want),".tongzhou-preserve-%s",getenv("TZ_RECOVERY_TEST_UUID"));int own=path_is(fd,0)&&!strcmp(path,want);if(own&&stage("late-before-mkdir"))pause_once();int r=mkdirat(fd,path,mode);if(!r&&own&&stage("late-before-lock"))pause_once();return r;}',
'static int wrapped_rename(int a,const char*b,int c,const char*d,unsigned flags){int r=renameatx_np(a,b,c,d,flags);if(!r&&path_is(a,"bucket")&&path_is(c,0)&&!strcmp(b,"draft"))published=1;return r;}',
'static int wrapped_flock(int fd,int flags){char path[4096],want[4096];snprintf(want,sizeof(want),"%s/.tongzhou-preserve-%s/operation.lock",getenv("TZ_RECOVERY_TEST_PARENT"),getenv("TZ_RECOVERY_TEST_UUID"));if(stage("late-before-flock")&&!fcntl(fd,F_GETPATH,path)&&!strcmp(path,want))pause_once();return flock(fd,flags);}',
'static int wrapped_fsync(int fd){int r=fsync(fd);if(r)return r;if(stage("prepared")&&path_is(fd,0)&&present("prepared.json")&&!present("captured"))_exit(77);if(stage("captured")&&path_is(fd,0)&&present("captured.json")&&!published)_exit(77);if(stage("published")&&path_is(fd,"bucket")&&published&&!present("complete.json"))_exit(77);return r;}',
'__attribute__((used)) static struct {const void*replacement;const void*replacee;} mappings[] __attribute__((section("__DATA,__interpose")))={{(const void*)wrapped_fsync,(const void*)fsync},{(const void*)wrapped_mkdirat,(const void*)mkdirat},{(const void*)wrapped_rename,(const void*)renameatx_np},{(const void*)wrapped_flock,(const void*)flock}};'
].join('\n');
beforeAll(()=>{if(process.platform!=='darwin')return;fs.mkdirSync(base,{recursive:true,mode:0o700});faultRoot=fs.mkdtempSync(join(base,'fault-probe-'));library=join(faultRoot,'fault.dylib');fs.writeFileSync(join(faultRoot,'fault.c'),faultSource,{mode:0o600});
 const built=cp.spawnSync('/usr/bin/clang',['-dynamiclib','-O2',join(faultRoot,'fault.c'),'-o',library],{encoding:'utf8'});expect(built.status,built.stderr).toBe(0);expect(cp.spawnSync('/usr/bin/codesign',['--sign','-',library]).status).toBe(0);
});
afterEach(()=>{for(const fd of fds.splice(0))try{fs.closeSync(fd);}catch{}for(const root of roots.splice(0)){const parent=join(root,'中文 原件');if(fs.existsSync(parent))for(const name of fs.readdirSync(parent))if(/^\.tongzhou-preserve-[a-f0-9-]{36}$/.test(name)){const path=join(parent,name),s=fs.lstatSync(path);if(s.isDirectory()&&!s.isSymbolicLink())fs.chmodSync(path,0o700);}fs.rmSync(root,{recursive:true,force:true});}});
afterAll(()=>{if(faultRoot)fs.rmSync(faultRoot,{recursive:true,force:true});});
function fixture(){
 const root=fs.mkdtempSync(join(base,'case-'));roots.push(root);const parent=join(root,'中文 原件');fs.mkdirSync(parent,{mode:0o700});const path=join(parent,'稿.md'),draft=join(root,'draft');fs.writeFileSync(path,'A 原稿',{mode:0o644});fs.writeFileSync(draft,'B 成果',{mode:0o600});const parentFd=fs.openSync(parent,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY),draftFd=fs.openSync(draft,'r');fds.push(parentFd,draftFd);fs.fsyncSync(draftFd);
 const operationId=randomUUID(),recoveryOperationId=randomUUID(),args=['稿.md',operationId,hash('A 原稿'),'420','420',hash('B 成果'),String(Buffer.byteLength('B 成果')),String(fs.fstatSync(parentFd,{bigint:true}).dev),String(fs.fstatSync(parentFd,{bigint:true}).ino)];
 const request={parentFd,basename:'稿.md',operationId,recoveryOperationId,expectedBeforeSha256:hash('A 原稿'),expectedAfterSha256:hash('B 成果'),expectedMode:0o644};
 return {root,parent,path,draft,parentFd,draftFd,operationId,recoveryOperationId,args,request,bucket:join(parent,'.tongzhou-preserve-'+operationId)};
}
function faultEnvironment(f:ReturnType<typeof fixture>,stage:string){return {PATH:'/usr/bin:/bin',LANG:'C',DYLD_INSERT_LIBRARIES:library,TZ_RECOVERY_TEST_PARENT:f.parent,TZ_RECOVERY_TEST_UUID:f.operationId,TZ_RECOVERY_TEST_STAGE:stage};}
function interrupt(f:ReturnType<typeof fixture>,stage:string){
 const pin=hash(fs.readFileSync(bin));expect(pin).toBe(filePreservationHelperPins.helperSha256);
 const child=cp.spawnSync(bin,f.args,{env:faultEnvironment(f,stage),cwd:f.root,stdio:['ignore','pipe','pipe',f.parentFd,f.draftFd]});
 const report={kind:'test-only-DYLD-syscall-self-exit',stage,pid:child.pid,actualExitCode:child.status,signal:child.signal,error:child.error?.message??null,stderr:child.stderr?.toString().slice(0,2048),stdout:child.stdout?.toString().slice(0,2048),helperSha256:pin,librarySha256:hash(fs.readFileSync(library)),originalOperationId:f.operationId,recoveryOperationId:f.recoveryOperationId};
 fs.writeFileSync(join(base,'fault-'+stage+'-'+f.operationId+'.safe.json'),JSON.stringify(report),{flag:'wx',mode:0o600});expect(child.status,JSON.stringify(report)).toBe(77);expect(child.signal).toBeNull();expect(hash(fs.readFileSync(bin))).toBe(pin);
}
mac.each(['prepared','captured','published'])('recovers actual product helper interrupted after %s using a NEW operation',stage=>{
 const f=fixture();interrupt(f,stage);const before=inspectPreservedFileSync(f.request);expect(before.inactive).toBe(true);expect(before.terminal).toBe(false);expect(fs.existsSync(join(f.bucket,'complete.json'))).toBe(false);
 const capturedInode=fs.existsSync(join(f.bucket,'captured'))?fs.statSync(join(f.bucket,'captured')).ino:null;
 const result=recoverPreservedFileSync(f.request);expect(result).toMatchObject({state:'recovered',duplicate:false,originalOperationId:f.operationId,recoveryOperationId:f.recoveryOperationId,receipt:{state:'applied',draftSha256:hash('A 原稿')}});
 expect(fs.readFileSync(f.path,'utf8')).toBe('A 原稿');expect(fs.statSync(f.bucket).mode&0o777).toBe(0o500);
 const old=inspectPreservedFileSync(f.request),fresh=inspectPreservedFileSync({...f.request,operationId:f.recoveryOperationId});expect(old).toMatchObject({state:'retired',retired:true,terminal:false,inactive:true});expect(fresh).toMatchObject({state:'applied',retired:false,terminal:true,inactive:true,contextSha256:result.contextSha256});
 expect(old.recoveryContext).toEqual(fresh.recoveryContext);expect(result.receipt.expectedSha256).toBe(stage==='captured'?null:stage==='published'?hash('B 成果'):hash('A 原稿'));
 if(capturedInode!==null)expect(fs.statSync(join(f.bucket,'captured')).ino).toBe(capturedInode);
 const files=fs.readdirSync(f.parent);expect(recoverPreservedFileSync(f.request)).toMatchObject({state:'recovered',duplicate:true});expect(fs.readdirSync(f.parent)).toEqual(files);
});
mac('D occupying the capture gap is retained and causes explicit recovery to refuse',()=>{
 const f=fixture();interrupt(f,'captured');fs.writeFileSync(f.path,'D 新保存',{mode:0o644});expect(()=>recoverPreservedFileSync(f.request)).toThrow();expect(fs.readFileSync(f.path,'utf8')).toBe('D 新保存');expect(fs.readFileSync(join(f.bucket,'captured'),'utf8')).toBe('A 原稿');expect(fs.existsSync(join(f.parent,'.tongzhou-preserve-'+f.recoveryOperationId))).toBe(false);
});
mac('late C written through captured old FD prevents recovery and remains preserved',()=>{
 const f=fixture(),old=fs.openSync(f.path,'r+');fds.push(old);interrupt(f,'captured');fs.ftruncateSync(old,0);fs.writeSync(old,'C 迟到');fs.fsyncSync(old);expect(inspectPreservedFileSync(f.request)).toMatchObject({capturedChanged:true});expect(()=>recoverPreservedFileSync(f.request)).toThrow();expect(fs.readFileSync(join(f.bucket,'captured'),'utf8')).toBe('C 迟到');expect(fs.existsSync(f.path)).toBe(false);
});
mac.each(['late-before-mkdir','late-before-lock','late-before-flock'])('permanent source fence blocks frozen C54 helper paused at %s',async stage=>{
 const f=fixture(),legacy=join(base,'c54-preserve-file.bin');expect(hash(fs.readFileSync(legacy))).toBe('e641a62787b3e8575ba4baccec4344023b4be2615e652f39ae1cf2d00c20a8de');
 const child=cp.spawn(legacy,f.args,{env:faultEnvironment(f,stage),cwd:f.root,stdio:['ignore','pipe','pipe',f.parentFd,f.draftFd,'pipe','pipe']}),pipes=child.stdio as unknown as (Readable|Writable|null)[];let output='',error='';child.stdout!.on('data',b=>output+=b);child.stderr!.on('data',b=>error+=b);
 const closed=new Promise<{code:number|null;signal:NodeJS.Signals|null}>((accept,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>accept({code,signal}));});
 const ready=new Promise<void>((accept,reject)=>{pipes[5]!.once('data',()=>accept());child.once('error',reject);child.once('exit',(code,signal)=>reject(Error('late fixture exited before barrier '+code+'/'+signal)));});let result,terminal;
 try{await ready;result=recoverPreservedFileSync(f.request);}finally{const pipe=pipes[6] as Writable;pipe.on('error',()=>{});pipe.end('C');terminal=await closed;fs.writeFileSync(join(base,'late-terminal-'+f.operationId+'.safe.json'),JSON.stringify({stage,pid:child.pid,...terminal,stdout:output.slice(0,2048),stderr:error.slice(0,2048)}),{flag:'wx',mode:0o600});}
 expect(result).toMatchObject({state:'recovered'});expect(terminal).toEqual({code:1,signal:null});expect(error).toBe('');expect(JSON.parse(output).published).toBe(false);expect(fs.readFileSync(f.path,'utf8')).toBe('A 原稿');expect(fs.statSync(f.bucket).mode&0o777).toBe(0o500);
 fs.writeFileSync(join(base,'late-'+stage+'-'+f.operationId+'.safe.json'),JSON.stringify({kind:'frozen-C54-helper-real-pause-before-old-mutation',stage,pid:child.pid,actualExitCode:terminal.code,signal:terminal.signal,legacySha256:hash(fs.readFileSync(legacy)),recoveryState:result?.state,oldBucketMode:0o500,originalUnchanged:true}),{flag:'wx',mode:0o600});
});
mac('creation interrupted after publishing B can explicitly return to originally absent',()=>{
 const f=fixture();fs.unlinkSync(f.path);f.args[2]='-';f.args[3]='-';const request={...f.request,expectedBeforeSha256:null};interrupt(f,'published');const result=recoverPreservedFileSync(request);
 expect(result).toMatchObject({state:'recovered',receipt:{state:'applied',draftSha256:null,published:false,expectedSha256:hash('B 成果')}});expect(fs.existsSync(f.path)).toBe(false);expect(fs.readFileSync(join(f.parent,'.tongzhou-preserve-'+f.recoveryOperationId,'captured'),'utf8')).toBe('B 成果');
});
mac('deletion interrupted with captured A restores a full new A without consuming capture',()=>{
 const f=fixture();f.args[5]='-';f.args[6]='-';const request={...f.request,expectedAfterSha256:null};interrupt(f,'captured');const inode=fs.statSync(join(f.bucket,'captured')).ino,result=recoverPreservedFileSync(request);
 expect(result).toMatchObject({state:'recovered',receipt:{state:'applied',draftSha256:hash('A 原稿'),expectedSha256:null}});expect(fs.readFileSync(f.path,'utf8')).toBe('A 原稿');expect(fs.statSync(join(f.bucket,'captured')).ino).toBe(inode);
});
mac('unknown recovery does not reverse its captured B or replay a second attempt',()=>{
 const f=fixture();interrupt(f,'published');const old=inspectPreservedFileSync(f.request),info=fs.fstatSync(f.parentFd,{bigint:true}),args=['recover',f.request.basename,f.operationId,f.recoveryOperationId,f.request.expectedBeforeSha256,f.request.expectedAfterSha256,String(f.request.expectedMode),info.dev.toString(),info.ino.toString(),...['prepared.json','captured.json','conflict.json','complete.json'].map(n=>old.phaseHashes?.[n]??'-')];
 const stopped=cp.spawnSync(bin,args,{env:faultEnvironment({...f,operationId:f.recoveryOperationId},'published'),cwd:f.root,stdio:['ignore','pipe','pipe',f.parentFd,'ignore']});
 fs.writeFileSync(join(base,'recovery-interrupted-'+f.recoveryOperationId+'.safe.json'),JSON.stringify({kind:'test-only-DYLD-recovery-published-self-exit',originalOperationId:f.operationId,recoveryOperationId:f.recoveryOperationId,pid:stopped.pid,actualExitCode:stopped.status,signal:stopped.signal,stderr:stopped.stderr?.toString().slice(0,2048),helperSha256:hash(fs.readFileSync(bin))}),{flag:'wx',mode:0o600});expect(stopped.status).toBe(77);expect(stopped.signal).toBeNull();
 const newBucket=join(f.parent,'.tongzhou-preserve-'+f.recoveryOperationId);expect(fs.existsSync(join(newBucket,'complete.json'))).toBe(false);expect(inspectPreservedFileSync({...f.request,operationId:f.recoveryOperationId})).toMatchObject({terminal:false,inactive:true});
 expect(()=>recoverPreservedFileSync(f.request)).toThrow();expect(()=>recoverPreservedFileSync({...f.request,operationId:f.recoveryOperationId,recoveryOperationId:randomUUID(),expectedBeforeSha256:hash('B 成果'),expectedAfterSha256:hash('A 原稿')})).toThrow();
 expect(fs.readFileSync(f.path,'utf8')).toBe('A 原稿');expect(fs.readFileSync(join(newBucket,'captured'),'utf8')).toBe('B 成果');
});
