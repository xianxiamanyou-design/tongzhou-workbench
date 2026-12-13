/** Maintenance-only, platform-specific releases. Never packages runtime data. */
import { lstat, mkdir, open, readdir, chmod } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalFiles, parseReleaseManifest, releaseLimits, releasePath, releaseRegularFile, releaseSourceHash, sha256, verifyPackage,
  type ReleaseTarget, type ReleaseManifest } from './manifest.mjs';
import { runtimePins } from './runtime-pins.mjs';
import { platformZip } from './archive.js';
import {createWebArtifact,parseWebArtifactContract,requiresWebArtifact,verifyWebArtifact,webArtifactBytes,type WebArtifactInput} from './web-artifact.mjs';

export const sourceDirectories = ['apps/server/src', 'apps/worker/src', 'apps/web/src', 'apps/web/public', 'packages/contracts/src', 'packages/local-files/src', 'packages/examples', 'scripts/launcher', 'scripts/distribution'];
export const sourceFiles = ['package.json', 'package-lock.json', 'tsconfig.json', 'apps/web/index.html', 'apps/web/vite.config.ts',
  'apps/server/package.json', 'apps/worker/package.json', 'apps/web/package.json', 'packages/contracts/package.json', 'packages/examples/package.json',
  'scripts/build-launcher.zsh', 'scripts/backup.ts', 'scripts/cloud-backup-cycle.mjs', 'scripts/cloud-backup-cycle.d.mts', 'scripts/cloud-backup-cycle-configuration.mjs', 'scripts/cloud-backup-cycle-configuration.d.mts', 'scripts/cloud-backup-cycle-setup.mjs', 'scripts/cloud-backup-cycle-setup.d.mts', 'scripts/cloud-backup-notification.mjs', 'scripts/cloud-backup-notification.d.mts', 'scripts/cloud-backup-pull.mjs', 'scripts/cloud-backup-ssh-transport.mjs', 'scripts/cloud-backup-confirmation.mjs', 'scripts/cloud-backup-confirmation.d.mts', 'scripts/cloud-backup-policy.mjs', 'scripts/cloud-backup-policy.d.mts', 'scripts/cloud-backup-lifecycle.mjs', 'scripts/cloud-backup-envelope.mjs', 'scripts/cloud-backup-receiver.mjs', 'scripts/cloud-backup-transfer-profile.mjs', 'scripts/cloud-backup-restore-archive.py', 'scripts/account.ts', 'scripts/probe.ts', 'scripts/qoder-login.ts', 'scripts/device.ts','scripts/local-workspace.ts','scripts/local-workspace-dialog.ts', 'scripts/device-connect-native.ts',
  'scripts/qoder-offline-inspection.ts', 'scripts/qoder-bundle-audit.ts', 'scripts/migrate-native-policy-v2.ts', 'scripts/migrate-native-connections.ts', 'scripts/migrate-zcode-diagnostics.ts', 'scripts/zcode-publisher-source.ts', 'scripts/browser-launcher.sh', 'scripts/zcode-host-transport-entry.ts', 'scripts/build-zcode-transport.ts', 'scripts/build-zcode-host.ts',
  'scripts/zcode-usage-entry.ts', 'scripts/resolve-stable-service.mjs', 'scripts/resolve-stable-service.d.mts', 'scripts/stable-service-lease.mjs', 'scripts/stable-service-lease.d.mts', 'scripts/launcher-runtime.mjs', 'scripts/build-agent-client.ts',
  'scripts/distribution/mac/process-quiescence-helper.bin', 'scripts/distribution/mac/zcode-rescue-registration.bin', 'scripts/distribution/mac/preserve-file.bin', '启动协作台.command', '设备端-Windows.cmd'];
