[CmdletBinding()]
param()
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$project=Split-Path -Parent $PSScriptRoot
$outputs=Join-Path (Split-Path -Parent $project) 'outputs'
$frozen=Join-Path $outputs 'causetrail-install-contract-migration-path-fix-20261112\INSTALL_RECOVERY_CONSUMER.ps1'
$bootstrap=Join-Path $outputs 'causetrail-install-recovery-binding-20261112\candidate\bootstrap-package\bootstrap-source\Invoke-DockerJointAdmissionBootstrap.ps1'
$runtime=Join-Path $outputs 'causetrail-install-contract-migration-20261112'
$source=Join-Path $project 'scripts\Invoke-CauseTrailInstallRecoveryMaintenance.ps1'
function Need-C([bool]$Ok){if(-not $Ok){throw 'COMPARISON_TEST_ASSERTION'}}
function Parse-C([string]$Path){$t=$null;$e=$null;$a=[Management.Automation.Language.Parser]::ParseFile($Path,[ref]$t,[ref]$e);Need-C ($e.Count -eq 0);$a}
function Function-C($Ast,[string]$Name){$f=@($Ast.EndBlock.Statements|Where-Object {$_ -is [Management.Automation.Language.FunctionDefinitionAst] -and $_.Name -ceq $Name});Need-C ($f.Count -eq 1);$f[0]}
function Hash-C([string]$Path){$h=[Security.Cryptography.SHA256]::Create();try{([BitConverter]::ToString($h.ComputeHash([IO.File]::ReadAllBytes($Path)))).Replace('-','').ToLowerInvariant()}finally{$h.Dispose()}}
Need-C ($PSVersionTable.PSVersion.Major -eq 5 -and $PSVersionTable.PSVersion.Minor -eq 1 -and [Environment]::Is64BitProcess)
Need-C ((Hash-C $frozen) -ceq '47d5ad50b473612f2a2b069c61be9840b7997d98eb7e3313613ed4eae6c26e08')
Need-C ((Hash-C $bootstrap) -ceq '8809db9eb31329ba1a775602000c025ad0578d998a3ca9979e59e1ca33198ba6')
Need-C ((Hash-C (Join-Path $runtime 'RETIRE_INSTALL_PAIR_SNAPSHOT.json')) -ceq 'f8e578d07e2a42f39997a8cd85d015ee8fa9dfbd77353f70a891cc4d30533e69')
Need-C ((Hash-C (Join-Path $runtime 'RETIRE_INSTALL_PAIR_PREPARED\PAYLOAD.json')) -ceq 'c8e455b6913542f589f25150db299d7741f048c4d091958029ce69af860c7fcb')
$old=Parse-C $frozen;$new=Parse-C $source;$boot=Parse-C $bootstrap
foreach($name in @('Need-RM','Get-RMContract','ConvertTo-RMComparable','Assert-RMScope')){. ([scriptblock]::Create((Function-C $new $name).Extent.Text))}
. ([scriptblock]::Create((Function-C $boot 'ConvertTo-BootstrapComparable').Extent.Text))
$observe=Get-Content -LiteralPath (Join-Path $runtime 'RETIRE_INSTALL_PAIR_SNAPSHOT.json') -Raw|ConvertFrom-Json
$payload=Get-Content -LiteralPath (Join-Path $runtime 'RETIRE_INSTALL_PAIR_PREPARED\PAYLOAD.json') -Raw|ConvertFrom-Json
$policy=Get-Content -LiteralPath (Join-Path (Split-Path -Parent (Split-Path -Parent $bootstrap)) 'inputs\old-maintenance-policy.raw.json') -Raw|ConvertFrom-Json
$contract=Get-RMContract 'RETIRE_INSTALL_PAIR'
$snapshotDefinition=Function-C $old 'Get-RMSnapshot'
$entryDefinition=Function-C $new 'Invoke-RMEntry'
$boundary=@($entryDefinition.FindAll({param($n)$n -is [Management.Automation.Language.CommandAst] -and $n.GetCommandName() -ceq 'Need-RM' -and $n.Extent.Text.Contains("'RM_ACTUAL_PROTECTED_STATE_DIFFERS_FROM_SIGNED_SNAPSHOT'")},$true))
Need-C ($boundary.Count -eq 1)
$script:BoundaryComparison=[scriptblock]::Create($boundary[0].Extent.Text)
$script:ForbiddenCalls=0
function Assert-ComparisonBoundary($Actual,$Expected){$snapshot=$Actual;$grant=[pscustomobject]@{snapshot=$Expected};& $script:BoundaryComparison}
function Get-OfflineRuntimeSnapshot {
    # Extract only the real constructor. All IO/authority dependencies are fixtures.
    function Read-RMRecord([string]$Key,[string]$Path,[string]$Expected,$Locks,[bool]$GrantWriter=$false){
        $r=@($observe.body.records|Where-Object {$_.key -ceq $Key});Need-C ($r.Count -eq 1 -and $r[0].path -ceq $Path)
        if($Expected){Need-C ($r[0].sha256 -ceq $Expected)}
        [pscustomobject]@{key=$Key;path=$r[0].path;sha256=$r[0].sha256;sddl=$r[0].sddl;protected=$r[0].protected;bytes=[byte[]]@(123,125)}
    }
    function Read-BootstrapJson($Bytes){[pscustomobject]@{approvalId='OFFLINE_ONLY'}}
    function Read-RMEnvelope($Bytes,$Policy){[pscustomobject]@{approvalId='OFFLINE_ONLY'}}
    function Assert-RMPriorReplacement($c,$Claim,$Grant,$Security,$Result){}
    function Assert-RMAbsent([string]$Path){}
    function Assert-BootstrapAcl([string]$Path){}
    function Assert-RMOldPayload($Payload,[string]$Kind,$Policy,$Request,$Now,$Expired){}
    function Assert-RMNoInstall($c){}
    function Assert-BootstrapExistingControlAcl([string]$Path,$Writers){}
    function Get-Acl([string]$LiteralPath){
        $p=@($observe.body.parents|Where-Object {$_.path -ceq $LiteralPath});Need-C ($p.Count -eq 1)
        $acl=[pscustomobject]@{AreAccessRulesProtected=$true;fixtureSddl=$p[0].sddl}
        Add-Member -InputObject $acl -MemberType ScriptMethod -Name GetSecurityDescriptorSddlForm -Value {param($Sections)$this.fixtureSddl}
        $acl
    }
    function Write-RMClaim {$script:ForbiddenCalls++;throw 'PRODUCTION_IO_FORBIDDEN'}
    function Invoke-RMPairTransaction {$script:ForbiddenCalls++;throw 'PRODUCTION_IO_FORBIDDEN'}
    . ([scriptblock]::Create($snapshotDefinition.Extent.Text))
    Get-RMSnapshot $contract $null $null ([Collections.Generic.List[IDisposable]]::new()) $true
}
$actual=Get-OfflineRuntimeSnapshot
$cases=[Collections.Generic.List[object]]::new()
function Check-C([string]$Name,[scriptblock]$Body){try{& $Body;$cases.Add(@{name=$Name;state='PASS_OFFLINE'})}catch{$cases.Add(@{name=$Name;state='FAIL_OFFLINE';message=$_.Exception.Message;line=$_.InvocationInfo.ScriptLineNumber})}}
function Expect-SnapshotStop([scriptblock]$Mutation){
    $copy=Get-OfflineRuntimeSnapshot;& $Mutation $copy
    $caught=$null;try{Assert-ComparisonBoundary $copy $payload.snapshot}catch{$caught=$_}
    Need-C ($null -ne $caught -and $caught.Exception.Message -ceq 'RM_ACTUAL_PROTECTED_STATE_DIFFERS_FROM_SIGNED_SNAPSHOT')
}
Check-C 'frozen-comparer-rejects-identical-real-constructor-shapes' {
    Need-C ($actual.parents[0] -is [Collections.Hashtable] -and $actual.records[0] -is [Collections.Specialized.OrderedDictionary])
    Need-C ($payload.snapshot.parents[0] -is [pscustomobject] -and $payload.snapshot.records[0] -is [pscustomobject])
    Need-C ((ConvertTo-BootstrapComparable $actual) -cne (ConvertTo-BootstrapComparable $payload.snapshot))
}
Check-C 'old-dictionary-value-collision-is-also-removed' {
    $a=@{sha256=('a'*64)};$b=@{sha256=('b'*64)}
    Need-C ((ConvertTo-BootstrapComparable $a) -ceq (ConvertTo-BootstrapComparable $b))
    Need-C ((ConvertTo-RMComparable $a) -cne (ConvertTo-RMComparable $b))
}
Check-C 'retained-observe-and-prepared-payload-snapshots-have-zero-field-difference' {
    Need-C (($observe.body|ConvertTo-Json -Depth 20 -Compress) -ceq ($payload.snapshot|ConvertTo-Json -Depth 20 -Compress))
    Need-C ($payload.snapshotSha256 -ceq 'f8e578d07e2a42f39997a8cd85d015ee8fa9dfbd77353f70a891cc4d30533e69')
}
Check-C 'corrected-boundary-accepts-identical-real-constructor-shapes' {Assert-ComparisonBoundary $actual $payload.snapshot}
Check-C 'dictionary-object-nesting-and-property-insertion-order-are-equivalent' {
    $a=[ordered]@{z=@{sha256='abc';path='C:\fixed'};a=[pscustomobject]@{value=$false}}
    $b=[pscustomobject]@{a=@{value=$false};z=[pscustomobject]@{path='C:\fixed';sha256='abc'}}
    Need-C ((ConvertTo-RMComparable $a) -ceq (ConvertTo-RMComparable $b))
}
Check-C 'empty-singleton-and-nested-array-shapes-and-nulls-are-preserved' {
    $a=[ordered]@{empty=@();one=@(1);nested=@(@(1,2),$null,[pscustomobject]@{})}
    $b=$a|ConvertTo-Json -Depth 20 -Compress|ConvertFrom-Json
    Need-C ((ConvertTo-RMComparable $a) -ceq (ConvertTo-RMComparable $b))
    Need-C ((ConvertTo-RMComparable @()) -ceq '[]')
    Need-C ((ConvertTo-RMComparable @(1)) -ceq '[1]')
    Need-C ((ConvertTo-RMComparable @($null)) -ceq '[null]')
}
Check-C 'scalar-type-and-empty-object-array-null-differences-are-retained' {
    $values=@($null,[pscustomobject]@{},@(),$false,'false',1,'1')
    for($i=0;$i -lt $values.Count;$i++){for($j=$i+1;$j -lt $values.Count;$j++){Need-C ((ConvertTo-RMComparable $values[$i]) -cne (ConvertTo-RMComparable $values[$j]))}}
}
Check-C 'dictionary-business-keys-can-share-dotnet-member-names' {
    $a=@{Keys=@('a');Values=@('b');Count=7;SyncRoot='value'};$b=$a|ConvertTo-Json -Depth 20 -Compress|ConvertFrom-Json
    Need-C ((ConvertTo-RMComparable $a) -ceq (ConvertTo-RMComparable $b))
}
Check-C 'changed-sha-retains-original-fixed-stop' {Expect-SnapshotStop {param($x)$x.records[0]['sha256']='0'*64}}
Check-C 'changed-sddl-retains-original-fixed-stop' {Expect-SnapshotStop {param($x)$x.parents[0]['sddl']='D:P(A;;FA;;;WD)'}}
Check-C 'changed-path-retains-original-fixed-stop' {Expect-SnapshotStop {param($x)$x.records[0]['path']+='\different'}}
Check-C 'changed-field-value-retains-original-fixed-stop' {Expect-SnapshotStop {param($x)$x.operation='UPGRADE_BOOTSTRAP'}}
Check-C 'field-name-case-change-retains-original-fixed-stop' {
    Expect-SnapshotStop {param($x)$v=$x.parents[0]['path'];$x.parents[0].Remove('path');$x.parents[0]['Path']=$v}
}
Check-C 'additional-and-removed-fields-are-not-discarded' {
    Expect-SnapshotStop {param($x)$x.records[0]['unexpected']='extra'}
    Expect-SnapshotStop {param($x)$x.records[0].Remove('sddl')}
}
Check-C 'parent-and-record-array-order-remains-significant' {
    Expect-SnapshotStop {param($x)$p=$x.parents[0];$x.parents[0]=$x.parents[1];$x.parents[1]=$p}
    Expect-SnapshotStop {param($x)$p=$x.records[0];$x.records[0]=$x.records[1];$x.records[1]=$p}
}
Check-C 'unsupported-object-and-nonstring-dictionary-key-fail-closed' {
    foreach($value in @([object]::new(),@{1='value'})){
        $caught=$null;try{$null=ConvertTo-RMComparable $value}catch{$caught=$_}
        Need-C ($null -ne $caught -and $caught.Exception.Message -cin @('RM_COMPARABLE_TYPE_REJECTED','RM_COMPARABLE_STRING_KEY_REQUIRED'))
    }
}
Check-C 'code-diff-only-adds-comparer-and-routes-existing-comparisons' {
    foreach($f in @($old.EndBlock.Statements|Where-Object {$_ -is [Management.Automation.Language.FunctionDefinitionAst]})){
        $expected=$f.Extent.Text.Replace('ConvertTo-BootstrapComparable $','ConvertTo-RMComparable $').Replace('ConvertTo-BootstrapComparable (','ConvertTo-RMComparable (')
        if($f.Name -ceq 'Read-RMBundle'){
            $expected=$expected.Replace('$p=if($reviewer)','$logPath=if($reviewer)').Replace('$_.path -ceq $p','$_.path -ceq $logPath')
            $expected=$expected.Replace('$p=','$publicationPath=').Replace(' $p ',' $publicationPath ').Replace('publicationPath=$p;','publicationPath=$publicationPath;')
        }
        Need-C ((Function-C $new $f.Name).Extent.Text -ceq $expected)
    }
    Need-C (@($new.EndBlock.Statements|Where-Object {$_ -is [Management.Automation.Language.FunctionDefinitionAst]}).Count -eq @($old.EndBlock.Statements|Where-Object {$_ -is [Management.Automation.Language.FunctionDefinitionAst]}).Count+1)
}
Check-C 'existing-signed-code-binding-cannot-authorize-modified-consumer' {
    $caught=$null;try{$null=Assert-RMScope $payload $policy 'RETIRE_INSTALL_PAIR' (Hash-C $source) ([DateTimeOffset]::Parse($payload.issuedAt).AddSeconds(1))}catch{$caught=$_}
    Need-C ($null -ne $caught -and $caught.Exception.Message -ceq 'RM_TRUST_OR_CODE_REJECTED')
}
Need-C ($script:ForbiddenCalls -eq 0)
$failed=@($cases|Where-Object {$_.state -ceq 'FAIL_OFFLINE'}).Count
[pscustomobject]@{state=$(if($failed){'FAIL_OFFLINE'}else{'PASS_OFFLINE'});pass=($cases.Count-$failed);fail=$failed;cases=$cases;frozenConsumerSha256=(Hash-C $frozen);sourceSha256=(Hash-C $source);retainedSnapshotFieldDifferences=0;currentProductionSnapshot='NOT_CAPTURED_NOT_VERIFIED';scope='Function extraction and ordinary retained JSON only; production entry never invoked';productionObserveInvocations=0;productionRetirementInvocations=0;productionKeyCalls=0;protectedWrites=0}|ConvertTo-Json -Depth 6
if($failed){exit 1};exit 0
