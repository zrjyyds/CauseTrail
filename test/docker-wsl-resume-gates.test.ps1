#requires -Version 5.1
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
$root='D:\MiniCode\minicode-reproduction\outputs\causetrail-docker-wsl-resume-20261113'
function Functions([string]$Path,[string[]]$Names){
    $t=$null;$e=$null;$a=[Management.Automation.Language.Parser]::ParseFile($Path,[ref]$t,[ref]$e)
    if($e.Count){throw ($e|Out-String)}
    foreach($name in $Names){$f=@($a.FindAll({param($n)$n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $name},$true));if($f.Count -ne 1){throw 'FUNCTION_NOT_UNIQUE'};$f[0].Extent.Text}
}
foreach($f in (Functions (Join-Path $PSScriptRoot '..\scripts\causetrail-e2e\Invoke-DockerInventorySession.ps1') @('Need','Hash','Plain','Bytes','Json','Assert-Capture'))){. ([scriptblock]::Create($f))}
foreach($f in (Functions (Join-Path $root 'FIXED_RESUME_GATES.ps1') @('Read-LiveHolderBytes','Assert-FailedPreLinuxEvidence','Assert-ReadyHolder'))){. ([scriptblock]::Create($f))}
function Refused([scriptblock]$Action,[string]$Code){$failure=$null;try{& $Action}catch{$failure=$_};Need ($null -ne $failure -and $failure.Exception.Message -ceq $Code) ('EXPECTED_'+$Code)}
$cases=New-Object Collections.Generic.List[string]
$manifest=Join-Path $root 'FAILED_INSTANCE_EVIDENCE.json'
Assert-FailedPreLinuxEvidence $manifest;$cases.Add('actual-five-file-prelinux-predecessor-pins-pass-readonly')
$fixturePath=Join-Path ([IO.Path]::GetTempPath()) ('causetrail-holder-share-'+[Guid]::NewGuid().ToString('N')+'.raw')
$writer=[IO.File]::Open($fixturePath,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::ReadWrite)
try {$sample=[Text.Encoding]::UTF8.GetBytes("WSL_ZRJ_SESSION_READY_UID1000`n");$writer.Write($sample,0,$sample.Length);$writer.Flush($true);$read=Read-LiveHolderBytes $fixturePath;Need ((Hash $read) -ceq (Hash $sample)) 'LIVE_FILE_SHARE_FAILED'}finally{$writer.Dispose()}
$cases.Add('live-raw-capture-readable-while-approved-writer-remains-open')
$e=Json (Bytes $manifest);$script:map=@{};$script:map[$manifest]=Bytes $manifest
foreach($pin in $e.files){$script:map[$pin.path]=Bytes $pin.path}
$script:items=@(Get-ChildItem -LiteralPath $e.sourceRoot -Force)
function Bytes([string]$Path){Need ($script:map.ContainsKey($Path)) 'UNEXPECTED_FIXTURE_READ';return ,$script:map[$Path]}
function Read-LiveHolderBytes([string]$Path){return ,$script:map[$Path]}
function Plain([string]$Path){return $null}
function Get-ChildItem {param($LiteralPath,[switch]$Force) return $script:items}
$script:items+=@([pscustomobject]@{Name='apply.stdout.raw'})
Refused {Assert-FailedPreLinuxEvidence $manifest} 'STOP_PREDECESSOR_EXTRA_OR_MISSING_FILE';$cases.Add('any-evidence-of-later-stage-or-extra-file-refuses-successor')
$script:items=$script:items[0..4]
$key=Join-Path $e.sourceRoot 'apply-running.json';$original=$script:map[$key];$script:map[$key]=[Text.Encoding]::UTF8.GetBytes('changed')
Refused {Assert-FailedPreLinuxEvidence $manifest} 'STOP_PREDECESSOR_BYTES_CHANGED';$cases.Add('changed-old-attempt-refuses-new-approval-object')
$script:map[$key]=$original
$script:map[$manifest]=[Text.Encoding]::UTF8.GetBytes('{}')
Refused {Assert-FailedPreLinuxEvidence $manifest} 'STOP_PREDECESSOR_MANIFEST_SHA';$cases.Add('edited-zero-usermod-assertion-is-not-trusted')

