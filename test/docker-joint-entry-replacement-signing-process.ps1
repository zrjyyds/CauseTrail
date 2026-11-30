param([Parameter(Mandatory=$true)][string]$Signer,[Parameter(Mandatory=$true)][string]$Operator,[Parameter(Mandatory=$true)][string]$BootstrapSource)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$script:InstallGrantUtf8=[Text.UTF8Encoding]::new($false,$true)
$script:count=0
$tokens=$null;$errors=$null;$ast=[Management.Automation.Language.Parser]::ParseFile($Signer,[ref]$tokens,[ref]$errors)
if($errors.Count -ne 0){throw 'TEST_PS51_SYNTAX_REJECTED'}
$count++
$opTokens=$null;$opErrors=$null;$null=[Management.Automation.Language.Parser]::ParseFile($Operator,[ref]$opTokens,[ref]$opErrors)
if($opErrors.Count -ne 0){throw 'TEST_OPERATOR_PS51_SYNTAX_REJECTED'}
$count++
# Pure function extraction only: the signing entry body, CurrentUser store and
# protected IO are never called. The only private key is ephemeral in memory.
foreach($name in @('Require-InstallGrant','Get-FixedInstallGrantPins','Get-InstallGrantHash','Read-InstallGrantStrictJson','Assert-InstallGrantWindow','Get-FixedInstallGrantPayloads','Invoke-InstallGrantFrozenVerification','Require-Replacement','Get-ReplacementContract','Assert-ReplacementScope','Get-ReplacementSecurityPin','Assert-ReplacementSecurity')){
    $nodes=@($ast.FindAll({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $name},$false))
    if($nodes.Count -ne 1){throw 'TEST_FUNCTION_NOT_UNIQUE'}
    . ([scriptblock]::Create($nodes[0].Extent.Text))
}
function Assert-Rejection([scriptblock]$Action,[string]$Expected){
    $caught=$null
    try{& $Action}catch{$caught=$_.Exception.Message}
    if($caught -cne $Expected){throw ('TEST_REJECTION_MISMATCH expected='+$Expected+' actual='+$caught)}
    $script:count++
}
$pins=Get-FixedInstallGrantPins
$rsa=[Security.Cryptography.RSACng]::new(3072)
try{
    $public=$rsa.ExportParameters($false);$modulus=[Convert]::ToBase64String($public.Modulus);$exponent=[Convert]::ToBase64String($public.Exponent)
    $policy=[pscustomobject]@{keyId=$pins.keyId;hostId=$pins.hostId;maintenanceSid=$pins.maintenanceSid;approverSid=$pins.approverSid;publicKey=[pscustomobject]@{modulus=$modulus;exponent=$exponent};publicKeySha256=(Get-InstallGrantHash ($script:InstallGrantUtf8.GetBytes('CAUSETRAIL_MAINTENANCE_RSA_SHA256_V1'+[char]10+$modulus+[char]10+$exponent)))}
    $issued=[DateTimeOffset]::UtcNow.AddMinutes(-1).ToString('yyyy-MM-ddTHH:mm:ss.fffZ');$expires=[DateTimeOffset]::UtcNow.AddMinutes(10).ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
    $sddl='O:BAG:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)'
    $payload=(Get-FixedInstallGrantPayloads $policy $null ('b'*32) $issued $expires $sddl $sddl ('e'*64)).bootstrap
    if($payload.purpose -cne 'CAUSETRAIL_DOCKER_BOOTSTRAP_ENTRY_REPLACEMENT_V1' -or $payload.consumerSha256 -cne $pins.replacementConsumerSha256){throw 'TEST_PAYLOAD_WRONG_PURPOSE'}
    $count++
    # Exact retained production SDDLs; no protected files or ACLs are read here.
    $realTargetSddl='O:BAG:S-1-5-21-4275230604-61085315-700931950-513D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;0x1200a9;;;S-1-5-21-4275230604-61085315-700931950-1001)(A;;0x1200a9;;;S-1-5-21-4275230604-61085315-700931950-1032)'
    $realParentSddl='O:BAG:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;S-1-5-21-4275230604-61085315-700931950-1032)'
    $real=(Get-FixedInstallGrantPayloads $policy $null ('b'*32) $issued $expires $realTargetSddl $realParentSddl ('e'*64)).bootstrap
    if($real.expectedTargetSddl -cne $realTargetSddl -or $real.expectedParentSddl -cne $realParentSddl){throw 'TEST_REAL_SDDL_BYTES_CHANGED'}
    $count++
    $directory=[Security.AccessControl.DirectorySecurity]::new();$directory.SetSecurityDescriptorSddlForm($realParentSddl)
    Assert-ReplacementSecurity $directory $realParentSddl
    $file=[Security.AccessControl.FileSecurity]::new();$file.SetSecurityDescriptorSddlForm($realTargetSddl)
    Assert-ReplacementSecurity $file $realTargetSddl
    $count++
    $untrusted=[Security.AccessControl.DirectorySecurity]::new();$untrusted.SetSecurityDescriptorSddlForm($realParentSddl+'(A;OICI;FA;;;WD)')
    $untrustedSddl=$untrusted.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]'Owner,Group,Access')
    Assert-Rejection {$null=Get-FixedInstallGrantPayloads $policy $null ('b'*32) $issued $expires $realTargetSddl $untrustedSddl ('e'*64)} 'REPLACEMENT_UNTRUSTED_WRITER'
    Assert-Rejection {$null=Get-FixedInstallGrantPayloads $policy $null ('b'*32) $issued $expires $realTargetSddl ($realParentSddl.Replace('O:BA','O:S-1-5-21-4275230604-61085315-700931950-1001')) ('e'*64)} 'REPLACEMENT_ACL_PIN_REJECTED'
    Assert-Rejection {Assert-ReplacementSecurity $directory ($realParentSddl.Replace('OICI','OI'))} 'REPLACEMENT_ACL_PIN_REJECTED'
    $payloadBytes=$script:InstallGrantUtf8.GetBytes(($payload|ConvertTo-Json -Depth 12 -Compress))
    $signature=$rsa.SignData($payloadBytes,[Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1)
    $envelope=[pscustomobject]@{schema='causetrail.maintenance.grant.v1';payloadBase64=[Convert]::ToBase64String($payloadBytes);signatureBase64=[Convert]::ToBase64String($signature)}
    $source=[IO.File]::ReadAllBytes($BootstrapSource)
    Invoke-InstallGrantFrozenVerification $source $envelope $policy $null 'replacement' $payloadBytes
    $count++
    $payload.consumerSha256=('0'*64)
    Assert-Rejection {$null=Assert-ReplacementScope $payload $policy $pins.replacementConsumerSha256 ([DateTimeOffset]::UtcNow)} 'REPLACEMENT_TRUST_OR_CONSUMER_MISMATCH'
    $payload.consumerSha256=$pins.replacementConsumerSha256;$payload.target='C:\arbitrary.ps1'
    Assert-Rejection {$null=Assert-ReplacementScope $payload $policy $pins.replacementConsumerSha256 ([DateTimeOffset]::UtcNow)} 'REPLACEMENT_FIXED_SCOPE_REJECTED'
    $payload.target=(Get-ReplacementContract).target;$payload.planSha256=('0'*64)
    Assert-Rejection {$null=Assert-ReplacementScope $payload $policy $pins.replacementConsumerSha256 ([DateTimeOffset]::UtcNow)} 'REPLACEMENT_FIXED_SCOPE_REJECTED'
    $payload.planSha256=$pins.planSha256;$payload.maxUses=2
    Assert-Rejection {$null=Assert-ReplacementScope $payload $policy $pins.replacementConsumerSha256 ([DateTimeOffset]::UtcNow)} 'REPLACEMENT_FIXED_SCOPE_REJECTED'
    $payload.maxUses=1;$payload.expiresAt=[DateTimeOffset]::UtcNow.AddSeconds(-1).ToString('o')
    Assert-Rejection {$null=Assert-ReplacementScope $payload $policy $pins.replacementConsumerSha256 ([DateTimeOffset]::UtcNow)} 'REPLACEMENT_GRANT_EXPIRED_OR_INVALID'
    $payload.expiresAt=$expires;$payload.readbackEvidenceSha256=''
    Assert-Rejection {$null=Assert-ReplacementScope $payload $policy $pins.replacementConsumerSha256 ([DateTimeOffset]::UtcNow)} 'REPLACEMENT_APPROVAL_OR_EVIDENCE_REQUIRED'
    Assert-Rejection {$null=Get-FixedInstallGrantPayloads $policy $null ('b'*32) $issued $expires 'O:BAG:BAD:P(A;;FA;;;WD)' $sddl ('e'*64)} 'REPLACEMENT_UNTRUSTED_WRITER'
    $signature[0]=$signature[0] -bxor 1;$envelope.signatureBase64=[Convert]::ToBase64String($signature)
    Assert-Rejection {Invoke-InstallGrantFrozenVerification $source $envelope $policy $null 'replacement' $payloadBytes} 'BOOTSTRAP_RSA_REJECTED'
    $signature[0]=$signature[0] -bxor 1;$envelope.signatureBase64=[Convert]::ToBase64String($signature)
    Assert-Rejection {Invoke-InstallGrantFrozenVerification $source $envelope $policy $null 'replacement' $script:InstallGrantUtf8.GetBytes('different')} 'INSTALL_GRANT_PAYLOAD_BYTES_CHANGED'
    $gate=@($ast.FindAll({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq 'Invoke-RecoveryFixedPinGate'},$false))
    if($gate.Count -ne 1){throw 'TEST_GATE_NOT_UNIQUE'}
    $temporary=Join-Path ([IO.Path]::GetTempPath()) ('causetrail-replacement-sidecar-'+[Guid]::NewGuid().ToString('N')+'.mjs')
    try{
        [IO.File]::WriteAllBytes($temporary,$script:InstallGrantUtf8.GetBytes('throw new Error("MUST_NEVER_EXECUTE")'))
        $definition=$gate[0].Extent.Text
        $originalLine=@($definition -split "`n"|Where-Object{$_ -match '^    \$sidecar='})
        if($originalLine.Count -ne 1){throw 'TEST_SIDECAR_LINE_NOT_UNIQUE'}
        $definition=$definition.Replace($originalLine[0],("    `$sidecar='"+$temporary+"'"))
        . ([scriptblock]::Create($definition))
        $noReparse=@($ast.FindAll({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq 'Assert-InstallGrantNoReparse'},$false))
        . ([scriptblock]::Create($noReparse[0].Extent.Text))
        Assert-Rejection {Invoke-RecoveryFixedPinGate} 'INSTALL_GRANT_RECOVERY_GATE_EXECUTABLE_HASH_REJECTED'
    }finally{if([IO.File]::Exists($temporary)){[IO.File]::Delete($temporary)}}
    [pscustomobject]@{status='PASS_OFFLINE_REPLACEMENT_SIGNER_HELPER';cases=$count;realParentSddlRegression='PASS_OFFLINE_RETAINED_SDDL_NOT_LIVE_ACL';productionPrivateKeyCalls=0;protectedReads=0;protectedWrites=0;temporaryInMemoryTestKeyOnly=$true}|ConvertTo-Json -Compress
}finally{$rsa.Dispose()}
