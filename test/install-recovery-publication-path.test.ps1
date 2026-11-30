[CmdletBinding()]
param()
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$project=Split-Path -Parent $PSScriptRoot
$outputs=Join-Path (Split-Path -Parent $project) 'outputs'
$source=Join-Path $project 'scripts\Invoke-CauseTrailInstallRecoveryMaintenance.ps1'
$frozen=Join-Path $outputs 'causetrail-install-contract-migration-path-fix-20261112\INSTALL_RECOVERY_CONSUMER.ps1'
$bootstrap=Join-Path $outputs 'causetrail-install-recovery-binding-20261112\candidate\bootstrap-package\bootstrap-source\Invoke-DockerJointAdmissionBootstrap.ps1'
$script:RMUtf8=[Text.UTF8Encoding]::new($false,$true)
function Need-P([bool]$Ok){if(-not $Ok){throw 'PUBLICATION_PATH_TEST_ASSERTION'}}
function Parse-P([string]$Path){$t=$null;$e=$null;$a=[Management.Automation.Language.Parser]::ParseFile($Path,[ref]$t,[ref]$e);Need-P ($e.Count -eq 0);$a}
function Function-P($Ast,[string]$Name){$f=@($Ast.EndBlock.Statements|Where-Object {$_ -is [Management.Automation.Language.FunctionDefinitionAst] -and $_.Name -ceq $Name});Need-P ($f.Count -eq 1);$f[0]}
Need-P ($PSVersionTable.PSVersion.Major -eq 5 -and $PSVersionTable.PSVersion.Minor -eq 1 -and [Environment]::Is64BitProcess)
$new=Parse-P $source;$old=Parse-P $frozen;$boot=Parse-P $bootstrap
foreach($name in @('Need-RM','Get-RMHash','Get-RMContract','New-RMLogAcl','ConvertTo-RMComparable')){. ([scriptblock]::Create((Function-P $new $name).Extent.Text))}
. ([scriptblock]::Create((Function-P $boot 'ConvertTo-BootstrapComparable').Extent.Text))
Need-P ((Get-RMHash ([IO.File]::ReadAllBytes($frozen))) -ceq '47d5ad50b473612f2a2b069c61be9840b7997d98eb7e3313613ed4eae6c26e08')
$script:ProductionCalls=0
function Invoke-BundleFixture($Definition,[string]$Operation,[string]$Fault=''){
    $c=Get-RMContract $Operation;$store=@{};$calls=[Collections.Generic.List[string]]::new()
    $self='a'*64;$now=[DateTimeOffset]::UtcNow
    $g=[pscustomobject]@{approvalId=('b'*32);issuedAt=$now.AddHours(-1).ToString('o');expiresAt=$now.AddHours(1).ToString('o');snapshot=[pscustomobject]@{fixture='offline'}}
    $authorization=$script:RMUtf8.GetBytes('{"fixture":"not-a-production-signature"}')
    $claim=@{state='CONSUMED_NO_RETRY';deploymentId=$c.deploymentId;approvalId=$g.approvalId;grantSha256=(Get-RMHash $authorization);entrySha256=$self;operation=$Operation;at=$now.AddSeconds(-20).ToString('o')}
    $state=if($Operation -ceq 'RETIRE_INSTALL_PAIR'){'RETIRED_PAIR_INDEPENDENT_READBACK_REQUIRED'}else{'REPLACED_INDEPENDENT_READBACK_REQUIRED'}
    function Put-Json([string]$Name,$Value){$store[$c.custodyPath+'\'+$Name]=$script:RMUtf8.GetBytes(($Value|ConvertTo-Json -Depth 20 -Compress))}
    Put-Json 'claim.raw.json' $claim
    $store[$c.custodyPath+'\authorization.raw.json']=$authorization
    Put-Json 'snapshot.json' $g.snapshot
    Put-Json 'result.json' @{state=$state;claimRetained=$true;installAuthorized=$false}
    if($Operation -ceq 'RETIRE_INSTALL_PAIR'){
        foreach($kind in @('controller','bootstrap')){$raw=$script:RMUtf8.GetBytes('offline-'+$kind);$c.($kind+'GrantSha256')=Get-RMHash $raw;$store[$c.custodyPath+'\old-'+$kind+'-grant.raw.json']=$raw}
        Put-Json 'retirement-intent.json' @{fixture=$true}
    }else{
        $policyBytes=$script:RMUtf8.GetBytes('offline-policy');$bootstrapBytes=$script:RMUtf8.GetBytes('offline-bootstrap')
        $c.policySha256=Get-RMHash $policyBytes;$c.oldSha256=Get-RMHash $bootstrapBytes
        $store[$c.custodyPath+'\old-policy.raw.json']=$policyBytes
        $store[$c.custodyPath+'\old-bootstrap.raw.ps1']=$bootstrapBytes
        $store[$c.custodyPath+'\new-bootstrap.sha256']=$script:RMUtf8.GetBytes($c.newSha256)
        Put-Json 'restore-original-policy.intent' @{fixture=$true}
        $logs=@(foreach($reviewer in @($false,$true)){@{path=$(if($reviewer){$c.reviewerLogCustody}else{$c.installLogCustody});sddl=(New-RMLogAcl $reviewer).GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]'Owner,Group,Access')}})
        if($Fault -ceq 'LOG_PATH'){$logs[1].path+='-wrong'}
        if($Fault -ceq 'LOG_ACL'){$logs[1].sddl='D:P(A;;FA;;;WD)'}
        Put-Json 'operator-log-security.json' @{schema='causetrail.install-t0.fixed-log-custody.v1';objects=$logs;oldT0Unmodified=$true}
    }
    $files=@(foreach($path in $store.Keys){@{name=([IO.Path]::GetFileName($path));sha256=(Get-RMHash $store[$path])}})
    $manifest=@{schema='causetrail.install-t0.protected-publication.v1';operation=$Operation;deploymentId=$c.deploymentId;entrySha256=$self;approvalId=$g.approvalId;installAuthorized=$false;temporalScope='OBSERVED_AT_RECOVERY_NOT_T0_ATTESTATION';sourceAuthentication='EXTERNALLY_APPROVED_FIXED_CONSUMER_DIRECT_PROTECTED_IO';files=$files;at=$now.AddSeconds(-10).ToString('o')}
    Put-Json 'publication.json' $manifest
    if($Fault -ceq 'RAW_HASH'){$store[$c.custodyPath+'\result.json']=$script:RMUtf8.GetBytes('{"changed":true}')}
    function Assert-BootstrapAcl([string]$Path,$Writers){}
    function Read-RMFile([string]$Path,[string]$Expected,$Locks){
        $calls.Add($Path);Need-P ($store.ContainsKey($Path));$bytes=$store[$Path]
        if($Expected){Need-RM ((Get-RMHash $bytes) -ceq $Expected) 'RM_RAW_HASH_REJECTED'}
        return ,$bytes
    }
    function Read-BootstrapJson([byte[]]$Bytes){$script:RMUtf8.GetString($Bytes)|ConvertFrom-Json}
    function Read-RMEnvelope([byte[]]$Bytes,$Policy){Need-P ((Get-RMHash $Bytes) -ceq (Get-RMHash $authorization));$g}
    function Assert-RMScope($Grant,$Policy,$Action,$Sha,$Now,$Live){Need-P ($Sha -ceq $self -and $Action -ceq $Operation -and $Live -ceq $false);$Grant}
    function Assert-RMAbsent([string]$Path){}
    function Write-RMClaim {$script:ProductionCalls++;throw 'PRODUCTION_IO_FORBIDDEN'}
    function Write-BootstrapNew {$script:ProductionCalls++;throw 'PRODUCTION_IO_FORBIDDEN'}
    . ([scriptblock]::Create($Definition.Extent.Text))
    $bundle=Read-RMBundle $c $null $self ([Collections.Generic.List[IDisposable]]::new())
    [pscustomobject]@{bundle=$bundle;expectedPath=($c.custodyPath+'\publication.json');expectedSha256=(Get-RMHash $store[$c.custodyPath+'\publication.json']);lastLogPath=$c.reviewerLogCustody;readPaths=@($calls.ToArray())}
}
$cases=[Collections.Generic.List[object]]::new()
function Check-P([string]$Name,[scriptblock]$Body){try{& $Body;$cases.Add(@{name=$Name;state='PASS_OFFLINE'})}catch{$cases.Add(@{name=$Name;state='FAIL_OFFLINE';message=$_.Exception.Message;line=$_.InvocationInfo.ScriptLineNumber})}}
Check-P 'frozen-upgrade-returned-log-directory-with-publication-json-hash' {
    $r=Invoke-BundleFixture (Function-P $old 'Read-RMBundle') 'UPGRADE_BOOTSTRAP'
    Need-P ($r.bundle.publicationPath -ceq $r.lastLogPath -and $r.bundle.publicationPath -cne $r.expectedPath -and $r.bundle.publicationSha256 -ceq $r.expectedSha256)
}
foreach($operation in @('RETIRE_INSTALL_PAIR','UPGRADE_BOOTSTRAP')){
    Check-P ('fixed-'+$operation+'-returns-exact-manifest-path-and-raw-hash') {
        $r=Invoke-BundleFixture (Function-P $new 'Read-RMBundle') $operation
        Need-P ($r.bundle.publicationPath -ceq $r.expectedPath -and $r.bundle.publicationSha256 -ceq $r.expectedSha256)
        Need-P ($r.bundle.state -ceq 'PASS_PROTECTED_RECOVERY_PUBLICATION_NOT_INSTALL_AUTHORITY')
        Need-P (@($r.readPaths|Where-Object {$_ -ceq $r.lastLogPath}).Count -eq 0)
    }
}
foreach($fault in @('LOG_PATH','LOG_ACL','RAW_HASH')){
    Check-P ('fixed-readback-still-rejects-'+$fault) {
        $caught=$null;try{$null=Invoke-BundleFixture (Function-P $new 'Read-RMBundle') 'UPGRADE_BOOTSTRAP' $fault}catch{$caught=$_}
        $expected=if($fault -ceq 'RAW_HASH'){'RM_RAW_HASH_REJECTED'}else{'RM_LOG_PUBLICATION_BINDING_REJECTED'}
        Need-P ($null -ne $caught -and $caught.Exception.Message -ceq $expected)
    }
}
Check-P 'dedicated-publication-variable-has-no-loop-overwrite' {
    $f=Function-P $new 'Read-RMBundle'
    $assignments=@($f.FindAll({param($n)$n -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -ceq '$publicationPath'},$true))
    Need-P ($assignments.Count -eq 1 -and $f.Extent.Text.Contains('publicationPath=$publicationPath;'))
    $expected=(Function-P $old 'Read-RMBundle').Extent.Text.Replace('ConvertTo-BootstrapComparable (','ConvertTo-RMComparable (').Replace('ConvertTo-BootstrapComparable $','ConvertTo-RMComparable $')
    $expected=$expected.Replace('$p=if($reviewer)','$logPath=if($reviewer)').Replace('$_.path -ceq $p','$_.path -ceq $logPath')
    $expected=$expected.Replace('$p=','$publicationPath=').Replace(' $p ',' $publicationPath ').Replace('publicationPath=$p;','publicationPath=$publicationPath;')
    Need-P ($f.Extent.Text -ceq $expected)
}
Check-P 'downstream-readers-still-bind-publication-path-and-sha' {
    Need-P ((Function-P $new 'Get-RMSnapshot').Extent.Text.Contains("Read-RMRecord 'retirementPublication' "+'$bundle.publicationPath $bundle.publicationSha256'))
    Need-P ((Function-P $new 'Invoke-RMEntry').Extent.Text.Contains('publicationPath=$bundle.publicationPath;publicationSha256=$bundle.publicationSha256'))
}
Need-P ($script:ProductionCalls -eq 0)
$failed=@($cases|Where-Object {$_.state -ceq 'FAIL_OFFLINE'}).Count
[pscustomobject]@{state=$(if($failed){'FAIL_OFFLINE'}else{'PASS_OFFLINE'});pass=($cases.Count-$failed);fail=$failed;cases=$cases;scope='Extracted Read-RMBundle, fixture bytes and in-memory ACL only; RSA, ACL/IO and authority dependencies mocked, no production entry executed';protectedWrites=0;productionKeyCalls=0;retirementCalls=0}|ConvertTo-Json -Depth 5
if($failed){exit 1};exit 0
