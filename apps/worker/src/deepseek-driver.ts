import { lstat, mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentConnection, AgentInfo } from '../../../packages/contracts/src/index.js';
import type { AgentDriver } from './drivers.js';
import type { Runtime, RuntimeContext } from './connectors.js';
import { readApiSecret } from './api-secrets.js';
import { readDeepSeekAccountSecret } from './deepseek-account-secrets.js';
import { DeepSeekAcpRuntime } from './deepseek-acp-runtime.js';
import { prepareDeepSeekNativeLauncher } from './deepseek-native-launcher.js';
import { deepSeekModelSelectionSchema } from './deepseek-selected-provider.js';
import { DEEPSEEK_CONTROLLED_ACP_VERSION } from './deepseek-acp-profile.js';

export const DEEPSEEK_QUOTA_GROUP = 'deepseek-owner-selected-account';
export interface DeepSeekDriverDependencies {
  prepareLauncher?: typeof prepareDeepSeekNativeLauncher;
  readSecret?: typeof readApiSecret;
  readAccountSecret?: typeof readDeepSeekAccountSecret;
}
class InspectionComplete extends Error {}

/** A connection-scoped driver. No automatic desktop account discovery, model
 * switch or credential access at construction. The core owns authorization,
 * candidate acceptance and immutable versions; this driver owns one runtime. */
export function createDeepSeekDriver(root: string, connection: AgentConnection,
  dependencies: DeepSeekDriverDependencies = {}): AgentDriver {
  if (connection.agent !== 'deepseek-harness' || connection.deviceLocalConnectionId || connection.deviceId !== 'local-mac')
    throw Error('DSH需要本机准确连接，不能借用远端设备或其他Agent');
  const config = deepSeekModelSelectionSchema.parse(connection.deepseek);
  if (connection.defaultModel !== config.model || connection.quotaGroup !== DEEPSEEK_QUOTA_GROUP)
    throw Error('DSH所选模型或额度归组与连接不一致，未切换账号');
  const selection = Object.freeze(config);
  const prepare = async () => {
    const directory = join(root, 'dsh-native');
    await mkdir(directory, {mode: 0o700, recursive: true});
    const stat = await lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) || stat.uid !== process.getuid?.())
      throw Error('DSH私有目录不是当前用户独占的真实目录，未读取凭据');
    return (dependencies.prepareLauncher ?? prepareDeepSeekNativeLauncher)({
      privateRoot: await realpath(directory), selection,
      resolveCredential: async id => {
        if (id !== selection.credentialId) throw Error('DSH凭据引用发生变化');
        let secret:string;
        if(selection.provider==='deepseek-account'){
          if(!connection.deepseekAccount)throw Error('此原连接尚未绑定独立账号授权，请重新授权；未读取桌面凭据');
          secret=await (dependencies.readAccountSecret??readDeepSeekAccountSecret)(root,id,{ownerId:connection.ownerId,...connection.deepseekAccount});
        }else secret=await (dependencies.readSecret??readApiSecret)(root,id);
        return { id, provider: selection.provider, secret };
      },
    });
  };
  let checked: {cwd: string; fingerprint: string; info: AgentInfo} | undefined;
  let checking: Promise<NonNullable<typeof checked>> | undefined;
  const inspect = async (cwd: string) => {
    if (checking) throw Error('DSH本次检查正在进行，不重复建立会话');
    checking = (async () => {
      const work = await realpath(cwd);
      const launch = await prepare();
      const runtime = new DeepSeekAcpRuntime(launch.connect, launch.binding, {control: 10000, prompt: 1000, cancel: 1000});
      let session: string | undefined, expected = false;
      try {
        await runtime.start({cwd: work, taskKind: 'document', role: 'develop', model: selection.model,
          verificationFingerprint: launch.binding.fingerprint, input: '',
          session: async id => { session = id; throw new InspectionComplete('DSH无正文检查结束'); },
          event: () => { throw Error('DSH检查不应收到任务输出'); },
          tool: async () => { throw Error('DSH检查不允许任务工具'); },
        });
      } catch (error) {
        // A cleanup failure replaces this exact sentinel with UncertainRunError.
        // It must never establish a successful inspection.
        if (!(error instanceof InspectionComplete)) throw error;
        expected = true;
      }
      if (!expected || !session) throw Error('DSH无正文协议或退出检查未完成');
      const info: AgentInfo = {id: 'deepseek-harness', name: 'DeepSeek Harness',
        version: DEEPSEEK_CONTROLLED_ACP_VERSION, model: selection.model, provider: selection.provider,
        available: true, protocol: true, quotaGroup: DEEPSEEK_QUOTA_GROUP,
        detail: '独立无正文会话与受控工具通过；模型为所有者明确选择，真实认证、额度与任务能力仍待验收',
        checkedAt: new Date().toISOString(), capabilities: {tools: true, cancel: false, reconcile: false}};
      return {cwd: work, fingerprint: launch.binding.fingerprint, info};
    })();
    try { checked = await checking; return checked.info; }
    catch (error) { checked = undefined; throw error; }
    finally { checking = undefined; }
  };
  const prepared = async (cwd: string, model?: string, effort?: string) => {
    if (model && model !== selection.model || effort) throw Error('DSH只能使用当前明确选定的模型与配置，不自动更换');
    if (!checked || checked.cwd !== await realpath(cwd)) throw Error('请先完成此DSH连接的独立无正文检查');
    const current = await prepare();
    if (current.binding.fingerprint !== checked.fingerprint) { checked = undefined; throw Error('DSH检查后程序或配置变化，请重新检查'); }
    return {model: selection.model, controlledTools: true, loadedInstructions: [], verificationFingerprint: current.binding.fingerprint};
  };
  return {
    id: 'deepseek-harness', quotaGroup: DEEPSEEK_QUOTA_GROUP, inspect,
    prepare: prepared,
    models: async cwd => {
      await prepared(cwd);
      return {models: [{id: selection.model, name: selection.model}],
        modelSource: '所有者固定选择；未宣称已获取完整供应商目录或验证余额'};
    },
    runtime: (_root, fingerprint) => {
      let active: DeepSeekAcpRuntime | undefined, cancelled = false, started = false;
      const runtime: Runtime = {
        async start(ctx: RuntimeContext) {
          if (started) throw Error('DSH本次运行已启动，不自动重复'); started = true;
          if (!fingerprint || ctx.verificationFingerprint !== fingerprint || ctx.model !== selection.model)
            throw Error('DSH运行缺少准确检查身份或所选模型');
          if (cancelled) return {output: '', stopped: true};
          const launch = await prepare();
          if (launch.binding.fingerprint !== fingerprint) throw Error('DSH程序或配置已变化，未发送正文');
          active = new DeepSeekAcpRuntime(launch.connect, launch.binding);
          if (cancelled) await active.cancel();
          return active.start(ctx);
        },
        async cancel() { cancelled = true; await active?.cancel(); },
        close() { cancelled = true; active?.close(); },
      };
      return runtime;
    },
  };
}
