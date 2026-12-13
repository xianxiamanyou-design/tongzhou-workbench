import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { windowsPowerShell51Context, windowsPowerShell51ModulePrelude } from '../apps/worker/src/windows-powershell.js';

const entryPath = resolve('scripts/distribution/windows/开始使用-Windows.cmd');
const entryBytes = readFileSync(entryPath);
const entry = entryBytes.toString('ascii');

describe('Windows CMD entry source guardrails (cross-platform static evidence)', () => {
  it('uses ASCII and CRLF to avoid multibyte prompt parsing in CMD', () => {
    expect([...entryBytes].every((byte) => byte < 0x80), 'The CMD entry must be ASCII, without a UTF-8 BOM').toBe(true);
    expect(entry).toContain('\r\n');
    expect(entry.replace(/\r\n/g, '')).not.toMatch(/[\r\n]/);
  });

  it('provides a specific reason when the read-only storage audit stops the launcher', () => {
    for (const reason of ['UNTRUSTED_PARENT_RIGHTS', 'POWERSHELL_ERROR', 'APPDATA_OWNER', 'CURRENT_USER_ACCESS', 'REPARSE_PATH']) {
      expect(entry).toContain(reason);
    }
    // CMD's IF ERRORLEVEL N means >= N; both checks accept only zero,
    // including when a system executable terminates with a negative code.
    for (const label of ['unsafe_storage', 'unsafe_bootstrap', 'failed']) {
      expect(entry).toContain(`if errorlevel 1 goto ${label}\r\nif not errorlevel 0 goto ${label}\r\n`);
    }
    expect(entry).toContain('set "TZ_SID="');
  });
});

