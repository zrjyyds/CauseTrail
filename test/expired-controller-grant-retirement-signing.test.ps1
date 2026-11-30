[CmdletBinding()]
param([string]$Root='D:\MiniCode\minicode-reproduction\outputs\causetrail-e2e-blockers-20261111',[switch]$SecurityRegressionOnly)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$script:InstallGrantUtf8=[Text.UTF8Encoding]::new($false,$true)
$signer=Join-Path $Root 'retirement-package-final\EXPIRED_CONTROLLER_GRANT_RETIREMENT_SIGNER.ps1'
$tokens=$null;$errors=$null;$ast=[Management.Automation.Language.Parser]::ParseFile($signer,[ref]$tokens,[ref]$errors)
if(@($errors).Count){throw 'RETIREMENT_SIGNER_AST_FAILED'}
foreach($node in $ast.FindAll({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst]},$false)){. ([scriptblock]::Create($node.Extent.Text))}
$held=[Collections.Generic.List[IDisposable]]::new();$rsa=[Security.Cryptography.RSACng]::new(3072)
$run=Join-Path $Root ('retirement-signing-fixture-'+[Guid]::NewGuid().ToString('N'));$null=[IO.Directory]::CreateDirectory($run)
$cases=[Collections.Generic.List[object]]::new()
function Need([bool]$Ok,[string]$Code){if(-not $Ok){throw $Code}}
function Check([string]$Name,[scriptblock]$Body){if($SecurityRegressionOnly -and $Name -cnotmatch '^production-sddl-'){return};try{& $Body;$cases.Add(@{name=$Name;status='PASS_OFFLINE'})}catch{$cases.Add(@{name=$Name;status='FAIL_OFFLINE';code=$_.Exception.Message})}}
$pins=Get-FixedInstallGrantPins
$policy=Get-Content -LiteralPath (Join-Path $pins.planRoot 'inputs\old-maintenance-policy.raw.json') -Raw|ConvertFrom-Json
$request=Get-Content -LiteralPath (Join-Path $pins.planRoot 'stable-review-package\installation-request.json') -Raw|ConvertFrom-Json
$sddl='O:BAG:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)'
$receipt=@{schema='causetrail.controller.expired-grant-retirement.readback.v1';status='OBSERVED_NOT_AUTHORIZED';originalSignature='VERIFIED_RSA_SHA256_PKCS1';oldGrantExpired=$true;requestDigest=$pins.requestDigest;installationDigest=$pins.installationDigest;oldGrantSha256=('f'*64);oldGrantSddl=$sddl;approvalsSddl=$sddl;stateSddl=$sddl}
$receipt.oldGrantSddl=$sddl.Replace('D:P','D:')
$evidence=Join-Path $run 'fixture-readback.json';[IO.File]::WriteAllText($evidence,($receipt|ConvertTo-Json -Compress),$script:InstallGrantUtf8)
$evidenceSha=(Get-FileHash -LiteralPath $evidence -Algorithm SHA256).Hash.ToLowerInvariant()
$issued=[DateTimeOffset]::UtcNow.AddMinutes(-1).UtcDateTime.ToString('yyyy-MM-ddTHH:mm:ss.fffZ');$expires=[DateTimeOffset]::UtcNow.AddHours(1).UtcDateTime.ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
try{
    $actualPath='D:\MiniCode\minicode-reproduction\outputs\causetrail-e2e-blockers-20261111\OLD_CONTROLLER_GRANT_READBACK.json'
    $actualSha='26195d1abf5d57d9119bd54a8ca69dc07d585b52e6f44a79d65fab3eb9b6d5f6'
    Need ((Get-FileHash -LiteralPath $actualPath -Algorithm SHA256).Hash.ToLowerInvariant() -ceq $actualSha) 'ACTUAL_READBACK_RAW_PIN'
    $actual=Get-Content -LiteralPath $actualPath -Raw|ConvertFrom-Json
    Check 'production-sddl-final-signer-builds-payload-from-actual-pinned-receipt' {
        $result=Get-FixedInstallGrantPayloads $policy $request ('a'*32) $issued $expires $actualPath $actualSha
        foreach($field in @('oldGrantSha256','oldGrantSddl','approvalsSddl','stateSddl')){Need ($result.bootstrap.$field -ceq $actual.$field) 'ACTUAL_SECURITY_BINDING_CHANGED'}
        Need ($result.bootstrap.entrySha256 -ceq (Get-FileHash -LiteralPath (Get-RetirementContract).entrySource -Algorithm SHA256).Hash.ToLowerInvariant()) 'NEW_CONSUMER_PIN_MISMATCH'
    }
    Check 'production-sddl-final-signer-rejects-wrong-inheritance-and-writer' {
        foreach($field in @('oldGrantSddl','approvalsSddl','stateSddl','dangerousWriter')){
            $bad=$actual|ConvertTo-Json -Depth 10|ConvertFrom-Json
            if($field -ceq 'oldGrantSddl'){$bad.$field=$bad.$field.Replace('D:','D:P')}
            elseif($field -ceq 'dangerousWriter'){$bad.oldGrantSddl+='(A;ID;FA;;;WD)'}
            else{$bad.$field=$bad.$field.Replace('D:P','D:')}
            $p=Join-Path $run ($field+'.json');[IO.File]::WriteAllText($p,($bad|ConvertTo-Json -Depth 10 -Compress),$script:InstallGrantUtf8)
            $rejected=$false;try{$null=Get-FixedInstallGrantPayloads $policy $request ('a'*32) $issued $expires $p ((Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash.ToLowerInvariant())}catch{$rejected=$true}
            Need $rejected ('WRONG_SECURITY_ACCEPTED_'+$field)
        }
    }
    Check 'actual-generated-signer-builds-only-retirement-from-locked-evidence' {
        $payloads=Get-FixedInstallGrantPayloads $policy $request ('a'*32) $issued $expires $evidence $evidenceSha
        Need ($payloads.bootstrap.purpose -ceq 'CAUSETRAIL_EXPIRED_CONTROLLER_GRANT_RETIREMENT_V1' -and $payloads.bootstrap.entrySha256 -ceq (Get-FileHash -LiteralPath (Get-RetirementContract).entrySource -Algorithm SHA256).Hash.ToLowerInvariant() -and $payloads.bootstrap.oldGrantSha256 -ceq $receipt.oldGrantSha256 -and $payloads.bootstrap.installAuthorized -ceq $false) 'RETIREMENT_PAYLOAD_BINDING'
        $public=$rsa.ExportParameters($false);$isolated=$policy|ConvertTo-Json -Depth 12|ConvertFrom-Json
        $isolated.publicKey.modulus=[Convert]::ToBase64String($public.Modulus);$isolated.publicKey.exponent=[Convert]::ToBase64String($public.Exponent)
        $isolated.publicKeySha256=Get-InstallGrantHash ($script:InstallGrantUtf8.GetBytes('CAUSETRAIL_MAINTENANCE_RSA_SHA256_V1'+[char]10+$isolated.publicKey.modulus+[char]10+$isolated.publicKey.exponent))
        $bytes=$script:InstallGrantUtf8.GetBytes(($payloads.bootstrap|ConvertTo-Json -Depth 12 -Compress));$sig=$rsa.SignData($bytes,[Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1)
        $envelope=[pscustomobject]@{schema='causetrail.maintenance.grant.v1';payloadBase64=[Convert]::ToBase64String($bytes);signatureBase64=[Convert]::ToBase64String($sig)}
        Invoke-InstallGrantFrozenVerification ([IO.File]::ReadAllBytes((Join-Path $pins.planRoot 'bootstrap-source\Invoke-DockerJointAdmissionBootstrap.ps1'))) $envelope $isolated $null 'retirement' $bytes
        $rejected=$false;try{Invoke-InstallGrantFrozenVerification ([IO.File]::ReadAllBytes((Join-Path $pins.planRoot 'bootstrap-source\Invoke-DockerJointAdmissionBootstrap.ps1'))) $envelope $isolated $null 'activation' $bytes}catch{$rejected=$true};Need $rejected 'OLD_PURPOSE_ACCEPTED'
    }
    Check 'wrong-readback-hash-and-nonexpired-observation-cannot-prepare' {
        $rejected=$false;try{$null=Get-FixedInstallGrantPayloads $policy $request ('a'*32) $issued $expires $evidence ('0'*64)}catch{$rejected=$true};Need $rejected 'WRONG_EVIDENCE_HASH_ACCEPTED'
        $bad=Join-Path $run 'nonexpired-readback.json';$receipt.oldGrantExpired=$false;[IO.File]::WriteAllText($bad,($receipt|ConvertTo-Json -Compress),$script:InstallGrantUtf8)
        $rejected=$false;try{$null=Get-FixedInstallGrantPayloads $policy $request ('a'*32) $issued $expires $bad ((Get-FileHash -LiteralPath $bad -Algorithm SHA256).Hash.ToLowerInvariant())}catch{$rejected=$true};Need $rejected 'UNEXPIRED_READBACK_ACCEPTED'
    }
    Check 'actual-published-entry-digest-and-cng-publication-boundaries-retained' {
        $text=[IO.File]::ReadAllText($signer)
        Need ($text.Contains(".expired-controller-grant-retirement.json')") -and $text.Contains('[IO.FileMode]::CreateNew') -and $text.Contains('[Security.Cryptography.CngExportPolicies]::None') -and $text.Contains('-not $privateKey.Key.IsMachineKey') -and $text.Contains('Invoke-RecoveryFixedPinGate') -and -not $text.Contains('Get-ActivationContract')) 'SIGNER_BOUNDARY_CHANGED'
    }
}finally{foreach($h in $held){$h.Dispose()};$rsa.Dispose()}
$result=@{status=$(if(@($cases|Where-Object {$_.status -ceq 'FAIL_OFFLINE'}).Count){'FAIL_OFFLINE'}else{'PASS_OFFLINE'});cases=$cases;signerSha256=(Get-FileHash -LiteralPath $signer -Algorithm SHA256).Hash.ToLowerInvariant();productionKeyCalls=0;protectedOperations=0}
[IO.File]::WriteAllText((Join-Path $run 'CHECK_RESULTS.json'),($result|ConvertTo-Json -Depth 8),$script:InstallGrantUtf8);$result|ConvertTo-Json -Depth 8
if($result.status -ceq 'FAIL_OFFLINE'){exit 1}
