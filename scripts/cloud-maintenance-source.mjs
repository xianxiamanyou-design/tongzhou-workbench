/** Shared Node-only verifier for an operator-owned maintenance release. */
import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {createHash} from 'node:crypto';
import {dirname,isAbsolute,join,relative,resolve} from 'node:path';
const need=(v,c)=>{if(!v)throw Object.assign(Error(c),{code:c});};
const sha=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const below=(a,b)=>{const p=relative(a,b);return !p||p!=='..'&&!p.startsWith('../')&&!isAbsolute(p);};
const same=(a,b)=>['dev','ino','uid','gid','mode','nlink','size','mtimeNs','ctimeNs'].every(k=>a[k]===b[k]);
const keys=(v,fields)=>need(v&&Object.getPrototypeOf(v)===Object.prototype&&Object.keys(v).length===fields.length&&fields.every(k=>Object.hasOwn(v,k)),'E_SOURCE_MANIFEST');
const absolute=p=>need(typeof p==='string'&&isAbsolute(p)&&resolve(p)===p&&p.length<=4096&&!/[\\\x00-\x1f\x7f]/.test(p),'E_MAINTENANCE_SOURCE');
const pathAllowed=p=>typeof p==='string'&&p.length<=800&&!/[\\\x00-\x1f\x7f]/.test(p)&&/^(?:apps\/|packages\/|scripts\/|node_modules\/|dist\/|package(?:-lock)?\.json$|tsconfig\.json$)/.test(p)&&p.split('/').every(x=>x&&x!=='.'&&x!=='..'&&!/^(?:\.env(?:\..*)?|\.npmrc|\.ssh|\.aws|\.config|\.claude|\.git|\.DS_Store|credentials?(?:\..*)?|id_(?:rsa|ed25519|ecdsa)(?:\..*)?)$/i.test(x))&&!/\.(?:pem|key|p12|pfx)$/i.test(p);
async function optional(p){try{return await fs.lstat(p,{bigint:true});}catch(e){if(e.code==='ENOENT')return null;throw e;}}
async function parents(p,owner,directory=false){for(let at=directory?p:dirname(p);;at=dirname(at)){const s=await fs.lstat(at,{bigint:true});need(s.isDirectory()&&!s.isSymbolicLink()&&(s.uid===BigInt(owner)||s.uid===0n)&&(!(s.mode&0o022n)||s.uid===0n&&Boolean(s.mode&0o1000n)),'E_INPUT_DIRECTORY');if(dirname(at)===at)break;}}
function manifest(raw,root){
  keys(raw,['format','files','links']);need(raw.format==='tongzhou-public-source-v1'&&Array.isArray(raw.files)&&raw.files.length>=4&&raw.files.length<=50000&&Array.isArray(raw.links)&&raw.links.length<=50000,'E_SOURCE_MANIFEST');
  const files=new Set(),links=new Map();for(const f of raw.files){keys(f,['path','sha256']);need(pathAllowed(f.path)&&sha(f.sha256)&&!files.has(f.path),'E_SOURCE_MANIFEST');files.add(f.path);}
  need(['apps/server/src/main.ts','apps/server/src/service-profile.ts','node_modules/tsx/package.json','node_modules/tsx/dist/loader.mjs'].every(p=>files.has(p)),'E_SOURCE_MANIFEST');
  for(const l of raw.links){keys(l,['path','target']);need(pathAllowed(l.path)&&!links.has(l.path)&&typeof l.target==='string'&&l.target.length>0&&l.target.length<=4096&&!isAbsolute(l.target)&&!/[\\\x00-\x1f\x7f]/.test(l.target),'E_SOURCE_LINK_MANIFEST');const target=resolve(root,dirname(l.path),l.target);need(below(root,target)&&pathAllowed(relative(root,target)),'E_SOURCE_LINK_MANIFEST');links.set(l.path,l.target);}
  return {files:raw.files,links};
}
async function inventory(root,owner){
  const files=new Set(),dirs=new Set(),links=new Map(),captures=[];let count=0;
  const walk=async(p,depth=0)=>{need(++count<=100000&&depth<=128,'E_SOURCE_TREE');const rel=relative(root,p),s=await fs.lstat(p,{bigint:true});need(['apps','packages','scripts','node_modules','dist'].includes(rel)||pathAllowed(rel),'E_SOURCE_PRIVATE_INPUT');need(s.uid===BigInt(owner)&&(s.isSymbolicLink()||!(s.mode&0o022n)),'E_SOURCE_TREE');captures.push([p,s]);
    if(s.isSymbolicLink()){const target=await fs.readlink(p);need(!isAbsolute(target)&&!/[\\\x00-\x1f\x7f]/.test(target),'E_SOURCE_LINK');links.set(rel,target);}
    else if(s.isDirectory()){dirs.add(p);for(const n of await fs.readdir(p))await walk(join(p,n),depth+1);}
    else{need(s.isFile()&&s.nlink===1n,'E_SOURCE_TREE');files.add(p);}};
  for(const name of ['apps','packages','scripts','node_modules','dist']){const p=join(root,name);if(await optional(p))await walk(p);else need(name==='dist','E_SOURCE_TREE');}
  for(const name of ['package.json','package-lock.json','tsconfig.json']){const p=join(root,name);if(await optional(p))await walk(p);else need(name!=='package.json','E_SOURCE_TREE');}
  for(const [p,target]of links){const actual=await fs.realpath(join(root,p));need(below(root,actual)&&(files.has(actual)||dirs.has(actual)),'E_SOURCE_LINK');}
  for(const [p,s]of captures)need(same(s,await fs.lstat(p,{bigint:true})),'E_SOURCE_CHANGED');return {files,links,captures};
}
export async function createProtectedMaintenanceSourceVerifier(source,owner=0){
  absolute(source.workingDirectory);absolute(source.publicSourceManifestPath);need(Number.isSafeInteger(owner)&&owner>=0&&sha(source.publicSourceManifestSha256)&&!below(source.workingDirectory,source.publicSourceManifestPath),'E_MAINTENANCE_SOURCE');
  const initial=await fs.lstat(source.workingDirectory,{bigint:true});need(initial.isDirectory()&&!initial.isSymbolicLink()&&initial.uid===BigInt(owner)&&!(initial.mode&0o022n),'E_MAINTENANCE_SOURCE');const cached=new Map();
  async function pin(p,expected,collect=false){const s=await fs.lstat(p,{bigint:true});need(s.isFile()&&!s.isSymbolicLink()&&s.uid===BigInt(owner)&&s.nlink===1n&&!(s.mode&0o022n),'E_SOURCE_CHANGED');const old=cached.get(p);if(!collect&&old&&same(old.stat,s)){need(old.sha256===expected,'E_SOURCE_CHANGED');return;}
    if(collect)need(s.size<=8n*1024n**2n,'E_SOURCE_MANIFEST');const f=await fs.open(p,constants.O_RDONLY|constants.O_NOFOLLOW),h=createHash('sha256'),chunks=[];let total=0n;try{need(same(s,await f.stat({bigint:true})),'E_SOURCE_CHANGED');const b=Buffer.alloc(65536);for(;;){const r=await f.read(b,0,b.length,null);if(!r.bytesRead)break;const data=b.subarray(0,r.bytesRead);total+=BigInt(r.bytesRead);need(total<=s.size,'E_SOURCE_CHANGED');h.update(data);if(collect)chunks.push(Buffer.from(data));}need(total===s.size&&same(s,await f.stat({bigint:true}))&&same(s,await fs.lstat(p,{bigint:true}))&&h.digest('hex')===expected,'E_SOURCE_CHANGED');}finally{await f.close();}cached.set(p,{stat:s,sha256:expected});return collect?Buffer.concat(chunks):undefined;}
  const verify=async()=>{await parents(source.workingDirectory,owner,true);await parents(source.publicSourceManifestPath,owner);const root=await fs.lstat(source.workingDirectory,{bigint:true});need(root.dev===initial.dev&&root.ino===initial.ino&&root.uid===initial.uid,'E_MAINTENANCE_SOURCE');const bytes=await pin(source.publicSourceManifestPath,source.publicSourceManifestSha256,true);const spec=manifest(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)),source.workingDirectory),inv=await inventory(source.workingDirectory,owner),represented=new Set();
    need(spec.links.size===inv.links.size&&[...spec.links].every(([p,t])=>inv.links.get(p)===t),'E_SOURCE_LINK_CHANGED');
    for(const f of spec.files){const p=await fs.realpath(join(source.workingDirectory,f.path));need(inv.files.has(p),'E_SOURCE_MANIFEST_COVERAGE');await pin(p,f.sha256);represented.add(p);}
    need(represented.size===inv.files.size&&[...inv.files].every(p=>represented.has(p)),'E_SOURCE_MANIFEST_COVERAGE');
    for(const [p,s]of inv.captures)need(same(s,await fs.lstat(p,{bigint:true})),'E_SOURCE_CHANGED');for(const [p,s]of cached)need(same(s.stat,await fs.lstat(p,{bigint:true})),'E_SOURCE_CHANGED');};
  await verify();return {verify};
}
