import {win32} from 'node:path';

/** Only the child's module search path changes. Keep the original caller's
 * environment intact; callers choose which non-module variables to inherit. */
export function windowsPowerShell51Context(inherited=process.env){
 const systemRoot=Object.entries(inherited).find(([key])=>key.toUpperCase()==='SYSTEMROOT')?.[1]??'C:\\Windows';
 if(!/^[A-Za-z]:[\\/]/.test(systemRoot))throw Error('Windows系统PowerShell目录不可用');
 const home=win32.join(systemRoot,'System32','WindowsPowerShell','v1.0');
 const env={};
 for(const [key,value] of Object.entries(inherited)){
  if(!['PSMODULEPATH','WINPSMODULEPATH'].includes(key.toUpperCase()))env[key]=value;
 }
 env.PSModulePath=win32.join(home,'Modules');
 return {binary:win32.join(home,'powershell.exe'),env};
}

// 5.1 may add user/AllUsers locations at startup. Pin again before the first
// module-using cmdlet, inside this child only, to its own bundled modules.
export const windowsPowerShell51ModulePrelude=String.raw`$env:PSModulePath = $PSHOME + '\Modules'`;
