param(
    [Parameter(Mandatory=$true)][string]$FixtureRoot,
    [Parameter(Mandatory=$true)][string]$FrozenOperator,
    [Parameter(Mandatory=$true)][string]$ChildFile
)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$tokens=$null;$errors=$null
$ast=[Management.Automation.Language.Parser]::ParseFile($FrozenOperator,[ref]$tokens,[ref]$errors)
if($errors.Count){throw $errors[0].Message}
foreach($name in @('Get-OperatorSafeCode','Get-OperatorProcessState','Invoke-CapturedProcess')){
    $function=@($ast.EndBlock.Statements|Where-Object {$_ -is [Management.Automation.Language.FunctionDefinitionAst] -and $_.Name -ceq $name})
    if($function.Count -ne 1){throw 'OFFLINE_EXACT_OPERATOR_FUNCTION_REQUIRED'}
    . ([ScriptBlock]::Create($function[0].Extent.Text))
}
$tempRoot=[IO.Path]::GetFullPath([IO.Path]::GetTempPath())
if(-not [IO.Path]::GetFullPath($FixtureRoot).StartsWith($tempRoot,[StringComparison]::OrdinalIgnoreCase)){throw 'OFFLINE_TEMP_ROOT_REQUIRED'}
function New-OperatorRawStream([string]$Path){[IO.File]::Open($Path,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)}
function Write-OperatorEvidence([string]$Kind,$Data){
    $bytes=[Text.Encoding]::UTF8.GetBytes(($Data|ConvertTo-Json -Depth 16 -Compress))
    $out=[IO.File]::Open((Join-Path $FixtureRoot ($Kind+'.'+[Guid]::NewGuid().ToString('N')+'.json')),[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
    try{$out.Write($bytes,0,$bytes.Length)}finally{$out.Dispose()}
}
$Stage='INSTALL';$DeploymentId='OFFLINE';$LogRoot=$FixtureRoot
$OperatorDeadlineUtc=[DateTimeOffset]::UtcNow.AddSeconds(15)
$script:LogsInitialized=$false
$topTry=@($ast.EndBlock.Statements|Where-Object {$_ -is [Management.Automation.Language.TryStatementAst]})
if($topTry.Count -ne 1 -or $topTry[0].CatchClauses.Count -ne 1){throw 'OFFLINE_EXACT_OPERATOR_CATCH_REQUIRED'}
$body=@'
try {
    Invoke-CapturedProcess 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' ('-NoLogo -NoProfile -NonInteractive -File "'+$ChildFile+'"')
    [Console]::WriteLine('OFFLINE_OPERATOR_SUCCESS_ONLY_AFTER_CHILD_ZERO')
    exit 0
}
'@
. ([ScriptBlock]::Create($body+$topTry[0].CatchClauses[0].Extent.Text))
