/** Static, bounded metadata inspection for the explicitly selected DSH runtime.
 * No vendor JavaScript is imported; only the selected profile's package
 * declaration is read, never its environment or model/credential configuration.
 * Metadata availability is neither publisher verification nor plugin activation. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';

const MCP='@deepseek-ai/dsh-mcp-client';
const SUPPORT=['@deepseek-ai/dsh-tools','@deepseek-ai/dsh-system-prompt'];
const VERSION=/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const fail=(code,message)=>{throw Object.assign(Error(message),{diagnosticCode:code});};
const unverified=message=>fail('TZ_CONFIG_PLUGIN_UNVERIFIED',message);
const missing=()=>fail('TZ_CONFIG_PLUGIN_MISSING','此准确 DSH 安装的必需 MCP 文件尚未就绪；原身份和配置保留，不自动安装。');
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const same=(a,b)=>['dev','ino','size','nlink','birthtimeNs','ctimeNs','mtimeNs','mode','uid','gid'].every(key=>a[key]===b[key]);
const directorySame=(a,b)=>['dev','ino','birthtimeNs','mode','uid','gid'].every(key=>a[key]===b[key]);

function exactPath(value){
  if(typeof value!=='string'||!path.isAbsolute(value)||path.resolve(value)!==value||/[\u0000-\u001f]/.test(value))unverified('请提供当前 DSH 安装及工作配置目录的准确绝对路径；不会搜索其他安装。');
  return value;
}
function directories(file){
  const result=[];
  for(let directory=path.dirname(file);;directory=path.dirname(directory)){
    const stat=fs.lstatSync(directory,{bigint:true});
    if(!stat.isDirectory()||stat.isSymbolicLink())unverified('DSH 元数据路径经过链接或不支持的目录，暂不能确认。');
    result.push([directory,stat]);if(path.dirname(directory)===directory)break;
  }
  return result;
}
function unchangedDirectories(before){
  for(const [directory,stat] of before){
    const after=fs.lstatSync(directory,{bigint:true});
    if(!after.isDirectory()||after.isSymbolicLink()||!directorySame(stat,after))unverified('DSH 安装目录在检查期间发生变化；保留原配置。');
  }
}
function readFixed(file,limit){
  exactPath(file);const parents=directories(file),before=fs.lstatSync(file,{bigint:true});
  if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1n||before.size<0n||before.size>BigInt(limit)||(process.platform!=='win32'&&(before.mode&0o022n)))unverified('DSH 元数据或入口文件的类型、权限或大小不受支持。');
  const fd=fs.openSync(file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0));
  let bytes;
  try{
    if(!same(before,fs.fstatSync(fd,{bigint:true})))unverified('DSH 文件在打开时发生变化。');
    bytes=Buffer.alloc(Number(before.size));let at=0;
    while(at<bytes.length){const count=fs.readSync(fd,bytes,at,bytes.length-at,at);if(!count)unverified('DSH 文件读取不完整。');at+=count;}
    if(fs.readSync(fd,Buffer.alloc(1),0,1,at)||!same(before,fs.fstatSync(fd,{bigint:true}))||!same(before,fs.lstatSync(file,{bigint:true})))unverified('DSH 文件在检查期间发生变化。');
    unchangedDirectories(parents);
  }finally{fs.closeSync(fd);}
  return {bytes,sha256:hash(bytes)};
}
function json(file){
  const read=readFixed(file,256*1024);let value;
  try{value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(read.bytes));}catch{unverified('DSH 包清单不是可核对的 UTF-8 JSON。');}
  if(!object(value))unverified('DSH 包清单格式尚未支持。');
  return {value,sha256:read.sha256};
}
function exists(file){try{fs.lstatSync(file);return true;}catch(error){if(error.code==='ENOENT')return false;throw error;}}
function insideEntry(directory,relative){
  if(typeof relative!=='string'||!relative||path.isAbsolute(relative)||relative.includes('\\')||/[\u0000-\u001f*]/.test(relative))unverified('DSH 包入口不是可核对的静态相对文件。');
  const resolved=path.resolve(directory,relative),within=path.relative(directory,resolved);
  if(!within||within==='..'||within.startsWith(`..${path.sep}`)||path.isAbsolute(within)||!resolved.endsWith('.js'))unverified('DSH 包入口越界或格式尚未支持。');
  return resolved;
}
// Only the actual ESM import/default branch is considered; unknown conditions
// stop instead of silently selecting a different file from the vendor loader.
function importTarget(value){
  if(typeof value==='string')return value;
  if(!object(value)||Object.keys(value).some(key=>!['types','import','default'].includes(key)))unverified('DSH 包导出条件尚未核对。');
  for(const [condition,target] of Object.entries(value))if(condition!=='types')return importTarget(target);
  unverified('DSH 包没有静态 ESM 入口。');
}
function packageEntry(manifest,runtime){
  if(runtime){if(!object(manifest.bin)||typeof manifest.bin.dsh!=='string')unverified('所选安装未声明准确的 dsh 启动入口。');return manifest.bin.dsh;}
  if(Object.hasOwn(manifest,'exports')){
    const value=manifest.exports;
    if(object(value)&&Object.keys(value).some(key=>key.startsWith('.'))){if(!Object.hasOwn(value,'.'))unverified('DSH 插件未导出主入口。');return importTarget(value['.']);}
    return importTarget(value);
  }
  if(typeof manifest.main!=='string')unverified('DSH 插件未声明静态主入口。');
  return manifest.main;
}
function inspectPackage(manifestPath,name,expectedVersion,runtime=false){
  if(!exists(manifestPath))missing();
  const metadata=json(manifestPath),manifest=metadata.value;
  if(manifest.name!==name||typeof manifest.version!=='string'||!VERSION.test(manifest.version)||(expectedVersion!==undefined&&manifest.version!==expectedVersion))unverified('DSH 插件身份或准确版本不匹配，需要重新核对当前安装。');
  const entryPath=insideEntry(path.dirname(manifestPath),packageEntry(manifest,runtime));
  if(!exists(entryPath))missing();
  const entry=readFixed(entryPath,16*1024*1024);
  // The two reads form one observation: a replacement manifest cannot inherit
  // the entry hash from its previous generation.
  if(json(manifestPath).sha256!==metadata.sha256)unverified('DSH 包清单在检查期间已被更新。');
  return {manifest,record:{name,version:manifest.version,manifestPath,manifestSha256:metadata.sha256,entryPath,entrySha256:entry.sha256}};
}
function directVersion(manifest,name){
  const version=manifest.dependencies?.[name];
  if(typeof version!=='string'||!VERSION.test(version))unverified('当前 DSH 安装没有直接声明已核对的 MCP 准确版本。');
  return version;
}
function selectedManifest(profilePath,runtimeManifestPath,name){
  const profileManifest=path.join(profilePath,'node_modules',...name.split('/'),'package.json');
  if(exists(path.dirname(profileManifest)))return {manifestPath:profileManifest,source:'profile'};
  // The bounded candidate set follows Node's static package search paths for
  // this explicit installation only. Never fall through to HOME/global paths.
  const installationTree=path.dirname(path.dirname(path.dirname(path.dirname(runtimeManifestPath))));
  const candidates=createRequire(runtimeManifestPath).resolve.paths(name)??[];
  for(const candidate of candidates){
    const relative=path.relative(installationTree,candidate);
    if(relative==='..'||relative.startsWith(`..${path.sep}`)||path.isAbsolute(relative))continue;
    const manifestPath=path.join(candidate,...name.split('/'),'package.json');
    if(exists(path.dirname(manifestPath)))return {manifestPath,source:'installation'};
  }
  missing();
}

// Read selected packed members only. The archive is hashed as a stream, never
// extracted or imported. This supports the reviewed macOS desktop layout, not
// arbitrary Electron apps or unpacked/link-based package overrides.
function inspectDesktop(profilePath,archivePath){
  if(process.platform!=='darwin'||!archivePath.endsWith('.app/Contents/Resources/app.asar'))unverified('此 DSH 桌面安装布局尚未核对；Windows 桌面版仍待单独验证。');
  const parents=directories(archivePath),before=fs.lstatSync(archivePath,{bigint:true});
  if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1n||before.size<16n||before.size>512n*1024n*1024n||(before.mode&0o022n))unverified('DSH 桌面程序包的类型、权限或大小不受支持。');
  const fd=fs.openSync(archivePath,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0));
  try{
    const stable=()=>{
      if(!same(before,fs.fstatSync(fd,{bigint:true}))||!same(before,fs.lstatSync(archivePath,{bigint:true})))unverified('DSH 桌面程序在检查期间更新；保留原连接和配置。');
      unchangedDirectories(parents);
    };
    stable();
    const slice=(at,size)=>{
      if(!Number.isSafeInteger(at)||!Number.isSafeInteger(size)||at<0||size<0||BigInt(at)+BigInt(size)>before.size)unverified('DSH 桌面程序包成员越界。');
      const bytes=Buffer.alloc(size);let read=0;
      while(read<size){const n=fs.readSync(fd,bytes,read,size-read,at+read);if(!n)unverified('DSH 桌面程序包读取不完整。');read+=n;}
      return bytes;
    };
    const lead=slice(0,16),headerSize=lead.readUInt32LE(4),jsonSize=lead.readUInt32LE(12),base=8+headerSize;
    if(lead.readUInt32LE(0)!==4||headerSize<8||headerSize>8*1024*1024||lead.readUInt32LE(8)!==headerSize-4||jsonSize<2||headerSize!==8+Math.ceil(jsonSize/4)*4)unverified('DSH 桌面程序包头格式尚未支持。');
    const parse=bytes=>{try{const value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));if(!object(value))throw Error();return value;}catch{unverified('DSH 桌面元数据不是可核对的 UTF-8 JSON。');}};
    const header=parse(slice(16,jsonSize)),ranges=[];
    const member=(name,limit)=>{
      let node=header;
      for(const component of name.split('/')){
        if(!object(node.files)||!Object.hasOwn(node.files,component))missing();
        node=node.files[component];
        if(!object(node)||Object.hasOwn(node,'link')||Object.hasOwn(node,'unpacked'))unverified('DSH 桌面必需组件采用链接或外置布局，暂不能确认。');
      }
      if(Object.hasOwn(node,'files')||!Number.isSafeInteger(node.size)||node.size<0||node.size>limit||typeof node.offset!=='string'||! /^(0|[1-9][0-9]*)$/.test(node.offset))unverified('DSH 桌面成员大小或偏移无效。');
      const at=base+Number(node.offset),end=at+node.size;
      if(!Number.isSafeInteger(at)||!Number.isSafeInteger(end)||ranges.some(r=>r.name!==name&&at<r.end&&end>r.at))unverified('DSH 桌面程序包成员重叠或偏移无效。');
      const bytes=slice(at,node.size),sha256=hash(bytes),integrity=node.integrity;
      if(!object(integrity)||integrity.algorithm!=='SHA256'||integrity.hash!==sha256)unverified('DSH 桌面成员与包内完整性记录不一致。');
      ranges.push({name,at,end});return {bytes,sha256};
    };
    const metadata=(name,limit=256*1024)=>{const read=member(name,limit);return {...read,value:parse(read.bytes)};};
    const desktop=metadata('package.json'),desktopMain=member('lib/main.js',16*1024*1024),descriptor=metadata('dsh/desktop-runtime.json',8*1024*1024);
    if(desktop.value.name!=='@deepseek-ai/dsh-desktop'||desktop.value.main!=='lib/main.js'||desktop.value.dshDesktopAppId!=='com.deepseek.dsh'||!VERSION.test(desktop.value.version??'')||descriptor.value.schemaVersion!==1||descriptor.value.platform!==process.platform||descriptor.value.arch!==process.arch||descriptor.value.release?.version!==desktop.value.version||!Array.isArray(descriptor.value.sharedPackages))unverified('DSH 桌面发行身份、系统或准确版本不匹配。');
    const inspect=(name,expectedVersion,runtime=false)=>{
      const directory=`dsh/node_modules/${name}`,manifestMember=`${directory}/package.json`,meta=metadata(manifestMember),manifest=meta.value;
      const declared=descriptor.value.sharedPackages.filter(p=>p?.name===name);
      if(manifest.name!==name||manifest.version!==expectedVersion||declared.length!==1||declared[0].path!==`node_modules/${name}`||declared[0].version!==expectedVersion)unverified('DSH 桌面组件与发行清单不一致。');
      const relative=packageEntry(manifest,runtime),entryPath=insideEntry(path.join(archivePath,...directory.split('/')),relative);
      const entryMember=path.relative(archivePath,entryPath).split(path.sep).join('/'),entry=member(entryMember,16*1024*1024);
      return {manifest,record:{name,version:manifest.version,manifestPath:path.join(archivePath,...manifestMember.split('/')),manifestSha256:meta.sha256,entryPath,entrySha256:entry.sha256}};
    };
    // A profile-installed override changes resolution. Do not substitute the
    // bundled version or read arbitrary user package trees as if it were used.
    const noOverrides=()=>{for(const name of ['@deepseek-ai/dsh',MCP,...SUPPORT])if(exists(path.join(profilePath,'node_modules',...name.split('/'))))unverified('DSH 配置目录存在核心组件覆盖；需先核对实际加载来源，不改动该设置。');};
    noOverrides();
    const runtime=inspect('@deepseek-ai/dsh',desktop.value.version,true),mcp=inspect(MCP,directVersion(runtime.manifest,MCP));
    const packages=[{...mcp.record,source:'installation'}];
    for(const name of SUPPORT){
      const version=mcp.manifest.peerDependencies?.[name];if(typeof version!=='string'||!VERSION.test(version))unverified('DSH 桌面 MCP 支持组件版本尚未核对。');
      packages.push({...inspect(name,version).record,source:'installation'});
    }
    const digest=createHash('sha256'),buffer=Buffer.alloc(1024*1024);let at=0;
    while(BigInt(at)<before.size){const count=fs.readSync(fd,buffer,0,Math.min(buffer.length,Number(before.size)-at),at);if(!count)unverified('DSH 桌面程序包摘要读取不完整。');digest.update(buffer.subarray(0,count));at+=count;}
    stable();noOverrides();
    return {kind:'static-package-metadata',profilePath,runtime:runtime.record,packages,desktop:{layout:'macos-asar',archivePath,archiveSha256:digest.digest('hex'),archiveBytes:Number(before.size),version:desktop.value.version,manifestSha256:desktop.sha256,mainSha256:desktopMain.sha256,descriptorSha256:descriptor.sha256},loaded:false,publisherVerified:false};
  }finally{fs.closeSync(fd);}
}

/** Verify fixed local metadata only; throws TZ_CONFIG_PLUGIN_MISSING or
 * TZ_CONFIG_PLUGIN_UNVERIFIED. Does not activate plugins or grant execution. */
