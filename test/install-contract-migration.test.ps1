Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$source='D:\MiniCode\minicode-reproduction\source\scripts\Invoke-CauseTrailInstallRecoveryMaintenance.ps1'
$t=$null;$e=$null;$a=[Management.Automation.Language.Parser]::ParseFile($source,[ref]$t,[ref]$e)
if($e.Count){throw 'OFFLINE_SOURCE_PARSE'}
foreach($f in @($a.EndBlock.Statements|Where-Object {$_ -is [Management.Automation.Language.FunctionDefinitionAst]})){. ([scriptblock]::Create($f.Extent.Text))}
$script:RMUtf8=[Text.UTF8Encoding]::new($false,$true)
$held=[Collections.Generic.List[IDisposable]]::new();Initialize-RMReuse $held
$inputs=Read-FixedSigningInputs $held;$policy=$inputs.policy;$request=$inputs.request
$cases=[Collections.Generic.List[object]]::new()
function Check([string]$Name,[scriptblock]$Body){try{& $Body;$cases.Add(@{name=$Name;state='PASS_OFFLINE'})}catch{$cases.Add(@{name=$Name;state='FAIL_OFFLINE';error=$_.Exception.ToString()})}}
function Reject([scriptblock]$Body,[string]$Code){$caught=$null;try{$null=& $Body}catch{$caught=$_};Need-RM ($null -ne $caught -and $caught.Exception.ToString().Contains($Code)) ('EXPECTED_REJECTION_'+$Code)}
function Clone($Value){$Value|ConvertTo-Json -Depth 30 -Compress|ConvertFrom-Json}
$c=Get-RMContract 'RETIRE_INSTALL_PAIR';$u=Get-RMContract 'UPGRADE_BOOTSTRAP';$now=[DateTimeOffset]::UtcNow
$snapshot=[pscustomobject]@{deploymentId=$c.deploymentId;operation=$c.operation;planSha256=$c.planSha256;parents=@();records=@()}
$payload=New-RMPayload $policy $c.operation ('a'*64) $snapshot ('b'*64) ('c'*32) $now.AddSeconds(-1).ToString('o') $now.AddHours(1).ToString('o')
Check 'fixed-retirement-new-purpose-and-all-fields-accepted' {$null=Assert-RMScope $payload $policy $c.operation ('a'*64) $now}
Check 'old-purpose-cannot-authorize-upgrade' {Reject {Assert-RMScope $payload $policy $u.operation ('a'*64) $now} 'RM_FIXED_SCOPE_REJECTED'}
foreach($field in @('newSha256','oldSha256','planSha256','requestDigest','controllerGrantSha256','bootstrapGrantSha256','priorClaimPath','grantPath','claimPath','maximumUses','installAuthorized')){
    Check ('fixed-'+$field+'-drift-rejected') {$p=Clone $payload;$p.$field='UNAPPROVED';Reject {Assert-RMScope $p $policy $c.operation ('a'*64) $now} 'RM_FIXED_SCOPE_REJECTED'}
}
Check 'extra-scope-field-rejected' {$p=Clone $payload;$p|Add-Member NoteProperty extra $true;Reject {Assert-RMScope $p $policy $c.operation ('a'*64) $now} 'RM_SCOPE_FIELDS_REJECTED'}
Check 'wrong-approved-entry-sha-rejected' {Reject {Assert-RMScope $payload $policy $c.operation ('d'*64) $now} 'RM_TRUST_OR_CODE_REJECTED'}
Check 'expired-new-authorization-rejected' {Reject {Assert-RMScope $payload $policy $c.operation ('a'*64) $now.AddHours(2)} 'RM_AUTHORIZATION_EXPIRED'}
Check 'more-than-eight-hour-authorization-rejected' {$p=Clone $payload;$p.expiresAt=$now.AddHours(9).ToString('o');Reject {Assert-RMScope $p $policy $c.operation ('a'*64) $now} 'RM_AUTHORIZATION_WINDOW_REJECTED'}
Check 'old-approval-id-not-renewed' {$p=Clone $payload;$p.approvalId=$c.controllerApprovalId;Reject {Assert-RMScope $p $policy $c.operation ('a'*64) $now} 'RM_NEW_APPROVAL_AND_SNAPSHOT_REQUIRED'}
Check 'cross-operation-snapshot-rejected' {$p=Clone $payload;$p.snapshot.operation=$u.operation;Reject {Assert-RMScope $p $policy $c.operation ('a'*64) $now} 'RM_SNAPSHOT_SCOPE_REJECTED'}
$pair=Get-FixedInstallGrantPayloads $policy $request $c.bootstrapApprovalId $c.controllerApprovalId $now.AddSeconds(-1).ToString('yyyy-MM-ddTHH:mm:ss.fffZ') $now.AddHours(1).ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
foreach($p in @($pair.controller,$pair.bootstrap)){$p.issuedAt='2026-11-12T06:32:07.430Z';$p.expiresAt='2026-11-12T14:32:07.430Z'}
$pair.bootstrap.planSha256=$c.oldPlanSha256;$pair.bootstrap.entrySha256=$c.oldSha256
Check 'both-original-scopes-accepted-only-after-expiry' {foreach($kind in @('controller','bootstrap')){Assert-RMOldPayload $pair.$kind $kind $policy $request ([DateTimeOffset]::Parse('2026-11-12T14:32:07.430Z')) $true}}
Check 'still-valid-old-pair-not-early-cancelled' {foreach($kind in @('controller','bootstrap')){Reject {Assert-RMOldPayload $pair.$kind $kind $policy $request ([DateTimeOffset]::Parse('2026-11-12T14:32:07.429Z')) $true} 'RM_OLD_GRANT_STILL_VALID_NO_EARLY_RETIREMENT'}}
Check 'wrong-old-request-digest-rejected' {$p=Clone $pair.controller;$p.requestDigest='d'*64;Reject {Assert-RMOldPayload $p 'controller' $policy $request ([DateTimeOffset]::Parse('2026-11-13T00:00:00Z')) $true} 'RM_OLD_GRANT_SCOPE_REJECTED'}
$priorGrant=[pscustomobject]@{approvalId='e'*32;purpose='CAUSETRAIL_DOCKER_BOOTSTRAP_ENTRY_REPLACEMENT_V1';newSha256=$c.oldSha256;planSha256=$c.oldPlanSha256}
$priorClaim=[pscustomobject]@{state='CONSUMED_NO_RETRY';deploymentId=$c.deploymentId;grantSha256=$c.priorReplacementGrantSha256;consumerSha256=$c.priorReplacementConsumerSha256;approvalId=$priorGrant.approvalId}
$priorSecurity=[pscustomobject]@{sourceSha256=$c.oldSha256;grantSha256=$c.priorReplacementGrantSha256}
$priorResult=[pscustomobject]@{state='REPLACED_INDEPENDENT_READBACK_REQUIRED';claimRetained=$true;installAuthorized=$false}
Check 'consumed-original-replacement-claim-required-and-preserved' {$before=$priorClaim|ConvertTo-Json -Compress;Assert-RMPriorReplacement $c $priorClaim $priorGrant $priorSecurity $priorResult;Need-RM (($priorClaim|ConvertTo-Json -Compress) -ceq $before) 'OLD_CLAIM_CHANGED'}
Check 'absent-or-reset-predecessor-not-treated-as-new-authority' {$p=Clone $priorClaim;$p.state='UNCONSUMED';Reject {Assert-RMPriorReplacement $c $p $priorGrant $priorSecurity $priorResult} 'RM_PRIOR_CONSUMED_REPLACEMENT_LINK_REJECTED'}
Check 'wrong-prior-claim-raw-grant-binding-refused' {$p=Clone $priorClaim;$p.grantSha256='a'*64;Reject {Assert-RMPriorReplacement $c $p $priorGrant $priorSecurity $priorResult} 'RM_PRIOR_CONSUMED_REPLACEMENT_LINK_REJECTED'}
Check 'wrong-prior-result-refused' {$r=Clone $priorResult;$r.installAuthorized=$true;Reject {Assert-RMPriorReplacement $c $priorClaim $priorGrant $priorSecurity $r} 'RM_PRIOR_REPLACEMENT_RESULT_REJECTED'}
$high=[pscustomobject]@{sid=$c.maintenanceSid;elevated=$true;admin=$true;integritySid='S-1-16-12288';restorePrivilegePresent=$true}
$reader=[pscustomobject]@{sid=$c.approverSid;elevated=$false;admin=$false;integritySid='S-1-16-8192';restorePrivilegePresent=$false}
Check 'separate-high-consumer-and-medium-independent-reader' {Assert-RMIdentity $high 'EXECUTE';Assert-RMIdentity $reader 'READBACK'}
Check 'wrong-consumer-sid-refused' {Reject {Assert-RMIdentity $reader 'EXECUTE'} 'RM_SID1001_HIGH_REQUIRED'}
Check 'high-is-not-independent-readback-identity' {Reject {Assert-RMIdentity $high 'READBACK'} 'RM_SID1032_MEDIUM_NONADMIN_REQUIRED'}
Check 'fresh-log-directories-satisfy-real-operator-descriptor-contract' {
    $operator=$c.planRoot+'\..\tools\DEPLOYMENT_OPERATOR.ps1';$operator=[IO.Path]::GetFullPath($operator)
    $tokens=$null;$errors=$null;$ast=[Management.Automation.Language.Parser]::ParseFile($operator,[ref]$tokens,[ref]$errors)
    foreach($name in @('Require-Operator','Assert-OperatorLogDescriptor')){$f=@($ast.EndBlock.Statements|Where-Object {$_ -is [Management.Automation.Language.FunctionDefinitionAst] -and $_.Name -ceq $name});. ([scriptblock]::Create($f[0].Extent.Text))}
    Assert-OperatorLogDescriptor (New-RMLogAcl $false) $true @('S-1-5-18','S-1-5-32-544') @('S-1-5-18','S-1-5-32-544')
    Assert-OperatorLogDescriptor (New-RMLogAcl $true) $true @('S-1-5-18','S-1-5-32-544',$c.approverSid) @('S-1-5-18','S-1-5-32-544',$c.approverSid)
}
$rsa=[Security.Cryptography.RSACng]::new(3072);$parameters=$rsa.ExportParameters($false)
$testPolicy=Clone $policy;$testPolicy.publicKey.modulus=[Convert]::ToBase64String($parameters.Modulus);$testPolicy.publicKey.exponent=[Convert]::ToBase64String($parameters.Exponent)
$testPolicy.publicKeySha256=Get-RMHash ($script:RMUtf8.GetBytes('CAUSETRAIL_MAINTENANCE_RSA_SHA256_V1'+[char]10+$testPolicy.publicKey.modulus+[char]10+$testPolicy.publicKey.exponent))
$raw=$script:RMUtf8.GetBytes(($payload|ConvertTo-Json -Depth 20 -Compress))
$sig=$rsa.SignData($raw,[Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1)
$envelope=[pscustomobject]@{schema='causetrail.maintenance.grant.v1';payloadBase64=[Convert]::ToBase64String($raw);signatureBase64=[Convert]::ToBase64String($sig)}
Check 'existing-bootstrap-verifier-accepts-rsa3072-sha256-pkcs1-test-key' {$b=$script:RMUtf8.GetBytes(($envelope|ConvertTo-Json -Compress));$v=Read-RMEnvelope $b $testPolicy;Need-RM ($v.purpose -ceq $payload.purpose) 'RSA_RESULT_CHANGED'}
Check 'wrong-rsa-signature-refused' {$bad=Clone $envelope;$s=[Convert]::FromBase64String($bad.signatureBase64);$s[0]=$s[0] -bxor 1;$bad.signatureBase64=[Convert]::ToBase64String($s);Reject {Read-RMEnvelope ($script:RMUtf8.GetBytes(($bad|ConvertTo-Json -Compress))) $testPolicy} 'BOOTSTRAP_RSA_REJECTED'}
Check 'test-key-is-not-a-production-trust-root' {Reject {Assert-RMScope $payload $testPolicy $c.operation ('a'*64) $now} 'RM_TRUST_OR_CODE_REJECTED'}
$temp=Join-Path ([IO.Path]::GetTempPath()) ('causetrail-contract-migration-'+[Guid]::NewGuid().ToString('N'));$null=[IO.Directory]::CreateDirectory($temp)
Check 'occupied-old-grant-refuses-new-publication' {$p=Join-Path $temp 'fixed.json';[IO.File]::WriteAllText($p,'OLD');Reject {Assert-InstallGrantAbsent $p} 'INSTALL_GRANT_ALREADY_PRESENT_STOP_NO_RETRY';Need-RM ([IO.File]::ReadAllText($p) -ceq 'OLD') 'OCCUPIED_GRANT_CHANGED'}
Check 'pair-retirement-requires-both-verified-archives-before-either-original' {$trace=[Collections.Generic.List[string]]::new();Invoke-RMPairTransaction {$trace.Add('check')} {$trace.Add('claim')} {$trace.Add('archive')} {$trace.Add('verify')} {$trace.Add('retire-controller')} {$trace.Add('retire-bootstrap')} {$trace.Add('finish')};Need-RM (($trace -join ',') -ceq 'check,claim,archive,verify,check,retire-controller,retire-bootstrap,finish') 'TRANSACTION_ORDER'}
Check 'archive-failure-retains-claim-and-both-old-grants' {$s=@{claim=$false;c=$true;b=$true};Reject {Invoke-RMPairTransaction {} {$s.claim=$true} {throw 'OFFLINE_ARCHIVE_FAIL'} {} {$s.c=$false} {$s.b=$false} {throw 'UNREACHABLE'}} 'OFFLINE_ARCHIVE_FAIL';Need-RM ($s.claim -and $s.c -and $s.b) 'PARTIAL_STATE_NOT_PRESERVED'}
Check 'second-retirement-failure-retains-first-result-no-rollback' {$s=@{claim=$false;c=$true;b=$true;finish=$false};Reject {Invoke-RMPairTransaction {} {$s.claim=$true} {} {} {$s.c=$false} {throw 'OFFLINE_SECOND_RETIRE_FAIL'} {$s.finish=$true}} 'OFFLINE_SECOND_RETIRE_FAIL';Need-RM ($s.claim -and -not $s.c -and $s.b -and -not $s.finish) 'UNKNOWN_STATE_RETRIED_OR_ROLLED_BACK'}
Check 'expired-before-consumption-has-no-claim-or-retirement' {$s=@{claim=$false};Reject {Invoke-RMPairTransaction {throw 'OFFLINE_EXPIRED'} {$s.claim=$true} {} {} {} {} {}} 'OFFLINE_EXPIRED';Need-RM (-not $s.claim) 'CLAIM_CONSUMED_ON_REVALIDATION_FAILURE'}
Check 'source-reparse-refused' {& {function Get-Item {param($LiteralPath,[switch]$Force,$ErrorAction)[pscustomobject]@{Attributes=[IO.FileAttributes]::ReparsePoint}};Reject {Read-RMFile (Join-Path $temp 'reparse') ('a'*64) $held} 'RM_REPARSE_REJECTED'}}
Check 'source-raw-sha-mismatch-refused' {$p=Join-Path $temp 'bytes';[IO.File]::WriteAllText($p,'ORIGINAL');Reject {Read-RMFile $p ('a'*64) $held} 'RM_RAW_HASH_REJECTED'}
Check 'readback-absence-does-not-overwrite-existing-receipt' {$p=Join-Path $temp 'receipt.json';[IO.File]::WriteAllText($p,'FIRST');Reject {Assert-RMAbsent $p} 'RM_EXISTING_STATE_NO_RETRY';Need-RM ([IO.File]::ReadAllText($p) -ceq 'FIRST') 'READBACK_OVERWRITTEN'}
& {
    # Reader byte/crypto fault injection: current-user Temp and independent test
    # authority only. ACL production acceptance is not simulated as a PASS.
    $originalContract=(Get-Command Get-RMContract).ScriptBlock
    $folder=Join-Path $temp 'publication';$null=[IO.Directory]::CreateDirectory($folder)
    $oldController=$script:RMUtf8.GetBytes('OFFLINE_ORIGINAL_CONTROLLER');$oldBootstrap=$script:RMUtf8.GetBytes('OFFLINE_ORIGINAL_BOOTSTRAP')
    function Get-RMContract([string]$Action){
        $v=& $originalContract $Action;$v.publicKeySha256=$testPolicy.publicKeySha256;$v.custodyPath=$folder;$v.controllerGrantPath=(Join-Path $temp 'absent-controller.json');$v.bootstrapGrantPath=(Join-Path $temp 'absent-bootstrap.json');$v.controllerGrantSha256=Get-RMHash $oldController;$v.bootstrapGrantSha256=Get-RMHash $oldBootstrap;$v
    }
    function Assert-BootstrapAcl {param($Path,$Readers,$Writers)Need-RM ($Path.StartsWith($temp,[StringComparison]::OrdinalIgnoreCase)) 'OFFLINE_READER_ESCAPED_TEMP'}
    $fixture=Get-RMContract 'RETIRE_INSTALL_PAIR';$at=[DateTimeOffset]::UtcNow
    $g=New-RMPayload $testPolicy $fixture.operation ('a'*64) $snapshot ('b'*64) ('c'*32) $at.AddSeconds(-10).ToString('o') $at.AddHours(1).ToString('o')
    $p=$script:RMUtf8.GetBytes(($g|ConvertTo-Json -Depth 20 -Compress));$signature=$rsa.SignData($p,[Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1)
    $values=@{
        'authorization.raw.json'=$script:RMUtf8.GetBytes((@{schema='causetrail.maintenance.grant.v1';payloadBase64=[Convert]::ToBase64String($p);signatureBase64=[Convert]::ToBase64String($signature)}|ConvertTo-Json -Compress))
        'snapshot.json'=$script:RMUtf8.GetBytes(($g.snapshot|ConvertTo-Json -Depth 16 -Compress))
        'result.json'=$script:RMUtf8.GetBytes('{"state":"RETIRED_PAIR_INDEPENDENT_READBACK_REQUIRED","claimRetained":true,"installAuthorized":false}')
        'old-controller-grant.raw.json'=$oldController;'old-bootstrap-grant.raw.json'=$oldBootstrap;'retirement-intent.json'=$script:RMUtf8.GetBytes('{"state":"BOTH_ARCHIVES_VERIFIED_BEFORE_RETIREMENT","retry":false}')
    }
    $values['claim.raw.json']=$script:RMUtf8.GetBytes((@{state='CONSUMED_NO_RETRY';deploymentId=$fixture.deploymentId;approvalId=$g.approvalId;grantSha256=(Get-RMHash $values['authorization.raw.json']);entrySha256=('a'*64);operation=$g.operation;at=$at.AddSeconds(-1).ToString('o')}|ConvertTo-Json -Compress))
    $manifest=[pscustomobject]@{schema='causetrail.install-t0.protected-publication.v1';operation=$fixture.operation;deploymentId=$fixture.deploymentId;entrySha256=('a'*64);approvalId=$g.approvalId;installAuthorized=$false;temporalScope='OBSERVED_AT_RECOVERY_NOT_T0_ATTESTATION';sourceAuthentication='EXTERNALLY_APPROVED_FIXED_CONSUMER_DIRECT_PROTECTED_IO';at=$at.ToString('o');files=@($values.Keys|ForEach-Object {@{name=$_;sha256=(Get-RMHash $values[$_])}})}
    foreach($n in $values.Keys){[IO.File]::WriteAllBytes((Join-Path $folder $n),$values[$n])}
    $publication=Join-Path $folder 'publication.json';[IO.File]::WriteAllText($publication,($manifest|ConvertTo-Json -Depth 12 -Compress),$script:RMUtf8)
    function Verify-Fixture {$l=[Collections.Generic.List[IDisposable]]::new();try{Read-RMBundle $fixture $testPolicy ('a'*64) $l}finally{foreach($h in $l){$h.Dispose()}}}
    Check 'independent-reader-verifies-test-signed-source-scope-and-byte-manifest' {$v=Verify-Fixture;Need-RM ($v.state -ceq 'PASS_PROTECTED_RECOVERY_PUBLICATION_NOT_INSTALL_AUTHORITY') 'READER_RESULT'}
    Check 'reader-rejects-raw-archive-byte-drift' {[IO.File]::WriteAllText((Join-Path $folder 'old-controller-grant.raw.json'),'WRONG');try{Reject {Verify-Fixture} 'RM_RAW_HASH_REJECTED'}finally{[IO.File]::WriteAllBytes((Join-Path $folder 'old-controller-grant.raw.json'),$oldController)}}
    Check 'reader-rejects-wrong-entry-publisher-binding' {$m=Clone $manifest;$m.entrySha256='d'*64;[IO.File]::WriteAllText($publication,($m|ConvertTo-Json -Depth 12 -Compress),$script:RMUtf8);try{Reject {Verify-Fixture} 'RM_PROTECTED_PUBLICATION_REJECTED'}finally{[IO.File]::WriteAllText($publication,($manifest|ConvertTo-Json -Depth 12 -Compress),$script:RMUtf8)}}
    Check 'reader-rejects-manifest-path-traversal' {$m=Clone $manifest;$m.files[0].name='..\secret';[IO.File]::WriteAllText($publication,($m|ConvertTo-Json -Depth 12 -Compress),$script:RMUtf8);try{Reject {Verify-Fixture} 'RM_PUBLICATION_PATH_REJECTED'}finally{[IO.File]::WriteAllText($publication,($manifest|ConvertTo-Json -Depth 12 -Compress),$script:RMUtf8)}}
    Check 'reader-refuses-partial-failure-record-even-with-success-result' {$p=Join-Path $folder 'first-error.json';[IO.File]::WriteAllText($p,'{}');Reject {Verify-Fixture} 'RM_EXISTING_STATE_NO_RETRY'}
}
Check 'ordinary-entry-cannot-self-authorize-production' {
    $p=[Diagnostics.ProcessStartInfo]::new();$p.FileName='C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe';$p.Arguments='-NoLogo -NoProfile -NonInteractive -File "'+$source+'" -Mode EXECUTE -Purpose RETIRE_INSTALL_PAIR -ApprovedEntrySha256 '+('a'*64);$p.UseShellExecute=$false;$p.CreateNoWindow=$true;$p.RedirectStandardOutput=$true;$p.RedirectStandardError=$true
    $child=[Diagnostics.Process]::new();$child.StartInfo=$p;try{$null=$child.Start();$o=$child.StandardOutput.ReadToEndAsync();$err=$child.StandardError.ReadToEndAsync();Need-RM ($child.WaitForExit(10000)) 'OFFLINE_CHILD_TIMEOUT';Need-RM ($child.ExitCode -eq 1 -and $err.Result.Contains('RM_EXTERNAL_FIXED_CODE_AND_OPERATION_APPROVAL_REQUIRED')) 'UNAUTHORIZED_ENTRY_NOT_REFUSED'}finally{$child.Dispose()}
}
foreach($h in $held){$h.Dispose()};$rsa.Dispose()
[pscustomobject]@{state='OFFLINE_ONLY_TEMP_TEST_KEYS_NO_PRODUCTION';pass=@($cases|Where-Object {$_.state -ceq 'PASS_OFFLINE'}).Count;fail=@($cases|Where-Object {$_.state -ceq 'FAIL_OFFLINE'}).Count;cases=$cases;fixtureRoot=$temp;protectedOperations=0;productionKeyCalls=0}|ConvertTo-Json -Depth 12
if(@($cases|Where-Object {$_.state -ceq 'FAIL_OFFLINE'}).Count){exit 1};exit 0
