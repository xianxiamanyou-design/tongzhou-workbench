import { z } from 'zod';

export const connectAgentSchema = z.enum(['codex', 'hermes', 'qoder-cn', 'zcode']);
export type ConnectAgent = z.infer<typeof connectAgentSchema>;
const connectionName = z.string().trim().min(1).max(60).refine(value => !/[\p{Cc}\p{Cf}]/u.test(value));
// An origin is a destination, never executable instructions or a secret URL.
const serviceOrigin = z.string().max(300).refine(value => {
  try {
    const url = new URL(value);
    const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    return !url.username && !url.password && !url.search && !url.hash && url.pathname === '/' &&
      (url.protocol === 'https:' || (url.protocol === 'http:' && local)) && value === url.origin;
  } catch { return false; }
}, '连接地址必须是 HTTPS 来源；本机回环可以使用 HTTP');

/** Public identity of an already verified installation, never an executable path. */
export const connectInstallationSchema = z.object({
  releaseId: z.string().regex(/^[a-z0-9][a-z0-9.-]{0,99}$/),
  version: z.string().max(100).regex(/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9][a-zA-Z0-9.-]*)?$/),
  target: z.enum(['darwin-arm64', 'darwin-x64', 'win32-x64']),
  sourceHash: z.string().regex(/^[a-f0-9]{64}$/),
  activationId: z.guid(),
}).strict();
export type ConnectInstallation = z.infer<typeof connectInstallationSchema>;
export const connectRegistrationIntentSchema = z.object({
  serviceOrigin, agent: connectAgentSchema, installation: connectInstallationSchema.optional(),
}).strict();
export const connectResumeContextSchema = connectRegistrationIntentSchema.extend({installation: connectInstallationSchema}).strict();
export type ConnectResumeContext = z.infer<typeof connectResumeContextSchema>;
export function sameConnectInstallation(left: ConnectInstallation, right: ConnectInstallation): boolean {
  return (['releaseId', 'version', 'target', 'sourceHash', 'activationId'] as const).every(key => left[key] === right[key]);
}

export interface ConnectionOnboardingView {
  platform: 'darwin' | 'win32' | 'linux' | 'other';
  arch: string;
  serviceMode: 'local' | 'friends';
  serviceOrigin: string;
  nativeHostAvailable: boolean;
  supportedDeviceAgents: ConnectAgent[];
  modelApiAvailable: boolean;
  /** A local service started by the verified platform preparation window. UI hint only. */
  preparedDeviceConnectAvailable?: boolean;
}
export const nativeDeviceConnectFrameSchema = z.object({
  state: z.literal('connect'),
  stage: z.enum(['awaiting_confirmation', 'confirmed', 'registered', 'not_joined', 'unverified', 'revoked']),
  confirmationCode: z.string().regex(/^[A-F0-9]{8}$/).optional(),
  message: z.string().min(1).max(500).refine(value => !/[\p{Cc}\p{Cf}]/u.test(value)),
  diagnosticCode: z.enum(['TZ_CONNECT_STORAGE', 'TZ_CONNECT_LOCAL', 'TZ_CONNECT_TICKET', 'TZ_CONNECT_UNSUPPORTED',
    'TZ_CONNECT_EXISTING', 'TZ_CONNECT_PENDING', 'TZ_CONNECT_JOIN', 'TZ_CONNECT_FINISH', 'TZ_CONNECT_STATUS',
    'TZ_CONNECT_LEGACY_IDENTITY', 'TZ_CONNECT_ARGUMENTS', 'TZ_CONNECT_CONFIRMATION_CACHE',
    'TZ_CONNECT_CONTEXT', 'TZ_CONNECT_MANUAL_REQUIRED', 'TZ_CONNECT_REGISTRATION_PENDING']).optional(),
  installation: connectInstallationSchema.optional(),
  registrationIntent: connectRegistrationIntentSchema.optional(),
  canAutoFinish: z.boolean().optional(),
  exitCode: z.number().int().min(0).max(255),
}).strict().superRefine((frame, context) => {
  if (frame.confirmationCode && frame.stage !== 'awaiting_confirmation')
    context.addIssue({code: 'custom', message: '设备码只能用于待确认接入'});
  if (frame.canAutoFinish && (frame.stage !== 'confirmed' || frame.exitCode !== 0 || !frame.installation ||
      !frame.registrationIntent?.installation || !sameConnectInstallation(frame.installation, frame.registrationIntent.installation)))
    context.addIssue({code: 'custom', message: '自动登记必须绑定已确认身份与当前准确安装'});
});
export type NativeDeviceConnectFrame = z.infer<typeof nativeDeviceConnectFrameSchema>;
export const deviceConnectRequestSchema = z.object({agent: connectAgentSchema, name: connectionName}).strict();
export const deviceConnectTicketSchema = deviceConnectRequestSchema.extend({
  version: z.literal(1),
  serviceOrigin,
  pairingId: z.guid(),
  pairingToken: z.string().regex(/^[a-f0-9]{64}$/),
  expiresAt: z.string().datetime(),
}).strict();
export type DeviceConnectTicket = z.infer<typeof deviceConnectTicketSchema>;
export function assertCurrentConnectTicket(raw: unknown, clock: () => number = Date.now): DeviceConnectTicket {
  const ticket = deviceConnectTicketSchema.parse(raw), until = Date.parse(ticket.expiresAt), now = clock();
  if (until <= now || until > now + 6 * 60_000) throw Error('接入包已过期或有效期不符合要求，请在网页重新生成');
  return ticket;
}

