import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { verifyMacPublisher, type MacPublisherPin } from './mac-publisher.js';
import { DEEPSEEK_CONTROLLED_ACP_ASAR_HASH, DEEPSEEK_CONTROLLED_ACP_VERSION } from './deepseek-acp-profile.js';

const application='/Applications/DeepSeek Harness.app';
// Observed Developer ID certificate for the reviewed desktop release. The
// Apple chain + this exact publisher/application requirement is checked, not
// merely a self-reported product name or a matching archive hash.
export const DEEPSEEK_MAC_PUBLISHER:Readonly<MacPublisherPin>=Object.freeze({
  publisherId:'deepseek',teamIdentifier:'NAN929V4UM',appIdentifier:'com.deepseek.dsh',
});
const paths={application,executable:join(application,'Contents/MacOS/DeepSeek Harness'),
  archive:join(application,'Contents/Resources/app.asar')};
type Stat=Awaited<ReturnType<typeof lstat>>;
type FilePin={path:string;sha256:string;bytes:number;stat:Stat};
const digest=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const same=(a:Stat,b:Stat)=>['dev','ino','size','mtimeMs','ctimeMs','mode','uid','gid','nlink'].every(k=>a[k as keyof Stat]===b[k as keyof Stat]);
const invalid=()=>Error('DSH 安装身份、签名或文件发生变化；原连接保留，需要检查准确版本');
async function filePin(path:string,max:number):Promise<FilePin>{
  const before=await lstat(path);
  if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1||before.size<1||before.size>max||before.mode&0o022||await realpath(path)!==path)throw invalid();
  const fd=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{
    if(!same(before,await fd.stat()))throw invalid();
    const hash=createHash('sha256');let size=0;
    for await(const bytes of fd.createReadStream({autoClose:false})){size+=bytes.length;if(size>max)throw invalid();hash.update(bytes);}
    if(size!==before.size||!same(before,await fd.stat())||!same(before,await lstat(path))||await realpath(path)!==path)throw invalid();
    return {path,bytes:size,sha256:hash.digest('hex'),stat:before};
  }finally{await fd.close();}
}
/** Trusted test seams only; no CLI, environment, webpage or task supplies them.
 * Production always uses the fixed reviewed app, signed resources and layout. */
export function createDeepSeekNativeInstallationInspector(dependencies:{
  platform?:()=>string;arch?:()=>string;paths?:typeof paths;
  verifyPublisher?:typeof verifyMacPublisher;
  archiveHash?:string;
}={}){
  return async()=>{
    if((dependencies.platform?.()??process.platform)!=='darwin'||(dependencies.arch?.()??process.arch)!=='arm64')
      throw Error('当前 DSH 主动调用候选仅核对过 Mac Apple 芯片；其他系统尚未验收');
    const selected=dependencies.paths??paths, expected=dependencies.archiveHash??DEEPSEEK_CONTROLLED_ACP_ASAR_HASH;
    if(!/^[a-f0-9]{64}$/.test(expected)||selected.executable!==join(selected.application,'Contents/MacOS/DeepSeek Harness')||
        selected.archive!==join(selected.application,'Contents/Resources/app.asar'))throw invalid();
    const directories=new Map<string,Stat>();
    for(const file of [selected.executable,selected.archive])for(let at=dirname(file);;at=dirname(at)){
      if(!directories.has(at)){
        const st=await lstat(at);
        // macOS /Applications is normally root:admin 0775. Keep its identity
        // pinned; this exception does not allow group-writable app contents.
        const systemApplications=at==='/Applications'&&st.uid===0&&st.gid===80;
        if(!st.isDirectory()||st.isSymbolicLink()||st.mode&(systemApplications?0o002:0o022)||await realpath(at)!==at)throw invalid();
        directories.set(at,st);
      }
      if(dirname(at)===at)break;
    }
    const checkDirectories=async()=>{
      for(const [path,before]of directories){const st=await lstat(path);
        if(!st.isDirectory()||st.isSymbolicLink()||['dev','ino','ctimeMs','mode','uid','gid'].some(k=>before[k as keyof Stat]!==st[k as keyof Stat]))throw invalid();}
    };
    const archive=await filePin(selected.archive,1024*1024*1024),executable=await filePin(selected.executable,256*1024*1024);
    if(archive.sha256!==expected)throw invalid();
    await checkDirectories();
    const publisher=await(dependencies.verifyPublisher??verifyMacPublisher)(selected.application,DEEPSEEK_MAC_PUBLISHER,true);
    // Do not let a trusted caller accidentally substitute an unrelated signing
    // result. The production verifier itself checks the Apple requirement.
    if(publisher.publisher!==DEEPSEEK_MAC_PUBLISHER.publisherId||publisher.teamIdentifier!==DEEPSEEK_MAC_PUBLISHER.teamIdentifier||
        publisher.appIdentifier!==DEEPSEEK_MAC_PUBLISHER.appIdentifier||!/^[a-f0-9]{64}$/.test(publisher.signatureReceipt))throw invalid();
    await checkDirectories();
    for(const before of [archive,executable]){
      const after=await filePin(before.path,before.path===selected.archive?1024*1024*1024:256*1024*1024);
      if(!same(before.stat,after.stat)||before.sha256!==after.sha256)throw invalid();
    }
    await checkDirectories();
    const identity={version:DEEPSEEK_CONTROLLED_ACP_VERSION,platform:'darwin' as const,arch:'arm64' as const,
      archiveHash:archive.sha256,executableHash:executable.sha256,publisher};
    return {...selected,...identity,runtimeRoot:join(selected.archive,'dsh/node_modules/@deepseek-ai'),
      fingerprint:digest(identity),checkedAt:new Date().toISOString(),scope:'installation-only' as const,
      authenticated:false,taskVerified:false};
  };
}
/** No app launch, login read, provider selection, model request or permission. */
export const inspectDeepSeekNativeInstallation=createDeepSeekNativeInstallationInspector();
