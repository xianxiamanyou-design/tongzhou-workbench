import {afterEach,expect,it,vi} from 'vitest';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Store} from '../apps/server/src/store.js';
import {backup,backupFencedSource,inspectBackupIntegrity,restore,type FencedSourceBackupAuthority} from '../scripts/backup.js';
import {assertMacSourceQuiescencePermit} from '../scripts/distribution/mac-process-quiescence.mjs';
import {createHash} from 'node:crypto';

vi.mock('../scripts/distribution/mac-process-quiescence.mjs',async original=>{
  const module=await original<typeof import('../scripts/distribution/mac-process-quiescence.mjs')>();
  return {...module,assertMacSourceQuiescencePermit:vi.fn(module.assertMacSourceQuiescencePermit)};
});
const roots:string[]=[];
afterEach(async()=>{vi.mocked(assertMacSourceQuiescencePermit).mockReset();
  const actual=await vi.importActual<typeof import('../scripts/distribution/mac-process-quiescence.mjs')>('../scripts/distribution/mac-process-quiescence.mjs');
  vi.mocked(assertMacSourceQuiescencePermit).mockImplementation(actual.assertMacSourceQuiescencePermit);
  for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
async function fixture(){const root=await mkdtemp(join(tmpdir(),'同舟 fenced backup '));roots.push(root);
  const source=join(root,'source'),target=join(root,'archive'),store=new Store(join(source,'data'));
  store.put('user',{id:'synthetic-owner',username:'合成备份用户'});store.close();
  await mkdir(join(source,'server.lock'),{mode:0o700});
  const authority={projectRoot:root,operationId:'synthetic-not-a-real-permit',lease:{},permit:{}} as FencedSourceBackupAuthority;
  return {root,source,target,authority};}

it('does not let an ordinary backup or a copied/JSON permit treat a fence as offline',async()=>{
  const f=await fixture();await expect(backup(f.source,f.target)).rejects.toThrow('停止服务');
  await expect(backupFencedSource(f.source,f.target,f.authority)).rejects.toThrow();
  await expect(readFile(join(f.target,'manifest.json'))).rejects.toMatchObject({code:'ENOENT'});
  expect(assertMacSourceQuiescencePermit).toHaveBeenCalledTimes(1);
});
it('copies and restores only after repeated native authority validation (mocked kernel boundary)',async()=>{
  const f=await fixture();vi.mocked(assertMacSourceQuiescencePermit).mockResolvedValue(undefined);
  const source=await readFile(join(f.source,'data/workbench.sqlite'));
  await backupFencedSource(f.source,f.target,f.authority);
  expect(assertMacSourceQuiescencePermit).toHaveBeenCalledTimes(2);
  for(const call of vi.mocked(assertMacSourceQuiescencePermit).mock.calls)expect(call).toEqual([f.authority.permit,
    {projectRoot:f.root,sourceDataRoot:f.source,operationId:f.authority.operationId,lease:f.authority.lease}]);
  const manifest=await readFile(join(f.target,'manifest.json')),hash=createHash('sha256').update(manifest).digest('hex');
  await inspectBackupIntegrity(f.target,hash);await restore(f.target,join(f.root,'restored'));
  expect(await readFile(join(f.source,'data/workbench.sqlite'))).toEqual(source);
});
it('never publishes a manifest when fresh native permission is lost after copying',async()=>{
  const f=await fixture();vi.mocked(assertMacSourceQuiescencePermit).mockResolvedValueOnce(undefined).mockRejectedValueOnce(Error('synthetic permission lost'));
  await expect(backupFencedSource(f.source,f.target,f.authority)).rejects.toThrow('permission lost');
  await expect(readFile(join(f.target,'manifest.json'))).rejects.toMatchObject({code:'ENOENT'});
  expect(assertMacSourceQuiescencePermit).toHaveBeenCalledTimes(2);
});
it('never ignores a dirty WAL even with a mocked accepted native permit',async()=>{
  const f=await fixture();vi.mocked(assertMacSourceQuiescencePermit).mockResolvedValue(undefined);
  await writeFile(join(f.source,'data/workbench.sqlite-wal'),'synthetic dirty WAL',{mode:0o600});
  await expect(backupFencedSource(f.source,f.target,f.authority)).rejects.toThrow('干净关闭');
  await expect(readFile(join(f.target,'manifest.json'))).rejects.toMatchObject({code:'ENOENT'});
});
