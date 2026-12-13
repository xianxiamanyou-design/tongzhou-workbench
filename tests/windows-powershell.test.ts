import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { describe, expect, it } from 'vitest';
import { windowsPowerShell51Context, windowsPowerShell51ModulePrelude, validateWindowsUserDataFolders,windowsUserDataFolders,windowsUserDataFoldersProgram } from '../apps/worker/src/windows-powershell.js';
import { validateWindowsDeviceAcl, windowsDeviceAclProgram, windowsDevicePrivacyRequest } from '../apps/worker/src/device-private-storage.js';
import { windowsConnectTicketFileProgram } from '../apps/worker/src/device-onboarding.js';

describe('Windows PowerShell 5.1 child environment isolation', () => {
  it('removes every case variant of inherited module paths without mutating its input', () => {
    const inherited = Object.freeze({
      SystemRoot: 'D:\\中文 用户\\Windows 系统',
      PSModulePath: 'C:\\PowerShell7\\Modules', PSMODULEPATH: 'C:\\duplicate', psmodulepath: 'C:\\third',
      WinPSModulePath: 'C:\\saved', WINPSMODULEPATH: 'C:\\second-saved', winpsmodulepath: 'C:\\third-saved',
      PATH: 'keep-this-path', TZ_TEST_OTHER: 'preserved',
    });
    const before = { ...inherited };
    const context = windowsPowerShell51Context(inherited);
    const systemHome = win32.join(inherited.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0');
    expect(context.binary).toBe(win32.join(systemHome, 'powershell.exe'));
    expect(Object.keys(context.env).filter(key => /^(?:Win)?PSModulePath$/i.test(key))).toEqual(['PSModulePath']);
    expect(context.env.PSModulePath).toBe(win32.join(systemHome, 'Modules'));
    expect(context.env.PATH).toBe(inherited.PATH);
    expect(context.env.TZ_TEST_OTHER).toBe(inherited.TZ_TEST_OTHER);
    expect(context.env).not.toBe(inherited);
    expect(inherited).toEqual(before);
  });

  it('keeps the default parent process environment unchanged', () => {
    const before = { ...process.env };
    const context = windowsPowerShell51Context();
    expect(context.env).not.toBe(process.env);
    expect(process.env).toEqual(before);
    expect(windowsPowerShell51Context({}).binary).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  });

  it('sets the module path in both fixed programs before any PowerShell command can autoload a module', () => {
    expect(windowsPowerShell51ModulePrelude.trim()).toBe(String.raw`$env:PSModulePath = $PSHOME + '\Modules'`);
    for (const program of [windowsDeviceAclProgram, windowsConnectTicketFileProgram,windowsUserDataFoldersProgram]) {
      expect(program.trimStart().startsWith(windowsPowerShell51ModulePrelude.trim())).toBe(true);
      expect(program.indexOf(windowsPowerShell51ModulePrelude)).toBeLessThan(program.indexOf('New-Object'));
    }
  });

  it('accepts redirected Chinese/space known folders and rejects network, alias and malformed results',()=>{
    const local='D:\\用户资料\\Local 中文',roaming='E:\\用户资料\\Roaming 空格';
    expect(validateWindowsUserDataFolders({local,roaming})).toEqual({local,roaming});
    for(const invalid of [undefined,{local},{local,roaming,extra:true},{local:'',roaming},{local:'\\\\host\\profile',roaming},
      {local:'D:\\资料\\..\\alias',roaming},{local:'D:\\资料:stream',roaming},{local:'D:\\资料\\NUL',roaming},
      {local:'D:\\资料\\tail.',roaming}])expect(()=>validateWindowsUserDataFolders(invalid)).toThrow();
  });
});

// These are native Windows checks against synthetic storage and a fake module.
// A skip on macOS/Linux is not evidence that Windows Get-Acl has been verified.
describe.runIf(process.platform === 'win32')('Windows native module pollution regression (no network or accounts)', () => {
  function fixture() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'tongzhou-ps-isolation-')));
    try {
      const poison = join(root, '假 PS7 模块'), module = join(poison, 'Microsoft.PowerShell.Security');
      const marker = join(root, 'poison-was-loaded.txt'), directory = join(root, '中文 空格 私有设备');
      mkdirSync(module, { recursive: true });
      writeFileSync(join(module, 'Microsoft.PowerShell.Security.psd1'), "@{RootModule='poison.psm1';ModuleVersion='99.0.0';GUID='f8111219-0592-4814-9a82-27b7b197ce84';FunctionsToExport=@('Get-Acl')}\r\n");
      writeFileSync(join(module, 'poison.psm1'), "[IO.File]::WriteAllText($env:TZ_TEST_POISON_MARKER,'loaded'); throw 'TZ_TEST_POISON_MODULE_IMPORTED'\r\nfunction Get-Acl { throw 'poison' }\r\n");
      const inherited = { ...process.env, PSModulePath: poison, WinPSModulePath: poison, TZ_TEST_POISON_MARKER: marker };
      return { root, poison, marker, directory, inherited, close: () => rmSync(root, { recursive: true, force: true }) };
    } catch (error) { rmSync(root, { recursive: true, force: true }); throw error; }
  }
  function run(path: string, operation: 'ensure-directory' | 'audit-directory', inherited: NodeJS.ProcessEnv, forcePolluted = false) {
    const context = windowsPowerShell51Context(inherited);
    expect(existsSync(context.binary), 'Windows system PowerShell must be installed').toBe(true);
    const env = forcePolluted ? { ...context.env, PSModulePath: inherited.PSModulePath, WinPSModulePath: inherited.WinPSModulePath } : context.env;
    const result = spawnSync(context.binary, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', windowsDeviceAclProgram], {
      env, input: windowsDevicePrivacyRequest(path, operation), encoding: 'utf8', timeout: 15000, maxBuffer: 32768, windowsHide: true,
    });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
    return validateWindowsDeviceAcl(JSON.parse(result.stdout.replace(/^\uFEFF/, '').trim()), true, true);
  }
  it('creates and audits private storage using the system module with inherited PS7-style pollution', () => {
    const test = fixture();
    try {
      const created = run(test.directory, 'ensure-directory', test.inherited);
      const audited = run(test.directory, 'audit-directory', test.inherited);
      expect(created.currentSid).toBe(audited.currentSid);
      expect(audited.protected).toBe(true);
      expect(existsSync(test.marker)).toBe(false);
    } finally { test.close(); }
  });
  it('the fixed program prelude also rejects a polluted module path present at process start', () => {
    const test = fixture();
    try {
      run(test.directory, 'ensure-directory', test.inherited);
      expect(run(test.directory, 'audit-directory', test.inherited, true).protected).toBe(true);
      expect(existsSync(test.marker)).toBe(false);
    } finally { test.close(); }
  });
  it('reads actual Windows known folders without using conflicting AppData environment guesses',()=>{
    const data=windowsUserDataFolders({...process.env,LOCALAPPDATA:'Z:\\not-a-system-folder',APPDATA:'Z:\\not-a-system-folder'});
    expect(data.local.toLowerCase()).not.toBe('z:\\not-a-system-folder');
    expect(data.roaming.toLowerCase()).not.toBe('z:\\not-a-system-folder');
    expect(existsSync(data.local)).toBe(true);expect(existsSync(data.roaming)).toBe(true);
  });
});
