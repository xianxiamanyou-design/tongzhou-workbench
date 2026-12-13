import {spawnSync} from 'node:child_process';
import {lstatSync,mkdirSync,type Stats} from 'node:fs';
import {dirname,resolve} from 'node:path';
import {windowsPowerShell51Context} from './windows-powershell.js';
import {windowsDeviceAclProgram,windowsDevicePrivacyRequest,validateWindowsDeviceAuditProcess} from '../../../packages/local-files/src/windows-private-storage.mjs';
export {windowsDeviceAclProgram,windowsDevicePrivacyRequest,validateWindowsDeviceAcl,validateWindowsDeviceAuditProcess,auditWindowsDevicePrivateStorageAsync} from '../../../packages/local-files/src/windows-private-storage.mjs';

function windowsAudit(path:string,operation:'ensure-directory'|'audit-directory'|'audit-file'){
 const input=windowsDevicePrivacyRequest(path,operation);
 const {binary,env}=windowsPowerShell51Context();
 const result=spawnSync(binary,['-NoLogo','-NoProfile','-NonInteractive','-Command',windowsDeviceAclProgram],{env,input,encoding:'utf8',timeout:10000,maxBuffer:32768,windowsHide:true});
 validateWindowsDeviceAuditProcess(result,operation);
}

export function assertDevicePrivateDirectory(path:string){
 const st=lstatSync(path);if(st.isSymbolicLink()||!st.isDirectory())throw Error('设备目录不能经过符号链接');
 if(process.platform==='win32')windowsAudit(path,'audit-directory');
 else if((st.mode&0o077)||st.uid!==process.getuid?.())throw Error('设备目录必须仅当前系统用户可访问');
}
export function ensureDevicePrivateDirectory(directory:string){
 const root=resolve(directory);
 if(process.platform==='win32'){windowsAudit(root,'ensure-directory');return root;}
 for(let at=dirname(root);;at=dirname(at)){
  try{const st=lstatSync(at);if(st.isSymbolicLink()||!st.isDirectory())throw Error('设备目录不能经过符号链接');}
  catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
  if(dirname(at)===at)break;
 }
 try{mkdirSync(root,{recursive:true,mode:0o700});}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;}
 assertDevicePrivateDirectory(root);return root;
}
export function assertDevicePrivateFile(path:string,stat:Stats,maxBytes=16*1024*1024){
 const actual=lstatSync(path);
 if(!stat.isFile()||stat.nlink!==1||stat.size>maxBytes||actual.isSymbolicLink()||actual.ino!==stat.ino||actual.dev!==stat.dev)throw Error('设备私有文件类型、链接或大小不安全');
 if(process.platform==='win32')windowsAudit(path,'audit-file');
 else if((stat.mode&0o077)||stat.uid!==process.getuid?.())throw Error('设备私有文件权限不安全，必须仅当前系统用户可访问');
}
