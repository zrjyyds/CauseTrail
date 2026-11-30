param([Parameter(Mandatory=$true)][string]$Signer,[Parameter(Mandatory=$true)][string]$Commands,[Parameter(Mandatory=$true)][string]$BootstrapSource)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$script:InstallGrantUtf8=[Text.UTF8Encoding]::new($false,$true)
$script:count=0
$tokens=$null;$errors=$null;$ast=[Management.Automation.Language.Parser]::ParseFile($Signer,[ref]$tokens,[ref]$errors)
if($errors.Count){throw 'TEST_ACTIVATION_SIGNER_PS51_AST_FAILED'}
$count++
$blocks=[regex]::Matches((Get-Content -LiteralPath $Commands -Raw),'(?ms)^\x60{3}powershell\r?\n(.*?)^\x60{3}')
if($blocks.Count -ne 4){throw 'TEST_ACTIVATION_COMMAND_BLOCK_COUNT'}
foreach($block in $blocks){
    $commandTokens=$null;$commandErrors=$null
    $null=[Management.Automation.Language.Parser]::ParseInput($block.Groups[1].Value,[ref]$commandTokens,[ref]$commandErrors)
    if($commandErrors.Count){throw 'TEST_ACTIVATION_COMMAND_PS51_AST_FAILED'}
    $count++
}
# Extract only pure functions. Never run the generated entry body or CNG store lookup.
foreach($name in @('Require-InstallGrant','Get-FixedInstallGrantPins','Get-InstallGrantHash','Read-InstallGrantStrictJson','Assert-InstallGrantWindow','Get-FixedInstallGrantPayloads','Invoke-InstallGrantFrozenVerification','Require-Activation','Get-ActivationContract','Assert-ActivationScope','Assert-ActivationSecurity')){
    $nodes=@($ast.FindAll({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $name},$false))
    if($nodes.Count -ne 1){throw ('TEST_ACTIVATION_FUNCTION_UNIQUE:'+ $name)}
    . ([scriptblock]::Create($nodes[0].Extent.Text))
}
function Assert-Rejection([scriptblock]$Action){
    $caught=$false
    try{& $Action}catch{$caught=$true}
    if(-not $caught){throw 'TEST_ACTIVATION_REJECTION_MISSING'}
    $script:count++
}
$rsa=[Security.Cryptography.RSACng]::new(3072)
try{
    $pins=Get-FixedInstallGrantPins
    $public=$rsa.ExportParameters($false);$modulus=[Convert]::ToBase64String($public.Modulus);$exponent=[Convert]::ToBase64String($public.Exponent)
    $policy=[pscustomobject]@{keyId=$pins.keyId;hostId=$pins.hostId;maintenanceSid=$pins.maintenanceSid;approverSid=$pins.approverSid;publicKey=[pscustomobject]@{modulus=$modulus;exponent=$exponent};publicKeySha256=(Get-InstallGrantHash ($script:InstallGrantUtf8.GetBytes('CAUSETRAIL_MAINTENANCE_RSA_SHA256_V1'+[char]10+$modulus+[char]10+$exponent)))}
    $issued=[DateTimeOffset]::UtcNow.AddMinutes(-1).ToString('yyyy-MM-ddTHH:mm:ss.fffZ');$expires=[DateTimeOffset]::UtcNow.AddMinutes(10).ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
    $sddl='O:BAG:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)'
    $payload=(Get-FixedInstallGrantPayloads $policy $null ('b'*32) $issued $expires $sddl ('e'*64)).bootstrap
    if($payload.purpose -cne 'CAUSETRAIL_BOOTSTRAP_REPLACEMENT_CONSUMER_ACTIVATION_V1' -or $payload.activationEntrySha256 -cne $pins.activationEntrySha256){throw 'TEST_ACTIVATION_PURPOSE_OR_ENTRY_MISMATCH'}
    $count++
    $bytes=$script:InstallGrantUtf8.GetBytes(($payload|ConvertTo-Json -Depth 12 -Compress))
    $signature=$rsa.SignData($bytes,[Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1)
    $envelope=[pscustomobject]@{schema='causetrail.maintenance.grant.v1';payloadBase64=[Convert]::ToBase64String($bytes);signatureBase64=[Convert]::ToBase64String($signature)}
    $source=[IO.File]::ReadAllBytes($BootstrapSource)
    Invoke-InstallGrantFrozenVerification $source $envelope $policy $null 'activation' $bytes
    $count++
    foreach($field in @('activationEntrySha256','target','purpose','planSha256','targetSddl')){
        $old=$payload.$field;$payload.$field='incorrect'
        Assert-Rejection {$null=Assert-ActivationScope $payload $policy $pins.activationEntrySha256 ([DateTimeOffset]::UtcNow)}
        $payload.$field=$old
    }
    Assert-Rejection {$null=Get-FixedInstallGrantPayloads $policy $null ('b'*32) $issued $expires 'O:BAG:BAD:P(A;;FA;;;WD)' ('e'*64)}
    $signature[0]=$signature[0] -bxor 1;$envelope.signatureBase64=[Convert]::ToBase64String($signature)
    Assert-Rejection {Invoke-InstallGrantFrozenVerification $source $envelope $policy $null 'activation' $bytes}
    [pscustomobject]@{status='PASS_OFFLINE_CONSUMER_ACTIVATION_SIGNER_HELPERS';cases=$count;productionPrivateKeyCalls=0;protectedReads=0;protectedWrites=0;inMemoryTestKeyOnly=$true}|ConvertTo-Json -Compress
}finally{$rsa.Dispose()}