// This reviewed publisher-built libproc helper is a product input. Do not admit
// arbitrary binaries or private build helpers through an extension exception.
const macProcessHelper = 'scripts/distribution/mac/process-quiescence-helper.bin';
const macProcessHelperSha256 = '0dad65a80c400875df08c14aa27b4fc4899521315d7b75b0bdf5d495a765efbe';
const macRescueHelper='scripts/distribution/mac/zcode-rescue-registration.bin';
const macRescueHelperSha256='6a2533f5ae7ac5cf0bc09789e192c66ff31b57c107d8b89b50b827cef1a5b209';
const macPreservationHelper='scripts/distribution/mac/preserve-file.bin';
const macPreservationHelperSha256='b668c85186260d48f8427f2100056aa2d4ee4b83cc5ed330a7013f065116fc3d';
const macProductHelpers=new Map([[macProcessHelper,macProcessHelperSha256],[macRescueHelper,macRescueHelperSha256],[macPreservationHelper,macPreservationHelperSha256]]);
// Standalone Windows preservation remains an unvalidated source candidate.
// Admit only this reviewed script, without opening a general .ps1 exception.
const windowsPreservationSource='scripts/distribution/windows/file-preservation.ps1';
const extensions = /\.(?:ts|tsx|mts|js|mjs|json|py|css|html|svg|png|webp|ico|md|swift|plist|cs|c|cmd|sh|zsh|command)$/i;
const excluded = new Set(['node_modules', 'dist', '__pycache__']);
const VERSION = '0.3.0-preview.64';
const executable = (path: string) => macProductHelpers.has(path) || /\.(?:command|sh|zsh)$/.test(path);
type EntryFile = {path: string; sourcePath?: string; bytes?: Buffer; mode?: 0o644 | 0o755};
export type PackageOptions = {target: ReleaseTarget; version?: string; releaseId?: string; createdAt?: string; entryFiles: EntryFile[]; entrypoint: string;webArtifact?:WebArtifactInput};

