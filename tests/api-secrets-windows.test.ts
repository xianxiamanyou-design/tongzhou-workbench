import {afterEach, expect, it, vi} from 'vitest';
import {mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
const acl = vi.hoisted(()=>({allow:true,directories:[] as string[],files:[] as string[]}));
vi.mock('../apps/worker/src/device-private-storage.js',()=>({
  ensureDevicePrivateDirectory:(path:string)=>{acl.directories.push(path);if(!acl.allow)throw Error('NTFS ACL denied');mkdirSync(path,{recursive:true,mode:0o755});return path;},
  assertDevicePrivateFile:(path:string)=>{acl.files.push(path);if(!acl.allow)throw Error('NTFS ACL denied');},
}));
import {readApiSecret,saveApiSecret} from '../apps/worker/src/api-secrets.js';
const roots:string[]=[];
afterEach(()=>{vi.unstubAllGlobals();acl.allow=true;acl.directories=[];acl.files=[];for(const root of roots.splice(0))rmSync(root,{recursive:true,force:true});});
const setup=()=>{vi.stubGlobal('process',Object.create(process,{platform:{value:'win32'}}));const root=mkdtempSync(join(realpathSync(tmpdir()),'relay-api-win-fixture-'));roots.push(root);return root;};
it('synthetic Windows secret save/read delegates to ACL validation instead of POSIX mode bits',async()=>{
  const root=setup(),secret='synthetic-test-key-no-account',ref=await saveApiSecret(root,secret);
  expect(await readApiSecret(root,ref)).toBe(secret);
  expect(acl.directories).toContain(join(root,'api-secrets'));
  expect(acl.files).toContain(join(root,'api-secrets','master.key'));
  expect(acl.files).toContain(join(root,'api-secrets',ref));
  for(const name of readdirSync(join(root,'api-secrets')))expect(readFileSync(join(root,'api-secrets',name)).includes(Buffer.from(secret))).toBe(false);
});
it('an ACL rejection stops secret creation without weakening permissions',async()=>{
  const root=setup();acl.allow=false;
  await expect(saveApiSecret(root,'synthetic-secret')).rejects.toThrow('ACL denied');
  expect(readdirSync(root)).toEqual([]);
});
