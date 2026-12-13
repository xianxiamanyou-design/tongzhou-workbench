import { readFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
// The installed Node is not used to bootstrap Windows: these checks cover the
// no-Node source entry. C# compilation/runtime checks run only on actual Windows.
import { runtimePins } from '../scripts/distribution/runtime-pins.mjs';

const sourcePath = resolve('scripts/distribution/windows/Bootstrap.cs');
const source = readFileSync(sourcePath, 'utf8');
const entry = readFileSync(resolve('scripts/distribution/windows/开始使用-Windows.cmd'), 'utf8');
const lateCompilerCodes = ['CS0165', 'CS0012', 'CS0121', 'CS0103', 'CS1501', 'CS0411', 'CS0507', 'CS0246'] as const;
const lateHarnessStages = ['ENVIRONMENT', 'TICKET', 'FRAME', 'WINDOW', 'HANDLE', 'FIELDS', 'ZERO_START', 'ZERO_BOUND_WAIT', 'ZERO_RETAIN', 'ZERO_ALIVE', 'ZERO_EXIT', 'ZERO_EXIT_WAIT', 'ZERO_EXIT_CAPTURE', 'ZERO_NOTICE', 'ERROR_START', 'ERROR_RETAIN', 'ERROR_EXIT', 'ERROR_NOTICE', 'ERROR_RELEASE', 'DISPOSE_START', 'DISPOSE_LIVE', 'DISPOSE_EXIT', 'DISPOSE_NOTICE', 'DISPOSE_RELEASE', 'CLEANUP', 'SERIALIZE'] as const;
const lateBooleanDiagnostics = {
  liveChildRemainsPending: 'TZ_LATE_BOOL_LIVE_PENDING', liveChildDoesNotChangeStatus: 'TZ_LATE_BOOL_LIVE_STATUS',
  lateZeroExitShownUnverified: 'TZ_LATE_BOOL_ZERO_NOTICE', lateExitReportedOnce: 'TZ_LATE_BOOL_ONCE',
  oldExitNoticeRejected: 'TZ_LATE_BOOL_OLD_NOTICE', busyOperationNotOverwritten: 'TZ_LATE_BOOL_BUSY',
  lateErrorExitShownUnverified: 'TZ_LATE_BOOL_ERROR_NOTICE', lateActionStagePreserved: 'TZ_LATE_BOOL_ACTION_STAGE',
  unknownActionHidden: 'TZ_LATE_BOOL_UNKNOWN_ACTION', quarantinedFrameNotDisplayed: 'TZ_LATE_BOOL_QUARANTINE',
  lateExitDoesNotStartOrActivate: 'TZ_LATE_BOOL_NO_ACTIVATION', disposeDoesNotEndLiveChild: 'TZ_LATE_BOOL_DISPOSE_LIVE',
  disposedWindowDoesNotReportExit: 'TZ_LATE_BOOL_DISPOSE_NOTICE',
} as const;
const zeroNoticeDiagnostics = {
  zeroObserverAlive: 'TZ_LATE_BOOL_ZERO_GUARD_ALIVE',
  zeroObserverHandleCreated: 'TZ_LATE_BOOL_ZERO_GUARD_HANDLE', zeroObserverUiThread: 'TZ_LATE_BOOL_ZERO_GUARD_THREAD',
  zeroObserverIdle: 'TZ_LATE_BOOL_ZERO_GUARD_IDLE', zeroExactNotice: 'TZ_LATE_BOOL_ZERO_EXACT_NOTICE',
  zeroCodeText: 'TZ_LATE_BOOL_ZERO_CODE_TEXT', zeroUnverifiedText: 'TZ_LATE_BOOL_ZERO_UNVERIFIED_TEXT',
  zeroNoAutomaticText: 'TZ_LATE_BOOL_ZERO_NOAUTO_TEXT', zeroConnectionTextMatches: 'TZ_LATE_BOOL_ZERO_CONNECTION_TEXT',
} as const;
const zeroChildDiagnostics = {
  ZERO: 'TZ_LATE_BOOL_ZERO_CHILD_ZERO', ERROR: 'TZ_LATE_BOOL_ZERO_CHILD_ERROR', INVALID_ARGS: 'TZ_LATE_BOOL_ZERO_CHILD_INVALID_ARGS',
  SIGNAL_REJECTED: 'TZ_LATE_BOOL_ZERO_CHILD_SIGNAL_REJECTED', OTHER: 'TZ_LATE_BOOL_ZERO_CHILD_OTHER',
} as const;
function closedZeroChildDiagnostic(kind: unknown): string {
  return typeof kind === 'string' && Object.hasOwn(zeroChildDiagnostics, kind) ? zeroChildDiagnostics[kind as keyof typeof zeroChildDiagnostics] : zeroChildDiagnostics.OTHER;
}
function hasWholeLateToken(text: string, token: string): boolean {
  const word = /[\p{L}\p{Nd}_]/u;
  let offset = 0;
  while (offset < text.length) {
    const at = text.indexOf(token, offset); if (at < 0) return false;
    const end = at + token.length;
    if (!(at > 0 && word.test(text[at - 1]!)) && !(end < text.length && word.test(text[end]!))) return true;
    offset = end;
  }
  return false;
}
function closedLateCompilerDiagnostic(text: string): string {
  return 'TZ_LATE_' + (lateCompilerCodes.find(code => hasWholeLateToken(text, code)) ?? 'CSUNKNOWN');
}
function closedLateHarnessDiagnostic(text: string): string {
  return lateHarnessStages.map(stage => 'TZ_LATE_STAGE_' + stage).find(tag => hasWholeLateToken(text, tag)) ?? 'TZ_LATE_STAGE_UNKNOWN';
}

describe('Windows no-Node bootstrap release guardrails (static evidence)', () => {
  it('pins the same official HTTPS archive as the versioned package and independently checks node.exe', () => {
    expect(source).toContain(runtimePins['win32-x64'].sha256);
    expect(source).toContain('https://nodejs.org/dist/v24.16.0/');
    expect(source).toContain('b3094d0b49f9ad602262a9921551737bb97637c05dd357a06ae98188d7290aa3');
    expect(source).toContain('request.AllowAutoRedirect = false');
    expect(source).toContain('Hash(destination) != pin.ArchiveHash');
    expect(source).toContain('Hash(binary) != pin.ExecutableHash');
    expect(source).toContain('Bootstrap.VerifyPackage(packageRoot)');
  });
  it('uses system Framework compilation without changing system policy or downloading an Agent', () => {
    expect(entry).toContain('%SystemRoot%\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe');
    expect(entry).toContain('bootstrap\\Bootstrap.cs');
    expect(entry).toContain('DisableDelayedExpansion');
    expect(entry).toContain('/inheritance:r /grant:r');
    expect(source + entry).not.toMatch(/ExecutionPolicy|Unblock-File|Set-ExecutionPolicy|winget|msiexec|Verb\s*=\s*"runas"|\.Kill\s*\(/i);
    expect(source).not.toContain('powershell.exe');
    expect(entry).toContain('powershell.exe" -NoLogo -NoProfile -NonInteractive -Command');
    expect(source).not.toMatch(/Environment\.SetEnvironmentVariable\s*\(\s*"PATH"|EnvironmentVariables\["PATH"\]\s*=/i);
    expect(source).toContain('只支持 Windows 10/11 x64');
  });
  it('keeps credentials in the ready frame and stops only the supervisor it owns through stdin', () => {
    expect(source).toContain('Bootstrap.StringField(frame, "state") == "ready"');
    expect(source).toContain('credential.Text = token');
    expect(source).toContain('owned.StandardInput.WriteLine("stop")');
    expect(source).toContain('owned.WaitForExit(30000)');
    expect(source).not.toMatch(/(?:WriteAllText|AppendAllText|AppendText)\([^;]*(?:bootstrapToken|\btoken\b|credential\.Text)/);
    expect(source).toContain('"--activation"');
    expect(source).toContain('"--legacy-data"');
    expect(source).toContain('pendingTimer.Tick += delegate { ObservePendingOperationExit(); }');
    expect(source).toContain('if (busy || pendingOperation.HasLiveOperation)');
    expect(source).toContain('connectionNotice.Text = notice.Message');
    expect(source).not.toContain('pendingOperation.HasExited');
    // Exercise the actual test diagnostic selectors with hostile-looking text.
    // They return fixed enums only, never captured compiler output or paths.
    for (const code of lateCompilerCodes) expect(closedLateCompilerDiagnostic(`private-path: error ${code}: discarded detail`)).toBe('TZ_LATE_' + code);
    for (const text of ['XCS0165', 'CS0165suffix', 'CS0165_', '界CS0165', 'CS0165界', 'CS9999: discarded detail']) expect(closedLateCompilerDiagnostic(text)).toBe('TZ_LATE_CSUNKNOWN');
    expect(closedLateHarnessDiagnostic('discarded detail TZ_LATE_STAGE_WINDOW discarded detail')).toBe('TZ_LATE_STAGE_WINDOW');
    expect(closedLateHarnessDiagnostic('discarded detail TZ_LATE_STAGE_ZERO_EXIT_WAIT discarded detail')).toBe('TZ_LATE_STAGE_ZERO_EXIT_WAIT');
    expect(closedLateHarnessDiagnostic('discarded detail TZ_LATE_STAGE_ZERO_EXIT_CAPTURE discarded detail')).toBe('TZ_LATE_STAGE_ZERO_EXIT_CAPTURE');
    for (const text of ['XTZ_LATE_STAGE_WINDOW', 'TZ_LATE_STAGE_WINDOW_', '界TZ_LATE_STAGE_WINDOW', 'TZ_LATE_STAGE_UNLISTED']) expect(closedLateHarnessDiagnostic(text)).toBe('TZ_LATE_STAGE_UNKNOWN');
    for (const [kind, tag] of Object.entries(zeroChildDiagnostics)) expect(closedZeroChildDiagnostic(kind)).toBe(tag);
    for (const kind of ['__proto__', 'constructor', 'SIGNAL_REJECTED_suffix', 'arbitrary private body', undefined, null, 3]) expect(closedZeroChildDiagnostic(kind)).toBe(zeroChildDiagnostics.OTHER);
  });
  it('uses the actual extracted directory and keeps rollback on the selected version', () => {
    expect(entry).toContain('"%~dp0."');
    expect(source).toContain('packageRoot = Bootstrap.NormalizeDirectory(packagePath)');
    expect(source).toContain('Bootstrap.QuoteArgument(argument)');
    expect(source).toContain('E:\\我的 项目\\同舟\\');
    expect(source).toContain('Work(pinnedCurrent ? "start" : "prepare")');
    expect(source).toContain('prepare.Text = "启动当前版本"');
    expect(source).not.toMatch(/C:\\\\(?:Users|Program Files|Tongzhou)/);
  });
  it('audits the private AppData root before writes and avoids existing bootstrap parent folders', () => {
    const audit = entry.indexOf('powershell.exe" -NoLogo -NoProfile -NonInteractive -Command');
    const write = entry.indexOf('mkdir "%TZ_BOOTSTRAP%"');
    expect(audit).toBeGreaterThan(0);
    expect(write).toBeGreaterThan(audit);
    expect(entry.slice(audit, write)).toContain('if errorlevel 1 goto unsafe_storage');
    expect(entry.slice(audit, write)).toContain('$env:LOCALAPPDATA');
    expect(entry.slice(audit, write)).not.toContain('%LOCALAPPDATA%\\Tongzhou\\bootstrap');
    expect(entry).toContain('TZ_BOOTSTRAP=%LOCALAPPDATA%\\Tongzhou-bootstrap-%RANDOM%');
    expect(entry).toContain('$trusted -notcontains $acl.GetOwner');
    expect(entry).toContain('$trusted -notcontains $rule.IdentityReference.Value -and ($rights -band (-bnot $readOnly)) -ne 0');
    expect(entry).toContain('[Security.AccessControl.FileSystemRights]::ReadAndExecute -bor [Security.AccessControl.FileSystemRights]::Synchronize');
    const compile = entry.indexOf('"%TZ_COMPILER%" /nologo');
    const privateCheck = entry.indexOf('if errorlevel 1 goto unsafe_bootstrap');
    expect(privateCheck).toBeGreaterThan(write);
    expect(privateCheck).toBeLessThan(compile);
    expect(entry.slice(write, compile)).toContain("throw 'BOOTSTRAP_NOT_PRIVATE'");
    expect(entry.slice(write, compile)).toContain('$acl.AreAccessRulesProtected');
    expect(entry).toContain('[IO.FileAttributes]::ReparsePoint');
    expect(entry).toContain('while ($cursor)');
    expect(entry).not.toMatch(/(?:-File\s|New-Item|Set-Acl|Invoke-WebRequest|WebClient|Get-Credential)/);
  });
  it('respects the installed version across reopening and offers an explicit upgrade choice', () => {
    expect(source).toContain('installed = ShortOperation("status", null)');
    expect(source).toContain('if (!Bootstrap.ProtectedUpgradeReason(failure.Message)) throw;');
    expect(source).toContain('Bootstrap.StringField(current, "releaseId") != candidate');
    expect(source).toContain('ChooseInstalledVersion(current, package, HistoricalRelease(installed, candidate))');
    expect(source).toContain('启动当前版本（推荐）');
    expect(source).toContain('准备此包并切换');
    expect(source).toContain('choice.AcceptButton = currentButton');
    expect(source).toContain('Enabled = !knownHistory');
    expect(source).toContain('if (selected == "current") { pinnedCurrent = true;');
    expect(source).toContain('StartService(); return;');
    const choose = source.indexOf('installed = ShortOperation("status", null)');
    const prepare = source.indexOf('ShortOperation(action, activation);', choose);
    expect(prepare).toBeGreaterThan(choose);
  });
});

describe.runIf(process.platform === 'win32')('Windows system compiler and bootstrap native smoke (no network)', () => {
  it('compiles with the system Framework compiler and exercises real C# quoting and path rejection', () => {
    const compiler = join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
    expect(existsSync(compiler), 'Windows .NET Framework system compiler is required').toBe(true);
    const directory = mkdtempSync(join(tmpdir(), 'tongzhou-bootstrap-test-'));
    const binary = join(directory, 'bootstrap-test.exe');
    try {
      const compiled = spawnSync(compiler, ['/nologo', '/target:exe', '/platform:anycpu', '/out:' + binary,
        '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll', '/r:System.Web.Extensions.dll',
        '/r:System.IO.Compression.dll', '/r:System.IO.Compression.FileSystem.dll', sourcePath], { encoding: 'utf8', timeout: 30000 });
      expect(compiled.error, compiled.stdout + compiled.stderr).toBeUndefined();
      expect(compiled.status, compiled.stdout + compiled.stderr).toBe(0);
      const checked = spawnSync(binary, ['--self-test'], { encoding: 'utf8', timeout: 10000 });
      expect(checked.error, checked.stdout + checked.stderr).toBeUndefined();
      expect(checked.status, checked.stdout + checked.stderr).toBe(0);
      expect(checked.stdout).toContain('no download or installation');
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
  it('isolates Node child environment, stages read-only Downloads tickets and validates native connect frames', () => {
    const compiler = join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
    const directory = mkdtempSync(join(tmpdir(), 'tongzhou-bootstrap-native-'));
    const binary = join(directory, 'native-test.exe'), harness = join(directory, 'native-test.cs');
    const marker = join(directory, 'unexpected-preload.txt'), preload = join(directory, 'untrusted.cjs');
    try {
      writeFileSync(preload, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'UNTRUSTED_PRELOAD_RAN');`);
      writeFileSync(harness, `
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using TongzhouDistribution;
internal static class NativeSetupChecks {
  static string stage = "TZ_LATE_STAGE_ENVIRONMENT";
  static T Field<T>(SetupWindow window, string name) { return (T)typeof(SetupWindow).GetField(name, BindingFlags.Instance | BindingFlags.NonPublic).GetValue(window); }
  static void Busy(SetupWindow window, bool value) { typeof(SetupWindow).GetField("busy", BindingFlags.Instance | BindingFlags.NonPublic).SetValue(window, value); }
  static Process LateChild(int delay, int code) {
    ProcessStartInfo info = new ProcessStartInfo(Assembly.GetExecutingAssembly().Location);
    info.UseShellExecute = false; info.CreateNoWindow = true; info.RedirectStandardInput = true; info.RedirectStandardOutput = true; info.RedirectStandardError = true;
    info.Arguments = "--late-child " + delay.ToString(System.Globalization.CultureInfo.InvariantCulture) + " " + code.ToString(System.Globalization.CultureInfo.InvariantCulture);
    return Process.Start(info);
  }
  static void ReleaseChild(Process child) {
    // Fixed fixture signal only. Framework may have already emitted its input
    // writer preamble at Process.Start, so the child detects that standard BOM.
    byte[] signal = new byte[] { (byte)'g', (byte)'o', 10 };
    Stream input = child.StandardInput.BaseStream; input.Write(signal, 0, signal.Length); input.Flush();
  }
  static void LateExitChecks(IDictionary<string, object> result, string packagePath) {
    stage = "TZ_LATE_STAGE_WINDOW"; SetupWindow window = new SetupWindow(packagePath);
    stage = "TZ_LATE_STAGE_HANDLE"; IntPtr handle = window.Handle;
    stage = "TZ_LATE_STAGE_FIELDS";
    PendingOperationState pending = Field<PendingOperationState>(window, "pendingOperation");
    Label status = Field<Label>(window, "status"), connection = Field<Label>(window, "connectionNotice"); TextBox record = Field<TextBox>(window, "record");
    Process zero = null, error = null, live = null;
    try {
      stage = "TZ_LATE_STAGE_ZERO_START"; string initial = status.Text; zero = LateChild(300, 0);
      BoundedFrameReader output = new BoundedFrameReader(zero.StandardOutput); Task<string> line = output.ReadLineAsync();
      stage = "TZ_LATE_STAGE_ZERO_BOUND_WAIT"; if (line.Wait(20)) throw new InvalidOperationException("The bounded child did not outlive the fixture wait.");
      stage = "TZ_LATE_STAGE_ZERO_RETAIN"; output.Quarantine(); pending.Retain(zero);
      PendingOperationState.ExitNotice absent, oldNotice; Process released;
      stage = "TZ_LATE_STAGE_ZERO_ALIVE"; result["liveChildRemainsPending"] = pending.HasLiveOperation && !pending.TryCaptureExit(out absent) && !pending.TryReleaseExited(out released);
      window.ObservePendingOperationExit(); result["liveChildDoesNotChangeStatus"] = status.Text == initial;
      ReleaseChild(zero);
      // Keep the exact original wait and capture requirements. A slow child and
      // a rejected notice are different failures; neither is a passing result.
      stage = "TZ_LATE_STAGE_ZERO_EXIT_WAIT"; if (!zero.WaitForExit(5000)) throw new InvalidOperationException("The bounded zero child did not exit.");
      stage = "TZ_LATE_STAGE_ZERO_EXIT_CAPTURE"; if (!pending.TryCaptureExit(out oldNotice)) throw new InvalidOperationException("The bounded zero exit notice was not available.");
      stage = "TZ_LATE_STAGE_ZERO_NOTICE";
      result["zeroOperationExitZero"] = oldNotice.ExitCode == 0;
      result["zeroOperationExitKind"] = oldNotice.ExitCode == 0 ? "ZERO" : oldNotice.ExitCode == 1 ? "ERROR" : oldNotice.ExitCode == 2 ? "INVALID_ARGS" : oldNotice.ExitCode == 3 ? "SIGNAL_REJECTED" : "OTHER";
      result["zeroObserverAlive"] = !window.IsDisposed && !window.Disposing;
      result["zeroObserverHandleCreated"] = window.IsHandleCreated;
      result["zeroObserverUiThread"] = !window.InvokeRequired;
      result["zeroObserverIdle"] = !Field<bool>(window, "busy");
      window.ObservePendingOperationExit();
      result["zeroExactNotice"] = status.Text == oldNotice.Message;
      result["zeroCodeText"] = status.Text.Contains("退出码 0");
      result["zeroUnverifiedText"] = status.Text.Contains("结果仍待核实");
      result["zeroNoAutomaticText"] = status.Text.Contains("没有自动重试或启动");
      result["zeroConnectionTextMatches"] = connection.Text == status.Text;
      result["lateZeroExitShownUnverified"] = status.Text.Contains("退出码 0") && status.Text.Contains("结果仍待核实") && status.Text.Contains("没有自动重试或启动") && connection.Text == status.Text;
      string once = record.Text; window.ObservePendingOperationExit(); result["lateExitReportedOnce"] = record.Text == once;
      stage = "TZ_LATE_STAGE_ERROR_START"; error = LateChild(300, 7); new BoundedFrameReader(error.StandardOutput).Quarantine();
      stage = "TZ_LATE_STAGE_ERROR_RETAIN"; pending.Retain(error, "status");
      result["oldExitNoticeRejected"] = !pending.TryReport(oldNotice) && pending.HasLiveOperation;
      status.Text = "NEW_OPERATION_FIXED_MARKER"; connection.Text = "NEW_CONNECT_FIXED_MARKER"; Busy(window, true);
      ReleaseChild(error);
      stage = "TZ_LATE_STAGE_ERROR_EXIT"; if (!error.WaitForExit(5000)) throw new InvalidOperationException("The bounded error child did not exit.");
      window.ObservePendingOperationExit();
      result["busyOperationNotOverwritten"] = status.Text == "NEW_OPERATION_FIXED_MARKER" && connection.Text == "NEW_CONNECT_FIXED_MARKER" && record.Text == once;
      stage = "TZ_LATE_STAGE_ERROR_NOTICE"; Busy(window, false); window.ObservePendingOperationExit();
      result["lateErrorExitShownUnverified"] = status.Text.Contains("退出码 7") && status.Text.Contains("结果仍待核实") && connection.Text == status.Text;
      result["lateActionStagePreserved"] = status.Text.Contains("阶段：版本状态核对。") && !status.Text.Contains("阶段：版本准备。");
      result["unknownActionHidden"] = PendingOperationState.StageLabel("SYNTHETIC_SECRET_ARGUMENT") == "" && PendingOperationState.StageLabel(null) == "";
      result["quarantinedFrameNotDisplayed"] = !record.Text.Contains("SYNTHETIC_LATE_FRAME_CANARY") && !status.Text.Contains("SYNTHETIC_LATE_FRAME_CANARY") && !connection.Text.Contains("SYNTHETIC_LATE_FRAME_CANARY");
      result["lateExitDoesNotStartOrActivate"] = Field<Process>(window, "supervisor") == null && Field<string>(window, "runtime") == null && !Field<bool>(window, "pinnedCurrent") && Field<TextBox>(window, "credential").Text == "" && Field<ComboBox>(window, "versions").Items.Count == 0;
      stage = "TZ_LATE_STAGE_ERROR_RELEASE"; if (!pending.TryReleaseExited(out released) || released != error) throw new InvalidOperationException("The completed fixture process could not be released."); released.Dispose();
      stage = "TZ_LATE_STAGE_DISPOSE_START"; live = LateChild(300, 0); new BoundedFrameReader(live.StandardOutput).Quarantine(); pending.Retain(live);
      stage = "TZ_LATE_STAGE_DISPOSE_LIVE"; window.Dispose(); result["disposeDoesNotEndLiveChild"] = !live.HasExited && pending.HasLiveOperation;
      ReleaseChild(live);
      stage = "TZ_LATE_STAGE_DISPOSE_EXIT"; if (!live.WaitForExit(5000)) throw new InvalidOperationException("The disposed-window child did not exit naturally.");
      stage = "TZ_LATE_STAGE_DISPOSE_NOTICE"; window.ObservePendingOperationExit(); PendingOperationState.ExitNotice afterDispose;
      result["disposedWindowDoesNotReportExit"] = window.IsDisposed && pending.TryCaptureExit(out afterDispose);
      stage = "TZ_LATE_STAGE_DISPOSE_RELEASE"; if (!pending.TryReleaseExited(out released) || released != live) throw new InvalidOperationException("The final fixture process could not be released."); released.Dispose();
    } finally {
      try {
        window.Dispose();
        foreach (Process child in new Process[] { zero, error, live }) if (child != null) { try { if (!child.HasExited) ReleaseChild(child); if (child.WaitForExit(5000)) child.Dispose(); } catch (InvalidOperationException) {} catch (IOException) {} }
      } catch { stage = "TZ_LATE_STAGE_CLEANUP"; throw; }
    }
  }
  [STAThread] static int Main(string[] args) {
    if (args.Length == 3 && args[0] == "--late-child") {
      try {
        int delay, code;
        if (!Int32.TryParse(args[1], out delay) || delay < 100 || delay > 2000 || !Int32.TryParse(args[2], out code) || (code != 0 && code != 7)) return 2;
        Task<string> signal = Task.Factory.StartNew(delegate {
          using (StreamReader input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false, true), true)) return input.ReadLine();
        });
        if (!signal.Wait(5000) || signal.Result != "go") return 3;
        Thread.Sleep(delay); Console.WriteLine(Bootstrap.Json.Serialize(new Dictionary<string, object> { { "state", "ready" }, { "bootstrapToken", "SYNTHETIC_LATE_FRAME_CANARY" }, { "message", "SYNTHETIC_LATE_FRAME_CANARY" } })); return code;
      } catch { Console.Error.WriteLine("TZ_LATE_STAGE_UNKNOWN"); return 1; }
    }
    try {
      IDictionary<string, object> result = Bootstrap.RunJson(args[0], Path.GetDirectoryName(args[0]), new string[] { "-e", args[1] }, null, 10000);
      IDictionary<string, string> parentEnvironment = new Dictionary<string, string>();
      foreach (string key in new string[] { "NODE_OPTIONS", "NODE_PATH", "NODE_V8_COVERAGE", "NODE_USE_ENV_PROXY", "npm_config_node_options", "RELAY_TEST_MODE", "TZ_UNTRUSTED", "SSL_CERT_FILE", "OPENSSL_CONF", "HTTPS_PROXY" }) parentEnvironment[key] = Environment.GetEnvironmentVariable(key);
      result["parentEnvironment"] = parentEnvironment;
      result["fixedUpgradeReasonsAccepted"] = Bootstrap.ProtectedUpgradeReason("旧准备回执缺少完整执行保护；请保留旧版本并准备新版安装包") && Bootstrap.ProtectedUpgradeReason("旧启用记录缺少完整执行保护；请保留旧版本并准备新版安装包") && Bootstrap.ProtectedUpgradeReason("完整执行依赖已变化；未启动或切换，请保留现场并准备新版本");
      result["otherUpgradeReasonsRejected"] = !Bootstrap.ProtectedUpgradeReason("目录所有者或权限不安全") && !Bootstrap.ProtectedUpgradeReason("完整执行依赖已变化") && !Bootstrap.ProtectedUpgradeReason("未知系统");
      stage = "TZ_LATE_STAGE_TICKET"; string root = Path.Combine(args[2], "private"); Bootstrap.EnsurePrivateDirectory(root);
      string selected = Path.Combine(args[2], "download-ticket.json"); File.WriteAllText(selected, "{\\\"synthetic\\\":true}");
      string current = WindowsIdentity.GetCurrent().User.Value;
      FileSecurity acl = new FileSecurity(); acl.SetOwner(new SecurityIdentifier(current)); acl.SetAccessRuleProtection(true, false);
      foreach (string sid in new string[] { current, "S-1-5-18", "S-1-5-32-544" }) acl.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(sid), FileSystemRights.FullControl, AccessControlType.Allow));
      acl.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier("S-1-1-0"), FileSystemRights.ReadAndExecute | FileSystemRights.Synchronize, AccessControlType.Allow)); File.SetAccessControl(selected, acl);
      string staged = Bootstrap.StageTicket(selected, root); result["readOnlyTicketAccepted"] = File.ReadAllText(staged) == File.ReadAllText(selected); Bootstrap.AssertPrivate(staged, false);
      acl.SetAccessRule(new FileSystemAccessRule(new SecurityIdentifier("S-1-1-0"), FileSystemRights.Modify, AccessControlType.Allow)); File.SetAccessControl(selected, acl);
      bool rejected = false; try { Bootstrap.StageTicket(selected, root); } catch (SafeFailure) { rejected = true; } result["writableTicketRejected"] = rejected;
      stage = "TZ_LATE_STAGE_FRAME"; IDictionary<string, object> frame = new Dictionary<string, object> { { "state", "connect" }, { "stage", "confirmed" }, { "message", "CONFIRMED" }, { "exitCode", 0 } };
      result["confirmedFrameAccepted"] = Bootstrap.ConnectNotice(frame, "connect-status").Contains("CONFIRMED");
      frame["stage"] = "awaiting_confirmation"; frame["message"] = "AWAITING";
      result["statusWithoutCodeAccepted"] = Bootstrap.ConnectNotice(frame, "connect-status").Contains("AWAITING");
      rejected = false; try { Bootstrap.ConnectNotice(frame, "connect-join"); } catch (SafeFailure) { rejected = true; } result["joinWithoutCodeRejected"] = rejected;
      frame["confirmationCode"] = "A1B2C3D4"; result["joinCodeShown"] = Bootstrap.ConnectNotice(frame, "connect-join").Contains("A1B2C3D4");
      using (StreamReader stream = new StreamReader(new MemoryStream(Encoding.UTF8.GetBytes(new string('x', 65538) + "\\n")))) {
        BoundedFrameReader reader = new BoundedFrameReader(stream); rejected = false; try { reader.ReadLineAsync().GetAwaiter().GetResult(); } catch (SafeFailure) { rejected = true; } result["oversizedFrameRejected"] = rejected;
      }
      LateExitChecks(result, args[2]);
      stage = "TZ_LATE_STAGE_SERIALIZE"; Console.WriteLine(Bootstrap.Json.Serialize(result)); return 0;
    } catch { Console.Error.WriteLine(stage); return 1; }
  }
}`);
      const compiled = spawnSync(compiler, ['/nologo', '/target:exe', '/platform:anycpu', '/main:NativeSetupChecks', '/out:' + binary,
        '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll', '/r:System.Web.Extensions.dll',
        '/r:System.IO.Compression.dll', '/r:System.IO.Compression.FileSystem.dll', sourcePath, harness], { encoding: 'utf8', timeout: 30000 });
      const compileDiagnostic = 'TZ_LATE_COMPILE ' + closedLateCompilerDiagnostic(compiled.stdout + compiled.stderr);
      expect(compiled.error === undefined, compileDiagnostic).toBe(true); expect(compiled.status, compileDiagnostic).toBe(0);
      const probe = `console.log(JSON.stringify({blocked:Object.keys(process.env).filter(k=>/^(NODE_|LD_|DYLD_|SSL_CERT_|NPM_CONFIG_|RELAY_|TZ_)/i.test(k)),proxy:process.env.HTTPS_PROXY,systemRoot:!!process.env.SystemRoot,temp:!!process.env.TEMP}))`;
      const injectedEnvironment = Object.freeze({ NODE_OPTIONS: `--require ${JSON.stringify(preload)}`, NODE_PATH: directory, NODE_V8_COVERAGE: join(directory, 'unwanted-coverage'), NODE_USE_ENV_PROXY: '1',
        npm_config_node_options: '--require untrusted.cjs', RELAY_TEST_MODE: '1', TZ_UNTRUSTED: '1', SSL_CERT_FILE: join(directory, 'untrusted.pem'), OPENSSL_CONF: join(directory, 'untrusted.cnf'), HTTPS_PROXY: 'https://proxy.example.invalid:9443' });
      const env = { ...process.env, ...injectedEnvironment };
      const checked = spawnSync(binary, [process.execPath, probe, directory], { encoding: 'utf8', env, timeout: 25000 });
      expect(checked.error === undefined, 'TZ_LATE_START').toBe(true);
      expect(checked.status, 'TZ_LATE_EXIT ' + closedLateHarnessDiagnostic(checked.stderr)).toBe(0);
      let result: Record<string, unknown> | undefined;
      try { const parsed: unknown = JSON.parse(checked.stdout); if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) result = parsed as Record<string, unknown>; } catch { /* Raw child output stays private. */ }
      expect(result !== undefined, 'TZ_LATE_JSON').toBe(true);
      const childKind = result!.zeroOperationExitKind;
      const childTag = closedZeroChildDiagnostic(childKind);
      expect(result!.zeroOperationExitZero === true && childKind === 'ZERO', 'TZ_LATE_BOOLEAN ' + childTag).toBe(true);
      for (const [key, tag] of Object.entries(zeroNoticeDiagnostics)) expect(result![key] === true, 'TZ_LATE_BOOLEAN ' + tag).toBe(true);
      for (const [key, tag] of Object.entries(lateBooleanDiagnostics)) expect(result![key] === true, 'TZ_LATE_BOOLEAN ' + tag).toBe(true);
      expect(result).toMatchObject({ blocked: [], proxy: 'https://proxy.example.invalid:9443', systemRoot: true, temp: true,
        fixedUpgradeReasonsAccepted: true, otherUpgradeReasonsRejected: true, readOnlyTicketAccepted: true, writableTicketRejected: true, confirmedFrameAccepted: true,
        statusWithoutCodeAccepted: true, joinWithoutCodeRejected: true, joinCodeShown: true, oversizedFrameRejected: true,
        liveChildRemainsPending: true, liveChildDoesNotChangeStatus: true, lateZeroExitShownUnverified: true, lateExitReportedOnce: true,
        oldExitNoticeRejected: true, busyOperationNotOverwritten: true, lateErrorExitShownUnverified: true, quarantinedFrameNotDisplayed: true,
        lateExitDoesNotStartOrActivate: true, disposeDoesNotEndLiveChild: true, disposedWindowDoesNotReportExit: true });
      expect(result!.parentEnvironment).toEqual(injectedEnvironment);
      expect(existsSync(marker)).toBe(false); expect(existsSync(join(directory, 'unwanted-coverage'))).toBe(false);
      for (const key of Object.keys(injectedEnvironment) as (keyof typeof injectedEnvironment)[]) expect(env[key]).toBe(injectedEnvironment[key]);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }, 60000);

});
