#requires -Version 5.1
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
$entry=Join-Path $PSScriptRoot '..\scripts\causetrail-e2e\Read-WslNatEvents.ps1'
$t=$null;$e=$null;$ast=[Management.Automation.Language.Parser]::ParseFile($entry,[ref]$t,[ref]$e)
if($e.Count){throw ($e|Out-String)}
foreach($name in @('Need','Hash','Plain','Bytes','Json','Save','Save-Json','Assert-HighToken','Read-EventIdentity','Get-FixedQuery','Verify-Result')){
    $f=@($ast.FindAll({param($n)$n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $name},$true));if($f.Count -ne 1){throw 'FUNCTION_NOT_UNIQUE'};. ([scriptblock]::Create($f[0].Extent.Text))
}
$utf8=New-Object Text.UTF8Encoding($false,$true)
$from='2026-11-13T03:01:35.0000000Z';$until='2026-11-13T03:02:10.0000000Z'
$channels=@('Microsoft-Windows-Host-Network-Service-Admin','Microsoft-Windows-Host-Network-Service-Operational','Microsoft-Windows-Hyper-V-Compute-Admin','Microsoft-Windows-Hyper-V-Compute-Operational')
$ExpectedPackageSha256='3'*64;$pins=@{entry=@{sha256='4'*64}}
function HighToken {@{Sid='S-1-5-21-4275230604-61085315-700931950-1001';IntegritySid='S-1-16-12288';Elevated=$true;AdministratorEnabled=$true}}
function Refused([scriptblock]$Action,[string]$Code){$caught=$null;try{& $Action}catch{$caught=$_};Need ($null -ne $caught -and $caught.Exception.Message -ceq $Code) ('EXPECTED_'+$Code)}
function Xml([string]$Channel,[string]$Stamp){'<Event xmlns="http://schemas.microsoft.com/win/2004/08/events/event"><System><Provider Name="OFFLINE_FIXTURE"/><EventID>1</EventID><Level>2</Level><TimeCreated SystemTime="'+$Stamp+'"/><EventRecordID>23</EventRecordID><Channel>'+$Channel+'</Channel></System><EventData><Data Name="ErrorCode">0x80070005</Data></EventData></Event>'}
$cases=New-Object Collections.Generic.List[string]
Assert-HighToken (HighToken);$cases.Add('exact-SID1001-high-enabled-elevated-token-required')
foreach($field in @('Sid','IntegritySid','Elevated','AdministratorEnabled')){$token=HighToken;$token[$field]=switch($field){'Sid'{'S-1-5-18'}'IntegritySid'{'S-1-16-8192'}default{$false}};Refused {Assert-HighToken $token} 'STOP_SID1001_HIGH_REQUIRED';$cases.Add('wrong-'+$field+'-rejected')}
$xml=Xml $channels[0] '2026-11-13T03:01:43.1234567Z';$id=Read-EventIdentity $xml $channels[0];Need ($id.recordId -eq 23 -and $id.level -eq 2) 'XML_IDENTITY_FAILED';$cases.Add('exact-event-XML-parsed-without-claiming-root-cause')
foreach($stamp in @($from,$until)){$null=Read-EventIdentity (Xml $channels[0] $stamp) $channels[0]};$cases.Add('both-fixed-time-boundaries-included')
Refused {Read-EventIdentity (Xml $channels[0] '2026-11-13T03:01:34.9999999Z') $channels[0]} 'STOP_EVENT_OUTSIDE_FIXED_SCOPE';$cases.Add('outside-time-refused')
Refused {Read-EventIdentity $xml $channels[1]} 'STOP_EVENT_OUTSIDE_FIXED_SCOPE';$cases.Add('wrong-channel-refused')
$caught=$null;try{$null=Read-EventIdentity ('<!DOCTYPE Event [<!ENTITY bad SYSTEM "file:///never-read">]>'+$xml) $channels[0]}catch{$caught=$_};Need ($null -ne $caught) 'DTD_NOT_REJECTED';$cases.Add('DTD-and-external-entity-expansion-prohibited')
Need ((Get-FixedQuery) -ceq "*[System[TimeCreated[@SystemTime >= '$from' and @SystemTime <= '$until']]]") 'FIXED_XPATH_CHANGED';$cases.Add('exact-35second-query-without-channel-or-time-parameters')
$base=Join-Path ([IO.Path]::GetTempPath()) ('causetrail-event-fixture-'+[Guid]::NewGuid().ToString('N'));$null=[IO.Directory]::CreateDirectory($base)
$native=@($ast.FindAll({param($n)$n -is [Management.Automation.Language.StringConstantExpressionAst] -and $n.Value.Contains('public static class CauseTrailEventReadOnlyPaths')},$true));Need ($native.Count -eq 1) 'NATIVE_PATH_HELPER_NOT_UNIQUE'
Add-Type -TypeDefinition $native[0].Value
$lease=[CauseTrailEventReadOnlyPaths]::Hold($base);try{Need (-not $lease.IsInvalid) 'NATIVE_DIRECTORY_LEASE_FAILED'}finally{$lease.Dispose()}
$cases.Add('native-output-parent-guard-compiles-and-holds-only-local-fixture')
function Fixture([bool]$Empty=$false){
    $script:output=Join-Path $base ([Guid]::NewGuid().ToString('N'));$null=[IO.Directory]::CreateDirectory($output)
    Save-Json 'ATTEMPT_STARTED.json' @{packageSha256=$ExpectedPackageSha256;nonce='1'*32;entrySha256=$pins.entry.sha256;token=(HighToken)}
    $events=@();$byteCount=0
    if(-not $Empty){$b=$utf8.GetBytes($xml);Save 'c0-e0000.xml' $b;$events=@(@{file='c0-e0000.xml';sha256=(Hash $b);bytes=$b.Length;identity=(Read-EventIdentity $xml $channels[0])});$byteCount=$b.Length}
    $r=@{protocol='causetrail.fixed-wsl-network-event-readback.v1';packageSha256=$ExpectedPackageSha256;nonce='1'*32;fromUtc=$from;untilUtc=$until;captureComplete=$true;firstError=$null;events=$events;totalBytes=$byteCount;channels=@()}
    for($i=0;$i -lt 4;$i++){$r.channels+=@(@{channel=$channels[$i];query=(Get-FixedQuery);complete=$true;count=$(if($i -eq 0){$events.Count}else{0})})}
    Save-Json 'RESULT.json' $r
    return (Json (Bytes (Join-Path $output 'RESULT.json')))
}
$r=Fixture;Need ((Verify-Result $r) -eq 1) 'POSITIVE_VERIFICATION_FAILED';$cases.Add('independent-XML-hash-identity-channel-counts-and-file-set-verify')
$r=Fixture $true;Need ((Verify-Result $r) -eq 0) 'ZERO_EVENT_FAILED';$cases.Add('empty-readable-channels-remain-zero-events-not-network-pass')
$r=Fixture;$r.captureComplete=$false;Refused {Verify-Result $r} 'STOP_PARTIAL_OR_UNREADABLE_NOT_VERIFIED';$cases.Add('partial-or-unreadable-export-refused')
$r=Fixture;$r.events[0].sha256='0'*64;Refused {Verify-Result $r} 'STOP_EVENT_RAW_BINDING';$cases.Add('changed-XML-bytes-or-digest-refused')
$r=Fixture;$r.events[0].identity.eventId=99;Refused {Verify-Result $r} 'STOP_EVENT_IDENTITY_BINDING';$cases.Add('summary-cannot-relabel-original-event')
$r=Fixture;$r.channels[0].count=0;Refused {Verify-Result $r} 'STOP_CHANNEL_COMPLETENESS';$cases.Add('channel-count-mismatch-refused')
$r=Fixture;Save 'extra.xml' ($utf8.GetBytes('extra'));Refused {Verify-Result $r} 'STOP_OUTPUT_FILE_SET';$cases.Add('unindexed-or-partial-files-refused')
$r=Fixture;$caught=$null;try{Save 'RESULT.json' ($utf8.GetBytes('{}'))}catch{$caught=$_};Need ($null -ne $caught) 'CREATENEW_NOT_ENFORCED';$cases.Add('CreateNew-refuses-existing-result')
[ordered]@{state='PASS_OFFLINE';pass=$cases.Count;cases=$cases;protectedEventQueries=0;highEntryExecutions=0;wslCalls=0;dockerCalls=0;systemChanges=0;historicalTestsRerun=0;fixtureRoot=$base}|ConvertTo-Json -Depth 4
