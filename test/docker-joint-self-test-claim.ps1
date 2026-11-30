param([Parameter(Mandatory=$true)][string]$FixtureRoot,[Parameter(Mandatory=$true)][ValidateSet('START','START_PUBLICATION_FAILURE','DERIVE','DERIVE_PUBLICATION_FAILURE','PRODUCTION_BUNDLE','BUNDLE')][string]$Operation)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$sourceRoot=Split-Path -Parent $PSScriptRoot
$source=@('scripts\CauseTrail.Maintenance.psm1','scripts\Controller.Reuse.Maintenance.review.ps1','scripts\DockerJoint.Delegation.Maintenance.review.ps1')|ForEach-Object{[IO.File]::ReadAllText((Join-Path $sourceRoot $_))}
$module=New-Module -Name AdmissionSelfTestOffline -ScriptBlock ([ScriptBlock]::Create(($source -join [char]10)))
try{
    & $module {
        param($Root,$Mode)
        if(-not $Root.StartsWith([IO.Path]::GetTempPath(),[StringComparison]::OrdinalIgnoreCase)){throw 'OFFLINE_TEMP_FIXTURE_REQUIRED'}
        $script:ControlRoot=$Root
        # Only provenance/ACL observations and receipt directory ownership are
        # offline substitutions. Signature, purpose, fixed data, expiry/revocation,
        # START/DERIVE and CreateNew+Flush(true) run the real review functions.
        function Assert-MaintenanceControlAcl {param($Path,$ExtraWriters)}
        function Assert-MaintenanceDockerJointRequester {param($Requester,$Policy,$CheckCaller)}
        function Assert-MaintenanceDockerJointControllerProcess {param($Inventory,$ProcessId)}
        function Assert-MaintenanceDockerJointSelfTestControllerProcess {param($Bundle,$ProcessId)}
        function Get-MaintenanceDockerJointDelegationConfiguration {param($Policy,$Config,$Locks) $script:fixture.delegation}
        function Get-MaintenanceDockerJointInstallationContent {param($Digest,$Policy,$Config,$Locks) [pscustomobject]@{publicationDigest=$script:fixture.readback;content=[pscustomobject]@{inventory=$script:fixture.installation}}}
        function New-MaintenanceReusableDirectory {param($Path,$Policy,$Readable) if(Test-Path -LiteralPath $Path){throw 'OFFLINE_RECEIPT_EXISTS'};$null=[IO.Directory]::CreateDirectory($Path)}
        function Write-MaintenanceReusableBytes {param($Path,$Bytes) $stream=[IO.File]::Open($Path,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None);try{$stream.Write($Bytes,0,$Bytes.Length);$stream.Flush($true)}finally{$stream.Dispose()}}
        $script:fixture=[IO.File]::ReadAllText((Join-Path $Root 'fixture.json'))|ConvertFrom-Json
        $grantId=$script:fixture.grantId;$policy=$script:fixture.policy;$config=$script:fixture.config;$delegation=$script:fixture.delegation
        $identity=[pscustomobject]@{sid=$policy.maintenanceSid;elevated=$true;integritySid='S-1-16-12288'}
        $locks=New-Object 'Collections.Generic.List[IDisposable]'
        try{
            if($Mode -ceq 'PRODUCTION_BUNDLE'){$null=Get-MaintenanceDockerJointTaskBundle $grantId $policy $config $locks $false $false}
            else{
                $bundle=Get-MaintenanceDockerJointTaskBundle $grantId $policy $config $locks $false $true
                if($Mode.EndsWith('PUBLICATION_FAILURE')){
                    $script:originalExclusive=(Get-Command Write-MaintenanceExclusive).ScriptBlock
                    function Write-MaintenanceExclusive {
                        param($Path,$Value)
                        if($Path.EndsWith('.task-start.json') -or $Path.EndsWith('self-test-result.json')){throw 'INJECTED_SELF_TEST_PUBLICATION_FAILURE'}
                        & $script:originalExclusive $Path $Value
                    }
                }
                if($Mode.StartsWith('START')){Invoke-MaintenanceDockerJointTaskStart $bundle $policy $config $delegation $identity $locks|ConvertTo-Json -Compress}
                elseif($Mode.StartsWith('DERIVE')){Invoke-MaintenanceDockerJointSelfTestDerive $bundle $policy $config $delegation $identity $locks|ConvertTo-Json -Compress}
                else{[pscustomobject]@{scope='OFFLINE_TEMP_ONLY';purpose=$bundle.taskGrant.purpose}|ConvertTo-Json -Compress}
            }
        }finally{foreach($handle in $locks){$handle.Dispose()}}
    } $FixtureRoot $Operation
    exit 0
}catch{[Console]::Error.WriteLine($_.Exception.Message);exit 1}
