import {afterEach,expect,it,vi} from 'vitest';
import {mkdirSync,mkdtempSync,realpathSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {assertFixtureOrdinaryAncestors,assertFixturePrivate,fixtureNativePermissions,fixtureSymlink,fixtureWindowsCanonicalPath,fixtureWindowsTemporaryPath,setFixtureMode,validateFixtureWindowsNativeAcl} from './private-storage-fixture.js';

// The real Windows case launches fixed PowerShell to mutate and audit each ACL.
// Only the test deadline changes; the production child timeout remains 10 s.
if(process.platform==='win32')vi.setConfig({testTimeout:60_000});
const roots:string[]=[];
afterEach(()=>{for(const root of roots.splice(0))rmSync(root,{recursive:true,force:true});});

it('Windows fixture spelling accepts case-only differences while rejecting outside paths, aliases and namespaces',()=>{
 expect(fixtureWindowsCanonicalPath('d:\\TMP\\fixture\\file','D:\\tmp','D:\\tmp\\Fixture\\File')).toBe('d:\\TMP\\fixture\\file');
 for(const [path,root,canonical] of [
  ['D:\\outside\\file','D:\\tmp','D:\\outside\\file'],
  ['D:\\tmp','D:\\tmp','D:\\tmp'],
  ['D:\\tmp\\link\\file','D:\\tmp','D:\\tmp\\actual\\file'],
  ['D:\\tmp\\SHORT~1\\file','D:\\tmp','D:\\tmp\\Long Name\\file'],
  ['\\\\?\\D:\\tmp\\file','D:\\tmp','D:\\tmp\\file'],
 ])expect(()=>fixtureWindowsCanonicalPath(path,root,canonical)).toThrow('TZ_FIXTURE_PATH');
});

it('rebases only the native-proven OS temporary-root alias, never descendant aliases or a changed ancestor',()=>{
 const original='C:\\Users\\RUNNER~1\\AppData\\Local\\Temp',canonical='C:\\Users\\runneradmin\\AppData\\Local\\Temp';
 const suffix='同舟 fixture\\固定 文件',short=joinWindows(original,suffix),long=joinWindows(canonical,suffix);
 expect(fixtureWindowsTemporaryPath(long,original,canonical,long)).toBe(long);
 expect(fixtureWindowsTemporaryPath(short,original,canonical,long)).toBe(short);
 expect(fixtureWindowsTemporaryPath(long.toLowerCase(),original,canonical,long)).toBe(long.toLowerCase());
 for(const [path,root,nativeRoot,nativePath] of [
  [canonical,original,canonical,canonical],
  [canonical+'2\\file',original,canonical,canonical+'2\\file'],
  [joinWindows(original,'SHORT~1\\file'),original,canonical,joinWindows(canonical,'Long Child\\file')],
  [short,original,canonical,joinWindows(canonical,'replacement\\file')],
  [short,original,canonical,'C:\\outside\\file'],
  ['\\\\?\\'+long,original,canonical,long],
  [short,original,'\\\\?\\'+canonical,long],
  [short,original,'D:\\Temp','D:\\Temp\\'+suffix],
  ['\\\\server\\share\\file',original,canonical,long],
 ])expect(()=>fixtureWindowsTemporaryPath(path,root,nativeRoot,nativePath)).toThrow('TZ_FIXTURE_PATH');
 // The general canonical path gate keeps rejecting short aliases; only the
 // exact OS temporary-root identity mapping above may reconcile them.
 expect(()=>fixtureWindowsCanonicalPath(short,canonical,long)).toThrow('TZ_FIXTURE_PATH');
});
function joinWindows(root:string,suffix:string){return root+'\\'+suffix;}

it('checks the original ordinary ancestor chain and rejects a replaced directory before any permission change',()=>{
 const root=realpathSync.native(mkdtempSync(join(tmpdir(),'tongzhou-ancestor-fixture-')));roots.push(root);
 const parent=join(root,'original'),saved=join(root,'saved'),file=join(parent,'non-sensitive.txt');
 mkdirSync(parent);writeFileSync(file,'non-sensitive fixture');
 expect(()=>assertFixtureOrdinaryAncestors(file)).not.toThrow();
 renameSync(parent,saved);fixtureSymlink(saved,parent);
 // The alias still resolves to the same bytes, but the requested chain now
 // contains a symlink/reparse ancestor and must be refused before Set-Acl.
 expect(()=>assertFixtureOrdinaryAncestors(file)).toThrow('TZ_FIXTURE_PATH');
 rmSync(parent);renameSync(saved,parent);expect(()=>assertFixtureOrdinaryAncestors(file)).not.toThrow();
});

const currentSid='S-1-5-21-1-2-3-1001',administratorSid='S-1-5-32-544',everyoneSid='S-1-1-0';
function acl(){return {filesystem:'NTFS',currentSid,ownerSid:administratorSid,protected:true,reparse:false,directory:false,
 rules:[{sid:currentSid,type:'Allow',rights:0x1f01ff},{sid:administratorSid,type:'Allow',rights:0x1f01ff}]};}
it('private ACL fixtures keep the production trusted owners and reject foreign owners, readers and malformed reports',()=>{
 const report=acl();expect(validateFixtureWindowsNativeAcl(report,false,true)).toEqual(report);
 for(const patch of [{ownerSid:'S-1-5-21-9-9-9-1001'},{rules:[...report.rules,{sid:everyoneSid,type:'Allow',rights:0x1200a9}]},{reparse:true},{token:'forbidden'}])
  expect(()=>validateFixtureWindowsNativeAcl({...report,...patch},false,true)).toThrow();
});
it('public native-code fixtures accept only actual read and execution rights while keeping private files unreadable',()=>{
 const report=acl(),readable={...report,rules:[...report.rules,{sid:everyoneSid,type:'Allow',rights:0x1200a9}]};
 expect(validateFixtureWindowsNativeAcl(readable,false,false)).toEqual(readable);
 expect(()=>validateFixtureWindowsNativeAcl(readable,false,true)).toThrow();
 for(const rights of [0x2,0x4,0x100,0x10000,0x40000,0x80000,0x1f01ff,0x100000000])
  expect(()=>validateFixtureWindowsNativeAcl({...report,rules:[...report.rules,{sid:everyoneSid,type:'Allow',rights}]},false,false)).toThrow();
 expect(()=>validateFixtureWindowsNativeAcl({...readable,ownerSid:'S-1-5-21-9-9-9-1001'},false,false)).toThrow();
 expect(()=>validateFixtureWindowsNativeAcl(readable,true,false)).toThrow();
});
it('audits real local permissions: read-only code remains allowed, public credentials and every public write remain rejected',async()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'tongzhou-real-permission-fixture-')));roots.push(root);setFixtureMode(root,0o700);
 const file=join(root,'固定 中文 文件');writeFileSync(file,'non-sensitive fixture',{mode:0o600});
 await expect(fixtureNativePermissions(file,true)).resolves.toBeUndefined();
 setFixtureMode(file,0o644);
 await expect(fixtureNativePermissions(file,false)).resolves.toBeUndefined();
 await expect(fixtureNativePermissions(file,true)).rejects.toThrow();expect(()=>assertFixturePrivate(file)).toThrow();
 setFixtureMode(file,0o666);
 await expect(fixtureNativePermissions(file,false)).rejects.toThrow();await expect(fixtureNativePermissions(file,true)).rejects.toThrow();
 setFixtureMode(file,0o600);await expect(fixtureNativePermissions(file,true)).resolves.toBeUndefined();
 expect(()=>assertFixturePrivate(file)).not.toThrow();
});
