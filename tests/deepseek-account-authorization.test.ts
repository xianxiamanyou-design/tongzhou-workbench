import {afterEach, expect, it, vi} from 'vitest';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import type {ChildProcess} from 'node:child_process';
import {mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {observeDeepSeekAccountAuthorization, prepareDeepSeekAccountAuthorization} from '../apps/worker/src/deepseek-account-authorization.js';
import {deepSeekAccountAuthorizationHostSource} from '../apps/worker/src/deepseek-account-authorization-host.js';

const roots:string[]=[];
afterEach(async()=>{vi.useRealTimers();vi.restoreAllMocks();for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
const token='synthetic-account-grant-not-real';
const authUrl='https://platform.deepseek.com/dsh/authorize?id=synthetic-request';
const authorized={kind:'authorized',issuer:'https://platform.deepseek.com',accountId:'selected-synthetic-account',token};
function childFixture(expectedAccountId?:string){
 const c=Object.assign(new EventEmitter(),{connected:true,pid:123,stderr:new PassThrough(),
  send:vi.fn((_value:unknown,callback:(e?:Error)=>void)=>callback()),kill:vi.fn()});
 const verify=vi.fn(async()=>{});
 const handle=observeDeepSeekAccountAuthorization(c as unknown as ChildProcess,1000,verify,expectedAccountId);
 const message=(m:unknown)=>c.emit('message',m);
 const ready=()=>{message({kind:'ready'});message({kind:'waiting-browser',authorizeUrl:authUrl});};
 const end=(clean=true,code=0)=>{message({kind:'closed',clean});c.emit('close',code,null);};
 return{c,verify,handle,message,ready,end};
}
it('returns a grant only after the private report, clean receipt, actual exit and unchanged installation',async()=>{
 const f=childFixture();f.ready();expect(f.c.send).toHaveBeenCalledExactlyOnceWith({kind:'start'},expect.any(Function));
 expect(f.handle.snapshot()).toEqual({state:'waiting-browser',authorizeUrl:authUrl});f.message(authorized);
 expect(JSON.stringify(f.handle.snapshot())).not.toContain(token);expect(f.verify).not.toHaveBeenCalled();
 let resolved=false;void f.handle.result.then(()=>{resolved=true;});await Promise.resolve();expect(resolved).toBe(false);
 f.end();expect(await f.handle.result).toEqual({issuer:authorized.issuer,accountId:authorized.accountId,token});
 expect(f.verify).toHaveBeenCalledOnce();expect(f.handle.snapshot()).toEqual({state:'closed'});
});
it.each(['http://platform.deepseek.com/dsh/authorize','https://platform.deepseek.com.evil.invalid/dsh/authorize',
 'https://user@platform.deepseek.com/dsh/authorize','https://platform.deepseek.com/dsh/authorize#token',
 'https://platform.deepseek.com/other'])('rejects an authorization URL %s without a credential or redirect',async url=>{
 const f=childFixture();f.message({kind:'ready'});f.message({kind:'waiting-browser',authorizeUrl:url});f.end();
 await expect(f.handle.result).rejects.toThrow('未完成');expect(f.verify).not.toHaveBeenCalled();
 expect(JSON.stringify(f.handle.snapshot())).not.toContain(url);expect(f.c.send).toHaveBeenCalledWith({kind:'cancel'},expect.any(Function));
});
it.each(['wrong-issuer','missing-account','token-whitespace','extra-key','before-browser','duplicate'])('rejects %s from the private channel',async mode=>{
 const f=childFixture();if(mode==='before-browser')f.message({kind:'ready'});else f.ready();
 const m={...authorized,...mode==='wrong-issuer'?{issuer:'https://evil.invalid'}:{},...mode==='missing-account'?{accountId:''}:{},
  ...mode==='token-whitespace'?{token:'private secret'}:{},...mode==='extra-key'?{extra:'unsafe'}:{}};
 f.message(m);if(mode==='duplicate')f.message(m);f.end();
 await expect(f.handle.result).rejects.toThrow('未完成');expect(f.verify).not.toHaveBeenCalled();
});
it.each(['unclean','missing-receipt','nonzero-exit','failed'])('does not keep credentials on %s',async mode=>{
 const f=childFixture();f.ready();f.message(authorized);
 if(mode==='failed')f.message({kind:'failed'});
 if(mode==='missing-receipt')f.c.emit('close',0,null);else f.end(mode!=='unclean',mode==='nonzero-exit'?1:0);
 await expect(f.handle.result).rejects.toThrow();expect(f.verify).not.toHaveBeenCalled();
 expect(f.handle.snapshot()).toEqual({state:'failed'});
});
it('cancel before readiness prevents start and suppresses a late authorization',async()=>{
 const f=childFixture(),done=f.handle.cancel();f.message({kind:'ready'});f.message(authorized);f.end();await done;
 await expect(f.handle.result).rejects.toThrow('未完成');expect(f.c.send.mock.calls.every(c=>(c[0] as {kind:string}).kind==='cancel')).toBe(true);
});
it('cancel after a grant but before clean exit does not keep it',async()=>{
 const f=childFixture();f.ready();f.message(authorized);const done=f.handle.cancel();f.end();await done;
 await expect(f.handle.result).rejects.toThrow('未完成');
});
it.each(['selected-synthetic-account','different-account'])('reconnecting is bound to the original account %s',async expected=>{
 const f=childFixture(expected);f.ready();f.message(authorized);f.end();
 if(expected===authorized.accountId)expect((await f.handle.result).accountId).toBe(expected);
 else{await expect(f.handle.result).rejects.toMatchObject({code:'DSH_ACCOUNT_MISMATCH',dshAuthorizationClosed:true});expect(f.verify).not.toHaveBeenCalled();}
});
it('an installation change after exit discards the pending grant',async()=>{
 const f=childFixture();f.verify.mockRejectedValue(Error('private diagnostic'));
 f.ready();f.message(authorized);f.end();await expect(f.handle.result).rejects.toThrow('未完成');
 await expect(f.handle.result).rejects.not.toThrow('private diagnostic');
});
it('cancel during final verification prevents a late success',async()=>{
 const f=childFixture();let finish!:()=>void;f.verify.mockImplementation(()=>new Promise<void>(yes=>{finish=yes;}));
 f.ready();f.message(authorized);f.end();await f.handle.cancel();finish();await expect(f.handle.result).rejects.toThrow('未完成');
});
it('observes a spawn failure without trying a second process or exposing diagnostics',async()=>{
 const f=childFixture();f.c.emit('error',Error(token));f.c.emit('close',-2,null);
 await expect(f.handle.result).rejects.toThrow('待核实');expect(f.c.send).not.toHaveBeenCalled();expect(f.verify).not.toHaveBeenCalled();
});
it('deadline cancels the one attempt and missing exit stays unverified',async()=>{
 vi.useFakeTimers();const f=childFixture();f.ready();await vi.advanceTimersByTimeAsync(2000);
 expect(f.c.send).toHaveBeenCalledWith({kind:'cancel'},expect.any(Function));
 await vi.advanceTimersByTimeAsync(11000);expect(f.c.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
 await vi.advanceTimersByTimeAsync(10000);await expect(f.handle.result).rejects.toThrow('待核实');
 f.c.emit('close',0,null);expect(f.verify).not.toHaveBeenCalled();
});
it('source contains only official login seams, no credential-file or task/model discovery',()=>{
 const source=deepSeekAccountAuthorizationHostSource('/固定 中文/runtime',300000);
 for(const name of ['dsh-authorization','dsh-deepseek-account-platform','dsh-credentials'])expect(source).toContain(name);
 for(const name of ['credentials-local','.credentials.yaml','readFile','dsh-llm-deepseek','runProfile','DEEPSEEK_API_KEY'])expect(source).not.toContain(name);
 expect(source).toContain("server.listen(0,'127.0.0.1'");expect(source).toContain('logoutMaxRetries:0');
 expect(()=>deepSeekAccountAuthorizationHostSource('relative',300000)).toThrow();
 expect(()=>deepSeekAccountAuthorizationHostSource('/fixed',900000)).toThrow();
});
it('preparation only checks installation; it creates no files or process and refuses changed identity',async()=>{
 const base=fileURLToPath(new URL('../.local/agent-evolution-c62-20261023/compatibility/tests/',import.meta.url));
 await mkdir(base,{recursive:true,mode:0o700});const root=await realpath(await mkdtemp(join(base,'授权 中文 空格 ')));roots.push(root);
 const installation={fingerprint:'a'.repeat(64),runtimeRoot:'/fixed/official',archiveHash:'b'.repeat(64),executable:'/fixed/executable'};
 const inspect=vi.fn(async()=>({...installation})),spawn=vi.fn(()=>{throw Error('No process expected');});
 const prepared=await prepareDeepSeekAccountAuthorization({privateRoot:root},{inspectInstallation:inspect as any,spawn:spawn as any});
 expect(await readdir(root)).toEqual([]);expect(spawn).not.toHaveBeenCalled();
 installation.fingerprint='c'.repeat(64);await expect(prepared.start()).rejects.toThrow('未完成');
 await expect(prepared.start()).rejects.toThrow('不重复');expect(spawn).not.toHaveBeenCalled();expect(await readdir(root)).toEqual([]);
 const link=root+'-link';await symlink(root,link);roots.push(link);
 await expect(prepareDeepSeekAccountAuthorization({privateRoot:link},{inspectInstallation:inspect as any})).rejects.toThrow('未完成');
});
it.each(['normal','tampered-script'])('launcher uses a private isolated home and rejects %s without ambient credentials',async mode=>{
 const base=fileURLToPath(new URL('../.local/agent-evolution-c62-20261023/compatibility/tests/',import.meta.url));
 await mkdir(base,{recursive:true,mode:0o700});const root=await realpath(await mkdtemp(join(base,'独立登录 中文 ')));roots.push(root);
 const installation={fingerprint:'a'.repeat(64),runtimeRoot:'/fixed/official',archiveHash:'b'.repeat(64),executable:'/fixed/executable'};
 let checks=0;
 const inspect=vi.fn(async()=>{
  if(++checks===3&&mode==='tampered-script')await writeFile(join(root,(await readdir(root))[0],'authorize.mjs'),'changed');
  return{...installation};
 });
 const c=Object.assign(new EventEmitter(),{connected:true,pid:321,stderr:new PassThrough(),
  send:vi.fn((_value:unknown,callback:(e?:Error)=>void)=>callback()),kill:vi.fn()});
 const spawn=vi.fn(()=>c as unknown as ChildProcess);
 const prepared=await prepareDeepSeekAccountAuthorization({privateRoot:root,expectedAccountId:'owner'},
  {inspectInstallation:inspect as any,spawn:spawn as any});
 if(mode==='tampered-script'){
  await expect(prepared.start()).rejects.toThrow('未完成');expect(spawn).not.toHaveBeenCalled();return;
 }
 const handle=await prepared.start();
 const call=spawn.mock.calls[0] as unknown as [string,string[],{cwd:string;env:Record<string,string>;stdio:string[]}];
 expect(call[0]).toBe('/fixed/executable');expect(call[1]).toEqual(['--expose-internals',join(call[2].cwd,'authorize.mjs')]);
 expect(call[2].env).toEqual({HOME:join(call[2].cwd,'home'),DSH_HOME:join(call[2].cwd,'home','dsh'),
  PATH:'/usr/bin:/bin',ELECTRON_RUN_AS_NODE:'1',DSH_TELEMETRY_DISABLED:'1'});
 expect(call[2].stdio).toEqual(['ignore','ignore','pipe','ipc']);
 expect(await readFile(call[1][1],'utf8')).toContain('MemoryCredentials');
 c.emit('message',{kind:'ready'});c.emit('message',{kind:'waiting-browser',authorizeUrl:authUrl});
 c.emit('message',{...authorized,accountId:'owner'});c.emit('message',{kind:'closed',clean:true});c.emit('close',0,null);
 expect((await handle.result).accountId).toBe('owner');
 await expect(prepared.start()).rejects.toThrow('不重复');
});
