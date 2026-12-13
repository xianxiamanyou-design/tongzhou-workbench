import { afterEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const calls = vi.hoisted(() => ({ spawnSync: vi.fn() }));
vi.mock('node:child_process', async importOriginal => ({ ...await importOriginal<typeof import('node:child_process')>(), spawnSync: calls.spawnSync }));
// A Windows drive path must not be converted to a POSIX cwd in this synthetic
// call test. Other paths remain real so ticket parsing still checks a real file.
vi.mock('node:path', async importOriginal => {
  const actual = await importOriginal<typeof import('node:path')>();
  return { ...actual, resolve: (...paths: string[]) => paths.length === 1 && /^[A-Za-z]:\\/.test(paths[0]) ? paths[0] : actual.resolve(...paths) };
});
vi.mock('../apps/worker/src/device-private-storage.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../apps/worker/src/device-private-storage.js')>();
  return { ...actual, windowsDevicePrivacyRequest: (path: string, operation: string) => JSON.stringify({ path, operation }) };
});
import { ensureDevicePrivateDirectory } from '../apps/worker/src/device-private-storage.js';
import { deviceOnboardingDiagnostic, joinDeviceFromTicket, readDeviceConnectTicket } from '../apps/worker/src/device-onboarding.js';
import { windowsPowerShell51Context,windowsUserDataFolders,windowsUserDataFoldersProgram } from '../apps/worker/src/windows-powershell.js';

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  calls.spawnSync.mockReset();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function parent() {
  const env = Object.freeze({ ...process.env, SystemRoot: 'D:\\中文 用户\\Windows 系统',
    PSModulePath: 'D:\\PS7\\Modules', PSMODULEPATH: 'D:\\duplicate', WinPSModulePath: 'D:\\saved' });
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' }, env: { value: env } }));
  return env;
}
function reply(value: unknown) { return { status: 0, signal:null, stdout: JSON.stringify(value), stderr: '', error: undefined }; }

it('system known-folder lookup ignores AppData guesses and never falls back after a timeout',()=>{
  const env=parent(),folders={local:'D:\\系统资料\\Local 中文',roaming:'E:\\系统资料\\Roaming 空格'};
  calls.spawnSync.mockReturnValue(reply(folders));
  expect(windowsUserDataFolders({...env,LOCALAPPDATA:'C:\\wrong',APPDATA:'C:\\wrong'})).toEqual(folders);
  const [binary,args,options]=calls.spawnSync.mock.calls[0];
  expect(binary).toBe(windowsPowerShell51Context(env).binary);
  expect(args).toEqual(['-NoLogo','-NoProfile','-NonInteractive','-Command',windowsUserDataFoldersProgram]);
  expect(options.timeout).toBe(10000);expect(options.windowsHide).toBe(true);
  calls.spawnSync.mockReturnValue({status:null,error:{code:'ETIMEDOUT'},stderr:'private-path-token',stdout:''});
  expect(()=>windowsUserDataFolders(env)).toThrow('未采用环境变量或用户目录猜测');
});

it('the private-storage spawn receives an isolated environment and preserves JSON path transport', () => {
  const env = parent(), path = 'D:\\中文 用户\\私有 设备', sid = 'S-1-5-21-100-200-300-1001';
  calls.spawnSync.mockReturnValue(reply({ filesystem: 'NTFS', currentSid: sid, ownerSid: sid, protected: true, reparse: false, directory: true,
    rules: [sid, 'S-1-5-18', 'S-1-5-32-544'].map(sid => ({ sid, type: 'Allow', rights: 2032127 })) }));
  expect(ensureDevicePrivateDirectory(path)).toBe(path);
  const [binary, args, options] = calls.spawnSync.mock.calls[0];
  expect(binary).toBe(windowsPowerShell51Context(env).binary);
  expect(args).not.toContain(path);
  expect(JSON.parse(options.input)).toEqual({ path, operation: 'ensure-directory' });
  expect(options.env).toEqual(windowsPowerShell51Context(env).env);
  expect(options.env).not.toBe(env);
  expect(env.PSModulePath).toBe('D:\\PS7\\Modules');
});

it('the downloaded-ticket spawn uses the same isolated environment for a Chinese and space file path', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tongzhou-ps-ticket-'))); roots.push(root);
  const path = join(root, '中文 接入票.json'), now = Date.now();
  const ticket = { version: 1, serviceOrigin: 'https://example.invalid', pairingId: randomUUID(), pairingToken: 'a'.repeat(64),
    expiresAt: new Date(now + 300000).toISOString(), agent: 'codex', name: '合成 Codex' };
  writeFileSync(path, JSON.stringify(ticket));
  const env = parent(); calls.spawnSync.mockReturnValue(reply({ ordinary: true, reparse: false }));
  expect(readDeviceConnectTicket(path, () => now)).toEqual(ticket);
  expect(calls.spawnSync).toHaveBeenCalledTimes(2);
  for (const [binary, args, options] of calls.spawnSync.mock.calls) {
    expect(binary).toBe(windowsPowerShell51Context(env).binary);
    expect(args).not.toContain(path);
    expect(JSON.parse(options.input)).toEqual({ path, operation: 'audit-file' });
    expect(options.env).toEqual(windowsPowerShell51Context(env).env);
    expect(options.env).not.toBe(env);
  }
  expect(readFileSync(path, 'utf8')).toBe(JSON.stringify(ticket));
});

it('a private-directory preflight failure reports no ticket read or claim and leaks no raw child output', async () => {
  parent();
  const token = 'synthetic-do-not-display-token';
  calls.spawnSync.mockReturnValue({ status: 1, stdout: '', stderr: token, error: undefined });
  const transport = vi.fn(async () => { throw Error('must not send a claim'); });
  const path = 'D:\\中文 用户\\不存在的票.json', directory = 'D:\\中文 用户\\私有 设备';
  let caught: unknown;
  try { await joinDeviceFromTicket(path, directory, { transport }); } catch (error) { caught = error; }
  const text = deviceOnboardingDiagnostic(caught, 'join');
  expect(text).toContain('TZ_CONNECT_STORAGE');
  expect(text).toContain('本次未读取接入票或发送配对申请');
  expect(text).not.toContain(token);
  expect(text).not.toContain(path);
  expect(transport).not.toHaveBeenCalled();
  expect(calls.spawnSync).toHaveBeenCalledTimes(1);
  expect(JSON.parse(calls.spawnSync.mock.calls[0][2].input).operation).toBe('ensure-directory');
});
