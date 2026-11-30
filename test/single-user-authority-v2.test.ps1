param([Parameter(Mandatory)][string]$SourceRoot)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$results=[Collections.Generic.List[object]]::new()
function Check([string]$Name,[scriptblock]$Body){& $Body;$results.Add([ordered]@{name=$Name;status='PASS_OFFLINE_CONTENT_GUARD_ONLY'})}
function Reject([scriptblock]$Body,[string]$Code){$failed=$false;try{& $Body}catch{if($_.Exception.Message -notlike ('*'+$Code+'*')){throw};$failed=$true};if(-not $failed){throw ('EXPECTED_REJECTION:'+ $Code)}}
$files=@('scripts/SingleUser.Authority.V2.ps1','scripts/Invoke-CauseTrailFirstTrustV2.ps1','scripts/Invoke-CauseTrailAuthorityV2.ps1',
    'scripts/CauseTrail.Maintenance.psm1','scripts/Controller.Reuse.Maintenance.review.ps1','scripts/DockerJoint.Delegation.Maintenance.review.ps1',
    'scripts/Initialize-CauseTrailDockerJointEdCustody.review.ps1','scripts/Register-CauseTrailDockerJointAdmission.review.ps1',
    'scripts/Test-CauseTrailV2MediumDenial.ps1','scripts/Invoke-CauseTrailV2ApprovedStep.ps1')
