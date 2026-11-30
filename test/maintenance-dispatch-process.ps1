param([Parameter(Mandatory=$true)][string]$FixtureRoot, [switch]$BuildFixture)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$testRoot = [IO.Path]::GetFullPath((Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Temp')) + [IO.Path]::DirectorySeparatorChar
$FixtureRoot = [IO.Path]::GetFullPath($FixtureRoot)
if (-not $FixtureRoot.StartsWith($testRoot, [StringComparison]::OrdinalIgnoreCase)) { throw 'OFFLINE_FIXTURE_PATH_REJECTED' }
$fixture = Get-Content -LiteralPath (Join-Path $FixtureRoot 'fixture.json') -Raw | ConvertFrom-Json
if ($fixture.kind -cne 'TEST_ONLY_DISPATCH_SCOPE_NO_REAL_GRANT') { throw 'OFFLINE_FIXTURE_REQUIRED' }
$modulePath = Join-Path $FixtureRoot 'CauseTrail.Maintenance.psm1'
$module = Import-Module $modulePath -PassThru -ErrorAction Stop
$utf8 = [Text.UTF8Encoding]::new($false)

if ($BuildFixture) {
    $body = '$ErrorActionPreference = ''Stop''' + [char]10
    $body += '[IO.File]::WriteAllText((Join-Path $env:CAUSETRAIL_DEPLOYMENT_OUTPUT ''body-entered.txt''), $maintenanceAdmission.requestSha256)' + [char]10
    $body += 'if ($env:CAUSETRAIL_DEPLOYMENT_PACKAGE_ROOT -cne $maintenanceModules[0].ModuleBase) { throw ''OFFLINE_PACKAGE_ENV_MISMATCH'' }' + [char]10
    switch ($fixture.case) {
        'BodyError' { $body += 'throw ''OFFLINE_FIRST_BODY_ERROR''' }
        'LogFailure' { $body += 'throw ''OFFLINE_FIRST_BODY_ERROR''' }
        'NativeExit' { $body += 'exit 23' }
        default { $body += '''OFFLINE_BODY_RETURNED''' }
    }
    $body = Add-CauseTrailMaintenanceGuard $body
    $launcher = New-CauseTrailGuardedLauncher $utf8.GetBytes($body)
    # Test-only error capture: retain the source ErrorRecord before the unchanged
    # production launcher converts it to stderr and exit 1.
    $capture = '[IO.File]::WriteAllText((Join-Path $env:CAUSETRAIL_DEPLOYMENT_OUTPUT ''launcher-error.json''), ([ordered]@{message=$_.Exception.Message;file=$_.InvocationInfo.ScriptName;line=$_.InvocationInfo.ScriptLineNumber;stack=$_.ScriptStackTrace} | ConvertTo-Json -Compress));'
    $launcher = $launcher.Replace('catch{[Console]::Error.WriteLine', 'catch{' + $capture + '[Console]::Error.WriteLine')
    $prefix = ''
    switch ($fixture.case) {
        'MissingDispatch' { $prefix = '(Get-Module CauseTrail.Maintenance).PrivateData.dispatchVariable.Value=$null;' }
        'WrongPhase' { $prefix = '(Get-Module CauseTrail.Maintenance).PrivateData.dispatchVariable.Value.phase=''Deployment'';' }
        'WrongModule' { $prefix = '(Get-Module CauseTrail.Maintenance).PrivateData.dispatchVariable.Value.module=[pscustomobject]@{name=''wrong-instance''};' }
        'SkipDeployment' { $prefix = 'CauseTrail.Maintenance' + [char]92 + 'Assert-CauseTrailMaintenanceDispatch -Stage Launcher | Out-Null;return;' }
        'Reload' { $prefix = 'Import-Module (Join-Path $PSScriptRoot ''CauseTrail.Maintenance.psm1'') -Force;' }
        'ScriptShadow' { $prefix = '$script:Dispatch=@{phase=''invalid-caller-state''};$script:AuthorityRoot=''invalid-caller-root'';' }
    }
    [IO.File]::WriteAllText((Join-Path $FixtureRoot 'deploy-approved-joint-test-only.ps1'), $body, $utf8)
    [IO.File]::WriteAllText((Join-Path $FixtureRoot 'launch-approved-deployment.ps1'), ($prefix + $launcher), $utf8)
    exit 0
}

$env:CAUSETRAIL_DEPLOYMENT_PACKAGE_ROOT = 'OFFLINE_PREVIOUS_PACKAGE'
$env:CAUSETRAIL_DEPLOYMENT_OUTPUT = 'OFFLINE_PREVIOUS_EVIDENCE'
$previousError = [Console]::Error
$previousLocation = (Get-Location).Path
$code = 0
$failure = $null
try { CauseTrail.Maintenance\Invoke-OfflineDispatchFixture | ConvertTo-Json -Depth 5 -Compress }
catch { $failure = $_.Exception.Message; [Console]::Error.WriteLine('OFFLINE_OUTER:' + $failure); $code = 1 }
finally {
    $grantUnlocked = $false
    try {
        $handle = [IO.File]::Open((Join-Path $FixtureRoot 'dummy-grant.txt'), [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
        $handle.Dispose()
        $grantUnlocked = $true
    } catch { [Console]::Error.WriteLine('OFFLINE_LOCK_NOT_RELEASED:' + $_.Exception.Message) }
    $cleanup = [ordered]@{
        kind='TEST_ONLY_DISPATCH_CLEANUP'; failure=$failure; exitCode=$code
        stateCleared=$(if ($module.PrivateData -is [hashtable]) { $null -eq $module.PrivateData.dispatchVariable.Value } else { $null -eq $module.SessionState.PSVariable.GetValue('Dispatch') })
        packageRestored=($env:CAUSETRAIL_DEPLOYMENT_PACKAGE_ROOT -ceq 'OFFLINE_PREVIOUS_PACKAGE')
        evidenceRestored=($env:CAUSETRAIL_DEPLOYMENT_OUTPUT -ceq 'OFFLINE_PREVIOUS_EVIDENCE')
        consoleRestored=[object]::ReferenceEquals($previousError, [Console]::Error)
        locationUnchanged=((Get-Location).Path -ceq $previousLocation)
        grantUnlocked=$grantUnlocked; powershell=$PSVersionTable.PSVersion.ToString()
        sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        elevated=([Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    }
    $path = Join-Path $FixtureRoot ('cleanup-' + [Guid]::NewGuid().ToString('N') + '.json')
    [IO.File]::WriteAllText($path, ($cleanup | ConvertTo-Json -Depth 5), $utf8)
    'OFFLINE_CLEANUP=' + $path
}
exit $code
