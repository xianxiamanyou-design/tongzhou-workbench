@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
set "TZ_BOOTSTRAP="
set "TZ_SID="
set "PSModulePath=%SystemRoot%\System32\WindowsPowerShell\v1.0\Modules"
set "WinPSModulePath="
set "TZ_COMPILER=%SystemRoot%\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
set "TZ_SOURCE=%~dp0bootstrap\Bootstrap.cs"
if not exist "%TZ_SOURCE%" set "TZ_SOURCE=%~dp0source\scripts\distribution\windows\Bootstrap.cs"
if not exist "%TZ_SOURCE%" set "TZ_SOURCE=%~dp0Bootstrap.cs"
if not exist "%TZ_COMPILER%" goto missing_system
if not exist "%TZ_SOURCE%" goto missing_package
rem Read-only parent audit before any directory, ACL change, compiler output or log.
rem Other accounts may read the parent; only trusted accounts may change it.
rem All batch source is ASCII to keep UTF-8 console output out of CMD parsing.
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -Command "$env:PSModulePath=$PSHOME+'\Modules'; $ErrorActionPreference='Stop'; function Stop-Audit([string]$reason) { Write-Output ('TZ_AUDIT: '+$reason); exit 1 }; $stage='LANGUAGE_MODE'; try { if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') { Stop-Audit 'POWERSHELL_LANGUAGE_MODE' }; $stage='APPDATA_PATH'; $path=[IO.Path]::GetFullPath($env:LOCALAPPDATA); if ($path -notmatch '^[A-Za-z]:\\' -or $path.Length -gt 160 -or $path.IndexOf(':',2) -ge 0) { Stop-Audit 'APPDATA_PATH' }; $stage='NTFS'; $drive=New-Object IO.DriveInfo([IO.Path]::GetPathRoot($path)); if ($drive.DriveFormat -ne 'NTFS') { Stop-Audit 'APPDATA_NOT_NTFS' }; $stage='APPDATA_ACL'; $id=[Security.Principal.WindowsIdentity]::GetCurrent().User; $trusted=@($id.Value,'S-1-5-18','S-1-5-32-544'); $readOnly=[int64]([Security.AccessControl.FileSystemRights]::ReadAndExecute -bor [Security.AccessControl.FileSystemRights]::Synchronize); $acl=Get-Acl -LiteralPath $path; if ($trusted -notcontains $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value) { Stop-Audit 'APPDATA_OWNER' }; $own=$false; foreach ($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) { if ($rule.AccessControlType -eq 'Allow') { $rights=[int64]$rule.FileSystemRights; if ($trusted -notcontains $rule.IdentityReference.Value -and ($rights -band (-bnot $readOnly)) -ne 0) { Stop-Audit 'UNTRUSTED_PARENT_RIGHTS' }; if ($rule.IdentityReference.Value -eq $id.Value) { $own=$true } } }; if (-not $own) { Stop-Audit 'CURRENT_USER_ACCESS' }; $stage='PATH_ANCESTORS'; $cursor=$path; while ($cursor) { $item=Get-Item -LiteralPath $cursor -Force; if (-not $item.PSIsContainer) { Stop-Audit 'APPDATA_NOT_DIRECTORY' }; if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { Stop-Audit 'REPARSE_PATH' }; $parent=[IO.Directory]::GetParent($cursor); if ($null -eq $parent) { break }; $cursor=$parent.FullName }; exit 0 } catch { Write-Output ('TZ_AUDIT: POWERSHELL_ERROR '+$stage); Write-Output $_.Exception.Message; exit 1 }"
if errorlevel 1 goto unsafe_storage
if not errorlevel 0 goto unsafe_storage
set "TZ_BOOTSTRAP=%LOCALAPPDATA%\Tongzhou-bootstrap-%RANDOM%-%RANDOM%-%RANDOM%"
if exist "%TZ_BOOTSTRAP%" goto failed
mkdir "%TZ_BOOTSTRAP%" >nul 2>nul
if errorlevel 1 goto failed
if not errorlevel 0 goto failed
for /f "tokens=2 delims=," %%S in ('"%SystemRoot%\System32\whoami.exe" /user /fo csv /nh') do set "TZ_SID=%%~S"
if not defined TZ_SID goto failed
"%SystemRoot%\System32\icacls.exe" "%TZ_BOOTSTRAP%" /inheritance:r /grant:r "*%TZ_SID%:(OI)(CI)F" "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F" >nul 2>nul
if errorlevel 1 goto failed
if not errorlevel 0 goto failed
rem Verify the new directory is strictly private before compiler/log writes.
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -Command "$env:PSModulePath=$PSHOME+'\Modules'; $ErrorActionPreference='Stop'; try { $path=$env:TZ_BOOTSTRAP; $item=Get-Item -LiteralPath $path -Force; if (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'BOOTSTRAP_PATH' }; $id=[Security.Principal.WindowsIdentity]::GetCurrent().User; $trusted=@($id.Value,'S-1-5-18','S-1-5-32-544'); $acl=Get-Acl -LiteralPath $path; if (-not $acl.AreAccessRulesProtected -or $trusted -notcontains $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value) { throw 'BOOTSTRAP_OWNER_OR_INHERITANCE' }; $own=$false; foreach ($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) { if ($rule.AccessControlType -eq 'Allow') { if ($trusted -notcontains $rule.IdentityReference.Value) { throw 'BOOTSTRAP_NOT_PRIVATE' }; if ($rule.IdentityReference.Value -eq $id.Value) { $own=$true } } }; if (-not $own) { throw 'BOOTSTRAP_CURRENT_USER_ACCESS' }; exit 0 } catch { Write-Output 'TZ_AUDIT: BOOTSTRAP_NOT_PRIVATE'; Write-Output $_.Exception.Message; exit 1 }"
if errorlevel 1 goto unsafe_bootstrap
if not errorlevel 0 goto unsafe_bootstrap
"%TZ_COMPILER%" /nologo /target:winexe /platform:anycpu /optimize+ /out:"%TZ_BOOTSTRAP%\Tongzhou-Setup.exe" /r:"%SystemRoot%\Microsoft.NET\Framework64\v4.0.30319\System.Windows.Forms.dll" /r:"%SystemRoot%\Microsoft.NET\Framework64\v4.0.30319\System.Drawing.dll" /r:"%SystemRoot%\Microsoft.NET\Framework64\v4.0.30319\System.Web.Extensions.dll" /r:"%SystemRoot%\Microsoft.NET\Framework64\v4.0.30319\System.IO.Compression.dll" /r:"%SystemRoot%\Microsoft.NET\Framework64\v4.0.30319\System.IO.Compression.FileSystem.dll" "%TZ_SOURCE%" >"%TZ_BOOTSTRAP%\compiler.log" 2>&1
if errorlevel 1 goto failed
if not errorlevel 0 goto failed
start "" /wait "%TZ_BOOTSTRAP%\Tongzhou-Setup.exe" "%~dp0."
if errorlevel 1 goto failed
if not errorlevel 0 goto failed
endlocal
exit /b 0
:unsafe_storage
echo [TZ_SETUP_APPDATA] Read-only AppData audit failed. See TZ_AUDIT above.
echo No directory was created, compiled or changed by this attempt.
goto diagnostics
:unsafe_bootstrap
echo [TZ_SETUP_PRIVATE_DIRECTORY] The new setup directory is not private.
echo Compilation has not started. Existing AppData permissions were not changed.
goto diagnostics
:missing_system
echo [TZ_SETUP_SYSTEM_COMPONENT] Windows .NET Framework 4.8 compiler is unavailable.
echo Check the Windows system component. Nothing was automatically installed.
goto diagnostics
:missing_package
echo [TZ_SETUP_PACKAGE] Extract the complete Windows ZIP before opening this file.
goto diagnostics
:failed
echo [TZ_SETUP_START] The setup window did not start or finish successfully.
echo Keep the full extracted folder and diagnostic record.
if defined TZ_BOOTSTRAP echo Diagnostic record: "%TZ_BOOTSTRAP%\compiler.log"
:diagnostics
pause
endlocal
exit /b 1
