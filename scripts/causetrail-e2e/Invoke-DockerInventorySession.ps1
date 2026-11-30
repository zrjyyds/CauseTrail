#requires -Version 5.1
[CmdletBinding()]
param([ValidateSet('EXECUTE','READBACK')][string]$Mode='READBACK',
      [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$ExpectedPackageSha256)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$env:PSModulePath='C:\Windows\System32\WindowsPowerShell\v1.0\Modules'
$root='D:\MiniCode\minicode-reproduction\outputs\causetrail-docker-inventory-session-20261113'
$output=Join-Path $root 'run-approved-01'
$sid='S-1-5-21-4275230604-61085315-700931950-1001'
$wsl='C:\Windows\System32\wsl.exe'
$endpoint='unix:///var/run/docker.sock'
$image='sha256:e7add2a490bb17d97b485b8641bd88455fff7839ade0f5eba493c3508124d413'
function Need([bool]$Ok,[string]$Code){if(-not $Ok){throw $Code}}
function Hash([byte[]]$Bytes){$h=[Security.Cryptography.SHA256]::Create();try{([BitConverter]::ToString($h.ComputeHash($Bytes))).Replace('-','').ToLowerInvariant()}finally{$h.Dispose()}}
function Plain([string]$Path){
    Need ([IO.Path]::GetFullPath($Path) -ceq $Path) 'STOP_NONCANONICAL_PATH'
    $item=Get-Item -LiteralPath $Path -Force;$cursor=$item
    while($null -ne $cursor){Need (($cursor.Attributes -band [IO.FileAttributes]::ReparsePoint) -eq 0) 'STOP_REPARSE';$cursor=if($cursor -is [IO.DirectoryInfo]){$cursor.Parent}else{$cursor.Directory}}
    return $item
}
function Bytes([string]$Path){$i=Plain $Path;Need (-not $i.PSIsContainer -and $i.Length -le 2097152) 'STOP_FILE_TYPE_OR_SIZE';return ,([IO.File]::ReadAllBytes($Path))}
function Json([byte[]]$Bytes){$utf8=New-Object Text.UTF8Encoding($false,$true);$utf8.GetString($Bytes).TrimStart([char]0xfeff)|ConvertFrom-Json}
function Save([string]$Name,[byte[]]$Bytes){$f=[IO.File]::Open((Join-Path $output $Name),[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::Read);try{$f.Write($Bytes,0,$Bytes.Length);$f.Flush($true)}finally{$f.Dispose()}}
function Save-Json([string]$Name,$Value){$utf8=New-Object Text.UTF8Encoding($false);Save $Name ($utf8.GetBytes(($Value|ConvertTo-Json -Depth 12 -Compress)))}
function Capture([string]$Name,[string]$Arguments){
    $r=[ordered]@{name=$Name;arguments=$Arguments;started=$false;captureComplete=$false;timedOut=$false;exitCode=$null;firstException=$null}
    $proc=New-Object Diagnostics.Process;$out=New-Object IO.MemoryStream;$err=New-Object IO.MemoryStream
    try {
        $proc.StartInfo.FileName=$wsl;$proc.StartInfo.Arguments=$Arguments;$proc.StartInfo.UseShellExecute=$false;$proc.StartInfo.CreateNoWindow=$true
        $proc.StartInfo.RedirectStandardInput=$true;$proc.StartInfo.RedirectStandardOutput=$true;$proc.StartInfo.RedirectStandardError=$true
        $proc.StartInfo.EnvironmentVariables.Clear();$proc.StartInfo.EnvironmentVariables['SystemRoot']='C:\Windows';$proc.StartInfo.EnvironmentVariables['WINDIR']='C:\Windows';$proc.StartInfo.EnvironmentVariables['WSLENV']=''
        Need ($proc.Start()) 'STOP_NATIVE_START';$r.started=$true
        $a=$proc.StandardOutput.BaseStream.CopyToAsync($out);$b=$proc.StandardError.BaseStream.CopyToAsync($err);$proc.StandardInput.Close()
        if(-not $proc.WaitForExit(45000)){$r.timedOut=$true;try{$proc.Kill()}catch{};throw 'STOP_TIMEOUT_OUTCOME_UNKNOWN_NO_RETRY'}
        $r.exitCode=$proc.ExitCode;$r.captureComplete=[Threading.Tasks.Task]::WaitAll([Threading.Tasks.Task[]]@($a,$b),3000)
    }catch{$r.firstException=$_.Exception.ToString()}finally{
        $a=$out.ToArray();$b=$err.ToArray();$r.stdoutBytes=$a.Length;$r.stderrBytes=$b.Length;$r.stdoutSha256=Hash $a;$r.stderrSha256=Hash $b
        # Parse diagnostic data even on exit 1 or outer stderr. Acceptance stays strict.
        $r.childFirstError=$null
        if($Name -ceq 'inventory'){try{$v=Json $a;if($v.protocol -ceq 'causetrail-fixed-inventory-session-v1' -and $v.firstUnderlyingError -cmatch '^[A-Z0-9_]+$'){$r.childFirstError=$v.firstUnderlyingError}}catch{}}
        Save ($Name+'.stdout.raw') $a;Save ($Name+'.stderr.raw') $b;Save-Json ($Name+'.json') $r;$proc.Dispose()
    }
    return [pscustomobject]$r
}
function Assert-Capture($r){
    Need ($r.started -and $r.captureComplete -and -not $r.timedOut -and $null -eq $r.firstException) 'STOP_PROCESS_OR_CAPTURE'
    Need ($r.stderrBytes -eq 0) 'STOP_NATIVE_STDERR_PRESERVED'
    if($r.exitCode -ne 0){if($r.childFirstError){throw $r.childFirstError};throw 'STOP_NATIVE_EXIT_PRESERVED'}
}
function Assert-Warm([byte[]]$Raw){
    $text=[Text.Encoding]::Unicode.GetString($Raw).TrimStart([char]0xfeff)
    Need ('Ubuntu' -cin @($text -split '[\r\n]+'|ForEach-Object {$_.Trim()})) 'STOP_UBUNTU_NOT_RUNNING_NO_COLD_START'
}
function Assert-Inventory($v,[string]$Nonce){
    Need ($v.protocol -ceq 'causetrail-fixed-inventory-session-v1' -and $v.scope -ceq 'TEST_ONLY_READONLY_INVENTORY' -and $v.physicalTransport -ceq 'WSL_REAL_PYTHON_SESSION' -and $v.nonce -ceq $Nonce -and $v.status -ceq 'PASS_SESSION_INVENTORY_NOT_FORMAL_AUTHORITY' -and $v.formalAcceptance -ceq 'NOT_VERIFIED' -and -not $v.liveEnabled) 'STOP_SESSION_ENVELOPE'
    $s=$v.state;$sock=$s.socket
    Need ($s.uid -eq 1000 -and $s.gid -eq 1000 -and $s.user -ceq 'zrj' -and $s.accountUid -eq 1000 -and $s.accountGid -eq 1000 -and $s.dockerGid -eq 986 -and 986 -in $s.groups -and 986 -in $s.persistentGroups) 'STOP_GROUP_READBACK'
    Need ($sock.path -ceq '/var/run/docker.sock' -and $sock.socket -and -not $sock.symlink -and $sock.uid -eq 0 -and $sock.gid -eq 986 -and $sock.mode -eq 432 -and $sock.readable -and $sock.writable) 'STOP_SOCKET_READBACK'
    $c=$v.child;Need ($c.reaped -and $c.cleanupConfirmed -and -not $c.timedOut -and $c.exitCode -eq 0) 'STOP_CHILD_LIFECYCLE'
    $expectedArgv=@('/usr/bin/python3','-I','-B','/mnt/d/MiniCode/minicode-reproduction/source/scripts/causetrail-e2e/pre-node-no-tty-sudo-preflight.py','--expected-sha256','a9fc66929218abc070f9875c2bc80cefc28a86956022fdb4e691e3d0465ce931','--windows-sid',$sid,'--docker-access','USER_SOCKET_INVENTORY')
    Need (($c.argv -join "`n") -ceq ($expectedArgv -join "`n")) 'STOP_CHILD_ARGV'
    $raw=[Convert]::FromBase64String($c.stdoutBase64);$err=[Convert]::FromBase64String($c.stderrBase64)
    Need ($raw.Length -le 1048576 -and $raw.Length -eq $c.stdoutBytes -and $err.Length -eq 0 -and $c.stderrBytes -eq 0 -and (Hash $raw) -ceq $c.stdoutSha256 -and (Hash $err) -ceq $c.stderrSha256) 'STOP_CHILD_RAW_BINDING'
    $p=Json $raw;$id=$p.identity
    Need ($p.status -ceq 'PASS_READONLY_USER_SOCKET_INVENTORY' -and $p.protocol -ceq 'causetrail-user-socket-inventory-v1' -and $p.physicalTransport -ceq 'WSL_REAL_PRE_NODE_PYTHON' -and $p.windowsSid -ceq $sid) 'STOP_PROBE_SCOPE'
    Need ($id.uid -eq 1000 -and $id.gid -eq 1000 -and $id.user -ceq 'zrj' -and 986 -in $id.groups -and $id.pid -eq $c.pid -and $id.ppid -eq $s.pid -and $id.sessionId -eq $c.pid -and $id.processGroupId -eq $c.pid -and $id.controllingTTY -is [bool] -and -not $id.controllingTTY -and -not $id.stdinIsTTY -and -not $id.stdoutIsTTY -and -not $id.stderrIsTTY -and $id.stdinFdType -ceq 'PIPE' -and $id.procTerminalIdentity.status -ceq 'OBSERVED' -and $id.procTerminalIdentity.ttyNumber -eq 0) 'STOP_CHILD_TTY_OR_IDENTITY'
    Need ($p.commandCount -eq 4 -and $p.containersCreated -eq 0 -and $p.laterStepsExecuted -eq 0 -and -not $p.nodeRuntimeUsed -and -not $p.workerVerified -and -not $p.liveEnabled -and $p.formalAcceptance -ceq 'NOT_VERIFIED') 'STOP_PROBE_EFFECT_SCOPE'
    $expected=@(
        ,@('/usr/bin/docker','context','inspect','--format','{{json .Endpoints.docker.Host}}')
        ,@('/usr/bin/docker','--host',$endpoint,'version','--format','{{json .Server}}')
        ,@('/usr/bin/docker','--host',$endpoint,'info','--format','{{json .}}')
        ,@('/usr/bin/docker','--host',$endpoint,'image','inspect',$image)
    )
    Need (@($p.observations).Count -eq 4) 'STOP_DOCKER_COMMAND_COUNT';$parsed=@()
    for($n=0;$n -lt 4;$n++){$o=$p.observations[$n];$a=[Convert]::FromBase64String($o.stdoutBase64);$b=[Convert]::FromBase64String($o.stderrBase64)
        Need (($o.command -join "`n") -ceq ($expected[$n] -join "`n") -and $o.exitCode -eq 0 -and -not $o.timedOut -and -not $o.outputTruncated -and $a.Length -le 65536 -and $a.Length -eq $o.stdoutBytes -and $b.Length -eq 0 -and $o.stderrBytes -eq 0 -and (Hash $a) -ceq $o.stdoutSha256 -and (Hash $b) -ceq $o.stderrSha256) 'STOP_DOCKER_RAW_COMMAND';$parsed+=,(Json $a)}
    Need ($parsed[0] -ceq $endpoint -and $parsed[1].Os -ceq 'linux' -and $parsed[1].Version -ceq '29.9.3' -and $parsed[1].Arch -ceq 'amd64') 'STOP_ENGINE_BINDING'
    $i=$p.inventory;Need ($i.endpoint -ceq $endpoint -and $i.daemonId -ceq $parsed[2].ID -and $i.daemonId -cmatch '^[A-Za-z0-9:_-]{1,128}$' -and $i.daemonVersion -ceq $parsed[1].Version -and $i.architecture -ceq $parsed[1].Arch -and $i.imageId -ceq $image -and $i.dockerCli.path -ceq '/usr/bin/docker' -and $i.dockerCli.uid -eq 0 -and ($i.dockerCli.mode -band 18) -eq 0 -and $i.dockerCli.sha256 -ceq '2d9a69486a3f7782a0e2bf6fed54fd2553f4f6c47ecd4da33367fe03bf299c5d') 'STOP_INVENTORY_BINDING'
    $security=@($parsed[2].SecurityOptions);Need ('name=rootless' -cnotin $security -and ('name=seccomp,profile=builtin' -cin $security -or 'name=seccomp,profile=default' -cin $security)) 'STOP_SECCOMP'
    Need (@($parsed[3]).Count -eq 1 -and $parsed[3][0].Id -ceq $image -and $parsed[3][0].Os -ceq 'linux' -and $parsed[3][0].Architecture -ceq 'amd64') 'STOP_IMAGE'
    $volumes=$parsed[3][0].Config.PSObject.Properties['Volumes'];Need ($null -eq $volumes -or $null -eq $volumes.Value -or @($volumes.Value.PSObject.Properties).Count -eq 0) 'STOP_IMAGE_VOLUMES'
}
try {
    Need ($PSVersionTable.PSVersion.Major -eq 5 -and $PSVersionTable.PSVersion.Minor -eq 1 -and [Environment]::Is64BitProcess) 'STOP_WINPS51_X64'
    $raw=Bytes (Join-Path $root 'PACKAGE_PINS.json');Need ((Hash $raw) -ceq $ExpectedPackageSha256) 'STOP_PACKAGE_SHA';$pins=Json $raw
    Need ($pins.entry.path -ceq $PSCommandPath -and $pins.instance -ceq 'docker-inventory-session-01' -and $pins.priorAttemptState -ceq 'FAILED_TERMINAL_NOT_REUSABLE') 'STOP_INSTANCE_BINDING'
    foreach($p in @($pins.entry,$pins.sessionLauncher,$pins.probe,$pins.proposal,$pins.wsl)+@($pins.predecessor)){Need ((Hash (Bytes $p.path)) -ceq $p.sha256) 'STOP_PIN_CHANGED'}
    if($Mode -ceq 'EXECUTE'){
        $identity=[Security.Principal.WindowsIdentity]::GetCurrent();$principal=New-Object Security.Principal.WindowsPrincipal($identity)
        Need ($identity.User.Value -ceq $sid -and -not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) 'STOP_SID1001_MEDIUM'
        $null=Plain $root;Need (-not (Test-Path -LiteralPath $output)) 'STOP_INSTANCE_ALREADY_STARTED_NO_RETRY';$null=[IO.Directory]::CreateDirectory($output);$null=Plain $output
        $result=[ordered]@{instance=$pins.instance;packageSha256=$ExpectedPackageSha256;nonce=[Guid]::NewGuid().ToString('N');state='STOP';firstError=$null;phases=@();formalAcceptance='NOT_VERIFIED'}
        Save-Json 'ATTEMPT_STARTED.json' $result
        try {
            $running=Capture 'running' '--list --running --quiet';$result.phases+=@($running);Assert-Capture $running;Assert-Warm (Bytes (Join-Path $output 'running.stdout.raw'))
            $inventoryArguments='--distribution Ubuntu --user zrj --exec /usr/bin/env -i PATH=/usr/bin:/bin LANG=C.UTF-8 HOME=/tmp /usr/bin/python3 -I -B /mnt/d/MiniCode/minicode-reproduction/source/scripts/causetrail-e2e/docker-inventory-session.py --expected-self-sha256 '+$pins.sessionLauncher.sha256+' --nonce '+$result.nonce
            $inventory=Capture 'inventory' $inventoryArguments;$result.phases+=@($inventory);Assert-Capture $inventory;Assert-Inventory (Json (Bytes (Join-Path $output 'inventory.stdout.raw'))) $result.nonce
            $result.state='PASS_READONLY_SESSION_INVENTORY_NOT_VALIDATOR_AUTHORITY'
        }catch{$result.firstError=$_.Exception.Message}finally{Save-Json 'RESULT.json' $result}
    }
    $r=Json (Bytes (Join-Path $output 'RESULT.json'));$start=Json (Bytes (Join-Path $output 'ATTEMPT_STARTED.json'))
    Need ($r.packageSha256 -ceq $ExpectedPackageSha256 -and $start.packageSha256 -ceq $ExpectedPackageSha256 -and $r.instance -ceq $pins.instance -and $r.nonce -ceq $start.nonce -and $r.nonce -cmatch '^[a-f0-9]{32}$') 'STOP_RESULT_BINDING'
    foreach($phase in $r.phases){Need ($phase.name -cin @('running','inventory')) 'STOP_PHASE_NAME';$a=Bytes (Join-Path $output ($phase.name+'.stdout.raw'));$b=Bytes (Join-Path $output ($phase.name+'.stderr.raw'));Need ($a.Length -eq $phase.stdoutBytes -and $b.Length -eq $phase.stderrBytes -and (Hash $a) -ceq $phase.stdoutSha256 -and (Hash $b) -ceq $phase.stderrSha256) 'STOP_PHASE_RAW';Assert-Capture $phase}
    Need ($r.state -ceq 'PASS_READONLY_SESSION_INVENTORY_NOT_VALIDATOR_AUTHORITY' -and @($r.phases).Count -eq 2 -and $r.phases[0].name -ceq 'running' -and $r.phases[0].arguments -ceq '--list --running --quiet' -and $r.phases[1].name -ceq 'inventory') 'STOP_INCOMPLETE_RESULT'
    $expectedInventoryArguments='--distribution Ubuntu --user zrj --exec /usr/bin/env -i PATH=/usr/bin:/bin LANG=C.UTF-8 HOME=/tmp /usr/bin/python3 -I -B /mnt/d/MiniCode/minicode-reproduction/source/scripts/causetrail-e2e/docker-inventory-session.py --expected-self-sha256 '+$pins.sessionLauncher.sha256+' --nonce '+$r.nonce
    Need ($r.phases[1].arguments -ceq $expectedInventoryArguments) 'STOP_LAUNCH_ARGUMENT_BINDING'
    Assert-Warm (Bytes (Join-Path $output 'running.stdout.raw'));Assert-Inventory (Json (Bytes (Join-Path $output 'inventory.stdout.raw'))) $r.nonce
    Write-Output 'PASS_READONLY_SESSION_INVENTORY_NOT_VALIDATOR_AUTHORITY';exit 0
}catch{[Console]::Error.WriteLine('STOP_PRESERVE_NO_RETRY: '+$_.Exception.Message);exit 1}
