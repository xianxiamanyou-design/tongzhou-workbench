import { spawn } from "node:child_process";
import { win32 } from "node:path";
import { z } from "zod";
import { windowsPowerShell51Context, windowsPowerShell51ModulePrelude } from "./windows-powershell.mjs";
const sid = z.string().regex(/^S-1-(?:\d+-)*\d+$/).max(180);
const aclReport = z.object({
  filesystem: z.literal("NTFS"),
  currentSid: sid,
  ownerSid: sid,
  protected: z.boolean(),
  reparse: z.literal(false),
  directory: z.boolean(),
  rules: z.array(z.object({ sid, type: z.enum(["Allow", "Deny"]), rights: z.number().int().positive() }).strict()).min(1).max(64)
}).strict();
function validateWindowsDeviceAcl(raw, directory, protectedRoot = false) {
  const report = aclReport.parse(raw), trusted = /* @__PURE__ */ new Set([report.currentSid, "S-1-5-18", "S-1-5-32-544"]);
  if (report.directory !== directory || !trusted.has(report.ownerSid) || protectedRoot && !report.protected || !report.rules.some((r) => r.type === "Allow" && r.sid === report.currentSid) || report.rules.some((r) => r.type === "Allow" && !trusted.has(r.sid))) throw Error("Windows\u8BBE\u5907\u76EE\u5F55\u6216\u6587\u4EF6\u5FC5\u987B\u53EA\u5141\u8BB8\u672C\u4EBA\u3001SYSTEM\u548C\u7BA1\u7406\u5458\u8BBF\u95EE");
  return report;
}
const windowsDeviceAclProgram = String.raw`
${windowsPowerShell51ModulePrelude}
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
try {
 $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
 $path = [System.IO.Path]::GetFullPath([string]$request.path)
 $drive = New-Object System.IO.DriveInfo([System.IO.Path]::GetPathRoot($path))
 if ($drive.DriveFormat -ne 'NTFS') { throw 'filesystem' }
 $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
 $cursor = $path
 while ($cursor) {
  if (Test-Path -LiteralPath $cursor) {
   $item = Get-Item -LiteralPath $cursor -Force
   if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'reparse' }
  }
  $parent = [System.IO.Directory]::GetParent($cursor)
  if ($null -eq $parent) { break }
  $cursor = $parent.FullName
 }
 if ($request.operation -eq 'ensure-directory' -and !(Test-Path -LiteralPath $path)) {
  $security = New-Object System.Security.AccessControl.DirectorySecurity
  $security.SetOwner($identity)
  $security.SetAccessRuleProtection($true,$false)
  foreach ($principal in @($identity.Value,'S-1-5-18','S-1-5-32-544')) {
   $identifier = New-Object System.Security.Principal.SecurityIdentifier($principal)
   $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($identifier,'FullControl','ContainerInherit, ObjectInherit','None','Allow')
   $security.AddAccessRule($rule)
  }
  # Apply the private ACL at creation, not after creating a public directory.
  [void][System.IO.Directory]::CreateDirectory($path,$security)
 }
 $item = Get-Item -LiteralPath $path -Force
 if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'reparse' }
 $acl = Get-Acl -LiteralPath $path
 $rules = @($acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]) | ForEach-Object {
  @{sid=$_.IdentityReference.Value;type=$_.AccessControlType.ToString();rights=[int]$_.FileSystemRights}
 })
 @{filesystem=$drive.DriveFormat;currentSid=$identity.Value;ownerSid=$acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value;
   protected=$acl.AreAccessRulesProtected;reparse=$false;directory=[bool]$item.PSIsContainer;rules=$rules} | ConvertTo-Json -Depth 5 -Compress
} catch { [Console]::Out.WriteLine('{"error":"private-storage-check-failed"}'); exit 1 }
`;
function windowsDevicePrivacyRequest(path, operation) {
  if (!["ensure-directory", "audit-directory", "audit-file"].includes(operation) || !/^[A-Za-z]:[\\/]/.test(path) || path.length > 240 || /[\x00-\x1f*?]/.test(path) || path.slice(2).includes(":") || path.slice(3).split(/[\\/]/).some((p) => !p || p === "." || p === ".." || /[. ]$/.test(p) || /^(?:CON|NUL|PRN|AUX|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(p))) throw Error("Windows\u8BBE\u5907\u5B58\u50A8\u9700\u8981\u672C\u5730NTFS\u666E\u901A\u8DEF\u5F84");
  return JSON.stringify({ path: win32.normalize(path), operation });
}
const windowsUserDataFoldersProgram = String.raw`
${windowsPowerShell51ModulePrelude}
$ErrorActionPreference = 'Stop'
try {
 if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') { throw 'language-mode' }
 [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
 @{local=[Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData);
   roaming=[Environment]::GetFolderPath([Environment+SpecialFolder]::ApplicationData)} | ConvertTo-Json -Compress
} catch { [Console]::Out.WriteLine('{"error":"known-folder-check-failed"}'); exit 1 }
`;
function validateWindowsUserDataFolders(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).sort().join(",") !== "local,roaming") throw Error("Windows\u8BBE\u5907\u5B58\u50A8\u7CFB\u7EDF\u8D44\u6599\u76EE\u5F55\u8FD4\u56DE\u683C\u5F0F\u4E0D\u517C\u5BB9");
  const report = raw, paths = {};
  for (const name of ["local", "roaming"]) {
    const path = report[name];
    if (typeof path !== "string" || !/^[A-Za-z]:[\\/]/.test(path) || path.length > 200 || /[\x00-\x1f*?]/.test(path) || path.slice(2).includes(":") || path.slice(3).split(/[\\/]/).some((p) => !p || p === "." || p === ".." || /[. ]$/.test(p) || /^(?:CON|NUL|PRN|AUX|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(p))) throw Error("Windows\u8BBE\u5907\u5B58\u50A8\u7CFB\u7EDF\u8D44\u6599\u76EE\u5F55\u9700\u8981\u672C\u673A\u666E\u901A\u8DEF\u5F84");
    paths[name] = win32.normalize(path);
  }
  return paths;
}
async function runStorageProgram(program, input) {
  const selected = {};
  for (const name of ["SYSTEMROOT", "WINDIR", "TEMP", "TMP"]) {
    const entry = Object.entries(process.env).find(([key]) => key.toUpperCase() === name);
    if (entry) selected[name] = entry[1];
  }
  const { binary, env } = windowsPowerShell51Context(selected);
  env.PATH = win32.join(win32.dirname(win32.dirname(win32.dirname(win32.dirname(binary)))), "System32");
  const result = await new Promise((resolveResult) => {
    let child;
    try {
      child = spawn(binary, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", program], { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false });
    } catch {
      resolveResult({ status: null, signal: null, stdout: "", error: Object.assign(Error("storage-host-unavailable"), { code: "TZ_STORAGE_NOT_STARTED" }) });
      return;
    }
    let started = false, error, bytes = 0, overflow = false;
    const chunks = [];
    child.once("spawn", () => {
      started = true;
    });
    child.on("error", (e) => {
      error = e;
    });
    child.stdout.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > 32768) {
        overflow = true;
        chunks.length = 0;
      } else if (!overflow) chunks.push(chunk);
    });
    child.stdout.on("error", () => {
      error = Object.assign(Error("storage-output-unverified"), { code: "EPIPE" });
    });
    child.stderr.on("data", () => {
    });
    child.stderr.on("error", () => {
      error = Object.assign(Error("storage-output-unverified"), { code: "EPIPE" });
    });
    child.stdin.on("error", () => {
      error = Object.assign(Error("storage-input-unverified"), { code: "EPIPE" });
    });
    child.once("close", (status, signal) => {
      let stdout = "";
      try {
        stdout = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
      } catch {
      }
      if (!started && !error) error = Object.assign(Error("storage-host-unavailable"), { code: "TZ_STORAGE_NOT_STARTED" });
      if (overflow) error = Object.assign(Error("storage-output-limit"), { code: "ENOBUFS" });
      resolveResult({ status, signal, stdout, error });
    });
    try {
      child.stdin.end(input);
    } catch {
      error = Object.assign(Error("storage-input-unverified"), { code: "EPIPE" });
    }
  });
  return result;
}
async function auditWindowsDevicePrivateStorageAsync(path, operation) {
  if (process.platform !== "win32") throw Error("\u5F02\u6B65Windows\u79C1\u6709\u5B58\u50A8\u68C0\u67E5\u4EC5\u5728Windows\u8BBE\u5907\u4E0A\u53EF\u7528");
  const input = windowsDevicePrivacyRequest(path, operation);
  return validateWindowsDeviceAuditProcess(await runStorageProgram(windowsDeviceAclProgram, input), operation);
}
async function windowsUserDataFoldersAsync() {
  if (process.platform !== "win32") throw Error("Windows\u7CFB\u7EDF\u8D44\u6599\u76EE\u5F55\u68C0\u67E5\u4EC5\u5728Windows\u8BBE\u5907\u4E0A\u53EF\u7528");
  const result = await runStorageProgram(windowsUserDataFoldersProgram);
  if (result.error || result.signal !== null || result.status !== 0) throw Object.assign(Error("Windows\u7CFB\u7EDF\u8D44\u6599\u76EE\u5F55\u8BFB\u53D6\u672A\u901A\u8FC7\uFF1B\u4FDD\u7559\u5DF2\u6709\u8EAB\u4EFD\uFF0C\u4E0D\u91C7\u7528\u73AF\u5883\u53D8\u91CF\u6216\u7528\u6237\u76EE\u5F55\u731C\u6D4B"), { diagnosticCode: "TZ_WINDOWS_FOLDERS_CHECK_FAILED" });
  try {
    return validateWindowsUserDataFolders(JSON.parse(result.stdout.replace(/^\uFEFF/, "")));
  } catch {
    throw Object.assign(Error("Windows\u7CFB\u7EDF\u8D44\u6599\u76EE\u5F55\u8FD4\u56DE\u683C\u5F0F\u4E0D\u517C\u5BB9\uFF1B\u4FDD\u7559\u5DF2\u6709\u8EAB\u4EFD\uFF0C\u4E0D\u91C7\u7528\u73AF\u5883\u53D8\u91CF\u6216\u7528\u6237\u76EE\u5F55\u731C\u6D4B"), { diagnosticCode: "TZ_WINDOWS_FOLDERS_RESPONSE_INVALID" });
  }
}
function validateWindowsDeviceAuditProcess(result, operation) {
  const reject = (diagnosticCode, message) => {
    throw Object.assign(Error(message), { diagnosticCode, storageOperation: operation });
  };
  if (result.error) {
    const code = result.error.code;
    if (code === "ETIMEDOUT") reject("TZ_WINDOWS_STORAGE_TIMEOUT", "Windows\u79C1\u6709\u5B58\u50A8\u68C0\u67E5\u7B49\u5F85\u8D85\u65F6\uFF1B\u4FDD\u7559\u5DF2\u6709\u76EE\u5F55\u4E0E\u8BB0\u5F55\uFF0C\u8BF7\u5148\u8BCA\u65AD\u7CFB\u7EDFPowerShell\u7684\u542F\u52A8\u4E0E\u6A21\u5757\u52A0\u8F7D\uFF0C\u4E0D\u80FD\u636E\u6B64\u5224\u65AD\u6743\u9650\u4E0D\u5408\u683C\u3002");
    if (code === "ENOBUFS") reject("TZ_WINDOWS_STORAGE_OUTPUT_LIMIT", "Windows\u79C1\u6709\u5B58\u50A8\u68C0\u67E5\u8FD4\u56DE\u5185\u5BB9\u8D85\u8FC7\u9650\u5236\uFF1B\u672A\u91C7\u7528\u4E0D\u5B8C\u6574\u7ED3\u679C\uFF0C\u8BF7\u4FDD\u7559\u76EE\u5F55\u4E0E\u8BB0\u5F55\u3002");
    reject("TZ_WINDOWS_STORAGE_HOST_UNAVAILABLE", "Windows\u79C1\u6709\u5B58\u50A8\u68C0\u67E5\u7A0B\u5E8F\u672A\u80FD\u6B63\u5E38\u542F\u52A8\u6216\u901A\u4FE1\uFF1B\u8BF7\u6838\u5BF9\u7CFB\u7EDFPowerShell\uFF0C\u672A\u653E\u5BBD\u6587\u4EF6\u6743\u9650\u3002");
  }
  if (result.signal !== null || result.status === null) reject("TZ_WINDOWS_STORAGE_INTERRUPTED", "Windows\u79C1\u6709\u5B58\u50A8\u68C0\u67E5\u88AB\u4E2D\u65AD\uFF0C\u4E0D\u80FD\u5224\u65AD\u662F\u5426\u5DF2\u5EFA\u7ACB\u76EE\u5F55\uFF1B\u4FDD\u7559\u5DF2\u6709\u8BB0\u5F55\uFF0C\u672A\u653E\u5BBD\u6743\u9650\u3002");
  if (result.status !== 0) reject("TZ_WINDOWS_STORAGE_CHECK_REJECTED", "Windows\u79C1\u6709\u5B58\u50A8\u68C0\u67E5\u7A0B\u5E8F\u62D2\u7EDD\u7EE7\u7EED\uFF1B\u8BF7\u6838\u5BF9\u7CFB\u7EDFPowerShell\u3001NTFS\u53CA\u76EE\u5F55\u6743\u9650\uFF0C\u539F\u8BB0\u5F55\u4FDD\u7559\u3002");
  let parsed;
  try {
    parsed = JSON.parse(result.stdout.replace(/^\uFEFF/, ""));
  } catch {
    reject("TZ_WINDOWS_STORAGE_RESPONSE_INVALID", "Windows\u79C1\u6709\u5B58\u50A8\u68C0\u67E5\u8FD4\u56DE\u683C\u5F0F\u4E0D\u517C\u5BB9\uFF1B\u672A\u91C7\u7528\u4E0D\u5B8C\u6574\u7ED3\u679C\u6216\u653E\u5BBD\u6743\u9650\u3002");
  }
  try {
    return validateWindowsDeviceAcl(parsed, operation !== "audit-file", operation === "ensure-directory");
  } catch {
    reject("TZ_WINDOWS_STORAGE_PERMISSION_REJECTED", "Windows\u79C1\u6709\u5B58\u50A8\u7684\u6587\u4EF6\u7C7B\u578B\u3001\u6240\u6709\u8005\u6216\u8BBF\u95EE\u89C4\u5219\u672A\u901A\u8FC7\u6838\u5BF9\uFF1B\u672A\u653E\u5BBD\u6743\u9650\uFF0C\u8BF7\u4FDD\u7559\u539F\u76EE\u5F55\u4E0E\u8BB0\u5F55\u3002");
  }
}
export {
  auditWindowsDevicePrivateStorageAsync,
  validateWindowsDeviceAcl,
  validateWindowsDeviceAuditProcess,
  validateWindowsUserDataFolders,
  windowsDeviceAclProgram,
  windowsDevicePrivacyRequest,
  windowsUserDataFoldersAsync,
  windowsUserDataFoldersProgram
};
