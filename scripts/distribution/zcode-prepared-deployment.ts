/** A prepared Host is a sealed program input, never an execution grant.
 * Preparation only inspects the source manifest; it never writes user data. */
import {constants} from 'node:fs';
import {lstat,open,realpath} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {isAbsolute,join,resolve} from 'node:path';
import {deploymentSchema,fingerprintDeployment} from '../../apps/worker/src/zcode-deployment.js';

const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const preparedHost=/^zcode-host-stable-[a-f0-9]{4,40}-recovery$/;
const same=(a:any,b:any)=>['dev','ino','uid','gid','mode','nlink','size','mtimeMs','ctimeMs'].every(k=>a[k]===b[k]);
async function directory(path:string){
  if(!isAbsolute(path)||resolve(path)!==path||await realpath(path)!==path)throw Error('Prepared Host directory is not canonical');
  const info=await lstat(path);
  if(!info.isDirectory()||info.isSymbolicLink()||info.uid!==process.getuid?.()||info.mode&0o077)throw Error('Prepared Host directory is not private');
  return info;
}
async function read(path:string){
  if(await realpath(path)!==path)throw Error('Prepared Host manifest traverses a link');
  const before=await lstat(path);
  if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1||before.uid!==process.getuid?.()||before.mode&0o077||before.size>100*1024)throw Error('Prepared Host manifest is not a bounded private file');
  const fd=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{if(!same(before,await fd.stat()))throw Error('Prepared Host manifest changed');const bytes=await fd.readFile();
    if(!same(before,await fd.stat())||!same(before,await lstat(path)))throw Error('Prepared Host manifest changed');return bytes;
  }finally{await fd.close();}
}

/** Rechecks exact prepared bytes; no Engine, account, socket or model is used. */
export async function inspectPreparedZCodeDeployment(sourceRoot:string){
  await directory(sourceRoot);
  const local=join(sourceRoot,'.local'),file=join(local,'zcode-host-deployment.json');
  try{await lstat(local);}catch(error:any){if(error.code==='ENOENT')return undefined;throw error;}
  await directory(local);
  try{await lstat(file);}catch(error:any){if(error.code==='ENOENT')return undefined;throw error;}
  const bytes=await read(file),manifest=deploymentSchema.parse(JSON.parse(bytes.toString('utf8')));
  if(manifest.version!==2||!preparedHost.test(manifest.hostDirectory))throw Error('Prepared Host needs a stable v2 deployment');
  const checked=await fingerprintDeployment(sourceRoot,manifest);
  if(!checked.matches||sha(await read(file))!==sha(bytes))throw Error('Prepared Host source or manifest changed');
  return {bytes,manifest,manifestHash:sha(bytes),fingerprint:checked.fingerprint};
}
