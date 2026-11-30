param([Parameter(Mandatory=$true)][string]$Signer,[Parameter(Mandatory=$true)][string]$Operator,[Parameter(Mandatory=$true)][string]$BootstrapSource)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$script:InstallGrantUtf8=[Text.UTF8Encoding]::new($false,$true)
$count=0
# Extract only the verifier helper and its pure dependencies. Never execute the
# signer body or a production custody/ACL/file function in this fixture.
foreach($file in @($Signer,$Operator)){
    $tokens=$null;$errors=$null
    $ast=[Management.Automation.Language.Parser]::ParseFile($file,[ref]$tokens,[ref]$errors)
    if($errors.Count -ne 0){throw 'TEST_PS51_PARSE_FAILED'}
    $count++
    if($file -ceq $Signer){$signerAst=$ast}
}
foreach($name in @('Require-InstallGrant','Get-FixedInstallGrantPins','Get-InstallGrantHash','Read-InstallGrantStrictJson','Assert-RecoveryExistingControllerGrant')){
    $found=@($signerAst.FindAll({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $name},$false))
    if($found.Count -ne 1){throw 'TEST_FUNCTION_NOT_UNIQUE'}
    . ([scriptblock]::Create($found[0].Extent.Text))
}
Add-Type -TypeDefinition 'public static class CauseTrailMaintenanceTokenV1 { public static void AssertFile(object handle,string path){} }'
function Assert-InstallGrantProtected([string]$Path,[string[]]$ExtraWriters){$null=$Path;$null=$ExtraWriters}
function Read-InstallGrantLocked([string]$Path,[string]$Expected,$Locks){
    $null=$Path
    Require-InstallGrant ((Get-InstallGrantHash $script:FixtureEnvelope) -ceq $Expected) 'INSTALL_GRANT_SOURCE_HASH_MISMATCH'
    $Locks.Add([pscustomobject]@{SafeFileHandle=$null})|Out-Null
    return ,$script:FixtureEnvelope
}
$pins=Get-FixedInstallGrantPins
$request=[pscustomobject][ordered]@{protocol='causetrail-controller-stable-install-request-v1';versionId=$pins.versionId;installationDigest=$pins.installationDigest;target=('C:\Program Files\MiniCodeJointController\versions\controller-'+$pins.versionId)}
$issued=[DateTimeOffset]::UtcNow.AddMinutes(-2).ToString('o');$expires=[DateTimeOffset]::UtcNow.AddMinutes(20).ToString('o')
$payload=[pscustomobject][ordered]@{purpose='CAUSETRAIL_HOST_MAINTENANCE_V1';environment='PRODUCTION';approvalId=('a'*32);keyId=$pins.keyId;hostId=$pins.hostId;maintenanceSid=$pins.maintenanceSid;operation='DEPLOY_FROZEN_REUSABLE_CONTROLLER_V1';maxUses=1;retries=0;roleStarts=0;paidRequests=0;issuedAt=$issued;expiresAt=$expires;requestDigest=$pins.requestDigest;installationRequest=$request}
$rsa=[Security.Cryptography.RSACng]::new(3072)
try{
    $public=$rsa.ExportParameters($false)
    $modulus=[Convert]::ToBase64String($public.Modulus);$exponent=[Convert]::ToBase64String($public.Exponent)
    $policy=[pscustomobject]@{publicKey=[pscustomobject]@{modulus=$modulus;exponent=$exponent};publicKeySha256=(Get-InstallGrantHash ($script:InstallGrantUtf8.GetBytes('CAUSETRAIL_MAINTENANCE_RSA_SHA256_V1'+[char]10+$modulus+[char]10+$exponent)))}
    $inputs=[pscustomobject]@{policy=$policy;request=$request;bootstrapSource=[IO.File]::ReadAllBytes($BootstrapSource)}
    function Set-FixtureEnvelope {
        $bytes=$script:InstallGrantUtf8.GetBytes(($payload|ConvertTo-Json -Depth 12 -Compress))
        $signature=$rsa.SignData($bytes,[Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1)
        $script:FixtureEnvelope=$script:InstallGrantUtf8.GetBytes((([pscustomobject][ordered]@{schema='causetrail.maintenance.grant.v1';payloadBase64=[Convert]::ToBase64String($bytes);signatureBase64=[Convert]::ToBase64String($signature)})|ConvertTo-Json -Compress))
    }
    function Invoke-Fixture([string]$Approval='TEST_EXPLICIT_RECOVERY_ONLY',[string]$BootstrapExpires=$expires,[string]$Expected=(Get-InstallGrantHash $script:FixtureEnvelope)){
        $held=[Collections.Generic.List[object]]::new()
        Assert-RecoveryExistingControllerGrant $Expected $Approval $BootstrapExpires $inputs $held
    }
    function Assert-Rejection([scriptblock]$Action,[string]$Code){
        $caught=$null
        try{& $Action}catch{$caught=$_.Exception.Message}
        if($caught -cne $Code){throw ('TEST_REJECTION_MISMATCH expected='+$Code+' actual='+$caught)}
        $script:count++
    }
    Set-FixtureEnvelope
    Invoke-Fixture
    $count++
    Assert-Rejection {Invoke-Fixture -Approval ''} 'INSTALL_GRANT_CONTROLLER_REUSE_EXPLICIT_APPROVAL_REQUIRED'
    Assert-Rejection {Invoke-Fixture -Expected ('0'*64)} 'INSTALL_GRANT_SOURCE_HASH_MISMATCH'
    $before=$script:FixtureEnvelope
    $envelope=$script:InstallGrantUtf8.GetString($before)|ConvertFrom-Json
    $signature=[Convert]::FromBase64String($envelope.signatureBase64);$signature[0]=$signature[0] -bxor 1;$envelope.signatureBase64=[Convert]::ToBase64String($signature)
    $script:FixtureEnvelope=$script:InstallGrantUtf8.GetBytes(($envelope|ConvertTo-Json -Compress))
    Assert-Rejection {Invoke-Fixture} 'BOOTSTRAP_RSA_REJECTED'
    $script:FixtureEnvelope=$before
    Assert-Rejection {Invoke-Fixture -BootstrapExpires ([DateTimeOffset]::Parse($expires).AddSeconds(1).ToString('o'))} 'INSTALL_GRANT_BOOTSTRAP_EXCEEDS_EXISTING_CONTROLLER_WINDOW'
    $payload.expiresAt=[DateTimeOffset]::UtcNow.AddSeconds(-1).ToString('o');Set-FixtureEnvelope
    Assert-Rejection {Invoke-Fixture} 'INSTALL_GRANT_EXISTING_CONTROLLER_EXPIRED_BLOCKED_NO_REISSUE'
    $payload.expiresAt=$expires;$payload.operation='OTHER_OPERATION';Set-FixtureEnvelope
    Assert-Rejection {Invoke-Fixture} 'INSTALL_GRANT_CONTROLLER_SCOPE_REJECTED'
    $payload.operation='DEPLOY_FROZEN_REUSABLE_CONTROLLER_V1'
    $payload.installationRequest=[pscustomobject]@{protocol=$request.protocol;versionId=$request.versionId;installationDigest=('0'*64);target=$request.target};Set-FixtureEnvelope
    Assert-Rejection {Invoke-Fixture} 'INSTALL_GRANT_CONTROLLER_REQUEST_REJECTED'
    $payload.installationRequest=$request;$payload.issuedAt=[DateTimeOffset]::UtcNow.AddMinutes(1).ToString('o');Set-FixtureEnvelope
    Assert-Rejection {Invoke-Fixture} 'INSTALL_GRANT_EXISTING_CONTROLLER_EXPIRED_BLOCKED_NO_REISSUE'
    [pscustomobject]@{status='PASS_OFFLINE_RECOVERY_HANDOFF_HELPER';cases=$count;protectedReads=0;protectedWrites=0;productionPrivateKeyCalls=0;temporaryInMemoryTestKeyOnly=$true}|ConvertTo-Json -Compress
}finally{$rsa.Dispose()}
