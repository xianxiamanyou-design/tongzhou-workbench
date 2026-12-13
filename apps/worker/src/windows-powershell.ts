import {spawnSync} from 'node:child_process';
import {windowsPowerShell51Context,windowsPowerShell51ModulePrelude} from '../../../packages/local-files/src/windows-powershell.mjs';
import {windowsUserDataFoldersProgram,validateWindowsUserDataFolders} from '../../../packages/local-files/src/windows-private-storage.mjs';
export {windowsPowerShell51Context,windowsPowerShell51ModulePrelude};
export {windowsUserDataFoldersProgram,validateWindowsUserDataFolders,windowsUserDataFoldersAsync} from '../../../packages/local-files/src/windows-private-storage.mjs';

export function windowsUserDataFolders(inherited:NodeJS.ProcessEnv=process.env){
 const {binary,env}=windowsPowerShell51Context(inherited);
 const result=spawnSync(binary,['-NoLogo','-NoProfile','-NonInteractive','-Command',windowsUserDataFoldersProgram],
  {env,encoding:'utf8',timeout:10000,maxBuffer:4096,windowsHide:true});
 if(result.error||result.status!==0)throw Error('Windows设备存储系统资料目录读取未通过；未采用环境变量或用户目录猜测');
 let raw:unknown;try{raw=JSON.parse(result.stdout.replace(/^\uFEFF/,''));}catch{throw Error('Windows设备存储系统资料目录返回格式不兼容');}
 return validateWindowsUserDataFolders(raw);
}
