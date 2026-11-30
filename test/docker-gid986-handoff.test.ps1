#requires -Version 5.1
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
$entry=Join-Path $PSScriptRoot '..\scripts\causetrail-e2e\Invoke-DockerGid986Once.ps1'
$tokens=$null;$errors=$null;$tree=[Management.Automation.Language.Parser]::ParseFile($entry,[ref]$tokens,[ref]$errors)
if($errors.Count){throw ($errors|Out-String)}
foreach($name in @('Assert-State','Assert-GroupResult')){
    $f=@($tree.FindAll({param($n)$n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $name},$true))
    if($f.Count -ne 1){throw 'FUNCTION_NOT_UNIQUE'}
    . ([scriptblock]::Create($f[0].Extent.Text))
}
function Need([bool]$Ok,[string]$Code){if(-not $Ok){throw $Code}}
function Refused([scriptblock]$Action,[string]$Code){$caught=$null;try{& $Action}catch{$caught=$_};Need ($null -ne $caught -and $caught.Exception.Message -ceq $Code) ('EXPECTED_'+$Code)}
function Fixture {
    @{protocol='causetrail-zrj-gid986-once-v1';physicalTransport='REAL_LINUX';nonce='1'*32;mode='APPLY';status='NO_CHANGE_PERSISTENT_GID986_PRESENT';firstError=$null;invocationCount=0;command=$null;before=@{actor=@{uid=0;euid=0;gid=0;name='root'};account=@{name='zrj';uid=1000;gid=1000};dockerGroup=@{name='docker';gid=986};persistentGroups=@(1000,986);socket=@{path='/var/run/docker.sock';socket=$true;symlink=$false;uid=0;gid=986;mode=432;readable=$true;writable=$true};usermod=@{path='/usr/sbin/usermod';realpath='/usr/sbin/usermod';uid=0;gid=0;mode=493;nlink=1;sha256='3a13bd1770d39a916adeae681618e232db473c253fc0601c60505b073ef29f01'}}}
}
$pins=@{linux=@{sha256='2'*64}}
function BoundFixture {
    $r=Fixture;$r.sourceLoadMethod='APPROVED_BYTES_VERIFIED_BEFORE_COMPILE';$r.approvedSourceSha256=$pins.linux.sha256
    return $r
}
$r=BoundFixture;Assert-GroupResult $r 'APPLY' ('1'*32)
$r=BoundFixture;$r.invocationCount=1;Refused {Assert-GroupResult $r 'APPLY' ('1'*32)} 'STOP_NO_CHANGE_BINDING'
$r=BoundFixture;$r.before.usermod.sha256='0'*64;Refused {Assert-GroupResult $r 'APPLY' ('1'*32)} 'STOP_USERMOD_PIN'
$r=BoundFixture;$r.before.socket.mode=438;Refused {Assert-GroupResult $r 'APPLY' ('1'*32)} 'STOP_SOCKET_STATE'
$r=BoundFixture;$after=(Fixture).before;$r.before.persistentGroups=@(1000);$r.after=$after;$r.status='MEMBERSHIP_CHANGED_INDEPENDENT_READBACK_REQUIRED';$r.invocationCount=1;$r.command=@{argv=@('/usr/sbin/usermod','-a','-G','docker','zrj');exitCode=0;timedOut=$false;captureComplete=$true;stderrBase64=''};Assert-GroupResult $r 'APPLY' ('1'*32)
$r.command.stderrBase64='d2FybmluZw==';Refused {Assert-GroupResult $r 'APPLY' ('1'*32)} 'STOP_USERMOD_READBACK'
$r=BoundFixture;$r.mode='READBACK';$r.status='PASS_FRESH_ZRJ_GROUP_READBACK_NOT_INVENTORY';$r.before.actor=@{uid=1000;euid=1000;gid=1000;name='zrj';groups=@(1000,986)};Assert-GroupResult $r 'READBACK' ('1'*32)
$r.before.actor.groups=@(1000);Refused {Assert-GroupResult $r 'READBACK' ('1'*32)} 'STOP_FRESH_READBACK'
$r=BoundFixture;$r.approvedSourceSha256='3'*64;Refused {Assert-GroupResult $r 'APPLY' ('1'*32)} 'STOP_PREEXEC_SOURCE_READBACK'
[ordered]@{state='PASS_OFFLINE';pass=9;wslCalls=0;dockerCalls=0;systemChanges=0;scope='Only changed verifier interface and in-memory group metadata fixtures'}|ConvertTo-Json