type ConnectionPromptContext = Pick<ConnectionOnboardingView, 'platform' | 'serviceOrigin' | 'preparedDeviceConnectAvailable'> & {agent: ConnectAgent};

function preparedAgentDiscovery(platform: ConnectionOnboardingView['platform']): string {
  const location = platform === 'win32'
    ? '用系统 KnownFolder（[Environment]::GetFolderPath("LocalApplicationData")）取得当前用户目录，再拼接 Tongzhou/workbench；不写死 C 盘，不使用下载文件夹猜测安装位置。固定 Node 位于该根目录 runtimes/node-v24.16.0-win-x64/node.exe。'
    : platform === 'darwin'
      ? '只检查当前用户 ~/Library/Application Support/Tongzhou/workbench。按真实芯片选择 runtimes/node-v24.16.0-darwin-arm64/bin/node 或 runtimes/node-v24.16.0-darwin-x64/bin/node，不猜测其他版本。'
      : '先核对 Agent 所在系统。自动定位目前仅覆盖 Mac 和 Windows x64；Linux 网页服务不代表 Agent 也运行在 Linux。';
  return `自动定位既有准备版：${location}\n` +
    `只读检查该根目录的 current.json，严格验证 releaseId 为安全目录名、activationId/dataId 为匹配 UUID；仅读取准确 activations/<activationId>.json、releases/<releaseId>/release-manifest.json 和 prepared.json 的版本元数据。路径不能逃出根目录、经过符号链接或重解析点；不得读取业务数据库、设备凭据、账号、Key 或其他私人文件，也不递归搜索磁盘。\n` +
    `核对本人的可信发行来源 https://github.com/xianxiamanyou-design/tongzhou-workbench，准确版本、目标系统、sourceHash、官方 Node 24.16.0（https://nodejs.org/dist/v24.16.0/）、发行文件哈希及已准备回执。清单自报哈希不等于发行者身份；无法确认来源或字节不一致时停止，不能执行未知程序。准备版分支仅执行已核验 release 内 source/scripts/distribution/control.mjs，不运行其他包、候选目录或 PATH 上的 Node/npm。\n` +
    `在该 release 的 source 目录，用已核验固定 Node、参数数组或当前终端的正确路径引用调用：<固定Node> <准确control.mjs> connect-status --root <本人安装根> --runtime <同一固定Node>。现有控制入口会再次核对当前启用记录、完整源码、固定 Node 和执行依赖；不要直接执行 device-connect-native.ts 或自行设置设备目录环境变量绕过它。调用前仅清理子进程的 NODE_、LD_、DYLD_、SSL_CERT_、NPM_CONFIG_、RELAY_、TZ_ 和 OPENSSL_CONF/OPENSSL_MODULES 注入变量，保留系统目录及用户 HTTP_PROXY/HTTPS_PROXY/NO_PROXY；不修改全局环境。\n` +
    `保存首次 connect-status 安全帧中的 installation（releaseId/version/target/sourceHash/activationId），与此提示指定的 serviceOrigin 和 agent 组成无凭据 expectedContext。只接受上述准确字段，不取浏览器 origin、不改用另一安装或之后的新版本；没有 installation 的旧入口只能人工继续。\n` +
    `只有安全帧为 not_joined、exitCode=0，并且当前票有效时，才把命令改为 connect-join，额外传 --ticket <本人提供的接入票绝对路径> 和 --expected-context <保存的expectedContext JSON参数>，只执行一次。使用参数数组或正确引用的单一JSON参数；不将字段当Shell命令。票正文只交给既有接入程序读取验证，不打印、拼进命令或上传。先做安装定位与状态检查，最后才让我生成5分钟票，避免准备环境时耗尽票期限。已有身份或状态不明不得 join。\n`;
}

