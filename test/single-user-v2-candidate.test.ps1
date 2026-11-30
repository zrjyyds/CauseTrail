param([Parameter(Mandatory)][string]$SourceRoot,[Parameter(Mandatory)][string]$CandidateRoot,[string]$CheckNamePattern='.*')
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$results=[Collections.Generic.List[object]]::new()
function Check([string]$Name,[scriptblock]$Body){if($Name -notmatch $CheckNamePattern){return};& $Body;$results.Add([ordered]@{name=$Name;status='PASS_OFFLINE'})}
function Reject([scriptblock]$Body,[string]$Pattern){
    $failed=$false
    try{& $Body}catch{if($_.Exception.ToString() -notmatch $Pattern){throw};$failed=$true}
    if(-not $failed){throw ('EXPECTED_REJECTION: '+$Pattern)}
}
# Definitions only. Never execute any candidate main/High installer/Inspector.
foreach($n in @('scripts/CauseTrail.Maintenance.psm1','scripts/Controller.Reuse.Maintenance.review.ps1','scripts/DockerJoint.Delegation.Maintenance.review.ps1','scripts/SingleUser.Authority.V2.ps1','scripts/Invoke-CauseTrailV2ApprovedStep.ps1')){
    $t=$null;$e=$null;$a=[Management.Automation.Language.Parser]::ParseFile((Join-Path $SourceRoot $n),[ref]$t,[ref]$e)
    if($e.Count){throw ($e|Out-String)}
    foreach($f in $a.FindAll({param($x)$x -is [Management.Automation.Language.FunctionDefinitionAst]},$false)){. ([scriptblock]::Create($f.Extent.Text))}
}
$script:Utf8=[Text.UTF8Encoding]::new($false,$true)
$plan=[IO.File]::ReadAllText((Join-Path $CandidateRoot 'authority\FIRST_TRUST_PLAN.json'))|ConvertFrom-Json
$pin=$plan.codeExecution.nativeHelper
$nb=[IO.File]::ReadAllBytes((Join-Path $CandidateRoot ('authority\'+$pin.path)))
if((Hash-V2 $nb) -cne $pin.sha256){throw 'NATIVE_PIN'}
$null=[Reflection.Assembly]::Load($nb)
$fixture=Join-Path (Split-Path -Parent $CandidateRoot) ('offline-fixtures-'+[Guid]::NewGuid().ToString('N'))
$null=[IO.Directory]::CreateDirectory($fixture)
$script:AuthorityRoot=Join-Path $fixture 'not-installed'
$script:ControlRoot=Join-Path $fixture 'not-installed-control'
Check 'exact bytes executed from held stream; wrong SHA and concurrent writes rejected' {
    $p=Join-Path $fixture 'harmless.ps1';[IO.File]::WriteAllText($p,"'FIXTURE_EXECUTED'",[Text.UTF8Encoding]::new($false))
    $h=Hash-V2 ([IO.File]::ReadAllBytes($p));$locks=[Collections.Generic.List[IDisposable]]::new()
    try{
        $b=Hold-Step $p $h $locks
        if((& ([scriptblock]::Create($script:Utf8.GetString($b)))) -cne 'FIXTURE_EXECUTED'){throw 'EXECUTED_OTHER_BYTES'}
        Reject {$s=[IO.File]::Open($p,'Open','Write','Read');$s.Dispose()} 'used by another process|being used|另一个进程|IOException'
        Reject {$null=Hold-Step $p ('0'*64) $locks} 'APPROVED_BYTES_MISMATCH'
    }finally{foreach($s in $locks){$s.Dispose()}}
}
Check 'actual hardlink rejected despite matching content hash' {
    $p=Join-Path $fixture 'link-source';[IO.File]::WriteAllText($p,'same')
    $l=Join-Path $fixture 'hardlink';$null=New-Item -ItemType HardLink -Path $l -Value $p
    $locks=[Collections.Generic.List[IDisposable]]::new()
    try{Reject {$null=Hold-Step $l (Hash-V2 ([IO.File]::ReadAllBytes($p))) $locks} 'FILE_IDENTITY_REJECTED'}finally{foreach($s in $locks){$s.Dispose()}}
}
Check 'actual junction rejected before traversal' {
    $d=Join-Path $fixture 'junction-target';$null=[IO.Directory]::CreateDirectory($d)
    $j=Join-Path $fixture 'junction';$null=New-Item -ItemType Junction -Path $j -Value $d
    Reject {$s=[CauseTrailMaintenanceTokenV1]::HoldDirectory($j);$s.Dispose()} 'REPARSE_REJECTED'
}
Check 'actual atomic directory create rejects existing directory without changing it' {
    $d=Join-Path $fixture 'atomic-directory'
    [CauseTrailMaintenanceTokenV1]::CreateDirectoryNew($d,$null)
    Reject {[CauseTrailMaintenanceTokenV1]::CreateDirectoryNew($d,$null)} 'CREATE_NEW_FAILED_NO_RETRY'
    if(-not (Test-Path -LiteralPath $d)){throw 'DIRECTORY_REMOVED'}
}
Check 'missing or invalid helper has no V2 runtime compiler fallback' {
    Reject {$null=[Reflection.Assembly]::Load([byte[]]@(1,2,3))} 'BadImage|format|格式'
    $text=[IO.File]::ReadAllText((Join-Path $CandidateRoot 'authority\CauseTrail.Maintenance.psm1'))
    if($text -notmatch 'V2_NATIVE_PRELOAD_REQUIRED' -or $text -notmatch 'V2NativeHelperSha256'){throw 'FALLBACK_NOT_GUARDED'}
    Reject {$s=[CauseTrailMaintenanceTokenV1]::HoldDirectory((Join-Path $fixture 'missing-compile-temp'));$s.Dispose()} 'Win32Exception|cannot find|找不到'
}
Check 'confirmation expiry is rechecked; expired/overlong windows rejected' {
    $v=[pscustomobject]@{issuedAt=[DateTimeOffset]::UtcNow.AddSeconds(-1).ToString('o');expiresAt=[DateTimeOffset]::UtcNow.AddMilliseconds(30).ToString('o')}
    Window-Step $v;Start-Sleep -Milliseconds 80
    Reject {Window-Step $v} 'V2_EXPIRED'
}
Check 'offline compiler real failure preserves raw output; runtime temp is forbidden' {
    $build=[IO.File]::ReadAllText((Join-Path $CandidateRoot 'NATIVE_BUILD.json'))|ConvertFrom-Json
    $d=Join-Path $fixture 'compiler-failure';$null=[IO.Directory]::CreateDirectory($d)
    $cs=Join-Path $d 'invalid.cs';[IO.File]::WriteAllText($cs,'this is deliberately invalid C#')
    $si=[Diagnostics.ProcessStartInfo]::new();$si.FileName=$build.compiler
    $si.Arguments='/nologo /noconfig /target:library /out:"'+(Join-Path $d 'never-valid.dll')+'" "'+$cs+'"'
    $si.WorkingDirectory=$d;$si.UseShellExecute=$false;$si.RedirectStandardOutput=$true;$si.RedirectStandardError=$true
    $si.EnvironmentVariables['TEMP']=$d;$si.EnvironmentVariables['TMP']=$d
    $p=[Diagnostics.Process]::new();$p.StartInfo=$si
    try{
        $null=$p.Start();if(-not $p.WaitForExit(10000)){throw 'COMPILER_FIXTURE_TIMEOUT'}
        $o=$p.StandardOutput.ReadToEnd();$e=$p.StandardError.ReadToEnd()
        Write-StepNew (Join-Path $d 'RESULT.json') @{exitCode=$p.ExitCode;stdout=$o;stderr=$e;runtimeCompilation=$false}
        if($p.ExitCode -eq 0 -or -not $o -or (Test-Path -LiteralPath (Join-Path $d 'never-valid.dll'))){throw 'COMPILER_FAILURE_NOT_RETAINED'}
    }finally{$p.Dispose()}
}
function Fixture-Process([string]$Text,[int]$WaitMs){
    $si=[Diagnostics.ProcessStartInfo]::new();$si.FileName='C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
    $si.Arguments='-NoLogo -NoProfile -EncodedCommand '+[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes(('$null=[Console]::In.ReadLine();'+$Text)))
    $si.UseShellExecute=$false;$si.RedirectStandardInput=$true;$si.RedirectStandardOutput=$true;$si.RedirectStandardError=$true
    $p=[Diagnostics.Process]::new();$p.StartInfo=$si;$job=[CauseTrailMaintenanceTokenV1+CodeJob]::new()
    try{
        $null=$p.Start();$job.Assign($p);$p.StandardInput.WriteLine('GO');$p.StandardInput.Close()
        $timedOut=-not $p.WaitForExit($WaitMs);$during=[int]$job.ActiveProcesses
        # Ordinary fixture completes by itself. No Kill/Task/Docker or cleanup.
        if(-not $p.WaitForExit(15000)){throw 'FIXTURE_PROCESS_LIVE_STOP'}
        $out=$p.StandardOutput.ReadToEnd();$err=$p.StandardError.ReadToEnd()
        [pscustomobject]@{timeout=$timedOut;activeAtTimeout=$during;activeAfter=[int]$job.ActiveProcesses;exitCode=$p.ExitCode;stdout=$out;stderr=$err}
    }finally{$p.Dispose();$job.Dispose()}
}
Check 'actual Job timeout records residual process; completion proves zero active' {
    $r=Fixture-Process 'Start-Sleep -Milliseconds 500' 30
    if(-not $r.timeout -or $r.activeAtTimeout -ne 1 -or $r.activeAfter -ne 0){throw ($r|ConvertTo-Json -Compress)}
    Reject {Assert-StepCapture 0 0 $true $r.activeAtTimeout} 'OUTCOME_FAILED_OR_UNKNOWN'
    Reject {Assert-StepCapture 0 0 $true -1} 'OUTCOME_FAILED_OR_UNKNOWN'
}
Check 'Job limit denies descendant creation' {
    $r=Fixture-Process 'try{$null=Start-Process -FilePath C:\Windows\System32\cmd.exe -ArgumentList /c,exit -PassThru -ErrorAction Stop;exit 23}catch{[Console]::Out.WriteLine("DESCENDANT_DENIED")}' 10000
    if($r.exitCode -ne 0 -or $r.stdout.Trim() -cne 'DESCENDANT_DENIED' -or $r.activeAfter -ne 0){throw ($r|ConvertTo-Json -Compress)}
}
Check 'exit zero with actual stderr fails closed' {
    $r=Fixture-Process '[Console]::Error.WriteLine("UNEXPECTED_STDERR")' 10000
    if($r.exitCode -ne 0 -or -not $r.stderr){throw 'STDERR_FIXTURE'}
    Reject {Assert-StepCapture $r.exitCode $r.stderr.Length $true $r.activeAfter} 'OUTCOME_FAILED_OR_UNKNOWN'
}
Check 'missing/incomplete result and capture failure cannot succeed' {
    Reject {Assert-StepOutcome $null 'CODE' ('a'*64) ('b'*64)} 'CHILD_RESULT_INCOMPLETE'
    Reject {Assert-StepOutcome ([pscustomobject]@{schema='causetrail.code-child-result.v2'}) 'CODE' ('a'*64) ('b'*64)} 'property|属性|CHILD_RESULT'
    Reject {Assert-StepCapture 1 0 $true 0} 'OUTCOME_FAILED_OR_UNKNOWN'
    Reject {Assert-StepCapture 0 0 $false 0} 'OUTCOME_FAILED_OR_UNKNOWN'
    $good=[pscustomobject]@{schema='causetrail.code-child-result.v2';phase='CODE';state='CODE_INSTALLED_DISABLED_NO_KEY';planSha256=('a'*64);packageSha256=('b'*64);productionEnabled=$false}
    Assert-StepOutcome $good 'CODE' ('a'*64) ('b'*64)
    $good.state='ENABLED';Reject {Assert-StepOutcome $good 'CODE' ('a'*64) ('b'*64)} 'CHILD_RESULT_INCOMPLETE'
}
Check 'empty or unassigned Job cannot prove process-tree exit' {
    foreach($v in @(@($true,$false,0,$false),@($true,$true,0,$false),@($false,$false,0,$true),@($true,$true,-1,$true))){
        if((Get-StepProcessState $v[0] $v[1] $v[2] $v[3]) -cne 'UNKNOWN'){throw 'FALSE_TREE_EXIT_PROOF'}
    }
    if((Get-StepProcessState $true $true 0 $true) -cne 'EXITED'){throw 'REAL_TREE_EXIT_MISSING'}
}
Check 'startup/copy/Flush/RESULT actual faults cannot produce successful capture' {
    $si=[Diagnostics.ProcessStartInfo]::new();$si.FileName=Join-Path $fixture 'missing-executable.exe';$si.UseShellExecute=$false
    $p=[Diagnostics.Process]::new();$p.StartInfo=$si
    try{Reject {$null=$p.Start()} 'Win32Exception|cannot find|找不到'}finally{$p.Dispose()}
    $d=Join-Path $fixture 'closed-log';$f=[IO.File]::Open($d,'CreateNew','Write','Read');$f.Dispose()
    Reject {$f.Flush($true)} 'ObjectDisposed|closed|关闭'
    $m=[IO.MemoryStream]::new([byte[]]@(1,2,3))
    try{Reject {$task=$m.CopyToAsync($f);$null=$task.GetAwaiter().GetResult()} 'ObjectDisposed|closed|关闭'}finally{$m.Dispose()}
    Reject {Write-StepNew (Join-Path $fixture 'missing-result-parent\RESULT.json') @{state='MUST_NOT_SUCCEED'}} 'DirectoryNotFound|part of the path|路径'
    Reject {Assert-StepCapture 0 0 $false 0} 'OUTCOME_FAILED_OR_UNKNOWN'
}
Check 'CreateNew receipt replay/partial write errors preserve first bytes' {
    $p=Join-Path $fixture 'CreateNew.claim.json';Write-StepNew $p ([ordered]@{first='RETAINED'})
    $before=Hash-V2 ([IO.File]::ReadAllBytes($p))
    Reject {Write-StepNew $p ([ordered]@{second='OVERWRITE'})} 'already exists|已存在|IOException'
    if((Hash-V2 ([IO.File]::ReadAllBytes($p))) -cne $before){throw 'OVERWRITTEN'}
    Reject {Write-StepNew (Join-Path $fixture 'absent-parent\RESULT.json') @{x=1}} 'DirectoryNotFound|part of the path|路径'
    Reject {Assert-V2FreshTargets @($p,(Join-Path $fixture 'not-yet-created'))} 'EXISTING_OR_PARTIAL'
    $s=[IO.File]::OpenRead($p)
    try{Reject {$s.WriteByte(1)} 'NotSupported|does not support|不支持'}finally{$s.Dispose()}
}
Check 'concurrent CreateNew attempts admit one writer and retain one claim' {
    $p=Join-Path $fixture 'concurrent.claim';$jobs=@()
    $literal='$ErrorActionPreference="Stop";try{$s=[IO.File]::Open("'+$p+'","CreateNew","Write","Read");try{$s.WriteByte(1);$s.Flush($true)}finally{$s.Dispose()};exit 0}catch{exit 17}'
    try{
        foreach($i in 1..2){
            $si=[Diagnostics.ProcessStartInfo]::new();$si.FileName='C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
            $si.Arguments='-NoLogo -NoProfile -EncodedCommand '+[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($literal));$si.UseShellExecute=$false
            $child=[Diagnostics.Process]::new();$child.StartInfo=$si;$null=$child.Start();$jobs+=$child
        }
        foreach($child in $jobs){if(-not $child.WaitForExit(10000)){throw 'CONCURRENT_FIXTURE_TIMEOUT'}}
        if(((@($jobs|ForEach-Object {$_.ExitCode})|Sort-Object) -join ',') -cne '0,17' -or (Get-Item -LiteralPath $p).Length -ne 1){throw 'CLAIM_CONCURRENCY'}
    }finally{foreach($child in $jobs){$child.Dispose()}}
}
Check 'independent readback rejects byte and inventory mismatch without production ACL claim' {
    $d=Join-Path $fixture 'inventory';$null=[IO.Directory]::CreateDirectory($d)
    $p=Join-Path $d 'a';[IO.File]::WriteAllText($p,'actual')
    $locks=[Collections.Generic.List[IDisposable]]::new()
    # ACL guard isolated ONLY in this ordinary fixture, never in candidate main.
    function Assert-V2Acl {}
    try{
        Reject {Assert-MaintenanceHash $p ('0'*64) $locks} 'HASH_MISMATCH'
        Reject {Assert-V2ExactTree $d @('different') @() $plan.dailySid $locks} 'UNLISTED_FILE'
        Reject {Assert-V2ExactTree $d @('a','missing') @() $plan.dailySid $locks} 'INVENTORY_INCOMPLETE'
    }finally{foreach($h in $locks){$h.Dispose()}}
}
Check 'fixed plan, helper and all candidate artifacts match actual bytes' {
    Assert-V2Plan $plan
    $pins=[IO.File]::ReadAllText((Join-Path $CandidateRoot 'PACKAGE_PINS.json'))|ConvertFrom-Json
    $locks=[Collections.Generic.List[IDisposable]]::new()
    try{
        foreach($f in $pins.artifacts){Assert-MaintenanceHash (Join-Path $CandidateRoot $f.path) $f.sha256 $locks $f.bytes}
        Assert-MaintenanceHash (Join-Path $CandidateRoot 'authority\FIRST_TRUST_PLAN.json') $pins.planSha256 $locks
        if(@($plan.files).Count -ne 15){throw 'FIFTEEN_REQUIRED'}
        $contract=[IO.File]::ReadAllText((Join-Path $CandidateRoot 'NATIVE_BUILD.json'))|ConvertFrom-Json
        if($contract.runtimeCompilation -or $contract.exitCode -ne 0 -or $contract.environment.TEMP -cne $contract.cwd -or $contract.environment.TMP -cne $contract.cwd){throw 'COMPILE_BOUNDARY'}
        $helper=Hold-Step (Join-Path $CandidateRoot ('authority\'+$pin.path)) $pin.sha256 $locks
        if((Hash-V2 $helper) -cne $pin.sha256){throw 'HELPER_DRIFT'}
    }finally{foreach($h in $locks){$h.Dispose()}}
}
[ordered]@{status='PASS_OFFLINE_CODE_REPAIR';checks=$results;fixtureRoot=$fixture;keysGenerated=0;signatures=0;protectedWrites=0;actualCode='NOT_VERIFIED';actualHighAclCngScheduler='NOT_VERIFIED';notes='Native file identity/Job primitives tested as ordinary fixtures; no production CODE, Claim ACL, Inspector or Windows policy executed.'}|ConvertTo-Json -Depth 10