async function sourceTree(source: string, path: string, selected: string[]) {
  releasePath(path);
  const stat = await lstat(join(source, path));
  if (stat.isSymbolicLink()) throw Error('发行源码不能含符号链接');
  if (stat.isDirectory()) {
    for (const name of (await readdir(join(source, path))).sort()) {
      if (name.startsWith('.') || excluded.has(name)) continue;
      await sourceTree(source, `${path}/${name}`, selected);
    }
  } else if (stat.isFile() && (extensions.test(path) || macProductHelpers.has(path) || path===windowsPreservationSource)) selected.push(path);
  else throw Error('发行源码含未支持的文件类型');
  if (selected.length > releaseLimits.files) throw Error('发行文件数量超限');
}
async function parents(source: string, path: string) {
  let current = source;
  for (const part of path.split('/').slice(0, -1)) {
    current = join(current, part);
    const stat = await lstat(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('发行路径不能经过符号链接');
  }
}
function secrets(bytes: Buffer) {
  if (/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|["'](?:sk-|sk_)[A-Za-z0-9_-]{24,}["']/.test(bytes.toString('utf8'))) throw Error('发现疑似凭据，拒绝发行');
}
/** Same small source whitelist as packaging; never scans caches or private data. */
export async function snapshotPlatformSource(source: string) {
  source=resolve(source);
  const root=await lstat(source);if(!root.isDirectory()||root.isSymbolicLink())throw Error('发行源码根目录无效');
  const selected:string[]=[];
  for(const directory of sourceDirectories){await parents(source,`${directory}/placeholder`);await sourceTree(source,directory,selected);}
  for(const path of sourceFiles) {
    try{await lstat(join(source,path));selected.push(path);}
    catch(error:any){if(error.code!=='ENOENT')throw error;if(['package.json','package-lock.json','tsconfig.json','apps/web/index.html','apps/web/vite.config.ts'].includes(path))throw Error('缺少必需工程文件');}
  }
  const entries:{path:string;bytes:Buffer;mode:number}[]=[];
  for(const path of [...new Set(selected)].sort()) {
    releasePath(path);await parents(source,path);
    const bytes=await releaseRegularFile(join(source,path));secrets(bytes);
    if(macProductHelpers.has(path)&&sha256(bytes)!==macProductHelpers.get(path))throw Error('Mac产品程序摘要未通过核对');
    entries.push({path:`source/${path}`,bytes,mode:executable(path)?0o755:0o644});
  }
  const files=canonicalFiles(entries.map(entry=>({path:entry.path,size:entry.bytes.length,sha256:sha256(entry.bytes),mode:entry.mode})));
  return {entries,sourceHash:releaseSourceHash(files)};
}
function firstUse(target: ReleaseTarget, version: string,prebuiltWeb=false) {
  const platform = target === 'win32-x64' ? 'Windows 64 位' : target === 'darwin-arm64' ? 'Mac Apple 芯片' : 'Mac Intel 芯片';
  return `# 同舟 ${version} · ${platform}

${version === '0.3.0-preview.64' ? '**C64 是独立测试候选，日常版 C63 与旧安装包继续保留。**本版改善聊天引用恢复、@Agent 键盘选择、紧凑消息操作和准备／启动窗口，并包含此前服务端、设备核实及备份恢复修复。请选择“独立试用新版”，使用新数据目录，不覆盖日常资料。由于执行与权限模块及锁定依赖有变化，原生 Agent 能力须按本版准确检查；旧连接和旧验收不会被改写为新版通过。本轮不新增模型调用，Windows／Intel Mac 首次安装、各 Agent 的新版真实任务仍须分别验证。域名仅分发本地安装包，没有开放云端聊天、项目或 Agent 服务。准确测试与未验证范围见 C64 发行说明。\n' : ''}
${version === '0.3.0-preview.63' ? '**C63 是对话布局与 Agent 接入范围改进版。**对话成为中央主体，输入框上缘可上下拖动；自己的 Agent 可在本人有权访问的项目中选择。新外部协作默认只读取本次工作选中的资料，好友权限、所有者确认和原件写回确认继续保留。旧连接可预览后调整范围，保留原身份。正式域名启用后须从正式网站确认一次接入，本地凭据不会自动发送到云端。Mac 的界面与原连接无正文检查已有记录，这不代表重新完成所有真实模型任务；Qoder 真实任务仍限验收，ZCode 无可用模型时保留配置，DSH 独立验收账号不会合并到日常账号。Windows／Intel Mac 实机和正式云端仍待分别验证。请选择“独立试用新版”并保留旧版；日常升级须走配套备份恢复流程。准确放行状态见发行说明。\n' : ''}
${version === '0.3.0-preview.62' ? '**C62 是独立试用候选。**新增 DeepSeek Harness 接入、官方账号独立授权与同机升级授权保留；继续保留原连接、模型和既有资料。DSH 0.2.1-rc.2／DeepSeek-V4.1-Flash 已在一台 Apple 芯片 Mac 的独立资料中完成真实文稿生成、修订和只读审阅。这不代表新账号、其他模型或所有系统已经验收；独立测试账号不会自动并入日常账号。请选择“独立试用新版”，使用新的专用目录，不覆盖原日常资料。原日常版和旧安装包继续保留；日常切换通过单独的备份恢复维护流程进行。DSH 的 Windows／Intel Mac、代码执行、停止与恢复仍未验证，正式云端与真实双机继续等待正式证书和本人验收。普通备份不携带账号凭据，换机仍须本人授权。准确版本、使用范围及待验项见本版本发行说明。\n' : ''}
${['0.3.0-preview.61','0.3.0-preview.61.1'].includes(version) ? '**C61 是独立试用候选，不是日常升级包。**包含统一聊天界面、本机工作副本和两步文稿接力候选。请选择“独立试用新版”，使用新的专用目录和测试账号，不接续、恢复或覆盖日常资料。Mac 日常继续使用 C48 执行底座＋C60 界面；旧 C48 安装包保留。接力的模拟通信、权限页面与原生发送前检查已通过，真实 Codex→Hermes 接力尚未完成；完整回归仍有一项停稳检查未通过，当前不放行日常切换。Windows 自动配置／原件写回、Intel Mac、正式云端及真实双机仍待验。包完整性不等于这些环境或任务通过。准确结果见本版本的 GitHub 发行说明。\n' : ''}
${version === '0.3.0-preview.61.1' ? '**C61.1 是启动器补丁。**Mac 现在支持菜单退出及 ⌘Q，并沿用准备中保护和服务正常停止流程；Windows 使用同一源码发行，未新增执行能力。原 C61 包和日常资料保留。\n' : ''}
${version === '0.3.0-preview.39' ? '**C39 是独立候选，当前 Mac 日常及推荐下载仍为 C38。**自动配置和背景图库已进入本包；当前新增接口的原生许可兼容迁移尚未完成。请保留 C38 和原资料，不用本包覆盖日常安装；先在独立测试安装中查看效果。Mac 已有两种实际客户端零模型检查，Qoder／ZCode 实际加载、Windows／Intel 真机安装和真实双机仍待验；ZCode 无订阅不通过重连解决。\n' : ''}
${version === '0.3.0-preview.40' ? '**C40 是后续补丁候选，保留原日常和旧安装包。**包含自动配置、个人背景图库、Qoder 自定义配置目录修复和准确 C38 连接维护工具。工具只推进独立副本中已审阅的准确身份，不授予新权限；须另行完成完整备份恢复、当前任务和实际安装验证，不能把维护检查当作日常版已升级。本人 Windows、Intel Mac、真实双机及 ZCode 厂商加载仍待验证；ZCode 无订阅不通过重连解决。具体放行结果以同版本发行说明为准。\n' : ''}
${version === '0.3.0-preview.41' ? '**C41 包含自动配置、个人背景图库、Hermes 网络兼容及 ZCode 明确诊断。**安装包默认打开本机工作台；正式云端仍等域名证书与本人建号。Mac 同机旧连接维护须按准确审阅和独立备份恢复进行，不复制旧任务许可；ZCode 没有可用模型时保持不可执行，不需要删除重连。Windows、Intel Mac、真实双机及厂商客户端完整修订交付分别验收，未验证环境以发行说明为准。请保留旧版和原资料。\n' : ''}
${version === '0.3.0-preview.42' ? '**C42 是“本地工作、云端协作”独立候选；日常与推荐下载仍为 C41。**新增本人选定文件的工作副本、TXT／Markdown共同编辑、固定快照、有限朋友授权与备份恢复确认候选。原件不会自动写回；必须本人在本机查看差异并确认，远端任务还须已采纳成果。代码、测试和Mac合成页面通过不等于真实Agent／Windows／云端2G容量已验收。请使用独立测试安装，不覆盖日常数据。正式域名证书、本人建号、非空自然备份日程和真实双机仍分别验收；未通过前不开放正式公网或自动迁移许可。\n' : ''}
${version === '0.3.0-preview.43' ? '**C43 是后续验证候选；日常与推荐版仍为 C41。**包含独立试用身份隔离、Mac设备执行身份核对、远端任务准入和旧授权收回修复，以及背景图库取消与清除修复。共同编辑、原件工作副本和有限授权沿用C42。请点击“独立试用新版”，选择专用文件夹，新建测试账号；网页使用4382端口，不能导入日常账号或设备资料。正式云端备份日程仍因容量和收尾验收关闭；真实客户端、Windows及云端结果见本版本发行说明，不把清单或模拟通过当作真机通过。\n' : ''}
${version === '0.3.0-preview.44' ? '**C44 是后续修复候选，日常与推荐版仍为 C41。**修复 Mac 准备包读取、依赖准备越界查找和短进度显示；设备执行在正文发送前等待会话身份保存确认。备份增加明确启用的分阶段容量与精确清理候选，未启用正式云端配置或日程。共同编辑、本机副本与有限授权沿用 C42/C43。请使用独立试用目录；真实 Agent、Windows、Intel Mac、正式云端及安装验收范围以本版发行说明为准。保留旧包和原资料，不用候选覆盖日常数据。\n' : ''}
${version === '0.3.0-preview.45' ? '**C45 是安装与配置边界修复候选，日常与推荐版仍为 C41。**网页在发行端构建，安装时核验固定产物，避免在用户电脑编译；缺失或变化会停止，不自动降级编译。运行及Qoder／ZCode工具桥接固定使用同舟配置，不读取任务目录的TypeScript配置。实际执行配置变化需重新核对受影响许可，保留原连接身份和历史；没有可用模型不通过重连解决。请使用独立试用目录，Mac、Windows、Intel及真实Agent的准确通过范围见本版发行说明；旧包与日常资料保持。\n' : ''}
${version === '0.3.0-preview.46' ? '**C46 是备份配置与运行检查候选，日常与推荐版仍为 C41。**补齐完整候选配置、无联网本机预检、可选失败提醒及Mac定时文件准备；准备文件不会安装、启用或替换现有日程。本机预检通过不等于服务器连接、恢复或自然日程已验收；现有云端与日常资料保持。安装、真实Agent及双机范围以本版说明为准。\n' : ''}
${version === '0.3.0-preview.47' ? '**C47 是 Agent 升级接续的源码候选，日常与推荐版仍为 C41。**候选切换、回退、发行者验证和旧 Host 迁移预检已补强；旧源码日常接续目前只开放准确预览，安全启动移交尚未完成，实际导入在写入前拒绝。合成检查不代表真实 Agent 任务通过。未完成真实连接、安装及恢复验证前，不更新日常工作台；准确范围以本版验证说明为准。\n' : ''}
${version === '0.3.0-preview.48' ? '**C48 是 Mac 更新检查修复候选，日常是否已切换以本版验证说明为准。**修正同一用户进程身份的核对，并区分内核确认已结束的进程与仍能工作的进程；不跳过仍在运行或无法核实的程序，不按名称忽略进程。保留原连接、成果、C41 日常资料与旧安装包；请使用独立试用目录。Windows、Intel Mac、新 ZCode Host、真实 Agent、正式云端及双机仍分别验收，不把安装包清单通过当作真机通过。\n' : ''}
${version === '0.3.0-preview.49' ? '**C49 是原连接检查与 ZCode 构建接线候选，Mac 日常及已发布下载保持 C48。**Hermes 检查使用受控握手取得版本；原选模型缺失时明确停止，不自动换模型；Qoder 仅更新指定连接。完整 ZCode Host 可在独立候选源码封存前构建，登记与执行许可分别核对，不因构建通过开放任务。真实 Host 启停、没有可用模型时的实际提示、Windows／Intel 和完整交付仍以本版验证记录为准。请保留旧版和原资料，先用独立试用目录。\n' : ''}
${version === '0.3.0-preview.50' ? '**C50 是 ZCode 组件启停与维护候选，Mac 日常及已发布下载保持 C48。**新旧登记使用同一发现规则；启动状态不明时停止再次启动，正常关闭须核对本次进程的实际结果。接入、登录、模型权益与真实任务分别验收，不把组件可启动等同于 Agent 可执行任务。请保留旧版和原资料，实际验证范围以本版说明为准。\n' : ''}
${version === '0.3.0-preview.51' ? '**C51 是封存组件升级接续的源码候选，Mac 日常及已发布下载保持 C48。**候选 Host 只读核对，保留原连接设置但不继承执行许可。旧数据目录专有的 ZCode 登记仍需专门维护迁移，会在停服围栏前停止升级、保留原版；不能把组件或合成数据检查当作真实任务和日常升级验收。实际通过范围以本版验证说明为准。\n' : ''}
${version === '0.3.0-preview.52' ? '**C52 是旧程序救援接续及本机工作副本入口的候选，Mac 日常及已发布下载保持 C48。**救援登记只写入新副本，不更改原目录或沿用执行许可；本机目录与文件仍需本人选择和确认。实际迁移、原生界面、Windows／Intel及真实Agent任务的准确通过范围以本版验证记录为准，请保留旧版和原资料。\n' : ''}
${version === '0.3.0-preview.53' ? '**C53 是人工文稿取回与写回接续的源码候选，尚未发行；Mac 日常及已发布下载仍为 C48。**已采纳人工文稿可准备到本机副本，不伪造AI运行；原件最终写回及Agent配置仍存在已复现的外部并发保存风险，修复前不放行日常更新。真实Mac救援发布和一个明确中断恢复样本已通过，不能代替原连接、Windows或正式云端交付验收。准确范围见C53验证说明。\n' : ''}
${version === '0.3.0-preview.54' ? '**C54 是并发保存保护的独立源码候选，尚未发行；Mac 日常及已发布下载仍为 C48。**Mac 原件写回和共享 Agent 配置使用保留实际文件、核对后不覆盖发布的流程；冲突及恢复副本需要本人核对，不会自动删除。Windows 尚缺实际验收的原生文件保护，相关自动写入明确停止，原件和副本保留。准确通过范围和未完成事项以 C54 验证说明为准，不能当作真实 Agent 或双机交付已通过。\n' : ''}
${version === '0.3.0-preview.55' ? '**C55 是保存中断恢复及 Windows 保护核心的独立源码候选，尚未发行；Mac 日常及已发布下载保持 C48。**Mac 显式恢复使用新的操作身份，保留旧记录和实际文件；恢复操作本身不明确时停止，不重复或反向恢复。Windows 保护源码尚未编译或通过 NTFS 实测，没有接入自动配置或原件写回。准确通过及未验范围见 C55 验证说明，不代表真实 Agent 或双机交付通过。\n' : ''}
${version === '0.3.0-preview.59' ? '**C59 是界面精修候选。**输入区、执行状态和固定版本对比沿用原有业务权限。组件与包完整性不能代替 Windows／Intel 实机、原生 Agent 或正式云端验收；准确范围以本次发行说明为准。\n' : ''}
${version === '0.3.0-preview.58' ? '**C58 是已采纳文稿取回列表的独立源码候选，尚未发行；Mac 日常及三个安装包保持 C48。**绑定本机目录前采纳的合法旧稿不会挡住其他合格文稿；版本损坏或授权失效仍不能取回。Windows 编译与 NTFS、真实 Agent 交付、原设备配对及正式云端验收尚待完成。\n' : ''}
${version === '0.3.0-preview.57' ? '**C57 是原连接授权调整的独立源码候选，尚未发行；Mac 日常及已发布下载保持 C48。**调整授权须由所有者在网页预览确认，保留原身份；旧 OAuth 授权须重新确认，未处理的任务不能绕过。Windows 编译与 NTFS、真实 Agent 交付、日常升级和云端验收仍按各自证据记录。\n' : ''}
解压后双击${target === 'win32-x64' ? '“开始使用-Windows.cmd”' : '“同舟准备与启动.app”'}。可放在普通本地磁盘的中文或含空格文件夹中；不要放在共享盘、链接目录或磁盘根目录，Windows 使用本机 NTFS。点击“准备并启动”后自动下载固定 Node.js 24.16.0、校验官方哈希、安装本版本依赖并${prebuiltWeb?'核验发行端已构建的网页，不在本机重新构建':'构建网页'}；无需手动输入命令，不修改系统 PATH、不安装或登录 Agent。失败保留诊断，等待你主动再次操作。

程序版本与账号、项目数据分开保存，默认位于 Mac 的 ~/Library/Application Support/Tongzhou/workbench 或 Windows 的 %LOCALAPPDATA%/Tongzhou/workbench。新版本先在独立目录准备与恢复核对，通过后才切换；旧程序和切换前的数据副本保留。升级失败可继续原版；“恢复上一版本”不会用旧程序打开新数据库。

本版已实现可核实同一台 Mac、系统用户和原安装目录的旧连接迁移：保留原连接身份、固定运行时与符合边界的配置；ZCode 的固定独立运行程序在新目录单独登记，原账号目录只作受控引用，不复制账号或旧运行状态。当前程序仍需核对新版兼容证据。四个 Agent 的本版真实调用结果以发行说明为准，不把迁移代码或包校验当作任务验收。旧预览和任务不会自动重试。备份恢复、回退、换机或旧安装身份无法核实时，需重新登录、配对与检查。API Key 与本机 Agent 登录不随业务备份迁移，安装包不含这些资料。

第一次使用在网页建立账号。Mac 已有旧源码安装可在启动窗口选择“接续旧工作台”查看准确原版本、资料和目标；C47 此入口暂时只预览，不导入或切换。选择“仅恢复旧数据”属于数据恢复，不能覆盖已有安装；恢复后须重新登录并检查连接。不要转发初始化凭证或整个数据目录。

进入网页“我的 AI → 添加 Agent”，勾选项目和操作，点击“授权并复制接入提示词”，把提示词交给对应 Agent。新外部协作入口会自动登记和检查，不用往返输入核对码；提示词首次领取有效15分钟，只交给你要接入的 Agent。它可以读取指定资料、领取你交付的文稿任务、回传进度和提交成果草稿；不会自动采纳，也不表示同舟已能后台启动它。支持远程 MCP 的客户端可使用 /api/mcp，通过同舟网页登录授权。

“由同舟主动调用”的设备执行入口仍使用原有准备与验收流程；旧版接入票及8位核对码作为兼容入口保留。已有桌面版不代表 CLI 已安装，Windows Codex 原生执行仍须真机验收，不继承 Mac 证明。厂商账号登录、信任确认和系统本人授权可能需要本人完成。登记和检查不调用模型；真实任务仍遵循平台确认和预算。

这是预览版本，Windows 本人真机安装／Agent 和真实跨设备任务、Intel Mac 真机仍待验收，不能继承 Apple 芯片 Mac 结果。ZIP 清单和 SHA-256 用于完整性核对，并非发行者数字签名；通过可信渠道获取本包。默认只开放本机网页，分别安装不会自动同步；另一台电脑需要一个共同可访问的服务地址。Mac 日常更新结果及完整未验范围见发行说明。
`;
}

/** Every release gets a fresh fixed directory and ZIP; existing versions never overwrite. */
export async function buildPlatformPackage(source: string, outputParent: string, options: PackageOptions) {
  source = resolve(source); outputParent = resolve(outputParent);
  const root = await lstat(source);
  if (!root.isDirectory() || root.isSymbolicLink()) throw Error('发行源码根目录无效');
  if (!(options.target in runtimePins)) throw Error('发行平台无效');
  for (const directory of sourceDirectories) {
    const location = relative(join(source, directory), outputParent);
    if (location === '' || !location.startsWith('..') && !isAbsolute(location)) throw Error('发行输出不能位于源码白名单内');
  }
  const snapshot=await snapshotPlatformSource(source),entries=snapshot.entries;
  const contract=entries.find(entry=>entry.path==='source/scripts/distribution/web-artifact-contract.json'),version=options.version??VERSION;
  let artifactHash:string|undefined;
  if(contract) {
    parseWebArtifactContract(JSON.parse(contract.bytes.toString('utf8')));
    if(!options.webArtifact||options.webArtifact.sourceHash!==snapshot.sourceHash)throw Error('本次源码需要匹配的预构建网页；请先在发行端构建，未生成可现场降级构建的安装包');
    const artifact=options.webArtifact;
    if(artifact.files.some(file=>!Buffer.isBuffer(file.bytes)))throw Error('预构建网页字节快照无效');
    const descriptor=createWebArtifact(snapshot.sourceHash,artifact.files.map(file=>({path:file.path,size:file.bytes.length,sha256:sha256(file.bytes)}))),bytes=webArtifactBytes(descriptor);
    artifactHash=sha256(bytes);entries.push({path:'prebuilt-web.json',bytes,mode:0o644});
    for(const file of artifact.files){secrets(file.bytes);entries.push({path:`prebuilt-web/${file.path}`,bytes:file.bytes,mode:0o644});}
  }else {
    if(requiresWebArtifact(version,options.releaseId))throw Error('本次版本必须声明预构建网页契约并提供准确产物；未生成可现场降级构建的安装包');
    if(options.webArtifact)throw Error('旧源码未声明预构建网页契约；不能混入新的网页产物');
  }
  for (const entry of options.entryFiles) {
    releasePath(entry.path);
    if (entry.path.startsWith('source/') || entry.path === 'release-manifest.json' || entry.path === 'prepared.json' || !!entry.sourcePath === !!entry.bytes) throw Error('启动文件来源或路径无效');
    if (entry.sourcePath) {
      const parent = await lstat(dirname(resolve(entry.sourcePath)));
      if (!parent.isDirectory() || parent.isSymbolicLink()) throw Error('启动文件目录不能是链接');
    }
    const bytes = entry.bytes ?? await releaseRegularFile(resolve(entry.sourcePath!));
    secrets(bytes); entries.push({path: entry.path, bytes, mode: entry.mode ?? 0o644});
  }
  entries.push({path: '开始前请读.md', bytes: Buffer.from(firstUse(options.target, version,!!artifactHash)), mode: 0o644});
  const files = canonicalFiles(entries.map(entry => ({path: entry.path, size: entry.bytes.length, sha256: sha256(entry.bytes), mode: entry.mode})));
  const sourceHash = releaseSourceHash(files), baseId=options.releaseId ?? `${version}-${options.target}-${sourceHash.slice(0, 12)}`;
  const releaseId=artifactHash?`${baseId}-w${artifactHash.slice(0,12)}`:baseId;
  const manifest = parseReleaseManifest({format: 'tongzhou-platform-release', schemaVersion: 1, releaseId, version, target: options.target,
    node: {...runtimePins[options.target]}, sourceHash, createdAt: options.createdAt ?? new Date().toISOString(), entrypoint: options.entrypoint, files});
  const folder = `Tongzhou-${releaseId}`, destination = join(outputParent, folder), zipPath = join(outputParent, `${folder}.zip`);
  await mkdir(outputParent, {recursive: true, mode: 0o700});
  if ((await lstat(outputParent)).isSymbolicLink()) throw Error('发行输出不能是链接');
  // Reserve the final name before writing; even incomplete attempts cannot replace an old release.
  await mkdir(destination, {mode: 0o700});
  for (const entry of entries) {
    const path = join(destination, entry.path);
    await mkdir(dirname(path), {recursive: true, mode: 0o755});
    const handle = await open(path, 'wx', entry.mode);
    try { await handle.writeFile(entry.bytes); } finally { await handle.close(); }
    await chmod(path, entry.mode);
  }
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
  const manifestHandle = await open(join(destination, 'release-manifest.json'), 'wx', 0o644);
  try { await manifestHandle.writeFile(manifestBytes); } finally { await manifestHandle.close(); }
  await verifyPackage(destination);
  await verifyWebArtifact(destination,manifest);
  const zip = platformZip([...entries, {path: 'release-manifest.json', bytes: manifestBytes, mode: 0o644}].map(entry => ({...entry, path: `${folder}/${entry.path}`})), manifest.createdAt);
  const zipHandle = await open(zipPath, 'wx', 0o600);
  try { await zipHandle.writeFile(zip); } finally { await zipHandle.close(); }
  return {directory: destination, zipPath, zipHash: sha256(zip), files: files.length, manifest};
}
export const buildPlatformRelease = buildPlatformPackage;

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, directory] = process.argv.slice(2);
  if (mode !== 'verify' || !directory) throw Error('核验用法：package.ts verify 解压后的发行目录');
  const {manifest} = await verifyPackage(directory);
  console.log(JSON.stringify({releaseId: manifest.releaseId, version: manifest.version, target: manifest.target, sourceHash: manifest.sourceHash, files: manifest.files.length, signatureVerified: false}, null, 2));
}
