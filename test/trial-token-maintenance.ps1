param([Parameter(Mandatory=$true)][string]$FixtureRoot, [ValidateSet('Context','Invoke')][string]$Mode='Context')
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
try {
    if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1 -or -not [Environment]::Is64BitProcess) { throw 'WINPS51_X64_REQUIRED' }
    $root=[IO.Path]::GetFullPath($FixtureRoot)
    $temp=[IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
    if (-not $root.StartsWith($temp+'\',[StringComparison]::OrdinalIgnoreCase)) { throw 'OFFLINE_TEMP_REQUIRED' }
    $modulePath=Join-Path $PSScriptRoot '../scripts/CauseTrail.Maintenance.psm1'
    $tokens=$null;$errors=$null
    $null=[Management.Automation.Language.Parser]::ParseFile($modulePath,[ref]$tokens,[ref]$errors)
    if (@($errors).Count) { throw 'MAINTENANCE_PARSE_FAILED' }
    $module=Import-Module $modulePath -Force -PassThru
    $result=& $module {
        param($root,$mode)
        $fixture=Get-Content -LiteralPath (Join-Path $root 'OFFLINE_FIXTURE.json') -Raw | ConvertFrom-Json
        Require-Maintenance ($fixture.environment -ceq 'TEST_ONLY' -and $fixture.policy.keyId -ceq 'test-token-maintenance' -and $fixture.policy.maintenanceSid -ceq 'test-maintainer') 'OFFLINE_FIXTURE_REQUIRED'
        Assert-MaintenancePolicyScope $fixture.productionPolicyShape
        Require-Maintenance ($fixture.freezeRoot.StartsWith($root+'\',[StringComparison]::OrdinalIgnoreCase)) 'OFFLINE_TEMP_REQUIRED'
        # The real generated package retains its protected target as inert data.
        # Virtualize only its existence probe, never the contract/hash reader.
        $script:OfflineTarget=$fixture.policy.target
        function Test-Path {
            param([string]$LiteralPath, $PathType)
            if ($LiteralPath -ceq $script:OfflineTarget) { return $false }
            if ($null -ne $PathType) { return Microsoft.PowerShell.Management\Test-Path -LiteralPath $LiteralPath -PathType $PathType }
            Microsoft.PowerShell.Management\Test-Path -LiteralPath $LiteralPath
        }
        function Get-MaintenanceWindowsToken { throw 'OFFLINE_NATIVE_IDENTITY_FORBIDDEN' }
        function Copy-Item { throw 'OFFLINE_COPY_FORBIDDEN' }
        function Start-Process { throw 'OFFLINE_PROCESS_START_FORBIDDEN' }
        $locks=New-Object 'Collections.Generic.List[IDisposable]'
        try {
            if ($mode -ceq 'Context') {
                $context=Get-MaintenanceContext $fixture.freezeRoot $fixture.requestSha256 $fixture.policy $locks
                $payload=Get-MaintenancePayload $context $fixture.policy 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' 'TEST_ONLY'
                Require-Maintenance ($payload.roleStarts -eq 0 -and $payload.paidRequests -eq 0 -and $payload.maxUses -eq 1) 'OFFLINE_AUTHORITY_ESCALATED'
                return [pscustomobject]@{status='PASS_OFFLINE_ACTUAL_TOKEN_CONTEXT';payload=$payload;powershell=$PSVersionTable.PSVersion.ToString()}
            }
            # This hardcoded TEST_ONLY branch executes the existing fixed simulator.
            # Its one-shot claim is only a temporary test claim, never a formal Grant.
            Invoke-MaintenanceCore $fixture.freezeRoot $fixture.requestSha256 $fixture.policy (Join-Path $root 'TEST_ONLY_APPROVAL.json') (Join-Path $root 'state') 'TEST_ONLY' $fixture.identity
        } finally { foreach ($handle in $locks) { $handle.Dispose() } }
    } $root $Mode
    $result | ConvertTo-Json -Depth 12 -Compress
    exit 0
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
