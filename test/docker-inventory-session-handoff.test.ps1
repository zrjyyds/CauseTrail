#requires -Version 5.1
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
$entry='D:\MiniCode\minicode-reproduction\source\scripts\causetrail-e2e\Invoke-DockerInventorySession.ps1'
function Functions([string]$Path,[string[]]$Names){
    $tokens=$null;$errors=$null;$tree=[Management.Automation.Language.Parser]::ParseFile($Path,[ref]$tokens,[ref]$errors)
    if($errors.Count){throw ($errors|Out-String)}
    foreach($name in $Names){$f=@($tree.FindAll({param($n)$n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $name},$true));if($f.Count -ne 1){throw 'FUNCTION_NOT_UNIQUE'};$f[0].Extent.Text}
}
foreach($f in (Functions $entry @('Need','Hash','Json','Capture','Assert-Capture','Assert-Warm','Assert-Inventory'))){. ([scriptblock]::Create($f))}
# Reuse only the old in-memory fixture builders. No historical test or entry runs.
foreach($f in (Functions (Join-Path $PSScriptRoot 'docker-validator-readonly-handoff.test.ps1') @('Enc','New-Fixture','Seal-Fixture'))){. ([scriptblock]::Create($f))}
function Digest([byte[]]$Bytes){Hash $Bytes}
$utf8=New-Object Text.UTF8Encoding($false);$script:fixture=@{};$ExpectedEntrySha256='1'*64;$probeSha='2'*64;$proposalSha='3'*64;$wslSha='4'*64;$wslArguments='OFFLINE';$evidence='D:\OFFLINE_ONLY'
$sid='S-1-5-21-4275230604-61085315-700931950-1001';$endpoint='unix:///var/run/docker.sock';$image='sha256:e7add2a490bb17d97b485b8641bd88455fff7839ade0f5eba493c3508124d413'
function New-SessionFixture {
    New-Fixture
    $payload.identity.pid=202;$payload.identity.ppid=100;$payload.identity.sessionId=202;$payload.identity.processGroupId=202;$payload.identity.procTerminalIdentity=@{status='OBSERVED';ttyNumber=0}
    $payload.physicalTransport='WSL_REAL_PRE_NODE_PYTHON'
    $raw=Enc $payload;$empty=[byte[]]@()
    $argv=@('/usr/bin/python3','-I','-B','/mnt/d/MiniCode/minicode-reproduction/source/scripts/causetrail-e2e/pre-node-no-tty-sudo-preflight.py','--expected-sha256','a9fc66929218abc070f9875c2bc80cefc28a86956022fdb4e691e3d0465ce931','--windows-sid',$sid,'--docker-access','USER_SOCKET_INVENTORY')
    $value=@{protocol='causetrail-fixed-inventory-session-v1';scope='TEST_ONLY_READONLY_INVENTORY';physicalTransport='WSL_REAL_PYTHON_SESSION';nonce='1'*32;status='PASS_SESSION_INVENTORY_NOT_FORMAL_AUTHORITY';formalAcceptance='NOT_VERIFIED';liveEnabled=$false;state=@{uid=1000;gid=1000;user='zrj';accountUid=1000;accountGid=1000;pid=100;dockerGid=986;groups=@(1000,986);persistentGroups=@(1000,986);socket=@{path='/var/run/docker.sock';socket=$true;symlink=$false;uid=0;gid=986;mode=432;readable=$true;writable=$true}};child=@{argv=$argv;pid=202;reaped=$true;cleanupConfirmed=$true;timedOut=$false;exitCode=0;stdoutBase64=[Convert]::ToBase64String($raw);stderrBase64='';stdoutBytes=$raw.Length;stderrBytes=0;stdoutSha256=Hash $raw;stderrSha256=Hash $empty}}
    Json (Enc $value)
}
function Refused([scriptblock]$Action,[string]$Code){$caught=$null;try{& $Action}catch{$caught=$_};Need ($null -ne $caught -and $caught.Exception.Message -ceq $Code) ('EXPECTED_'+$Code)}
$cases=New-Object Collections.Generic.List[string]
$v=New-SessionFixture;Assert-Inventory $v ('1'*32);$cases.Add('independent-transcript-verifier-positive')
$v=New-SessionFixture;$v.state.persistentGroups=@(1000);Refused {Assert-Inventory $v ('1'*32)} 'STOP_GROUP_READBACK';$cases.Add('persistent-group-mismatch-rejected')
$v=New-SessionFixture;$v.child.stderrBytes=1;Refused {Assert-Inventory $v ('1'*32)} 'STOP_CHILD_RAW_BINDING';$cases.Add('child-stderr-not-hidden')
$v=New-SessionFixture;Refused {Assert-Inventory $v ('2'*32)} 'STOP_SESSION_ENVELOPE';$cases.Add('wrong-execution-instance-nonce-rejected')
Assert-Warm ([Text.Encoding]::Unicode.GetBytes("Ubuntu`r`n"));Refused {Assert-Warm ([Text.Encoding]::Unicode.GetBytes("Ubuntu-22.04`r`n"))} 'STOP_UBUNTU_NOT_RUNNING_NO_COLD_START';$cases.Add('exact-already-running-distribution-required')
$capture=[pscustomobject]@{started=$true;captureComplete=$true;timedOut=$false;firstException=$null;stderrBytes=126;exitCode=0;childFirstError=$null}
Refused {Assert-Capture $capture} 'STOP_NATIVE_STDERR_PRESERVED';$cases.Add('outer-WSL-warning-remains-fatal')
$capture.stderrBytes=0;$capture.captureComplete=$false;Refused {Assert-Capture $capture} 'STOP_PROCESS_OR_CAPTURE';$cases.Add('partial-capture-rejected')
function Save([string]$Name,[byte[]]$Bytes){$script:fixture[$Name]=$Bytes}
function Save-Json([string]$Name,$Value){$script:fixture[$Name]=Enc $Value}
$wsl='C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
$arguments='-NoLogo -NoProfile -NonInteractive -Command "[Console]::Out.Write(''{\"protocol\":\"causetrail-fixed-inventory-session-v1\",\"firstUnderlyingError\":\"LINUX_DOCKER_GROUP_REQUIRED\"}''); [Console]::Error.Write(''OUTER_WARNING''); exit 1"'
$actual=Capture 'inventory' $arguments
Need ($actual.exitCode -eq 1 -and $actual.captureComplete -and $actual.childFirstError -ceq 'LINUX_DOCKER_GROUP_REQUIRED' -and [Text.Encoding]::UTF8.GetString($script:fixture['inventory.stderr.raw']) -ceq 'OUTER_WARNING') 'COLLECTOR_DID_NOT_PRESERVE_FIRST_ERROR'
$cases.Add('local-child-exit1-with-warning-preserves-structured-error-and-raw-bytes')
[pscustomobject]@{state='PASS_OFFLINE';pass=$cases.Count;cases=$cases;wslCalls=0;dockerCalls=0;productionWrites=0;scope='Extracted functions and memory fixtures; one synthetic local WinPS child only'}|ConvertTo-Json -Depth 4
