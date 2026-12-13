/** Fixed-FD native file copy only. A diagnostic result is never a maintenance
 * permit: the caller retains and rechecks its actual lease, source and target. */
import {spawn,type ChildProcess} from 'node:child_process';
import {constants,type BigIntStats} from 'node:fs';
import {lstat,open,realpath,type FileHandle} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {z} from 'zod';

const helperPath=fileURLToPath(new URL('./mac/zcode-rescue-registration.bin',import.meta.url));
const sourcePath=fileURLToPath(new URL('./mac/zcode-rescue-registration.c',import.meta.url));
const sourcePin={sha256:'60830f3f4c35210b6574d3d3d17774b8d6206610bb9393970a7e436415552675',bytes:7927};
const helperPin={sha256:'6a2533f5ae7ac5cf0bc09789e192c66ff31b57c107d8b89b50b827cef1a5b209',bytes:100464};
const maximum=100*1024,maximumOutput=4096,timeoutMs=5000;
const digest=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const sameFile=(a:BigIntStats,b:BigIntStats)=>['dev','ino','size','uid','gid','mode','nlink','mtimeNs','ctimeNs','birthtimeNs']
  .every(key=>a[key as keyof BigIntStats]===b[key as keyof BigIntStats]);
const sameDirectory=(a:BigIntStats,b:BigIntStats)=>['dev','ino','uid','gid','mode','birthtimeNs']
  .every(key=>a[key as keyof BigIntStats]===b[key as keyof BigIntStats]);
const uid=()=>BigInt(process.getuid!());
function refuse(reason:string):never {throw new ZCodeRescueFileError(reason,false);}
export class ZCodeRescueFileError extends Error {
  readonly code='ERR_ZCODE_RESCUE_FILE';
  readonly pid?:number;
  declare readonly ownedChild?:ChildProcess;
  declare readonly closeObservation?:Promise<{code:number|null;signal:NodeJS.Signals|null}>;
  constructor(readonly reason:string,readonly unknown:boolean,child?:ChildProcess,closed?:Promise<{code:number|null;signal:NodeJS.Signals|null}>){
    super(`ZCode 救援登记文件操作未完成（${reason}）；未重试，保留现场`);this.name='ZCodeRescueFileError';this.pid=child?.pid;
    if(child)Object.defineProperty(this,'ownedChild',{value:child,enumerable:false});
    if(closed)Object.defineProperty(this,'closeObservation',{value:closed,enumerable:false});
  }
}
async function pinned(path:string,pin:{sha256:string;bytes:number},executable=false){
  if(await realpath(path)!==path)refuse('helper-path-changed');
  for(let parent=dirname(path);;parent=dirname(parent)){
    const info=await lstat(parent,{bigint:true});
    if(!info.isDirectory()||info.isSymbolicLink()||(info.mode&0o022n)!==0n)refuse('helper-parent-unsafe');
    if(dirname(parent)===parent)break;
  }
  const before=await lstat(path,{bigint:true});
  if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1n||before.uid!==uid()||
    (before.mode&0o7022n)!==0n||before.size!==BigInt(pin.bytes)||executable&&(before.mode&0o111n)===0n)refuse('helper-unsafe');
  const handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{
    if(!sameFile(before,await handle.stat({bigint:true})))refuse('helper-replaced');
    const bytes=await handle.readFile();
    if(bytes.length!==pin.bytes||digest(bytes)!==pin.sha256||!sameFile(before,await handle.stat({bigint:true}))||
      !sameFile(before,await lstat(path,{bigint:true})))refuse('helper-pin-changed');
  }finally{await handle.close();}
  return before;
}
async function inspect(){
  if(process.platform!=='darwin'||!process.getuid||process.getuid()!==process.geteuid?.())refuse('unsupported-platform');
  return {source:await pinned(sourcePath,sourcePin),helper:await pinned(helperPath,helperPin,true)};
}
/** Read-only availability check. Fixed publisher source and binary only. */
export async function inspectZCodeRescueFileHelper(){
  await inspect();return {format:1 as const,sourceSha256:sourcePin.sha256,sourceBytes:sourcePin.bytes,
    helperSha256:helperPin.sha256,helperBytes:helperPin.bytes};
}
const decimal=z.string().regex(/^(0|[1-9][0-9]*)$/).max(30),sha256=z.string().regex(/^[a-f0-9]{64}$/);
const identity=z.object({dev:decimal,ino:decimal}).strict();
const fileIdentity=identity.extend({size:z.number().int().positive().max(maximum),sha256}).strict();
const copySchema=z.object({format:z.literal('tongzhou-zcode-rescue-file'),schemaVersion:z.literal(1),state:z.literal('copied'),
  source:fileIdentity,targetDirectory:identity,targetFile:fileIdentity,fileSynced:z.literal(true),directorySynced:z.literal(true)}).strict();
