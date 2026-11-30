[CmdletBinding()]
param()
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$root='D:\MiniCode\minicode-reproduction\outputs\causetrail-install-contract-migration-path-fix-20261112'
$oldRoot='D:\MiniCode\minicode-reproduction\outputs\causetrail-install-contract-migration-20261112'
$script:RMUtf8=[Text.UTF8Encoding]::new($false,$true)
$bindings=$script:RMUtf8.GetString([IO.File]::ReadAllBytes($root+'\FILES_AND_BINDINGS.json'))|ConvertFrom-Json
function Need-P([bool]$Ok){if(-not $Ok){throw 'PATH_FIX_BINDING_ASSERTION'}}
function Parse-P([string]$Path){$t=$null;$e=$null;$a=[Management.Automation.Language.Parser]::ParseFile($Path,[ref]$t,[ref]$e);Need-P ($e.Count -eq 0);$a}
function Function-P($Ast,[string]$Name){$f=@($Ast.EndBlock.Statements|Where-Object {$_ -is [Management.Automation.Language.FunctionDefinitionAst] -and $_.Name -ceq $Name});Need-P ($f.Count -eq 1);$f[0]}
function Hash-P([string]$Path){$s=[Security.Cryptography.SHA256]::Create();try{([BitConverter]::ToString($s.ComputeHash([IO.File]::ReadAllBytes($Path)))).Replace('-','').ToLowerInvariant()}finally{$s.Dispose()}}
Need-P ($PSVersionTable.PSVersion.Major -eq 5 -and $PSVersionTable.PSVersion.Minor -eq 1 -and [Environment]::Is64BitProcess)
$old=Parse-P ($oldRoot+'\INSTALL_RECOVERY_CONSUMER.ps1');$new=Parse-P $bindings.consumer.path
foreach($name in @('Need-RM','Get-RMContract')){. ([scriptblock]::Create((Function-P $old $name).Extent.Text))};$oldContracts=@{}
foreach($action in @('RETIRE_INSTALL_PAIR','UPGRADE_BOOTSTRAP')){$oldContracts[$action]=Get-RMContract $action}
foreach($f in @($new.EndBlock.Statements|Where-Object {$_ -is [Management.Automation.Language.FunctionDefinitionAst]})){. ([scriptblock]::Create($f.Extent.Text))}
$bootstrap='D:\MiniCode\minicode-reproduction\outputs\causetrail-install-recovery-binding-20261112\candidate\bootstrap-package\bootstrap-source\Invoke-DockerJointAdmissionBootstrap.ps1'
Need-P ((Hash-P $bootstrap) -ceq '8809db9eb31329ba1a775602000c025ad0578d998a3ca9979e59e1ca33198ba6')
$bootstrapAst=Parse-P $bootstrap;. ([scriptblock]::Create((Function-P $bootstrapAst 'ConvertTo-BootstrapComparable').Extent.Text))
$cases=[Collections.Generic.List[object]]::new()
function Check-P([string]$Name,[scriptblock]$Body){try{& $Body;$cases.Add(@{name=$Name;state='PASS_OFFLINE'})}catch{$cases.Add(@{name=$Name;state='FAIL_OFFLINE';type=$_.Exception.GetType().FullName;message=$_.Exception.Message})}}
Check-P 'rendered-code-and-all-tools-parse-in-WinPS51-x64' {
    foreach($f in @($bindings.consumer,$bindings.signer,$bindings.pair,$bindings.helper,$bindings.factory)+@($bindings.wrappers)){Need-P ((Hash-P $f.path) -ceq $f.sha256);$null=Parse-P $f.path}
}
Check-P 'entire-Consumer-has-no-array-left-concatenation-precedence-trap' {
    $bad=@($new.FindAll({param($n)$n -is [Management.Automation.Language.BinaryExpressionAst] -and $n.Operator -eq 'Plus' -and $n.Left -is [Management.Automation.Language.ArrayLiteralAst]},$true))
    Need-P ($bad.Count -eq 0)
    $expected=(Function-P $old 'Get-RMSnapshot').Extent.Text
    foreach($term in @('$anchor+''\maintenance-policy.json''','$c.priorCustodyPath+''\object-security-before.json''','$c.priorCustodyPath+''\result.json''')){$expected=$expected.Replace($term,('('+$term+')'))}
    Need-P ((Function-P $new 'Get-RMSnapshot').Extent.Text -ceq $expected)
}
Check-P 'signed-contract-only-changes-fixed-code-path-not-purpose-or-production-objects' {
    foreach($action in @('RETIRE_INSTALL_PAIR','UPGRADE_BOOTSTRAP')){
        $current=Get-RMContract $action;$prior=$oldContracts[$action]
        Need-P ($current.entry -ceq $bindings.consumer.path -and @($current.PSObject.Properties).Count -eq @($prior.PSObject.Properties).Count)
        foreach($property in $prior.PSObject.Properties){if($property.Name -cne 'entry'){Need-P ((ConvertTo-BootstrapComparable $current.($property.Name)) -ceq (ConvertTo-BootstrapComparable $property.Value))}}
    }
}
Check-P 'old-code-payload-and-old-Grant-scope-cannot-authorize-new-entry' {
    $contract=Get-RMContract 'RETIRE_INSTALL_PAIR';$now=[DateTimeOffset]::UtcNow
    $policy=[pscustomobject]@{keyId='OFFLINE_KEY';hostId='OFFLINE_HOST';publicKeySha256=$contract.publicKeySha256;approverSid=$contract.approverSid;maintenanceSid=$contract.maintenanceSid}
    $snapshot=[pscustomobject]@{deploymentId=$contract.deploymentId;operation=$contract.operation;planSha256=$contract.planSha256}
    $payload=New-RMPayload $policy $contract.operation $bindings.consumer.sha256 $snapshot ('a'*64) ('b'*32) $now.AddSeconds(-1).ToString('o') $now.AddHours(1).ToString('o')
    $payload.entry=$oldContracts.RETIRE_INSTALL_PAIR.entry;$payload.entrySha256='83754df8462081a358e06885b7bc49900009608f99b12bdcf26fd048a29f1b14'
    $caught=$null;try{$null=Assert-RMScope $payload $policy $contract.operation $bindings.consumer.sha256 $now}catch{$caught=$_}
    Need-P ($null -ne $caught -and $caught.Exception.Message -ceq 'RM_FIXED_SCOPE_REJECTED')
}
Check-P 'OBSERVE-READBACK-snapshot-and-prepared-roots-remain-original-fixed-path' {
    $entry=(Function-P $new 'Invoke-RMEntry').Extent.Text
    $signer=[IO.File]::ReadAllText($bindings.signer.path)
    Need-P ($entry.Contains("`$root='"+$oldRoot+"'") -and -not $entry.Contains('$root=Split-Path -Parent $c.entry'))
    Need-P ($entry.Contains("'\'+`$Purpose+'_SNAPSHOT.json'") -and $entry.Contains("'\'+`$Purpose+'_READBACK.json'"))
    Need-P ($signer.Contains("`$root='"+$oldRoot+"'") -and $signer.Contains("`$prepared=`$root+'\'+`$Purpose+'_PREPARED'"))
    foreach($f in @($bindings.helper,$bindings.factory)){Need-P ([IO.File]::ReadAllText($f.path).Contains("`$root='"+$oldRoot+"'"))}
}
Check-P 'existing-receipt-and-CreateNew-failure-preserve-original-bytes' {
    $signing='D:\MiniCode\minicode-reproduction\outputs\causetrail-install-recovery-binding-20261112\candidate\tools\Invoke-DockerJointInstallGrantSigning.ps1'
    Need-P ((Hash-P $signing) -ceq '3583096732dd6f96f79d223bc8b73fbe7d076dadacaf0cfc066522bf59f8e1bb')
    $a=Parse-P $signing
    foreach($name in @('Require-InstallGrant','Assert-InstallGrantNoReparse','Write-InstallGrantNew')){. ([scriptblock]::Create((Function-P $a $name).Extent.Text))}
    $temp=Join-Path ([IO.Path]::GetTempPath()) ('causetrail-path-fix-receipt-'+[Guid]::NewGuid().ToString('N'));$null=[IO.Directory]::CreateDirectory($temp);$file=Join-Path $temp 'EXISTING_SNAPSHOT.json'
    Write-InstallGrantNew $file ($script:RMUtf8.GetBytes('OFFLINE_FIRST_RECEIPT'));$hash=Hash-P $file
    $caught=$null;try{Assert-RMAbsent $file}catch{$caught=$_};Need-P ($null -ne $caught -and $caught.Exception.Message -ceq 'RM_EXISTING_STATE_NO_RETRY')
    $caught=$null;try{Write-InstallGrantNew $file ($script:RMUtf8.GetBytes('OFFLINE_REPLACEMENT'))}catch{$caught=$_};Need-P ($null -ne $caught -and (Hash-P $file) -ceq $hash)
}
Check-P 'new-SIGN-EXECUTE-and-independent-READBACK-bind-same-Consumer-digest' {
    foreach($file in @($bindings.signer,$bindings.pair,$bindings.helper,$bindings.factory)){Need-P ([IO.File]::ReadAllText($file.path).Contains($bindings.consumer.sha256))}
    foreach($file in $bindings.wrappers){$text=[IO.File]::ReadAllText($file.path);Need-P ($text.Contains($bindings.consumer.sha256) -and $text.Contains('-Mode '+$file.mode+' -Purpose '+$file.operation) -and $text.Contains('STOP_ENTRY_SHA') -and $text.Contains('$code=$LASTEXITCODE'))}
    Need-P ((Function-P $new 'Assert-RMScope').Extent.Text.Contains('$Payload.entrySha256 -ceq $SelfSha'))
    Need-P ((Function-P $new 'Read-RMBundle').Extent.Text.Contains('$m.entrySha256 -ceq $SelfSha'))
}
Check-P 'documented-identity-command-blocks-parse-without-execution' {
    $text=[IO.File]::ReadAllText($root+'\IDENTITY_COMMANDS.md');$matches=[regex]::Matches($text,'(?ms)^```powershell\r?\n(.*?)^```');Need-P ($matches.Count -eq 14)
    foreach($match in $matches){$t=$null;$e=$null;$null=[Management.Automation.Language.Parser]::ParseInput($match.Groups[1].Value,[ref]$t,[ref]$e);Need-P ($e.Count -eq 0)}
}
$failed=@($cases|Where-Object {$_.state -ceq 'FAIL_OFFLINE'}).Count
[pscustomobject]@{state=$(if($failed){'FAIL_OFFLINE'}else{'PASS_OFFLINE'});pass=($cases.Count-$failed);fail=$failed;cases=$cases;productionObserveInvocations=0;productionKeyCalls=0;protectedWrites=0;historical47Rerun=$false;historical16Rerun=$false}|ConvertTo-Json -Depth 8
if($failed){exit 1};exit 0