$startup='D:\FIXTURE_ONLY';$startSha='1'*64;$ready=@{packageSha256=$startSha;status='READY_BOUNDED_ZRJ_HOLDER_NOT_DOCKER_AUTHORITY';stdoutText="WSL_ZRJ_SESSION_READY_UID1000`n";stderrBytes=0;expiresUtc=[DateTimeOffset]::UtcNow.AddMinutes(5).ToString('o');pid=123;processStartUtc=[DateTime]::UtcNow.ToString('o');stdoutSha256=Hash ([Text.Encoding]::UTF8.GetBytes("WSL_ZRJ_SESSION_READY_UID1000`n"))}
function PutReady {$script:map[(Join-Path $startup 'HOLDER_READY.json')]=[Text.Encoding]::UTF8.GetBytes(($ready|ConvertTo-Json -Compress))}
$script:map[(Join-Path $startup 'holder.stdout.raw')]=[Text.Encoding]::UTF8.GetBytes("WSL_ZRJ_SESSION_READY_UID1000`n")
$script:map[(Join-Path $startup 'holder.stderr.raw')]=[byte[]]@()
$script:holder=[pscustomobject]@{HasExited=$false;StartTime=[DateTime]::Parse($ready.processStartUtc);Path='C:\Windows\System32\wsl.exe'}
$script:holder|Add-Member -MemberType ScriptMethod -Name Dispose -Value {}
function Get-Process {param($Id,$ErrorAction) return $script:holder}
PutReady;Assert-ReadyHolder $startup $startSha;$cases.Add('live-clean-bounded-holder-required')
$script:map[(Join-Path $startup 'holder.stderr.raw')]=[Text.Encoding]::Unicode.GetBytes('NAT fallback')
Refused {Assert-ReadyHolder $startup $startSha} 'STOP_STARTUP_RAW_CHANGED_OR_STDERR';$cases.Add('startup-NAT-stderr-never-whitelisted')
$script:map[(Join-Path $startup 'holder.stderr.raw')]=[byte[]]@()
$ready.expiresUtc=[DateTimeOffset]::UtcNow.AddSeconds(5).ToString('o');PutReady
Refused {Assert-ReadyHolder $startup $startSha} 'STOP_HOLDER_WINDOW_EXPIRED';$cases.Add('nearly-expired-holder-stops-before-group-instance')
$ready.expiresUtc=[DateTimeOffset]::UtcNow.AddMinutes(5).ToString('o');PutReady
$script:holder.HasExited=$true;Refused {Assert-ReadyHolder $startup $startSha} 'STOP_HOLDER_NO_LONGER_LIVE';$cases.Add('dead-holder-cannot-authorize-cold-start')
$script:holder.HasExited=$false;$script:holder.StartTime=$script:holder.StartTime.AddSeconds(1)
Refused {Assert-ReadyHolder $startup $startSha} 'STOP_HOLDER_NO_LONGER_LIVE';$cases.Add('pid-reuse-start-time-mismatch-refused')

$t=$null;$errors=$null;$ast=[Management.Automation.Language.Parser]::ParseFile((Join-Path $root 'START_UBUNTU_ONCE.ps1'),[ref]$t,[ref]$errors)
Need ($errors.Count -eq 0) 'STARTUP_PARSE_FAILED'
$startupPins=[IO.File]::ReadAllText((Join-Path $root 'STARTUP_PINS.json'))|ConvertFrom-Json
Need ($startupPins.maximumStartInvocations -eq 1 -and $startupPins.holderSeconds -eq 600 -and $startupPins.arguments.StartsWith('--distribution Ubuntu --user zrj --exec /usr/bin/env -i ') -and $startupPins.arguments.Contains('time.sleep(600)') -and -not $startupPins.arguments.Contains('usermod') -and -not $startupPins.arguments.Contains('docker')) 'STARTUP_SCOPE_NOT_FIXED'
$cases.Add('startup-one-normal-zrj-holder-fixed-no-root-or-docker')
$pins=[IO.File]::ReadAllText((Join-Path $root 'PACKAGE_PINS.json'))|ConvertFrom-Json
$actual=(Get-FileHash -LiteralPath $pins.entry.path -Algorithm SHA256).Hash.ToLowerInvariant();Need ($actual -ceq $pins.entry.sha256 -and $pins.instance -ceq 'zrj-gid986-once-02' -and $pins.ordinaryOutputPath -ceq (Join-Path $root 'run-approved-02')) 'SUCCESSOR_BINDING_FAILED'
$cases.Add('successor-code-instance-and-output-are-explicit-approval-bindings')