export type ZCodeRescueFileCopyResult=z.infer<typeof copySchema>;
async function sourceBytes(handle:FileHandle,pin:BigIntStats){
  const bytes=Buffer.alloc(Number(pin.size));let at=0;
  while(at<bytes.length){const n=await handle.read(bytes,at,bytes.length-at,at);if(!n.bytesRead)refuse('source-short-read');at+=n.bytesRead;}
  if(!sameFile(pin,await handle.stat({bigint:true})))refuse('source-changed');
  return bytes;
}
/** Only existing descriptors cross the native boundary. This does not validate
 * the original manifest or grant access to any named project/directory. */
export async function copyZCodeRescueFile(source:FileHandle,targetDirectory:FileHandle):Promise<ZCodeRescueFileCopyResult>{
  if(!source||!targetDirectory||!Number.isSafeInteger(source.fd)||!Number.isSafeInteger(targetDirectory.fd)||
    source.fd<3||targetDirectory.fd<3||source.fd===targetDirectory.fd)refuse('invalid-descriptors');
  const checked=await inspect(),before=await source.stat({bigint:true}),directory=await targetDirectory.stat({bigint:true});
  if(!before.isFile()||before.nlink!==1n||before.uid!==uid()||(before.mode&0o7077n)!==0n||before.size<=0n||before.size>BigInt(maximum))refuse('source-unsafe');
  if(!directory.isDirectory()||directory.uid!==uid()||(directory.mode&0o7077n)!==0n)refuse('directory-unsafe');
  const sum=digest(await sourceBytes(source,before));
  const args=[sum,before.dev.toString(),before.ino.toString(),before.size.toString(),directory.dev.toString(),directory.ino.toString()];
  let child:ChildProcess;
  try{child=spawn(helperPath,args,{cwd:dirname(helperPath),shell:false,env:{PATH:'/usr/bin:/bin',LANG:'C'},
    stdio:['ignore','pipe','pipe',source.fd,targetDirectory.fd]});}
  catch{refuse('helper-spawn-failed');}
  let resolveClosed!:(value:{code:number|null;signal:NodeJS.Signals|null})=>void;
  const closed=new Promise<{code:number|null;signal:NodeJS.Signals|null}>(accept=>resolveClosed=accept);
  const text=await new Promise<string>((accept,reject)=>{
    let output='',size=0,settled=false,exit:{code:number|null;signal:NodeJS.Signals|null}|undefined;
    const fail=(reason:string,unknown:boolean)=>{if(settled)return;settled=true;clearTimeout(timer);reject(new ZCodeRescueFileError(reason,unknown,child,closed));};
    const timer=setTimeout(()=>fail('helper-timeout',true),timeoutMs);
    child.stdout!.on('data',(bytes:Buffer)=>{size+=bytes.length;if(size>maximumOutput){output='';fail('helper-output-limit',true);}else if(!settled)output+=bytes.toString('utf8');});
    child.stderr!.on('data',()=>{}); // Drain, never retain paths or native diagnostics.
    child.once('error',()=>fail('helper-spawn-failed',!!child.pid));
    child.once('exit',(code,signal)=>{exit={code,signal};});
    child.once('close',(code,signal)=>{
      resolveClosed({code,signal});if(settled)return;
      if(!exit||exit.code!==code||exit.signal!==signal){fail('helper-exit-unproven',true);return;}
      if(code!==0||signal){fail('helper-rejected',false);return;}
      settled=true;clearTimeout(timer);accept(output);
    });
    // No signals, retries or assumption that timeout means the child stopped.
  });
  const after=await inspect();
  if(!sameFile(checked.helper,after.helper)||!sameFile(checked.source,after.source))refuse('helper-changed-during-copy');
  if(!sameFile(before,await source.stat({bigint:true}))||digest(await sourceBytes(source,before))!==sum)refuse('source-changed');
  if(!sameDirectory(directory,await targetDirectory.stat({bigint:true})))refuse('directory-changed');
  let result:ZCodeRescueFileCopyResult;
  try{result=copySchema.parse(JSON.parse(text));}catch{refuse('helper-receipt-invalid');}
  if(result.source.dev!==before.dev.toString()||result.source.ino!==before.ino.toString()||result.source.size!==Number(before.size)||result.source.sha256!==sum||
    result.targetDirectory.dev!==directory.dev.toString()||result.targetDirectory.ino!==directory.ino.toString()||
    result.targetFile.dev!==directory.dev.toString()||result.targetFile.size!==Number(before.size)||result.targetFile.sha256!==sum)refuse('helper-receipt-mismatch');
  return result;
}
