import { afterEach, expect, it } from 'vitest';
import { mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createZCodeAssetVerifier, zcodeDependencyPathAllowed } from '../apps/worker/src/zcode-host-assets.js';
import { zcodeMigratedLauncher } from '../scripts/distribution/zcode-host-migration.js';
import { fixtureNativePermissions, setFixtureMode } from './private-storage-fixture.js';
const sha=(s:string|Buffer)=>createHash('sha256').update(s).digest('hex');
const roots:string[]=[];
const {verifyZCodeDependencyInventory}=createZCodeAssetVerifier(process.platform==='win32'?fixtureNativePermissions:undefined);
afterEach(async()=>{for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
async function fixture() {
  const root=await realpath(await mkdtemp(join(tmpdir(),'relay-zcode-assets-')));roots.push(root);setFixtureMode(root,0o700);
  const file='node_modules/ws/index.js',link='packages/server/node_modules/ws';
  await mkdir(dirname(join(root,file)),{recursive:true,mode:0o700});await writeFile(join(root,file),'synthetic module',{mode:0o600});
  await mkdir(dirname(join(root,link)),{recursive:true,mode:0o700});
  if(process.platform!=='win32')await symlink('../../../node_modules/ws',join(root,link));
  const inventory={format:1,files:[{path:file,hash:sha('synthetic module')},
    ...(process.platform==='win32'?[]:[{path:link,link:'../../../node_modules/ws'}])]};
  const save=()=>writeFile(join(root,'dependency-files.json'),JSON.stringify(inventory),{mode:0o600});await save();
  return {root,file,link,inventory,save};
}
it('checks all registered bytes and only exact in-runtime dependency links',async()=>{
  const f=await fixture();expect(await verifyZCodeDependencyInventory(f.root)).toMatchObject({fileCount:f.inventory.files.length,totalBytes:16});
  await writeFile(join(f.root,f.file),'changed');await expect(verifyZCodeDependencyInventory(f.root)).rejects.toThrow('字节');
});
it('rejects unregistered extras, missing files and duplicate inventory paths',async()=>{
  const f=await fixture();await writeFile(join(f.root,'node_modules/ws/extra.js'),'not registered');
  await expect(verifyZCodeDependencyInventory(f.root)).rejects.toThrow('未登记');
  await unlink(join(f.root,'node_modules/ws/extra.js'));await unlink(join(f.root,f.file));
  await expect(verifyZCodeDependencyInventory(f.root)).rejects.toThrow('缺失');
  await writeFile(join(f.root,f.file),'synthetic module');f.inventory.files.push(f.inventory.files[0]);await f.save();
  await expect(verifyZCodeDependencyInventory(f.root)).rejects.toThrow('重复');
});
it('does not accept tokens, profiles, workspace or command paths as runtime assets',async()=>{
  for(const path of ['host-access-token','isolated-profile/auth.json','host-workspace.json','host.log','../node_modules/ws/index.js','node_modules/../secret','node_modules\\ws\\index.js','packages/server/dist/index.js'])
    expect(zcodeDependencyPathAllowed(path)).toBe(false);
  const f=await fixture();f.inventory.files.push({path:'host-access-token',hash:sha('token')});await f.save();
  await expect(verifyZCodeDependencyInventory(f.root)).rejects.toThrow('路径');
});
it('refuses permissive or external-link dependency files',async()=>{
  const f=await fixture();setFixtureMode(join(f.root,f.file),0o666);
  await expect(verifyZCodeDependencyInventory(f.root)).rejects.toThrow('权限');
  setFixtureMode(join(f.root,f.file),0o600);
  if(process.platform!=='win32') {
    await unlink(join(f.root,f.link));await symlink(tmpdir(),join(f.root,f.link));
    (f.inventory.files[1] as {link:string}).link=tmpdir();await f.save();
    await expect(verifyZCodeDependencyInventory(f.root)).rejects.toThrow('越过');
    await unlink(join(f.root,f.link));await writeFile(join(f.root,'host-access-token'),'private token',{mode:0o600});
    await symlink('../../../host-access-token',join(f.root,f.link));
    (f.inventory.files[1] as {link:string}).link='../../../host-access-token';await f.save();
    await expect(verifyZCodeDependencyInventory(f.root)).rejects.toThrow('固定依赖');
  }
});
it('creates a launcher bound to the new source, referencing rather than copying the isolated account',()=>{
  const root='/tmp/同舟 新目录',profile='/tmp/旧账号/isolated-profile';
  const source=zcodeMigratedLauncher(root,profile);
  expect(source).toContain(`const platformRoot=${JSON.stringify(root)}`);
  expect(source).toContain(`const accountHostRoot=${JSON.stringify(dirname(profile))}`);
  expect(source).toContain('RELAY_ZCODE_PLATFORM_ROOT:platformRoot');
  expect(source).not.toContain('copyFile');expect(source).not.toContain('mkdir(profile');
  expect(source).toContain('randomBytes(32)');expect(source).toContain("ZCODE_SERVER_HOST:'127.0.0.1'");
  expect(()=>zcodeMigratedLauncher('relative',profile)).toThrow('绝对路径');
});
