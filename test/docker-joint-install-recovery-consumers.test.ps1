Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$root='D:\MiniCode\minicode-reproduction\outputs\causetrail-install-recovery-binding-20261112\candidate'
$script:InstallGrantUtf8=[Text.UTF8Encoding]::new($false,$true)
$cases=[Collections.Generic.List[object]]::new()
function Need([bool]$Ok,[string]$Code){if(-not $Ok){throw $Code}}
function Check([string]$Name,[scriptblock]$Body){try{& $Body;$cases.Add(@{name=$Name;status='PASS_OFFLINE'})}catch{$cases.Add(@{name=$Name;status='FAIL_OFFLINE';error=$_.Exception.ToString()})}}
function Import-Actual([string]$File){
    $t=$null;$e=$null;$a=[Management.Automation.Language.Parser]::ParseFile($File,[ref]$t,[ref]$e)
    Need ($e.Count -eq 0) 'ACTUAL_SOURCE_SYNTAX'
    foreach($f in @($a.EndBlock.Statements|Where-Object {$_ -is [Management.Automation.Language.FunctionDefinitionAst]})){. ([scriptblock]::Create($f.Extent.Text))}
}
foreach($file in @('BOOTSTRAP_ENTRY_REPLACEMENT_SIGNER.ps1','BOOTSTRAP_CONSUMER_ACTIVATION_SIGNER.ps1','Invoke-DockerJointInstallGrantSigning.ps1')){
    . Import-Actual (Join-Path $root ('tools\'+$file))
    Check ($file+'-actual-ordinary-input-pin-gate') {
        $locks=[Collections.Generic.List[IDisposable]]::new()
        try{$inputs=Read-FixedSigningInputs $locks;Need ($inputs.plan.deploymentId -ceq 'c9800698-09dc-42eb-9463-21867b823b79') 'WRONG_DEPLOYMENT'}finally{foreach($h in $locks){$h.Dispose()}}
    }
}
$temp=Join-Path ([IO.Path]::GetTempPath()) ('causetrail-recovery-consumption-'+[Guid]::NewGuid().ToString('N'))
$null=[IO.Directory]::CreateDirectory($temp)
Check 'actual-install-signer-occupied-publication-target-refused' {
    $file=Join-Path $temp '82d59e2255f8792553f698ddb98be1abefe08228f302b7e965f76c56e5ced04b.json'
    [IO.File]::WriteAllText($file,'OFFLINE_OCCUPIED_GRANT_NOT_AUTHORITY')
    $caught=$false;try{Assert-InstallGrantAbsent $file}catch{Need ($_.Exception.Message -ceq 'INSTALL_GRANT_ALREADY_PRESENT_STOP_NO_RETRY') 'WRONG_PUBLICATION_REJECTION';$caught=$true}
    Need $caught 'OCCUPIED_GRANT_NOT_REFUSED';Need ([IO.File]::ReadAllText($file) -ceq 'OFFLINE_OCCUPIED_GRANT_NOT_AUTHORITY') 'GRANT_MODIFIED'
}
. Import-Actual (Join-Path $root 'consumers\Invoke-CauseTrailBootstrapEntryReplacement.ps1')
Check 'actual-consumer-consumed-replacement-claim-refused-and-preserved' {
    $name=Split-Path -Leaf (Get-ReplacementContract).claimPath;$file=Join-Path $temp $name
    [IO.File]::WriteAllText($file,'{"state":"CONSUMED_NO_RETRY"}')
    $caught=$false;try{Assert-ReplacementAbsent $file}catch{Need ($_.Exception.Message -ceq 'REPLACEMENT_EXISTING_STATE_STOP') 'WRONG_CLAIM_REJECTION';$caught=$true}
    Need $caught 'CONSUMED_CLAIM_NOT_REFUSED';Need ([IO.File]::ReadAllText($file) -ceq '{"state":"CONSUMED_NO_RETRY"}') 'CLAIM_MODIFIED'
}
[pscustomobject]@{cases=$cases;scope='OFFLINE_INPUT_FUNCTIONS_AND_TEMP_OBJECTS_ONLY';productionOperations=0}|ConvertTo-Json -Depth 8
if(@($cases|Where-Object {$_.status -ceq 'FAIL_OFFLINE'}).Count){exit 1};exit 0
