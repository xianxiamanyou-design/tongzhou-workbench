import {constants,openSync,closeSync,fstatSync,lstatSync,readFileSync,realpathSync,mkdirSync,writeFileSync,fsyncSync,fchmodSync,renameSync,unlinkSync} from 'node:fs';
import {resolve,relative,isAbsolute,join,dirname,basename,parse,win32,sep} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {windowsPowerShell51Context,windowsPowerShell51ModulePrelude} from './windows-powershell.js';
import {localWorkspacePathSchema} from '../../../packages/contracts/src/local-workspace.js';
import {preserveFileSync,inspectPreservedFileSync,recoverPreservedFileSync} from '../../../packages/local-files/src/preserve-file.mjs';

export const workspaceHash=(content:string|Buffer)=>createHash('sha256').update(content).digest('hex');
export const WORKSPACE_MAX_BYTES=262144;
export function workspacePath(raw:string){
 const path=localWorkspacePathSchema.parse(raw);
 const blocked=/^(?:node_modules|vendor|dist|build|target|coverage|__pycache__|cache|caches|credentials?(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?|authorized_keys|known_hosts)$/i;
 if(path.split('/').some(p=>blocked.test(p)||/\.(?:pem|key|p12|pfx|keystore)$/i.test(p)||/[. ]$/.test(p)||/^(?:CON|NUL|PRN|AUX|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(p)))throw Error('工作副本拒绝凭据、依赖缓存或不安全路径');
 return path;
}
export function validateLocalDirectoryPath(raw:string,platform:NodeJS.Platform=process.platform){
 if(typeof raw!=='string'||raw.includes('\0')||/[\x00-\x1f\x7f]/.test(raw))throw Error('本机目录路径无效');
 if(platform==='win32'){
  if(!/^[A-Za-z]:[\\/]/.test(raw)||raw.slice(2).includes(':')||/[?*]/.test(raw)||raw.length>240||raw.slice(3).split(/[\\/]/).some(p=>!p||p==='.'||p==='..'||/[. ]$/.test(p)||/^(?:CON|NUL|PRN|AUX|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(p)))throw Error('本机目录须为普通本地盘符路径');
  if(win32.parse(raw).root===raw)throw Error('本机目录不能选择整盘');return win32.normalize(raw);
 }
 if(!isAbsolute(raw)||resolve(raw)===parse(raw).root)throw Error('本机目录须为非整盘绝对路径');return resolve(raw);
}
export function auditDirectory(raw:string){
 const directory=validateLocalDirectoryPath(raw);let cursor=parse(directory).root;
 for(const part of directory.slice(cursor.length).split(/[\\/]/).filter(Boolean)){
  cursor=join(cursor,part);const st=lstatSync(cursor);
  if(st.isSymbolicLink()||!st.isDirectory())throw Error('本机目录不能经过符号链接');
 }
 // Keep the actual integer identity. A rounded legacy identity deliberately
 // fails comparison; it must not be silently rebound to a different directory.
 const st=lstatSync(directory,{bigint:true});return {directory:realpathSync(directory),identity:`${st.dev}:${st.ino}`};
}
/** Ownership is checked on this machine; a cloud owner ID never grants access to another OS user's directory. */
export function assertLocalWorkspaceOwner(directory:string){
 if(process.platform!=='win32'){if(lstatSync(directory).uid!==process.getuid?.())throw Error('本机目录必须属于当前系统用户');return;}
 const {binary,env}=windowsPowerShell51Context();
 const program=String.raw`
${windowsPowerShell51ModulePrelude}
$ErrorActionPreference='Stop'
try {
 [Console]::InputEncoding=New-Object System.Text.UTF8Encoding($false)
 $path=[Console]::In.ReadToEnd()
 $identity=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
 $acl=Get-Acl -LiteralPath $path
 if($acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -ne $identity){throw 'owner'}
 $cursor=$path
 while($cursor){
  $item=Get-Item -LiteralPath $cursor -Force
  if(($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0){throw 'reparse'}
  $parent=[System.IO.Directory]::GetParent($cursor)
  if($null -eq $parent){break};$cursor=$parent.FullName
 }
 [Console]::Write('owned')
} catch {exit 1}
`;
 const result=spawnSync(binary,['-NoLogo','-NoProfile','-NonInteractive','-Command',program],{env,input:directory,encoding:'utf8',timeout:10000,maxBuffer:4096,windowsHide:true});
 if(result.error||result.status!==0||result.stdout!=='owned')throw Error('本机目录所有权或Windows重解析检查未通过');
}
export function assertDirectoryIdentity(directory:string,identity:string){if(auditDirectory(directory).identity!==identity)throw Error('本机目录身份已变化');}
export function contained(a:string,b:string){const rel=relative(a,b);return !rel||(!rel.startsWith('..'+sep)&&rel!=='..'&&!isAbsolute(rel));}
export function safeWorkspaceFile(root:string,path:string,createParents=false){
 workspacePath(path);auditDirectory(root);let cursor=root;const parts=path.split('/');
 for(const part of parts.slice(0,-1)){
  cursor=join(cursor,part);
  try{const st=lstatSync(cursor);if(st.isSymbolicLink()||!st.isDirectory())throw Error('工作副本路径含符号链接或非目录');}
  catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;if(createParents)mkdirSync(cursor,{mode:0o700});else break;}
 }
 const target=resolve(root,...parts);if(!contained(root,target))throw Error('工作副本路径越界');
 try{const st=lstatSync(target);if(st.isSymbolicLink()||!st.isFile()||st.nlink!==1)throw Error('工作副本文件不能为链接或特殊文件');}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
 return target;
}
export function safeWorkspaceText(content:string){
 if(Buffer.byteLength(content)>WORKSPACE_MAX_BYTES||content.includes('\0')||/\b(?:sk-[A-Za-z0-9_-]{12,}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_.-]+)\b/.test(content)||/(?:Authorization\s*[:=]\s*(?:Bearer\s+)?)[^\s"']+/i.test(content))throw Error('工作副本文件过大、非文本或含疑似凭据');
 return content;
}
export function readWorkspaceText(root:string,path:string):string|null{
 const target=safeWorkspaceFile(root,path);let fd:number;
 try{fd=openSync(target,constants.O_RDONLY|constants.O_NOFOLLOW);}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return null;throw e;}
 try{const st=fstatSync(fd),actual=lstatSync(target);if(!st.isFile()||st.nlink!==1||st.size>WORKSPACE_MAX_BYTES||st.ino!==actual.ino||st.dev!==actual.dev)throw Error('工作副本文件不安全');const bytes=readFileSync(fd);const content=new TextDecoder('utf-8',{fatal:true}).decode(bytes);return safeWorkspaceText(content);}finally{closeSync(fd);}
}
export function syncDirectory(directory:string){
 // Windows does not expose directory fsync via Node; file flush remains required.
 if(process.platform==='win32')return;
 const fd=openSync(directory,constants.O_RDONLY);try{fsyncSync(fd);}finally{closeSync(fd);}
}
export function atomicWorkspaceText(root:string,path:string,content:string|null,mode?:number){
 const target=safeWorkspaceFile(root,path,true);
 if(mode===undefined){try{mode=lstatSync(target).mode&0o777;}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;mode=0o600;}}
 if(content===null){try{unlinkSync(target);syncDirectory(dirname(target));}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}return;}
 safeWorkspaceText(content);const temporary=join(dirname(target),`.workspace-${randomUUID()}`);let fd:number|undefined;
 try{fd=openSync(temporary,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,mode);fchmodSync(fd,mode!);writeFileSync(fd,content);fsyncSync(fd);closeSync(fd);fd=undefined;safeWorkspaceFile(root,path);renameSync(temporary,target);syncDirectory(dirname(target));}
 finally{if(fd!==undefined)closeSync(fd);try{unlinkSync(temporary);}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}}
}

