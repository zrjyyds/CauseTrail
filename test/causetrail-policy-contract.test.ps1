#requires -Version 5.1
param([Parameter(Mandatory=$true)][string]$Fixture)
$ErrorActionPreference='Stop';Set-StrictMode -Version Latest
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
Import-Module Microsoft.PowerShell.Utility -ErrorAction Stop
Import-Module Microsoft.PowerShell.Management -ErrorAction Stop
$f=Get-Content -LiteralPath $Fixture -Raw -Encoding UTF8|ConvertFrom-Json
$P=[IO.Path]::GetFullPath($f.package);$f.root=[IO.Path]::GetFullPath($f.root);$cfg=Get-Content (Join-Path $P 'CONFIGURATION_REVIEW.json') -Raw -Encoding UTF8|ConvertFrom-Json
$checks=New-Object 'Collections.Generic.List[string]'
function Pass([bool]$value,[string]$name){if(-not $value){throw ('TEST_FAILED:'+ $name)};$checks.Add($name)}
function Reject([scriptblock]$body,[string]$reason,[string]$name){$caught=$null;try{& $body|Out-Null}catch{$caught=$_.Exception.Message+':'+$_.FullyQualifiedErrorId};Pass ($null -ne $caught -and $caught.Contains($reason)) $name}
$tt=$null;$ee=$null;$ast=[Management.Automation.Language.Parser]::ParseFile((Join-Path $P 'Invoke-EightHourPolicy.ps1'),[ref]$tt,[ref]$ee)
Pass ($ee.Count -eq 0) 'WinPS51-generated-engine-parses'
$functions=@('Require','Test-JsonValueEqual','Hash-Bytes','Assert-Hash','Json-Bytes','Decode-Json','Assert-ApprovedReview','Assert-DynamicInstanceValues','Assert-TokenWindow','Get-CandidateBuildHash','Read-NewInstance')
foreach($name in $functions){$def=$ast.Find({param($n)$n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $name},$true);if($null -eq $def){throw ('FUNCTION_MISSING:'+ $name)};$code=$def.Extent.Text;if($name -ceq 'Assert-ApprovedReview'){$reviewCode=$code};if($name -ceq 'Read-NewInstance'){$code=$code.Insert($code.IndexOf('{')+1,('$PSScriptRoot='''+$P.Replace("'","''")+"'`n"))};. ([scriptblock]::Create($code))}
# Execute only literal scalar assignments, as frozen in the generated engine.
foreach($name in @('RunId','TaskId','Target','ConfigurationHash','BuildHash','SourceDigest','ApproverSid','OldJointHash','ModuleHash','EntryHash')){
 $a=$ast.Find({param($n)$n -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -ceq ('$'+$name)},$true)
 Pass ($a.Right.Extent.Text -cmatch "^'[a-zA-Z0-9_:\\ ./-]+'$") ('literal-'+$name)
 . ([scriptblock]::Create($a.Extent.Text))
}
$rootAssignment=$ast.Find({param($n)$n -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -ceq '$RunRoot'},$true)
Pass ($rootAssignment.Right.Extent.Text -cmatch '^\[IO.Path\]::GetFullPath\(''[A-Za-z0-9:/-]+''\)$') 'literal-engine-run-root-expression'
. ([scriptblock]::Create($rootAssignment.Extent.Text))
Pass ($RunRoot -ceq [IO.Path]::GetFullPath($cfg.runRoot)) 'engine-root-matches-configuration'
foreach($name in @('Inputs','CandidateRoot')){$a=$ast.Find({param($n)$n -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -ceq ('$'+$name)},$true);Pass ($a.Right.Extent.Text -cmatch '^Join-Path \$RunRoot ''[a-z0-9-]+''$') ('ordinary-path-expression-'+$name);. ([scriptblock]::Create($a.Extent.Text))}
$Utf8=[Text.UTF8Encoding]::new($false,$true)
$helper=[Management.Automation.Language.Parser]::ParseFile((Join-Path $P 'EightHour-ApprovedConfiguration.ps1'),[ref]$tt,[ref]$ee)
Pass ($ee.Count -eq 0) 'WinPS51-helper-parses'
foreach($name in @('Test-EightHourValue','Assert-EightHourTokenValue','Assert-EightHourToken')){$def=$helper.Find({param($n)$n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $name},$true);. ([scriptblock]::Create($def.Extent.Text))}
function Get-EightHourApproval{[pscustomobject]@{configuration=$cfg}}
# Ordinary I/O adapters: whitelist package or map canonical Run paths into Temp.
function Ordinary-Path([string]$Path){$full=[IO.Path]::GetFullPath($Path);if(-not $full.StartsWith($P+'\',[StringComparison]::OrdinalIgnoreCase) -and $full.StartsWith($RunRoot+'\',[StringComparison]::OrdinalIgnoreCase)){$full=Join-Path $f.root $full.Substring($RunRoot.Length+1)};Require ($full.StartsWith($f.root+'\',[StringComparison]::OrdinalIgnoreCase) -or $full.StartsWith($P+'\',[StringComparison]::OrdinalIgnoreCase)) ('OFFLINE_READ_OUTSIDE_FIXTURE:'+ $full+';package='+$P+';fixture='+$f.root);$item=Get-Item -LiteralPath $full -Force;Require (-not ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) 'REPARSE_REJECTED';return $full}
function Locked-Bytes([string]$Path,[string]$Hash=''){$bytes=[IO.File]::ReadAllBytes((Ordinary-Path $Path));if($Hash){Assert-Hash $bytes $Hash $Path};return ,$bytes}
function Assert-LockedAsset([string]$Path,[long]$Length,[string]$ExpectedHash){$file=Ordinary-Path $Path;Require ((Get-Item -LiteralPath $file).Length -eq $Length) 'ASSET_LENGTH_CHANGED';Require ((Get-FileHash -LiteralPath $file).Hash.ToLowerInvariant() -ceq $ExpectedHash) 'ASSET_HASH_CHANGED'}
$review=[pscustomobject]@{decision='APPROVED_FOR_CANDIDATE_CONFIGURATION_ONLY';reviewerSid=$ApproverSid;recordIsNotGrantOrSignature=$true;runId=$RunId;taskId=$TaskId;configurationSha256=$ConfigurationHash;sourceDigest=$SourceDigest;buildContractSha256=$BuildHash;tokenValidityHours=8;testOnly='NOT_FORMAL_APPROVAL'}
Assert-ApprovedReview $review $cfg;Pass $true 'actual-generated-Assert-ApprovedReview-accepts-snapshot'
$expected=[regex]::Match($reviewCode,'\$Config.sourceSnapshot.files -eq (\d+)').Groups[1].Value
Pass ([int]$expected -eq $f.sourceFiles) 'engine-count-derived-from-independent-snapshot'
foreach($count in @(689,694)){if($count -ne $f.sourceFiles){$bad=$cfg|ConvertTo-Json -Depth 32|ConvertFrom-Json;$bad.sourceSnapshot.files=$count;Reject {Assert-ApprovedReview $review $bad} 'PREPARED_CONFIGURATION_MISMATCH' ('actual-engine-rejects-stale-count-'+$count)}}
foreach($name in @('runId','taskId','buildContractSha256')){$bad=$cfg|ConvertTo-Json -Depth 32|ConvertFrom-Json;$bad.$name='wrong';Reject {Assert-ApprovedReview $review $bad} 'PREPARED_CONFIGURATION_MISMATCH' ('config-'+$name+'-tamper')}
$bad=$cfg|ConvertTo-Json -Depth 32|ConvertFrom-Json;$bad.sourceSnapshot.digest='0'*64;Reject {Assert-ApprovedReview $review $bad} 'PREPARED_CONFIGURATION_MISMATCH' 'config-source-digest-tamper'
foreach($name in @('runId','taskId','buildContractSha256','sourceDigest','configurationSha256','tokenValidityHours')){$bad=$review|ConvertTo-Json -Depth 32|ConvertFrom-Json;$bad.$name='0';Reject {Assert-ApprovedReview $bad $cfg} 'APPROVED_CONFIGURATION_BINDING_MISMATCH' ('approval-'+$name+'-tamper')}
# Exercise the identical generated comparison, altering only its literal in test memory.
foreach($expectedCount in @(689,694)){
 $historical=$reviewCode.Replace(('files -eq '+$expected),('files -eq '+$expectedCount));. ([scriptblock]::Create($historical))
 $testConfig=$cfg|ConvertTo-Json -Depth 32|ConvertFrom-Json;$testConfig.sourceSnapshot.files=$expectedCount;Assert-ApprovedReview $review $testConfig;Pass $true ('comparison-'+$expectedCount+'-matching-pass')
 $testConfig.sourceSnapshot.files=if($expectedCount -eq 689){694}else{689};Reject {Assert-ApprovedReview $review $testConfig} 'PREPARED_CONFIGURATION_MISMATCH' ('comparison-'+$expectedCount+'-mismatch-rejected')
}
. ([scriptblock]::Create($reviewCode))
$ReviewPath=Join-Path $f.root 'TEST_ONLY_REVIEW.json';[IO.File]::WriteAllText($ReviewPath,($review|ConvertTo-Json -Depth 32),$Utf8)
Copy-Item -LiteralPath $ReviewPath -Destination (Join-Path $f.root 'live-window-inputs-8h-01/CONFIGURATION_REVIEW_RECORD.json')
$ReviewHash=(Get-FileHash $ReviewPath).Hash.ToLowerInvariant()
$TrustedModule=Import-Module (Join-Path $f.source 'scripts/CauseTrail.Maintenance.psm1') -PassThru
try{
 $v=Read-NewInstance $f.jointHash $true;Pass ($v.jointSha256 -ceq $f.jointHash) 'actual-Read-NewInstance-real-renderer-and-formal-token-validation'
 Reject {Read-NewInstance ('0'*64) $true} 'HASH_MISMATCH' 'joint-byte-binding-rejects-tamper'
 $savedInputs=$Inputs;$Inputs=Join-Path $RunRoot 'live-window-inputs-02';Reject {Read-NewInstance $f.jointHash $true} 'PathNotFound' 'old-input-directory-rejected';$Inputs=$savedInputs
 # Corrupt ordinary fixtures one at a time; original bytes always restored.
 foreach($case in @(
  @('live-window-inputs-8h-01/CONFIGURATION_REVIEW_RECORD.json','runId','wrong','GENERATOR_REVIEW_RECORD_MISMATCH'),
  @('live-window-inputs-8h-01/RESULT.json','grantId','wrong','GENERATION_EVIDENCE_MISMATCH'),
  @('candidate-live-window-8h-01/authorization-request-final/SCOPE.json','inputCount',689,'CANDIDATE_SCOPE_MISMATCH')
 )){
  $path=Join-Path $f.root $case[0];$original=[IO.File]::ReadAllBytes($path)
  try{$changed=Get-Content -LiteralPath $path -Raw|ConvertFrom-Json;$changed.($case[1])=$case[2];[IO.File]::WriteAllText($path,($changed|ConvertTo-Json -Depth 64),$Utf8);Reject {Read-NewInstance $f.jointHash $true} $case[3] ('actual-reader-rejects-'+$case[1])}finally{[IO.File]::WriteAllBytes($path,$original)}
 }
 $scope=Get-Content (Join-Path $f.root 'candidate-live-window-8h-01/authorization-request-final/SCOPE.json') -Raw|ConvertFrom-Json
 $build=Get-Content (Join-Path $f.root 'candidate-live-window-8h-01/authorization-request-final/code/build-contract.json') -Raw|ConvertFrom-Json
 Pass (@($build.inputs).Count -eq $f.buildInputs -and $scope.inputCount -eq $f.buildInputs -and @($build.files).Count -eq 13 -and @($scope.initialFiles).Count -eq 6) 'reviewed-build-inputs-and-fixed-layout-counts-match-real-renderer'
}finally{Remove-Module $TrustedModule.Name}
$result=[ordered]@{status='PASS_OFFLINE';checks=$checks.ToArray();engineSha256=(Get-FileHash (Join-Path $P 'Invoke-EightHourPolicy.ps1')).Hash.ToLowerInvariant();notVerified=@('Protected Policy and native locks/ACL','Windows formal execution','Independent Validator','LIVE model calls');formalAuthorizationCreated=$false}
[IO.File]::WriteAllText((Join-Path $f.root 'RESULT.json'),($result|ConvertTo-Json -Depth 16),$Utf8)
