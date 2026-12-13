# Runs only on an ephemeral GitHub Windows x64 runner. This never invokes an
# external Agent, reads an AI login, or uses the user's application storage.
param(
  [Parameter(Mandatory = $true)][string]$SourceDirectory,
  [Parameter(Mandatory = $true)][string]$ReportDirectory,
  [Parameter(Mandatory = $true)][string]$SourceCommit,
  [ValidateSet('focused', 'auto', 'full', 'native', 'lifecycle', 'social')][string]$TestScope = 'focused'
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$summary = [ordered]@{
  schemaVersion = 1
  sourceCommit = $SourceCommit
  testScope = $TestScope
  platform = 'Windows Server 2022 GitHub-hosted x64 runner'
  evidenceScope = 'Native Windows system components with synthetic temporary fixtures; no desktop, Agent or model acceptance'
  status = 'running'
  stages = @()
  environment = [ordered]@{}
  limitations = @(
    'GitHub Windows Server runner is not Windows 10/11 desktop.',
    'Hosted runner has administrator rights and differs from user UAC and organization policies.',
    'CMD entry uses a synthetic C# Main; real Framework compilation, NTFS ACL and path handling run, but the GUI and first runtime download do not.',
    'Agent capability and protocol fixtures are synthetic; no Codex desktop or CLI login, paid model call or native execution acceptance.',
    'No Mac-to-Windows network, sleep, firewall or production storage validation in this job.'
  )
}

function Save-Summary {
  [IO.Directory]::CreateDirectory($ReportDirectory) | Out-Null
  $summary | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $ReportDirectory 'summary.json') -Encoding utf8
}

function Invoke-Stage([string]$Name, [string]$Executable, [string[]]$Arguments) {
  Write-Host "Running $Name"
  $started = [DateTime]::UtcNow
  # Child output may contain fixture inputs and authentication-shaped values.
  # Keep all streams inside the disposable tree, outside the artifact allowlist.
  & $Executable @Arguments *> (Join-Path $privateLogs ($Name + '.log'))
  $code = $LASTEXITCODE
  $summary.stages += [ordered]@{
    name = $Name
    exitCode = $code
    durationSeconds = [Math]::Round(([DateTime]::UtcNow - $started).TotalSeconds, 2)
  }
  Save-Summary
  if ($code -ne 0) { throw "Validation stage failed: $Name (exit $code)" }
}

function Get-SafeFailureKind([object]$Assertion) {
  # Inspect private diagnostics only to select a fixed category. Never copy the
  # message, expected/received values or stack into the published result.
  $messages = @($Assertion.failureMessages | Where-Object { $null -ne $_ })
  # These test-owned codes are a closed allowlist. Match only a complete literal
  # token and return its fixed category; never extract or publish diagnostic text.
  $fixtureKinds = [ordered]@{
    TZ_SOCIAL_ATTACHMENT_LIMIT_REJECTION = 'social_attachment_limit_rejection'
    TZ_SOCIAL_ATTACHMENT_BIND_OWNERSHIP = 'social_attachment_bind_ownership'
    TZ_SOCIAL_ATTACHMENT_RESERVATION_WAIT = 'social_attachment_reservation_wait'
    TZ_SOCIAL_ATTACHMENT_PARALLEL_LIMIT = 'social_attachment_parallel_limit'
    TZ_SOCIAL_ATTACHMENT_PARALLEL_FINISH = 'social_attachment_parallel_finish'
    TZ_SOCIAL_ATTACHMENT_CONTINUE_UPLOAD = 'social_attachment_continue_upload'
    TZ_SOCIAL_RESTORE_ROOT_ACL = 'social_restore_root_acl'
    TZ_SOCIAL_RESTORE_LEGACY_MODE_REFUSED = 'social_restore_legacy_mode_refused'
    TZ_SOCIAL_RESTORE_ID_ACL = 'social_restore_id_acl'
    TZ_SOCIAL_RESTORE_FILE_ACL = 'social_restore_file_acl'
    TZ_SOCIAL_RESTORE_ORIGINAL_READ = 'social_restore_original_read'
    TZ_SOCIAL_RESTORE_PREVIEW_READ = 'social_restore_preview_read'
    TZ_FIXTURE_PATH = 'fixture_path'
    TZ_FIXTURE_ACL_FILESYSTEM = 'fixture_acl_filesystem'
    TZ_FIXTURE_ACL_REPARSE = 'fixture_acl_reparse'
    TZ_FIXTURE_ACL_OWNER = 'fixture_acl_owner'
    TZ_FIXTURE_ACL_APPLY = 'fixture_acl_apply'
    TZ_FIXTURE_ACL_VERIFICATION = 'fixture_acl_verification'
    TZ_FIXTURE_ACL_TIMEOUT = 'fixture_acl_timeout'
    TZ_FIXTURE_ACL_PROCESS = 'fixture_acl_process'
    TZ_FIXTURE_ACL_SCRIPT = 'fixture_acl_script'
    TZ_FIXTURE_NATIVE_WRITE = 'fixture_native_write'
    TZ_FIXTURE_NATIVE_FILE = 'fixture_native_file'
    TZ_FIXTURE_NATIVE_AUDIT = 'fixture_native_audit'
    TZ_FIXTURE_NATIVE_FORMAT = 'fixture_native_format'
    TZ_LIFECYCLE_CLI = 'lifecycle_cli'
    TZ_AUTO_DISPATCHER_JOIN = 'auto_dispatcher_join'
    TZ_AUTO_DISPATCHER_UNAPPROVED = 'auto_dispatcher_unapproved'
    TZ_AUTO_DISPATCHER_APPROVED_STATUS = 'auto_dispatcher_approved_status'
    TZ_AUTO_DISPATCHER_FINISH = 'auto_dispatcher_finish'
    TZ_AUTO_DISPATCHER_RECEIPT = 'auto_dispatcher_receipt'
    TZ_AUTO_DISPATCHER_REPEAT = 'auto_dispatcher_repeat'
    TZ_AUTO_DISPATCHER_NO_EXTRA_REQUEST = 'auto_dispatcher_no_extra_request'
    TZ_AUTO_DISPATCHER_NO_EXECUTION = 'auto_dispatcher_no_execution'
    TZ_LATE_COMPILE = 'late_compile'
    TZ_LATE_START = 'late_start'
    TZ_LATE_EXIT = 'late_exit'
    TZ_LATE_JSON = 'late_json'
    TZ_LATE_BOOLEAN = 'late_boolean'
  }
  foreach ($entry in $fixtureKinds.GetEnumerator()) {
    foreach ($message in $messages) {
      $diagnostic = [string]$message
      $offset = 0
      while ($offset -lt $diagnostic.Length) {
        $at = $diagnostic.IndexOf([string]$entry.Key, $offset, [StringComparison]::Ordinal)
        if ($at -lt 0) { break }
        $end = $at + $entry.Key.Length
        $before = $at -gt 0 -and ([char]::IsLetterOrDigit($diagnostic[$at - 1]) -or $diagnostic[$at - 1] -eq '_')
        $after = $end -lt $diagnostic.Length -and ([char]::IsLetterOrDigit($diagnostic[$end]) -or $diagnostic[$end] -eq '_')
        if (!$before -and !$after) { return [string]$entry.Value }
        $offset = $end
      }
    }
  }
  if ($messages -match '(?:Test|Hook) timed out in [0-9]+ms') { return 'timeout' }
  if ($messages -match '首版测试隔离仅实现 macOS，未执行代码') { return 'unsupported_os' }
  if ($messages -match '\bAssertionError\b') { return 'assertion' }
  return 'unknown'
}

