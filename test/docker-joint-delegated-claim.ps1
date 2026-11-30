param([Parameter(Mandatory=$true)][string]$FixtureRoot,[Parameter(Mandatory=$true)][ValidateSet('START','START_FAIL_AFTER_CLAIM','DERIVE_WITHOUT_START')][string]$Operation)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$sourceRoot=Split-Path -Parent $PSScriptRoot
$source=@('scripts\CauseTrail.Maintenance.psm1','scripts\Controller.Reuse.Maintenance.review.ps1','scripts\DockerJoint.Delegation.Maintenance.review.ps1')|ForEach-Object{[IO.File]::ReadAllText((Join-Path $sourceRoot $_))}
$module=New-Module -Name DockerJointDelegatedClaimOffline -ScriptBlock ([ScriptBlock]::Create(($source -join [char]10)))
try{
    & $module {
        param($Root,$Mode)
        if(-not $Root.StartsWith([IO.Path]::GetTempPath(),[StringComparison]::OrdinalIgnoreCase)){throw 'OFFLINE_TEMP_FIXTURE_REQUIRED'}
        $script:ControlRoot=$Root
        # Offline provenance substitutes only; Write-MaintenanceExclusive and
        # its OS CreateNew + Flush(true) implementation remain unchanged.
        function Assert-MaintenanceControlAcl {param($Path,$ExtraWriters)}
        function Assert-MaintenanceDockerJointRequester {param($Requester,$Policy,$CheckCaller)}
        function Assert-MaintenanceDockerJointControllerProcess {param($Inventory,$ProcessId)}
        function Get-MaintenanceDockerJointTaskBundle {param($GrantId,$Policy,$Config,$Locks,$CheckCaller) if($script:offlineMode -ceq 'START_FAIL_AFTER_CLAIM'){throw 'INJECTED_AFTER_START_CLAIM'};$script:offlineBundle}
        $script:offlineMode=$Mode
        $grantId='11111111-1111-4111-8111-111111111111'
        $bundle=[pscustomobject]@{taskGrant=[pscustomobject]@{grantId=$grantId;purpose='DOCKER_JOINT_TASK_DELEGATION_V1'};taskGrantDigest=('a'*64);installation=[pscustomobject]@{root='OFFLINE_ONLY'}}
        $script:offlineBundle=$bundle
        $policy=[pscustomobject]@{dailySid='OFFLINE_SID';maintenanceSid='OFFLINE_MAINTENANCE'}
        $config=[pscustomobject]@{receiptsRoot=(Join-Path $Root 'receipts')}
        $delegation=[pscustomobject]@{requestRoot=(Join-Path $Root 'requests')}
        $identity=[pscustomobject]@{sid='OFFLINE_MAINTENANCE';elevated=$true;integritySid='S-1-16-12288'}
        $requester=[pscustomobject]@{pid=123;startTimeTicks='639000000000000000';sessionId=1;windowsSid='OFFLINE_SID'}
        $locks=New-Object 'Collections.Generic.List[IDisposable]'
        try{
            if($Mode -ceq 'DERIVE_WITHOUT_START'){$null=Assert-MaintenanceDockerJointTaskStarted $grantId $bundle $requester $policy $config $locks $false}
            else{Invoke-MaintenanceDockerJointTaskStart $bundle $policy $config $delegation $identity $locks|ConvertTo-Json -Compress}
        }finally{foreach($handle in $locks){$handle.Dispose()}}
    } $FixtureRoot $Operation
    exit 0
}catch{[Console]::Error.WriteLine($_.Exception.Message);exit 1}
