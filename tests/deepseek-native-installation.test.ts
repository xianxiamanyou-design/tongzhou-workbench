import { afterEach, expect, it, vi } from 'vitest';
import { chmod, link, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { createDeepSeekNativeInstallationInspector, DEEPSEEK_MAC_PUBLISHER } from '../apps/worker/src/deepseek-native-installation.js';
const base=fileURLToPath(new URL('../.local/agent-evolution-c62-20261023/compatibility/tests/',import.meta.url));
const cleanup:string[]=[];
afterEach(async()=>{for(const root of cleanup.splice(0))await rm(root,{recursive:true,force:true});});
const hash=(bytes:string|Buffer)=>createHash('sha256').update(bytes).digest('hex');
async function fixture(){
  await mkdir(base,{recursive:true,mode:0o700});const root=await realpath(await mkdtemp(join(base,'dsh 签名 中文 ')));cleanup.push(root);
  const application=join(root,'DeepSeek Harness.app'),executable=join(application,'Contents/MacOS/DeepSeek Harness'),archive=join(application,'Contents/Resources/app.asar');
  await mkdir(join(application,'Contents/MacOS'),{recursive:true,mode:0o700});await mkdir(join(application,'Contents/Resources'),{mode:0o700});
  await writeFile(executable,'synthetic executable, never run',{mode:0o600});await writeFile(archive,'synthetic archive, never imported',{mode:0o600});
  const publisher={publisher:'deepseek',teamIdentifier:'NAN929V4UM',appIdentifier:'com.deepseek.dsh',signatureReceipt:'a'.repeat(64)};
  const verify=vi.fn(async()=>publisher);
  const dependencies={platform:()=> 'darwin',arch:()=> 'arm64',paths:{application,executable,archive},archiveHash:hash(await readFile(archive)),verifyPublisher:verify};
  return {root,application,executable,archive,dependencies,verify,publisher,inspect:createDeepSeekNativeInstallationInspector(dependencies)};
}
it('binds exact public installation files and publisher, without treating inspection as login or task acceptance',async()=>{
  const f=await fixture(),a=await f.inspect(),b=await f.inspect();
  expect(a.fingerprint).toBe(b.fingerprint);expect(a).toMatchObject({version:'0.2.1-rc.2',scope:'installation-only',authenticated:false,taskVerified:false});
  expect(a.archiveHash).toBe(f.dependencies.archiveHash);expect(a.executableHash).toBe(hash(await readFile(f.executable)));
  expect(f.verify).toHaveBeenCalledWith(f.application,DEEPSEEK_MAC_PUBLISHER,true);
});
it.each(['win32','linux'])('%s fails before any signing command or program starts',async platform=>{
  const f=await fixture();await expect(createDeepSeekNativeInstallationInspector({...f.dependencies,platform:()=>platform})()).rejects.toThrow('其他系统尚未验收');expect(f.verify).not.toHaveBeenCalled();
});
it('unsupported CPU architecture is not counted as a verified Mac',async()=>{
  const f=await fixture();await expect(createDeepSeekNativeInstallationInspector({...f.dependencies,arch:()=> 'x64'})()).rejects.toThrow('其他系统尚未验收');expect(f.verify).not.toHaveBeenCalled();
});
it.each(['archive','executable'] as const)('a symbolic %s is rejected before signature verification',async key=>{
  const f=await fixture(),path=f[key];await rename(path,path+'.original');await symlink(path+'.original',path);
  await expect(f.inspect()).rejects.toThrow();expect(f.verify).not.toHaveBeenCalled();
});
it('a hard-linked executable cannot share a mutable installation identity',async()=>{
  const f=await fixture();await link(f.executable,join(f.root,'shared-executable'));await expect(f.inspect()).rejects.toThrow();expect(f.verify).not.toHaveBeenCalled();
});
it.each(['archive','application'] as const)('group-writable %s does not use the system Applications exception',async key=>{
  const f=await fixture();await chmod(f[key],key==='application'?0o770:0o660);await expect(f.inspect()).rejects.toThrow();expect(f.verify).not.toHaveBeenCalled();
});
it('a new archive requires a new review even with the same product path',async()=>{
  const f=await fixture();await writeFile(f.archive,'updated release');await expect(f.inspect()).rejects.toThrow();expect(f.verify).not.toHaveBeenCalled();
});
it.each(['publisher','teamIdentifier','appIdentifier','signatureReceipt'] as const)('mismatched %s cannot be recorded as verified',async key=>{
  const f=await fixture();f.verify.mockResolvedValue({...f.publisher,[key]:'different'});await expect(f.inspect()).rejects.toThrow();
});
it('signature failure is not replaced by hash success',async()=>{
  const f=await fixture();f.verify.mockRejectedValue(Error('Synthetic signing rejection'));await expect(f.inspect()).rejects.toThrow('signing rejection');
});
it.each(['archive','executable'] as const)('a %s replaced while verifying is not accepted',async key=>{
  const f=await fixture();f.verify.mockImplementation(async()=>{await writeFile(f[key]+'.new',await readFile(f[key]),{mode:0o600});await rename(f[key]+'.new',f[key]);return f.publisher;});
  await expect(f.inspect()).rejects.toThrow();
});
it('an application directory moved away and restored during checking loses the observation',async()=>{
  const f=await fixture();f.verify.mockImplementation(async()=>{await rename(f.application,f.application+'.old');await rename(f.application+'.old',f.application);return f.publisher;});
  await expect(f.inspect()).rejects.toThrow();
});
