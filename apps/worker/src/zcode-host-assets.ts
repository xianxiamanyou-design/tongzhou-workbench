/** Complete, bounded runtime dependency inventory. Account/profile files and
 * live Host state never belong to this inventory. npm's internal links are
 * accepted only when the exact registered target remains inside this Host.
 */
import { constants } from 'node:fs';
import { lstat, open, readdir, readlink, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join, relative as relativePath, resolve, sep } from 'node:path';
import { z } from 'zod';
import { nativeFileGuard, type NativeFilePermissionAuthority } from './native-file-guard.js';

const sha = (v:Buffer|string) => createHash('sha256').update(v).digest('hex');
const entry = z.union([
  z.object({path:z.string().min(1).max(500),hash:z.string().regex(/^[a-f0-9]{64}$/)}).strict(),
  z.object({path:z.string().min(1).max(500),link:z.string().min(1).max(500)}).strict(),
]);
export const zcodeDependencyInventorySchema = z.object({format:z.literal(1),files:z.array(entry).min(1).max(10_000)}).strict();
export type ZCodeDependencyInventory = z.infer<typeof zcodeDependencyInventorySchema>;
export function zcodeDependencyPathAllowed(path:string) {
  return !path.includes('\\') && !path.split('/').some(p=>!p||p==='.'||p==='..') &&
    (path.startsWith('node_modules/') || path.startsWith('packages/server/node_modules/'));
}
export function createZCodeAssetVerifier(authority?:NativeFilePermissionAuthority) {
  const guard=nativeFileGuard(authority);
  async function bytes(path:string,max:number,privateFile=false) {
    const before=await lstat(path);
    if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1||before.size>max)throw Error('ZCode 运行资产不是受控普通文件');
    await guard.permissions(path,privateFile);
    const fd=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
    try {
      const actual=await fd.stat();
      if(actual.ino!==before.ino||actual.dev!==before.dev||actual.size!==before.size)throw Error('ZCode 运行资产已替换');
      const value=await fd.readFile(),after=await fd.stat();
      if(value.length>max||after.size!==actual.size||after.mtimeMs!==actual.mtimeMs||after.ctimeMs!==actual.ctimeMs)throw Error('ZCode 运行资产读取时改变');
      return value;
    }finally{await fd.close();}
  }
  async function verifyZCodeDependencyInventory(directory:string) {
    guard.assertHost();
    const root=resolve(directory);
    if(await realpath(root)!==root)throw Error('ZCode 运行目录不能是链接');
    await guard.permissions(root,true);
    const inventoryBytes=await bytes(join(root,'dependency-files.json'),2*1024*1024);
    const inventory=zcodeDependencyInventorySchema.parse(JSON.parse(inventoryBytes.toString('utf8')));
    const registered=new Map<string,ZCodeDependencyInventory['files'][number]>();
    let totalBytes=0,visitedNodes=0;
    for(const file of inventory.files) {
      if(!zcodeDependencyPathAllowed(file.path)||registered.has(file.path))throw Error('ZCode 依赖登记路径无效或重复');
      registered.set(file.path,file);
    }
    const observed=new Set<string>();
    async function walk(relative:string) {
      if(relative.length>500||++visitedNodes>20_000)throw Error('ZCode 依赖目录超过检查上限');
      const directory=join(root,relative),st=await lstat(directory);
      if(!st.isDirectory()||st.isSymbolicLink())throw Error('ZCode 依赖父目录不能是链接');
      await guard.permissions(directory,false);
      for(const name of (await readdir(directory)).sort()) {
        if(++visitedNodes>20_000)throw Error('ZCode 依赖目录超过检查上限');
        const child=join(directory,name),path=relative+'/'+name,info=await lstat(child);
        if(info.isDirectory()&&!info.isSymbolicLink()){await walk(path);continue;}
        const fixed=registered.get(path);
        if(!fixed)throw Error('ZCode 依赖目录有未登记文件');
        observed.add(path);
        if('link' in fixed) {
          if(!info.isSymbolicLink()||await readlink(child)!==fixed.link)throw Error('ZCode 依赖链接与登记不一致');
          const target=resolve(dirname(child),fixed.link);
          if(!target.startsWith(root+sep)||!zcodeDependencyPathAllowed(relativePath(root,target).split(sep).join('/'))||await realpath(child)!==target)
            throw Error('ZCode 依赖链接越过固定依赖目录');
          await guard.permissions(target,false);
        } else {
          totalBytes+=info.size;
          if(totalBytes>256*1024*1024||sha(await bytes(child,20*1024*1024))!==fixed.hash)throw Error('ZCode 依赖字节与登记不一致');
        }
      }
      const after=await lstat(directory);
      if(after.ino!==st.ino||after.mtimeMs!==st.mtimeMs)throw Error('ZCode 依赖目录检查时改变');
    }
    for(const relative of ['node_modules','packages/server/node_modules']) {
      if([...registered.keys()].some(p=>p.startsWith(relative+'/')))await walk(relative);
    }
    if(observed.size!==registered.size)throw Error('ZCode 依赖登记文件缺失');
    return {inventory,inventoryHash:sha(inventoryBytes),fileCount:registered.size,totalBytes};
  }
  return {verifyZCodeDependencyInventory,readAsset:bytes};
}
export const {verifyZCodeDependencyInventory}=createZCodeAssetVerifier();
