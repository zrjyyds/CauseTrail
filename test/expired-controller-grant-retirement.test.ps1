# Only ordinary fixtures and isolated in-memory RSA. Never calls the public EXECUTE entry.
[CmdletBinding()]
param([string]$OutputRoot='D:\MiniCode\minicode-reproduction\outputs\causetrail-e2e-blockers-20261111',[switch]$SecurityRegressionOnly)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$script:RetirementUtf8=[Text.UTF8Encoding]::new($false,$true)
$source=Join-Path (Split-Path -Parent $PSScriptRoot) 'scripts\Invoke-CauseTrailExpiredControllerGrantRetirement.ps1'
$tokens=$null;$errors=$null;$ast=[Management.Automation.Language.Parser]::ParseFile($source,[ref]$tokens,[ref]$errors)
if(@($errors).Count){throw 'RETIREMENT_SOURCE_AST_FAILED'}
foreach($node in $ast.FindAll({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst]},$false)){. ([scriptblock]::Create($node.Extent.Text))}
$fixed=Get-RetirementContract
$bootstrap=[IO.File]::ReadAllBytes((Join-Path $fixed.planRoot 'bootstrap-source\Invoke-DockerJointAdmissionBootstrap.ps1'))
. Import-RetirementFunctions $bootstrap @('Require-Bootstrap','Get-BootstrapHash','Read-BootstrapJson','Read-BootstrapSignedPayload','ConvertTo-BootstrapComparable')
$script:BootstrapUtf8=$script:RetirementUtf8
$activation=[IO.File]::ReadAllBytes('D:\MiniCode\minicode-reproduction\outputs\causetrail-bootstrap-consumer-activation-20261110\activation-entry\Invoke-CauseTrailBootstrapReplacementConsumerActivation.ps1')
. Import-RetirementFunctions $activation @('Require-Activation','Get-ActivationContract','Assert-ActivationIdentity','Assert-ActivationAbsent','Assert-ActivationNoReparse')
$run=Join-Path $OutputRoot ('retirement-fixture-'+[Guid]::NewGuid().ToString('N'));$null=[IO.Directory]::CreateDirectory($run)
$cases=[Collections.Generic.List[object]]::new()
function Need([bool]$Ok,[string]$Code){if(-not $Ok){throw $Code}}
function Check([string]$Name,[scriptblock]$Body){if($SecurityRegressionOnly -and $Name -cnotmatch '^(production-sddl-|acl-owner-inheritance-and-untrusted-writer-rejected$)'){return};try{& $Body;$cases.Add(@{name=$Name;status='PASS_OFFLINE'})}catch{$cases.Add(@{name=$Name;status='FAIL_OFFLINE';code=$_.Exception.Message})}}
function Reject([scriptblock]$Body,[string]$Code){$caught=$null;try{$null=& $Body}catch{$caught=$_};Need ($null -ne $caught) 'EXPECTED_REJECTION';if($Code){Need ($caught.Exception.Message -ceq $Code) ('WRONG_ERROR_'+$caught.Exception.Message)}}
function Clone($Value){$Value|ConvertTo-Json -Depth 20 -Compress|ConvertFrom-Json}
$rsa=[Security.Cryptography.RSACng]::new(3072)
$public=$rsa.ExportParameters($false)
$policy=[pscustomobject]@{keyId='isolated-rsa';hostId='test-host';maintenanceSid=$fixed.maintenanceSid;approverSid=$fixed.approverSid;publicKey=[pscustomobject]@{modulus=[Convert]::ToBase64String($public.Modulus);exponent=[Convert]::ToBase64String($public.Exponent)}}
$policy|Add-Member NoteProperty publicKeySha256 (Get-RetirementHash ($script:RetirementUtf8.GetBytes('CAUSETRAIL_MAINTENANCE_RSA_SHA256_V1'+[char]10+$policy.publicKey.modulus+[char]10+$policy.publicKey.exponent)))
$request=Get-Content -LiteralPath (Join-Path $fixed.planRoot 'stable-review-package\installation-request.json') -Raw|ConvertFrom-Json
$old=[pscustomobject][ordered]@{purpose='CAUSETRAIL_HOST_MAINTENANCE_V1';environment='PRODUCTION';approvalId=('1'*32);keyId=$policy.keyId;hostId=$policy.hostId;maintenanceSid=$fixed.maintenanceSid;operation='DEPLOY_FROZEN_REUSABLE_CONTROLLER_V1';maxUses=1;retries=0;roleStarts=0;paidRequests=0;requestDigest=$fixed.requestDigest;installationRequest=$request;issuedAt='2026-11-10T08:00:00Z';expiresAt='2026-11-10T12:00:00Z'}
$now=[DateTimeOffset]::Parse('2026-11-11T04:00:00Z')
function Envelope($Value){$b=$script:RetirementUtf8.GetBytes(($Value|ConvertTo-Json -Depth 20 -Compress));$sig=$rsa.SignData($b,[Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1);$script:RetirementUtf8.GetBytes((@{schema='causetrail.maintenance.grant.v1';payloadBase64=[Convert]::ToBase64String($b);signatureBase64=[Convert]::ToBase64String($sig)}|ConvertTo-Json -Compress))}
$oldBytes=Envelope $old;$payload=Clone $fixed;$sddl='O:BAG:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)';$self=Get-RetirementHash ([IO.File]::ReadAllBytes($source))
foreach($p in @{entrySha256=$self;keyId=$policy.keyId;hostId=$policy.hostId;approvalId=('2'*32);issuedAt='2026-11-11T03:00:00Z';expiresAt='2026-11-11T05:00:00Z';oldGrantSha256=(Get-RetirementHash $oldBytes);oldGrantSddl=$sddl;approvalsSddl=$sddl;stateSddl=$sddl;readbackEvidenceSha256=('b'*64)}.GetEnumerator()){ $payload|Add-Member NoteProperty $p.Key $p.Value }
function Transaction([string]$Fault){
    $dir=Join-Path $run ([Guid]::NewGuid().ToString('N'));$null=[IO.Directory]::CreateDirectory($dir);$sourceFile=Join-Path $dir 'grant.json';$claimFile=Join-Path $dir 'claim.json'
    [IO.File]::WriteAllBytes($sourceFile,$oldBytes)
    $state=@{checks=0;retireAttempts=0;error=$null;result=$null}
    $revalidate={ $state.checks++;if($Fault -ceq 'CLAIM_STATE'){throw 'RETIREMENT_TEST_CONSUMED'};if($Fault -ceq 'EXPIRES_AFTER_ARCHIVE' -and $state.checks -eq 2){throw 'RETIREMENT_AUTHORIZATION_EXPIRED'} }
    $claim={ $h=[IO.File]::Open($claimFile,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None);$h.Dispose();if($Fault -ceq 'PARTIAL_CLAIM'){throw 'RETIREMENT_TEST_CLAIM_IO'} }
    $save={param($name,$bytes) if($Fault -ceq 'ARCHIVE_IO' -and $name -ceq 'old-grant.raw.json'){throw 'RETIREMENT_TEST_ARCHIVE_IO'};if($Fault -ceq 'SECONDARY' -and $name -ceq 'first-error.json'){throw 'RETIREMENT_TEST_SECONDARY'};$h=[IO.File]::Open((Join-Path $dir $name),[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None);try{$h.Write($bytes,0,$bytes.Length);$h.Flush($true)}finally{$h.Dispose()}}
    $archive={if($Fault -ceq 'ARCHIVE_READBACK'){throw 'RETIREMENT_ARCHIVE_READBACK_FAILED'};Need ((Get-RetirementHash ([IO.File]::ReadAllBytes((Join-Path $dir 'old-grant.raw.json')))) -ceq (Get-RetirementHash $oldBytes)) 'ARCHIVE_BYTES'}
    $retire={ $state.retireAttempts++;if($Fault -cin @('DELETE_IO','SECONDARY')){throw 'RETIREMENT_TEST_LOCKED_OBJECT_IO'};$h=[CauseTrailExpiredGrantRetirementV1]::Open($sourceFile);try{[CauseTrailExpiredGrantRetirementV1]::MarkDelete($h)}finally{$h.Dispose()} }
    $absent={if($Fault -ceq 'ABSENCE_UNKNOWN'){throw 'RETIREMENT_TEST_QUERY_DENIED'};Need (-not [IO.File]::Exists($sourceFile)) 'SOURCE_STILL_EXISTS'}
    try{$state.result=Invoke-RetirementTransaction $oldBytes $revalidate $claim $save $archive $retire $absent}catch{$state.error=$_}
    @{state=$state;dir=$dir;source=$sourceFile;claim=$claimFile}
}
Initialize-RetirementNative
try{
    Check 'actual-rsa-original-byte-envelope-and-expired-install-scope' {Assert-RetirementOldGrant (Read-RetirementEnvelopePayload $oldBytes $policy) $policy $request $now;$null=Assert-RetirementScope (Read-RetirementEnvelopePayload (Envelope $payload) $policy) $policy $self $now}
    Check 'unexpired-or-different-request-grant-rejected' {$v=Clone $old;$v.expiresAt='2026-11-12T00:00:00Z';Reject {Assert-RetirementOldGrant $v $policy $request $now} 'RETIREMENT_OLD_GRANT_NOT_EXPIRED';$v=Clone $old;$v.requestDigest=('c'*64);Reject {Assert-RetirementOldGrant $v $policy $request $now} 'RETIREMENT_OLD_GRANT_SCOPE_REJECTED'}
    Check 'tampered-signature-rejected' {$e=$script:RetirementUtf8.GetString($oldBytes)|ConvertFrom-Json;$sig=[Convert]::FromBase64String($e.signatureBase64);$sig[0]=$sig[0] -bxor 1;$e.signatureBase64=[Convert]::ToBase64String($sig);Reject {Read-RetirementEnvelopePayload ($script:RetirementUtf8.GetBytes(($e|ConvertTo-Json -Compress))) $policy} 'BOOTSTRAP_RSA_REJECTED'}
    Check 'different-code-target-expiry-or-purpose-rejected' {foreach($field in @('entrySha256','oldGrantPath','purpose','expiresAt')){$v=Clone $payload;if($field -ceq 'entrySha256'){$v.$field=('e'*64)}elseif($field -ceq 'expiresAt'){$v.$field='2026-11-11T02:00:00Z'}else{$v.$field='OTHER'};Reject {Assert-RetirementScope $v $policy $self $now} ''}}
    Check 'wrong-sid-or-high-token-rejected' {foreach($v in @(@{sid=$fixed.approverSid;elevated=$true;integritySid='S-1-16-12288';restorePrivilegePresent=$true},@{sid=$fixed.maintenanceSid;elevated=$false;integritySid='S-1-16-8192';restorePrivilegePresent=$true})){Reject {Assert-ActivationIdentity ([pscustomobject]$v)} 'ACTIVATION_IDENTITY_REJECTED'}}
    Check 'ordinary-native-archive-before-handle-delete-and-single-consumption' {$r=Transaction '';Need ($null -eq $r.state.error -and $r.state.retireAttempts -eq 1 -and [IO.File]::Exists($r.claim) -and -not [IO.File]::Exists($r.source)) 'NORMAL_TRANSACTION';Reject {$h=[IO.File]::Open($r.claim,[IO.FileMode]::CreateNew);$h.Dispose()} ''}
    Check 'archive-write-or-readback-failure-never-retires-original' {foreach($f in @('ARCHIVE_IO','ARCHIVE_READBACK')){$r=Transaction $f;Need ($null -ne $r.state.error -and $r.state.retireAttempts -eq 0 -and [IO.File]::Exists($r.source) -and [IO.File]::Exists($r.claim)) 'UNARCHIVED_RETIREMENT'}}
    Check 'claim-consumed-or-partial-claim-never-retires' {foreach($f in @('CLAIM_STATE','PARTIAL_CLAIM')){$r=Transaction $f;Need ($null -ne $r.state.error -and $r.state.retireAttempts -eq 0 -and [IO.File]::Exists($r.source)) 'CLAIM_FAILURE'}}
    Check 'expiry-between-archive-and-delete-stops' {$r=Transaction 'EXPIRES_AFTER_ARCHIVE';Need ($null -ne $r.state.error -and $r.state.retireAttempts -eq 0 -and [IO.File]::Exists($r.source)) 'LATE_EXPIRY'}
    Check 'delete-or-postdelete-query-failure-retains-archive-and-claim' {foreach($f in @('DELETE_IO','ABSENCE_UNKNOWN')){$r=Transaction $f;Need ($null -ne $r.state.error -and [IO.File]::Exists($r.claim) -and [IO.File]::Exists((Join-Path $r.dir 'old-grant.raw.json'))) 'UNKNOWN_STATE_LOST'}}
    Check 'secondary-evidence-failure-keeps-first-error' {$r=Transaction 'SECONDARY';Need ($r.state.error.Exception.Message -ceq 'RETIREMENT_TEST_LOCKED_OBJECT_IO') 'FIRST_ERROR_REPLACED'}
    Check 'acl-owner-inheritance-and-untrusted-writer-rejected' {$acl=[Security.AccessControl.FileSecurity]::new();$acl.SetSecurityDescriptorSddlForm($sddl);Assert-RetirementSecurity $acl $sddl;Reject {Assert-RetirementSecurity $acl ($sddl+'(A;;FA;;;WD)')} 'RETIREMENT_ACL_PIN_REJECTED';$acl.SetSecurityDescriptorSddlForm($sddl+'(A;;FA;;;WD)');$canonical=$acl.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]'Owner,Group,Access');Reject {Assert-RetirementSecurity $acl $canonical} 'RETIREMENT_UNAPPROVED_WRITER'}
    $readbackPath='D:\MiniCode\minicode-reproduction\outputs\causetrail-e2e-blockers-20261111\OLD_CONTROLLER_GRANT_READBACK.json'
    Need ((Get-FileHash -LiteralPath $readbackPath -Algorithm SHA256).Hash.ToLowerInvariant() -ceq '26195d1abf5d57d9119bd54a8ca69dc07d585b52e6f44a79d65fab3eb9b6d5f6') 'PRODUCTION_READBACK_RAW_PIN'
    $actual=Get-Content -LiteralPath $readbackPath -Raw|ConvertFrom-Json
    Check 'production-sddl-inherited-old-grant-and-protected-parents-pass' {
        foreach($name in @('oldGrantSddl','approvalsSddl','stateSddl')){
            $acl=if($name -ceq 'oldGrantSddl'){[Security.AccessControl.FileSecurity]::new()}else{[Security.AccessControl.DirectorySecurity]::new()};$acl.SetSecurityDescriptorSddlForm($actual.$name)
            $writers=if($name -ceq 'stateSddl'){@()}else{@($fixed.approverSid)}
            Assert-RetirementSecurity $acl $actual.$name $writers ($name -cne 'oldGrantSddl')
        }
    }
    Check 'production-sddl-wrong-inheritance-rejected-even-with-exact-pin' {
        foreach($name in @('oldGrantSddl','approvalsSddl','stateSddl')){
            $acl=if($name -ceq 'oldGrantSddl'){[Security.AccessControl.FileSecurity]::new()}else{[Security.AccessControl.DirectorySecurity]::new()};$acl.SetSecurityDescriptorSddlForm($actual.$name)
            $writers=if($name -ceq 'stateSddl'){@()}else{@($fixed.approverSid)}
            Reject {Assert-RetirementSecurity $acl $actual.$name $writers ($name -ceq 'oldGrantSddl')} 'RETIREMENT_OWNER_OR_INHERITANCE_REJECTED'
            $acl.SetAccessRuleProtection(($name -ceq 'oldGrantSddl'),$true)
            $changed=$acl.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]'Owner,Group,Access')
            Reject {Assert-RetirementSecurity $acl $changed $writers ($name -cne 'oldGrantSddl')} 'RETIREMENT_OWNER_OR_INHERITANCE_REJECTED'
        }
    }
    Check 'production-sddl-drift-owner-and-dangerous-writer-rejected' {
        $acl=[Security.AccessControl.FileSecurity]::new();$acl.SetSecurityDescriptorSddlForm($actual.oldGrantSddl+'(A;ID;FA;;;WD)')
        Reject {Assert-RetirementSecurity $acl $actual.oldGrantSddl @($fixed.approverSid) $false} 'RETIREMENT_ACL_PIN_REJECTED'
        $changed=$acl.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]'Owner,Group,Access')
        Reject {Assert-RetirementSecurity $acl $changed @($fixed.approverSid) $false} 'RETIREMENT_UNAPPROVED_WRITER'
        $acl.SetSecurityDescriptorSddlForm($actual.oldGrantSddl);$acl.SetOwner([Security.Principal.SecurityIdentifier]::new('S-1-1-0'))
        $changed=$acl.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]'Owner,Group,Access')
        Reject {Assert-RetirementSecurity $acl $changed @($fixed.approverSid) $false} 'RETIREMENT_OWNER_OR_INHERITANCE_REJECTED'
    }
    Check 'production-sddl-runtime-callers-pin-object-specific-inheritance' {
        $text=[IO.File]::ReadAllText($source)
        foreach($line in @('Assert-RetirementSecurity ($oldHandle.GetAccessControl()) $grant.oldGrantSddl @($fixed.approverSid) $false','Assert-RetirementSecurity (Get-Acl -LiteralPath $approvals -ErrorAction Stop) $grant.approvalsSddl @($fixed.approverSid) $true','Assert-RetirementSecurity (Get-Acl -LiteralPath $state -ErrorAction Stop) $grant.stateSddl @() $true')){Need $text.Contains($line) 'OBJECT_INHERITANCE_CALLSITE_CHANGED'}
    }
    Check 'nested-absence-is-proven-and-query-denial-is-not-absence' {Assert-RetirementAbsentPath (Join-Path $run 'missing-parent\missing-leaf');function Get-Item {throw [UnauthorizedAccessException]::new('fixture')};Reject {Assert-RetirementAbsentPath (Join-Path $run 'missing')} '';Remove-Item Function:\Get-Item}
    Check 'public-parameters-cannot-select-target-key-policy-or-claim' {Need ((($ast.ParamBlock.Parameters|ForEach-Object {$_.Name.VariablePath.UserPath}) -join ',') -ceq 'Mode,GrantFile,ApprovedEntrySha256,AcknowledgeExplicitConfigurationMaintenanceAuthorization,ExplicitAuthorizationReference') 'PUBLIC_PATH_OVERRIDE'}
}finally{$rsa.Dispose()}
$result=@{status=$(if(@($cases|Where-Object {$_.status -ceq 'FAIL_OFFLINE'}).Count){'FAIL_OFFLINE'}else{'PASS_OFFLINE'});cases=$cases;sourceSha256=$self;scope='ORDINARY_FIXTURES_AND_ISOLATED_RSA_ONLY';protectedOperations=0;productionKeyCalls=0;createdAt=[DateTimeOffset]::UtcNow.ToString('o')}
$path=Join-Path $run 'CHECK_RESULTS.json';[IO.File]::WriteAllText($path,($result|ConvertTo-Json -Depth 8),$script:RetirementUtf8)
$result|ConvertTo-Json -Depth 8
if($result.status -ceq 'FAIL_OFFLINE'){exit 1}
