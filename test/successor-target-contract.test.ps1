[CmdletBinding()]
param([string]$CandidateRoot, [string]$BeforeRoot, [switch]$SyntaxOnly)
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
$sourceRoot=Split-Path -Parent $PSScriptRoot
$identity=[Security.Principal.WindowsIdentity]::GetCurrent()
if($identity.User.Value -notmatch '-1038$' -or ([Security.Principal.WindowsPrincipal]::new($identity)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)){throw 'STANDARD_SID1038_REQUIRED'}
if($PSVersionTable.PSVersion.Major -ne 5 -or -not [Environment]::Is64BitProcess){throw 'WINPS51_X64_REQUIRED'}
$checks=[Collections.Generic.List[object]]::new()
function Check([bool]$ok,[string]$name){if(-not $ok){throw ('TEST_FAILED:'+ $name)};$checks.Add([ordered]@{name=$name;status='PASS_OFFLINE'});'PASS_OFFLINE='+$name}
function Parse([string]$text){$tokens=$null;$errors=$null;$ast=[Management.Automation.Language.Parser]::ParseInput($text,[ref]$tokens,[ref]$errors);if($errors.Count){throw $errors[0]};$ast}
function Function-Text($ast,[string]$name){$nodes=@($ast.FindAll({param($n)$n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $name},$true));if($nodes.Count -ne 1){throw ('FUNCTION_COUNT:'+ $name)};$nodes[0].Extent.Text}
function Reject([scriptblock]$body,[string]$reason,[string]$name){$message=$null;try{& $body|Out-Null}catch{$message=$_.Exception.Message};if(-not $message -or -not $message.Contains($reason)){throw ('UNEXPECTED_REJECTION:'+ $name+':'+ $message)};Check $true $name}
foreach($file in @('scripts/prepare-causetrail-launcher-runtime-candidate.ps1','scripts/prepare-causetrail-jit-authorization-artifact.ps1','scripts/CauseTrail.Maintenance.psm1','test/successor-target-contract.test.ps1')){[void](Parse ([IO.File]::ReadAllText((Join-Path $sourceRoot $file))))}
Check $true 'WinPS51-source-syntax'
if($SyntaxOnly){exit 0}
if(-not $CandidateRoot -or -not $BeforeRoot){throw 'CANDIDATE_AND_BEFORE_REQUIRED'}
$temp=Join-Path ([IO.Path]::GetTempPath()) ('ct-r2-contract-'+[Guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($temp)|Out-Null
$exitCode=0;$failure=$null
try {
    $modulePath=Join-Path $sourceRoot 'scripts/CauseTrail.Maintenance.psm1'
    $moduleText=[IO.File]::ReadAllText($modulePath)
    $ast=Parse $moduleText
    $before=Parse ([IO.File]::ReadAllText((Join-Path $BeforeRoot 'CauseTrail.Maintenance.psm1.before')))
    foreach($fn in @($before.FindAll({param($n)$n -is [Management.Automation.Language.FunctionDefinitionAst]},$true))){
        if($fn.Name -notin @('Get-MaintenanceContext','Get-MaintenanceProductionPolicy')){if($fn.Extent.Text -cne (Function-Text $ast $fn.Name)){throw ('UNRELATED_MODULE_FUNCTION_CHANGED:'+ $fn.Name)}}
    }
    Check $true 'Dispatch-signature-payload-claim-native-functions-byte-unchanged'
    $module=Import-Module $modulePath -PassThru -ErrorAction Stop
    $binding=Get-Content -LiteralPath (Join-Path $CandidateRoot 'maintenance-package/package-binding.json') -Raw|ConvertFrom-Json
    $policy=[pscustomobject]@{target=$binding.versionRoot;taskId=$binding.taskId;runId=$binding.runId;runRoot=(Split-Path -Parent $CandidateRoot)}
    $scope=Get-Content -LiteralPath (Join-Path $CandidateRoot 'authorization-request-final/SCOPE.json') -Raw|ConvertFrom-Json
    $originalPolicy=$policy|ConvertTo-Json -Compress
    $productionLine=@($moduleText -split '\r?\n'|Where-Object{$_ -match "'MAINTENANCE_PRODUCTION_SCOPE_REJECTED'$"})
    Check ($productionLine.Count -eq 1) 'production-target-gate-unique'
    $production=[scriptblock]::Create($productionLine[0])
    & $module {param($body,$policy)& $body} $production $policy
    Check $true 'exact-r2-production-target-accepted'
    foreach($bad in @($policy.target.Substring(0,$policy.target.Length-3),($policy.target+'0'),($policy.target+'/../other'))){
        $copy=$originalPolicy|ConvertFrom-Json;$copy.target=$bad
        Reject {& $module {param($body,$policy)& $body} $production $copy} 'MAINTENANCE_PRODUCTION_SCOPE_REJECTED' ('wrong-production-target-rejected:'+ $bad)
    }
    $copy=$originalPolicy|ConvertFrom-Json;$copy.runId='wrong-run'
    Reject {& $module {param($body,$policy)& $body} $production $copy} 'MAINTENANCE_PRODUCTION_SCOPE_REJECTED' 'wrong-run-rejected'
    $contextText=Function-Text $ast 'Get-MaintenanceContext'
    $start=$contextText.IndexOf('    $localReview =',[StringComparison]::Ordinal)
    $end=$contextText.IndexOf('    $expectedFiles =',[StringComparison]::Ordinal)
    if($start -lt 0 -or $end -le $start){throw 'REVIEW_BLOCK_NOT_FOUND'}
    $reviewBlock=[scriptblock]::Create($contextText.Substring($start,$end-$start))
    $bindingJson=$binding|ConvertTo-Json -Depth 20 -Compress
    function Review($testBinding,$testPolicy,[string]$manifestHash) {
        & $module {param($body,$binding,$Policy,$freezeRoot,$manifestHash)
            $runRoot=$Policy.runRoot
            $freezeManifest=[pscustomobject]@{reviewIndexSha256=$manifestHash}
            $Locks=[Collections.Generic.List[IDisposable]]::new()
            try{. $body}finally{foreach($handle in $Locks){$handle.Dispose()}}
        } $reviewBlock $testBinding $testPolicy $CandidateRoot $manifestHash
    }
    Review $binding $policy $binding.reviewIndex.sha256
    Check $true 'current-and-historical-review-real-byte-pins-accepted'
    $copy=$bindingJson|ConvertFrom-Json;$copy.reviewIndex.absolutePath=Join-Path $policy.runRoot 'LAUNCH_REVIEW_INDEX.json'
    Reject {Review $copy $policy $binding.reviewIndex.sha256} 'MAINTENANCE_REVIEW_INDEX_PATH_MISMATCH' 'old-index-cannot-replace-current-index'
    $copy=$bindingJson|ConvertFrom-Json;$copy.reviewIndex.sha256='0'*64
    Reject {Review $copy $policy $binding.reviewIndex.sha256} 'MAINTENANCE_FILE_HASH_MISMATCH' 'wrong-current-index-hash-rejected'
    $copy=$bindingJson|ConvertFrom-Json;$copy.historicalReviewIndex.sha256='0'*64
    Reject {Review $copy $policy $binding.reviewIndex.sha256} 'MAINTENANCE_FILE_HASH_MISMATCH' 'wrong-historical-index-hash-rejected'
    Reject {Review $binding $policy ('0'*64)} 'MAINTENANCE_FINAL_FREEZE_MANIFEST_MISMATCH' 'wrong-freeze-review-binding-rejected'
    $copy=$originalPolicy|ConvertFrom-Json;$copy.target=$policy.target.Substring(0,$policy.target.Length-3)
    Reject {Review $binding $copy $binding.reviewIndex.sha256} 'MAINTENANCE_REVIEW_INDEX_RUN_MISMATCH' 'old-target-cannot-use-new-review'
    $targetLine=@($moduleText -split '\r?\n'|Where-Object{$_ -match "'MAINTENANCE_TARGET_EXISTS'$"})
    Check ($targetLine.Count -eq 1) 'target-absence-gate-retained'
    $existence=[scriptblock]::Create($targetLine[0]);$copy=$originalPolicy|ConvertFrom-Json;$copy.target=$temp
    Reject {& $module {param($body,$Policy)& $body} $existence $copy} 'MAINTENANCE_TARGET_EXISTS' 'existing-target-still-rejected-in-own-temp'
    $deploymentText=[IO.File]::ReadAllText((Join-Path $CandidateRoot 'maintenance-package/deploy-approved-joint-test-only.ps1'))
    $deploymentAst=Parse $deploymentText
    $launcher=[IO.File]::ReadAllText((Join-Path $CandidateRoot 'maintenance-package/launch-approved-deployment.ps1'))
    [void](Parse $launcher)
    Check ($deploymentText -ceq (Add-CauseTrailMaintenanceGuard $deploymentText)) 'generated-deployment-guard-retained'
    Check ($launcher -ceq (New-CauseTrailGuardedLauncher ([Text.Encoding]::UTF8.GetBytes($deploymentText)))) 'generated-launcher-byte-binding'
    Check ($deploymentText.Contains('$expectedProtected = ') -and -not $deploymentText.Contains('Require ($acl.AreAccessRulesProtected -eq (-not $isWorkspaceChild))')) 'inheritance-fix-present-no-rerun'
    $oldDeployment=Parse ([IO.File]::ReadAllText((Join-Path (Split-Path -Parent $binding.historicalReviewIndex.absolutePath) 'freeze-9345e4634dd04e36ab617f6c53aafd1a/maintenance-package/deploy-approved-joint-test-only.ps1')))
    foreach($name in @('Apply-NewAcl','New-SecureDirectory','Set-InheritedOwner','Assert-AclPlanComplete','Rules-Key','Save','New-Target')){if((Function-Text $oldDeployment $name) -cne (Function-Text $deploymentAst $name)){throw ('DEPLOYMENT_SECURITY_FUNCTION_CHANGED:'+ $name)}}
    Check $true 'ACL-Owner-file-dir-path-and-evidence-functions-unchanged'
    Check ($deploymentText.Contains("'VERSION_ALREADY_EXISTS_STOP_NO_RETRY'") -and $deploymentText.Contains("'BLOCKED_STOP_NO_RETRY'") -and $deploymentText.Contains('throw $firstError')) 'deployment-existing-target-first-error-and-fail-closed-retained'
    # Execute only modified freeze input/copy blocks, without issuing a window,
    # request, formal freeze or grant.
    $jit=[IO.File]::ReadAllText((Join-Path $sourceRoot 'scripts/prepare-causetrail-jit-authorization-artifact.ps1'))
    $jitAst=Parse $jit
    $a=$jit.IndexOf('$localReview =',[StringComparison]::Ordinal);$b=$jit.IndexOf('Require ($binding.maintenanceAuthority',[StringComparison]::Ordinal)
    $resolve=[scriptblock]::Create($jit.Substring($a,$b-$a))
    $copyStart=$jit.IndexOf('if ($localReview) {', $jit.IndexOf('Copy-Item -Path (Join-Path $sourcePackage',[StringComparison]::Ordinal),[StringComparison]::Ordinal)
    $copyEnd=$jit.IndexOf('Get-ChildItem -LiteralPath $stage', $copyStart,[StringComparison]::Ordinal)
    $copyBlock=[scriptblock]::Create($jit.Substring($copyStart,$copyEnd-$copyStart))
    & {
        foreach($name in @('Require','Hash-File','Read-Json')){. ([scriptblock]::Create((Function-Text $jitAst $name)))}
        $binding=$bindingJson|ConvertFrom-Json;$freezeRoot=$CandidateRoot;$runRoot=Split-Path -Parent $CandidateRoot
        . $resolve
        $candidateRoot=Join-Path $temp 'copy-only';[IO.Directory]::CreateDirectory($candidateRoot)|Out-Null
        . $copyBlock
        Check ($binding.reviewIndex.absolutePath -ceq (Join-Path $candidateRoot 'LAUNCH_REVIEW_INDEX.json') -and (Hash-File $binding.reviewIndex.absolutePath) -ceq $binding.reviewIndex.sha256) 'freeze-copy-rebases-current-index-without-changing-hash'
    }
    Check ($null -eq $scope.issuedAt -and $null -eq $scope.expiresAt -and @(Get-ChildItem -LiteralPath (Join-Path $CandidateRoot 'authorization-request-final') -Filter '*.md').Count -eq 0) 'candidate-has-no-request-or-JIT-window'
    $generator=Join-Path $sourceRoot 'scripts/prepare-causetrail-launcher-runtime-candidate.ps1'
    Reject {& $generator -VersionRoot 'C:/wrong-target'} 'SUCCESSOR_TARGET_NOT_APPROVED' 'generator-rejects-other-target-before-writing'
} catch {$failure=$_.Exception.Message;[Console]::Error.WriteLine($failure);[Console]::Error.WriteLine($_.ScriptStackTrace);$exitCode=1}
$report=[ordered]@{status='PASS_OFFLINE_ONLY';exitCode=$exitCode;failure=$failure;powershell=$PSVersionTable.PSVersion.ToString();sid=$identity.User.Value;candidate=$CandidateRoot;checks=$checks.ToArray();formalFreezeInvoked=$false;grantSigned=$false;dispatchInvoked=$false;protectedWrites=0}
$reportPath=Join-Path $temp 'SUCCESSOR_CONTRACT_TEST.json'
[IO.File]::WriteAllText($reportPath,($report|ConvertTo-Json -Depth 8),[Text.UTF8Encoding]::new($false))
'EVIDENCE='+$reportPath
'PASS_COUNT='+$checks.Count
exit $exitCode