foreach($f in $files){
    $tokens=$null;$errors=$null;$ast=[Management.Automation.Language.Parser]::ParseFile((Join-Path $SourceRoot $f),[ref]$tokens,[ref]$errors)
    if(@($errors).Count){throw ($f+': '+($errors|ForEach-Object Message|Out-String))}
    if($f -ceq 'scripts/SingleUser.Authority.V2.ps1'){
        foreach($node in $ast.FindAll({param($n)$n -is [Management.Automation.Language.FunctionDefinitionAst]},$false)){
            # Definitions only; no imports, main, key generation or protected operation.
            . ([scriptblock]::Create($node.Extent.Text))
        }
    }
}
$sid='S-1-5-21-1129238343-2084924112-3802484063-1002'
Check 'WinPS51 parses all affected PowerShell sources' {}
Check 'canonical contract digest agrees with standard vector' {
    if((Json-V2 ([pscustomobject]@{z=@(1,2);a='x'})) -cne '{"a":"x","z":[1,2]}'){throw 'CANONICAL_MISMATCH'}
}
Check 'Medium and ordinary same-SID tokens rejected before key open' {
    Reject {Assert-V2TokenContent ([pscustomobject]@{sid=$sid;elevated=$false;admin=$false;integrity='S-1-16-8192'}) $sid} 'V2_ACTUAL_HIGH_REQUIRED'
    Reject {Assert-V2TokenContent ([pscustomobject]@{sid=$sid;elevated=$true;admin=$false;integrity='S-1-16-12288'}) $sid} 'V2_ACTUAL_HIGH_REQUIRED'
}
Check 'public objects exclude ordinary-user write and ownership' {
    $safe=[Security.AccessControl.RawSecurityDescriptor]::new(('O:BAG:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;0x1200a9;;;'+$sid+')'))
    Assert-V2Descriptor $safe $sid $true
    Reject {Assert-V2Descriptor ([Security.AccessControl.RawSecurityDescriptor]::new(('O:BAG:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;'+$sid+')'))) $sid $true} 'V2_UNTRUSTED_WRITER_OR_ACE'
    Reject {Assert-V2Descriptor ([Security.AccessControl.RawSecurityDescriptor]::new(('O:'+ $sid+'G:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;0x1200a9;;;'+$sid+')'))) $sid $true} 'V2_OWNER_INHERITANCE_REJECTED'
}
Check 'CNG descriptor rejects daily allow ACE and missing protection' {
    Assert-V2KeyDescriptor ([Security.AccessControl.RawSecurityDescriptor]::new('O:BAG:BAD:P(A;;GA;;;SY)(A;;GA;;;BA)'))
    Reject {Assert-V2KeyDescriptor ([Security.AccessControl.RawSecurityDescriptor]::new(('O:BAG:BAD:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;'+$sid+')')))} 'V2_KEY_OWNER_DACL_REJECTED'
    Reject {Assert-V2KeyDescriptor ([Security.AccessControl.RawSecurityDescriptor]::new('O:BAG:BAD:(A;;GA;;;SY)(A;;GA;;;BA)'))} 'V2_KEY_OWNER_DACL_REJECTED'
}
Check 'expired and overlong approval windows rejected' {
    Reject {Window-V2 ([pscustomobject]@{issuedAt=[DateTimeOffset]::UtcNow.AddHours(-2).ToString('o');expiresAt=[DateTimeOffset]::UtcNow.AddHours(-1).ToString('o')})} 'V2_EXPIRED'
    Reject {Window-V2 ([pscustomobject]@{issuedAt=[DateTimeOffset]::UtcNow.AddMinutes(-1).ToString('o');expiresAt=[DateTimeOffset]::UtcNow.AddHours(9).ToString('o')})} 'V2_EXPIRED'
}
Check 'false approval references and Consumer first-trust self-authorization rejected' {
    $p=[pscustomobject]@{approvalOrigin='CONSUMER_GRANT'};$h=Digest-V2 $p
    Reject {Assert-V2ExternalApproval $p ('a'*64) ('a'*64) $h 'OWNER-test'} 'V2_SELF_AUTHORIZATION_REJECTED'
    $p.approvalOrigin='EXTERNAL_OWNER_EXACT_BYTES_NOT_A_CONSUMER_GRANT';$h=Digest-V2 $p
    Reject {Assert-V2ExternalApproval $p ('a'*64) ('b'*64) $h 'OWNER-test'} 'V2_EXTERNAL_EXACT_APPROVAL_REQUIRED'
    Reject {Assert-V2ExternalApproval $p ('a'*64) ('a'*64) $h 'CONSUMER-approved=true'} 'V2_EXTERNAL_EXACT_APPROVAL_REQUIRED'
}
Check 'V2 requester rejects downgrade and extra approval fields' {
    $policy=[pscustomobject]@{identityDigest=('a'*64);dailySid=$sid}
    Reject {Assert-V2Requester ([pscustomobject]@{pid=1;startTimeTicks='639000000000000000';sessionId=1;windowsSid=$sid}) $policy} 'V2_FIELDS_REJECTED'
    Reject {Assert-V2Requester ([pscustomobject]@{pid=1;startTimeTicks='639000000000000000';sessionId=1;windowsSid=$sid;identityProfile='LEGACY';identityDigest=('a'*64)}) $policy} 'V2_REQUESTER_PROFILE_REJECTED'
}
Check 'fake Inspector cannot supply installed-operation provenance' {
    $script:AuthorityRoot=Join-Path $SourceRoot 'not-installed'
    Reject {Assert-V2InspectorEntry ([pscustomobject]@{})} ''
}
Check 'replay and partial first-install state stop without overwrite or cleanup' {
    $temp=Join-Path ([IO.Path]::GetTempPath()) ('causetrail-v2-guard-'+[Guid]::NewGuid().ToString('N'))
    $null=[IO.Directory]::CreateDirectory($temp)
    $claim=Join-Path $temp 'already-consumed.claim';[IO.File]::WriteAllText($claim,'FIRST_FAILURE_RETAINED')
    Reject {Assert-V2FreshTargets @($claim)} 'V2_EXISTING_OR_PARTIAL_STATE_NO_RETRY'
    Reject {Assert-V2FreshTargets @($temp,(Join-Path $temp 'uncreated-root'))} 'V2_EXISTING_OR_PARTIAL_STATE_NO_RETRY'
    if([IO.File]::ReadAllText($claim) -cne 'FIRST_FAILURE_RETAINED'){throw 'CLAIM_OVERWRITTEN'}
    # Ordinary fixture only; retained deliberately, no protected evidence removed.
}
Check 'fixed protected action rejects fake approval fields and cross-purpose reuse' {
    $policy=[pscustomobject]@{keyId='maintenance-test';hostId=('1'*32);identityDigest=('a'*64);stableDeployment=[pscustomobject]@{installationDigest=('b'*64)}}
    $v=[pscustomobject]@{schema='causetrail.authority-operation.v2';purpose='CAUSETRAIL_PROTECTED_AUTHORITY_V2';phase='INSTALL_ADMISSION';environment='PRODUCTION';approvalId=('1'*32);
        keyId='maintenance-test';hostId=('1'*32);identityDigest=('a'*64);planSha256=('c'*64);installationDigest=('b'*64);evidenceDigest=('d'*64);
        issuedAt=[DateTimeOffset]::UtcNow.AddMinutes(-1).ToString('o');expiresAt=[DateTimeOffset]::UtcNow.AddMinutes(5).ToString('o');maximumUses=1;retries=0;roleStarts=0;paidRequests=0}
    Assert-V2ActionContent $v $policy 'INSTALL_ADMISSION' ('c'*64)
    Reject {Assert-V2ActionContent $v $policy 'FINALIZE_ADMISSION' ('c'*64)} 'V2_FIXED_ACTION_REJECTED'
    $v|Add-Member -NotePropertyName approved -NotePropertyValue $true
    Reject {Assert-V2ActionContent $v $policy 'INSTALL_ADMISSION' ('c'*64)} 'V2_FIELDS_REJECTED'
}
[ordered]@{status='PASS_OFFLINE_CONTENT_GUARDS_ONLY';checks=$results;productionKeysGenerated=0;signatures=0;protectedOperations=0;
    actualHighCngAcl='NOT_VERIFIED';actualMediumKeyDenial='NOT_VERIFIED';actualAdmission='NOT_VERIFIED'}|ConvertTo-Json -Depth 10