function connectRecoveryInstructions(): string {
  return `按实际阶段继续：先核对返回的 registrationIntent.serviceOrigin/agent 与此提示完全相同，installation 与首次保存的准确安装五个字段完全一致。awaiting_confirmation 仅在返回准确8位码时展示给我，必须由我亲自在网页核对电脑与码；不能代为确认或用浏览器/接口绕过。\n` +
    `在当前前台接入会话等待我核对时，可每5秒运行一次同一入口 connect-status，只读等待最多5分钟且不超过原票的网页核对期限；我要求停止、已过期、网络错误、未知状态或绑定变化时立即停止。此等待不后台常驻，不自动重试 join。确认由服务端状态证明，无需我回来说“网页已确认配对”。\n` +
    `confirmed 只证明网页已确认身份，不证明连接已登记；只有 exitCode=0、canAutoFinish=true 且 registrationIntent/installation 全部与保存的 expectedContext 相同，才自动运行一次同一入口 connect-finish --expected-context <原expectedContext JSON参数>。完成入口自身会再次核验来源、Agent、版本与本人网页批准，不只相信提示词或我说的“确认”。registered 才报告登记完成，仍待检查和许可；查询已经登记的记录不重复POST。\n` +
    `canAutoFinish=false、缺少绑定、TZ_CONNECT_MANUAL_REQUIRED/TZ_CONNECT_CONTEXT 或 TZ_CONNECT_REGISTRATION_PENDING 都不能自动完成；说明准确原因并保留本人窗口入口。旧源码和旧接入记录仍须本人核实后手动完成，不能补写新版本绑定或沿用其他Agent凭据。\n` +
    `失败先运行同一入口 connect-status 一次只读核对，不重复 join。受控入口的 state=error 也须报告 stage/diagnosticCode/childStarted/exitCode；preflight、childStarted=false 只说明这一次登记子进程未启动，不证明设备无旧身份，也不允许再次 join。childStarted=true、unverified 或缺少这些字段时均按结果待核实保留现场，不能凭错误提示重新申请。unverified、revoked、未知阶段、无码或状态查询失败均保留现场；TZ_CONNECT_LEGACY_IDENTITY/TZ_CONNECT_EXISTING 表示已有身份，TZ_CONNECT_PENDING 表示旧接入待核实，TZ_CONNECT_STORAGE/TZ_CONNECT_LOCAL 表示本机准备问题，不能用删身份或新票绕过。仅报告阶段、固定 TZ_CONNECT 诊断码、安全中文提示与进程退出码；不输出原始 stderr、私有路径、票正文或凭据，不能只说“失败待核实”。超时保留原进程状态，不自动杀进程、重试或 connect-reconcile。\n`;
}

