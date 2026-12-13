/** Fixed prepared-window entry. No npm, Agent driver, task or arbitrary command. */
import {constants, closeSync, fstatSync, lstatSync, openSync, readFileSync} from 'node:fs';
import {dirname, isAbsolute, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {connectInstallationSchema,connectResumeContextSchema,nativeDeviceConnectFrameSchema, type ConnectInstallation, type NativeDeviceConnectFrame} from '../packages/contracts/src/connection-onboarding.js';
import {assertDevicePrivateDirectory, assertDevicePrivateFile, ensureDevicePrivateDirectory} from '../apps/worker/src/device-private-storage.js';
import {DeviceOnboardingError, deviceConnectStatus, finishDeviceConnect, inspectDeviceConnectRegistration,
 deviceConnectFinishAttemptFilename, joinDeviceFromTicket, readDeviceConnectTicket} from '../apps/worker/src/device-onboarding.js';
import {DeviceCredentialFile} from '../apps/worker/src/device-credentials.js';
import {deviceServiceOrigin, type DeviceCredential} from '../apps/worker/src/device-client.js';
import {deviceConfirmationFilename as confirmationFile, DeviceConfirmationCacheError as ConfirmationCacheError,
  readDeviceConfirmationReceipt, saveDeviceConfirmationReceipt} from '../apps/worker/src/device-confirmation-cache.js';
import {windowsUserDataFolders} from '../apps/worker/src/windows-powershell.js';

export type NativeDeviceConnectCommand = 'connect-join' | 'connect-status' | 'connect-finish';
type Options = NonNullable<Parameters<typeof joinDeviceFromTicket>[2]> & {legacyDirectories?: string[]};
const metadataNames = ['device-identity.json', 'device-connect-intent.json', 'device-connect-attempt.json'];
function readConfirmation(directory: string, credential: DeviceCredential, status: Awaited<ReturnType<typeof deviceConnectStatus>>, clock: () => number) {
  const cache = readDeviceConfirmationReceipt(join(directory, confirmationFile), credential);
  if (!cache) return undefined; // Older identities have no recoverable code; never guess.
  if (cache.receipt.deviceId !== status.deviceId || cache.receipt.expiresAt !== status.expiresAt || Date.parse(cache.receipt.expiresAt) <= clock())
    throw new ConfirmationCacheError();
  return cache.receipt.confirmationCode;
}
function exists(path: string) {
  try {lstatSync(path); return true;} catch (error) {if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error;}
}
function ordinaryParents(path: string) {
  for (let at = path;; at = dirname(at)) {
    const stat = lstatSync(at);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new DeviceOnboardingError('storage');
    if (dirname(at) === at) break;
  }
}
function privateDirectory(path: string) {
  try {ordinaryParents(path); assertDevicePrivateDirectory(path);}
  catch {throw new DeviceOnboardingError('storage');}
}
function safeDirectory(raw: string) {
  if (!isAbsolute(raw) || raw.includes('\0') || raw.length > 4096) throw new DeviceOnboardingError('storage');
  return resolve(raw);
}
function privateJson(path: string, maxBytes: number): Record<string, unknown> {
  ordinaryParents(dirname(path));
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(fd); assertDevicePrivateFile(path, stat, maxBytes);
    const bytes = readFileSync(fd); if (bytes.length > maxBytes) throw Error('private record');
    assertDevicePrivateFile(path, stat, maxBytes);
    const value: unknown = JSON.parse(bytes.toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('private record');
    return value as Record<string, unknown>;
  } finally { closeSync(fd); }
}
/** The native dispatcher may suppress daily legacy discovery only for its
 * separate, private and exactly bound prepared trial. An environment flag on
 * its own cannot change identity recovery behaviour. No daily file is read. */
export function isPreparedIndependentConnect(storageParent: string, installation: ConnectInstallation | undefined, flag: string | undefined) {
  if (flag === undefined) return false;
  if (flag !== '1' || !installation) throw Error('independent context');
  const parent = safeDirectory(storageParent), root = dirname(parent);
  if (parent !== join(root, 'executor')) throw Error('independent context');
  privateDirectory(root);
  const marker = privateJson(join(root, 'independent-trial.json'), 1024);
  if (Object.keys(marker).length !== 3 || marker.format !== 'tongzhou-independent-trial' || marker.schemaVersion !== 1 || marker.port !== 4382)
    throw Error('independent context');
  const pointer = privateJson(join(root, 'current.json'), 4096);
  if (pointer.schemaVersion !== 1 || pointer.activationId !== installation.activationId || pointer.releaseId !== installation.releaseId || pointer.dataId !== installation.activationId)
    throw Error('independent context');
  const activation = privateJson(join(root, 'activations', installation.activationId + '.json'), 16384);
  if (activation.schemaVersion !== 1 || activation.dataId !== pointer.dataId ||
      (['activationId', 'releaseId', 'version', 'target', 'sourceHash'] as const).some(key => activation[key] !== installation[key]))
    throw Error('independent context');
  return true;
}
function frame(stage: NativeDeviceConnectFrame['stage'], message: string, details: Partial<NativeDeviceConnectFrame> = {}): NativeDeviceConnectFrame {
  return nativeDeviceConnectFrameSchema.parse({state: 'connect', stage, message, exitCode: 0, ...details});
}
const failures: Record<string, {code: NonNullable<NativeDeviceConnectFrame['diagnosticCode']>; message: string}> = {
  storage: {code: 'TZ_CONNECT_STORAGE', message: '私有设备目录检查未通过。请核对本机存储和系统组件；没有读取接入票、修改已有权限或发送配对申请。'},
  local: {code: 'TZ_CONNECT_LOCAL', message: '本机接入准备未完成。保留窗口和已有记录，请先查看接入状态；没有自动重试。'},
  ticket: {code: 'TZ_CONNECT_TICKET', message: '接入票的文件、格式或有效期未通过检查。尚未领取身份的票请从网页重新下载；没有发送配对申请。'},
  unsupported: {code: 'TZ_CONNECT_UNSUPPORTED', message: '这台电脑或所选 Agent 暂不支持接入。Windows 当前仅准备 Codex；没有发送配对申请。'},
  existing: {code: 'TZ_CONNECT_EXISTING', message: '已有设备身份，未重复配对或覆盖。请点“查看接入状态”；网页确认后可点“网页确认后完成登记”。'},
  pending: {code: 'TZ_CONNECT_PENDING', message: '上次接入结果尚未核实，未重复申请。先核对网页设备和旧票，保留接入记录，不能删除身份后重试。'},
  join: {code: 'TZ_CONNECT_JOIN', message: '接入申请未完成或结果待核实。先点“查看接入状态”并核对网页原设备；没有自动重试或启动 AI。'},
  finish: {code: 'TZ_CONNECT_FINISH', message: '登记未完成。请本人先在网页核对 8 位设备码并确认，再查看接入状态；没有启动 AI 或授予执行许可。'},
  status: {code: 'TZ_CONNECT_STATUS', message: '当前接入状态无法核实，请核对服务和网络。未修改身份、重复配对或自动启动 AI。'},
  cache: {code: 'TZ_CONNECT_CONFIRMATION_CACHE', message: '本机设备码回执未通过身份、有效期或完整性核对。已有身份已保留；请本人核实原配对，不猜测设备码、不删除身份或重新申请。'},
  context: {code: 'TZ_CONNECT_CONTEXT', message: '平台来源、Agent 或准确安装版本不一致，未自动登记。请保留原身份并核实所选平台和版本；不会沿用其他连接或重新配对。'},
  manual_required: {code: 'TZ_CONNECT_MANUAL_REQUIRED', message: '旧接入记录没有当前准确安装绑定，无法自动完成。请本人核实原设备、平台和 Agent 后使用准备窗口“网页确认后完成登记”。'},
  registration_pending: {code: 'TZ_CONNECT_REGISTRATION_PENDING', message: '上次连接登记结果尚未核实，未重复请求。请保留原记录并查看平台连接；不会删除记录、重新配对或自动重试登记。'},
};
function errorFrame(error: unknown, command: NativeDeviceConnectCommand): NativeDeviceConnectFrame {
  const fallback = command === 'connect-join' ? 'join' : command === 'connect-finish' ? 'finish' : 'status';
  const failure = failures[error instanceof ConfirmationCacheError ? 'cache' : error instanceof DeviceOnboardingError ? error.code : fallback] ?? failures[fallback]!;
  return frame('unverified', failure.message, {diagnosticCode: failure.code, exitCode: 1});
}

/** options are an internal transport seam for non-model synthetic acceptance. */
export async function runNativeDeviceConnect(command: NativeDeviceConnectCommand, storageParent: string,
  ticketPath?: string, options: Options = {}): Promise<NativeDeviceConnectFrame> {
  try {
    const installation=options.installation===undefined?undefined:connectInstallationSchema.parse(options.installation);
    if(options.expectedContext!==undefined&&command==='connect-status')throw new DeviceOnboardingError('context');
    const installed=installation?{installation}:{};
    const parent = safeDirectory(storageParent), directory = join(parent, 'executor-device');
    if (exists(parent)) privateDirectory(parent);
    const knownMetadata=[...metadataNames,confirmationFile,deviceConnectFinishAttemptFilename];
    const localMetadata = knownMetadata.some(name => exists(join(directory, name)));
    const legacy = options.legacyDirectories ?? [];
    if (legacy.length > 64 || legacy.some(raw => !isAbsolute(raw) || raw.includes('\0') || raw.length > 4096))
      throw new DeviceOnboardingError('storage');
    // Only exact known legacy locations are supplied by the verified dispatcher.
    // Detect presence without reading account/identity bodies or searching a tree.
    if (!localMetadata && legacy.some(raw => resolve(raw) !== directory && knownMetadata.some(name => exists(join(raw, name)))))
      return frame('unverified', '检测到旧版接入身份或待核实记录。请先在原设备与网页核实现有配对；本次未迁移、删除或另建身份。', {diagnosticCode: 'TZ_CONNECT_LEGACY_IDENTITY', exitCode: 1});
    if (command !== 'connect-join' && !localMetadata)
      return frame('not_joined', '尚未登记此设备。请从网页下载新的接入票，再点“选择接入票并登记”；不会自动申请。', {...installed,canAutoFinish:false});
    if (command === 'connect-join') {
      if (!ticketPath || !isAbsolute(ticketPath)) throw new DeviceOnboardingError('ticket');
      if (exists(directory)) privateDirectory(directory);
      if (exists(join(directory, 'device-identity.json'))) throw new DeviceOnboardingError('existing');
      if ([...metadataNames.slice(1), confirmationFile,deviceConnectFinishAttemptFilename].some(name => exists(join(directory, name)))) throw new DeviceOnboardingError('pending');
      try {ensureDevicePrivateDirectory(parent);} catch {throw new DeviceOnboardingError('storage');}
      const ticket = readDeviceConnectTicket(ticketPath, options.clock);
      const result = await joinDeviceFromTicket(ticketPath, directory, options);
      const credential = new DeviceCredentialFile(directory).load();
      if (deviceServiceOrigin(credential.origin) !== ticket.serviceOrigin) throw new ConfirmationCacheError();
      saveDeviceConfirmationReceipt(directory, credential, ticket.expiresAt, result.confirmationCode);
      return frame('awaiting_confirmation', '已取得设备码。请本人回网页“我的设备”核对电脑和 8 位码并确认；有准确版本绑定的 Agent 可查询确认结果后继续登记。尚未启动 AI 或授予执行许可。',
       {...installed,registrationIntent:{serviceOrigin:ticket.serviceOrigin,agent:ticket.agent,...installed},canAutoFinish:false,confirmationCode: result.confirmationCode});
    }
    privateDirectory(directory);
    if (command === 'connect-finish') {
      await finishDeviceConnect(directory, options);
      return frame('registered', '登记完成，请回网页刷新我的连接。连接仍需官方 CLI、登录、检查与执行许可；本次没有启动 Agent 或模型。', {...installed,canAutoFinish:false});
    }
    const result = await deviceConnectStatus(directory, options);
    if (result.state === 'revoked') return frame('revoked', '此设备身份已撤销，请另行核实维护。不会删除旧身份、重新配对或启动任务。');
    const registration=await inspectDeviceConnectRegistration(directory,options);
    const context={...installed,...(registration.registrationIntent?{registrationIntent:registration.registrationIntent}:{}),canAutoFinish:false};
    if(result.state==='active'){
      if(registration.registered)return frame('registered','已只读核实原连接登记。请回网页刷新；本次没有重复登记请求、启动模型或授予执行许可。',context);
      if(registration.canAutoFinish)return frame('confirmed','本人已在网页确认设备；来源、Agent 和当前安装版本已有准确绑定。Agent 可带相同 expectedContext 完成登记，无需你再次回传确认口令；查询本身未登记或授权。',{...context,canAutoFinish:true});
      const failure=failures[registration.reason??'manual_required']!;
      return frame('confirmed',failure.message,{...context,diagnosticCode:failure.code});
    }
    if (result.canConfirm && Date.parse(result.expiresAt) > (options.clock ?? Date.now)()) {
      const credential = new DeviceCredentialFile(directory).load(), code = readConfirmation(directory, credential, result, options.clock ?? Date.now);
      return frame('awaiting_confirmation', code ? '已恢复这台设备仍有效的核对码。请本人回网页“我的设备”核对并确认；没有重复申请、登记连接或恢复执行许可。' :
        '设备身份等待本人网页确认，但旧版没有可恢复的核对码。请核实原准备窗口和配对记录；不会猜码、重复申请或登记连接。', {...context,...(code ? {confirmationCode: code} : {})});
    }
    return frame('unverified', '待确认接入已失效。请本人核对并取消旧票，保留设备记录供恢复核实；不会删除身份或重新申请。', {diagnosticCode: 'TZ_CONNECT_PENDING', exitCode: 1});
  } catch (error) {return errorFrame(error, command);}
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let result: NativeDeviceConnectFrame;
  try {
    const [raw, ...args] = process.argv.slice(2);
    if (!['connect-join', 'connect-status', 'connect-finish'].includes(raw ?? '') ||args.length%2)throw Error('arguments');
    const fields=new Map<string,string>();
    const allowed=raw==='connect-join'?['--ticket','--expected-context']:raw==='connect-finish'?['--expected-context']:[];
    for(let at=0;at<args.length;at+=2){if(!allowed.includes(args[at]!)||fields.has(args[at]!))throw Error('arguments');fields.set(args[at]!,args[at+1]!);}
    if(raw==='connect-join'&&!fields.has('--ticket'))throw Error('arguments');
    const storage = process.env.RELAY_DEVICE_DATA_DIR;
    if (!storage) throw Error('storage');
    const legacy: unknown = process.env.RELAY_DEVICE_LEGACY_DIRS ? JSON.parse(process.env.RELAY_DEVICE_LEGACY_DIRS) : [];
    if (!Array.isArray(legacy) || legacy.some(path => typeof path !== 'string')) throw Error('legacy');
    const installation=process.env.RELAY_PREPARED_CONNECT_INSTALLATION?
     connectInstallationSchema.parse(JSON.parse(process.env.RELAY_PREPARED_CONNECT_INSTALLATION)):undefined;
    const isolated = isPreparedIndependentConnect(storage, installation, process.env.RELAY_PREPARED_CONNECT_ISOLATED);
    if (isolated && legacy.length) throw Error('independent context');
    const knownLegacy = isolated ? [] : [...legacy, join(process.cwd(), '.local', 'executor-device'),
      ...(process.platform === 'win32' ? [join(windowsUserDataFolders().local, 'Tongzhou', 'executor', 'executor-device')] : [])];
    const expectedRaw=fields.get('--expected-context');if(expectedRaw&&expectedRaw.length>4096)throw Error('arguments');
    const expectedContext=expectedRaw===undefined?undefined:connectResumeContextSchema.parse(JSON.parse(expectedRaw));
    result = await runNativeDeviceConnect(raw as NativeDeviceConnectCommand, storage, fields.get('--ticket'),
     {legacyDirectories:[...new Set(knownLegacy)],installation,expectedContext});
  } catch {
    result = frame('unverified', '接入入口参数或私有目录未通过核验。请从同舟准备窗口操作，保留已有接入记录；没有读取票或申请身份。', {diagnosticCode: 'TZ_CONNECT_ARGUMENTS', exitCode: 1});
  }
  process.stdout.write(JSON.stringify(result) + '\n');
  process.exitCode = result.exitCode;
}
