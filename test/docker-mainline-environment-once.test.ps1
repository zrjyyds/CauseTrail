#requires -Version 5.1
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$source=Join-Path $PSScriptRoot '..\scripts\causetrail-e2e\Invoke-DockerMainlineEnvironmentOnce.ps1'
function Load-Functions([string]$Path,[string[]]$Names){
    $t=$null;$e=$null;$tree=[Management.Automation.Language.Parser]::ParseFile($Path,[ref]$t,[ref]$e)
    if($e.Count){throw ($e|Out-String)}
    foreach($name in $Names){$f=@($tree.FindAll({param($n)$n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $name},$true));if($f.Count -ne 1){throw 'FUNCTION_NOT_UNIQUE'};$f[0].Extent.Text}
}
foreach($f in (Load-Functions (Join-Path $PSScriptRoot '..\scripts\causetrail-e2e\Invoke-DockerInventorySession.ps1') @('Need','Hash','Plain','Bytes','Save','Save-Json','Assert-Capture','Assert-Warm'))){. ([scriptblock]::Create($f))}
foreach($f in (Load-Functions $source @('Reserve-Attempt','Invoke-EnvironmentStages','Assert-GroupPair','Stop-WarmHolder'))){. ([scriptblock]::Create($f))}
function Reject([scriptblock]$Body,[string]$Code){$caught=$null;try{& $Body}catch{$caught=$_.Exception.Message};Need ($caught -ceq $Code) ('EXPECTED_'+$Code+'_GOT_'+$caught)}
$cases=New-Object Collections.Generic.List[string]
$script:calls=New-Object Collections.Generic.List[string]
$script:failure='';$script:holderChecks=0
$output='D:\offline-injected-no-files';$groupBytes=[byte[]]@(1);$start=@{nonce='a'*32};$pins=@{linux=@{sha256='b'*64};sessionLauncher=@{sha256='c'*64}}
function Capture([string]$Name,[string]$Arguments){
    $script:calls.Add($Name)
    return [pscustomobject]@{started=$true;captureComplete=$true;timedOut=$false;firstException=$null;stderrBytes=$(if($script:failure -ceq 'warm-stderr' -and $Name -ceq 'warm'){126}else{0});exitCode=$(if($script:failure -ceq $Name){1}else{0});childFirstError=$null}
}
function Bytes([string]$Path){if($Path.EndsWith('warm.stdout.raw')){return ,([Text.Encoding]::Unicode.GetBytes($(if($script:failure -ceq 'stopped'){''}else{"Ubuntu`r`n"})))};return ,([byte[]]@(123,125))}
function Json([byte[]]$Raw){return [pscustomobject]@{fixture=$true}}
function New-GroupArguments($Source,$Digest,$Step,$Nonce){return 'fixed-'+$Step}
function Start-WarmHolder{$script:calls.Add('holder');if($script:failure -ceq 'holder'){throw 'STOP_HOLDER_NOT_READY_NO_RETRY'}}
function Assert-HolderCurrent{$script:holderChecks++;if($script:failure -ceq 'late-holder' -and $script:holderChecks -eq 2){throw 'STOP_HOLDER_STDERR_PRESERVED'}}
function Assert-GroupResult($Value,$Step,$Nonce){$script:calls.Add('accepted-'+$Step)}
function Assert-Inventory($Value,$Nonce){$script:calls.Add('accepted-inventory')}
# Only orchestration is injected here. Previously accepted probe/token contracts are not rerun.
function Assert-GroupPair($Apply,$Readback){}
foreach($case in @(
    @('stopped','STOP_UBUNTU_NOT_RUNNING_NO_COLD_START','warm'),
    @('warm-stderr','STOP_NATIVE_STDERR_PRESERVED','warm'),
    @('holder','STOP_HOLDER_NOT_READY_NO_RETRY','warm,holder'),
    @('apply','STOP_NATIVE_EXIT_PRESERVED','warm,holder,apply'),
    @('readback','STOP_NATIVE_EXIT_PRESERVED','warm,holder,apply,accepted-APPLY,readback'),
    @('late-holder','STOP_HOLDER_STDERR_PRESERVED','warm,holder,apply')
)){
    $script:calls.Clear();$script:failure=$case[0];$script:holderChecks=0
    Reject {Invoke-EnvironmentStages} $case[1]
    Need (($script:calls -join ',') -ceq $case[2]) 'LATER_STAGE_STARTED_AFTER_STOP'
    $cases.Add($case[0]+'-preserves-stop-before-later-stage')
}
$script:calls.Clear();$script:failure='';$script:holderChecks=0
Invoke-EnvironmentStages
Need (($script:calls -join ',') -ceq 'warm,holder,apply,accepted-APPLY,readback,accepted-READBACK,inventory,accepted-inventory') 'FIXED_SEQUENCE_CHANGED'
$cases.Add('one-conditional-apply-fresh-readback-then-four-command-inventory')

