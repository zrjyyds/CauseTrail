[CmdletBinding()]
param()
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$frozen='D:\MiniCode\minicode-reproduction\outputs\causetrail-install-contract-migration-20261112\INSTALL_RECOVERY_CONSUMER.ps1'
$source='D:\MiniCode\minicode-reproduction\source\scripts\Invoke-CauseTrailInstallRecoveryMaintenance.ps1'
$script:RMUtf8=[Text.UTF8Encoding]::new($false,$true)
function Parse-S([string]$Path){$tokens=$null;$errors=$null;$ast=[Management.Automation.Language.Parser]::ParseFile($Path,[ref]$tokens,[ref]$errors);if($errors.Count){throw 'SNAPSHOT_TEST_PARSE'};$ast}
function Function-S($Ast,[string]$Name){$found=@($Ast.EndBlock.Statements|Where-Object {$_ -is [Management.Automation.Language.FunctionDefinitionAst] -and $_.Name -ceq $Name});if($found.Count -ne 1){throw 'SNAPSHOT_TEST_FUNCTION'};$found[0]}
function Need-S([bool]$Ok){if(-not $Ok){throw 'SNAPSHOT_TEST_ASSERTION'}}
function Hash-S([byte[]]$Bytes){$sha=[Security.Cryptography.SHA256]::Create();try{([BitConverter]::ToString($sha.ComputeHash($Bytes))).Replace('-','').ToLowerInvariant()}finally{$sha.Dispose()}}
Need-S ($PSVersionTable.PSVersion.Major -eq 5 -and $PSVersionTable.PSVersion.Minor -eq 1 -and [Environment]::Is64BitProcess)
Need-S ((Hash-S ([IO.File]::ReadAllBytes($frozen))) -ceq '83754df8462081a358e06885b7bc49900009608f99b12bdcf26fd048a29f1b14')
$old=Parse-S $frozen;$new=Parse-S $source
foreach($name in @('Need-RM','Get-RMHash','Get-RMContract','Assert-RMPath','Read-RMFile')){. ([scriptblock]::Create((Function-S $old $name).Extent.Text))}
$contract=Get-RMContract 'RETIRE_INSTALL_PAIR'
function Capture-SnapshotArguments($Definition,$Contract){
    $seen=[Collections.Generic.List[object]]::new()
    function Read-RMRecord([string]$Key,[string]$Path,[string]$Expected,$Locks,[bool]$GrantWriter=$false){
        $seen.Add([pscustomobject]@{key=$Key;path=$Path;expectedSha256=$Expected;grantWriter=$GrantWriter})
        if($seen.Count -eq 7){throw 'OFFLINE_STOP_AFTER_INPUT_ARGUMENT_CAPTURE'}
        [pscustomobject]@{key=$Key}
    }
    . ([scriptblock]::Create($Definition.Extent.Text))
    $caught=$null;try{$null=Get-RMSnapshot $Contract $null $null ([Collections.Generic.List[IDisposable]]::new()) $false}catch{$caught=$_}
    Need-S ($null -ne $caught -and $caught.Exception.Message -ceq 'OFFLINE_STOP_AFTER_INPUT_ARGUMENT_CAPTURE')
    $seen.ToArray()
}
$before=@(Capture-SnapshotArguments (Function-S $old 'Get-RMSnapshot') $contract)
$after=@(Capture-SnapshotArguments (Function-S $new 'Get-RMSnapshot') $contract)
$cases=[Collections.Generic.List[object]]::new()
function Check-S([string]$Name,[scriptblock]$Body){try{& $Body;$cases.Add(@{name=$Name;state='PASS_OFFLINE'})}catch{$cases.Add(@{name=$Name;state='FAIL_OFFLINE';type=$_.Exception.GetType().FullName;message=$_.Exception.Message})}}
Check-S 'actual-frozen-first-record-gets-directory-and-wrong-digest' {
    Need-S ($before.Count -eq 7 -and $before[0].key -ceq 'policy' -and $before[0].path -ceq 'C:\Program Files\CauseTrailMaintenanceAuthority\v1' -and $before[0].expectedSha256 -ceq '\maintenance-policy.json')
}
Check-S 'same-precedence-defect-affects-two-custody-records' {
    Need-S ($before[5].key -ceq 'priorSecurity' -and $before[5].path -ceq $contract.priorCustodyPath -and $before[5].expectedSha256 -ceq '\object-security-before.json')
    Need-S ($before[6].key -ceq 'priorResult' -and $before[6].path -ceq $contract.priorCustodyPath -and $before[6].expectedSha256 -ceq '\result.json')
}
Check-S 'fixed-real-function-passes-all-seven-exact-path-sha-reader-tuples' {
    $expected=@(
        @('policy','C:\Program Files\CauseTrailMaintenanceAuthority\v1\maintenance-policy.json',$contract.policySha256,$false),
        @('bootstrap',$contract.target,$contract.oldSha256,$false),
        @('priorConsumer',$contract.priorReplacementConsumer,$contract.priorReplacementConsumerSha256,$false),
        @('priorGrant',$contract.priorReplacementGrantPath,$contract.priorReplacementGrantSha256,$true),
        @('priorClaim',$contract.priorClaimPath,'',$false),
        @('priorSecurity',($contract.priorCustodyPath+'\object-security-before.json'),'',$false),
        @('priorResult',($contract.priorCustodyPath+'\result.json'),'',$false)
    )
    Need-S ($after.Count -eq 7)
    for($i=0;$i -lt 7;$i++){Need-S ($after[$i].key -ceq $expected[$i][0] -and $after[$i].path -ceq $expected[$i][1] -and $after[$i].expectedSha256 -ceq $expected[$i][2] -and $after[$i].grantWriter -ceq $expected[$i][3])}
}
Check-S 'only-three-concatenations-change-in-snapshot-function' {
    $expected=(Function-S $old 'Get-RMSnapshot').Extent.Text
    foreach($term in @('$anchor+''\maintenance-policy.json''','$c.priorCustodyPath+''\object-security-before.json''','$c.priorCustodyPath+''\result.json''')){$expected=$expected.Replace($term,('('+$term+')'))}
    Need-S ($expected -ceq (Function-S $new 'Get-RMSnapshot').Extent.Text)
}
$temp=Join-Path ([IO.Path]::GetTempPath()) ('causetrail-snapshot-argument-'+[Guid]::NewGuid().ToString('N'))
$null=[IO.Directory]::CreateDirectory($temp);$held=[Collections.Generic.List[IDisposable]]::new()
try{
    Check-S 'real-directory-as-file-read-reproduces-reported-wrapper-and-access-denied-leaf' {
        $caught=$null;try{$null=Read-RMFile $temp '\maintenance-policy.json' $held}catch{$caught=$_}
        Need-S ($null -ne $caught -and $caught.Exception.GetType().FullName -ceq 'System.Management.Automation.MethodInvocationException' -and $caught.Exception.HResult -eq -2146233087 -and $caught.Exception.InnerException.GetType().FullName -ceq 'System.UnauthorizedAccessException' -and $caught.Exception.InnerException.HResult -eq -2147024891)
    }
    $file=Join-Path $temp 'policy.json';$bytes=$script:RMUtf8.GetBytes('{"offline":true}')
    $stream=[IO.File]::Open($file,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None);try{$stream.Write($bytes,0,$bytes.Length)}finally{$stream.Dispose()}
    Check-S 'correct-file-read-keeps-compatible-live-read-handles' {
        $hash=Hash-S $bytes
        foreach($i in 1..2){$result=Read-RMFile $file $hash $held;Need-S ((Hash-S $result) -ceq $hash)}
        Need-S ($held.Count -eq 2)
        foreach($h in $held){Need-S ($h.CanRead -and -not $h.SafeFileHandle.IsClosed);$null=$h.GetAccessControl()}
    }
    Check-S 'correct-file-still-rejects-wrong-sha' {
        $caught=$null;try{$null=Read-RMFile $file ('a'*64) $held}catch{$caught=$_}
        Need-S ($null -ne $caught -and $caught.Exception.Message -ceq 'RM_RAW_HASH_REJECTED')
    }
    Check-S 'original-catch-on-real-temp-directory-emits-exact-production-stop-line' {
        $outer=@($old.EndBlock.Statements|Where-Object {$_ -is [Management.Automation.Language.IfStatementAst]})[-1]
        $top=@($outer.Clauses[0].Item2.Statements|Where-Object {$_ -is [Management.Automation.Language.TryStatementAst]})[0]
        $definitions=(@('Need-RM','Assert-RMPath','Read-RMFile')|ForEach-Object {(Function-S $old $_).Extent.Text}) -join "`r`n"
        $safePath=$temp.Replace("'","''")
        $code="Set-StrictMode -Version Latest`r`n"+'$ErrorActionPreference=''Stop''' +"`r`n"+$definitions+"`r`n"+"try { Read-RMFile '"+$safePath+"' '\maintenance-policy.json' ([Collections.Generic.List[IDisposable]]::new()) } catch "+$top.CatchClauses[0].Body.Extent.Text
        $childPath=Join-Path $temp 'child-source.ps1';$b=$script:RMUtf8.GetBytes($code);$f=[IO.File]::Open($childPath,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None);try{$f.Write($b,0,$b.Length)}finally{$f.Dispose()}
        # Match production's -File host mode; do not filter CLI XML or stderr.
        $info=[Diagnostics.ProcessStartInfo]::new();$info.FileName='C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe';$info.Arguments='-NoLogo -NoProfile -NonInteractive -File "'+$childPath+'"';$info.UseShellExecute=$false;$info.CreateNoWindow=$true;$info.RedirectStandardOutput=$true;$info.RedirectStandardError=$true
        $p=[Diagnostics.Process]::new();$p.StartInfo=$info
        try{
            $null=$p.Start();$o=$p.StandardOutput.ReadToEndAsync();$e=$p.StandardError.ReadToEndAsync();Need-S ($p.WaitForExit(10000) -and $o.Wait(2000) -and $e.Wait(2000))
            foreach($record in @(@('child.stdout.txt',$o.Result),@('child.stderr.txt',$e.Result))){$b=$script:RMUtf8.GetBytes($record[1]);$f=[IO.File]::Open((Join-Path $temp $record[0]),[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None);try{$f.Write($b,0,$b.Length)}finally{$f.Dispose()}}
            $expected='RM_STOP_PRESERVE_NO_RETRY TYPE=System.Management.Automation.MethodInvocationException HRESULT=-2146233087 CODE=RM_IO_FAILURE'
            if($p.ExitCode -ne 1 -or $o.Result.Length -ne 0 -or $e.Result.TrimEnd() -cne $expected){throw ('SNAPSHOT_TEST_CHILD_MISMATCH_EXIT_'+$p.ExitCode+'_STDOUT_'+[Convert]::ToBase64String($script:RMUtf8.GetBytes($o.Result))+'_STDERR_'+[Convert]::ToBase64String($script:RMUtf8.GetBytes($e.Result)))}
        }finally{$p.Dispose()}
    }
}finally{foreach($h in $held){$h.Dispose()}}
$fail=@($cases|Where-Object {$_.state -ceq 'FAIL_OFFLINE'}).Count
[pscustomobject]@{state=$(if($fail){'FAIL_OFFLINE'}else{'PASS_OFFLINE'});pass=($cases.Count-$fail);fail=$fail;cases=$cases;originalArguments=$before;fixedArguments=$after;fixtureRoot=$temp;scope='Actual frozen snapshot argument construction; file IO and original catch use isolated Temp only. Full Consumer never invoked.';productionObserveInvocations=0;productionKeyCalls=0;protectedWrites=0}|ConvertTo-Json -Depth 8
if($fail){exit 1};exit 0
