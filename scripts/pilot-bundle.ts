/** Local maintenance only: export program sources, never a runtime data backup. */
import {constants} from 'node:fs';
import {lstat, readdir, readFile, mkdir, open, mkdtemp, chmod} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {join, resolve, relative, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {z} from 'zod';

const directories=['apps/server/src','apps/worker/src','apps/web/src','apps/web/public','packages/contracts/src','packages/local-files/src','packages/examples','scripts/launcher'];
const files=['package.json','package-lock.json','tsconfig.json','apps/web/index.html','apps/web/vite.config.ts',
 'apps/server/package.json','apps/worker/package.json','apps/web/package.json','packages/contracts/package.json','packages/examples/package.json',
 'scripts/build-launcher.zsh','scripts/build-agent-client.ts','scripts/build-zcode-transport.ts','scripts/build-zcode-usage.ts','scripts/backup.ts', 'scripts/cloud-backup-confirmation.mjs', 'scripts/cloud-backup-confirmation.d.mts', 'scripts/cloud-backup-policy.mjs', 'scripts/cloud-backup-policy.d.mts', 'scripts/cloud-backup-lifecycle.mjs', 'scripts/cloud-backup-envelope.mjs', 'scripts/cloud-backup-receiver.mjs', 'scripts/cloud-backup-transfer-profile.mjs', 'scripts/cloud-backup-restore-archive.py','scripts/account.ts','scripts/probe.ts','scripts/qoder-login.ts','scripts/device.ts','scripts/local-workspace.ts','scripts/local-workspace-dialog.ts',
 'scripts/qoder-offline-inspection.ts','scripts/qoder-bundle-audit.ts','scripts/browser-launcher.sh',
 'scripts/zcode-host-transport-entry.ts','scripts/zcode-usage-entry.ts','scripts/resolve-stable-service.mjs','scripts/resolve-stable-service.d.mts',
 'scripts/stable-service-lease.mjs','scripts/stable-service-lease.d.mts','scripts/launcher-runtime.mjs',
 'scripts/distribution/manifest.mjs','scripts/distribution/manifest.d.mts','scripts/distribution/runtime-pins.mjs','scripts/distribution/runtime-pins.d.mts',
 'scripts/distribution/mac-process-quiescence.mjs','scripts/distribution/mac-process-quiescence.d.mts',
 'scripts/distribution/stable-service-fence.mjs','scripts/distribution/stable-service-fence.d.mts',
 'scripts/distribution/mac/process-quiescence.c','scripts/distribution/mac/process-quiescence-helper.bin',
 'scripts/distribution/mac/preserve-file.c','scripts/distribution/mac/preserve-file.bin',
 'scripts/distribution/windows/file-preservation.cs','scripts/distribution/windows/file-preservation.ps1',
 'scripts/pilot-bundle.ts','启动协作台.command','设备端-Windows.cmd'];
// Exact reviewed publisher-built product executables; no generic .bin allowance.
const macProcessHelper='scripts/distribution/mac/process-quiescence-helper.bin';
const macProcessHelperSha256='0dad65a80c400875df08c14aa27b4fc4899521315d7b75b0bdf5d495a765efbe';
const macPreservationHelper='scripts/distribution/mac/preserve-file.bin';
const macPreservationHelperSha256='b668c85186260d48f8427f2100056aa2d4ee4b83cc5ed330a7013f065116fc3d';
const macPreservationSource='scripts/distribution/mac/preserve-file.c';
const macPreservationSourceSha256='a7cda2baea01ea6a05bf902bd71c23a5657ea83b68dd0499289a28a779507bd6';
const macProductHelpers=new Map([[macProcessHelper,macProcessHelperSha256],[macPreservationHelper,macPreservationHelperSha256]]);
// These are the exact static imports and file reads of the selected build entry.
// A deliberately small source fixture need not include that entry, but a bundle
// advertising it cannot borrow any input from the publisher's checkout.
function requiredClientBuildSources(paths:ReadonlySet<string>){
 if(!paths.has('scripts/build-agent-client.ts'))return;
 for(const path of ['apps/server/src/agent-client.mjs','apps/server/src/agent-client-mcp.mjs',
  'apps/server/src/agent-config-adapters.mjs','apps/server/src/agent-client-program.json',
  'apps/server/src/agent-config-windows-backend.mjs','apps/server/src/agent-config-windows.mjs',
  'packages/local-files/src/windows-preservation.mjs','scripts/distribution/windows/file-preservation.cs','scripts/distribution/windows/file-preservation.ps1',
  'packages/local-files/src/preserve-file.mjs','packages/local-files/src/windows-private-storage.mjs',
  'packages/local-files/src/windows-powershell.mjs',macPreservationSource,macPreservationHelper,'package-lock.json'])
  if(!paths.has(path))throw Error(`缺少接入程序构建来源：${path}`);
}
const extensions=/(?:\.(?:ts|tsx|js|mjs|json|py|css|html|svg|png|webp|ico|md|swift|plist)|\.d\.mts)$/i;
const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
const safePath=(p:string)=>p.length<=500&&!p.includes('\\')&&!p.startsWith('/')&&p.split('/').every(s=>s&&s!=='.'&&s!=='..'&&!s.startsWith('.'));
const manifestSchema=z.object({format:z.literal('relay-pilot-source'),version:z.literal(1),createdAt:z.string().datetime(),
 files:z.array(z.object({path:z.string().refine(safePath),size:z.number().int().nonnegative().max(2*1024*1024),sha256:z.string().regex(/^[a-f0-9]{64}$/)}).strict()).max(2000)}).strict();

async function regularFile(path:string){
 const st=await lstat(path);if(!st.isFile()||st.isSymbolicLink()||st.size>2*1024*1024)throw Error('发行文件类型或大小无效');
 const handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
 try {const actual=await handle.stat();if(actual.ino!==st.ino||actual.dev!==st.dev)throw Error('发行期间文件已替换');return await handle.readFile();}finally{await handle.close();}
}
async function checkParents(root:string,path:string){
 let current=root;
 for(const part of path.split('/').slice(0,-1)){current=join(current,part);const st=await lstat(current);if(!st.isDirectory()||st.isSymbolicLink())throw Error('发行路径不能经过符号链接');}
}
async function tree(root:string,path:string,all:string[]){
 await checkParents(root,path);
 const full=join(root,path),st=await lstat(full);
 if(st.isSymbolicLink())throw Error('发行目录不能包含符号链接');
 if(st.isDirectory()){
  for(const name of (await readdir(full)).sort()){
   if(name.startsWith('.')||['node_modules','dist','__pycache__'].includes(name))continue;
   await tree(root,path?path+'/'+name:name,all);
  }
 }else if(st.isFile()&&extensions.test(path)){all.push(path);}else throw Error('发行目录含未支持的文件类型');
 if(all.length>2000)throw Error('发行文件数量超限');
}
const instructions=`# 同舟朋友内测源码包

这是程序源码，不含账号、密钥、聊天、成果、本机审批或验收证明。
设备文稿链路已实现，并通过本机双账号模拟流程；不是两台真实电脑验收。
协作服务目前只监听回环地址。跨机需要另行通过 HTTPS 部署关口，请勿映射4317端口或关闭来源校验。

## 首次准备

双机验收目标为Mac＋Windows，不限定两台Mac。需要Node.js 22.13以上及npm；当前实际测试仍在Apple Silicon Mac，Python3仅部分本机连接/测试需要，Windows执行端身份流程不依赖Python。
在本目录终端依次运行 npm ci、npm run build、npm start。安装依赖需联网，由用户主动执行，不自动安装Agent或购买套餐。
首次启动终端显示一次性初始化凭证，在网页建立账号；不要转发凭证。以后使用原账号。
可选Mac启动程序：已有Apple命令行开发工具时运行 npm run launcher:build，再双击启动协作台.app。
Mac 的 .app／.command 启动入口必须使用准确固定的官方 Node.js 24.16.0；启动及接续维护共用租约，状态不明时停止，不沿用预检查缓存的资料路径。源码包不自动下载运行环境；普通用户优先使用对应系统的准备安装包。

## 连接与资料

我的 AI → 添加连接：可选已有Agent或模型API。Agent可复制接入提示词或下载SKILL.md，交给对应桌面Agent协助登记。提供本源码目录和下载的tongzhou-connect.json的绝对路径即可；接入包只有5分钟有效，不上传Git或转发给别人。连接链接不携带身份票或安装器。
我的 AI → 我的设备：核对和管理自己的电脑。连接自助与换机用于后续检查。原生Agent需自己的官方CLI与登录；API需自己的Key。Windows不创建Mac默认连接，历史Mac连接保留但不用于Windows执行或额度查询。
Qoder和ZCode需本机专用部署及权限证据，本包不复制开发者的安装或登录目录，不承诺新机立即可执行。
偏好JSON不是账号/项目备份。项目数据迁移另走完整备份恢复，不要分享整个.local目录。

## 设备文稿试用

1. 我的 AI → 添加连接，选择Agent和昵称，复制提示词或下载SKILL.md，再生成并下载接入票JSON。提供源码目录与JSON的绝对路径，让Agent运行join；Windows命令前缀为npm.cmd --silent，Mac为npm --silent。
2. Agent返回8位核对码后暂停。本人在网页“我的设备”核对电脑并输入代码确认；领取身份及网页核对必须在5分钟内完成。明确告诉Agent网页已确认，再让它运行connect-finish，登记连接仍停用待检查，不授予执行权。
3. Agent登记后点“刷新我的连接”。继续运行 npm run device -- check；检查不发送任务正文，但可能联系官方认证或目录服务。旧人工pair/register流程仍兼容。
4. npm run device -- authorize：本机明确确认24小时文稿许可，固定模型及思考设置。共享项目另外在网页编辑连接授权。
5. npm run device -- execute：保持在线，仅领取该账号在网页确认的独立文稿、修订和只读审阅。没有自动队列或重试。

接入失败不自动重试：已有身份先运行npm --silent run device -- connect-status（Windows用npm.cmd），查看配对阶段；已经网页确认的身份可继续connect-finish，5分钟限制不再适用。仅从未登记且无任务记录的过期/取消配对，才可由本人在终端运行connect-reconcile核实归档，Agent不能代填确认。无法核实或已撤销的身份不覆盖，保留记录交维护核查。

## Windows准备

首次自行安装Node及依赖后，可双击设备端-Windows.cmd。窗口保留诊断，不自动安装、不申请管理员权限、不发模型任务。
先选权限检查，再配对、登记、保持在线。使用本机NTFS目录和Windows PowerShell 5.1，不支持UNC共享盘、FAT/exFAT或重解析路径。
身份/许可数据存到本机用户AppData/Local/Tongzhou/executor，使用Windows ACL，不把POSIX的chmod当Windows保护。
ACL仅允许本人、SYSTEM及系统管理员；不能保护已经控制本人账号的程序或管理员。不会改宽现有目录权限。
Windows首个原生入口为Codex。仅识别用户目录官方npm安装的原生codex.exe，核对版本、PE架构、安装元数据和SHA256；不运行任意PATH或.cmd包装器。桌面已登录不代表该CLI已安装，本包不安装或升级它。
登记后check只做无正文协议及受控配置检查；authorize/execute要求准确本机真机验收。acceptance的文稿、修订、只读审阅和明确中断四样本，每次单独确认模型调用；完成后重新check、authorize，默认思考之外暂不放行。失败留待核实标记，原Agent确认停止后运行acceptance-reconcile，不自动重试或登记成功。
证明绑定系统、CLI、当前源码策略、设备、连接及模型，Mac证据不能复用。本轮Windows代码只有合成及Mac回归证据，不能称已实机通过。

## HTTPS内测服务准备

服务默认local。friends需要用户自己确定可信HTTPS入口及证书，再设RELAY_SERVICE_MODE=friends、RELAY_PUBLIC_ORIGIN=https://实际域名（不加尾斜杠）、RELAY_TRUSTED_PROXY_IPS=127.0.0.1、RELAY_DATA_DIR=独立绝对目录后npm start。独立目录必须在正式.local外；不导入真实资料或复制旧服务账号。
后端仍仅监听127.0.0.1。TLS代理必须保留公开Host，覆盖X-Forwarded-Host、X-Forwarded-Proto=https及单一客户端IP的X-Forwarded-For，移除Forwarded，禁止客户端提供转发链。不能直接映射4317，不能使用通配来源。Cookie须经HTTPS；初次账号凭证只显示在服务端终端。
friends只使用已配对设备的文稿连接，关闭主机原生执行、主机登录检查、API配置、工程导入/本机测试及验收维护入口。配置准备和本机TLS合成验证不等于公网部署或真实跨机验收。
备份先停止该服务，RELAY_DATA_DIR指向内测独立目录再npm run backup。npm run restore -- 备份目录 不存在的新目录；恢复后重新登录/配对/检查/授权，不恢复待执行请求，不自动重跑未知运行。
回退先停止内测服务和配对设备执行器，保留数据与证据，撤销未用许可；旧源码从保留包恢复到另一个目录，不用旧版本直接打开新数据库。恢复备份只到新目录。再次开放前重新核对系统、CLI、策略和真实验收，不复制原许可。

重启设备端继续使用同一身份及有效许可，不重做登录。许可过期或实质配置改变时停用、重新检查和授权；恢复业务备份后设备身份及许可失效，必须重新配对。
npm run device -- approvals 可离线查看或撤销本地许可，撤销不等于外部进程已经停止。
异常结束先检查原Agent已结束，再运行 npm run device -- reconcile，由设备所有者明确核实；旧运行仍不可重跑。设备身份已撤销需原所有者登录平台核实，不能重新配对绕过未知状态。
代码、Plan、Goal、浏览器及会话续接没有在设备端开放；远程余额保持未知，不使用服务器的账号数据。
npm run device -- run 仅维护身份在线，不接收任务。

## 校验

依赖安装后可运行 npx tsx scripts/pilot-bundle.ts verify 本目录绝对路径。
清单只检查文件完整性，不是数字签名；通过可信渠道取得源码包。
`;

export async function buildPilotBundle(source:string,outputParent:string){
 source=resolve(source);outputParent=resolve(outputParent);
 if(directories.some(d=>{const p=relative(join(source,d),outputParent);return !p.startsWith('..')&&!p.startsWith('/');}))throw Error('输出不能位于打包源码目录内');
 const selected:string[]=[];
 for(const dir of directories)await tree(source,dir,selected);
 for(const file of files){try{await lstat(join(source,file));selected.push(file);}catch(e:any){if(e.code!=='ENOENT')throw e;if(['package.json','package-lock.json','tsconfig.json','apps/web/index.html','apps/web/vite.config.ts'].includes(file))throw Error('缺少必需工程文件');}}
 requiredClientBuildSources(new Set(selected));
 const entries: {path:string;data:Buffer}[]=[];let total=0;
 for(const path of [...new Set(selected)].sort()){
  if(!safePath(path))throw Error('发行路径无效');
  await checkParents(source,path);
  const data=await regularFile(join(source,path));total+=data.length;if(total>50*1024*1024)throw Error('发行总大小超限');
  if(macProductHelpers.has(path)&&sha(data)!==macProductHelpers.get(path))throw Error('Mac产品程序摘要未通过核对');
  if(path===macPreservationSource&&sha(data)!==macPreservationSourceSha256)throw Error('Mac保存产品源码摘要未通过核对');
  if(/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|["'](?:sk-|sk_)[A-Za-z0-9_-]{24,}["']/.test(data.toString('utf8')))throw Error('源码中发现疑似密钥，拒绝打包');
  entries.push({path,data});
 }
 entries.push({path:'内测开始前请读.md',data:Buffer.from(instructions)});
 // Create a new directory only after all source files pass checks; no overwrite.
 await mkdir(outputParent,{recursive:true,mode:0o700});
 const destination=await mkdtemp(join(outputParent,'relay-pilot-'));
 const manifest=manifestSchema.parse({format:'relay-pilot-source',version:1,createdAt:new Date().toISOString(),files:entries.map(e=>({path:e.path,size:e.data.length,sha256:sha(e.data)}))});
 for(const e of entries){const path=join(destination,e.path);await mkdir(dirname(path),{recursive:true,mode:0o700});const h=await open(path,'wx',0o600);try{await h.writeFile(e.data);}finally{await h.close();}if(macProductHelpers.has(e.path))await chmod(path,0o755);else if(e.path.endsWith('.command')||e.path.endsWith('.sh')||e.path.endsWith('.zsh'))await chmod(path,0o700);}
 const handle=await open(join(destination,'release-manifest.json'),'wx',0o600);try{await handle.writeFile(JSON.stringify(manifest,null,2));}finally{await handle.close();}
 await verifyPilotBundle(destination);
 return {directory:destination,files:manifest.files.length,bytes:total};
}
export async function verifyPilotBundle(directory:string){
 directory=resolve(directory);
 if((await lstat(directory)).isSymbolicLink())throw Error('发行根目录不能是符号链接');
 const manifest=manifestSchema.parse(JSON.parse((await regularFile(join(directory,'release-manifest.json'))).toString()));
 const seen=new Set<string>();
 for(const f of manifest.files){
  if(seen.has(f.path))throw Error('清单路径重复');seen.add(f.path);
  let current=directory;for(const part of f.path.split('/').slice(0,-1)){current=join(current,part);if((await lstat(current)).isSymbolicLink())throw Error('清单目录不能是符号链接');}
  const data=await regularFile(join(directory,f.path));if(data.length!==f.size||sha(data)!==f.sha256)throw Error('发行文件校验失败');
  if(/\.bin$/i.test(f.path)&&(!macProductHelpers.has(f.path)||sha(data)!==macProductHelpers.get(f.path)))throw Error('发行清单含未经允许的二进制程序');
  if(f.path===macPreservationSource&&sha(data)!==macPreservationSourceSha256)throw Error('Mac保存产品源码摘要未通过核对');
  if(macProductHelpers.has(f.path)&&process.platform!=='win32'&&((await lstat(join(directory,f.path))).mode&0o777)!==0o755)throw Error('Mac产品程序执行权限不正确');
 }
 requiredClientBuildSources(seen);
 // Installed dependencies and build/runtime output are not source-package evidence.
 return {verifiedFiles:seen.size,signatureVerified:false};
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const [mode,path]=process.argv.slice(2);if(!path||!['build','verify'].includes(mode))throw Error('用法：pilot-bundle.ts build 输出父目录 | verify 源码包目录');
 console.log(JSON.stringify(mode==='build'?await buildPilotBundle(resolve(import.meta.dirname,'..'),path):await verifyPilotBundle(path),null,2));
}
