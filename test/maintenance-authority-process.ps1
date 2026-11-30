param([string]$FixtureRoot, [ValidateSet('Return','Fail','Crash')][string]$Simulation = 'Return', [switch]$BuildLauncher)
$ErrorActionPreference = 'Stop'
try {
    Import-Module (Join-Path $PSScriptRoot '..\scripts\CauseTrail.Maintenance.psm1') -ErrorAction Stop
    if ($BuildLauncher) {
        $package = Join-Path $FixtureRoot 'run\freeze\maintenance-package'
        $path = Join-Path $package 'deploy-approved-joint-test-only.ps1'
        $text = Add-CauseTrailMaintenanceGuard ([IO.File]::ReadAllText($path))
        [IO.File]::WriteAllText($path, $text, [Text.UTF8Encoding]::new($false))
        $launcher = New-CauseTrailGuardedLauncher ([IO.File]::ReadAllBytes($path))
        [IO.File]::WriteAllText((Join-Path $package 'launch-approved-deployment.ps1'), $launcher, [Text.UTF8Encoding]::new($false))
    } else {
        Invoke-CauseTrailMaintenanceOffline -FixtureRoot $FixtureRoot -Simulation $Simulation | ConvertTo-Json -Compress
    }
    exit 0
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
