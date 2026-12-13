import { chmodSync, lstatSync, realpathSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve, win32 } from 'node:path';
import { spawnSync } from 'node:child_process';
import { z } from 'zod';
import { assertDevicePrivateDirectory, assertDevicePrivateFile, validateWindowsDeviceAcl, windowsDeviceAclProgram, windowsDevicePrivacyRequest } from '../apps/worker/src/device-private-storage.js';
import { windowsPowerShell51Context, windowsPowerShell51ModulePrelude } from '../apps/worker/src/windows-powershell.js';

// Test-owned paths only. On Windows chmod does not establish NTFS privacy.
// Mutate the fixture's real ACL, using fixed PowerShell 5.1 and stdin JSON;
// never change a profile, production data, inherited environment or global ACL.
const setAclProgram = String.raw`
${windowsPowerShell51ModulePrelude}
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
try {
 $stage = 'filesystem'
 $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
 $path = [System.IO.Path]::GetFullPath([string]$request.path)
 $drive = New-Object System.IO.DriveInfo([System.IO.Path]::GetPathRoot($path))
 if ($drive.DriveFormat -ne 'NTFS') { throw 'filesystem' }
 $stage = 'reparse'
 $cursor = $path
 while ($cursor) {
  $item = Get-Item -LiteralPath $cursor -Force
  if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'reparse' }
  $parent = [System.IO.Directory]::GetParent($cursor)
  if ($null -eq $parent) { break }
  $cursor = $parent.FullName
 }
 $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
 $item = Get-Item -LiteralPath $path -Force
 $existing = Get-Acl -LiteralPath $path
 $stage = 'owner'
 # Administrative test runners may assign newly created objects to the local
 # Administrators group. This is the same owner set the production audit trusts.
 $trustedOwners = @($identity.Value,'S-1-5-18','S-1-5-32-544')
 if ($existing.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -notin $trustedOwners) { throw 'owner' }
 $stage = 'apply'
 if ($item.PSIsContainer) { $security = New-Object System.Security.AccessControl.DirectorySecurity }
 else { $security = New-Object System.Security.AccessControl.FileSecurity }
 $security.SetOwner($identity)
 $security.SetAccessRuleProtection($true,$false)
 foreach ($principal in @($identity.Value,'S-1-5-18','S-1-5-32-544')) {
  $sid = New-Object System.Security.Principal.SecurityIdentifier($principal)
  if ($item.PSIsContainer) { $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($sid,'FullControl','ContainerInherit, ObjectInherit','None','Allow') }
  else { $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($sid,'FullControl','Allow') }
  $security.AddAccessRule($rule)
 }
 if ($request.access -ne 'private') {
  if ($request.access -eq 'public-read') { $rights = 'ReadAndExecute' }
  elseif ($request.access -eq 'public-write') { $rights = 'Modify' }
  else { throw 'operation' }
  $everyone = New-Object System.Security.Principal.SecurityIdentifier('S-1-1-0')
  if ($item.PSIsContainer) { $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($everyone,$rights,'ContainerInherit, ObjectInherit','None','Allow') }
  else { $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($everyone,$rights,'Allow') }
  $security.AddAccessRule($rule)
 }
 Set-Acl -LiteralPath $path -AclObject $security
 $stage = 'verification'
 $verified = Get-Acl -LiteralPath $path
 if (!$verified.AreAccessRulesProtected) { throw 'protection' }
 $public = @($verified.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]) | Where-Object { $_.IdentityReference.Value -eq 'S-1-1-0' -and $_.AccessControlType -eq 'Allow' })
 if (($request.access -eq 'private' -and $public.Count -ne 0) -or ($request.access -ne 'private' -and $public.Count -ne 1)) { throw 'verification' }
 [Console]::Out.WriteLine('fixture-acl-verified')
} catch { [Console]::Out.WriteLine('fixture-acl-failed:' + $stage); exit 1 }
`;

/** Windows is case insensitive. Accept only another spelling of the same
 * canonical path; aliases, namespaces, external paths and links remain denied. */
export function fixtureWindowsCanonicalPath(path: string, temporaryRoot: string, canonicalPath: string) {
  if (![path, temporaryRoot, canonicalPath].every(value => /^[A-Za-z]:[\\/]/.test(value)))
    throw Error('TZ_FIXTURE_PATH');
  const root = win32.resolve(temporaryRoot), target = win32.resolve(path), inside = win32.relative(root, target);
  if (!inside || inside === '..' || inside.startsWith('..\\') || win32.isAbsolute(inside) ||
      win32.relative(target, win32.resolve(canonicalPath)) !== '') throw Error('TZ_FIXTURE_PATH');
  return target;
}

/** Only the OS temporary root may have an 8.3 spelling. Both identities are
 * obtained with realpath.native by the caller, and the descendant suffix must
 * still identify the exact requested object. This is not a general alias rule. */
export function fixtureWindowsTemporaryPath(path: string, temporaryRoot: string, canonicalTemporaryRoot: string, canonicalPath: string) {
  if (![path, temporaryRoot, canonicalTemporaryRoot, canonicalPath].every(value => /^[A-Za-z]:[\\/]/.test(value)))
    throw Error('TZ_FIXTURE_PATH');
  const target = win32.resolve(path), originalRoot = win32.resolve(temporaryRoot), canonicalRoot = win32.resolve(canonicalTemporaryRoot);
  if (win32.parse(originalRoot).root.toLowerCase() !== win32.parse(canonicalRoot).root.toLowerCase()) throw Error('TZ_FIXTURE_PATH');
  const below = (value: string) => value !== '' && value !== '..' && !value.startsWith('..\\') && !win32.isAbsolute(value);
  const canonicalSuffix = win32.relative(canonicalRoot, target), originalSuffix = win32.relative(originalRoot, target);
  const canonicalRequest = below(canonicalSuffix) ? target : below(originalSuffix) ? win32.resolve(canonicalRoot, originalSuffix) : undefined;
  if (!canonicalRequest) throw Error('TZ_FIXTURE_PATH');
  fixtureWindowsCanonicalPath(canonicalRequest, canonicalRoot, canonicalPath);
  // Keep the original request spelling for the PowerShell ancestor audit so a
  // real junction cannot disappear through canonicalization before Set-Acl.
  return target;
}