export function connectionAgentPrompt(context: ConnectionPromptContext): string {
  const origin = serviceOrigin.parse(context.serviceOrigin), agent = connectAgentSchema.parse(context.agent);
  const introduction = `请帮我把本人这台电脑的 ${agent} 登记到同舟平台 ${origin}。本次只登记设备与连接，不调用模型执行任务。先用你已有的终端和只读文件工具自动定位及诊断，能做的步骤请直接完成，不让我查找源码目录；工具不足时说明当前停在哪一步。\n\n` +
    `上述服务来源由同舟提供，不要替换成浏览器当前 origin、其他本机网页或猜测的云服务器地址。127.0.0.1只指 Agent 所在电脑；跨设备须先有可达的 HTTPS 与准确受信证书，无需先购买域名，不跳过 TLS 校验。\n\n`;
  const prepared = preparedAgentDiscovery(context.platform) + '\n' + connectRecoveryInstructions();
  const manual = `人工入口保留：使用原来的“同舟准备与启动”窗口，先点“查看接入状态”；尚未登记时才生成并下载 tongzhou-connect.json，点“选择接入票并登记”，亲自选择文件。取得8位码后回网页核对；网页已确认后点“网页确认后完成登记”。我无需提供源码目录或配置全局 npm。工具不足、来源无法核验或旧版保护不兼容时使用此入口，不自行改装或修补版本。\n`;
  const boundaries = `领取身份及网页核对均须在5分钟有效期内完成；网页核对后的登记不受该期限限制。已有身份或结果未知时先核实，不重新配对。安装软件、登录或修改全局配置须本人另行明确同意；不读其他 Agent 账号或凭据。连接登记不安装 CLI、不授予模型、项目或任务执行权；桌面版不证明官方CLI可用，Windows实际执行仍需真机验收。不要把票正文、配对token或凭据复制到聊天、日志、Git或第三方服务。`;
  if (context.preparedDeviceConnectAvailable) return introduction + prepared + '\n' + manual + '\n' + boundaries;
  const npm = context.platform === 'win32' ? 'npm.cmd --silent' : 'npm --silent';
  return introduction + prepared + '\n' +
    `未发现既有准备版时，只读检查你已打开的当前工作目录，或本人已明确提供的目录；package.json.name 必须是 relay-workbench，并存在 scripts/device.ts 和 join/connect-status/connect-finish 入口。不要搜索 Downloads、磁盘或其他项目。不是同舟目录或依赖未就绪时，使用完整准备包和原准备窗口，不要求我寻找私有 source，不自动安装。\n` +
    `源码方式仅限这个已核实目录：先运行 ${npm} run device -- connect-status。首次无身份时可能返回 TZ_CONNECT_STATUS；这不证明尚未申请，只能用 lstat 检查准确默认设备目录的 device-identity.json、device-connect-intent.json、device-connect-attempt.json、device-confirmation-code.json 是否存在（不读内容）。Mac 默认是该源码 .local/executor-device；Windows 是系统 LocalApplicationData/Tongzhou/executor/executor-device。只有这些记录均不存在、没有其他待核实进程且本人提供有效票时，运行一次 ${npm} run device -- join --ticket <接入包绝对路径>。报错或任何记录存在则先核实，不换目录试 join。\n` +
    `源码入口缺少上述已验证安装绑定，不自动沿用准备版的 expectedContext。返回8位码后，等我亲自网页确认并明确表示“网页已确认配对”，再运行 ${npm} run device -- connect-finish；不能代填 connect-reconcile 的人工确认。源码路径与准备版路径互不替换，也不能把平台服务的运行环境当成本机已安装状态。\n\n` + manual + '\n' + boundaries;
}

