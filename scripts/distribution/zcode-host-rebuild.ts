/** Offline full Host reconstruction. The upstream build scripts and account tree
 * are never executed or enumerated. esbuild only receives pinned memory inputs. */
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, readlink, realpath, symlink } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { createHash } from 'node:crypto';
import { builtinModules } from 'node:module';
import { spawnSync } from 'node:child_process';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build, version as compilerVersion, type Metafile, type Plugin } from 'esbuild';
import { createZCodeAssetVerifier, zcodeDependencyPathAllowed } from '../../apps/worker/src/zcode-host-assets.js';
import { nativeFileGuard } from '../../apps/worker/src/native-file-guard.js';
import { agentPolicyDependencies } from '../../apps/worker/src/agent-policy-dependencies.js';
import { checkedZCodeBinary, ZCODE_CLI_HASH, ZCODE_PROVIDER_HASH } from '../../apps/worker/src/zcode-binary.js';
import { deploymentFileAllowed, deploymentSchema, fingerprintDeployment, zcodeExecutionSources } from '../../apps/worker/src/zcode-deployment.js';
import { zcodeMigratedLauncher, zcodeProfileReference } from './zcode-host-migration.js';

const sha=(v:Buffer|string|Uint8Array)=>createHash('sha256').update(v).digest('hex');
const assets=createZCodeAssetVerifier(),guard=nativeFileGuard();
const inputManifestSha256='46b4de554551d44e4d71c3eb0000d6f62a7a52b2b8ba9f39d41ea92aa8f5f644';
declare const preparedSourceBrand:unique symbol;
export type ZCodePreparedSourceCapability=Readonly<{readonly [preparedSourceBrand]:true}>;
type PreparedSourceTarget={projectRoot:string;sourceDirectory:string;sourceRoot:string;parent:string;
  rootPin:Stats;parentPin:Stats;sourcePin:Stats;selector:Buffer|null;used:boolean};
const preparedSourceTargets=new WeakMap<object,PreparedSourceTarget>();
const sourceDirectoryPattern=/^\.local\/stable-services\/[A-Za-z0-9][A-Za-z0-9._-]{0,100}\/source$/;
const directoryIdentity=(a:Stats,b:Stats)=>['dev','ino','birthtimeMs','uid','gid','mode'].every(key=>a[key as keyof Stats]===b[key as keyof Stats]);
async function absent(path:string){try{await lstat(path);throw Error('Prepared Host target is already sealed, occupied or published');}catch(error:any){if(error.code!=='ENOENT')throw error;}}
async function selectedSource(projectRoot:string):Promise<Buffer|null>{
  const path=join(projectRoot,'.local/stable-service.json');
  try{await lstat(path);}catch(error:any){if(error.code==='ENOENT')return null;throw error;}
  const bytes=await assets.readAsset(path,1024*1024,true),value=JSON.parse(bytes.toString('utf8'));
  if(!value||typeof value!=='object'||Array.isArray(value)||typeof value.sourceDirectory!=='string')throw Error('Current daily selection cannot be verified');
  return bytes;
}
async function assertPreparedSourceTarget(target:PreparedSourceTarget){
  for(const [path,pin] of [[target.projectRoot,target.rootPin],[target.parent,target.parentPin],[target.sourceRoot,target.sourcePin]] as const){
    await canonicalDirectory(path,path!==target.projectRoot);
    if(!directoryIdentity(pin,await lstat(path)))throw Error('Prepared Host source directory identity changed');
  }
  const selected=await selectedSource(target.projectRoot);
  if((selected===null)!==(target.selector===null)||selected&&target.selector&&!selected.equals(target.selector))throw Error('Daily selection changed during unpublished Host construction');
  if(selected&&JSON.parse(selected.toString('utf8')).sourceDirectory===target.sourceDirectory)throw Error('Host cannot be built into an already selected source');
  // The preparer publishes this single exclusive pointer only after the Host
  // has completed. A concurrent pointer, even to another source, stops us.
  for(const path of [join(target.projectRoot,'.local/classic-upgrade-candidate.json'),
    join(target.parent,'classic-candidate-preparation.json'),join(target.parent,'prepared.json'),join(target.sourceRoot,'prepared.json')])await absent(path);
}
/** The reviewed preparer delegates the two exclusive mkdir operations here,
 * then copies the complete source/dependencies before using this live brand.
 * An existing directory, JSON receipt, copied object or CLI path cannot mint it. */
export async function createZCodePreparedSourceTarget(options:{projectRoot:string;sourceDirectory:string}){
  guard.assertHost();
  if(process.platform!=='darwin'||process.arch!=='arm64'||process.getuid?.()!==process.geteuid?.()||
    !sourceDirectoryPattern.test(options.sourceDirectory))throw Error('Prepared Host creation requires an exact new Mac arm64 classic source');
  await canonicalDirectory(options.projectRoot);
  const sourceRoot=join(options.projectRoot,options.sourceDirectory),parent=dirname(sourceRoot);
  await canonicalDirectory(dirname(parent),true);await absent(parent);
  const selector=await selectedSource(options.projectRoot);
  if(selector&&JSON.parse(selector.toString('utf8')).sourceDirectory===options.sourceDirectory)throw Error('Host cannot use an existing daily selection');
  await absent(join(options.projectRoot,'.local/classic-upgrade-candidate.json'));
  const rootPin=await lstat(options.projectRoot);
  await mkdir(parent,{mode:0o700});await mkdir(sourceRoot,{mode:0o700});
  const target:PreparedSourceTarget={...options,sourceRoot,parent,rootPin,parentPin:await lstat(parent),sourcePin:await lstat(sourceRoot),selector,used:false};
  await assertPreparedSourceTarget(target);
  const capability=Object.freeze({kind:'zcode-unpublished-source-capability'}) as unknown as ZCodePreparedSourceCapability;
  preparedSourceTargets.set(capability,target);return Object.freeze({sourceRoot,capability});
}
/** Pure layout, never an execution or directory-creation permission. */
export function zcodePreparedHostLayout(platformRoot:string,originalInputDigest:string,policyHash:string){
  if(!isAbsolute(platformRoot)||resolve(platformRoot)!==platformRoot||!/^([a-f0-9]{64})$/.test(originalInputDigest)||!/^([a-f0-9]{64})$/.test(policyHash))throw Error('Prepared Host layout inputs are not exact');
  const hostName=`zcode-host-stable-${sha(JSON.stringify({platformRoot,originalInputDigest,policyHash})).slice(0,24)}-recovery`;
  return {candidate:platformRoot,hostName,host:join(platformRoot,'.local',hostName)};
}
const servicePath='packages/services/src/zcode-agent/zcodeAgentService.ts';
const serviceBefore='6857dd644100a55940c9b28dfba537cba4abc7d0cb2abc5714a0ca753d9a06ec';
const serviceAfter='3a2a8e45994d9df8fb61e6800896a55a3f993509a4c0eade2cfc25933b42c9e0';
const patchedFiles:Record<string,string>={
  'packages/server/src/entry-http.ts':'35db0c11f4a62b068df0aa9a97e9a140a269c4131771c65bc53f2bb191723219',
  'packages/services/src/node.ts':'159042a03c029f1c5af76f91a51bf60eea3ac79852454cea2b11d658e8e5a3b6',
  'packages/shared/src/zcode-protocol/index.ts':'ca5ba903bec4bca20377230f8fb4beb9883010dd3e7a2557e0b45882e5378c94',
  [servicePath]:serviceAfter,
  'packages/services/src/zcode-agent/zcodeAgentProcessManager.ts':'92c31bf1ab0df22f3fd7bf94a7557f4af95adde6f08ea963f4c3da94abbb7808',
  'packages/services/src/zcode-agent/zcodeTaskIndexSyncer.ts':'01522f77875655b691d44b2b24daefd203fe7a7697d7ffd0f61bdc9e82aa9611',
};
export const zcodeHostGuardInputs=[
  'apps/worker/src/native-file-guard.ts','apps/worker/src/tool-bridge.ts',
  'apps/worker/src/windows-powershell.ts','apps/worker/src/windows-tool-pipe.ts',
  'packages/local-files/src/windows-powershell.mjs','packages/local-files/src/windows-private-storage.mjs',
  'apps/worker/src/zcode-host-errors.ts','apps/worker/src/zcode-host-guard.ts',
  'apps/worker/src/zcode-policy.ts','apps/worker/src/zcode-runtime-home.ts',
  'apps/worker/src/zcode-startup-guard.ts','apps/worker/src/zcode-tool-session.ts',
  'scripts/zcode-host-transport-entry.ts',
] as const;
export const zcodeHostHttpExternals=['axios','combined-stream','follow-redirects','form-data','node-forge','node-pty',
  'proxy-from-env','ssh2','undici','yaml','yauzl','yazl'] as const;
