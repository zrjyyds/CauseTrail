# Tests extracted pure functions only. Never dot-source or invoke a formal card.
param([string]$Package)
$ErrorActionPreference='Stop';Set-StrictMode -Version Latest
$base='D:\MiniCode\minicode-reproduction\outputs\formal-live-8875185879414f389d8fee76413f9742\eight-hour-execution-package-01'
if(-not $Package){$Package=$base}
$tokens=$null;$errors=$null
$ast=[Management.Automation.Language.Parser]::ParseFile((Join-Path $Package 'SID_ACTION_CARD.ps1'),[ref]$tokens,[ref]$errors)
if($errors.Count){throw 'ENTRY_PARSE_FAILED'}
$wanted=@('Require','Hash','Read-Json','Result-Path','Read-Proof')
foreach($name in $wanted){$node=@($ast.FindAll({param($n)$n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $name},$true));if($node.Count -ne 1){throw ('FUNCTION_NOT_UNIQUE:'+ $name)};. ([scriptblock]::Create($node[0].Extent.Text))}
. (Join-Path $PSScriptRoot '..\scripts\causetrail-e2e\Generation-Baseline.template.ps1')
$RunId='TEST_ONLY_NO_AUTHORIZATION'
$RunRoot=Join-Path $env:TEMP ('causetrail-baseline-guard-test-only-'+[Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $RunRoot|Out-Null
$checks=0
try{$null=Assert-GenerationBaseline;throw 'MISSING_BASELINE_PASSED'}catch{if($_.Exception.Message -cne 'BASELINE_RESULT_REQUIRED_BEFORE_GENERATE'){throw};$checks++}
if($FailurePhase -cne 'BASELINE_RESULT_PREREQUISITE' -or $RequiredAsset -cne (Result-Path 'baseline')){throw 'FIRST_ERROR_TARGET_LOST'};$checks++
$evidence=Join-Path $RunRoot 'policy-window8h-baseline-01';New-Item -ItemType Directory -Path $evidence|Out-Null
# Test-only fixture; not written to any formal RunRoot.
$fixture=[ordered]@{status='LIVE_POLICY_BASELINE_READONLY_OK';operation='Baseline';policyEnabled=$false;protectedWriteAttempts=0;policySha256='601b144480916f916b4869dd4e3250bc03d03ad99f01b87f8c1168fdc348f249';boundRunId='d404958eef9b45168d6f7a169980058f';jointAuthorizationSha256='5f190886885a2caf0b78f0a0143f4686000af2fadcf2fb4b68b3f34702b39792';handleCleanupSucceeded=$true;preparedForRunId=$RunId}
[IO.File]::WriteAllText((Result-Path 'baseline'),($fixture|ConvertTo-Json),[Text.UTF8Encoding]::new($false))
$proof=Assert-GenerationBaseline;if($proof.sha256 -cne (Hash (Result-Path 'baseline'))){throw 'PROOF_HASH_LOST'};$checks++
$fixture.preparedForRunId='OTHER_RUN';[IO.File]::WriteAllText((Result-Path 'baseline'),($fixture|ConvertTo-Json),[Text.UTF8Encoding]::new($false))
try{$null=Assert-GenerationBaseline;throw 'WRONG_RUN_PASSED'}catch{if($_.Exception.Message -cne 'PREDECESSOR_NOT_COMPLETE'){throw};$checks++}
$fixture.preparedForRunId=$RunId;$fixture.policyEnabled=$true;[IO.File]::WriteAllText((Result-Path 'baseline'),($fixture|ConvertTo-Json),[Text.UTF8Encoding]::new($false))
try{$null=Assert-GenerationBaseline;throw 'WRONG_POLICY_PASSED'}catch{if($_.Exception.Message -cne 'BASELINE_RESULT_NOT_ACCEPTABLE'){throw};$checks++}
if($Package -ne $base){
 foreach($file in @(Get-ChildItem -LiteralPath $Package -Recurse -File -Filter '*.ps1')){$t=$null;$e=$null;[void][Management.Automation.Language.Parser]::ParseFile($file.FullName,[ref]$t,[ref]$e);if($e.Count){throw ('CARD_PARSE_FAILED:'+ $file.Name)}}
 $content=[IO.File]::ReadAllText((Join-Path $Package 'SID_ACTION_CARD.ps1'))
 if($content.IndexOf('$proof=Assert-GenerationBaseline') -ge $content.IndexOf("Invoke-Card 'SID1038_GENERATE_8H.ps1'")){throw 'GUARD_AFTER_GENERATOR'}
 if(-not $content.Contains("status='STOP_PRESERVE_NO_RETRY'")){throw 'NO_RETRY_REMOVED'}
 $checks++
}
[ordered]@{status='PASS_OFFLINE';checks=$checks;scope='Extracted read-only functions and WinPS51 parse only';fixtureRoot=$RunRoot}|ConvertTo-Json -Compress