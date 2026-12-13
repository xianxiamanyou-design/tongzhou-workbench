/** Rebuild in a new Host using pinned public SDK inputs, never its account tree. */
import { constants } from 'node:fs';
import { mkdir, open, realpath, lstat, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { createRequire } from 'node:module';
import { build, version as compilerVersion } from 'esbuild';
import { createZCodeAssetVerifier } from '../../apps/worker/src/zcode-host-assets.js';
import { nativeFileGuard } from '../../apps/worker/src/native-file-guard.js';
import { agentPolicySource } from '../../apps/worker/src/agent-policy-dependencies.js';

const assets=createZCodeAssetVerifier(),guard=nativeFileGuard();
const hash=(bytes:string|Buffer|Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
const inputsPinHash='13311e6789a388da64b17500a88fd522dae810b13cdc801a8ca189738ef0b4a3';
const oldEntry='ec1769c551d5ff143b70f158125c2c48d25e66625b2388deb1b4fd48072fe31f';
const newEntry='5452a85946147309db1774b160fa77fa3b59ebdfcf3377eccd3e1f2e255aa397';
const newErrors='2d7a2fdab409d7948cd008a24ebb46af14cf0f73cec89bb21e7fe4f65063a32f';
export function reviewedZCodeTransportDelta(before:string,after:string,errors:string) {
  return hash(agentPolicySource('scripts/zcode-host-transport-entry.ts',before).text)===oldEntry&&
    hash(agentPolicySource('scripts/zcode-host-transport-entry.ts',after).text)===newEntry&&
    hash(agentPolicySource('apps/worker/src/zcode-host-errors.ts',errors).text)===newErrors;
}
type Input={path:string;bytes:number;sha256:string};
async function writeNew(path:string,bytes:Buffer) {
  await mkdir(dirname(path),{recursive:true,mode:0o700});
  let fd;
  try{fd=await open(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);}
  catch(error:any){
    if(error.code!=='EEXIST'||hash(await assets.readAsset(path,2*1024*1024,true))!==hash(bytes))throw error;
    return; // Reuse only the exact previously prepared public file, never overwrite a conflict.
  }
  try{await fd.writeFile(bytes);await fd.sync();}finally{await fd.close();}
}
export async function rebuildZCodeTransport(options:{platformRoot:string;hostRoot:string;publicSdkRoot:string;verifyOnly?:true}) {
  guard.assertHost();
  const {platformRoot,hostRoot,publicSdkRoot}=options;
  for(const path of [platformRoot,hostRoot,publicSdkRoot])if(resolve(path)!==path||await realpath(path)!==path)
    throw Error('Host 重构路径必须为准确目录，不能是链接');
  if(!hostRoot.startsWith(join(platformRoot,'.local')+sep)||!/^zcode-host-[A-Za-z0-9-]+$/.test(relative(join(platformRoot,'.local'),hostRoot)))
    throw Error('Host 重构只能写入新的同舟专用目录');
  await guard.permissions(hostRoot,true);
  if(compilerVersion!=='0.28.2'||process.env.ESBUILD_BINARY_PATH)throw Error('Host 编译器不属于当前固定发行环境');
  const pinPath=join(platformRoot,'scripts/distribution/zcode-transport-inputs.json');
  const pinBytes=await assets.readAsset(pinPath,128*1024);
  if(hash(pinBytes)!==inputsPinHash)throw Error('Host 公开构建输入清单已变化，不能复用此审阅');
  const pins=JSON.parse(pinBytes.toString('utf8')) as {format:string;files:Input[]};
  if(pins.format!=='zcode-transport-public-inputs-v1'||pins.files.length!==429)throw Error('Host 公开输入契约不符');
  const buildRoot=join(hostRoot,'transport-build-source');
  if(!options.verifyOnly)try{await mkdir(buildRoot,{mode:0o700});}catch(error:any){if(error.code!=='EEXIST')throw error;}
  if(await realpath(buildRoot)!==buildRoot)throw Error('Host 构建输入目录不能是链接');
  await guard.permissions(buildRoot,true);
  const aliases:Record<string,string>={},packages:{name:string;directory:string;exports:any}[]=[],sourcePins=new Map<string,Input>();let copiedBytes=0;
  for(const row of pins.files) {
    if(!(row.path==='package.json'||/^node_modules\/[A-Za-z0-9_@./-]+\.(?:ts|js|mjs|cjs|json)$/.test(row.path)||/^packages\/[A-Za-z0-9-]+\/(?:src\/[A-Za-z0-9_./-]+\.(?:ts|js)|package\.json|broker-ports\.js)$/.test(row.path))||
        row.path.split('/').some(part=>!part||part==='.'||part==='..')||sourcePins.has(row.path))throw Error('Host 公开输入路径无效');
    const original=join(publicSdkRoot,row.path);
    if(await realpath(original)!==original)throw Error('Host 公开输入不能是链接');
    const bytes=await assets.readAsset(original,2*1024*1024);
    if(bytes.length!==row.bytes||hash(bytes)!==row.sha256)throw Error('Host 公开源码与固定输入不一致，旧部署保留');
    if(options.verifyOnly) {
      if(hash(await assets.readAsset(join(buildRoot,row.path),2*1024*1024,true))!==row.sha256)
        throw Error('Host 已准备构建输入与固定清单不同');
    }else await writeNew(join(buildRoot,row.path),bytes);
    copiedBytes+=bytes.length;sourcePins.set(row.path,row);
    if(row.path.startsWith('packages/')&&row.path.endsWith('/package.json')) {
      const value=JSON.parse(bytes.toString('utf8'));
      if(typeof value.name!=='string'||!/^@zcode\/[a-z0-9-]+$/.test(value.name)||Object.hasOwn(aliases,value.name))
        throw Error('Host 公开包身份无效');
      packages.push({name:value.name,directory:dirname(join(buildRoot,row.path)),exports:value.exports});
    }
  }
  for(const pkg of packages)for(const [key,value] of Object.entries(pkg.exports??{})) {
    const target=typeof value==='string'?value:(value as any)?.import??(value as any)?.default;
    if(typeof target!=='string'||!target.startsWith('./')||target.split('/').some(part=>part==='..'))continue;
    const full=resolve(pkg.directory,target),path=relative(buildRoot,full).split(sep).join('/');
    if(sourcePins.has(path))aliases[pkg.name+(key==='.'?'':key.slice(1))]=full;
  }
  async function checkPreparedInputs(directory:string) {
    for(const entry of await readdir(directory,{withFileTypes:true})) {
      const full=join(directory,entry.name);
      if(entry.isSymbolicLink())throw Error('Host 构建输入不接受链接');
      if(entry.isDirectory())await checkPreparedInputs(full);
      else if(!entry.isFile()||!sourcePins.has(relative(buildRoot,full).split(sep).join('/')))
        throw Error('Host 构建输入包含未登记文件；未删除或覆盖');
    }
  }
  await checkPreparedInputs(buildRoot);
  const deps=await assets.verifyZCodeDependencyInventory(hostRoot);
  const dependencyPins=new Map(deps.inventory.files.filter(row=>'hash' in row).map(row=>[row.path,(row as {hash:string}).hash]));
  const require=createRequire(join(hostRoot,'packages/server/package.json'));
  aliases['@relay/zcode-official-client']=join(buildRoot,'packages/client/src/websocket.ts');
  aliases.ws=require.resolve('ws');
  const outfile=join(hostRoot,'relay-host-client.mjs');
  const result=await build({entryPoints:[join(platformRoot,'scripts/zcode-host-transport-entry.ts')],outfile,
    bundle:true,platform:'node',target:'node24',format:'esm',write:false,metafile:true,alias:aliases,
    banner:{js:'import { createRequire as relayCreateRequire } from "node:module"; const require = relayCreateRequire(import.meta.url);'}});
  if(result.outputFiles?.length!==1||!result.metafile)throw Error('Host 构建结果不明确');
  const ownInputs=new Set(['scripts/zcode-host-transport-entry.ts','apps/worker/src/zcode-host-guard.ts','apps/worker/src/zcode-host-errors.ts']);
  const inputs:{path:string;sha256:string}[]=[];
  for(const path of Object.keys(result.metafile.inputs)) {
    const full=resolve(path),sdkPath=relative(buildRoot,full).split(sep).join('/'),dependencyPath=relative(hostRoot,full).split(sep).join('/'),ownPath=relative(platformRoot,full).split(sep).join('/');
    const bytes=await assets.readAsset(full,4*1024*1024),digest=hash(bytes);
    if(sourcePins.has(sdkPath)) {if(digest!==sourcePins.get(sdkPath)!.sha256)throw Error('Host 构建时公开源码改变');}
    else if(dependencyPins.has(dependencyPath)) {if(digest!==dependencyPins.get(dependencyPath))throw Error('Host 构建时依赖改变');}
    else if(!ownInputs.has(ownPath))throw Error('Host 构建读取了固定清单之外的输入');
    inputs.push({path:sourcePins.has(sdkPath)?`public-sdk/${sdkPath}`:dependencyPins.has(dependencyPath)?`host/${dependencyPath}`:ownPath,sha256:digest});
  }
  const st=await lstat(outfile);if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1)throw Error('Host 新桥接文件不可安全替换');
  await guard.permissions(outfile,false);
  if(options.verifyOnly) {
    if(hash(await assets.readAsset(outfile,2*1024*1024))!==hash(result.outputFiles[0].contents))
      throw Error('Host 新桥接字节不等于固定公开输入的构建结果');
  }else {
    const fd=await open(outfile,constants.O_WRONLY|constants.O_TRUNC|constants.O_NOFOLLOW);
    try{
      const actual=await fd.stat();if(actual.ino!==st.ino||actual.dev!==st.dev)throw Error('Host 新桥接文件已替换');
      await fd.writeFile(result.outputFiles[0].contents);await fd.sync();
    }finally{await fd.close();}
  }
  await assets.verifyZCodeDependencyInventory(hostRoot);
  return {mode:'reviewed-provider-diagnostic-rebuild' as const,compilerVersion,inputPinHash:inputsPinHash,
    publicFiles:pins.files.length,publicBytes:copiedBytes,bundleBytes:result.outputFiles[0].contents.length,
    bundleHash:hash(result.outputFiles[0].contents),inputs,credentialRead:false as const,modelCalled:false as const};
}