type Pin={path:string;bytes:number;sha256:string};
type Manifest={format:string;upstreamRevision:string;files:Pin[];platformDependencies:Pin[];compilerFiles:Pin[];
  runtimeDependencyInventorySha256:string;workspacePackages:string[];httpExternals:string[]};
export type ZCodeMemoryInput={bytes:Buffer;rawSha256:string;source:'sdk'|'runtime'|'platform'};
const safeRelative=(s:string)=>!!s&&!s.includes('\\')&&!s.startsWith('/')&&!/[\x00-\x1f\x7f]/.test(s)&&
  !s.split('/').some(p=>!p||p==='.'||p==='..'||p.startsWith('.'));
export function zcodeHostPublicInputAllowed(zone:'sdk'|'runtime'|'platform',path:string,registeredRuntime:ReadonlySet<string>) {
  return safeRelative(path)||zone==='runtime'&&registeredRuntime.has(path)&&zcodeDependencyPathAllowed(path)&&!/[\x00-\x1f\x7f]/.test(path);
}

/** The only reviewed SDK edit. It reproduces the already pinned v4 file. */
export function transformZCodeHostService(bytes:Buffer) {
  if(sha(bytes)!==serviceBefore)throw Error('Host SDK service is not the reviewed raw input');
  const before=bytes.toString('utf8');
  const from='import { join } from "node:path";',arg='join(platformRoot, "node_modules/tsx/dist/loader.mjs"),';
  if(before.split(from).length!==2||before.split(arg).length!==2)throw Error('Host v4 edit does not have unique anchors');
  const after=Buffer.from(before.replace(from,from+'\nimport { pathToFileURL } from "node:url";')
    .replace(arg,'pathToFileURL(join(platformRoot, "node_modules/tsx/dist/loader.mjs")).href,'));
  if(sha(after)!==serviceAfter)throw Error('Host v4 edit did not reproduce the exact reviewed bytes');
  return after;
}
/** Only this platform file receives an import.meta anchor. All checks remain
 * byte-for-byte the same; SDK asset-relative URLs must not be globally defined. */
export function anchorZCodeToolSession(bytes:Buffer,platformRoot:string) {
  if(!isAbsolute(platformRoot)||resolve(platformRoot)!==platformRoot)throw Error('Host guard anchor must be absolute');
  const text=bytes.toString('utf8');
  if(text.split('import.meta.url').length!==4)throw Error('Host guard import.meta shape changed; review required');
  return Buffer.from(text.replaceAll('import.meta.url',JSON.stringify(pathToFileURL(join(platformRoot,'apps/worker/src/zcode-tool-session.ts')).href)));
}
function packageName(specifier:string) {return specifier.startsWith('@')?specifier.split('/').slice(0,2).join('/'):specifier.split('/')[0];}
function pickExport(value:any,conditions:Set<string>):string|undefined {
  if(typeof value==='string')return value;
  if(!value||typeof value!=='object'||Array.isArray(value))return;
  for(const [key,child] of Object.entries(value))if(key==='default'||conditions.has(key)) {
    const result=pickExport(child,conditions);if(result)return result;
  }
}
/** Closed namespace resolver: unknown files fail before esbuild can perform
 * default filesystem/ancestor/config resolution. It never calls build.resolve. */
