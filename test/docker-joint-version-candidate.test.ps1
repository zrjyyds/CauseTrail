param([Parameter(Mandatory=$true)][string]$BindingsPath,[Parameter(Mandatory=$true)][string]$FixtureRoot)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$v=Get-Content -LiteralPath $BindingsPath -Raw|ConvertFrom-Json
$script:InstallGrantUtf8=[Text.UTF8Encoding]::new($false,$true)
$cases=[Collections.Generic.List[object]]::new()
function Need([bool]$Ok,[string]$Code){if(-not $Ok){throw $Code}}
function Check([string]$Name,[scriptblock]$Body){try{& $Body;$cases.Add(@{name=$Name;status='PASS_OFFLINE'})}catch{$cases.Add(@{name=$Name;status='FAIL_OFFLINE';code=$_.Exception.Message})}}
function Reject([scriptblock]$Body){$caught=$false;try{$null=& $Body}catch{$caught=$true};Need $caught 'EXPECTED_REJECTION'}
function Import-Functions([string]$Path){
    $tokens=$null;$errors=$null;$ast=[Management.Automation.Language.Parser]::ParseFile($Path,[ref]$tokens,[ref]$errors)
    Need (@($errors).Count -eq 0) ('ACTUAL_SOURCE_SYNTAX:'+ $Path)
    foreach($f in @($ast.FindAll({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst]},$false))){. ([scriptblock]::Create($f.Extent.Text))}
}
$now=[DateTimeOffset]::UtcNow;$issued=$now.AddMinutes(-1).UtcDateTime.ToString('o');$expires=$now.AddHours(1).UtcDateTime.ToString('o')
$sddl='O:BAG:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)'
$evidence='a'*64
foreach($kind in @('replacement','activation','install')){
    $filename=@{replacement='BOOTSTRAP_ENTRY_REPLACEMENT_SIGNER.ps1';activation='BOOTSTRAP_CONSUMER_ACTIVATION_SIGNER.ps1';install='Invoke-DockerJointInstallGrantSigning.ps1'}[$kind]
    . Import-Functions (Join-Path $v.tools $filename)
    $locks=[Collections.Generic.List[IDisposable]]::new()
    try{
        Check ($kind+'-actual-final-inputs-and-pin-gate') {
            $inputs=Read-FixedSigningInputs $locks
            Need ($inputs.plan.deploymentId -ceq $v.deploymentId -and $inputs.request.installationDigest -ceq $v.installationDigest) 'FINAL_INPUT_PROFILE'
        }
        # Function calls only. No main, protected IO, certificates or production candidates.
        $policy=Get-Content -LiteralPath (Join-Path $v.planRoot 'inputs\old-maintenance-policy.raw.json') -Raw|ConvertFrom-Json
        $request=Get-Content -LiteralPath (Join-Path $v.planRoot 'stable-review-package\installation-request.json') -Raw|ConvertFrom-Json
        if($kind -ceq 'replacement'){
            $app=Get-FixedInstallGrantPayloads $policy $request ('1'*32) $issued $expires $sddl $sddl $evidence
            . Import-Functions $v.replacement
            Check 'replacement-signer-payload-actual-consumer' {
                $null=Assert-ReplacementScope $app.bootstrap $policy $v.replacementSha256 $now
                Need ((Get-ReplacementContract).oldSha256 -ceq $v.authorization.productionBaselineBootstrap) 'PRODUCTION_BASELINE_CHANGED'
                Need ((Get-ReplacementContract).newSha256 -ceq $v.entrySha256) 'NEW_ENTRY_PIN'
                $bad=$app.bootstrap|ConvertTo-Json -Depth 20|ConvertFrom-Json;$bad.planSha256='dc89520cb9029a577f294414380f4925727bfb39e35533d82d9cea3fe38e6739'
                Reject {Assert-ReplacementScope $bad $policy $v.replacementSha256 $now}
            }
        }elseif($kind -ceq 'activation'){
            $app=Get-FixedInstallGrantPayloads $policy $request ('1'*32) $issued $expires $sddl $evidence
            . Import-Functions $v.activation
            Check 'activation-signer-payload-actual-consumer' {
                $null=Assert-ActivationScope $app.bootstrap $policy $v.activationSha256 $now
                Need ((Get-ActivationContract).source -ceq $v.replacement -and (Get-ActivationContract).consumerSha256 -ceq $v.replacementSha256) 'CONSUMER_CROSS_PIN'
                $bad=$app.bootstrap|ConvertTo-Json -Depth 20|ConvertFrom-Json;$bad.consumerSha256='56bcb62a2c261f8d374fcc0f9d7ca62000c5b7f3facc5f0afdf1fe53c78f6f3b'
                Reject {Assert-ActivationScope $bad $policy $v.activationSha256 $now}
            }
        }else{
            Check 'install-pair-new-request-only-and-rsa-consumer' {
                $app=Get-FixedInstallGrantPayloads $policy $request ('1'*32) ('2'*32) $issued $expires
                Need ($app.controller.requestDigest -ceq $v.requestDigest -and $app.bootstrap.planSha256 -ceq $v.planSha256) 'INSTALL_SCOPE'
                $oldRequest=$request|ConvertTo-Json -Depth 20|ConvertFrom-Json;$oldRequest.installationDigest='d211d457dc6a50d3db5ffa812c956d0e37d0b54a2f6730e549463922c3cbf54b'
                Reject {Get-FixedInstallGrantPayloads $policy $oldRequest ('1'*32) ('2'*32) $issued $expires}
                $rsa=[Security.Cryptography.RSACng]::new(3072)
                try{
                    $key=$rsa.ExportParameters($false);$policy.publicKey.modulus=[Convert]::ToBase64String($key.Modulus);$policy.publicKey.exponent=[Convert]::ToBase64String($key.Exponent)
                    $policy.publicKeySha256=Get-InstallGrantHash ($script:InstallGrantUtf8.GetBytes('CAUSETRAIL_MAINTENANCE_RSA_SHA256_V1'+[char]10+$policy.publicKey.modulus+[char]10+$policy.publicKey.exponent))
                    $payload=$script:InstallGrantUtf8.GetBytes(($app.bootstrap|ConvertTo-Json -Depth 30 -Compress))
                    $envelope=[pscustomobject]@{schema='causetrail.maintenance.grant.v1';payloadBase64=[Convert]::ToBase64String($payload);signatureBase64=[Convert]::ToBase64String($rsa.SignData($payload,[Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1))}
                    $plan=Get-Content -LiteralPath (Join-Path $v.planRoot 'BOOTSTRAP_PLAN.json') -Raw|ConvertFrom-Json
                    Invoke-InstallGrantFrozenVerification ([IO.File]::ReadAllBytes((Join-Path $v.planRoot $plan.entry.source))) $envelope $policy $plan 'bootstrap' $payload
                }finally{$rsa.Dispose()}
            }
        }
    }finally{foreach($lock in $locks){$lock.Dispose()}}
}
Check 'all-final-powershell-candidate-files-parse' {
    foreach($file in @(Get-ChildItem -LiteralPath $v.tools -Filter '*.ps1')+@(Get-Item -LiteralPath $v.activation)+@(Get-Item -LiteralPath $v.replacement)){
        $t=$null;$e=$null;$null=[Management.Automation.Language.Parser]::ParseFile($file.FullName,[ref]$t,[ref]$e)
        Need (@($e).Count -eq 0) ('SYNTAX:'+ $file.FullName)
    }
}
$fail=@($cases|Where-Object {$_.status -ceq 'FAIL_OFFLINE'}).Count
@{status=$(if($fail){'FAIL_OFFLINE'}else{'PASS_OFFLINE'});cases=$cases;productionKeyCalls=0;protectedWrites=0;claimConsumption=0}|ConvertTo-Json -Depth 8
if($fail){exit 1}