foreach($f in (Load-Functions (Join-Path $PSScriptRoot '..\scripts\causetrail-e2e\Invoke-DockerInventorySession.ps1') @('Bytes','Json'))){. ([scriptblock]::Create($f))}
foreach($f in (Load-Functions $source @('Assert-GroupPair'))){. ([scriptblock]::Create($f))}
$a=[pscustomobject]@{before=@{persistentGroups=@(4,1000);actor=@{pid=1};socket=@{path='/var/run/docker.sock';realpath='/run/docker.sock';uid=0;gid=986;mode=432;socket=$true;symlink=$false}}}
$b=[pscustomobject]@{before=@{persistentGroups=@(4,986,1000);actor=@{pid=2};socket=@{path='/var/run/docker.sock';realpath='/run/docker.sock';uid=0;gid=986;mode=432;socket=$true;symlink=$false}}}
Assert-GroupPair $a $b
$b.before.persistentGroups=@(986,1000);Reject {Assert-GroupPair $a $b} 'STOP_OTHER_GROUPS_CHANGED';$b.before.persistentGroups=@(4,986,1000)
$b.before.actor.pid=1;Reject {Assert-GroupPair $a $b} 'STOP_DISTINCT_PROCESS_REQUIRED';$b.before.actor.pid=2
$b.before.socket.mode=438;Reject {Assert-GroupPair $a $b} 'STOP_SOCKET_CHANGED';$b.before.socket.mode=432
$cases.Add('pair-rejects-other-group-same-process-and-socket-drift')

$root='D:\MiniCode\minicode-reproduction\outputs\causetrail-docker-mainline-resume-20261113'
$fixtures=Join-Path $root ('offline-fixtures-'+[Guid]::NewGuid().ToString('N'));$null=[IO.Directory]::CreateDirectory($fixtures)
$output=Join-Path $fixtures 'reserved'
Reserve-Attempt @{fixture='PASS_OFFLINE_NOT_APPROVAL'}
$before=Hash (Bytes (Join-Path $output 'ATTEMPT_STARTED.json'))
Reject {Reserve-Attempt @{fixture='MUST_NOT_OVERWRITE'}} 'STOP_INSTANCE_EXISTS_NO_RETRY'
Need ((Hash (Bytes (Join-Path $output 'ATTEMPT_STARTED.json'))) -ceq $before) 'PARTIAL_EVIDENCE_CHANGED'
$cases.Add('existing-or-partial-attempt-is-never-overwritten')

foreach($late in @($false,$true)){
    $output=Join-Path $fixtures ('cleanup-'+$late);$null=[IO.Directory]::CreateDirectory($output)
    Save 'holder.stdout.raw' ([Text.Encoding]::UTF8.GetBytes("WSL_ZRJ_SESSION_READY_UID1000`n"))
    Save 'holder.stderr.raw' ([Text.Encoding]::UTF8.GetBytes($(if($late){'late-warning'}else{''})))
    $inputObject=New-Object PSObject;$inputObject|Add-Member ScriptMethod Close {}
    $fake=New-Object PSObject -Property @{StandardInput=$inputObject;ExitCode=0}
    $fake|Add-Member ScriptMethod WaitForExit {param($ms)return $true}
    $fake|Add-Member ScriptMethod Dispose {}
    $holder=@{started=$true;process=$fake;stdout=$null;stderr=$null;tasks=[Threading.Tasks.Task[]]@([Threading.Tasks.Task]::FromResult(0))}
    if($late){Reject {Stop-WarmHolder} 'STOP_HOLDER_CLEANUP_NOT_VERIFIED'}else{Stop-WarmHolder}
    Need ((Json (Bytes (Join-Path $output 'HOLDER_EXIT.json'))).captureComplete) 'CLEANUP_CAPTURE_NOT_RETAINED'
    $cases.Add('normal-eof-and-late-stderr-'+$late)
}
[pscustomobject]@{status='PASS_OFFLINE';count=$cases.Count;cases=$cases;wslCalls=0;dockerCalls=0;usermodCalls=0;fixtures=$fixtures}|ConvertTo-Json -Depth 5
