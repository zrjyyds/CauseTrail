[CmdletBinding()]
param()
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$source='D:\MiniCode\minicode-reproduction\source\scripts\Invoke-CauseTrailInstallRecoveryMaintenance.ps1'
$frozen='D:\MiniCode\minicode-reproduction\outputs\causetrail-install-contract-migration-20261112\INSTALL_RECOVERY_CONSUMER.ps1'
$tokens=$null;$errors=$null;$ast=[Management.Automation.Language.Parser]::ParseFile($source,[ref]$tokens,[ref]$errors)
if($errors.Count -or $PSVersionTable.PSVersion.Major -ne 5 -or -not [Environment]::Is64BitProcess){throw 'DIAGNOSTIC_WINPS51_X64_PARSE_REQUIRED'}
$functions=@($ast.EndBlock.Statements|Where-Object {$_ -is [Management.Automation.Language.FunctionDefinitionAst] -and $_.Name -ceq 'Get-RMFailureDiagnostic'})
if($functions.Count -ne 1){throw 'DIAGNOSTIC_HELPER_REQUIRED'}
. ([scriptblock]::Create($functions[0].Extent.Text))
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
public static class CauseTrailObserveDiagnosticOffline {
    public static void Fail(int error) { throw new Win32Exception(error); }
    public static void Fixed() { throw new InvalidOperationException("MAINTENANCE_FILE_IDENTITY_REJECTED"); }
    public static void Sensitive() { throw new FormatException("PROTECTED_CONTENT_MUST_NOT_APPEAR {\"payload\":\"SECRET_SENTINEL\"}"); }
}
'@
$cases=[Collections.Generic.List[object]]::new()
function Check-D([string]$Name,[scriptblock]$Body){try{& $Body;$cases.Add(@{name=$Name;state='PASS_OFFLINE'})}catch{$cases.Add(@{name=$Name;state='FAIL_OFFLINE';type=$_.Exception.GetType().FullName;message=$_.Exception.Message})}}
function Need-D([bool]$Ok){if(-not $Ok){throw 'DIAGNOSTIC_ASSERTION_FAILED'}}
foreach($number in @(5,32)){
    Check-D ('method-wrapper-retains-native-error-'+$number) {
        $caught=$null;try{[CauseTrailObserveDiagnosticOffline]::Fail($number)}catch{$caught=$_}
        $d=Get-RMFailureDiagnostic $caught
        Need-D ($d.outerType -ceq 'System.Management.Automation.MethodInvocationException' -and $d.outerHresult -eq -2146233087 -and $d.causeType -ceq 'System.ComponentModel.Win32Exception' -and $d.nativeErrorCode -ceq ([string]$number) -and $d.sourceLine -gt 0 -and $d.code -ceq 'RM_IO_FAILURE')
    }
}
Check-D 'native-fixed-rejection-remains-visible-under-wrapper' {
    $caught=$null;try{[CauseTrailObserveDiagnosticOffline]::Fixed()}catch{$caught=$_};$d=Get-RMFailureDiagnostic $caught
    Need-D ($d.causeType -ceq 'System.InvalidOperationException' -and $d.code -ceq 'MAINTENANCE_FILE_IDENTITY_REJECTED' -and $d.nativeErrorCode -ceq 'NOT_AVAILABLE')
}
Check-D 'protected-content-is-not-in-diagnostic-output' {
    $caught=$null;try{[CauseTrailObserveDiagnosticOffline]::Sensitive()}catch{$caught=$_};$d=Get-RMFailureDiagnostic $caught;$json=$d|ConvertTo-Json -Compress
    Need-D ($d.causeType -ceq 'System.FormatException' -and $d.code -ceq 'RM_IO_FAILURE' -and -not $json.Contains('SECRET_SENTINEL') -and -not $json.Contains('PROTECTED_CONTENT_MUST_NOT_APPEAR') -and -not $json.Contains('payload'))
}
Check-D 'direct-fixed-rejection-retains-code-and-stop-semantics' {
    $caught=$null;try{throw 'RM_RAW_HASH_REJECTED'}catch{$caught=$_};$d=Get-RMFailureDiagnostic $caught
    Need-D ($d.code -ceq 'RM_RAW_HASH_REJECTED' -and $d.nativeErrorCode -ceq 'NOT_AVAILABLE' -and $d.function -ceq 'NOT_AVAILABLE')
}
Check-D 'real-file-open-wrapper-distinguishes-missing-file' {
    $path=Join-Path ([IO.Path]::GetTempPath()) ('causetrail-missing-'+[Guid]::NewGuid().ToString('N')+'.json')
    $caught=$null;try{$h=[IO.File]::Open($path,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read);$h.Dispose()}catch{$caught=$_}
    $d=Get-RMFailureDiagnostic $caught
    Need-D ($d.outerType -ceq 'System.Management.Automation.MethodInvocationException' -and $d.causeType -ceq 'System.IO.FileNotFoundException' -and $d.causeHresult -eq -2147024894)
}
Check-D 'executed-frozen-consumer-and-existing-functions-except-tested-snapshot-fix-unchanged' {
    $sha=[Security.Cryptography.SHA256]::Create()
    try{$hash=([BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($frozen)))).Replace('-','').ToLowerInvariant()}finally{$sha.Dispose()}
    Need-D ($hash -ceq '83754df8462081a358e06885b7bc49900009608f99b12bdcf26fd048a29f1b14')
    $old=[Management.Automation.Language.Parser]::ParseFile($frozen,[ref]$tokens,[ref]$errors)
    foreach($f in @($old.EndBlock.Statements|Where-Object {$_ -is [Management.Automation.Language.FunctionDefinitionAst] -and $_.Name -cne 'Get-RMSnapshot'})){
        $new=@($ast.EndBlock.Statements|Where-Object {$_ -is [Management.Automation.Language.FunctionDefinitionAst] -and $_.Name -ceq $f.Name})
        Need-D ($new.Count -eq 1 -and $new[0].Extent.Text -ceq $f.Extent.Text)
    }
}
Check-D 'actual-top-level-catch-propagates-exit1-with-safe-cause' {
    $outer=@($ast.EndBlock.Statements|Where-Object {$_ -is [Management.Automation.Language.IfStatementAst]})[-1]
    $topTry=@($outer.Clauses[0].Item2.Statements|Where-Object {$_ -is [Management.Automation.Language.TryStatementAst]})[0]
    $catch=$topTry.CatchClauses[0].Body.Extent.Text
    $missing=(Join-Path ([IO.Path]::GetTempPath()) ('causetrail-missing-'+[Guid]::NewGuid().ToString('N')+'\absent.json')).Replace("'","''")
    $code=$functions[0].Extent.Text+"`r`n"+"try { [IO.File]::Open('"+$missing+"',[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read) | Out-Null } catch "+$catch
    $info=[Diagnostics.ProcessStartInfo]::new();$info.FileName='C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe';$info.Arguments='-NoLogo -NoProfile -NonInteractive -EncodedCommand '+[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($code));$info.UseShellExecute=$false;$info.CreateNoWindow=$true;$info.RedirectStandardOutput=$true;$info.RedirectStandardError=$true
    $p=[Diagnostics.Process]::new();$p.StartInfo=$info
    try{$null=$p.Start();$o=$p.StandardOutput.ReadToEndAsync();$e=$p.StandardError.ReadToEndAsync();Need-D ($p.WaitForExit(10000) -and $o.Wait(2000) -and $e.Wait(2000));Need-D ($p.ExitCode -eq 1 -and $o.Result.Length -eq 0 -and $e.Result.Contains('RM_STOP_PRESERVE_NO_RETRY') -and $e.Result.Contains('CAUSE_TYPE=System.IO.DirectoryNotFoundException') -and -not $e.Result.Contains('OPERATOR_EXIT_ZERO'))}finally{$p.Dispose()}
}
$failed=@($cases|Where-Object {$_.state -ceq 'FAIL_OFFLINE'}).Count
[pscustomobject]@{state=$(if($failed){'FAIL_OFFLINE'}else{'PASS_OFFLINE'});pass=($cases.Count-$failed);fail=$failed;cases=$cases;productionObserveInvocations=0;productionKeyCalls=0;protectedWrites=0}|ConvertTo-Json -Depth 8
if($failed){exit 1};exit 0
