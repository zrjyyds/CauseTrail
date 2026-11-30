[CmdletBinding(DefaultParameterSetName = 'Execute')]
param(
    [Parameter(Mandatory, ParameterSetName = 'Execute')][switch]$ExecuteAfterApproval,
    [Parameter(Mandatory, ParameterSetName = 'Execute')][string]$EvidenceDirectory,
    [Parameter(Mandatory, ParameterSetName = 'Validate')][string]$ValidateReceiptOnly,
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$ExpectedPackagePinsSha256
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$expectedSid = 'S-1-5-21-4275230604-61085315-700931950-1001'
$endpoint = 'unix:///var/run/docker.sock'
$safeErrors = @('sudo: interactive authentication is required', 'sudo: a password is required',
    'sudo: no tty present and no askpass program specified')
$command = @('/usr/bin/sudo', '-n', '--', '/usr/bin/docker', 'context', 'inspect', '--format', '{{json .Endpoints.docker.Host}}')
$pythonPath = '/mnt/d/MiniCode/minicode-reproduction/outputs/causetrail-s1-v2-backend-handoff-20261105/authorization-package/pre-node-no-tty-sudo-preflight.py'

function Get-Digest([byte[]]$Bytes) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($sha.ComputeHash($Bytes))).Replace('-', '').ToLowerInvariant() }
    finally { $sha.Dispose() }
}

