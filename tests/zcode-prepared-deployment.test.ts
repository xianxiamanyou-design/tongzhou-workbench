import {afterEach,expect,it,vi} from 'vitest';
import {mkdtemp,mkdir,writeFile,readFile,rm,chmod,symlink,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import * as deployment from '../apps/worker/src/zcode-deployment.js';
import {AGENT_POLICY_CONTRACT} from '../apps/worker/src/agent-policy-dependencies.js';
import {inspectPreparedZCodeDeployment} from '../scripts/distribution/zcode-prepared-deployment.js';

const roots:string[]=[];
const test=it.runIf(process.platform==='darwin');
afterEach(async()=>{vi.restoreAllMocks();for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
async function fixture(){
  const source=await realpath(await mkdtemp(join(tmpdir(),'prepared-zcode-')));roots.push(source);await chmod(source,0o700);
  await mkdir(join(source,'.local'),{mode:0o700});
  const manifest={version:2,policyContract:AGENT_POLICY_CONTRACT,policyHash:'a'.repeat(64),hostDirectory:'zcode-host-stable-1234-recovery',
    files:[{path:'.local/zcode-host-stable-1234-recovery/start-host.mjs',hash:'b'.repeat(64)}]};
  const file=join(source,'.local/zcode-host-deployment.json');await writeFile(file,JSON.stringify(manifest),{mode:0o600});
  // Explicit synthetic verifier for the preparer's bounded-read boundary.
  // Actual policy/Host verification is covered by deployment and build tests.
  const checked=vi.spyOn(deployment,'fingerprintDeployment').mockResolvedValue({matches:true,fingerprint:'c'.repeat(64),entries:manifest.files});
  return {source,manifest,file,checked};
}
test('inspects exact private prepared bytes without granting execution or writing a data registration',async()=>{
  const f=await fixture(),before=await readFile(f.file),result=await inspectPreparedZCodeDeployment(f.source);
  expect(result).toMatchObject({manifest:f.manifest,fingerprint:'c'.repeat(64)});expect(result!.bytes).toEqual(before);
  expect(f.checked).toHaveBeenCalledWith(f.source,f.manifest);expect(await readFile(f.file)).toEqual(before);
  expect(result).not.toHaveProperty('executable');expect(result).not.toHaveProperty('runtimeIdentity');
});
test('returns absence and refuses a changed Host rather than accepting its old manifest',async()=>{
  const f=await fixture();f.checked.mockResolvedValue({matches:false,fingerprint:'c'.repeat(64),entries:f.manifest.files});
  await expect(inspectPreparedZCodeDeployment(f.source)).rejects.toThrow('changed');
  await rm(f.file);expect(await inspectPreparedZCodeDeployment(f.source)).toBeUndefined();
  await rm(join(f.source,'.local'),{recursive:true});expect(await inspectPreparedZCodeDeployment(f.source)).toBeUndefined();
});
test('does not turn historical, permissive or linked manifests into a prepared deployment',async()=>{
  const f=await fixture();
  await writeFile(f.file,JSON.stringify({...f.manifest,version:1}));await expect(inspectPreparedZCodeDeployment(f.source)).rejects.toThrow('stable v2');
  await writeFile(f.file,JSON.stringify({...f.manifest,hostDirectory:'zcode-host-old'}));await expect(inspectPreparedZCodeDeployment(f.source)).rejects.toThrow('stable v2');
  await writeFile(f.file,JSON.stringify(f.manifest));await chmod(f.file,0o644);await expect(inspectPreparedZCodeDeployment(f.source)).rejects.toThrow('private');
  await chmod(f.file,0o600);const elsewhere=join(f.source,'retained.json');await writeFile(elsewhere,await readFile(f.file),{mode:0o600});
  await rm(f.file);await symlink(elsewhere,f.file);await expect(inspectPreparedZCodeDeployment(f.source)).rejects.toThrow('link');
});
test('detects a manifest replaced during the independent deployment verification',async()=>{
  const f=await fixture();f.checked.mockImplementation(async()=>{
    await writeFile(f.file,JSON.stringify({...f.manifest,policyHash:'d'.repeat(64)}));
    return {matches:true,fingerprint:'c'.repeat(64),entries:f.manifest.files};
  });
  await expect(inspectPreparedZCodeDeployment(f.source)).rejects.toThrow('changed');
});
