# Test-only, synthetic NTFS process-exit injection. This verifies the original
# source pin first, then inserts exactly one explicit Environment.Exit(77).
# It does not replace native calls, permissions, rename flags, or receipts.
param([ValidateSet('prepare','capture','capture-gap','publish','recover-claim','recover-prepare','recover-capture','recover-complete')][string]$Checkpoint)
# Fixed sibling source only. Fault injection remains test-only;
# public Windows writing is not enabled by component test results.
$ErrorActionPreference = 'Stop'
$env:PSModulePath = $PSHOME + '\Modules'
$coreInvoked = $false
try {
    if ($PSVersionTable.PSEdition -ne 'Desktop' -or $PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) { throw 'fixed-powershell-5.1-required' }
    if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') { throw 'full-language-required' }
    [Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false, $true)
    [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false, $true)
    $reader = [Console]::In
    $inputText = New-Object System.Text.StringBuilder
    $buffer = New-Object char[] 8192
    while (($count = $reader.Read($buffer, 0, $buffer.Length)) -gt 0) {
        if ($inputText.Length + $count -gt 16777216) { throw 'request-too-large' }
        [void]$inputText.Append($buffer, 0, $count)
    }
    $source = [IO.Path]::GetFullPath((Join-Path -Path $PSScriptRoot -ChildPath '../../scripts/distribution/windows/file-preservation.cs'))
    # Compile only the exact reviewed bytes, not a second path read by csc.
    $sourceSha256 = '21d1400e946daef5546acae4b869de05ee7d07ad8af0b0557552e30717191db3'
    $sourceBytes = 64691
    if (([IO.File]::GetAttributes($source) -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'source-reparse-point' }
    $stream = [IO.File]::Open($source, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
    try {
        if ($stream.Length -ne $sourceBytes) { throw 'source-size-mismatch' }
        $bytes = New-Object byte[] $sourceBytes
        $offset = 0
        while ($offset -lt $bytes.Length) {
            $count = $stream.Read($bytes, $offset, $bytes.Length - $offset)
            if ($count -le 0) { throw 'source-incomplete' }
            $offset += $count
        }
        if ($stream.ReadByte() -ne -1) { throw 'source-changed' }
        $hash = [Security.Cryptography.SHA256]::Create()
        try { $actualHash = [BitConverter]::ToString($hash.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant() } finally { $hash.Dispose() }
        if ($actualHash -ne $sourceSha256) { throw 'source-digest-mismatch' }
        $sourceText = (New-Object System.Text.UTF8Encoding($false, $true)).GetString($bytes)
        $compilerParameters = New-Object System.CodeDom.Compiler.CompilerParameters
        $compilerParameters.CompilerOptions = '/langversion:5'
        $compilerParameters.GenerateInMemory = $true
        # Windows PowerShell 5.1 forbids combining -CompilerParameters with
        # -ReferencedAssemblies. Keep all fixed references on the same object.
        $compilerParameters.ReferencedAssemblies.AddRange([string[]]@('System.dll','System.Core.dll','System.Web.Extensions.dll'))
        $request = ConvertFrom-Json -InputObject $inputText.ToString()
        $parent = [IO.Path]::GetFullPath([string]$request.parentPath)
        $synthetic = [IO.Path]::GetDirectoryName($parent)
        $temporary = [IO.Path]::GetTempPath().TrimEnd([char]92)
        if (-not ([IO.Path]::GetFileName($synthetic)).StartsWith('tongzhou-c61-windows-recovery-', [StringComparison]::Ordinal) -or -not ([IO.Path]::GetDirectoryName($synthetic)).Equals($temporary, [StringComparison]::OrdinalIgnoreCase)) { throw 'synthetic-recovery-root-required' }
        switch ($Checkpoint) {
            'prepare' { $site = 'Checkpoint(c,"prepared.json",Result(c,"prepared","draft-file-flushed"));'; $insert = $site + 'if(!c.Preallocated)Environment.Exit(77);' }
            'capture-gap' { $site = 'c.Captured=true;c.CapturedMetadata=Metadata(c.Source,c.User,true);}'; $insert = $site + 'if(!c.Preallocated)Environment.Exit(77);' }
            'capture' { $site = 'Checkpoint(c,"captured.json",Result(c,"captured","actual-source-captured"));'; $insert = $site + 'if(!c.Preallocated)Environment.Exit(77);' }
            'publish' { $site = 'c.Phase="complete";var result=Result'; $insert = 'if(!c.Preallocated)Environment.Exit(77);' + $site }
            'recover-claim' { $site = 'c.CaptureAttempted=true;c.Phase="recover-apply";'; $insert = $site + 'Environment.Exit(77);' }
            'recover-prepare' { $site = 'Checkpoint(c,"prepared.json",Result(c,"prepared","draft-file-flushed"));'; $insert = $site + 'if(c.Preallocated)Environment.Exit(77);' }
            'recover-capture' { $site = 'Checkpoint(c,"captured.json",Result(c,"captured","actual-source-captured"));'; $insert = $site + 'if(c.Preallocated)Environment.Exit(77);' }
            'recover-complete' { $site = 'Checkpoint(c,"complete.json",result);return result;'; $insert = 'Checkpoint(c,"complete.json",result);if(c.Preallocated)Environment.Exit(77);return result;' }
            default { throw 'explicit-checkpoint-required' }
        }
        if ($sourceText.IndexOf($site, [StringComparison]::Ordinal) -lt 0 -or $sourceText.IndexOf($site, [StringComparison]::Ordinal) -ne $sourceText.LastIndexOf($site, [StringComparison]::Ordinal)) { throw 'single-fixed-injection-site-required' }
        $sourceText = $sourceText.Replace($site, $insert)
        Add-Type -TypeDefinition $sourceText -Language CSharp -CompilerParameters $compilerParameters
    } finally { $stream.Dispose() }
    $coreInvoked = $true
    $answer = [TongzhouWindowsFilePreservation]::Run($inputText.ToString())
    [Console]::Out.WriteLine($answer)
    $result = ConvertFrom-Json -InputObject $answer
    if ($result.state -eq 'unknown' -or $result.state -eq 'rejected') { exit 1 }
    exit 0
} catch {
    # Do not emit raw exception messages, paths, request text, ACLs or documents.
    if ($coreInvoked) {
        [Console]::Out.WriteLine('{"format":"tongzhou-windows-preserved-file","schemaVersion":1,"state":"unknown","code":"powershell-result-unverified","dispatchValidated":false}')
    } else {
        [Console]::Out.WriteLine('{"format":"tongzhou-windows-preserved-file","schemaVersion":1,"state":"rejected","code":"powershell-host-unavailable","dispatchValidated":false}')
    }
    exit 1
}
