# Isolated receipt I/O and RSA only; import actual generated functions, never SIGN.
[CmdletBinding()]
param([string]$Root='D:\MiniCode\minicode-reproduction\outputs\causetrail-e2e-blockers-20261111')
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$script:InstallGrantUtf8=[Text.UTF8Encoding]::new($false,$true)
$script:Utf8=$script:InstallGrantUtf8
$signer=Join-Path $Root 'fresh-install-pair\RECOVERY_FRESH_INSTALL_PAIR_SIGNER.ps1'
function Import-FixtureFunctions([string]$Path,[string[]]$Names=@()){
    $tokens=$null;$errors=$null;$tree=[Management.Automation.Language.Parser]::ParseFile($Path,[ref]$tokens,[ref]$errors)
    if(@($errors).Count){throw 'FRESH_SIGNER_PARSE_FAILED'}
    foreach($node in $tree.FindAll({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst]},$false)){
        if($Names.Count -eq 0 -or $node.Name -cin $Names){. ([scriptblock]::Create($node.Extent.Text))}
    }
}
. Import-FixtureFunctions $signer
$pins=Get-FixedInstallGrantPins
$run=Join-Path $Root ('fresh-signing-fixture-'+[Guid]::NewGuid().ToString('N'));$null=[IO.Directory]::CreateDirectory($run)
$held=[Collections.Generic.List[IDisposable]]::new();$cases=[Collections.Generic.List[object]]::new()
function Need([bool]$Ok,[string]$Code){if(-not $Ok){throw $Code}}
function Check([string]$Name,[scriptblock]$Body){try{& $Body;$cases.Add(@{name=$Name;status='PASS_OFFLINE'})}catch{$cases.Add(@{name=$Name;status='FAIL_OFFLINE';code=$_.Exception.Message})}}
function Reject([scriptblock]$Body){$caught=$false;try{$null=& $Body}catch{$caught=$true};Need $caught 'EXPECTED_REJECTION'}
$script:ActualLockedRead=${function:Read-InstallGrantLocked}
$script:FixtureReceiptMap=@{}
function Read-InstallGrantLocked([string]$Path,[string]$Hash,$Locks){
    if($script:FixtureReceiptMap.ContainsKey($Path)){$Path=$script:FixtureReceiptMap[$Path]}
    & $script:ActualLockedRead $Path $Hash $Locks
}
$original=@{schema='causetrail.controller.expired-grant-retirement.readback.v1';status='OBSERVED_NOT_AUTHORIZED';originalSignature='VERIFIED_RSA_SHA256_PKCS1';oldGrantExpired=$true;requestDigest=$pins.requestDigest;installationDigest=$pins.installationDigest;oldGrantSha256=('1'*64);oldApprovalId=('2'*32)}
$retired=@{status='INDEPENDENT_RETIRED_GRANT_READBACK';readbackSid=$pins.approverSid;oldGrantSha256=$original.oldGrantSha256;oldGrantPathAbsent=$true;archiveOwner='S-1-5-32-544';installAuthorized=$false}
foreach($pair in @(@((Join-Path $Root 'OLD_CONTROLLER_GRANT_READBACK.json'),'old.json',$original),@((Join-Path $Root 'retirement-package-final\INDEPENDENT_RETIRED_GRANT_READBACK.json'),'retired.json',$retired))){
    $p=Join-Path $run $pair[1];[IO.File]::WriteAllText($p,($pair[2]|ConvertTo-Json -Compress),$script:InstallGrantUtf8);$script:FixtureReceiptMap[$pair[0]]=$p
}
$oldSha=(Get-FileHash -LiteralPath (Join-Path $run 'old.json') -Algorithm SHA256).Hash.ToLowerInvariant()
$retiredSha=(Get-FileHash -LiteralPath (Join-Path $run 'retired.json') -Algorithm SHA256).Hash.ToLowerInvariant()
$inputs=Read-FixedSigningInputs $held
$rsa=[Security.Cryptography.RSACng]::new(3072)
try{
    Check 'actual-recovery-input-pins-and-independent-retirement-receipts' {
        Need ($pins.deploymentId -ceq '66f7152f-1581-458a-b542-0696e53915a2' -and $pins.planSha256 -ceq 'dc89520cb9029a577f294414380f4925727bfb39e35533d82d9cea3fe38e6739' -and $pins.entrySha256 -ceq '3fca0fc54700627e8759dea1a88de0d5c58686336f9ead08acf6ca180f915140') 'STALE_RECOVERY_PINS'
        $observed=Assert-FreshInstallRetirementEvidence $oldSha $retiredSha $held
        Need ($observed.oldGrantSha256 -ceq $original.oldGrantSha256) 'RETIREMENT_EVIDENCE_BINDING'
    }
    Check 'missing-tampered-or-nonindependent-retirement-rejected' {
        Reject {Assert-FreshInstallRetirementEvidence $oldSha ('0'*64) $held}
        $bad=$retired.Clone();$bad.readbackSid=$pins.maintenanceSid
        $path=Join-Path $run 'wrong-reviewer.json';[IO.File]::WriteAllText($path,($bad|ConvertTo-Json -Compress),$script:InstallGrantUtf8)
        $receiptPath=Join-Path $Root 'retirement-package-final\INDEPENDENT_RETIRED_GRANT_READBACK.json'
        $script:FixtureReceiptMap[$receiptPath]=$path
        Reject {Assert-FreshInstallRetirementEvidence $oldSha ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()) $held}
        $script:FixtureReceiptMap[$receiptPath]=Join-Path $run 'retired.json'
    }
    Check 'fresh-pair-compatible-with-real-bootstrap-and-controller-consumers' {
        $issued=[DateTimeOffset]::UtcNow.AddMinutes(-1).UtcDateTime.ToString('yyyy-MM-ddTHH:mm:ss.fffZ');$expires=[DateTimeOffset]::UtcNow.AddHours(1).UtcDateTime.ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
        $payloads=Get-FixedInstallGrantPayloads $inputs.policy $inputs.request ('3'*32) ('4'*32) $issued $expires
        $isolated=$inputs.policy|ConvertTo-Json -Depth 15|ConvertFrom-Json;$public=$rsa.ExportParameters($false)
        $isolated.publicKey.modulus=[Convert]::ToBase64String($public.Modulus);$isolated.publicKey.exponent=[Convert]::ToBase64String($public.Exponent)
        $isolated.publicKeySha256=Get-InstallGrantHash ($script:Utf8.GetBytes('CAUSETRAIL_MAINTENANCE_RSA_SHA256_V1'+[char]10+$isolated.publicKey.modulus+[char]10+$isolated.publicKey.exponent))
        . Import-FixtureFunctions (Join-Path $pins.planRoot 'authority\CauseTrail.Maintenance.psm1') @('Assert-MaintenanceReusableInstallationApproval')
        function Read-MaintenanceJson($Path,$Locks){Get-Content -LiteralPath $Path -Raw|ConvertFrom-Json}
        function Require-Maintenance([bool]$Ok,[string]$Code){Need $Ok $Code}
        function Get-MaintenanceHash([byte[]]$Bytes){Get-InstallGrantHash $Bytes}
        foreach($kind in @('bootstrap','controller')){
            $bytes=$script:Utf8.GetBytes(($payloads.$kind|ConvertTo-Json -Depth 15 -Compress))
            $envelope=[pscustomobject]@{schema='causetrail.maintenance.grant.v1';payloadBase64=[Convert]::ToBase64String($bytes);signatureBase64=[Convert]::ToBase64String($rsa.SignData($bytes,[Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1))}
            Invoke-InstallGrantFrozenVerification $inputs.bootstrapSource $envelope $isolated $inputs.plan $kind $bytes
            if($kind -ceq 'controller'){
                $file=Join-Path $run 'isolated-controller.json';[IO.File]::WriteAllText($file,($envelope|ConvertTo-Json -Compress),$script:Utf8)
                $dispatch=[pscustomobject]@{approvalId=('4'*32);requestDigest=$pins.requestDigest;dispatchedAt=[DateTimeOffset]::UtcNow.ToString('o')}
                $null=Assert-MaintenanceReusableInstallationApproval $inputs.request $dispatch $isolated $file $held
                $dispatch.dispatchedAt=[DateTimeOffset]::Parse($expires).AddSeconds(1).ToString('o')
                Reject {Assert-MaintenanceReusableInstallationApproval $inputs.request $dispatch $isolated $file $held}
            }
        }
    }
    Check 'original-signing-custody-createnew-and-one-use-consumers-retained' {
        $text=[IO.File]::ReadAllText($signer)
        Need ($text.Contains('Invoke-RecoveryFixedPinGate') -and $text.Contains('[IO.FileMode]::CreateNew') -and $text.Contains('[Security.Cryptography.CngExportPolicies]::None') -and $text.Contains('INSTALL_GRANT_OLD_APPROVAL_REUSE_REJECTED') -and $text.Contains('Assert-InstallGrantAbsent $bootstrapTarget;Assert-InstallGrantAbsent $controllerTarget') -and -not $text.Contains('MarkDelete') -and -not $text.Contains('Remove-Item')) 'SIGNING_SCOPE_EXPANDED'
    }
}finally{foreach($h in $held){$h.Dispose()};$rsa.Dispose()}
$result=@{status=$(if(@($cases|Where-Object {$_.status -ceq 'FAIL_OFFLINE'}).Count){'FAIL_OFFLINE'}else{'PASS_OFFLINE'});cases=$cases;signerSha256=(Get-FileHash -LiteralPath $signer -Algorithm SHA256).Hash.ToLowerInvariant();productionKeyCalls=0;protectedOperations=0;scope='GENERATED_FUNCTIONS_REAL_FROZEN_INPUTS_AND_CONSUMER_CRYPTOGRAPHY_FIXTURE_IO'}
[IO.File]::WriteAllText((Join-Path $run 'CHECK_RESULTS.json'),($result|ConvertTo-Json -Depth 8),$script:Utf8)
$result|ConvertTo-Json -Depth 8
if($result.status -ceq 'FAIL_OFFLINE'){exit 1}
