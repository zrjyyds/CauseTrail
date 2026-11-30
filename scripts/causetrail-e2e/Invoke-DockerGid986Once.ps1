#requires -Version 5.1
[CmdletBinding()]
param([Parameter(Mandatory)][ValidateSet('APPLY','READBACK','VERIFY')][string]$Mode,
      [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$ExpectedPackageSha256,
      [Parameter(Mandatory)][byte[]]$ApprovedEntryBytes,
      [string]$ExternalApprovalReference)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$env:PSModulePath='C:\Windows\System32\WindowsPowerShell\v1.0\Modules'
$root='D:\MiniCode\minicode-reproduction\outputs\causetrail-docker-gid986-byte-binding-20261113'
$outputRoot='D:\MiniCode\minicode-reproduction\outputs\causetrail-docker-gid986-approval-20261113'
$entryPath='D:\MiniCode\minicode-reproduction\source\scripts\causetrail-e2e\Invoke-DockerGid986Once.ps1'
$reuse='D:\MiniCode\minicode-reproduction\source\scripts\causetrail-e2e\Invoke-DockerInventorySession.ps1'
$wsl='C:\Windows\System32\wsl.exe'
$executingText=$MyInvocation.MyCommand.ScriptBlock.ToString()
# Import only existing pinned helpers, never the inventory entry body.
$reuseBytes=[IO.File]::ReadAllBytes($reuse)
$h=[Security.Cryptography.SHA256]::Create()
try {$reuseSha=([BitConverter]::ToString($h.ComputeHash($reuseBytes))).Replace('-','').ToLowerInvariant()}finally{$h.Dispose()}
if($reuseSha -cne '0ef1f28eb46436e26fd0ee67ce3a032f2fff529c562bccec8a6e98956b51cef3'){throw 'STOP_REUSE_SOURCE_PIN'}
$tokens=$null;$errors=$null;$tree=[Management.Automation.Language.Parser]::ParseInput((New-Object Text.UTF8Encoding($false,$true)).GetString($reuseBytes),[ref]$tokens,[ref]$errors)
if($errors.Count){throw 'STOP_REUSE_PARSE'}
foreach($name in @('Need','Hash','Plain','Bytes','Json','Capture','Assert-Capture','Assert-Warm')){
    $f=@($tree.FindAll({param($n)$n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $name},$true))
    if($f.Count -ne 1){throw 'STOP_REUSE_FUNCTION'}
    . ([scriptblock]::Create($f[0].Extent.Text))
}
function Assert-EntryBytes([byte[]]$Raw,[string]$Expected,[string]$ExecutingText){
    Need ((Hash $Raw) -ceq $Expected -and (New-Object Text.UTF8Encoding($false,$true)).GetString($Raw) -ceq $ExecutingText) 'STOP_APPROVED_ENTRY_BYTES_REQUIRED'
}
function Read-OperatorToken {
    Need ($null -eq ('CauseTrailGid986TokenV2' -as [type])) 'STOP_TOKEN_READER_ALREADY_DEFINED'
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Principal;
public sealed class CauseTrailGid986TokenState {
    public string Sid, IntegritySid;
    public bool Elevated, AdministratorEnabled;
}
public static class CauseTrailGid986TokenV2 {
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("advapi32.dll", SetLastError=true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError=true)] static extern bool GetTokenInformation(IntPtr token, int kind, IntPtr data, int length, out int needed);
    static IntPtr Read(IntPtr token, int kind) {
        int size = 4, error;
        // TOKEN_ELEVATION is a fixed DWORD; zero-length queries can return ERROR_BAD_LENGTH.
        if (kind != 20) {
            bool ok = GetTokenInformation(token, kind, IntPtr.Zero, 0, out size);
            error = Marshal.GetLastWin32Error();
            if (ok || error != 122 || size < 1 || size > 65536) throw new Win32Exception(error, "TOKEN_SIZE_" + kind + "_" + size + "_" + error);
        }
        IntPtr data = Marshal.AllocHGlobal(size);
        if (!GetTokenInformation(token, kind, data, size, out size)) {
            error = Marshal.GetLastWin32Error(); Marshal.FreeHGlobal(data); throw new Win32Exception(error, "TOKEN_READ_" + kind + "_" + error);
        }
        return data;
    }
    public static CauseTrailGid986TokenState Current() {
        IntPtr token;
        // WindowsPrincipal may duplicate this same token for CheckTokenMembership.
        if (!OpenProcessToken(GetCurrentProcess(), 10, out token)) throw new Win32Exception(Marshal.GetLastWin32Error());
        try {
            var result = new CauseTrailGid986TokenState();
            using (var identity = new WindowsIdentity(token)) {
                result.Sid = identity.User.Value;
                result.AdministratorEnabled = new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator);
            }
            IntPtr label = Read(token, 25);
            try { result.IntegritySid = new SecurityIdentifier(Marshal.ReadIntPtr(label)).Value; }
            finally { Marshal.FreeHGlobal(label); }
            IntPtr elevation = Read(token, 20);
            try { result.Elevated = Marshal.ReadInt32(elevation) != 0; }
            finally { Marshal.FreeHGlobal(elevation); }
            return result;
        } finally { CloseHandle(token); }
    }
}
'@
    return [CauseTrailGid986TokenV2]::Current()
}
function Assert-OperatorToken($Token){
    Need ($Token.Sid -ceq 'S-1-5-21-4275230604-61085315-700931950-1001' -and $Token.IntegritySid -ceq 'S-1-16-8192' -and $Token.Elevated -is [bool] -and -not $Token.Elevated -and $Token.AdministratorEnabled -is [bool] -and -not $Token.AdministratorEnabled) 'STOP_SID1001_MEDIUM_TOKEN_REQUIRED'
}
function New-LinuxBootstrap([byte[]]$Source,[string]$Digest,[string]$Step,[string]$Nonce){
    Need ($Step -cin @('APPLY','READBACK') -and $Nonce -cmatch '^[a-f0-9]{32}$' -and $Digest -cmatch '^[a-f0-9]{64}$' -and (Hash $Source) -ceq $Digest) 'STOP_BOOTSTRAP_BINDING'
    $encoded=[Convert]::ToBase64String($Source)
    $path='/mnt/d/MiniCode/minicode-reproduction/source/scripts/causetrail-e2e/docker-gid986-once.py'
    # This literal loader is approved Windows code. It verifies inert data before compile/exec.
    return "import base64,hashlib,sys; b=base64.b64decode('$encoded',validate=True); hashlib.sha256(b).hexdigest()=='$Digest' or sys.exit('STOP_PREEXEC_SOURCE_SHA'); sys.argv=['$path','--mode','$Step','--nonce','$Nonce','--expected-self-sha256','$Digest']; exec(compile(b,'$path','exec'),{'__name__':'__main__','__file__':'$path','__approved_source_bytes__':b})"
}
function New-GroupArguments([byte[]]$Source,[string]$Digest,[string]$Step,[string]$Nonce){
    $bootstrap=New-LinuxBootstrap $Source $Digest $Step $Nonce
    $user=if($Step -ceq 'APPLY'){'root'}else{'zrj'}
    $arguments='--distribution Ubuntu --user '+$user+' --exec /usr/bin/env -i PATH=/usr/bin:/bin LANG=C.UTF-8 HOME=/tmp /usr/bin/python3 -I -B -c "'+$bootstrap+'"'
    Need ($arguments.Length -lt 30000) 'STOP_APPROVED_SOURCE_COMMAND_LIMIT'
    return $arguments
}
function Save([string]$Name,[byte[]]$Raw){$f=[IO.File]::Open((Join-Path $output $Name),[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::Read);try{$f.Write($Raw,0,$Raw.Length);$f.Flush($true)}finally{$f.Dispose()}}
function Save-Json([string]$Name,$Value){Save $Name ((New-Object Text.UTF8Encoding($false)).GetBytes(($Value|ConvertTo-Json -Depth 16 -Compress)))}
function Read-Phase([string]$Name){
    $phase=Json (Bytes (Join-Path $output ($Name+'.json')))
    foreach($stream in @('stdout','stderr')){$raw=Bytes (Join-Path $output ($Name+'.'+$stream+'.raw'));Need ($raw.Length -eq $phase.($stream+'Bytes') -and (Hash $raw) -ceq $phase.($stream+'Sha256')) 'STOP_RAW_BINDING'}
    Assert-Capture $phase
    return $phase
}
function Assert-State($s){
    Need ($s.account.name -ceq 'zrj' -and $s.account.uid -eq 1000 -and $s.account.gid -eq 1000 -and $s.dockerGroup.name -ceq 'docker' -and $s.dockerGroup.gid -eq 986) 'STOP_ACCOUNT_STATE'
    $sock=$s.socket;Need ($sock.path -ceq '/var/run/docker.sock' -and $sock.socket -and -not $sock.symlink -and $sock.uid -eq 0 -and $sock.gid -eq 986 -and $sock.mode -eq 432) 'STOP_SOCKET_STATE'
    $tool=$s.usermod;Need ($tool.path -ceq '/usr/sbin/usermod' -and $tool.realpath -ceq $tool.path -and $tool.uid -eq 0 -and $tool.gid -eq 0 -and $tool.mode -eq 493 -and $tool.nlink -eq 1 -and $tool.sha256 -ceq '3a13bd1770d39a916adeae681618e232db473c253fc0601c60505b073ef29f01') 'STOP_USERMOD_PIN'
}
function Assert-GroupResult($r,[string]$ExpectedMode,[string]$Nonce){
    Need ($r.protocol -ceq 'causetrail-zrj-gid986-once-v1' -and $r.physicalTransport -ceq 'REAL_LINUX' -and $r.nonce -ceq $Nonce -and $r.mode -ceq $ExpectedMode -and $null -eq $r.firstError) 'STOP_GROUP_ENVELOPE'
    Need ($r.sourceLoadMethod -ceq 'APPROVED_BYTES_VERIFIED_BEFORE_COMPILE' -and $r.approvedSourceSha256 -ceq $pins.linux.sha256) 'STOP_PREEXEC_SOURCE_READBACK'
    Assert-State $r.before
    if($ExpectedMode -ceq 'APPLY'){
        Need ($r.before.actor.uid -eq 0 -and $r.before.actor.euid -eq 0 -and $r.before.actor.gid -eq 0 -and $r.before.actor.name -ceq 'root') 'STOP_UID0_READBACK'
        if($r.status -ceq 'NO_CHANGE_PERSISTENT_GID986_PRESENT'){Need ($r.invocationCount -eq 0 -and $null -eq $r.command -and 986 -in $r.before.persistentGroups) 'STOP_NO_CHANGE_BINDING'}
        else {
            Need ($r.status -ceq 'MEMBERSHIP_CHANGED_INDEPENDENT_READBACK_REQUIRED' -and $r.invocationCount -eq 1 -and 986 -notin $r.before.persistentGroups -and 986 -in $r.after.persistentGroups) 'STOP_CHANGE_BINDING'
            Assert-State $r.after
            Need (($r.command.argv -join '|') -ceq '/usr/sbin/usermod|-a|-G|docker|zrj' -and $r.command.exitCode -eq 0 -and -not $r.command.timedOut -and $r.command.captureComplete -and $r.command.stderrBase64 -ceq '') 'STOP_USERMOD_READBACK'
        }
    }else{Need ($r.status -ceq 'PASS_FRESH_ZRJ_GROUP_READBACK_NOT_INVENTORY' -and $r.invocationCount -eq 0 -and $null -eq $r.command -and $r.before.actor.uid -eq 1000 -and $r.before.actor.euid -eq 1000 -and $r.before.actor.gid -eq 1000 -and $r.before.actor.name -ceq 'zrj' -and 986 -in $r.before.actor.groups -and 986 -in $r.before.persistentGroups -and $r.before.socket.readable -and $r.before.socket.writable) 'STOP_FRESH_READBACK'}
}
try {
    Need ($PSVersionTable.PSVersion.Major -eq 5 -and $PSVersionTable.PSVersion.Minor -eq 1 -and [Environment]::Is64BitProcess) 'STOP_WINPS51_X64'
    $raw=Bytes (Join-Path $root 'PACKAGE_PINS.json');Need ((Hash $raw) -ceq $ExpectedPackageSha256) 'STOP_PACKAGE_SHA';$pins=Json $raw
    Need ($pins.entry.path -ceq $entryPath -and $pins.instance -ceq 'zrj-gid986-once-01' -and $pins.ordinaryOutputPath -ceq (Join-Path $outputRoot 'run-approved-01')) 'STOP_INSTANCE_BINDING'
    Assert-EntryBytes $ApprovedEntryBytes $pins.entry.sha256 $executingText
    foreach($p in @($pins.reuse,$pins.wsl,$pins.inventoryPins)){Need ((Hash (Bytes $p.path)) -ceq $p.sha256) 'STOP_PIN_CHANGED'}
    $pythonBytes=Bytes $pins.linux.path;Need ((Hash $pythonBytes) -ceq $pins.linux.sha256) 'STOP_PYTHON_SOURCE_PIN'
    $output=Join-Path $outputRoot 'run-approved-01'
    if($Mode -cne 'VERIFY'){$operatorToken=Read-OperatorToken;Assert-OperatorToken $operatorToken}
    if($Mode -ceq 'APPLY'){
        Need ($ExternalApprovalReference -cmatch '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$') 'STOP_EXTERNAL_APPROVAL_REFERENCE_REQUIRED'
        $null=Plain $root;$null=Plain $outputRoot;Need (-not (Test-Path -LiteralPath $output)) 'STOP_ATTEMPT_EXISTS_NO_RETRY'
        $null=[IO.Directory]::CreateDirectory($output);$null=Plain $output
        Save-Json 'ATTEMPT_STARTED.json' ([ordered]@{instance=$pins.instance;nonce=[Guid]::NewGuid().ToString('N');packageSha256=$ExpectedPackageSha256;externalApprovalReference=$ExternalApprovalReference;windowsSid=$operatorToken.Sid;windowsToken=$operatorToken;approvedEntrySha256=$pins.entry.sha256;startedUtc=[DateTimeOffset]::UtcNow.ToString('o')})
    }
    $start=Json (Bytes (Join-Path $output 'ATTEMPT_STARTED.json'))
    Need ($start.packageSha256 -ceq $ExpectedPackageSha256 -and $start.instance -ceq $pins.instance -and $start.nonce -cmatch '^[a-f0-9]{32}$') 'STOP_START_BINDING'
    $liveMode=if($Mode -ceq 'APPLY'){'APPLY'}else{'READBACK'}
    if($Mode -cne 'VERIFY'){
        $prefix=$liveMode.ToLowerInvariant()
        $arguments=New-GroupArguments $pythonBytes $pins.linux.sha256 $liveMode $start.nonce
        # Reserve this phase before any WSL invocation; partial files always prohibit retry.
        Save-Json ($prefix+'.started.json') @{nonce=$start.nonce;mode=$liveMode}
        $warm=Capture ($prefix+'-running') '--list --running --quiet';Assert-Capture $warm
        Assert-Warm (Bytes (Join-Path $output ($prefix+'-running.stdout.raw')))
        $capture=Capture $prefix $arguments;Assert-Capture $capture
        Assert-GroupResult (Json (Bytes (Join-Path $output ($prefix+'.stdout.raw')))) $liveMode $start.nonce
        Write-Output ($liveMode+'_CAPTURED_NOT_INVENTORY_AUTHORITY')
        exit 0
    }
    foreach($step in @('apply','readback')){
        $warm=Read-Phase ($step+'-running');Need ($warm.arguments -ceq '--list --running --quiet') 'STOP_WARM_ARGV';Assert-Warm (Bytes (Join-Path $output ($step+'-running.stdout.raw')))
        $phase=Read-Phase $step
        $expected=New-GroupArguments $pythonBytes $pins.linux.sha256 $step.ToUpperInvariant() $start.nonce
        Need ($phase.arguments -ceq $expected) 'STOP_FIXED_ARGV'
        Assert-GroupResult (Json (Bytes (Join-Path $output ($step+'.stdout.raw')))) $step.ToUpperInvariant() $start.nonce
    }
    $apply=Json (Bytes (Join-Path $output 'apply.stdout.raw'));$readback=Json (Bytes (Join-Path $output 'readback.stdout.raw'))
    $expectedGroups=@($apply.before.persistentGroups)+@(986)|Sort-Object -Unique
    Need (($expectedGroups -join ',') -ceq (($readback.before.persistentGroups|Sort-Object -Unique) -join ',')) 'STOP_INDEPENDENT_PERSISTENT_GROUPS'
    Need ($readback.before.actor.pid -ne $apply.before.actor.pid) 'STOP_DISTINCT_PROCESS_REQUIRED'
    foreach($field in @('path','realpath','uid','gid','mode','socket','symlink')){Need ($apply.before.socket.$field -ceq $readback.before.socket.$field) 'STOP_INDEPENDENT_SOCKET_BINDING'}
    Write-Output 'PASS_INDEPENDENT_GROUP_METADATA_READBACK_NOT_DOCKER_INVENTORY';exit 0
}catch{[Console]::Error.WriteLine('STOP_PRESERVE_NO_RETRY: '+$_.Exception.Message);exit 1}
