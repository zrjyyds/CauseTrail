# Offline-only contract and transaction faults. No protected entry or key is invoked.
[CmdletBinding()]
param([string]$OutputRoot='D:\MiniCode\minicode-reproduction\outputs\causetrail-bootstrap-entry-replacement-20261110')
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$script:TestUtf8=[Text.UTF8Encoding]::new($false,$true)
$script:ReplacementUtf8=$script:TestUtf8
$script:BootstrapUtf8=$script:TestUtf8
$consumer=Join-Path (Split-Path -Parent $PSScriptRoot) 'scripts\Invoke-CauseTrailBootstrapEntryReplacement.ps1'
$runRoot=Join-Path $OutputRoot ('entry-replacement-fixture-'+[Guid]::NewGuid().ToString('N'))
$null=[IO.Directory]::CreateDirectory($runRoot)
$script:Cases=[Collections.Generic.List[object]]::new()
$rsa=$null;$wrongKey=$null
function Require-Test([bool]$Ok,[string]$Code){if(-not $Ok){throw $Code}}
function Hash-Test([byte[]]$Bytes){$h=[Security.Cryptography.SHA256]::Create();try{([BitConverter]::ToString($h.ComputeHash($Bytes))).Replace('-','').ToLowerInvariant()}finally{$h.Dispose()}}
function Import-TestFunctions([string]$Path,[string[]]$Names){
    $tokens=$null;$errors=$null
    $ast=[Management.Automation.Language.Parser]::ParseFile($Path,[ref]$tokens,[ref]$errors)
    Require-Test (@($errors).Count -eq 0) 'TEST_SOURCE_PARSE_FAILED'
    foreach($name in $Names){
        $nodes=@($ast.FindAll({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $name},$false))
        Require-Test ($nodes.Count -eq 1) ('TEST_FUNCTION_NOT_UNIQUE_'+$name)
        $text=$nodes[0].Extent.Text -replace ('^function\s+'+[regex]::Escape($name)+'\b'),('function script:'+$name)
        . ([scriptblock]::Create($text))
    }
    $ast
}
function Check-Test([string]$Name,[scriptblock]$Body){
    try{& $Body;$script:Cases.Add([ordered]@{name=$Name;status='PASS_OFFLINE'})}
    catch{$script:Cases.Add([ordered]@{name=$Name;status='FAIL_OFFLINE';code=$_.Exception.Message})}
}
function Reject-Test([scriptblock]$Body,[string]$Expected=''){
    $failure=$null;try{$null=& $Body}catch{$failure=$_}
    Require-Test ($null -ne $failure) 'TEST_EXPECTED_REJECTION_NOT_OBSERVED'
    if($Expected){Require-Test ($failure.Exception.Message -ceq $Expected) ('TEST_WRONG_REJECTION_'+$failure.Exception.Message)}
}
function Clone-Test($Object){$Object|ConvertTo-Json -Depth 30 -Compress|ConvertFrom-Json}
function Envelope-Test($Payload,$Key){
    $bytes=$script:TestUtf8.GetBytes(($Payload|ConvertTo-Json -Depth 30 -Compress))
    $signature=$Key.SignData($bytes,[Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1)
    [pscustomobject]@{schema='causetrail.maintenance.grant.v1';payloadBase64=[Convert]::ToBase64String($bytes);signatureBase64=[Convert]::ToBase64String($signature)}
}
function Invoke-TestChild([string]$Mode){
    $info=[Diagnostics.ProcessStartInfo]::new();$info.FileName='C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
    $info.Arguments='-NoLogo -NoProfile -NonInteractive -File "'+$consumer+'" -Mode '+$Mode
    $info.UseShellExecute=$false;$info.CreateNoWindow=$true;$info.RedirectStandardOutput=$true;$info.RedirectStandardError=$true
    $p=[Diagnostics.Process]::new();$p.StartInfo=$info
    try{
        Require-Test ($p.Start()) 'TEST_CHILD_START_FAILED'
        $stdout=$p.StandardOutput.ReadToEndAsync();$stderr=$p.StandardError.ReadToEndAsync()
        if(-not $p.WaitForExit(15000)){try{$p.Kill()}catch{};throw 'TEST_CHILD_TIMEOUT_STATE_UNKNOWN'}
        Require-Test ($stdout.Wait(3000) -and $stderr.Wait(3000)) 'TEST_CHILD_PIPE_TIMEOUT'
        [pscustomobject]@{exitCode=$p.ExitCode;stdout=$stdout.Result;stderr=$stderr.Result}
    }finally{$p.Dispose()}
}
function Transaction-Test([string]$Name,[string]$Fault=''){
    $root=Join-Path $runRoot $Name;$null=[IO.Directory]::CreateDirectory($root)
    $oldPolicy=$script:TestUtf8.GetBytes('{"enabled":true,"unchanged":"same"}')
    $disabled=$script:TestUtf8.GetBytes('{"enabled":false,"unchanged":"same"}')
    $oldEntry=$script:TestUtf8.GetBytes('OLD_FIXED_ENTRY');$newEntry=$script:TestUtf8.GetBytes('NEW_FIXED_ENTRY')
    $policyPath=Join-Path $root 'policy.json';$entryPath=Join-Path $root 'entry.ps1';$claimPath=Join-Path $root 'claim.json'
    [IO.File]::WriteAllBytes($policyPath,$oldPolicy);[IO.File]::WriteAllBytes($entryPath,$oldEntry)
    $policyHandle=[IO.File]::Open($policyPath,[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
    $entryHandle=[IO.File]::Open($entryPath,[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
    $state=[pscustomobject]@{events=[Collections.Generic.List[string]]::new();evidence=@{};revalidations=0;claims=0;securityChecks=0;error=$null;result=$null}
    try{
        $create={
            $state.events.Add('CLAIM_ATTEMPT');$s=[IO.File]::Open($claimPath,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
            try{$b=$script:TestUtf8.GetBytes('CONSUMED_NO_RETRY');$s.Write($b,0,$b.Length);$s.Flush($true);$state.claims++}finally{$s.Dispose()}
            if($Fault -ceq 'CLAIM_CALLBACK_AFTER_DURABLE_WRITE'){throw 'REPLACEMENT_INJECTED_CUSTODY_FAILURE'}
        }
        $save={param($name,$bytes)
            $state.events.Add('SAVE_'+$name)
            if($Fault -ceq 'EVIDENCE_BEFORE_DISABLE' -and $name -ceq 'old-bootstrap.raw.ps1'){throw 'REPLACEMENT_INJECTED_EVIDENCE_FAILURE'}
            if($Fault -ceq 'SECONDARY_EVIDENCE_FAILURE' -and $name -ceq 'first-error.json'){throw 'REPLACEMENT_INJECTED_SECONDARY_FAILURE'}
            if($state.evidence.ContainsKey($name)){throw 'REPLACEMENT_DUPLICATE_EVIDENCE'}
            $state.evidence[$name]=[byte[]]$bytes.Clone()
        }
        $revalidate={
            $state.revalidations++;$state.events.Add('REVALIDATE_'+$state.revalidations)
            if(($Fault -ceq 'BEFORE_CLAIM' -and $state.revalidations -eq 1) -or ($Fault -cin @('AFTER_DISABLE','SECONDARY_EVIDENCE_FAILURE') -and $state.revalidations -eq 2) -or ($Fault -ceq 'BEFORE_RESTORE' -and $state.revalidations -eq 3)){throw 'REPLACEMENT_INJECTED_FIRST_FAILURE'}
        }
        $security={
            $state.securityChecks++;$state.events.Add('SECURITY_'+$state.securityChecks)
            if($Fault -ceq 'SECURITY_AFTER_TARGET_WRITE'){throw 'REPLACEMENT_INJECTED_SECURITY_FAILURE'}
        }
        try{$state.result=Invoke-ReplacementTransaction $policyHandle $entryHandle $oldPolicy $disabled $oldEntry $newEntry $create $save $revalidate $security}catch{$state.error=$_}
        $policyBytes=Read-ReplacementHandle $policyHandle;$entryBytes=Read-ReplacementHandle $entryHandle
    }finally{$entryHandle.Dispose();$policyHandle.Dispose()}
    [pscustomobject]@{state=$state;policy=$policyBytes;entry=$entryBytes;oldPolicy=$oldPolicy;disabled=$disabled;oldEntry=$oldEntry;newEntry=$newEntry;claimPath=$claimPath;root=$root}
}
try{
    $sourceBefore=Hash-Test ([IO.File]::ReadAllBytes($consumer))
    $ast=Import-TestFunctions $consumer @('Require-Replacement','Get-ReplacementHash','Get-ReplacementContract','Assert-ReplacementIdentity','Assert-ReplacementScope','Get-ReplacementSecurityPin','Assert-ReplacementSecurity','Read-ReplacementHandle','Set-ReplacementHandle','Assert-ReplacementAbsent','Invoke-ReplacementTransaction')
    $fixed=Get-ReplacementContract
    Require-Test ((Hash-Test ([IO.File]::ReadAllBytes($fixed.source))) -ceq $fixed.newSha256) 'TEST_NEW_BOOTSTRAP_PIN_REQUIRED'
    $null=Import-TestFunctions $fixed.source @('Require-Bootstrap','Get-BootstrapHash','Read-BootstrapJson','Read-BootstrapSignedPayload')
    $policy=[IO.File]::ReadAllText((Join-Path $fixed.planRoot 'inputs\old-maintenance-policy.raw.json'))|ConvertFrom-Json
    $now=[DateTimeOffset]::UtcNow
    $payload=Clone-Test $fixed
    foreach($p in ([ordered]@{consumerSha256=$sourceBefore;keyId=$policy.keyId;hostId=$policy.hostId;approvalId=('a'*32);issuedAt=$now.AddMinutes(-1).ToString('yyyy-MM-ddTHH:mm:ss.fffZ');expiresAt=$now.AddHours(1).ToString('yyyy-MM-ddTHH:mm:ss.fffZ');expectedTargetSddl='O:BAG:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)';expectedParentSddl='O:BAG:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)';readbackEvidenceSha256=('b'*64)}).GetEnumerator()){Add-Member -InputObject $payload -NotePropertyName $p.Key -NotePropertyValue $p.Value}
    Check-Test 'exact-new-purpose-operation-and-fixed-scope-accepted' {$null=Assert-ReplacementScope $payload $policy $sourceBefore $now}
    Check-Test 'scope-rejects-old-install-purpose-and-operation' {
        foreach($field in @('purpose','operation')){$bad=Clone-Test $payload;$bad.$field=if($field -ceq 'purpose'){'DOCKER_JOINT_BOOTSTRAP_ONCE_V1'}else{'DEPLOY_FROZEN_REUSABLE_CONTROLLER_V1'};Reject-Test {Assert-ReplacementScope $bad $policy $sourceBefore $now} 'REPLACEMENT_FIXED_SCOPE_REJECTED'}
    }
    Check-Test 'scope-rejects-old-new-target-plan-consumer-or-budget-drift' {
        foreach($field in @('oldSha256','newSha256','planSha256','deploymentId','target','consumerSha256','policyTransition','disabledPolicySha256','claimPath','custodyPath','maxUses','retries')){
            $bad=Clone-Test $payload
            if($field -cin @('maxUses','retries')){$bad.$field=2}else{$bad.$field='WRONG'}
            Reject-Test {Assert-ReplacementScope $bad $policy $sourceBefore $now}
        }
    }
    Check-Test 'scope-rejects-expired-window-missing-evidence-or-acl' {
        $expired=Clone-Test $payload;$expired.expiresAt=$now.AddSeconds(-1).ToString('o');Reject-Test {Assert-ReplacementScope $expired $policy $sourceBefore $now} 'REPLACEMENT_GRANT_EXPIRED_OR_INVALID'
        $long=Clone-Test $payload;$long.expiresAt=$now.AddHours(9).ToString('o');Reject-Test {Assert-ReplacementScope $long $policy $sourceBefore $now} 'REPLACEMENT_GRANT_EXPIRED_OR_INVALID'
        $bad=Clone-Test $payload;$bad.readbackEvidenceSha256='';Reject-Test {Assert-ReplacementScope $bad $policy $sourceBefore $now} 'REPLACEMENT_APPROVAL_OR_EVIDENCE_REQUIRED'
        $bad=Clone-Test $payload;$bad.expectedTargetSddl='';Reject-Test {Assert-ReplacementScope $bad $policy $sourceBefore $now} 'REPLACEMENT_ACL_PIN_REQUIRED'
    }
    Check-Test 'identity-rejects-nonhigh-wrong-sid-or-missing-restore' {
        $good=[pscustomobject]@{sid=$fixed.maintenanceSid;elevated=$true;integritySid='S-1-16-12288';restorePrivilegePresent=$true}
        Assert-ReplacementIdentity $good
        foreach($field in @('sid','elevated','integritySid','restorePrivilegePresent')){$bad=Clone-Test $good;if($field -cin @('elevated','restorePrivilegePresent')){$bad.$field=$false}else{$bad.$field='WRONG'};Reject-Test {Assert-ReplacementIdentity $bad} 'REPLACEMENT_IDENTITY_REJECTED'}
    }
    $rsa=[Security.Cryptography.RSACng]::new(3072);$wrongKey=[Security.Cryptography.RSACng]::new(3072)
    Require-Test ($rsa.Key.IsEphemeral -and $wrongKey.Key.IsEphemeral) 'TEST_KEYS_MUST_BE_EPHEMERAL'
    $testPolicy=Clone-Test $policy;$public=$rsa.ExportParameters($false)
    $testPolicy.publicKey.modulus=[Convert]::ToBase64String($public.Modulus);$testPolicy.publicKey.exponent=[Convert]::ToBase64String($public.Exponent)
    $testPolicy.publicKeySha256=Hash-Test ($script:TestUtf8.GetBytes('CAUSETRAIL_MAINTENANCE_RSA_SHA256_V1'+[char]10+$testPolicy.publicKey.modulus+[char]10+$testPolicy.publicKey.exponent))
    Check-Test 'ephemeral-rsa3072-actual-frozen-raw-verifier-accepts-new-payload' {
        $envelope=Envelope-Test $payload $rsa;$verified=Read-BootstrapSignedPayload $envelope $testPolicy;$null=Assert-ReplacementScope $verified $testPolicy $sourceBefore $now
    }
    Check-Test 'real-rsa-verifier-rejects-wrong-key-and-tampered-original-bytes' {
        Reject-Test {Read-BootstrapSignedPayload (Envelope-Test $payload $wrongKey) $testPolicy} 'BOOTSTRAP_RSA_REJECTED'
        $envelope=Envelope-Test $payload $rsa;$envelope.payloadBase64=[Convert]::ToBase64String($script:TestUtf8.GetBytes('{}'));Reject-Test {Read-BootstrapSignedPayload $envelope $testPolicy} 'BOOTSTRAP_RSA_REJECTED'
    }
    Check-Test 'ordinary-entry-prepare-only-and-execute-fails-before-protected-read' {
        $prepared=Invoke-TestChild 'PREPARE';Require-Test ($prepared.exitCode -eq 0 -and $prepared.stderr -ceq '') 'TEST_PREPARE_CHILD_FAILED'
        $result=$prepared.stdout|ConvertFrom-Json
        Require-Test ($result.protectedReads -eq 0 -and $result.writes -eq 0 -and $result.signed -eq $false -and $result.productionApproval -eq $false) 'TEST_PREPARE_MUST_NOT_AUTHORIZE'
        $denied=Invoke-TestChild 'EXECUTE';Require-Test ($denied.exitCode -ne 0 -and $denied.stderr.Contains('REPLACEMENT_FIXED_PROTECTED_CONSUMER_REQUIRED')) 'TEST_ORDINARY_EXECUTE_MUST_REJECT'
    }
    Check-Test 'transaction-success-restores-only-original-policy-keeps-claim-and-requires-readback' {
        $r=Transaction-Test 'success';Require-Test ($null -eq $r.state.error -and $r.state.claims -eq 1) 'TEST_SUCCESS_TRANSACTION_FAILED'
        Require-Test ((Hash-Test $r.policy) -ceq (Hash-Test $r.oldPolicy) -and (Hash-Test $r.entry) -ceq (Hash-Test $r.newEntry)) 'TEST_SUCCESS_BYTES_WRONG'
        Require-Test ($r.state.result.state -ceq 'REPLACED_INDEPENDENT_READBACK_REQUIRED' -and $r.state.result.installAuthorized -eq $false -and [IO.File]::Exists($r.claimPath)) 'TEST_SUCCESS_MUST_KEEP_GATE'
    }
    Check-Test 'before-claim-failure-makes-no-persistent-change' {
        $r=Transaction-Test 'before-claim' 'BEFORE_CLAIM';Require-Test ($null -ne $r.state.error -and $r.state.claims -eq 0 -and -not [IO.File]::Exists($r.claimPath)) 'TEST_PRECLAIM_STATE_WRONG'
        Require-Test ((Hash-Test $r.policy) -ceq (Hash-Test $r.oldPolicy) -and (Hash-Test $r.entry) -ceq (Hash-Test $r.oldEntry)) 'TEST_PRECLAIM_CHANGED_BYTES'
    }
    Check-Test 'evidence-failure-after-claim-stops-before-disable-keeps-claim' {
        $r=Transaction-Test 'evidence-failure' 'EVIDENCE_BEFORE_DISABLE';Require-Test ($null -ne $r.state.error -and $r.state.claims -eq 1 -and [IO.File]::Exists($r.claimPath)) 'TEST_EVIDENCE_FAILURE_CLAIM_LOST'
        Require-Test ((Hash-Test $r.policy) -ceq (Hash-Test $r.oldPolicy) -and (Hash-Test $r.entry) -ceq (Hash-Test $r.oldEntry)) 'TEST_EVIDENCE_FAILURE_CHANGED_BYTES'
    }
    Check-Test 'partial-claim-callback-failure-preserves-consumption-and-freezes-first-error' {
        $r=Transaction-Test 'partial-claim' 'CLAIM_CALLBACK_AFTER_DURABLE_WRITE'
        Require-Test ($r.state.error.Exception.Message -ceq 'REPLACEMENT_INJECTED_CUSTODY_FAILURE' -and $r.state.claims -eq 1 -and [IO.File]::Exists($r.claimPath)) 'TEST_PARTIAL_CLAIM_STATE_LOST'
        Require-Test ((Hash-Test $r.policy) -ceq (Hash-Test $r.oldPolicy) -and (Hash-Test $r.entry) -ceq (Hash-Test $r.oldEntry) -and $r.state.evidence.ContainsKey('first-error.json')) 'TEST_PARTIAL_CLAIM_FIRST_ERROR_MISSING'
    }
    Check-Test 'after-disable-failure-keeps-disabled-policy-and-first-error' {
        $r=Transaction-Test 'disabled-failure' 'AFTER_DISABLE';Require-Test ($r.state.error.Exception.Message -ceq 'REPLACEMENT_INJECTED_FIRST_FAILURE' -and $r.state.claims -eq 1) 'TEST_FIRST_ERROR_LOST'
        Require-Test ((Hash-Test $r.policy) -ceq (Hash-Test $r.disabled) -and (Hash-Test $r.entry) -ceq (Hash-Test $r.oldEntry) -and $r.state.evidence.ContainsKey('first-error.json')) 'TEST_DISABLED_FAILURE_WRONG_STATE'
    }
    Check-Test 'acl-verification-failure-after-entry-write-never-restores-policy' {
        $r=Transaction-Test 'security-failure' 'SECURITY_AFTER_TARGET_WRITE';Require-Test ($r.state.error.Exception.Message -ceq 'REPLACEMENT_INJECTED_SECURITY_FAILURE') 'TEST_SECURITY_FIRST_ERROR_LOST'
        Require-Test ((Hash-Test $r.policy) -ceq (Hash-Test $r.disabled) -and (Hash-Test $r.entry) -ceq (Hash-Test $r.newEntry) -and [IO.File]::Exists($r.claimPath)) 'TEST_SECURITY_FAILURE_WRONG_STATE'
    }
    Check-Test 'expired-or-revoked-before-restore-keeps-new-entry-disabled-policy-and-claim' {
        $r=Transaction-Test 'before-restore' 'BEFORE_RESTORE';Require-Test ($null -ne $r.state.error -and (Hash-Test $r.policy) -ceq (Hash-Test $r.disabled) -and (Hash-Test $r.entry) -ceq (Hash-Test $r.newEntry) -and [IO.File]::Exists($r.claimPath)) 'TEST_BEFORE_RESTORE_WRONG_STATE'
    }
    Check-Test 'secondary-evidence-failure-does-not-cover-first-error' {
        $r=Transaction-Test 'secondary-failure' 'SECONDARY_EVIDENCE_FAILURE';Require-Test ($r.state.error.Exception.Message -ceq 'REPLACEMENT_INJECTED_FIRST_FAILURE' -and [IO.File]::Exists($r.claimPath) -and (Hash-Test $r.policy) -ceq (Hash-Test $r.disabled)) 'TEST_SECONDARY_COVERED_FIRST_ERROR'
    }
    Check-Test 'existing-claim-is-not-overwritten-or-replayed' {
        $path=Join-Path $runRoot 'already-consumed.json';[IO.File]::WriteAllText($path,'CONSUMED_NO_RETRY')
        Reject-Test {Assert-ReplacementAbsent $path} 'REPLACEMENT_EXISTING_STATE_STOP'
        Require-Test ([IO.File]::ReadAllText($path) -ceq 'CONSUMED_NO_RETRY') 'TEST_EXISTING_CLAIM_CHANGED'
    }
    Check-Test 'exclusive-file-handle-rejects-competing-open-without-overwrite' {
        $path=Join-Path $runRoot 'exclusive-existing-entry.ps1';[IO.File]::WriteAllText($path,'OLD_ENTRY')
        $h=[IO.File]::Open($path,[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
        try{Reject-Test {$other=[IO.File]::Open($path,[IO.FileMode]::Open,[IO.FileAccess]::Write,[IO.FileShare]::None);$other.Dispose()};Require-Test ($script:TestUtf8.GetString((Read-ReplacementHandle $h)) -ceq 'OLD_ENTRY') 'TEST_EXCLUSIVE_ENTRY_CHANGED'}finally{$h.Dispose()}
    }
    Check-Test 'state-query-read-failure-is-not-treated-as-absence' {Reject-Test {Assert-ReplacementAbsent (Join-Path (Join-Path $runRoot 'parent-does-not-exist') 'claim.json')}}
    Check-Test 'actual-security-helper-rejects-wrong-owner-and-untrusted-writer-offline-only' {
        $safe=[Security.AccessControl.FileSecurity]::new();$safe.SetSecurityDescriptorSddlForm('O:BAG:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)')
        Assert-ReplacementSecurity $safe (Get-ReplacementSecurityPin $safe)
        $bad=[Security.AccessControl.FileSecurity]::new();$bad.SetSecurityDescriptorSddlForm('O:BAG:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FW;;;BU)')
        Reject-Test {Assert-ReplacementSecurity $bad (Get-ReplacementSecurityPin $bad)} 'REPLACEMENT_UNTRUSTED_WRITER'
        Reject-Test {Assert-ReplacementSecurity $safe 'O:SYG:SYD:P(A;;FA;;;SY)'} 'REPLACEMENT_ACL_PIN_REJECTED'
    }
    $main=@($ast.FindAll({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq 'Invoke-FixedBootstrapReplacement'},$false))[0]
    $outerTry=@($main.FindAll({param($n) $n -is [Management.Automation.Language.TryStatementAst] -and $null -ne $n.Finally -and $n.Finally.Extent.Text.Contains('REPLACEMENT_SECONDARY_HANDLE_CLEANUP_FAILED')},$true))
    Require-Test ($outerTry.Count -eq 1 -and $outerTry[0].CatchClauses.Count -eq 1) 'TEST_PRODUCTION_CLEANUP_NOT_UNIQUE'
    $cleanupFixture=[scriptblock]::Create(@'
param($State,[bool]$WithPrimary)
$primary=$null
$entryHandle=[pscustomobject]@{state=$State;name='ENTRY';fail=$true}
$policyHandle=[pscustomobject]@{state=$State;name='POLICY';fail=$false}
$lock=[pscustomobject]@{state=$State;name='LOCK';fail=$false}
foreach($handle in @($entryHandle,$policyHandle,$lock)){$handle|Add-Member -MemberType ScriptMethod -Name Dispose -Value {$this.state.events.Add($this.name);if($this.fail){throw 'REPLACEMENT_INJECTED_CLEANUP_FAILURE'}}}
$locks=[Collections.Generic.List[object]]::new();$locks.Add($lock)
try{if($WithPrimary){throw 'REPLACEMENT_INJECTED_PRIMARY_FAILURE'}}
'@ + 'catch'+$outerTry[0].CatchClauses[0].Body.Extent.Text+'finally'+$outerTry[0].Finally.Extent.Text)
    Check-Test 'actual-production-finally-preserves-first-error-and-disposes-remaining-handles' {
        $state=[pscustomobject]@{events=[Collections.Generic.List[string]]::new()}
        Reject-Test {& $cleanupFixture $state $true} 'REPLACEMENT_INJECTED_PRIMARY_FAILURE'
        Require-Test (($state.events -join ',') -ceq 'ENTRY,POLICY,LOCK') 'TEST_CLEANUP_DID_NOT_ATTEMPT_REMAINING_HANDLES'
    }
    Check-Test 'actual-production-finally-does-not-swallow-cleanup-without-primary' {
        $state=[pscustomobject]@{events=[Collections.Generic.List[string]]::new()}
        $failure=$null;try{& $cleanupFixture $state $false}catch{$failure=$_}
        Require-Test ($null -ne $failure -and $failure.Exception.ToString().Contains('REPLACEMENT_INJECTED_CLEANUP_FAILURE')) 'TEST_CLEANUP_FAILURE_SWALLOWED'
        Require-Test (($state.events -join ',') -ceq 'ENTRY,POLICY,LOCK') 'TEST_CLEANUP_DID_NOT_ATTEMPT_REMAINING_HANDLES'
    }
    Check-Test 'source-stable-during-targeted-offline-checks' {Require-Test ((Hash-Test ([IO.File]::ReadAllBytes($consumer))) -ceq $sourceBefore) 'TEST_CONSUMER_CHANGED_DURING_RUN'}
}finally{foreach($key in @($rsa,$wrongKey)){if($null -ne $key){$key.Dispose()}}}
$report=[ordered]@{schema='causetrail.bootstrap-entry-replacement.offline-checks.v1';utc=[DateTimeOffset]::UtcNow.ToString('o');status=if(@($script:Cases|Where-Object {$_.status -ceq 'FAIL_OFFLINE'}).Count){'FAIL_OFFLINE'}else{'PASS_OFFLINE'};powerShellVersion=$PSVersionTable.PSVersion.ToString();consumer=$consumer;consumerSha256=(Hash-Test ([IO.File]::ReadAllBytes($consumer)));testSha256=(Hash-Test ([IO.File]::ReadAllBytes($PSCommandPath)));passed=@($script:Cases|Where-Object {$_.status -ceq 'PASS_OFFLINE'}).Count;failed=@($script:Cases|Where-Object {$_.status -ceq 'FAIL_OFFLINE'}).Count;cases=@($script:Cases.ToArray());runRoot=$runRoot;productionSignatures=0;productionKeyCalls=0;protectedWrites=0;realClaimsConsumed=0;realAclAcceptance='NOT_VERIFIED';realWindowsTaskAcceptance='NOT_VERIFIED';limitations='Actual pure scope/RSA verifier and ordinary temp FileStreams with injected callbacks only. No production installation, signing, token/ACL acceptance or state consumption.'}
$bytes=$script:TestUtf8.GetBytes(($report|ConvertTo-Json -Depth 10));[IO.File]::WriteAllBytes((Join-Path $runRoot 'CHECK_RESULTS.json'),$bytes)
$report|ConvertTo-Json -Depth 10
if($report.failed){exit 1}
