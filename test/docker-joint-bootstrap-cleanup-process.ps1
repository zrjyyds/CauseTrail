param(
    [Parameter(Mandatory=$true)][string]$FixtureRoot,
    [ValidateSet('PRIMARY_WITH_CLEANUP','CLEANUP_ONLY','PRECLAIM','CLEAN')][string]$Scenario
)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
try {
    $temporaryRoot=[IO.Path]::GetFullPath([IO.Path]::GetTempPath())
    if(-not [IO.Path]::GetFullPath($FixtureRoot).StartsWith($temporaryRoot,[StringComparison]::OrdinalIgnoreCase)){throw 'OFFLINE_TEMP_ROOT_REQUIRED'}
    $tokens=$null;$errors=$null
    $ast=[Management.Automation.Language.Parser]::ParseFile((Join-Path $PSScriptRoot '..\scripts\Invoke-DockerJointAdmissionBootstrap.review.ps1'),[ref]$tokens,[ref]$errors)
    if($errors.Count){throw $errors[0].Message}
    $entry=@($ast.EndBlock.Statements|Where-Object {$_ -is [Management.Automation.Language.FunctionDefinitionAst] -and $_.Name -ceq 'Invoke-CauseTrailDockerJointBootstrap'})
    $actualTry=@($entry[0].Body.EndBlock.Statements|Where-Object {$_ -is [Management.Automation.Language.TryStatementAst] -and $null -ne $_.Finally})
    if($entry.Count -ne 1 -or $actualTry.Count -ne 1 -or $actualTry[0].CatchClauses.Count -ne 1){throw 'OFFLINE_EXACT_CLEANUP_BLOCK_REQUIRED'}
    Add-Type -TypeDefinition @'
using System; using System.IO;
public sealed class BootstrapCleanupFaultHandleV1 : IDisposable {
  readonly string log; readonly string name; readonly bool fail;
  public BootstrapCleanupFaultHandleV1(string log,string name,bool fail){this.log=log;this.name=name;this.fail=fail;}
  public void Dispose(){File.AppendAllText(log,name+Environment.NewLine);if(fail)throw new IOException("INJECTED_"+name);}
}
public sealed class BootstrapCleanupFaultMutexV1 : IDisposable {
  readonly string log; readonly bool fail;
  public BootstrapCleanupFaultMutexV1(string log,bool fail){this.log=log;this.fail=fail;}
  public void ReleaseMutex(){File.AppendAllText(log,"MUTEX_RELEASE"+Environment.NewLine);if(fail)throw new IOException("INJECTED_MUTEX_RELEASE");}
  public void Dispose(){File.AppendAllText(log,"MUTEX_DISPOSE"+Environment.NewLine);if(fail)throw new IOException("INJECTED_MUTEX_DISPOSE");}
}
'@
    function Write-BootstrapEvent([string]$Root,[string]$Name,$Value) {
        $bytes=[Text.UTF8Encoding]::new($false).GetBytes(($Value|ConvertTo-Json -Depth 32 -Compress))
        $stream=[IO.File]::Open((Join-Path $Root ($Name+'.json')),[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
        try{$stream.Write($bytes,0,$bytes.Length);$stream.Flush($true)}finally{$stream.Dispose()}
    }
    $journal=$FixtureRoot;$claimPath=Join-Path $FixtureRoot 'installation.claim'
    $log=Join-Path $FixtureRoot 'cleanup-attempts.raw'
    $failCleanup=$Scenario -cne 'CLEAN'
    $handles=[Collections.Generic.List[IDisposable]]::new()
    $handles.Add([BootstrapCleanupFaultHandleV1]::new($log,'HANDLE_ZERO',$failCleanup))
    $handles.Add([BootstrapCleanupFaultHandleV1]::new($log,'HANDLE_ONE',$failCleanup))
    $mutex=[BootstrapCleanupFaultMutexV1]::new($log,$failCleanup)
    $mutexAcquired=$true;$first=$null;$claimCreated=$false;$step='OFFLINE_FIXTURE'
    $body=@'
try {
    if($Scenario -ceq 'PRECLAIM'){throw 'INJECTED_PRIMARY_BEFORE_CLAIM'}
    $claim=[IO.File]::Open($claimPath,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
    try{$bytes=[Text.Encoding]::UTF8.GetBytes('CONSUMED_NO_RETRY');$claim.Write($bytes,0,$bytes.Length);$claim.Flush($true)}finally{$claim.Dispose()}
    $claimCreated=$true
    if($Scenario -ceq 'PRIMARY_WITH_CLEANUP'){throw 'INJECTED_PRIMARY_AFTER_CLAIM'}
}
'@
    # Run the source catch/finally verbatim; no installed entry or production
    # token, module, Policy, Scheduler, issuer or protected filesystem is used.
    $script=[ScriptBlock]::Create($body+$actualTry[0].CatchClauses[0].Extent.Text+'finally'+$actualTry[0].Finally.Extent.Text)
    . $script
    [Console]::WriteLine('PASS_OFFLINE_CLEANUP_NO_PROTECTED_EXECUTION')
    exit 0
} catch {
    [Console]::Error.WriteLine('BOOTSTRAP_STOP:'+ $_.Exception.Message)
    exit 1
}