function Read-PlainFile([string]$File, [long]$Limit = 1048576) {
    $full = [IO.Path]::GetFullPath($File)
    $item = Get-Item -LiteralPath $full -Force
    if ($item.PSIsContainer -or $item.Length -gt $Limit) { throw 'PREFLIGHT_FILE_REJECTED' }
    $ancestor = $item
    while ($null -ne $ancestor) {
        if (($ancestor.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'PREFLIGHT_REDIRECTED_PATH' }
        $ancestor = if ($ancestor -is [IO.DirectoryInfo]) { $ancestor.Parent } else { $ancestor.Directory }
    }
    return ,([IO.File]::ReadAllBytes($full))
}

function Read-JsonBytes([byte[]]$Bytes) {
    $utf8 = New-Object Text.UTF8Encoding($false, $true)
    return ($utf8.GetString($Bytes).TrimStart([char]0xFEFF) | ConvertFrom-Json)
}

function Assert-Condition([bool]$Condition, [string]$Code) {
    if (-not $Condition) { throw $Code }
}

function Test-Integer($Value) { return $Value -is [int] -or $Value -is [long] }
function Test-False($Value) { return $Value -is [bool] -and -not $Value }

function Assert-PythonReceipt($Receipt) {
    Assert-Condition ($Receipt.protocol -ceq 'causetrail-pre-node-no-tty-sudo-preflight-v1') 'PYTHON_PROTOCOL_REJECTED'
    Assert-Condition ($Receipt.evidenceLevel -ceq 'PRE_NODE_NO_TTY_SUDO_PREFLIGHT' -and
        $Receipt.physicalTransport -ceq 'WSL_REAL_PRE_NODE_PYTHON') 'PYTHON_PHYSICAL_TRANSPORT_REJECTED'
    Assert-Condition ($Receipt.status -ceq 'PASS_PYTHON_BOOTSTRAP_PREREQUISITES' -and
        $Receipt.windowsSid -ceq $expectedSid) 'PYTHON_STATUS_OR_SID_REJECTED'
    $id = $Receipt.identity
    Assert-Condition ((Test-Integer $id.uid) -and $id.uid -eq 1000 -and
        (Test-Integer $id.gid) -and $id.gid -eq 1000 -and $id.user -ceq 'zrj') 'PYTHON_IDENTITY_REJECTED'
    foreach ($field in @('pid', 'ppid', 'sessionId', 'processGroupId')) {
        Assert-Condition ((Test-Integer $id.$field) -and $id.$field -gt 0) 'PYTHON_PROCESS_CONTEXT_REJECTED'
    }
    Assert-Condition ((Test-False $id.stdinIsTTY) -and (Test-False $id.stdoutIsTTY) -and
        (Test-False $id.stderrIsTTY) -and (Test-False $id.controllingTTY) -and $id.stdinFdType -ceq 'PIPE') 'PYTHON_TTY_REJECTED'
    Assert-Condition (($Receipt.command -join "`n") -ceq ($command -join "`n")) 'PYTHON_COMMAND_REJECTED'
    Assert-Condition ($Receipt.command.Count -eq $command.Count) 'PYTHON_COMMAND_REJECTED'
    foreach ($field in @('exitCode', 'containersCreated', 'laterStepsExecuted')) {
        Assert-Condition ((Test-Integer $Receipt.$field) -and $Receipt.$field -eq 0) 'PYTHON_EXIT_OR_SIDE_EFFECT_REJECTED'
    }
    Assert-Condition ((Test-Integer $Receipt.commandCount) -and $Receipt.commandCount -eq 1 -and
        (Test-False $Receipt.timedOut) -and (Test-False $Receipt.outputTruncated) -and
        (Test-False $Receipt.nodeRuntimeUsed) -and (Test-False $Receipt.workerVerified) -and
        (Test-False $Receipt.liveEnabled) -and $Receipt.formalAcceptance -ceq 'NOT_VERIFIED') 'PYTHON_SCOPE_REJECTED'
    $out = [Convert]::FromBase64String($Receipt.stdoutBase64)
    $err = [Convert]::FromBase64String($Receipt.stderrBase64)
    Assert-Condition ($out.Length -le 65536 -and $err.Length -eq 0 -and $Receipt.firstUnderlyingError -eq $null -and
        $Receipt.stdoutBytes -eq $out.Length -and $Receipt.stderrBytes -eq 0 -and
        $Receipt.stdoutSha256 -ceq (Get-Digest $out) -and $Receipt.stderrSha256 -ceq (Get-Digest $err)) 'PYTHON_STREAM_BINDING_REJECTED'
    Assert-Condition ($Receipt.endpoint -ceq $endpoint -and (Read-JsonBytes $out) -ceq $endpoint) 'PYTHON_ENDPOINT_REJECTED'
}

function Get-SafePythonReceipt($Receipt) {
    if ($null -eq $Receipt -or $null -eq $Receipt.PSObject.Properties['protocol'] -or
        $Receipt.protocol -cne 'causetrail-pre-node-no-tty-sudo-preflight-v1') { return $null }
    $first = $Receipt.PSObject.Properties['firstUnderlyingError']
    $safeFirst = if ($null -ne $first -and $safeErrors -ccontains $first.Value) { $first.Value } else { $null }
    $summary = [ordered]@{ protocol = $Receipt.protocol; firstUnderlyingError = $safeFirst }
    foreach ($field in @('evidenceLevel', 'physicalTransport', 'status', 'windowsSid', 'identity', 'command',
        'commandCount', 'exitCode', 'timedOut', 'endpoint', 'containersCreated', 'nodeRuntimeUsed', 'workerVerified',
        'laterStepsExecuted', 'formalAcceptance', 'liveEnabled', 'stdoutBytes', 'stderrBytes', 'stdoutSha256', 'stderrSha256', 'outputTruncated')) {
        $property = $Receipt.PSObject.Properties[$field]
        if ($null -ne $property) { $summary[$field] = $property.Value }
    }
    return [pscustomobject]$summary
}

$gateReport = $null; $receiptPath = $null
try {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    Assert-Condition ($identity.User.Value -ceq $expectedSid) 'WINDOWS_SID1001_REQUIRED'
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    Assert-Condition (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) 'NON_ELEVATED_WINDOWS_PROCESS_REQUIRED'
    $pinsBytes = Read-PlainFile (Join-Path $PSScriptRoot 'PACKAGE_PINS.json') 262144
    Assert-Condition ((Get-Digest $pinsBytes) -ceq $ExpectedPackagePinsSha256) 'PACKAGE_PINS_SHA256_REJECTED'
    $pins = Read-JsonBytes $pinsBytes
    Assert-Condition ($pins.windowsIdentity -ceq $expectedSid) 'PACKAGE_WINDOWS_SID_REJECTED'
    $pythonSha = $null; $wrapperPinned = $false
    foreach ($file in $pins.packageFiles) {
        Assert-Condition ($file.path -cmatch '^[A-Za-z0-9_./-]+$' -and
            @($file.path.Split('/') | Where-Object { $_ -in @('', '.', '..') }).Count -eq 0) 'PACKAGE_RELATIVE_PATH_REJECTED'
        $bytes = Read-PlainFile (Join-Path $PSScriptRoot $file.path) 16777216
        Assert-Condition ($bytes.Length -eq $file.bytes -and (Get-Digest $bytes) -ceq $file.sha256) 'PACKAGE_FILE_PIN_REJECTED'
        if ($file.path -ceq 'pre-node-no-tty-sudo-preflight.py') { $pythonSha = $file.sha256 }
        if ($file.path -ceq 'Invoke-PreNodeNoTtyPreflight.ps1') { $wrapperPinned = $true }
    }
    Assert-Condition ($wrapperPinned -and $pythonSha -cmatch '^[a-f0-9]{64}$') 'PREFLIGHT_PACKAGE_ENTRIES_REQUIRED'

    if ($PSCmdlet.ParameterSetName -eq 'Validate') {
        $receiptPath = [IO.Path]::GetFullPath($ValidateReceiptOnly)
        $report = Read-JsonBytes (Read-PlainFile $receiptPath)
        $gateReport = $report
        Assert-Condition ($report.protocol -ceq 'causetrail-windows-pre-node-no-tty-sudo-preflight-v1' -and
            $report.scope -ceq 'TEST_ONLY' -and $report.physicalTransport -ceq 'WSL_REAL_PRE_NODE_PYTHON' -and
            $report.status -ceq 'PASS_PYTHON_BOOTSTRAP_PREREQUISITES') 'PREFLIGHT_RECEIPT_SCOPE_REJECTED'
        Assert-Condition ($report.windowsSID -ceq $expectedSid -and $report.packagePinsSha256 -ceq $ExpectedPackagePinsSha256 -and
            $report.pythonScriptSha256 -ceq $pythonSha) 'PREFLIGHT_RECEIPT_PACKAGE_BINDING_REJECTED'
        foreach ($field in @('containersCreated', 'laterStepsExecuted')) {
            Assert-Condition ((Test-Integer $report.$field) -and $report.$field -eq 0) 'PREFLIGHT_RECEIPT_SCOPE_CLAIMS_REJECTED'
        }
        Assert-Condition ((Test-False $report.nodeRuntimeUsed) -and (Test-False $report.workerVerified) -and
            (Test-False $report.liveEnabled) -and $report.formalAcceptance -ceq 'NOT_VERIFIED') 'PREFLIGHT_RECEIPT_SCOPE_CLAIMS_REJECTED'
        Assert-Condition ((Test-Integer $report.WSLExitCode) -and $report.WSLExitCode -eq 0 -and
            (Test-False $report.WSLTimedOut) -and (Test-False $report.outputTruncated) -and
            $report.stdoutCaptureComplete -is [bool] -and $report.stdoutCaptureComplete -and
            $report.stderrCaptureComplete -is [bool] -and $report.stderrCaptureComplete -and
            $report.WSLstderrBytes -eq 0 -and $report.stdoutFile -ceq 'PRE_NODE_STDOUT.raw' -and
            $report.stderrFile -ceq 'PRE_NODE_STDERR.raw') 'PREFLIGHT_RECEIPT_EXIT_OR_STDERR_REJECTED'
        $folder = Split-Path -Parent $receiptPath
        $out = Read-PlainFile (Join-Path $folder $report.stdoutFile) 262144
        $err = Read-PlainFile (Join-Path $folder $report.stderrFile) 262144
        Assert-Condition ($out.Length -eq $report.WSLstdoutBytes -and $err.Length -eq 0 -and
            (Get-Digest $out) -ceq $report.WSLstdoutSha256 -and (Get-Digest $err) -ceq $report.WSLstderrSha256) 'PREFLIGHT_RAW_SHA256_REJECTED'
        $python = Read-JsonBytes $out
        Assert-PythonReceipt $python
        Assert-Condition (($report.pythonReceipt | ConvertTo-Json -Depth 12 -Compress) -ceq
            ((Get-SafePythonReceipt $python) | ConvertTo-Json -Depth 12 -Compress)) 'PREFLIGHT_SUMMARY_BINDING_REJECTED'
        Write-Output 'PASS_PYTHON_BOOTSTRAP_PREREQUISITES_ONLY_NODE_WORKER_NOT_VERIFIED'
        exit 0
    }

    Assert-Condition ([bool]$ExecuteAfterApproval) 'EXPLICIT_NEW_APPROVAL_REQUIRED'
    $destination = [IO.Path]::GetFullPath($EvidenceDirectory)
    Assert-Condition (-not (Test-Path -LiteralPath $destination)) 'FRESH_EVIDENCE_DIRECTORY_REQUIRED'
    $parent = Get-Item -LiteralPath (Split-Path -Parent $destination) -Force
    Assert-Condition ($parent.PSIsContainer -and ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint) -eq 0) 'EVIDENCE_PARENT_REJECTED'
    $null = [IO.Directory]::CreateDirectory($destination)
    $argv = @('--distribution', 'Ubuntu', '--exec', '/usr/bin/env', '-i', 'PATH=/usr/bin:/bin',
        'LANG=C.UTF-8', 'HOME=/tmp', '/usr/bin/python3', '-I', '-B', $pythonPath,
        '--expected-sha256', $pythonSha, '--windows-sid', $expectedSid)
    $start = New-Object Diagnostics.ProcessStartInfo
    $start.FileName = 'C:\Windows\System32\wsl.exe'
    # Every argument is fixed or a validated digest/SID; no shell or quoting expansion.
    $start.Arguments = $argv -join ' '
    $start.UseShellExecute = $false; $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $true; $start.RedirectStandardOutput = $true; $start.RedirectStandardError = $true
    $start.EnvironmentVariables.Clear()
    $start.EnvironmentVariables['SystemRoot'] = $env:SystemRoot
    $start.EnvironmentVariables['WINDIR'] = $env:WINDIR
    $start.EnvironmentVariables['WSLENV'] = ''
    $process = New-Object Diagnostics.Process
    $process.StartInfo = $start
    $output = New-Object IO.MemoryStream; $errors = New-Object IO.MemoryStream
    $out = [byte[]]@(); $err = [byte[]]@(); $exitCode = $null; $timedOut = $false
    $failureCode = $null; $python = $null; $accepted = $false
    $transportError = $null; $stdoutComplete = $false; $stderrComplete = $false
    try {
        Assert-Condition ($process.Start()) 'WSL_START_REJECTED'
        $outRead = $process.StandardOutput.BaseStream.CopyToAsync($output)
        $errRead = $process.StandardError.BaseStream.CopyToAsync($errors)
        # Keep the redirected stdin pipe open and send no bytes, including passwords.
        if (-not $process.WaitForExit(20000)) {
            $timedOut = $true
            try { $process.Kill() } catch { }
            throw 'WSL_PREFLIGHT_TIMEOUT_LINUX_EXIT_NOT_CONFIRMED'
        }
        Assert-Condition ([Threading.Tasks.Task]::WaitAll([Threading.Tasks.Task[]]@($outRead, $errRead), 5000)) 'WSL_PIPE_DRAIN_NOT_CONFIRMED'
        $exitCode = $process.ExitCode
    } catch {
        $failureCode = 'WSL_TRANSPORT_NOT_CONFIRMED'
        $exception = $_.Exception
        $transportError = [ordered]@{ exceptionType = $exception.GetType().FullName; hresult = $exception.HResult }
        $nativeCode = $exception.PSObject.Properties['NativeErrorCode']
        if ($null -ne $nativeCode) { $transportError.nativeErrorCode = $nativeCode.Value }
        if ($null -ne $exception.InnerException) {
            $inner = $exception.InnerException
            $transportError.innerExceptionType = $inner.GetType().FullName
            $transportError.innerHResult = $inner.HResult
            $innerNative = $inner.PSObject.Properties['NativeErrorCode']
            if ($null -ne $innerNative) { $transportError.innerNativeErrorCode = $innerNative.Value }
        }
    }
    finally {
        if ($null -ne $process -and $null -ne $process.StartInfo) {
            try { $process.StandardInput.Close() } catch { }
        }
        if ($null -ne (Get-Variable outRead -ErrorAction SilentlyContinue) -and $outRead.Status -eq 'RanToCompletion') {
            $stdoutComplete = $true; $out = $output.ToArray()
        }
        if ($null -ne (Get-Variable errRead -ErrorAction SilentlyContinue) -and $errRead.Status -eq 'RanToCompletion') {
            $stderrComplete = $true; $err = $errors.ToArray()
        }
        $process.Dispose(); $output.Dispose(); $errors.Dispose()
    }
    $truncated = $out.Length -gt 262144 -or $err.Length -gt 262144
    try {
        $python = Read-JsonBytes $out
        Assert-Condition ($null -eq $failureCode -and $exitCode -eq 0 -and -not $timedOut -and -not $truncated -and
            $stdoutComplete -and $stderrComplete -and $err.Length -eq 0) 'WSL_EXIT_OR_STDERR_REJECTED'
        Assert-PythonReceipt $python
        $accepted = $true
    } catch { if ($null -eq $failureCode) { $failureCode = 'PRE_NODE_RECEIPT_NOT_CONFIRMED' } }
    $outFile = Join-Path $destination 'PRE_NODE_STDOUT.raw'; $errFile = Join-Path $destination 'PRE_NODE_STDERR.raw'
    [IO.File]::WriteAllBytes($outFile, $out); [IO.File]::WriteAllBytes($errFile, $err)
    $report = [ordered]@{
        protocol = 'causetrail-windows-pre-node-no-tty-sudo-preflight-v1'; scope = 'TEST_ONLY'
        physicalTransport = 'WSL_REAL_PRE_NODE_PYTHON'; windowsSID = $expectedSid
        packagePinsSha256 = $ExpectedPackagePinsSha256; pythonScriptSha256 = $pythonSha
        status = $(if ($accepted) { 'PASS_PYTHON_BOOTSTRAP_PREREQUISITES' } else { 'STOP_PRE_NODE_PREFLIGHT' })
        WSLExecutable = $start.FileName; argv = $argv; WSLExitCode = $exitCode; WSLTimedOut = $timedOut
        WSLstdoutBytes = $out.Length; WSLstdoutSha256 = (Get-Digest $out)
        WSLstderrBytes = $err.Length; WSLstderrSha256 = (Get-Digest $err)
        stdoutCaptureComplete = $stdoutComplete; stderrCaptureComplete = $stderrComplete; transportError = $transportError
        stdoutFile = 'PRE_NODE_STDOUT.raw'; stderrFile = 'PRE_NODE_STDERR.raw'; outputTruncated = $truncated
        pythonReceipt = (Get-SafePythonReceipt $python); errorCode = $failureCode
        containersCreated = 0; nodeRuntimeUsed = $false; workerVerified = $false; laterStepsExecuted = 0
        formalAcceptance = 'NOT_VERIFIED'; liveEnabled = $false
    }
    $reportFile = Join-Path $destination 'PRE_NODE_PREFLIGHT.json'
    $utf8 = New-Object Text.UTF8Encoding($false)
    [IO.File]::WriteAllText($reportFile, ($report | ConvertTo-Json -Depth 12) + "`n", $utf8)
    Write-Output $report.status
    if (-not $accepted) {
        $safe = $report.pythonReceipt
        if ($null -ne $safe -and $null -ne $safe.firstUnderlyingError) { Write-Output $safe.firstUnderlyingError }
        Write-Output ('exit={0}; evidence={1}; stderrBytes={2}; stderrSHA256={3}' -f $exitCode, $reportFile, $err.Length, $report.WSLstderrSha256)
        exit 1
    }
    Write-Output $reportFile
} catch {
    # Never echo arbitrary exception messages or transport output.
    $code = $_.Exception.Message
    if ($code -cnotmatch '^[A-Z0-9_]{1,100}$') { $code = 'PACKAGE_IDENTITY_OR_RECEIPT_REJECTED' }
    [Console]::Error.WriteLine('STOP_PRE_NODE_PREFLIGHT:' + $code)
    if ($null -ne $gateReport -and $null -ne $gateReport.PSObject.Properties['pythonReceipt']) {
        $safe = $gateReport.pythonReceipt
        if ($null -ne $safe -and $null -ne $safe.PSObject.Properties['firstUnderlyingError'] -and
            $safeErrors -ccontains $safe.firstUnderlyingError) { [Console]::Error.WriteLine($safe.firstUnderlyingError) }
        [Console]::Error.WriteLine('evidence=' + $receiptPath)
    }
    exit 1
}
