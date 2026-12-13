import {afterEach,expect,it,vi} from 'vitest';
import {mkdir,mkdtemp,readFile,writeFile,rm,readdir,copyFile,link,symlink,realpath,open} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {Store} from '../apps/server/src/store.js';
import {backup,inspectBackupIntegrity,restore} from '../scripts/backup.js';

vi.mock('node:fs/promises',async original=>{
  const fs=await original<typeof import('node:fs/promises')>();
  return {...fs,copyFile:vi.fn(fs.copyFile),open:vi.fn(fs.open)};
});
const roots:string[]=[],sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
afterEach(async()=>{
  const fs=await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  vi.mocked(copyFile).mockImplementation(fs.copyFile);
  vi.mocked(open).mockImplementation(fs.open);
  for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});
});
async function fixture(){
  const area=await mkdtemp(join(await realpath(tmpdir()),'tongzhou-backup-integrity-'));roots.push(area);
  const source=join(area,'source'),archive=join(area,'archive'),store=new Store(join(source,'data'));
  store.put('user',{id:'synthetic-owner',username:'备份完整性合成账号'});store.close();
  const relative='exports/project-synthetic/中文 文稿.md';
  await mkdir(join(source,'exports/project-synthetic'),{recursive:true,mode:0o700});
  await writeFile(join(source,relative),'仅用于备份校验的合成文稿\n',{mode:0o600});
  return {area,source,archive,relative};
}
async function archived(){const f=await fixture();await backup(f.source,f.archive);const manifest=await readFile(join(f.archive,'manifest.json'));return {...f,manifest,hash:sha(manifest)};}

it('binds every completed backup byte read-only, and an independent restore preserves the synthetic original',async()=>{
  const f=await archived(),sourceDatabase=await readFile(join(f.source,'data/workbench.sqlite'));
  const files=JSON.parse(f.manifest.toString()).files as {path:string;hash:string}[];
  let bytes=0;for(const row of files)bytes+=(await readFile(join(f.archive,row.path))).length;
  expect(await inspectBackupIntegrity(f.archive,f.hash)).toEqual({format:'tongzhou-backup-integrity',schemaVersion:1,manifestSha256:f.hash,files:files.length,bytes});
  expect((await readdir(f.archive)).sort()).toEqual(['data','exports','manifest.json']);
  const recovered=join(f.area,'recovered');await restore(f.archive,recovered);
  expect(await readFile(join(recovered,f.relative))).toEqual(await readFile(join(f.source,f.relative)));
  expect(await readFile(join(f.source,'data/workbench.sqlite'))).toEqual(sourceDatabase);
  expect(await readFile(join(f.archive,'manifest.json'))).toEqual(f.manifest);
});

it.each(['manifest','file','missing','extra','hardlink','symlink','root-link','extra-directory'] as const)('rejects %s drift without recreating or restoring the archive',async kind=>{
  const f=await archived(),target=join(f.archive,f.relative),original=await readFile(join(f.source,'data/workbench.sqlite'));
  let selected=f.archive;
  if(kind==='manifest')await writeFile(join(f.archive,'manifest.json'),Buffer.concat([f.manifest,Buffer.from('\n')]));
  if(kind==='file')await writeFile(target,'被替换的合成内容');
  if(kind==='missing')await rm(target);
  if(kind==='extra')await writeFile(join(f.archive,'unexpected.txt'),'not part of this archive');
  if(kind==='extra-directory')await mkdir(join(f.archive,'unexpected-directory'));
  if(kind==='hardlink')await link(target,join(f.area,'extra-reference'));
  if(kind==='symlink'){await rm(target);await symlink(join(f.source,f.relative),target);}
  if(kind==='root-link'){selected=join(f.area,'linked-archive');await symlink(f.archive,selected,'junction');}
  await expect(inspectBackupIntegrity(selected,f.hash)).rejects.toThrow();
  expect(await readFile(join(f.source,'data/workbench.sqlite'))).toEqual(original);
  await expect(readFile(join(f.area,'recovered/data/workbench.sqlite'))).rejects.toMatchObject({code:'ENOENT'});
});

it.each(['traversal','duplicate','hash','version','extra-key'] as const)('rejects a caller-pinned but invalid %s manifest',async kind=>{
  const f=await archived(),manifest=JSON.parse(f.manifest.toString());
  if(kind==='traversal')manifest.files[0].path='../outside';
  if(kind==='duplicate')manifest.files.push(manifest.files[0]);
  if(kind==='hash')manifest.files[0].hash='invalid';
  if(kind==='version')manifest.version=13;
  if(kind==='extra-key')manifest.skipLocks=true;
  const bytes=Buffer.from(JSON.stringify(manifest));await writeFile(join(f.archive,'manifest.json'),bytes);
  await expect(inspectBackupIntegrity(f.archive,sha(bytes))).rejects.toThrow();
});

