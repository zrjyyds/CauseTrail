# New activation scope/transaction faults only. Never executes production EXECUTE.
[CmdletBinding()]
param([string]$OutputRoot='D:\MiniCode\minicode-reproduction\outputs\causetrail-bootstrap-consumer-activation-20261110')
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$script:ActivationUtf8=[Text.UTF8Encoding]::new($false,$true)
$source=Join-Path (Split-Path -Parent $PSScriptRoot) 'scripts\Invoke-CauseTrailBootstrapReplacementConsumerActivation.ps1'
$tokens=$null;$errors=$null;$ast=[Management.Automation.Language.Parser]::ParseFile($source,[ref]$tokens,[ref]$errors)
if(@($errors).Count){throw 'ACTIVATION_TEST_SOURCE_AST_FAILED'}
$names=@('Require-Activation','Get-ActivationHash','Read-ActivationHandle','Get-ActivationContract','Assert-ActivationIdentity','Assert-ActivationScope','Assert-ActivationSecurity','Assert-ActivationAbsent','Invoke-ActivationTransaction')
foreach($name in $names){$nodes=@($ast.FindAll({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $name},$false));if($nodes.Count -ne 1){throw 'ACTIVATION_TEST_FUNCTION_NOT_UNIQUE'};. ([scriptblock]::Create($nodes[0].Extent.Text))}
$run=Join-Path $OutputRoot ('activation-fixture-'+[Guid]::NewGuid().ToString('N'))
$null=[IO.Directory]::CreateDirectory($run)
$cases=[Collections.Generic.List[object]]::new()
function Need([bool]$Ok,[string]$Code){if(-not $Ok){throw $Code}}
function Check([string]$Name,[scriptblock]$Body){try{& $Body;$cases.Add([ordered]@{name=$Name;status='PASS_OFFLINE'})}catch{$cases.Add([ordered]@{name=$Name;status='FAIL_OFFLINE';code=$_.Exception.Message})}}
function Reject([scriptblock]$Body,[string]$Code){$failure=$null;try{$null=& $Body}catch{$failure=$_};Need ($null -ne $failure) 'EXPECTED_REJECTION_MISSING';if($Code){Need ($failure.Exception.Message -ceq $Code) ('WRONG_ERROR_'+$failure.Exception.Message)}}
function Clone($Value){$Value|ConvertTo-Json -Depth 20 -Compress|ConvertFrom-Json}
$scope=Get-ActivationContract
$policy=[pscustomobject]@{keyId='isolated-test-key';hostId='11111111111111111111111111111111';maintenanceSid=$scope.maintenanceSid;approverSid=$scope.approverSid}
$selfSha=Get-ActivationHash ([IO.File]::ReadAllBytes($source))
$payload=Clone $scope
foreach($p in @{
    activationEntrySha256=$selfSha;keyId=$policy.keyId;hostId=$policy.hostId;approvalId='22222222222222222222222222222222';issuedAt='2026-11-10T10:00:00Z';expiresAt='2026-11-10T12:00:00Z';expectedParentSddl='O:BAG:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)';readbackEvidenceSha256=('b'*64)
}.GetEnumerator()){Add-Member -InputObject $payload -NotePropertyName $p.Key -NotePropertyValue $p.Value}
$now=[DateTimeOffset]::Parse('2026-11-10T11:00:00Z')
function Transaction([string]$Fault){
    $fixture=Join-Path $run ([Guid]::NewGuid().ToString('N'));$null=[IO.Directory]::CreateDirectory($fixture)
    $claim=Join-Path $fixture 'claim.json';$target=Join-Path $fixture 'consumer.ps1'
    $state=[pscustomobject]@{revalidations=0;claimAttempts=0;targetAttempts=0;saves=[Collections.Generic.List[string]]::new();first=$null;result=$null}
    $revalidate={
        $state.revalidations++
        if($Fault -ceq 'BEFORE_CLAIM' -and $state.revalidations -eq 1){throw 'ACTIVATION_TEST_PARENT_CHANGED'}
        if($Fault -ceq 'EXPIRED_AFTER_CLAIM' -and $state.revalidations -eq 2){throw 'ACTIVATION_GRANT_EXPIRED_OR_INVALID'}
    }
    $createClaim={
        $state.claimAttempts++
        $h=[IO.File]::Open($claim,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
        try{$bytes=$script:ActivationUtf8.GetBytes('CONSUMED_NO_RETRY');$h.Write($bytes,0,$bytes.Length);$h.Flush($true)}finally{$h.Dispose()}
        if($Fault -ceq 'PARTIAL_CLAIM'){throw 'ACTIVATION_TEST_CUSTODY_FAILED'}
    }
    $save={param($name,$bytes)
        $state.saves.Add($name)
        if($Fault -ceq 'EVIDENCE_INTENT' -and $name -ceq 'activation-intent.json'){throw 'ACTIVATION_TEST_EVIDENCE_FAILED'}
        if($Fault -ceq 'SECONDARY_ERROR' -and $name -ceq 'first-error.json'){throw 'ACTIVATION_TEST_SECONDARY_EVIDENCE_FAILED'}
        $h=[IO.File]::Open((Join-Path $fixture $name),[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
        try{$h.Write($bytes,0,$bytes.Length);$h.Flush($true)}finally{$h.Dispose()}
    }
    $createTarget={
        $state.targetAttempts++
        $h=[IO.File]::Open($target,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
        try{$bytes=$script:ActivationUtf8.GetBytes('ONLY_FIXED_CONSUMER');$h.Write($bytes,0,$bytes.Length);$h.Flush($true)}finally{$h.Dispose()}
        if($Fault -cin @('TARGET_PARTIAL','SECONDARY_ERROR')){throw 'ACTIVATION_TEST_TARGET_IO_FAILED'}
    }
    $verify={if($Fault -ceq 'ACL_VERIFY'){throw 'ACTIVATION_ACL_PIN_REJECTED'}}
    if($Fault -ceq 'EXISTING_CLAIM'){[IO.File]::WriteAllText($claim,'OLD_CLAIM')}
    if($Fault -ceq 'EXISTING_TARGET'){[IO.File]::WriteAllText($target,'HISTORICAL_TARGET')}
    try{$state.result=Invoke-ActivationTransaction $revalidate $createClaim $save $createTarget $verify}catch{$state.first=$_}
    [pscustomobject]@{state=$state;claim=$claim;target=$target;root=$fixture}
}
Check 'fixed-scope-accepts-only-new-exact-purpose-and-stable-consumer' {$p=Assert-ActivationScope $payload $policy $selfSha $now;Need ($p.consumerSha256 -ceq '56bcb62a2c261f8d374fcc0f9d7ca62000c5b7f3facc5f0afdf1fe53c78f6f3b') 'SOURCE_PIN'}
Check 'wrong-old-grant-purpose-and-target-pin-rejected' {foreach($name in @('purpose','source','target','consumerSha256','oldBootstrapSha256','planSha256','targetSddl','claimPath','maxUses','retries')){$p=Clone $payload;$p.$name='WRONG';Reject {Assert-ActivationScope $p $policy $selfSha $now} 'ACTIVATION_FIXED_SCOPE_REJECTED'}}
Check 'wrong-entry-hash-trust-and-unknown-fields-rejected' {
    $p=Clone $payload;$p.activationEntrySha256='a'*64;Reject {Assert-ActivationScope $p $policy $selfSha $now} 'ACTIVATION_TRUST_OR_ENTRY_MISMATCH'
    $p=Clone $payload;$p.hostId='WRONG';Reject {Assert-ActivationScope $p $policy $selfSha $now} 'ACTIVATION_TRUST_OR_ENTRY_MISMATCH'
    $p=Clone $payload;Add-Member -InputObject $p -NotePropertyName alternateTarget -NotePropertyValue 'elsewhere';Reject {Assert-ActivationScope $p $policy $selfSha $now} 'ACTIVATION_GRANT_FIELDS_REJECTED'
}
Check 'expired-future-overlong-window-and-missing-readback-rejected' {
    foreach($window in @(@('2026-11-10T08:00:00Z','2026-11-10T10:00:00Z'),@('2026-11-10T12:00:00Z','2026-11-10T13:00:00Z'),@('2026-11-10T10:00:00Z','2026-11-11T10:00:00Z'))){$p=Clone $payload;$p.issuedAt=$window[0];$p.expiresAt=$window[1];Reject {Assert-ActivationScope $p $policy $selfSha $now} 'ACTIVATION_GRANT_EXPIRED_OR_INVALID'}
    $p=Clone $payload;$p.readbackEvidenceSha256='';Reject {Assert-ActivationScope $p $policy $selfSha $now} 'ACTIVATION_APPROVAL_OR_EVIDENCE_REQUIRED'
}
Check 'wrong-identity-low-integrity-or-missing-restore-rejected' {
    $id=[pscustomobject]@{sid=$scope.maintenanceSid;elevated=$true;integritySid='S-1-16-12288';restorePrivilegePresent=$true};Assert-ActivationIdentity $id
    foreach($name in @('sid','elevated','integritySid','restorePrivilegePresent')){$wrong=Clone $id;$wrong.$name=if($name -cin @('elevated','restorePrivilegePresent')){$false}else{'WRONG'};Reject {Assert-ActivationIdentity $wrong} 'ACTIVATION_IDENTITY_REJECTED'}
}
Check 'acl-exact-pin-and-untrusted-writer-rejected' {
    $acl=[Security.AccessControl.FileSecurity]::new();$acl.SetSecurityDescriptorSddlForm($scope.targetSddl)
    Assert-ActivationSecurity $acl $scope.targetSddl
    Reject {Assert-ActivationSecurity $acl 'O:BAG:BAD:P(A;;FA;;;BA)'} 'ACTIVATION_ACL_PIN_REJECTED'
    $acl.SetSecurityDescriptorSddlForm('O:BAG:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;WD)');$actual=$acl.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]'Owner,Group,Access')
    Reject {Assert-ActivationSecurity $acl $actual} 'ACTIVATION_UNTRUSTED_WRITER'
}
Check 'absent-query-read-failure-never-proves-absence' {Reject {Assert-ActivationAbsent (Join-Path $run 'missing-parent\target')} '';[IO.File]::WriteAllText((Join-Path $run 'existing'),'old');Reject {Assert-ActivationAbsent (Join-Path $run 'existing')} 'ACTIVATION_EXISTING_STATE_STOP'}
Check 'transaction-success-requires-independent-readback-no-install-authority' {$r=Transaction '';Need ($null -eq $r.state.first -and $r.state.result.state -ceq 'CREATED_INDEPENDENT_READBACK_REQUIRED' -and -not $r.state.result.installAuthorized -and -not $r.state.result.replacementAuthorized -and $r.state.claimAttempts -eq 1 -and $r.state.targetAttempts -eq 1) 'SUCCESS_CONTRACT'}
Check 'before-claim-failure-has-no-persistent-effects' {$r=Transaction 'BEFORE_CLAIM';Need ($r.state.first.Exception.Message -ceq 'ACTIVATION_TEST_PARENT_CHANGED' -and -not [IO.File]::Exists($r.claim) -and -not [IO.File]::Exists($r.target)) 'PRECLAIM_FAILSAFE'}
Check 'partial-claim-failure-is-consumed-unknown-and-not-retried' {$r=Transaction 'PARTIAL_CLAIM';Need ([IO.File]::Exists($r.claim) -and -not [IO.File]::Exists($r.target) -and $r.state.claimAttempts -eq 1 -and $r.state.first.Exception.Message -ceq 'ACTIVATION_TEST_CUSTODY_FAILED') 'PARTIAL_CLAIM_FAILSAFE';$e=Get-Content -LiteralPath (Join-Path $r.root 'first-error.json') -Raw|ConvertFrom-Json;Need ($e.claimState -ceq 'UNKNOWN_OR_CONSUMED_NO_RETRY') 'CLAIM_UNKNOWN'}
Check 'evidence-failure-or-expiry-after-claim-stops-before-target' {foreach($fault in @('EVIDENCE_INTENT','EXPIRED_AFTER_CLAIM')){$r=Transaction $fault;Need ([IO.File]::Exists($r.claim) -and -not [IO.File]::Exists($r.target) -and $r.state.targetAttempts -eq 0) 'TARGET_MUST_NOT_BE_CREATED'}}
Check 'target-partial-or-acl-failure-retains-target-and-claim' {foreach($fault in @('TARGET_PARTIAL','ACL_VERIFY')){$r=Transaction $fault;Need ([IO.File]::Exists($r.claim) -and [IO.File]::Exists($r.target) -and $null -ne $r.state.first -and $null -eq $r.state.result -and $r.state.targetAttempts -eq 1) 'POSTTARGET_FAILSAFE'}}
Check 'secondary-evidence-failure-keeps-first-error' {$r=Transaction 'SECONDARY_ERROR';Need ($r.state.first.Exception.Message -ceq 'ACTIVATION_TEST_TARGET_IO_FAILED' -and [IO.File]::Exists($r.target)) 'FIRST_ERROR_REPLACED'}
Check 'existing-claim-or-target-not-overwritten-no-retry' {
    $r=Transaction 'EXISTING_CLAIM';Need ($null -ne $r.state.first -and [IO.File]::ReadAllText($r.claim) -ceq 'OLD_CLAIM' -and $r.state.targetAttempts -eq 0) 'OLD_CLAIM_OVERWRITTEN'
    $r=Transaction 'EXISTING_TARGET';Need ($null -ne $r.state.first -and [IO.File]::ReadAllText($r.target) -ceq 'HISTORICAL_TARGET' -and $r.state.targetAttempts -eq 1) 'OLD_TARGET_OVERWRITTEN'
}
Check 'production-body-has-atomic-create-and-no-policy-write-or-controller-grant' {
    $node=@($ast.FindAll({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq 'Invoke-FixedConsumerActivation'},$false))[0]
    $body=$node.Extent.Text
    Need ($body.Contains('[IO.FileMode]::CreateNew') -and $body.Contains('[IO.FileOptions]::WriteThrough,$security)') -and $body.Contains('AssertFile($script:ActivationTargetHandle.SafeFileHandle,$fixed.target)') -and $body.Contains('[IO.FileAccess]::Read,[IO.FileShare]::None)')) 'ATOMIC_FIXED_CREATE_OR_READONLY_POLICY_MISSING'
    Need ($body -notmatch 'Set-Acl|Remove-Item|FileMode\]::(?:Create|Truncate|OpenOrCreate)\b|TaskScheduler|Start-ScheduledTask|ControllerGrant') 'FORBIDDEN_OPERATION'
}
Check 'actual-create-callback-creates-with-protected-acl-at-first-byte-and-refuses-overwrite' {
    $assignments=@($ast.FindAll({param($n) $n -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -ceq '$createTarget'},$true))
    Need ($assignments.Count -eq 1) 'CREATE_CALLBACK_NOT_UNIQUE'
    . ([scriptblock]::Create($assignments[0].Extent.Text))
    $identity=[Security.Principal.WindowsIdentity]::GetCurrent();$sid=$identity.User.Value
    $group=(Get-Acl -LiteralPath $run).GetGroup([Security.Principal.SecurityIdentifier]).Value
    $fixed=[pscustomobject]@{target=(Join-Path $run 'actual-atomic-create.ps1');targetSddl=('O:'+$sid+'G:'+$group+'D:P(A;;FA;;;'+$sid+')')}
    $sourceBytes=$script:ActivationUtf8.GetBytes('ONLY_THE_FIXED_BYTES_IN_ORDINARY_FIXTURE')
    $script:ActivationTargetHandle=$null
    try{
        & $createTarget
        Need ((Get-ActivationHash (Read-ActivationHandle $script:ActivationTargetHandle)) -ceq (Get-ActivationHash $sourceBytes)) 'ACTUAL_CREATED_BYTES_MISMATCH'
        $acl=$script:ActivationTargetHandle.GetAccessControl()
        Need ($acl.AreAccessRulesProtected -and $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ceq $sid) 'ACTUAL_CREATION_ACL_OR_OWNER'
        Need (@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])).Count -eq 1) 'ACTUAL_CREATION_EXTRA_ACE'
        Reject {& $createTarget} 'ACTIVATION_EXISTING_STATE_STOP'
    }finally{if($null -ne $script:ActivationTargetHandle){$script:ActivationTargetHandle.Dispose();$script:ActivationTargetHandle=$null}}
}
Check 'actual-cleanup-keeps-primary-failure-and-disposes-all-handles' {
    $production=@($ast.FindAll({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq 'Invoke-FixedConsumerActivation'},$false))[0]
    $tryNodes=@($production.FindAll({param($n) $n -is [Management.Automation.Language.TryStatementAst] -and $null -ne $n.Finally},$true))
    $cleanupNode=@($tryNodes|Where-Object {$_.Finally.Extent.Text.Contains('ACTIVATION_SECONDARY_HANDLE_CLEANUP_FAILED')})
    Need ($cleanupNode.Count -eq 1) 'PRODUCTION_CLEANUP_NOT_UNIQUE'
    $failure=[pscustomobject]@{disposed=$false};$good=[pscustomobject]@{disposed=$false}
    Add-Member -InputObject $failure -MemberType ScriptMethod -Name Dispose -Value {$this.disposed=$true;throw 'ACTIVATION_TEST_CLEANUP_IO'}
    Add-Member -InputObject $good -MemberType ScriptMethod -Name Dispose -Value {$this.disposed=$true}
    $locks=[Collections.Generic.List[object]]::new();$locks.Add($failure);$locks.Add($good)
    $primary='ACTIVATION_TEST_FIRST_IO';$script:ActivationTargetHandle=$null
    $text=$cleanupNode[0].Finally.Extent.Text
    . ([scriptblock]::Create($text.Substring(1,$text.Length-2)))
    Need ($primary -ceq 'ACTIVATION_TEST_FIRST_IO' -and $failure.disposed -and $good.disposed) 'PRIMARY_OR_CLEANUP_REPLACED'
}
Check 'actual-entry-default-prepare-and-ordinary-execute-refuses-before-protected-access' {
    $exe='C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
    foreach($mode in @('PREPARE','EXECUTE')){
        $info=[Diagnostics.ProcessStartInfo]::new();$info.FileName=$exe;$info.Arguments='-NoProfile -NonInteractive -File "'+$source+'" -Mode '+$mode;$info.UseShellExecute=$false;$info.CreateNoWindow=$true;$info.RedirectStandardOutput=$true;$info.RedirectStandardError=$true
        $p=[Diagnostics.Process]::new();$p.StartInfo=$info
        try{Need ($p.Start()) 'CHILD_START';$out=$p.StandardOutput.ReadToEndAsync();$err=$p.StandardError.ReadToEndAsync();if(-not $p.WaitForExit(15000)){try{$p.Kill()}catch{};throw 'CHILD_TIMEOUT_UNKNOWN'};Need ($out.Wait(3000) -and $err.Wait(3000)) 'PIPE_TIMEOUT';if($mode -ceq 'PREPARE'){$value=$out.Result|ConvertFrom-Json;Need ($p.ExitCode -eq 0 -and $value.protectedReads -eq 0 -and $value.writes -eq 0 -and -not $value.productionApproval) 'PREPARE_CONTRACT'}else{Need ($p.ExitCode -ne 0 -and $err.Result.Contains('ACTIVATION_FIXED_ENTRY_SOURCE_REQUIRED')) 'ORDINARY_EXECUTE_NOT_REJECTED'}}finally{$p.Dispose()}
    }
}
$failed=@($cases|Where-Object status -ceq 'FAIL_OFFLINE')
$result=[ordered]@{schema='causetrail.bootstrap-consumer-activation.offline-checks.v1';utc=[DateTimeOffset]::UtcNow.ToString('o');status=$(if($failed.Count){'FAIL_OFFLINE'}else{'PASS_OFFLINE'});passed=$cases.Count-$failed.Count;failed=$failed.Count;cases=$cases.ToArray();source=$source;sourceSha256=$selfSha;testSha256=(Get-ActivationHash ([IO.File]::ReadAllBytes($PSCommandPath)));powerShellVersion=$PSVersionTable.PSVersion.ToString();runRoot=$run;protectedReads=0;protectedWrites=0;productionPrivateKeyCalls=0;productionSignatures=0;realClaimsConsumed=0;productionEntryExecuted=$false;limitations='Actual pure scope/security-descriptor and transaction functions; ordinary temp CreateNew files and injected callbacks only. No real High token, filesystem ACL, CNG, production Claim or deployment acceptance. No historical tests rerun.'}
$json=$result|ConvertTo-Json -Depth 10
[IO.File]::WriteAllText((Join-Path $run 'CHECK_RESULTS.json'),$json,$script:ActivationUtf8)
$json
if($failed.Count){exit 1}
