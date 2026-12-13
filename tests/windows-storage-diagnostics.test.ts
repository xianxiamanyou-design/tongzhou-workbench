import {describe,it,expect} from 'vitest';
import {validateWindowsDeviceAuditProcess} from '../apps/worker/src/device-private-storage.js';
const sid='S-1-5-21-1-2-3-1001';
const report={filesystem:'NTFS',currentSid:sid,ownerSid:sid,protected:true,reparse:false,directory:true,rules:[{sid,type:'Allow',rights:2032127}]};
const reply=()=>({status:0,signal:null,stdout:JSON.stringify(report),error:undefined});
function failure(result:Parameters<typeof validateWindowsDeviceAuditProcess>[0],code:string){
 try{validateWindowsDeviceAuditProcess(result,'ensure-directory');throw Error('expected failure');}
 catch(error){expect(error).toMatchObject({diagnosticCode:code,storageOperation:'ensure-directory'});expect((error as Error).message).not.toMatch(/S-1-5|private-path|private-request/);return error as Error;}
}
describe('Windows storage process diagnostics (no native execution)',()=>{
 it('keeps the original strict owner, ACL and directory requirements',()=>{
  expect(validateWindowsDeviceAuditProcess(reply(),'ensure-directory')).toEqual(report);
  for(const changed of [{ownerSid:'S-1-5-21-9-9-9-1002'},{rules:[...report.rules,{sid:'S-1-1-0',type:'Allow',rights:1}]},{protected:false},{reparse:true},{filesystem:'exFAT'},{directory:false}])failure({...reply(),stdout:JSON.stringify({...report,...changed})},'TZ_WINDOWS_STORAGE_PERMISSION_REJECTED');
 });
 it('identifies a timeout without incorrectly calling it a permissions failure or claiming no directory was created',()=>{
  const error=failure({...reply(),status:null,signal:'SIGTERM',error:Object.assign(Error('private-path/private-request'),{code:'ETIMEDOUT'})},'TZ_WINDOWS_STORAGE_TIMEOUT');
  expect(error.message).toContain('不能据此判断权限不合格');expect(error.message).toContain('保留已有目录');
 });
 it.each(['ENOENT','EACCES','EPIPE'])('identifies %s without returning a raw system error or private request',code=>{
  failure({...reply(),status:null,error:Object.assign(Error('private-path/private-request'),{code})},'TZ_WINDOWS_STORAGE_HOST_UNAVAILABLE');
 });
 it('rejects output overflow instead of parsing its truncated success-looking JSON',()=>{
  failure({...reply(),error:Object.assign(Error('private-path'),{code:'ENOBUFS'})},'TZ_WINDOWS_STORAGE_OUTPUT_LIMIT');
 });
 it('does not accept even valid ACL data after an external interruption or nonzero exit',()=>{
  failure({...reply(),signal:'SIGTERM'},'TZ_WINDOWS_STORAGE_INTERRUPTED');failure({...reply(),status:null},'TZ_WINDOWS_STORAGE_INTERRUPTED');
  failure({...reply(),status:1},'TZ_WINDOWS_STORAGE_CHECK_REJECTED');
 });
 it('classifies malformed and error-shaped output without weakening the check',()=>{
  failure({...reply(),stdout:'private-request{'},'TZ_WINDOWS_STORAGE_RESPONSE_INVALID');
  failure({...reply(),stdout:JSON.stringify({error:'private-storage-check-failed'})},'TZ_WINDOWS_STORAGE_PERMISSION_REJECTED');
 });
});
