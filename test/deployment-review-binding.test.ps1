[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$EvidenceRoot)
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
$identity=[Security.Principal.WindowsIdentity]::GetCurrent()
if($identity.User.Value -notmatch '-1038$' -or ([Security.Principal.WindowsPrincipal]::new($identity)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)){throw 'STANDARD_SID1038_REQUIRED'}
if($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1 -or -not [Environment]::Is64BitProcess){throw 'WINPS51_X64_REQUIRED'}
$tempBase=[IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
$EvidenceRoot=[IO.Path]::GetFullPath($EvidenceRoot).TrimEnd('\')
if(-not $EvidenceRoot.StartsWith($tempBase+'\',[StringComparison]::OrdinalIgnoreCase)){throw 'OWN_TEMP_OUTPUT_REQUIRED'}
$work=Join-Path $EvidenceRoot ('r-'+[Guid]::NewGuid().ToString('N').Substring(0,8))
[void][IO.Directory]::CreateDirectory($work)
$source=Split-Path -Parent $PSScriptRoot
$run='7c9a2d4e8b1f4c6a9d3e5f7081b2c4d6'
$runRoot='D:\MiniCode\minicode-reproduction\outputs\next-safe-recovery-'+$run
$r2=Join-Path $runRoot 'freeze-r2-50e85093868d4fcaa9a4dc2036687fb3'
$r1=Join-Path $runRoot 'freeze-9345e4634dd04e36ab617f6c53aafd1a'
$target='C:\Program Files\MiniCodeJointController\versions\joint-test-'+$run+'-r2'
$utf8=[Text.UTF8Encoding]::new($false)
$checks=[Collections.Generic.List[object]]::new()
$exitCode=0
$failure=$null
$generated=$null
function Require([bool]$ok,[string]$reason){if(-not $ok){throw $reason}}
function Check([bool]$ok,[string]$name){Require $ok ('TEST_FAILED:'+ $name);$checks.Add([ordered]@{name=$name;status='PASS_OFFLINE'});'PASS_OFFLINE='+$name}
function Hash([string]$file){(Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant()}
function Read-Json([string]$file){Get-Content -LiteralPath $file -Raw -Encoding UTF8|ConvertFrom-Json}
function Write-Json([string]$file,$value){Require ([IO.Path]::GetFullPath($file).StartsWith($work+'\',[StringComparison]::OrdinalIgnoreCase)) 'TEST_WRITE_ESCAPE';[IO.File]::WriteAllText($file,($value|ConvertTo-Json -Depth 32),$utf8)}
function Parse([string]$text){$t=$null;$e=$null;$a=[Management.Automation.Language.Parser]::ParseInput($text,[ref]$t,[ref]$e);if(@($e).Count){throw $e[0]};$a}
function Function-Text($ast,[string]$name){$f=@($ast.FindAll({param($n)$n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $name},$true));Require ($f.Count -eq 1) ('FUNCTION_COUNT:'+ $name);$f[0].Extent.Text}
function Review-Block([string]$text){$a=$text.IndexOf('    $historicalIndexFile=',[StringComparison]::Ordinal);$b=$text.IndexOf('    # New-package pins;', $a,[StringComparison]::Ordinal);Require ($a -ge 0 -and $b -gt $a) 'REVIEW_BLOCK_ANCHOR';$text.Substring($a,$b-$a)}
try {
    $modulePath=Join-Path $source 'scripts/CauseTrail.Maintenance.psm1'
    Check ((Hash $modulePath) -ceq 'aef7fdab773990e8161403dc375aab0c3c4fdc04bfe19048be18266b6b29cd21') 'installed-contract-source-unchanged'
    $moduleAst=Parse ([IO.File]::ReadAllText($modulePath))
    $dispatchFn=Parse (Function-Text $moduleAst 'Assert-CauseTrailMaintenanceDispatch')
    $returnNode=@($dispatchFn.FindAll({param($n)$n -is [Management.Automation.Language.ConvertExpressionAst] -and $n.Type.TypeName.FullName -ceq 'pscustomobject'},$true))
    Require ($returnNode.Count -eq 1) 'DISPATCH_RETURN_EXPRESSION_COUNT'
    $returnExpression=[scriptblock]::Create($returnNode[0].Extent.Text)
    $admission=& {param($expr)
        # Execute only the real two-field return expression; never the dispatcher.
        $dispatch=@{context=[pscustomobject]@{requestSha256='0f5d3ff7a2e43cb9025b0e24b53ba80b66f287a7f1f9b78904004a2d90c3b40d';reviewIndexSha256='unexported-context-field'};approvalId='00000000000000000000000000000001'}
        & $expr
    } $returnExpression
    Check ((@($admission.PSObject.Properties.Name)-join ',') -ceq 'requestSha256,approvalId') 'actual-Dispatch-return-is-two-fields'
    $oldText=[IO.File]::ReadAllText((Join-Path $r2 'maintenance-package/deploy-approved-joint-test-only.ps1'))
    $oldAst=Parse $oldText
    $oldBlock=[scriptblock]::Create((Review-Block $oldText))
    $caught=$null
    try {& {param($block) $base=$runRoot;$freezeRoot=$r2;$root=$target;$runId=$run;$maintenanceAdmission=$admission;. $block} $oldBlock}catch{$caught=$_}
    Check ($null -ne $caught -and $caught.FullyQualifiedErrorId -like 'PropertyNotFound*' -and $caught.Exception.Message.Contains('reviewIndexSha256')) 'reproduce-real-R2-missing-admission-property'
    [IO.File]::WriteAllText((Join-Path $work 'ORIGINAL_REPRODUCTION.txt'),($caught|Out-String),$utf8)

    # One actual candidate generation, only inside a disposable ordinary temp Run.
    # Original package/staging bytes are copied, not changed; no bundle build/JIT.
    $fixtureRun=Join-Path $work 'r'
    $fixtureSource=Join-Path $fixtureRun 's'
    [void][IO.Directory]::CreateDirectory($fixtureSource)
    Copy-Item -LiteralPath (Join-Path $r1 'maintenance-package') -Destination $fixtureSource -Recurse
    Copy-Item -LiteralPath (Join-Path $r1 'authorization-request-final') -Destination $fixtureSource -Recurse
    Copy-Item -LiteralPath (Join-Path $runRoot 'LAUNCH_REVIEW_INDEX.json') -Destination $fixtureRun
    $fixtureBindingPath=Join-Path $fixtureSource 'maintenance-package/package-binding.json'
    $fixtureBinding=Read-Json $fixtureBindingPath
    $fixtureBinding.reviewIndex.absolutePath=Join-Path $fixtureRun 'LAUNCH_REVIEW_INDEX.json'
    Write-Json $fixtureBindingPath $fixtureBinding
    $prospective=Join-Path $fixtureRun 'launcher-runtime-candidate-20000101T000000Z'
    foreach($item in @(Get-ChildItem -LiteralPath (Join-Path $fixtureSource 'authorization-request-final') -File -Recurse)) {
        $relative=$item.FullName.Substring($fixtureSource.Length+1)
        Require ((Join-Path $prospective $relative).Length -lt 240) ('TEST_FIXTURE_PATH_TOO_LONG:'+$relative)
    }
    $generator=Join-Path $source 'scripts/prepare-causetrail-launcher-runtime-candidate.ps1'
    $generationOutput=@(& $generator -SourcePackage (Join-Path $fixtureSource 'maintenance-package') -OutputBase $fixtureRun -VersionRoot $target)
    $generated=[string]$generationOutput[-1]
    Require ($generated.StartsWith($fixtureRun+'\',[StringComparison]::OrdinalIgnoreCase)) 'GENERATED_OUTPUT_ESCAPE'
    $newText=[IO.File]::ReadAllText((Join-Path $generated 'maintenance-package/deploy-approved-joint-test-only.ps1'))
    $newAst=Parse $newText
    $newBlock=[scriptblock]::Create((Review-Block $newText))
    $template=([IO.File]::ReadAllText((Join-Path $source 'scripts/causetrail-deployment-review-binding.ps1')) -replace '\r\n', [string][char]10).TrimEnd()
    Check ($newText.Contains($template)) 'real-generator-embeds-reviewed-template'
    $launcher=[IO.File]::ReadAllText((Join-Path $generated 'maintenance-package/launch-approved-deployment.ps1'))
    [void](Parse $launcher)
    Check ($launcher -ceq (New-CauseTrailGuardedLauncher ([Text.Encoding]::UTF8.GetBytes($newText)))) 'generated-Launcher-body-hash-and-guard-match'
    $consumers=@($newAst.FindAll({param($n)$n -is [Management.Automation.Language.MemberExpressionAst] -and $n.Expression -is [Management.Automation.Language.VariableExpressionAst] -and $n.Expression.VariablePath.UserPath -ceq 'maintenanceAdmission'},$true))
    foreach($consumer in $consumers){Require ($consumer.Member.Value -cin @($admission.PSObject.Properties.Name)) ('ADMISSION_FIELD_NOT_EXPORTED:'+ $consumer.Member.Value)}
    Check $true 'all-admission-consumers-match-real-return-contract'
    foreach($name in @('Require','Apply-NewAcl','New-SecureDirectory','Set-InheritedOwner','Assert-AclPlanComplete','Rules-Key','Save','New-Target')){Require ((Function-Text $oldAst $name) -ceq (Function-Text $newAst $name)) ('UNRELATED_FUNCTION_CHANGED:'+ $name)}
    Check ($newText.Contains('$expectedProtected = ') -and $newText.Contains("'VERSION_ALREADY_EXISTS_STOP_NO_RETRY'") -and $newText.Contains('throw $firstError')) 'ACL-inheritance-existing-target-and-failure-semantics-preserved'
    $oldAfter=$oldText.Substring($oldText.IndexOf('    # New-package pins;', [StringComparison]::Ordinal))
    $newAfter=$newText.Substring($newText.IndexOf('    # New-package pins;', [StringComparison]::Ordinal))
    Check ($oldAfter.TrimEnd() -ceq $newAfter.TrimEnd()) 'entire-post-review-deployment-chain-byte-unchanged'
    $generatedBinding=Read-Json (Join-Path $generated 'maintenance-package/package-binding.json')
    foreach($file in $generatedBinding.files.PSObject.Properties){$p=Join-Path (Join-Path $generated 'maintenance-package') $file.Value.relative;Require ((Hash $p) -ceq $file.Value.sha256 -and (Get-Item -LiteralPath $p).Length -eq $file.Value.length) 'GENERATED_PACKAGE_FILE_MISMATCH'}
    $provenance=Read-Json (Join-Path $generated 'TARGET_REBIND_REPORT.json')
    Check (@($provenance.inputs|Where-Object{$_.path -ceq (Join-Path $source 'scripts/causetrail-deployment-review-binding.ps1') -and $_.sha256 -ceq (Hash (Join-Path $source 'scripts/causetrail-deployment-review-binding.ps1'))}).Count -eq 1) 'template-source-sha-recorded-by-producer'

    $script:fixtureNumber=0
    function Fixture {
        $script:fixtureNumber++
        $base=Join-Path $work ('case-'+$script:fixtureNumber)
        $freeze=Join-Path $base 'freeze'
        $package=Join-Path $freeze 'maintenance-package'
        $evidence=Join-Path $freeze 'deployment-evidence'
        [void][IO.Directory]::CreateDirectory($package)
        [void][IO.Directory]::CreateDirectory($evidence)
        Copy-Item -LiteralPath (Join-Path $runRoot 'LAUNCH_REVIEW_INDEX.json') -Destination $base
        Copy-Item -LiteralPath (Join-Path $r2 'LAUNCH_REVIEW_INDEX.json') -Destination $freeze
        Copy-Item -LiteralPath (Join-Path $r2 'CANDIDATE_MANIFEST.json') -Destination $freeze
        $binding=Read-Json (Join-Path $r2 'maintenance-package/package-binding.json')
        $binding.freezeRoot=$freeze;$binding.packageRoot=$package;$binding.evidenceOutput=$evidence
        $binding.reviewIndex.absolutePath=Join-Path $freeze 'LAUNCH_REVIEW_INDEX.json'
        $binding.historicalReviewIndex.absolutePath=Join-Path $base 'LAUNCH_REVIEW_INDEX.json'
        foreach($entry in $binding.files.PSObject.Properties){$p=Join-Path (Join-Path $generated 'maintenance-package') $entry.Value.relative;Copy-Item -LiteralPath $p -Destination $package;$entry.Value.sha256=Hash $p;$entry.Value.length=(Get-Item -LiteralPath $p).Length}
        $f=[pscustomobject]@{base=$base;freeze=$freeze;package=$package;evidence=$evidence;binding=$binding;manifest=(Read-Json (Join-Path $freeze 'CANDIDATE_MANIFEST.json'))}
        $f.manifest.launcherSha256=$binding.files.launcher.sha256;$f.manifest.deploymentSha256=$binding.files.deployment.sha256
        # These rewritten objects are TEST_ONLY copies, never a formal freeze or request.
        $f.manifest|Add-Member -NotePropertyName testOnlyFixture -NotePropertyValue $true
        Write-Fixture $f
        return $f
    }
    function Write-Fixture($f) {
        Write-Json (Join-Path $f.package 'package-binding.json') $f.binding
        $f.manifest.packageBindingSha256=Hash (Join-Path $f.package 'package-binding.json')
        Write-Json (Join-Path $f.freeze 'CANDIDATE_MANIFEST.json') $f.manifest
    }
    $catchBlock=$oldAst.FindAll({param($n)$n -is [Management.Automation.Language.CatchClauseAst] -and $n.Body.Extent.Text.Contains('deployment-first-error.json')},$true)
    Require (@($catchBlock).Count -eq 1) 'FIRST_ERROR_CATCH_COUNT'
    $catchText=$catchBlock[0].Body.Extent.Text
    $actualCatch=[scriptblock]::Create($catchText.Substring(1,$catchText.Length-2))
    $saveDefinition=[scriptblock]::Create((Function-Text $oldAst 'Save'))
    function Guard($f) {
        & {param($fixture)
            $base=$fixture.base;$freezeRoot=$fixture.freeze;$packageRoot=$fixture.package;$output=$fixture.evidence
            $root=$target;$runId=$run;$maintenanceAdmission=$admission
            $restore=$null;$created=[Collections.Generic.HashSet[string]]::new()
            . $saveDefinition
            try {. $newBlock} catch {. $actualCatch}
        } $f
    }
    function Reject($f,[string]$reason,[string]$name) {
        $failure=$null
        try{Guard $f}catch{$failure=$_}
        Require ($null -ne $failure -and $failure.Exception.Message.Contains($reason)) ('UNEXPECTED_REJECTION:'+ $name+':'+[string]$failure)
        $errorFile=Join-Path $f.evidence 'deployment-first-error.json'
        $error=Read-Json $errorFile
        Require ($error.error -ceq $failure.Exception.Message -and $error.createdObjects.Count -eq 0 -and -not $error.controllerStarted -and -not $error.candidateStarted -and -not $error.validatorStarted) 'FIRST_ERROR_OR_ZERO_ACTION_EVIDENCE_MISMATCH'
        Require (@(Get-ChildItem -LiteralPath $f.evidence -File).Count -eq 1 -and -not (Test-Path -LiteralPath (Join-Path $f.evidence 'deployed-gate.json'))) 'FALSE_SUCCESS_EVIDENCE'
        Check $true $name
    }
    $f=Fixture;Guard $f;Check (@(Get-ChildItem -LiteralPath $f.evidence).Count -eq 0) 'real-R2-JSON-structure-passes-with-two-field-admission'
    $f=Fixture;$f.binding.PSObject.Properties.Remove('reviewIndex');Write-Fixture $f;Reject $f 'FIELD_MISSING:' 'missing-review-object-fails-explicitly'
    $f=Fixture;$f.binding.reviewIndex=@('wrong');Write-Fixture $f;Reject $f 'FIELD_TYPE:' 'review-object-array-rejected'
    $f=Fixture;$f.binding.reviewIndex.PSObject.Properties.Remove('sha256');Write-Fixture $f;Reject $f 'reviewIndex.sha256' 'missing-current-sha-reports-file-and-field'
    $f=Fixture;$f.binding.reviewIndex.sha256=42;Write-Fixture $f;Reject $f 'FIELD_TYPE:' 'numeric-current-sha-rejected'
    $f=Fixture;$f.binding.reviewIndex.sha256=@('a'*64);Write-Fixture $f;Reject $f 'FIELD_TYPE:' 'array-current-sha-rejected'
    $f=Fixture;$f.binding|Add-Member -NotePropertyName reviewIndexSha256 -NotePropertyValue $f.binding.reviewIndex.sha256;$f.binding.PSObject.Properties.Remove('reviewIndex');Write-Fixture $f;Reject $f 'FIELD_MISSING:' 'flat-field-cannot-replace-nested-contract'
    $f=Fixture;$f.binding.reviewIndex.PSObject.Properties.Remove('relativeToFreezeRoot');$f.binding.reviewIndex|Add-Member -NotePropertyName relativeToRunOutputRoot -NotePropertyValue 'LAUNCH_REVIEW_INDEX.json';Write-Fixture $f;Reject $f 'relativeToFreezeRoot' 'old-resolution-base-rejected'
    $f=Fixture;$f.binding.reviewIndex.absolutePath=$f.binding.historicalReviewIndex.absolutePath;Write-Fixture $f;Reject $f 'PATH_MISMATCH:' 'historical-path-cannot-be-current-index'
    $f=Fixture;$f.binding.historicalReviewIndex.absolutePath=$f.binding.reviewIndex.absolutePath;Write-Fixture $f;Reject $f 'PATH_MISMATCH:' 'current-path-cannot-be-historical-index'
    $f=Fixture;$f.binding.status='tampered';Write-Json (Join-Path $f.package 'package-binding.json') $f.binding;Reject $f 'PACKAGE_HASH_MISMATCH:' 'package-byte-change-rejected'
    $f=Fixture;$f.manifest.reviewIndexSha256=$f.binding.historicalReviewIndex.sha256;Write-Fixture $f;Reject $f 'SUCCESSOR_REVIEW_INDEX_CHANGED:' 'manifest-current-hash-cannot-use-historical-hash'
    $f=Fixture;[IO.File]::AppendAllText((Join-Path $f.freeze 'LAUNCH_REVIEW_INDEX.json'),' ',$utf8);Reject $f 'SUCCESSOR_REVIEW_INDEX_CHANGED:' 'current-index-byte-change-rejected'
    $f=Fixture;$idx=Read-Json (Join-Path $f.freeze 'LAUNCH_REVIEW_INDEX.json');$idx.versionRoot=$target.Substring(0,$target.Length-3);Write-Json (Join-Path $f.freeze 'LAUNCH_REVIEW_INDEX.json') $idx;$f.binding.reviewIndex.sha256=Hash (Join-Path $f.freeze 'LAUNCH_REVIEW_INDEX.json');$f.manifest.reviewIndexSha256=$f.binding.reviewIndex.sha256;Write-Fixture $f;Reject $f 'SUCCESSOR_REVIEW_BINDING_MISMATCH:' 'old-target-rejected-even-with-self-consistent-fixture-hashes'
    $f=Fixture;$f.binding.historicalReviewIndex.sha256='0'*64;Write-Fixture $f;Reject $f 'HISTORICAL_REVIEW_INDEX_CHANGED:' 'historical-descriptor-sha-rejected'
    $f=Fixture;[IO.File]::AppendAllText((Join-Path $f.base 'LAUNCH_REVIEW_INDEX.json'),' ',$utf8);Reject $f 'CURRENT_RUN_REVIEW_INDEX_CHANGED' 'original-historical-byte-pin-retained'
    $f=Fixture;$f.manifest.PSObject.Properties.Remove('reviewIndexSha256');Write-Fixture $f;Reject $f 'FIELD_MISSING:' 'missing-final-freeze-manifest-field-rejected'
    $f=Fixture;$f.manifest.reviewIndexSha256=@('0'*64);Write-Fixture $f;Reject $f 'FIELD_TYPE:' 'wrong-final-freeze-manifest-field-type-rejected'
    $f=Fixture;Copy-Item -LiteralPath (Join-Path $generated 'candidate-manifest.json') -Destination (Join-Path $f.freeze 'CANDIDATE_MANIFEST.json') -Force;Reject $f 'FIELD_MISSING:' 'non-frozen-candidate-manifest-is-not-final-freeze'
    $scope=Read-Json (Join-Path $r2 'authorization-request-final/SCOPE.json')
    $acl=Read-Json (Join-Path $r2 'authorization-request-final/ACL_PLAN.json')
    $freeze=Read-Json (Join-Path $r2 'authorization-request-final/FREEZE_INDEX.json')
    $binding=Read-Json (Join-Path $r2 'maintenance-package/package-binding.json')
    $final=Read-Json (Join-Path $r2 'CANDIDATE_MANIFEST.json')
    Require ((Hash (Join-Path $r2 'authorization-request-final/SCOPE.json')) -ceq $acl.scopeSha256 -and $acl.scopeSha256 -ceq $freeze.scopeSha256 -and $freeze.scopeSha256 -ceq $binding.productionFreeze.scopeSha256 -and $freeze.scopeSha256 -ceq $final.scopeSha256) 'REAL_SCOPE_GRAPH_MISMATCH'
    Require ((Hash (Join-Path $r2 'authorization-request-final/ACL_PLAN.json')) -ceq $freeze.aclPlanSha256 -and $freeze.aclPlanSha256 -ceq $binding.productionFreeze.aclPlanSha256 -and $freeze.aclPlanSha256 -ceq $final.aclPlanSha256) 'REAL_ACL_GRAPH_MISMATCH'
    Require ((Hash (Join-Path $r2 'LAUNCH_REVIEW_INDEX.json')) -ceq $binding.reviewIndex.sha256 -and $binding.reviewIndex.sha256 -ceq $final.reviewIndexSha256 -and $scope.manifestSha256 -ceq $binding.productionFreeze.assetsSha256) 'REAL_REVIEW_GRAPH_MISMATCH'
    Check $true 'real-R2-Scope-ACL-FREEZE-package-review-graph-preserved'
    Check ((Hash $modulePath) -ceq 'aef7fdab773990e8161403dc375aab0c3c4fdc04bfe19048be18266b6b29cd21') 'maintenance-module-still-byte-unchanged'
} catch {$failure=$_.Exception.Message;$exitCode=1;[Console]::Error.WriteLine($failure);[Console]::Error.WriteLine($_.ScriptStackTrace)}
$artifacts=@()
if($generated -and (Test-Path -LiteralPath $generated)){$artifacts=@(Get-ChildItem -LiteralPath (Join-Path $generated 'maintenance-package') -File|ForEach-Object{[ordered]@{path=$_.FullName;length=$_.Length;sha256=(Hash $_.FullName)}})}
$report=[ordered]@{status=$(if($exitCode -eq 0){'PASS_OFFLINE'}else{'FAIL_OFFLINE'});exitCode=$exitCode;failure=$failure;powershell=$PSVersionTable.PSVersion.ToString();sid=$identity.User.Value;checks=$checks.ToArray();generatedTestOnlyCandidate=$generated;artifacts=$artifacts;protectedWrites=0;maintenanceDispatchInvoked=$false;formalFreezeInvoked=$false;grantSigned=$false;rolesStarted=0;targetExistence='NOT_VERIFIED_REQUIRES_SID1001'}
$reportFile=Join-Path $work 'DEPLOYMENT_REVIEW_BINDING_TEST.json'
Write-Json $reportFile $report
'EVIDENCE='+$reportFile
'PASS_COUNT='+$checks.Count
exit $exitCode