export function zcodeHostMemoryPlugin(inputs:ReadonlyMap<string,ZCodeMemoryInput>,options:{http:boolean}) {
  const builtin=new Set(builtinModules.flatMap(n=>[n,`node:${n}`])),seen=new Set<string>(),external=new Set<string>();
  const packageJson=(path:string)=>{const input=inputs.get(path+'/package.json');return input?JSON.parse(input.bytes.toString('utf8')):undefined;};
  function file(path:string):string|undefined {
    path=posix.normalize(path);
    if(path.startsWith('../')||path.includes('/../')||path.startsWith('/'))return;
    const candidates=[path,...(path.endsWith('.js')?[path.slice(0,-3)+'.ts',path.slice(0,-3)+'.tsx']:[]),
      ...(!['.ts','.tsx','.js','.mjs','.cjs','.json'].includes(posix.extname(path))?['.ts','.tsx','.js','.mjs','.cjs','.json'].map(ext=>path+ext):[])];
    for(const p of candidates)if(inputs.has(p))return p;
    return;
  }
  function exported(root:string,suffix:string,kind:string) {
    const pkg=packageJson(root);if(!pkg)throw Error(`Unlisted Host package: ${root}`);
    const conditions=new Set(['node',kind==='require-call'?'require':'import']);
    let target:string|undefined;
    if(pkg.exports!==undefined) {
      const sub=suffix?'.'+suffix:'.',exp=pkg.exports;
      if(typeof exp==='string'||!Object.keys(exp).some(key=>key.startsWith('.'))) {
        if(sub==='.')target=pickExport(exp,conditions);
      }else if(Object.hasOwn(exp,sub))target=pickExport(exp[sub],conditions);
      else for(const key of Object.keys(exp).filter(k=>k.includes('*')).sort((a,b)=>b.length-a.length)) {
        const [left,right]=key.split('*');
        if(sub.startsWith(left)&&sub.endsWith(right)&&sub.length>=left.length+right.length) {
          const value=pickExport(exp[key],conditions);if(value)target=value.replaceAll('*',sub.slice(left.length,sub.length-right.length));break;
        }
      }
      if(!target)throw Error(`Host package export not allowed: ${root}${suffix}`);
    }else target=suffix?'.'+suffix:pkg.module&&kind!=='require-call'?pkg.module:pkg.main??'index.js';
    if(typeof target!=='string'||target.startsWith('/')||target.split('/').includes('..'))throw Error('Host package target escapes pinned package');
    const path=file(posix.join(root,target));
    if(path)return path;
    const index=file(posix.join(root,target,'index'));if(index)return index;
    throw Error(`Unlisted Host export target: ${root}/${target}`);
  }
  function resolveInput(specifier:string,importer:string,kind:string):{path:string;external?:true} {
    if(builtin.has(specifier)){external.add(specifier);return {path:specifier,external:true};}
    if(!specifier||specifier.startsWith('/')||specifier.includes('\\')||/[\x00-\x1f\x7f]/.test(specifier)||specifier.includes(':'))
      throw Error('Unbound Host import rejected');
    const name=packageName(specifier);
    if(options.http&&(zcodeHostHttpExternals as readonly string[]).includes(name)) {
      if(specifier!==name)throw Error('Host external subpath is not reviewed');
      // Prove the runtime package is in the separately fixed inventory as well.
      if(!packageJson(`runtime/node_modules/${name}`))throw Error('Host external runtime package is missing');
      external.add(specifier);return {path:specifier,external:true};
    }
    if(specifier==='@relay/zcode-official-client')return {path:'sdk/packages/client/src/websocket.ts'};
    if(specifier==='ws'&&importer==='platform/scripts/zcode-host-transport-entry.ts')
      return {path:exported('runtime/node_modules/ws','',kind)};
    if(specifier.startsWith('.')) {
      // Exactly the three reviewed upstream patch imports can cross to current platform code.
      if(importer.startsWith('sdk/packages/services/src/')&&specifier.startsWith('../../../../../../apps/worker/src/')) {
        const fixed=specifier.slice('../../../../../../'.length);
        if(!['apps/worker/src/zcode-tool-session.js','apps/worker/src/zcode-host-guard.js','apps/worker/src/zcode-runtime-home.js'].includes(fixed))
          throw Error('Host SDK tried an unreviewed platform import');
        const target=file('platform/'+fixed);if(target)return {path:target};
      }
      const target=file(posix.join(posix.dirname(importer),specifier));
      if(target&&target.split('/')[0]===importer.split('/')[0])return {path:target};
      throw Error(`Unlisted Host relative input: ${importer} -> ${specifier}`);
    }
    if(specifier.startsWith('#')) {
      let root=posix.dirname(importer);
      while(root!=='.') {
        const pkg=packageJson(root);
        if(pkg) {
          const mapping=pkg.imports;
          if(!mapping||typeof mapping!=='object')break;
          for(const [key,value] of Object.entries(mapping)) {
            const [prefix,suffix]=key.split('*');
            if(key===specifier||suffix!==undefined&&specifier.startsWith(prefix)&&specifier.endsWith(suffix)) {
              const picked=pickExport(value,new Set(['node','import']));
              if(picked?.startsWith('./')&&!picked.split('/').includes('..')) {
                const target=file(posix.join(root,picked.replace('*',specifier.slice(prefix.length,specifier.length-suffix.length))));
                if(target)return {path:target};
              }
            }
          }
          break;
        }
        root=posix.dirname(root);
      }
      throw Error('Unlisted Host package import mapping');
    }
    if(specifier.startsWith('@zcode/')) {
      const root='sdk/packages/'+name.slice('@zcode/'.length);
      return {path:exported(root,specifier.slice(name.length),kind)};
    }
    if(!/^(?:@[A-Za-z0-9_.-]+\/)?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_./-]+)?$/.test(specifier))throw Error('Unbound Host package import');
    let root=posix.dirname(importer);const zone=importer.split('/')[0];
    for(;;) {
      if(!root.endsWith('/node_modules')&&packageJson(root+'/node_modules/'+name))
        return {path:exported(root+'/node_modules/'+name,specifier.slice(name.length),kind)};
      if(root===zone||root==='.')break;
      root=posix.dirname(root);
    }
    throw Error(`Unlisted Host dependency: ${importer} -> ${specifier}`);
  }
  const plugin:Plugin={name:'tongzhou-pinned-memory-host',setup(api) {
    api.onResolve({filter:/.*/},args=>{
      try {
        if(args.kind==='entry-point') {
          if(!inputs.has(args.path))throw Error('Unlisted Host entry');
          return {path:args.path,namespace:'tongzhou-host'};
        }
        const result=resolveInput(args.path,args.importer,args.kind);
        if(!result.external&&!inputs.has(result.path))throw Error('Unlisted Host target');
        return {...result,...(!result.external?{namespace:'tongzhou-host'}:{})};
      }catch(error:any){return {errors:[{text:error.message}]};}
    });
    api.onLoad({filter:/.*/,namespace:'tongzhou-host'},args=>{
      const input=inputs.get(args.path);if(!input)return {errors:[{text:'Unlisted Host load'}]};
      seen.add(args.path);
      const ext=posix.extname(args.path),loader=ext==='.json'?'json':ext==='.ts'?'ts':ext==='.tsx'?'tsx':'js';
      return {contents:input.bytes,loader};
    });
  }};
  return {plugin,seen,external,resolveInput};
}
async function writeNew(path:string,bytes:Buffer|Uint8Array) {
  await mkdir(dirname(path),{recursive:true,mode:0o700});
  const fd=await open(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
  try{await fd.writeFile(bytes);await fd.sync();}finally{await fd.close();}
}
async function canonicalDirectory(path:string,privatePath=false) {
  if(!isAbsolute(path)||resolve(path)!==path||await realpath(path)!==path)throw Error('Host build path is not canonical');
  const st=await lstat(path);if(!st.isDirectory()||st.isSymbolicLink())throw Error('Host build root is not a directory');
  await guard.permissions(path,privatePath);
}
export async function compileZCodeHostMemory(inputs:ReadonlyMap<string,ZCodeMemoryInput>,options:{entry:string;outdir:string;http:boolean;provider?:string}) {
  if(compilerVersion!=='0.28.2'||process.env.ESBUILD_BINARY_PATH)throw Error('Host compiler differs from fixed release');
  const memory=zcodeHostMemoryPlugin(inputs,{http:options.http});
  const result=await build({absWorkingDir:dirname(options.outdir),entryPoints:[options.entry],outdir:options.outdir,
    entryNames:options.http?'entry-http':'relay-host-client',chunkNames:'chunk-[hash]',assetNames:'asset-[hash]',
    bundle:true,platform:'node',target:'node22',format:'esm',splitting:options.http,write:false,metafile:true,
    tsconfigRaw:{compilerOptions:{target:'ES2022',module:'ESNext',esModuleInterop:true,verbatimModuleSyntax:true}},
    plugins:[memory.plugin],logLevel:'silent',
    define:{__ZCODE_VERSION__:JSON.stringify('3.14.3'),__ZCODE_ENV__:JSON.stringify('production'),
      __ZCODE_BUILTIN_PROVIDER_CONFIG_JSON__:JSON.stringify(options.provider??''),
      // Fixed upstream-supported fallback, not an unresolved external require.
      'process.env.WS_NO_BUFFER_UTIL':'"1"','process.env.WS_NO_UTF_8_VALIDATE':'"1"'},
    banner:{js:'import { createRequire as relayCreateRequire } from "node:module"; const require = relayCreateRequire(import.meta.url);'}});
  if(!result.metafile||!result.outputFiles?.length)throw Error('Host compiler did not produce a complete result');
  for(const name of Object.keys(result.metafile.inputs))if(!name.startsWith('tongzhou-host:')||!inputs.has(name.slice('tongzhou-host:'.length)))
    throw Error('Host compiler read outside the fixed memory namespace');
  for(const output of Object.values(result.metafile.outputs))for(const imp of output.imports)if(imp.external&&!memory.external.has(imp.path))
    throw Error('Host compiler produced an unreviewed external');
  return {...result,metafile:result.metafile,outputFiles:result.outputFiles,seen:[...memory.seen].sort(),external:[...memory.external].sort()};
}
const emittedBytes=(metafile:Metafile,input:string)=>Object.values(metafile.outputs).reduce((n,o)=>n+(o.inputs['tongzhou-host:'+input]?.bytesInOutput??0),0);

/** An explicit prepared-copy continuation accepts only the exact original
 * intent and exact public files. Any output, runtime state or extra file stops. */
export async function verifyZCodePreparedCopy(root:string,expected:ReadonlyMap<string,Buffer>,links:ReadonlyMap<string,string>) {
  await canonicalDirectory(root,true);
  const directories=new Set<string>(['']);
  for(const path of [...expected.keys(),...links.keys()])for(let p=dirname(path);p!=='.';p=dirname(p))directories.add(p);
  const observed=new Set<string>();
  async function visit(relativePath:string) {
    for(const name of await readdir(join(root,relativePath))) {
      const path=join(relativePath,name),full=join(root,path),st=await lstat(full);
      if(st.isDirectory()&&!st.isSymbolicLink()) {
        if(!directories.has(path))throw Error('Prepared Host has an unexpected directory; continuation refused');
        await guard.permissions(full,true);await visit(path);
      }else if(links.has(path)) {
        if(!st.isSymbolicLink()||await readlink(full)!==links.get(path)||!resolve(dirname(full),links.get(path)!).startsWith(root+sep))
          throw Error('Prepared Host dependency link changed');
        observed.add(path);
      }else {
        const bytes=expected.get(path);
        if(!bytes||await realpath(full)!==full||sha(await assets.readAsset(full,20*1024*1024))!==sha(bytes))
          throw Error('Prepared Host public copy changed or contains an output; continuation refused');
        observed.add(path);
      }
    }
  }
  await visit('');
  if(observed.size!==expected.size+links.size)throw Error('Prepared Host public copy is incomplete');
}
type FailedBuildStage={name:'compile'|'compile-resume';intent:Buffer;result:Buffer};
/** A missing result is unknown, never a copy-only restart permission. The
 * actual compiler recipe and complete input snapshot must still be identical. */
export function validateZCodeFailedBuildStage(records:readonly FailedBuildStage[],expected:{originalInputDigest:string;recipeSha256:string},
  absent:(pid:number)=>boolean=pid=>{try{process.kill(pid,0);return false;}catch(e:any){if(e.code==='ESRCH')return true;throw e;}}) {
  if(records.length!==1)throw Error('Exactly one paired failed compiler stage is required; no unknown continuation');
  const record=records[0],before=JSON.parse(record.intent.toString('utf8')),after=JSON.parse(record.result.toString('utf8'));
  const keys=(value:any,names:string[])=>value&&typeof value==='object'&&!Array.isArray(value)&&
    JSON.stringify(Object.keys(value).sort())===JSON.stringify(names.sort());
  if(!['compile','compile-resume'].includes(record.name)||
      !keys(before,['format','status','pid','originalInputDigest','recipeSha256','preparedCopyVerified','network','hostStarted','modelCalled'])||
      !keys(after,['format','status','stage','pid','originalInputDigest','recipeSha256','network','hostStarted','modelCalled'])||
      before.format!==1||before.status!=='compiling'||before.preparedCopyVerified!==true||after.format!==1||after.status!=='failed'||
      !['compile-http','compile-transport','write-outputs','verify-output-and-policy'].includes(after.stage)||
      before.pid!==after.pid||!Number.isSafeInteger(after.pid)||after.pid<1||after.pid>2147483647||
      [before,after].some(v=>v.originalInputDigest!==expected.originalInputDigest||v.recipeSha256!==expected.recipeSha256||
        v.network!==false||v.hostStarted!==false||v.modelCalled!==false))throw Error('Compiler failure, recipe or input identity is not exact');
  if(!absent(after.pid))throw Error('Previous compiler process is still present; do not resume');
  return {nextStage:record.name==='compile'?'compile-resume':'compile-resume-2',previousPid:after.pid};
}
export async function readZCodeFailedBuildStages(root:string) {
  await canonicalDirectory(root,true);
  const records:FailedBuildStage[]=[];
  for(const name of ['compile','compile-resume'] as const) {
    const presence=await Promise.all(['intent','result'].map(async part=>{
      try{await lstat(join(root,`${name}.${part}.safe.json`));return true;}catch(e:any){if(e.code==='ENOENT')return false;throw e;}
    }));
    if(presence.some(Boolean)&&!presence.every(Boolean))throw Error('Unpaired compiler stage is unknown; continuation refused');
    if(presence.every(Boolean))records.push({name,intent:await assets.readAsset(join(root,`${name}.intent.safe.json`),8192,true),
      result:await assets.readAsset(join(root,`${name}.result.safe.json`),8192,true)});
  }
  return records;
}

/** Load only the pure guard entry, never entry-http or the transport. No bridge
 * is created: synthetic descriptors exercise both acceptance and rejection. */
export async function verifyZCodeRebuiltGuard(inputs:ReadonlyMap<string,ZCodeMemoryInput>,options:{platformRoot:string;outputRoot:string}) {
  const compiled=await compileZCodeHostMemory(inputs,{entry:'platform/apps/worker/src/zcode-tool-session.ts',outdir:options.outputRoot,http:false});
  if(compiled.outputFiles.length!==1)throw Error('Host guard probe output shape changed');
  const path=join(options.outputRoot,'guard-only.mjs');
  await writeNew(path,compiled.outputFiles[0].contents);
  const module=await import(pathToFileURL(path).href);
  if(typeof module.assertZCodeSessionRestrictions!=='function')throw Error('Host guard probe entry is missing');
  const policyInputs=inputs.get('platform/apps/worker/src/zcode-policy.ts')!.bytes.toString('utf8');
  // Import the existing pure policy from the same bundle instead of reconstructing
  // or loosening its other required fields.
  const policyCompile=await compileZCodeHostMemory(inputs,{entry:'platform/apps/worker/src/zcode-policy.ts',outdir:options.outputRoot,http:false});
  if(!policyInputs||policyCompile.outputFiles.length!==1)throw Error('Host policy probe output is missing');
  const policyPath=join(options.outputRoot,'guard-policy-only.mjs');await writeNew(policyPath,policyCompile.outputFiles[0].contents);
  const policy=await import(pathToFileURL(policyPath).href);
  const args=['--import',pathToFileURL(join(options.platformRoot,'node_modules/tsx/dist/loader.mjs')).href,
    join(options.platformRoot,'apps/worker/src/mcp-stdio.ts')];
  // Existing isToolBridgePath accepts a fixed short Darwin /tmp bridge shape.
  const descriptor={...policy.createZCodeSessionRestrictions(),toolAllowlist:['mcp__relay__workbench_tool'],
    mcpServers:[{name:'relay',command:process.execPath,args,env:[{name:'RELAY_BRIDGE_SOCKET',value:'/tmp/relay-mcp-abcdef/bridge.sock'},
      {name:'RELAY_BRIDGE_TOKEN',value:'a'.repeat(64)},{name:'TSX_TSCONFIG_PATH',value:join(options.platformRoot,'tsconfig.json')}]}]};
  module.assertZCodeSessionRestrictions(descriptor,args);
  const rejected:string[]=[];
  for(const [name,change] of [
    ['missing-config',(d:any)=>d.mcpServers[0].env.pop()],
    ['overridden-config',(d:any)=>d.mcpServers[0].env[2].value='/tmp/task/tsconfig.json'],
    ['extra-env',(d:any)=>d.mcpServers[0].env.push({name:'HOME',value:'/tmp'})],
    ['uncontrolled-tool',(d:any)=>d.toolAllowlist.push('shell')],
  ] as const) {
    const value=structuredClone(descriptor);change(value);
    try{module.assertZCodeSessionRestrictions(value,args);}catch{rejected.push(name);continue;}
    throw Error('Rebuilt Host guard accepted an unreviewed descriptor');
  }
  return {accepted:1,rejected,guardSha256:sha(compiled.outputFiles[0].contents),hostStarted:false,modelCalled:false};
}
/** Upstream ws fallback functions only. No WebSocket/server is constructed. */
export async function verifyZCodeWsFallback(inputs:ReadonlyMap<string,ZCodeMemoryInput>,outputRoot:string) {
  const modules:any[]=[];
  for(const name of ['buffer-util','validation']) {
    const result=await compileZCodeHostMemory(inputs,{entry:`sdk/node_modules/ws/lib/${name}.js`,outdir:outputRoot,http:false});
    if(result.outputFiles.length!==1||result.external.some(p=>!builtinModules.includes(p.replace(/^node:/,''))))throw Error('ws fallback probe has an unexpected dependency');
    const path=join(outputRoot,`ws-${name}-only.mjs`);await writeNew(path,result.outputFiles[0].contents);
    modules.push((await import(pathToFileURL(path).href)).default);
  }
  const [bufferUtil,validation]=modules,source=Buffer.from(Array.from({length:128},(_,i)=>i)),mask=Buffer.from([1,2,3,4]),masked=Buffer.alloc(128);
  bufferUtil.mask(source,mask,masked,0,source.length);
  if(masked.some((b,i)=>b!==(source[i]^mask[i%4])))throw Error('ws fallback mask result differs');
  bufferUtil.unmask(masked,mask);
  if(!masked.equals(source))throw Error('ws fallback unmask result differs');
  if(!validation.isValidUTF8(Buffer.from('同舟中文 UTF-8'))||validation.isValidUTF8(Buffer.from([0xc3,0x28]))||
      validation.isValidUTF8(Buffer.from([0xff])))throw Error('ws fallback UTF8 validation differs');
  return {maskRoundtripBytes:128,validUtf8:1,invalidUtf8:2,optionalNativeModulesLoaded:0,websocketStarted:false};
}
export function checkZCodeBuildSyntax(path:string) {
  const result=spawnSync(process.execPath,['--check',path],{env:{PATH:'/usr/bin:/bin',LANG:'C'},stdio:['ignore','pipe','pipe'],
    timeout:10_000,maxBuffer:32*1024,killSignal:'SIGTERM'});
  if(result.error||result.status!==0||result.signal)throw Error('Fixed Node rejected a rebuilt Host output syntax check');
  return {exitCode:0 as const,stdoutBytes:result.stdout?.length??0,stderrBytes:result.stderr?.length??0};
}

type HostBuildOptions={platformRoot:string;publicSdkRoot:string;runtimeHostRoot:string;outputRoot:string;resumePreparedCopy?:true};
/** Standalone diagnostic construction retains its original separate snapshot. */
export async function rebuildZCodeHost(options:HostBuildOptions){return buildZCodeHost(options);}
/** Only the same-process preparer can use its freshly created target. This
 * branch has no JSON/CLI capability, no resume, and never overwrites a source. */
export async function rebuildPreparedZCodeHost(options:{capability:ZCodePreparedSourceCapability;publicSdkRoot:string;runtimeHostRoot:string;outputRoot:string}){
  const target=preparedSourceTargets.get(options.capability);
  if(!target||target.used)throw Error('Unpublished Host source capability is unavailable or already consumed');
  target.used=true;
  await assertPreparedSourceTarget(target);await absent(join(target.sourceRoot,'.local'));
  const output=options.outputRoot,privateRoot=join(target.projectRoot,'.local');
  const siblingReport=output===join(target.parent,'zcode-host-build');
  if(!isAbsolute(output)||resolve(output)!==output||!output.startsWith(privateRoot+sep)||
    !siblingReport&&['stable-services','daily-data','releases','classic-upgrades'].some(name=>output===join(privateRoot,name)||output.startsWith(join(privateRoot,name)+sep)))
    throw Error('Prepared Host reports require an independent private project output directory');
  const result=await buildZCodeHost({platformRoot:target.sourceRoot,publicSdkRoot:options.publicSdkRoot,
    runtimeHostRoot:options.runtimeHostRoot,outputRoot:output},target);
  await assertPreparedSourceTarget(target);return result;
}
async function buildZCodeHost(options:HostBuildOptions,preparedTarget?:PreparedSourceTarget) {
  guard.assertHost();if(process.platform!=='darwin'||process.arch!=='arm64')throw Error('Full Host rebuild is fixed to Mac arm64');
  if(process.versions.node!=='24.16.0')throw Error('Full Host rebuild requires the fixed Node 24.16.0');
  for(const path of [options.platformRoot,options.publicSdkRoot,options.runtimeHostRoot])await canonicalDirectory(path);
  const root=options.platformRoot;
  const privateRoot=join(preparedTarget?.projectRoot??root,'.local');
  if(!isAbsolute(options.outputRoot)||resolve(options.outputRoot)!==options.outputRoot||!options.outputRoot.startsWith(privateRoot+sep))
    throw Error('Host candidate must remain in the platform private directory');
  await canonicalDirectory(dirname(options.outputRoot),true);
  try{await lstat(options.outputRoot);if(!options.resumePreparedCopy)throw Error('Host build candidate already exists; inspect it instead of replaying');}
  catch(e:any){if(e.code!=='ENOENT')throw e;}
  const manifestBytes=await assets.readAsset(join(root,'scripts/distribution/zcode-host-inputs.json'),1024*1024);
  if(sha(manifestBytes)!==inputManifestSha256)throw Error('Host public input manifest differs from reviewed input');
  const manifest=JSON.parse(manifestBytes.toString('utf8')) as Manifest;
  if(manifest.format!=='zcode-host-public-inputs-v1'||JSON.stringify(manifest.httpExternals)!==JSON.stringify(zcodeHostHttpExternals))throw Error('Host input contract changed');
  const dependencyAudit=await assets.verifyZCodeDependencyInventory(options.runtimeHostRoot);
  if(dependencyAudit.inventoryHash!==manifest.runtimeDependencyInventorySha256)throw Error('Host runtime dependency inventory differs');
  await checkedZCodeBinary(options.runtimeHostRoot);
  const policy=await agentPolicyDependencies(root,'zcode');
  const snapshot=new Map<string,{path:string;bytes:Buffer;hash:string}>(),inputs=new Map<string,ZCodeMemoryInput>();
  const registeredRuntime=new Set(dependencyAudit.inventory.files.filter(row=>'hash' in row).map(row=>row.path));
  async function take(zone:'sdk'|'runtime'|'platform',path:string,base:string,pin?:{bytes?:number;sha256:string},max=20*1024*1024) {
    if(!zcodeHostPublicInputAllowed(zone,path,registeredRuntime))throw Error('Host input path is not an explicit public file');
    const full=join(base,path);if(await realpath(full)!==full)throw Error('Host input cannot traverse a link');
    const bytes=await assets.readAsset(full,max),hash=sha(bytes);
    if(pin&&(pin.bytes!==undefined&&pin.bytes!==bytes.length||pin.sha256!==hash))throw Error(`Host pinned input changed: ${zone}/${path}`);
    snapshot.set(full,{path:full,bytes,hash});inputs.set(zone+'/'+path,{bytes,rawSha256:hash,source:zone});
    return bytes;
  }
  for(const row of manifest.files)await take('sdk',row.path,options.publicSdkRoot,row);
  for(const row of manifest.platformDependencies)await take('platform',row.path,root,row);
  for(const row of manifest.compilerFiles)await take('platform',row.path,root,row);
  for(const row of dependencyAudit.inventory.files)if('hash' in row)await take('runtime',row.path,options.runtimeHostRoot,{sha256:row.hash});
  const runtimeInputs=['runtime/zcode.cjs','runtime/zcode-builtin.json','dependency-files.json','LICENSE','NOTICE.md','THIRD-PARTY-NOTICES.md'];
  for(const path of runtimeInputs)await take('runtime',path,options.runtimeHostRoot,
    path==='runtime/zcode.cjs'?{sha256:ZCODE_CLI_HASH}:path==='runtime/zcode-builtin.json'?{sha256:ZCODE_PROVIDER_HASH}:undefined);
  const oldLauncher=await take('runtime','start-host.mjs',options.runtimeHostRoot,undefined,32768);
  const accountProfile=zcodeProfileReference(oldLauncher.toString('utf8')); // Parse only; never stat/read the account tree.
  const platformPaths=new Set([...policy.files.map(([path])=>path),'package.json','package-lock.json',...zcodeExecutionSources,...zcodeHostGuardInputs,
    'apps/worker/src/zcode-managed-runtime.ts','apps/worker/src/zcode-runtime.ts','apps/worker/src/zcode-prepared-session.ts',
    'apps/worker/src/mcp-stdio.ts','apps/worker/src/connectors.ts','packages/contracts/src/index.ts','apps/worker/src/zcode-transport.ts','apps/worker/src/zcode-binary.ts']);
  for(const path of platformPaths)if(!inputs.has('platform/'+path))await take('platform',path,root,undefined,4*1024*1024);
  const originalInputDigest=sha(JSON.stringify([...snapshot].map(([path,v])=>({path:relative(root,path),sha256:v.hash,bytes:v.bytes.length})).sort((a,b)=>a.path.localeCompare(b.path))));
  const {candidate,hostName,host}=preparedTarget?zcodePreparedHostLayout(root,originalInputDigest,policy.policyHash):
    {candidate:join(options.outputRoot,'candidate-platform'),hostName:'zcode-host-c47-rebuilt',host:join(options.outputRoot,'candidate-platform/.local/zcode-host-c47-rebuilt')};
  const copyRoot=preparedTarget?candidate:options.outputRoot,reportPath=(path:string)=>relative(preparedTarget?candidate:options.outputRoot,path);
  const intentBytes=Buffer.from(JSON.stringify({format:1,status:'building',originalInputDigest,
    inputManifestSha256,policyHash:policy.policyHash,originalFiles:snapshot.size,originalLogicalBytes:[...snapshot.values()].reduce((n,v)=>n+v.bytes.length,0),
    network:false,hostStarted:false,modelCalled:false,profileRead:false,profileCopied:false},null,2)+'\n');
  const prepared=new Map<string,Buffer>(preparedTarget?[]:[['intent.safe.json',intentBytes]]),links=new Map<string,string>();
  if(!preparedTarget)for(const path of platformPaths)prepared.set(relative(copyRoot,join(candidate,path)),inputs.get('platform/'+path)!.bytes);
  for(const row of dependencyAudit.inventory.files)if('hash' in row)prepared.set(relative(copyRoot,join(host,row.path)),inputs.get('runtime/'+row.path)!.bytes);
  else links.set(relative(copyRoot,join(host,row.path)),row.link);
  for(const path of runtimeInputs)prepared.set(relative(copyRoot,join(host,path)),inputs.get('runtime/'+path)!.bytes);
  prepared.set(relative(copyRoot,join(host,'packages/server/package.json')),inputs.get('sdk/packages/server/package.json')!.bytes);
  prepared.set(relative(copyRoot,join(host,'start-host.mjs')),Buffer.from(zcodeMigratedLauncher(candidate,accountProfile)));
  let stagePrefix='compile';
  const recipeBytes=await assets.readAsset(join(root,'scripts/distribution/zcode-host-rebuild.ts'),128*1024);
  if(options.resumePreparedCopy) {
    const stages=await readZCodeFailedBuildStages(options.outputRoot);
    const verified=validateZCodeFailedBuildStage(stages,{originalInputDigest,recipeSha256:sha(recipeBytes)});
    stagePrefix=verified.nextStage;
    for(const record of stages) {
      prepared.set(record.name+'.intent.safe.json',record.intent);prepared.set(record.name+'.result.safe.json',record.result);
    }
    await verifyZCodePreparedCopy(options.outputRoot,prepared,links);
  }
  else {
    if(preparedTarget)await assertPreparedSourceTarget(preparedTarget);
    await mkdir(options.outputRoot,{mode:0o700});
    if(preparedTarget){await writeNew(join(options.outputRoot,'intent.safe.json'),intentBytes);await mkdir(join(candidate,'.local'),{mode:0o700});}
    for(const [path,bytes] of prepared)await writeNew(join(copyRoot,path),bytes);
    for(const [path,target] of links){await mkdir(dirname(join(copyRoot,path)),{recursive:true,mode:0o700});await symlink(target,join(copyRoot,path));}
  }
  async function unchanged() {
    if(preparedTarget)await assertPreparedSourceTarget(preparedTarget);
    for(const [path,row] of snapshot)if(sha(await assets.readAsset(path,20*1024*1024))!==row.hash)throw Error('Original Host build input changed; candidate remains unregistered');
    await assets.verifyZCodeDependencyInventory(options.runtimeHostRoot);
    if((await agentPolicyDependencies(root,'zcode')).policyHash!==policy.policyHash)throw Error('Platform execution policy changed during build');
  }
  await unchanged();
  await writeNew(join(options.outputRoot,stagePrefix+'.intent.safe.json'),Buffer.from(JSON.stringify({format:1,status:'compiling',pid:process.pid,
    originalInputDigest,recipeSha256:sha(recipeBytes),preparedCopyVerified:true,network:false,hostStarted:false,modelCalled:false},null,2)+'\n'));
  let stage='compile-http';
  try {
  inputs.set('sdk/'+servicePath,{...inputs.get('sdk/'+servicePath)!,bytes:transformZCodeHostService(inputs.get('sdk/'+servicePath)!.bytes)});
  for(const [path,expected] of Object.entries(patchedFiles))if(sha(inputs.get('sdk/'+path)!.bytes)!==expected)throw Error('Host v4 patch closure changed');
  const tool='platform/apps/worker/src/zcode-tool-session.ts';
  inputs.set(tool,{...inputs.get(tool)!,bytes:anchorZCodeToolSession(inputs.get(tool)!.bytes,candidate)});
  if(preparedTarget)await assertPreparedSourceTarget(preparedTarget);
  const http=await compileZCodeHostMemory(inputs,{entry:'sdk/packages/server/src/entry-http.ts',outdir:join(host,'packages/server/dist'),http:true,
    provider:inputs.get('runtime/runtime/zcode-builtin.json')!.bytes.toString('utf8')});
  if(emittedBytes(http.metafile,tool)===0||emittedBytes(http.metafile,'platform/apps/worker/src/zcode-host-guard.ts')===0||
      emittedBytes(http.metafile,'sdk/'+servicePath)===0)throw Error('New Host did not emit the current guarded execution boundary');
  stage='compile-transport';
  if(preparedTarget)await assertPreparedSourceTarget(preparedTarget);
  const transport=await compileZCodeHostMemory(inputs,{entry:'platform/scripts/zcode-host-transport-entry.ts',outdir:host,http:false});
  if(transport.outputFiles.length!==1)throw Error('Host transport output shape changed');
  const outputs=[...http.outputFiles,...transport.outputFiles.map(f=>({...f,path:join(host,'relay-host-client.mjs')}))];
  stage='write-outputs';
  for(const f of outputs) {
    if(preparedTarget)await assertPreparedSourceTarget(preparedTarget);
    const rel=relative(host,f.path);
    if(rel.startsWith('..')||isAbsolute(rel)||!(/^(?:packages\/server\/dist\/[A-Za-z0-9_-]+\.js|relay-host-client\.mjs)$/.test(rel.split(sep).join('/'))))throw Error('Host compiler output path is not allowed');
    await writeNew(f.path,f.contents);
  }
  if(preparedTarget)await assertPreparedSourceTarget(preparedTarget);
  const guardProbe=await verifyZCodeRebuiltGuard(inputs,{platformRoot:candidate,outputRoot:options.outputRoot});
  const wsProbe=await verifyZCodeWsFallback(inputs,options.outputRoot);
  const syntax=[];
  for(const path of [...outputs.map(f=>f.path),join(host,'start-host.mjs'),
    ...['guard-only.mjs','guard-policy-only.mjs','ws-buffer-util-only.mjs','ws-validation-only.mjs'].map(n=>join(options.outputRoot,n))]) {
    if(preparedTarget)await assertPreparedSourceTarget(preparedTarget);
    const before=await assets.readAsset(path,16*1024*1024),expected=outputs.find(f=>f.path===path)?.contents??prepared.get(relative(copyRoot,path));
    if(expected&&sha(expected)!==sha(before))throw Error('Rebuilt output changed before syntax checking');
    const checked=checkZCodeBuildSyntax(path);
    if(sha(await assets.readAsset(path,16*1024*1024))!==sha(before))throw Error('Rebuilt output changed during syntax checking');
    syntax.push({path:reportPath(path),sha256:sha(before),...checked});
  }
  stage='verify-output-and-policy';
  await assets.verifyZCodeDependencyInventory(host);await checkedZCodeBinary(host);await unchanged();
  if(sha(await assets.readAsset(join(root,'scripts/distribution/zcode-host-rebuild.ts'),128*1024))!==sha(recipeBytes))throw Error('Host compiler recipe changed during construction');
  const modificationNotice=Buffer.from(`同舟受控 Host 候选构建\n\n上游 ZCode revision: ${manifest.upstreamRevision}\n原 LICENSE、NOTICE.md 与 THIRD-PARTY-NOTICES.md 保持原文。\n本候选仅在内存重放已审阅 v4 两处 loader URL 修改；使用当前同舟工具/权限守卫。\n仅 zcode-tool-session.ts 的 import.meta.url 绑定到本候选平台准确源码 URL，固定 TSX_TSCONFIG_PATH，未放宽工具或环境检查。\nws 固定启用其官方纯 JS / Node UTF-8 回退，不加载可选 bufferutil / utf-8-validate 原生包。\n构建未启动 Host、Agent 或模型；尚未登记日常执行能力。\n`);
  await writeNew(join(host,'TONGZHOU-MODIFICATIONS.md'),modificationNotice);
  if((await agentPolicyDependencies(candidate,'zcode')).policyHash!==policy.policyHash)throw Error('Candidate source policy differs from frozen input');
  const sourceFiles=[...new Set([...zcodeExecutionSources,...zcodeHostGuardInputs,'apps/worker/src/zcode-managed-runtime.ts','apps/worker/src/zcode-runtime.ts',
    'apps/worker/src/zcode-prepared-session.ts','apps/worker/src/mcp-stdio.ts','apps/worker/src/connectors.ts','packages/contracts/src/index.ts',
    'apps/worker/src/zcode-transport.ts','apps/worker/src/zcode-binary.ts'])];
  const files=[...sourceFiles,...outputs.map(f=>`.local/${hostName}/${relative(host,f.path).split(sep).join('/')}`),
    ...['start-host.mjs','dependency-files.json','runtime/zcode.cjs','runtime/zcode-builtin.json'].map(p=>`.local/${hostName}/${p}`)];
  if(files.some(path=>!deploymentFileAllowed(path,hostName)))throw Error('Candidate manifest has an unaccepted current-checker path');
  const provisional=deploymentSchema.parse({version:2,policyContract:policy.contract,policyHash:policy.policyHash,hostDirectory:hostName,
    files:files.map(path=>({path,hash:'0'.repeat(64)}))});
  const checked=await fingerprintDeployment(candidate,provisional);
  const registration={...provisional,files:checked.entries};
  if(!(await fingerprintDeployment(candidate,registration)).matches)throw Error('Current checker rejected the rebuilt Host manifest');
  if(preparedTarget)await assertPreparedSourceTarget(preparedTarget);
  await writeNew(join(options.outputRoot,'candidate-deployment.json'),Buffer.from(JSON.stringify(registration,null,2)+'\n'));
  const used=[...new Set([...http.seen,...transport.seen])].sort().map(path=>({path,rawSha256:inputs.get(path)!.rawSha256,
    buildSha256:sha(inputs.get(path)!.bytes),bytes:inputs.get(path)!.bytes.length}));
  await writeNew(join(options.outputRoot,'metafile-http.json'),Buffer.from(JSON.stringify(http.metafile,null,2)+'\n'));
  await writeNew(join(options.outputRoot,'metafile-transport.json'),Buffer.from(JSON.stringify(transport.metafile,null,2)+'\n'));
  await writeNew(join(options.outputRoot,'build-inputs.safe.json'),Buffer.from(JSON.stringify({inputManifestSha256,originalInputDigest,
    policyHash:policy.policyHash,files:used,compilerFiles:manifest.compilerFiles},null,2)+'\n'));
  const report={format:1,status:'built-not-executed',candidatePlatform:candidate,hostRoot:host,hostDirectory:hostName,
    manifestPath:join(options.outputRoot,'candidate-deployment.json'),buildMode:preparedTarget?'prepared-source':'standalone',originalInputDigest,
    policyHash:policy.policyHash,deploymentFingerprint:checked.fingerprint,sourceFiles:platformPaths.size,
    loadedInputs:used.length,httpFiles:http.outputFiles.length,httpBytes:http.outputFiles.reduce((n,f)=>n+f.contents.length,0),
    transportBytes:transport.outputFiles[0].contents.length,dependencyFiles:dependencyAudit.fileCount,dependencyBytes:dependencyAudit.totalBytes,
    guardProbe,wsProbe,syntax,
    upstream:{revision:manifest.upstreamRevision,patch:'zcode-host-patch-v4',
      licenses:['LICENSE','NOTICE.md','THIRD-PARTY-NOTICES.md'].map(path=>({path:reportPath(join(host,path)),
        sha256:sha(inputs.get('runtime/'+path)!.bytes),bytes:inputs.get('runtime/'+path)!.bytes.length})),
      modifications:{path:reportPath(join(host,'TONGZHOU-MODIFICATIONS.md')),sha256:sha(modificationNotice),bytes:modificationNotice.length}},
    outputs:outputs.map(f=>({path:reportPath(f.path),bytes:f.contents.length,sha256:sha(f.contents)})),
    originalInputsUnchanged:true,network:false,hostStarted:false,modelCalled:false,profileRead:false,profileCopied:false,
    executable:false,registeredToDaily:false};
  await writeNew(join(options.outputRoot,'result.safe.json'),Buffer.from(JSON.stringify(report,null,2)+'\n'));
  await writeNew(join(options.outputRoot,stagePrefix+'.result.safe.json'),Buffer.from(JSON.stringify({format:1,status:'complete-not-executed',pid:process.pid,
    originalInputDigest,recipeSha256:sha(recipeBytes),network:false,hostStarted:false,modelCalled:false},null,2)+'\n'));
  return report;
  }catch(error) {
    await writeNew(join(options.outputRoot,stagePrefix+'.result.safe.json'),Buffer.from(JSON.stringify({format:1,status:'failed',stage,pid:process.pid,
      originalInputDigest,recipeSha256:sha(recipeBytes),network:false,hostStarted:false,modelCalled:false},null,2)+'\n'));
    throw error;
  }
}