export function connectionSkillMarkdown(context: Partial<ConnectionPromptContext> = {}): string {
  if (context.platform && context.serviceOrigin && context.agent) return `---\nname: tongzhou-connect\ndescription: 自动定位本人既有同舟安装并登记已有Agent；单次申请、人工设备核对，保留状态诊断和准备窗口入口。\n---\n\n# 同舟设备接入\n\n` + connectionAgentPrompt({platform: context.platform, serviceOrigin: context.serviceOrigin, agent: context.agent, preparedDeviceConnectAvailable: context.preparedDeviceConnectAvailable}) + '\n';
  if (context.preparedDeviceConnectAvailable) return `---\nname: tongzhou-connect\ndescription: 帮助用户通过同舟准备窗口登记本人设备与已有Agent；保留人工设备码核对，不安装软件、不调用模型。\n---\n\n` +
    `# 同舟准备窗口接入\n\n` +
    `此平台已由完整准备包启动。使用原来的“同舟准备与启动”窗口，不要求全局 npm、源码路径或搜索私有安装目录。窗口使用已核验的准确版本及固定 Node。\n\n` +
    `1. 用户在“我的 AI → 添加连接”选择Agent并生成5分钟接入票，下载 tongzhou-connect.json。提醒用户亲自点准备窗口“选择接入票并登记”，选择下载的JSON；不要打开、输出或转发票正文、配对token、身份凭据，不搜索私人目录。\n` +
    `2. 窗口显示8位设备核对码后暂停，必须由人类在网页“我的设备”核对并确认；不能用浏览器或接口代为确认。\n` +
    `3. 只有用户明确表示“网页已确认配对”，才提醒用户点击窗口“网页确认后完成登记”。连接仍待检查和授权，不安装或登录CLI，不调用模型。\n` +
    `4. 未返回设备码时报告准备窗口的固定TZ_CONNECT诊断码、中文提示与退出码。先点“查看接入状态”，不自动重试、归档、删除或重复配对。旧版身份须先人工核实，不能悄悄另建身份。\n\n` +
    `领取身份和网页核对均须在5分钟内完成，网页确认后完成登记不受该期限限制。已领取或结果未知时不得要求重新生成票绕过阻止。真实任务、官方CLI、登录与许可分别处理；Windows不继承Mac证明。接入票和链接不提供执行授权，不修改全局环境。\n`;
  return `---\nname: tongzhou-connect\ndescription: 使用用户明确提供的同舟源码目录和短时接入包，登记本人设备与已有Agent；不安装软件、代为登录或授权模型任务。\n---\n\n` +
    `# 同舟设备接入\n\n` +
    `用户应在同舟“我的 AI → 添加连接”选产品并下载 tongzhou-connect.json，提供该文件和同舟源码目录的绝对路径。包含短时一次性身份票；不把包正文或任何认证文件写入聊天、Git、日志或第三方服务，不扫描私人目录。\n\n` +
    `在指定目录核对 package.json.name 为 relay-workbench、存在 scripts/device.ts 和 join/connect-finish 命令。缺少源码或依赖时报告；缺CLI不阻止身份登记，但检查和执行前必须准备。安装、登录或全局配置修改需要用户明确同意。Windows用 npm.cmd --silent，其余支持系统用 npm --silent，正确引用用户路径。让join验证文件，不打开并输出包正文。\n\n` +
    `先按系统选择命令前缀：Windows为 npm.cmd --silent，其余支持系统为 npm --silent。下文 <npm> 必须替换成这个前缀。\n\n` +
    `1. 运行 <npm> run device -- join --ticket <接入包绝对路径>，仅登记设备身份。未返回8位码时，报告同舟固定安全诊断码、提示及退出码，不仅写“失败待核实”；不转发其他原始错误/私有路径/凭据，不修改全局PowerShell配置。\n` +
    `2. 返回8位设备核对码后暂停，让人类在“我的设备”核对并确认。不能代为确认，也不能用浏览器或接口绕过。\n` +
    `3. 仅当用户明确表示“网页已确认配对”，运行 <npm> run device -- connect-finish 登记票指定Agent与昵称。仅收到核对码或一般性的“确认”不算网页确认。连接保持禁用、待检查。\n\n` +
    `领取身份及网页核对均须在5分钟期限内完成；网页核对完成后，connect-finish 不受该期限限制。过期且尚未领取身份时，才让用户重新生成；已有身份时用 <npm> run device -- connect-status 只读查询接入阶段。不覆盖或删除旧身份，网络失败不自动重试。connect-reconcile 仅由本人在设备终端核实后运行，Agent不能代填人工确认。\n\n` +
    `检查、Windows真实样本、执行许可和具体任务需分别确认。Windows当前只准备官方Codex CLI文稿、修订与只读审阅；桌面App不是CLI通过证明。远程必须HTTPS，回环地址仅在同一电脑使用。\n`;
}
