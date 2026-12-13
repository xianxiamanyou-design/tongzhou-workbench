import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {EventEmitter} from 'node:events';
const mocked=vi.hoisted(()=>({spawn:vi.fn(),spawnSync:vi.fn()}));
vi.mock('node:child_process',()=>mocked);
import {auditWindowsDevicePrivateStorageAsync,windowsDeviceAclProgram} from '../apps/worker/src/device-private-storage.js';
import {windowsUserDataFoldersAsync,windowsUserDataFoldersProgram,auditWindowsDevicePrivateStorageAsync as sharedAudit} from '../packages/local-files/src/windows-private-storage.mjs';
const sid='S-1-5-21-1-2-3-1001';
const report=()=>({filesystem:'NTFS',currentSid:sid,ownerSid:sid,protected:true,reparse:false,directory:true,rules:[{sid,type:'Allow',rights:2032127}]});
class Child extends EventEmitter{stdout=new EventEmitter();stderr=new EventEmitter();stdin=Object.assign(new EventEmitter(),{end:vi.fn()});kill=vi.fn();}
function childWith(events:(child:Child)=>void){const child=new Child();child.stdin.end.mockImplementation(()=>{queueMicrotask(()=>events(child));});mocked.spawn.mockReturnValue(child);return child;}
function audit(operation:'ensure-directory'|'audit-directory'|'audit-file'='ensure-directory',path="D:\\配置 中文 '空格"){
 const descriptor=Object.getOwnPropertyDescriptor(process,'platform')!;
 try{Object.defineProperty(process,'platform',{...descriptor,value:'win32'});return auditWindowsDevicePrivateStorageAsync(path,operation);}
 finally{Object.defineProperty(process,'platform',descriptor);}
}
const turn=()=>new Promise<void>(resolve=>setImmediate(resolve));
function folders(){
 const descriptor=Object.getOwnPropertyDescriptor(process,'platform')!;
 try{Object.defineProperty(process,'platform',{...descriptor,value:'win32'});return windowsUserDataFoldersAsync();}
 finally{Object.defineProperty(process,'platform',descriptor);}
}
beforeEach(()=>{mocked.spawn.mockReset();mocked.spawnSync.mockReset();vi.stubEnv('SYSTEMROOT','C:\\Windows');});
afterEach(()=>{vi.unstubAllEnvs();});
describe('asynchronous Windows storage authority (simulated host, no NTFS proof)',()=>{
 it('shares the identical reviewed storage authority with the device and downloadable Agent client',()=>{
  expect(auditWindowsDevicePrivateStorageAsync).toBe(sharedAudit);
 });
 it('waits for a real known-folder process close and uses only system-returned Chinese/custom-drive paths',async()=>{
  const value={local:'D:\\中文 用户\\Local 空格',roaming:'E:\\我的资料\\Roaming'};
  const child=childWith(c=>{c.emit('spawn');c.stdout.emit('data',Buffer.from(JSON.stringify(value)));});
  const promise=folders();let settled=false;void promise.then(()=>{settled=true;});await turn();expect(settled).toBe(false);
  const [binary,args,options]=mocked.spawn.mock.calls[0]!;
  expect(binary).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');expect(args.at(-1)).toBe(windowsUserDataFoldersProgram);
  expect(child.stdin.end.mock.calls[0]![0]).toBeUndefined();expect(options).not.toHaveProperty('timeout');
  child.emit('close',0,null);expect(await promise).toEqual(value);expect(child.kill).not.toHaveBeenCalled();
 });
 it.each([{local:'D:\\correct',roaming:'\\\\server\\profile'},{local:'C:\\Windows',roaming:'C:\\NUL'},{local:'C:\\correct',roaming:'D:\\correct',extra:'untrusted'}])('rejects malformed system directories without falling back to AppData: %j',async value=>{
  vi.stubEnv('LOCALAPPDATA','C:\\synthetic-fallback');
  const child=childWith(c=>{c.emit('spawn');c.stdout.emit('data',Buffer.from(JSON.stringify(value)));c.emit('close',0,null);});
  await expect(folders()).rejects.toMatchObject({diagnosticCode:'TZ_WINDOWS_FOLDERS_RESPONSE_INVALID'});expect(child.kill).not.toHaveBeenCalled();expect(mocked.spawn).toHaveBeenCalledTimes(1);
 });
 it('waits for actual close even after complete ACL output, without a deadline, signal or synchronous subprocess',async()=>{
  const child=childWith(c=>{c.emit('spawn');c.stdout.emit('data',Buffer.from(JSON.stringify(report())));});
  const promise=audit();let settled=false;void promise.then(()=>{settled=true;});await turn();expect(settled).toBe(false);
  const [binary,args,options]=mocked.spawn.mock.calls[0]!;
  expect(binary).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');expect(args).toEqual(['-NoLogo','-NoProfile','-NonInteractive','-Command',windowsDeviceAclProgram]);
  for(const key of ['timeout','maxBuffer','signal','killSignal'])expect(options).not.toHaveProperty(key);
  expect(JSON.parse(child.stdin.end.mock.calls[0]![0])).toEqual({path:"D:\\配置 中文 '空格",operation:'ensure-directory'});
  child.emit('close',0,null);expect(await promise).toEqual(report());expect(child.kill).not.toHaveBeenCalled();expect(mocked.spawnSync).not.toHaveBeenCalled();
 });
 it('isolates the child environment without changing the caller or forwarding provider secrets',async()=>{
  vi.stubEnv('OPENAI_API_KEY','synthetic-not-real');vi.stubEnv('HTTPS_PROXY','synthetic-proxy');vi.stubEnv('PSModulePath','D:\\poison-ps7');vi.stubEnv('PATH','D:\\caller-tools');
  const before={...process.env};childWith(c=>{c.emit('spawn');c.stdout.emit('data',Buffer.from(JSON.stringify(report())));c.emit('close',0,null);});
  await audit();const {env,shell}=mocked.spawn.mock.calls[0]![2];
  expect(env).not.toHaveProperty('OPENAI_API_KEY');expect(env).not.toHaveProperty('HTTPS_PROXY');expect(env.PSModulePath).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules');
  expect(env.PATH).toBe('C:\\Windows\\System32');expect(shell).toBe(false);expect(process.env).toEqual(before);
 });
 it('drains overflow and waits for close instead of killing a possibly created directory or accepting a truncated report',async()=>{
  const child=childWith(c=>{c.emit('spawn');c.stdout.emit('data',Buffer.alloc(40000));c.stderr.emit('data',Buffer.from('synthetic private path'));});
  const promise=audit();await turn();expect(child.kill).not.toHaveBeenCalled();child.emit('close',0,null);
  await expect(promise).rejects.toMatchObject({diagnosticCode:'TZ_WINDOWS_STORAGE_OUTPUT_LIMIT'});expect(mocked.spawn).toHaveBeenCalledTimes(1);expect(child.kill).not.toHaveBeenCalled();
 });
 it.each(['nonzero','signal','input','output','process','malformed','utf8'] as const)('rejects %s without leaking private output or retrying',async mode=>{
  const child=childWith(c=>{
   c.emit('spawn');c.stdout.emit('data',mode==='malformed'?Buffer.from('synthetic private path'):mode==='utf8'?Buffer.from([0xc3]):Buffer.from(JSON.stringify(report())));
   if(mode==='input')c.stdin.emit('error',Error('synthetic private path'));
   if(mode==='output')c.stdout.emit('error',Error('synthetic private path'));
   if(mode==='process')c.emit('error',Error('synthetic private path'));
   c.emit('close',mode==='nonzero'?1:0,mode==='signal'?'SIGTERM':null);
  });
  const error=await audit().catch(error=>error);expect(error).toHaveProperty('diagnosticCode');expect(error.message).not.toContain('synthetic');expect(child.kill).not.toHaveBeenCalled();expect(mocked.spawn).toHaveBeenCalledTimes(1);
 });
 it('does not accept public ACLs or a reparse report even when the host exits successfully',async()=>{
  for(const patch of [{reparse:true},{protected:false},{rules:[...report().rules,{sid:'S-1-1-0',type:'Allow',rights:1}]}]){
   childWith(c=>{c.emit('spawn');c.stdout.emit('data',Buffer.from(JSON.stringify({...report(),...patch})));c.emit('close',0,null);});
   await expect(audit()).rejects.toMatchObject({diagnosticCode:'TZ_WINDOWS_STORAGE_PERMISSION_REJECTED'});
  }
 });
 it('does not start for invalid paths or operation names',async()=>{
  for(const path of ['C:\\..\\other','\\\\server\\share','C:\\NUL'])await expect(audit('ensure-directory',path)).rejects.toThrow();
  await expect(audit('run-program' as never)).rejects.toThrow();expect(mocked.spawn).not.toHaveBeenCalled();
 });
 it.runIf(process.platform!=='win32')('does not invoke a Windows host on another operating system',async()=>{
  await expect(auditWindowsDevicePrivateStorageAsync('D:\\private','audit-directory')).rejects.toThrow('仅在Windows');expect(mocked.spawn).not.toHaveBeenCalled();
 });
});