function Get-SafeFailureDiagnostics([object]$Assertion) {
  # Closed test-owned tags: public frame enums and file-presence/request-count
  # buckets only. Never return raw messages, bodies, paths, identifiers or sizes.
  $allowed = [ordered]@{
    TZ_LIFECYCLE_CLI_GROUP_FIXTURE = 'lifecycle_cli_group_fixture'
    TZ_LIFECYCLE_CLI_GROUP_ROOT_PROCESS = 'lifecycle_cli_group_root_process'
    TZ_LIFECYCLE_CLI_GROUP_ROOT_FRAME_COUNT = 'lifecycle_cli_group_root_frame_count'
    TZ_LIFECYCLE_CLI_GROUP_ROOT_JSON = 'lifecycle_cli_group_root_json'
    TZ_LIFECYCLE_CLI_GROUP_ROOT_SHAPE = 'lifecycle_cli_group_root_shape'
    TZ_LIFECYCLE_CLI_GROUP_ROOT_MESSAGE = 'lifecycle_cli_group_root_message'
    TZ_LIFECYCLE_CLI_GROUP_ROOT_NO_LEAK = 'lifecycle_cli_group_root_no_leak'
    TZ_LIFECYCLE_CLI_GROUP_INVALID_PROCESS = 'lifecycle_cli_group_invalid_process'
    TZ_LIFECYCLE_CLI_GROUP_INVALID_FRAME = 'lifecycle_cli_group_invalid_frame'
    TZ_LIFECYCLE_CLI_GROUP_INVALID_NO_LEAK = 'lifecycle_cli_group_invalid_no_leak'
    TZ_LIFECYCLE_CLI_GROUP_FILES_UNCHANGED = 'lifecycle_cli_group_files_unchanged'
    TZ_LIFECYCLE_CLI_CODE_SAFE = 'lifecycle_cli_code_safe'
    TZ_LIFECYCLE_CLI_CODE_UNEXPECTED = 'lifecycle_cli_code_unexpected'
    TZ_LIFECYCLE_CLI_CODE_OTHER = 'lifecycle_cli_code_other'
    TZ_LIFECYCLE_CLI_STAGE_ROOT_CHECK = 'lifecycle_cli_stage_root_check'
    TZ_LIFECYCLE_CLI_STAGE_PARAMETERS = 'lifecycle_cli_stage_parameters'
    TZ_LIFECYCLE_CLI_STAGE_OTHER = 'lifecycle_cli_stage_other'
    TZ_LIFECYCLE_CLI_EXIT_ONE = 'lifecycle_cli_exit_one'
    TZ_LIFECYCLE_CLI_EXIT_OTHER = 'lifecycle_cli_exit_other'
    TZ_LIFECYCLE_CLI_WINDOWS_MESSAGE_TRUE = 'lifecycle_cli_windows_message_true'
    TZ_LIFECYCLE_CLI_WINDOWS_MESSAGE_FALSE = 'lifecycle_cli_windows_message_false'
    TZ_AUTO_FINISH_STAGE_AWAITING_CONFIRMATION = 'stage_awaiting_confirmation'
    TZ_AUTO_FINISH_STAGE_CONFIRMED = 'stage_confirmed'
    TZ_AUTO_FINISH_STAGE_REGISTERED = 'stage_registered'
    TZ_AUTO_FINISH_STAGE_NOT_JOINED = 'stage_not_joined'
    TZ_AUTO_FINISH_STAGE_UNVERIFIED = 'stage_unverified'
    TZ_AUTO_FINISH_STAGE_REVOKED = 'stage_revoked'
    TZ_AUTO_FINISH_STAGE_INVALID_FRAME = 'stage_invalid_frame'
    TZ_AUTO_FINISH_CODE_STORAGE = 'code_storage'
    TZ_AUTO_FINISH_CODE_LOCAL = 'code_local'
    TZ_AUTO_FINISH_CODE_TICKET = 'code_ticket'
    TZ_AUTO_FINISH_CODE_UNSUPPORTED = 'code_unsupported'
    TZ_AUTO_FINISH_CODE_EXISTING = 'code_existing'
    TZ_AUTO_FINISH_CODE_PENDING = 'code_pending'
    TZ_AUTO_FINISH_CODE_JOIN = 'code_join'
    TZ_AUTO_FINISH_CODE_FINISH = 'code_finish'
    TZ_AUTO_FINISH_CODE_STATUS = 'code_status'
    TZ_AUTO_FINISH_CODE_LEGACY_IDENTITY = 'code_legacy_identity'
    TZ_AUTO_FINISH_CODE_ARGUMENTS = 'code_arguments'
    TZ_AUTO_FINISH_CODE_CONFIRMATION_CACHE = 'code_confirmation_cache'
    TZ_AUTO_FINISH_CODE_CONTEXT = 'code_context'
    TZ_AUTO_FINISH_CODE_MANUAL_REQUIRED = 'code_manual_required'
    TZ_AUTO_FINISH_CODE_REGISTRATION_PENDING = 'code_registration_pending'
    TZ_AUTO_FINISH_CODE_NONE = 'code_none'
    TZ_AUTO_FINISH_CODE_INVALID_FRAME = 'code_invalid_frame'
    TZ_AUTO_FINISH_LOCAL_UNSAFE = 'local_unsafe'
    TZ_AUTO_FINISH_LOCAL_NO_MARKER = 'local_no_marker'
    TZ_AUTO_FINISH_LOCAL_MARKER_ONLY = 'local_marker_only'
    TZ_AUTO_FINISH_LOCAL_EMPTY_DRAFT = 'local_empty_draft'
    TZ_AUTO_FINISH_LOCAL_EMPTY_RECEIPT = 'local_empty_receipt'
    TZ_AUTO_FINISH_LOCAL_RECEIPT_BEFORE_METADATA = 'local_receipt_before_metadata'
    TZ_AUTO_FINISH_LOCAL_RECEIPT_AFTER_METADATA = 'local_receipt_after_metadata'
    TZ_AUTO_FINISH_LOCAL_DRAFT_BEFORE_POST = 'local_draft_before_post'
    TZ_AUTO_FINISH_LOCAL_POST_WITHOUT_RECEIPT = 'local_post_without_receipt'
    TZ_AUTO_FINISH_POST_NONE = 'post_none'
    TZ_AUTO_FINISH_POST_ONE = 'post_one'
    TZ_AUTO_FINISH_POST_MULTIPLE = 'post_multiple'
    TZ_AUTO_FINISH_METADATA_NONE = 'metadata_none'
    TZ_AUTO_FINISH_METADATA_ONE = 'metadata_one'
    TZ_AUTO_FINISH_METADATA_MULTIPLE = 'metadata_multiple'
    TZ_LATE_COMPILE = 'late_phase_compile'
    TZ_LATE_START = 'late_phase_start'
    TZ_LATE_EXIT = 'late_phase_exit'
    TZ_LATE_JSON = 'late_phase_json'
    TZ_LATE_BOOLEAN = 'late_phase_boolean'
    TZ_LATE_CS0165 = 'late_compiler_cs0165'
    TZ_LATE_CS0012 = 'late_compiler_cs0012'
    TZ_LATE_CS0121 = 'late_compiler_cs0121'
    TZ_LATE_CS0103 = 'late_compiler_cs0103'
    TZ_LATE_CS1501 = 'late_compiler_cs1501'
    TZ_LATE_CS0411 = 'late_compiler_cs0411'
    TZ_LATE_CS0507 = 'late_compiler_cs0507'
    TZ_LATE_CS0246 = 'late_compiler_cs0246'
    TZ_LATE_CSUNKNOWN = 'late_compiler_unknown'
    TZ_LATE_STAGE_ENVIRONMENT = 'late_harness_environment'
    TZ_LATE_STAGE_TICKET = 'late_harness_ticket'
    TZ_LATE_STAGE_FRAME = 'late_harness_frame'
    TZ_LATE_STAGE_WINDOW = 'late_harness_window'
    TZ_LATE_STAGE_HANDLE = 'late_harness_handle'
    TZ_LATE_STAGE_FIELDS = 'late_harness_fields'
    TZ_LATE_STAGE_ZERO_START = 'late_harness_zero_start'
    TZ_LATE_STAGE_ZERO_BOUND_WAIT = 'late_harness_zero_bound_wait'
    TZ_LATE_STAGE_ZERO_RETAIN = 'late_harness_zero_retain'
    TZ_LATE_STAGE_ZERO_ALIVE = 'late_harness_zero_alive'
    TZ_LATE_STAGE_ZERO_EXIT = 'late_harness_zero_exit'
    TZ_LATE_STAGE_ZERO_NOTICE = 'late_harness_zero_notice'
    TZ_LATE_STAGE_ERROR_START = 'late_harness_error_start'
    TZ_LATE_STAGE_ERROR_RETAIN = 'late_harness_error_retain'
    TZ_LATE_STAGE_ERROR_EXIT = 'late_harness_error_exit'
    TZ_LATE_STAGE_ERROR_NOTICE = 'late_harness_error_notice'
    TZ_LATE_STAGE_ERROR_RELEASE = 'late_harness_error_release'
    TZ_LATE_STAGE_DISPOSE_START = 'late_harness_dispose_start'
    TZ_LATE_STAGE_DISPOSE_LIVE = 'late_harness_dispose_live'
    TZ_LATE_STAGE_DISPOSE_EXIT = 'late_harness_dispose_exit'
    TZ_LATE_STAGE_DISPOSE_NOTICE = 'late_harness_dispose_notice'
    TZ_LATE_STAGE_DISPOSE_RELEASE = 'late_harness_dispose_release'
    TZ_LATE_STAGE_CLEANUP = 'late_harness_cleanup'
    TZ_LATE_STAGE_SERIALIZE = 'late_harness_serialize'
    TZ_LATE_STAGE_UNKNOWN = 'late_harness_unknown'
    TZ_LATE_BOOL_LIVE_PENDING = 'late_boolean_live_pending'
    TZ_LATE_BOOL_LIVE_STATUS = 'late_boolean_live_status'
    TZ_LATE_BOOL_ZERO_NOTICE = 'late_boolean_zero_notice'
    TZ_LATE_BOOL_ONCE = 'late_boolean_once'
    TZ_LATE_BOOL_OLD_NOTICE = 'late_boolean_old_notice'
    TZ_LATE_BOOL_BUSY = 'late_boolean_busy'
    TZ_LATE_BOOL_ERROR_NOTICE = 'late_boolean_error_notice'
    TZ_LATE_BOOL_QUARANTINE = 'late_boolean_quarantine'
    TZ_LATE_BOOL_NO_ACTIVATION = 'late_boolean_no_activation'
    TZ_LATE_BOOL_DISPOSE_LIVE = 'late_boolean_dispose_live'
    TZ_LATE_BOOL_DISPOSE_NOTICE = 'late_boolean_dispose_notice'
    TZ_LATE_BOOL_ZERO_CHILD_ZERO = 'late_boolean_child_zero'
    TZ_LATE_BOOL_ZERO_CHILD_ERROR = 'late_boolean_child_error'
    TZ_LATE_BOOL_ZERO_CHILD_INVALID_ARGS = 'late_boolean_child_invalid_args'
    TZ_LATE_BOOL_ZERO_CHILD_SIGNAL_REJECTED = 'late_boolean_child_signal_rejected'
    TZ_LATE_BOOL_ZERO_CHILD_OTHER = 'late_boolean_child_other'
    TZ_LATE_BOOL_ZERO_GUARD_ALIVE = 'late_boolean_zero_guard_alive'
    TZ_LATE_BOOL_ZERO_GUARD_HANDLE = 'late_boolean_zero_guard_handle'
    TZ_LATE_BOOL_ZERO_GUARD_THREAD = 'late_boolean_zero_guard_thread'
    TZ_LATE_BOOL_ZERO_GUARD_IDLE = 'late_boolean_zero_guard_idle'
    TZ_LATE_BOOL_ZERO_EXACT_NOTICE = 'late_boolean_zero_exact_notice'
    TZ_LATE_BOOL_ZERO_CODE_TEXT = 'late_boolean_zero_code_text'
    TZ_LATE_BOOL_ZERO_UNVERIFIED_TEXT = 'late_boolean_zero_unverified_text'
    TZ_LATE_BOOL_ZERO_NOAUTO_TEXT = 'late_boolean_zero_noauto_text'
    TZ_LATE_BOOL_ZERO_CONNECTION_TEXT = 'late_boolean_zero_connection_text'
  }
  foreach ($message in @($Assertion.failureMessages | Where-Object { $null -ne $_ })) {
    # Reserved lifecycle tags must be exact closed literals, including case.
    # Never extract a raw diagnostic value into a public report.
    foreach ($match in [regex]::Matches([string]$message, '(?<![\p{L}\p{N}_])TZ_LIFECYCLE_CLI[\p{L}\p{N}_]*(?![\p{L}\p{N}_])')) {
      if ($match.Value -cne 'TZ_LIFECYCLE_CLI' -and $allowed.Keys -cnotcontains $match.Value) {
        throw 'Lifecycle CLI diagnostics require exact allowlisted tags.'
      }
    }
  }
  $found = New-Object 'System.Collections.Generic.List[string]'
  foreach ($entry in $allowed.GetEnumerator()) {
    foreach ($message in @($Assertion.failureMessages | Where-Object { $null -ne $_ })) {
      $diagnostic = [string]$message
      $offset = 0
      while ($offset -lt $diagnostic.Length) {
        $at = $diagnostic.IndexOf([string]$entry.Key, $offset, [StringComparison]::Ordinal)
        if ($at -lt 0) { break }
        $end = $at + $entry.Key.Length
        $before = $at -gt 0 -and ([char]::IsLetterOrDigit($diagnostic[$at - 1]) -or $diagnostic[$at - 1] -eq '_')
        $after = $end -lt $diagnostic.Length -and ([char]::IsLetterOrDigit($diagnostic[$end]) -or $diagnostic[$end] -eq '_')
        if (!$before -and !$after) {
          if (!$found.Contains([string]$entry.Value)) { $found.Add([string]$entry.Value) }
          break
        }
        $offset = $end
      }
    }
  }
  if ($found.Count -gt 5) { throw 'Automatic onboarding diagnostics exceeded the safe cardinality.' }
  return $found.ToArray()
}