# Execute only a transformed local fixture of the new startup handoff.
# The executable is local Windows Python, never wsl.exe or any Linux command.
$fixtureBase=Join-Path ([IO.Path]::GetTempPath()) ('causetrail-startup-offline-'+[Guid]::NewGuid().ToString('N'))
$null=[IO.Directory]::CreateDirectory($fixtureBase)
foreach($warning in @($false,$true)){
    $fixtureRoot=Join-Path $fixtureBase ([string]$warning);$null=[IO.Directory]::CreateDirectory($fixtureRoot)
    foreach($name in @('FAILED_INSTANCE_ENTRY.ps1','FIXED_RESUME_GATES.ps1')){[IO.File]::WriteAllBytes((Join-Path $fixtureRoot $name),[IO.File]::ReadAllBytes((Join-Path $root $name)))}
    $localPins=[IO.File]::ReadAllText((Join-Path $root 'STARTUP_PINS.json'))|ConvertFrom-Json
    $localPins.wsl.path='D:\jupyter\anaconda\python.exe';$localPins.wsl.sha256=(Get-FileHash -LiteralPath $localPins.wsl.path -Algorithm SHA256).Hash.ToLowerInvariant()
    $localPins.baseline.path=Join-Path $fixtureRoot 'FAILED_INSTANCE_ENTRY.ps1'
    $localPins.arguments='-I -B -c "import sys,time; '+$(if($warning){'sys.stderr.write(''NAT fallback'');sys.stderr.flush(); '}else{''})+'sys.stdout.buffer.write(b''WSL_ZRJ_SESSION_READY_UID1000\n'');sys.stdout.buffer.flush();time.sleep(0.8)"'
    $raw=[Text.Encoding]::UTF8.GetBytes(($localPins|ConvertTo-Json -Depth 8));[IO.File]::WriteAllBytes((Join-Path $fixtureRoot 'STARTUP_PINS.json'),$raw);$fixtureSha=Hash $raw
    $text=[IO.File]::ReadAllText((Join-Path $root 'START_UBUNTU_ONCE.ps1')).Replace($root,$fixtureRoot).Replace('$wsl=''C:\Windows\System32\wsl.exe''','$wsl=''D:\jupyter\anaconda\python.exe''')
    $scriptPath=Join-Path $fixtureRoot 'OFFLINE_ONLY_STARTUP.ps1';[IO.File]::WriteAllText($scriptPath,$text,(New-Object Text.UTF8Encoding($false)))
    $child=New-Object Diagnostics.Process;$child.StartInfo.FileName='C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe';$child.StartInfo.Arguments='-NoLogo -NoProfile -NonInteractive -File "'+$scriptPath+'" -ExpectedPackageSha256 '+$fixtureSha+' -ExternalApprovalReference OFFLINE_TEST_ONLY'
    $child.StartInfo.UseShellExecute=$false;$child.StartInfo.CreateNoWindow=$true;$child.StartInfo.RedirectStandardOutput=$true;$child.StartInfo.RedirectStandardError=$true;$null=$child.Start();$a=$child.StandardOutput.ReadToEndAsync();$b=$child.StandardError.ReadToEndAsync()
    Need ($child.WaitForExit(15000)) 'OFFLINE_LOCAL_CHILD_TIMEOUT';$null=[Threading.Tasks.Task]::WaitAll([Threading.Tasks.Task[]]@($a,$b));$code=$child.ExitCode;$child.Dispose()
    $result=[IO.File]::ReadAllText((Join-Path $fixtureRoot 'startup-approved-01\RESULT.json'))|ConvertFrom-Json
    if($warning){Need ($code -eq 1 -and $result.status -ceq 'STOP' -and $result.stderrBytes -gt 0 -and -not (Test-Path -LiteralPath (Join-Path $fixtureRoot 'startup-approved-01\HOLDER_READY.json'))) ('WARNING_FIXTURE_FAILED '+$b.Result);$cases.Add('full-startup-local-fixture-retains-warning-and-never-publishes-ready')}
    else{Need ($code -eq 0 -and $result.status -ceq 'BOUNDED_SESSION_FINISHED_NOT_DOCKER_ACCEPTANCE' -and $result.captureComplete -and $result.exitCode -eq 0 -and $result.stderrBytes -eq 0 -and (Test-Path -LiteralPath (Join-Path $fixtureRoot 'startup-approved-01\HOLDER_READY.json'))) ('SUCCESS_FIXTURE_FAILED '+$b.Result);$cases.Add('full-startup-local-fixture-readiness-raw-drain-and-exit-code-pass')}
}
[ordered]@{state='PASS_OFFLINE';pass=$cases.Count;cases=$cases;historicalTestsRerun=0;wslCalls=0;dockerCalls=0;usermodCalls=0;productionChanges=0}|ConvertTo-Json -Depth 4