// These tests run the actual .cmd, icacls, Windows PowerShell, and system C#
// compiler. Skipping them on macOS/Linux is not Windows runtime evidence.
describe.runIf(process.platform === 'win32')('Windows native CMD entry smoke (temporary storage, no network or GUI)', () => {
  const windowsRoot = process.env.SystemRoot ?? 'C:\\Windows';
  const systemCmd = join(windowsRoot, 'System32', 'cmd.exe');
  const systemPowerShell = join(windowsRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const systemIcacls = join(windowsRoot, 'System32', 'icacls.exe');
  const systemCompiler = join(windowsRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const systemSid = 'S-1-5-18';
  const administratorsSid = 'S-1-5-32-544';
  const everyoneSid = 'S-1-1-0';

  function powershell(command: string, environment: NodeJS.ProcessEnv = process.env) {
    const context = windowsPowerShell51Context(environment);
    const result = spawnSync(context.binary, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', windowsPowerShell51ModulePrelude + '; ' + command], {
      encoding: 'utf8', env: context.env, timeout: 15000,
    });
    expect(result.error, result.stdout + result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
    return result.stdout.trim();
  }

  function fixture(extraRights: 'RX' | 'M') {
    for (const executable of [systemCmd, systemPowerShell, systemIcacls, systemCompiler]) {
      expect(existsSync(executable), 'Required Windows system executable: ' + executable).toBe(true);
    }
    // Hosted Windows can expose TEMP through an 8.3 alias (RUNNER~1). CMD
    // expands it to the long path; compare the same actual directory spelling.
    const temporaryRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'tongzhou-cmd-')));
    try {
      const appData = join(temporaryRoot, '合成 AppData');
      const packageRoot = join(temporaryRoot, '中文 空格 准备包');
      const bootstrapSource = join(packageRoot, 'bootstrap');
      mkdirSync(appData);
      mkdirSync(bootstrapSource, { recursive: true });
      const launcher = join(packageRoot, '开始使用-Windows.cmd');
      copyFileSync(entryPath, launcher);
      // The normal entry compiles and launches this fixture instead of the real
      // GUI/downloader. The marker proves Main ran and preserves its path arg.
      writeFileSync(join(bootstrapSource, 'Bootstrap.cs'), [
        'using System;',
        'using System.IO;',
        'internal static class Program {',
        '  static int Main(string[] args) {',
        '    if (args.Length != 1) return 12;',
        '    File.WriteAllText(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "started.txt"), Path.GetFullPath(args[0]));',
        '    return 0;',
        '  }',
        '}',
      ].join('\r\n'), 'utf8');

      const currentSid = powershell('[Security.Principal.WindowsIdentity]::GetCurrent().User.Value');
      expect(currentSid).toMatch(/^S-1-5-\d+(?:-\d+)*$/);
      // Alter only the synthetic AppData, never the real profile or any group.
      const acl = spawnSync(systemIcacls, [appData, '/inheritance:r', '/grant:r',
        `*${currentSid}:(OI)(CI)F`, `*${systemSid}:(OI)(CI)F`, `*${administratorsSid}:(OI)(CI)F`,
        `*${everyoneSid}:(OI)(CI)${extraRights}`,
      ], { encoding: 'utf8', timeout: 15000 });
      expect(acl.error, acl.stdout + acl.stderr).toBeUndefined();
      expect(acl.status, acl.stdout + acl.stderr).toBe(0);

      const environment: NodeJS.ProcessEnv = { ...process.env, SystemRoot: windowsRoot, LOCALAPPDATA: appData };
      for (const key of Object.keys(environment)) {
        if (key.toUpperCase().startsWith('TZ_')) delete environment[key];
      }
      return { temporaryRoot, appData, packageRoot, launcher, currentSid, environment };
    } catch (error) {
      rmSync(temporaryRoot, { recursive: true, force: true });
      throw error;
    }
  }

  function runEntry(launcher: string, environment: NodeJS.ProcessEnv) {
    // /s /c requires the outer pair of quotes for a quoted batch-file path.
    // Pass them verbatim; Node's executable-argument escaping is not CMD syntax.
    return spawnSync(systemCmd, ['/d', '/s', '/c', `""${launcher}""`], {
      encoding: 'utf8', windowsVerbatimArguments: true, env: environment,
      input: '\r\n', timeout: 45000,
    });
  }

  it('allows another SID with only RX on the parent and excludes it from the compiled bootstrap directory', () => {
    const test = fixture('RX');
    try {
      const launched = runEntry(test.launcher, test.environment);
      expect(launched.error, launched.stdout + launched.stderr).toBeUndefined();
      expect(launched.status, launched.stdout + launched.stderr).toBe(0);

      const children = readdirSync(test.appData);
      expect(children).toHaveLength(1);
      expect(children[0]).toMatch(/^Tongzhou-bootstrap-\d+-\d+-\d+$/);
      const compiledDirectory = join(test.appData, children[0]);
      expect(existsSync(join(compiledDirectory, 'Tongzhou-Setup.exe'))).toBe(true);
      expect(existsSync(join(compiledDirectory, 'compiler.log'))).toBe(true);
      // File identity proves the launcher passed the exact same directory even
      // when Windows represents one ancestor with an 8.3 alias or other case.
      const started = statSync(realpathSync.native(readFileSync(join(compiledDirectory, 'started.txt'), 'utf8')), { bigint: true });
      const requested = statSync(realpathSync.native(test.packageRoot), { bigint: true });
      expect(started.isDirectory()).toBe(true);
      expect(started.ino).toBeGreaterThan(0n);
      expect(started.ino).toBe(requested.ino);
      expect(started.dev).toBe(requested.dev);

      const inspected = JSON.parse(powershell([
        "$acl=Get-Acl -LiteralPath $env:TZ_TEST_INSPECT_PATH;",
        "$rules=@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) | ForEach-Object {",
        '  [pscustomobject]@{sid=$_.IdentityReference.Value; type=$_.AccessControlType.ToString(); rights=$_.FileSystemRights.ToString(); inherited=$_.IsInherited}',
        '});',
        '[pscustomobject]@{protected=$acl.AreAccessRulesProtected; rules=$rules} | ConvertTo-Json -Depth 4 -Compress',
      ].join(' '), { ...test.environment, TZ_TEST_INSPECT_PATH: compiledDirectory })) as {
        protected: boolean;
        rules: { sid: string; type: string; rights: string; inherited: boolean }[];
      };
      expect(inspected.protected).toBe(true);
      expect(inspected.rules.map((rule) => rule.sid).sort()).toEqual([test.currentSid, systemSid, administratorsSid].sort());
      expect(inspected.rules.some((rule) => rule.sid === everyoneSid)).toBe(false);
      for (const rule of inspected.rules) {
        expect(rule.type).toBe('Allow');
        expect(rule.rights).toBe('FullControl');
        expect(rule.inherited).toBe(false);
      }
    } finally { rmSync(test.temporaryRoot, { recursive: true, force: true }); }
  }, 60000);

  it('rejects another SID with Modify rights before creating children or compiler output', () => {
    const test = fixture('M');
    try {
      expect(readdirSync(test.appData)).toEqual([]);
      const launched = runEntry(test.launcher, test.environment);
      expect(launched.error, launched.stdout + launched.stderr).toBeUndefined();
      expect(launched.status, launched.stdout + launched.stderr).toBe(1);
      expect(launched.stdout).toContain('UNTRUSTED_PARENT_RIGHTS');
      expect(readdirSync(test.appData)).toEqual([]);
    } finally { rmSync(test.temporaryRoot, { recursive: true, force: true }); }
  }, 60000);
});
