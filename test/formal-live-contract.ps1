param([Parameter(Mandatory=$true)][string]$FixtureRoot)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
try {
    if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1 -or -not [Environment]::Is64BitProcess) { throw 'WINPS51_X64_REQUIRED' }
    $root=[IO.Path]::GetFullPath($FixtureRoot)
    $temp=[IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
    if (-not $root.StartsWith($temp+'\',[StringComparison]::OrdinalIgnoreCase)) { throw 'OFFLINE_TEMP_REQUIRED' }
    $source=Split-Path -Parent $PSScriptRoot
    $modulePath=Join-Path $source 'scripts/CauseTrail.Maintenance.psm1'
    $package=Join-Path $root 'run/candidate/maintenance-package'
    foreach ($file in @($modulePath,(Join-Path $source 'scripts/prepare-causetrail-jit-authorization-artifact.ps1'),(Join-Path $package 'launch-approved-deployment.ps1'),(Join-Path $package 'deploy-approved-joint-test-only.ps1'))) {
        $tokens=$null;$errors=$null
        $null=[Management.Automation.Language.Parser]::ParseFile($file,[ref]$tokens,[ref]$errors)
        if (@($errors).Count -ne 0) { throw ('PARSE_FAILED:'+($errors|Out-String)) }
    }
    Import-Module $modulePath -Force
    $module=Get-Module CauseTrail.Maintenance
    $result=& $module {
        param($root,$package)
        $fixture=Get-Content -LiteralPath (Join-Path $root 'OFFLINE_FIXTURE.json') -Raw|ConvertFrom-Json
        Require-Maintenance ($fixture.environment -ceq 'OFFLINE_ONLY_NOT_AUTHORIZATION') 'OFFLINE_FIXTURE_REQUIRED'
        Assert-MaintenancePolicyScope $fixture.productionPolicyShape
        $legacyRun='7c9a2d4e8b1f4c6a9d3e5f7081b2c4d6'
        $legacy=[pscustomobject]@{schema='causetrail.maintenance.policy.v1';runId=$legacyRun;taskId=('CAUSETRAIL_JOINT_TEST_ONLY_'+$legacyRun);target=('C:\Program Files\MiniCodeJointController\versions\joint-test-'+$legacyRun+'-r2');runRoot=('D:\MiniCode\minicode-reproduction\outputs\next-safe-recovery-'+$legacyRun)}
        Assert-MaintenancePolicyScope $legacy
        $legacy.target += '-r3';$rejected=$false
        try { Assert-MaintenancePolicyScope $legacy } catch { $rejected=$true }
        Require-Maintenance $rejected 'LEGACY_TEST_ONLY_TARGET_BROADENED'
        $script:OfflineTarget=$fixture.policy.target
        # Only virtualize the nonexistent protected target. No protected target
        # ACL or file is queried and no deployment/claim/role entry is invoked.
        function Test-Path {
            param([string]$LiteralPath)
            if ($LiteralPath -ceq $script:OfflineTarget) { return $false }
            Microsoft.PowerShell.Management\Test-Path -LiteralPath $LiteralPath
        }
        $locks=New-Object 'Collections.Generic.List[IDisposable]'
        try {
            $context=Get-MaintenanceContext $fixture.freezeRoot $fixture.requestSha256 $fixture.policy $locks
            $payload=Get-MaintenancePayload $context $fixture.policy 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' 'OFFLINE_ONLY'
            Require-Maintenance ($payload.operation -ceq 'DEPLOY_FROZEN_FORMAL_JOINT_V1' -and $payload.maxUses -eq 1 -and $payload.retries -eq 0 -and $payload.roleStarts -eq 0 -and $payload.paidRequests -eq 0) 'FORMAL_DEPLOYMENT_AUTHORITY_ESCALATED'
            $body=[IO.File]::ReadAllBytes((Join-Path $package 'deploy-approved-joint-test-only.ps1'))
            Require-Maintenance ([IO.File]::ReadAllText((Join-Path $package 'launch-approved-deployment.ps1')) -ceq (New-CauseTrailGuardedLauncher $body)) 'GENERATED_LAUNCHER_MISMATCH'
            Require-Maintenance ([Text.Encoding]::UTF8.GetString($body) -ceq (Add-CauseTrailMaintenanceGuard ([Text.Encoding]::UTF8.GetString($body)))) 'GENERATED_DISPATCH_GUARD_MISMATCH'
            [pscustomobject]@{status='PASS_OFFLINE_FORMAL_MAINTENANCE_CONTEXT';powershell=$PSVersionTable.PSVersion.ToString();bits=64;operation=$payload.operation;roleStarts=0;paidRequests=0;dispatchInvoked=$false;claimCreated=$false;targetQueried=$false;jointAuthorizationSha256=$payload.jointAuthorizationSha256}
        } finally { foreach($handle in $locks){$handle.Dispose()} }
    } $root $package
    $result|ConvertTo-Json -Compress
    exit 0
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
