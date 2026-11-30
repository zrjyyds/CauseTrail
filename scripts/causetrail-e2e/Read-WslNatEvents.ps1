#requires -Version 5.1
[CmdletBinding()]
param([Parameter(Mandatory)][ValidateSet('EXPORT','VERIFY')][string]$Mode,
      [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$ExpectedPackageSha256,
      [Parameter(Mandatory)][byte[]]$ApprovedEntryBytes,
      [string]$ExternalApprovalReference)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$env:PSModulePath='C:\Windows\System32\WindowsPowerShell\v1.0\Modules'
$root='D:\MiniCode\minicode-reproduction\outputs\causetrail-wsl-nat-event-readback-20261113'
$output=Join-Path $root 'read-once-01'
$from='2026-11-13T03:01:35.0000000Z'
$until='2026-11-13T03:02:10.0000000Z'
$channels=@('Microsoft-Windows-Host-Network-Service-Admin','Microsoft-Windows-Host-Network-Service-Operational','Microsoft-Windows-Hyper-V-Compute-Admin','Microsoft-Windows-Hyper-V-Compute-Operational')
$executingText=$MyInvocation.MyCommand.ScriptBlock.ToString()
$utf8=New-Object Text.UTF8Encoding($false,$true)
function Need([bool]$Ok,[string]$Code){if(-not $Ok){throw $Code}}
function Hash([byte[]]$Raw){$h=[Security.Cryptography.SHA256]::Create();try{([BitConverter]::ToString($h.ComputeHash($Raw))).Replace('-','').ToLowerInvariant()}finally{$h.Dispose()}}
function Plain([string]$Path){
    Need ([IO.Path]::GetFullPath($Path) -ceq $Path) 'STOP_NONCANONICAL_PATH'
    $item=Get-Item -LiteralPath $Path -Force;$cursor=$item
    while($null -ne $cursor){Need (($cursor.Attributes -band [IO.FileAttributes]::ReparsePoint) -eq 0) 'STOP_REPARSE';$cursor=if($cursor -is [IO.DirectoryInfo]){$cursor.Parent}else{$cursor.Directory}}
    return $item
}
function Bytes([string]$Path){$i=Plain $Path;Need (-not $i.PSIsContainer -and $i.Length -le 4194304) 'STOP_FILE_TYPE_OR_SIZE';return ,([IO.File]::ReadAllBytes($Path))}
function Json([byte[]]$Raw){$utf8.GetString($Raw)|ConvertFrom-Json}
function Save([string]$Name,[byte[]]$Raw){$f=[IO.File]::Open((Join-Path $output $Name),[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::Read);try{$f.Write($Raw,0,$Raw.Length);$f.Flush($true)}finally{$f.Dispose()}}
function Save-Json([string]$Name,$Value){Save $Name ($utf8.GetBytes(($Value|ConvertTo-Json -Depth 16 -Compress)))}
function Assert-HighToken($Token){
    Need ($Token.Sid -ceq 'S-1-5-21-4275230604-61085315-700931950-1001' -and $Token.IntegritySid -ceq 'S-1-16-12288' -and $Token.Elevated -is [bool] -and $Token.Elevated -and $Token.AdministratorEnabled -is [bool] -and $Token.AdministratorEnabled) 'STOP_SID1001_HIGH_REQUIRED'
}
function Read-EventIdentity([string]$Xml,[string]$ExpectedChannel){
    $settings=New-Object Xml.XmlReaderSettings;$settings.DtdProcessing=[Xml.DtdProcessing]::Prohibit;$settings.XmlResolver=$null
    $reader=[Xml.XmlReader]::Create((New-Object IO.StringReader($Xml)),$settings)
    $doc=New-Object Xml.XmlDocument;$doc.XmlResolver=$null
    try{$doc.Load($reader)}finally{$reader.Dispose()}
    $ns=New-Object Xml.XmlNamespaceManager($doc.NameTable);$ns.AddNamespace('e','http://schemas.microsoft.com/win/2004/08/events/event')
    $s=$doc.SelectSingleNode('/e:Event/e:System',$ns);Need ($null -ne $s) 'STOP_EVENT_SYSTEM_REQUIRED'
    $channel=$s.SelectSingleNode('e:Channel',$ns).InnerText
    $time=$s.SelectSingleNode('e:TimeCreated',$ns).GetAttribute('SystemTime')
    $stamp=[DateTimeOffset]::Parse($time,[Globalization.CultureInfo]::InvariantCulture)
    Need ($channel -ceq $ExpectedChannel -and $stamp -ge [DateTimeOffset]::Parse($from) -and $stamp -le [DateTimeOffset]::Parse($until)) 'STOP_EVENT_OUTSIDE_FIXED_SCOPE'
    $id=[long]$s.SelectSingleNode('e:EventRecordID',$ns).InnerText
    Need ($id -gt 0) 'STOP_EVENT_RECORD_ID'
    $levelNode=$s.SelectSingleNode('e:Level',$ns);$level=if($levelNode){[int]$levelNode.InnerText}else{0}
    [ordered]@{channel=$channel;timeUtc=$stamp.ToUniversalTime().ToString('o');recordId=$id;eventId=[int]$s.SelectSingleNode('e:EventID',$ns).InnerText;level=$level;provider=$s.SelectSingleNode('e:Provider',$ns).GetAttribute('Name')}
}
function Get-FixedQuery {
    "*[System[TimeCreated[@SystemTime >= '$from' and @SystemTime <= '$until']]]"
}
function Read-FixedChannel([string]$Channel,[int]$Index,$Result){
    $query=[Diagnostics.Eventing.Reader.EventLogQuery]::new($Channel,[Diagnostics.Eventing.Reader.PathType]::LogName,(Get-FixedQuery))
    $query.ReverseDirection=$false;$query.TolerateQueryErrors=$false
    $reader=[Diagnostics.Eventing.Reader.EventLogReader]::new($query)
    $count=0
    try {
        while($null -ne ($record=$reader.ReadEvent([TimeSpan]::FromSeconds(5)))){
            try {
                Need ($Result.events.Count -lt 1024) 'STOP_EVENT_LIMIT_PRESERVE_PARTIAL'
                $xml=$record.ToXml();$identity=Read-EventIdentity $xml $Channel;$raw=$utf8.GetBytes($xml)
                Need ($raw.Length -le 262144 -and $Result.totalBytes+$raw.Length -le 33554432) 'STOP_EVENT_BYTES_LIMIT_PRESERVE_PARTIAL'
                $name='c'+$Index+'-e'+$count.ToString('D4')+'.xml'
                Save $name $raw
                $Result.events.Add([ordered]@{file=$name;sha256=Hash $raw;bytes=$raw.Length;identity=$identity})
                $Result.totalBytes+=$raw.Length;$count++
            }finally{$record.Dispose()}
        }
        $Result.channels.Add([ordered]@{channel=$Channel;query=(Get-FixedQuery);complete=$true;count=$count})
    }finally{$reader.Dispose()}
}
function Verify-Result($Result){
    Need ($Result.protocol -ceq 'causetrail.fixed-wsl-network-event-readback.v1' -and $Result.packageSha256 -ceq $ExpectedPackageSha256 -and $Result.fromUtc -ceq $from -and $Result.untilUtc -ceq $until) 'STOP_RESULT_SCOPE'
    Need ($Result.captureComplete -and $null -eq $Result.firstError -and @($Result.channels).Count -eq 4) 'STOP_PARTIAL_OR_UNREADABLE_NOT_VERIFIED'
    $start=Json (Bytes (Join-Path $output 'ATTEMPT_STARTED.json'))
    Need ($start.packageSha256 -ceq $ExpectedPackageSha256 -and $start.nonce -ceq $Result.nonce -and $start.nonce -cmatch '^[a-f0-9]{32}$' -and $start.entrySha256 -ceq $pins.entry.sha256) 'STOP_ATTEMPT_BINDING'
    Assert-HighToken $start.token
    $names=@('ATTEMPT_STARTED.json','RESULT.json');$count=0;$total=0;$last=-1;$perChannel=@(0,0,0,0)
    foreach($event in $Result.events){
        Need ($event.file -cmatch '^c([0-3])-e([0-9]{4})\.xml$') 'STOP_EVENT_FILE_NAME'
        $index=[int]$Matches[1];$sequence=[int]$Matches[2]
        Need ($index -ge $last -and $sequence -eq $perChannel[$index]) 'STOP_EVENT_SEQUENCE'
        $last=$index;$perChannel[$index]++;$b=Bytes (Join-Path $output $event.file)
        Need ($b.Length -eq $event.bytes -and (Hash $b) -ceq $event.sha256) 'STOP_EVENT_RAW_BINDING'
        $identity=Read-EventIdentity ($utf8.GetString($b)) $channels[$index]
        foreach($field in @('channel','timeUtc','recordId','eventId','level','provider')){Need ($identity[$field] -ceq $event.identity.$field) 'STOP_EVENT_IDENTITY_BINDING'}
        $names+=@($event.file);$count++;$total+=$b.Length
    }
    for($i=0;$i -lt 4;$i++){Need ($Result.channels[$i].channel -ceq $channels[$i] -and $Result.channels[$i].complete -and $Result.channels[$i].query -ceq (Get-FixedQuery) -and $Result.channels[$i].count -eq $perChannel[$i]) 'STOP_CHANNEL_COMPLETENESS'}
    $actual=@(Get-ChildItem -LiteralPath $output -Force)
    Need ($actual.Count -eq $names.Count -and @($actual|Where-Object {$_.Name -cnotin $names}).Count -eq 0 -and $count -eq @($Result.events).Count -and $total -eq $Result.totalBytes) 'STOP_OUTPUT_FILE_SET'
    return $count
}
$held=New-Object Collections.Generic.List[IDisposable]
$started=$false;$failure=$null
try {
    Need ($PSVersionTable.PSVersion.Major -eq 5 -and $PSVersionTable.PSVersion.Minor -eq 1 -and [Environment]::Is64BitProcess) 'STOP_WINPS51_X64'
    $raw=Bytes (Join-Path $root 'PACKAGE_PINS.json');Need ((Hash $raw) -ceq $ExpectedPackageSha256) 'STOP_PACKAGE_SHA';$pins=Json $raw
    Need ((Hash $ApprovedEntryBytes) -ceq $pins.entry.sha256 -and $utf8.GetString($ApprovedEntryBytes) -ceq $executingText) 'STOP_APPROVED_ENTRY_BYTES'
    foreach($p in @($pins.predecessorResult,$pins.predecessorStderr,$pins.tokenReaderSource)){Need ((Hash (Bytes $p.path)) -ceq $p.sha256) 'STOP_FIXED_SOURCE_CHANGED'}
    if($Mode -ceq 'EXPORT'){
        Need ($ExternalApprovalReference -cmatch '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$') 'STOP_EXTERNAL_HIGH_READ_APPROVAL_REQUIRED'
        $tokenBytes=Bytes $pins.tokenReaderSource.path;Need ((Hash $tokenBytes) -ceq $pins.tokenReaderSource.sha256) 'STOP_TOKEN_READER_BYTES_CHANGED'
        $t=$null;$e=$null;$ast=[Management.Automation.Language.Parser]::ParseInput($utf8.GetString($tokenBytes),[ref]$t,[ref]$e)
        Need ($e.Count -eq 0) 'STOP_TOKEN_READER_PARSE'
        $f=@($ast.FindAll({param($n)$n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq 'Read-OperatorToken'},$true));Need ($f.Count -eq 1) 'STOP_TOKEN_READER_NOT_UNIQUE'
        . ([scriptblock]::Create($f[0].Extent.Text));$token=Read-OperatorToken;Assert-HighToken $token
        Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class CauseTrailEventReadOnlyPaths {
    [StructLayout(LayoutKind.Sequential)] struct Info { public uint attributes; public System.Runtime.InteropServices.ComTypes.FILETIME creation,access,write; public uint volume,highSize,lowSize,links,highId,lowId; }
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern SafeFileHandle CreateFile(string path,uint access,uint share,IntPtr security,uint mode,uint flags,IntPtr template);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetFileInformationByHandle(SafeFileHandle file,out Info info);
    public static SafeFileHandle Hold(string path) {
        var h=CreateFile(path,0x80,1,IntPtr.Zero,3,0x02200000,IntPtr.Zero);
        if(h.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
        try { Info i; if(!GetFileInformationByHandle(h,out i)) throw new Win32Exception(Marshal.GetLastWin32Error());
            if((i.attributes & 0x10)==0 || (i.attributes & 0x400)!=0) throw new InvalidOperationException("STOP_OUTPUT_PARENT_REPARSE");
            return h;
        } catch { h.Dispose(); throw; }
    }
}
'@
        $null=Plain $root;$chain=New-Object Collections.Generic.List[string];$cursor=$root
        while($cursor){$chain.Insert(0,$cursor);$parent=[IO.Path]::GetDirectoryName($cursor);if($parent -ceq $cursor){break};$cursor=$parent}
        foreach($path in $chain){$held.Add([CauseTrailEventReadOnlyPaths]::Hold($path))}
        Need (-not (Test-Path -LiteralPath $output)) 'STOP_READ_INSTANCE_EXISTS_PRESERVE_NO_RETRY'
        $null=[IO.Directory]::CreateDirectory($output);$null=Plain $output;$held.Add([CauseTrailEventReadOnlyPaths]::Hold($output))
        Save-Json 'ATTEMPT_STARTED.json' @{instance='wsl-nat-events-read-once-01';packageSha256=$ExpectedPackageSha256;entrySha256=$pins.entry.sha256;nonce=[Guid]::NewGuid().ToString('N');externalApprovalReference=$ExternalApprovalReference;token=$token;fromUtc=$from;untilUtc=$until;collectedUtc=[DateTimeOffset]::UtcNow.ToString('o')}
        $started=$true;$attempt=Json (Bytes (Join-Path $output 'ATTEMPT_STARTED.json'))
        $result=[ordered]@{protocol='causetrail.fixed-wsl-network-event-readback.v1';packageSha256=$ExpectedPackageSha256;nonce=$attempt.nonce;fromUtc=$from;untilUtc=$until;captureComplete=$false;firstError=$null;exceptionChain=@();channels=(New-Object Collections.Generic.List[object]);events=(New-Object Collections.Generic.List[object]);totalBytes=0;conclusion='NOT_VERIFIED_NO_ROOT_CAUSE_INFERENCE'}
        try {for($i=0;$i -lt 4;$i++){Read-FixedChannel $channels[$i] $i $result};$result.captureComplete=$true}
        catch {$result.firstError='STOP_EVENT_READ_FAILED_PRESERVE_NO_RETRY';$x=$_.Exception;while($x){$result.exceptionChain+=@(@{type=$x.GetType().FullName;hresult=$x.HResult;message=$x.Message});$x=$x.InnerException}}
        finally {Save-Json 'RESULT.json' $result}
    }
    $r=Json (Bytes (Join-Path $output 'RESULT.json'));$count=Verify-Result $r
    if($count -eq 0){Write-Output 'NOT_VERIFIED_NO_EVENTS_IN_FIXED_WINDOW';exit 0}
    Write-Output ('EVENT_EXPORT_BYTES_VERIFIED_ROOT_CAUSE_REQUIRES_REVIEW count='+$count);exit 0
}catch{[Console]::Error.WriteLine('STOP_READ_ONLY_EVENT_CAPTURE_PRESERVE_NO_RETRY: '+$_.Exception.Message);exit 1}
finally{for($i=$held.Count-1;$i -ge 0;$i--){$held[$i].Dispose()}}