it.each(['server.lock','data/workbench.sqlite-wal'] as const)('a source acquiring %s during copy never gets a completion manifest',async changed=>{
  const f=await fixture(),fs=await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');let injected=false;
  vi.mocked(copyFile).mockImplementation(async(...args)=>{
    const result=await fs.copyFile(...args);
    if(!injected){injected=true;await writeFile(join(f.source,changed),'synthetic concurrent state, no service is started',{mode:0o600});}
    return result;
  });
  await expect(backup(f.source,f.archive)).rejects.toThrow();
  expect(injected).toBe(true);
  await expect(readFile(join(f.archive,'manifest.json'))).rejects.toMatchObject({code:'ENOENT'});
  expect((await readdir(f.archive)).length).toBeGreaterThan(0);
});

it('ordinary backup refuses a directory fence and never treats its receipt as an offline waiver',async()=>{
  const f=await fixture();await mkdir(join(f.source,'server.lock'),{mode:0o700});
  await writeFile(join(f.source,'server.lock/owner.json'),'synthetic directory fence, not an offline proof',{mode:0o600});
  await expect(backup(f.source,f.archive)).rejects.toThrow('请先停止服务');
  await expect(readdir(f.archive)).rejects.toMatchObject({code:'ENOENT'});
  expect(await readFile(join(f.source,'server.lock/owner.json'),'utf8')).toContain('not an offline proof');
});

it('a dangling service-lock link is retained as unknown instead of being treated as absent',async()=>{
  const f=await fixture();await symlink(join(f.area,'missing-lock-target'),join(f.source,'server.lock'));
  await expect(backup(f.source,f.archive)).rejects.toThrow('请先停止服务');
  await expect(readdir(f.archive)).rejects.toMatchObject({code:'ENOENT'});
});

it.skipIf(process.platform==='win32').each(['existing-parent','new-parent'] as const)('a %s directory-sync failure refuses completion before publishing a manifest',async kind=>{
  const f=await fixture(),fs=await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  const target=join(f.area,'nested','backups','archive'),failed=kind==='existing-parent'?f.area:join(f.area,'nested');
  let injected=false;
  vi.mocked(open).mockImplementation(async(...args:Parameters<typeof fs.open>)=>{
    const handle=await fs.open(...args);
    if(args[0]===failed){handle.sync=async()=>{injected=true;throw Error('synthetic directory-sync failure');};}
    return handle;
  });
  const original=await readFile(join(f.source,'data/workbench.sqlite'));
  await expect(backup(f.source,target)).rejects.toThrow('synthetic directory-sync failure');
  expect(injected).toBe(true);
  await expect(readFile(join(target,'manifest.json'))).rejects.toMatchObject({code:'ENOENT'});
  expect(await readFile(join(f.source,'data/workbench.sqlite'))).toEqual(original);
  expect((await readdir(target)).length).toBeGreaterThan(0);
});

it.each(['directory','dangling-link','hardlink'] as const)('a non-regular or multiply-linked %s WAL is not an offline database',async kind=>{
  const f=await fixture(),wal=join(f.source,'data/workbench.sqlite-wal');
  if(kind==='directory')await mkdir(wal);
  if(kind==='dangling-link')await symlink(join(f.area,'missing-wal'),wal);
  if(kind==='hardlink'){const empty=join(f.area,'empty');await writeFile(empty,'');await link(empty,wal);}
  await expect(backup(f.source,f.archive)).rejects.toThrow('数据库未干净关闭');
  await expect(readdir(f.archive)).rejects.toMatchObject({code:'ENOENT'});
});

it('restore rejects copied-byte drift before opening or changing the copied database',async()=>{
  const f=await archived(),fs=await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises'),target=join(f.area,'restored');
  const database=await readFile(join(f.archive,'data/workbench.sqlite'));let injected=false;
  vi.mocked(copyFile).mockImplementation(async(...args)=>{
    await fs.copyFile(...args);
    if(args[1]===join(target,f.relative)){injected=true;await writeFile(args[1],'synthetic corruption during restore');}
  });
  await expect(restore(f.archive,target)).rejects.toThrow('恢复副本与备份清单不一致');
  expect(injected).toBe(true);
  expect(await readFile(join(f.archive,'data/workbench.sqlite'))).toEqual(database);
  expect(await readFile(join(target,'data/workbench.sqlite'))).toEqual(database);
});

it.skipIf(process.platform==='win32').each(['file','existing-parent','new-parent'] as const)('restore cannot report success when %s persistence fails',async kind=>{
  const f=await archived(),fs=await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  const target=join(f.area,'nested','copies','restored'),failed=kind==='file'?join(target,f.relative):kind==='existing-parent'?f.area:join(f.area,'nested');
  let injected=false;
  vi.mocked(open).mockImplementation(async(...args:Parameters<typeof fs.open>)=>{
    const handle=await fs.open(...args);
    if(args[0]===failed){handle.sync=async()=>{injected=true;throw Error('synthetic restore-sync failure');};}
    return handle;
  });
  const source=await readFile(join(f.source,'data/workbench.sqlite'));
  await expect(restore(f.archive,target)).rejects.toThrow('synthetic restore-sync failure');
  expect(injected).toBe(true);
  expect(await readFile(join(f.archive,'manifest.json'))).toEqual(f.manifest);
  expect(await readFile(join(f.source,'data/workbench.sqlite'))).toEqual(source);
  expect(await readFile(join(target,f.relative))).toEqual(await readFile(join(f.archive,f.relative)));
});