export class UncertainWorkspacePreservation extends Error {
 readonly unknown=true;
}

/** A read-only recovery locator must not follow or require a safe target leaf:
 * an unrelated program may have occupied it while the captured inode is safe. */
export function workspaceRecoveryDirectory(root:string,path:string,operationId:string){
 workspacePath(path);if(!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(operationId))throw Error('工作副本恢复标识无效');
 auditDirectory(root);const target=resolve(root,...path.split('/'));if(!contained(root,target))throw Error('工作副本恢复路径越界');
 auditDirectory(dirname(target));return join(dirname(target),`.tongzhou-preserve-${operationId}`);
}

/** Original files use a different primitive from our disposable work copies.
 * The helper captures the actual inode before comparing it, and never replaces
 * a name occupied by another writer. Keep the captured inode for late writes
 * through an editor's already-open file descriptor. This is preservation, not
 * a claim that unrelated editors participate in a filesystem transaction. */
export function preserveWorkspaceText(input:{root:string;path:string;privateRoot:string;operationId:string;
 expectedContent:string|null;content:string|null;mode:number;parentIdentity?:string;
 onBound?:(parentIdentity:string)=>void;beforeCapture?:()=>void}){
 if(process.platform!=='darwin')throw Error('工作副本原件保护写回尚未完成此系统的验证；副本和原件已保留，请勿手动重试覆盖');
 if(input.content!==null)safeWorkspaceText(input.content);
 const target=safeWorkspaceFile(input.root,input.path),parent=dirname(target),identity=auditDirectory(parent).identity;
 if(input.parentIdentity&&input.parentIdentity!==identity)throw Error('工作副本原件父目录身份已变化，保留备份并等待本人核对');
 const parentFd=openSync(parent,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
 let draftFd:number|undefined,draftPath:string|undefined,completed=false;
 try{
  const stat=fstatSync(parentFd,{bigint:true});if(!stat.isDirectory()||`${stat.dev}:${stat.ino}`!==identity||auditDirectory(parent).identity!==identity)throw Error('工作副本原件父目录在打开时变化');
  input.onBound?.(identity);
  if(input.content!==null){
   draftPath=join(input.privateRoot,`writeback-draft-${input.operationId}`);
   const out=openSync(draftPath,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
   try{writeFileSync(out,input.content);fsyncSync(out);}finally{closeSync(out);}syncDirectory(input.privateRoot);
   draftFd=openSync(draftPath,constants.O_RDONLY|constants.O_NOFOLLOW);
  }
  input.beforeCapture?.();
  const result=preserveFileSync({parentFd,basename:basename(target),expectedSha256:input.expectedContent===null?null:workspaceHash(input.expectedContent),
   expectedMode:input.expectedContent===null?undefined:input.mode,desiredMode:input.mode,operationId:input.operationId,
   ...(draftFd===undefined?{}:{draftFd,draftSha256:workspaceHash(input.content!),draftBytes:Buffer.byteLength(input.content!)})});
  try{assertDirectoryIdentity(parent,identity);}catch{throw new UncertainWorkspacePreservation('工作副本原件父目录在保护写回期间变化；旧目录内的原件和副本保留，等待本人核对');}
  completed=true;
  if(result.state!=='applied')throw Error('工作副本写回发现外部修改或文件名被占用；实际文件和恢复副本均已保留，请本人核对');
  return result;
 }finally{
  if(draftFd!==undefined)closeSync(draftFd);closeSync(parentFd);
  // On uncertainty retain our own complete draft too. No recovery/captured
  // original is removed here, including after a successful publication.
  if(completed&&draftPath){unlinkSync(draftPath);syncDirectory(input.privateRoot);}
 }
}

/** Local-only recovery inspection. No retained path or content goes to cloud. */
export function inspectWorkspacePreservation(root:string,path:string,operationId:string,parentIdentity?:string){
 const location=workspaceRecoveryDirectory(root,path,operationId),parent=dirname(location),identity=auditDirectory(parent).identity;
 if(parentIdentity&&parentIdentity!==identity)throw Error('工作副本原件父目录身份已变化，不能定位原恢复副本');
 const fd=openSync(parent,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
 try{const stat=fstatSync(fd,{bigint:true});if(`${stat.dev}:${stat.ino}`!==identity)throw Error('工作副本原件父目录已变化');
  const value=inspectPreservedFileSync({parentFd:fd,basename:path.split('/').at(-1)!,operationId});assertDirectoryIdentity(parent,identity);return value;
 }finally{closeSync(fd);}
}

/** Only an explicit owner recovery may cancel a recorded operation. The native
 * primitive retires that UUID before a separate no-replace restoration; it
 * never reruns the original write or reverses an incomplete restoration. */
export function recoverWorkspacePreservation(input:{root:string;path:string;operationId:string;recoveryOperationId:string;
 expectedBeforeSha256:string|null;expectedAfterSha256:string|null;expectedMode:number;parentIdentity:string;onBound?:()=>void}){
 const location=workspaceRecoveryDirectory(input.root,input.path,input.operationId),parent=dirname(location);
 assertDirectoryIdentity(parent,input.parentIdentity);
 const fd=openSync(parent,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
 try{
  const stat=fstatSync(fd,{bigint:true});if(`${stat.dev}:${stat.ino}`!==input.parentIdentity)throw Error('工作副本恢复父目录在打开时变化');
  input.onBound?.();
  const value=recoverPreservedFileSync({parentFd:fd,basename:input.path.split('/').at(-1)!,operationId:input.operationId,
   recoveryOperationId:input.recoveryOperationId,expectedBeforeSha256:input.expectedBeforeSha256,expectedAfterSha256:input.expectedAfterSha256,expectedMode:input.expectedMode});
  try{assertDirectoryIdentity(parent,input.parentIdentity);}catch{throw new UncertainWorkspacePreservation('工作副本恢复后原目录身份变化；原件及恢复资料已保留，尚未确认完成');}
  return value;
 }finally{closeSync(fd);}
}
