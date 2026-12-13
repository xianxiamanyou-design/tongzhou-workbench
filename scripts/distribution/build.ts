/** Build separate preview ZIPs. This does not install runtimes or change service data. */
import {fileURLToPath} from 'node:url';
import {delimiter,dirname, join, resolve} from 'node:path';
import {lstat,mkdir,mkdtemp,readdir,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {buildPlatformPackage,snapshotPlatformSource,type PackageOptions} from './package.js';
import {verifyPinnedNpm,type ReleaseTarget} from './manifest.mjs';
import {parseWebArtifactContract,readWebArtifactInput,type WebArtifactInput} from './web-artifact.mjs';

const run = promisify(execFile);
/** Build exactly once before packaging. This never installs npm dependencies. */
async function publisherWebArtifact(source:string,output:string):Promise<WebArtifactInput|undefined> {
  const before=await snapshotPlatformSource(source);
  const contract=before.entries.find(entry=>entry.path==='source/scripts/distribution/web-artifact-contract.json');
  if(!contract)return undefined; // Old release sources retain the legacy package contract.
  parseWebArtifactContract(JSON.parse(contract.bytes.toString('utf8')));
  if(process.versions.node!=='24.16.0')throw Error('发行网页须使用已固定的Node24.16.0构建；未生成安装包');
  const npm=await verifyPinnedNpm(process.execPath,`${process.platform}-${process.arch}` as ReleaseTarget);
  await mkdir(output,{recursive:true,mode:0o700});
  const scratch=await mkdtemp(join(output,'.publisher-web-'));
  // tsx's CLI uses a Unix socket. A project-relative TMPDIR with Chinese/space
  // parents can exceed the OS socket-path limit even though every file path is
  // valid. Keep only this disposable IPC directory in the short OS temp root;
  // package bytes, configs and logs remain under the selected output directory.
  let temporary:string|undefined;
  try {
    temporary=await mkdtemp(join(await realpath(process.platform==='win32'?tmpdir():'/tmp'),'tz-pub-'));
    const user=join(scratch,'empty-user-config'),global=join(scratch,'empty-global-config');
    await Promise.all([writeFile(user,'',{mode:0o600}),writeFile(global,'',{mode:0o600})]);
    const env:NodeJS.ProcessEnv={PATH:dirname(process.execPath)+delimiter+(process.platform==='win32'?join(process.env.SystemRoot??'C:\\Windows','System32'):'/usr/bin:/bin:/usr/sbin:/sbin'),
      NODE_NO_WARNINGS:'1',TSX_TSCONFIG_PATH:join(source,'tsconfig.json'),TMPDIR:temporary,TMP:temporary,TEMP:temporary,
      npm_config_userconfig:user,npm_config_globalconfig:global,npm_config_cache:join(scratch,'npm-cache'),
      npm_config_ignore_scripts:'true',npm_config_update_notifier:'false',npm_config_audit:'false',npm_config_fund:'false'};
    for(const name of ['HOME','USERPROFILE','SystemRoot','WINDIR','HTTP_PROXY','HTTPS_PROXY','NO_PROXY','http_proxy','https_proxy','no_proxy'])if(process.env[name])env[name]=process.env[name];
    await run(process.execPath,[npm,'--prefix',source,'run','build'],{cwd:source,env,maxBuffer:8*1024*1024});
    const artifact=await readWebArtifactInput(join(source,'apps/web/dist'),before.sourceHash),after=await snapshotPlatformSource(source);
    if(after.sourceHash!==before.sourceHash)throw Error('发行构建期间源码变化；未生成任何平台包，请先固定源码');
    return artifact;
  }finally{if(temporary)await rm(temporary,{recursive:true,force:true});await rm(scratch,{recursive:true,force:true});}
}
/** Production packages copy the complete signed envelope, never a bare binary. */
export async function macBundleEntries(binaries: string, target: 'darwin-arm64' | 'darwin-x64'): Promise<PackageOptions['entryFiles']> {
  const application = join(resolve(binaries), `TongzhouSetup-${target === 'darwin-arm64' ? 'arm64' : 'x86_64'}.app`);
  const expected = new Map<string, 0o644 | 0o755>([
    ['Contents/MacOS/TongzhouSetup', 0o755], ['Contents/Info.plist', 0o644], ['Contents/_CodeSignature/CodeResources', 0o644],
  ]);
  const directories = new Set(['', 'Contents', 'Contents/MacOS', 'Contents/_CodeSignature']);
  async function inspect(path: string) {
    const stat = await lstat(join(application, path));
    if (stat.isSymbolicLink()) throw Error('Mac 应用不能包含链接');
    if (stat.isDirectory()) {
      if (!directories.has(path)) throw Error('Mac 应用包含未登记目录');
      for (const name of await readdir(join(application, path))) await inspect(path ? `${path}/${name}` : name);
    } else if (!stat.isFile() || !expected.has(path) || stat.nlink !== 1) throw Error('Mac 应用签名文件不完整或含额外文件');
  }
  await inspect('');
  for (const path of expected.keys()) await lstat(join(application, path));
  try { await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', application], {timeout: 30000, maxBuffer: 1024 * 1024}); }
  catch { throw Error('Mac 应用完整签名核验失败；未生成发行包'); }
  const {stdout} = await run('/usr/bin/lipo', ['-archs', join(application, 'Contents/MacOS/TongzhouSetup')], {timeout: 30000, maxBuffer: 1024 * 1024});
  if (stdout.trim() !== (target === 'darwin-arm64' ? 'arm64' : 'x86_64')) throw Error('Mac 应用架构与发行包不匹配');
  return [...expected].map(([path, mode]) => ({path: `同舟准备与启动.app/${path}`, sourcePath: join(application, path), mode}));
}

async function main() {
  const source=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
  const args=process.argv.slice(2), fields=new Map<string,string>();
  if(args.length%2)throw Error('指定 --output 和 --mac-binaries 绝对或相对目录');
  for(let at=0;at<args.length;at+=2){if(!['--output','--mac-binaries'].includes(args[at]!)||fields.has(args[at]!))throw Error('打包参数无效');fields.set(args[at]!,args[at+1]!);}
  if(fields.size!==2)throw Error('指定 --output 和 --mac-binaries 目录');
  const output=resolve(fields.get('--output')!), binaries=resolve(fields.get('--mac-binaries')!);
  const webArtifact=await publisherWebArtifact(source,output);
  for(const target of ['darwin-arm64','darwin-x64','win32-x64'] as const){
    const windows=target==='win32-x64';
    const entryFiles: PackageOptions['entryFiles'] = windows ? [
      {path:'开始使用-Windows.cmd',sourcePath:join(source,'scripts/distribution/windows/开始使用-Windows.cmd')},
      {path:'bootstrap/Bootstrap.cs',sourcePath:join(source,'scripts/distribution/windows/Bootstrap.cs')},
    ] : await macBundleEntries(binaries, target);
    const result=await buildPlatformPackage(source,output,{
      target,
      entrypoint:windows?'开始使用-Windows.cmd':'同舟准备与启动.app/Contents/MacOS/TongzhouSetup',
      entryFiles,webArtifact,
    });
    if (!windows) await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', join(result.directory, '同舟准备与启动.app')], {timeout: 30000});
    console.log(JSON.stringify({target,releaseId:result.manifest.releaseId,zipPath:result.zipPath,sha256:result.zipHash,sourceHash:result.manifest.sourceHash,files:result.files}));
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
