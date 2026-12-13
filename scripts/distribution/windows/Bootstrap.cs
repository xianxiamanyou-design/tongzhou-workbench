// Windows 10/11 .NET Framework 4.8; C# 5 syntax for the system csc.exe.
// No PowerShell scripts, execution-policy changes, administrator prompt or global install.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

namespace TongzhouDistribution {
  internal sealed class SafeFailure : Exception { public SafeFailure(string message) : base(message) {} }
  internal sealed class NodePin {
    public readonly string Arch, ArchiveHash, ExecutableHash;
    public NodePin(string arch, string archiveHash, string executableHash) { Arch = arch; ArchiveHash = archiveHash; ExecutableHash = executableHash; }
    public string Folder { get { return "node-v24.16.0-win-" + Arch; } }
    public string Archive { get { return Folder + ".zip"; } }
    public Uri Url { get { return new Uri("https://nodejs.org/dist/v24.16.0/" + Archive); } }
  }
  internal sealed class BoundedFrameReader {
    readonly StreamReader stream; readonly char[] buffer = new char[4096]; int position, available; Task<string> active; bool quarantined;
    internal BoundedFrameReader(StreamReader stream) { this.stream = stream; }
    internal Task<string> ReadLineAsync() { if (quarantined) throw new SafeFailure("输出已隔离，结果待核实。"); active = ReadLine(); return active; }
    async Task<string> ReadLine() {
      StringBuilder line = new StringBuilder();
      while (true) {
        if (position == available) { available = await stream.ReadAsync(buffer, 0, buffer.Length); position = 0; if (available == 0) return line.Length == 0 ? null : line.ToString(); }
        char value = buffer[position++]; if (value == '\n') return line.ToString();
        if (line.Length >= 65536) throw new SafeFailure("程序输出超过安全限额，结果待核实；没有自动重试。"); line.Append(value);
      }
    }
    internal void Quarantine() {
      if (quarantined) return; quarantined = true;
      Action discard = delegate { Task.Factory.StartNew(delegate { try { char[] ignored = new char[4096]; while (stream.Read(ignored, 0, ignored.Length) > 0) {} } catch (IOException) {} catch (ObjectDisposedException) {} }); };
      if (active != null && !active.IsCompleted) active.ContinueWith(delegate(Task<string> task) { if (task.IsFaulted) { Exception observed = task.Exception; } discard(); });
      else { if (active != null && active.IsFaulted) { Exception observed = active.Exception; } discard(); }
    }
  }
  internal sealed class PendingOperationState {
    internal sealed class ExitNotice {
      internal readonly Process Operation; internal readonly long Generation; internal readonly int ExitCode; internal readonly string Stage;
      internal ExitNotice(Process operation, long generation, int exitCode, string stage) { Operation = operation; Generation = generation; ExitCode = exitCode; Stage = stage; }
      internal string Message { get { return "上次操作的进程已结束（退出码 " + ExitCode.ToString(System.Globalization.CultureInfo.InvariantCulture) + "）。" + (String.IsNullOrEmpty(Stage) ? "" : "阶段：" + Stage + "。") + "结果仍待核实；请查看版本记录或接入状态。没有自动重试或启动。"; } }
    }
    readonly object gate = new object(); Process current; long generation; bool reported; string currentStage;
    // Only native-owned action names become visible. Never recover quarantined
    // output or expose arguments, paths, credentials, or upstream error text.
    internal static string StageLabel(string action) {
      switch (action) {
        case "status": return "版本状态核对";
        case "history": return "版本记录读取";
        case "prepare": return "版本准备";
        case "rollback": return "版本回退";
        case "connect-join": return "连接登记";
        case "connect-status": return "连接状态核对";
        case "connect-finish": return "连接确认";
        default: return "";
      }
    }
    internal void Retain(Process operation, string action = null) {
      if (operation == null) throw new ArgumentNullException("operation");
      lock (gate) {
        if (Object.ReferenceEquals(current, operation)) return;
        if (current != null) {
          try { if (!current.HasExited) throw new SafeFailure("上次操作仍在进行；没有重复执行。"); }
          catch (InvalidOperationException) { throw new SafeFailure("上次操作状态仍待核实；没有重复执行。"); }
          catch (System.ComponentModel.Win32Exception) { throw new SafeFailure("上次操作状态仍待核实；没有重复执行。"); }
          current.Dispose();
        }
        current = operation; currentStage = StageLabel(action); generation++; reported = false;
      }
    }
    internal bool HasLiveOperation {
      get { lock (gate) { if (current == null) return false; try { return !current.HasExited; } catch (InvalidOperationException) { return true; } catch (System.ComponentModel.Win32Exception) { return true; } } }
    }
    internal bool TryCaptureExit(out ExitNotice notice) {
      lock (gate) {
        notice = null; if (current == null || reported) return false;
        try { if (!current.HasExited) return false; notice = new ExitNotice(current, generation, current.ExitCode, currentStage); return true; }
        catch (InvalidOperationException) { return false; }
        catch (System.ComponentModel.Win32Exception) { return false; }
      }
    }
    internal bool TryReport(ExitNotice notice) {
      lock (gate) { if (notice == null || !Object.ReferenceEquals(current, notice.Operation) || generation != notice.Generation || reported) return false; reported = true; return true; }
    }
    internal bool TryReleaseExited(out Process released) {
      lock (gate) {
        released = null; if (current == null) return true;
        try { if (!current.HasExited) return false; } catch (InvalidOperationException) { return false; } catch (System.ComponentModel.Win32Exception) { return false; }
        released = current; current = null; currentStage = null; generation++; reported = false; return true;
      }
    }
    internal bool WaitAndReleaseExited(int timeout) {
      Process operation; lock (gate) operation = current;
      if (operation == null) return true;
      try { if (!operation.WaitForExit(timeout)) return false; } catch (InvalidOperationException) { return false; } catch (System.ComponentModel.Win32Exception) { return false; }
      lock (gate) { if (!Object.ReferenceEquals(current, operation)) return false; current = null; currentStage = null; generation++; reported = false; }
      operation.Dispose(); return true;
    }
  }
  internal static class Bootstrap {
    internal const string Version = "v24.16.0";
    internal static readonly NodePin X64 = new NodePin("x64", "edaca9bd58ec8e92037dac4e877d52f6b8f430b81c18b57e264b4e2fb111cd56", "b3094d0b49f9ad602262a9921551737bb97637c05dd357a06ae98188d7290aa3");
    internal static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 8 * 1024 * 1024, RecursionLimit = 24 };
    internal static NodePin SelectNode() {
      using (RegistryKey windows = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Microsoft\Windows NT\CurrentVersion")) {
        int build; string value = windows == null ? "" : Convert.ToString(windows.GetValue("CurrentBuildNumber"));
        if (!Int32.TryParse(value, out build) || build < 19041) throw new SafeFailure("此版本需要 Windows 10（2004 或更新）或 Windows 11；未下载运行环境。");
      }
      string arch = Environment.GetEnvironmentVariable("PROCESSOR_ARCHITEW6432") ?? Environment.GetEnvironmentVariable("PROCESSOR_ARCHITECTURE");
      if (String.Equals(arch, "AMD64", StringComparison.OrdinalIgnoreCase)) return X64;
      throw new SafeFailure("此准备包只支持 Windows 10/11 x64；ARM64 与 32 位系统尚未验收，未下载或安装运行环境。");
    }
    internal static string NormalizeDirectory(string path) {
      string full = Path.GetFullPath(path);
      if (full == Path.GetPathRoot(full)) throw new SafeFailure("请将准备包解压到单独文件夹，不直接放在磁盘根目录。");
      return full.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
    }
    internal static string Hash(string file) { using (FileStream stream = File.OpenRead(file)) using (SHA256 digest = SHA256.Create()) return BitConverter.ToString(digest.ComputeHash(stream)).Replace("-", "").ToLowerInvariant(); }
    internal static void AssertOrdinaryPath(string path) {
      string full = Path.GetFullPath(path);
      if (full.StartsWith(@"\\", StringComparison.Ordinal) || full.Length > 240 || full.IndexOf(':', 2) >= 0) throw new SafeFailure("请使用本机 NTFS 普通文件夹；不支持共享盘、重解析路径或过长路径。");
      for (string cursor = full; !String.IsNullOrEmpty(cursor); cursor = Path.GetDirectoryName(cursor)) {
        if ((File.Exists(cursor) || Directory.Exists(cursor)) && (File.GetAttributes(cursor) & FileAttributes.ReparsePoint) != 0) throw new SafeFailure("文件夹经过重解析路径，准备已停止；原文件未更改。");
        if (cursor == Path.GetPathRoot(cursor)) break;
      }
    }
    internal static void EnsurePrivateDirectory(string path) {
      AssertOrdinaryPath(path);
      if (new DriveInfo(Path.GetPathRoot(Path.GetFullPath(path))).DriveFormat != "NTFS") throw new SafeFailure("同舟需要本机 NTFS 文件夹来保护账号资料。");
      SecurityIdentifier current = WindowsIdentity.GetCurrent().User;
      if (!Directory.Exists(path)) {
        DirectorySecurity acl = new DirectorySecurity(); acl.SetOwner(current); acl.SetAccessRuleProtection(true, false);
        foreach (string sid in new string[] { current.Value, "S-1-5-18", "S-1-5-32-544" }) acl.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(sid), FileSystemRights.FullControl, InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
        Directory.CreateDirectory(path, acl);
      }
      AssertPrivate(path, true);
    }
    internal static bool PathsOverlap(string first, string second) {
      string left = NormalizeDirectory(first).Normalize(NormalizationForm.FormC), right = NormalizeDirectory(second).Normalize(NormalizationForm.FormC);
      return String.Equals(left, right, StringComparison.OrdinalIgnoreCase) || left.StartsWith(right + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase) || right.StartsWith(left + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);
    }
    internal static string IndependentInstallationRoot(string parent, string daily, string package) {
      string chosen = NormalizeDirectory(parent), candidate = Path.Combine(chosen, "同舟独立试用");
      AssertOrdinaryPath(chosen);
      if (PathsOverlap(candidate, daily) || PathsOverlap(candidate, package)) throw new SafeFailure("独立试用目录不能与日常安装或准备包重叠，请选择另一个文件夹。");
      if (!Directory.Exists(chosen) || new DriveInfo(Path.GetPathRoot(chosen)).DriveFormat != "NTFS") throw new SafeFailure("请选择本机 NTFS 文件夹保存独立试用资料。");
      DirectorySecurity parentAcl = Directory.GetAccessControl(chosen); string owner = WindowsIdentity.GetCurrent().User.Value;
      HashSet<string> trusted = new HashSet<string>(new string[] { owner, "S-1-5-18", "S-1-5-32-544" });
      if (!trusted.Contains(parentAcl.GetOwner(typeof(SecurityIdentifier)).Value)) throw new SafeFailure("请选择本人拥有的本机文件夹。");
      long readOnly = (long)(FileSystemRights.ReadAndExecute | FileSystemRights.Synchronize);
      foreach (FileSystemAccessRule rule in parentAcl.GetAccessRules(true, true, typeof(SecurityIdentifier))) {
        if (rule.AccessControlType == AccessControlType.Allow && !trusted.Contains(rule.IdentityReference.Value) && ((long)rule.FileSystemRights & ~readOnly) != 0) throw new SafeFailure("其他账号可以修改所选文件夹，请选择私有位置；原权限不会更改。");
      }
      EnsurePrivateDirectory(candidate);
      string marker = Path.Combine(candidate, "independent-trial.json");
      if (File.Exists(marker)) {
        AssertPrivate(marker, false);
        IDictionary<string, object> declaration;
        using (FileStream input = new FileStream(marker, FileMode.Open, FileAccess.Read, FileShare.Read)) {
          if (input.Length > 1024) throw new SafeFailure("独立试用记录无效，请保留该文件夹并选择另一个位置。");
          using (StreamReader reader = new StreamReader(input, new UTF8Encoding(false, true))) declaration = Object(Json.DeserializeObject(reader.ReadToEnd()));
        }
        if (declaration.Count != 3 || StringField(declaration, "format") != "tongzhou-independent-trial" || !declaration.ContainsKey("schemaVersion") || !(declaration["schemaVersion"] is int) || (int)declaration["schemaVersion"] != 1 || !declaration.ContainsKey("port") || !(declaration["port"] is int) || (int)declaration["port"] != 4382) throw new SafeFailure("独立试用记录无效，请保留该文件夹并选择另一个位置。");
      } else {
        if (Directory.GetFileSystemEntries(candidate).Length != 0) throw new SafeFailure("所选试用目录已有其他资料；请保留并选择另一个文件夹，不会导入日常账号。");
        byte[] declaration = new UTF8Encoding(false).GetBytes("{\"format\":\"tongzhou-independent-trial\",\"schemaVersion\":1,\"port\":4382}");
        using (FileStream output = new FileStream(marker, FileMode.CreateNew, FileAccess.Write, FileShare.None)) { output.Write(declaration, 0, declaration.Length); output.Flush(true); }
        AssertPrivate(marker, false);
      }
      return candidate;
    }
    internal static void AssertPrivate(string path, bool directory) {
      AssertOrdinaryPath(path);
      FileSystemSecurity acl = directory ? (FileSystemSecurity)Directory.GetAccessControl(path) : (FileSystemSecurity)File.GetAccessControl(path);
      string current = WindowsIdentity.GetCurrent().User.Value;
      HashSet<string> trusted = new HashSet<string>(new string[] { current, "S-1-5-18", "S-1-5-32-544" });
      if (!trusted.Contains(acl.GetOwner(typeof(SecurityIdentifier)).Value)) throw new SafeFailure("目录所有者或权限不安全；不会放宽已有权限。");
      bool own = false;
      foreach (FileSystemAccessRule rule in acl.GetAccessRules(true, true, typeof(SecurityIdentifier))) {
        string sid = rule.IdentityReference.Value;
        if (rule.AccessControlType == AccessControlType.Allow && !trusted.Contains(sid)) throw new SafeFailure("目录允许其他账号访问；准备已停止，不会自动修改已有目录权限。");
        if (rule.AccessControlType == AccessControlType.Allow && sid == current) own = true;
      }
      if (!own) throw new SafeFailure("当前账号没有私有目录访问权限。");
    }
    internal static string QuoteArgument(string argument) {
      // Windows CommandLineToArgvW quoting; preserves Chinese, spaces, quotes and final backslashes.
      StringBuilder result = new StringBuilder("\""); int backslashes = 0;
      foreach (char value in argument) {
        if (value == '\\') { backslashes++; continue; }
        if (value == '"') { result.Append('\\', backslashes * 2 + 1); result.Append(value); backslashes = 0; continue; }
        result.Append('\\', backslashes); backslashes = 0; result.Append(value);
      }
      result.Append('\\', backslashes * 2); result.Append('"'); return result.ToString();
    }
    internal static void CleanProcessEnvironment(ProcessStartInfo info) {
      HashSet<string> blocked = new HashSet<string>(new string[] { "OPENSSL_CONF", "OPENSSL_MODULES" }, StringComparer.OrdinalIgnoreCase);
      List<string> remove = new List<string>();
      foreach (string name in info.EnvironmentVariables.Keys) {
        if (blocked.Contains(name) || name.StartsWith("NODE_", StringComparison.OrdinalIgnoreCase) || name.StartsWith("LD_", StringComparison.OrdinalIgnoreCase) || name.StartsWith("DYLD_", StringComparison.OrdinalIgnoreCase) || name.StartsWith("SSL_CERT_", StringComparison.OrdinalIgnoreCase) || name.StartsWith("NPM_CONFIG_", StringComparison.OrdinalIgnoreCase) || name.StartsWith("RELAY_", StringComparison.OrdinalIgnoreCase) || name.StartsWith("TZ_", StringComparison.OrdinalIgnoreCase)) remove.Add(name);
      }
      foreach (string name in remove) info.EnvironmentVariables.Remove(name);
    }
    internal static string StageTicket(string selected, string root) {
      AssertOrdinaryPath(selected);
      if (!File.Exists(selected) || (File.GetAttributes(selected) & FileAttributes.Directory) != 0 || new DriveInfo(Path.GetPathRoot(Path.GetFullPath(selected))).DriveFormat != "NTFS") throw new SafeFailure("接入票须是本机 NTFS 普通文件，请重新从本人网页下载。");
      string parent = Path.Combine(root, "connect-tickets"); EnsurePrivateDirectory(parent);
      string destination = Path.Combine(parent, Guid.NewGuid().ToString("N") + ".json");
      // Share.Read prevents a writer/rename race while checking and copying the
      // selected Downloads file. Extra read-only SIDs are intentionally allowed.
      using (FileStream source = new FileStream(selected, FileMode.Open, FileAccess.Read, FileShare.Read)) {
        if (source.Length <= 0 || source.Length > 16 * 1024) throw new SafeFailure("接入票文件大小无效，请重新从本人网页下载。");
        FileSecurity acl = File.GetAccessControl(selected); string current = WindowsIdentity.GetCurrent().User.Value;
        if (acl.GetOwner(typeof(SecurityIdentifier)).Value != current) throw new SafeFailure("接入票须由本人持有，请重新从本人网页下载。");
        HashSet<string> trusted = new HashSet<string>(new string[] { current, "S-1-5-18", "S-1-5-32-544" });
        long readOnly = (long)(FileSystemRights.ReadAndExecute | FileSystemRights.Synchronize);
        foreach (FileSystemAccessRule rule in acl.GetAccessRules(true, true, typeof(SecurityIdentifier))) {
          if (rule.AccessControlType == AccessControlType.Allow && !trusted.Contains(rule.IdentityReference.Value) && ((long)rule.FileSystemRights & ~readOnly) != 0) throw new SafeFailure("其他账号可以修改接入票，未提交登记。请重新从本人网页下载。");
        }
        using (FileStream target = new FileStream(destination, FileMode.CreateNew, FileAccess.Write, FileShare.None)) { source.CopyTo(target); }
      }
      AssertPrivate(destination, false); return destination;
    }
    internal static bool ProtectedUpgradeReason(string reason) {
      return reason == "旧准备回执缺少完整执行保护；请保留旧版本并准备新版安装包" || reason == "旧启用记录缺少完整执行保护；请保留旧版本并准备新版安装包" || reason == "完整执行依赖已变化；未启动或切换，请保留现场并准备新版本";
    }
    internal static string ConnectNotice(IDictionary<string, object> frame, string action) {
      if (StringField(frame, "state") != "connect") throw new SafeFailure("接入返回格式不兼容，结果待核实。");
      string stage = StringField(frame, "stage"), message = StringField(frame, "message"), code = StringField(frame, "confirmationCode"), diagnostic = StringField(frame, "diagnosticCode");
      HashSet<string> allowed = new HashSet<string>(new string[] { "awaiting_confirmation", "confirmed", "registered", "not_joined", "unverified", "revoked" });
      if (!allowed.Contains(stage) || message.Length > 500 || message.IndexOf('\r') >= 0 || message.IndexOf('\n') >= 0) throw new SafeFailure("接入返回格式不兼容，结果待核实。");
      if (code != "" && (stage != "awaiting_confirmation" || !System.Text.RegularExpressions.Regex.IsMatch(code, "^[A-F0-9]{8}$"))) throw new SafeFailure("设备核对码格式无效，结果待核实。");
      if (action == "connect-join" && stage == "awaiting_confirmation" && code == "") throw new SafeFailure("没有返回有效设备核对码，结果待核实；请查看接入状态，不重复登记。");
      string display = code == "" ? message : "设备核对码：" + code + "\n请本人回网页“我的设备”核对并确认，再点击“网页确认后完成登记”。";
      if (System.Text.RegularExpressions.Regex.IsMatch(diagnostic, "^TZ_CONNECT_[A-Z0-9_]{1,48}$")) display += "\n诊断：" + diagnostic;
      if (frame.ContainsKey("exitCode") && frame["exitCode"] is int) display += " · 退出码 " + frame["exitCode"];
      return display;
    }
    internal static string SafeRelative(string path) {
      if (String.IsNullOrEmpty(path) || path.Length > 220 || path.StartsWith("/", StringComparison.Ordinal) || path.IndexOf('\\') >= 0 || path.IndexOf(':') >= 0) throw new SafeFailure("文件清单包含不安全路径。");
      string[] segments = path.TrimEnd('/').Split('/');
      foreach (string segment in segments) {
        if (String.IsNullOrEmpty(segment) || segment == "." || segment == ".." || segment.EndsWith(".", StringComparison.Ordinal) || segment.EndsWith(" ", StringComparison.Ordinal)) throw new SafeFailure("文件清单包含不安全路径。");
        foreach (char character in segment) if (character < 32 || "<>\"|?*".IndexOf(character) >= 0) throw new SafeFailure("文件清单包含不安全路径。");
        string stem = segment.Split('.')[0].ToUpperInvariant();
        if (stem == "CON" || stem == "PRN" || stem == "AUX" || stem == "NUL" || (stem.Length == 4 && (stem.StartsWith("COM", StringComparison.Ordinal) || stem.StartsWith("LPT", StringComparison.Ordinal)) && stem[3] >= '1' && stem[3] <= '9')) throw new SafeFailure("文件清单包含 Windows 保留名称。");
      }
      return path;
    }
    internal static void Download(NodePin pin, string destination, Action<string> progress) {
      ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;
      HttpWebRequest request = (HttpWebRequest)WebRequest.Create(pin.Url);
      request.AllowAutoRedirect = false; request.Timeout = 30000; request.ReadWriteTimeout = 30000; request.UserAgent = "Tongzhou-Environment-Preparation/1";
      using (HttpWebResponse response = (HttpWebResponse)request.GetResponse()) {
        if (response.StatusCode != HttpStatusCode.OK || response.ResponseUri != pin.Url || response.ContentLength > 128 * 1024 * 1024) throw new SafeFailure("官方运行环境下载未通过校验；未改动原版本。");
        using (Stream source = response.GetResponseStream()) using (FileStream target = new FileStream(destination, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
          byte[] buffer = new byte[65536]; long total = 0; int count;
          while ((count = source.Read(buffer, 0, buffer.Length)) > 0) {
            total += count; if (total > 128 * 1024 * 1024) throw new SafeFailure("运行环境下载超过预期大小。"); target.Write(buffer, 0, count);
          }
        }
      }
      progress("校验官方运行环境 SHA-256…");
      if (Hash(destination) != pin.ArchiveHash) throw new SafeFailure("运行环境文件校验失败，已停止；不会运行下载文件。");
    }
    internal static void Extract(string archive, string destination, NodePin pin) {
      using (ZipArchive zip = ZipFile.OpenRead(archive)) {
        if (zip.Entries.Count == 0 || zip.Entries.Count > 20000) throw new SafeFailure("运行环境压缩包文件数量无效。");
        HashSet<string> seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase); long total = 0;
        foreach (ZipArchiveEntry entry in zip.Entries) {
          SafeRelative(entry.FullName);
          if (!entry.FullName.StartsWith(pin.Folder + "/", StringComparison.Ordinal) || !seen.Add(entry.FullName.TrimEnd('/')) || ((entry.ExternalAttributes >> 16) & 0xF000) == 0xA000 || (entry.ExternalAttributes & 0x400) != 0) throw new SafeFailure("运行环境压缩包包含不安全条目。");
          total += entry.Length; if (entry.Length > 128 * 1024 * 1024 || total > 512 * 1024 * 1024) throw new SafeFailure("运行环境解压大小超过限制。");
          string relative = entry.FullName.Substring(pin.Folder.Length + 1); if (relative == "") continue;
          string target = Path.Combine(destination, relative.Replace('/', Path.DirectorySeparatorChar)); AssertOrdinaryPath(target);
          if (entry.FullName.EndsWith("/", StringComparison.Ordinal)) Directory.CreateDirectory(target);
          else { Directory.CreateDirectory(Path.GetDirectoryName(target)); entry.ExtractToFile(target, false); }
        }
      }
      string binary = Path.Combine(destination, "node.exe");
      if (!File.Exists(binary) || Hash(binary) != pin.ExecutableHash || !File.Exists(Path.Combine(destination, "node_modules", "npm", "bin", "npm-cli.js"))) throw new SafeFailure("官方 Node 文件不完整，未启用运行环境。");
    }
    internal static IDictionary<string, object> Object(object value) {
      IDictionary<string, object> result = value as IDictionary<string, object>;
      if (result == null) throw new SafeFailure("程序返回格式无效，操作已停止。"); return result;
    }
    internal static string StringField(IDictionary<string, object> value, string name) { return value.ContainsKey(name) && value[name] is string ? (string)value[name] : ""; }
    internal static List<string> SafeFiles(string directory) {
      AssertPrivate(directory, true); List<string> files = new List<string>();
      foreach (string file in Directory.GetFiles(directory)) { AssertPrivate(file, false); files.Add(file); }
      foreach (string child in Directory.GetDirectories(directory)) { files.AddRange(SafeFiles(child)); if (files.Count > 20000) throw new SafeFailure("运行环境文件数量超限。"); }
      return files;
    }
    internal static void WriteReceipt(string runtime, NodePin pin) {
      SortedDictionary<string, string> files = new SortedDictionary<string, string>(StringComparer.Ordinal);
      foreach (string path in SafeFiles(runtime)) {
        AssertPrivate(path, false); string relative = path.Substring(runtime.Length + 1).Replace('\\', '/'); SafeRelative(relative); files.Add(relative, Hash(path));
      }
      if (files.Count == 0 || files.Count > 20000) throw new SafeFailure("运行环境文件清单不完整。");
      File.WriteAllText(Path.Combine(runtime, "runtime-receipt.json"), Json.Serialize(new { version = Version, arch = pin.Arch, archiveHash = pin.ArchiveHash, files = files }), new UTF8Encoding(false));
    }
    internal static void VerifyRuntime(string runtime, NodePin pin) {
      AssertPrivate(runtime, true); string receiptPath = Path.Combine(runtime, "runtime-receipt.json"); AssertPrivate(receiptPath, false);
      if (new FileInfo(receiptPath).Length > 8 * 1024 * 1024) throw new SafeFailure("运行环境记录无效。");
      IDictionary<string, object> receipt = Object(Json.DeserializeObject(File.ReadAllText(receiptPath, Encoding.UTF8)));
      if (StringField(receipt, "version") != Version || StringField(receipt, "arch") != pin.Arch || StringField(receipt, "archiveHash") != pin.ArchiveHash) throw new SafeFailure("运行环境版本记录不匹配。");
      IDictionary<string, object> files = Object(receipt["files"]);
      if (files.Count == 0 || files.Count > 20000 || SafeFiles(runtime).Count != files.Count + 1) throw new SafeFailure("运行环境文件被更改；请保留现场并检查。");
      foreach (KeyValuePair<string, object> entry in files) {
        string file = Path.Combine(runtime, SafeRelative(entry.Key).Replace('/', Path.DirectorySeparatorChar)); AssertPrivate(file, false);
        if (!(entry.Value is string) || Hash(file) != (string)entry.Value) throw new SafeFailure("运行环境文件被更改；未自动重装或重试。");
      }
      string binary = Path.Combine(runtime, "node.exe"); if (Hash(binary) != pin.ExecutableHash) throw new SafeFailure("Node 可执行文件校验失败。");
      IDictionary<string, object> actual = RunJson(binary, runtime, new string[] { "-e", "console.log(JSON.stringify({version:process.version,arch:process.arch,platform:process.platform}))" }, null, 10000);
      if (StringField(actual, "version") != Version || StringField(actual, "arch") != pin.Arch || StringField(actual, "platform") != "win32") throw new SafeFailure("Node 版本或系统架构不匹配。");
    }
    internal static string PrepareRuntime(string root, Action<string> progress, bool allowDownload) {
      NodePin pin = SelectNode(); EnsurePrivateDirectory(root); string parent = Path.Combine(root, "runtimes"); EnsurePrivateDirectory(parent);
      string runtime = Path.Combine(parent, pin.Folder);
      if (Directory.Exists(runtime)) { progress("检查已保存的运行环境…"); VerifyRuntime(runtime, pin); return runtime; }
      if (!allowDownload) throw new SafeFailure("尚未准备环境。请点击“准备并启动”，由程序完成首次准备。");
      string staging = Path.Combine(parent, "prepare-" + Guid.NewGuid().ToString("N")); EnsurePrivateDirectory(staging);
      try {
        string archive = Path.Combine(staging, "node.zip"); progress("从 nodejs.org 下载固定版本 Node 24.16.0…"); Download(pin, archive, progress);
        string content = Path.Combine(staging, "content"); EnsurePrivateDirectory(content); progress("解压私有运行环境…"); Extract(archive, content, pin); WriteReceipt(content, pin); VerifyRuntime(content, pin);
        Directory.Move(content, runtime); return runtime;
      } finally { if (Directory.Exists(staging)) { AssertPrivate(staging, true); Directory.Delete(staging, true); } }
    }
    internal static IDictionary<string, object> RunJson(string executable, string directory, string[] arguments, IDictionary<string, string> environment, int timeout) {
      ProcessStartInfo info = new ProcessStartInfo(executable); info.UseShellExecute = false; info.CreateNoWindow = true; info.WorkingDirectory = directory;
      info.RedirectStandardOutput = true; info.RedirectStandardError = true; info.StandardOutputEncoding = Encoding.UTF8; info.StandardErrorEncoding = Encoding.UTF8;
      List<string> quoted = new List<string>(); foreach (string argument in arguments) quoted.Add(QuoteArgument(argument)); info.Arguments = String.Join(" ", quoted.ToArray());
      if (environment != null) foreach (KeyValuePair<string, string> entry in environment) info.EnvironmentVariables[entry.Key] = entry.Value;
      CleanProcessEnvironment(info);
      // PATH is unchanged. Every executable is selected by its fixed absolute path.
      using (Process process = Process.Start(info)) {
        Task<string> output = process.StandardOutput.ReadToEndAsync(), error = process.StandardError.ReadToEndAsync();
        if (!process.WaitForExit(timeout)) throw new SafeFailure("操作仍可能进行中，请保留窗口和目录，核实进程后再继续；没有自动重试。");
        Task.WaitAll(output, error);
        if (output.Result.Length > 1024 * 1024 || error.Result.Length > 1024 * 1024) throw new SafeFailure("程序输出超限；操作结果待核实。");
        if (process.ExitCode != 0) throw new SafeFailure("准备或启动未完成，请查看“运行记录”。不会自动重试，之前版本仍保留。");
        try { return Object(Json.DeserializeObject(output.Result.Trim())); } catch (SafeFailure) { throw; } catch { throw new SafeFailure("程序返回格式无效；操作结果待核实。"); }
      }
    }
    internal static IDictionary<string, object> VerifyPackage(string root) {
      AssertOrdinaryPath(root); string path = Path.Combine(root, "release-manifest.json"); AssertOrdinaryPath(path);
      if (!File.Exists(path) || new FileInfo(path).Length > 4 * 1024 * 1024) throw new SafeFailure("缺少有效版本清单，请重新取得完整准备包。");
      IDictionary<string, object> manifest = Object(Json.DeserializeObject(File.ReadAllText(path, Encoding.UTF8)));
      if (StringField(manifest, "format") != "tongzhou-platform-release" || Convert.ToInt32(manifest["schemaVersion"]) != 1 || StringField(manifest, "target") != "win32-x64") throw new SafeFailure("准备包不属于 Windows x64 或版本清单无效。");
      IDictionary<string, object> node = Object(manifest["node"]);
      if (StringField(node, "version") != "24.16.0" || StringField(node, "archive") != X64.Archive || StringField(node, "url") != X64.Url.AbsoluteUri || StringField(node, "sha256") != X64.ArchiveHash) throw new SafeFailure("准备包的官方运行环境不匹配。");
      object[] rows = manifest["files"] as object[];
      if (rows == null || rows.Length == 0 || rows.Length > 3000) throw new SafeFailure("版本文件清单无效。");
      HashSet<string> expected = new HashSet<string>(StringComparer.Ordinal); HashSet<string> canonical = new HashSet<string>(StringComparer.OrdinalIgnoreCase); long total = 0;
      foreach (object raw in rows) {
        IDictionary<string, object> file = Object(raw); string relative = SafeRelative(StringField(file, "path"));
        if (!expected.Add(relative) || !canonical.Add(relative.Normalize(NormalizationForm.FormC)) || relative == "release-manifest.json") throw new SafeFailure("版本清单含重复文件。");
        long length = Convert.ToInt64(file["size"]); total += length;
        if (length < 0 || length > 4 * 1024 * 1024 || total > 100 * 1024 * 1024) throw new SafeFailure("版本文件超过安全限制。");
        string full = Path.Combine(root, relative.Replace('/', Path.DirectorySeparatorChar)); AssertOrdinaryPath(full);
        if (!File.Exists(full) || new FileInfo(full).Length != length || Hash(full) != StringField(file, "sha256")) throw new SafeFailure("准备包文件缺失或被更改；未执行程序源码。");
      }
      if (!expected.Contains("source/scripts/distribution/control.mjs") || !expected.Contains("source/package.json")) throw new SafeFailure("准备包缺少必要入口。");
      HashSet<string> allowedDirectories = new HashSet<string>(StringComparer.Ordinal);
      foreach (string file in expected) { int split = file.LastIndexOf('/'); while (split >= 0) { string directory = file.Substring(0, split); allowedDirectories.Add(directory); split = directory.LastIndexOf('/'); } }
      WalkPackage(root, root, expected, allowedDirectories);
      return manifest;
    }
    static void WalkPackage(string root, string directory, HashSet<string> expected, HashSet<string> allowedDirectories) {
      AssertOrdinaryPath(directory);
      foreach (string file in Directory.GetFiles(directory)) {
        AssertOrdinaryPath(file); string relative = file.Substring(root.Length + 1).Replace('\\', '/');
        if (relative != "release-manifest.json" && !expected.Contains(relative)) throw new SafeFailure("准备包包含清单以外的文件，请重新解压完整版本。");
      }
      foreach (string child in Directory.GetDirectories(directory)) {
        string relative = child.Substring(root.Length + 1).Replace('\\', '/');
        if (!allowedDirectories.Contains(relative)) throw new SafeFailure("准备包包含清单以外的文件夹。"); WalkPackage(root, child, expected, allowedDirectories);
      }
    }
    internal static void SelfTest() {
      if (QuoteArgument(@"E:\我的 项目\同舟\") != "\"E:\\我的 项目\\同舟\\\\\"" || QuoteArgument("中文 路径\\") != "\"中文 路径\\\\\"" || QuoteArgument("a\"b") != "\"a\\\"b\"") throw new Exception("argument quoting");
      foreach (string path in new string[] { "../node.exe", "/node.exe", "a\\b", "a:b", "NUL.txt", "a/COM1", "a./b", "a /b", "a//b" }) { bool rejected = false; try { SafeRelative(path); } catch (SafeFailure) { rejected = true; } if (!rejected) throw new Exception("unsafe path: " + path); }
      SafeRelative("node-v24.16.0-win-x64/node_modules/npm/README.md");
      if (X64.Url.Scheme != "https" || X64.Url.Host != "nodejs.org" || X64.ArchiveHash.Length != 64 || X64.ExecutableHash.Length != 64) throw new Exception("runtime pin");
    }
  }
  internal sealed class SetupWindow : Form {
    readonly string packageRoot, dailyRoot; string installRoot, trialRoot;
    readonly Label status = new Label(); readonly TextBox record = new TextBox(); readonly TextBox credential = new TextBox(); readonly Button prepare = new Button(), open = new Button(), stop = new Button(), rollback = new Button(), history = new Button();
    readonly TextBox legacyPath = new TextBox(); readonly ComboBox versions = new ComboBox();
    readonly Button join = new Button(), connectStatus = new Button(), finish = new Button(), workspace = new Button(); readonly Label connectionNotice = new Label();
    readonly Button trial = new Button(), chooseLegacy = new Button();
    int ServicePort { get { return trialRoot == null ? 4317 : 4382; } }
    Process workspaceTerminal;
    bool busy, pinnedCurrent, closingAllowed; string runtime, browserUrl, legacySelection; Process supervisor; readonly object serviceLock = new object();
    readonly PendingOperationState pendingOperation = new PendingOperationState();
    readonly System.Windows.Forms.Timer pendingTimer = new System.Windows.Forms.Timer();
    public SetupWindow(string packagePath) {
      packageRoot = Bootstrap.NormalizeDirectory(packagePath); Bootstrap.AssertOrdinaryPath(packageRoot);
      dailyRoot = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Tongzhou", "workbench"); installRoot = dailyRoot;
      Text = "同舟 · Windows 准备与启动"; StartPosition = FormStartPosition.CenterScreen; Font = new Font("Microsoft YaHei UI", 10); BackColor = Color.FromArgb(244, 247, 246); ForeColor = Color.FromArgb(32, 49, 44);
      AutoScaleMode = AutoScaleMode.Font;
      // Main actions remain separate from secondary tools. Small displays can
      // scroll the whole window; diagnostics live in their own scrollable tab.
      AutoScroll = true; AutoScrollMinSize = new Size(740, 740);
      Rectangle workingArea = Screen.FromPoint(Cursor.Position).WorkingArea;
      MinimumSize = new Size(Math.Min(750, workingArea.Width), Math.Min(420, workingArea.Height));
      Size = new Size(Math.Min(790, workingArea.Width), Math.Min(790, workingArea.Height));
      Label brand = new Label { Text = "同", TextAlign = ContentAlignment.MiddleCenter, Font = new Font("Microsoft YaHei UI", 21, FontStyle.Bold), BackColor = Color.FromArgb(35, 109, 88), ForeColor = Color.White, Location = new Point(30, 30), Size = new Size(56, 56) }; Controls.Add(brand);
      Label title = new Label { Text = "同舟 · 本地工作台", Font = new Font("Microsoft YaHei UI", 21, FontStyle.Bold), Location = new Point(104, 25), Size = new Size(610, 44) }; Controls.Add(title);
      Label subtitle = new Label { Text = "准备一次，以后直接进入你的协作台。", ForeColor = Color.FromArgb(93, 111, 104), Location = new Point(106, 72), Size = new Size(610, 28) }; Controls.Add(subtitle);
      Panel main = new Panel { Location = new Point(28, 119), Size = new Size(700, 214), BackColor = Color.White, BorderStyle = BorderStyle.FixedSingle }; Controls.Add(main);
      Label stateLabel = new Label { Text = "工作台状态", ForeColor = Color.FromArgb(93, 111, 104), Location = new Point(20, 15), Size = new Size(640, 25) }; main.Controls.Add(stateLabel);
      status.Text = "准备好，就可以开始工作"; status.Location = new Point(20, 45); status.Size = new Size(650, 57); status.Font = new Font("Microsoft YaHei UI", 14, FontStyle.Bold); main.Controls.Add(status);
      Label description = new Label { Text = "自动准备官方运行环境与依赖，无需提前安装 Node。\n压缩包可放在 D/E 盘或中文文件夹，日常资料另存于当前用户 AppData。", ForeColor = Color.FromArgb(93, 111, 104), Location = new Point(20, 104), Size = new Size(650, 46) }; main.Controls.Add(description);
      MakeButton(main, prepare, "准备并启动", 20, 160, 226, delegate { Work(pinnedCurrent ? "start" : "prepare"); }); prepare.BackColor = Color.FromArgb(35, 109, 88); prepare.ForeColor = Color.White; prepare.FlatAppearance.BorderColor = prepare.BackColor; prepare.FlatAppearance.MouseOverBackColor = Color.FromArgb(28, 92, 73); prepare.FlatAppearance.MouseDownBackColor = Color.FromArgb(22, 76, 60);
      MakeButton(main, open, "打开网页", 258, 160, 190, delegate { if (!String.IsNullOrEmpty(browserUrl) && OwnsService()) OpenBrowser(); else Work("start"); });
      MakeButton(main, stop, "停止服务", 460, 160, 190, delegate { Work("stop"); });
      TabControl tabs = new TabControl { Location = new Point(28, 354), Size = new Size(700, 314), Padding = new Point(18, 9), Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right }; Controls.Add(tabs);
      TabPage connection = new TabPage("连接与账号") { BackColor = Color.White, AutoScroll = true };
      TabPage maintenance = new TabPage("版本与资料") { BackColor = Color.White, AutoScroll = true };
      TabPage diagnostics = new TabPage("运行记录") { BackColor = Color.White, Padding = new Padding(14) };
      tabs.TabPages.Add(connection); tabs.TabPages.Add(maintenance); tabs.TabPages.Add(diagnostics);
      Label tokenLabel = new Label { Text = "首次建号凭证 · 在网页创建账号时填写", Location = new Point(18, 16), Size = new Size(490, 25) }; connection.Controls.Add(tokenLabel);
      credential.Location = new Point(18, 47); credential.Size = new Size(650, 28); credential.ReadOnly = true; credential.UseSystemPasswordChar = true; credential.BackColor = Color.FromArgb(245, 248, 247); connection.Controls.Add(credential);
      CheckBox showToken = new CheckBox { Text = "显示凭证", Location = new Point(558, 14), Size = new Size(110, 26) }; showToken.CheckedChanged += delegate { credential.UseSystemPasswordChar = !showToken.Checked; }; connection.Controls.Add(showToken);
      connectionNotice.Text = "网页启动后，在“我的 AI → 添加连接”下载接入票，再用这里登记。不需要 npm 命令。"; connectionNotice.Location = new Point(18, 94); connectionNotice.Size = new Size(650, 58); connectionNotice.ForeColor = Color.FromArgb(64, 91, 80); connection.Controls.Add(connectionNotice);
      MakeButton(connection, join, "选择接入票并登记", 18, 160, 206, delegate { SelectTicket(); });
      MakeButton(connection, connectStatus, "查看接入状态", 234, 160, 174, delegate { Connect("connect-status", null); });
      MakeButton(connection, finish, "网页确认后完成登记", 418, 160, 250, delegate { Connect("connect-finish", null); });
      MakeButton(connection, workspace, "本机工作副本", 18, 216, 206, delegate { WorkspaceChoose(); });
      Label workspaceHint = new Label { Text = "选择原目录和副本，确认后再共享。", ForeColor = Color.FromArgb(93, 111, 104), Location = new Point(240, 222), Size = new Size(430, 32) }; connection.Controls.Add(workspaceHint);
      join.Enabled = false; connectStatus.Enabled = false; finish.Enabled = false; workspace.Enabled = false;
      versions.Location = new Point(18, 20); versions.Size = new Size(650, 30); versions.DropDownStyle = ComboBoxStyle.DropDownList; maintenance.Controls.Add(versions);
      MakeButton(maintenance, history, "版本记录", 18, 61, 180, delegate { Work("history"); });
      MakeButton(maintenance, rollback, "回到所选版本", 210, 61, 220, delegate {
        Activation selected = versions.SelectedItem as Activation;
        if (selected == null) { MessageBox.Show(this, "请先点“版本记录”，再选择要恢复的版本。", "选择旧版本"); return; }
        if (MessageBox.Show(this, "将停止当前服务，保留当前资料并恢复所选版本自己的资料副本。\n新版产生的内容仍保留，不会自动合并到旧版。继续？", "回到所选版本", MessageBoxButtons.OKCancel, MessageBoxIcon.Information) == DialogResult.OK) Work("rollback", selected.Id);
      });
      Label migration = new Label { Text = "接续旧账号和项目（可选）：选择旧版 .local 资料目录", Location = new Point(18, 120), Size = new Size(650, 27), ForeColor = Color.FromArgb(93, 111, 104) }; maintenance.Controls.Add(migration);
      legacyPath.Location = new Point(18, 156); legacyPath.Size = new Size(506, 28); legacyPath.ReadOnly = true; legacyPath.BackColor = Color.FromArgb(245, 248, 247); maintenance.Controls.Add(legacyPath);
      MakeButton(maintenance, chooseLegacy, "选择旧资料", 536, 152, 132, delegate {
        if (busy || trialRoot != null) return;
        using (FolderBrowserDialog picker = new FolderBrowserDialog()) { picker.Description = "选择旧版本的 .local 数据目录；程序只做备份恢复到新副本，不覆盖旧目录。"; if (picker.ShowDialog(this) == DialogResult.OK) {
          if (MessageBox.Show(this, "请确认旧版服务和设备执行器已经停止。\n将只读备份所选资料，恢复到新目录；原目录保留。", "迁移已有账号", MessageBoxButtons.OKCancel, MessageBoxIcon.Information) == DialogResult.OK) legacyPath.Text = picker.SelectedPath;
        } }
      });
      MakeButton(maintenance, trial, "独立试用新版…", 18, 214, 210, delegate { SelectTrial(); });
      Label trialHint = new Label { Text = "自选试用位置，与日常工作资料分开。", Location = new Point(244, 220), Size = new Size(420, 32), ForeColor = Color.FromArgb(93, 111, 104) }; maintenance.Controls.Add(trialHint);
      record.Dock = DockStyle.Fill; record.Multiline = true; record.ReadOnly = true; record.ScrollBars = ScrollBars.Both; record.WordWrap = false; record.Font = new Font("Consolas", 10); record.BackColor = Color.FromArgb(245, 248, 247); record.BorderStyle = BorderStyle.None; diagnostics.Controls.Add(record);
      Label footer = new Label { Text = "每个版本单独保存，更新保留旧版及资料副本。首次准备需要网络，不调用 AI。\n保持窗口打开；关闭时会正常停止它启动的服务，账号和项目资料仍保留。", Location = new Point(30, 688), Size = new Size(700, 52), Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right, ForeColor = Color.FromArgb(93, 111, 104) }; Controls.Add(footer);
      FormClosing += delegate(object sender, FormClosingEventArgs e) {
        if (busy || pendingOperation.HasLiveOperation) { e.Cancel = true; MessageBox.Show(this, "准备或切换仍在进行，请等待结果；可先最小化窗口。", "操作进行中"); return; }
        if (!closingAllowed && OwnsService()) {
          e.Cancel = true; busy = true; status.Text = "正在正常停止本窗口的服务…";
          foreach (Button button in new Button[] { prepare, open, stop, rollback, history, join, connectStatus, finish, workspace, trial, chooseLegacy }) button.Enabled = false;
          ThreadPool.QueueUserWorkItem(delegate {
            try { StopOwnedService(); Post(delegate { busy = false; closingAllowed = true; credential.Text = ""; Close(); }); }
            catch (SafeFailure failure) { Post(delegate { busy = false; foreach (Button button in new Button[] { prepare, open, stop, rollback, history }) button.Enabled = true; RefreshConnectButtons(); MessageBox.Show(this, failure.Message, "正在停止服务"); }); }
          }); return;
        }
        credential.Text = "";
      };
      pendingTimer.Interval = 500; pendingTimer.Tick += delegate { ObservePendingOperationExit(); }; pendingTimer.Start();
    }
    protected override void Dispose(bool disposing) {
      if (disposing) { pendingTimer.Stop(); pendingTimer.Dispose(); Process released; if (pendingOperation.TryReleaseExited(out released) && released != null) released.Dispose(); }
      base.Dispose(disposing);
    }
    internal void ObservePendingOperationExit() {
      // Timer callbacks stay on the UI thread. Never queue a stale notice behind
      // a newer action, recover a quarantined frame, or interpret exit 0 as success.
      if (IsDisposed || Disposing || !IsHandleCreated || InvokeRequired || busy) return;
      PendingOperationState.ExitNotice notice;
      if (!pendingOperation.TryCaptureExit(out notice) || !pendingOperation.TryReport(notice)) return;
      WriteStatus(notice.Message); connectionNotice.Text = notice.Message; RefreshConnectButtons();
    }
    sealed class Activation {
      internal readonly string Id, Label; internal Activation(string id, string label) { Id = id; Label = label; }
      public override string ToString() { return Label; }
    }
    void MakeButton(Control parent, Button button, string text, int left, int top, int width, EventHandler action) {
      button.Text = text; button.Location = new Point(left, top); button.Size = new Size(width, 38); button.FlatStyle = FlatStyle.Flat;
      button.BackColor = Color.FromArgb(247, 250, 249); button.ForeColor = Color.FromArgb(35, 83, 65);
      button.FlatAppearance.BorderColor = Color.FromArgb(205, 218, 212); button.FlatAppearance.MouseOverBackColor = Color.FromArgb(231, 241, 236);
      button.Cursor = Cursors.Hand; button.Click += action; parent.Controls.Add(button);
    }
    void Post(Action action) { if (IsDisposed || !IsHandleCreated) return; try { BeginInvoke(action); } catch (InvalidOperationException) {} }
    void Progress(string text) {
      if (IsDisposed) return;
      if (String.IsNullOrEmpty(text) || text.Length > 500 || text.IndexOf('\r') >= 0 || text.IndexOf('\n') >= 0) text = "正在处理版本与运行状态…";
      string safe = text;
      Post(delegate { WriteStatus(safe); });
    }
    void WriteStatus(string safe) { status.Text = safe; if (record.TextLength > 24000) record.Clear(); record.AppendText(DateTime.Now.ToString("HH:mm:ss") + "  " + safe + Environment.NewLine); }
    bool OwnsService() { lock (serviceLock) return supervisor != null && !supervisor.HasExited; }
    void StopOwnedService() {
      Process owned; lock (serviceLock) owned = supervisor;
      if (owned == null) return;
      if (!owned.HasExited) { try { owned.StandardInput.WriteLine("stop"); owned.StandardInput.Flush(); } catch (IOException) {} if (!owned.WaitForExit(30000)) throw new SafeFailure("正常停止仍在进行，请稍后再点停止；程序没有强制结束数据库进程。"); }
      lock (serviceLock) if (supervisor == owned) { supervisor = null; browserUrl = null; }
    }
    string Control() { string entry = Path.Combine(packageRoot, "source", "scripts", "distribution", "control.mjs"); Bootstrap.AssertOrdinaryPath(entry); if (!File.Exists(entry)) throw new SafeFailure("准备包不完整：缺少受控启动程序，请重新取得完整版本包。"); return entry; }
    string SelectedInstallationRoot() {
      if (trialRoot != null && !String.Equals(Bootstrap.IndependentInstallationRoot(Path.GetDirectoryName(trialRoot), dailyRoot, packageRoot), installRoot, StringComparison.Ordinal)) throw new SafeFailure("独立试用目录发生变化；请保留现场并重新核实。");
      return installRoot;
    }
    Process CoreProcess(string action, string activation, string ticket = null) {
      SelectedInstallationRoot();
      List<string> args = new List<string>(new string[] { Control(), action, "--root", installRoot, "--runtime", Path.Combine(runtime, "node.exe") });
      if (action == "prepare") { args.Add("--package"); args.Add(packageRoot); if (trialRoot == null && !String.IsNullOrEmpty(legacySelection)) { args.Add("--legacy-data"); args.Add(legacySelection); } }
      if (action == "start") { args.Add("--port"); args.Add(ServicePort.ToString(System.Globalization.CultureInfo.InvariantCulture)); }
      if (!String.IsNullOrEmpty(activation)) { args.Add("--activation"); args.Add(activation); }
      if (action == "connect-join" && !String.IsNullOrEmpty(ticket)) { args.Add("--ticket"); args.Add(ticket); }
      ProcessStartInfo info = new ProcessStartInfo(Path.Combine(runtime, "node.exe")); info.UseShellExecute = false; info.CreateNoWindow = true; info.WorkingDirectory = packageRoot; info.RedirectStandardInput = true; info.RedirectStandardOutput = true; info.RedirectStandardError = true; info.StandardOutputEncoding = Encoding.UTF8; info.StandardErrorEncoding = Encoding.UTF8;
      List<string> quoted = new List<string>(); foreach (string argument in args) quoted.Add(Bootstrap.QuoteArgument(argument)); info.Arguments = String.Join(" ", quoted.ToArray());
      Bootstrap.CleanProcessEnvironment(info);
      return Process.Start(info);
    }
    IDictionary<string, object> ReadFrame(Task<string> line, int timeout) {
      if (!line.Wait(timeout)) throw new SafeFailure("操作仍可能进行中，请保留窗口并核实进程；没有自动重试。");
      string value = line.Result; if (value == null) return null;
      if (value.Length == 0 || value.Length > 1024 * 1024) throw new SafeFailure("程序输出格式不兼容，结果待核实。");
      try { return Bootstrap.Object(Bootstrap.Json.DeserializeObject(value)); } catch (SafeFailure) { throw; } catch { throw new SafeFailure("程序返回格式无效，结果待核实。"); }
    }
    void ApplyFrame(IDictionary<string, object> frame) {
      string message = Bootstrap.StringField(frame, "message"); if (!String.IsNullOrEmpty(message)) Progress(message);
      if (Bootstrap.StringField(frame, "state") == "error") throw new SafeFailure(!String.IsNullOrEmpty(message) && message.Length <= 500 ? message : "程序未完成操作，结果待核实；没有自动重试。");
      string url = Bootstrap.StringField(frame, "url"); Uri parsed;
      if (!String.IsNullOrEmpty(url)) {
        if (!Uri.TryCreate(url, UriKind.Absolute, out parsed) || parsed.Scheme != "http" || parsed.Host != "127.0.0.1" || parsed.Port != ServicePort || !String.IsNullOrEmpty(parsed.UserInfo) || (parsed.AbsolutePath != "/" && parsed.AbsolutePath != "") || parsed.Query != "" || parsed.Fragment != "") throw new SafeFailure("启动地址校验失败。");
        browserUrl = url;
      }
      string token = Bootstrap.StringField(frame, "bootstrapToken");
      if (!String.IsNullOrEmpty(token) && Bootstrap.StringField(frame, "state") == "ready") {
        if (token.Length > 160) throw new SafeFailure("初始化凭证格式无效。");
        Post(delegate { credential.Text = token; });
      }
    }
    void LoadHistory(IDictionary<string, object> result) {
      if (!result.ContainsKey("history")) return;
      object[] entries = result["history"] as object[]; if (entries == null) return;
      List<Activation> options = new List<Activation>();
      string currentId = result.ContainsKey("current") && result["current"] != null ? Bootstrap.StringField(Bootstrap.Object(result["current"]), "activationId") : "";
      foreach (object raw in entries) {
        IDictionary<string, object> row = Bootstrap.Object(raw); string id = Bootstrap.StringField(row, "activationId"); Guid parsed;
        if (!Guid.TryParse(id, out parsed) || id == currentId) continue;
        string version = Bootstrap.StringField(row, "version"), release = Bootstrap.StringField(row, "releaseId");
        string created = Bootstrap.StringField(row, "createdAt"); DateTime date; string stamp = DateTime.TryParse(created, out date) ? date.ToLocalTime().ToString("yyyy-MM-dd HH:mm") : "";
        options.Add(new Activation(parsed.ToString(), (version == "" ? release : version) + " · " + stamp + " · " + id.Substring(0, 8)));
      }
      Post(delegate { versions.Items.Clear(); foreach (Activation option in options) versions.Items.Add(option); if (versions.Items.Count > 0) versions.SelectedIndex = 0; });
    }
    static Task Drain(StreamReader stream) { return Task.Factory.StartNew(delegate { try { char[] buffer = new char[4096]; while (stream.Read(buffer, 0, buffer.Length) > 0) {} } catch (IOException) {} }); }
    IDictionary<string, object> ShortOperation(string action, string activation, string ticket = null) {
      Process operation = CoreProcess(action, activation, ticket); Task errors = Drain(operation.StandardError); IDictionary<string, object> final = null; bool completed = false;
      BoundedFrameReader output = new BoundedFrameReader(operation.StandardOutput);
      int timeout = action.StartsWith("connect-", StringComparison.Ordinal) ? 60000 : 15 * 60 * 1000; Stopwatch elapsed = Stopwatch.StartNew();
      try {
        while (true) { int remaining = timeout - (int)elapsed.ElapsedMilliseconds; if (remaining <= 0) throw new SafeFailure("操作仍可能进行中，结果待核实；没有强制结束或自动重试。"); IDictionary<string, object> frame = ReadFrame(output.ReadLineAsync(), remaining); if (frame == null) break; ApplyFrame(frame); final = frame; }
        if (!operation.WaitForExit(30000) || final == null || (operation.ExitCode != 0 && !(action.StartsWith("connect-", StringComparison.Ordinal) && Bootstrap.StringField(final, "state") == "connect" && Bootstrap.StringField(final, "stage") == "unverified"))) throw new SafeFailure("准备或切换未完成，请保留记录检查；之前版本仍保留，没有自动重试。");
        errors.Wait(1000); completed = true; LoadHistory(final); return final;
      } finally {
        // A transaction still running after uncertain output is retained. Disposing a Process never kills it.
        if (completed) operation.Dispose(); else { output.Quarantine(); pendingOperation.Retain(operation, action); }
      }
    }
    void StartService() {
      if (OwnsService()) { OpenBrowser(); return; }
      Process owned = CoreProcess("start", null); Task errors = Drain(owned.StandardError);
      BoundedFrameReader output = new BoundedFrameReader(owned.StandardOutput);
      lock (serviceLock) supervisor = owned;
      try {
        while (true) {
          IDictionary<string, object> frame = ReadFrame(output.ReadLineAsync(), 60000);
          if (frame == null) throw new SafeFailure("启动未完成，请检查运行记录；没有自动重试。"); ApplyFrame(frame);
          if (Bootstrap.StringField(frame, "state") == "ready") { Progress("同舟已打开。保持窗口打开；退出时会正常停止服务。"); OpenBrowser(); break; }
        }
        ThreadPool.QueueUserWorkItem(delegate {
          try { while (!owned.HasExited) { IDictionary<string, object> frame = ReadFrame(output.ReadLineAsync(), Int32.MaxValue); if (frame == null) break; ApplyFrame(frame); } owned.WaitForExit(); }
          catch { output.Quarantine(); Progress("服务状态需要核实；没有自动重启或重复执行。"); }
          finally { lock (serviceLock) if (supervisor == owned && owned.HasExited) { supervisor = null; browserUrl = null; } if (owned.HasExited && owned.ExitCode != 0) Progress("服务已异常退出；资料保留，没有自动重启。"); errors.Wait(1000); Post(delegate { RefreshConnectButtons(); }); }
        });
      } catch { output.Quarantine(); StopOwnedService(); throw; }
    }
    string ChooseInstalledVersion(IDictionary<string, object> current, IDictionary<string, object> package, bool knownHistory) {
      if (IsDisposed) return "cancel";
      return (string)Invoke(new Func<string>(delegate {
        using (Form choice = new Form()) {
          choice.Text = "已安装另一个版本"; choice.StartPosition = FormStartPosition.CenterParent; choice.FormBorderStyle = FormBorderStyle.FixedDialog; choice.MaximizeBox = false; choice.MinimizeBox = false; choice.ClientSize = new Size(720, 245); choice.Font = Font;
          string version = Bootstrap.StringField(current, "version"), offered = Bootstrap.StringField(package, "version");
          string currentHash = Bootstrap.StringField(current, "sourceHash"), packageHash = Bootstrap.StringField(package, "sourceHash");
          if (currentHash.Length >= 12) version += "（构建 " + currentHash.Substring(0, 12) + "）";
          if (packageHash.Length >= 12) offered += "（构建 " + packageHash.Substring(0, 12) + "）";
          Label details = new Label { Text = "当前正在使用：" + version + "\n这个准备包：" + offered + "\n默认启动当前已安装版本。尝试本包需要明确准备并切换，旧版本和资料会保留。" + (knownHistory ? "\n这个包已存在于版本记录，请在主窗口选择准确记录恢复。" : ""), Location = new Point(25, 24), Size = new Size(670, 115) }; choice.Controls.Add(details);
          Button currentButton = new Button { Text = "启动当前版本（推荐）", DialogResult = DialogResult.Yes, Location = new Point(25, 165), Size = new Size(225, 43), BackColor = Color.FromArgb(26, 71, 116), ForeColor = Color.White }; choice.Controls.Add(currentButton);
          Button packageButton = new Button { Text = "准备此包并切换", DialogResult = DialogResult.No, Location = new Point(267, 165), Size = new Size(220, 43), Enabled = !knownHistory }; choice.Controls.Add(packageButton);
          Button cancelButton = new Button { Text = "取消", DialogResult = DialogResult.Cancel, Location = new Point(504, 165), Size = new Size(190, 43) }; choice.Controls.Add(cancelButton);
          choice.AcceptButton = currentButton; choice.CancelButton = cancelButton;
          DialogResult selected = choice.ShowDialog(this); return selected == DialogResult.Yes ? "current" : selected == DialogResult.No ? "package" : "cancel";
        }
      }));
    }
    bool HistoricalRelease(IDictionary<string, object> status, string release) {
      if (!status.ContainsKey("history")) return false; object[] history = status["history"] as object[]; if (history == null) return false;
      foreach (object row in history) if (Bootstrap.StringField(Bootstrap.Object(row), "releaseId") == release) return true; return false;
    }
    void OpenBrowser() { if (String.IsNullOrEmpty(browserUrl)) return; try { Process.Start(browserUrl); } catch { Progress("网页地址：" + browserUrl + "；默认浏览器没有打开，请手动复制此地址。"); } }
    void WorkspaceChoose() {
      if (busy || !OwnsService() || pendingOperation.HasLiveOperation || workspaceTerminal != null && !workspaceTerminal.HasExited) return;
      busy = true; RefreshConnectButtons(); connectionNotice.Text = "正在核对本机工作副本入口；不会启动AI。";
      ThreadPool.QueueUserWorkItem(delegate {
        try {
          Bootstrap.VerifyPackage(packageRoot); runtime = Bootstrap.PrepareRuntime(SelectedInstallationRoot(), Progress, false);
          ProcessStartInfo info = new ProcessStartInfo(Path.Combine(runtime, "node.exe"));
          info.UseShellExecute = false; info.CreateNoWindow = false; info.WorkingDirectory = packageRoot;
          // Direct CreateProcess argv. No cmd.exe, expansion or cloud command.
          string[] args = new string[] { Control(), "workspace-choose", "--root", installRoot, "--runtime", Path.Combine(runtime, "node.exe") };
          List<string> quoted = new List<string>(); foreach (string argument in args) quoted.Add(Bootstrap.QuoteArgument(argument)); info.Arguments = String.Join(" ", quoted.ToArray()); Bootstrap.CleanProcessEnvironment(info);
          Process opened = Process.Start(info); workspaceTerminal = opened; opened.EnableRaisingEvents = true;
          opened.Exited += delegate { Post(delegate { RefreshConnectButtons(); }); };
          Post(delegate { connectionNotice.Text = "请在终端选择原目录、副本根与文件，再由本人确认是否上传正文；不会启动AI。"; });
        } catch (Exception error) { Post(delegate { connectionNotice.Text = error is SafeFailure ? error.Message : "本机工作副本终端未能启动；没有自动重试或调用AI。"; }); }
        finally { Post(delegate { busy = false; RefreshConnectButtons(); }); }
      });
    }
    void RefreshConnectButtons() {
      bool terminalLive = workspaceTerminal != null && !workspaceTerminal.HasExited;
      bool ready = !busy && OwnsService() && !pendingOperation.HasLiveOperation;
      join.Enabled = ready; connectStatus.Enabled = ready; finish.Enabled = ready; workspace.Enabled = ready && !terminalLive;
      bool modeReady = !busy && !OwnsService() && !pendingOperation.HasLiveOperation && !terminalLive;
      trial.Enabled = modeReady; chooseLegacy.Enabled = modeReady && trialRoot == null;
    }
    void SelectTrial() {
      if (busy || OwnsService() || pendingOperation.HasLiveOperation || workspaceTerminal != null && !workspaceTerminal.HasExited) return;
      Process released;
      if (!pendingOperation.TryReleaseExited(out released)) return;
      if (released != null) released.Dispose();
      string selected = null;
      if (trialRoot == null) {
        using (FolderBrowserDialog picker = new FolderBrowserDialog()) {
          picker.Description = "选择保存试用资料的文件夹。同舟会建立独立子目录；重开试用时选择同一文件夹。";
          picker.ShowNewFolderButton = true; if (picker.ShowDialog(this) != DialogResult.OK) return;
          try { Bootstrap.VerifyPackage(packageRoot); selected = Bootstrap.IndependentInstallationRoot(picker.SelectedPath, dailyRoot, packageRoot); }
          catch (Exception error) { MessageBox.Show(this, error is SafeFailure ? error.Message : "试用目录未通过检查；原版本和资料保留，请选择私有 NTFS 文件夹。", "独立试用未开始"); return; }
        }
      }
      trialRoot = selected; installRoot = trialRoot ?? dailyRoot;
      // Mode changes never carry a runtime, login credential, migration path,
      // connection ticket, history selection or browser URL across installations.
      runtime = null; browserUrl = null; legacySelection = null; legacyPath.Clear(); credential.Clear(); versions.Items.Clear(); pinnedCurrent = false;
      prepare.Text = "准备并启动"; trial.Text = trialRoot == null ? "独立试用新版…" : "返回日常模式";
      connectionNotice.Text = trialRoot == null ? "网页启动后，在“我的 AI → 添加连接”下载接入票，再用这里登记。不需要 npm 命令。" : "独立试用使用4382端口、独立账号及设备身份，不会导入日常资料。";
      WriteStatus(trialRoot == null ? "已返回日常模式；点击“准备并启动”进入原安装。" : "试用资料存放在：" + installRoot + "。请点击“准备并启动”，并在试用网页新建测试账号。");
      RefreshConnectButtons();
    }
    void SelectTicket() {
      if (busy || !OwnsService()) return;
      using (OpenFileDialog picker = new OpenFileDialog()) {
        picker.Title = "选择从本人同舟网页下载的接入票"; picker.Filter = "同舟接入票 (*.json)|*.json"; picker.Multiselect = false; picker.CheckFileExists = true;
        if (picker.ShowDialog(this) == DialogResult.OK) Connect("connect-join", picker.FileName);
      }
    }
    void ApplyConnectResult(IDictionary<string, object> frame, string action) {
      string display = Bootstrap.ConnectNotice(frame, action);
      Post(delegate { connectionNotice.Text = display; });
    }
    void Connect(string action, string selectedTicket) {
      if (busy || !OwnsService()) return;
      Process released;
      if (!pendingOperation.TryReleaseExited(out released)) { MessageBox.Show(this, "上次请求仍可能进行中，请等待结果后查看接入状态；没有自动重试。", "接入结果待核实"); return; }
      if (released != null) released.Dispose();
      busy = true; foreach (Button button in new Button[] { prepare, open, stop, rollback, history, join, connectStatus, finish, workspace, trial, chooseLegacy }) button.Enabled = false;
      connectionNotice.Text = "正在核对接入环境；不安装 Agent，不调用模型。";
      ThreadPool.QueueUserWorkItem(delegate {
        string staged = null;
        try {
          Bootstrap.VerifyPackage(packageRoot); runtime = Bootstrap.PrepareRuntime(SelectedInstallationRoot(), Progress, false);
          if (action == "connect-join") staged = Bootstrap.StageTicket(selectedTicket, installRoot);
          ApplyConnectResult(ShortOperation(action, null, staged), action);
        } catch (Exception error) {
          string safe = error is SafeFailure ? error.Message : "接入结果待核实。请查看接入状态，不重复登记。"; Progress(safe); Post(delegate { connectionNotice.Text = safe; });
        } finally {
          if (staged != null && !pendingOperation.HasLiveOperation) { try { File.Delete(staged); } catch (IOException) {} }
          Post(delegate { busy = false; foreach (Button button in new Button[] { prepare, open, stop, rollback, history }) button.Enabled = true; RefreshConnectButtons(); });
        }
      });
    }
    void Work(string action) { Work(action, null); }
    void Work(string action, string activation) {
      if (busy) return;
      if ((action == "prepare" || action == "start") && OwnsService()) { OpenBrowser(); return; }
      Process released;
      if (!pendingOperation.TryReleaseExited(out released)) { MessageBox.Show(this, "上次准备仍可能进行中，请等待进程结束后读取版本记录；没有自动重试。", "结果待核实"); return; }
      if (released != null) released.Dispose();
      busy = true; foreach (Button button in new Button[] { prepare, open, stop, rollback, history, join, connectStatus, finish, workspace, trial, chooseLegacy }) button.Enabled = false;
      // Keep an existing first-account credential while opening history or the browser.
      if (action == "prepare" || action == "rollback") credential.Text = "";
      legacySelection = trialRoot == null ? legacyPath.Text : null;
      ThreadPool.QueueUserWorkItem(delegate {
        try {
          if (action == "stop") { StopOwnedService(); Progress("此窗口启动的服务已停止。资料保留；其他窗口的服务请在原窗口停止。"); return; }
          Progress("校验完整版本包…"); IDictionary<string, object> package = Bootstrap.VerifyPackage(packageRoot);
          runtime = Bootstrap.PrepareRuntime(SelectedInstallationRoot(), Progress, action == "prepare");
          if (action == "prepare" && !pinnedCurrent) {
            IDictionary<string, object> installed = null;
            Progress("正在核对当前版本状态…");
            try { installed = ShortOperation("status", null); }
            catch (SafeFailure failure) {
              if (!Bootstrap.ProtectedUpgradeReason(failure.Message)) throw;
              if (!pendingOperation.WaitAndReleaseExited(10000)) throw new SafeFailure("旧版状态检查仍待核实，请保留窗口并等待；没有自动切换。");
              Progress("当前版不能继续执行。本次将独立准备新版，保留旧版、现场和资料副本。");
            }
            if (installed != null && installed.ContainsKey("current") && installed["current"] != null) {
              IDictionary<string, object> current = Bootstrap.Object(installed["current"]); string candidate = Bootstrap.StringField(package, "releaseId");
              if (Bootstrap.StringField(current, "releaseId") != candidate) {
                string selected = ChooseInstalledVersion(current, package, HistoricalRelease(installed, candidate));
                if (selected == "cancel") { Progress("已取消切换；当前版本和资料没有改变。"); return; }
                if (selected == "current") { pinnedCurrent = true; Post(delegate { prepare.Text = "启动当前版本"; }); StartService(); return; }
              }
            }
          }
          if (action == "prepare" || action == "rollback") {
            StopOwnedService(); Progress(action == "prepare" ? "核对版本与资料，准备依赖和网页…" : "保留当前资料并恢复所选版本…");
            ShortOperation(action, activation);
            if (action == "rollback") { pinnedCurrent = true; Post(delegate { prepare.Text = "启动当前版本"; }); }
            StartService();
          } else if (action == "start") StartService();
          else { IDictionary<string, object> result = ShortOperation(action, null); if (Bootstrap.StringField(result, "message") == "") Progress("版本记录已读取。可选择历史版本后回退。"); }
        } catch (Exception error) {
          Progress(error is SafeFailure ? error.Message : "环境准备没有完成。请检查网络、本机 NTFS 文件夹或系统策略；原版本仍保留，未自动重试。");
        } finally { if (!IsDisposed) Post(delegate { busy = false; foreach (Button button in new Button[] { prepare, open, stop, rollback, history }) button.Enabled = true; RefreshConnectButtons(); }); }
      });
    }
  }
  internal static class Program {
    [STAThread] static int Main(string[] args) {
      try {
        if (args.Length == 1 && args[0] == "--self-test") { try { Bootstrap.SelfTest(); Console.WriteLine("Windows bootstrap self-test passed; no download or installation."); return 0; } catch { Console.Error.WriteLine("Windows bootstrap self-test failed."); return 1; } }
        if (args.Length == 2 && args[0] == "--verify-package") { try { Bootstrap.VerifyPackage(Bootstrap.NormalizeDirectory(args[1])); return 0; } catch { Console.Error.WriteLine("Windows package integrity check failed."); return 1; } }
        if (args.Length != 1) throw new SafeFailure("请双击完整准备包中的“开始使用-Windows.cmd”。");
        Bootstrap.AssertPrivate(Application.StartupPath, true);
        Application.EnableVisualStyles(); Application.SetCompatibleTextRenderingDefault(false); Application.Run(new SetupWindow(args[0])); return 0;
      } catch (Exception error) { MessageBox.Show(error is SafeFailure ? error.Message : "启动器未能打开。请保留完整准备包并核对系统组件或组织策略；不会绕过保护。", "同舟启动未完成", MessageBoxButtons.OK, MessageBoxIcon.Information); return 1; }
    }
  }
}