function Get-SafeTestName([string]$Name) {
  # Parameterized security tests may include literal NUL/control characters.
  # Preserve those values as visible escapes shared by JSON and valid XML 1.0.
  # Escape existing backslashes first so distinct original names remain distinct.
  return [regex]::Replace($Name.Replace('\', '\\'), '[\x00-\x1f\x7f-\x9f\ud800-\udfff\ufffe\uffff]', {
    param($Match)
    '\u{0:x4}' -f [int][char]$Match.Value
  })
}

function Save-SafeTests([string]$RawReport) {
  if (!(Test-Path -LiteralPath $RawReport -PathType Leaf)) { throw 'A complete private test report is required.' }
  $raw = Get-Content -LiteralPath $RawReport -Raw | ConvertFrom-Json
  # Upload only names/status/duration, source-relative file/ordinal IDs, counts
  # and fixed failure categories. Discard stdout, raw exceptions, absolute paths, synthetic
  # ticket bodies and mock authentication values.
  $sourcePrefix = [IO.Path]::GetFullPath($working).TrimEnd([char[]]@('\', '/')) + [IO.Path]::DirectorySeparatorChar
  $cases = @($raw.testResults | ForEach-Object {
    $sourcePath = [IO.Path]::GetFullPath([string]$_.name)
    if (!$sourcePath.StartsWith($sourcePrefix, [StringComparison]::OrdinalIgnoreCase)) { throw 'Test report source is outside the isolated checkout.' }
    if (!(Test-Path -LiteralPath $sourcePath -PathType Leaf)) { throw 'Test report source is not present in the isolated checkout.' }
    $file = $sourcePath.Substring($sourcePrefix.Length).Replace('\', '/')
    if ($file -cnotmatch '^tests/[A-Za-z0-9_./-]+\.test\.ts$' -or @($file.Split('/') | Where-Object { $_ -in @('', '.', '..') }).Count -ne 0) {
      throw 'Test report source requires an allowlisted relative test filename.'
    }
    $ordinal = 0
    $_.assertionResults | Where-Object { $null -ne $_ } | ForEach-Object {
      $ordinal++
      $case = [ordered]@{ name = Get-SafeTestName $_.fullName; file = $file; caseId = $file + '#' + $ordinal; status = $_.status; durationMs = $_.duration }
      if ($_.status -eq 'failed') {
        $case.failureKind = Get-SafeFailureKind $_
        if ($case.failureKind.StartsWith('social_attachment_', [StringComparison]::Ordinal)) {
          $allowedAttachmentKinds = if ($ordinal -eq 17) { @('social_attachment_limit_rejection', 'social_attachment_bind_ownership') }
            elseif ($ordinal -eq 27) { @('social_attachment_reservation_wait', 'social_attachment_parallel_limit', 'social_attachment_parallel_finish', 'social_attachment_continue_upload') }
            else { @() }
          if ($file -cne 'tests/social-attachments.test.ts' -or $case.failureKind -cnotin $allowedAttachmentKinds) {
            throw 'Social attachment diagnostics require their exact failed source case and phase.'
          }
        }
        if ($case.failureKind.StartsWith('social_restore_', [StringComparison]::Ordinal) -and
          ($file -cne 'tests/social-restore.test.ts' -or $ordinal -notin @(1, 2))) {
          throw 'Social restore diagnostics require their exact failed source case.'
        }
        $diagnostics = @(Get-SafeFailureDiagnostics $_)
        $lifecycleDiagnostics = @($diagnostics | Where-Object { $_.StartsWith('lifecycle_cli_', [StringComparison]::Ordinal) })
        if ($case.failureKind -ceq 'lifecycle_cli' -or $lifecycleDiagnostics.Count -gt 0) {
          if ($file -cne 'tests/distribution-lifecycle.test.ts' -or $ordinal -ne 17 -or $case.failureKind -cne 'lifecycle_cli' -or
            $diagnostics.Count -ne 5 -or $lifecycleDiagnostics.Count -ne 5) {
            throw 'Lifecycle CLI diagnostics require their exact failed source case and kind.'
          }
          foreach ($prefix in @('lifecycle_cli_group_', 'lifecycle_cli_code_', 'lifecycle_cli_stage_', 'lifecycle_cli_exit_', 'lifecycle_cli_windows_message_')) {
            if (@($diagnostics | Where-Object { $_.StartsWith($prefix, [StringComparison]::Ordinal) }).Count -ne 1) {
              throw 'Lifecycle CLI diagnostics require one closed value per field.'
            }
          }
        }
        if ($diagnostics.Count -gt 0) {
          if ($case.failureKind -ceq 'lifecycle_cli') {
            # The exact source case and all five closed fields were checked above.
          } elseif ($file -ceq 'tests/windows-bootstrap.test.ts' -and $ordinal -eq 8 -and $case.failureKind -in @('late_compile', 'late_start', 'late_exit', 'late_json', 'late_boolean')) {
            # This one native harness may publish only its fixed phase and one
            # closed compiler, harness-stage or boolean enum. Never raw output.
            $phase = 'late_phase_' + $case.failureKind.Substring(5)
            $details = @($diagnostics | Where-Object { $_ -cne $phase })
            $allowedDetail = switch ($case.failureKind) {
              'late_compile' { 'late_compiler_' }
              'late_exit' { 'late_harness_' }
              'late_boolean' { 'late_boolean_' }
              default { $null }
            }
            $expectedCount = if ($null -eq $allowedDetail) { 1 } else { 2 }
            if ($diagnostics.Count -ne $expectedCount -or $diagnostics -cnotcontains $phase -or
              ($null -ne $allowedDetail -and ($details.Count -ne 1 -or !$details[0].StartsWith($allowedDetail, [StringComparison]::Ordinal)))) {
              throw 'Late-operation diagnostics require one closed phase and its matching detail.'
            }
          } elseif ($file -ceq 'tests/distribution-control.test.ts' -and $ordinal -eq 27 -and $case.failureKind -ceq 'auto_dispatcher_finish') {
            if (@($diagnostics | Where-Object { $_.StartsWith('late_', [StringComparison]::Ordinal) }).Count -ne 0) {
              throw 'Automatic onboarding diagnostics cannot contain late-operation fields.'
            }
          } else {
            throw 'Safe diagnostics require their exact failed source case.'
          }
          $case.failureDiagnostics = $diagnostics
        } elseif ($case.failureKind -in @('late_compile', 'late_start', 'late_exit', 'late_json', 'late_boolean')) {
          throw 'Late-operation failures require their closed diagnostic fields.'
        }
      }
      $case
    }
  })
  $collectionFailures = @($raw.testResults | Where-Object {
    $_.status -eq 'failed' -and @($_.assertionResults | Where-Object { $null -ne $_ }).Count -eq 0
  }).Count
  $countedPassed = @($cases | Where-Object status -eq 'passed').Count
  $countedFailed = @($cases | Where-Object status -eq 'failed').Count
  $countedPending = @($cases | Where-Object { $_.status -in @('skipped', 'pending', 'disabled') }).Count
  $countedTodo = @($cases | Where-Object status -eq 'todo').Count
  $countsConsistent = $cases.Count -eq $raw.numTotalTests -and
    $countedPassed -eq $raw.numPassedTests -and $countedFailed -eq $raw.numFailedTests -and
    $countedPending -eq $raw.numPendingTests -and $countedTodo -eq $raw.numTodoTests -and
    ($countedPassed + $countedFailed + $countedPending + $countedTodo) -eq $cases.Count
  $summary.businessTests = [ordered]@{
    total = $raw.numTotalTests
    passed = $raw.numPassedTests
    failed = $raw.numFailedTests
    skipped = $raw.numPendingTests
    todo = $raw.numTodoTests
    collectionFailures = $collectionFailures
    countsConsistent = [bool]$countsConsistent
  }
  [ordered]@{
    sourceCommit = $SourceCommit
    passed = $raw.numPassedTests
    failed = $raw.numFailedTests
    skipped = $raw.numPendingTests
    total = $raw.numTotalTests
    todo = $raw.numTodoTests
    collectionFailures = $collectionFailures
    countsConsistent = [bool]$countsConsistent
    testCases = $cases
  } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $ReportDirectory 'tests.json') -Encoding utf8
  $xml = New-Object System.Xml.XmlDocument
  $suite = $xml.CreateElement('testsuite')
  $suite.SetAttribute('name', 'Tongzhou Windows x64 native and synthetic regression')
  $suite.SetAttribute('tests', [string]($cases.Count + $collectionFailures))
  $suite.SetAttribute('failures', [string]($countedFailed + $collectionFailures))
  $suite.SetAttribute('skipped', [string]($countedPending + $countedTodo))
  [void]$xml.AppendChild($suite)
  foreach ($case in $cases) {
    $node = $xml.CreateElement('testcase')
    $node.SetAttribute('name', $case.name)
    $node.SetAttribute('classname', $case.file)
    $node.SetAttribute('id', $case.caseId)
    if ($case.status -eq 'failed') {
      $failure = $xml.CreateElement('failure')
      $failure.SetAttribute('message', 'Validation failed; raw child output is not published.')
      [void]$node.AppendChild($failure)
    } elseif ($case.status -ne 'passed') {
      [void]$node.AppendChild($xml.CreateElement('skipped'))
    }
    [void]$suite.AppendChild($node)
  }
  for ($index = 1; $index -le $collectionFailures; $index++) {
    $node = $xml.CreateElement('testcase')
    $node.SetAttribute('name', 'collection-failure-' + $index)
    $failure = $xml.CreateElement('failure')
    $failure.SetAttribute('message', 'Test collection failed; raw child output is not published.')
    [void]$node.AppendChild($failure)
    [void]$suite.AppendChild($node)
  }
  $xml.Save((Join-Path $ReportDirectory 'tests.xml'))
  $native = @($cases | Where-Object {
    $_.name -match '^Windows native (module pollution regression|CMD entry smoke)' -or
    $_.name -match '^Windows system compiler and bootstrap native smoke'
  })
  $summary.nativeTests = [ordered]@{ required = 7; found = $native.Count; passed = @($native | Where-Object status -eq 'passed').Count }
  if ($native.Count -ne 7 -or @($native | Where-Object status -ne 'passed').Count -ne 0) {
    throw 'The seven native Windows checks must actually run and pass; skips are not accepted.'
  }
  if ($TestScope -in @('full', 'auto', 'lifecycle') -and (!$countsConsistent -or $collectionFailures -ne 0 -or $countedFailed -ne 0 -or $raw.success -ne $true)) {
    throw 'Business regression requires consistent counts, successful collection and no failed tests.'
  }
}

function Save-SafePythonTests([string]$PrivateLog) {
  if (!(Test-Path -LiteralPath $PrivateLog -PathType Leaf)) { throw 'A complete private Python test report is required.' }
  $log = Get-Content -LiteralPath $PrivateLog -Raw
  $counts = [regex]::Matches($log, '(?m)^Ran ([0-9]+) tests? in [0-9]+(?:\.[0-9]+)?s\r?$')
  $found = if ($counts.Count -eq 1) { [int]$counts[0].Groups[1].Value } else { 0 }
  $stage = @($summary.stages | Where-Object name -eq 'python-unit-regression')
  $code = if ($stage.Count -eq 1) { $stage[0].exitCode } else { $null }
  $success = $stage.Count -eq 1 -and $code -eq 0 -and $counts.Count -eq 1 -and $found -eq 9 -and
    $log.TrimEnd() -match '(?:\r?\n)OK$'
  $summary.pythonTests.found = $found
  $summary.pythonTests.passed = if ($success) { $found } else { 0 }
  $summary.pythonTests.exitCode = $code
  $summary.pythonTests.status = if ($success) { 'passed' } else { 'failed' }
  Save-Summary
  if (!$success) { throw 'The nine existing Python tests must actually run and pass without skips.' }
}

$working = $null
$rawTests = $null
$privateLogs = $null
$originalEnvironment = @{}
foreach ($entry in [Environment]::GetEnvironmentVariables('Process').GetEnumerator()) {
  $originalEnvironment[$entry.Key] = $entry.Value
}
try {
  if (!$IsWindows -or [Environment]::Is64BitOperatingSystem -ne $true -or [IntPtr]::Size -ne 8) {
    throw 'This validation requires Windows x64 PowerShell 7.'
  }
  if ($SourceCommit -cnotmatch '^[0-9a-f]{40}$') { throw 'Exact source commit is required.' }
  # Only this process and its disposable children receive these settings.
  # Keep the runner's system/KnownFolder identity and remove inherited
  # executable hooks, proxies, npm settings and external Agent configuration.
  foreach ($entry in [Environment]::GetEnvironmentVariables('Process').GetEnumerator()) {
    if ($entry.Key -match '^(?:npm_config_.*|NODE_.*|TS_NODE_.*|VITEST_.*|PYTHONPATH|PYTHONHOME|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|RELAY_.*|CODEX_.*|HERMES_.*|QODER_.*|ZCODE_.*|OPENAI_.*|ANTHROPIC_.*|GEMINI_.*|GH_TOKEN|GITHUB_TOKEN)$') {
      [Environment]::SetEnvironmentVariable($entry.Key, $null, 'Process')
    }
  }
  $nodeVersion = (& node --version).Trim()
  if ($LASTEXITCODE -ne 0 -or $nodeVersion -cne 'v24.16.0') { throw 'Node must be exactly 24.16.0.' }
  $systemPowerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $childVersion = (& $systemPowerShell -NoLogo -NoProfile -NonInteractive -Command '$PSVersionTable.PSVersion.ToString()').Trim()
  if ($LASTEXITCODE -ne 0 -or !$childVersion.StartsWith('5.1.')) { throw 'System Windows PowerShell 5.1 is required.' }
  $os = Get-CimInstance Win32_OperatingSystem
  $windowsIdentity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($windowsIdentity)
  $uac = Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System' -Name EnableLUA
  $summary.environment = [ordered]@{
    node = $nodeVersion
    architecture = (& node -p 'process.arch').Trim()
    parentPowerShell = $PSVersionTable.PSVersion.ToString()
    childPowerShell = $childVersion
    operatingSystem = $os.Caption
    operatingSystemVersion = $os.Version
    administrator = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    uacEnabled = [bool]$uac.EnableLUA
    temporaryFilesystem = (New-Object IO.DriveInfo([IO.Path]::GetPathRoot($env:RUNNER_TEMP))).DriveFormat
    temporaryDrive = [IO.Path]::GetPathRoot($env:RUNNER_TEMP)
  }
  if ($summary.environment.temporaryFilesystem -ne 'NTFS') { throw 'Temporary fixtures require NTFS.' }
  Save-Summary
  # Fresh source copy in a custom Chinese/space path on the runner temp drive.
  # build output and fixture storage exist only in this disposable runner tree.
  $working = Join-Path $env:RUNNER_TEMP ('同舟 验证-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
  [IO.Directory]::CreateDirectory($working) | Out-Null
  foreach ($name in @('apps', 'packages', 'scripts', 'tests', 'package.json', 'package-lock.json', 'tsconfig.json', 'vitest.config.ts')) {
    Copy-Item -LiteralPath (Join-Path $SourceDirectory $name) -Destination (Join-Path $working $name) -Recurse
  }
  $privateLogs = Join-Path $working 'private-logs'
  [IO.Directory]::CreateDirectory($privateLogs) | Out-Null
  # Fresh configuration/cache/data remain in the disposable working tree.
  $env:CI = 'true'
  $env:NODE_NO_WARNINGS = '1'
  $env:RELAY_TEST_MODE = '1'
  $env:RELAY_DATA_DIR = Join-Path $working 'synthetic-server-data'
  $env:npm_config_userconfig = Join-Path $working 'empty-user.npmrc'
  $env:npm_config_globalconfig = Join-Path $working 'empty-global.npmrc'
  [IO.File]::WriteAllText($env:npm_config_userconfig, '')
  [IO.File]::WriteAllText($env:npm_config_globalconfig, '')
  $env:npm_config_cache = Join-Path $working 'npm-cache'
  $env:npm_config_registry = 'https://registry.npmjs.org'
  $env:npm_config_ignore_scripts = 'true'
  $env:npm_config_audit = 'false'
  $env:npm_config_fund = 'false'
  Push-Location -LiteralPath $working
  try {
    Invoke-Stage 'npm-ci-independent-copy' 'npm.cmd' @('ci', '--ignore-scripts', '--include=dev', '--no-audit', '--no-fund')
    Invoke-Stage 'typecheck' 'npm.cmd' @('run', 'typecheck')
    $rawTests = Join-Path $working 'private-vitest.json'
    $testFiles = @(
      'tests/windows-powershell.test.ts',
      'tests/windows-powershell-calls.test.ts',
      'tests/windows-bootstrap.test.ts',
      'tests/windows-bootstrap-entry.test.ts',
      'tests/device-private-storage.test.ts',
      'tests/private-storage-fixture.test.ts',
      'tests/codex-path.test.ts',
      'tests/document-workflow-fixture.test.ts',
      'tests/windows-codex.test.ts',
      'tests/api-secrets-windows.test.ts',
      'tests/distribution-control.test.ts',
      'tests/distribution-lifecycle.test.ts',
      'tests/platform-package.test.ts',
      'tests/connection-onboarding-contract.test.ts',
      'tests/device-connect-native.test.ts',
      'tests/device-connect-resume.test.ts',
      'tests/stable-service-launcher.test.ts',
      'tests/zcode-binary.test.ts',
      'tests/zcode-runtime-home.test.ts',
      'tests/zcode-startup-guard.test.ts',
      'tests/device-onboarding.test.ts'
    )
    if ($TestScope -eq 'native') {
      $testFiles = @('tests/windows-powershell.test.ts', 'tests/windows-bootstrap.test.ts', 'tests/windows-bootstrap-entry.test.ts')
    } elseif ($TestScope -eq 'auto') {
      # The two complete onboarding files remain unfiltered. The three native
      # files run alongside them so the existing seven-check guard stays exact.
      $testFiles = @('tests/device-connect-resume.test.ts', 'tests/distribution-control.test.ts', 'tests/windows-powershell.test.ts', 'tests/windows-bootstrap.test.ts', 'tests/windows-bootstrap-entry.test.ts')
    } elseif ($TestScope -eq 'lifecycle') {
      # Keep the complete lifecycle file and the unchanged seven native guards.
      $testFiles = @('tests/distribution-lifecycle.test.ts', 'tests/windows-powershell.test.ts', 'tests/windows-bootstrap.test.ts', 'tests/windows-bootstrap-entry.test.ts')
    } elseif ($TestScope -eq 'social') {
      # Complete social files and core backup checks, image guard and seven native
      # checks. This diagnostic scope never substitutes for the full release run.
      $testFiles = @('tests/social.test.ts', 'tests/social-limits.test.ts', 'tests/social-routes.test.ts', 'tests/social-work.test.ts', 'tests/social-project-routes.test.ts', 'tests/social-attachments.test.ts', 'tests/social-restore.test.ts', 'tests/account-invitations.test.ts', 'tests/core.test.ts', 'tests/distribution-control.test.ts', 'tests/windows-powershell.test.ts', 'tests/windows-bootstrap.test.ts', 'tests/windows-bootstrap-entry.test.ts')
    } elseif ($TestScope -eq 'full') {
      # With no path filter, the existing Vitest config discovers every test.
      $testFiles = @()
    }
    $regressionStage = if ($TestScope -eq 'full') { 'full-business-regression' } elseif ($TestScope -eq 'auto') { 'automatic-onboarding-and-native-regression' } elseif ($TestScope -eq 'lifecycle') { 'lifecycle-and-native-regression' } elseif ($TestScope -eq 'social') { 'social-backup-and-native-regression' } else { 'native-and-synthetic-regression' }
    $lifecycleRegressionFailed = $false
    try {
      try {
        Invoke-Stage $regressionStage 'node.exe' (@('node_modules/vitest/vitest.mjs', 'run') + $testFiles + @('--reporter=json', '--outputFile.json=' + $rawTests))
      } finally {
        Save-SafeTests $rawTests
      }
    } catch {
      if ($TestScope -ne 'lifecycle') { throw }
      # This diagnostic scope still records its independent build after a test
      # failure, then fails the job. Existing scope control flow is unchanged.
      $lifecycleRegressionFailed = $true
    }
    if ($TestScope -eq 'full') {
      $summary.pythonTests = [ordered]@{ required = 9; found = 0; passed = 0; status = 'running' }
      Invoke-Stage 'python-runtime-identity' 'python.exe' @('-I', '-B', '-c', 'import sys; print(str(sys.version_info.major) + "." + str(sys.version_info.minor))')
      $pythonVersion = (Get-Content -LiteralPath (Join-Path $privateLogs 'python-runtime-identity.log') -Raw).Trim()
      if ($pythonVersion -cnotmatch '^[0-9]{1,2}\.[0-9]{1,2}$') { throw 'Python major/minor identity is required.' }
      $summary.environment.python = $pythonVersion
      try {
        Invoke-Stage 'python-unit-regression' 'python.exe' @('-I', '-B', '-m', 'unittest', 'discover', '-s', 'tests', '-p', '*_test.py')
      } finally {
        Save-SafePythonTests (Join-Path $privateLogs 'python-unit-regression.log')
      }
    }
    Invoke-Stage 'independent-production-build' 'npm.cmd' @('run', 'build')
    if ($lifecycleRegressionFailed) { throw 'Lifecycle regression failed; independent build has completed.' }
  } finally {
    Pop-Location
  }
  $summary.status = 'passed'
} catch {
  $summary.status = 'failed'
  # This fixed message is the only failure text uploaded as metadata.
  $summary.failure = 'A validation stage failed. No real Agent task was attempted.'
  Write-Error -ErrorAction Continue $summary.failure
} finally {
  # Remove only this job's random working tree, including private child logs.
  if ($working -and (Test-Path -LiteralPath $working -PathType Container)) {
    try {
      Remove-Item -LiteralPath $working -Recurse -Force
      $summary.privateWorkRemoved = $true
    } catch {
      $summary.privateWorkRemoved = $false
      $summary.status = 'failed'
      $summary.failure = 'Disposable validation storage could not be removed.'
    }
  }
  foreach ($entry in [Environment]::GetEnvironmentVariables('Process').GetEnumerator()) {
    if (!$originalEnvironment.ContainsKey($entry.Key)) {
      [Environment]::SetEnvironmentVariable($entry.Key, $null, 'Process')
    }
  }
  foreach ($key in $originalEnvironment.Keys) {
    [Environment]::SetEnvironmentVariable($key, $originalEnvironment[$key], 'Process')
  }
  Save-Summary
}
if ($summary.status -ne 'passed') { exit 1 }
