#requires -Version 5.1
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
$entry='D:\MiniCode\minicode-reproduction\outputs\causetrail-docker-validator-preflight-20261113\READONLY_INVENTORY_HANDOFF.ps1'
$tokens=$null;$errors=$null
$tree=[Management.Automation.Language.Parser]::ParseFile($entry,[ref]$tokens,[ref]$errors)
if($errors.Count){throw ($errors|Out-String)}
# Extract only the verifier. Never evaluate the entry or create its run-once output.
foreach($name in @('Need','Digest','Json','Verify-Readback')){
    $f=@($tree.FindAll({param($n)$n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $name},$true))
    if($f.Count -ne 1){throw 'FUNCTION_NOT_UNIQUE'}
    . ([scriptblock]::Create($f[0].Extent.Text))
}
$evidence='D:\OFFLINE_FIXTURE_ONLY';$ExpectedEntrySha256=('1'*64);$probeSha=('2'*64);$proposalSha=('3'*64);$wslSha=('4'*64)
$sid='S-1-5-21-4275230604-61085315-700931950-1001';$endpoint='unix:///var/run/docker.sock'
$image='sha256:e7add2a490bb17d97b485b8641bd88455fff7839ade0f5eba493c3508124d413';$wslArguments='OFFLINE_NO_PROCESS'
$script:fixture=@{};$utf8=New-Object Text.UTF8Encoding($false)
function Bytes([string]$Path){return ,$script:fixture[[IO.Path]::GetFileName($Path)]}
function Enc($Value){return ,$utf8.GetBytes((ConvertTo-Json -InputObject $Value -Depth 14 -Compress))}
function New-Fixture {
    $values=@($endpoint,@{Os='linux';Version='29.9.3';Arch='amd64'},@{ID='test-daemon';SecurityOptions=@('name=seccomp,profile=builtin')},,@(@{Id=$image;Os='linux';Architecture='amd64';Config=@{Volumes=$null}}))
    $commands=@(
        ,@('/usr/bin/docker','context','inspect','--format','{{json .Endpoints.docker.Host}}')
        ,@('/usr/bin/docker','--host',$endpoint,'version','--format','{{json .Server}}')
        ,@('/usr/bin/docker','--host',$endpoint,'info','--format','{{json .}}')
        ,@('/usr/bin/docker','--host',$endpoint,'image','inspect',$image)
    )
    $observations=@();for($n=0;$n -lt 4;$n++){
        $a=Enc $values[$n];$b=[byte[]]@()
        $observations+=@{command=$commands[$n];exitCode=0;timedOut=$false;outputTruncated=$false;stdoutBase64=[Convert]::ToBase64String($a);stderrBase64='';stdoutBytes=$a.Length;stderrBytes=0;stdoutSha256=Digest $a;stderrSha256=Digest $b}
    }
    $script:payload=@{protocol='causetrail-user-socket-inventory-v1';status='PASS_READONLY_USER_SOCKET_INVENTORY';physicalTransport='WSL_REAL_PRE_NODE_PYTHON';windowsSid=$sid;identity=@{uid=1000;gid=1000;user='zrj';groups=@(1000,986);controllingTTY=$false;stdinIsTTY=$false;stdoutIsTTY=$false;stderrIsTTY=$false;stdinFdType='PIPE'};commandCount=4;containersCreated=0;laterStepsExecuted=0;nodeRuntimeUsed=$false;workerVerified=$false;liveEnabled=$false;formalAcceptance='NOT_VERIFIED';observations=$observations;inventory=@{endpoint=$endpoint;imageId=$image;daemonId='test-daemon';daemonVersion='29.9.3';architecture='amd64';dockerCli=@{path='/usr/bin/docker';sha256='2d9a69486a3f7782a0e2bf6fed54fd2553f4f6c47ecd4da33367fe03bf299c5d';uid=0;mode=493}}}
    $script:receipt=@{scope='TEST_ONLY_READONLY_INVENTORY';windowsSid=$sid;deploymentId='c9800698-09dc-42eb-9463-21867b823b79';entrySha256=$ExpectedEntrySha256;probeSha256=$probeSha;proposalSha256=$proposalSha;wslSha256=$wslSha;wslArguments=$wslArguments;processStarted=$true;captureComplete=$true;timedOut=$false;exitCode=0}
    Seal-Fixture
}
function Seal-Fixture {
    $script:fixture['WSL_STDOUT.raw']=Enc $script:payload
    if(-not $script:fixture.ContainsKey('WSL_STDERR.raw')){$script:fixture['WSL_STDERR.raw']=[byte[]]@()}
    $receipt.stdoutBytes=$script:fixture['WSL_STDOUT.raw'].Length;$receipt.stderrBytes=$script:fixture['WSL_STDERR.raw'].Length
    $receipt.stdoutSha256=Digest $script:fixture['WSL_STDOUT.raw'];$receipt.stderrSha256=Digest $script:fixture['WSL_STDERR.raw']
    $script:fixture['READONLY_PREFLIGHT.json']=Enc $receipt
}
function Reject([string]$Code){$caught=$null;try{$null=Verify-Readback}catch{$caught=$_};Need ($null -ne $caught -and $caught.Exception.Message -ceq $Code) ('EXPECTED_'+$Code)}
$cases=New-Object Collections.Generic.List[string]
New-Fixture;Need ((Verify-Readback) -ceq 'PASS_READONLY_INVENTORY_ONLY_NOT_WORKER_VALIDATOR_OR_TASK_AUTHORITY') 'POSITIVE_FIXTURE';$cases.Add('fixed-readonly-transcript-accepted-without-WSL')
New-Fixture;$payload.identity.groups=@(1000);Seal-Fixture;Reject 'STOP_ZRJ_IDENTITY_OR_GROUP_OR_TTY';$cases.Add('missing-effective-docker-group-rejected')
New-Fixture;$payload.observations[3].command[0]='/usr/bin/sudo';Seal-Fixture;Reject 'STOP_DOCKER_COMMAND';$cases.Add('sudo-or-command-substitution-rejected')
New-Fixture;$script:fixture['WSL_STDERR.raw']=$utf8.GetBytes('WSL_WARNING');Seal-Fixture;Reject 'STOP_RAW_STREAM_BINDING_OR_STDERR';$script:fixture.Remove('WSL_STDERR.raw');$cases.Add('unfiltered-WSL-stderr-rejected')
New-Fixture;$receipt.exitCode=1;Seal-Fixture;Reject 'STOP_WSL_PROCESS_OR_CAPTURE';$cases.Add('nonzero-child-exit-rejected')
New-Fixture;$receipt.proposalSha256=('5'*64);Seal-Fixture;Reject 'STOP_RECEIPT_CODE_BINDING';$cases.Add('changed-deployment-proposal-rejected')
New-Fixture;$payload.inventory.imageId='sha256:'+('6'*64);Seal-Fixture;Reject 'STOP_DAEMON_BINDING';$cases.Add('wrong-image-binding-rejected')
New-Fixture
$imageWithoutVolumes=Enc @(@{Id=$image;Os='linux';Architecture='amd64';Config=@{}})
$payload.observations[3].stdoutBase64=[Convert]::ToBase64String($imageWithoutVolumes);$payload.observations[3].stdoutBytes=$imageWithoutVolumes.Length;$payload.observations[3].stdoutSha256=Digest $imageWithoutVolumes
Seal-Fixture;Need ((Verify-Readback) -like 'PASS_READONLY_INVENTORY_ONLY*') 'MISSING_OPTIONAL_VOLUMES';$cases.Add('image-with-no-volume-property-accepted')
$text=[IO.File]::ReadAllText($entry)
Need ($text.Contains('[IO.FileMode]::CreateNew') -and $text.Contains('STOP_ATTEMPT_ALREADY_EXISTS_NO_RETRY') -and $text.Contains('WaitForExit(45000)') -and $text.Contains('STOP_TIMEOUT_OUTCOME_UNKNOWN_NO_RETRY')) 'ONCE_AND_TIMEOUT_GATES'
$starts=@($tree.FindAll({param($n)$n -is [Management.Automation.Language.InvokeMemberExpressionAst] -and $n.Member.Extent.Text -ceq 'Start'},$true))
Need ($starts.Count -eq 1 -and $text.Contains('--distribution Ubuntu --user zrj') -and $text.Contains('--docker-access USER_SOCKET_INVENTORY')) 'FIXED_SINGLE_LAUNCH'
$cases.Add('single-fixed-launch-CreateNew-and-timeout-gates')
function Save([string]$Name,[byte[]]$Content){$script:fixture[$Name]=$Content}
$collector=@($tree.FindAll({param($n)$n -is [Management.Automation.Language.TryStatementAst] -and $n.Body.Statements[0].Extent.Text.StartsWith('$proc.StartInfo.FileName=$wsl')},$true))
Need ($collector.Count -eq 1) 'COLLECTOR_NOT_UNIQUE'
$wsl='C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
$wslArguments='-NoLogo -NoProfile -NonInteractive -Command "[Console]::Out.Write(''OFFLINE_STDOUT''); [Console]::Error.Write(''OFFLINE_STDERR''); exit 1"'
$r=[ordered]@{processStarted=$false;timedOut=$false;captureComplete=$false;exitCode=$null;firstError=$null}
$proc=New-Object Diagnostics.Process;$out=New-Object IO.MemoryStream;$err=New-Object IO.MemoryStream
. ([scriptblock]::Create($collector[0].Extent.Text))
Need ($r.processStarted -and $r.captureComplete -and $r.exitCode -eq 1 -and $null -eq $r.firstError) 'COLLECTOR_EXIT_NOT_PRESERVED'
Need ([Text.Encoding]::UTF8.GetString($script:fixture['WSL_STDOUT.raw']) -ceq 'OFFLINE_STDOUT' -and [Text.Encoding]::UTF8.GetString($script:fixture['WSL_STDERR.raw']) -ceq 'OFFLINE_STDERR') 'COLLECTOR_RAW_NOT_PRESERVED'
$cases.Add('real-local-WinPS-child-exit1-and-raw-streams-preserved-without-WSL')
[pscustomobject]@{state='PASS_OFFLINE';pass=$cases.Count;cases=$cases;wslStarts=0;dockerCommands=0;productionWrites=0;scope='Verifier/collector extraction, memory fixtures and one synthetic local WinPS child; no WSL or handoff entry execution'}|ConvertTo-Json -Depth 4