export function inspectDeepSeekConfigurationRuntime({profilePath,runtimeManifestPath}={}){
  try{
    exactPath(profilePath);
    if(!exists(profilePath))unverified('DSH 工作配置目录尚未确认。');
    const profile=fs.lstatSync(profilePath);if(!profile.isDirectory()||profile.isSymbolicLink())unverified('DSH 工作配置目录需要重新核对。');
    const profileManifestPath=path.join(profilePath,'package.json'),profileParents=directories(profileManifestPath);
    if(!exists(profileManifestPath))unverified('所选文件夹不是已初始化的 DSH 工作配置目录；请核对当前 profile，原连接未改绑。');
    const profileDeclaration=json(profileManifestPath),bundles=profileDeclaration.value.dsh?.profile?.bundles;
    if(!object(profileDeclaration.value.dsh)||!object(profileDeclaration.value.dsh.profile)||!Array.isArray(bundles)||bundles.length>64||bundles.some(value=>typeof value!=='string'||!value||value.length>256||/[\u0000-\u001f]/.test(value)))unverified('所选目录缺少有效 DSH profile 声明；原连接未改绑，不在普通文件夹中新增配置。');
    const profileUnchanged=()=>{unchangedDirectories(profileParents);if(json(profileManifestPath).sha256!==profileDeclaration.sha256)unverified('DSH 工作配置目录在检查期间发生变化，保留原身份和设置。');};
    if(runtimeManifestPath===undefined)unverified('尚未确认当前 DSH 安装位置；保留原身份和配置，不猜选运行时。');
    exactPath(runtimeManifestPath);
    if(path.basename(runtimeManifestPath)==='app.asar'){const result=inspectDesktop(profilePath,runtimeManifestPath);profileUnchanged();return result;}
    // This first supported layout is the reviewed npm installation. Other
    // layouts stay unknown rather than scanning arbitrary package ancestors.
    const suffix=path.join('node_modules','@deepseek-ai','dsh','package.json');
    if(!runtimeManifestPath.endsWith(path.sep+suffix))unverified('DSH 安装布局尚未静态核对。');
    if(!exists(runtimeManifestPath))unverified('所选 DSH 安装锚点不存在，尚不能确认当前运行时。');
    const runtime=inspectPackage(runtimeManifestPath,'@deepseek-ai/dsh',undefined,true);
    const mcpLocation=selectedManifest(profilePath,runtimeManifestPath,MCP);
    const mcp=inspectPackage(mcpLocation.manifestPath,MCP,directVersion(runtime.manifest,MCP));
    const packages=[{...mcp.record,source:mcpLocation.source}];
    for(const name of SUPPORT){
      const required=mcp.manifest.peerDependencies?.[name];
      if(typeof required!=='string'||!VERSION.test(required))unverified('DSH MCP 插件未声明已核对的支持组件版本。');
      const location=selectedManifest(profilePath,runtimeManifestPath,name),selected=inspectPackage(location.manifestPath,name,required);
      packages.push({...selected.record,source:location.source});
    }
    for(const record of [runtime.record,...packages]){
      if(readFixed(record.manifestPath,256*1024).sha256!==record.manifestSha256||readFixed(record.entryPath,16*1024*1024).sha256!==record.entrySha256)unverified('DSH 安装在检查期间发生更新，请核对当前准确版本。');
    }
    profileUnchanged();
    return {kind:'static-package-metadata',profilePath,runtime:runtime.record,packages,loaded:false,publisherVerified:false};
  }catch(error){
    if(error?.diagnosticCode)throw error;
    unverified('无法静态核对当前 DSH 安装；保留原身份和设置，不启动或安装厂商程序。');
  }
}
