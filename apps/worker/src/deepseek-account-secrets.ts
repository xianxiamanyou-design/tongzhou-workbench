import {constants} from 'node:fs';
import {lstat, mkdir, open, realpath, unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {createCipheriv, createDecipheriv, randomBytes, randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {DeepSeekAccountGrant} from './deepseek-account-authorization.js';

const uuid=z.guid();
const binding=z.object({ownerId:z.string().min(1).max(128),connectionId:uuid,accountId:z.string().min(1).max(256).regex(/^[^\s\x00-\x1f\x7f]+$/)}).strict();
const payload=binding.extend({format:z.literal(1),issuer:z.literal('https://platform.deepseek.com'),token:z.string().regex(/^[\x21-\x7e]{1,8192}$/)}).strict();
export type DeepSeekAccountBinding=z.infer<typeof binding>;
const unavailable=()=>Error('此DSH连接缺少匹配的本机账号授权，请在原连接重新授权；未切换账号');
async function directory(root:string,create:boolean){
 const path=join(root,'dsh-account-secrets');if(create)await mkdir(path,{mode:0o700});
 const s=await lstat(path);
 if(!s.isDirectory()||s.isSymbolicLink()||s.mode&0o077||s.uid!==process.getuid?.()||await realpath(path)!==path)throw unavailable();
 return path;
}
async function read(path:string,max:number){
 const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{
  const before=await file.stat();
  if(!before.isFile()||before.nlink!==1||before.mode&0o077||before.uid!==process.getuid?.()||before.size>max)throw unavailable();
  const bytes=await file.readFile(),after=await file.stat(),named=await lstat(path);
  if(bytes.length!==before.size||['dev','ino','size','mtimeMs','ctimeMs','mode','nlink'].some(k=>before[k as keyof typeof before]!==after[k as keyof typeof after]||before[k as keyof typeof before]!==named[k as keyof typeof named]))throw unavailable();
  return bytes;
 }finally{await file.close();}
}
async function exclusive(path:string,bytes:Buffer){
 const file=await open(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
 try{await file.writeFile(bytes);await file.sync();}catch(error){
  const current=await lstat(path),owned=await file.stat();
  if(current.dev===owned.dev&&current.ino===owned.ino&&current.isFile()&&!current.isSymbolicLink())await unlink(path);
  throw error;
 }finally{await file.close();}
}
async function master(root:string,create:boolean){
 let dir:string;
 try{dir=await directory(root,create);}catch(e){if(!create||(e as NodeJS.ErrnoException).code!=='EEXIST')throw e;dir=await directory(root,false);}
 const path=join(dir,'master.key');
 if(create){const key=randomBytes(32);try{await exclusive(path,key);}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;}finally{key.fill(0);}}
 const key=await read(path,32);if(key.length!==32)throw unavailable();return{dir,key};
}
/** Scoped encrypted grant; unrelated API secrets and desktop files are never
 * read. Owner, original connection and vendor account are authenticated inside
 * the ciphertext. Candidate aliases keep the original connection binding. */
export async function saveDeepSeekAccountSecret(root:string,grant:DeepSeekAccountGrant,scope:{ownerId:string;connectionId:string}){
 const value=payload.parse({...grant,...scope,format:1}),{dir,key}=await master(root,true);
 const ref=randomUUID(),iv=randomBytes(12),plain=Buffer.from(JSON.stringify(value));
 try{
  const cipher=createCipheriv('aes-256-gcm',key,iv);cipher.setAAD(Buffer.from(ref));
  const encrypted=Buffer.concat([cipher.update(plain),cipher.final()]);
  await exclusive(join(dir,ref),Buffer.concat([iv,cipher.getAuthTag(),encrypted]));return ref;
 }finally{key.fill(0);plain.fill(0);}
}
export async function readDeepSeekAccountSecret(root:string,ref:string,expected:DeepSeekAccountBinding){
 let key:Buffer|undefined,plain:Buffer|undefined;
 try{
  uuid.parse(ref);binding.parse(expected);const stored=await master(root,false);key=stored.key;
  const bytes=await read(join(stored.dir,ref),16384);
  if(bytes.length<29)throw unavailable();const decipher=createDecipheriv('aes-256-gcm',key,bytes.subarray(0,12));
  decipher.setAAD(Buffer.from(ref));decipher.setAuthTag(bytes.subarray(12,28));
  plain=Buffer.concat([decipher.update(bytes.subarray(28)),decipher.final()]);const value=payload.parse(JSON.parse(plain.toString('utf8')));
  if(value.ownerId!==expected.ownerId||value.connectionId!==expected.connectionId||value.accountId!==expected.accountId)throw unavailable();
  return value.token;
 }catch{throw unavailable();}finally{key?.fill(0);plain?.fill(0);}
}
/** Only an unconsumed authorization's exact reference can be reclaimed by the
 * server. A failed unlink never deletes the master or an older connection. */
export async function discardDeepSeekAccountSecret(root:string,ref:string){
 uuid.parse(ref);const path=join(await directory(root,false),ref),s=await lstat(path);
 if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1||s.uid!==process.getuid?.()||s.mode&0o077)throw unavailable();
 await unlink(path);
}
