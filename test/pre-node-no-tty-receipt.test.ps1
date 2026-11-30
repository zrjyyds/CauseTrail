param([string]$OutputRoot = 'D:\MiniCode\minicode-reproduction\outputs\causetrail-backend-pre-node-preflight-20261105')
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$source = Split-Path -Parent $PSScriptRoot
$entry = Join-Path $source 'scripts\causetrail-e2e\Invoke-PreNodeNoTtyPreflight.ps1'
$tokens = $null; $errors = $null
$null = [Management.Automation.Language.Parser]::ParseFile($entry, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw 'POWERSHELL_AST_REJECTED' }
$root = Join-Path $OutputRoot ('windows-gate-offline-' + [Guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $root
$package = Join-Path $root 'package'; $null = New-Item -ItemType Directory -Path $package
Copy-Item -LiteralPath $entry -Destination $package
Copy-Item -LiteralPath (Join-Path $source 'scripts\causetrail-e2e\pre-node-no-tty-sudo-preflight.py') -Destination $package
function Digest([byte[]]$Bytes) { return [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($Bytes)).ToLowerInvariant() }
function JsonFile([string]$File, $Value) { [IO.File]::WriteAllText($File, ($Value | ConvertTo-Json -Depth 15), [Text.UTF8Encoding]::new($false)) }
$files = foreach ($name in @('Invoke-PreNodeNoTtyPreflight.ps1', 'pre-node-no-tty-sudo-preflight.py')) {
    $bytes = [IO.File]::ReadAllBytes((Join-Path $package $name))
    @{ path = $name; bytes = $bytes.Length; sha256 = (Digest $bytes) }
}
$sid = 'S-1-5-21-4275230604-61085315-700931950-1001'
JsonFile (Join-Path $package 'PACKAGE_PINS.json') @{ windowsIdentity = $sid; packageFiles = @($files) }
$pin = Digest ([IO.File]::ReadAllBytes((Join-Path $package 'PACKAGE_PINS.json')))
$pythonSha = ($files | Where-Object path -eq 'pre-node-no-tty-sudo-preflight.py').sha256
$results = @(); $laterCounter = 0
foreach ($attack in @('failed-original-error', 'injected-scope', 'late-stderr', 'raw-hash-mismatch', 'capture-incomplete', 'wrong-package-pin', 'outer-formal-live-claims')) {
    $folder = Join-Path $root $attack; $null = New-Item -ItemType Directory -Path $folder
    $context = [Text.Encoding]::UTF8.GetBytes('"unix:///var/run/docker.sock"')
    $python = [ordered]@{
        protocol = 'causetrail-pre-node-no-tty-sudo-preflight-v1'; evidenceLevel = 'PRE_NODE_NO_TTY_SUDO_PREFLIGHT'
        physicalTransport = 'WSL_REAL_PRE_NODE_PYTHON'; status = 'PASS_PYTHON_BOOTSTRAP_PREREQUISITES'; windowsSid = $sid
        identity = @{ uid = 1000; gid = 1000; user = 'zrj'; pid = 20; ppid = 10; sessionId = 10; processGroupId = 10
            stdinIsTTY = $false; stdoutIsTTY = $false; stderrIsTTY = $false; controllingTTY = $false; stdinFdType = 'PIPE' }
        command = @('/usr/bin/sudo', '-n', '--', '/usr/bin/docker', 'context', 'inspect', '--format', '{{json .Endpoints.docker.Host}}')
        commandCount = 1; exitCode = 0; timedOut = $false; endpoint = 'unix:///var/run/docker.sock'
        containersCreated = 0; nodeRuntimeUsed = $false; workerVerified = $false; laterStepsExecuted = 0
        formalAcceptance = 'NOT_VERIFIED'; liveEnabled = $false; outputTruncated = $false; firstUnderlyingError = $null
        stdoutBase64 = [Convert]::ToBase64String($context); stderrBase64 = ''; stdoutBytes = $context.Length
        stderrBytes = 0; stdoutSha256 = (Digest $context); stderrSha256 = (Digest ([byte[]]@()))
    }
    if ($attack -eq 'injected-scope') { $python.physicalTransport = 'INJECTED_TEST_ONLY' }
    $raw = [Text.Encoding]::UTF8.GetBytes(($python | ConvertTo-Json -Depth 10 -Compress))
    [byte[]]$stderr = @()
    if ($attack -eq 'late-stderr') { $stderr = [Text.Encoding]::UTF8.GetBytes('SYNTHETIC_LATE_WARNING') }
    [IO.File]::WriteAllBytes((Join-Path $folder 'PRE_NODE_STDOUT.raw'), $raw)
    [IO.File]::WriteAllBytes((Join-Path $folder 'PRE_NODE_STDERR.raw'), $stderr)
    $report = [ordered]@{
        protocol = 'causetrail-windows-pre-node-no-tty-sudo-preflight-v1'; scope = 'TEST_ONLY'
        physicalTransport = 'WSL_REAL_PRE_NODE_PYTHON'; status = 'PASS_PYTHON_BOOTSTRAP_PREREQUISITES'
        windowsSID = $sid; packagePinsSha256 = $pin; pythonScriptSha256 = $pythonSha
        WSLExitCode = 0; WSLTimedOut = $false; outputTruncated = $false; WSLstdoutBytes = $raw.Length
        WSLstdoutSha256 = (Digest $raw); WSLstderrBytes = $stderr.Length; WSLstderrSha256 = (Digest $stderr)
        stdoutCaptureComplete = $true; stderrCaptureComplete = $true
        stdoutFile = 'PRE_NODE_STDOUT.raw'; stderrFile = 'PRE_NODE_STDERR.raw'
        pythonReceipt = @{ firstUnderlyingError = $null }; offlineSyntheticNegativeFixture = $true
        containersCreated = 0; laterStepsExecuted = 0; nodeRuntimeUsed = $false; workerVerified = $false
        formalAcceptance = 'NOT_VERIFIED'; liveEnabled = $false
    }
    $expectedError = switch ($attack) {
        'failed-original-error' {
            $report.status = 'STOP_PRE_NODE_PREFLIGHT'
            $report.pythonReceipt.firstUnderlyingError = 'sudo: interactive authentication is required'
            'PREFLIGHT_RECEIPT_SCOPE_REJECTED'
        }
        'injected-scope' { 'PYTHON_PHYSICAL_TRANSPORT_REJECTED' }
        'late-stderr' { 'PREFLIGHT_RECEIPT_EXIT_OR_STDERR_REJECTED' }
        'raw-hash-mismatch' { $report.WSLstdoutSha256 = '0' * 64; 'PREFLIGHT_RAW_SHA256_REJECTED' }
        'capture-incomplete' { $report.stderrCaptureComplete = $false; 'PREFLIGHT_RECEIPT_EXIT_OR_STDERR_REJECTED' }
        'wrong-package-pin' { 'PACKAGE_PINS_SHA256_REJECTED' }
        'outer-formal-live-claims' {
            $report.formalAcceptance = 'ACCEPTED'; $report.liveEnabled = $true
            'PREFLIGHT_RECEIPT_SCOPE_CLAIMS_REJECTED'
        }
    }
    $receipt = Join-Path $folder 'PRE_NODE_PREFLIGHT.json'; JsonFile $receipt $report
    $callPin = if ($attack -eq 'wrong-package-pin') { '0' * 64 } else { $pin }
    $log = Join-Path $folder 'validation.log'
    & (Join-Path $PSHOME 'pwsh.exe') -NoProfile -NonInteractive -File (Join-Path $package 'Invoke-PreNodeNoTtyPreflight.ps1') -ValidateReceiptOnly $receipt -ExpectedPackagePinsSha256 $callPin *> $log
    $code = $LASTEXITCODE
    if ($code -eq 0) { $laterCounter++ }
    $text = [IO.File]::ReadAllText($log)
    if ($code -ne 1 -or -not $text.Contains($expectedError)) { throw "OFFLINE_GATE_CASE_FAILED:$attack" }
    if ($attack -eq 'failed-original-error' -and -not $text.Contains('sudo: interactive authentication is required')) { throw 'ORIGINAL_ERROR_LOST' }
    if ($text.Contains('SYNTHETIC_LATE_WARNING')) { throw 'UNKNOWN_STDERR_WAS_ECHOED' }
    $results += @{ case = $attack; status = 'PASS_OFFLINE_REJECTED'; exitCode = $code; expectedError = $expectedError }
}
if ($laterCounter -ne 0) { throw 'LATER_STEP_EXECUTED' }
$summary = @{ scope = 'PASS_OFFLINE_ONLY'; ast = 'PASS'; tests = $results.Count; passed = $results.Count; failed = 0
    cases = $results; laterStepsExecuted = $laterCounter; realWslCalls = 0; realSudoCalls = 0; realDockerCalls = 0
    fixtureNotice = 'All receipts are synthetic negative fixtures; no successful runtime receipt is produced.' }
JsonFile (Join-Path $root 'OFFLINE_TEST_RESULT.json') $summary
$summary | ConvertTo-Json -Depth 5
Write-Output ('evidence=' + $root)
