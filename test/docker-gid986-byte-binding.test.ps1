#requires -Version 5.1
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
function Extract([string]$Path,[string[]]$Names){
    $tokens=$null;$errors=$null;$ast=[Management.Automation.Language.Parser]::ParseFile($Path,[ref]$tokens,[ref]$errors)
    if($errors.Count){throw ($errors|Out-String)}
    foreach($name in $Names){$f=@($ast.FindAll({param($n)$n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $name},$true));if($f.Count -ne 1){throw 'FUNCTION_NOT_UNIQUE'};$f[0].Extent.Text}
}
$reuse=Join-Path $PSScriptRoot '..\scripts\causetrail-e2e\Invoke-DockerInventorySession.ps1'
$entry=Join-Path $PSScriptRoot '..\scripts\causetrail-e2e\Invoke-DockerGid986Once.ps1'
foreach($f in (Extract $reuse @('Need','Hash','Json','Capture','Assert-Capture','Assert-Warm'))){. ([scriptblock]::Create($f))}
foreach($f in (Extract $entry @('Assert-EntryBytes','Read-OperatorToken','Assert-OperatorToken','New-LinuxBootstrap','New-GroupArguments'))){. ([scriptblock]::Create($f))}
function Refused([scriptblock]$Action,[string]$Code){$caught=$null;try{& $Action}catch{$caught=$_};Need ($null -ne $caught -and $caught.Exception.Message -ceq $Code) ('EXPECTED_'+$Code)}
$cases=New-Object Collections.Generic.List[string]
$utf8=New-Object Text.UTF8Encoding($false,$true)

$actual=Read-OperatorToken
Need ($actual.Sid -cmatch '^S-1-5-' -and $actual.IntegritySid -cmatch '^S-1-16-[0-9]+$' -and $actual.Elevated -is [bool] -and $actual.AdministratorEnabled -is [bool]) 'TOKEN_API_READ_FAILED'
$cases.Add('actual-native-TokenIntegrityLevel-and-TokenElevation-read')
function MediumToken {@{Sid='S-1-5-21-4275230604-61085315-700931950-1001';IntegritySid='S-1-16-8192';Elevated=$false;AdministratorEnabled=$false}}
Assert-OperatorToken (MediumToken);$cases.Add('exact-medium-token-accepted')
foreach($rid in @(0,4096,8448,12288,16384)){$t=MediumToken;$t.IntegritySid='S-1-16-'+$rid;Refused {Assert-OperatorToken $t} 'STOP_SID1001_MEDIUM_TOKEN_REQUIRED';$cases.Add('non-medium-'+$rid+'-rejected')}
foreach($field in @('Elevated','AdministratorEnabled')){$t=MediumToken;$t[$field]=$true;Refused {Assert-OperatorToken $t} 'STOP_SID1001_MEDIUM_TOKEN_REQUIRED';$cases.Add($field+'-rejected')}
$t=MediumToken;$t.Sid='S-1-5-18';Refused {Assert-OperatorToken $t} 'STOP_SID1001_MEDIUM_TOKEN_REQUIRED';$cases.Add('wrong-sid-rejected')

$source='param([byte[]]$Raw) Assert-EntryBytes $Raw $expectedEntryDigest $MyInvocation.MyCommand.ScriptBlock.ToString(); "APPROVED_MEMORY_ONLY"'
$raw=$utf8.GetBytes($source);$expectedEntryDigest=Hash $raw
$dir=Join-Path ([IO.Path]::GetTempPath()) ('causetrail-approved-bytes-'+[Guid]::NewGuid().ToString('N'))
$null=[IO.Directory]::CreateDirectory($dir);$fixturePath=Join-Path $dir 'entry.ps1'
[IO.File]::WriteAllBytes($fixturePath,$raw)
$loaded=[IO.File]::ReadAllBytes($fixturePath)
Assert-EntryBytes $loaded $expectedEntryDigest $source
[IO.File]::WriteAllText($fixturePath,'throw "UNAPPROVED_PATH_REOPENED"')
$value=& ([scriptblock]::Create($utf8.GetString($loaded))) -Raw $loaded
Need ($value -ceq 'APPROVED_MEMORY_ONLY') 'APPROVED_MEMORY_EXECUTION_FAILED'
$cases.Add('path-replacement-after-check-cannot-change-executed-windows-bytes')
Refused {Assert-EntryBytes $raw ('0'*64) $source} 'STOP_APPROVED_ENTRY_BYTES_REQUIRED';$cases.Add('wrong-entry-digest-rejected')
Refused {Assert-EntryBytes $raw $expectedEntryDigest ($source+';throw 1')} 'STOP_APPROVED_ENTRY_BYTES_REQUIRED';$cases.Add('executing-scriptblock-must-equal-approved-buffer')