export function assertFixtureOrdinaryAncestors(path: string) {
  const target = resolve(path);
  for (let cursor = target; ; cursor = dirname(cursor)) {
    const info = lstatSync(cursor);
    if (info.isSymbolicLink() || (cursor !== target && !info.isDirectory()) ||
        (cursor === target && !info.isDirectory() && !info.isFile())) throw Error('TZ_FIXTURE_PATH');
    if (dirname(cursor) === cursor) return;
  }
}

export function setFixtureMode(path: string, mode: number) {
  if (process.platform !== 'win32') { chmodSync(path, mode); return; }
  const requested = resolve(path), temporaryRoot = resolve(tmpdir());
  assertFixtureOrdinaryAncestors(requested);
  const target = fixtureWindowsTemporaryPath(requested, temporaryRoot, realpathSync.native(temporaryRoot), realpathSync.native(requested));
  if (lstatSync(target).isSymbolicLink()) throw Error('TZ_FIXTURE_PATH');
  const access = mode & 0o022 ? 'public-write' : mode & 0o077 ? 'public-read' : 'private';
  const { binary, env } = windowsPowerShell51Context();
  const result = spawnSync(binary, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', setAclProgram], {
    env, input: JSON.stringify({ path: win32.normalize(target), access }), encoding: 'utf8', timeout: 10_000, maxBuffer: 4096, windowsHide: true,
  });
  if (result.error) throw Error((result.error as NodeJS.ErrnoException).code === 'ETIMEDOUT' ? 'TZ_FIXTURE_ACL_TIMEOUT' : 'TZ_FIXTURE_ACL_PROCESS');
  if (result.status !== 0 || result.stdout.trim() !== 'fixture-acl-verified') {
    const stage = /^fixture-acl-failed:(filesystem|reparse|owner|apply|verification)$/.exec(result.stdout.trim())?.[1];
    throw Error('TZ_FIXTURE_ACL_' + (stage?.toUpperCase() ?? 'SCRIPT'));
  }
}

export function assertFixturePrivate(path: string) {
  const info = lstatSync(path);
  if (info.isDirectory()) assertDevicePrivateDirectory(path);
  else assertDevicePrivateFile(path, info);
}

const sid = z.string().regex(/^S-1-(?:\d+-)*\d+$/).max(180);
const fixtureAclSchema = z.object({filesystem:z.literal('NTFS'),currentSid:sid,ownerSid:sid,
  protected:z.boolean(),reparse:z.literal(false),directory:z.boolean(),
  rules:z.array(z.object({sid,type:z.enum(['Allow','Deny']),rights:z.number().int().positive().max(0x7fffffff)}).strict()).min(1).max(64),
}).strict();
// ReadData, ReadExtendedAttributes, ExecuteFile, ReadAttributes,
// ReadPermissions and Synchronize; no write, delete or owner/ACL control.
const readOnlyRights = 0x1200a9;
export function validateFixtureWindowsNativeAcl(raw: unknown, directory: boolean, privatePath: boolean) {
  const report = fixtureAclSchema.parse(raw);
  if (privatePath) return validateWindowsDeviceAcl(report, directory);
  const trusted = new Set([report.currentSid,'S-1-5-18','S-1-5-32-544']);
  const rules = report.rules.filter(rule => {
    if (rule.type !== 'Allow' || trusted.has(rule.sid)) return true;
    if ((rule.rights & ~readOnlyRights) !== 0) throw Error('TZ_FIXTURE_NATIVE_WRITE');
    return false;
  });
  validateWindowsDeviceAcl({...report, rules}, directory);
  return report;
}

export async function fixtureNativePermissions(path: string, privatePath: boolean) {
  if (process.platform === 'win32') {
    const info = lstatSync(path);
    if (info.isSymbolicLink() || (!info.isDirectory() && (!info.isFile() || info.nlink !== 1))) throw Error('TZ_FIXTURE_NATIVE_FILE');
    const {binary,env} = windowsPowerShell51Context();
    const result = spawnSync(binary,['-NoLogo','-NoProfile','-NonInteractive','-Command',windowsDeviceAclProgram],{
      env,input:windowsDevicePrivacyRequest(path,info.isDirectory()?'audit-directory':'audit-file'),encoding:'utf8',timeout:10_000,maxBuffer:32768,windowsHide:true,
    });
    if (result.error || result.status !== 0) throw Error('TZ_FIXTURE_NATIVE_AUDIT');
    let raw:unknown;try {raw=JSON.parse(result.stdout.replace(/^\uFEFF/,''));} catch {throw Error('TZ_FIXTURE_NATIVE_FORMAT');}
    validateFixtureWindowsNativeAcl(raw,info.isDirectory(),privatePath);
  }
  else {
    const info = lstatSync(path);
    if (info.uid !== process.getuid?.() || info.mode & (privatePath ? 0o077 : 0o022)) throw Error('Fixture permissions are unsafe');
  }
}

export function fixtureSymlink(target: string, path: string) {
  const resolved = resolve(dirname(path), target);
  let directory = false;
  try { directory = statSync(resolved).isDirectory(); } catch { /* dangling/cycle fixtures remain file links */ }
  symlinkSync(target, path, directory ? 'dir' : 'file');
}
