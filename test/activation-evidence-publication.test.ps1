# AST-import actual functions only; production PUBLISH/READBACK are never invoked.
[CmdletBinding()]
param()
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$utf8=[Text.UTF8Encoding]::new($false,$true)
$source=Join-Path (Split-Path -Parent $PSScriptRoot) 'scripts\Invoke-CauseTrailActivationEvidencePublication.ps1'
$tokens=$null;$errors=$null;$ast=[Management.Automation.Language.Parser]::ParseFile($source,[ref]$tokens,[ref]$errors)
if(@($errors).Count){throw 'AP_TEST_PARSE_FAILED'}
foreach($node in @($ast.FindAll({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst]},$false))){. ([scriptblock]::Create($node.Extent.Text))}
$c=Get-APContract;$grantSha=$c.grantSha256
$handles=[Collections.Generic.List[IDisposable]]::new()
Initialize-APDependencies
$grant=Read-BootstrapJson ([IO.File]::ReadAllBytes($c.taskRoot+'\unsigned\BOOTSTRAP_CONSUMER_ACTIVATION_PAYLOAD.json'))
$cases=[Collections.Generic.List[object]]::new()
$root=Join-Path (Split-Path -Parent $c.receipt) ('offline-'+[Guid]::NewGuid().ToString('N'))
$null=[IO.Directory]::CreateDirectory($root)
function Check([string]$Name,[scriptblock]$Body){try{& $Body;$cases.Add([ordered]@{name=$Name;status='PASS_OFFLINE'})}catch{$cases.Add([ordered]@{name=$Name;status='FAIL_OFFLINE';code=$_.Exception.Message})}}
function Reject([scriptblock]$Body,[string]$Code){$caught=$null;try{$null=& $Body}catch{$caught=$_};Need-AP ($null -ne $caught) 'AP_TEST_REJECTION_MISSING';if($Code){Need-AP ($caught.Exception.Message -ceq $Code) ('AP_TEST_UNEXPECTED_ERROR_'+$caught.Exception.Message)}}
function Clone($Value){$Value|ConvertTo-Json -Depth 32 -Compress|ConvertFrom-Json}
$high=[pscustomobject]@{sid=$c.maintenanceSid;elevated=$true;integritySid='S-1-16-12288';admin=$true}
$reader=[pscustomobject]@{sid=$c.readbackSid;elevated=$false;integritySid='S-1-16-8192';admin=$false}
$claim=[pscustomobject]@{state='CONSUMED_NO_RETRY';approvalId=$grant.approvalId;deploymentId=$grant.deploymentId;activationEntrySha256=$grant.activationEntrySha256;consumerSha256=$grant.consumerSha256;grantSha256=$c.grantSha256;readbackEvidenceSha256=$grant.readbackEvidenceSha256;pid=123;identity=[pscustomobject]@{sid=$c.maintenanceSid;elevated=$true;integritySid='S-1-16-12288';restorePrivilegePresent=$true};utc='2026-11-12T03:00:00Z'}
$scope=[pscustomobject]@{grantSha256=$c.grantSha256;parent=$grant.expectedParentSddl;target=$grant.target;newTargetSddl=$grant.targetSddl;oldPolicySha256=$grant.policySha256;oldModuleSha256=$grant.moduleSha256;oldBootstrapSha256=$grant.oldBootstrapSha256;sourceSha256=$grant.consumerSha256;authorizationReferenceSha256=('a'*64)}
$result=[pscustomobject]@{state='CREATED_INDEPENDENT_READBACK_REQUIRED';replacementAuthorized=$false;installAuthorized=$false}
$specs=@(Get-APSources);$values=@($claim,$scope,$result);$records=@()
for($i=0;$i -lt 3;$i++){
    $raw=$utf8.GetBytes(($values[$i]|ConvertTo-Json -Depth 16 -Compress))
    $parent='O:BAG:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)';if($i -eq 0){$parent+='(A;;0x20080;;;'+$c.readbackSid+')'}
    $records+=@([pscustomobject][ordered]@{kind=$specs[$i].kind;sourcePath=$specs[$i].path;rawBytesBase64=[Convert]::ToBase64String($raw);rawByteLength=$raw.Length;sha256=(Get-APHash $raw);sourceSddl='O:BAG:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)';sourceParentSddl=$parent})
}
$entrySha=Get-APHash ([IO.File]::ReadAllBytes($source));$authorization='OFFLINE_FIXTURE_NOT_AUTHORITY'
$manifest=[pscustomobject][ordered]@{schema='causetrail.activation.protected-publication.v1';purpose='FIXED_POST_ACTIVATION_EVIDENCE_READBACK_ONLY';deploymentId=$c.deploymentId;approvalId=$c.approvalId;grantSha256=$c.grantSha256;payloadSha256=$c.payloadSha256;signingBindingsSha256=$c.bindingsSha256;activationEntrySha256=$c.activationEntrySha256;consumerSha256=$c.consumerSha256;priorIndependentReadbackSha256=$c.priorSha256;publicationEntrySha256=$entrySha;authorizationReference=$authorization;temporalScope='SOURCE_BYTES_OBSERVED_AT_PUBLICATION_NOT_ACTIVATION_TIME_ATTESTATION';state='PROTECTED_SNAPSHOT_INDEPENDENT_READBACK_REQUIRED';replacementAuthorized=$false;installAuthorized=$false;publisher=$high;observedFromUtc=[DateTimeOffset]::UtcNow.AddSeconds(-3).ToString('o');observedThroughUtc=[DateTimeOffset]::UtcNow.AddSeconds(-2).ToString('o');records=$records}
Check 'actual-helper-import-retains-parameters-and-positive-three-record-binding' {Assert-APManifest $manifest $grant $entrySha $authorization}
Check 'wrong-sid-elevation-integrity-and-reader-role-rejected' {
    Assert-APIdentity $reader 'READBACK'
    foreach($field in @('sid','elevated','integritySid','admin')){$v=Clone $high;$v.$field=$reader.$field;Reject {Assert-APIdentity $v 'PUBLISH'} 'AP_SID1001_HIGH_REQUIRED'}
    Reject {Assert-APIdentity $high 'READBACK'} 'AP_SID1032_MEDIUM_REQUIRED'
}
Check 'raw-hash-length-and-source-path-mismatch-rejected' {
    $m=Clone $manifest;$m.records[0].sha256='b'*64;Reject {Assert-APManifest $m $grant $entrySha $authorization} 'AP_RAW_BYTES_HASH_REJECTED'
    $m=Clone $manifest;$m.records[0].rawByteLength++;Reject {Assert-APManifest $m $grant $entrySha $authorization} 'AP_RAW_BYTES_HASH_REJECTED'
    $m=Clone $manifest;$m.records[0].sourcePath=$specs[1].path;Reject {Assert-APManifest $m $grant $entrySha $authorization} 'AP_SOURCE_PATH_BINDING_REJECTED'
}
Check 'deployment-approval-grant-entry-and-authorization-mix-rejected' {
    foreach($field in @('deploymentId','approvalId','grantSha256','publicationEntrySha256','authorizationReference')){$m=Clone $manifest;$m.$field='WRONG';Reject {Assert-APManifest $m $grant $entrySha $authorization} 'AP_PUBLICATION_BINDING_REJECTED'}
    $g=Clone $grant;$g.deploymentId='WRONG';Reject {Assert-APManifest $manifest $g $entrySha $authorization} 'ACTIVATION_READBACK_CLAIM_BINDING_REJECTED'
}
Check 'owner-inheritance-untrusted-writer-and-reader-write-rejected' {
    foreach($sddl in @('O:SYG:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)','O:BAG:BAD:(A;;FA;;;SY)(A;;FA;;;BA)','O:BAG:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;WD)')){
        $m=Clone $manifest;$m.records[0].sourceSddl=$sddl;Reject {Assert-APManifest $m $grant $entrySha $authorization} ''
    }
    $acl=[Security.AccessControl.FileSecurity]::new();$acl.SetSecurityDescriptorSddlForm('O:BAG:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;'+$c.readbackSid+')');Reject {Assert-APSecurity $acl $true} 'AP_ACL_RIGHTS_REJECTED'
    $acl.SetSecurityDescriptorSddlForm('O:BAG:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;0x1200a9;;;'+$c.readbackSid+')');Assert-APSecurity $acl $true
}
Check 'parent-security-and-extra-custody-writer-rejected' {
    $m=Clone $manifest;$m.records[1].sourceParentSddl+='(A;;FA;;;WD)';Reject {Assert-APManifest $m $grant $entrySha $authorization} 'ACTIVATION_READBACK_UNTRUSTED_WRITER'
    $m=Clone $manifest;$m.records[0].sourceParentSddl=$m.records[0].sourceParentSddl.Replace('D:P','D:');Reject {Assert-APManifest $m $grant $entrySha $authorization} 'AP_SOURCE_PARENT_REJECTED'
}
Check 'reparse-canonical-and-alternate-stream-rejected' {
    Reject {Assert-ReadbackPath 'D:\temporary\..\redirected'} 'ACTIVATION_READBACK_CANONICAL_PATH_REQUIRED'
    Reject {Assert-ReadbackPath 'D:\temporary:stream'} ''
    function Get-Item {[CmdletBinding()]param([string]$LiteralPath,[switch]$Force) [pscustomobject]@{Attributes=[IO.FileAttributes]::ReparsePoint}}
    try{Reject {Assert-ReadbackPath 'D:\fixed'} 'ACTIVATION_READBACK_REPARSE_REJECTED'}finally{Remove-Item -LiteralPath Function:Get-Item}
}
Check 'protected-input-content-pin-rejects-before-use' {
    Reject {Read-APBootstrapPin ($c.taskRoot+'\INDEPENDENT_ACTIVATION_READBACK.ps1') ('0'*64)} 'AP_DEPENDENCY_HASH_REJECTED'
}
Check 'record-content-and-reader-anomalies-rejected' {
    $m=Clone $manifest;$r=Clone $result;$r.installAuthorized=$true;$raw=$utf8.GetBytes(($r|ConvertTo-Json -Compress));$m.records[2].rawBytesBase64=[Convert]::ToBase64String($raw);$m.records[2].rawByteLength=$raw.Length;$m.records[2].sha256=Get-APHash $raw
    Reject {Assert-APManifest $m $grant $entrySha $authorization} 'ACTIVATION_READBACK_CUSTODY_RESULT_REJECTED'
    $m=Clone $manifest;$m.records=@($m.records[1],$m.records[0],$m.records[2]);Reject {Assert-APManifest $m $grant $entrySha $authorization} 'AP_SOURCE_PATH_BINDING_REJECTED'
    Reject {Read-BootstrapJson ($utf8.GetBytes('{"schema":1,"Schema":2}'))} ''
    $m=Clone $manifest;$m.observedThroughUtc='2000-01-01T00:00:00Z';Reject {Assert-APManifest $m $grant $entrySha $authorization} 'AP_OBSERVATION_TIME_REJECTED'
}
function Transaction([string]$Fault){
    $path=Join-Path $root ([Guid]::NewGuid().ToString('N')+'.json');$state=@{stream=$null;error=$null;writes=0}
    try{
        Invoke-APCreateNewTransaction {$state.stream=[IO.File]::Open($path,[IO.FileMode]::CreateNew,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)} {
            $state.writes++;$data=$utf8.GetBytes('{"fixture":true}');if($Fault -ceq 'PARTIAL'){$state.stream.Write($data,0,3);throw 'AP_TEST_PARTIAL_WRITE'};$state.stream.Write($data,0,$data.Length)
        } {if($Fault -ceq 'FLUSH'){throw 'AP_TEST_FLUSH_FAILED'};$state.stream.Flush($true)} {if($Fault -ceq 'VERIFY'){throw 'AP_TEST_VERIFY_FAILED'}}
    }catch{$state.error=$_.Exception.Message}finally{if($null -ne $state.stream){$state.stream.Dispose()}}
    [pscustomobject]@{path=$path;state=$state}
}
Check 'ordinary-create-new-success-and-existing-target-never-overwritten' {
    $r=Transaction '';Need-AP ($null -eq $r.state.error -and $r.state.writes -eq 1) 'AP_TEST_SUCCESS_FAILED'
    $before=Get-APHash ([IO.File]::ReadAllBytes($r.path));$attempt=@{writes=0}
    Reject {Invoke-APCreateNewTransaction {$h=[IO.File]::Open($r.path,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None);$h.Dispose()} {$attempt.writes++} {} {}} ''
    Need-AP ($attempt.writes -eq 0 -and (Get-APHash ([IO.File]::ReadAllBytes($r.path))) -ceq $before) 'AP_TEST_OVERWRITE_OR_RETRY'
}
Check 'partial-write-flush-and-verify-failure-retain-first-error-and-target' {
    foreach($fault in @('PARTIAL','FLUSH','VERIFY')){
        $r=Transaction $fault;Need-AP ($null -ne $r.state.error -and [IO.File]::Exists($r.path) -and $r.state.writes -eq 1) 'AP_TEST_FAILURE_NOT_PRESERVED'
        if($fault -ceq 'PARTIAL'){Need-AP ((Get-Item -LiteralPath $r.path).Length -eq 3 -and $r.state.error -ceq 'AP_TEST_PARTIAL_WRITE') 'AP_TEST_PARTIAL_NOT_PRESERVED'}
    }
}
Check 'static-fixed-io-no-private-key-acl-update-claim-consumption-or-production-dispatch' {
    $text=[IO.File]::ReadAllText($source)
    Need-AP ($text -notmatch '(?i)Set-Acl|SetAccessControl|SignData|GetRSAPrivateKey|Remove-Item|Invoke-FixedConsumerActivation|Invoke-CauseTrailReusableControllerInstallation') 'AP_TEST_FORBIDDEN_PRODUCTION_OPERATION'
    Need-AP ($text -match 'FileMode\]::CreateNew' -and $text -match 'SafeFileHandle' -and $text -match 'SOURCE_BYTES_OBSERVED_AT_PUBLICATION_NOT_ACTIVATION_TIME_ATTESTATION') 'AP_TEST_FIXED_CONTRACT_MISSING'
}
foreach($handle in $handles){$handle.Dispose()}
$failed=@($cases|Where-Object {$_.status -cne 'PASS_OFFLINE'})
$summary=[ordered]@{status=$(if($failed.Count){'FAIL_OFFLINE'}else{'PASS_OFFLINE'});passed=$cases.Count-$failed.Count;total=$cases.Count;cases=$cases.ToArray();entry=$source;entrySha256=$entrySha;testSha256=(Get-APHash ([IO.File]::ReadAllBytes($PSCommandPath)));powerShellVersion=$PSVersionTable.PSVersion.ToString();protectedReads=0;protectedWrites=0;productionKeyCalls=0;claimsConsumed=0;productionEntryExecuted=$false;limitations='Actual AST functions, security descriptor objects, pinned ordinary dependencies, and ordinary CreateNew fault injection. No production token, source evidence, ACL application, or publication executed.'}
$bytes=$utf8.GetBytes(($summary|ConvertTo-Json -Depth 10)+[Environment]::NewLine);$resultPath=Join-Path $root 'TEST_RESULT.json';$output=[IO.File]::Open($resultPath,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None);try{$output.Write($bytes,0,$bytes.Length);$output.Flush($true)}finally{$output.Dispose()}
$summary|ConvertTo-Json -Depth 10
if($failed.Count){exit 1}
