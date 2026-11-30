[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$FixtureRoot)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$fixture=Get-Content -LiteralPath (Join-Path $FixtureRoot 'fixture.json') -Raw|ConvertFrom-Json
. (Join-Path $fixture.scriptsRoot 'DockerJoint.FixedPurposeSigning.ps1')
$rsa=[Security.Cryptography.RSACng]::new(3072)
$cases=[Collections.Generic.List[object]]::new()
function Need([bool]$Ok,[string]$Code){if(-not $Ok){throw $Code}}
function Check([string]$Name,[scriptblock]$Body){try{& $Body;$cases.Add(@{name=$Name;status='PASS_OFFLINE'})}catch{$cases.Add(@{name=$Name;status='FAIL_OFFLINE';code=$_.Exception.Message})}}
function Reject([scriptblock]$Body){$caught=$false;try{$null=& $Body}catch{$caught=$true};Need $caught 'EXPECTED_REJECTION'}
try{
    $parameters=$rsa.ExportParameters($false);$p=$fixture.policy
    $p.publicKey.modulus=[Convert]::ToBase64String($parameters.Modulus);$p.publicKey.exponent=[Convert]::ToBase64String($parameters.Exponent)
    $p.publicKeySha256=Get-InstallGrantHash ($script:InstallGrantUtf8.GetBytes('CAUSETRAIL_MAINTENANCE_RSA_SHA256_V1'+[char]10+$p.publicKey.modulus+[char]10+$p.publicKey.exponent))
    foreach($pair in @(@('FINALIZE','finalize'),@('SELF_TEST','selfTest'),@('CODING','coding'))){
        $kind=$pair[0];$value=$fixture.($pair[1]);$bytes=$script:InstallGrantUtf8.GetBytes(($value|ConvertTo-Json -Depth 30 -Compress))
        $envelope=[pscustomobject]@{schema='causetrail.maintenance.grant.v1';payloadBase64=[Convert]::ToBase64String($bytes);signatureBase64=[Convert]::ToBase64String($rsa.SignData($bytes,[Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1))}
        Check ($kind+'-actual-frozen-consumer-rsa-contract') {Test-FixedEnvelope $kind $envelope $p $fixture.plan $bytes}
        Check ($kind+'-raw-signature-and-extra-field-rejection') {
            $bad=$envelope|ConvertTo-Json|ConvertFrom-Json;$bad.signatureBase64=[Convert]::ToBase64String([byte[]]::new(384));Reject {Test-FixedEnvelope $kind $bad $p $fixture.plan $bytes}
            Reject {Test-FixedEnvelope $kind $envelope $p $fixture.plan ($script:InstallGrantUtf8.GetBytes('different'))}
        }
        if($kind -ceq 'SELF_TEST'){Check 'self-test-envelope-cannot-enter-coding-consumer' {Reject {Test-FixedEnvelope 'CODING' $envelope $p $fixture.plan $bytes}}}
    }
    Check 'identity-and-elevation-and-integrity-rejection' {
        Assert-FixedSignerIdentity (Get-FixedInstallGrantPins).approverSid $false 'S-1-16-8192'
        Reject {Assert-FixedSignerIdentity (Get-FixedInstallGrantPins).maintenanceSid $false 'S-1-16-8192'}
        Reject {Assert-FixedSignerIdentity (Get-FixedInstallGrantPins).approverSid $true 'S-1-16-12288'}
        Reject {Assert-FixedSignerIdentity (Get-FixedInstallGrantPins).approverSid $false 'S-1-16-4096'}
    }
    Check 'native-token-query-is-readonly-and-keeps-real-signer-identity-gate' {
        . Import-FixedFunctions ([IO.File]::ReadAllBytes((Join-Path $script:FixedPlanRoot 'authority\CauseTrail.Maintenance.psm1'))) @('Initialize-MaintenanceNative')
        Initialize-MaintenanceNative
        $token=[CauseTrailMaintenanceTokenV1]::Read()
        Need ($token[0] -ceq [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) 'TOKEN_QUERY_WRONG_IDENTITY'
        if($token[0] -cne (Get-FixedInstallGrantPins).approverSid){Reject {Assert-FixedSignerIdentity $token[0] ($token[1] -ceq '1') $token[2]}}
        $source=[IO.File]::ReadAllText((Join-Path $script:FixedSource 'DockerJoint.FixedPurposeSigning.ps1'))
        Need (-not $source.Contains('Get-MaintenanceWindowsToken')) 'HIGH_ONLY_TOKEN_WRAPPER_REINTRODUCED'
    }
    Check 'generated-command-single-quoted-path-cannot-inject-code' {
        $value="D:\outputs\signer's candidate;"+'$(throw ''INJECTED'')'
        $literal=ConvertTo-FixedShellLiteral $value
        Need ((& ([scriptblock]::Create($literal))) -ceq $value) 'COMMAND_QUOTING_DRIFT'
    }
    Check 'revoked-or-started-never-signs' {Assert-FixedPublicState $false $false;Reject {Assert-FixedPublicState $true $false};Reject {Assert-FixedPublicState $false $true}}
    Check 'createnew-never-overwrites-or-retries' {
        $path=Join-Path $FixtureRoot 'create-new-publication.json';$bytes=[byte[]]@(1,2,3)
        Write-InstallGrantNew $path $bytes;Reject {Write-InstallGrantNew $path ([byte[]]@(4,5))}
        Need ([Convert]::ToBase64String([IO.File]::ReadAllBytes($path)) -ceq [Convert]::ToBase64String($bytes)) 'OVERWRITE_OCCURRED'
    }
    Check 'expired-window-and-wrong-publication-scope-rejected' {
        Reject {Assert-InstallGrantWindow '2020-01-01T00:00:00Z' '2020-01-01T01:00:00Z'}
        Reject {Get-FixedPublication 'FINALIZE' ([pscustomobject]@{phase='INSTALL';deploymentId=$script:FixedDeployment})}
        Reject {Get-FixedPublication 'CODING' ([pscustomobject]@{grantId='..\other'})}
    }
}finally{$rsa.Dispose()}
$result=@{status=$(if(@($cases|Where-Object {$_.status -ceq 'FAIL_OFFLINE'}).Count){'FAIL_OFFLINE'}else{'PASS_OFFLINE'});cases=$cases;productionKeyCalls=0;protectedWrites=0;claimConsumption=0}
$result|ConvertTo-Json -Depth 8
if($result.status -ceq 'FAIL_OFFLINE'){exit 1}
