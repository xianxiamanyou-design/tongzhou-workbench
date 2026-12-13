import {afterEach,it,expect} from 'vitest';
import {chmod,lstat,mkdtemp,mkdir,writeFile,readFile,readdir,realpath,symlink,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import sharp from 'sharp';
import {buildPilotBundle,verifyPilotBundle} from '../scripts/pilot-bundle.js';
const temporary:string[]=[];
const macProcessHelper='scripts/distribution/mac/process-quiescence-helper.bin';
const macProcessHelperSha256='0dad65a80c400875df08c14aa27b4fc4899521315d7b75b0bdf5d495a765efbe';
const macPreservationHelper='scripts/distribution/mac/preserve-file.bin';
const macPreservationHelperSha256='b668c85186260d48f8427f2100056aa2d4ee4b83cc5ed330a7013f065116fc3d';
const macPreservationSource='scripts/distribution/mac/preserve-file.c';
afterEach(async()=>{for(const p of temporary.splice(0))await rm(p,{recursive:true,force:true});});
async function fixture(){const root=await mkdtemp(join(tmpdir(),'relay-bundle-test-'));temporary.push(root);const source=join(root,'source'),output=join(root,'output');
 for(const dir of ['apps/server/src','apps/worker/src','apps/web/src','apps/web/public','packages/contracts/src','packages/local-files/src','packages/examples','scripts/launcher'])await mkdir(join(source,dir),{recursive:true});
 for(const file of ['package.json','package-lock.json','tsconfig.json','apps/web/index.html','apps/web/vite.config.ts','apps/server/src/main.ts'])await writeFile(join(source,file),'{}');
 return {source,output};}
it('exports a real WebP with its manifest hash and rejects changed image bytes',async()=>{
 const {source,output}=await fixture(),path='apps/web/public/backgrounds/synthetic.webp';
 const bytes=await sharp({create:{width:2,height:2,channels:3,background:{r:20,g:80,b:140}}}).webp({lossless:true}).toBuffer();
 expect(await sharp(bytes).metadata()).toMatchObject({format:'webp',width:2,height:2});
 await mkdir(dirname(join(source,path)),{recursive:true});await writeFile(join(source,path),bytes);
 const bundle=await buildPilotBundle(source,output),manifest=JSON.parse(await readFile(join(bundle.directory,'release-manifest.json'),'utf8'));
 expect(manifest.files.find((file:{path:string})=>file.path===path)).toEqual({path,size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')});
 const exported=join(bundle.directory,path);expect(await readFile(exported)).toEqual(bytes);await verifyPilotBundle(bundle.directory);
 const changed=Buffer.from(bytes);changed[changed.length-1]=changed[changed.length-1]!^1;
 await writeFile(exported,changed);await expect(verifyPilotBundle(bundle.directory)).rejects.toThrow('校验');
});
it('keeps unsupported images and WebP files above 2 MiB outside the source bundle',async()=>{
 const {source,output}=await fixture(),unsupported=join(source,'apps/web/public/synthetic.avif');
 await writeFile(unsupported,Buffer.from('UNSUPPORTED_IMAGE'));await expect(buildPilotBundle(source,output)).rejects.toThrow('未支持的文件类型');
 await expect(readdir(output)).rejects.toMatchObject({code:'ENOENT'});await rm(unsupported);
 await writeFile(join(source,'apps/web/public/oversized.webp'),Buffer.alloc(2*1024*1024+1));
 await expect(buildPilotBundle(source,output)).rejects.toThrow('类型或大小');
 await expect(readdir(output)).rejects.toMatchObject({code:'ENOENT'});
});
it('exports .d.mts declarations while still refusing executable .mts files',async()=>{
 const {source,output}=await fixture(),declaration='apps/server/src/settings.d.mts',text='export declare const setting: string;\n';
 await writeFile(join(source,declaration),text);
 const bundle=await buildPilotBundle(source,output);
 expect(await readFile(join(bundle.directory,declaration),'utf8')).toBe(text);await verifyPilotBundle(bundle.directory);
 const before=await readdir(output);await writeFile(join(source,'apps/server/src/settings.mts'),'export const setting = "runtime";\n');
 await expect(buildPilotBundle(source,output)).rejects.toThrow('未支持的文件类型');expect(await readdir(output)).toEqual(before);
});
it.each([[macProcessHelper,macProcessHelperSha256],[macPreservationHelper,macPreservationHelperSha256]])('exports pinned %s with executable mode and rejects changed bytes or a new binary path',async(helperPath,helperHash)=>{
 const {source,output}=await fixture(),helper=await readFile(new URL(`../${helperPath}`,import.meta.url));
 expect(createHash('sha256').update(helper).digest('hex')).toBe(helperHash);
 await mkdir(dirname(join(source,helperPath)),{recursive:true});await writeFile(join(source,helperPath),helper,{mode:0o755});
 if(helperPath===macPreservationHelper)await writeFile(join(source,macPreservationSource),await readFile(new URL(`../${macPreservationSource}`,import.meta.url)));
 await mkdir(join(source,'.local'),{recursive:true});await writeFile(join(source,'.local/process-quiescence-helper.bin'),'PRIVATE_TEMPORARY_HELPER');
 const bundle=await buildPilotBundle(source,output),exported=join(bundle.directory,helperPath);
 const manifest=JSON.parse(await readFile(join(bundle.directory,'release-manifest.json'),'utf8'));
 expect(manifest.files.filter((file:{path:string})=>file.path.endsWith('.bin'))).toEqual([{path:helperPath,size:helper.length,sha256:helperHash}]);
 expect(await readFile(exported)).toEqual(helper);expect(await readdir(bundle.directory)).not.toContain('.local');
 await verifyPilotBundle(bundle.directory);
 if(process.platform!=='win32'){
  expect((await lstat(exported)).mode&0o777).toBe(0o755);await chmod(exported,0o644);
  await expect(verifyPilotBundle(bundle.directory)).rejects.toThrow('执行权限');await chmod(exported,0o755);
 }
 const before=await readdir(output),changed=Buffer.from(helper);changed[changed.length-1]=changed[changed.length-1]!^1;
 await writeFile(join(source,helperPath),changed);await expect(buildPilotBundle(source,output)).rejects.toThrow('产品程序摘要');
 expect(await readdir(output)).toEqual(before);await writeFile(join(source,helperPath),helper);
 const unknown='apps/server/src/private-helper.bin';await writeFile(join(source,unknown),helper);
 await expect(buildPilotBundle(source,output)).rejects.toThrow('未支持的文件类型');expect(await readdir(output)).toEqual(before);
 await mkdir(dirname(join(bundle.directory,unknown)),{recursive:true});await writeFile(join(bundle.directory,unknown),helper);
 manifest.files.push({path:unknown,size:helper.length,sha256:helperHash});
 await writeFile(join(bundle.directory,'release-manifest.json'),JSON.stringify(manifest));
 await expect(verifyPilotBundle(bundle.directory)).rejects.toThrow('未经允许的二进制');
});
it('rejects changed preservation source bytes even when their manifest digest is updated',async()=>{
 const {source,output}=await fixture(),original=await readFile(new URL(`../${macPreservationSource}`,import.meta.url));
 await mkdir(dirname(join(source,macPreservationSource)),{recursive:true});await writeFile(join(source,macPreservationSource),original);
 const bundle=await buildPilotBundle(source,output),before=await readdir(output),changed=Buffer.concat([original,Buffer.from('\n// changed\n')]);
 await writeFile(join(source,macPreservationSource),changed);await expect(buildPilotBundle(source,output)).rejects.toThrow('产品源码摘要');expect(await readdir(output)).toEqual(before);
 await writeFile(join(bundle.directory,macPreservationSource),changed);
 const path=join(bundle.directory,'release-manifest.json'),manifest=JSON.parse(await readFile(path,'utf8')),entry=manifest.files.find((file:{path:string})=>file.path===macPreservationSource);
 entry.size=changed.length;entry.sha256=createHash('sha256').update(changed).digest('hex');await writeFile(path,JSON.stringify(manifest));
 await expect(verifyPilotBundle(bundle.directory)).rejects.toThrow('产品源码摘要');
});
it.each([macPreservationHelper,macPreservationSource,'packages/local-files/src/preserve-file.mjs',
 'packages/local-files/src/windows-private-storage.mjs','packages/local-files/src/windows-powershell.mjs',
 'apps/server/src/agent-config-windows-backend.mjs','apps/server/src/agent-config-windows.mjs','packages/local-files/src/windows-preservation.mjs',
 'scripts/distribution/windows/file-preservation.cs','scripts/distribution/windows/file-preservation.ps1'])('rejects a selected client builder missing %s before creating its output',async(missing)=>{
 const {source,output}=await fixture();
 for(const path of ['scripts/build-agent-client.ts','apps/server/src/agent-client.mjs','apps/server/src/agent-client-mcp.mjs',
  'apps/server/src/agent-config-adapters.mjs','apps/server/src/agent-client-program.json','packages/local-files/src/preserve-file.mjs',
  'apps/server/src/agent-config-windows-backend.mjs','apps/server/src/agent-config-windows.mjs','packages/local-files/src/windows-preservation.mjs',
  'scripts/distribution/windows/file-preservation.cs','scripts/distribution/windows/file-preservation.ps1',
  'packages/local-files/src/windows-private-storage.mjs','packages/local-files/src/windows-powershell.mjs',macPreservationSource,macPreservationHelper]){
  if(path===missing)continue;
  await mkdir(dirname(join(source,path)),{recursive:true});await writeFile(join(source,path),await readFile(new URL(`../${path}`,import.meta.url)));
 }
 await expect(buildPilotBundle(source,output)).rejects.toThrow(`缺少接入程序构建来源：${missing}`);
 await expect(readdir(output)).rejects.toMatchObject({code:'ENOENT'});
});
it('exports only source allowlist; no data, secrets, historical scripts or cache',async()=>{
 const {source,output}=await fixture();
 await writeFile(join(source,'scripts/resolve-stable-service.mjs'),await readFile(new URL('../scripts/resolve-stable-service.mjs',import.meta.url)));
 await writeFile(join(source,'scripts/stable-service-lease.mjs'),await readFile(new URL('../scripts/stable-service-lease.mjs',import.meta.url)));
 await writeFile(join(source,'设备端-Windows.cmd'),'@echo off\r\n');
 for(const file of ['.local/data/workbench.sqlite','.env','node_modules/private.txt','scripts/approved-native-secret.ts','apps/worker/src/__pycache__/x.pyc','apps/web/src/.env']){await mkdir(dirname(join(source,file)),{recursive:true});await writeFile(join(source,file),'PRIVATE');}
 const bundle=await buildPilotBundle(source,output);const manifest=await readFile(join(bundle.directory,'release-manifest.json'),'utf8');
 expect(manifest).not.toMatch(/workbench.sqlite|approved-native|__pycache__|node_modules|\.env/);
 expect(await readdir(bundle.directory)).not.toContain('.local');
 expect(await readdir(bundle.directory)).toContain('设备端-Windows.cmd');
 expect(await verifyPilotBundle(bundle.directory)).toMatchObject({signatureVerified:false,verifiedFiles:bundle.files});
 const launchCheck=spawnSync(process.execPath,['scripts/resolve-stable-service.mjs','resolve','--root',bundle.directory],{cwd:bundle.directory,encoding:'utf8'});
 if(process.platform==='win32'){
  expect(launchCheck.status).toBe(1);expect(launchCheck.stdout).toBe('');
  expect(launchCheck.stderr).toContain('本机稳定源码启动链尚未支持 Windows');
  await expect(readFile(join(bundle.directory,'.local/stable-service.json'))).rejects.toMatchObject({code:'ENOENT'});
 }else{
  expect(launchCheck.status,launchCheck.stderr).toBe(0);expect(JSON.parse(launchCheck.stdout)).toMatchObject({stable:false,sourceDirectory:await realpath(bundle.directory)});
 }
 expect(await readdir(bundle.directory)).not.toContain('.local');
 expect(await verifyPilotBundle(bundle.directory)).toMatchObject({signatureVerified:false,verifiedFiles:bundle.files});
 const second=await buildPilotBundle(source,output);expect(second.directory).not.toBe(bundle.directory);
});
it('loads the exported backup policy and its actual static closure without repository dependency fallback',async()=>{
 const {source,output}=await fixture();
 for(const name of ['policy','lifecycle','confirmation','envelope','receiver','transfer-profile']){
  const file='cloud-backup-'+name+'.mjs';
  await writeFile(join(source,'scripts',file),await readFile(new URL('../scripts/'+file,import.meta.url)));
 }
 const bundle=await buildPilotBundle(source,output);
 // The exported directory is outside the repository. These modules use Node
 // built-ins only, so neither NODE_PATH nor the workspace can supply a missing
 // relative module from the source tree.
 const target=pathToFileURL(join(bundle.directory,'scripts/cloud-backup-policy.mjs')).href;
 const loaded=spawnSync(process.execPath,['--input-type=module','--eval',
  `const policy=await import(${JSON.stringify(target)});console.log(JSON.stringify({inspect:typeof policy.inspectBackupCandidatePolicy,prepare:typeof policy.prepareBackupPullCandidate,rotate:typeof policy.rotateBackupCopies}));`],
  {cwd:bundle.directory,encoding:'utf8',timeout:15000,env:{...process.env,NODE_OPTIONS:'',NODE_PATH:''}});
 expect(loaded.error).toBeUndefined();expect(loaded.status,loaded.stderr).toBe(0);
 expect(JSON.parse(loaded.stdout)).toEqual({inspect:'function',prepare:'function',rotate:'function'});
 await verifyPilotBundle(bundle.directory);
});
it('checks real exported build entries, server imports and four Agent policy closures using explicit existing public dependencies',async()=>{
 const {output}=await fixture(),repository=await realpath(fileURLToPath(new URL('../',import.meta.url)));
 const bundle=await buildPilotBundle(repository,output),exported=await realpath(bundle.directory),dependencies=await realpath(join(repository,'node_modules'));
 // No dependency installation/copy or implicit ancestor lookup. This explicit
 // test-only link supplies the existing public lockfile dependencies.
 await symlink(dependencies,join(exported,'node_modules'),'junction');
 expect(await realpath(join(exported,'node_modules'))).toBe(dependencies);
 const options={cwd:exported,encoding:'utf8' as const,timeout:30000,env:{...process.env,NODE_OPTIONS:'',NODE_PATH:''}};
 const checked=(args:string[])=>{const result=spawnSync(process.execPath,args,options);expect(result.error).toBeUndefined();expect(result.status,result.stderr).toBe(0);return result;};
 for(const file of ['build-agent-client.ts','build-zcode-transport.ts','build-zcode-usage.ts'])checked(['--check',join(exported,'scripts',file)]);
 const loader=join(exported,'node_modules/tsx/dist/loader.mjs');
 // Resolve both static and dynamic startup dependencies inside the exported
 // tree. This imports no server, opens no data and starts no Agent.
 for(const path of ['scripts/stable-service-lease.mjs','scripts/stable-service-lease.d.mts','scripts/resolve-stable-service.d.mts',
  'scripts/launcher-runtime.mjs','scripts/distribution/manifest.mjs','scripts/distribution/manifest.d.mts',
  'scripts/distribution/runtime-pins.mjs','scripts/distribution/runtime-pins.d.mts',
  'scripts/distribution/mac-process-quiescence.mjs','scripts/distribution/mac-process-quiescence.d.mts',
  'scripts/distribution/stable-service-fence.mjs','scripts/distribution/stable-service-fence.d.mts',
  'scripts/distribution/mac/process-quiescence.c',macPreservationSource,
  'packages/local-files/src/preserve-file.mjs','packages/local-files/src/preserve-file.d.mts',
  'packages/local-files/src/windows-preservation.mjs','packages/local-files/src/windows-preservation.d.mts',
  'packages/local-files/src/windows-powershell.mjs','packages/local-files/src/windows-powershell.d.mts',
  'packages/local-files/src/windows-private-storage.mjs','packages/local-files/src/windows-private-storage.d.mts',
  'scripts/distribution/windows/file-preservation.cs','scripts/distribution/windows/file-preservation.ps1'])expect(await readFile(join(exported,path),'utf8'),path).not.toBe('');
 const exportedHelper=join(exported,macProcessHelper);expect(createHash('sha256').update(await readFile(exportedHelper)).digest('hex')).toBe(macProcessHelperSha256);
 if(process.platform!=='win32')expect((await lstat(exportedHelper)).mode&0o777).toBe(0o755);
 const preservationHelper=join(exported,macPreservationHelper);expect(createHash('sha256').update(await readFile(preservationHelper)).digest('hex')).toBe(macPreservationHelperSha256);
 if(process.platform!=='win32')expect((await lstat(preservationHelper)).mode&0o777).toBe(0o755);
 const preservation=pathToFileURL(join(exported,'packages/local-files/src/preserve-file.mjs')).href;
 // This checks the actual module-relative assets without executing the binary.
 const preservationCheck=checked(['--input-type=module','--eval',
  `const local=await import(${JSON.stringify(preservation)});const pins=process.platform==='darwin'?local.inspectPreservedFileHelperSync():local.filePreservationHelperPins;console.log(JSON.stringify({preserve:typeof local.preserveFileSync,inspect:typeof local.inspectPreservedFileSync,recover:typeof local.recoverPreservedFileSync,pins}));`]);
 expect(JSON.parse(preservationCheck.stdout)).toMatchObject({preserve:'function',inspect:'function',recover:'function',pins:{helperSha256:macPreservationHelperSha256}});
 const supervisor=pathToFileURL(join(exported,'scripts/stable-service-lease.mjs')).href;
 const manifest=pathToFileURL(join(exported,'scripts/distribution/manifest.mjs')).href;
 const startup=checked(['--input-type=module','--eval',
  `const lease=await import(${JSON.stringify(supervisor)});const release=await import(${JSON.stringify(manifest)});console.log(JSON.stringify({start:typeof lease.startStableService,runtime:typeof release.verifyPinnedRuntime}));`]);
 expect(JSON.parse(startup.stdout)).toEqual({start:'function',runtime:'function'});
 const backup=pathToFileURL(join(exported,'scripts/backup.ts')).href;
 const backupCheck=checked(['--import',loader,'--input-type=module','--eval',`const backup=await import(${JSON.stringify(backup)});console.log(JSON.stringify({backup:typeof backup.backup,restore:typeof backup.restore}));`]);
 expect(JSON.parse(backupCheck.stdout)).toEqual({backup:'function',restore:'function'});
 expect(await readdir(exported)).not.toContain('.local');
 const built=checked(['--import',loader,join(exported,'scripts/build-agent-client.ts'),'--check']);
 expect(JSON.parse(built.stdout)).toMatchObject({checked:true,path:join(exported,'apps/server/src/agent-client-program.json')});
 const app=pathToFileURL(join(exported,'apps/server/src/app.ts')).href,policies=pathToFileURL(join(exported,'apps/worker/src/agent-policy-dependencies.ts')).href;
 const loaded=checked(['--import',loader,'--input-type=module','--eval',
  `const app=await import(${JSON.stringify(app)});const policy=await import(${JSON.stringify(policies)});const agents={};for(const name of ['codex','hermes','qoder-cn','zcode']){const result=await policy.agentPolicyDependencies(process.cwd(),name);agents[name]={agent:result.agent,files:result.files.length};}console.log(JSON.stringify({createApp:typeof app.createApp,agents}));`]);
 const result=JSON.parse(loaded.stdout);expect(result.createApp).toBe('function');
 for(const agent of ['codex','hermes','qoder-cn','zcode'])expect(result.agents[agent]).toMatchObject({agent,files:expect.any(Number)});
 await verifyPilotBundle(bundle.directory);
 const manifestPath=join(exported,'release-manifest.json'),manifestBytes=await readFile(manifestPath,'utf8'),incomplete=JSON.parse(manifestBytes);
 incomplete.files=incomplete.files.filter((entry:{path:string})=>entry.path!==macPreservationHelper);
 await writeFile(manifestPath,JSON.stringify(incomplete));await expect(verifyPilotBundle(exported)).rejects.toThrow(`缺少接入程序构建来源：${macPreservationHelper}`);
 await writeFile(manifestPath,manifestBytes);await verifyPilotBundle(exported);
},60000);
it('rejects symlink files and ancestor links',async()=>{
 const {source,output}=await fixture();await symlink('/etc/hosts',join(source,'apps/server/src/stolen.ts'));
 await expect(buildPilotBundle(source,output)).rejects.toThrow('符号链接');
 await rm(join(source,'apps/server/src/stolen.ts'));
 await mkdir(join(source,'external'),{recursive:true});await rm(join(source,'scripts/launcher'),{recursive:true});await symlink(join(source,'external'),join(source,'scripts/launcher'));
 await expect(buildPilotBundle(source,output)).rejects.toThrow('符号链接');
});
it('rejects obvious embedded credentials before creating a bundle',async()=>{
 const {source,output}=await fixture();await writeFile(join(source,'apps/server/src/main.ts'),'-----BEGIN PRIVATE KEY-----');
 await expect(buildPilotBundle(source,output)).rejects.toThrow('疑似密钥');
 await expect(readdir(output)).rejects.toMatchObject({code:'ENOENT'});
});
it('detects edits, traversal manifests, duplicate paths and symlink replacements',async()=>{
 const {source,output}=await fixture(),bundle=await buildPilotBundle(source,output);
 const path=join(bundle.directory,'release-manifest.json'),original=await readFile(path,'utf8'),manifest=JSON.parse(original);
 manifest.files[0].path='../escape';await writeFile(path,JSON.stringify(manifest));await expect(verifyPilotBundle(bundle.directory)).rejects.toThrow();
 const duplicate=JSON.parse(original);duplicate.files.push(duplicate.files[0]);await writeFile(path,JSON.stringify(duplicate));await expect(verifyPilotBundle(bundle.directory)).rejects.toThrow('重复');
 await writeFile(path,original);await writeFile(join(bundle.directory,'apps/server/src/main.ts'),'changed');await expect(verifyPilotBundle(bundle.directory)).rejects.toThrow('校验');
 await rm(join(bundle.directory,'apps/server/src/main.ts'));await symlink(join(source,'apps/server/src/main.ts'),join(bundle.directory,'apps/server/src/main.ts'));await expect(verifyPilotBundle(bundle.directory)).rejects.toThrow();
});
it('refuses packaging into a traversed source tree',async()=>{
 const {source}=await fixture();await expect(buildPilotBundle(source,join(source,'apps/server/src/output'))).rejects.toThrow('输出');
});
