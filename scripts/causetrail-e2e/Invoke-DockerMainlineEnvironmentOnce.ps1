#requires -Version 5.1
[CmdletBinding()]
param([Parameter(Mandatory)][ValidateSet('EXECUTE','VERIFY')][string]$Mode,
      [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$ExpectedPackageSha256,
      [Parameter(Mandatory)][byte[]]$ApprovedEntryBytes,
      [string]$ExternalApprovalReference,
      [string]$IndependentObserverReference)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$env:PSModulePath='C:\Windows\System32\WindowsPowerShell\v1.0\Modules'
$root='D:\MiniCode\minicode-reproduction\outputs\causetrail-docker-mainline-resume-20261113'
$output=Join-Path $root 'environment-once-01'
$wsl='C:\Windows\System32\wsl.exe'
$sid='S-1-5-21-4275230604-61085315-700931950-1001'
$endpoint='unix:///var/run/docker.sock'
$image='sha256:e7add2a490bb17d97b485b8641bd88455fff7839ade0f5eba493c3508124d413'
$executingText=$MyInvocation.MyCommand.ScriptBlock.ToString()
function Import-FixedFunctions([string]$Path,[string]$Expected,[string[]]$Names){
    $raw=[IO.File]::ReadAllBytes($Path);$h=[Security.Cryptography.SHA256]::Create()
    try{$actual=([BitConverter]::ToString($h.ComputeHash($raw))).Replace('-','').ToLowerInvariant()}finally{$h.Dispose()}
    if($actual -cne $Expected){throw 'STOP_HELPER_SHA'}
    $t=$null;$e=$null;$a=[Management.Automation.Language.Parser]::ParseInput((New-Object Text.UTF8Encoding($false,$true)).GetString($raw),[ref]$t,[ref]$e)
    if($e.Count){throw 'STOP_HELPER_PARSE'}
    foreach($name in $Names){$f=@($a.FindAll({param($n)$n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $name},$true));if($f.Count -ne 1){throw 'STOP_HELPER_FUNCTION'};$f[0].Extent.Text}
}
$inventorySource='D:\MiniCode\minicode-reproduction\source\scripts\causetrail-e2e\Invoke-DockerInventorySession.ps1'
$groupSource='D:\MiniCode\minicode-reproduction\outputs\causetrail-docker-wsl-resume-20261113\FAILED_INSTANCE_ENTRY.ps1'
$gateSource='D:\MiniCode\minicode-reproduction\outputs\causetrail-docker-wsl-resume-20261113\FIXED_RESUME_GATES.ps1'
foreach($f in (Import-FixedFunctions $inventorySource '0ef1f28eb46436e26fd0ee67ce3a032f2fff529c562bccec8a6e98956b51cef3' @('Need','Hash','Plain','Bytes','Json','Save','Save-Json','Capture','Assert-Capture','Assert-Warm','Assert-Inventory'))){. ([scriptblock]::Create($f))}
foreach($f in (Import-FixedFunctions $groupSource 'e23969df10957ad7fc49b4b9117df21786070f0a7fbdf5847a3b9bd7f41ee01a' @('Assert-EntryBytes','Read-OperatorToken','Assert-OperatorToken','New-LinuxBootstrap','New-GroupArguments','Assert-State','Assert-GroupResult'))){. ([scriptblock]::Create($f))}
foreach($f in (Import-FixedFunctions $gateSource '5ba7f8573bcde17145720d0752a7e460e41b51c216c286f848e40744fb7a24a6' @('Read-LiveHolderBytes','Assert-FailedPreLinuxEvidence'))){. ([scriptblock]::Create($f))}

function Reserve-Attempt($Start){
    $null=Plain $root;Need (-not (Test-Path -LiteralPath $output)) 'STOP_INSTANCE_EXISTS_NO_RETRY'
    $null=[IO.Directory]::CreateDirectory($output);$null=Plain $output
    Save-Json 'ATTEMPT_STARTED.json' $Start
}
function Assert-HolderCurrent {
    Need ($holder.started -and -not $holder.process.HasExited) 'STOP_WARM_HOLDER_NOT_LIVE'
    Need (([DateTimeOffset]::UtcNow-$holder.startedUtc).TotalSeconds -lt 210) 'STOP_WARM_HOLDER_WINDOW'
    $a=Read-LiveHolderBytes (Join-Path $output 'holder.stdout.raw');$b=Read-LiveHolderBytes (Join-Path $output 'holder.stderr.raw')
    Need ($b.Length -eq 0) 'STOP_HOLDER_STDERR_PRESERVED'
    Need ([Text.Encoding]::UTF8.GetString($a) -ceq "WSL_ZRJ_SESSION_READY_UID1000`n") 'STOP_HOLDER_READINESS'
}
function Start-WarmHolder {
    $holder.stdout=[IO.FileStream]::new((Join-Path $output 'holder.stdout.raw'),[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::ReadWrite,1,[IO.FileOptions]::Asynchronous)
    $holder.stderr=[IO.FileStream]::new((Join-Path $output 'holder.stderr.raw'),[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::ReadWrite,1,[IO.FileOptions]::Asynchronous)
    $p=New-Object Diagnostics.Process;$holder.process=$p
    $p.StartInfo.FileName=$wsl;$p.StartInfo.Arguments=$pins.holderArguments
    $p.StartInfo.UseShellExecute=$false;$p.StartInfo.CreateNoWindow=$true
    $p.StartInfo.RedirectStandardInput=$true;$p.StartInfo.RedirectStandardOutput=$true;$p.StartInfo.RedirectStandardError=$true
    $p.StartInfo.EnvironmentVariables.Clear();$p.StartInfo.EnvironmentVariables['SystemRoot']='C:\Windows';$p.StartInfo.EnvironmentVariables['WINDIR']='C:\Windows';$p.StartInfo.EnvironmentVariables['WSLENV']=''
    Need ($p.Start()) 'STOP_HOLDER_PROCESS';$holder.started=$true;$holder.startedUtc=[DateTimeOffset]::UtcNow
    $holder.tasks=[Threading.Tasks.Task[]]@($p.StandardOutput.BaseStream.CopyToAsync($holder.stdout),$p.StandardError.BaseStream.CopyToAsync($holder.stderr))
    # Keep stdin open: EOF ends this fixed user process normally; alarm bounds orphan lifetime.
    Save-Json 'HOLDER_PROCESS.json' @{pid=$p.Id;processStartUtc=$p.StartTime.ToUniversalTime().ToString('o');arguments=$pins.holderArguments;packageSha256=$ExpectedPackageSha256;nonce=$start.nonce}
    $ready=$false
    while(-not $p.HasExited -and ([DateTimeOffset]::UtcNow-$holder.startedUtc).TotalSeconds -lt 30){
        $a=Read-LiveHolderBytes (Join-Path $output 'holder.stdout.raw');$b=Read-LiveHolderBytes (Join-Path $output 'holder.stderr.raw')
        Need ($b.Length -eq 0) 'STOP_HOLDER_STDERR_PRESERVED'
        if([Text.Encoding]::UTF8.GetString($a) -ceq "WSL_ZRJ_SESSION_READY_UID1000`n"){$ready=$true;break}
        Start-Sleep -Milliseconds 100
    }
    Need $ready 'STOP_HOLDER_NOT_READY_NO_RETRY';Assert-HolderCurrent
    Save-Json 'HOLDER_READY.json' @{status='WARM_SESSION_READY_NOT_DOCKER_AUTHORITY';nonce=$start.nonce;packageSha256=$ExpectedPackageSha256;pid=$p.Id;stdoutSha256=Hash $a;stderrBytes=0}
}
function Stop-WarmHolder {
    $r=[ordered]@{started=$holder.started;exitCode=$null;captureComplete=$false;normalEofExit=$false;clientKillAttempted=$false;firstError=$null;linuxCleanup='NOT_VERIFIED'}
    try{
        if($holder.started){
            $holder.process.StandardInput.Close()
            if(-not $holder.process.WaitForExit(5000)){$r.clientKillAttempted=$true;$holder.process.Kill();$null=$holder.process.WaitForExit(3000);throw 'STOP_HOLDER_EXIT_UNKNOWN_NO_RETRY'}
            $r.exitCode=$holder.process.ExitCode;$r.captureComplete=[Threading.Tasks.Task]::WaitAll($holder.tasks,3000)
            Need ($r.captureComplete -and $r.exitCode -eq 0) 'STOP_HOLDER_EXIT_OR_CAPTURE'
            $r.normalEofExit=$true;$r.linuxCleanup='FIXED_PYTHON_EOF_EXIT_REPORTED_BY_WSL'
        }
    }catch{$r.firstError=$_.Exception.Message}
    finally{
        if($holder.stdout){$holder.stdout.Dispose()};if($holder.stderr){$holder.stderr.Dispose()}
        if($holder.process){$holder.process.Dispose()}
        foreach($stream in @('stdout','stderr')){if(Test-Path -LiteralPath (Join-Path $output ('holder.'+$stream+'.raw'))){$raw=Bytes (Join-Path $output ('holder.'+$stream+'.raw'));$r[$stream+'Bytes']=$raw.Length;$r[$stream+'Sha256']=Hash $raw}}
        Save-Json 'HOLDER_EXIT.json' $r
    }
    Need ($r.started -and $r.normalEofExit -and $r.captureComplete -and $r.stderrBytes -eq 0 -and $null -eq $r.firstError) 'STOP_HOLDER_CLEANUP_NOT_VERIFIED'
}
function Assert-GroupPair($Apply,$Readback){
    $expected=@($Apply.before.persistentGroups)+@(986)|Sort-Object -Unique
    Need (($expected -join ',') -ceq (($Readback.before.persistentGroups|Sort-Object -Unique) -join ',')) 'STOP_OTHER_GROUPS_CHANGED'
    Need ($Readback.before.actor.pid -ne $Apply.before.actor.pid) 'STOP_DISTINCT_PROCESS_REQUIRED'
    foreach($field in @('path','realpath','uid','gid','mode','socket','symlink')){Need ($Apply.before.socket.$field -ceq $Readback.before.socket.$field) 'STOP_SOCKET_CHANGED'}
}
function Invoke-EnvironmentStages {
    $warm=Capture 'warm' '--list --running --quiet';Assert-Capture $warm
    Assert-Warm (Bytes (Join-Path $output 'warm.stdout.raw'))
    Start-WarmHolder
    foreach($step in @('APPLY','READBACK')){
        Assert-HolderCurrent
        $args=New-GroupArguments $groupBytes $pins.linux.sha256 $step $start.nonce
        $phase=Capture $step.ToLowerInvariant() $args;Assert-Capture $phase;Assert-HolderCurrent
        $value=Json (Bytes (Join-Path $output ($step.ToLowerInvariant()+'.stdout.raw')))
        Assert-GroupResult $value $step $start.nonce
    }
    $apply=Json (Bytes (Join-Path $output 'apply.stdout.raw'));$readback=Json (Bytes (Join-Path $output 'readback.stdout.raw'))
    Assert-GroupPair $apply $readback
    Assert-HolderCurrent
    $args='--distribution Ubuntu --user zrj --exec /usr/bin/env -i PATH=/usr/bin:/bin LANG=C.UTF-8 HOME=/tmp /usr/bin/python3 -I -B /mnt/d/MiniCode/minicode-reproduction/source/scripts/causetrail-e2e/docker-inventory-session.py --expected-self-sha256 '+$pins.sessionLauncher.sha256+' --nonce '+$start.nonce
    $phase=Capture 'inventory' $args;Assert-Capture $phase;Assert-HolderCurrent
    Assert-Inventory (Json (Bytes (Join-Path $output 'inventory.stdout.raw'))) $start.nonce
}
function Verify-Phase([string]$Name,[string]$Arguments){
    $v=Json (Bytes (Join-Path $output ($Name+'.json')));Need ($v.name -ceq $Name -and $v.arguments -ceq $Arguments) 'STOP_PHASE_ARGV'
    foreach($stream in @('stdout','stderr')){$raw=Bytes (Join-Path $output ($Name+'.'+$stream+'.raw'));Need ($raw.Length -eq $v.($stream+'Bytes') -and (Hash $raw) -ceq $v.($stream+'Sha256')) 'STOP_RAW_BINDING'}
    Assert-Capture $v
}
function Verify-EnvironmentResult {
    $r=Json (Bytes (Join-Path $output 'RESULT.json'))
    Need ($r.state -ceq 'PASS_ENVIRONMENT_INVENTORY_NOT_VALIDATOR_AUTHORITY' -and $r.nonce -ceq $start.nonce -and $r.packageSha256 -ceq $ExpectedPackageSha256 -and $r.formalAcceptance -ceq 'NOT_VERIFIED' -and $null -eq $r.firstError -and $null -eq $r.cleanupError) 'STOP_NOT_COMPLETE_NO_RETRY'
    Verify-Phase 'warm' '--list --running --quiet';Assert-Warm (Bytes (Join-Path $output 'warm.stdout.raw'))
    foreach($step in @('APPLY','READBACK')){
        Verify-Phase $step.ToLowerInvariant() (New-GroupArguments $groupBytes $pins.linux.sha256 $step $start.nonce)
        Assert-GroupResult (Json (Bytes (Join-Path $output ($step.ToLowerInvariant()+'.stdout.raw')))) $step $start.nonce
    }
    Assert-GroupPair (Json (Bytes (Join-Path $output 'apply.stdout.raw'))) (Json (Bytes (Join-Path $output 'readback.stdout.raw')))
    $args='--distribution Ubuntu --user zrj --exec /usr/bin/env -i PATH=/usr/bin:/bin LANG=C.UTF-8 HOME=/tmp /usr/bin/python3 -I -B /mnt/d/MiniCode/minicode-reproduction/source/scripts/causetrail-e2e/docker-inventory-session.py --expected-self-sha256 '+$pins.sessionLauncher.sha256+' --nonce '+$start.nonce
    Verify-Phase 'inventory' $args;Assert-Inventory (Json (Bytes (Join-Path $output 'inventory.stdout.raw'))) $start.nonce
    $hp=Json (Bytes (Join-Path $output 'HOLDER_PROCESS.json'));$hr=Json (Bytes (Join-Path $output 'HOLDER_READY.json'));$he=Json (Bytes (Join-Path $output 'HOLDER_EXIT.json'))
    Need ($hp.arguments -ceq $pins.holderArguments -and $hp.nonce -ceq $start.nonce -and $hr.nonce -ceq $start.nonce -and $hp.packageSha256 -ceq $ExpectedPackageSha256 -and $hr.packageSha256 -ceq $ExpectedPackageSha256 -and $hp.pid -eq $hr.pid -and $hr.status -ceq 'WARM_SESSION_READY_NOT_DOCKER_AUTHORITY') 'STOP_HOLDER_BINDING'
    foreach($stream in @('stdout','stderr')){$raw=Bytes (Join-Path $output ('holder.'+$stream+'.raw'));Need ($raw.Length -eq $he.($stream+'Bytes') -and (Hash $raw) -ceq $he.($stream+'Sha256')) 'STOP_HOLDER_RAW'}
    Need ($he.started -and $he.exitCode -eq 0 -and $he.normalEofExit -and $he.captureComplete -and -not $he.clientKillAttempted -and $he.stderrBytes -eq 0 -and $null -eq $he.firstError -and [Text.Encoding]::UTF8.GetString((Bytes (Join-Path $output 'holder.stdout.raw'))) -ceq "WSL_ZRJ_SESSION_READY_UID1000`n") 'STOP_HOLDER_EXIT'
    Assert-OperatorToken $start.windowsToken
}
try{
    Need ($PSVersionTable.PSVersion.Major -eq 5 -and $PSVersionTable.PSVersion.Minor -eq 1 -and [Environment]::Is64BitProcess) 'STOP_WINPS51_X64'
    $raw=Bytes (Join-Path $root 'PACKAGE_PINS.json');Need ((Hash $raw) -ceq $ExpectedPackageSha256) 'STOP_PACKAGE_SHA';$pins=Json $raw
    Assert-EntryBytes $ApprovedEntryBytes $pins.entry.sha256 $executingText
    Need ($pins.instance -ceq 'mainline-environment-once-01' -and $pins.entry.path -ceq (Join-Path $root 'ENVIRONMENT_ONCE.ps1') -and $pins.outputPath -ceq $output -and $pins.deploymentId -ceq 'c9800698-09dc-42eb-9463-21867b823b79') 'STOP_FIXED_SCOPE'
    foreach($pin in @($pins.reuse,$pins.groupEntry,$pins.gates,$pins.wsl,$pins.linux,$pins.sessionLauncher,$pins.probe,$pins.proposal)+@($pins.predecessor)) {Need ((Hash (Bytes $pin.path)) -ceq $pin.sha256) 'STOP_PIN_CHANGED'}
    $groupBytes=Bytes $pins.linux.path
    if($Mode -ceq 'EXECUTE'){
        $token=Read-OperatorToken;Assert-OperatorToken $token
        Need ($ExternalApprovalReference -cmatch '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$' -and $IndependentObserverReference -cmatch '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$') 'STOP_EXTERNAL_APPROVAL_AND_OBSERVER_REQUIRED'
        foreach($layout in $pins.predecessorLayouts){$actual=@(Get-ChildItem -LiteralPath $layout.path -Force | Sort-Object Name | ForEach-Object {$_.Name});Need (($actual -join '|') -ceq ($layout.names -join '|')) 'STOP_PREDECESSOR_LAYOUT_CHANGED'}
        foreach($path in $pins.mustRemainAbsent){Need (-not (Test-Path -LiteralPath $path)) 'STOP_OLD_OR_PARALLEL_INSTANCE_UNKNOWN'}
        Assert-FailedPreLinuxEvidence 'D:\MiniCode\minicode-reproduction\outputs\causetrail-docker-wsl-resume-20261113\FAILED_INSTANCE_EVIDENCE.json'
        $start=[pscustomobject]@{instance=$pins.instance;nonce=[Guid]::NewGuid().ToString('N');packageSha256=$ExpectedPackageSha256;externalApprovalReference=$ExternalApprovalReference;independentObserverReference=$IndependentObserverReference;windowsToken=$token;startedUtc=[DateTimeOffset]::UtcNow.ToString('o')}
        Reserve-Attempt $start
        $holder=@{started=$false;startedUtc=$null;process=$null;stdout=$null;stderr=$null;tasks=$null}
        $result=[ordered]@{state='STOP';nonce=$start.nonce;packageSha256=$ExpectedPackageSha256;firstError=$null;cleanupError=$null;formalAcceptance='NOT_VERIFIED'}
        try{Invoke-EnvironmentStages;$result.state='PASS_ENVIRONMENT_INVENTORY_NOT_VALIDATOR_AUTHORITY'}
        catch{$result.firstError=$_.Exception.Message}
        finally{
            if($holder.started -or $holder.stdout -or $holder.stderr){try{Stop-WarmHolder}catch{$result.cleanupError=$_.Exception.Message;$result.state='STOP'}}
            Save-Json 'RESULT.json' $result
        }
    }
    $start=Json (Bytes (Join-Path $output 'ATTEMPT_STARTED.json'))
    Need ($start.instance -ceq $pins.instance -and $start.packageSha256 -ceq $ExpectedPackageSha256 -and $start.nonce -cmatch '^[a-f0-9]{32}$' -and $start.externalApprovalReference -cmatch '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$' -and $start.independentObserverReference -cmatch '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$') 'STOP_ATTEMPT_BINDING'
    Verify-EnvironmentResult
    Write-Output 'PASS_ENVIRONMENT_INVENTORY_NOT_VALIDATOR_AUTHORITY';exit 0
}catch{[Console]::Error.WriteLine('STOP_PRESERVE_NO_RETRY: '+$_.Exception.Message);exit 1}
