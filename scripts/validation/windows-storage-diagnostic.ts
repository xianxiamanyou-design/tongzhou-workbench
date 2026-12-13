import {spawnSync} from 'node:child_process';
import {lstatSync} from 'node:fs';
import {resolve} from 'node:path';
import {windowsPowerShell51Context,windowsPowerShell51ModulePrelude,windowsUserDataFoldersProgram,validateWindowsUserDataFolders} from '../../apps/worker/src/windows-powershell.js';
import {validateWindowsDeviceAcl,windowsDeviceAclProgram,windowsDevicePrivacyRequest} from '../../apps/worker/src/device-private-storage.js';
import {cliArgs,isMain} from './cross-device-http.js';

// Output contains only fixed states/counts. Raw PowerShell output, errors,
// paths, SID values and known-folder values never enter the report.
export function classifyWindowsStorageProbe(result:{status:number|null;signal?:string|null;error?:unknown;stdout?:string;stderr?:string},validate:(raw:unknown)=>unknown){
 let classification:'timeout'|'process-error'|'script-error'|'format-error'|'policy-rejected'|'passed'='passed';
 const code=result.error&&typeof result.error==='object'&&'code' in result.error?result.error.code:undefined;
 if(code==='ETIMEDOUT')classification='timeout';
 else if(result.error)classification='process-error';
 else if(result.status!==0)classification='script-error';
 else{
  let parsed:unknown;try{parsed=JSON.parse(String(result.stdout??'').replace(/^\uFEFF/,''));}catch{classification='format-error';}
  if(classification==='passed')try{validate(parsed);}catch{classification='policy-rejected';}
 }
 return {classification,exitCode:result.status,signal:result.signal==='SIGTERM'?'SIGTERM':result.signal?'other':null,
  stdoutBytes:Buffer.byteLength(result.stdout??''),stderrBytes:Buffer.byteLength(result.stderr??'')};
}
export function runWindowsStorageDiagnostic(directory:string){
 if(process.platform!=='win32'||process.arch!=='x64')throw Error('windows-storage-diagnostic-platform');
 const path=resolve(directory),stat=lstatSync(path);
 if(!stat.isDirectory()||stat.isSymbolicLink())throw Error('windows-storage-diagnostic-target');
 const input=windowsDevicePrivacyRequest(path,'audit-directory'),context=windowsPowerShell51Context();
 const stages:Array<{name:string;timeoutMs:number;elapsedMs:number}&ReturnType<typeof classifyWindowsStorageProbe>>=[];
 const probe=(name:string,program:string,input:string,validate:(raw:unknown)=>unknown)=>{
  const started=performance.now(),result=spawnSync(context.binary,['-NoLogo','-NoProfile','-NonInteractive','-Command',program],
   {env:context.env,input,encoding:'utf8',timeout:10000,maxBuffer:32768,windowsHide:true});
  const stage={name,timeoutMs:10000,elapsedMs:Math.round(performance.now()-started),...classifyWindowsStorageProbe(result,validate)};
  stages.push(stage);return stage.classification==='passed';
 };
 const startup=probe('system-powershell-startup',`${windowsPowerShell51ModulePrelude}\n[Console]::Out.WriteLine('{"ready":true}')`,'',raw=>{
  if(!raw||typeof raw!=='object'||JSON.stringify(raw)!=='{"ready":true}')throw Error('probe-startup');
 });
 if(startup){
  const piped=probe('redirected-stdin',`${windowsPowerShell51ModulePrelude}\n$value=[Console]::In.ReadToEnd(); [Console]::Out.WriteLine(('{"inputLength":'+$value.Length+'}'))`,input,raw=>{
   if(!raw||typeof raw!=='object'||(raw as {inputLength?:unknown}).inputLength!==input.length)throw Error('probe-input');
  });
  if(piped){
   probe('system-known-folders',windowsUserDataFoldersProgram,'',validateWindowsUserDataFolders);
   probe('production-acl-audit',windowsDeviceAclProgram,input,raw=>validateWindowsDeviceAcl(raw,true));
  }
 }
 return {format:'tongzhou-windows-storage-diagnostic',synthetic:true,diagnosticOnly:true,platform:process.platform,arch:process.arch,nodeVersion:process.version,
  productionTimeoutMs:10000,productionAclAuditPassed:stages.some(stage=>stage.name==='production-acl-audit'&&stage.classification==='passed'),
  creationAttempted:false,modelCalls:0,stages};
}
if(isMain(import.meta.url)){
 try{const args=cliArgs();if(args.size!==1||!args.get('--directory'))throw Error('windows-storage-diagnostic-args');
  process.stdout.write(JSON.stringify(runWindowsStorageDiagnostic(args.get('--directory')!))+'\n');
 }catch{process.stderr.write('windows-storage-diagnostic-preflight-failed\n');process.exitCode=1;}
}
