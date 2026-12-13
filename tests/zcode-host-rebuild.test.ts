import { expect, it } from 'vitest';
import { readFile, mkdtemp, rm, mkdir, writeFile, realpath, lstat, rename, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { anchorZCodeToolSession, compileZCodeHostMemory, transformZCodeHostService, verifyZCodeRebuiltGuard,
  zcodeHostGuardInputs, zcodeHostMemoryPlugin, zcodeHostPublicInputAllowed, verifyZCodePreparedCopy, checkZCodeBuildSyntax,
  readZCodeFailedBuildStages, validateZCodeFailedBuildStage,
  createZCodePreparedSourceTarget,rebuildPreparedZCodeHost,zcodePreparedHostLayout,
  type ZCodePreparedSourceCapability,
  type ZCodeMemoryInput } from '../scripts/distribution/zcode-host-rebuild.js';

const input=(text:string):ZCodeMemoryInput=>({bytes:Buffer.from(text),rawSha256:createHash('sha256').update(text).digest('hex'),source:'sdk'});
const fixture=(rows:Record<string,string>)=>new Map(Object.entries(rows).map(([path,text])=>[path,input(text)]));
const preparedIt=it.runIf(process.platform==='darwin'&&process.arch==='arm64');
async function preparedFixture(){
  const root=await realpath(await mkdtemp(join(tmpdir(),'zcode-final-source-')));
  await mkdir(join(root,'.local/stable-services'),{recursive:true,mode:0o700});
  return {root,sourceDirectory:'.local/stable-services/c49-synthetic/source'};
}
const nonexistentBuild=(root:string,capability:ZCodePreparedSourceCapability,outputRoot=join(root,'.local/stable-services/c49-synthetic/zcode-host-build'))=>
  rebuildPreparedZCodeHost({capability,publicSdkRoot:join(root,'missing-public-sdk'),runtimeHostRoot:join(root,'missing-runtime'),outputRoot});
it('binds the pure prepared Host layout to the final source and input identity, never a nested platform',()=>{
  const location='/private/tmp/项目 中文/final-source',layout=zcodePreparedHostLayout(location,'a'.repeat(64),'b'.repeat(64));
  expect(layout.candidate).toBe(location);expect(layout.hostName).toMatch(/^zcode-host-stable-[a-f0-9]{24}-recovery$/);
  expect(layout.host).toBe(join(location,'.local',layout.hostName));
  expect(zcodePreparedHostLayout(location,'c'.repeat(64),'b'.repeat(64)).hostName).not.toBe(layout.hostName);
  expect(()=>zcodePreparedHostLayout('relative','a'.repeat(64),'b'.repeat(64))).toThrow('exact');
});
it('refuses a JSON or copied capability before opening any source or SDK',async()=>{
  for(const capability of [{},{kind:'zcode-unpublished-source-capability'}])
    await expect(nonexistentBuild('/nonexistent',capability as ZCodePreparedSourceCapability)).rejects.toThrow('capability');
});
preparedIt('creates the exact unpublished source once and refuses existing directories or copied brands',async()=>{
  const f=await preparedFixture();try{
    const target=await createZCodePreparedSourceTarget({projectRoot:f.root,sourceDirectory:f.sourceDirectory});
    expect(target.sourceRoot).toBe(join(f.root,f.sourceDirectory));expect((await lstat(target.sourceRoot)).mode&0o777).toBe(0o700);
    await expect(createZCodePreparedSourceTarget({projectRoot:f.root,sourceDirectory:f.sourceDirectory})).rejects.toThrow('occupied');
    await expect(nonexistentBuild(f.root,{...target.capability} as ZCodePreparedSourceCapability)).rejects.toThrow('capability');
    await expect(lstat(join(target.sourceRoot,'.local'))).rejects.toMatchObject({code:'ENOENT'});
  }finally{await rm(f.root,{recursive:true,force:true});}
});
preparedIt('refuses a current selection or candidate pointer before creating a target',async()=>{
  for(const marker of ['stable-service.json','classic-upgrade-candidate.json']){
    const f=await preparedFixture();try{
      await writeFile(join(f.root,'.local',marker),JSON.stringify({sourceDirectory:f.sourceDirectory}),{mode:0o600});
      await expect(createZCodePreparedSourceTarget({projectRoot:f.root,sourceDirectory:f.sourceDirectory})).rejects.toThrow();
      await expect(lstat(join(f.root,f.sourceDirectory))).rejects.toMatchObject({code:'ENOENT'});
    }finally{await rm(f.root,{recursive:true,force:true});}
  }
});
preparedIt('requires a canonical project and exact classic path rather than an alias or arbitrary directory',async()=>{
  const f=await preparedFixture();try{
    await expect(createZCodePreparedSourceTarget({projectRoot:f.root,sourceDirectory:'.local/other/source'})).rejects.toThrow('exact');
    const alias=f.root+'-alias';await symlink(f.root,alias);
    try{await expect(createZCodePreparedSourceTarget({projectRoot:alias,sourceDirectory:f.sourceDirectory})).rejects.toThrow('canonical');}
    finally{await rm(alias);}
  }finally{await rm(f.root,{recursive:true,force:true});}
});
preparedIt('refuses selection changes, concurrent publication and a preparation receipt before reading SDK files',async()=>{
  for(const marker of ['stable-service.json','classic-upgrade-candidate.json','classic-candidate-preparation.json']){
    const f=await preparedFixture();try{
      const target=await createZCodePreparedSourceTarget({projectRoot:f.root,sourceDirectory:f.sourceDirectory});
      const path=marker==='classic-candidate-preparation.json'?join(target.sourceRoot,'..',marker):join(f.root,'.local',marker);
      await writeFile(path,JSON.stringify({sourceDirectory:f.sourceDirectory}),{mode:0o600});
      await expect(nonexistentBuild(f.root,target.capability)).rejects.toThrow(/selection|sealed|published/);
      await expect(lstat(join(target.sourceRoot,'.local'))).rejects.toMatchObject({code:'ENOENT'});
    }finally{await rm(f.root,{recursive:true,force:true});}
  }
});
preparedIt('retains the original target identity and rejects replacement without constructing a Host',async()=>{
  const f=await preparedFixture();try{
    const target=await createZCodePreparedSourceTarget({projectRoot:f.root,sourceDirectory:f.sourceDirectory});
    await rename(target.sourceRoot,target.sourceRoot+'-preserved');await mkdir(target.sourceRoot,{mode:0o700});
    await expect(nonexistentBuild(f.root,target.capability)).rejects.toThrow('identity changed');
  }finally{await rm(f.root,{recursive:true,force:true});}
});
preparedIt('accepts the fixed sibling report layout but consumes capability even when preflight fails',async()=>{
  const f=await preparedFixture();try{
    const target=await createZCodePreparedSourceTarget({projectRoot:f.root,sourceDirectory:f.sourceDirectory});
    await expect(nonexistentBuild(f.root,target.capability)).rejects.toMatchObject({code:'ENOENT'});
    await expect(nonexistentBuild(f.root,target.capability)).rejects.toThrow('consumed');
    await expect(lstat(join(target.sourceRoot,'../zcode-host-build'))).rejects.toMatchObject({code:'ENOENT'});
    await expect(lstat(join(target.sourceRoot,'.local'))).rejects.toMatchObject({code:'ENOENT'});
  }finally{await rm(f.root,{recursive:true,force:true});}
});
preparedIt('does not put reports into the final source or an unrelated release/data tree',async()=>{
  for(const relative of ['.local/stable-services/c49-synthetic/source/.local/report','.local/daily-data/report','.local/stable-services/other/report']){
    const f=await preparedFixture();try{
      const target=await createZCodePreparedSourceTarget({projectRoot:f.root,sourceDirectory:f.sourceDirectory});
      await expect(nonexistentBuild(f.root,target.capability,join(f.root,relative))).rejects.toThrow('independent');
    }finally{await rm(f.root,{recursive:true,force:true});}
  }
});
it('permits hidden public metadata only by an exact fixed runtime inventory entry',()=>{
  const registered=new Set(['node_modules/buildcheck/.eslintrc.js']);
  expect(zcodeHostPublicInputAllowed('runtime','node_modules/buildcheck/.eslintrc.js',registered)).toBe(true);
  expect(zcodeHostPublicInputAllowed('sdk','node_modules/buildcheck/.eslintrc.js',registered)).toBe(false);
  expect(zcodeHostPublicInputAllowed('runtime','node_modules/buildcheck/.env',registered)).toBe(false);
  expect(zcodeHostPublicInputAllowed('runtime','isolated-profile/.env',new Set(['isolated-profile/.env']))).toBe(false);
  expect(zcodeHostPublicInputAllowed('runtime','node_modules/../../profile/.env',new Set(['node_modules/../../profile/.env']))).toBe(false);
});
it('resolves a TypeScript relative module entirely within the pinned memory namespace',async()=>{
  const files=fixture({'sdk/main.ts':'import {v} from "./sub.js"; export const result=v;', 'sdk/sub.ts':'export const v=123;'});
  const result=await compileZCodeHostMemory(files,{entry:'sdk/main.ts',outdir:'/tmp/memory-host-output',http:false});
  expect(result.seen).toEqual(['sdk/main.ts','sdk/sub.ts']);
  expect(Object.keys(result.metafile.inputs).every(p=>p.startsWith('tongzhou-host:'))).toBe(true);
  expect(result.outputFiles[0].text).toContain('123');
});
it('resolves pinned JS filenames containing dots without consulting filesystem ancestors',()=>{
  const files=fixture({'sdk/node_modules/lib/Reflect.getPrototypeOf.js':'module.exports={};'});
  expect(zcodeHostMemoryPlugin(files,{http:false}).resolveInput('./Reflect.getPrototypeOf','sdk/node_modules/lib/index.js','require-call').path)
    .toBe('sdk/node_modules/lib/Reflect.getPrototypeOf.js');
});
it('fixed ws optional flags eliminate optional-native resolution while preserving the fallback',async()=>{
  const files=fixture({'sdk/main.js':'module.exports={fallback:1}; if(!process.env.WS_NO_BUFFER_UTIL) require("unlisted-native"); if(!process.env.WS_NO_UTF_8_VALIDATE) require("unlisted-utf8");'});
  const result=await compileZCodeHostMemory(files,{entry:'sdk/main.js',outdir:'/tmp/memory-host-output',http:false});
  expect(result.seen).toEqual(['sdk/main.js']);
  expect(result.outputFiles[0].text).not.toContain('require("unlisted-');
});
it('prepared continuation refuses changed files, unknown runtime state and any previous output',async()=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'host-prepared-')));
  try {
    const bytes=Buffer.from('fixed-public-copy'),expected=new Map([['candidate-platform/source.ts',bytes]]);
    await mkdir(join(root,'candidate-platform'),{mode:0o700});await writeFile(join(root,'candidate-platform/source.ts'),bytes,{mode:0o600});
    await expect(verifyZCodePreparedCopy(root,expected,new Map())).resolves.toBeUndefined();
    await writeFile(join(root,'candidate-platform/source.ts'),'changed',{mode:0o600});
    await expect(verifyZCodePreparedCopy(root,expected,new Map())).rejects.toThrow('changed');
    await writeFile(join(root,'candidate-platform/source.ts'),bytes,{mode:0o600});
    await writeFile(join(root,'candidate-platform/host-process.json'),'{}',{mode:0o600});
    await expect(verifyZCodePreparedCopy(root,expected,new Map())).rejects.toThrow('output');
    await rm(join(root,'candidate-platform/host-process.json'));
    await writeFile(join(root,'candidate-platform/entry-http.js'),'export{}',{mode:0o600});
    await expect(verifyZCodePreparedCopy(root,expected,new Map())).rejects.toThrow('output');
  }finally{await rm(root,{recursive:true,force:true});}
});
const stageFixture=(name:'compile'|'compile-resume'='compile')=>{
  const common={format:1,pid:1234567,originalInputDigest:'a'.repeat(64),recipeSha256:'b'.repeat(64),network:false,hostStarted:false,modelCalled:false};
  return {name,intent:Buffer.from(JSON.stringify({...common,status:'compiling',preparedCopyVerified:true})),
    result:Buffer.from(JSON.stringify({...common,status:'failed',stage:'compile-http'}))};
};
const expectedStage={originalInputDigest:'a'.repeat(64),recipeSha256:'b'.repeat(64)};
it('requires one paired failed stage with exact current recipe/snapshot and an absent exact PID',()=>{
  expect(validateZCodeFailedBuildStage([stageFixture()],expectedStage,()=>true)).toEqual({nextStage:'compile-resume',previousPid:1234567});
  expect(validateZCodeFailedBuildStage([stageFixture('compile-resume')],expectedStage,()=>true).nextStage).toBe('compile-resume-2');
  expect(()=>validateZCodeFailedBuildStage([],expectedStage,()=>true)).toThrow('Exactly one');
  expect(()=>validateZCodeFailedBuildStage([stageFixture(),stageFixture('compile-resume')],expectedStage,()=>true)).toThrow('Exactly one');
  expect(()=>validateZCodeFailedBuildStage([stageFixture()],expectedStage,()=>false)).toThrow('still present');
  expect(()=>validateZCodeFailedBuildStage([stageFixture()],{...expectedStage,recipeSha256:'c'.repeat(64)},()=>true)).toThrow('identity');
  expect(()=>validateZCodeFailedBuildStage([stageFixture()],{...expectedStage,originalInputDigest:'c'.repeat(64)},()=>true)).toThrow('identity');
});
it('does not treat success, missing/foreign state, or unproven shutdown as a retry permission',()=>{
  const fixture=stageFixture();
  for(const delta of [{status:'complete-not-executed'},{pid:0},{hostStarted:true},{stage:'unknown'},{extra:'unexpected'}]) {
    const record={...fixture,result:Buffer.from(JSON.stringify({...JSON.parse(fixture.result.toString()),...delta}))};
    expect(()=>validateZCodeFailedBuildStage([record],expectedStage,()=>true)).toThrow();
  }
});
it('returns no stage for an empty directory and refuses either half of an unpaired stage',async()=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'host-stage-')));
  try {
    expect(await readZCodeFailedBuildStages(root)).toEqual([]);
    await writeFile(join(root,'compile.intent.safe.json'),stageFixture().intent,{mode:0o600});
    await expect(readZCodeFailedBuildStages(root)).rejects.toThrow('Unpaired');
    await rm(join(root,'compile.intent.safe.json'));
    await writeFile(join(root,'compile.result.safe.json'),stageFixture().result,{mode:0o600});
    await expect(readZCodeFailedBuildStages(root)).rejects.toThrow('Unpaired');
  }finally{await rm(root,{recursive:true,force:true});}
});
it('uses fixed Node syntax-only checking without executing an output',async()=>{
  const root=await mkdtemp(join(tmpdir(),'host-syntax-'));
  try {
    const path=join(root,'guard.mjs');await writeFile(path,'throw Error("must never execute");export {};');
    expect(checkZCodeBuildSyntax(path)).toMatchObject({exitCode:0});
    await writeFile(path,'export {{{');expect(()=>checkZCodeBuildSyntax(path)).toThrow('syntax check');
  }finally{await rm(root,{recursive:true,force:true});}
});
it('refuses missing, ancestor, absolute and unrelated external imports without falling back to disk',async()=>{
  for(const path of ['../../.env','/etc/passwd','file:///etc/passwd','unlisted-package']) {
    const files=fixture({'sdk/main.ts':`import ${JSON.stringify(path)};`});
    await expect(compileZCodeHostMemory(files,{entry:'sdk/main.ts',outdir:'/tmp/memory-host-output',http:false})).rejects.toThrow();
  }
});
it('only accepts the twelve exact HTTP external names backed by fixed runtime metadata',()=>{
  const files=fixture({'runtime/node_modules/ssh2/package.json':'{"name":"ssh2"}'});
  const resolver=zcodeHostMemoryPlugin(files,{http:true});
  expect(resolver.resolveInput('ssh2','sdk/main.ts','import-statement')).toEqual({path:'ssh2',external:true});
  expect(()=>resolver.resolveInput('ssh2/private','sdk/main.ts','import-statement')).toThrow('subpath');
  expect(()=>resolver.resolveInput('node-pty','sdk/main.ts','import-statement')).toThrow('missing');
  expect(()=>resolver.resolveInput('evil-package','sdk/main.ts','import-statement')).toThrow('Unlisted');
});
it('honors exact nested package versions, conditional exports, workspace wildcard exports and #src',()=>{
  const files=fixture({
    'sdk/packages/services/package.json':'{"name":"@zcode/services","imports":{"#src/*":"./src/*"}}',
    'sdk/packages/services/src/local.ts':'export{}',
    'sdk/packages/services/node_modules/lib/package.json':'{"exports":{".":{"types":"./unread.d.ts","import":"./new.js","require":"./new.cjs"}}}',
    'sdk/packages/services/node_modules/lib/new.js':'export const version="new";',
    'sdk/packages/services/node_modules/lib/new.cjs':'module.exports="new";',
    'sdk/node_modules/lib/package.json':'{"main":"./old.js"}','sdk/node_modules/lib/old.js':'export{}',
    'sdk/packages/server/package.json':'{"exports":{"./remote/*.js":"./src/remote/*.ts"}}',
    'sdk/packages/server/src/remote/demo.ts':'export{}',
  });
  const resolver=zcodeHostMemoryPlugin(files,{http:false});
  expect(resolver.resolveInput('lib','sdk/packages/services/src/main.ts','import-statement').path).toContain('/services/node_modules/lib/new.js');
  expect(resolver.resolveInput('lib','sdk/packages/services/src/main.ts','require-call').path).toContain('/services/node_modules/lib/new.cjs');
  expect(resolver.resolveInput('#src/local.js','sdk/packages/services/src/main.ts','import-statement').path).toBe('sdk/packages/services/src/local.ts');
  expect(resolver.resolveInput('@zcode/server/remote/demo.js','sdk/packages/services/src/main.ts','import-statement').path).toBe('sdk/packages/server/src/remote/demo.ts');
  expect(()=>resolver.resolveInput('@zcode/server/unexported','sdk/packages/services/src/main.ts','import-statement')).toThrow('not allowed');
});
it('allows only the three reviewed SDK-to-platform guard imports',()=>{
  const files=fixture({'platform/apps/worker/src/zcode-tool-session.ts':'export{}','platform/apps/worker/src/unrelated.ts':'export{}'});
  const resolver=zcodeHostMemoryPlugin(files,{http:false});
  expect(resolver.resolveInput('../../../../../../apps/worker/src/zcode-tool-session.js',
    'sdk/packages/services/src/zcode-agent/zcodeAgentService.ts','import-statement').path).toBe('platform/apps/worker/src/zcode-tool-session.ts');
  expect(()=>resolver.resolveInput('../../../../../../apps/worker/src/unrelated.js',
    'sdk/packages/services/src/zcode-agent/zcodeAgentService.ts','import-statement')).toThrow('unreviewed');
});
it('aliases only the reviewed platform transport ws import to the pinned Host runtime dependency',()=>{
  const files=fixture({'runtime/node_modules/ws/package.json':'{"exports":{".":{"import":"./wrapper.mjs","require":"./index.js"}}}',
    'runtime/node_modules/ws/wrapper.mjs':'export{}','runtime/node_modules/ws/index.js':'module.exports={};'});
  const resolver=zcodeHostMemoryPlugin(files,{http:false});
  expect(resolver.resolveInput('ws','platform/scripts/zcode-host-transport-entry.ts','import-statement').path).toBe('runtime/node_modules/ws/wrapper.mjs');
  expect(()=>resolver.resolveInput('ws','platform/scripts/unreviewed.ts','import-statement')).toThrow('Unlisted');
});
it('does not transform unreviewed upstream input or globally redefine SDK import.meta',()=>{
  expect(()=>transformZCodeHostService(Buffer.from('unreviewed'))).toThrow('reviewed raw');
  const original=Buffer.from('const a=import.meta.url,b=import.meta.url,c=import.meta.url;');
  const result=anchorZCodeToolSession(original,'/tmp/中文 work/candidate');
  expect(original.toString()).toContain('import.meta.url');
  expect(result.toString()).not.toContain('import.meta.url');
  expect(result.toString()).toContain('file:///tmp/%E4%B8%AD%E6%96%87%20work/candidate/apps/worker/src/zcode-tool-session.ts');
  expect(()=>anchorZCodeToolSession(Buffer.from('import.meta.url'),'/tmp/candidate')).toThrow('shape changed');
});
it('loads the actual compiled current guard with the candidate anchor and rejects missing/overridden third env',async()=>{
  const root=join(import.meta.dirname,'..'),out=await mkdtemp(join(tmpdir(),'host-guard-'));
  try {
    const files=new Map<string,ZCodeMemoryInput>();
    for(const path of zcodeHostGuardInputs)files.set('platform/'+path,input((await readFile(join(root,path))).toString('utf8')));
    const manifest=JSON.parse(await readFile(join(root,'scripts/distribution/zcode-host-inputs.json'),'utf8'));
    for(const pin of manifest.platformDependencies) {
      const bytes=await readFile(join(root,pin.path));
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(pin.sha256);
      files.set('platform/'+pin.path,{bytes,rawSha256:pin.sha256,source:'platform'});
    }
    const key='platform/apps/worker/src/zcode-tool-session.ts',original=files.get(key)!;
    files.set(key,{...original,bytes:anchorZCodeToolSession(original.bytes,'/tmp/中文 work/candidate')});
    const result=await verifyZCodeRebuiltGuard(files,{platformRoot:'/tmp/中文 work/candidate',outputRoot:out});
    expect(result).toMatchObject({accepted:1,hostStarted:false,modelCalled:false});
    expect(result.rejected).toEqual(['missing-config','overridden-config','extra-env','uncontrolled-tool']);
    expect((await readFile(join(out,'guard-only.mjs'),'utf8'))).toContain('env.length !== 3');
  }finally{await rm(out,{recursive:true,force:true});}
});
