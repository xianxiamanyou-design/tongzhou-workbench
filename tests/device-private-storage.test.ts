import {it,expect} from 'vitest';
import {validateWindowsDeviceAcl,windowsDevicePrivacyRequest,windowsDeviceAclProgram} from '../apps/worker/src/device-private-storage.js';
import {classifyWindowsStorageProbe} from '../scripts/validation/windows-storage-diagnostic.js';
const current='S-1-5-21-100-200-300-1001';
const report=()=>({filesystem:'NTFS',currentSid:current,ownerSid:current,protected:true,reparse:false,directory:true,rules:[{sid:current,type:'Allow',rights:2032127},{sid:'S-1-5-18',type:'Allow',rights:2032127},{sid:'S-1-5-32-544',type:'Allow',rights:2032127}]});
it('Windows ACL accepts only explicit trusted access and never treats chmod bits as a Windows proof',()=>{
 expect(validateWindowsDeviceAcl(report(),true,true).filesystem).toBe('NTFS');
 expect(validateWindowsDeviceAcl({...report(),directory:false,protected:false},false)).toBeDefined();
 for(const patch of [{filesystem:'FAT32'},{protected:false},{reparse:true},{ownerSid:'S-1-5-21-999'},{directory:false},{rules:[]},{currentSid:'not-a-sid'}])expect(()=>validateWindowsDeviceAcl({...report(),...patch},true,true)).toThrow();
 for(const extra of ['S-1-1-0','S-1-5-11','S-1-5-32-545','S-1-5-21-100-200-300-1002'])expect(()=>validateWindowsDeviceAcl({...report(),rules:[...report().rules,{sid:extra,type:'Allow',rights:1}]},true,true)).toThrow();
 expect(()=>validateWindowsDeviceAcl({...report(),rules:report().rules.slice(1)},true,true)).toThrow();
});
it('read-only Windows diagnostics distinguish timeout, process, script, format and ACL failures without raw output',()=>{
 const validate=(raw:unknown)=>validateWindowsDeviceAcl(raw,true);
 const classify=(result:Parameters<typeof classifyWindowsStorageProbe>[0])=>classifyWindowsStorageProbe(result,validate);
 expect(classify({status:null,error:{code:'ETIMEDOUT'},signal:'SIGTERM'}).classification).toBe('timeout');
 expect(classify({status:null,error:{code:'ENOENT'}}).classification).toBe('process-error');
 expect(classify({status:1,stdout:'private-token',stderr:'C:\\private-user-path'}).classification).toBe('script-error');
 expect(classify({status:0,stdout:'private-token'}).classification).toBe('format-error');
 expect(classify({status:0,stdout:JSON.stringify({...report(),filesystem:'FAT32'})}).classification).toBe('policy-rejected');
 expect(classify({status:0,stdout:JSON.stringify(report())}).classification).toBe('passed');
 const safe=JSON.stringify(classify({status:1,stdout:'private-token',stderr:'C:\\private-user-path'}));
 expect(safe).not.toContain('private-token');expect(safe).not.toContain('private-user-path');
});
it('Windows paths travel as JSON, not shell text; UNC/ADS/reparse aliases fail closed',()=>{
 const path="C:\\Users\\测试用户\\AppData\\Local\\Tongzhou\\a';&name";
 expect(JSON.parse(windowsDevicePrivacyRequest(path,'ensure-directory'))).toEqual({path,operation:'ensure-directory'});
 for(const bad of ['relative','\\\\server\\share\\device','\\\\?\\C:\\device','C:\\device:secret','C:\\device\\..\\other','C:\\NUL','C:\\device.','C:\\device ','C:\\device\\*','C:\\device\n'])expect(()=>windowsDevicePrivacyRequest(bad,'audit-file')).toThrow();
 expect(windowsDeviceAclProgram).toContain('[Console]::In.ReadToEnd()');
 expect(windowsDeviceAclProgram).toContain('ReparsePoint');
 expect(windowsDeviceAclProgram).toContain('CreateDirectory($path,$security)');
 expect(windowsDeviceAclProgram).not.toMatch(/ExecutionPolicy|Invoke-Expression|Set-Acl/);
});
