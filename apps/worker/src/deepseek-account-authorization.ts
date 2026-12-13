import {constants} from 'node:fs';
import {lstat, mkdir, mkdtemp, open, realpath, writeFile} from 'node:fs/promises';
import {spawn, type ChildProcess} from 'node:child_process';
import {createHash} from 'node:crypto';
import {isAbsolute, join, resolve} from 'node:path';
import {inspectDeepSeekNativeInstallation} from './deepseek-native-installation.js';
import {deepSeekAccountAuthorizationHostSource} from './deepseek-account-authorization-host.js';

const issuer = 'https://platform.deepseek.com';
export type DeepSeekAccountGrant = {issuer: typeof issuer; accountId: string; token: string};
export type DeepSeekAccountAuthorizationState = {state: 'starting' | 'waiting-browser' | 'closing' | 'closed' | 'failed'; authorizeUrl?: string};
export type DeepSeekAccountAuthorization = {
  snapshot(): DeepSeekAccountAuthorizationState;
  /** Private server-only result. Never serialize this to a browser or log. */
  result: Promise<DeepSeekAccountGrant>;
  cancel(): Promise<void>;
};
const failure = () => Error('DSH独立账号授权未完成，未改原登录或配置；不自动重试');
const uncertain = () => Error('DSH独立授权宿主退出待核实；未保存新凭据，不自动重试');
const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const exactKeys = (m: Record<string, unknown>, keys: string) => Object.keys(m).sort().join() === keys;
function publicUrl(value: unknown) {
  if (typeof value !== 'string' || value.length > 8192) throw failure();
  const u = new URL(value);
  if (u.origin !== issuer || u.pathname !== '/dsh/authorize' || u.username || u.password || u.hash) throw failure();
  return u.href;
}
async function privateDirectory(path: string) {
  if (!isAbsolute(path) || resolve(path) !== path || /[\x00-\x1f\x7f]/.test(path)) throw failure();
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.mode & 0o077 || stat.uid !== process.getuid?.() || await realpath(path) !== path) throw failure();
  return stat;
}
async function sourceBytes(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o022 || stat.size > 1024 * 1024 || await realpath(path) !== path) throw failure();
    const bytes = await file.readFile(), after = await file.stat(), named = await lstat(path);
    if (bytes.length !== stat.size || ['dev','ino','size','mtimeMs','ctimeMs','mode','nlink'].some(k =>
      stat[k as keyof typeof stat] !== after[k as keyof typeof after] || stat[k as keyof typeof stat] !== named[k as keyof typeof named])) throw failure();
    return bytes;
  } finally { await file.close(); }
}

/** Only a local owner-authorized server action may call start. Preparation has
 * no credential access, network or process. This is not an HTTP endpoint yet.
 * Use the signed installed official account service in an isolated home. No
 * desktop file, ambient credential, task plugin, model, or account auto-switch.
 */
export async function prepareDeepSeekAccountAuthorization(options: {privateRoot: string; timeoutMs?: number; expectedAccountId?: string}, dependencies: {
  inspectInstallation?: typeof inspectDeepSeekNativeInstallation; spawn?: typeof spawn;
} = {}) {
  const timeout = options.timeoutMs ?? 300000;
  if (!Number.isSafeInteger(timeout) || timeout < 1000 || timeout > 600000) throw failure();
  if(options.expectedAccountId !== undefined && !/^[^\s\x00-\x1f\x7f]{1,256}$/.test(options.expectedAccountId)) throw failure();
  const root = options.privateRoot, rootStat = await privateDirectory(root);
  const inspect = dependencies.inspectInstallation ?? inspectDeepSeekNativeInstallation;
  const installation = await inspect();
  const source = deepSeekAccountAuthorizationHostSource(installation.runtimeRoot, timeout);
  const sourceFiles = [new URL('./deepseek-account-authorization.ts', import.meta.url),
    new URL('./deepseek-account-authorization-host.ts', import.meta.url)];
  const {fileURLToPath} = await import('node:url');
  const hashes = await Promise.all(sourceFiles.map(async u => sha(await sourceBytes(fileURLToPath(u)))));
  let used = false;
  return {
    installationFingerprint: installation.fingerprint,
    async start(): Promise<DeepSeekAccountAuthorization> {
      if (used) throw Error('DSH此授权申请已启动过，不重复执行'); used = true;
      const verify = async () => {
        const current = await privateDirectory(root), actual = await inspect();
        if (current.dev !== rootStat.dev || current.ino !== rootStat.ino || actual.fingerprint !== installation.fingerprint ||
          actual.executable !== installation.executable || actual.runtimeRoot !== installation.runtimeRoot || actual.archiveHash !== installation.archiveHash)
          throw failure();
        const now = await Promise.all(sourceFiles.map(async u => sha(await sourceBytes(fileURLToPath(u)))));
        if (JSON.stringify(now) !== JSON.stringify(hashes)) throw failure();
      };
      await verify();
      const path = await mkdtemp(join(root, 'authorization-')), home = join(path, 'home'), dsh = join(home, 'dsh'), script = join(path, 'authorize.mjs');
      await mkdir(home, {mode: 0o700}); await mkdir(dsh, {mode: 0o700});
      await writeFile(script, source, {mode: 0o600, flag: 'wx'});
      await verify();
      if (sha(await sourceBytes(script)) !== sha(source)) throw failure();
      const child = (dependencies.spawn ?? spawn)(installation.executable, ['--expose-internals', script], {
        cwd: path, env: {HOME: home, DSH_HOME: dsh, PATH: '/usr/bin:/bin', ELECTRON_RUN_AS_NODE: '1', DSH_TELEMETRY_DISABLED: '1'},
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      });
      return observeDeepSeekAccountAuthorization(child, timeout, verify, options.expectedAccountId);
    },
  };
}

