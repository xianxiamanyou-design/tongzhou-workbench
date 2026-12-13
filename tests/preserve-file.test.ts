/** Actual fixed native helper, synthetic files only. The final supervision
 * case explicitly mocks spawnSync; no filesystem case mocks the helper. */
import {afterEach,expect,it,vi} from 'vitest';
import fs from 'node:fs';
import cp from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {resolve,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {preserveFileSync,inspectPreservedFileSync,inspectPreservedFileHelperSync,filePreservationHelperPins} from '../packages/local-files/src/preserve-file.mjs';
const roots:string[]=[],fds:number[]=[],mac=it.skipIf(process.platform!=='darwin'),base=resolve('.local/validation-c54-20261016/native-preserve/fixtures');
const hash=(x:string|Buffer)=>createHash('sha256').update(x).digest('hex');
afterEach(()=>{vi.restoreAllMocks();for(const fd of fds.splice(0))try{fs.closeSync(fd);}catch{}for(const root of roots.splice(0))fs.rmSync(root,{recursive:true,force:true});});
function fixture(old:string|Buffer|null='A',draft:string|Buffer='B'){
 fs.mkdirSync(base,{recursive:true,mode:0o700});const root=fs.mkdtempSync(join(base,'case-'));roots.push(root);
 const parent=join(root,'原件 空格'),path=join(parent,'文稿.txt'),staged=join(root,'draft');fs.mkdirSync(parent,{mode:0o700});
 if(old!==null)fs.writeFileSync(path,old,{mode:0o644});fs.writeFileSync(staged,draft,{mode:0o600});
 const p=fs.openSync(parent,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW),d=fs.openSync(staged,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);fds.push(p,d);fs.fsyncSync(d);
 const operationId=randomUUID(),request={parentFd:p,basename:'文稿.txt',operationId,expectedSha256:old===null?null:hash(old),expectedMode:old===null?undefined:0o644,desiredMode:0o644,draftFd:d,draftSha256:hash(draft),draftBytes:Buffer.byteLength(draft)};
 return {root,parent,path,staged,p,d,request,bucket:join(parent,'.tongzhou-preserve-'+operationId)};
}
mac('fixed universal source and binary pins are checked without running a transaction',()=>{expect(inspectPreservedFileHelperSync()).toMatchObject({helperBytes:expect.any(Number),helperSha256:expect.stringMatching(/^[a-f0-9]{64}$/)});});
mac('preserves original inode and publishes complete bytes and mode',()=>{
 const f=fixture(),ino=fs.statSync(f.path).ino,result=preserveFileSync(f.request);
 expect(result).toMatchObject({state:'applied',captured:true,published:true,restored:false});
 expect(fs.readFileSync(f.path,'utf8')).toBe('B');expect(fs.readFileSync(join(f.bucket,'captured'),'utf8')).toBe('A');expect(fs.statSync(join(f.bucket,'captured')).ino).toBe(ino);
 expect(inspectPreservedFileSync(f.request)).toMatchObject({state:'applied',terminal:true,inactive:true,capturedChanged:false,targetChanged:false,capturedFile:{content:Buffer.from('A')}});
 expect(fs.statSync(f.bucket).mode&0o777).toBe(0o700);expect(fs.statSync(f.path).mode&0o777).toBe(0o644);
});
mac('old open writable FD saves remain in captured inode after success',()=>{
 const f=fixture(),fd=fs.openSync(f.path,'r+');fds.push(fd);preserveFileSync(f.request);fs.writeSync(fd,Buffer.from('C'),0,1,0);fs.fsyncSync(fd);
 expect(fs.readFileSync(f.path,'utf8')).toBe('B');expect(fs.readFileSync(join(f.bucket,'captured'),'utf8')).toBe('C');
 expect(inspectPreservedFileSync(f.request)).toMatchObject({state:'incomplete',terminal:false,inactive:true,capturedChanged:true,reason:'captured-file-changed',capturedFile:{content:Buffer.from('C')}});
});
mac('external save C after last read A is restored and not overwritten by B',()=>{
 const f=fixture();fs.writeFileSync(f.path,'C');expect(preserveFileSync(f.request)).toMatchObject({state:'conflict',code:'expected-file-changed',published:false,restored:true});
 expect(fs.readFileSync(f.path,'utf8')).toBe('C');expect(fs.readFileSync(join(f.bucket,'draft'),'utf8')).toBe('B');expect(inspectPreservedFileSync(f.request)).toMatchObject({state:'conflict',terminal:true,inactive:true});
});
mac('expected absent create preserves unexpected newly created C',()=>{
 const f=fixture(null);fs.writeFileSync(f.path,'C',{mode:0o644});expect(preserveFileSync(f.request)).toMatchObject({state:'conflict',restored:true});expect(fs.readFileSync(f.path,'utf8')).toBe('C');
});
mac('creates absent target with a legitimate empty draft',()=>{
 const f=fixture(null,'');expect(preserveFileSync(f.request)).toMatchObject({state:'applied',captured:false,published:true});expect(fs.readFileSync(f.path).length).toBe(0);expect(inspectPreservedFileSync(f.request)).toMatchObject({state:'applied',terminal:true});
});
mac('missing original conflicts without silently recreating it',()=>{
 const f=fixture();fs.unlinkSync(f.path);expect(preserveFileSync(f.request)).toMatchObject({state:'conflict',captured:false,published:false});expect(fs.existsSync(f.path)).toBe(false);
});
mac('delete retains actual original and a new operation can restore it',()=>{
 const f=fixture(),{draftFd,draftSha256,draftBytes,...deletion}=f.request;expect(preserveFileSync(deletion)).toMatchObject({state:'applied',code:'deleted'});expect(fs.existsSync(f.path)).toBe(false);
 expect(inspectPreservedFileSync(f.request)).toMatchObject({state:'applied',terminal:true,capturedFile:{content:Buffer.from('A')}});
 const restoredDraft=join(f.root,'restore-draft');fs.writeFileSync(restoredDraft,'A',{mode:0o600});const fd=fs.openSync(restoredDraft,'r');fds.push(fd);
 expect(preserveFileSync({...f.request,operationId:randomUUID(),expectedSha256:null,expectedMode:undefined,draftFd:fd,draftSha256:hash('A'),draftBytes:1})).toMatchObject({state:'applied',captured:false});expect(fs.readFileSync(f.path,'utf8')).toBe('A');
});
mac('group writable original mode remains exact without chmod of captured inode',()=>{
 const f=fixture();fs.chmodSync(f.path,0o664);expect(preserveFileSync({...f.request,expectedMode:0o664,desiredMode:0o664})).toMatchObject({state:'applied'});expect(fs.statSync(f.path).mode&0o777).toBe(0o664);expect(fs.statSync(join(f.bucket,'captured')).mode&0o777).toBe(0o664);
});
mac('mode change conflicts even with equal content',()=>{
 const f=fixture();fs.chmodSync(f.path,0o600);expect(preserveFileSync(f.request)).toMatchObject({state:'conflict',restored:true});expect(fs.statSync(f.path).mode&0o777).toBe(0o600);
});
mac.each(['symlink','hardlink'] as const)('does not follow or overwrite unexpected %s',kind=>{
 const f=fixture(),other=join(f.root,'other');fs.writeFileSync(other,'C',{mode:0o600});fs.unlinkSync(f.path);if(kind==='symlink')fs.symlinkSync(other,f.path);else fs.linkSync(other,f.path);
 expect(preserveFileSync(f.request)).toMatchObject({state:'conflict',restored:true,published:false});expect(fs.readFileSync(other,'utf8')).toBe('C');expect(fs.readFileSync(f.path,'utf8')).toBe('C');
});
mac('ancestor symlink swap cannot redirect already opened parent dirfd',()=>{
 const f=fixture(),moved=f.parent+'-moved',other=join(f.root,'other');fs.mkdirSync(other,{mode:0o700});fs.writeFileSync(join(other,'文稿.txt'),'C',{mode:0o600});fs.renameSync(f.parent,moved);fs.symlinkSync(other,f.parent);
 expect(preserveFileSync(f.request)).toMatchObject({state:'applied'});expect(fs.readFileSync(join(other,'文稿.txt'),'utf8')).toBe('C');expect(fs.readFileSync(join(moved,'文稿.txt'),'utf8')).toBe('B');expect(fs.readFileSync(join(moved,'.tongzhou-preserve-'+f.request.operationId,'captured'),'utf8')).toBe('A');
});
mac('completed operation cannot be reused or resumed',()=>{
 const f=fixture();preserveFileSync(f.request);expect(()=>preserveFileSync(f.request)).toThrow();expect(fs.readFileSync(f.path,'utf8')).toBe('B');expect(fs.readFileSync(join(f.bucket,'captured'),'utf8')).toBe('A');
});
mac('later target save is distinguished from changed captured history',()=>{
 const f=fixture();preserveFileSync(f.request);fs.writeFileSync(f.path,'D');expect(inspectPreservedFileSync(f.request)).toMatchObject({state:'applied',terminal:true,targetChanged:true,capturedChanged:false});
});
mac('inspection of absent operation does not create files',()=>{
 const f=fixture(),before=fs.readdirSync(f.parent);expect(inspectPreservedFileSync(f.request)).toMatchObject({state:'absent',exists:false,terminal:false,inactive:true});expect(fs.readdirSync(f.parent)).toEqual(before);
});
mac.each(['world writable parent','unsafe draft','wrong digest','wrong size','path traversal'] as const)('rejects %s before capture',kind=>{
 const f=fixture(),request={...f.request};if(kind==='world writable parent')fs.chmodSync(f.parent,0o777);if(kind==='unsafe draft')fs.chmodSync(f.staged,0o644);if(kind==='wrong digest')request.draftSha256='0'.repeat(64);if(kind==='wrong size')request.draftBytes=2;if(kind==='path traversal')request.basename='../other';
 expect(()=>preserveFileSync(request)).toThrow();expect(fs.readFileSync(f.path,'utf8')).toBe('A');expect(fs.existsSync(f.bucket)).toBe(false);
});
mac('real external occupant in capture/publish gap survives',async()=>{
 const size=2*1024*1024,f=fixture(Buffer.alloc(size,65),Buffer.alloc(size,66)),ready=join(f.root,'watch-ready'),done=join(f.root,'watch-done');
 const code="const fs=require('node:fs');const [marker,target,ready,done]=process.argv.slice(1);fs.writeFileSync(ready,'ready',{flag:'wx'});const until=Date.now()+8000;let wrote=false;while(Date.now()<until){if(fs.existsSync(marker)){try{fs.writeFileSync(target,'C',{flag:'wx',mode:0o600});wrote=true;break;}catch(e){if(e.code!=='EEXIST')throw e;}}if(fs.existsSync(done))break;}fs.writeFileSync(ready+'.result',wrote?'occupant-created':'gap-not-observed');process.exit(wrote?0:3);";
 const child=cp.spawn(process.execPath,['-e',code,join(f.bucket,'captured.json'),f.path,ready,done],{cwd:f.root,env:{PATH:process.env.PATH??''},stdio:['ignore','ignore','pipe']});let stderr='';child.stderr.on('data',b=>stderr+=String(b));const closed=new Promise<{code:number|null;signal:NodeJS.Signals|null}>((accept,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>accept({code,signal}));});
 for(let n=0;n<500&&!fs.existsSync(ready);n++)await new Promise(a=>setTimeout(a,5));expect(fs.existsSync(ready)).toBe(true);
 let result;try{result=preserveFileSync(f.request);}finally{fs.writeFileSync(done,'done');}
 expect(await closed).toEqual({code:0,signal:null});expect(stderr).toBe('');expect(result).toMatchObject({state:'conflict',restored:false,published:false,code:'new-occupant-retained'});expect(fs.readFileSync(f.path,'utf8')).toBe('C');expect(hash(fs.readFileSync(join(f.bucket,'captured')))).toBe(hash(Buffer.alloc(size,65)));expect(hash(fs.readFileSync(join(f.bucket,'draft')))).toBe(hash(Buffer.alloc(size,66)));
});
mac('unproven native termination is unknown and never retried (mocked supervision)',()=>{
 const f=fixture(),spawn=vi.spyOn(cp,'spawnSync').mockReturnValue({pid:2147000000,output:[],stdout:Buffer.alloc(0),stderr:Buffer.alloc(0),status:null,signal:null,error:Object.assign(Error('synthetic'),{code:'EIO'})});
 let error;try{preserveFileSync(f.request);}catch(e){error=e;}expect(error).toMatchObject({code:'ERR_PRESERVED_FILE',unknown:true,closed:false,descriptor:{operationId:f.request.operationId}});expect(spawn).toHaveBeenCalledOnce();expect(fs.readFileSync(f.path,'utf8')).toBe('A');
});
mac('actual held flock prevents inspection from declaring the operation inactive',async()=>{
 const f=fixture();preserveFileSync(f.request);const ready=join(f.root,'lock-ready');
 const code="import os,fcntl,sys,select\nf=os.open(sys.argv[1],os.O_RDONLY);fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)\nopen(sys.argv[2],'x').write('ready')\nselect.select([sys.stdin],[],[],8)\nos.close(f)\n";
 const child=cp.spawn('/usr/bin/python3',['-c',code,join(f.bucket,'operation.lock'),ready],{cwd:f.root,stdio:['pipe','ignore','pipe']});let stderr='';child.stderr.on('data',b=>stderr+=String(b));const closed=new Promise<{code:number|null;signal:NodeJS.Signals|null}>((accept,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>accept({code,signal}));});let observed;
 try{for(let n=0;n<500&&!fs.existsSync(ready);n++)await new Promise(a=>setTimeout(a,5));expect(fs.existsSync(ready)).toBe(true);observed=inspectPreservedFileSync(f.request);}finally{child.stdin.end();}
 expect(await closed).toEqual({code:0,signal:null});expect(stderr).toBe('');expect(observed).toMatchObject({state:'incomplete',active:true,inactive:false,terminal:false,reason:'operation-active'});expect(inspectPreservedFileSync(f.request)).toMatchObject({state:'applied',inactive:true,terminal:true});
});
mac('inactive but missing complete checkpoint cannot be mistaken for a completed operation',()=>{
 const f=fixture();preserveFileSync(f.request);fs.unlinkSync(join(f.bucket,'complete.json'));expect(inspectPreservedFileSync(f.request)).toMatchObject({state:'incomplete',inactive:true,terminal:false,phase:'capture',reason:'no-terminal-checkpoint',capturedFile:{content:Buffer.from('A')}});
});
mac('renaming a private phase log cannot fabricate a completed phase',()=>{
 const f=fixture();preserveFileSync(f.request);fs.unlinkSync(join(f.bucket,'complete.json'));fs.copyFileSync(join(f.bucket,'prepared.json'),join(f.bucket,'complete.json'));fs.chmodSync(join(f.bucket,'complete.json'),0o600);expect(()=>inspectPreservedFileSync(f.request)).toThrow();
});
mac('standalone inline helper uses only a synthetic private HOME and performs a real transaction',()=>{
 const f=fixture(),home=join(f.root,'synthetic-home'),module=join(f.root,'inline.mjs');fs.mkdirSync(home,{mode:0o700});
 const source=fs.readFileSync(resolve('packages/local-files/src/preserve-file.mjs'),'utf8'),bin=fs.readFileSync(resolve('scripts/distribution/mac/preserve-file.bin'));expect(hash(bin)).toBe(filePreservationHelperPins.helperSha256);fs.writeFileSync(module,source.replace("'__TZ_FILE_PRESERVATION_BINARY__'","'"+bin.toString('base64')+"'"),{mode:0o600});
 const code="const fs=require('node:fs');const [module,parent,draft,op,expected,proposed]=process.argv.slice(1);import(module).then(m=>{const p=fs.openSync(parent,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY),d=fs.openSync(draft,'r');try{const r=m.preserveFileSync({parentFd:p,basename:'文稿.txt',operationId:op,expectedSha256:expected,expectedMode:420,desiredMode:420,draftFd:d,draftSha256:proposed,draftBytes:1});console.log(JSON.stringify({state:r.state}));}finally{fs.closeSync(p);fs.closeSync(d);}}).catch(()=>{process.exitCode=1;});";
 const result=cp.spawnSync(process.execPath,['-e',code,pathToFileURL(module).href,f.parent,f.staged,f.request.operationId,hash('A'),hash('B')],{cwd:f.root,env:{PATH:process.env.PATH??'',HOME:home},encoding:'utf8',maxBuffer:8192});
 expect(result.status).toBe(0);expect(result.signal).toBeNull();expect(result.stderr).toBe('');expect(JSON.parse(result.stdout)).toEqual({state:'applied'});expect(fs.readFileSync(f.path,'utf8')).toBe('B');
 const installed=join(home,'.tongzhou-file-preservation','native-'+filePreservationHelperPins.helperSha256+'.bin');expect(hash(fs.readFileSync(installed))).toBe(filePreservationHelperPins.helperSha256);expect(fs.statSync(installed).mode&0o777).toBe(0o700);
});