# Use the unchanged capture helper against a local Windows Python, never wsl.exe.
$wsl='D:\jupyter\anaconda\python.exe';$script:streams=@{}
function Save([string]$Name,[byte[]]$Bytes){$script:streams[$Name]=$Bytes}
function Save-Json([string]$Name,$Value){$script:streams[$Name]=$utf8.GetBytes(($Value|ConvertTo-Json -Depth 12 -Compress))}
function Python([string]$Name,[string]$Code){Capture $Name ('-I -B -c "'+$Code+'"')}
$body=$utf8.GetBytes("import hashlib; print('APPROVED:'+hashlib.sha256(__approved_source_bytes__).hexdigest())")
$digest=Hash $body;$bootstrap=New-LinuxBootstrap $body $digest 'APPLY' ('1'*32)
$r=Python 'approved' $bootstrap;Assert-Capture $r
Need ($utf8.GetString($streams['approved.stdout.raw']).Trim() -ceq ('APPROVED:'+$digest)) 'LINUX_APPROVED_BYTES_FAILED'
$cases.Add('python-hashes-buffer-before-compiling-same-buffer')
$badBody=$utf8.GetBytes("print('UNAPPROVED_EXECUTED')")
$corrupt=$bootstrap.Replace([Convert]::ToBase64String($body),[Convert]::ToBase64String($badBody))
$r=Python 'mismatch' $corrupt
Need ($r.exitCode -ne 0 -and $r.stdoutBytes -eq 0 -and $utf8.GetString($streams['mismatch.stderr.raw']).Contains('STOP_PREEXEC_SOURCE_SHA')) 'UNVERIFIED_PYTHON_EXECUTED'
$cases.Add('changed-source-rejected-before-any-source-instruction')
$badSyntax=$utf8.GetBytes('this is ) not valid Python')
$r=Python 'syntax' ($bootstrap.Replace([Convert]::ToBase64String($body),[Convert]::ToBase64String($badSyntax)))
Need ($r.stdoutBytes -eq 0 -and $utf8.GetString($streams['syntax.stderr.raw']).Contains('STOP_PREEXEC_SOURCE_SHA') -and -not $utf8.GetString($streams['syntax.stderr.raw']).Contains('SyntaxError')) 'SOURCE_PARSED_BEFORE_HASH'
$cases.Add('even-malformed-source-is-not-parsed-before-hash')
$rootArguments=New-GroupArguments $body $digest 'APPLY' ('1'*32)
$userArguments=New-GroupArguments $body $digest 'READBACK' ('1'*32)
Need ($rootArguments.StartsWith('--distribution Ubuntu --user root --exec /usr/bin/env -i ') -and $userArguments.StartsWith('--distribution Ubuntu --user zrj --exec /usr/bin/env -i ') -and $rootArguments.Contains('/usr/bin/python3 -I -B -c "')) 'FIXED_PROCESS_PARAMETERS'
$cases.Add('fixed-mode-identity-environment-and-inline-loader-parameters')
Refused {New-GroupArguments $body $digest 'APPLY' '1;evil'} 'STOP_BOOTSTRAP_BINDING';$cases.Add('argument-injection-rejected')

$r=Python 'exit1' "import sys; print('first error',flush=True); sys.exit(1)"
Refused {Assert-Capture $r} 'STOP_NATIVE_EXIT_PRESERVED'
Need ($r.exitCode -eq 1 -and $utf8.GetString($streams['exit1.stdout.raw']).Contains('first error')) 'EXIT_OR_RAW_LOST';$cases.Add('nonzero-exit-and-original-stdout-preserved')
$r=Python 'warning' "import sys; sys.stderr.buffer.write('network fallback'.encode('utf-16-le'))"
Refused {Assert-Capture $r} 'STOP_NATIVE_STDERR_PRESERVED'
Need ([Text.Encoding]::Unicode.GetString($streams['warning.stderr.raw']) -ceq 'network fallback') 'STDERR_LOST';$cases.Add('all-stderr-including-wsl-style-warning-rejected-with-raw-bytes')
Assert-Warm ([Text.Encoding]::Unicode.GetBytes("Ubuntu`r`n"))
Refused {Assert-Warm ([Text.Encoding]::Unicode.GetBytes("Ubuntu-22.04`r`n"))} 'STOP_UBUNTU_NOT_RUNNING_NO_COLD_START';$cases.Add('exact-running-distribution-gate')

# Shorten only the extracted test function's wait deadlines for failure injection.
$captureText=(Extract $reuse @('Capture')) -join "`n"
. ([scriptblock]::Create($captureText.Replace('WaitForExit(45000)','WaitForExit(300)').Replace('@($a,$b),3000','@($a,$b),50')))
$r=Python 'timeout' "import time; print('partial before timeout',flush=True); time.sleep(5)"
Need ($r.timedOut -and -not $r.captureComplete -and $null -ne $r.firstException) 'TIMEOUT_NOT_RECORDED'
Refused {Assert-Capture $r} 'STOP_PROCESS_OR_CAPTURE';$cases.Add('timeout-refuses-acceptance-and-retains-partial-capture')
$r=Python 'partial' "import subprocess,sys; print('parent',flush=True); subprocess.Popen([sys.executable,'-I','-B','-c','import time;time.sleep(1)'])"
Need ($r.exitCode -eq 0 -and -not $r.captureComplete) 'PARTIAL_CAPTURE_INJECTION_FAILED'
Refused {Assert-Capture $r} 'STOP_PROCESS_OR_CAPTURE';$cases.Add('exit0-with-open-pipe-is-incomplete-and-rejected')

[ordered]@{state='PASS_OFFLINE';pass=$cases.Count;cases=$cases;actualIntegritySid=$actual.IntegritySid;actualElevated=$actual.Elevated;actualAdministratorEnabled=$actual.AdministratorEnabled;wslCalls=0;dockerCalls=0;usermodCalls=0;systemChanges=0;fixtureDirectory=$dir}|ConvertTo-Json -Depth 4