/** Observe one owned child. A returned grant requires both a clean receipt and
 * actual exit 0, plus the unchanged signed installation. Lost/late messages do
 * not trigger another authorization attempt. Exported for fault-injection. */
export function observeDeepSeekAccountAuthorization(child: ChildProcess, timeoutMs: number,
  verify: () => Promise<void>, expectedAccountId?: string): DeepSeekAccountAuthorization {
  let state: DeepSeekAccountAuthorizationState = {state:'starting'}, ready = false, closed = false,
    cancelled = false, invalid = false, receipt = false, accountMismatch = false, grant: DeepSeekAccountGrant | undefined;
  let settle!: (v: DeepSeekAccountGrant) => void, reject!: (e: Error) => void;
  const result = new Promise<DeepSeekAccountGrant>((yes,no) => {settle=yes;reject=no;});
  void result.catch(() => {});
  let closeResolve!: () => void;
  const exit = new Promise<void>(yes => {closeResolve=yes;});
  const send = (kind: 'start' | 'cancel') => {
    if (child.connected) child.send({kind}, error => {if(error) invalid=true;});
    else invalid=true;
  };
  const stop = () => {
    if (closed) return;
    cancelled = true; grant = undefined; state = {state:'closing'}; send('cancel');
  };
  const timer = setTimeout(() => {invalid=true;stop();}, timeoutMs + 1000);
  // A hung helper is not declared closed. Stop only this owned helper and keep
  // the failure; no task/model process exists in this authorization host.
  const watchdog = setTimeout(() => {invalid=true;stop();if(!closed)child.kill('SIGTERM');}, timeoutMs + 12000);
  const abandoned = setTimeout(() => {invalid=true;grant=undefined;state={state:'failed'};reject(uncertain());}, timeoutMs + 22000);
  child.stderr?.on('data', () => {}); // Vendor errors can include private protocol details.
  child.on('error', () => {invalid=true;grant=undefined;state={state:'failed'};});
  child.on('message', raw => {
    try {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || JSON.stringify(raw).length > 16384 || closed || receipt) throw failure();
      const m = raw as Record<string,unknown>;
      if (m.kind === 'ready' && exactKeys(m,'kind') && !ready) {
        ready=true;
        if(cancelled)send('cancel'); else send('start');
      } else if (m.kind === 'waiting-browser' && exactKeys(m,'authorizeUrl,kind') && ready && !grant && !cancelled && !invalid) {
        state={state:'waiting-browser',authorizeUrl:publicUrl(m.authorizeUrl)};
      } else if (m.kind === 'authorized' && exactKeys(m,'accountId,issuer,kind,token') && ready && state.state === 'waiting-browser' && !grant && !cancelled && !invalid &&
        m.issuer === issuer && typeof m.accountId === 'string' && /^[^\s\x00-\x1f\x7f]{1,256}$/.test(m.accountId) &&
        typeof m.token === 'string' && /^[\x21-\x7e]{1,8192}$/.test(m.token)) {
        if(expectedAccountId !== undefined && m.accountId !== expectedAccountId){accountMismatch=true;throw failure();}
        grant={issuer,accountId:m.accountId,token:m.token};state={state:'closing'};
      } else if (m.kind === 'closed' && exactKeys(m,'clean,kind') && typeof m.clean === 'boolean') {
        receipt=m.clean;if(!m.clean)invalid=true;
      } else if (m.kind === 'failed' && exactKeys(m,'kind')) {invalid=true;stop();}
      else throw failure();
    } catch { invalid=true;stop(); }
  });
  child.once('close', (code,signal) => {
    closed=true;clearTimeout(timer);clearTimeout(watchdog);clearTimeout(abandoned);closeResolve();
    const captured=grant;grant=undefined;
    void (async () => {
      try {
        if (code !== 0 || signal || !receipt) throw uncertain();
        if (invalid || cancelled || !captured) throw failure();
        await verify();
        if(cancelled)throw failure();
        state={state:'closed'};settle(captured);
      } catch {
        state={state:'failed'};
        const error=code !== 0 || signal || !receipt ? uncertain() : failure();
        if(code===0&&!signal&&receipt)Object.assign(error,{dshAuthorizationClosed:true,...(accountMismatch?{code:'DSH_ACCOUNT_MISMATCH'}:{})});
        reject(error);
      }
    })();
  });
  return {snapshot:()=>({...state}), result, async cancel(){
    // Cancellation during final verification also prevents grant delivery.
    cancelled=true;grant=undefined;
    if(!closed)stop();
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{await Promise.race([exit,new Promise<never>((_yes,no)=>{timer=setTimeout(()=>no(uncertain()),15000);})]);}
    finally{clearTimeout(timer);}
  }};
}
